// Runtime-agnostic Cloudflare Container request handler and instance helpers.
// Kept free of `cloudflare:workers` imports so both Node unit tests and Worker builds can share it.

export const CONTAINER_PORT = 8080;
export const DEFAULT_CONTAINER_SLEEP_AFTER_MS = 5 * 60 * 1000;
const READY_TIMEOUT_MS = 30_000;
const READY_POLL_MS = 250;

export const CONTAINER_INSTANCE_TYPES = [
  'lite',
  'basic',
  'standard-1',
  'standard-2',
  'standard-3',
  'standard-4',
] as const;

export type ContainerInstanceType = (typeof CONTAINER_INSTANCE_TYPES)[number];

const INSTANCE_SET = new Set<string>(CONTAINER_INSTANCE_TYPES);

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export function parseContainerInstanceType(raw: unknown): ContainerInstanceType | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const s = String(raw).trim();
  return INSTANCE_SET.has(s) ? (s as ContainerInstanceType) : undefined;
}

export interface ContainerTcpPortLike {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

export interface ContainerLike {
  readonly running: boolean;
  start(options?: {
    enableInternet?: boolean;
    env?: Record<string, string>;
    instance?: ContainerInstanceType;
  }): void;
  setInactivityTimeout(durationMs: number | bigint): Promise<void>;
  getTcpPort(port: number): ContainerTcpPortLike;
}

export interface ContainerEnvLike {
  RUNNER_TOKEN?: string;
  WORKER_URL?: string;
}

async function waitUntilReady(
  container: ContainerLike,
  deadlineMs: number,
  pollMs = READY_POLL_MS,
): Promise<void> {
  const port = container.getTcpPort(CONTAINER_PORT);
  let lastError = 'container did not become ready';
  while (Date.now() < deadlineMs) {
    try {
      const res = await port.fetch('http://container/healthz');
      if (res.ok) {
        await res.body?.cancel().catch(() => {});
        return;
      }
      lastError = `health check returned HTTP ${res.status}`;
      await res.body?.cancel().catch(() => {});
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await sleep(pollMs);
  }
  throw new Error(`Cloudflare Container on port ${CONTAINER_PORT} not ready in time: ${lastError}`);
}

export async function handleContainerFetch(
  container: ContainerLike | undefined,
  env: ContainerEnvLike,
  req: Request,
  opts: { readyTimeoutMs?: number; readyPollMs?: number } = {},
): Promise<Response> {
  if (!container) {
    return new Response('Cloudflare Container binding is not enabled on this Durable Object', { status: 503 });
  }

  const url = new URL(req.url);
  if (url.pathname === '/health' && req.method === 'GET') {
    return Response.json({ running: container.running });
  }

  if (url.pathname === '/run' && req.method === 'POST') {
    const workerUrl = (req.headers.get('x-litecr-worker-url') || env.WORKER_URL || '').trim().replace(/\/+$/, '');
    const rawSleepMs = Number(req.headers.get('x-litecr-sleep-after-ms') || DEFAULT_CONTAINER_SLEEP_AFTER_MS);
    const sleepAfterMs = Number.isFinite(rawSleepMs)
      ? Math.max(10_000, Math.min(3_600_000, Math.floor(rawSleepMs)))
      : DEFAULT_CONTAINER_SLEEP_AFTER_MS;
    const instance = parseContainerInstanceType(req.headers.get('x-litecr-instance'));

    if (!container.running) {
      const containerEnv: Record<string, string> = {
        PORT: String(CONTAINER_PORT),
        RUNNER_TOKEN: String(env.RUNNER_TOKEN || '').trim(),
        RUNNER_VIA: 'container',
        RUNNER_CAPACITY: '2',
      };
      if (workerUrl) containerEnv.WORKER_URL = workerUrl;

      container.start({
        enableInternet: true,
        env: containerEnv,
        ...(instance ? { instance } : {}),
      });
    }

    await container.setInactivityTimeout(sleepAfterMs).catch(() => {});
    try {
      await waitUntilReady(
        container,
        Date.now() + (opts.readyTimeoutMs ?? READY_TIMEOUT_MS),
        opts.readyPollMs ?? READY_POLL_MS,
      );
    } catch (err) {
      return new Response(err instanceof Error ? err.message : String(err), { status: 502 });
    }

    const headers = new Headers();
    const auth = req.headers.get('authorization');
    if (auth) headers.set('authorization', auth);
    headers.set('content-type', req.headers.get('content-type') || 'application/json');
    const body = await req.text();

    return container.getTcpPort(CONTAINER_PORT).fetch(new Request('http://container/run', {
      method: 'POST',
      headers,
      body,
    }));
  }

  return new Response('not found', { status: 404 });
}
