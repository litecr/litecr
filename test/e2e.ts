// End to end: `wrangler dev` (the real Worker + Hub) against a fake GitHub and a local git remote,
// with an in-process self-hosted runner and the run-task CLI standing in for GitHub Actions.
// Run: node test/e2e.ts
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BOT, makeGitRemote, startFakeGitHub, addComment, replyInThread } from './fake-github.ts';
import { DIAGRAM_MARKER, DIAGRAM_BRANCH_MARKER } from '../core/diagram-shared.ts';
import { startSelfHosted, type SelfHostedHandle } from '../runner/self-hosted.ts';
import { loadConfig } from '../core/config.ts';
import { createOAuthSessionCookieValue } from '../worker/src/admin.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const PORT = Number(process.env.E2E_PORT || 8788);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = 'e2e-webhook-secret';
const RUNNER_TOKEN = 'e2e-runner-token';
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const log = (...a: unknown[]): void => console.log('  ', ...a);

async function until<T>(what: string, fn: () => T | Promise<T>, ms = 30000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await sleep(250);
  }
}

interface StatusPayload {
  runners: Array<{ id: string; name: string; busy?: number; capacity: number; group?: string; draining?: boolean }>;
  booting?: Array<{ id: string; provider: string; started_at: number }>;
  counts: Record<string, number>;
  recent: Array<{ id: number; repo: string; pr: number; trigger: string; head_sha: string; state: string }>;
}

const git = makeGitRemote();
const gh = await startFakeGitHub({ head: git.head, bare: git.bare });
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
const envFile = path.join(os.tmpdir(), `prb-e2e-${process.pid}.env`);
const provider = { type: 'cascade', after: 4, providers: [{ type: 'self-hosted', offlineAfter: 2 }, { type: 'github-actions', repo: 'acme/runner' }] };
const persist = fs.mkdtempSync(path.join(os.tmpdir(), 'prb-e2e-state-'));
let wrangler: ChildProcess | null = null;
let wlog = '';

async function startWorker(extra: string[]): Promise<void> {
  fs.writeFileSync(envFile, [
    `GITHUB_WEBHOOK_SECRET=${SECRET}`,
    `RUNNER_TOKEN=${RUNNER_TOKEN}`,
    `GITHUB_API=${gh.api}`,
    `GITHUB_APP_PRIVATE_KEY="${pem.trim().replace(/\n/g, '\\n')}"`,
    ...extra,
    '',
  ].join('\n'));
  wrangler = spawn(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['wrangler', 'dev', '-c', 'wrangler.test.jsonc', '--port', String(PORT), '--ip', '127.0.0.1', '--env-file', envFile, '--persist-to', persist],
    { cwd: path.join(root, 'worker'), stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32', detached: process.platform !== 'win32' },
  );
  wrangler.stdout?.on('data', (d: Buffer | string) => { wlog += String(d); });
  wrangler.stderr?.on('data', (d: Buffer | string) => { wlog += String(d); });
  await until('wrangler dev', async () => { try { return (await fetch(BASE + '/')).ok; } catch { return false; } }, 90000);
}

function stopWorker(): void {
  if (!wrangler) return;
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/T', '/F', '/PID', String(wrangler.pid)], { stdio: 'ignore' }); } catch {}
  } else {
    try { process.kill(-(wrangler.pid!), 'SIGTERM'); } catch { wrangler.kill(); }
  }
  wrangler = null;
}

const config = loadConfig({
  BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase, WORK_DIR: path.join(git.root, 'wd'),
  ANTHROPIC_API_KEY: 'test-model-key', ANTHROPIC_BASE_URL: gh.api, REVIEW_AUTHORS: 'alice',
});
const notes: string[] = [];
let runner: SelfHostedHandle | null = null;

function cleanup(): void {
  try { void runner?.stop(); } catch {}
  gh.server.close();
  stopWorker();
  fs.rmSync(envFile, { force: true });
}

async function hook(event: string, payload: Record<string, unknown>): Promise<[number, string]> {
  const body = JSON.stringify({ installation: { id: 1 }, repository: { full_name: 'acme/app' }, ...payload });
  const sig = 'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex');
  const r = await fetch(BASE + '/webhook', { method: 'POST', body, headers: { 'x-github-event': event, 'x-github-delivery': crypto.randomUUID(), 'x-hub-signature-256': sig } });
  return [r.status, await r.text()];
}

const prEvent = (action = 'synchronize'): Record<string, unknown> => ({ action, pull_request: { ...gh.s.prs['acme/app#1']! } });
const status = async (): Promise<StatusPayload> => (await fetch(BASE + '/status', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json() as Promise<StatusPayload>;
const reviews = () => gh.s.reviews['acme/app#1']!;

function newHead(n: number | string): string {
  const sh = (...a: string[]): string => execFileSync('git', a, { cwd: git.work, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(git.work, 'app.js'), `const a = ${n};\nconst b = a + 1;\nexport { b };\n`);
  sh('commit', '-qam', `change ${n}`);
  const head = sh('rev-parse', 'HEAD');
  sh('push', '-q', git.bare, 'HEAD:refs/pull/1/head', '--force');
  gh.s.prs['acme/app#1']!.head.sha = head;
  return head;
}

function runTaskCli(id: string | number): Promise<{ code: number | null; out: string }> {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [path.join(root, 'cli.ts'), 'run-task', String(id)], {
      env: {
        ...process.env, WORKER_URL: BASE, RUNNER_TOKEN,
        BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase, WORK_DIR: path.join(git.root, 'wd-actions'),
        ANTHROPIC_API_KEY: 'test-model-key', ANTHROPIC_BASE_URL: gh.api, REVIEW_AUTHORS: 'alice',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (d: Buffer | string) => { out += String(d); });
    p.stderr.on('data', (d: Buffer | string) => { out += String(d); });
    p.on('exit', code => resolve({ code, out }));
  });
}

try {
  await startWorker([`PROVIDER='${JSON.stringify(provider)}'`, 'ALLOWED_OWNERS=acme,broken,paused']);

  // --- entry checks
  {
    const r = await fetch(BASE + '/webhook', { method: 'POST', body: '{}', headers: { 'x-github-event': 'ping', 'x-hub-signature-256': 'sha256=00' } });
    assert.equal(r.status, 401);
    assert.deepEqual(await hook('ping', {}), [200, 'pong']);
    assert.equal((await hook('pull_request', { action: 'closed', pull_request: gh.s.prs['acme/app#1'] }))[0], 204);
    assert.equal((await hook('pull_request', { action: 'synchronize', pull_request: { ...gh.s.prs['acme/app#1']!, user: { login: 'eve' } } }))[0], 204);
    assert.equal((await hook('pull_request', { repository: { full_name: 'stranger/app' }, ...prEvent() }))[0], 204);
    assert.equal((await fetch(BASE + '/status', { method: 'POST' })).status, 404);
    log('ok  signature, filters, auth');
  }

  // --- self-hosted runner reviews a push
  runner = startSelfHosted({ workerUrl: BASE, runnerToken: RUNNER_TOKEN, capacity: 1, name: 'e2e', config, notify: t => { notes.push(t); }, log: () => {} });
  await until('runner connected', async () => (await status()).runners.length === 1);
  const [code] = await hook('pull_request', prEvent());
  assert.equal(code, 202);
  await until('self-hosted review', () => reviews().length === 1);
  assert.equal(reviews()[0]!.commit_id, git.head);
  await until('task done', async () => (await status()).counts.done === 1);
  log('ok  self-hosted review of a push');

  // --- redelivery of the same push: no second review
  await hook('pull_request', prEvent());
  await sleep(3000);
  assert.equal(reviews().length, 1);
  log('ok  same head is not reviewed twice');

  // --- the Check of that review: queued -> in_progress -> completed (informational), untouched by the redelivery
  {
    const checks = (gh.s.checks || []).filter(x => x.head_sha === git.head);
    const [c] = checks;
    assert.ok(c);
    assert.equal(checks.length, 1);
    assert.equal(c.name, 'pr-review-bot');
    await until('check completed', () => c.status === 'completed');
    assert.deepEqual(c.history, ['queued', 'in_progress', 'completed']);
    assert.equal(c.conclusion, 'neutral');
    assert.equal(c.output?.title, 'Issues found');
    assert.match(c.output?.summary || '', /\[The review\]\(https:\/\/github\.test\/r\//);
    const before = reviews().length;
    const [code3] = await hook('check_run', {
      action: 'rerequested', sender: { login: 'alice' },
      check_run: { id: c.id, name: 'pr-review-bot', app: { id: 1 }, head_sha: git.head, pull_requests: [{ number: 1 }] },
    });
    assert.equal(code3, 202);
    await until('re-run review', () => reviews().length === before + 1);
    const rerun = await until('re-run check completed', () => {
      const done = (gh.s.checks || []).filter(x => x.head_sha === git.head && x.status === 'completed');
      return done.length === 2 ? gh.s.checks!.at(-1) : null;
    });
    assert.notEqual(rerun.id, c.id);
    log('ok  check run lifecycle and re-run');
  }

  // --- review command through the runner
  const c1 = addComment(gh.s, { body: `@${BOT} review`, at: new Date(Date.now() + 500) });
  await sleep(600);
  await hook('issue_comment', { action: 'created', issue: { number: 1, pull_request: {} }, comment: { id: c1, body: `@${BOT} review`, user: { login: 'alice', type: 'User' } } });
  const headB = newHead('b');
  await hook('pull_request', prEvent());
  await until('command review', () => reviews().length >= 2);
  await until('queued task finished after the busy runner', async () => {
    const st = (await status()).recent.find(t => t.head_sha === headB && t.trigger === 'auto')?.state;
    return st === 'done' || st === 'skipped';
  });
  assert.ok(reviews().some(r => r.commit_id === headB));
  assert.ok(!/syntax error/.test(wlog), 'hub saved a waiting task');
  assert.deepEqual(gh.s.reactions[String(c1)]!.map(x => x.content), ['eyes']);
  log('ok  review command');

  // --- a reply in the bot's thread: checked by the runner and answered
  {
    process.env.FAKE_THREAD_STATUS = 'still_present';
    const rootComment = reviews().at(-1)!.comments[0]!;
    assert.ok(reviews()[0]!.comments[0]!.resolved, 'the Worker resolved the thread round 2 judged fixed');
    assert.ok(
      gh.s.tokenPermissions!.some(pm => pm.contents === 'write')
        && gh.s.tokenPermissions!.filter(pm => pm.pull_requests === 'write' && pm.issues === 'write').every(pm => pm.contents === 'read'),
      'runner tokens never carry contents: write',
    );
    const id = replyInThread(gh.s, { rootId: rootComment.id, body: 'Fixed, please check.' });
    const [code2] = await hook('pull_request_review_comment', {
      action: 'created', pull_request: { number: 1 },
      comment: { id, in_reply_to_id: rootComment.id, body: 'Fixed, please check.', user: { login: 'alice', type: 'User' } },
    });
    assert.equal(code2, 202);
    await until('thread answered', () => rootComment.replies.at(-1)?.login === `${BOT}[bot]`);
    assert.match(rootComment.replies.at(-1)!.body, /Still present/);
    assert.ok(!rootComment.resolved);
    delete process.env.FAKE_THREAD_STATUS;
    log('ok  thread follow-up');
  }

  // --- runner offline: the cascade falls back to GitHub Actions
  await runner.stop(); runner = null;
  await until('runner gone', async () => (await status()).runners.length === 0);
  const head1b = newHead('1b');
  await hook('pull_request', prEvent());
  const head2 = newHead(2);
  await hook('pull_request', prEvent());
  {
    const c1b = await until('superseded check', () => (gh.s.checks || []).find(x => x.head_sha === head1b && x.status === 'completed'));
    assert.equal(c1b.conclusion, 'skipped');
    assert.match(c1b.output?.summary || '', /superseded/);
  }
  const d = await until('workflow dispatch', () => gh.s.dispatches[0], 40000);
  assert.equal(d.repo, 'acme/runner'); assert.equal(d.workflow, 'review.yml'); assert.equal(d.ref, 'main');
  const dInputs = d.inputs as { task_id: string };
  const run1 = await runTaskCli(dInputs.task_id);
  assert.equal(run1.code, 0, run1.out);
  assert.equal(reviews().at(-1)!.commit_id, head2);
  assert.ok(reviews().at(-1)!.body.includes('**Previous findings**\n- ✅ fixed · #1 `app.js:2`'), 'Actions run continues from the earlier round');
  assert.match(reviews().at(-1)!.body, /· github-actions · anthropic:claude-sonnet-5-5\. Comment/);
  const st = await status();
  assert.equal(st.recent.find(t => String(t.id) === dInputs.task_id)?.state, 'done');
  assert.equal((await runTaskCli(dInputs.task_id)).code, 1);
  log('ok  fallback to GitHub Actions');

  // --- reconciliation picks up a command whose webhook never arrived
  gh.s.prs['acme/app#2'] = { ...gh.s.prs['acme/app#1']!, number: 2, user: { login: 'Copilot' }, head: { sha: 'c'.repeat(40), ref: 'x' } };
  addComment(gh.s, { pr: 'acme/app#2', body: `@${BOT} review`, login: 'mallory', at: new Date(Date.now() + 500) });
  const c2 = addComment(gh.s, { body: `hey @${BOT} review please`, at: new Date(Date.now() + 500) });
  await sleep(600);
  const before = reviews().length;
  const rec = await (await fetch(BASE + '/reconcile', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json() as { created: number };
  assert.equal(rec.created, 2);
  assert.equal((await status()).recent.filter(t => t.pr === 2).map(t => t.trigger).join(), 'command');
  const ds = await until('two dispatches', () => (gh.s.dispatches.length >= 3 ? gh.s.dispatches.slice(1, 3) : null), 40000);
  for (const d2 of ds) assert.equal((await runTaskCli((d2.inputs as { task_id: string }).task_id)).code, 0);
  delete gh.s.prs['acme/app#2'];
  assert.equal(reviews().length, before + 1);
  assert.deepEqual(gh.s.reactions[String(c2)]!.map(x => x.content), ['eyes']);
  const rec2 = await (await fetch(BASE + '/reconcile', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json() as { created: number };
  assert.equal(rec2.created, 0);
  assert.ok(gh.s.calls.includes('denied /app/installations/2/access_tokens') && !gh.s.calls.includes('denied /app/installations/3/access_tokens'), 'broken installation tried, suspended one skipped');
  log('ok  reconciliation');

  // --- a failed run is retried on the next provider; a runner coming back takes new work
  const head3 = newHead(3);
  runner = startSelfHosted({ workerUrl: BASE, runnerToken: RUNNER_TOKEN, capacity: 1, name: 'e2e', config, notify: t => { notes.push(t); }, log: () => {} });
  await until('runner back', async () => (await status()).runners.length === 1);
  process.env.FAKE_LLM_FAIL = '1';
  await hook('pull_request', prEvent());
  const d3 = await until('retry dispatched to Actions after the runner failed', () => gh.s.dispatches[3], 90000);
  delete process.env.FAKE_LLM_FAIL;
  assert.ok(notes.some(n => /failed/.test(n)), 'runner failure notified');
  assert.equal((await runTaskCli((d3.inputs as { task_id: string }).task_id)).code, 0);
  assert.equal(reviews().at(-1)!.commit_id, head3);
  log('ok  failure on self-hosted falls through to Actions');

  // Without GitHub OAuth credentials, /admin stays disabled (404) even though RUNNER_TOKEN is set
  assert.equal((await fetch(BASE + '/admin')).status, 404);

  // --- redeploy with the default provider (in-Worker, diff only)
  await runner.stop(); runner = null;
  stopWorker();
  await until('port free', async () => { try { await fetch(BASE + '/'); return false; } catch { return true; } });
  const OAUTH_SECRET = 'e2e-oauth-secret';
  await startWorker([
    'GOOGLE_GENERATIVE_AI_API_KEY=test-model-key',
    `GOOGLE_BASE_URL=${gh.api}/v1beta`,
    'CHECK=full',
    `PROVIDER='{"type":"worker","model":"google:gemini-2.5-flash"}'`,
    'GITHUB_OAUTH_CLIENT_ID=Iv1.e2e',
    `GITHUB_OAUTH_CLIENT_SECRET=${OAUTH_SECRET}`,
  ]);
  // Pure GitHub OAuth /admin auto-allows personal App owner (acme) via GET /app when ADMIN_USERS is blank
  {
    const loginRes = await fetch(BASE + '/admin');
    assert.equal(loginRes.status, 200);
    const loginHtml = await loginRes.text();
    assert.match(loginHtml, /Sign in with GitHub/);
    assert.ok(!loginHtml.includes('action="/admin/login"'));
    assert.equal((await fetch(BASE + '/admin/login', { method: 'POST' })).status, 404);

    const ownerCookie = await createOAuthSessionCookieValue(OAUTH_SECRET, 'acme');
    const stateRes = await fetch(BASE + '/admin/api/state', {
      headers: { cookie: `litecr_admin_session=${ownerCookie.value}` },
    });
    assert.equal(stateRes.status, 200);
    const st = await stateRes.json() as { config: { readonly: { appOwner: string; appOwnerType: string } } };
    assert.equal(st.config.readonly.appOwner, 'acme');
    assert.equal(st.config.readonly.appOwnerType, 'User');

    const strangerCookie = await createOAuthSessionCookieValue(OAUTH_SECRET, 'stranger');
    const strangerRes = await fetch(BASE + '/admin/api/state', {
      headers: { cookie: `litecr_admin_session=${strangerCookie.value}` },
    });
    assert.equal(strangerRes.status, 401);
    log('ok  /admin pure GitHub OAuth defaults to personal App owner via Hub');
  }
  // Default ALLOWED_OWNERS="" auto-detects App owner (acme) via GET /app and blocks other owners
  assert.equal((await hook('pull_request', { repository: { full_name: 'broken/app' }, ...prEvent() }))[0], 204);
  const brokenCallsBefore = gh.s.calls.filter(c => c === 'denied /app/installations/2/access_tokens').length;
  const head4 = newHead(4);
  const workerCallsBefore = gh.s.modelCalls.length;
  await hook('pull_request', prEvent());
  await until('in-Worker review', () => reviews().at(-1)!.commit_id === head4);
  const w = reviews().at(-1)!;
  assert.match(w.body, /^Adds app\.js\./);
  assert.match(w.body, /✅ fixed · #1/);
  assert.equal(w.event, 'REQUEST_CHANGES');
  { const c = await until('strict check', () => (gh.s.checks || []).find(x => x.head_sha === head4 && x.status === 'completed')); assert.equal(c.conclusion, 'failure'); }
  assert.match(w.body, /· worker · google:gemini-2\.5-flash\./);
  const workerCalls = gh.s.modelCalls.slice(workerCallsBefore);
  assert.ok(workerCalls.length >= 2, 'in-Worker GitHub API agent performs tool-calling loop');
  assert.equal(workerCalls[0]!.api, 'google');
  assert.match(workerCalls[0]!.prompt, /<since-last-review>/);
  assert.deepEqual(w.comments.map(c => [c.path, c.line]), [['app.js', 2]]);
  assert.match(workerCalls[0]!.prompt, /const a = 4;/);
  await until('task done', async () => (await status()).recent.find(t => t.head_sha === head4)?.state === 'done');
  log('ok  in-Worker (staged GitHub API agent) review after a PROVIDER change');

  // --- reconciliation finds a reply nobody answered (no webhook); the in-Worker provider answers it
  {
    const rootComment = reviews().at(-1)!.comments[0]!;
    replyInThread(gh.s, { rootId: rootComment.id, body: 'This is intended.' });
    const recThread = await (await fetch(BASE + '/reconcile', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json() as { created: number };
    assert.ok(recThread.created >= 1);
    assert.equal(
      gh.s.calls.filter(c => c === 'denied /app/installations/2/access_tokens').length,
      brokenCallsBefore,
      'default ALLOWED_OWNERS skips non-owner installation before minting tokens',
    );
    await until('thread answered in the Worker', () => rootComment.replies.at(-1)?.login === `${BOT}[bot]`);
    assert.match(rootComment.replies.at(-1)!.body, /Confirmed fixed/);
    assert.match(gh.s.threadModelCalls!.at(-1)!.prompt, /<file path="app\.js">/);
    assert.ok(rootComment.resolved);
    log('ok  thread follow-up by reconciliation, in the Worker');
  }

  // --- .github/review-bot.yml (path_filters + path_instructions) and @<bot> pause / resume in Worker
  {
    const baseSha = execFileSync('git', ['rev-parse', 'main'], { cwd: git.work, encoding: 'utf8' }).trim();
    gh.s.prs['acme/app#1']!.base.sha = baseSha;
    gh.s.files[`${baseSha}:.github/review-bot.yml`] = [
      'path_filters:',
      '  - "!*.lock"',
      'path_instructions:',
      '  - path: "*.js"',
      '    instructions: "WORKER_RULE_MARKER"',
    ].join('\n');

    const pauseCid = addComment(gh.s, { body: `@${BOT} pause`, login: 'alice', at: new Date(Date.now() + 500) });
    const [pStatus, pBody] = await hook('issue_comment', {
      action: 'created', issue: { number: 1, pull_request: {} },
      comment: { id: pauseCid, body: `@${BOT} pause`, user: { login: 'alice', type: 'User' } },
    });
    assert.equal(pStatus, 202);
    assert.equal(pBody, 'paused');
    assert.deepEqual(gh.s.reactions[String(pauseCid)]!.map(x => x.content), ['eyes']);

    const head5 = newHead(5);
    const beforePause = reviews().length;
    await hook('pull_request', prEvent());
    await until('paused auto task skipped', async () =>
      (await status()).recent.find(t => t.head_sha === head5 && t.trigger === 'auto')?.state === 'skipped');
    assert.equal(reviews().length, beforePause);
    const recPaused = await (await fetch(BASE + '/reconcile', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json() as { created: number };
    assert.equal(recPaused.created, 0);

    const oldPauseId = addComment(gh.s, { body: `@${BOT} pause`, login: 'alice', at: new Date(Date.now() + 700) });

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
    await until('resumed review', () => reviews().at(-1)!.commit_id === head6);
    assert.match(gh.s.modelCalls.at(-1)!.prompt, /WORKER_RULE_MARKER/);
    assert.match(gh.s.modelCalls.at(-1)!.prompt, /LINKED_ISSUE_MARKER/);
    delete gh.s.linkedIssues['acme/app#1'];

    addComment(gh.s, { body: `@${BOT} pause`, login: 'mallory', at: new Date(Date.now() + 2000) });
    await (await fetch(BASE + '/reconcile', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json();
    assert.ok(!Object.values(gh.s.comments).some(c => c.user.login === `${BOT}[bot]` && c.body.includes(`comment=${oldPauseId}`)));
    const controlTokensBefore = gh.s.tokenPermissions!.filter(p => p.issues === 'write').length;
    await (await fetch(BASE + '/reconcile', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json();
    assert.equal(gh.s.tokenPermissions!.filter(p => p.issues === 'write').length, controlTokensBefore);

    gh.s.files[`${baseSha}:.github/review-bot.yml`] = 'path_filters:\n  - "!*.js"\n';
    const beforeAllExcl = reviews().length;
    await sleep(20);
    const allExclCid = addComment(gh.s, { body: `@${BOT} review`, login: 'alice' });
    await hook('issue_comment', {
      action: 'created', issue: { number: 1, pull_request: {} },
      comment: { id: allExclCid, body: `@${BOT} review`, user: { login: 'alice', type: 'User' } },
    });
    await until('all-excluded command posts explicit review', () => reviews().length > beforeAllExcl);
    assert.match(reviews().at(-1)!.body, /excluded by `\.github\/review-bot\.yml` `path_filters`/);
    const recAfterExcl = await (await fetch(BASE + '/reconcile', { method: 'POST', headers: { authorization: 'Bearer ' + RUNNER_TOKEN } })).json() as { created: number };
    assert.equal(recAfterExcl.created, 0);

    delete gh.s.files[`${baseSha}:.github/review-bot.yml`];
    log('ok  .github/review-bot.yml and pause/resume');

    // --- PR analytics recorded in Hub SQLite, lifecycle webhook updates merge state, and /admin APIs serve JSON + CSV
    const mergedAtIso = new Date().toISOString();
    const [lcCode] = await hook('pull_request', {
      action: 'closed',
      repository: { full_name: 'acme/app', private: false },
      pull_request: {
        number: 1,
        title: gh.s.prs['acme/app#1']!.title,
        user: { login: 'alice' },
        merged: true,
        merged_at: mergedAtIso,
      },
    });
    assert.equal(lcCode, 202);

    const anOwnerCookie = await createOAuthSessionCookieValue(OAUTH_SECRET, 'acme');
    const anRes = await fetch(BASE + '/admin/api/analytics?days=30', {
      headers: { cookie: `litecr_admin_session=${anOwnerCookie.value}` },
    });
    assert.equal(anRes.status, 200);
    const an = await anRes.json() as {
      summary: { totalPrs: number; mergedPrs: number; totalRounds: number };
      prs: Array<{ repo: string; pr: number; prState: string; rounds: number; qualityGrade: string; maxComplexity: number }>;
    };
    assert.ok(an.summary.totalPrs >= 1);
    assert.equal(an.summary.mergedPrs, 1);
    assert.ok(an.summary.totalRounds >= 2);
    const pr1An = an.prs.find(p => p.repo === 'acme/app' && p.pr === 1);
    assert.ok(pr1An);
    assert.equal(pr1An.prState, 'merged');
    assert.ok(pr1An.rounds >= 2);
    assert.ok(['A', 'B', 'C', 'D'].includes(pr1An.qualityGrade));
    assert.ok(pr1An.maxComplexity >= 1 && pr1An.maxComplexity <= 5);

    const csvRes = await fetch(BASE + '/admin/api/analytics.csv?days=30', {
      headers: { cookie: `litecr_admin_session=${anOwnerCookie.value}` },
    });
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get('content-type') || '', /text\/csv/);
    const csvText = await csvRes.text();
    assert.match(csvText, /acme\/app,1,/);

    // Reopen PR #1 so downstream tests continue with open state
    const [reopenCode] = await hook('pull_request', {
      action: 'reopened',
      repository: { full_name: 'acme/app', private: false },
      pull_request: { number: 1, title: gh.s.prs['acme/app#1']!.title, user: { login: 'alice' } },
    });
    assert.equal(reopenCode, 202);
    log('ok  PR analytics SQLite, lifecycle webhook, JSON & CSV export');
  }

  // --- opt-in orphan-branch visual diagrams (DIAGRAMS=on + REVIEW_DIAGRAM=always)
  {
    stopWorker();
    await until('port free', async () => { try { await fetch(BASE + '/'); return false; } catch { return true; } });
    await startWorker([`PROVIDER='{"type":"self-hosted"}'`, 'DIAGRAMS=on', 'DIAGRAM_BRANCH=pr-review-bot-assets']);
    const diagConfig = loadConfig({
      BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase, WORK_DIR: path.join(git.root, 'wd-diag'),
      ANTHROPIC_API_KEY: 'test-model-key', ANTHROPIC_BASE_URL: gh.api, REVIEW_AUTHORS: 'alice',
      REVIEW_DIAGRAM: 'always',
    });
    runner = startSelfHosted({ workerUrl: BASE, runnerToken: RUNNER_TOKEN, capacity: 1, name: 'e2e-diag', config: diagConfig, notify: t => { notes.push(t); }, log: () => {} });
    await until('diagram runner connected', async () => (await status()).runners.length === 1);

    const head7 = newHead(7);
    await hook('pull_request', prEvent());
    await until('diagram comment created', () =>
      Object.values(gh.s.comments).some(c => c.pr === 'acme/app#1' && c.body.includes(DIAGRAM_MARKER)));
    await until('head7 task done', async () => (await status()).recent.find(t => t.head_sha === head7)?.state === 'done');
    const ref1 = gh.s.git.refs['refs/heads/pr-review-bot-assets'];
    assert.ok(ref1, 'orphan branch created');
    const sha1 = ref1.object.sha;
    const commit1 = gh.s.git.commits[sha1]!;
    assert.deepEqual(commit1.parents, [], 'initial asset commit is an orphan root');
    const rootTree1 = gh.s.git.trees[commit1.tree.sha]!;
    assert.ok(rootTree1.some(e => e.path === DIAGRAM_BRANCH_MARKER), 'ownership marker present');
    assert.ok(rootTree1.some(e => e.path === 'pr-1' && e.type === 'tree'), 'pr-1 asset folder present');
    const sticky1 = Object.values(gh.s.comments).filter(c => c.pr === 'acme/app#1' && c.body.includes(DIAGRAM_MARKER));
    assert.equal(sticky1.length, 1);
    assert.match(sticky1[0]!.body, new RegExp(head7.slice(0, 7)));
    assert.match(sticky1[0]!.body, /\/acme\/app\/raw\/pr-review-bot-assets\/pr-1\//);
    assert.ok(gh.s.tokenPermissions!.filter(pm => pm.pull_requests === 'write' && pm.issues === 'write').every(pm => pm.contents !== 'write'));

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
    const ref2 = gh.s.git.refs['refs/heads/pr-review-bot-assets']!;
    assert.notEqual(ref2.object.sha, sha1, 'new SVG bundle advances orphan branch');
    const commit2 = gh.s.git.commits[ref2.object.sha]!;
    assert.deepEqual(commit2.parents, [{ sha: sha1 }]);
    const sticky2 = Object.values(gh.s.comments).filter(c => c.pr === 'acme/app#1' && c.body.includes(DIAGRAM_MARKER));
    assert.equal(sticky2.length, 1);
    assert.equal(sticky2[0]!.id, sticky1[0]!.id);
    assert.match(sticky2[0]!.body, /App Architecture v2/);

    await runner.stop(); runner = null;
    log('ok  opt-in orphan-branch visual diagrams');
  }

  // --- GitHub Actions warm pool + public/private visibility routing + excess drain + idle scale-to-zero
  {
    stopWorker();
    await until('port free', async () => { try { await fetch(BASE + '/'); return false; } catch { return true; } });
    const poolProvider = {
      type: 'cascade',
      after: 60,
      providers: [
        { type: 'github-actions', repo: 'acme/public-runner', visibility: 'public', maxConcurrency: 2, pool: { idleTimeoutSec: 10, maxRuntimeSec: 60, minIdle: 1 } },
        { type: 'github-actions', repo: 'acme/private-runner', visibility: 'private', maxConcurrency: 2, pool: { idleTimeoutSec: 10, maxRuntimeSec: 60, minIdle: 1 } },
      ],
    };
    await startWorker([`PROVIDER='${JSON.stringify(poolProvider)}'`]);
    const dispatchesBefore = gh.s.dispatches.length;

    // 1. Public PR triggers a warm pool workflow dispatch on acme/public-runner
    const head9 = newHead(9);
    await hook('pull_request', { ...prEvent(), repository: { full_name: 'acme/app', private: false } });
    const pubDispatch = await until('public pool dispatch', () => gh.s.dispatches[dispatchesBefore]);
    assert.equal(pubDispatch.repo, 'acme/public-runner');
    const pubInputs = pubDispatch.inputs as { mode: string; pool_group: string; boot_id: string; idle_timeout: string; max_runtime: string };
    assert.equal(pubInputs.mode, 'pool');
    assert.equal(pubInputs.pool_group, 'pool:p.0');
    assert.ok(pubInputs.boot_id);
    assert.equal(pubInputs.idle_timeout, '10');
    assert.equal(pubInputs.max_runtime, '60');
    await until('boot recorded in status', async () => ((await status()).booting || []).some(b => b.id === pubInputs.boot_id));

    // 2. Simulated pooled Actions VM connects -> boot cleared, task assigned & completed with github-actions footer
    const poolWorker1 = startSelfHosted({
      workerUrl: BASE,
      runnerToken: RUNNER_TOKEN,
      capacity: 1,
      name: 'gha-pub-1',
      group: pubInputs.pool_group,
      bootId: pubInputs.boot_id,
      via: 'github-actions',
      idleTimeoutMs: 2500,
      config,
      notify: () => {},
      log: () => {},
    });
    await until('head9 reviewed by warm pool', () => reviews().at(-1)!.commit_id === head9);
    assert.match(reviews().at(-1)!.body, /· github-actions · anthropic:claude-sonnet-5-5\. Comment/);
    await until('head9 done & boot cleared', async () => {
      const st = await status();
      return st.recent.find(t => t.head_sha === head9)?.state === 'done' && (st.booting || []).length === 0;
    });

    // 3. Second public PR reuses the SAME warm VM immediately with ZERO new workflow dispatches
    const head10 = newHead(10);
    await hook('pull_request', { ...prEvent(), repository: { full_name: 'acme/app', private: false } });
    await until('head10 reviewed on warm pool reuse', () => reviews().at(-1)!.commit_id === head10);
    assert.equal(gh.s.dispatches.length, dispatchesBefore + 1, 'warm pool reused without dispatching another workflow');

    // 4. Excess idle worker beyond minIdle=1 is immediately drained by the Hub (oldest first)
    const poolWorker2 = startSelfHosted({
      workerUrl: BASE,
      runnerToken: RUNNER_TOKEN,
      capacity: 1,
      name: 'gha-pub-2',
      group: pubInputs.pool_group,
      via: 'github-actions',
      idleTimeoutMs: 1200,
      config,
      notify: () => {},
      log: () => {},
    });
    await poolWorker1.done; // older worker drained immediately when 2nd idle worker joined
    await until('only fresher worker remains', async () => {
      const st = await status();
      return st.runners.length === 1 && st.runners[0]!.name === 'gha-pub-2';
    });

    // 5. Private PR NEVER uses the warm public pool -> dispatches acme/private-runner instead
    const head11 = newHead(11);
    await hook('pull_request', { ...prEvent(), repository: { full_name: 'acme/app', private: true } });
    const privDispatch = await until('private pool dispatch', () => gh.s.dispatches[dispatchesBefore + 1]);
    assert.equal(privDispatch.repo, 'acme/private-runner');
    const privInputs = privDispatch.inputs as { mode: string; pool_group: string; boot_id: string };
    assert.equal(privInputs.mode, 'pool');
    assert.equal(privInputs.pool_group, 'pool:p.1');

    // 6. Remaining warm public worker hits idleTimeoutMs -> drains gracefully (scale to zero!)
    await poolWorker2.done;
    await until('public pool scaled to zero', async () => (await status()).runners.filter(r => r.group === 'pool:p.0').length === 0);

    // 7. Connect private pool worker briefly to complete head11 and scale down cleanly
    const privWorker = startSelfHosted({
      workerUrl: BASE,
      runnerToken: RUNNER_TOKEN,
      capacity: 1,
      name: 'gha-priv-1',
      group: privInputs.pool_group,
      bootId: privInputs.boot_id,
      via: 'github-actions',
      idleTimeoutMs: 500,
      config,
      notify: () => {},
      log: () => {},
    });
    await until('head11 reviewed by private pool', () => reviews().at(-1)!.commit_id === head11);
    await privWorker.done;
    await until('all pools scaled to zero', async () => (await status()).runners.length === 0);
    log('ok  GitHub Actions warm pool + public/private visibility routing');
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
