// Worker entry: GitHub App webhooks in, runners' WebSockets and task API, cron reconciliation.
import { hmacHex, safeEqual, settings, type WorkerEnvVars, type WorkerSettings } from './util.ts';
import { handleSetup, isSetupEnabled } from './setup.ts';
import { parseCommand } from '../../core/repo-config.ts';
import type { TaskTrigger } from '../../core/types.ts';
export { Hub, type WorkerEnv } from './hub.ts';
import type { WorkerEnv } from './hub.ts';

const PR_ACTIONS = new Set(['opened', 'reopened', 'synchronize', 'ready_for_review']);

export interface WebhookTask {
  trigger: TaskTrigger;
  repo: string;
  repoPrivate?: boolean;
  pr: number;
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
): WebhookTask | null {
  const repoPrivate = typeof p.repository?.private === 'boolean' ? p.repository.private : undefined;
  if (event === 'pull_request' && p.action && PR_ACTIONS.has(p.action) && p.pull_request && p.repository) {
    const pr = p.pull_request;
    if (pr.draft || pr.state !== 'open') return null;
    if (cfg.authors.length && !cfg.authors.includes(String(pr.user?.login).toLowerCase())) return null;
    return {
      trigger: 'auto',
      repo: p.repository.full_name,
      ...(repoPrivate !== undefined ? { repoPrivate } : {}),
      pr: pr.number,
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

const hub = (env: WorkerEnv): DurableObjectStub => env.HUB.get(env.HUB.idFromName('main'));
const bearer = (req: Request, env: WorkerEnvVars): boolean => safeEqual((req.headers.get('authorization') || '').replace(/^Bearer\s+/i, ''), env.RUNNER_TOKEN || '');

export default {
  async fetch(req: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === '/webhook' && req.method === 'POST') {
      const body = await req.arrayBuffer();
      const want = 'sha256=' + await hmacHex(env.GITHUB_WEBHOOK_SECRET || '', body);
      if (!safeEqual(req.headers.get('x-hub-signature-256') || '', want)) return new Response('bad signature', { status: 401 });
      const event = req.headers.get('x-github-event') || '';
      if (event === 'ping') return new Response('pong');
      let payload: GitHubWebhookPayload;
      try { payload = JSON.parse(new TextDecoder().decode(body)) as GitHubWebhookPayload; } catch { return new Response('bad json', { status: 400 }); }
      const task = eventTask(event, payload, settings(env));
      if (!task) return new Response(null, { status: 204 });
      task.delivery = req.headers.get('x-github-delivery') || '';
      return hub(env).fetch('https://hub/event', { method: 'POST', body: JSON.stringify(task) });
    }
    if (p === '/connect' && req.headers.get('upgrade')?.toLowerCase() === 'websocket') return hub(env).fetch(new Request('https://hub/connect', req));
    if (/^\/tasks\/\d+\/(claim|result)$/.test(p) && req.method === 'POST') {
      if (!bearer(req, env)) return new Response('unauthorized', { status: 401 });
      return hub(env).fetch('https://hub' + p, { method: 'POST', body: await req.text() });
    }
    if ((p === '/status' || p === '/reconcile') && bearer(req, env)) return hub(env).fetch('https://hub' + p, { method: 'POST' });
    if ((p === '/setup' || p === '/setup/callback') && isSetupEnabled(env)) return handleSetup(req, env);
    if (p === '/' && req.method === 'GET') return new Response('ok');
    return new Response('not found', { status: 404 });
  },

  async scheduled(_event: ScheduledController, env: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(hub(env).fetch('https://hub/reconcile', { method: 'POST' }));
  },
};
