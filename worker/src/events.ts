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

export interface GitHubWebhookPayload {
  action?: string;
  pull_request?: {
    number: number;
    draft?: boolean;
    state?: string;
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
