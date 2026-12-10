// Server-side AI provider model discovery for the /admin dashboard.
// Queries the provider's /models endpoint from the Worker so stored encrypted API keys
// never leave the server and browser CORS restrictions do not apply.
import type { AiProviderId } from './secrets.ts';
import { AI_PROVIDER_SPECS } from './secrets.ts';
import { validateAiBaseUrl, validateAiSecretValue } from './util.ts';
import type { WorkerEnvVars } from './util.ts';
import type { ModelEnv } from './llm.ts';

export interface DiscoveredModel {
  id: string;
  label?: string;
}

export type FetchModelsResult =
  | { ok: true; provider: AiProviderId; models: DiscoveredModel[]; truncated: boolean }
  | { ok: false; status: number; error: string };

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MODELS = 500;
const FETCH_TIMEOUT_MS = 10_000;
const MODEL_ID_INVALID_RE = /[\r\n\t\s\u0000-\u001f\u007f]/;

export function isAiProviderId(val: unknown): val is AiProviderId {
  return val === 'anthropic' || val === 'openai' || val === 'google' || val === 'compatible';
}

function normalizeAnthropicBaseUrl(raw: string): string {
  const trimmed = raw.replace(/\/+$/, '');
  return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

function redactSecret(text: string, secret: string): string {
  const s = String(text || '');
  if (!secret || secret.length < 4) return s;
  return s.split(secret).join('[REDACTED]');
}

function extractUpstreamError(rawText: string, status: number, apiKey: string): string {
  const trimmed = rawText.trim();
  let msg = '';
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.error === 'string') msg = parsed.error;
        else if (parsed.error && typeof parsed.error === 'object') {
          const e = parsed.error as Record<string, unknown>;
          if (typeof e.message === 'string') msg = e.message;
        } else if (typeof parsed.message === 'string') {
          msg = parsed.message;
        }
      }
    } catch {
      msg = trimmed;
    }
  }
  const clean = redactSecret(msg.replace(/\s+/g, ' ').trim(), apiKey).slice(0, 200);
  if (status === 401 || status === 403) {
    return clean ? `Authentication failed (HTTP ${status}): ${clean}` : `Authentication failed (HTTP ${status}). Check your API key.`;
  }
  if (status === 404) {
    return clean ? `Models endpoint not found (HTTP 404): ${clean}` : 'Models endpoint not found (HTTP 404). Check the API endpoint URL or enter a custom model ID.';
  }
  return clean ? `Provider returned HTTP ${status}: ${clean}` : `Provider returned HTTP ${status}.`;
}

async function readTextBounded(res: Response, maxBytes: number): Promise<string> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader) {
    const n = Number(lenHeader);
    if (Number.isFinite(n) && n > maxBytes) {
      throw new Error(`Models response exceeded ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
    }
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (text.length > maxBytes) {
      throw new Error(`Models response exceeded ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Models response exceeded ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export function parseProviderModelsPayload(
  provider: AiProviderId,
  payload: unknown,
): { models: DiscoveredModel[]; truncated: boolean } {
  let rawItems: unknown[] = [];
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (provider === 'google' && Array.isArray(obj.models)) {
      rawItems = obj.models;
    } else if (Array.isArray(obj.data)) {
      rawItems = obj.data;
    } else if (Array.isArray(obj.models)) {
      rawItems = obj.models;
    }
  }

  const byId = new Map<string, DiscoveredModel>();
  for (const item of rawItems) {
    let rawId = '';
    let rawLabel = '';
    if (typeof item === 'string') {
      rawId = item.trim();
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      if (provider === 'google') {
        if (Array.isArray(rec.supportedGenerationMethods)) {
          const methods = rec.supportedGenerationMethods.map(m => String(m));
          if (!methods.includes('generateContent')) continue;
        }
        const name = typeof rec.name === 'string' ? rec.name.trim() : (typeof rec.id === 'string' ? rec.id.trim() : '');
        rawId = name.replace(/^models\//i, '').trim();
        rawLabel = typeof rec.displayName === 'string' ? rec.displayName.trim() : '';
      } else {
        rawId = typeof rec.id === 'string'
          ? rec.id.trim()
          : (typeof rec.name === 'string' ? rec.name.trim() : '');
        const labelCand = typeof rec.display_name === 'string'
          ? rec.display_name
          : (typeof rec.displayName === 'string'
            ? rec.displayName
            : (typeof rec.name === 'string' ? rec.name : ''));
        rawLabel = labelCand.trim();
      }
    }
    if (!rawId || rawId.length > 128 || MODEL_ID_INVALID_RE.test(rawId)) continue;
    if (byId.has(rawId)) continue;
    const label = rawLabel && rawLabel !== rawId ? rawLabel.slice(0, 120) : undefined;
    byId.set(rawId, label ? { id: rawId, label } : { id: rawId });
  }

  const sorted = [...byId.values()].sort((a, b) =>
    a.id.localeCompare(b.id, 'en', { sensitivity: 'base' }),
  );
  const truncated = sorted.length > MAX_MODELS;
  return { models: truncated ? sorted.slice(0, MAX_MODELS) : sorted, truncated };
}

function buildModelListRequest(
  provider: AiProviderId,
  apiKey: string,
  baseUrl?: string,
): { urls: string[]; headers: Record<string, string> } {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (provider === 'anthropic') {
    const base = normalizeAnthropicBaseUrl(cleanBase || 'https://api.anthropic.com/v1');
    return {
      urls: [`${base}/models?limit=100`],
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        accept: 'application/json',
      },
    };
  }
  if (provider === 'google') {
    const base = cleanBase || 'https://generativelanguage.googleapis.com/v1beta';
    return {
      urls: [`${base}/models?pageSize=100`],
      headers: {
        'x-goog-api-key': apiKey,
        accept: 'application/json',
      },
    };
  }
  const base = provider === 'openai'
    ? (cleanBase || 'https://api.openai.com/v1')
    : cleanBase;
  const urls = [`${base}/models`];
  try {
    const parsed = new URL(base);
    if (parsed.pathname === '' || parsed.pathname === '/') {
      urls.push(`${base}/v1/models`);
    }
  } catch {
    // base is already validated upstream
  }
  return {
    urls,
    headers: {
      authorization: `Bearer ${apiKey}`,
      accept: 'application/json',
    },
  };
}

export async function fetchProviderModels(params: {
  provider: AiProviderId;
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<FetchModelsResult> {
  const { provider, apiKey, baseUrl, fetchImpl = fetch } = params;
  if (!apiKey) {
    return { ok: false, status: 400, error: 'API key is required to list models.' };
  }
  if (provider === 'compatible' && !String(baseUrl || '').trim()) {
    return { ok: false, status: 400, error: 'API endpoint URL is required for OpenAI-Compatible providers.' };
  }

  const { urls, headers } = buildModelListRequest(provider, apiKey, baseUrl);
  let lastError: FetchModelsResult = { ok: false, status: 502, error: 'Failed to fetch models.' };

  for (let i = 0; i < urls.length; i++) {
    const targetUrl = urls[i]!;
    let res: Response;
    try {
      res = await fetchImpl(targetUrl, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = redactSecret(err instanceof Error ? err.message : String(err), apiKey);
      return { ok: false, status: 502, error: `Could not reach models endpoint: ${msg}` };
    }

    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        status: 502,
        error: `Endpoint returned redirect (HTTP ${res.status}). Enter the final HTTPS API endpoint URL directly.`,
      };
    }

    if (res.status === 404 && i + 1 < urls.length) {
      continue;
    }

    let text: string;
    try {
      text = await readTextBounded(res, MAX_RESPONSE_BYTES);
    } catch (err) {
      const msg = redactSecret(err instanceof Error ? err.message : String(err), apiKey);
      return { ok: false, status: 502, error: msg };
    }

    if (!res.ok) {
      lastError = {
        ok: false,
        status: res.status === 401 || res.status === 403 || res.status === 404 ? res.status : 502,
        error: extractUpstreamError(text, res.status, apiKey),
      };
      return lastError;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        status: 502,
        error: 'Models endpoint did not return valid JSON. Check the API endpoint URL or enter a custom model ID.',
      };
    }

    const { models, truncated } = parseProviderModelsPayload(provider, parsed);
    return { ok: true, provider, models, truncated };
  }

  return lastError;
}

export interface ResolveModelListCredentialsParams {
  provider: unknown;
  apiKey?: unknown;
  baseUrl?: unknown;
  env: WorkerEnvVars;
  effectiveModelEnv: ModelEnv;
  aiSecretValues: Partial<Record<string, string>>;
}

export function resolveModelListCredentials(params: ResolveModelListCredentialsParams): {
  provider: AiProviderId;
  apiKey: string;
  baseUrl: string;
} {
  if (!isAiProviderId(params.provider)) {
    throw new Error('provider must be one of anthropic, openai, google, or compatible');
  }
  const spec = AI_PROVIDER_SPECS.find(s => s.id === params.provider)!;

  const hasBaseUrlParam = params.baseUrl !== undefined;
  const requestedBaseUrl = hasBaseUrlParam
    ? validateAiBaseUrl(spec.baseUrlKey, params.baseUrl)
    : '';
  const hasApiKeyParam = typeof params.apiKey === 'string' && params.apiKey.trim().length > 0;
  const requestedApiKey = hasApiKeyParam
    ? validateAiSecretValue(spec.keyName, params.apiKey)
    : '';

  const savedOverrideKey = (params.aiSecretValues[spec.keyName] || '').trim();
  const envKey = (params.env[spec.keyName] || '').trim();
  const envBaseUrl = (params.env[spec.baseUrlKey] || '').trim().replace(/\/+$/, '');
  const effectiveBaseUrl = (params.effectiveModelEnv[spec.baseUrlKey] || '').trim();

  if (requestedApiKey) {
    const finalBaseUrl = hasBaseUrlParam ? requestedBaseUrl : effectiveBaseUrl;
    if (spec.id === 'compatible' && !finalBaseUrl) {
      throw new Error('Enter an API endpoint URL first to fetch models from an OpenAI-Compatible provider.');
    }
    return { provider: spec.id, apiKey: requestedApiKey, baseUrl: finalBaseUrl };
  }

  const finalBaseUrl = hasBaseUrlParam ? requestedBaseUrl : effectiveBaseUrl;
  const normFinalBase = finalBaseUrl.replace(/\/+$/, '');

  if (savedOverrideKey) {
    if (spec.id === 'compatible' && !finalBaseUrl) {
      throw new Error('Enter an API endpoint URL first to fetch models from an OpenAI-Compatible provider.');
    }
    return { provider: spec.id, apiKey: savedOverrideKey, baseUrl: finalBaseUrl };
  }

  if (envKey) {
    // Anti-exfiltration invariant: never forward a Worker env API key to a different/custom host.
    if (normFinalBase !== envBaseUrl) {
      throw new Error(
        `Enter an API key to fetch models from a custom endpoint (Worker env ${spec.keyName} is never sent to custom hosts).`,
      );
    }
    if (spec.id === 'compatible' && !finalBaseUrl) {
      throw new Error('Enter an API endpoint URL first to fetch models from an OpenAI-Compatible provider.');
    }
    return { provider: spec.id, apiKey: envKey, baseUrl: finalBaseUrl };
  }

  throw new Error(`No API key configured for ${spec.label}. Enter an API key first to load available models.`);
}
