import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MAX_STEPS, DEFAULT_MAX_TOKENS } from './agent.ts';
import { DEFAULT_REVIEW_MODEL, extractModelEnv, missingModelKeyMessage, MODEL_ENV_KEYS } from './llm.ts';
import { parseVerifyMode } from './verify.ts';
import { parseDiagramMode } from './diagram-shared.ts';
import type { RunnerConfig, RunnerRuntimeConfig } from './types.ts';

const list = (v: string | undefined): string[] => String(v || '').split(',').map(s => s.trim()).filter(Boolean);

const MERGEABLE_ENV_KEYS = [
  'BOT_SLUG',
  'REVIEW_AUTHORS',
  'GITHUB_API',
  'REVIEW_MODEL',
  'REVIEW_VERIFY',
  'REVIEW_VERIFY_MODEL',
  'REVIEW_DIAGRAM',
  'REVIEW_DIAGRAM_MODEL',
  'REVIEW_MAX_STEPS',
  ...MODEL_ENV_KEYS,
] as const;

const MODEL_CRED_PAIRS = [
  ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'],
  ['GOOGLE_GENERATIVE_AI_API_KEY', 'GOOGLE_BASE_URL'],
  ['OPENAI_API_KEY', 'OPENAI_BASE_URL'],
  ['MODEL_API_KEY', 'MODEL_BASE_URL'],
] as const;

const explicitKeysByConfig = new WeakMap<RunnerConfig, ReadonlySet<string>>();

export function detectExplicitEnvKeys(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): Set<string> {
  const keys = new Set<string>();
  for (const key of MERGEABLE_ENV_KEYS) {
    const value = env[key];
    if (typeof value === 'string' && value.trim() !== '') keys.add(key);
  }
  return keys;
}

export function getExplicitEnvKeys(config: RunnerConfig): ReadonlySet<string> {
  return explicitKeysByConfig.get(config) ?? new Set<string>();
}

export interface LoadConfigOptions {
  /** Require BOT_SLUG in local env (default true; set false when Worker pushes runtimeConfig). */
  requireBot?: boolean;
}

// Reviewer settings, from the environment. Everything has a default except the bot's slug.
export function loadConfig(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  options: LoadConfigOptions = {},
): RunnerConfig {
  const requireBot = options.requireBot ?? true;
  const bot = String(env.BOT_SLUG || '').trim();
  if (!bot && requireBot) throw new Error('BOT_SLUG is required (the GitHub App slug, e.g. my-review-bot)');
  const commandBot = String(env.REVIEW_COMMAND_BOT || '').trim().replace(/^@+/, '');
  const mention = commandBot || bot;
  const timeoutMs = Number(env.REVIEW_TIMEOUT_MS || 40 * 60 * 1000);
  const rawVerifyTimeout = Number(env.REVIEW_VERIFY_TIMEOUT_MS);
  const rawDiagramTimeout = Number(env.REVIEW_DIAGRAM_TIMEOUT_MS);
  const rawMaxSteps = Number(env.REVIEW_MAX_STEPS);
  const rawMaxTokens = Number(env.REVIEW_MAX_TOKENS);
  const config: RunnerConfig = {
    bot,
    botLogin: bot ? `${bot}[bot]` : '',
    command: mention ? `@${mention} review` : '',
    ...(commandBot ? { commandBot } : {}),
    // Authors whose PRs are reviewed automatically; empty = everyone. Commands work for anyone with write access.
    authors: list(env.REVIEW_AUTHORS).map(s => s.toLowerCase()), // logins are case-insensitive
    api: env.GITHUB_API || 'https://api.github.com',
    gitBase: env.GITHUB_GIT_BASE || 'https://github.com',
    workDir: env.WORK_DIR || path.join(os.tmpdir(), 'pr-review-bot'),
    model: env.REVIEW_MODEL || DEFAULT_REVIEW_MODEL,
    modelEnv: extractModelEnv(env),
    maxSteps: Number.isFinite(rawMaxSteps) && rawMaxSteps > 0 ? Math.floor(rawMaxSteps) : DEFAULT_MAX_STEPS,
    maxTokens: Number.isFinite(rawMaxTokens) && rawMaxTokens > 0 ? Math.floor(rawMaxTokens) : DEFAULT_MAX_TOKENS,
    timeoutMs,
    // Optional independent read-only verification pass ('off' | 'blocking' | 'all').
    verify: parseVerifyMode(env.REVIEW_VERIFY) || 'off',
    verifyModel: env.REVIEW_VERIFY_MODEL || '',
    verifyTimeoutMs: Number.isFinite(rawVerifyTimeout) && rawVerifyTimeout > 0 ? rawVerifyTimeout : Math.min(timeoutMs, 10 * 60 * 1000),
    // Optional visual PR diagram pass ('off' | 'auto' | 'always'); requires Worker DIAGRAMS=on.
    diagram: parseDiagramMode(env.REVIEW_DIAGRAM) || 'off',
    diagramModel: env.REVIEW_DIAGRAM_MODEL || '',
    diagramTimeoutMs: Number.isFinite(rawDiagramTimeout) && rawDiagramTimeout > 0 ? rawDiagramTimeout : Math.min(timeoutMs, 5 * 60 * 1000),
    maxDiffBytes: Number(env.REVIEW_MAX_DIFF_BYTES || 2 * 1024 * 1000),
  };
  explicitKeysByConfig.set(config, detectExplicitEnvKeys(env));
  return config;
}

/**
 * Merge Worker-pushed `/admin` runtime config into a runner's base config.
 * Precedence: explicit local runner env > Worker `/admin` runtimeConfig > defaults.
 * Security guard: if a provider's API key is explicitly set locally, never merge a remote
 * base URL for that same provider (prevents redirecting a local secret to a remote host).
 */
export function mergeRunnerRuntimeConfig(
  base: RunnerConfig,
  explicitKeys: ReadonlySet<string>,
  runtime?: RunnerRuntimeConfig | null,
): RunnerConfig {
  if (!runtime || typeof runtime !== 'object') return base;
  const next: RunnerConfig = {
    ...base,
    authors: [...base.authors],
    modelEnv: { ...base.modelEnv },
  };
  if (!explicitKeys.has('BOT_SLUG') && typeof runtime.bot === 'string' && runtime.bot.trim()) {
    const bot = runtime.bot.trim();
    const mention = base.commandBot || bot;
    next.bot = bot;
    next.botLogin = `${bot}[bot]`;
    next.command = `@${mention} review`;
  }
  if (!explicitKeys.has('REVIEW_AUTHORS') && Array.isArray(runtime.authors)) {
    next.authors = runtime.authors.map(s => String(s || '').trim().toLowerCase()).filter(Boolean);
  }
  if (!explicitKeys.has('GITHUB_API') && typeof runtime.api === 'string' && runtime.api.trim()) {
    next.api = runtime.api.trim();
  }
  if (!explicitKeys.has('REVIEW_MODEL') && typeof runtime.model === 'string' && runtime.model.trim()) {
    next.model = runtime.model.trim();
  }
  if (!explicitKeys.has('REVIEW_VERIFY') && typeof runtime.verify === 'string') {
    const parsed = parseVerifyMode(runtime.verify);
    if (parsed) next.verify = parsed;
  }
  if (!explicitKeys.has('REVIEW_VERIFY_MODEL') && typeof runtime.verifyModel === 'string') {
    next.verifyModel = runtime.verifyModel.trim();
  }
  if (!explicitKeys.has('REVIEW_DIAGRAM') && typeof runtime.diagram === 'string') {
    const parsed = parseDiagramMode(runtime.diagram);
    if (parsed) next.diagram = parsed;
  }
  if (!explicitKeys.has('REVIEW_DIAGRAM_MODEL') && typeof runtime.diagramModel === 'string') {
    next.diagramModel = runtime.diagramModel.trim();
  }
  if (!explicitKeys.has('REVIEW_MAX_STEPS') && typeof runtime.maxSteps === 'number' && Number.isFinite(runtime.maxSteps) && runtime.maxSteps > 0) {
    next.maxSteps = Math.floor(runtime.maxSteps);
  }
  if (runtime.modelEnv && typeof runtime.modelEnv === 'object') {
    for (const [keyName, urlName] of MODEL_CRED_PAIRS) {
      const remoteKey = runtime.modelEnv[keyName];
      const remoteUrl = runtime.modelEnv[urlName];
      if (!explicitKeys.has(keyName) && typeof remoteKey === 'string' && remoteKey) {
        next.modelEnv[keyName] = remoteKey;
      }
      if (!explicitKeys.has(urlName) && !explicitKeys.has(keyName) && typeof remoteUrl === 'string' && remoteUrl) {
        next.modelEnv[urlName] = remoteUrl;
      }
    }
  }
  return next;
}

export function validateRunnerEffectiveConfig(config: RunnerConfig): string | null {
  if (!config.bot) return 'BOT_SLUG is required (set BOT_SLUG locally or configure it on the Worker)';
  const checks: Array<[string, string]> = [['REVIEW_MODEL', config.model]];
  if (config.verify !== 'off' && config.verifyModel) checks.push(['REVIEW_VERIFY_MODEL', config.verifyModel]);
  if (config.diagram !== 'off' && config.diagramModel) checks.push(['REVIEW_DIAGRAM_MODEL', config.diagramModel]);
  for (const [label, spec] of checks) {
    const err = missingModelKeyMessage(spec, config.modelEnv);
    if (err) return `${label}: ${err}`;
  }
  return null;
}
