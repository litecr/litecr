import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProvider } from '../worker/src/providers.js';

// A stand-in for the Hub: records what was assigned where, with the task's schedule as it was saved.
function fakeHub({ runners = 0, actionsFail = false, apiKey = 'k' } = {}) {
  const hub = {
    env: { ANTHROPIC_API_KEY: apiKey }, saved: [], notes: [],
    freeRunner: () => (runners ? { st: { id: 'r1' } } : null),
    runnerCount: () => runners, lastRunnerSeen: () => 0, inflight: () => 0,
    notify: (t) => hub.notes.push(t),
    save(t, where) { hub.saved.push({ where, sched: JSON.parse(JSON.stringify(t.sched)) }); },
    async assignToRunner(t, path) { hub.save(t, path); },
    async dispatchWorkflow(t, path) { if (actionsFail) throw new Error('403'); hub.save(t, path); },
    async reviewInWorker(t, path) { hub.save(t, path); },
  };
  return hub;
}
const tree = { type: 'cascade', after: 180, providers: [{ type: 'self-hosted', offlineAfter: 60 }, { type: 'github-actions', repo: 'me/r' }, { type: 'worker' }] };

test('cascade skips an offline self-hosted provider and saves its stage with the assignment', async () => {
  const hub = fakeHub();
  const p = buildProvider(tree, hub);
  const t = { sched: {}, updated_at: Date.now() };
  assert.equal(await p.offer(t), 'assigned');
  assert.deepEqual(hub.saved.at(-1).where, 'p.1');
  assert.equal(hub.saved.at(-1).sched.p.i, 1);
});

test('a failure moves the retry to the next provider', async () => {
  const hub = fakeHub();
  const p = buildProvider(tree, hub);
  const t = { sched: {}, updated_at: Date.now() };
  await p.offer(t);
  t.sched = hub.saved.at(-1).sched; // as reloaded from storage
  assert.equal(p.fail(t, 'p.1'), true);
  assert.equal(await p.offer(t), 'assigned');
  assert.equal(hub.saved.at(-1).where, 'p.2');
});

test('waiting longer than `after` moves on; an online runner takes the task', async () => {
  const busy = fakeHub({ runners: 1 });
  busy.freeRunner = () => null;
  const p = buildProvider(tree, busy);
  const t = { sched: { p: { i: 0, since: Date.now() - 181e3 } }, updated_at: Date.now() };
  assert.equal(await p.offer(t), 'assigned');
  assert.equal(busy.saved.at(-1).where, 'p.1');
  const free = fakeHub({ runners: 1 });
  assert.equal(await buildProvider(tree, free).offer({ sched: {}, updated_at: Date.now() }), 'assigned');
  assert.equal(free.saved.at(-1).where, 'p.0');
});

test('the worker provider is unavailable without a model key; default tree is the worker provider', async () => {
  const hub = fakeHub({ apiKey: '' });
  assert.equal(await buildProvider({ type: 'worker' }, hub).offer({ sched: {} }), 'unavailable');
  assert.equal(await buildProvider({ type: 'github-actions', repo: 'me/r' }, fakeHub({ actionsFail: true })).offer({ sched: {} }), 'unavailable');
  assert.throws(() => buildProvider({ type: 'nope' }, hub), /unknown provider/);
});

test('graphqlAuthorAllowed strips only a literal [bot] suffix', async () => {
  const { graphqlAuthorAllowed } = await import('../worker/src/util.js');
  assert.equal(graphqlAuthorAllowed(['scott', 'bob'], 'Scott'), true);
  assert.equal(graphqlAuthorAllowed(['bob'], 'bo'), false);
  assert.equal(graphqlAuthorAllowed(['dependabot[bot]'], 'dependabot'), true);
  assert.equal(graphqlAuthorAllowed(['alice'], 'Copilot'), false);
});

test('reopenWaitMs gives failed tasks one 30-min reopen then backs off to 6 h and 24 h', async () => {
  const { reopenWaitMs } = await import('../worker/src/util.js');
  assert.equal(reopenWaitMs('done', 0), 6 * 3600 * 1000);
  assert.equal(reopenWaitMs('skipped', 0), 6 * 3600 * 1000);
  assert.equal(reopenWaitMs('failed', 0), 30 * 60 * 1000);
  assert.equal(reopenWaitMs('failed', 1), 6 * 3600 * 1000);
  assert.equal(reopenWaitMs('failed', 2), 24 * 3600 * 1000);
  assert.equal(reopenWaitMs('failed', 10), 24 * 3600 * 1000);
});
