#!/usr/bin/env node
// pr-review-bot runner CLI.
//   runner            self-hosted provider: connect to the Worker via WebSocket and review pushed tasks
//   serve             HTTP / Cloudflare Container provider: listen on $PORT for POST /run
//   auto              default: run `serve` when $PORT/--port is set, otherwise `runner`
import { detectExplicitEnvKeys, loadConfig } from './core/config.ts';
import { checkGitVersion } from './core/review.ts';
import { CLI_USAGE, parseCliArgs } from './runner/cli-args.ts';
import { startSelfHosted } from './runner/self-hosted.ts';
import { createHttpRunnerServer } from './runner/http.ts';
import { makeNotify } from './runner/notify.ts';

const log = (...a: unknown[]): void => console.log(new Date().toISOString(), ...a);

let parsed;
try {
  parsed = parseCliArgs(process.argv.slice(2), process.env);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  console.error(CLI_USAGE);
  process.exit(2);
}

if (parsed.cmd === 'help') {
  console.log(CLI_USAGE);
  process.exit(0);
}

const env = parsed.env;
const cmd = parsed.cmd;
const need = (k: string): string => {
  const v = env[k];
  if (!v) { console.error(`${k} is required`); process.exit(2); }
  return v;
};

const explicitKeys = detectExplicitEnvKeys(env);
const config = loadConfig(env, { requireBot: false });
const notify = makeNotify(env, log);
const runnerToken = need('RUNNER_TOKEN');

if (cmd === 'runner') {
  const workerUrl = need('WORKER_URL').replace(/\/$/, '');
  checkGitVersion();
  const idleTimeoutSec = Number(env.RUNNER_IDLE_TIMEOUT_SEC || 0);
  const maxRuntimeSec = Number(env.RUNNER_MAX_RUNTIME_SEC || 0);
  const jobDeadlineSec = Number(env.RUNNER_JOB_DEADLINE_SEC || 0);
  const r = startSelfHosted({
    workerUrl,
    runnerToken,
    config,
    explicitKeys,
    notify,
    log,
    capacity: Number(env.RUNNER_CAPACITY || 1),
    name: env.RUNNER_NAME || '',
    group: env.RUNNER_GROUP || '',
    bootId: env.RUNNER_BOOT_ID || undefined,
    via: env.RUNNER_VIA || 'self-hosted',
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
  const workerUrl = (env.WORKER_URL || '').trim().replace(/\/$/, '');
  const port = Number(env.PORT || 8080);
  const host = env.HOST || '0.0.0.0';
  const hbMs = Number(env.HEARTBEAT_INTERVAL_MS || 15_000);
  const capacity = Number(env.RUNNER_CAPACITY || 2);
  const srv = createHttpRunnerServer({
    workerUrl,
    runnerToken,
    config,
    explicitKeys,
    capacity,
    via: env.RUNNER_VIA || 'http',
    heartbeatIntervalMs: Number.isFinite(hbMs) && hbMs > 0 ? hbMs : 15_000,
    log,
  });
  const addr = await srv.listen(port, host);
  log(`http runner listening on ${addr.address}:${addr.port} (capacity ${Math.max(1, capacity)}, worker ${workerUrl || 'dynamic'})`);
  for (const s of ['SIGINT', 'SIGTERM'] as const) {
    process.on(s, async () => { log('stopping http runner'); await srv.stop(); process.exit(0); });
  }
}
