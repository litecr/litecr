// Generic HTTP serverless runner (GCP Cloud Run, Fly.io, Render, self-hosted container, …).
// Exposes:
//   GET  /healthz   unauthenticated liveness/readiness probe
//   POST /verify    authenticated connectivity & token check for /admin Verify Endpoint
//   POST /run       authenticated task execution with streaming NDJSON heartbeats so the calling
//                   Cloudflare Worker holds the connection open (keeping Cloud Run CPU allocated)
//                   without hitting idle-timeout limits.
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { getExplicitEnvKeys } from '../core/config.ts';
import { claimAndRunTask } from './runtime.ts';
import type { runTask } from '../core/review.ts';
import type { LogFn, RunnerConfig } from '../core/types.ts';

const MAX_BODY_BYTES = 16 * 1024;
const DEFAULT_HEARTBEAT_MS = 15_000;

function isPrivateOrBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (h.includes(':')) {
    if (h === '::' || h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80') || h.startsWith('::ffff:')) {
      return true;
    }
  }
  return false;
}

export function validateDynamicWorkerUrl(raw: unknown, allowInsecure = false): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) throw new Error('workerUrl is required when runner WORKER_URL is not configured');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('workerUrl must be a valid URL');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('workerUrl must not include credentials, query parameters, or fragments');
  }
  if (!allowInsecure) {
    if (parsed.protocol !== 'https:') throw new Error('workerUrl must use https://');
    if (isPrivateOrBlockedHost(parsed.hostname)) throw new Error('workerUrl cannot target a private or loopback host');
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('workerUrl must use http:// or https://');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function timingSafeBearerMatch(header: string | undefined, expectedToken: string): boolean {
  if (!header || !expectedToken) return false;
  const prefix = 'Bearer ';
  if (!header.startsWith(prefix)) return false;
  const actual = header.slice(prefix.length);
  if (!actual) return false;
  const a = crypto.createHash('sha256').update(actual).digest();
  const b = crypto.createHash('sha256').update(expectedToken).digest();
  return crypto.timingSafeEqual(a, b);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON body must be an object');
  }
  return parsed as Record<string, unknown>;
}

function writeJson(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

export interface HttpRunnerServerOptions {
  workerUrl?: string;
  runnerToken: string;
  config: RunnerConfig;
  explicitKeys?: ReadonlySet<string>;
  capacity?: number;
  via?: string;
  heartbeatIntervalMs?: number;
  allowInsecureWorkerUrl?: boolean;
  log?: LogFn;
  fetchImpl?: typeof fetch;
  runTaskImpl?: typeof runTask;
}

export interface HttpRunnerServerHandle {
  server: http.Server;
  listen(port: number, host?: string): Promise<AddressInfo>;
  stop(): Promise<void>;
  readonly activeCount: number;
}

export function createHttpRunnerServer({
  workerUrl = '',
  runnerToken,
  config,
  explicitKeys = getExplicitEnvKeys(config),
  capacity = 1,
  via = 'http',
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_MS,
  allowInsecureWorkerUrl = false,
  log = console.log,
  fetchImpl = fetch,
  runTaskImpl,
}: HttpRunnerServerOptions): HttpRunnerServerHandle {
  const pinnedWorkerUrl = workerUrl.trim().replace(/\/+$/, '');
  const maxCapacity = Math.max(1, Math.min(32, Math.floor(Number(capacity) || 1)));
  const hbMs = Math.max(100, Math.floor(Number(heartbeatIntervalMs) || DEFAULT_HEARTBEAT_MS));
  const active = new Map<number, Promise<void>>();
  let shuttingDown = false;

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch(err => {
      log('http runner unhandled error:', err instanceof Error ? err.message : String(err));
      if (!res.headersSent) writeJson(res, 500, { error: 'internal server error' });
      else if (!res.writableEnded) res.end();
    });
  });

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method || 'GET';
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    if (method === 'GET' && (pathname === '/healthz' || pathname === '/')) {
      writeJson(res, 200, { ok: true, mode: 'http' });
      return;
    }

    if (pathname === '/verify' && method === 'POST') {
      if (!timingSafeBearerMatch(req.headers.authorization, runnerToken)) {
        writeJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      writeJson(res, 200, {
        ok: true,
        mode: 'http',
        busy: active.size,
        capacity: maxCapacity,
        workerUrlConfigured: Boolean(pinnedWorkerUrl),
        dynamicWorkerUrl: !pinnedWorkerUrl,
      });
      return;
    }

    if (pathname === '/run' && method === 'POST') {
      if (!timingSafeBearerMatch(req.headers.authorization, runnerToken)) {
        writeJson(res, 401, { error: 'unauthorized' });
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        writeJson(res, 400, { error: err instanceof Error ? err.message : 'invalid JSON body' });
        return;
      }
      const taskId = Number(body.taskId);
      if (!Number.isInteger(taskId) || taskId <= 0) {
        writeJson(res, 400, { error: 'taskId must be a positive integer' });
        return;
      }
      let effectiveWorkerUrl = pinnedWorkerUrl;
      if (!effectiveWorkerUrl) {
        try {
          effectiveWorkerUrl = validateDynamicWorkerUrl(body.workerUrl, allowInsecureWorkerUrl);
        } catch (err) {
          writeJson(res, 400, { error: err instanceof Error ? err.message : 'invalid workerUrl' });
          return;
        }
      }
      let effectiveCallbackToken = runnerToken;
      if (body.callbackToken !== undefined && body.callbackToken !== '') {
        const cb = typeof body.callbackToken === 'string' ? body.callbackToken.trim() : '';
        if (cb.length < 8 || cb.length > 512 || /[\s\x00-\x1f\x7f]/.test(cb)) {
          writeJson(res, 400, { error: 'invalid callbackToken' });
          return;
        }
        effectiveCallbackToken = cb;
      }
      if (shuttingDown) {
        writeJson(res, 503, { error: 'runner shutting down', busy: active.size, capacity: maxCapacity });
        return;
      }
      if (active.has(taskId)) {
        writeJson(res, 409, { error: 'task already running', taskId });
        return;
      }
      if (active.size >= maxCapacity) {
        writeJson(res, 503, { error: 'runner busy', busy: active.size, capacity: maxCapacity });
        return;
      }

      res.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
      });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      const writeLine = (obj: Record<string, unknown>): void => {
        if (!res.writableEnded && !res.destroyed) {
          try { res.write(JSON.stringify(obj) + '\n'); } catch {}
        }
      };

      writeLine({ type: 'accepted', taskId });
      const heartbeat = setInterval(() => {
        writeLine({ type: 'heartbeat', ts: Date.now() });
      }, hbMs);
      heartbeat.unref?.();

      const taskPromise = (async () => {
        try {
          const outcome = await claimAndRunTask({
            workerUrl: effectiveWorkerUrl,
            runnerToken: effectiveCallbackToken,
            taskId,
            baseConfig: config,
            explicitKeys,
            via,
            log,
            fetchImpl,
            ...(runTaskImpl ? { runTaskImpl } : {}),
          });
          writeLine({ type: 'done', taskId, status: outcome.result.status, claimed: outcome.claimed });
        } finally {
          clearInterval(heartbeat);
          active.delete(taskId);
          if (!res.writableEnded && !res.destroyed) res.end();
        }
      })();
      active.set(taskId, taskPromise);
      await taskPromise;
      return;
    }

    writeJson(res, 404, { error: 'not found' });
  }

  return {
    server,
    listen(port: number, host = '0.0.0.0'): Promise<AddressInfo> {
      return new Promise((resolve, reject) => {
        const onErr = (err: Error) => {
          server.off('listening', onListen);
          reject(err);
        };
        const onListen = () => {
          server.off('error', onErr);
          resolve(server.address() as AddressInfo);
        };
        server.once('error', onErr);
        server.once('listening', onListen);
        server.listen(port, host);
      });
    },
    async stop(): Promise<void> {
      shuttingDown = true;
      await Promise.allSettled(active.values());
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
    },
    get activeCount(): number { return active.size; },
  };
}
