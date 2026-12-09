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
  workerUrl: string;
  runnerToken: string;
  config: RunnerConfig;
  explicitKeys?: ReadonlySet<string>;
  capacity?: number;
  via?: string;
  heartbeatIntervalMs?: number;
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
  workerUrl,
  runnerToken,
  config,
  explicitKeys = getExplicitEnvKeys(config),
  capacity = 1,
  via = 'http',
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_MS,
  log = console.log,
  fetchImpl = fetch,
  runTaskImpl,
}: HttpRunnerServerOptions): HttpRunnerServerHandle {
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
        workerUrlConfigured: Boolean(workerUrl),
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
            workerUrl,
            runnerToken,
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
