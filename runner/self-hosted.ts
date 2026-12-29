// Self-hosted provider: a long-running process that holds a WebSocket to the Worker and reviews the
// tasks it is handed, up to RUNNER_CAPACITY at a time. Needs outbound HTTPS only.
import { getExplicitEnvKeys, mergeRunnerRuntimeConfig, validateRunnerEffectiveConfig } from '../core/config.ts';
import { runTask } from '../core/review.ts';
import { collectRuntimeSecrets, maskGitHubSecrets } from './runtime.ts';
import type { LogFn, RunnerConfig, RunnerRuntimeConfig, TaskExecutionResult, TaskPayload } from '../core/types.ts';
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
  runtimeConfig?: RunnerRuntimeConfig;
}

type WorkerInboundMessage =
  | { type: 'pong' }
  | { type: 'ready'; runnerId?: string; runtimeConfig?: RunnerRuntimeConfig }
  | { type: 'notify'; text: string }
  | { type: 'drain'; reason?: string }
  | { type: 'drain_ack' }
  | WorkerTaskMessage;

export interface StartSelfHostedOptions {
  workerUrl: string;
  runnerToken: string;
  capacity?: number;
  name?: string;
  group?: string;
  bootId?: string;
  via?: string;
  idleTimeoutMs?: number;
  maxRuntimeMs?: number;
  jobDeadlineMs?: number;
  drainAckTimeoutMs?: number;
  config: RunnerConfig;
  explicitKeys?: ReadonlySet<string>;
  notify: NotifyFn;
  log?: LogFn;
  wsResultMaxBytes?: number;
}

export function computeAdmissionDeadlineMs({
  maxRuntimeMs = 0,
  jobDeadlineMs = 0,
  taskTimeoutMs = 0,
}: {
  maxRuntimeMs?: number;
  jobDeadlineMs?: number;
  taskTimeoutMs?: number;
}): number {
  let limit = maxRuntimeMs > 0 ? maxRuntimeMs : 0;
  if (jobDeadlineMs > 0) {
    // Stop admitting new work early enough that a full review can finish before the job timeout.
    const reserve = Math.min(Math.max(0, taskTimeoutMs), Math.floor(jobDeadlineMs * 0.8));
    const safeCutoff = Math.max(1000, jobDeadlineMs - reserve);
    limit = limit > 0 ? Math.min(limit, safeCutoff) : safeCutoff;
  }
  return limit;
}

export interface SelfHostedHandle {
  stop(): Promise<void>;
  readonly connected: boolean;
  readonly done: Promise<void>;
}

export function startSelfHosted({
  workerUrl,
  runnerToken,
  capacity = 1,
  name = '',
  group = '',
  bootId = '',
  via = 'self-hosted',
  idleTimeoutMs = 0,
  maxRuntimeMs = 0,
  jobDeadlineMs = 0,
  drainAckTimeoutMs = 5000,
  config,
  explicitKeys = getExplicitEnvKeys(config),
  notify,
  log = console.log,
  wsResultMaxBytes = WS_RESULT_MAX_BYTES,
}: StartSelfHostedOptions): SelfHostedHandle {
  const baseUrl = workerUrl.replace(/\/$/, '');
  const url = baseUrl.replace(/^http/, 'ws') + '/connect';
  const effectiveBootId = bootId.trim() || crypto.randomUUID();
  let sock: WebSocket | null = null;
  let runnerId = '';
  let latestRuntimeConfig: RunnerRuntimeConfig | undefined;
  let lastPong = 0;
  let backoff = 1000;
  let stopped = false;
  let draining = false;
  let drainAcked = false;
  let everConnected = false;
  let refusedNotified = false;
  const startedAt = Date.now();
  let lastActiveAt = startedAt;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let lifecycleTimer: ReturnType<typeof setInterval> | null = null;
  const running = new Map<number, Promise<void>>(); // task id -> promise
  let resolveDone: (() => void) | null = null;
  const done = new Promise<void>(r => { resolveDone = r; });

  function clearTimers(): void {
    clearInterval(beat);
    if (lifecycleTimer) { clearInterval(lifecycleTimer); lifecycleTimer = null; }
    if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  }

  function finishDone(): void {
    resolveDone?.();
    resolveDone = null;
  }

  function maybeFinishDrain(): void {
    if (!draining || running.size > 0 || stopped) return;
    if (!drainAcked && sock && sock.readyState <= 1) return;
    stopped = true;
    clearTimers();
    try { sock?.close(1000, 'drained'); } catch {}
    sock = null;
    finishDone();
  }

  function beginDrain(reason: string): void {
    if (draining || stopped) return;
    draining = true;
    log('draining:', reason);
    if (running.size === 0 && reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (send({ type: 'draining', reason })) {
      drainTimer = setTimeout(() => {
        drainTimer = null;
        drainAcked = true;
        maybeFinishDrain();
      }, drainAckTimeoutMs);
    } else if (running.size === 0) {
      drainAcked = true;
      maybeFinishDrain();
    }
  }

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
    lastActiveAt = Date.now();
    const pushed = m.runtimeConfig ?? latestRuntimeConfig;
    maskGitHubSecrets(collectRuntimeSecrets(m.token, pushed));
    const effective = mergeRunnerRuntimeConfig(config, explicitKeys, pushed);
    const p = (async () => {
      let res: TaskExecutionResult;
      const configErr = validateRunnerEffectiveConfig(effective);
      if (configErr) {
        res = { status: 'failed', reason: configErr };
        void notify(`review of ${m.task.repo}#${m.task.pr} failed: ${configErr}`);
      } else {
        try {
          res = await runTask(
            { ...m.task, id: m.id },
            {
              token: m.token,
              config: { ...effective, via },
              log,
              attempt: `${m.id}.${m.attempt}`,
            },
          );
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          res = { status: 'failed', reason: msg };
          void notify(`review of ${m.task.repo}#${m.task.pr} failed: ${msg}`);
        }
      }
      log('task', m.id, res.status, res.reason || res.reviewId || '');
      // If the socket is down, the Worker reassigns the task after reconnecting; the review core
      // then finds the head already reviewed and skips it.
      await deliverResult(m.id, m.attempt, res);
    })().finally(() => {
      running.delete(m.id);
      lastActiveAt = Date.now();
      maybeFinishDrain();
    });
    running.set(m.id, p);
  }

  function connect(): void {
    if (stopped || (draining && running.size === 0)) return;
    const ws = new WebSocket(url);
    sock = ws;
    ws.onopen = () => {
      lastPong = Date.now();
      ws.send(JSON.stringify({
        type: 'hello',
        token: runnerToken,
        capacity,
        name,
        ...(group ? { group } : {}),
        ...(effectiveBootId ? { bootId: effectiveBootId } : {}),
        ...(draining ? { draining: true } : {}),
        running: [...running.keys()],
      }));
    };
    ws.onmessage = e => {
      let m: WorkerInboundMessage;
      try { m = JSON.parse(String(e.data)) as WorkerInboundMessage; } catch { return; }
      if (m.type === 'pong') { lastPong = Date.now(); return; }
      if (m.type === 'ready') {
        runnerId = String(m.runnerId || '');
        if (m.runtimeConfig) {
          latestRuntimeConfig = m.runtimeConfig;
          maskGitHubSecrets(collectRuntimeSecrets(undefined, m.runtimeConfig));
        }
        lastPong = Date.now();
        if (!everConnected) { everConnected = true; lastActiveAt = Date.now(); }
        backoff = 1000;
        refusedNotified = false;
        log('connected', url, 'as', runnerId, group ? `(${group})` : '');
        return;
      }
      if (m.type === 'notify') { void notify(String(m.text)); return; }
      if (m.type === 'drain') {
        draining = true;
        drainAcked = true;
        if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
        log('draining (hub):', m.reason || 'requested');
        maybeFinishDrain();
        return;
      }
      if (m.type === 'drain_ack') {
        drainAcked = true;
        if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
        maybeFinishDrain();
        return;
      }
      if (m.type === 'task') { log('task', m.id, m.task.trigger, `${m.task.repo}#${m.task.pr}`); void work(m); }
    };
    ws.onclose = e => {
      if (sock === ws) sock = null;
      log('socket closed', e.code, e.reason || '');
      if (e.code === 4001 && !refusedNotified) { refusedNotified = true; void notify('the Worker refused RUNNER_TOKEN'); }
      if (stopped) return;
      if (draining) {
        if (running.size === 0) {
          drainAcked = true;
          maybeFinishDrain();
          return;
        }
        // Tasks are still in flight: reconnect with draining: true so the hub re-attaches them
        // before POOL_ORPHAN_MS expires and never re-runs them on another worker.
        drainAcked = false;
      }
      reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, backoff);
      backoff = Math.min(backoff * 2, 60000);
    };
    ws.onerror = () => {}; // onclose follows
  }

  const beat = setInterval(() => {
    if (!sock || sock.readyState !== 1) return;
    if (Date.now() - lastPong > 75000) { log('socket silent, reconnecting'); try { sock.close(); } catch {} return; }
    sock.send('{"type":"ping"}');
  }, 30000);

  const effectiveMaxRuntimeMs = computeAdmissionDeadlineMs({
    maxRuntimeMs,
    jobDeadlineMs,
    taskTimeoutMs: config.timeoutMs,
  });
  if (idleTimeoutMs > 0 || effectiveMaxRuntimeMs > 0) {
    const shortest = idleTimeoutMs > 0 && effectiveMaxRuntimeMs > 0
      ? Math.min(idleTimeoutMs, effectiveMaxRuntimeMs)
      : (idleTimeoutMs || effectiveMaxRuntimeMs);
    const cadence = Math.min(5000, Math.max(50, Math.floor(shortest / 4)));
    lifecycleTimer = setInterval(() => {
      if (stopped || draining) return;
      const now = Date.now();
      if (effectiveMaxRuntimeMs > 0 && now - startedAt >= effectiveMaxRuntimeMs) {
        beginDrain('max runtime reached');
      } else if (idleTimeoutMs > 0 && running.size === 0 && now - lastActiveAt >= idleTimeoutMs) {
        beginDrain('idle timeout');
      }
    }, cadence);
  }

  connect();
  return {
    async stop(): Promise<void> {
      stopped = true;
      clearTimers();
      try { sock?.close(1000, 'stopping'); } catch {}
      await Promise.allSettled(running.values());
      finishDone();
    },
    get connected(): boolean { return !!sock && sock.readyState === 1; },
    done,
  };
}
