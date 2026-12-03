#!/usr/bin/env node
// pr-review-bot runner CLI.
//   runner            self-hosted provider: connect to the Worker and review the tasks it pushes
//   run-task <id>     one task (the GitHub Actions provider): claim it from the Worker, review, report
import { loadConfig } from './core/config.ts';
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
  const r = startSelfHosted({
    workerUrl,
    runnerToken,
    config,
    notify,
    log,
    capacity: Number(process.env.RUNNER_CAPACITY || 1),
    name: process.env.RUNNER_NAME || '',
  });
  for (const s of ['SIGINT', 'SIGTERM'] as const) {
    process.on(s, async () => { log('stopping'); await r.stop(); process.exit(0); });
  }
} else if (cmd === 'run-task' && arg) {
  checkGitVersion();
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
