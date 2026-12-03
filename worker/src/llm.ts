// The in-Worker reviewer's model call, through the Vercel AI SDK: any supported provider, and the answer
// always in the review's JSON shape (generateText with an object output of the schema).
//
// A model is "<provider>:<model id>":
//   anthropic:claude-sonnet-5-5      key ANTHROPIC_API_KEY         (ANTHROPIC_BASE_URL optional)
//   google:gemini-2.5-flash          key GOOGLE_GENERATIVE_AI_API_KEY
//   openai:gpt-5                     key OPENAI_API_KEY            (OPENAI_BASE_URL optional)
//   compatible:<model id>            key MODEL_API_KEY, base URL MODEL_BASE_URL (any OpenAI-compatible
//                                    endpoint: OpenRouter, Cloudflare AI Gateway, Ollama, vLLM, …)
// A bare model id means anthropic (the earlier setting).
import { generateText, Output, jsonSchema } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { RESULT_SCHEMA } from '../../core/prompt.ts';
import type { WorkerEnvVars } from './util.ts';

export interface ParsedModelSpec {
  provider: string;
  id: string;
}

export function parseModel(spec: unknown): ParsedModelSpec {
  const s = String(spec || '');
  const i = s.indexOf(':');
  return i > 0 ? { provider: s.slice(0, i).toLowerCase(), id: s.slice(i + 1) } : { provider: 'anthropic', id: s };
}

/** The env keys a model needs; the provider is unavailable without them. */
export function modelKeys(spec: unknown, env: WorkerEnvVars): Record<string, never> | null {
  const { provider } = parseModel(spec);
  if (provider === 'anthropic') return env.ANTHROPIC_API_KEY ? {} : null;
  if (provider === 'google') return env.GOOGLE_GENERATIVE_AI_API_KEY ? {} : null;
  if (provider === 'openai') return env.OPENAI_API_KEY ? {} : null;
  if (provider === 'compatible') return env.MODEL_API_KEY && env.MODEL_BASE_URL ? {} : null;
  return null;
}

type ModelInstance = Parameters<typeof generateText>[0]['model'];

function languageModel(spec: string, env: WorkerEnvVars): ModelInstance {
  const { provider, id } = parseModel(spec);
  switch (provider) {
    case 'anthropic':
      return createAnthropic({
        apiKey: env.ANTHROPIC_API_KEY,
        ...(env.ANTHROPIC_BASE_URL ? { baseURL: env.ANTHROPIC_BASE_URL.replace(/\/$/, '') + '/v1' } : {}),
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
  env: WorkerEnvVars;
  model: string;
  prompt: string;
  maxTokens?: number;
  schema?: Record<string, unknown>;
}

export async function reviewWithModel<T = unknown>({
  env,
  model,
  prompt,
  maxTokens = 8000,
  schema = RESULT_SCHEMA,
}: ReviewWithModelParams): Promise<T> {
  const { output } = await generateText({
    model: languageModel(model, env),
    output: Output.object({ schema: jsonSchema<T>(schema as Parameters<typeof jsonSchema>[0]) }),
    prompt,
    maxOutputTokens: maxTokens,
    maxRetries: 2,
  });
  return output;
}
