import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildProvider, ContainerRunner, HttpRunner, type CascadeStage, type ProviderHub, type SchedulableTask } from '../worker/src/providers.ts';
import { handleContainerFetch, type ContainerLike } from '../worker/src/container-logic.ts';
import { graphqlAuthorAllowed, prReviewKey, reopenWaitMs, shouldDeferThreadTask } from '../worker/src/util.ts';
import { computeAdmissionDeadlineMs, startSelfHosted } from '../runner/self-hosted.ts';
import { loadConfig } from '../core/config.ts';
import { BOT, makeGitRemote, startFakeGitHub } from './fake-github.ts';

interface FakeSaved {
  where: string;
  sched: Record<string, CascadeStage>;
}

interface FakeHub extends ProviderHub<SchedulableTask, { st: { id: string } }> {
  saved: FakeSaved[];
  notes: string[];
  save(t: SchedulableTask, where: string): void;
}

// A stand-in for the Hub: records what was assigned where, with the task's schedule as it was saved.
function fakeHub({ runners = 0, containerFail = false, hasContainer = true, apiKey = 'k' } = {}): FakeHub {
  const hub: FakeHub = {
    env: { ANTHROPIC_API_KEY: apiKey },
    saved: [],
    notes: [],
    freeRunner: () => (runners ? { st: { id: 'r1' } } : null),
    runnerCount: () => runners,
    lastRunnerSeen: () => 0,
    inflight: () => 0,
    notify: (t: string) => { hub.notes.push(t); },
    save(t, where) { hub.saved.push({ where, sched: JSON.parse(JSON.stringify(t.sched)) as Record<string, CascadeStage> }); },
    async assignToRunner(t, path) { hub.save(t, path); },
    hasContainerBinding: () => hasContainer,
    async dispatchContainer(t, path) { if (containerFail) throw new Error('503'); hub.save(t, path); return 'assigned'; },
    async reviewInWorker(t, path) { hub.save(t, path); },
  };
  return hub;
}

const makeTask = (sched: Record<string, CascadeStage> = {}, updated_at = Date.now()): SchedulableTask => ({
  id: 1,
  repo: 'acme/app',
  pr: 1,
  sched,
  updated_at,
});

const tree = {
  type: 'cascade',
  after: 180,
  providers: [{ type: 'self-hosted', offlineAfter: 60 }, { type: 'container' }, { type: 'worker' }],
};

test('cascade skips an offline self-hosted provider and saves its stage with the assignment', async () => {
  const hub = fakeHub();
  const p = buildProvider(tree, hub);
  const t = makeTask();
  assert.equal(await p.offer(t), 'assigned');
  assert.deepEqual(hub.saved.at(-1)?.where, 'p.1');
  assert.equal(hub.saved.at(-1)?.sched.p?.i, 1);
});

test('a failure moves the retry to the next provider', async () => {
  const hub = fakeHub();
  const p = buildProvider(tree, hub);
  const t = makeTask();
  await p.offer(t);
  t.sched = hub.saved.at(-1)!.sched; // as reloaded from storage
  assert.equal(p.fail(t, 'p.1'), true);
  assert.equal(await p.offer(t), 'assigned');
  assert.equal(hub.saved.at(-1)?.where, 'p.2');
});

test('waiting longer than `after` moves on; an online runner takes the task', async () => {
  const busy = fakeHub({ runners: 1 });
  busy.freeRunner = () => null;
  const p = buildProvider(tree, busy);
  const t = makeTask({ p: { i: 0, since: Date.now() - 181e3 } });
  assert.equal(await p.offer(t), 'assigned');
  assert.equal(busy.saved.at(-1)?.where, 'p.1');
  const free = fakeHub({ runners: 1 });
  assert.equal(await buildProvider(tree, free).offer(makeTask()), 'assigned');
  assert.equal(free.saved.at(-1)?.where, 'p.0');
});

test('the worker provider is unavailable without a model key; container is unavailable without binding or on dispatch error', async () => {
  const hub = fakeHub({ apiKey: '' });
  assert.equal(await buildProvider({ type: 'worker' }, hub).offer(makeTask()), 'unavailable');
  assert.equal(await buildProvider({ type: 'container' }, fakeHub({ hasContainer: false })).offer(makeTask()), 'unavailable');
  assert.equal(await buildProvider({ type: 'container' }, fakeHub({ containerFail: true })).offer(makeTask()), 'unavailable');
  assert.throws(() => buildProvider({ type: 'github-actions', repo: 'me/r' } as unknown as Parameters<typeof buildProvider>[0], hub), /unknown provider/);
  assert.throws(() => buildProvider({ type: 'nope' }, hub), /unknown provider/);

  // Cascade skips unbound container cleanly and falls back to worker (Free Plan compatibility)
  const freePlanHub = fakeHub({ hasContainer: false });
  assert.equal(await buildProvider(tree, freePlanHub).offer(makeTask()), 'assigned');
  assert.equal(freePlanHub.saved.at(-1)?.where, 'p.2');

  // In-Worker provider uses hub.modelEnv() overrides (e.g. /admin encrypted keys) when env has no key
  const overrideHub = fakeHub({ apiKey: '' });
  overrideHub.modelEnv = () => ({ OPENAI_API_KEY: 'sk-override' });
  assert.equal(
    await buildProvider({ type: 'worker', model: 'openai:gpt-5' }, overrideHub).offer(makeTask()),
    'assigned',
  );
});

test('ContainerRunner respects maxConcurrency, sleepAfterSec, instance, and visibility routing', async () => {
  const dispatched: Array<{ id: number; where: string; sleepAfterSec: number; instance?: string }> = [];
  let inflightCount = 0;
  let mode: 'ok' | 'wait' | 'fail' = 'ok';
  const hub: FakeHub = {
    ...fakeHub(),
    inflight: () => inflightCount,
    hasContainerBinding: () => true,
    async dispatchContainer(t, where, provider) {
      if (mode === 'wait') return 'wait';
      if (mode === 'fail') throw new Error('container boot failed');
      dispatched.push({ id: t.id, where, sleepAfterSec: provider.sleepAfterSec, instance: provider.instance });
      hub.save(t, where);
      return 'assigned';
    },
  };

  const p = buildProvider({ type: 'container', maxConcurrency: 1, timeoutSec: 900, sleepAfterSec: 120, instance: 'standard-1' }, hub);
  assert.ok(p instanceof ContainerRunner);
  assert.equal(p.sleepAfterSec, 120);
  assert.equal(p.instance, 'standard-1');
  assert.equal(p.leaseMs, (900 + 300) * 1000);
  assert.throws(() => buildProvider({ type: 'container', instance: 'huge' as unknown as 'lite' }, hub), /unknown container instance/);

  assert.equal(await p.offer(makeTask()), 'assigned');
  assert.deepEqual(dispatched[0], { id: 1, where: 'p', sleepAfterSec: 120, instance: 'standard-1' });

  inflightCount = 1;
  assert.equal(await p.offer(makeTask()), 'wait');

  inflightCount = 0;
  mode = 'wait';
  assert.equal(await p.offer(makeTask()), 'wait');

  mode = 'fail';
  const cascade = buildProvider({ type: 'cascade', after: 60, providers: [{ type: 'container' }, { type: 'worker' }] }, hub);
  assert.equal(await cascade.offer(makeTask()), 'assigned');
  assert.equal(hub.saved.at(-1)?.where, 'p.1');
  assert.equal(hub.notes.length, 1);

  // Fail-closed visibility routing across container + worker
  mode = 'ok';
  const visTree = buildProvider({
    type: 'cascade',
    after: 180,
    providers: [
      { type: 'container', visibility: 'public' as const },
      { type: 'container', visibility: 'private' as const },
      { type: 'worker' },
    ],
  }, hub);
  const pubTask: SchedulableTask = { ...makeTask(), id: 10, repo_private: 0 };
  assert.equal(await visTree.offer(pubTask), 'assigned');
  assert.equal(hub.saved.at(-1)?.where, 'p.0');

  const unknownTask: SchedulableTask = { ...makeTask(), id: 11, repo_private: null };
  assert.equal(await visTree.offer(unknownTask), 'assigned');
  assert.equal(hub.saved.at(-1)?.where, 'p.1');

  assert.equal(visTree.fail(pubTask, 'p.0'), true);
  assert.equal(pubTask.sched.p?.i, 2);
  assert.equal(await visTree.offer(pubTask), 'assigned');
  assert.equal(hub.saved.at(-1)?.where, 'p.2');
});

test('ReviewContainer starts container with PORT=8080, sets inactivity timeout, waits for health, and forwards /run', async () => {
  let startedOpts: Record<string, unknown> | null = null;
  let inactivityMs: number | bigint | null = null;
  let running = false;
  let healthAttempts = 0;
  let forwardedRun: { url: string; auth: string | null; body: string } | null = null;

  const fakeContainer = {
    get running() { return running; },
    start(opts?: Record<string, unknown>) {
      startedOpts = opts || null;
      running = true;
    },
    async setInactivityTimeout(ms: number | bigint) {
      inactivityMs = ms;
    },
    getTcpPort(port: number) {
      assert.equal(port, 8080);
      return {
        async fetch(input: string | URL | Request) {
          const req = input instanceof Request ? input : new Request(String(input));
          if (req.url.endsWith('/healthz')) {
            healthAttempts++;
            return new Response(healthAttempts >= 2 ? 'ok' : 'starting', { status: healthAttempts >= 2 ? 200 : 503 });
          }
          forwardedRun = {
            url: req.url,
            auth: req.headers.get('authorization'),
            body: await req.text(),
          };
          return new Response('{"type":"accepted"}\n', { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
        },
      };
    },
  };

  const env = { RUNNER_TOKEN: 'tok-container-123' };

  const healthBefore = await handleContainerFetch(fakeContainer as ContainerLike, env, new Request('https://container/health'));
  assert.deepEqual(await healthBefore.json(), { running: false });

  const runRes = await handleContainerFetch(
    fakeContainer as ContainerLike,
    env,
    new Request('https://container/run', {
      method: 'POST',
      headers: {
        authorization: 'Bearer tok-container-123',
        'content-type': 'application/json',
        'x-litecr-worker-url': 'https://litecr.example.workers.dev',
        'x-litecr-sleep-after-ms': '180000',
        'x-litecr-instance': 'basic',
      },
      body: JSON.stringify({ taskId: 42 }),
    }),
    { readyPollMs: 10 },
  );
  assert.equal(runRes.status, 200);
  assert.equal(await runRes.text(), '{"type":"accepted"}\n');
  assert.equal(healthAttempts, 2);
  assert.equal(inactivityMs, 180000);
  assert.deepEqual(startedOpts, {
    enableInternet: true,
    instance: 'basic',
    env: {
      PORT: '8080',
      RUNNER_TOKEN: 'tok-container-123',
      RUNNER_VIA: 'container',
      RUNNER_CAPACITY: '2',
      WORKER_URL: 'https://litecr.example.workers.dev',
    },
  });
  assert.deepEqual(forwardedRun, {
    url: 'http://container/run',
    auth: 'Bearer tok-container-123',
    body: '{"taskId":42}',
  });

  // Missing container binding returns 503
  assert.equal((await handleContainerFetch(undefined, {}, new Request('https://container/run', { method: 'POST' }))).status, 503);

  // Readiness timeout returns 502 (not 503) so Hub surfaces boot failure instead of looping as busy
  const deadContainer: ContainerLike = {
    get running() { return true; },
    start() {},
    async setInactivityTimeout() {},
    getTcpPort() {
      return { async fetch() { return new Response('not found', { status: 404 }); } };
    },
  };
  const timeoutRes = await handleContainerFetch(
    deadContainer,
    env,
    new Request('https://container/run', { method: 'POST', body: '{}' }),
    { readyTimeoutMs: 25, readyPollMs: 5 },
  );
  assert.equal(timeoutRes.status, 502);
  assert.match(await timeoutRes.text(), /not ready in time/);
});

test('graphqlAuthorAllowed strips only a literal [bot] suffix', () => {
  assert.equal(graphqlAuthorAllowed(['scott', 'bob'], 'Scott'), true);
  assert.equal(graphqlAuthorAllowed(['bob'], 'bo'), false);
  assert.equal(graphqlAuthorAllowed(['dependabot[bot]'], 'dependabot'), true);
  assert.equal(graphqlAuthorAllowed(['alice'], 'Copilot'), false);
});

test('reopenWaitMs gives failed tasks one 30-min reopen then backs off to 6 h and 24 h', () => {
  assert.equal(reopenWaitMs('done', 0), 6 * 3600 * 1000);
  assert.equal(reopenWaitMs('skipped', 0), 6 * 3600 * 1000);
  assert.equal(reopenWaitMs('failed', 0), 30 * 60 * 1000);
  assert.equal(reopenWaitMs('failed', 1), 6 * 3600 * 1000);
  assert.equal(reopenWaitMs('failed', 2), 24 * 3600 * 1000);
  assert.equal(reopenWaitMs('failed', 10), 24 * 3600 * 1000);
});

test('computeAdmissionDeadlineMs reserves room for an in-flight review', () => {
  // 85-min job deadline - 40-min review timeout = 45-min admission cutoff (caps 50-min maxRuntimeMs)
  assert.equal(computeAdmissionDeadlineMs({ maxRuntimeMs: 3000e3, jobDeadlineMs: 5100e3, taskTimeoutMs: 2400e3 }), 2700e3);
  // Longer review timeout (60 min) drains even earlier (25 min) so 25 + 60 = 85 min < 90-min job cap
  assert.equal(computeAdmissionDeadlineMs({ maxRuntimeMs: 2700e3, jobDeadlineMs: 5100e3, taskTimeoutMs: 3600e3 }), 1500e3);
  // Standalone maxRuntimeMs without jobDeadlineMs is respected verbatim
  assert.equal(computeAdmissionDeadlineMs({ maxRuntimeMs: 500, taskTimeoutMs: 2400e3 }), 500);
  // Huge taskTimeoutMs never collapses admission window to 0
  assert.ok(computeAdmissionDeadlineMs({ maxRuntimeMs: 2700e3, jobDeadlineMs: 5100e3, taskTimeoutMs: 99999e3 }) > 0);
});

test('draining runner with an in-flight task reconnects after socket drop with draining: true and running ids', async () => {
  const git = makeGitRemote();
  const gh = await startFakeGitHub({ head: git.head, bare: git.bare });
  const origWS = globalThis.WebSocket;
  const prevDelay = process.env.FAKE_FIRST_PASS_DELAY_MS;
  const hellos: Array<Record<string, unknown>> = [];
  const results: Array<Record<string, unknown>> = [];
  let socketsOpened = 0;

  class ReconnectingFakeWS {
    readyState = 1;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    readonly index: number;
    constructor() {
      this.index = ++socketsOpened;
      setTimeout(() => {
        this.onopen?.();
        if (this.index === 1) {
          this.onmessage?.({ data: JSON.stringify({ type: 'ready', runnerId: 'r-1' }) });
          this.onmessage?.({
            data: JSON.stringify({
              type: 'task',
              id: 91,
              attempt: 1,
              token: 'inst-token',
              task: { repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head },
            }),
          });
          // Drain while task #91 is still in flight, then drop the socket abruptly
          setTimeout(() => {
            this.onmessage?.({ data: JSON.stringify({ type: 'drain', reason: 'test-drain' }) });
            this.readyState = 3;
            this.onclose?.({ code: 1006, reason: 'network blip' });
          }, 80);
        } else {
          this.onmessage?.({ data: JSON.stringify({ type: 'ready', runnerId: 'r-2' }) });
          this.onmessage?.({ data: JSON.stringify({ type: 'drain_ack' }) });
        }
      }, 10);
    }
    send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      const m = JSON.parse(String(data)) as Record<string, unknown>;
      if (m.type === 'hello') hellos.push(m);
      if (m.type === 'result') results.push(m);
    }
    close(): void {
      this.readyState = 3;
    }
  }

  try {
    process.env.FAKE_FIRST_PASS_DELAY_MS = '1500';
    globalThis.WebSocket = ReconnectingFakeWS as unknown as typeof WebSocket;
    const cfg = loadConfig({
      BOT_SLUG: BOT,
      GITHUB_API: gh.api,
      GITHUB_GIT_BASE: git.gitBase,
      WORK_DIR: path.join(git.root, 'wd'),
      ANTHROPIC_API_KEY: 'test-model-key',
      ANTHROPIC_BASE_URL: gh.api,
      REVIEW_AUTHORS: 'alice',
    });
    const handle = startSelfHosted({
      workerUrl: 'https://worker.test',
      runnerToken: 'tok',
      group: '',
      bootId: '   ',
      via: 'self-hosted',
      config: cfg,
      notify: () => {},
      log: () => {},
    });
    await handle.done;
    assert.equal(socketsOpened, 2, 'draining runner with in-flight task must reconnect after socket drop');
    assert.equal(hellos[1]?.draining, true);
    assert.deepEqual(hellos[1]?.running, [91]);
    assert.ok(typeof hellos[0]?.bootId === 'string' && hellos[0].bootId.length > 0);
    assert.equal(hellos[1]?.bootId, hellos[0]?.bootId);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.id, 91);
    assert.equal(results[0]?.status, 'done');
  } finally {
    globalThis.WebSocket = origWS;
    if (prevDelay === undefined) delete process.env.FAKE_FIRST_PASS_DELAY_MS; else process.env.FAKE_FIRST_PASS_DELAY_MS = prevDelay;
    gh.server.close();
    fs.rmSync(git.root, { recursive: true, force: true });
  }
});

test('HttpRunner dispatches via dispatchHttp, respects maxConcurrency/503 wait, backs off on error, and cascades cleanly', async () => {
  const dispatched: Array<{ id: number; where: string; url: string }> = [];
  let inflightCount = 0;
  let httpMode: 'ok' | 'wait' | 'fail' = 'ok';
  const hub: FakeHub = {
    ...fakeHub({ apiKey: 'k' }),
    inflight: () => inflightCount,
    async dispatchHttp(t, path, cfg) {
      if (httpMode === 'wait') return 'wait';
      if (httpMode === 'fail') throw new Error('HTTP 500');
      dispatched.push({ id: t.id, where: path, url: cfg.url });
      hub.save(t, path);
      return 'assigned';
    },
  };

  const p = buildProvider({ type: 'http', url: 'https://runner.example.run.app/', maxConcurrency: 1, timeoutSec: 600 }, hub);
  assert.ok(p instanceof HttpRunner);
  assert.equal(p.url, 'https://runner.example.run.app');
  assert.equal(p.timeoutSec, 600);

  // Normal dispatch
  assert.equal(await p.offer(makeTask()), 'assigned');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]?.url, 'https://runner.example.run.app');

  // Concurrency cap -> wait
  inflightCount = 1;
  assert.equal(await p.offer(makeTask()), 'wait');
  inflightCount = 0;

  // 503/429 busy -> wait (without triggering unavailable backoff)
  httpMode = 'wait';
  assert.equal(await p.offer(makeTask()), 'wait');
  httpMode = 'ok';
  assert.equal(await p.offer(makeTask()), 'assigned');

  // Dispatch error -> unavailable (and cascade falls through to worker)
  httpMode = 'fail';
  const cascade = buildProvider({
    type: 'cascade',
    after: 180,
    providers: [
      { type: 'self-hosted', offlineAfter: 60 },
      { type: 'http', url: 'https://runner.example.run.app' },
      { type: 'worker' },
    ],
  }, hub);
  const t = makeTask();
  assert.equal(await cascade.offer(t), 'assigned');
  assert.equal(hub.saved.at(-1)?.where, 'p.2');
});

test('shouldDeferThreadTask defers thread tasks only while a review is active on the same PR', () => {
  const active = new Set([prReviewKey('Acme/App', 42)]);
  assert.equal(shouldDeferThreadTask({ trigger: 'thread', repo: 'acme/app', pr: 42 }, active), true);
  assert.equal(shouldDeferThreadTask({ trigger: 'thread', repo: 'ACME/APP', pr: 42 }, active), true);
  assert.equal(shouldDeferThreadTask({ trigger: 'thread', repo: 'acme/app', pr: 43 }, active), false);
  assert.equal(shouldDeferThreadTask({ trigger: 'thread', repo: 'other/app', pr: 42 }, active), false);
  assert.equal(shouldDeferThreadTask({ trigger: 'auto', repo: 'acme/app', pr: 42 }, active), false);
  assert.equal(shouldDeferThreadTask({ trigger: 'command', repo: 'acme/app', pr: 42 }, active), false);
  assert.equal(shouldDeferThreadTask({ trigger: 'pause', repo: 'acme/app', pr: 42 }, active), false);
  assert.equal(shouldDeferThreadTask({ trigger: 'thread', repo: 'acme/app', pr: 42 }, new Set()), false);
});


