// Parses runner CLI arguments (--worker-url=..., --token=..., --model=..., --api-key=..., etc.)
// into a merged env record so `npx @litecr/runner --flag=value` and env-var invocations behave identically.

export type CliCommand = 'runner' | 'serve' | 'auto' | 'help';

export interface ParsedCliArgs {
  cmd: CliCommand;
  env: Record<string, string | undefined>;
}

const PROVIDER_KEY_ENV: Record<string, { apiKey: string; baseUrl: string }> = {
  anthropic: { apiKey: 'ANTHROPIC_API_KEY', baseUrl: 'ANTHROPIC_BASE_URL' },
  openai: { apiKey: 'OPENAI_API_KEY', baseUrl: 'OPENAI_BASE_URL' },
  google: { apiKey: 'GOOGLE_GENERATIVE_AI_API_KEY', baseUrl: 'GOOGLE_GENERATIVE_AI_BASE_URL' },
  compatible: { apiKey: 'OPENAI_COMPATIBLE_API_KEY', baseUrl: 'OPENAI_COMPATIBLE_BASE_URL' },
};

const DIRECT_FLAG_MAP: Record<string, string> = {
  'worker-url': 'WORKER_URL',
  'token': 'RUNNER_TOKEN',
  'runner-token': 'RUNNER_TOKEN',
  'name': 'RUNNER_NAME',
  'runner-name': 'RUNNER_NAME',
  'model': 'REVIEW_MODEL',
  'review-model': 'REVIEW_MODEL',
  'capacity': 'RUNNER_CAPACITY',
  'group': 'RUNNER_GROUP',
  'port': 'PORT',
  'host': 'HOST',
  'via': 'RUNNER_VIA',
  'work-dir': 'WORK_DIR',
  'idle-timeout-sec': 'RUNNER_IDLE_TIMEOUT_SEC',
  'max-runtime-sec': 'RUNNER_MAX_RUNTIME_SEC',
  'job-deadline-sec': 'RUNNER_JOB_DEADLINE_SEC',
};

function providerFromModel(model: string | undefined): string {
  const s = String(model || '').trim();
  const idx = s.indexOf(':');
  if (idx > 0) {
    const prefix = s.slice(0, idx).toLowerCase();
    if (PROVIDER_KEY_ENV[prefix]) return prefix;
  }
  return 'anthropic';
}

export function parseCliArgs(
  argv: readonly string[],
  baseEnv: Record<string, string | undefined> = process.env,
): ParsedCliArgs {
  const env: Record<string, string | undefined> = { ...baseEnv };
  let rawCmd: string | undefined;
  let apiKeyFlag: string | undefined;
  let baseUrlFlag: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') {
      return { cmd: 'help', env };
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      let key: string;
      let val: string;
      if (eq !== -1) {
        key = arg.slice(2, eq).trim().toLowerCase();
        val = arg.slice(eq + 1);
      } else {
        key = arg.slice(2).trim().toLowerCase();
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          throw new Error(`Flag --${key} requires a value`);
        }
        val = next;
        i++;
      }

      if (key === 'api-key') {
        apiKeyFlag = val;
        continue;
      }
      if (key === 'base-url') {
        baseUrlFlag = val;
        continue;
      }

      const mapped = DIRECT_FLAG_MAP[key];
      if (!mapped) {
        throw new Error(`Unknown flag: --${key}`);
      }
      env[mapped] = val;
      continue;
    }

    if (!rawCmd) {
      rawCmd = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  const provider = providerFromModel(env.REVIEW_MODEL);
  const target = PROVIDER_KEY_ENV[provider] ?? PROVIDER_KEY_ENV.anthropic!;
  if (apiKeyFlag !== undefined) env[target.apiKey] = apiKeyFlag;
  if (baseUrlFlag !== undefined) env[target.baseUrl] = baseUrlFlag;

  let cmd: CliCommand;
  if (!rawCmd || rawCmd === 'auto') {
    cmd = env.PORT ? 'serve' : 'runner';
  } else if (rawCmd === 'runner' || rawCmd === 'serve') {
    cmd = rawCmd;
  } else {
    throw new Error(`Unknown command: ${rawCmd}`);
  }

  return { cmd, env };
}

export const CLI_USAGE = `usage:
  npx @litecr/runner --worker-url=<url> --token=<token> [--model=<provider:id>] [--api-key=<key>]
  pr-review-bot [runner|serve|auto] [flags]

flags:
  --worker-url=<url>     Worker base URL (WORKER_URL)
  --token=<token>        Runner auth token (RUNNER_TOKEN)
  --model=<model>        AI model, e.g. anthropic:claude-sonnet-5-5 (REVIEW_MODEL)
  --api-key=<key>        AI provider API key (mapped by --model prefix)
  --base-url=<url>       Custom AI provider base URL (mapped by --model prefix)
  --name=<name>          Runner display name (RUNNER_NAME)
  --capacity=<n>         Max concurrent reviews (RUNNER_CAPACITY)
  --group=<group>        Runner group (RUNNER_GROUP)
  --port=<port>          Listen port for HTTP serve mode (PORT)
  --host=<host>          Listen host for HTTP serve mode (HOST)`;
