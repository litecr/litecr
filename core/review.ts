// The checkout reviewer used by the self-hosted and GitHub Actions providers: clones the PR, runs
// the unified Vercel AI SDK agent on it with read-only tools confined to the checkout, and posts
// the result through the shared task logic.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { github } from './github.ts';
import { resolveInsideWorktree, runAgentWithUsage, type RunAgentResult } from './agent.ts';
import { addUsageStats, detectCodingAgent, emptyUsageStats, estimateUsageCostUsd, type UsageStats } from './metrics.ts';
import { buildPrompt, buildThreadPrompt, buildVerifyPrompt, formatDiffStat, INLINE_DIFF_MAX_BYTES, RESULT_SCHEMA, THREAD_SCHEMA, VERIFY_SCHEMA, DIFF_FILE, SINCE_FILE, LOG_FILE } from './prompt.ts';
import { runReviewTask, runControlTask, parseResult, previousStatus } from './task.ts';
import { runThreadTask, threadText } from './thread.ts';
import { previousSection, BASE_MERGED_NOTE } from './history.ts';
import { formatLinkedIssues } from './issues.ts';
import { formatFailedChecks } from './checks.ts';
import { effectivePathFilters, filterDiff, matchPathInstructions, formatPathInstructions } from './repo-config.ts';
import {
  DEFAULT_SHARD_CONCURRENCY,
  mapWithConcurrency,
  mergeShardResults,
  partitionDiffShards,
  scopePreviousForShard,
} from './shard.ts';
import { resolveVerifyMode, selectVerifyCandidates, formatVerifyCandidates, validateVerifyResult, applyVerifyDecisions, computeVerifyBudgetMs } from './verify.ts';
import { resolveDiagramMode, utf8Bytes } from './diagram-shared.ts';
import {
  MAX_DIAGRAM_REPAIR_ATTEMPTS,
  stageArchifySchemas,
  preflightDiagram,
  shouldSkipIncrementalDiagram,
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
  FailedCheckSummary,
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

const ROOT_INSTRUCTION_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'CONTRIBUTING.md',
  '.github/copilot-instructions.md',
  '.github/review-bot.md',
] as const;

const DIR_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md'] as const;

/**
 * Finds repository convention/instruction files that actually exist in the checkout root or
 * ancestor directories of files touched by the PR. Symlink-safe and `.git`-safe via
 * `resolveInsideWorktree`, so the reviewer skips wasted tool turns probing missing files.
 */
export function discoverInstructionFiles(repoRoot: string, touchedFiles: readonly string[]): string[] {
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(repoRoot);
  } catch {
    return [];
  }
  const candidates = new Set<string>(ROOT_INSTRUCTION_FILES);
  const dirs = new Set<string>();
  for (const raw of touchedFiles) {
    const norm = String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '');
    let dir = path.posix.dirname(norm);
    while (dir && dir !== '.' && dir !== '/') {
      if (dirs.has(dir)) break;
      dirs.add(dir);
      for (const name of DIR_INSTRUCTION_FILES) candidates.add(`${dir}/${name}`);
      const parent = path.posix.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  const found: string[] = [];
  for (const rel of candidates) {
    const resolved = resolveInsideWorktree(rootReal, rel);
    if (!resolved.ok) continue;
    try {
      if (fs.statSync(resolved.real).isFile()) found.push(resolved.rel);
    } catch {}
  }
  found.sort();
  return found;
}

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
        const { output } = await runModel(run, prompt, config, THREAD_SCHEMA);
        return parseResult<ThreadModelOutput>(output);
      }),
    });
  }
  return runReviewTask(task, {
    gh,
    config,
    log,
    attempt,
    produce: (pr, previous, repoConfig, linkedIssues, failedChecks) =>
      review(task, pr, previous, repoConfig, linkedIssues, failedChecks || [], token, config, log),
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
  commitsLog: string;
}

/** A throwaway worktree of the PR head with the diff and commit list under .pr-review/; fn({run, base, head, diff, commitsLog}). */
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
    const commitsLog = git(run, ['log', '--no-color', '--format=%H %an%n%B', `${base}..${head}`]);
    fs.writeFileSync(path.join(run, LOG_FILE), commitsLog);
    return await fn({ run, base, head, diff, commitsLog });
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
  failedChecks: FailedCheckSummary[],
  token: string,
  config: RunnerConfig,
  log: LogFn,
): Promise<ReviewProduceResult> {
  const repo = task.repo;
  const startedAt = Date.now();
  return withCheckout(repo, pr, token, config, log, async ({ run, base, head, diff, commitsLog }): Promise<ReviewProduceResult> => {
    const activeFilters = effectivePathFilters(repoConfig);
    const filtered = filterDiff(diff, activeFilters);
    if (activeFilters.length && !filtered.includedFiles.length && filtered.excludedFiles.length) {
      return { skipped: 'all changed files excluded by path_filters', allExcluded: filtered.excludedFiles.length };
    }
    if (filtered.excludedFiles.length) fs.writeFileSync(path.join(run, DIFF_FILE), filtered.diff);

    // What changed since the bot's previous review, when that commit is still in the head's history.
    let sinceDiff: string | null = null;
    let sinceDiffContent: string | null = null;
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
          const filteredSince = filterDiff(rawSince, activeFilters);
          if (rawSince.trim() && !filteredSince.diff.trim() && filteredSince.excludedFiles.length) {
            sinceNote = 'Changes since the last review only touched files excluded by path_filters.';
            sinceDiffContent = '';
          } else {
            fs.writeFileSync(path.join(run, SINCE_FILE), filteredSince.diff);
            sinceDiff = SINCE_FILE;
            sinceDiffContent = filteredSince.diff;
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
    const failedChecksText = formatFailedChecks(failedChecks, head);
    const diffStat = formatDiffStat(filtered.diff);
    const goalpostFreeze = repoConfig?.goalpost_freeze !== false;
    const prevText = previousSection(previous, { head, sinceDiff, sinceNote, rewritten, goalpostFreeze });
    const inlineSinceDiff = sinceDiffContent && sinceDiffContent.trim() && utf8Bytes(sinceDiffContent) <= INLINE_DIFF_MAX_BYTES
      ? sinceDiffContent
      : undefined;
    const fullInlineDiff = filtered.diff.trim() && utf8Bytes(filtered.diff) <= INLINE_DIFF_MAX_BYTES
      ? filtered.diff
      : undefined;
    let totalUsage = emptyUsageStats();
    let stageCostSum = 0;
    let hasStageCost = false;
    const addStageCost = (stageModel: string, stageUsage: UsageStats | undefined): void => {
      const cost = estimateUsageCostUsd(stageModel, stageUsage);
      if (cost !== null) {
        stageCostSum += cost;
        hasStageCost = true;
      }
    };

    const rawShardMax = process.env.REVIEW_SHARD_MAX?.trim();
    const parsedShardMax = rawShardMax ? Number(rawShardMax) : Number.NaN;
    const shards = partitionDiffShards(filtered.diff, {
      minFiles: Number(process.env.REVIEW_SHARD_MIN_FILES) || undefined,
      minBytes: Number(process.env.REVIEW_SHARD_MIN_BYTES) || undefined,
      maxShards: Number.isFinite(parsedShardMax) ? parsedShardMax : undefined,
    });
    const reviewStart = Date.now();
    let parsed: ModelReviewOutput;
    if (shards && shards.length >= 2) {
      log(`sharded review: ${shards.length} shards for ${filtered.includedFiles.length} files`);
      const shardOutputs = await mapWithConcurrency(shards, DEFAULT_SHARD_CONCURRENCY, async shard => {
        const shardFile = `.pr-review/shard-${shard.index + 1}.diff`;
        fs.writeFileSync(path.join(run, shardFile), shard.diff);
        const shardInstructions = formatPathInstructions(matchPathInstructions(repoConfig, shard.files));
        const shardInstructionFiles = discoverInstructionFiles(run, shard.files);
        const shardInlineDiff = shard.diff.trim() && utf8Bytes(shard.diff) <= INLINE_DIFF_MAX_BYTES
          ? shard.diff
          : undefined;
        const { scoped: shardPrevious, otherFindings } = scopePreviousForShard(previous, shard, shards);
        const shardPrevText = previousSection(shardPrevious, { head, sinceDiff, sinceNote, rewritten, goalpostFreeze });
        const otherPrevNote = otherFindings.length
          ? `\nEarlier findings owned by other shards (do NOT repeat in "comments" or evaluate in "previous"): ${otherFindings.slice(0, 15).map(f => `#${f.ref} (${f.path || '?'}${f.line ? ':' + f.line : ''}: ${f.title})`).join('; ')}.`
          : '';
        const shardNote = `Sharded review pass ${shard.index + 1}/${shards.length} (focus area: ${shard.label}; ${shard.files.length} files). `
          + `Review every file in ${shardFile}: ${shard.files.slice(0, 20).join(', ')}${shard.files.length > 20 ? `, ... (+${shard.files.length - 20} more)` : ''}. `
          + `The full PR diff is still available in ${DIFF_FILE} and you may read any file in the checkout to verify cross-module callers and contracts.${otherPrevNote}`;
        const shardPrompt = buildPrompt({
          bot: config.bot,
          repo,
          pr,
          base,
          head,
          diffFile: shardFile,
          shardNote,
          diffStat: formatDiffStat(shard.diff),
          previous: shardPrevText,
          pathInstructions: shardInstructions,
          linkedIssues: linkedIssuesText,
          failedChecks: failedChecksText,
          excludedFiles: filtered.excludedFiles.length,
          instructionFiles: shardInstructionFiles,
          inlineDiff: shardInlineDiff,
          inlineSinceDiff,
        });
        const shardRun = await runModel(run, shardPrompt, config);
        totalUsage = addUsageStats(totalUsage, shardRun.usage);
        addStageCost(config.model, shardRun.usage);
        return parseResult<ModelReviewOutput>(shardRun.output);
      });
      parsed = mergeShardResults(shardOutputs);
    } else {
      const instructionFiles = discoverInstructionFiles(run, filtered.includedFiles);
      const prompt = buildPrompt({
        bot: config.bot, repo, pr, base, head, diffStat,
        previous: prevText,
        pathInstructions, linkedIssues: linkedIssuesText, failedChecks: failedChecksText, excludedFiles: filtered.excludedFiles.length,
        instructionFiles,
        inlineDiff: fullInlineDiff,
        inlineSinceDiff,
      });
      const mainRun = await runModel(run, prompt, config);
      totalUsage = addUsageStats(totalUsage, mainRun.usage);
      addStageCost(config.model, mainRun.usage);
      parsed = parseResult<ModelReviewOutput>(mainRun.output);
    }
    const reviewMs = Date.now() - reviewStart;

    // Prepare verifier and diagram passes up front so any filesystem staging happens before both
    // read-only passes run concurrently against the same checkout.
    const verifyMode = resolveVerifyMode(config, repoConfig);
    const candidates = selectVerifyCandidates(parsed.comments, verifyMode);
    const verifyTimeoutMs = candidates.length ? computeVerifyBudgetMs(config, Date.now() - startedAt) : 0;
    if (candidates.length && !verifyTimeoutMs) {
      log(`verifier (${verifyMode}): skipped, insufficient remaining timeout budget`);
    }

    const diagramMode = resolveDiagramMode({ task, config, repoConfig });
    let diagramPlan: { pre: ReturnType<typeof preflightDiagram> } | null = null;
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
        let skippedIncremental = false;
        if (
          diagramMode === 'auto'
          && task.trigger === 'auto'
          && previous?.lastSha
          && previous.lastSha !== head
          && sinceDiffContent !== null
        ) {
          try {
            const rawPrevDiff = git(run, ['diff', '--no-color', '-U3', `${base}...${previous.lastSha}`]);
            const prevFiltered = filterDiff(rawPrevDiff, activeFilters);
            const incCheck = shouldSkipIncrementalDiagram({
              repoRoot: run,
              base,
              previousSha: previous.lastSha,
              head,
              sinceDiff: sinceDiffContent,
              previousDiff: prevFiltered.diff,
              mode: diagramMode,
              trigger: task.trigger,
            });
            if (incCheck.skip) {
              skippedIncremental = true;
              log(`diagram (${diagramMode}): skipped (${incCheck.reason})`);
            }
          } catch {}
        }
        if (!skippedIncremental) {
          const initialBudget = computeDiagramBudgetMs(config, Date.now() - startedAt);
          if (!initialBudget) {
            log(`diagram (${diagramMode}): skipped, insufficient remaining timeout budget`);
          } else {
            try {
              stageArchifySchemas(run);
              diagramPlan = { pre };
            } catch (e) {
              log('diagram failed, continuing without diagram:', e instanceof Error ? e.message : String(e));
            }
          }
        }
      }
    }

    const runVerifyStage = async (): Promise<{
      finalResult: ModelReviewOutput;
      verifyDropped: number;
      verifyDowngraded: number;
      verifyChecked: number;
      verifyMs: number;
      usage: UsageStats;
      costSum: number;
      hasCost: boolean;
    }> => {
      let stageUsage = emptyUsageStats();
      let stageCost = 0;
      let stageHasCost = false;
      if (!candidates.length || !verifyTimeoutMs) {
        return { finalResult: parsed, verifyDropped: 0, verifyDowngraded: 0, verifyChecked: 0, verifyMs: 0, usage: stageUsage, costSum: 0, hasCost: false };
      }
      const verifyStart = Date.now();
      let finalResult = parsed;
      let verifyDropped = 0;
      let verifyDowngraded = 0;
      let verifyChecked = 0;
      try {
        const verifyModel = config.verifyModel || config.model;
        const verifyPrompt = buildVerifyPrompt({
          bot: config.bot, repo, pr, base, head,
          candidatesText: formatVerifyCandidates(candidates),
          pathInstructions, linkedIssues: linkedIssuesText, failedChecks: failedChecksText,
        });
        const verifyRun = await runModel(run, verifyPrompt, config, VERIFY_SCHEMA, {
          model: verifyModel,
          timeoutMs: verifyTimeoutMs,
        });
        stageUsage = addUsageStats(stageUsage, verifyRun.usage);
        const cost = estimateUsageCostUsd(verifyModel, verifyRun.usage);
        if (cost !== null) { stageCost += cost; stageHasCost = true; }
        const verifyParsed = validateVerifyResult(parseResult<unknown>(verifyRun.output));
        const prevStatuses = previousStatus(previous, parsed.previous);
        const hasOpenPrevious = prevStatuses.some(p => p.status === 'still_present' || p.status === 'unchecked')
          || (previous?.overflow?.length || 0) > 0
          || (previous?.unlistedOpen || 0) > 0;
        const { result: verified, stats } = applyVerifyDecisions(parsed, verifyParsed, candidates, { hasOpenPrevious });
        verifyDropped = stats.dropped;
        verifyDowngraded = stats.downgraded;
        verifyChecked = stats.checked;
        log(
          `verifier (${verifyMode}): checked ${stats.checked}, kept ${stats.kept}, downgraded ${stats.downgraded}, dropped ${stats.dropped}`
          + (stats.strippedSuggestions ? `, stripped ${stats.strippedSuggestions} suggestion(s)` : ''),
        );
        finalResult = verified;
      } catch (e) {
        log('verifier failed, keeping initial findings:', e instanceof Error ? e.message : String(e));
      }
      return {
        finalResult,
        verifyDropped,
        verifyDowngraded,
        verifyChecked,
        verifyMs: Date.now() - verifyStart,
        usage: stageUsage,
        costSum: stageCost,
        hasCost: stageHasCost,
      };
    };

    const runDiagramStage = async (): Promise<{
      diagram: DiagramBundle | null;
      diagramMs: number;
      usage: UsageStats;
      costSum: number;
      hasCost: boolean;
    }> => {
      let stageUsage = emptyUsageStats();
      let stageCost = 0;
      let stageHasCost = false;
      if (!diagramPlan) {
        return { diagram: null, diagramMs: 0, usage: stageUsage, costSum: 0, hasCost: false };
      }
      const { pre } = diagramPlan;
      const diagramStart = Date.now();
      let diagram: DiagramBundle | null = null;
      try {
        const diagramModel = config.diagramModel || config.model;
        let diagramPrompt = buildDiagramPrompt({
          bot: config.bot, repo, pr, base, head,
          mode: diagramMode,
          stats: pre.stats,
          preflight: pre.preflight,
          linkedIssues: linkedIssuesText,
          inlineDiff: fullInlineDiff,
        });
        const maxAttempts = 1 + MAX_DIAGRAM_REPAIR_ATTEMPTS;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          const budgetMs = computeDiagramBudgetMs(config, Date.now() - startedAt);
          if (!budgetMs) {
            log(`diagram (${diagramMode}): stopped before attempt ${attempt}, timeout budget exhausted`);
            break;
          }
          const diagramRun = await runModel(run, diagramPrompt, config, DIAGRAM_SCHEMA, {
            model: diagramModel,
            timeoutMs: budgetMs,
          });
          stageUsage = addUsageStats(stageUsage, diagramRun.usage);
          const cost = estimateUsageCostUsd(diagramModel, diagramRun.usage);
          if (cost !== null) { stageCost += cost; stageHasCost = true; }
          const diagramParsed = parseResult<RawDiagramModelOutput>(diagramRun.output);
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
      return {
        diagram,
        diagramMs: Date.now() - diagramStart,
        usage: stageUsage,
        costSum: stageCost,
        hasCost: stageHasCost,
      };
    };

    const [verifyStage, diagramStage] = await Promise.all([runVerifyStage(), runDiagramStage()]);
    const { finalResult, verifyDropped, verifyDowngraded, verifyChecked, verifyMs } = verifyStage;
    const { diagram, diagramMs } = diagramStage;
    totalUsage = addUsageStats(addUsageStats(totalUsage, verifyStage.usage), diagramStage.usage);
    if (verifyStage.hasCost) { stageCostSum += verifyStage.costSum; hasStageCost = true; }
    if (diagramStage.hasCost) { stageCostSum += diagramStage.costSum; hasStageCost = true; }
    const totalMs = Date.now() - startedAt;
    log(
      `stages: review=${(reviewMs / 1000).toFixed(1)}s verify=${(verifyMs / 1000).toFixed(1)}s diagram=${(diagramMs / 1000).toFixed(1)}s total=${(totalMs / 1000).toFixed(1)}s`
      + ` (tokens in=${totalUsage.inputTokens} out=${totalUsage.outputTokens} cache_read=${totalUsage.cacheReadTokens})`,
    );

    const aiAgent = detectCodingAgent(commitsLog, pr.user?.login);
    return {
      diff: filtered.diff,
      ...(sinceDiffContent !== null ? { sinceDiff: sinceDiffContent } : {}),
      ...finalResult,
      ...(diagram ? { diagram } : {}),
      ...(verifyDropped ? { verifyDropped } : {}),
      ...(verifyDowngraded ? { verifyDowngraded } : {}),
      ...(verifyChecked ? { verifyChecked } : {}),
      usage: totalUsage,
      estCostUsd: hasStageCost ? Number(stageCostSum.toFixed(6)) : null,
      stages: { reviewMs, verifyMs, diagramMs },
      aiAgent,
    };
  });
}

function runModel(
  cwd: string,
  prompt: string,
  config: RunnerConfig,
  schema: Record<string, unknown> = RESULT_SCHEMA,
  { model = config.model, timeoutMs = config.timeoutMs }: { model?: string; timeoutMs?: number } = {},
): Promise<RunAgentResult<unknown>> {
  return runAgentWithUsage({
    cwd,
    prompt,
    schema,
    model,
    env: config.modelEnv,
    maxSteps: config.maxSteps,
    maxTokens: config.maxTokens,
    timeoutMs,
  });
}
