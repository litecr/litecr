// Pure GitHub webhook event -> review task parser (no Cloudflare Workers runtime imports).
import { parseCommand } from '../../core/repo-config.ts';
import type { TaskTrigger } from '../../core/types.ts';
import type { WorkerSettings } from './util.ts';

const PR_ACTIONS = new Set(['opened', 'reopened', 'synchronize', 'ready_for_review']);

export interface WebhookTask {
  trigger: TaskTrigger;
  repo: string;
  repoPrivate?: boolean;
  pr: number;
  prAuthor?: string;
  headSha?: string;
  commentId?: number;
  rootId?: number;
  requester?: string;
  installationId?: number;
  delivery?: string;
}

export interface PrLifecycleEvent {
  repo: string;
  pr: number;
  state: 'open' | 'merged' | 'closed';
  mergedAt: number | null;
  prCreatedAt?: number | null;
  title?: string;
  author?: string;
  repoPrivate?: boolean;
  installationId?: number;
}

export interface GitHubWebhookPayload {
  action?: string;
  pull_request?: {
    number: number;
    title?: string;
    draft?: boolean;
    state?: string;
    merged?: boolean;
    created_at?: string | null;
    merged_at?: string | null;
    closed_at?: string | null;
    user?: { login?: string };
    head: { sha: string };
  };
  repository?: { full_name: string; private?: boolean };
  installation?: { id?: number };
  comment?: {
    id: number;
    in_reply_to_id?: number;
    body?: string;
    user?: { type?: string };
  };
  check_run?: {
    id: number;
    name?: string;
    head_sha?: string;
    app?: { id?: number | string };
    pull_requests?: Array<{ number?: number }>;
  };
  sender?: { login?: string };
  issue?: {
    number: number;
    pull_request?: unknown;
  };
}

/** Lightweight PR lifecycle metadata update (closed/merged/reopened) for analytics. */
export function eventPrLifecycle(event: string, p: GitHubWebhookPayload): PrLifecycleEvent | null {
  if (event !== 'pull_request' || !p.pull_request || !p.repository) return null;
  if (p.action !== 'closed' && p.action !== 'reopened') return null;
  const pr = p.pull_request;
  const merged = p.action === 'closed' && Boolean(pr.merged || pr.merged_at);
  const state: 'open' | 'merged' | 'closed' = p.action === 'reopened' ? 'open' : (merged ? 'merged' : 'closed');
  const parsedMergedAt = merged && pr.merged_at ? Date.parse(pr.merged_at) : NaN;
  const mergedAt = merged ? (Number.isFinite(parsedMergedAt) ? parsedMergedAt : Date.now()) : null;
  const parsedCreatedAt = pr.created_at ? Date.parse(pr.created_at) : NaN;
  const prCreatedAt = Number.isFinite(parsedCreatedAt) && parsedCreatedAt > 0 ? Math.round(parsedCreatedAt) : undefined;
  const repoPrivate = typeof p.repository.private === 'boolean' ? p.repository.private : undefined;
  return {
    repo: p.repository.full_name,
    pr: pr.number,
    state,
    mergedAt,
    ...(prCreatedAt !== undefined ? { prCreatedAt } : {}),
    ...(pr.title ? { title: String(pr.title).slice(0, 300) } : {}),
    ...(pr.user?.login ? { author: String(pr.user.login).toLowerCase().slice(0, 100) } : {}),
    ...(repoPrivate !== undefined ? { repoPrivate } : {}),
    installationId: p.installation?.id,
  };
}

/** The review task an event asks for, or null. */
export function eventTask(
  event: string,
  p: GitHubWebhookPayload,
  cfg: Pick<WorkerSettings, 'authors' | 'appId' | 'bot'>,
  opts?: { deferAuthorFilter?: boolean },
): WebhookTask | null {
  const repoPrivate = typeof p.repository?.private === 'boolean' ? p.repository.private : undefined;
  if (event === 'pull_request' && p.action && PR_ACTIONS.has(p.action) && p.pull_request && p.repository) {
    const pr = p.pull_request;
    if (pr.draft || pr.state !== 'open') return null;
    const prAuthor = String(pr.user?.login || '');
    if (!opts?.deferAuthorFilter && cfg.authors.length && !cfg.authors.includes(prAuthor.toLowerCase())) return null;
    return {
      trigger: 'auto',
      repo: p.repository.full_name,
      ...(repoPrivate !== undefined ? { repoPrivate } : {}),
      pr: pr.number,
      ...(opts?.deferAuthorFilter ? { prAuthor } : {}),
      headSha: pr.head.sha,
      installationId: p.installation?.id,
    };
  }
  // A reply in a review thread; the reviewer checks that the thread is the bot's and who may discuss it.
  if (event === 'pull_request_review_comment' && p.action === 'created' && p.comment?.in_reply_to_id && p.pull_request && p.repository &&
      p.comment.user?.type !== 'Bot') {
    return {
      trigger: 'thread',
      repo: p.repository.full_name,
      ...(repoPrivate !== undefined ? { repoPrivate } : {}),
      pr: p.pull_request.number,
      commentId: p.comment.id,
      rootId: p.comment.in_reply_to_id,
      installationId: p.installation?.id,
    };
  }
  // "Re-run" on the bot's own Check (GitHub sends rerequested to the App that created it).
  if (event === 'check_run' && p.action === 'rerequested' && p.check_run && p.repository && String(p.check_run.app?.id) === cfg.appId
      && p.check_run.name === 'pr-review-bot' && p.check_run.pull_requests?.[0]?.number) {
    return {
      trigger: 'rerun',
      repo: p.repository.full_name,
      ...(repoPrivate !== undefined ? { repoPrivate } : {}),
      pr: p.check_run.pull_requests[0].number,
      headSha: p.check_run.head_sha,
      commentId: p.check_run.id,
      requester: p.sender?.login,
      installationId: p.installation?.id,
    };
  }
  if (event === 'issue_comment' && p.action === 'created' && p.issue?.pull_request && p.repository && p.comment && p.comment.user?.type !== 'Bot') {
    const cmd = parseCommand(p.comment.body, cfg.bot);
    if (cmd) {
      return {
        trigger: cmd === 'review' ? 'command' : cmd,
        repo: p.repository.full_name,
        ...(repoPrivate !== undefined ? { repoPrivate } : {}),
        pr: p.issue.number,
        commentId: p.comment.id,
        installationId: p.installation?.id,
      };
    }
  }
  return null;
}
