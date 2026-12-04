#!/usr/bin/env node
// pr-review-bot runner CLI.
//   runner            self-hosted provider: connect to the Worker and review the tasks it pushes
//   run-task <id>     one task (the GitHub Actions provider): claim it from the Worker, review, report
import { loadConfig } from './core/config.ts';
import { missingModelKeyMessage } from './core/llm.ts';
import { runTask, checkGitVersion } from './core/review.ts';
import { startSelfHosted } from './runner/self-hosted.ts';
import { makeNotify } from './runner/notify.ts';
import type { TaskExecutionResult, TaskPayload } from './core/types.ts';

const log = (...a: unknown[]): void => console.log(new Date().toISOString(), ...a);
const need = (k: string): string => {
  const v = process.env[k];
  if (!v) { console.error(`${k} is required`); process.exit(2); }
  return v;
};

function checkModelCredentials(config: ReturnType<typeof loadConfig>): void {
  const checks: Array<[string, string]> = [['REVIEW_MODEL', config.model]];
  if (config.verify !== 'off' && config.verifyModel) checks.push(['REVIEW_VERIFY_MODEL', config.verifyModel]);
  if (config.diagram !== 'off' && config.diagramModel) checks.push(['REVIEW_DIAGRAM_MODEL', config.diagramModel]);
  for (const [label, spec] of checks) {
    const err = missingModelKeyMessage(spec, config.modelEnv);
    if (err) {
      console.error(`${label}: ${err}`);
      process.exit(2);
    }
  }
}

interface ClaimResponse {
  task: TaskPayload;
  token: string;
  attempt: number;
}

const [cmd, arg] = process.argv.slice(2);
const config = loadConfig();
const notify = makeNotify(process.env, log);
const workerUrl = need('WORKER_URL').replace(/\/$/, '');
const runnerToken = need('RUNNER_TOKEN');

if (cmd === 'runner') {
  checkGitVersion();
  checkModelCredentials(config);
  const idleTimeoutSec = Number(process.env.RUNNER_IDLE_TIMEOUT_SEC || 0);
  const maxRuntimeSec = Number(process.env.RUNNER_MAX_RUNTIME_SEC || 0);
  const jobDeadlineSec = Number(process.env.RUNNER_JOB_DEADLINE_SEC || 0);
  const r = startSelfHosted({
    workerUrl,
    runnerToken,
    config,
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
} else if (cmd === 'run-task' && arg) {
  checkGitVersion();
  checkModelCredentials(config);
  const call = async <T = Record<string, unknown>>(reqPath: string, body?: Record<string, unknown>): Promise<T> => {
    const res = await fetch(workerUrl + reqPath, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + runnerToken, 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${reqPath} -> ${res.status}: ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : {}) as T;
  };
  let claim: ClaimResponse;
  try { claim = await call<ClaimResponse>(`/tasks/${arg}/claim`); }
  catch (e) { log('claim failed:', e instanceof Error ? e.message : String(e)); process.exit(1); }
  log('task', arg, claim.task.trigger, `${claim.task.repo}#${claim.task.pr}`);
  let res: TaskExecutionResult;
  try {
    res = await runTask(
      { ...claim.task, id: Number(arg) },
      { token: claim.token, config: { ...config, via: 'github-actions' }, log, attempt: `${arg}.${claim.attempt}` },
    );
  } catch (e) {
    res = { status: 'failed', reason: e instanceof Error ? e.message : String(e) };
  }
  log('result', res.status, res.reason || res.reviewId || '');
  await call(`/tasks/${arg}/result`, { ...res, attempt: claim.attempt })
    .catch(e => log('report failed:', e instanceof Error ? e.message : String(e)));
  process.exit(res.status === 'failed' ? 1 : 0);
} else {
  console.error('usage: pr-review-bot runner | pr-review-bot run-task <task-id>');
  process.exit(2);
}
