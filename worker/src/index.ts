// Worker entry: GitHub App webhooks in, runners' WebSockets and task API, cron reconciliation.
import { HTTP_PAIRING_ID_RE, hmacHex, safeEqual, settings, verifyTaskCallbackToken, type WorkerEnvVars } from './util.ts';
import { handleSetup, isSetupEnabled } from './setup.ts';
import { canRouteAdmin, handleAdmin } from './admin.ts';
import { eventPrLifecycle, eventTask, type GitHubWebhookPayload, type PrLifecycleEvent, type WebhookTask } from './events.ts';
export { eventPrLifecycle, eventTask, type GitHubWebhookPayload, type PrLifecycleEvent, type WebhookTask } from './events.ts';
export { Hub, type WorkerEnv } from './hub.ts';
import type { WorkerEnv } from './hub.ts';

const hub = (env: WorkerEnv): DurableObjectStub => env.HUB.get(env.HUB.idFromName('main'));
const bearerToken = (req: Request): string => (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
const bearer = (req: Request, env: WorkerEnvVars): boolean => safeEqual(bearerToken(req), env.RUNNER_TOKEN || '');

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
      const lifecycle = eventPrLifecycle(event, payload);
      const task = eventTask(event, payload, settings(env), { deferAuthorFilter: true });
      if (!task) {
        if (!lifecycle) return new Response(null, { status: 204 });
        return hub(env).fetch('https://hub/pr-lifecycle', { method: 'POST', body: JSON.stringify(lifecycle) });
      }
      if (lifecycle) {
        await hub(env).fetch('https://hub/pr-lifecycle', { method: 'POST', body: JSON.stringify(lifecycle) }).catch(() => {});
      }
      task.delivery = req.headers.get('x-github-delivery') || '';
      const eventHeaders: Record<string, string> = {};
      if (url.protocol === 'https:') eventHeaders['x-litecr-origin'] = url.origin;
      return hub(env).fetch('https://hub/event', { method: 'POST', headers: eventHeaders, body: JSON.stringify(task) });
    }
    if (p === '/connect' && req.headers.get('upgrade')?.toLowerCase() === 'websocket') return hub(env).fetch(new Request('https://hub/connect', req));
    const taskMatch = /^\/tasks\/(\d+)\/(claim|result)$/.exec(p);
    if (taskMatch && req.method === 'POST') {
      const taskId = Number(taskMatch[1]);
      const tok = bearerToken(req);
      const ok = safeEqual(tok, env.RUNNER_TOKEN || '')
        || await verifyTaskCallbackToken(tok, env.RUNNER_TOKEN || '', taskId);
      if (!ok) return new Response('unauthorized', { status: 401 });
      return hub(env).fetch('https://hub' + p, { method: 'POST', body: await req.text() });
    }
    const gitMatch = /^\/deploy\/cloudrun\/(p-[0-9a-f]{32})\.git(\/.*)$/.exec(p);
    if (gitMatch && req.method === 'GET' && HTTP_PAIRING_ID_RE.test(gitMatch[1]!)) {
      return hub(env).fetch(`https://hub/deploy/cloudrun/${gitMatch[1]}.git${gitMatch[2]}`, { method: 'GET' });
    }
    const completeMatch = /^\/deploy\/cloudrun\/(p-[0-9a-f]{32})\/complete$/.exec(p);
    if (completeMatch && req.method === 'POST' && HTTP_PAIRING_ID_RE.test(completeMatch[1]!)) {
      return hub(env).fetch(`https://hub/deploy/cloudrun/${completeMatch[1]}/complete`, {
        method: 'POST',
        body: await req.text(),
      });
    }
    if ((p === '/status' || p === '/reconcile') && bearer(req, env)) return hub(env).fetch('https://hub' + p, { method: 'POST' });
    if ((p === '/setup' || p === '/setup/callback') && isSetupEnabled(env)) return handleSetup(req, env);
    if ((p === '/admin' || p.startsWith('/admin/')) && canRouteAdmin(env)) return handleAdmin(req, env, hub(env));
    if (p === '/' && req.method === 'GET') return new Response('ok');
    return new Response('not found', { status: 404 });
  },

  async scheduled(_event: ScheduledController, env: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(Promise.allSettled([
      hub(env).fetch('https://hub/reconcile', { method: 'POST' }),
      hub(env).fetch('https://hub/digest/tick', { method: 'POST' }),
    ]));
  },
};
