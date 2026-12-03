// Self-hosted provider: a long-running process that holds a WebSocket to the Worker and reviews the
// tasks it is handed, up to RUNNER_CAPACITY at a time. Needs outbound HTTPS only.
import { runTask } from '../core/review.ts';
import type { LogFn, RunnerConfig, TaskExecutionResult, TaskPayload } from '../core/types.ts';
import type { NotifyFn } from './notify.ts';

// Cloudflare Durable Object WebSockets cap individual messages at 1 MiB; results larger than this
// (for example multi-view SVG diagram bundles) are delivered over authenticated HTTP POST instead.
export const WS_RESULT_MAX_BYTES = 256 * 1024;

interface WorkerTaskMessage {
  type: 'task';
  id: number;
  attempt: number;
  token: string;
  task: TaskPayload;
}

type WorkerInboundMessage =
  | { type: 'pong' }
  | { type: 'ready'; runnerId?: string }
  | { type: 'notify'; text: string }
  | WorkerTaskMessage;

export interface StartSelfHostedOptions {
  workerUrl: string;
  runnerToken: string;
  capacity?: number;
  name?: string;
  config: RunnerConfig;
  notify: NotifyFn;
  log?: LogFn;
  wsResultMaxBytes?: number;
}

export interface SelfHostedHandle {
  stop(): Promise<void>;
  readonly connected: boolean;
}

export function startSelfHosted({
  workerUrl,
  runnerToken,
  capacity = 1,
  name = '',
  config,
  notify,
  log = console.log,
  wsResultMaxBytes = WS_RESULT_MAX_BYTES,
}: StartSelfHostedOptions): SelfHostedHandle {
  const baseUrl = workerUrl.replace(/\/$/, '');
  const url = baseUrl.replace(/^http/, 'ws') + '/connect';
  let sock: WebSocket | null = null;
  let runnerId = '';
  let lastPong = 0;
  let backoff = 1000;
  let stopped = false;
  let refusedNotified = false;
  const running = new Map<number, Promise<void>>(); // task id -> promise

  function send(msg: Record<string, unknown>): boolean {
    if (sock && sock.readyState === 1) {
      sock.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }

  async function postResultHttp(id: number, attempt: number, res: TaskExecutionResult): Promise<void> {
    const r = await fetch(`${baseUrl}/tasks/${id}/result`, {
      method: 'POST',
      headers: { authorization: `Bearer ${runnerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ attempt, runnerId, ...res }),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status} posting result for task ${id}`);
  }

  async function deliverResult(id: number, attempt: number, res: TaskExecutionResult): Promise<void> {
    const payload = JSON.stringify({ type: 'result', id, attempt, ...res });
    const bytes = Buffer.byteLength(payload, 'utf8');
    if (bytes <= wsResultMaxBytes && sock && sock.readyState === 1) {
      try { sock.send(payload); return; } catch {}
    }
    if (runnerId) {
      try {
        await postResultHttp(id, attempt, res);
        log('task', id, `delivered result via HTTP (${bytes} B)`);
        return;
      } catch (e) {
        log('task', id, 'HTTP result delivery failed:', e instanceof Error ? e.message : String(e));
      }
    }
    // Fall back to WS only if it fits; otherwise the Worker lease will retry if needed.
    if (bytes <= wsResultMaxBytes) send({ type: 'result', id, attempt, ...res });
  }

  async function work(m: WorkerTaskMessage): Promise<void> {
    if (running.has(m.id)) return;
    const p = (async () => {
      let res: TaskExecutionResult;
      try {
        res = await runTask(
          { ...m.task, id: m.id },
          { token: m.token, config: { ...config, via: 'self-hosted' }, log, attempt: `${m.id}.${m.attempt}` },
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        res = { status: 'failed', reason: msg };
        await notify(`review of ${m.task.repo}#${m.task.pr} failed: ${msg}`);
      }
      log('task', m.id, res.status, res.reason || res.reviewId || '');
      // If the socket is down, the Worker reassigns the task after reconnecting; the review core
      // then finds the head already reviewed and skips it.
      await deliverResult(m.id, m.attempt, res);
    })().finally(() => running.delete(m.id));
    running.set(m.id, p);
  }

  function connect(): void {
    if (stopped) return;
    const ws = new WebSocket(url);
    sock = ws;
    ws.onopen = () => {
      lastPong = Date.now();
      ws.send(JSON.stringify({ type: 'hello', token: runnerToken, capacity, name, running: [...running.keys()] }));
    };
    ws.onmessage = e => {
      let m: WorkerInboundMessage;
      try { m = JSON.parse(String(e.data)) as WorkerInboundMessage; } catch { return; }
      if (m.type === 'pong') { lastPong = Date.now(); return; }
      if (m.type === 'ready') {
        runnerId = String(m.runnerId || '');
        lastPong = Date.now();
        backoff = 1000;
        refusedNotified = false;
        log('connected', url, 'as', runnerId);
        return;
      }
      if (m.type === 'notify') { void notify(String(m.text)); return; }
      if (m.type === 'task') { log('task', m.id, m.task.trigger, `${m.task.repo}#${m.task.pr}`); void work(m); }
    };
    ws.onclose = e => {
      if (sock === ws) sock = null;
      log('socket closed', e.code, e.reason || '');
      if (e.code === 4001 && !refusedNotified) { refusedNotified = true; void notify('the Worker refused RUNNER_TOKEN'); }
      if (stopped) return;
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 60000);
    };
    ws.onerror = () => {}; // onclose follows
  }

  const beat = setInterval(() => {
    if (!sock || sock.readyState !== 1) return;
    if (Date.now() - lastPong > 75000) { log('socket silent, reconnecting'); try { sock.close(); } catch {} return; }
    sock.send('{"type":"ping"}');
  }, 30000);

  connect();
  return {
    async stop(): Promise<void> {
      stopped = true;
      clearInterval(beat);
      try { sock?.close(1000, 'stopping'); } catch {}
      await Promise.allSettled(running.values());
    },
    get connected(): boolean { return !!sock && sock.readyState === 1; },
  };
}
