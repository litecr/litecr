#!/usr/bin/env node
// pr-review-bot runner CLI.
//   runner            self-hosted provider: connect to the Worker and review the tasks it pushes
//   run-task <id>     one task (the GitHub Actions provider): claim it from the Worker, review, report
import { loadConfig } from './core/config.js';
import { runTask, checkGitVersion } from './core/review.js';
import { startSelfHosted } from './runner/self-hosted.js';
import { makeNotify } from './runner/notify.js';

const log = (...a) => console.log(new Date().toISOString(), ...a);
const need = k => { const v = process.env[k]; if (!v) { console.error(`${k} is required`); process.exit(2); } return v; };

const [cmd, arg] = process.argv.slice(2);
const config = loadConfig();
const notify = makeNotify(process.env, log);
const workerUrl = need('WORKER_URL').replace(/\/$/, '');
const runnerToken = need('RUNNER_TOKEN');

if (cmd === 'runner') {
  checkGitVersion();
  const r = startSelfHosted({ workerUrl, runnerToken, config, notify, log,
    capacity: Number(process.env.RUNNER_CAPACITY || 1), name: process.env.RUNNER_NAME || '' });
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, async () => { log('stopping'); await r.stop(); process.exit(0); });
} else if (cmd === 'run-task' && arg) {
  checkGitVersion();
  const call = async (path, body) => {
    const res = await fetch(workerUrl + path, { method: 'POST', headers: { authorization: 'Bearer ' + runnerToken, 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${path} -> ${res.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  };
  let claim;
  try { claim = await call(`/tasks/${arg}/claim`); }
  catch (e) { log('claim failed:', e.message); process.exit(1); }
  log('task', arg, claim.task.trigger, `${claim.task.repo}#${claim.task.pr}`);
  let res;
  try { res = await runTask({ ...claim.task, id: Number(arg) }, { token: claim.token, config: { ...config, via: 'github-actions' }, log, attempt: `${arg}.${claim.attempt}` }); }
  catch (e) { res = { status: 'failed', reason: e.message }; }
  log('result', res.status, res.reason || res.reviewId || '');
  await call(`/tasks/${arg}/result`, { ...res, attempt: claim.attempt }).catch(e => log('report failed:', e.message));
  process.exit(res.status === 'failed' ? 1 : 0);
} else {
  console.error('usage: pr-review-bot runner | pr-review-bot run-task <task-id>');
  process.exit(2);
}
