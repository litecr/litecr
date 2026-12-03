// The checkout reviewer used by the self-hosted and GitHub Actions providers: clones the PR, runs
// Claude Code on it with read-only tools, and posts the result through the shared task logic.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { github } from './github.ts';
import { buildPrompt, buildThreadPrompt, buildVerifyPrompt, RESULT_SCHEMA, THREAD_SCHEMA, VERIFY_SCHEMA, ALLOWED_TOOLS, DISALLOWED_TOOLS, DIFF_FILE, SINCE_FILE, LOG_FILE } from './prompt.ts';
import { runReviewTask, runControlTask, parseResult, previousStatus } from './task.ts';
import { runThreadTask, threadText } from './thread.ts';
import { previousSection, BASE_MERGED_NOTE } from './history.ts';
import { formatLinkedIssues } from './issues.ts';
import { filterDiff, matchPathInstructions, formatPathInstructions } from './repo-config.ts';
import { resolveVerifyMode, selectVerifyCandidates, formatVerifyCandidates, validateVerifyResult, applyVerifyDecisions, computeVerifyBudgetMs } from './verify.ts';
import { resolveDiagramMode, utf8Bytes } from './diagram-shared.ts';
import {
  MAX_DIAGRAM_REPAIR_ATTEMPTS,
  stageArchifySchemas,
  preflightDiagram,
  computeDiagramBudgetMs,
  DIAGRAM_SCHEMA,
  buildDiagramPrompt,
  buildDiagramRepairPrompt,
  renderDiagramBundle,
  isRecoverableDiagramError,
  formatDiagramDiagnostics,
  type RawDiagramModelOutput,
} from './diagram.ts';
import type {
  DiagramBundle,
  GitHubPullRequest,
  LinkedIssue,
  LogFn,
  ModelReviewOutput,
  PreviousRound,
  RepoConfig,
  ReviewProduceResult,
  RunnerConfig,
  TaskExecutionResult,
  TaskPayload,
  ThreadModelOutput,
} from './types.ts';

export { diffLines, diffHunks, formatSuggestion, formatAgentPrompt, parseResult, reviewBody } from './task.ts';

export interface RunTaskContext {
  token: string;
  config: RunnerConfig;
  log?: LogFn;
  attempt?: string;
}

export function runTask(
  task: TaskPayload,
  { token, config, log = () => {}, attempt = '' }: RunTaskContext,
): Promise<TaskExecutionResult> {
  const gh = github({ token, api: config.api, userAgent: config.bot });
  if (task.trigger === 'pause' || task.trigger === 'resume') return runControlTask(task, { gh, config, log });
  if (task.trigger === 'thread') {
    return runThreadTask(task, {
      gh,
      config,
      log,
      attempt,
      produce: ctx => withCheckout(task.repo, ctx.pr, token, config, log, async ({ run, head }) => {
        const prompt = buildThreadPrompt({ bot: config.bot, repo: task.repo, pr: ctx.pr, head, path: ctx.path, line: ctx.line, thread: threadText(ctx) });
        return parseResult<ThreadModelOutput>(await runClaude(run, prompt, config, THREAD_SCHEMA));
      }),
    });
  }
  return runReviewTask(task, {
    gh,
    config,
    log,
    attempt,
    produce: (pr, previous, repoConfig, linkedIssues) => review(task, pr, previous, repoConfig, linkedIssues, token, config, log),
  });
}

const MIN_GIT: readonly [number, number] = [2, 31];
let gitChecked = false;

export function parseGitVersion(text: unknown): [number, number] | null {
  const m = String(text || '').match(/git version (\d+)\.(\d+)/i);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** GIT_CONFIG_* env vars require git >= 2.31; older git ignores them silently. */
export function checkGitVersion(versionText?: string): void {
  if (versionText === undefined && gitChecked) return;
  const out = versionText !== undefined ? versionText : execFileSync('git', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const v = parseGitVersion(out);
  if (v && (v[0] < MIN_GIT[0] || (v[0] === MIN_GIT[0] && v[1] < MIN_GIT[1]))) {
    throw new Error(`git ${MIN_GIT.join('.')} or newer is required for authenticated git operations (found git ${v.join('.')})`);
  }
  if (versionText === undefined) gitChecked = true;
}

class GitCommandError extends Error {
  status?: number | null;
  stderr?: string;

  constructor(message: string, status?: number | null, stderr?: string) {
    super(message);
    this.status = status;
    this.stderr = stderr;
  }
}

function git(cwd: string, args: string[], token?: string): string {
  // The token goes in through the environment (GIT_CONFIG_*), never on the command line, so it cannot
  // show up in an error message (those reach logs, notifications and the Worker's task details).
  if (token) checkGitVersion();
  const env: NodeJS.ProcessEnv = token
    ? {
      ...process.env,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.extraHeader',
      GIT_CONFIG_VALUE_0: 'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64'),
    }
    : process.env;
  try {
    return execFileSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const scrub = (s: unknown): string => String(s || '')
      .replace(/(Authorization: )?(Basic|Bearer) [A-Za-z0-9+/=._-]+/g, '<redacted>')
      .replace(/gh[sopu]_[A-Za-z0-9_.-]+/g, '<redacted>');
    const errObj = e as { status?: number | null; stderr?: unknown; message?: string };
    const msg = scrub(`git ${args.slice(0, 2).join(' ')} failed: ${errObj.stderr || errObj.message || String(e)}`).trim();
    throw new GitCommandError(msg, errObj.status, scrub(errObj.stderr));
  }
}

interface CheckoutInfo {
  run: string;
  base: string;
  head: string;
  diff: string;
}

/** A throwaway worktree of the PR head with the diff and commit list under .pr-review/; fn({run, base, head, diff}). */
async function withCheckout<T>(
  repo: string,
  pr: GitHubPullRequest,
  token: string,
  config: RunnerConfig,
  log: LogFn,
  fn: (ctx: CheckoutInfo) => Promise<T>,
): Promise<T> {
  const cache = path.join(config.workDir, 'repos', repo.replace('/', '__'));
  const runs = path.join(config.workDir, 'runs');
  fs.mkdirSync(runs, { recursive: true });
  if (!fs.existsSync(path.join(cache, 'HEAD')) && !fs.existsSync(path.join(cache, '.git'))) {
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    // A full (not partial) clone: later git commands, the reviewer's included, run without the token,
    // so nothing may need fetching from the remote after this.
    git(config.workDir, ['clone', '--bare', `${config.gitBase}/${repo}.git`, cache], token);
  }
  try {
    git(cache, ['fetch', '--no-tags', '--force', 'origin',
      `+refs/pull/${pr.number}/head:refs/review/pr-${pr.number}`,
      `+refs/heads/${pr.base.ref}:refs/review/base-${pr.number}`], token);
  } catch (e) {
    // Right after a pull request is opened GitHub may not have created refs/pull/N/head yet: fetch the
    // head commit by its sha instead (GitHub serves reachable commits by sha).
    const detail = e instanceof GitCommandError ? (e.stderr || e.message) : (e instanceof Error ? e.message : String(e));
    if (!/couldn't find remote ref refs\/pull\//.test(String(detail))) throw e;
    git(cache, ['fetch', '--no-tags', '--force', 'origin', pr.head.sha, `+refs/heads/${pr.base.ref}:refs/review/base-${pr.number}`], token);
    git(cache, ['update-ref', `refs/review/pr-${pr.number}`, pr.head.sha]);
  }
  const head = pr.head.sha;
  const base = git(cache, ['merge-base', `refs/review/base-${pr.number}`, head]).trim();
  const run = path.join(runs, `${repo.replace('/', '__')}-${pr.number}-${head.slice(0, 7)}-${Date.now()}`);
  git(cache, ['worktree', 'add', '--detach', run, head]);
  try {
    const diff = git(run, ['diff', '--no-color', '-U3', `${base}...${head}`]);
    if (Buffer.byteLength(diff) > config.maxDiffBytes) log('large diff', Buffer.byteLength(diff), 'bytes');
    // The reviewer has no git: it gets the diff and the commit list as files in the (throwaway) checkout.
    // Remove any PR-controlled `.pr-review` path (directory, file, or symlink) first so bot-written files
    // never follow untrusted symlinks or pick up PR-planted files.
    const scratchDir = path.join(run, path.dirname(DIFF_FILE));
    fs.rmSync(scratchDir, { recursive: true, force: true });
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.writeFileSync(path.join(run, DIFF_FILE), diff);
    fs.writeFileSync(path.join(run, LOG_FILE), git(run, ['log', '--no-color', '--format=%H %an%n%B', `${base}..${head}`]));
    return await fn({ run, base, head, diff });
  } finally {
    try { git(cache, ['worktree', 'remove', '--force', run]); }
    catch { fs.rmSync(run, { recursive: true, force: true }); try { git(cache, ['worktree', 'prune']); } catch {} }
  }
}

function review(
  task: TaskPayload,
  pr: GitHubPullRequest,
  previous: PreviousRound | null,
  repoConfig: RepoConfig,
  linkedIssues: LinkedIssue[],
  token: string,
  config: RunnerConfig,
  log: LogFn,
): Promise<ReviewProduceResult> {
  const repo = task.repo;
  const startedAt = Date.now();
  return withCheckout(repo, pr, token, config, log, async ({ run, base, head, diff }): Promise<ReviewProduceResult> => {
    const filtered = filterDiff(diff, repoConfig?.path_filters);
    if (repoConfig?.path_filters?.length && !filtered.includedFiles.length && filtered.excludedFiles.length) {
      return { skipped: 'all changed files excluded by path_filters', allExcluded: filtered.excludedFiles.length };
    }
    if (filtered.excludedFiles.length) fs.writeFileSync(path.join(run, DIFF_FILE), filtered.diff);

    // What changed since the bot's previous review, when that commit is still in the head's history.
    let sinceDiff: string | null = null;
    let rewritten = false;
    let sinceNote: string | null = null;
    if (previous?.lastSha && previous.lastSha !== head) {
      try {
        git(run, ['merge-base', '--is-ancestor', previous.lastSha, head]);
        // A merge of the base branch in between would bring the base's changes into that diff.
        const oldBase = git(run, ['merge-base', `refs/review/base-${pr.number}`, previous.lastSha]).trim();
        if (oldBase !== base) sinceNote = BASE_MERGED_NOTE;
        else {
          const rawSince = git(run, ['diff', '--no-color', '-U3', previous.lastSha, head]);
          const filteredSince = filterDiff(rawSince, repoConfig?.path_filters);
          if (rawSince.trim() && !filteredSince.diff.trim() && filteredSince.excludedFiles.length) {
            sinceNote = 'Changes since the last review only touched files excluded by path_filters.';
          } else {
            fs.writeFileSync(path.join(run, SINCE_FILE), filteredSince.diff);
            sinceDiff = SINCE_FILE;
          }
        }
      } catch (e) {
        // --is-ancestor exits 1 for "not an ancestor"; anything else (an unknown commit, a failed diff) is
        // just "not available", which the prompt words differently.
        rewritten = e instanceof GitCommandError && e.status === 1;
      }
    }
    const pathInstructions = formatPathInstructions(matchPathInstructions(repoConfig, filtered.includedFiles));
    const linkedIssuesText = formatLinkedIssues(linkedIssues, repo);
    const prompt = buildPrompt({
      bot: config.bot, repo, pr, base, head,
      previous: previousSection(previous, { head, sinceDiff, sinceNote, rewritten }),
      pathInstructions, linkedIssues: linkedIssuesText, excludedFiles: filtered.excludedFiles.length,
    });
    const parsed = parseResult<ModelReviewOutput>(await runClaude(run, prompt, config));
    let finalResult = parsed;

    const verifyMode = resolveVerifyMode(config, repoConfig);
    const candidates = selectVerifyCandidates(parsed.comments, verifyMode);
    if (candidates.length) {
      const verifyTimeoutMs = computeVerifyBudgetMs(config, Date.now() - startedAt);
      if (!verifyTimeoutMs) {
        log(`verifier (${verifyMode}): skipped, insufficient remaining timeout budget`);
      } else {
        try {
          const verifyPrompt = buildVerifyPrompt({
            bot: config.bot, repo, pr, base, head,
            candidatesText: formatVerifyCandidates(candidates),
            pathInstructions, linkedIssues: linkedIssuesText,
          });
          const rawVerify = await runClaude(run, verifyPrompt, config, VERIFY_SCHEMA, {
            model: config.verifyModel || config.model,
            timeoutMs: verifyTimeoutMs,
          });
          const verifyParsed = validateVerifyResult(parseResult<unknown>(rawVerify));
          const prevStatuses = previousStatus(previous, parsed.previous);
          const hasOpenPrevious = prevStatuses.some(p => p.status === 'still_present' || p.status === 'unchecked')
            || (previous?.overflow?.length || 0) > 0
            || (previous?.unlistedOpen || 0) > 0;
          const { result: verified, stats } = applyVerifyDecisions(parsed, verifyParsed, candidates, { hasOpenPrevious });
          log(
            `verifier (${verifyMode}): checked ${stats.checked}, kept ${stats.kept}, downgraded ${stats.downgraded}, dropped ${stats.dropped}`
            + (stats.strippedSuggestions ? `, stripped ${stats.strippedSuggestions} suggestion(s)` : ''),
          );
          finalResult = verified;
        } catch (e) {
          log('verifier failed, keeping initial findings:', e instanceof Error ? e.message : String(e));
        }
      }
    }

    const diagramMode = resolveDiagramMode({ task, config, repoConfig });
    let diagram: DiagramBundle | null = null;
    if (diagramMode !== 'off') {
      const pre = preflightDiagram({
        repoRoot: run,
        base,
        head,
        diff: filtered.diff,
        mode: diagramMode,
      });
      if (!pre.material) {
        log(`diagram (${diagramMode}): skipped (${pre.reason})`);
      } else {
        const initialBudget = computeDiagramBudgetMs(config, Date.now() - startedAt);
        if (!initialBudget) {
          log(`diagram (${diagramMode}): skipped, insufficient remaining timeout budget`);
        } else {
          try {
            stageArchifySchemas(run);
            const diagramModel = config.diagramModel || config.model;
            let diagramPrompt = buildDiagramPrompt({
              bot: config.bot, repo, pr, base, head,
              mode: diagramMode,
              stats: pre.stats,
              preflight: pre.preflight,
              linkedIssues: linkedIssuesText,
            });
            const maxAttempts = 1 + MAX_DIAGRAM_REPAIR_ATTEMPTS;
            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
              const budgetMs = computeDiagramBudgetMs(config, Date.now() - startedAt);
              if (!budgetMs) {
                log(`diagram (${diagramMode}): stopped before attempt ${attempt}, timeout budget exhausted`);
                break;
              }
              const rawDiagram = await runClaude(run, diagramPrompt, config, DIAGRAM_SCHEMA, {
                model: diagramModel,
                timeoutMs: budgetMs,
              });
              const diagramParsed = parseResult<RawDiagramModelOutput>(rawDiagram);
              try {
                const rendered = await renderDiagramBundle(diagramParsed, {
                  repo, pr, base, head,
                  repoRoot: run,
                  mode: diagramMode,
                  stats: pre.stats,
                  allowStoryFallback: attempt === maxAttempts,
                });
                if (rendered.diagram) {
                  diagram = rendered.diagram;
                  const totalBytes = diagram.assets.reduce((sum, a) => sum + utf8Bytes(a.svg), 0);
                  log(`diagram (${diagramMode}): rendered ${diagram.assets.length} SVG(s) (${totalBytes} B)${attempt > 1 ? ` after ${attempt - 1} repair(s)` : ''}`);
                } else {
                  log(`diagram (${diagramMode}): skipped (${rendered.skipped || 'empty'})`);
                }
                break;
              } catch (err) {
                if (attempt < maxAttempts && isRecoverableDiagramError(err)) {
                  const diagText = formatDiagramDiagnostics(err);
                  log(`diagram (${diagramMode}): attempt ${attempt} validation failed, requesting repair: ${err instanceof Error ? err.message : String(err)}`);
                  diagramPrompt = buildDiagramRepairPrompt({
                    bot: config.bot,
                    repo,
                    pr,
                    base,
                    head,
                    mode: diagramMode,
                    previousOutput: diagramParsed,
                    diagnostics: diagText,
                    attempt,
                    maxAttempts,
                  });
                  continue;
                }
                throw err;
              }
            }
          } catch (e) {
            log('diagram failed, continuing without diagram:', e instanceof Error ? e.message : String(e));
          }
        }
      }
    }

    return { diff: filtered.diff, ...finalResult, ...(diagram ? { diagram } : {}) };
  });
}

interface ClaudeEnvelope {
  is_error?: boolean;
  result?: unknown;
  structured_output?: unknown;
}

function runClaude(
  cwd: string,
  prompt: string,
  config: RunnerConfig,
  schema: Record<string, unknown> = RESULT_SCHEMA,
  { model = config.model, timeoutMs = config.timeoutMs }: { model?: string; timeoutMs?: number } = {},
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const args = ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(schema),
      '--allowedTools', ALLOWED_TOOLS, '--disallowedTools', DISALLOWED_TOOLS];
    if (model) args.push('--model', model);
    const env = reviewerEnv(process.env, config.reviewerEnv);
    let isolatedConfigDir: string | null = null;
    if (config.isolateClaudeConfig && !env.CLAUDE_CONFIG_DIR) {
      // Create outside the untrusted PR worktree so a PR cannot pre-populate settings/hooks.
      isolatedConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cfg-'));
      env.CLAUDE_CONFIG_DIR = isolatedConfigDir;
    }
    const cleanupConfigDir = (): void => {
      if (!isolatedConfigDir) return;
      const dir = isolatedConfigDir;
      isolatedConfigDir = null;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    };
    // A .js/.mjs/.ts reviewer (a stand-in, in tests) runs under this Node; a .cmd shim needs a shell.
    const js = /\.[cm]?[jt]s$/i.test(config.claudeBin);
    let p: ReturnType<typeof spawn>;
    try {
      p = spawn(js ? process.execPath : config.claudeBin, js ? [config.claudeBin, ...args] : args,
        { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: /\.(cmd|bat)$/i.test(config.claudeBin) });
    } catch (e) {
      cleanupConfigDir();
      reject(e);
      return;
    }
    let out = '';
    let err = '';
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      fn();
    };
    const t = setTimeout(() => { p.kill(); finish(() => reject(new Error('reviewer timed out'))); }, timeoutMs);
    p.stdout?.on('data', (d: Buffer | string) => { out += d; });
    p.stderr?.on('data', (d: Buffer | string) => { err += d; });
    p.on('error', e => { cleanupConfigDir(); finish(() => reject(e)); });
    p.on('close', code => {
      cleanupConfigDir();
      finish(() => {
        if (code !== 0) return reject(new Error(`reviewer exited ${code}: ${(err || out).slice(-500)}`));
        try {
          const j = JSON.parse(out) as ClaudeEnvelope;
          if (j.is_error) return reject(new Error('reviewer error: ' + String(j.result).slice(0, 300)));
          resolve(j.structured_output || j.result || '');
        } catch { resolve(out); }
      });
    });
    p.stdin?.end(prompt);
  });
}

// The reviewer reads untrusted text (the PR), so it gets only what it needs to run and reach the model:
// never RUNNER_TOKEN, notification targets or anything else from the runner's environment.
const KEEP_ENV = /^(PATH|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|LANG|LC_[A-Z]+|TZ|TERM|HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|ANTHROPIC_[A-Z_]+|CLAUDE_CONFIG_DIR|CLAUDE_CODE_[A-Z_]+|AWS_[A-Z_]+|GOOGLE_[A-Z_]+|CLOUD_ML_REGION)$/i;
export function reviewerEnv(
  src: NodeJS.ProcessEnv | Record<string, string | undefined>,
  extra: readonly string[] = [],
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(src)) {
    if (!KEEP_ENV.test(k) && !extra.includes(k)) continue;
    // A reviewer started from inside another Claude Code session must not attach to it.
    if (/^CLAUDE_CODE_(SESSION|CHILD|MESSAGING|ENTRYPOINT)/i.test(k)) continue;
    env[k] = v;
  }
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  return env;
}
