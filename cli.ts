#!/usr/bin/env node
// pr-review-bot runner CLI.
//   runner            self-hosted provider: connect to the Worker via WebSocket and review pushed tasks
//   serve             HTTP serverless provider (Cloud Run, Fly.io, Render): listen on $PORT for POST /run
//   auto              container default: run `serve` when $PORT is set, otherwise `runner`
//   run-task <id>     one task (GitHub Actions provider): claim it from the Worker, review, report
import { detectExplicitEnvKeys, loadConfig } from './core/config.ts';
import { checkGitVersion } from './core/review.ts';
import { startSelfHosted } from './runner/self-hosted.ts';
import { createHttpRunnerServer } from './runner/http.ts';
import { claimAndRunTask } from './runner/runtime.ts';
import { makeNotify } from './runner/notify.ts';

const log = (...a: unknown[]): void => console.log(new Date().toISOString(), ...a);
const need = (k: string): string => {
  const v = process.env[k];
  if (!v) { console.error(`${k} is required`); process.exit(2); }
  return v;
};

const [rawCmd, arg] = process.argv.slice(2);
const cmd = rawCmd === 'auto' ? (process.env.PORT ? 'serve' : 'runner') : rawCmd;
const explicitKeys = detectExplicitEnvKeys(process.env);
const config = loadConfig(process.env, { requireBot: false });
const notify = makeNotify(process.env, log);
const runnerToken = need('RUNNER_TOKEN');

if (cmd === 'runner') {
  const workerUrl = need('WORKER_URL').replace(/\/$/, '');
  checkGitVersion();
  const idleTimeoutSec = Number(process.env.RUNNER_IDLE_TIMEOUT_SEC || 0);
  const maxRuntimeSec = Number(process.env.RUNNER_MAX_RUNTIME_SEC || 0);
  const jobDeadlineSec = Number(process.env.RUNNER_JOB_DEADLINE_SEC || 0);
  const r = startSelfHosted({
    workerUrl,
    runnerToken,
    config,
    explicitKeys,
    notify,
    log,
    capacity: Number(process.env.RUNNER_CAPACITY || 1),
    name: process.env.RUNNER_NAME || '',
    group: process.env.RUNNER_GROUP || '',
    bootId: process.env.RUNNER_BOOT_ID || '',
    via: process.env.RUNNER_VIA || 'self-hosted',
    idleTimeoutMs: Number.isFinite(idleTimeoutSec) && idleTimeoutSec > 0 ? idleTimeoutSec * 1000 : 0,
    maxRuntimeMs: Number.isFinite(maxRuntimeSec) && maxRuntimeSec > 0 ? maxRuntimeSec * 1000 : 0,
    jobDeadlineMs: Number.isFinite(jobDeadlineSec) && jobDeadlineSec > 0 ? jobDeadlineSec * 1000 : 0,
  });
  void r.done.then(() => { log('runner exited'); process.exit(0); });
  for (const s of ['SIGINT', 'SIGTERM'] as const) {
    process.on(s, async () => { log('stopping'); await r.stop(); process.exit(0); });
  }
} else if (cmd === 'serve') {
  checkGitVersion();
  const workerUrl = (process.env.WORKER_URL || '').trim().replace(/\/$/, '');
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '0.0.0.0';
  const hbMs = Number(process.env.HEARTBEAT_INTERVAL_MS || 15_000);
  const capacity = Number(process.env.RUNNER_CAPACITY || 2);
  const srv = createHttpRunnerServer({
    workerUrl,
    runnerToken,
    config,
    explicitKeys,
    capacity,
    via: process.env.RUNNER_VIA || 'http',
    heartbeatIntervalMs: Number.isFinite(hbMs) && hbMs > 0 ? hbMs : 15_000,
    log,
  });
  const addr = await srv.listen(port, host);
  log(`http runner listening on ${addr.address}:${addr.port} (capacity ${Math.max(1, capacity)}, worker ${workerUrl || 'dynamic'})`);
  for (const s of ['SIGINT', 'SIGTERM'] as const) {
    process.on(s, async () => { log('stopping http runner'); await srv.stop(); process.exit(0); });
  }
} else if (cmd === 'run-task' && arg) {
  const workerUrl = need('WORKER_URL').replace(/\/$/, '');
  checkGitVersion();
  const taskId = Number(arg);
  if (!Number.isInteger(taskId) || taskId <= 0) {
    console.error(`invalid task id "${arg}"`);
    process.exit(2);
  }
  const outcome = await claimAndRunTask({
    workerUrl,
    runnerToken,
    taskId,
    baseConfig: config,
    explicitKeys,
    via: 'github-actions',
    log,
  });
  process.exit(!outcome.claimed || outcome.result.status === 'failed' ? 1 : 0);
} else {
  console.error('usage: pr-review-bot runner | serve | auto | run-task <task-id>');
  process.exit(2);
}
