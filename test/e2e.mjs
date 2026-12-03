// End to end: `wrangler dev` (the real Worker + Hub) against a fake GitHub and a local git remote,
// with an in-process self-hosted runner and the run-task CLI standing in for GitHub Actions.
// Run: node test/e2e.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BOT, makeGitRemote, startFakeGitHub, addComment, replyInThread } from './fake-github.mjs';
import { DIAGRAM_MARKER, DIAGRAM_BRANCH_MARKER } from '../core/diagram-shared.js';
import { startSelfHosted } from '../runner/self-hosted.js';
import { loadConfig } from '../core/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const PORT = Number(process.env.E2E_PORT || 8788);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = 'e2e-webhook-secret';
const RUNNER_TOKEN = 'e2e-runner-token';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log('  ', ...a);

async function until(what, fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for ' + what); await sleep(250); }
}

const git = makeGitRemote();
const gh = await startFakeGitHub({ head: git.head, bare: git.bare });
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }); // as GitHub hands it out
const envFile = path.join(os.tmpdir(), `prb-e2e-${process.pid}.env`);
const provider = { type: 'cascade', after: 4, providers: [{ type: 'self-hosted', offlineAfter: 2 }, { type: 'github-actions', repo: 'acme/runner' }] };
const persist = fs.mkdtempSync(path.join(os.tmpdir(), 'prb-e2e-state-'));
let wrangler, wlog = '';

// Everything goes through the env file: command-line quoting differs between shells.
async function startWorker(extra) {
  fs.writeFileSync(envFile, [`GITHUB_WEBHOOK_SECRET=${SECRET}`, `RUNNER_TOKEN=${RUNNER_TOKEN}`, `GITHUB_API=${gh.api}`,
    `GITHUB_APP_PRIVATE_KEY="${pem.trim().replace(/\n/g, '\\n')}"`, ...extra, ''].join('\n'));
  wrangler = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['wrangler', 'dev', '-c', 'wrangler.test.jsonc', '--port', String(PORT), '--ip', '127.0.0.1',
    '--env-file', envFile, '--persist-to', persist],
    { cwd: path.join(root, 'worker'), stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32', detached: process.platform !== 'win32' });
  wrangler.stdout.on('data', d => wlog += d); wrangler.stderr.on('data', d => wlog += d);
  await until('wrangler dev', async () => { try { return (await fetch(BASE + '/')).ok; } catch { return false; } }, 90000);
}
function stopWorker() {
  if (!wrangler) return;
  if (process.platform === 'win32') { try { execFileSync('taskkill', ['/T', '/F', '/PID', String(wrangler.pid)], { stdio: 'ignore' }); } catch {} }
  else { try { process.kill(-wrangler.pid, 'SIGTERM'); } catch { wrangler.kill(); } } // the whole group: npx, wrangler, workerd
  wrangler = null;
}

const config = loadConfig({ BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase, WORK_DIR: path.join(git.root, 'wd'),
  CLAUDE_BIN: path.join(here, 'fake-claude.mjs'), REVIEW_AUTHORS: 'alice', REVIEWER_ENV: 'FAKE_REVIEW,FAKE_CLAUDE_FAIL,FAKE_THREAD_STATUS' });
const notes = [];
let runner;

function cleanup() {
  try { runner?.stop(); } catch {}
  gh.server.close();
  stopWorker();
  fs.rmSync(envFile, { force: true });
}

async function hook(event, payload) {
  const body = JSON.stringify({ installation: { id: 1 }, repository: { full_name: 'acme/app' }, ...payload });
  const sig = 'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex');
  const r = await fetch(BASE + '/webhook', { method: 'POST', body, headers: { 'x-github-event': event, 'x-github-delivery': crypto.randomUUID(), 'x-hub-signature-256': sig } });
  return [r.status, await r.text()];
}
const prEvent = (action = 'synchronize') => ({ action, pull_request: { ...gh.s.prs['acme/app#1'] } });
const status = async () => (await fetch(BASE + '/status', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json();
const reviews = () => gh.s.reviews['acme/app#1'];

function newHead(n) {
  const sh = (...a) => execFileSync('git', a, { cwd: git.work, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(git.work, 'app.js'), `const a = ${n};\nconst b = a + 1;\nexport { b };\n`);
  sh('commit', '-qam', `change ${n}`);
  const head = sh('rev-parse', 'HEAD');
  sh('push', '-q', git.bare, `HEAD:refs/pull/1/head`, '--force');
  gh.s.prs['acme/app#1'].head.sha = head;
  return head;
}

function runTaskCli(id) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(root, 'cli.js'), 'run-task', String(id)], { env: { ...process.env, WORKER_URL: BASE, RUNNER_TOKEN,
      BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase, WORK_DIR: path.join(git.root, 'wd-actions'),
      CLAUDE_BIN: path.join(here, 'fake-claude.mjs'), REVIEW_AUTHORS: 'alice', REVIEWER_ENV: 'FAKE_REVIEW,FAKE_CLAUDE_FAIL,FAKE_THREAD_STATUS' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
    p.on('exit', code => resolve({ code, out }));
  });
}

try {
  await startWorker([`PROVIDER='${JSON.stringify(provider)}'`]);

  // --- entry checks
  {
    const r = await fetch(BASE + '/webhook', { method: 'POST', body: '{}', headers: { 'x-github-event': 'ping', 'x-hub-signature-256': 'sha256=00' } });
    assert.equal(r.status, 401);
    assert.deepEqual(await hook('ping', {}), [200, 'pong']);
    assert.equal((await hook('pull_request', { action: 'closed', pull_request: gh.s.prs['acme/app#1'] }))[0], 204);
    assert.equal((await hook('pull_request', { action: 'synchronize', pull_request: { ...gh.s.prs['acme/app#1'], user: { login: 'eve' } } }))[0], 204);
    assert.equal((await fetch(BASE + '/status', { method: 'POST' })).status, 404);
    log('ok  signature, filters, auth');
  }

  // --- self-hosted runner reviews a push
  runner = startSelfHosted({ workerUrl: BASE, runnerToken: RUNNER_TOKEN, capacity: 1, name: 'e2e', config, notify: t => notes.push(t), log: () => {} });
  await until('runner connected', async () => (await status()).runners.length === 1);
  const [code] = await hook('pull_request', prEvent());
  assert.equal(code, 202);
  await until('self-hosted review', () => reviews().length === 1);
  assert.equal(reviews()[0].commit_id, git.head);
  await until('task done', async () => (await status()).counts.done === 1);
  log('ok  self-hosted review of a push');

  // --- redelivery of the same push: no second review
  await hook('pull_request', prEvent());
  await sleep(3000);
  assert.equal(reviews().length, 1);
  log('ok  same head is not reviewed twice');

  // --- the Check of that review: queued -> in_progress -> completed (informational), untouched by the redelivery
  {
    const [c] = gh.s.checks.filter(x => x.head_sha === git.head);
    assert.equal(gh.s.checks.filter(x => x.head_sha === git.head).length, 1);
    assert.equal(c.name, 'pr-review-bot');
    await until('check completed', () => c.status === 'completed');
    assert.deepEqual(c.history, ['queued', 'in_progress', 'completed']);
    assert.equal(c.conclusion, 'neutral');
    assert.equal(c.output.title, 'Issues found');
    assert.match(c.output.summary, /\[The review\]\(https:\/\/github\.test\/r\//);
    const before = reviews().length;
    const [code3] = await hook('check_run', { action: 'rerequested', sender: { login: 'alice' },
      check_run: { id: c.id, name: 'pr-review-bot', app: { id: 1 }, head_sha: git.head, pull_requests: [{ number: 1 }] } });
    assert.equal(code3, 202);
    await until('re-run review', () => reviews().length === before + 1);
    const rerun = await until('re-run check completed', () => gh.s.checks.filter(x => x.head_sha === git.head && x.status === 'completed').length === 2 && gh.s.checks.at(-1));
    assert.notEqual(rerun.id, c.id);
    log('ok  check run lifecycle and re-run');
  }

  // --- review command through the runner
  const c1 = addComment(gh.s, { body: `@${BOT} review`, at: new Date(Date.now() + 500) });
  await sleep(600);
  await hook('issue_comment', { action: 'created', issue: { number: 1, pull_request: {} }, comment: { id: c1, body: `@${BOT} review`, user: { login: 'alice', type: 'User' } } });
  // a second task while the one runner (capacity 1) is busy has to wait for it
  const headB = newHead('b');
  await hook('pull_request', prEvent());
  await until('command review', () => reviews().length >= 2);
  // The command may review headB itself; either way the waiting auto task must reach a final state
  // before the runner is stopped below.
  await until('queued task finished after the busy runner', async () =>
    ['done', 'skipped'].includes((await status()).recent.find(t => t.head_sha === headB && t.trigger === 'auto')?.state));
  assert.ok(reviews().some(r => r.commit_id === headB));
  assert.ok(!/syntax error/.test(wlog), 'hub saved a waiting task');
  assert.deepEqual(gh.s.reactions[c1].map(x => x.content), ['eyes']);
  log('ok  review command');

  // --- a reply in the bot's thread: checked by the runner and answered (the stand-in says still present, so it stays open)
  {
    process.env.FAKE_THREAD_STATUS = 'still_present';
    const root = reviews().at(-1).comments[0]; // the open thread of the latest round (earlier ones were judged fixed and resolved)
    assert.ok(reviews()[0].comments[0].resolved, 'the Worker resolved the thread round 2 judged fixed');
    assert.ok(gh.s.tokenPermissions.some(pm => pm.contents === 'write') && gh.s.tokenPermissions.filter(pm => pm.pull_requests === 'write' && pm.issues === 'write').every(pm => pm.contents === 'read'), 'runner tokens never carry contents: write');
    const id = replyInThread(gh.s, { rootId: root.id, body: 'Fixed, please check.' });
    const [code2] = await hook('pull_request_review_comment', { action: 'created', pull_request: { number: 1 },
      comment: { id, in_reply_to_id: root.id, body: 'Fixed, please check.', user: { login: 'alice', type: 'User' } } });
    assert.equal(code2, 202);
    await until('thread answered', () => root.replies.at(-1).login === `${BOT}[bot]`);
    assert.match(root.replies.at(-1).body, /Still present/);
    assert.ok(!root.resolved);
    delete process.env.FAKE_THREAD_STATUS;
    log('ok  thread follow-up');
  }

  // --- runner offline: the cascade falls back to GitHub Actions
  await runner.stop(); runner = null;
  await until('runner gone', async () => (await status()).runners.length === 0);
  // two pushes while no runner is around: the first head's task is superseded and its Check completes as skipped
  const head1b = newHead('1b');
  await hook('pull_request', prEvent());
  const head2 = newHead(2);
  await hook('pull_request', prEvent());
  {
    const c1b = await until('superseded check', () => gh.s.checks.find(x => x.head_sha === head1b && x.status === 'completed'));
    assert.equal(c1b.conclusion, 'skipped');
    assert.match(c1b.output.summary, /superseded/);
  }
  const d = await until('workflow dispatch', () => gh.s.dispatches[0], 40000);
  assert.equal(d.repo, 'acme/runner'); assert.equal(d.workflow, 'review.yml'); assert.equal(d.ref, 'main');
  const run1 = await runTaskCli(d.inputs.task_id);
  assert.equal(run1.code, 0, run1.out);
  assert.equal(reviews().at(-1).commit_id, head2);
  assert.ok(reviews().at(-1).body.includes('**Previous findings**\n- ✅ fixed · #1 `app.js:2`'), 'Actions run continues from the earlier round');
  assert.match(reviews().at(-1).body, /· github-actions. Comment/);
  const st = await status();
  assert.equal(st.recent.find(t => String(t.id) === d.inputs.task_id).state, 'done');
  assert.equal((await runTaskCli(d.inputs.task_id)).code, 1); // a finished task cannot be claimed again
  log('ok  fallback to GitHub Actions');

  // --- reconciliation picks up a command whose webhook never arrived
  gh.s.prs['acme/app#2'] = { ...gh.s.prs['acme/app#1'], number: 2, user: { login: 'Copilot' }, head: { sha: 'c'.repeat(40), ref: 'x' } };
  addComment(gh.s, { pr: 'acme/app#2', body: `@${BOT} review`, login: 'mallory', at: new Date(Date.now() + 500) }); // recovered, then refused (no write access)
  const c2 = addComment(gh.s, { body: `hey @${BOT} review please`, at: new Date(Date.now() + 500) });
  await sleep(600);
  const before = reviews().length;
  const rec = await (await fetch(BASE + '/reconcile', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json();
  assert.equal(rec.created, 2); // the command on #1, and the command (not an auto review) on Copilot's #2
  assert.equal((await status()).recent.filter(t => t.pr === 2).map(t => t.trigger).join(), 'command');
  const ds = await until('two dispatches', () => gh.s.dispatches.length >= 3 && gh.s.dispatches.slice(1, 3), 40000);
  for (const d2 of ds) assert.equal((await runTaskCli(d2.inputs.task_id)).code, 0);
  delete gh.s.prs['acme/app#2'];
  assert.equal(reviews().length, before + 1);
  assert.deepEqual(gh.s.reactions[c2].map(x => x.content), ['eyes']);
  const rec2 = await (await fetch(BASE + '/reconcile', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json();
  assert.equal(rec2.created, 0);
  assert.ok(gh.s.calls.includes('denied /app/installations/2/access_tokens') && !gh.s.calls.includes('denied /app/installations/3/access_tokens'), 'broken installation tried, suspended one skipped');
  log('ok  reconciliation');

  // --- a failed run is retried on the next provider; a runner coming back takes new work
  const head3 = newHead(3);
  runner = startSelfHosted({ workerUrl: BASE, runnerToken: RUNNER_TOKEN, capacity: 1, name: 'e2e', config, notify: t => notes.push(t), log: () => {} });
  await until('runner back', async () => (await status()).runners.length === 1);
  process.env.FAKE_CLAUDE_FAIL = '1';
  await hook('pull_request', prEvent());
  const d3 = await until('retry dispatched to Actions after the runner failed', () => gh.s.dispatches[3], 90000); // the retry waits 30 s first
  delete process.env.FAKE_CLAUDE_FAIL;
  assert.ok(notes.some(n => /failed/.test(n)), 'runner failure notified');
  assert.equal((await runTaskCli(d3.inputs.task_id)).code, 0);
  assert.equal(reviews().at(-1).commit_id, head3);
  log('ok  failure on self-hosted falls through to Actions');

  // --- redeploy with the default provider (in-Worker, diff only); the old tree's state must not get in the way
  await runner.stop(); runner = null;
  stopWorker();
  await until('port free', async () => { try { await fetch(BASE + '/'); return false; } catch { return true; } });
  // the in-Worker provider with Gemini (through the AI SDK), CHECK=full
  await startWorker(['GOOGLE_GENERATIVE_AI_API_KEY=test-model-key', `GOOGLE_BASE_URL=${gh.api}/v1beta`, 'CHECK=full',
    `PROVIDER='{"type":"worker","model":"google:gemini-2.5-flash"}'`]);
  const head4 = newHead(4);
  await hook('pull_request', prEvent());
  await until('in-Worker review', () => reviews().at(-1).commit_id === head4);
  const w = reviews().at(-1);
  assert.match(w.body, /^Diff-only review./);
  assert.match(w.body, /⚠️ still present · #1/);
  assert.equal(w.event, 'REQUEST_CHANGES'); // CHECK=full: a still-present finding blocks
  { const c = await until('strict check', () => gh.s.checks.find(x => x.head_sha === head4 && x.status === 'completed')); assert.equal(c.conclusion, 'failure'); }
  assert.match(w.body, /· worker · google:gemini-2.5-flash./);
  assert.equal(gh.s.modelCalls.at(-1).api, 'google');
  assert.match(gh.s.modelCalls[0].prompt, /<since-last-review>/);
  assert.deepEqual(w.comments.map(c => [c.path, c.line]), [['app.js', 1]]);
  assert.equal(gh.s.modelCalls.length, 1);
  assert.match(gh.s.modelCalls[0].prompt, /const a = 4;/);
  await until('task done', async () => (await status()).recent.find(t => t.head_sha === head4)?.state === 'done');
  log('ok  in-Worker (diff-only) review after a PROVIDER change');

  // --- reconciliation finds a reply nobody answered (no webhook); the in-Worker provider answers it
  {
    const root = reviews().at(-1).comments[0];
    replyInThread(gh.s, { rootId: root.id, body: 'This is intended.' });
    const rec = await (await fetch(BASE + '/reconcile', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json();
    assert.ok(rec.created >= 1);
    await until('thread answered in the Worker', () => root.replies.at(-1).login === `${BOT}[bot]`);
    assert.match(root.replies.at(-1).body, /Still present/);
    assert.match(gh.s.threadModelCalls[0].prompt, /<file path="app\.js">/);
    assert.ok(!root.resolved);
    log('ok  thread follow-up by reconciliation, in the Worker');
  }

  // --- .github/review-bot.yml (path_filters + path_instructions) and @<bot> pause / resume in Worker
  {
    const baseSha = execFileSync('git', ['rev-parse', 'main'], { cwd: git.work, encoding: 'utf8' }).trim();
    gh.s.prs['acme/app#1'].base.sha = baseSha;
    gh.s.files[`${baseSha}:.github/review-bot.yml`] = [
      'path_filters:',
      '  - "!*.lock"',
      'path_instructions:',
      '  - path: "*.js"',
      '    instructions: "WORKER_RULE_MARKER"',
    ].join('\n');

    // Pause via webhook: bot posts confirmation marker and skips future auto reviews & reconcile.
    const pauseCid = addComment(gh.s, { body: `@${BOT} pause`, login: 'alice', at: new Date(Date.now() + 500) });
    const [pStatus, pBody] = await hook('issue_comment', {
      action: 'created', issue: { number: 1, pull_request: {} },
      comment: { id: pauseCid, body: `@${BOT} pause`, user: { login: 'alice', type: 'User' } },
    });
    assert.equal(pStatus, 202);
    assert.equal(pBody, 'paused');
    assert.deepEqual(gh.s.reactions[pauseCid].map(x => x.content), ['eyes']);

    const head5 = newHead(5);
    const beforePause = reviews().length;
    await hook('pull_request', prEvent());
    await until('paused auto task skipped', async () =>
      (await status()).recent.find(t => t.head_sha === head5 && t.trigger === 'auto')?.state === 'skipped');
    assert.equal(reviews().length, beforePause);
    // Reconciliation also respects the paused state.
    const recPaused = await (await fetch(BASE + '/reconcile', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json();
    assert.equal(recPaused.created, 0);

    // Simulate an unhandled pause comment whose webhook was dropped before the writer posted resume.
    const oldPauseId = addComment(gh.s, { body: `@${BOT} pause`, login: 'alice', at: new Date(Date.now() + 700) });

    // Resume via webhook, then a new push is reviewed with path_instructions injected.
    const resumeCid = addComment(gh.s, { body: `@${BOT} resume`, login: 'alice', at: new Date(Date.now() + 1000) });
    const [rStatus, rBody] = await hook('issue_comment', {
      action: 'created', issue: { number: 1, pull_request: {} },
      comment: { id: resumeCid, body: `@${BOT} resume`, user: { login: 'alice', type: 'User' } },
    });
    assert.equal(rStatus, 202);
    assert.equal(rBody, 'resumed');

    const head6 = newHead(6);
    gh.s.linkedIssues['acme/app#1'] = [{
      number: 77,
      title: 'Worker linked issue check',
      state: 'OPEN',
      body: 'LINKED_ISSUE_MARKER',
      repository: { nameWithOwner: 'acme/app' },
      labels: { nodes: [{ name: 'bug' }] },
      comments: { nodes: [] },
    }];
    await hook('pull_request', prEvent());
    await until('resumed review', () => reviews().at(-1).commit_id === head6);
    assert.match(gh.s.modelCalls.at(-1).prompt, /WORKER_RULE_MARKER/);
    assert.match(gh.s.modelCalls.at(-1).prompt, /LINKED_ISSUE_MARKER/);
    delete gh.s.linkedIssues['acme/app#1'];

    // With oldPauseId (< resumeCid) and a newer non-writer pause: reconcile must neither replay the old pause
    // nor repeatedly mint control tokens for the non-writer on subsequent runs.
    addComment(gh.s, { body: `@${BOT} pause`, login: 'mallory', at: new Date(Date.now() + 2000) });
    await (await fetch(BASE + '/reconcile', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json();
    assert.ok(!Object.values(gh.s.comments).some(c => c.user.login === `${BOT}[bot]` && c.body.includes(`comment=${oldPauseId}`)));
    const controlTokensBefore = gh.s.tokenPermissions.filter(p => p.issues === 'write').length;
    await (await fetch(BASE + '/reconcile', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json();
    assert.equal(gh.s.tokenPermissions.filter(p => p.issues === 'write').length, controlTokensBefore);

    // Explicit @<bot> review when path_filters exclude every changed file posts a short review and does not loop on reconcile.
    gh.s.files[`${baseSha}:.github/review-bot.yml`] = 'path_filters:\n  - "!*.js"\n';
    const beforeAllExcl = reviews().length;
    await new Promise(r => setTimeout(r, 20));
    const allExclCid = addComment(gh.s, { body: `@${BOT} review`, login: 'alice' });
    await hook('issue_comment', {
      action: 'created', issue: { number: 1, pull_request: {} },
      comment: { id: allExclCid, body: `@${BOT} review`, user: { login: 'alice', type: 'User' } },
    });
    await until('all-excluded command posts explicit review', () => reviews().length > beforeAllExcl);
    assert.match(reviews().at(-1).body, /excluded by `\.github\/review-bot\.yml` `path_filters`/);
    const recAfterExcl = await (await fetch(BASE + '/reconcile', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json();
    assert.equal(recAfterExcl.created, 0);

    delete gh.s.files[`${baseSha}:.github/review-bot.yml`];
    log('ok  .github/review-bot.yml and pause/resume');
  }

  // --- opt-in orphan-branch visual diagrams (DIAGRAMS=on + REVIEW_DIAGRAM=always)
  {
    stopWorker();
    await until('port free', async () => { try { await fetch(BASE + '/'); return false; } catch { return true; } });
    await startWorker([`PROVIDER='{"type":"self-hosted"}'`, 'DIAGRAMS=on', 'DIAGRAM_BRANCH=pr-review-bot-assets']);
    const diagConfig = loadConfig({
      BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase, WORK_DIR: path.join(git.root, 'wd-diag'),
      CLAUDE_BIN: path.join(here, 'fake-claude.mjs'), REVIEW_AUTHORS: 'alice',
      REVIEW_DIAGRAM: 'always', REVIEWER_ENV: 'FAKE_DIAGRAM',
    });
    runner = startSelfHosted({ workerUrl: BASE, runnerToken: RUNNER_TOKEN, capacity: 1, name: 'e2e-diag', config: diagConfig, notify: t => notes.push(t), log: () => {} });
    await until('diagram runner connected', async () => (await status()).runners.length === 1);

    const head7 = newHead(7);
    await hook('pull_request', prEvent());
    await until('diagram comment created', () =>
      Object.values(gh.s.comments).some(c => c.pr === 'acme/app#1' && c.body.includes(DIAGRAM_MARKER)));
    await until('head7 task done', async () => (await status()).recent.find(t => t.head_sha === head7)?.state === 'done');
    const ref1 = gh.s.git.refs['refs/heads/pr-review-bot-assets'];
    assert.ok(ref1, 'orphan branch created');
    const sha1 = ref1.object.sha;
    const commit1 = gh.s.git.commits[sha1];
    assert.deepEqual(commit1.parents, [], 'initial asset commit is an orphan root');
    const rootTree1 = gh.s.git.trees[commit1.tree.sha];
    assert.ok(rootTree1.some(e => e.path === DIAGRAM_BRANCH_MARKER), 'ownership marker present');
    assert.ok(rootTree1.some(e => e.path === 'pr-1' && e.type === 'tree'), 'pr-1 asset folder present');
    const sticky1 = Object.values(gh.s.comments).filter(c => c.pr === 'acme/app#1' && c.body.includes(DIAGRAM_MARKER));
    assert.equal(sticky1.length, 1);
    assert.match(sticky1[0].body, new RegExp(head7.slice(0, 7)));
    assert.match(sticky1[0].body, /\/acme\/app\/raw\/pr-review-bot-assets\/pr-1\//);
    // Runner and comment tokens never carry contents: write; only Worker git-publish tokens get contents: write.
    assert.ok(gh.s.tokenPermissions.filter(pm => pm.pull_requests === 'write' && pm.issues === 'write').every(pm => pm.contents !== 'write'));

    // Second push with an updated diagram advances the orphan branch and updates the sticky comment in place.
    process.env.FAKE_DIAGRAM = JSON.stringify({
      skip: false, skip_reason: null, title: 'App Architecture v2', summary: 'Updated module layout.',
      views: [{
        id: 'architecture', title: 'Architecture', caption: 'Updated app.js and util.js layout.',
        type: 'architecture', collapsed: false, story_only: false,
        diagram_json: JSON.stringify({
          schema_version: 1, diagram_type: 'architecture',
          meta: { title: 'App Architecture v2', output: 'architecture.html' },
          layout: { mode: 'auto' },
          components: [
            { id: 'app_js', type: 'backend', label: 'app.js', sublabel: 'app.js', change: 'modified' },
            { id: 'util_js', type: 'backend', label: 'util.js', sublabel: 'util.js', change: 'added' },
          ],
          connections: [
            { from: 'app_js', to: 'util_js', label: 'imports', change: 'added' },
          ],
        }),
      }],
      story_json: null,
    });
    const head8 = newHead(8);
    await hook('pull_request', prEvent());
    await until('diagram comment updated for head8', () =>
      Object.values(gh.s.comments).some(c => c.pr === 'acme/app#1' && c.body.includes(DIAGRAM_MARKER) && c.body.includes(head8.slice(0, 7))));
    await until('head8 task done', async () => (await status()).recent.find(t => t.head_sha === head8)?.state === 'done');
    delete process.env.FAKE_DIAGRAM;
    const ref2 = gh.s.git.refs['refs/heads/pr-review-bot-assets'];
    assert.notEqual(ref2.object.sha, sha1, 'new SVG bundle advances orphan branch');
    const commit2 = gh.s.git.commits[ref2.object.sha];
    assert.deepEqual(commit2.parents, [{ sha: sha1 }]);
    const sticky2 = Object.values(gh.s.comments).filter(c => c.pr === 'acme/app#1' && c.body.includes(DIAGRAM_MARKER));
    assert.equal(sticky2.length, 1);
    assert.equal(sticky2[0].id, sticky1[0].id);
    assert.match(sticky2[0].body, /App Architecture v2/);

    await runner.stop(); runner = null;
    log('ok  opt-in orphan-branch visual diagrams');
  }

  console.log('e2e passed');
  cleanup();
  process.exit(0);
} catch (e) {
  console.error(e);
  console.error('--- wrangler output (tail) ---\n' + wlog.slice(-4000));
  cleanup();
  process.exit(1);
}
