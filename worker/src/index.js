// Worker entry: GitHub App webhooks in, runners' WebSockets and task API, cron reconciliation.
import { hmacHex, safeEqual, settings } from './util.js';
import { parseCommand } from '../../core/repo-config.js';
export { Hub } from './hub.js';

const PR_ACTIONS = new Set(['opened', 'reopened', 'synchronize', 'ready_for_review']);

/** The review task an event asks for, or null. */
export function eventTask(event, p, cfg) {
  if (event === 'pull_request' && PR_ACTIONS.has(p.action) && p.pull_request && p.repository) {
    const pr = p.pull_request;
    if (pr.draft || pr.state !== 'open') return null;
    if (cfg.authors.length && !cfg.authors.includes(String(pr.user?.login).toLowerCase())) return null;
    return { trigger: 'auto', repo: p.repository.full_name, pr: pr.number, headSha: pr.head.sha, installationId: p.installation?.id };
  }
  // A reply in a review thread; the reviewer checks that the thread is the bot's and who may discuss it.
  if (event === 'pull_request_review_comment' && p.action === 'created' && p.comment?.in_reply_to_id && p.pull_request && p.repository &&
      p.comment.user?.type !== 'Bot') {
    return { trigger: 'thread', repo: p.repository.full_name, pr: p.pull_request.number, commentId: p.comment.id, rootId: p.comment.in_reply_to_id, installationId: p.installation?.id };
  }
  // "Re-run" on the bot's own Check (GitHub sends rerequested to the App that created it).
  if (event === 'check_run' && p.action === 'rerequested' && p.check_run && p.repository && String(p.check_run.app?.id) === cfg.appId
      && p.check_run.name === 'pr-review-bot' && p.check_run.pull_requests?.[0]?.number) {
    return { trigger: 'rerun', repo: p.repository.full_name, pr: p.check_run.pull_requests[0].number, headSha: p.check_run.head_sha,
      commentId: p.check_run.id, requester: p.sender?.login, installationId: p.installation?.id };
  }
  if (event === 'issue_comment' && p.action === 'created' && p.issue?.pull_request && p.repository && p.comment?.user?.type !== 'Bot') {
    const cmd = parseCommand(p.comment?.body, cfg.bot);
    if (cmd) {
      return { trigger: cmd === 'review' ? 'command' : cmd, repo: p.repository.full_name, pr: p.issue.number, commentId: p.comment.id, installationId: p.installation?.id };
    }
  }
  return null;
}

const hub = env => env.HUB.get(env.HUB.idFromName('main'));
const bearer = (req, env) => safeEqual((req.headers.get('authorization') || '').replace(/^Bearer\s+/i, ''), env.RUNNER_TOKEN || '');

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === '/webhook' && req.method === 'POST') {
      const body = await req.arrayBuffer();
      const want = 'sha256=' + await hmacHex(env.GITHUB_WEBHOOK_SECRET, body);
      if (!safeEqual(req.headers.get('x-hub-signature-256') || '', want)) return new Response('bad signature', { status: 401 });
      const event = req.headers.get('x-github-event') || '';
      if (event === 'ping') return new Response('pong');
      let payload; try { payload = JSON.parse(new TextDecoder().decode(body)); } catch { return new Response('bad json', { status: 400 }); }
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
    if (p === '/' && req.method === 'GET') return new Response('ok');
    return new Response('not found', { status: 404 });
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(hub(env).fetch('https://hub/reconcile', { method: 'POST' }));
  },
};
