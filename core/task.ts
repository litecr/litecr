// What every provider shares, with no Node-only dependencies (the Worker imports it too): deciding
// whether a task still needs a review, anchoring findings to the diff, and posting the COMMENT review.
// Stateless: whether a head or a command was handled is read from GitHub itself.
import { loadFailedChecks } from './checks.ts';
import { loadPrevious } from './history.ts';
import { loadLinkedIssues } from './issues.ts';
import { buildReviewRoundMetrics } from './metrics.ts';
import {
  loadRepoConfig, autoReviewSkipReason, parseCommand,
  pauseMarker, lastPauseMarker, lastPauseMarkerInfo, controlHandledInComments, isControlSuperseded,
} from './repo-config.ts';
import type {
  AnchoredInlineComment,
  AnchoredLooseComment,
  AnchoredReview,
  FailedCheckSummary,
  GitHubClient,
  GitHubCommentLike,
  GitHubPullRequest,
  GitHubUser,
  GraphQLResponse,
  LinkedIssue,
  LogFn,
  ModelComment,
  ModelPreviousAnswer,
  ModelReviewOutput,
  PauseMarkerInfo,
  PreviousRound,
  PreviousStatusEntry,
  RelatedLocation,
  RepoConfig,
  ReviewDocument,
  ReviewEvent,
  ReviewProduceResult,
  TaskConfig,
  TaskExecutionResult,
  TaskPayload,
  Verdict,
} from './types.ts';

const MARKER = 'pr-review-bot:v1';

interface GitHubReviewSummary {
  id?: number;
  html_url?: string;
  commit_id?: string | null;
  submitted_at?: string;
  body?: string | null;
  user?: GitHubUser | null;
}

interface GitHubReaction {
  user?: GitHubUser | null;
}

function httpStatus(e: unknown): number | undefined {
  if (typeof e === 'object' && e !== null && 'status' in e) {
    const s = (e as { status?: unknown }).status;
    return typeof s === 'number' ? s : undefined;
  }
  return undefined;
}

function commandHandles(config: Pick<TaskConfig, 'bot' | 'commandBot'>): string[] {
  return config.commandBot && config.commandBot.toLowerCase() !== config.bot.toLowerCase()
    ? [config.bot, config.commandBot]
    : [config.bot];
}

export interface RunReviewTaskOptions {
  gh: GitHubClient;
  config: TaskConfig;
  log?: LogFn;
  produce: (
    pr: GitHubPullRequest,
    previous: PreviousRound | null,
    repoConfig: RepoConfig,
    linkedIssues: LinkedIssue[],
    failedChecks?: FailedCheckSummary[],
  ) => Promise<ReviewProduceResult>;
  attempt?: string;
}

export interface PreparedReviewContext {
  pr: GitHubPullRequest;
  head: string;
  repoConfig: RepoConfig;
  previous: PreviousRound | null;
  linkedIssues: LinkedIssue[];
  failedChecks: FailedCheckSummary[];
  startedAt: number;
}

export interface ReviewLifecycleOptions {
  gh: GitHubClient;
  config: TaskConfig;
  log?: LogFn;
  attempt?: string;
  /**
   * Whether `wait_for_checks` may block-poll inside `prepareReviewContext`.
   * Defaults to true for checkout runners; pass false in Cloudflare Workers DO alarms
   * so check polling cannot exhaust the 50-subrequest limit or stall other queued runs.
   */
  allowCheckWait?: boolean;
}

/**
 * Runs the pre-review checks and loads base-branch repo config, previous rounds, and linked issues.
 * Returns either a terminal `skipped` result or the `PreparedReviewContext` needed for producing & finalizing.
 */
export async function prepareReviewContext(
  task: TaskPayload,
  { gh, config, log = () => {}, allowCheckWait = true }: Omit<ReviewLifecycleOptions, 'attempt'>,
): Promise<TaskExecutionResult | PreparedReviewContext> {
  const startedAt = Date.now();
  const pr = await gh<GitHubPullRequest>('GET', `/repos/${task.repo}/pulls/${task.pr}`);
  const head = pr.head.sha;
  if (pr.state !== 'open') return { status: 'skipped', reason: 'closed', head };
  // An auto task is for one head; once the PR moved on, the newer head's own task reviews it.
  if (task.trigger === 'auto' && task.headSha && task.headSha !== head) return { status: 'skipped', reason: 'superseded by a newer head', head };

  if (task.trigger === 'rerun') {
    // The Check that was re-run belongs to one commit; once the PR moved on, the new head has its own.
    if (task.headSha && task.headSha !== head) return { status: 'skipped', reason: 'superseded by a newer head', head };
    // "Re-run" on the bot's Check: reviews the current head again, if the requester may.
    if (!task.requester || !(await canCommand(gh, task.repo, { login: task.requester, type: 'User' }))) {
      return { status: 'skipped', reason: `re-run by ${task.requester} without write access`, head };
    }
  } else if (task.trigger === 'command') {
    const c = await gh<GitHubCommentLike & { created_at: string }>('GET', `/repos/${task.repo}/issues/comments/${task.commentId}`);
    if (parseCommand(c.body, commandHandles(config)) !== 'review') return { status: 'skipped', reason: 'not a review command', head };
    // A command is answered once the bot has posted any review after it.
    if (await reviewedSince(gh, task.repo, task.pr, c.created_at, config.botLogin)) return { status: 'skipped', reason: 'command already answered', head };
    if (!(await canCommand(gh, task.repo, c.user))) return { status: 'skipped', reason: `command from ${c.user?.login} without write access`, head };
    const eyes = await gh<GitHubReaction[]>('GET', `/repos/${task.repo}/issues/comments/${task.commentId}/reactions?content=eyes&per_page=100`);
    if (!eyes.some(r => r.user?.login === config.botLogin)) {
      await gh('POST', `/repos/${task.repo}/issues/comments/${task.commentId}/reactions`, { body: { content: 'eyes' } })
        .catch(e => log('reaction failed', e instanceof Error ? e.message : String(e)));
    }
  } else {
    if (pr.draft) return { status: 'skipped', reason: 'draft', head };
    if (config.authors.length && !config.authors.includes(String(pr.user?.login).toLowerCase())) {
      return { status: 'skipped', reason: `author ${pr.user?.login} not in REVIEW_AUTHORS`, head };
    }
    if (await reviewedHead(gh, task.repo, task.pr, head, config.botLogin)) return { status: 'skipped', reason: 'head already reviewed', head };
  }

  // Load repo config from the base commit (never the untrusted PR head).
  const repoConfig = await loadRepoConfig(gh, task.repo, pr.base?.sha || pr.base?.ref, log);
  if (task.trigger === 'auto') {
    const skip = autoReviewSkipReason(pr, repoConfig);
    if (skip) return { status: 'skipped', reason: skip, head };
  }

  // Without the previous round the review would drop the findings it carries, so a failed read fails the
  // task (it is retried) instead of posting.
  let previous: PreviousRound | null;
  try { previous = await loadPrevious(gh, config, task.repo, task.pr); }
  catch (e) { throw new Error('could not read the previous round: ' + (e instanceof Error ? e.message : String(e))); }
  if (task.trigger === 'auto' && await isPaused(gh, config, task.repo, task.pr)) {
    return { status: 'skipped', reason: 'paused', head };
  }

  const [linkedIssues, failedChecks] = await Promise.all([
    loadLinkedIssues(gh, config, task.repo, task.pr, log),
    loadFailedChecks(gh, task.repo, head, {
      excludeNames: ['pr-review-bot', config.bot, config.botLogin, config.commandBot || ''].filter(Boolean),
      waitTimeoutMs: allowCheckWait ? (repoConfig.wait_for_checks ?? 0) * 1000 : 0,
      log,
    }),
  ]);
  return { pr, head, repoConfig, previous, linkedIssues, failedChecks, startedAt };
}

/**
 * Finalizes a produced review: revision fence, diff anchoring, posting to GitHub, thread resolution
 * candidates, and round metrics. Shared by both single-pass `runReviewTask` and staged Worker runs.
 */
export async function finalizeReviewTask(
  task: TaskPayload,
  prepared: PreparedReviewContext,
  rawOut: ReviewProduceResult,
  { gh, config, log = () => {}, attempt = '' }: ReviewLifecycleOptions,
): Promise<TaskExecutionResult> {
  const { pr, head, previous, startedAt } = prepared;
  let out = rawOut;
  if ('skipped' in out && out.skipped) {
    // Auto reviews skip quietly when path_filters exclude everything; explicit commands/re-runs post a
    // short review so the requester gets a visible answer and reconciliation does not re-queue the command.
    if (out.allExcluded && task.trigger !== 'auto') {
      const n = Number(out.allExcluded);
      out = {
        diff: '',
        summary: `All ${n} changed ${n === 1 ? 'file is' : 'files are'} excluded by \`.github/review-bot.yml\` \`path_filters\`.`,
        comments: [],
        previous: [],
        validation: 'No files remained after applying path_filters from .github/review-bot.yml on the base branch.',
      };
    } else {
      return { status: 'skipped', reason: String(out.skipped), head };
    }
  }
  const produced = out as Exclude<ReviewProduceResult, { skipped: string }>;

  // Revision fence: a push during an auto review makes it stale; the new head has its own task.
  const now = await gh<GitHubPullRequest>('GET', `/repos/${task.repo}/pulls/${task.pr}`);
  if (now.state !== 'open') return { status: 'skipped', reason: 'closed during the review', head };
  // A command asked for a review and gets this complete one even if a push came in meanwhile (drafts and
  // other authors have no auto task to take over).
  if (task.trigger === 'auto' && now.head.sha !== head) return { status: 'skipped', reason: 'superseded by a push during the review', head };

  const freezeEnabled = prepared.repoConfig?.goalpost_freeze !== false
    && Boolean(previous?.lastSha && previous.lastSha !== head)
    && produced.sinceDiff != null;
  const frozen = applyGoalpostFreeze(produced.comments, produced.sinceDiff, freezeEnabled);
  if (frozen.frozenCount > 0) {
    log(`goalpost freeze: downgraded ${frozen.frozenCount} blocking finding(s) on untouched lines to note`);
  }

  const result: ReviewDocument = {
    ...anchor({ ...produced, comments: frozen.comments }, head),
    previous: previousStatus(previous, produced.previous),
    overflow: previous?.overflow || [],
    unlistedOpen: previous?.unlistedOpen || 0,
    moreThreads: !!previous?.moreThreads,
    validation: String(produced.validation || ''),
    footer: [config.via, config.model].filter(Boolean).join(' · '),
    marker: `${MARKER} task=${task.id ?? '-'} attempt=${attempt || '-'} head=${head}`,
  };
  // Another review of this PR may have been posted while this one ran (a command next to an auto review):
  // keep the off-diff findings its hidden block carries, so they are not lost to this newer post.
  try {
    const latest = await loadPrevious(gh, config, task.repo, task.pr);
    if (latest && latest.latestAt !== previous?.latestAt) {
      const key = (f: { path?: string | null; line?: number | null; title?: string }): string => `${f.path}|${f.line}|${f.title}`;
      const have = new Set([
        ...result.loose.map(c => key({ path: c.path, line: Number(c.line) || null, title: firstLine(c.body) })),
        ...(previous?.block || []).map(key),
        ...(result.overflow || []).map(key),
      ]);
      result.overflow = [...(result.overflow || []), ...latest.block.filter(f => !have.has(key(f)))];
    }
  } catch (e) { log('could not re-read reviews before posting', e instanceof Error ? e.message : String(e)); }
  const posted = await postReview(gh, task.repo, pr, result, config, { verdicts: !!task.verdicts });
  log('posted review', posted.html_url || posted.id);
  // Threads of earlier findings now judged fixed or withdrawn get resolved, so open threads stay the
  // unsettled ones (and keep fitting in the next round).
  // Resolving needs Contents: write, which runners never get: the Worker resolves the threads reported here.
  const resolve: string[] = [];
  for (const p of result.previous || []) {
    if (p.status !== 'fixed' && p.status !== 'withdrawn') continue;
    const f = previous?.findings.find(x => x.ref === p.ref);
    if (f?.threadId && !f.resolved) resolve.push(f.threadId);
  }
  const verdict = verdictOf(result);
  const metrics = buildReviewRoundMetrics({
    pr,
    head,
    diff: produced.diff,
    produced,
    comments: [...result.comments, ...result.loose],
    previous: result.previous,
    verdict,
    verifyDropped: produced.verifyDropped,
    verifyDowngraded: produced.verifyDowngraded,
    verifyChecked: produced.verifyChecked,
    durationMs: Date.now() - startedAt,
    model: config.model,
    reviewUrl: posted.html_url,
    reviewedAt: Date.now(),
    usage: produced.usage,
    ...(produced.estCostUsd !== undefined ? { estCostUsd: produced.estCostUsd } : {}),
    stages: produced.stages,
    aiAgent: produced.aiAgent,
  });
  return {
    status: 'done',
    reviewId: posted.id,
    reviewUrl: posted.html_url,
    head,
    findings: result.comments.length + result.loose.length,
    resolve,
    verdict,
    metrics,
    ...(produced.diagram ? { diagram: produced.diagram } : {}),
  };
}

/**
 * Runs one task. `produce(pr, previous, repoConfig, linkedIssues)` does the actual reviewing and returns the
 * model's answer with the diff it reviewed: {diff, summary, comments, previous, validation} (or {skipped: reason}).
 * `previous` is what the bot said in earlier rounds (core/history.ts), or null.
 * `attempt` (e.g. "12.0") goes into the hidden marker.
 */
export async function runReviewTask(
  task: TaskPayload,
  { gh, config, log = () => {}, produce, attempt = '' }: RunReviewTaskOptions,
): Promise<TaskExecutionResult> {
  const prep = await prepareReviewContext(task, { gh, config, log });
  if ('status' in prep) return prep;
  log('reviewing', `${task.repo}#${task.pr}@${prep.head.slice(0, 7)}`, task.trigger);
  const out = await produce(prep.pr, prep.previous, prep.repoConfig, prep.linkedIssues, prep.failedChecks);
  return finalizeReviewTask(task, prep, out, { gh, config, log, attempt });
}

async function canCommand(gh: GitHubClient, repo: string, user?: { login?: string; type?: string } | null): Promise<boolean> {
  if (!user?.login || user.type === 'Bot') return false;
  try {
    const p = await gh<{ permission?: string }>('GET', `/repos/${repo}/collaborators/${encodeURIComponent(user.login)}/permission`);
    return ['admin', 'maintain', 'write'].includes(p.permission ?? '');
  } catch (e) {
    const st = httpStatus(e);
    if (st === 404 || st === 403) return false;
    throw e;
  }
}

async function botReviews(
  gh: GitHubClient,
  repo: string,
  pr: number,
  botLogin: string,
  pred: (r: GitHubReviewSummary) => boolean,
): Promise<boolean> {
  for (let page = 1; page <= 10; page++) {
    const rs = await gh<GitHubReviewSummary[]>('GET', `/repos/${repo}/pulls/${pr}/reviews?per_page=100&page=${page}`);
    // A reply in a review thread is also a review on GitHub, with an empty body: only real reviews count.
    if (rs.some(r => r.user?.login === botLogin && String(r.body || '').trim() && pred(r))) return true;
    if (rs.length < 100) return false;
  }
  return false;
}

export const reviewedHead = (gh: GitHubClient, repo: string, pr: number, head: string, botLogin: string): Promise<boolean> =>
  botReviews(gh, repo, pr, botLogin, r => r.commit_id === head);

export const reviewedSince = (gh: GitHubClient, repo: string, pr: number, at: string, botLogin: string): Promise<boolean> =>
  botReviews(gh, repo, pr, botLogin, r => Date.parse(r.submitted_at || '') > Date.parse(at));

const COMMENTS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $before: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      comments(last: 100, before: $before) {
        pageInfo { hasPreviousPage startCursor }
        nodes { author { login } body createdAt }
      }
    }
  }
}`;

interface CommentsQueryData {
  repository?: {
    pullRequest?: {
      comments?: {
        pageInfo?: { hasPreviousPage?: boolean; startCursor?: string | null };
        nodes?: GitHubCommentLike[];
      } | null;
    } | null;
  } | null;
}

function isBotLogin(bot: string): (login: string | null | undefined) => boolean {
  const b = String(bot || '').toLowerCase();
  return login => { const l = String(login || '').toLowerCase(); return l === b || l === `${b}[bot]`; };
}

async function scanPrComments<T>(
  gh: GitHubClient,
  config: Pick<TaskConfig, 'api'>,
  repo: string,
  number: number,
  maxPages: number,
  check: (nodes: GitHubCommentLike[]) => T | null,
): Promise<T | null> {
  const [owner, name] = repo.split('/');
  const url = config.api.replace(/\/$/, '') + '/graphql';
  let before: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const r: GraphQLResponse<CommentsQueryData> = await gh<GraphQLResponse<CommentsQueryData>>('POST', url, {
      body: { query: COMMENTS_QUERY, variables: { owner, name, number, before } },
    });
    if (r?.errors?.length) throw new Error('graphql: ' + r.errors.map(e => e.message).join('; '));
    const conn = r?.data?.repository?.pullRequest?.comments ?? null;
    if (!conn) return null;
    const hit = check(conn.nodes || []);
    if (hit !== null) return hit;
    if (!conn.pageInfo?.hasPreviousPage) return null;
    before = conn.pageInfo.startCursor ?? null;
  }
  return null;
}

/** Whether automatic reviews are currently paused on this PR (read from the bot's own marker comments). */
export async function isPaused(
  gh: GitHubClient,
  config: Pick<TaskConfig, 'api' | 'bot'>,
  repo: string,
  prNumber: number,
): Promise<boolean> {
  const isBot = isBotLogin(config.bot);
  const hit = await scanPrComments(gh, config, repo, prNumber, 10, nodes => lastPauseMarker(nodes, isBot));
  return hit === true;
}

async function controlState(
  gh: GitHubClient,
  config: Pick<TaskConfig, 'api' | 'bot'>,
  repo: string,
  prNumber: number,
  commentId: number | string,
): Promise<{ handled: boolean; latest: PauseMarkerInfo | null }> {
  const isBot = isBotLogin(config.bot);
  let latest: PauseMarkerInfo | null = null;
  let handled = false;
  await scanPrComments<boolean>(gh, config, repo, prNumber, 3, nodes => {
    if (!latest) latest = lastPauseMarkerInfo(nodes, isBot);
    if (controlHandledInComments(nodes, commentId, isBot)) { handled = true; return true; }
    // Once we have seen a newer marker, no older page can change the outcome.
    if (latest) return true;
    return null;
  });
  return { handled, latest };
}

/** Handles `@<bot> pause` and `@<bot> resume` comments statelessly (authorized writers only). */
export async function runControlTask(
  task: TaskPayload,
  { gh, config, log = () => {} }: { gh: GitHubClient; config: TaskConfig; log?: LogFn },
): Promise<TaskExecutionResult> {
  const want = task.trigger;
  if (want !== 'pause' && want !== 'resume') return { status: 'skipped', reason: `unknown control trigger ${want}` };
  const pr = await gh<GitHubPullRequest>('GET', `/repos/${task.repo}/pulls/${task.pr}`);
  if (pr.state !== 'open') return { status: 'skipped', reason: 'closed' };
  const c = await gh<GitHubCommentLike>('GET', `/repos/${task.repo}/issues/comments/${task.commentId}`);
  if (parseCommand(c.body, commandHandles(config)) !== want) return { status: 'skipped', reason: `not a ${want} command` };
  if (!(await canCommand(gh, task.repo, c.user))) return { status: 'skipped', reason: `command from ${c.user?.login} without write access` };
  const { handled, latest } = await controlState(gh, config, task.repo, task.pr, task.commentId ?? 0);
  if (handled) return { status: 'skipped', reason: 'command already handled' };
  if (isControlSuperseded(c, latest)) return { status: 'skipped', reason: 'superseded by a newer pause/resume' };

  const eyes = await gh<GitHubReaction[]>('GET', `/repos/${task.repo}/issues/comments/${task.commentId}/reactions?content=eyes&per_page=100`);
  if (!eyes.some(r => r.user?.login === config.botLogin)) {
    await gh('POST', `/repos/${task.repo}/issues/comments/${task.commentId}/reactions`, { body: { content: 'eyes' } })
      .catch(e => log('reaction failed', e instanceof Error ? e.message : String(e)));
  }
  const paused = want === 'pause';
  const mention = config.commandBot || config.bot;
  const msg = paused
    ? `Automatic reviews are paused on this PR. Comment \`@${mention} review\` for a one-off review, or \`@${mention} resume\` to resume.\n${pauseMarker(true, task.commentId)}`
    : `Automatic reviews resumed on this PR. Comment \`@${mention} review\` to review the current head now.\n${pauseMarker(false, task.commentId)}`;
  await gh('POST', `/repos/${task.repo}/issues/${task.pr}/comments`, { body: { body: msg } });
  log(paused ? 'paused' : 'resumed', `${task.repo}#${task.pr}`);
  return { status: 'done', paused };
}

// Model text must not be able to pass for the bot's own marker.
const defang = (s: unknown): string => String(s ?? '').replace(/pr-review-bot:v1/gi, 'pr-review-bot\u200b:v1');

const MAX_SUGGESTION_CHARS = 4000;
const MAX_SUGGESTION_LINES = 40;
const MAX_AGENT_PROMPT_CHARS = 4000;
const MAX_AGENT_PROMPT_LINES = 60;

// Hunks (new-file numbering) per file: each hunk is a Set of valid RIGHT-side line numbers.
// Multi-line comments (start_line..line) must lie inside the same hunk for GitHub to accept them.
export function diffHunks(diff: string): Record<string, Set<number>[]> {
  const hunks: Record<string, Set<number>[]> = {};
  let file: string | null = null;
  let cur: Set<number> | null = null;
  let n = 0;
  for (const l of String(diff || '').split('\n')) {
    if (l.startsWith('+++ ')) {
      file = l.startsWith('+++ b/') ? l.slice(6) : null;
      cur = null;
      if (file) hunks[file] ||= [];
      continue;
    }
    if (l.startsWith('--- ') || l.startsWith('diff --git')) continue;
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) {
      n = Number(h[1]);
      cur = file ? new Set<number>() : null;
      if (file && cur) hunks[file].push(cur);
      continue;
    }
    if (!cur) continue;
    if (l.startsWith('+') || l.startsWith(' ')) { cur.add(n); n++; }
  }
  return hunks;
}

// Lines (new-file numbering) a review comment may anchor to: added and context lines inside hunks.
export function diffLines(diff: string): Record<string, Set<number>> {
  const hunks = diffHunks(diff);
  const valid: Record<string, Set<number>> = {};
  for (const [file, list] of Object.entries(hunks)) {
    const set = new Set<number>();
    for (const h of list) for (const n of h) set.add(n);
    valid[file] = set;
  }
  return valid;
}

function maxBacktickRun(s: string): number {
  let max = 0;
  for (const m of s.matchAll(/`+/g)) if (m[0].length > max) max = m[0].length;
  return max;
}

/**
 * Formats a replacement snippet as a GitHub committable `suggestion` block (or a plain fenced code
 * block when `asSuggestion` is false, e.g. when a multi-line range had to be downgraded to a single line).
 * Uses a fence longer than any backtick sequence in the snippet so nested triple backticks stay intact.
 */
export function formatSuggestion(suggestion: unknown, { asSuggestion = true }: { asSuggestion?: boolean } = {}): string {
  if (typeof suggestion !== 'string') return '';
  let code = suggestion.replace(/\r\n?/g, '\n');
  // Strip a single trailing newline models commonly emit so GitHub does not insert an extra blank line.
  // Keep a literal "\n" distinct from "" ("" deletes the targeted line(s); "\n" replaces with a blank line).
  if (code.length > 1 && code.endsWith('\n')) code = code.slice(0, -1);
  if (code.length > MAX_SUGGESTION_CHARS) return '';
  if (code.split('\n').length > MAX_SUGGESTION_LINES) return '';
  const safe = defang(code);
  // Never emit a suggestion block if defang altered the snippet (it inserts a zero-width space
  // that one-click "Commit suggestion" or copy-paste would silently put into source code).
  if (safe !== code) return '';
  // An empty suggestion only has meaning as a GitHub deletion block; never emit an empty plain code fence.
  if (safe === '' && !asSuggestion) return '';
  const fence = '`'.repeat(Math.max(3, maxBacktickRun(safe) + 1));
  const lang = asSuggestion ? 'suggestion' : '';
  if (safe === '') return `${fence}${lang}\n${fence}`;
  if (safe === '\n') return `${fence}${lang}\n\n${fence}`;
  return `${fence}${lang}\n${safe}\n${fence}`;
}

/**
 * Formats a self-contained fix prompt for coding agents inside a collapsible `<details>` block.
 * Wraps the text in a fenced block longer than any backtick run inside it so GitHub shows a
 * one-click Copy button and embedded HTML such as `</details>` cannot break out of the disclosure.
 */
export function formatAgentPrompt(agentPrompt: unknown): string {
  if (typeof agentPrompt !== 'string') return '';
  const text = agentPrompt.replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  if (text.length > MAX_AGENT_PROMPT_CHARS) return '';
  if (text.split('\n').length > MAX_AGENT_PROMPT_LINES) return '';
  const safe = defang(text);
  // Never emit a copyable agent prompt if defang altered it with a zero-width space.
  if (safe !== text) return '';
  const fence = '`'.repeat(Math.max(3, maxBacktickRun(safe) + 1));
  return `<details>\n<summary>🤖 Prompt for AI agents</summary>\n\n${fence}text\n${safe}\n${fence}\n\n</details>`;
}

const MAX_RELATED_LOCATIONS = 10;

export function sanitizeRelatedLocations(
  locs: readonly RelatedLocation[] | null | undefined,
  primaryPath?: string | null,
  primaryLine?: number | null,
): RelatedLocation[] {
  if (!Array.isArray(locs) || !locs.length) return [];
  const primaryKey = primaryPath && primaryLine ? `${primaryPath}:${primaryLine}` : '';
  const seen = new Set<string>(primaryKey ? [primaryKey] : []);
  const out: RelatedLocation[] = [];
  for (const item of locs) {
    if (!item || typeof item !== 'object') continue;
    const p = defang(String(item.path ?? '')).replace(/[`\r\n]/g, '').trim().replace(/^(?:\.\/|\/)+/, '');
    const ln = Number(item.line);
    if (!p || !Number.isInteger(ln) || ln <= 0) continue;
    const key = `${p}:${ln}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path: p, line: ln });
    if (out.length >= MAX_RELATED_LOCATIONS) break;
  }
  return out;
}

export function formatRelatedLocations(locs: readonly RelatedLocation[] | null | undefined): string {
  if (!Array.isArray(locs) || !locs.length) return '';
  return `Also affects: ${locs.map(l => `\`${l.path}:${l.line}\``).join(', ')}`;
}

/**
 * Follow-up goalpost freeze: when reviewing a subsequent commit with a complete `since-last.diff`,
 * any NEW "blocking" finding anchored outside the lines touched since the previous review is
 * downgraded to a non-blocking "note" so the bot does not move the goalposts on untouched code.
 */
export function applyGoalpostFreeze(
  comments: readonly ModelComment[] | null | undefined,
  sinceDiff: string | null | undefined,
  enabled: boolean,
): { comments: ModelComment[]; frozenCount: number } {
  const list = Array.isArray(comments) ? comments : [];
  if (!enabled || sinceDiff == null || !list.length) {
    return { comments: [...list], frozenCount: 0 };
  }
  const changed = diffLines(sinceDiff);
  let frozenCount = 0;
  const next = list.map(c => {
    if (!c || c.severity === 'note') return c;
    const fileLines = c.path ? changed[c.path] : undefined;
    const line = Number(c.line);
    const startLine = c.start_line != null && c.start_line !== '' ? Number(c.start_line) : null;
    let inSince = false;
    if (fileLines) {
      if (Number.isInteger(line) && fileLines.has(line)) inSince = true;
      else if (startLine != null && Number.isInteger(startLine)) {
        if (fileLines.has(startLine)) inSince = true;
        else if (Number.isInteger(line) && startLine < line) {
          for (const changedLine of fileLines) {
            if (changedLine >= startLine && changedLine <= line) {
              inSince = true;
              break;
            }
          }
        }
      }
    }
    if (!inSince && c.related_locations?.length) {
      const related = sanitizeRelatedLocations(c.related_locations, c.path, Number.isInteger(line) ? line : null);
      inSince = related.some(loc => Boolean(changed[loc.path]?.has(loc.line)));
    }
    if (inSince) return c;
    frozenCount++;
    return { ...c, severity: 'note' };
  });
  return { comments: next, frozenCount };
}

function appendCommentExtras(
  body: unknown,
  {
    suggestion = null,
    agentPrompt = null,
    relatedLocations = [],
    asSuggestion = true,
  }: {
    suggestion?: string | null;
    agentPrompt?: string | null;
    relatedLocations?: readonly RelatedLocation[];
    asSuggestion?: boolean;
  } = {},
): string {
  const raw = String(body ?? '');
  let text = defang(raw);
  const hadHandwritten = /^`{3,}\s*suggestion\b/m.test(text);
  // Disarm any hand-written suggestion fence when downgraded from multi-line or when defang altered body
  // so one-click apply can never commit a zero-width space or apply multi-line code to a single line.
  if (!asSuggestion || text !== raw) text = text.replace(/^(`{3,})\s*suggestion\b/gm, '$1');
  if (relatedLocations.length && !/^Also affects:/m.test(text)) {
    const relLine = formatRelatedLocations(relatedLocations);
    if (relLine) text = `${text.trimEnd()}\n\n${relLine}`;
  }
  if (typeof suggestion === 'string' && !hadHandwritten) {
    const block = formatSuggestion(suggestion, { asSuggestion });
    if (block) text = `${text.trimEnd()}\n\n${block}`;
  }
  if (typeof agentPrompt === 'string' && !/<summary>\s*[^<\n]*Prompt for AI agents/i.test(text)) {
    const promptBlock = formatAgentPrompt(agentPrompt);
    if (promptBlock) text = `${text.trimEnd()}\n\n${promptBlock}`;
  }
  return text;
}

/** Splits the model's findings into inline comments (on a diff line/hunk) and the rest. */
export function anchor(
  { diff, summary, comments }: { diff: string; summary?: string; comments?: readonly ModelComment[] | null },
  head: string,
): AnchoredReview {
  const hunks = diffHunks(diff);
  const inline: AnchoredInlineComment[] = [];
  const loose: AnchoredLooseComment[] = [];
  for (const c of comments || []) {
    const line = Number(c.line);
    const severity = c.severity === 'note' ? 'note' : 'blocking';
    const rawBody = String(c.body ?? '');
    const suggestion = typeof c.suggestion === 'string' ? c.suggestion : null;
    const agentPrompt = typeof c.agent_prompt === 'string' ? c.agent_prompt : null;
    const relatedLocations = sanitizeRelatedLocations(c.related_locations, c.path, Number.isInteger(line) ? line : null);
    const hunk = c.path && Number.isInteger(line) ? (hunks[c.path] || []).find(h => h.has(line)) : null;
    if (hunk && c.path) {
      const rawStart = c.start_line != null && c.start_line !== '' ? Number(c.start_line) : null;
      const wantsMulti = rawStart != null && rawStart !== line;
      const validMulti = wantsMulti && Number.isInteger(rawStart) && rawStart > 0 && rawStart < line && hunk.has(rawStart);
      // Never attach a multi-line suggestion to a single line if its start_line was invalid/cross-hunk;
      // render it as a plain fenced block instead so one-click apply cannot corrupt surrounding lines.
      const asSuggestion = !wantsMulti || validMulti;
      const entry: AnchoredInlineComment = {
        path: c.path,
        line,
        side: 'RIGHT',
        ...(validMulti ? { start_line: rawStart, start_side: 'RIGHT' as const } : {}),
        body: appendCommentExtras(rawBody, { suggestion, agentPrompt, relatedLocations, asSuggestion }),
        rawBody,
        suggestion,
        agentPrompt,
        ...(relatedLocations.length ? { relatedLocations } : {}),
        severity,
        ...(c.category ? { category: String(c.category) } : {}),
      };
      inline.push(entry);
    } else {
      loose.push({ ...c, body: rawBody, severity, ...(relatedLocations.length ? { related_locations: relatedLocations } : {}) });
    }
  }
  return { summary: String(summary || ''), comments: inline, loose, head };
}

export interface VerdictInput {
  comments: readonly Pick<AnchoredInlineComment, 'severity'>[];
  loose: readonly Pick<AnchoredLooseComment, 'severity'>[];
  previous?: readonly Pick<PreviousStatusEntry, 'status' | 'severity'>[];
  overflow?: readonly unknown[];
  unlistedOpen?: number;
}

/** blocking: something must be fixed (new or still present, or not re-checked); notes: only minor; clean. */
export function verdictOf(r: VerdictInput): Verdict {
  const all = [...r.comments, ...r.loose];
  const open = (r.previous || []).filter(p => p.status === 'still_present' || p.status === 'unchecked');
  if (all.some(c => c.severity !== 'note') || open.some(p => p.severity !== 'note') || (r.overflow || []).length || r.unlistedOpen) return 'blocking';
  if (all.length || open.length) return 'notes';
  return 'clean';
}

/** Earlier findings with the status the model gave them; those it did not cover are "unchecked". */
export function previousStatus(
  prev: PreviousRound | null | undefined,
  answers: readonly ModelPreviousAnswer[] | null | undefined,
): PreviousStatusEntry[] {
  if (!prev?.findings?.length) return [];
  const by = new Map((answers || []).map(a => [Number(a.ref), a]));
  return prev.findings.map(f => {
    const a = by.get(f.ref);
    const rawStatus = a?.status;
    const status: PreviousStatusEntry['status'] =
      rawStatus === 'fixed' || rawStatus === 'still_present' || rawStatus === 'withdrawn'
        ? rawStatus
        : 'unchecked';
    return {
      ref: f.ref,
      path: f.path,
      line: f.line,
      title: f.title,
      status,
      note: String(a?.note || ''),
      inBody: !!f.inBody,
      severity: f.severity,
      ...(f.related?.length ? { related: f.related } : {}),
    };
  });
}

export function parseResult<T = ModelReviewOutput>(out: unknown): T {
  if (out && typeof out === 'object') return out as T;
  const text = String(out);
  try { return JSON.parse(text) as T; } catch {}
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
  if (!blocks.length) throw new Error('reviewer returned no JSON');
  return JSON.parse(blocks[blocks.length - 1][1]) as T;
}

const one = (s: unknown): string => defang(s).replace(/\n+/g, ' ');
const where = (c: { path?: string | null; line?: number | string | null }): string =>
  '`' + defang(c.path || '?').replace(/[`\r\n]/g, ' ') + (c.line ? ':' + c.line : '') + '`';
const ICON: Record<PreviousStatusEntry['status'], string> = {
  fixed: '✅ fixed',
  still_present: '⚠️ still present',
  withdrawn: '↩️ withdrawn',
  unchecked: '❔ not re-checked',
};

// Findings with no review thread (off-diff, or all of them when inline comments were refused) go into a
// hidden block of the review body, so the next round can still ask about them. Earlier ones of that kind
// that are not settled yet are carried forward.
const textEncoder = new TextEncoder();
function b64(s: string): string {
  const bytes = textEncoder.encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function bodyFindingsBlock(r: Pick<ReviewDocument, 'loose' | 'previous' | 'overflow'>): string {
  const own = r.loose.map(c => {
    const rel = sanitizeRelatedLocations(c.related_locations, c.path, Number(c.line) || null).map(l => `${l.path}:${l.line}`);
    return {
      path: c.path ? defang(c.path) : null,
      line: Number(c.line) || null,
      severity: c.severity,
      title: firstLine(c.body),
      ...(rel.length ? { related: rel } : {}),
    };
  });
  const carried = (r.previous || []).filter(p => p.inBody && !['fixed', 'withdrawn'].includes(p.status))
    .map(p => ({
      path: p.path,
      line: p.line,
      severity: p.severity || 'blocking',
      title: p.title,
      ...(p.related?.length ? { related: p.related } : {}),
    }));
  // Hidden-block findings that did not fit in this round's prompt are kept as they were.
  const kept = (r.overflow || []).map(f => ({
    path: f.path ?? null,
    line: f.line ?? null,
    severity: f.severity === 'note' ? 'note' : 'blocking',
    title: String(f.title),
    ...(f.related?.length ? { related: f.related } : {}),
  }));
  const all = [...own, ...carried, ...kept];
  return all.length ? `<!-- ${MARKER} findings=${b64(JSON.stringify(all))} -->` : '';
}

const firstLine = (s: unknown): string => {
  const l = String(s || '').split('\n').find(x => x.trim()) || '';
  return defang(l.length > 160 ? l.slice(0, 160) + '…' : l);
};

export function reviewBody(r: ReviewDocument, config: Pick<TaskConfig, 'command'>): string {
  const short = r.head.slice(0, 7);
  const previous = r.previous || [];
  // "No issues found" (other tools look for it): no new finding and nothing from before still present.
  // Earlier findings the model left unanswered, or that did not fit this round (overflow), are not known to be settled either.
  const unlisted = (r.overflow || []).length + (r.unlistedOpen || 0);
  const clean = !r.comments.length && !r.loose.length && !previous.some(p => p.status === 'still_present' || p.status === 'unchecked')
    && !unlisted;
  const parts = [clean ? `No issues found for ${short}.\n\n${defang(r.summary)}`.trim() : defang(r.summary)];
  const blocking = r.loose.filter(c => c.severity !== 'note');
  const notes = r.loose.filter(c => c.severity === 'note');
  const formatLooseItem = (c: AnchoredLooseComment): string => {
    const rel = sanitizeRelatedLocations(c.related_locations, c.path, Number(c.line) || null);
    const relSuffix = rel.length ? ` (also affects: ${rel.map(l => `\`${l.path}:${l.line}\``).join(', ')})` : '';
    return `- ${where(c)} ${one(c.body)}${relSuffix}`;
  };
  if (blocking.length) parts.push('**Blocking** (not on a diff line)\n' + blocking.map(formatLooseItem).join('\n'));
  if (notes.length) parts.push('**Notes** (not on a diff line)\n' + notes.map(formatLooseItem).join('\n'));
  if (previous.length || unlisted || r.moreThreads) {
    const lines = previous.map(p => `- ${ICON[p.status]} · #${p.ref} ${where(p)} ${one(p.title)}${p.note ? ' — ' + one(p.note) : ''}`);
    if (unlisted) lines.push(`- ❔ ${unlisted} more earlier finding${unlisted === 1 ? '' : 's'} not re-checked this round (too many to list)`);
    else if (r.moreThreads) lines.push('- ❔ older review threads were not loaded and not re-checked this round');
    parts.push('**Previous findings**\n' + lines.join('\n'));
  }
  if (r.validation) parts.push('**Validation**\n' + defang(r.validation));
  const footer = `<sub>Reviewed ${short}${r.footer ? ' · ' + r.footer : ''}. Comment \`${config.command}\` to review again.</sub>`;
  const block = bodyFindingsBlock(r);
  return parts.join('\n\n') + '\n\n' + footer + (r.marker ? `\n<!-- ${r.marker} -->` : '') + (block ? '\n' + block : '');
}

/**
 * COMMENT unless the task asks for verdicts (CHECK=full): blocking -> REQUEST_CHANGES, otherwise APPROVE
 * (minor notes stay in the review; an APPROVE also lifts an earlier REQUEST_CHANGES, which a COMMENT would not).
 */
export function reviewEvent(
  r: VerdictInput,
  verdicts: boolean,
): ReviewEvent {
  if (!verdicts) return 'COMMENT';
  return verdictOf(r) === 'blocking' ? 'REQUEST_CHANGES' : 'APPROVE';
}

interface ReviewCommentPayload {
  path: string;
  line: number;
  side: 'RIGHT';
  start_line?: number;
  start_side?: 'RIGHT';
  body: string;
}

function reviewCommentPayload(c: AnchoredInlineComment, { allowMultiLine = true }: { allowMultiLine?: boolean } = {}): ReviewCommentPayload {
  if (allowMultiLine && c.start_line != null) {
    return { path: c.path, start_line: c.start_line, start_side: c.start_side || 'RIGHT', line: c.line, side: c.side, body: defang(c.body) };
  }
  // If a multi-line comment is downgraded to single-line on retry, demote its suggestion (structured or
  // hand-written) to a plain fenced block so one-click apply cannot overwrite a single line with multi-line code.
  const body = !allowMultiLine && c.start_line != null
    ? appendCommentExtras(c.rawBody ?? c.body, {
      suggestion: c.suggestion,
      agentPrompt: c.agentPrompt,
      relatedLocations: c.relatedLocations,
      asSuggestion: false,
    })
    : defang(c.body);
  return { path: c.path, line: c.line, side: c.side, body };
}

export async function postReview(
  gh: GitHubClient,
  repo: string,
  pr: Pick<GitHubPullRequest, 'number'>,
  r: ReviewDocument,
  config: Pick<TaskConfig, 'command'>,
  { verdicts = false }: { verdicts?: boolean } = {},
): Promise<{ id: number; html_url?: string }> {
  const body = reviewBody(r, config);
  const post = (event: ReviewEvent, b: string, comments?: ReviewCommentPayload[]) =>
    gh<{ id: number; html_url?: string }>('POST', `/repos/${repo}/pulls/${pr.number}/reviews`, {
      body: { commit_id: r.head, event, body: b, ...(comments ? { comments } : {}) },
    });
  const event = reviewEvent(r, verdicts);
  const comments = r.comments.map(c => reviewCommentPayload(c, { allowMultiLine: true }));
  try {
    return await post(event, body, comments);
  } catch (e) {
    if (httpStatus(e) !== 422) throw e;
    // Refused. First suspect the verdict (GitHub will not take one on, e.g., the App's own pull request):
    // the same review as a COMMENT, inline comments (including multi-line suggestions) kept.
    if (event !== 'COMMENT') {
      try { return await post('COMMENT', body, comments); } catch (e2) { if (httpStatus(e2) !== 422) throw e2; }
    }
    // Next suspect a rejected multi-line range: keep single-line comments/suggestions intact and downgrade
    // only multi-line comments to single-line (with their suggestions demoted to plain code blocks).
    if (r.comments.some(c => c.start_line != null)) {
      const singleLine = r.comments.map(c => reviewCommentPayload(c, { allowMultiLine: false }));
      try { return await post(event, body, singleLine); } catch (e3) { if (httpStatus(e3) !== 422) throw e3; }
      if (event !== 'COMMENT') {
        try { return await post('COMMENT', body, singleLine); } catch (e4) { if (httpStatus(e4) !== 422) throw e4; }
      }
    }
    // Finally the inline comments themselves: every finding goes into the body (using rawBody so the
    // bullet list stays compact without fenced suggestion blocks).
    if (!r.comments.length) throw e;
    const demoted: AnchoredLooseComment[] = r.comments.map(c => ({ ...c, body: c.rawBody ?? c.body }));
    return post('COMMENT', reviewBody({ ...r, loose: [...demoted, ...r.loose], comments: [] }, config));
  }
}
