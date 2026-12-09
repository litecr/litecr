// Shared runner helpers: claiming tasks from the Worker, applying /admin runtimeConfig with
// `local explicit env > Worker /admin > defaults` precedence, and masking pushed secrets in CI logs.
import { getExplicitEnvKeys, mergeRunnerRuntimeConfig, validateRunnerEffectiveConfig } from '../core/config.ts';
import { runTask } from '../core/review.ts';
import type { LogFn, RunnerConfig, RunnerRuntimeConfig, TaskExecutionResult, TaskPayload } from '../core/types.ts';

export interface ClaimResponse {
  task: TaskPayload;
  token: string;
  attempt: number;
  runtimeConfig?: RunnerRuntimeConfig;
}

export function collectRuntimeSecrets(
  token: string | undefined | null,
  runtime?: RunnerRuntimeConfig | null,
): string[] {
  const out: string[] = [];
  if (token) out.push(token);
  const env = runtime?.modelEnv;
  if (env) {
    if (env.ANTHROPIC_API_KEY) out.push(env.ANTHROPIC_API_KEY);
    if (env.OPENAI_API_KEY) out.push(env.OPENAI_API_KEY);
    if (env.GOOGLE_GENERATIVE_AI_API_KEY) out.push(env.GOOGLE_GENERATIVE_AI_API_KEY);
    if (env.MODEL_API_KEY) out.push(env.MODEL_API_KEY);
  }
  return out;
}

/**
 * Emits GitHub Actions `::add-mask::` workflow commands when running inside GitHub Actions so
 * installation tokens and API keys pushed from the Worker never leak into workflow logs.
 */
export function maskGitHubSecrets(
  secrets: ReadonlyArray<string | undefined | null>,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  write: (line: string) => void = line => { process.stdout.write(line); },
): void {
  if (env.GITHUB_ACTIONS !== 'true') return;
  const seen = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    for (const line of String(secret).split(/\r?\n/)) {
      if (!line || seen.has(line)) continue;
      seen.add(line);
      write(`::add-mask::${line}\n`);
    }
  }
}

export interface ClaimAndRunTaskOptions {
  workerUrl: string;
  runnerToken: string;
  taskId: number;
  baseConfig: RunnerConfig;
  explicitKeys?: ReadonlySet<string>;
  via: string;
  log?: LogFn;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  runTaskImpl?: typeof runTask;
}

export interface ClaimAndRunTaskOutcome {
  claimed: boolean;
  result: TaskExecutionResult;
  reported: boolean;
}

export async function claimAndRunTask({
  workerUrl,
  runnerToken,
  taskId,
  baseConfig,
  explicitKeys = getExplicitEnvKeys(baseConfig),
  via,
  log = console.log,
  env = process.env,
  fetchImpl = fetch,
  runTaskImpl = runTask,
}: ClaimAndRunTaskOptions): Promise<ClaimAndRunTaskOutcome> {
  const baseUrl = workerUrl.replace(/\/+$/, '');
  const call = async <T = Record<string, unknown>>(reqPath: string, body?: Record<string, unknown>): Promise<T> => {
    const res = await fetchImpl(baseUrl + reqPath, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + runnerToken, 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${reqPath} -> ${res.status}: ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : {}) as T;
  };

  let claim: ClaimResponse;
  try {
    claim = await call<ClaimResponse>(`/tasks/${taskId}/claim`);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    log('claim failed:', reason);
    return { claimed: false, result: { status: 'failed', reason }, reported: false };
  }

  maskGitHubSecrets(collectRuntimeSecrets(claim.token, claim.runtimeConfig), env);
  log('task', taskId, claim.task.trigger, `${claim.task.repo}#${claim.task.pr}`);

  const effective = mergeRunnerRuntimeConfig(baseConfig, explicitKeys, claim.runtimeConfig);
  const configErr = validateRunnerEffectiveConfig(effective);

  let result: TaskExecutionResult;
  if (configErr) {
    result = { status: 'failed', reason: configErr };
  } else {
    try {
      result = await runTaskImpl(
        { ...claim.task, id: taskId },
        { token: claim.token, config: { ...effective, via }, log, attempt: `${taskId}.${claim.attempt}` },
      );
    } catch (e) {
      result = { status: 'failed', reason: e instanceof Error ? e.message : String(e) };
    }
  }

  log('result', result.status, result.reason || result.reviewId || '');
  let reported = false;
  try {
    await call(`/tasks/${taskId}/result`, { ...result, attempt: claim.attempt });
    reported = true;
  } catch (e) {
    log('report failed:', e instanceof Error ? e.message : String(e));
  }
  return { claimed: true, result, reported };
}
