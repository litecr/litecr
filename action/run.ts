#!/usr/bin/env node
// Standalone GitHub Action entrypoint for LiteCR (zero domain, zero Cloudflare Worker, zero GitHub App).
// Reads the GitHub Actions event payload, runs the shared read-only checkout reviewer with GITHUB_TOKEN,
// resolves settled bot threads, optionally publishes PR diagrams, and writes outputs + step summary.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../core/config.ts';
import { github } from '../core/github.ts';
import { missingModelKeyMessage } from '../core/llm.ts';
import { parseCommand } from '../core/repo-config.ts';
import { runTask, checkGitVersion } from '../core/review.ts';
import { DEFAULT_DIAGRAM_BRANCH } from '../core/diagram-shared.ts';
import { publishDiagram, type AssetsGitHubApp, type PublishDiagramResult } from '../worker/src/assets.ts';
import type {
  CheckLevel,
  GitHubClient,
  GraphQLResponse,
  LogFn,
  RunnerConfig,
  TaskExecutionResult,
  TaskPayload,
} from '../core/types.ts';

const PR_ACTIONS = new Set(['opened', 'reopened', 'synchronize', 'ready_for_review']);
const CHECK_LEVELS: ReadonlySet<string> = new Set(['off', 'info', 'strict', 'full']);

export interface ActionEventPayload {
  action?: string;
  pull_request?: {
    number: number;
    draft?: boolean;
    state?: string;
    user?: { login?: string };
    head: { sha: string; repo?: { full_name?: string | null } | null };
    base?: { repo?: { full_name?: string | null } | null };
  };
  repository?: { full_name?: string; private?: boolean };
  comment?: {
    id: number;
    in_reply_to_id?: number | null;
    body?: string | null;
    user?: { login?: string; type?: string } | null;
  };
  issue?: {
    number: number;
    pull_request?: unknown;
  };
  sender?: { login?: string };
}

export interface ActionOptions {
  botSlug: string;
  mention: string;
  authors: string[];
  check: CheckLevel;
  diagramBranch: string;
  resolveThreads: boolean;
  prOverride?: number;
}

export function parseCheckLevel(v: string | undefined): CheckLevel {
  const s = String(v ?? '').trim().toLowerCase() || 'info';
  if (!CHECK_LEVELS.has(s)) throw new Error(`check must be one of off, info, strict, full (got "${v}")`);
  return s as CheckLevel;
}

export function parseBool(v: string | undefined, fallback: boolean): boolean {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return fallback;
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  throw new Error(`expected boolean value (got "${v}")`);
}

export function isForkPullRequest(payload: ActionEventPayload): boolean {
  const baseRepo = payload.repository?.full_name || payload.pull_request?.base?.repo?.full_name;
  const headRepo = payload.pull_request?.head?.repo?.full_name;
  if (!payload.pull_request || !baseRepo) return false;
  if (!headRepo) return true; // deleted fork repo
  return headRepo.toLowerCase() !== baseRepo.toLowerCase();
}

/**
 * Return a human-readable skip reason if GitHub Actions withholds repository secrets
 * for this trigger (fork pull_request / pull_request_review_comment, or dependabot[bot] runs).
 */
export function withheldSecretsReason(
  eventName: string,
  payload: ActionEventPayload,
  env: NodeJS.ProcessEnv,
): string | null {
  if ((env.GITHUB_ACTOR || '').trim().toLowerCase() === 'dependabot[bot]') {
    return 'no model API key available (GitHub does not expose repository Actions secrets to dependabot[bot] workflows)';
  }
  if ((eventName === 'pull_request' || eventName === 'pull_request_review_comment') && isForkPullRequest(payload)) {
    return `no model API key available (GitHub does not expose repository secrets to fork ${eventName} workflows)`;
  }
  return null;
}

export interface ParsedActionEvent {
  task: TaskPayload | null;
  skipReason?: string;
}

/** Translates a GitHub Actions event name + payload into a LiteCR TaskPayload (or null + skipReason). */
export function parseActionEvent(
  eventName: string,
  payload: ActionEventPayload,
  opts: {
    botSlug: string;
    mention?: string;
    authors?: readonly string[];
    verdicts?: boolean;
    diagrams?: boolean;
    repoFallback?: string;
    actorFallback?: string;
    prOverride?: number;
  },
): ParsedActionEvent {
  const repo = payload.repository?.full_name || opts.repoFallback || '';
  if (!repo) return { task: null, skipReason: 'missing repository name in event payload' };

  const handles = [opts.botSlug, opts.mention].filter((h): h is string => Boolean(h && h.trim()));
  const authors = (opts.authors || []).map(a => a.toLowerCase());
  const shared = {
    ...(opts.verdicts ? { verdicts: true } : {}),
    ...(opts.diagrams ? { diagrams: true } : {}),
  };

  if (eventName === 'pull_request' || eventName === 'pull_request_target') {
    if (!payload.action || !PR_ACTIONS.has(payload.action)) {
      return { task: null, skipReason: `ignored pull_request action "${payload.action || ''}"` };
    }
    const pr = payload.pull_request;
    if (!pr) return { task: null, skipReason: 'missing pull_request in event payload' };
    if (pr.draft) return { task: null, skipReason: 'draft pull request' };
    if (pr.state && pr.state !== 'open') return { task: null, skipReason: `pull request state is "${pr.state}"` };
    const author = String(pr.user?.login || '').toLowerCase();
    if (authors.length && !authors.includes(author)) {
      return { task: null, skipReason: `author ${pr.user?.login || 'unknown'} not in authors allowlist` };
    }
    return {
      task: { trigger: 'auto', repo, pr: pr.number, headSha: pr.head.sha, ...shared },
    };
  }

  if (eventName === 'issue_comment') {
    if (payload.action !== 'created') return { task: null, skipReason: `ignored issue_comment action "${payload.action || ''}"` };
    if (!payload.issue?.pull_request) return { task: null, skipReason: 'comment is not on a pull request' };
    if (!payload.comment || payload.comment.user?.type === 'Bot') return { task: null, skipReason: 'comment authored by a bot' };
    const cmd = parseCommand(payload.comment.body, handles);
    if (!cmd) return { task: null, skipReason: 'comment does not contain a LiteCR command' };
    return {
      task: {
        trigger: cmd === 'review' ? 'command' : cmd,
        repo,
        pr: payload.issue.number,
        commentId: payload.comment.id,
        ...shared,
      },
    };
  }

  if (eventName === 'pull_request_review_comment') {
    if (payload.action !== 'created') return { task: null, skipReason: `ignored review comment action "${payload.action || ''}"` };
    if (!payload.comment?.in_reply_to_id || !payload.pull_request) return { task: null, skipReason: 'not a reply in a review thread' };
    if (payload.comment.user?.type === 'Bot') return { task: null, skipReason: 'reply authored by a bot' };
    return {
      task: {
        trigger: 'thread',
        repo,
        pr: payload.pull_request.number,
        commentId: payload.comment.id,
        rootId: payload.comment.in_reply_to_id,
      },
    };
  }

  if (eventName === 'workflow_dispatch') {
    if (!opts.prOverride || !Number.isInteger(opts.prOverride) || opts.prOverride <= 0) {
      return { task: null, skipReason: 'workflow_dispatch requires a positive integer "pr" input' };
    }
    return {
      task: {
        trigger: 'rerun',
        repo,
        pr: opts.prOverride,
        requester: payload.sender?.login || opts.actorFallback || '',
        ...shared,
      },
    };
  }

  return { task: null, skipReason: `unsupported event "${eventName}"` };
}

interface ResolveNodesData {
  nodes?: Array<{
    id?: string;
    isResolved?: boolean;
    pullRequest?: { number?: number; repository?: { nameWithOwner?: string } };
    comments?: { nodes?: Array<{ author?: { login?: string } }> };
  } | null>;
}

/**
 * Resolves review threads judged settled by the reviewer, verifying each thread belongs to this PR
 * and was opened by the bot before mutating.
 */
export async function resolveBotThreads(
  gh: GitHubClient,
  { api, bot, repo, pr, ids }: { api: string; bot: string; repo: string; pr: number; ids: readonly string[] },
): Promise<number> {
  const uniqueIds = [...new Set(ids.map(String).filter(Boolean))].slice(0, 50);
  if (!uniqueIds.length) return 0;
  const gqlUrl = api.replace(/\/$/, '') + '/graphql';
  const res = await gh<GraphQLResponse<ResolveNodesData>>('POST', gqlUrl, {
    body: {
      query: `query($ids: [ID!]!) { nodes(ids: $ids) { ... on PullRequestReviewThread {
        id isResolved pullRequest { number repository { nameWithOwner } } comments(first: 1) { nodes { author { login } } }
      } } }`,
      variables: { ids: uniqueIds },
    },
  });
  if (res?.errors?.length) throw new Error('graphql: ' + res.errors.map(e => e.message).join('; '));
  const botLow = bot.toLowerCase();
  const valid = (res.data?.nodes || []).filter((n): n is NonNullable<typeof n> & { id: string } =>
    Boolean(
      n && n.id && !n.isResolved
      && n.pullRequest?.number === pr
      && n.pullRequest.repository?.nameWithOwner?.toLowerCase() === repo.toLowerCase()
      && [botLow, `${botLow}[bot]`].includes(String(n.comments?.nodes?.[0]?.author?.login || '').toLowerCase()),
    ),
  );
  let resolved = 0;
  for (const node of valid) {
    const mut = await gh<GraphQLResponse<unknown>>('POST', gqlUrl, {
      body: {
        query: 'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }',
        variables: { id: node.id },
      },
    });
    if (mut?.errors?.length) throw new Error('graphql: ' + mut.errors.map(e => e.message).join('; '));
    resolved++;
  }
  return resolved;
}

/** Adapts core's GitHubClient to AssetsGitHubApp so standalone Actions reuse Worker's diagram publisher. */
export function publishActionDiagram(
  gh: GitHubClient,
  {
    token,
    repo,
    pr,
    branch,
    bot,
    api,
    diagram,
    expectedHead,
  }: {
    token: string;
    repo: string;
    pr: number;
    branch: string;
    bot: string;
    api: string;
    diagram: unknown;
    expectedHead?: string | null;
  },
): Promise<PublishDiagramResult> {
  const app: AssetsGitHubApp = {
    request: <T = unknown>(method: string, urlPath: string, opts?: { body?: unknown }) =>
      gh<T>(method, urlPath, opts?.body !== undefined ? { body: opts.body } : {}),
    installationToken: async () => ({ token, exp: Date.now() + 3600_000 }),
    repoInstallation: async () => 1,
  };
  return publishDiagram({
    app,
    installationId: 1,
    repo,
    pr,
    branch,
    bot,
    api,
    diagram,
    expectedHead,
  });
}

export function writeActionOutputs(outputPath: string | undefined, values: Record<string, string>): void {
  if (!outputPath) return;
  const delim = `LITECR_${crypto.randomBytes(8).toString('hex')}`;
  const lines = Object.entries(values).map(([k, v]) => `${k}<<${delim}\n${v}\n${delim}\n`);
  fs.appendFileSync(outputPath, lines.join(''), 'utf8');
}

export function writeStepSummary(summaryPath: string | undefined, markdown: string): void {
  if (!summaryPath) return;
  fs.appendFileSync(summaryPath, markdown.endsWith('\n') ? markdown : markdown + '\n', 'utf8');
}

export function formatSummary(
  task: TaskPayload | null,
  res: TaskExecutionResult,
  extras?: { check?: CheckLevel; resolvedThreads?: number; diagramStatus?: string },
): string {
  const lines = ['### LiteCR Review'];
  if (task) lines.push(`- **Pull Request**: \`${task.repo}#${task.pr}\` (\`${task.trigger}\`)`);
  lines.push(`- **Status**: \`${res.status}\``);
  if (res.verdict) lines.push(`- **Verdict**: \`${res.verdict}\`${extras?.check ? ` (check: \`${extras.check}\`)` : ''}`);
  if (typeof res.findings === 'number') lines.push(`- **Findings**: ${res.findings}`);
  if (res.reviewUrl) lines.push(`- **Review**: ${res.reviewUrl}`);
  if (extras?.resolvedThreads) lines.push(`- **Resolved threads**: ${extras.resolvedThreads}`);
  if (extras?.diagramStatus) lines.push(`- **Diagram**: ${extras.diagramStatus}`);
  if (res.reason) lines.push(`- **Detail**: ${res.reason}`);
  return lines.join('\n') + '\n';
}

function buildActionEnv(env: NodeJS.ProcessEnv): {
  config: RunnerConfig;
  opts: ActionOptions;
  token: string;
} {
  const token = (env.INPUT_GITHUB_TOKEN || env.GITHUB_TOKEN || '').trim();
  if (!token) throw new Error('github_token (or GITHUB_TOKEN) is required');

  const botSlug = (env.INPUT_BOT_SLUG || env.BOT_SLUG || 'github-actions').trim().replace(/^@+/, '');
  const mention = (env.INPUT_MENTION || env.REVIEW_COMMAND_BOT || 'litecr').trim().replace(/^@+/, '');
  const check = parseCheckLevel(env.INPUT_CHECK || env.CHECK);
  const resolveThreads = parseBool(env.INPUT_RESOLVE_THREADS, true);
  const diagramBranch = (env.INPUT_DIAGRAM_BRANCH || env.DIAGRAM_BRANCH || DEFAULT_DIAGRAM_BRANCH).trim();
  const rawTimeoutSec = Number(env.INPUT_TIMEOUT_SEC);
  const timeoutMs = Number.isFinite(rawTimeoutSec) && rawTimeoutSec > 0
    ? Math.floor(rawTimeoutSec * 1000)
    : Number(env.REVIEW_TIMEOUT_MS || 10 * 60 * 1000);
  const rawPr = (env.INPUT_PR || '').trim();
  const prOverride = rawPr ? Number(rawPr) : undefined;
  if (rawPr && (!Number.isInteger(prOverride) || (prOverride ?? 0) <= 0)) {
    throw new Error(`pr input must be a positive integer (got "${rawPr}")`);
  }

  const mergedEnv: Record<string, string | undefined> = {
    ...env,
    BOT_SLUG: botSlug,
    REVIEW_COMMAND_BOT: mention,
    GITHUB_API: env.GITHUB_API || env.GITHUB_API_URL || 'https://api.github.com',
    GITHUB_GIT_BASE: env.GITHUB_GIT_BASE || env.GITHUB_SERVER_URL || 'https://github.com',
    WORK_DIR: env.WORK_DIR || path.join(env.RUNNER_TEMP || os.tmpdir(), 'litecr-action'),
    REVIEW_TIMEOUT_MS: String(timeoutMs),
    ...(env.INPUT_MODEL ? { REVIEW_MODEL: env.INPUT_MODEL } : {}),
    ...(env.INPUT_VERIFY ? { REVIEW_VERIFY: env.INPUT_VERIFY } : {}),
    ...(env.INPUT_VERIFY_MODEL ? { REVIEW_VERIFY_MODEL: env.INPUT_VERIFY_MODEL } : {}),
    ...(env.INPUT_DIAGRAM ? { REVIEW_DIAGRAM: env.INPUT_DIAGRAM } : {}),
    ...(env.INPUT_DIAGRAM_MODEL ? { REVIEW_DIAGRAM_MODEL: env.INPUT_DIAGRAM_MODEL } : {}),
    ...(env.INPUT_AUTHORS ? { REVIEW_AUTHORS: env.INPUT_AUTHORS } : {}),
    ...(env.INPUT_MAX_STEPS ? { REVIEW_MAX_STEPS: env.INPUT_MAX_STEPS } : {}),
  };

  const config = loadConfig(mergedEnv);
  config.via = 'github-action';
  return {
    config,
    opts: {
      botSlug,
      mention,
      authors: config.authors,
      check,
      diagramBranch,
      resolveThreads,
      prOverride,
    },
    token,
  };
}

export interface ExecuteActionDeps {
  runTaskFn?: typeof runTask;
  resolveThreadsFn?: typeof resolveBotThreads;
  publishDiagramFn?: typeof publishActionDiagram;
  checkGitFn?: () => void;
  log?: LogFn;
}

export interface ExecuteActionOutcome {
  exitCode: number;
  result: TaskExecutionResult;
  task: TaskPayload | null;
}

export async function executeAction(
  env: NodeJS.ProcessEnv = process.env,
  deps: ExecuteActionDeps = {},
): Promise<ExecuteActionOutcome> {
  const log: LogFn = deps.log || ((...a: unknown[]) => console.log(new Date().toISOString(), ...a));
  const { config, opts, token } = buildActionEnv(env);

  const eventName = (env.GITHUB_EVENT_NAME || '').trim();
  const eventPath = (env.GITHUB_EVENT_PATH || '').trim();
  if (!eventName) throw new Error('GITHUB_EVENT_NAME is required');
  if (!eventPath || !fs.existsSync(eventPath)) {
    throw new Error(`GITHUB_EVENT_PATH does not exist: ${eventPath || '(unset)'}`);
  }
  const payload = JSON.parse(fs.readFileSync(eventPath, 'utf8')) as ActionEventPayload;

  const parsed = parseActionEvent(eventName, payload, {
    botSlug: opts.botSlug,
    mention: opts.mention,
    authors: opts.authors,
    verdicts: opts.check === 'full',
    diagrams: config.diagram !== 'off',
    repoFallback: env.GITHUB_REPOSITORY,
    actorFallback: env.GITHUB_ACTOR,
    prOverride: opts.prOverride,
  });

  if (!parsed.task) {
    const result: TaskExecutionResult = { status: 'skipped', reason: parsed.skipReason || 'event ignored' };
    log('skipped:', result.reason);
    writeActionOutputs(env.GITHUB_OUTPUT, { status: 'skipped', verdict: '', review_url: '', reason: result.reason || '' });
    writeStepSummary(env.GITHUB_STEP_SUMMARY, formatSummary(null, result, { check: opts.check }));
    return { exitCode: 0, result, task: null };
  }

  const task = parsed.task;
  // Control commands (pause/resume) do not call an LLM and do not need a model API key.
  const needsModel = task.trigger !== 'pause' && task.trigger !== 'resume';
  if (needsModel) {
    const checks: Array<[string, string]> = [['model', config.model]];
    if (config.verify !== 'off' && config.verifyModel) checks.push(['verify_model', config.verifyModel]);
    if (config.diagram !== 'off' && config.diagramModel) checks.push(['diagram_model', config.diagramModel]);
    for (const [label, spec] of checks) {
      const err = missingModelKeyMessage(spec, config.modelEnv);
      if (err) {
        const withheld = withheldSecretsReason(eventName, payload, env);
        if (withheld) {
          const result: TaskExecutionResult = { status: 'skipped', reason: withheld };
          log('skipped:', withheld);
          writeActionOutputs(env.GITHUB_OUTPUT, { status: 'skipped', verdict: '', review_url: '', reason: withheld });
          writeStepSummary(env.GITHUB_STEP_SUMMARY, formatSummary(task, result, { check: opts.check }));
          return { exitCode: 0, result, task };
        }
        throw new Error(`${label}: ${err}`);
      }
    }
    (deps.checkGitFn || checkGitVersion)();
  }

  const attempt = env.GITHUB_RUN_ID ? `gha-${env.GITHUB_RUN_ID}.${env.GITHUB_RUN_ATTEMPT || '1'}` : 'gha';
  log('running', task.trigger, `${task.repo}#${task.pr}`, `model=${config.model}`);
  let result: TaskExecutionResult;
  try {
    result = await (deps.runTaskFn || runTask)(task, { token, config, log, attempt });
  } catch (e) {
    result = { status: 'failed', reason: e instanceof Error ? e.message : String(e) };
  }

  let resolvedThreads = 0;
  let diagramStatus = '';
  if (result.status === 'done') {
    const gh = github({ token, api: config.api, userAgent: config.bot });
    if (opts.resolveThreads && Array.isArray(result.resolve) && result.resolve.length) {
      try {
        resolvedThreads = await (deps.resolveThreadsFn || resolveBotThreads)(gh, {
          api: config.api,
          bot: config.bot,
          repo: task.repo,
          pr: task.pr,
          ids: result.resolve,
        });
        if (resolvedThreads) log(`resolved ${resolvedThreads} settled thread(s)`);
      } catch (e) {
        log(`::warning::Could not resolve settled review threads (requires pull-requests: write and contents: write): ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (result.diagram && config.diagram !== 'off' && !['thread', 'pause', 'resume'].includes(task.trigger)) {
      try {
        const pub = await (deps.publishDiagramFn || publishActionDiagram)(gh, {
          token,
          repo: task.repo,
          pr: task.pr,
          branch: opts.diagramBranch,
          bot: config.bot,
          api: config.api,
          diagram: result.diagram,
          expectedHead: result.head || task.headSha || null,
        });
        diagramStatus = 'skipped' in pub ? `skipped (${pub.skipped})` : `${pub.action} on \`${pub.branch}\``;
        log('diagram:', diagramStatus);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        diagramStatus = `failed (${msg})`;
        log(`::warning::Could not publish PR diagram (requires contents: write): ${msg}`);
      }
    }
  }

  log('result:', result.status, result.verdict || '', result.reason || result.reviewUrl || '');
  writeActionOutputs(env.GITHUB_OUTPUT, {
    status: result.status,
    verdict: result.verdict || '',
    review_url: result.reviewUrl || '',
    reason: result.reason || '',
  });
  writeStepSummary(env.GITHUB_STEP_SUMMARY, formatSummary(task, result, { check: opts.check, resolvedThreads, diagramStatus }));

  if (result.status === 'failed') {
    log(`::error::LiteCR review failed: ${result.reason || 'unknown error'}`);
    return { exitCode: 1, result, task };
  }
  if (result.status === 'done' && (opts.check === 'strict' || opts.check === 'full') && result.verdict === 'blocking') {
    log(`::error::LiteCR found blocking issues (check=${opts.check})${result.reviewUrl ? `: ${result.reviewUrl}` : ''}`);
    return { exitCode: 1, result, task };
  }
  return { exitCode: 0, result, task };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  executeAction()
    .then(({ exitCode }) => process.exit(exitCode))
    .catch(e => {
      console.error(`::error::${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    });
}
