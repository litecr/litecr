// Shared model layer built on the Vercel AI SDK. Runtime-agnostic (no Node-only imports) so both
// the Cloudflare Worker diff-only reviewer and the Node checkout reviewer share one provider syntax.
//
// A model is "<provider>:<model id>":
//   anthropic:claude-sonnet-5-5      key ANTHROPIC_API_KEY         (ANTHROPIC_BASE_URL optional)
//   google:gemini-2.5-flash          key GOOGLE_GENERATIVE_AI_API_KEY (GOOGLE_BASE_URL optional)
//   openai:gpt-5                     key OPENAI_API_KEY            (OPENAI_BASE_URL optional)
//   compatible:<model id>            key MODEL_API_KEY, base URL MODEL_BASE_URL (any OpenAI-compatible
//                                    endpoint: OpenRouter, Cloudflare AI Gateway, Ollama, vLLM, …)
// A bare model id means anthropic.
import { generateText, Output, jsonSchema } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { RESULT_SCHEMA } from './prompt.ts';
import { extractAiSdkUsage, type UsageStats } from './metrics.ts';

export const DEFAULT_REVIEW_MODEL = 'anthropic:claude-sonnet-5-5';

export interface ModelEnv {
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_BASE_URL?: string;
  GOOGLE_GENERATIVE_AI_API_KEY?: string;
  GOOGLE_BASE_URL?: string;
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  MODEL_API_KEY?: string;
  MODEL_BASE_URL?: string;
}

export const MODEL_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GOOGLE_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'MODEL_API_KEY',
  'MODEL_BASE_URL',
] as const;

export function extractModelEnv(src: Record<string, string | undefined>): ModelEnv {
  const out: ModelEnv = {};
  for (const key of MODEL_ENV_KEYS) {
    const value = src[key];
    if (value) out[key] = value;
  }
  return out;
}

export interface ParsedModelSpec {
  provider: string;
  id: string;
}

export function parseModel(spec: unknown): ParsedModelSpec {
  const s = String(spec || '').trim();
  const i = s.indexOf(':');
  return i > 0
    ? { provider: s.slice(0, i).toLowerCase(), id: s.slice(i + 1).trim() }
    : { provider: 'anthropic', id: s };
}

const LEGACY_CLAUDE_CODE_ALIASES = new Set(['sonnet', 'opus', 'haiku', 'default', 'best', 'opusplan']);

function isLegacyClaudeCodeAlias(id: string): boolean {
  const lower = id.toLowerCase();
  return LEGACY_CLAUDE_CODE_ALIASES.has(lower) || /\[[^\]]+\]$/.test(lower);
}

const PROVIDER_ENV_PAIRS: Record<string, readonly [keyof ModelEnv, keyof ModelEnv]> = {
  anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'],
  google: ['GOOGLE_GENERATIVE_AI_API_KEY', 'GOOGLE_BASE_URL'],
  openai: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'],
  compatible: ['MODEL_API_KEY', 'MODEL_BASE_URL'],
};

export function validateModelSpec(spec: unknown): string | null {
  const raw = String(spec || '').trim();
  if (!raw) return 'model spec is empty';
  if (raw.length > 128) return 'model spec is too long (max 128 characters)';
  if (/[\r\n\t\s\u0000-\u001f\u007f]/.test(raw)) return 'model spec must not contain whitespace or control characters';
  const { provider, id } = parseModel(raw);
  if (!id) return `invalid model "${raw}" (expected "<provider>:<model id>" or "<anthropic model id>")`;
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_ENV_PAIRS, provider)) {
    return `unknown model provider "${provider}" (use anthropic:, google:, openai: or compatible:)`;
  }
  if (provider === 'anthropic' && isLegacyClaudeCodeAlias(id)) {
    return `legacy Claude Code alias "${id}" is not a valid API model id; specify a full model id such as "${DEFAULT_REVIEW_MODEL}"`;
  }
  return null;
}

/** Return only the model credentials and base URLs required by the given model specs (least privilege). */
export function scopeModelEnv(specs: ReadonlyArray<string | undefined | null>, env: ModelEnv): ModelEnv {
  const out: ModelEnv = {};
  const seen = new Set<string>();
  for (const spec of specs) {
    if (!spec || !String(spec).trim()) continue;
    const { provider } = parseModel(spec);
    const pair = PROVIDER_ENV_PAIRS[provider];
    if (!pair || seen.has(provider)) continue;
    seen.add(provider);
    const [keyName, urlName] = pair;
    if (env[keyName]) out[keyName] = env[keyName];
    if (env[urlName]) out[urlName] = env[urlName];
  }
  return out;
}

/** The env keys a model needs; returns null when required credentials are missing. */
export function modelKeys(spec: unknown, env: ModelEnv): Record<string, never> | null {
  const { provider, id } = parseModel(spec);
  if (!id) return null;
  if (provider === 'anthropic') {
    if (isLegacyClaudeCodeAlias(id)) return null;
    return env.ANTHROPIC_API_KEY ? {} : null;
  }
  if (provider === 'google') return env.GOOGLE_GENERATIVE_AI_API_KEY ? {} : null;
  if (provider === 'openai') return env.OPENAI_API_KEY ? {} : null;
  if (provider === 'compatible') return env.MODEL_API_KEY && env.MODEL_BASE_URL ? {} : null;
  return null;
}

export function missingModelKeyMessage(spec: unknown, env: ModelEnv): string | null {
  const { provider, id } = parseModel(spec);
  if (!id) return `invalid model "${String(spec || '')}" (expected "<provider>:<model id>" or "<anthropic model id>")`;
  switch (provider) {
    case 'anthropic':
      if (isLegacyClaudeCodeAlias(id)) {
        return `legacy Claude Code alias "${id}" is not a valid API model id; specify a full model id such as "${DEFAULT_REVIEW_MODEL}" (or "openai:...", "google:...", "compatible:...")`;
      }
      return env.ANTHROPIC_API_KEY ? null : `ANTHROPIC_API_KEY is required for model "${provider}:${id}"`;
    case 'google':
      return env.GOOGLE_GENERATIVE_AI_API_KEY ? null : `GOOGLE_GENERATIVE_AI_API_KEY is required for model "${provider}:${id}"`;
    case 'openai':
      return env.OPENAI_API_KEY ? null : `OPENAI_API_KEY is required for model "${provider}:${id}"`;
    case 'compatible':
      if (!env.MODEL_API_KEY && !env.MODEL_BASE_URL) return `MODEL_API_KEY and MODEL_BASE_URL are required for model "${provider}:${id}"`;
      if (!env.MODEL_API_KEY) return `MODEL_API_KEY is required for model "${provider}:${id}"`;
      if (!env.MODEL_BASE_URL) return `MODEL_BASE_URL is required for model "${provider}:${id}"`;
      return null;
    default:
      return `unknown model provider "${provider}" (use anthropic:, google:, openai: or compatible:)`;
  }
}

export type LanguageModelInstance = Parameters<typeof generateText>[0]['model'];

function normalizeAnthropicBaseUrl(raw: string): string {
  const trimmed = raw.replace(/\/+$/, '');
  return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

export function languageModel(spec: string, env: ModelEnv): LanguageModelInstance {
  const err = missingModelKeyMessage(spec, env);
  if (err) throw new Error(err);
  const { provider, id } = parseModel(spec);
  switch (provider) {
    case 'anthropic':
      return createAnthropic({
        apiKey: env.ANTHROPIC_API_KEY,
        ...(env.ANTHROPIC_BASE_URL ? { baseURL: normalizeAnthropicBaseUrl(env.ANTHROPIC_BASE_URL) } : {}),
      })(id);
    case 'google':
      return createGoogleGenerativeAI({
        apiKey: env.GOOGLE_GENERATIVE_AI_API_KEY,
        ...(env.GOOGLE_BASE_URL ? { baseURL: env.GOOGLE_BASE_URL } : {}),
      })(id);
    // chat completions: the widest-supported OpenAI API (also what OPENAI_BASE_URL proxies speak)
    case 'openai':
      return createOpenAI({
        apiKey: env.OPENAI_API_KEY,
        ...(env.OPENAI_BASE_URL ? { baseURL: env.OPENAI_BASE_URL } : {}),
      }).chat(id);
    case 'compatible':
      return createOpenAICompatible({
        name: 'compatible',
        apiKey: env.MODEL_API_KEY,
        baseURL: env.MODEL_BASE_URL || '',
        supportsStructuredOutputs: true,
      })(id);
    default:
      throw new Error(`unknown model provider "${provider}" (use anthropic:, google:, openai: or compatible:)`);
  }
}

export interface ReviewWithModelParams {
  env: ModelEnv;
  model: string;
  prompt: string;
  maxTokens?: number;
  schema?: Record<string, unknown>;
}

export interface ReviewWithModelResult<T = unknown> {
  output: T;
  usage: UsageStats;
}

export async function reviewWithModelWithUsage<T = unknown>({
  env,
  model,
  prompt,
  maxTokens = 8000,
  schema = RESULT_SCHEMA,
}: ReviewWithModelParams): Promise<ReviewWithModelResult<T>> {
  const res = await generateText({
    model: languageModel(model, env),
    output: Output.object({ schema: jsonSchema<T>(schema as Parameters<typeof jsonSchema>[0]) }),
    prompt,
    maxOutputTokens: maxTokens,
    maxRetries: 2,
  });
  return {
    output: res.output,
    usage: extractAiSdkUsage(res.totalUsage ?? res.usage),
  };
}

export async function reviewWithModel<T = unknown>(params: ReviewWithModelParams): Promise<T> {
  const { output } = await reviewWithModelWithUsage<T>(params);
  return output;
}
