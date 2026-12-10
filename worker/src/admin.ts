// Built-in self-hosted Settings & Status Panel (/admin) backed by the Hub Durable Object.
// Uses GitHub OAuth exclusively (GITHUB_OAUTH_CLIENT_ID + GITHUB_OAUTH_CLIENT_SECRET).
// Disabled (404) when OAuth client credentials are missing, ADMIN_ENABLED === 'off', or no
// authorized admin user exists (ADMIN_USERS blank defaults to a personal App owner via GET /app;
// org-owned Apps stay fail-closed until ADMIN_USERS is configured).
// Root Worker secrets stay strictly in Cloudflare Secrets; AI provider keys saved via /admin
// are write-only and encrypted at rest (AES-256-GCM) in Durable Object SQLite.
import {
  hmacHex,
  parseAdminUserLogins,
  safeEqual,
  type EffectiveAdminSettings,
  type RuntimeSettingsOverrides,
  type WorkerEnvVars,
} from './util.ts';
import { aiSecretStatus, type AiSecretStatusItem } from './secrets.ts';
import { escapeHtml } from './setup.ts';
import { serializeAnalyticsCsv, type AnalyticsResponse } from '../../core/metrics.ts';

const SESSION_COOKIE = 'litecr_admin_session';
const OAUTH_STATE_COOKIE = 'litecr_admin_oauth_state';
const SESSION_TTL_SEC = 12 * 3600;
const OAUTH_STATE_TTL_SEC = 600;
const OAUTH_COOKIE_RE = /^(\d{1,12})\.([0-9a-f]{32})\.gh\.([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\.([0-9a-f]{64})$/;
const GITHUB_LOGIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
const OAUTH_CODE_RE = /^[A-Za-z0-9_-]{1,200}$/;
const GITHUB_WEB_ORIGIN = 'https://github.com';
const enc = new TextEncoder();

export interface SecretStatusItem {
  name: string;
  group: 'github' | 'auth';
  configured: boolean;
  note: string;
}

export interface AdminConfigSnapshot {
  effective: EffectiveAdminSettings;
  envDefaults: EffectiveAdminSettings;
  overrides: RuntimeSettingsOverrides;
  readonly: {
    botSlug: string;
    appId: string;
    appOwner?: string;
    appOwnerType?: string;
    githubApi: string;
    oauthClientId?: string;
    httpRunnerAuthUrl?: string;
    httpRunnerTokenConfigured?: boolean;
  };
}

export interface AdminHubState {
  status: {
    counts: Record<string, number>;
    runners: Array<{
      id: string;
      name: string;
      capacity: number;
      since: number;
      group?: string;
      draining?: boolean;
    }>;
    booting: Array<{
      id: string;
      provider: string;
      started_at: number;
    }>;
    recent: Array<{
      id: number;
      repo: string;
      pr: number;
      head_sha: string | null;
      trigger: string;
      state: string;
      provider: string | null;
      attempts: number;
      detail: string | null;
      updated_at: number;
    }>;
  };
  config: AdminConfigSnapshot;
  aiSecrets?: AiSecretStatusItem[];
}

export function adminGitHubUsers(env: WorkerEnvVars): string[] {
  return parseAdminUserLogins(env.ADMIN_USERS);
}

function hasOAuthClient(env: WorkerEnvVars): boolean {
  return Boolean((env.GITHUB_OAUTH_CLIENT_ID || '').trim() && (env.GITHUB_OAUTH_CLIENT_SECRET || '').trim());
}

export function isGitHubOAuthEnabled(env: WorkerEnvVars, effectiveAdminUsers?: readonly string[]): boolean {
  const users = effectiveAdminUsers ?? adminGitHubUsers(env);
  return hasOAuthClient(env) && users.length > 0;
}

export function isAdminEnabled(env: WorkerEnvVars, effectiveAdminUsers?: readonly string[]): boolean {
  if (String(env.ADMIN_ENABLED || '').trim().toLowerCase() === 'off') return false;
  return isGitHubOAuthEnabled(env, effectiveAdminUsers);
}

export function canRouteAdmin(env: WorkerEnvVars): boolean {
  if (String(env.ADMIN_ENABLED || '').trim().toLowerCase() === 'off') return false;
  return hasOAuthClient(env);
}

export function secretStatus(env: WorkerEnvVars): SecretStatusItem[] {
  const has = (v?: string): boolean => Boolean((v || '').trim());
  return [
    { name: 'GITHUB_APP_PRIVATE_KEY', group: 'github', configured: has(env.GITHUB_APP_PRIVATE_KEY), note: 'GitHub App PEM key' },
    { name: 'GITHUB_WEBHOOK_SECRET', group: 'github', configured: has(env.GITHUB_WEBHOOK_SECRET), note: 'Webhook HMAC verification' },
    { name: 'RUNNER_TOKEN', group: 'auth', configured: has(env.RUNNER_TOKEN), note: 'Runner WS & API auth' },
    { name: 'GITHUB_OAUTH_CLIENT_SECRET', group: 'auth', configured: has(env.GITHUB_OAUTH_CLIENT_SECRET), note: 'GitHub App Client Secret for /admin sign-in' },
  ];
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map(b => b.toString(16).padStart(2, '0')).join('');
}

function readCookie(req: Request, name: string): string {
  const raw = req.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return '';
}

function sessionCookieHeader(value: string, isHttps: boolean, maxAge: number): string {
  const attrs = [
    `${SESSION_COOKIE}=${value}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/admin',
    `Max-Age=${maxAge}`,
  ];
  if (isHttps) attrs.push('Secure');
  return attrs.join('; ');
}

function oauthStateCookieHeader(value: string, isHttps: boolean, maxAge: number): string {
  const attrs = [
    `${OAUTH_STATE_COOKIE}=${value}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/admin/oauth',
    `Max-Age=${maxAge}`,
  ];
  if (isHttps) attrs.push('Secure');
  return attrs.join('; ');
}

export async function createOAuthSessionCookieValue(
  secret: string,
  login: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<{ value: string; nonce: string; exp: number; login: string }> {
  const norm = login.trim().toLowerCase();
  if (!GITHUB_LOGIN_RE.test(norm)) throw new Error(`Invalid GitHub login: "${login}"`);
  const exp = nowSec + SESSION_TTL_SEC;
  const nonce = randomHex(16);
  const sig = await hmacHex(secret, enc.encode(`litecr-admin-v2:${exp}:${nonce}:gh:${norm}`));
  return { value: `${exp}.${nonce}.gh.${norm}.${sig}`, nonce, exp, login: norm };
}

export async function verifyOAuthSessionCookieValue(
  cookieVal: string,
  secret: string,
  allowedUsers: readonly string[],
  nowSec = Math.floor(Date.now() / 1000),
): Promise<{ nonce: string; exp: number; login: string } | null> {
  const m = OAUTH_COOKIE_RE.exec(cookieVal);
  if (!m) return null;
  const exp = Number(m[1]);
  const nonce = m[2]!;
  const login = m[3]!;
  const sig = m[4]!;
  if (!Number.isSafeInteger(exp) || exp <= nowSec) return null;
  if (!allowedUsers.includes(login)) return null;
  const expected = await hmacHex(secret, enc.encode(`litecr-admin-v2:${exp}:${nonce}:gh:${login}`));
  if (!safeEqual(sig, expected)) return null;
  return { nonce, exp, login };
}

interface VerifiedAdminSession {
  auth: 'github';
  label: string;
  login: string;
  nonce: string;
  exp: number;
  signingKey: string;
}

async function fetchEffectiveAdminUsers(env: WorkerEnvVars, hub: AdminHubStub): Promise<string[]> {
  if (!hasOAuthClient(env)) return [];
  try {
    const res = await hub.fetch('https://hub/admin/auth-config', { method: 'GET' });
    if (res.status === 404) return adminGitHubUsers(env);
    if (!res.ok) return [];
    const data = await res.json() as { adminUsers?: unknown };
    if (!Array.isArray(data.adminUsers)) return [];
    return parseAdminUserLogins(data.adminUsers.join(','));
  } catch {
    return [];
  }
}

async function resolveAdminSession(
  req: Request,
  env: WorkerEnvVars,
  effectiveAdminUsers: readonly string[],
): Promise<VerifiedAdminSession | null> {
  const cookieVal = readCookie(req, SESSION_COOKIE);
  if (!cookieVal) return null;
  if (!isGitHubOAuthEnabled(env, effectiveAdminUsers)) return null;
  const oauthSecret = (env.GITHUB_OAUTH_CLIENT_SECRET || '').trim();
  const verified = await verifyOAuthSessionCookieValue(cookieVal, oauthSecret, effectiveAdminUsers);
  if (!verified) return null;
  return {
    auth: 'github',
    label: `GitHub @${verified.login}`,
    login: verified.login,
    nonce: verified.nonce,
    exp: verified.exp,
    signingKey: oauthSecret,
  };
}

export async function deriveCsrfToken(secret: string, nonce: string): Promise<string> {
  return hmacHex(secret, enc.encode(`litecr-admin-csrf:${nonce}`));
}

function checkSameOrigin(req: Request, url: URL): boolean {
  const origin = req.headers.get('origin');
  if (origin && origin !== url.origin) return false;
  const secFetch = (req.headers.get('sec-fetch-site') || '').toLowerCase();
  if (secFetch && secFetch !== 'same-origin' && secFetch !== 'none') return false;
  return true;
}

function securityHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'cache-control': 'no-store',
    'referrer-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    ...extra,
  };
}

function htmlResponse(
  body: string,
  opts: { status?: number; headers?: Record<string, string>; cspNonce?: string } = {},
): Response {
  const scriptSrc = opts.cspNonce ? `'nonce-${opts.cspNonce}'` : `'none'`;
  return new Response(body, {
    status: opts.status ?? 200,
    headers: securityHeaders({
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy':
        `default-src 'none'; style-src 'unsafe-inline'; script-src ${scriptSrc}; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      ...opts.headers,
    }),
  });
}

function jsonResponse(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: securityHeaders({
      'content-type': 'application/json; charset=utf-8',
      ...headers,
    }),
  });
}

function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

const ADMIN_CSS = `
  :root {
    color-scheme: light dark;
    --bg: #0b0f17; --surface: #111827; --surface2: #0d1424; --border: #243045;
    --fg: #f1f5f9; --muted: #94a3b8; --accent: #10b981; --accent-soft: rgba(16,185,129,0.12);
    --cyan: #06b6d4; --warn: #f59e0b; --danger: #f87171; --err: #f87171; --ok: #34d399;
    --badge-bg: rgba(148,163,184,0.15); --badge-ok: rgba(16,185,129,0.18); --badge-err: rgba(248,113,113,0.18);
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f8fafc; --surface: #ffffff; --surface2: #f8fafc; --border: #dbe3ee;
      --fg: #0f172a; --muted: #64748b; --accent: #059669; --accent-soft: rgba(5,150,105,0.08);
      --cyan: #0891b2; --warn: #d97706; --danger: #dc2626; --err: #dc2626; --ok: #059669;
      --badge-bg: rgba(100,116,139,0.12); --badge-ok: rgba(5,150,105,0.14); --badge-err: rgba(220,38,38,0.14);
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--fg); -webkit-font-smoothing: antialiased; }
  .wrap { max-width: 900px; margin: 0 auto; padding: 24px 18px 64px; }
  .login-wrap { max-width: 420px; min-height: 100vh; margin: 0 auto; padding: 24px 16px; display: flex; align-items: center; justify-content: center; }
  .login-wrap > .card { width: 100%; margin-bottom: 0; }
  .topbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 18px; }
  .brand { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .brand h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.02em; }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .tabs { display: inline-flex; gap: 4px; padding: 4px; border-radius: 10px; background: var(--surface); border: 1px solid var(--border); margin-bottom: 18px; max-width: 100%; overflow-x: auto; }
  .tab { display: inline-flex; align-items: center; gap: 7px; padding: 7px 14px; border-radius: 7px; border: none; background: transparent; color: var(--muted); font: 600 13px/1.2 inherit; cursor: pointer; white-space: nowrap; }
  .tab:hover { color: var(--fg); }
  .tab.active { background: var(--surface2); color: var(--fg); box-shadow: 0 1px 2px rgba(0,0,0,0.18); border: 1px solid var(--border); padding: 6px 13px; }
  .tab-count { font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: 999px; background: var(--badge-bg); color: var(--muted); }
  .tab.active .tab-count { background: var(--badge-ok); color: var(--ok); }
  .tab-panel { display: none; }
  .tab-panel.active { display: block; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 22px; margin-bottom: 16px; }
  .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; }
  h2 { margin: 0 0 4px; font-size: 16px; font-weight: 700; letter-spacing: -0.01em; }
  .sub { margin: 0; font-size: 13px; color: var(--muted); }
  .pill { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--badge-bg); color: var(--muted); white-space: nowrap; flex-shrink: 0; }
  .pill-ok { background: var(--badge-ok); color: var(--ok); }
  .pill-warn { background: rgba(245,158,11,0.18); color: var(--warn); }
  .pill-err { background: rgba(248,113,113,0.18); color: var(--danger); }
  .pill-cyan { background: rgba(6,182,212,0.16); color: var(--cyan); }
  .dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--muted); }
  .dot-ok { background: var(--ok); }
  .dot-err { background: var(--danger); }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 9px 16px; border-radius: 8px; border: 1px solid transparent; background: var(--accent); color: #fff; font-weight: 600; font-size: 13px; cursor: pointer; text-decoration: none; transition: opacity 0.12s ease; }
  .btn:hover:not(:disabled) { opacity: 0.92; }
  .btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .btn-sec { background: transparent; color: var(--fg); border-color: var(--border); }
  .btn-sec:hover:not(:disabled) { background: var(--surface2); }
  .btn-danger { background: transparent; color: var(--danger); border-color: rgba(248,113,113,0.4); }
  .btn-danger:hover:not(:disabled) { background: rgba(248,113,113,0.1); }
  .btn-sm { padding: 5px 10px; font-size: 12px; }
  .btn-link { background: none; border: none; padding: 0; color: var(--muted); font: 500 12px inherit; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
  .btn-link:hover { color: var(--fg); }
  .btn-gh { width: 100%; padding: 10px 14px; background: #24292f; color: #f8fafc; border-color: #3d444d; font-size: 14px; }
  .btn-gh:hover { background: #2f363d; opacity: 1; }
  @media (prefers-color-scheme: light) {
    .btn-gh { background: #1f2328; color: #ffffff; border-color: #1f2328; }
    .btn-gh:hover { background: #32383f; }
  }
  .field { margin-bottom: 16px; }
  .field:last-child { margin-bottom: 0; }
  .field-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 6px; }
  label { font-weight: 600; font-size: 13px; color: var(--fg); }
  input[type=text], input[type=password], input[type=number], select, textarea {
    width: 100%; padding: 9px 12px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--surface2); color: var(--fg); font: 13.5px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    outline: none; transition: border-color 0.12s ease, box-shadow 0.12s ease;
  }
  input[type=text]:focus, input[type=password]:focus, input[type=number]:focus, select:focus, textarea:focus {
    border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .mono-input { font-family: ui-monospace, SFMono-Regular, Menlo, monospace !important; font-size: 13px !important; }
  textarea { min-height: 130px; resize: vertical; line-height: 1.45; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  .hint { font-size: 12px; color: var(--muted); margin-top: 5px; }
  .row-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  .row-3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 12px; }
  @media (max-width: 600px) { .row-2, .row-3 { grid-template-columns: 1fr; } }
  .choice-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  @media (max-width: 600px) { .choice-grid { grid-template-columns: 1fr; } }
  .choice-card {
    position: relative; display: flex; flex-direction: column; gap: 3px; text-align: left;
    padding: 12px 14px; border-radius: 10px; border: 1px solid var(--border);
    background: var(--surface2); color: var(--fg); cursor: pointer; transition: border-color 0.12s ease, background 0.12s ease;
  }
  .choice-card:hover { border-color: var(--muted); }
  .choice-card.selected { border-color: var(--accent); background: var(--accent-soft); }
  .choice-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .choice-title { font-weight: 600; font-size: 13.5px; }
  .choice-radio { width: 15px; height: 15px; border-radius: 50%; border: 2px solid var(--border); flex-shrink: 0; position: relative; }
  .choice-card.selected .choice-radio { border-color: var(--accent); }
  .choice-card.selected .choice-radio::after { content: ''; position: absolute; inset: 2.5px; border-radius: 50%; background: var(--accent); }
  .choice-desc { font-size: 12px; color: var(--muted); line-height: 1.4; }
  .toggle-row { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 12px 14px; border-radius: 10px; border: 1px solid var(--border); background: var(--surface2); }
  .toggle-title { font-weight: 600; font-size: 13.5px; }
  .toggle-desc { font-size: 12px; color: var(--muted); margin-top: 2px; }
  .switch { position: relative; display: inline-block; width: 42px; height: 24px; flex-shrink: 0; }
  .switch input { opacity: 0; width: 0; height: 0; position: absolute; }
  .switch-slider { position: absolute; inset: 0; border-radius: 999px; background: var(--border); cursor: pointer; transition: background 0.15s ease; }
  .switch-slider::before { content: ''; position: absolute; width: 18px; height: 18px; left: 3px; top: 3px; border-radius: 50%; background: #ffffff; transition: transform 0.15s ease; }
  .switch input:checked + .switch-slider { background: var(--accent); }
  .switch input:checked + .switch-slider::before { transform: translateX(18px); }
  .switch input:focus-visible + .switch-slider { box-shadow: 0 0 0 3px var(--accent-soft); }
  .subpanel { margin-top: 14px; padding: 16px; border-radius: 10px; border: 1px solid var(--border); background: var(--surface2); }
  .subpanel-title { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin: 0 0 12px; }
  .step-box { padding: 12px 14px; border-radius: 9px; border: 1px solid var(--border); background: var(--surface); margin-bottom: 10px; }
  .step-box:last-child { margin-bottom: 0; }
  .step-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .step-check { display: flex; align-items: center; gap: 9px; font-weight: 600; font-size: 13.5px; cursor: pointer; }
  .step-check input[type=checkbox] { width: 16px; height: 16px; accent-color: var(--accent); cursor: pointer; }
  .step-body { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border); }
  .hidden { display: none !important; }
  .ai-inline-slot { display: flex; flex-direction: column; gap: 10px; margin: 12px 0 14px; }
  .ai-inline-slot:empty { display: none; margin: 0; }
  .ai-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
  .step-body .ai-card { background: var(--surface2); }
  .ai-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
  .ai-name { font-weight: 600; font-size: 13.5px; }
  .ai-sub { font-size: 12px; color: var(--muted); margin-top: 1px; }
  .ai-input-row { display: flex; gap: 6px; align-items: center; }
  .ai-input-row input { flex: 1; min-width: 0; }
  .ai-warn { font-size: 12px; color: var(--danger); }
  .ai-endpoint-wrap { display: flex; flex-direction: column; gap: 5px; }
  .ai-endpoint-wrap label { font-size: 12px; font-weight: 500; color: var(--muted); }
  .ai-foot { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
  .card-footer-row { margin-top: 12px; display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
  .card-footer-row .btn-link { margin-left: auto; }
  .other-keys { font-size: 12.5px; color: var(--muted); }
  .other-keys summary { cursor: pointer; user-select: none; display: inline-flex; align-items: center; gap: 6px; list-style: none; }
  .other-keys summary::-webkit-details-marker { display: none; }
  .other-keys summary::before { content: '▸'; font-size: 11px; transition: transform 0.12s ease; display: inline-block; }
  .other-keys[open] summary::before { transform: rotate(90deg); }
  .other-keys summary:hover { color: var(--fg); }
  .other-keys-list { margin-top: 8px; display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-radius: 9px; border: 1px solid var(--border); background: var(--surface2); min-width: 260px; }
  .other-key-row { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
  .other-key-info { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; color: var(--fg); font-weight: 500; }
  .chip-box { display: flex; flex-wrap: wrap; gap: 7px; margin-bottom: 9px; min-height: 30px; align-items: center; }
  .chip {
    display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px;
    font-size: 12.5px; font-weight: 500; border: 1px solid var(--border); background: var(--surface2); color: var(--fg);
  }
  .chip-default { border-color: rgba(16,185,129,0.35); background: var(--badge-ok); color: var(--ok); }
  .chip-warn { border-color: rgba(245,158,11,0.35); background: rgba(245,158,11,0.12); color: var(--warn); }
  .chip-err { border-color: rgba(239,68,68,0.35); background: var(--badge-err); color: var(--err); }
  .chip-tag { font-size: 11px; font-weight: 400; opacity: 0.82; }
  .chip-rm {
    appearance: none; border: none; background: transparent; color: inherit; opacity: 0.7;
    cursor: pointer; font-size: 15px; line-height: 1; padding: 0 2px; border-radius: 4px;
  }
  .chip-rm:hover { opacity: 1; background: rgba(127,127,127,0.18); }
  .owner-add-row { display: flex; gap: 8px; align-items: center; }
  .owner-add-row input { flex: 1; min-width: 0; }
  .save-bar {
    display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap;
    padding: 13px 18px; border-radius: 12px; background: var(--surface); border: 1px solid var(--border);
    margin-top: 4px;
  }
  .save-bar.dirty { border-color: var(--accent); }
  .save-left { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .notice-box { padding: 10px 12px; border-radius: 8px; background: rgba(245,158,11,0.12); border: 1px solid rgba(245,158,11,0.35); color: var(--warn); font-size: 12.5px; margin-bottom: 12px; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(125px, 1fr)); gap: 10px; margin-bottom: 16px; }
  .kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
  .kpi-label { font-size: 11.5px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .kpi-val { font-size: 24px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
  .secret-list { list-style: none; margin: 0; padding: 0; }
  .secret-item { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 11px 0; border-bottom: 1px solid var(--border); font-size: 13px; }
  .secret-item:last-child { border-bottom: none; padding-bottom: 0; }
  .secret-item:first-child { padding-top: 0; }
  .secret-name { font-weight: 600; font-size: 13.5px; }
  .secret-note { font-size: 12px; color: var(--muted); margin-top: 1px; }
  .meta-list { display: grid; gap: 10px; }
  .meta-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; padding-bottom: 10px; border-bottom: 1px solid var(--border); font-size: 13px; }
  .meta-row:last-child { border-bottom: none; padding-bottom: 0; }
  .meta-key { color: var(--muted); }
  .meta-val { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--fg); font-size: 12.5px; word-break: break-all; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); white-space: nowrap; }
  td.mono, code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .detail-cell { max-width: 260px; word-break: break-word; color: var(--muted); font-size: 12px; }
  .banner { display: none; padding: 11px 14px; border-radius: 9px; margin-bottom: 16px; font-size: 13px; font-weight: 500; }
  .banner.show { display: block; }
  .banner-ok { background: var(--badge-ok); color: var(--ok); border: 1px solid rgba(16,185,129,0.35); }
  .banner-err { background: rgba(248,113,113,0.14); color: var(--danger); border: 1px solid rgba(248,113,113,0.35); }
  .err { color: var(--danger); font-weight: 600; font-size: 13px; margin: 0 0 12px; }
  .empty { padding: 14px 4px; color: var(--muted); font-size: 13px; }
  .inline-form { margin: 0; display: inline; }
  /* Analytics tab */
  .an-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 14px; }
  .an-filters { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .seg-group { display: inline-flex; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; background: var(--surface); }
  .seg-btn { appearance: none; border: none; background: transparent; color: var(--muted); font-size: 12.5px; font-weight: 600; padding: 6px 11px; cursor: pointer; border-right: 1px solid var(--border); }
  .seg-btn:last-child { border-right: none; }
  .seg-btn:hover { color: var(--fg); background: var(--surface2); }
  .seg-btn.active { background: var(--accent); color: #ffffff; }
  .an-select { width: auto !important; min-width: 140px; max-width: 220px; padding: 6px 10px !important; font-size: 12.5px !important; }
  #an-kpis { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  @media (max-width: 860px) { #an-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  .an-stage-bar { display: flex; height: 12px; border-radius: 999px; overflow: hidden; background: var(--surface2); margin: 8px 0 6px; }
  .an-stage-seg { height: 100%; min-width: 3px; }
  .an-stage-rev { background: var(--accent); }
  .an-stage-ver { background: var(--cyan); }
  .an-stage-dia { background: var(--ok); }
  .an-err-list { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; }
  .an-err-item { padding: 7px 9px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface2); font-size: 12px; }
  .an-err-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
  .an-err-detail { color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; margin-top: 3px; word-break: break-word; }
  .an-hotspot-path { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; word-break: break-all; }
  .an-agent-tag { display: inline-block; margin-top: 3px; padding: 1px 6px; border-radius: 999px; font-size: 10.5px; font-weight: 600; background: var(--surface2); border: 1px solid var(--border); color: var(--cyan); }
  .an-signal-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-bottom: 12px; }
  @media (max-width: 640px) { .an-signal-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  .an-signal-stat { padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface2); }
  .an-signal-val { font-size: 16px; font-weight: 700; color: var(--fg); line-height: 1.25; }
  .an-signal-lbl { font-size: 11px; color: var(--muted); margin-top: 2px; }
  .an-hint-list { display: flex; flex-direction: column; gap: 8px; }
  .an-hint { padding: 10px 12px; border: 1px solid var(--border); border-left-width: 3px; border-radius: 8px; background: var(--surface2); }
  .an-hint-warn { border-left-color: var(--danger); }
  .an-hint-info { border-left-color: var(--warn); }
  .an-hint-good { border-left-color: var(--ok); }
  .an-hint-title { font-size: 12.5px; font-weight: 600; color: var(--fg); }
  .an-hint-detail { font-size: 12px; color: var(--muted); margin-top: 3px; line-height: 1.45; }
  .an-hint-code { margin: 7px 0 0; padding: 7px 9px; border-radius: 6px; background: var(--bg); border: 1px solid var(--border); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; color: var(--cyan); overflow-x: auto; white-space: pre; }
  .an-mwb-box { margin-top: 12px; padding: 10px 12px; border: 1px solid rgba(248,113,113,0.35); border-radius: 8px; background: rgba(248,113,113,0.08); }
  .an-mwb-head { font-size: 12px; font-weight: 600; color: var(--danger); margin-bottom: 6px; }
  .an-mwb-links { display: flex; flex-wrap: wrap; gap: 6px; }
  .an-mwb-link { display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px; border-radius: 999px; font-size: 11.5px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--surface); border: 1px solid var(--border); color: var(--fg); text-decoration: none; }
  .an-mwb-link:hover { border-color: var(--danger); color: var(--danger); }
  .an-cycle-ttfr { background: var(--accent); }
  .an-cycle-rework { background: var(--warn); }
  .an-cycle-wait { background: var(--ok); }
  .an-cycle-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-top: 14px; }
  .an-grid-cycle { display: grid; grid-template-columns: minmax(0, 0.92fr) minmax(0, 1.18fr); gap: 14px; margin-bottom: 16px; }
  .an-grid-cycle .card { margin-bottom: 0; }
  @media (max-width: 860px) { .an-grid-cycle { grid-template-columns: 1fr; } }
  .an-size-pill { display: inline-flex; align-items: center; justify-content: center; min-width: 24px; padding: 1px 6px; border-radius: 6px; font-size: 11px; font-weight: 700; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--surface2); border: 1px solid var(--border); color: var(--fg); }
  .an-size-lg { border-color: rgba(251,191,36,0.45); color: var(--warn); }
  .an-size-xl { border-color: rgba(248,113,113,0.45); color: var(--danger); }
  .an-size-cell { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
  .an-nowrap { white-space: nowrap; }
  .an-compact-table th, .an-compact-table td { padding: 8px 6px; font-size: 12.5px; }
  .an-expand-row > td { max-width: 0; }
  .an-grid-rules { display: grid; grid-template-columns: minmax(0, 1.22fr) minmax(0, 0.92fr); gap: 14px; margin-bottom: 16px; align-items: stretch; }
  .an-grid-rules .card { margin-bottom: 0; display: flex; flex-direction: column; }
  @media (max-width: 860px) { .an-grid-rules { grid-template-columns: 1fr; } }
  .an-rule-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
  .an-rule-chip { display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px; border-radius: 999px; font-size: 11px; background: var(--surface2); border: 1px solid var(--border); color: var(--fg); }
  .an-rule-chip-kind { font-weight: 700; text-transform: uppercase; font-size: 10px; letter-spacing: 0.03em; color: var(--accent); }
  .an-code-block { flex: 1; margin: 0; padding: 12px 14px; border-radius: 8px; background: var(--bg); border: 1px solid var(--border); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; line-height: 1.5; color: var(--fg); overflow-x: auto; max-height: 330px; overflow-y: auto; white-space: pre; }
  .an-digest-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 10px; }
  .an-digest-preview { flex: 1; margin: 0; padding: 12px 14px; border-radius: 8px; background: var(--bg); border: 1px solid var(--border); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; line-height: 1.55; color: var(--fg); white-space: pre-wrap; word-break: break-word; max-height: 330px; overflow-y: auto; }
  .an-card-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
  .kpi-sub { font-size: 11.5px; color: var(--muted); margin-top: 3px; line-height: 1.35; }
  .an-grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin-bottom: 16px; }
  .an-grid-2 .card { margin-bottom: 0; }
  @media (max-width: 760px) { .an-grid-2 { grid-template-columns: 1fr; } }
  .an-svg-wrap { width: 100%; overflow-x: auto; }
  .an-svg { width: 100%; height: 175px; display: block; }
  .an-legend { display: flex; gap: 14px; flex-wrap: wrap; font-size: 11.5px; color: var(--muted); margin-top: 8px; }
  .an-legend-item { display: inline-flex; align-items: center; gap: 5px; }
  .an-dot { width: 8px; height: 8px; border-radius: 2px; display: inline-block; }
  .bar-list { display: flex; flex-direction: column; gap: 7px; }
  .bar-row { display: grid; grid-template-columns: 118px 1fr 34px; align-items: center; gap: 10px; font-size: 12.5px; }
  .bar-label { color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .bar-track { height: 9px; border-radius: 999px; background: var(--surface2); overflow: hidden; border: 1px solid var(--border); }
  .bar-fill { height: 100%; border-radius: 999px; background: var(--accent); transition: width 0.2s ease; }
  .bar-fill-ok { background: var(--ok); }
  .bar-fill-warn { background: var(--warn); }
  .bar-fill-err { background: var(--err); }
  .bar-fill-cyan { background: var(--cyan); }
  .bar-val { text-align: right; color: var(--muted); font-variant-numeric: tabular-nums; font-size: 12px; }
  .grade-badge { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 6px; font-weight: 700; font-size: 12.5px; }
  .grade-A { background: var(--badge-ok); color: var(--ok); }
  .grade-B { background: var(--accent-soft); color: var(--accent); }
  .grade-C { background: rgba(245,158,11,0.16); color: var(--warn); }
  .grade-D { background: var(--badge-err); color: var(--err); }
  .an-pr-row { cursor: pointer; }
  .an-pr-row:hover td { background: var(--surface2); }
  .an-pr-title { font-weight: 600; color: var(--fg); max-width: 280px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .an-pr-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11.5px; color: var(--muted); margin-top: 2px; }
  .an-pr-meta a { color: var(--accent); text-decoration: none; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .an-pr-meta a:hover { text-decoration: underline; }
  .an-expand-row td { background: var(--surface2); padding: 12px 14px; }
  .an-reasons { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
  .an-round-tbl { width: 100%; border-collapse: collapse; font-size: 12px; background: var(--surface); border-radius: 8px; overflow: hidden; border: 1px solid var(--border); }
  .an-round-tbl th, .an-round-tbl td { padding: 6px 9px; border-bottom: 1px solid var(--border); white-space: nowrap; }
  .an-round-tbl tr:last-child td { border-bottom: none; }
  .an-nowrap { white-space: nowrap; }
  .an-dist-split { display: flex; flex-direction: column; gap: 14px; }
  .an-subhead { font-size: 11.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin: 0 0 8px; }
  .an-empty-box { padding: 26px 16px; text-align: center; color: var(--muted); font-size: 13px; border: 1px dashed var(--border); border-radius: 10px; background: var(--surface2); }
`;

const GITHUB_ICON_SVG = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>';

function renderLoginPage(opts: { error?: string }): string {
  const errHtml = opts.error ? `<p class="err">${escapeHtml(opts.error)}</p>` : '';

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LiteCR — Sign In</title><style>${ADMIN_CSS}</style></head><body>
    <div class="login-wrap">
      <div class="card">
        <div class="brand" style="margin-bottom:6px"><h1>LiteCR</h1><span class="pill pill-cyan">Dashboard</span></div>
        <p class="sub" style="margin-bottom:16px">Sign in with an authorized GitHub account to manage LiteCR.</p>
        ${errHtml}
        <a class="btn btn-gh" href="/admin/oauth/login">${GITHUB_ICON_SVG}<span>Sign in with GitHub</span></a>
        <p class="hint" style="margin-top:14px">Sessions stay signed in for 12 hours using a signed HttpOnly cookie.</p>
      </div>
    </div>
  </body></html>`;
}

function renderDashboardPage(payload: {
  state: AdminHubState;
  secrets: SecretStatusItem[];
  aiSecrets: AiSecretStatusItem[];
  authLabel: string;
  authUser: string;
  csrf: string;
}, nonce: string): string {
  const botSlug = payload.state.config.readonly.botSlug || 'litecr';
  const initialJson = safeJsonForScript({
    status: payload.state.status,
    config: payload.state.config,
    secrets: payload.secrets,
    aiSecrets: payload.aiSecrets,
    authLabel: payload.authLabel,
    authUser: payload.authUser,
  });
  const authPill = `<span class="pill pill-ok" id="hdr-auth">@${escapeHtml(payload.authUser)}</span>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LiteCR Settings — ${escapeHtml(botSlug)}</title><style>${ADMIN_CSS}</style></head><body>
  <div class="wrap">
    <header class="topbar">
      <div class="brand">
        <h1>LiteCR</h1>
        <span class="pill pill-cyan" id="hdr-bot">@${escapeHtml(botSlug)}</span>
        ${authPill}
      </div>
      <div class="actions">
        <form class="inline-form" method="POST" action="/admin/logout">
          <input type="hidden" name="csrf" value="${escapeHtml(payload.csrf)}">
          <button class="btn btn-sec btn-sm" type="submit">Sign out</button>
        </form>
      </div>
    </header>

    <nav class="tabs" role="tablist" aria-label="Dashboard sections">
      <button class="tab active" type="button" role="tab" aria-selected="true" data-tab="settings">Settings</button>
      <button class="tab" type="button" role="tab" aria-selected="false" data-tab="activity">Activity <span class="tab-count" id="tab-activity-count">0</span></button>
      <button class="tab" type="button" role="tab" aria-selected="false" data-tab="analytics">Analytics</button>
      <button class="tab" type="button" role="tab" aria-selected="false" data-tab="system">System</button>
    </nav>

    <div id="banner" class="banner" role="status" aria-live="polite"></div>

    <div class="tab-panel active" id="panel-settings" role="tabpanel">
      <form id="settings-form">
        <section class="card">
          <div class="card-head">
            <div>
              <h2>Review Behavior</h2>
              <p class="sub">Control how reviews are posted and which pull requests are reviewed automatically.</p>
            </div>
          </div>

          <div class="field">
            <div class="field-head"><label>Review strictness</label></div>
            <div class="choice-grid" id="check-choices">
              <button class="choice-card" type="button" data-check="off">
                <div class="choice-top"><span class="choice-title">Comments only</span><span class="choice-radio"></span></div>
                <div class="choice-desc">Post inline review comments without creating a GitHub status check.</div>
              </button>
              <button class="choice-card" type="button" data-check="info">
                <div class="choice-top"><span class="choice-title">Neutral check</span><span class="choice-radio"></span></div>
                <div class="choice-desc">Post inline comments alongside a neutral GitHub check.</div>
              </button>
              <button class="choice-card" type="button" data-check="strict">
                <div class="choice-top"><span class="choice-title">Block on issues</span><span class="choice-radio"></span></div>
                <div class="choice-desc">Fail the GitHub check whenever blocking issues are found.</div>
              </button>
              <button class="choice-card" type="button" data-check="full">
                <div class="choice-top"><span class="choice-title">Full review &amp; approval</span><span class="choice-radio"></span></div>
                <div class="choice-desc">Approve clean PRs or request changes on blockers, plus a gating check.</div>
              </button>
            </div>
          </div>

          <div class="field">
            <div class="field-head"><label for="f-authors">Auto-review authors</label></div>
            <input id="f-authors" type="text" placeholder="Everyone (or comma-separated GitHub usernames, e.g. alice, bob)">
            <div class="hint">Leave blank to review pull requests from any author automatically.</div>
          </div>

          <div class="field">
            <div class="toggle-row">
              <div>
                <div class="toggle-title">PR architecture diagrams</div>
                <div class="toggle-desc">Automatically generate and attach visual diagrams for substantial code changes.</div>
              </div>
              <label class="switch" aria-label="Enable PR architecture diagrams">
                <input id="f-diagrams" type="checkbox">
                <span class="switch-slider"></span>
              </label>
            </div>
          </div>

          <div class="field hidden" id="wrap-diagram-branch">
            <div class="field-head"><label for="f-branch">Diagram storage branch</label></div>
            <input id="f-branch" class="mono-input" type="text" placeholder="pr-review-bot-assets">
            <div class="hint">Dedicated orphan branch used to store generated diagram images.</div>
          </div>
        </section>

        <section class="card" id="card-ai-model">
          <div class="card-head">
            <div>
              <h2>AI Model &amp; Credentials</h2>
              <p class="sub">Configure your AI provider, encrypted API credentials, and model once — shared across Cloudflare Worker, Cloud Run, Self-Hosted, and GitHub Actions.</p>
            </div>
          </div>

          <div class="field">
            <div class="field-head"><label for="ai-provider">AI Provider</label></div>
            <select id="ai-provider">
              <option value="anthropic">Anthropic</option>
              <option value="openai">OpenAI</option>
              <option value="google">Google Gemini</option>
              <option value="compatible">OpenAI-Compatible</option>
            </select>
          </div>

          <div id="ai-primary-creds" class="ai-inline-slot"></div>

          <div class="field">
            <div class="field-head">
              <label for="ai-model-select">Primary model</label>
              <span class="pill hidden" id="ai-models-count-pill"></span>
            </div>
            <input id="ai-model-filter" class="hidden" type="text" placeholder="Filter available models…" aria-label="Filter available models" style="margin-bottom:8px">
            <div class="owner-add-row">
              <select id="ai-model-select" class="mono-input" aria-label="Primary model"></select>
              <button class="btn btn-sec btn-sm" type="button" id="btn-fetch-models">Fetch models</button>
            </div>
            <input id="ai-model-custom" class="mono-input hidden" type="text" placeholder="claude-sonnet-5-5" aria-label="Custom primary model ID" style="margin-top:8px">
            <div class="hint" id="ai-models-status">Enter your API key (and endpoint URL if applicable) to automatically load available models.</div>
          </div>

          <datalist id="ai-models-datalist"></datalist>

          <div class="subpanel" id="cfg-review-advanced">
            <div class="subpanel-title">Runner Verification &amp; Review Settings</div>
            <div class="hint" style="margin:0 0 12px">Applied when running on external runners (Cloud Run, Self-Hosted, GitHub Actions) and pushed over authenticated HTTPS / WebSocket. Local runner environment variables override these values when set.</div>
            <div class="row-2 field">
              <div>
                <div class="field-head"><label for="rr-verify">Verification pass</label></div>
                <select id="rr-verify">
                  <option value="blocking">Blocking issues only (recommended)</option>
                  <option value="all">All issues (thorough)</option>
                  <option value="off">Off (faster)</option>
                </select>
              </div>
              <div>
                <div class="field-head"><label for="rr-verify-model">Verifier model (optional)</label></div>
                <input id="rr-verify-model" class="mono-input" type="text" list="ai-models-datalist" placeholder="Same as primary (e.g. openai:gpt-5-mini)">
              </div>
            </div>
            <div class="row-2 field">
              <div>
                <div class="field-head"><label for="rr-diagram">Runner diagrams</label></div>
                <select id="rr-diagram">
                  <option value="off">Off</option>
                  <option value="auto">Auto (substantial PRs)</option>
                  <option value="always">Always</option>
                </select>
              </div>
              <div>
                <div class="field-head"><label for="rr-diagram-model">Diagram model (optional)</label></div>
                <input id="rr-diagram-model" class="mono-input" type="text" list="ai-models-datalist" placeholder="Same as primary (e.g. google:gemini-2.5-flash)">
              </div>
            </div>
            <div class="row-2">
              <div>
                <div class="field-head"><label for="rr-max-steps">Max agentic tool steps</label></div>
                <input id="rr-max-steps" type="number" min="4" max="100" value="40">
              </div>
              <div>
                <div class="hint" style="margin-top:26px">Caps repository exploration tool calls per review round (4–100).</div>
              </div>
            </div>
            <div id="ai-extra-creds" class="ai-inline-slot" style="margin-bottom:0"></div>
          </div>

          <div class="card-footer-row">
            <details id="other-saved-keys" class="other-keys hidden">
              <summary id="other-saved-keys-summary"></summary>
              <div id="other-saved-keys-list" class="other-keys-list"></div>
            </details>
          </div>
        </section>

        <section class="card" id="card-execution">
          <div class="card-head">
            <div>
              <h2>Execution</h2>
              <p class="sub">Choose where pull request reviews run. All modes use the AI model and credentials configured above.</p>
            </div>
          </div>

          <div id="custom-routing-notice" class="notice-box hidden">
            A custom multi-rule routing setup is currently active. Pick one of the standard modes below to replace it, or edit it in Custom routing.
          </div>

          <div class="choice-grid" id="mode-choices">
            <button class="choice-card" type="button" data-mode="worker">
              <div class="choice-top"><span class="choice-title">Cloudflare Worker</span><span class="choice-radio"></span></div>
              <div class="choice-desc">Zero-server. Fast diff-only reviews directly here using your selected AI model.</div>
            </button>
            <button class="choice-card" type="button" data-mode="http">
              <div class="choice-top"><span class="choice-title">Cloud Run / HTTP</span><span class="choice-radio"></span></div>
              <div class="choice-desc">Serverless container with full repo checkout. Works on Google Cloud Run Free Tier.</div>
            </button>
            <button class="choice-card" type="button" data-mode="self-hosted">
              <div class="choice-top"><span class="choice-title">Self-Hosted Runner</span><span class="choice-radio"></span></div>
              <div class="choice-desc">Dispatches reviews to your own connected machine with full repo checkout.</div>
            </button>
            <button class="choice-card" type="button" data-mode="github-actions">
              <div class="choice-top"><span class="choice-title">GitHub Actions</span><span class="choice-radio"></span></div>
              <div class="choice-desc">Runs reviews inside a dedicated GitHub Actions runner repository.</div>
            </button>
            <button class="choice-card" type="button" data-mode="cascade">
              <div class="choice-top"><span class="choice-title">Automatic Fallback</span><span class="choice-radio"></span></div>
              <div class="choice-desc">Prefer your runners first, then fall back automatically if offline or busy.</div>
            </button>
          </div>

          <div class="subpanel hidden" id="mode-panel-worker">
            <div class="subpanel-title">Cloudflare Worker Settings</div>
            <div class="hint" style="margin:0 0 12px">Runs fast diff-only reviews directly inside Cloudflare Workers using the AI model configured above.</div>
            <div class="row-2">
              <div>
                <div class="field-head"><label for="w-concurrency">Max concurrent reviews</label></div>
                <input id="w-concurrency" type="number" min="1" max="16" value="2">
              </div>
              <div>
                <div class="field-head"><label for="w-maxdiff">Max diff size (KB)</label></div>
                <input id="w-maxdiff" type="number" min="10" max="5000" value="300">
              </div>
            </div>
          </div>

          <div class="subpanel hidden" id="mode-panel-http">
            <div class="subpanel-title">Cloud Run / HTTP Runner Setup</div>
            <div class="step-box">
              <div class="step-head" style="flex-wrap:wrap;gap:8px">
                <span style="font-weight:600;font-size:13.5px">Step 1 · One-click deploy to Google Cloud Run</span>
                <div class="actions" style="margin:0;gap:8px">
                  <a class="btn-link" href="https://github.com/litecr/litecr#option-a-cloud-run--serverless-http-runner-recommended-for-private-repos" target="_blank" rel="noopener noreferrer">Setup Guide ↗</a>
                  <a class="btn btn-sm" id="btn-deploy-cloudrun" href="https://deploy.cloud.run/?git_repo=https://github.com/litecr/litecr&amp;dir=deploy/cloudrun" target="_blank" rel="noopener noreferrer">Deploy to Google Cloud Run</a>
                </div>
              </div>
              <div class="hint" style="margin-top:6px">Click once and pick your GCP project &amp; region in Cloud Shell — zero prompts or secrets to enter. Cloud Run pulls the pre-built image, generates a random token, sets a 60-min timeout, and prints one <code>https://…#&lt;token&gt;</code> line to paste below.</div>
              <details style="margin-top:10px">
                <summary class="hint" style="cursor:pointer;user-select:none">Advanced: deploy manually with <code>gcloud</code> CLI instead</summary>
                <div class="hint" style="margin-top:6px">Or run this in Google Cloud Shell if you prefer sharing your Worker's <code>RUNNER_TOKEN</code>:</div>
                <pre class="an-code-block" id="http-gcloud-cmd" style="max-height:130px;margin:8px 0"></pre>
                <div class="actions">
                  <button class="btn btn-sec btn-sm" type="button" id="btn-copy-gcloud">Copy gcloud command</button>
                </div>
              </details>
            </div>
            <div class="step-box">
              <div class="step-head" style="margin-bottom:10px;flex-wrap:wrap;gap:8px">
                <span style="font-weight:600;font-size:13.5px">Step 2 · Paste endpoint &amp; verify</span>
                <span class="pill hidden" id="http-token-pill"></span>
              </div>
              <div class="field">
                <div class="field-head"><label for="http-url">Runner endpoint URL</label></div>
                <div class="owner-add-row">
                  <input id="http-url" class="mono-input" type="text" placeholder="https://litecr-runner-xxxx.a.run.app#<token>">
                  <button class="btn btn-sec btn-sm" type="button" id="btn-verify-http">Verify Endpoint</button>
                </div>
                <div class="hint">Paste the <code>https://…#&lt;token&gt;</code> line printed by Cloud Shell (the token is automatically extracted and stored encrypted), or enter a plain HTTPS URL if the runner shares your Worker's <code>RUNNER_TOKEN</code>.</div>
                <div id="http-verify-result" class="hint hidden" style="margin-top:8px"></div>
              </div>
              <div class="row-2">
                <div>
                  <div class="field-head"><label for="http-concurrency">Max concurrent reviews</label></div>
                  <input id="http-concurrency" type="number" min="1" max="16" value="2">
                </div>
                <div>
                  <div class="field-head"><label for="http-timeout">Task timeout (seconds)</label></div>
                  <input id="http-timeout" type="number" min="30" max="3600" value="900">
                </div>
              </div>
            </div>
          </div>

          <div class="subpanel hidden" id="mode-panel-self-hosted">
            <div class="subpanel-title">Self-Hosted Runner Setup</div>
            <div class="step-box">
              <div class="step-head" style="flex-wrap:wrap;gap:8px">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                  <span style="font-weight:600;font-size:13.5px">Connect your machine (outbound WebSocket — no public port needed)</span>
                  <span class="pill" id="sh-connected-pill">Waiting for runner</span>
                </div>
                <div class="actions" style="margin:0;gap:10px">
                  <a class="btn-link" href="https://github.com/litecr/litecr#option-b-self-hosted-runner" target="_blank" rel="noopener noreferrer">Setup Guide ↗</a>
                  <a class="btn-link" href="https://github.com/litecr/litecr/blob/main/docs/DESIGN.md" target="_blank" rel="noopener noreferrer">Architecture Docs ↗</a>
                </div>
              </div>
              <div class="meta-list" style="margin-top:10px">
                <div class="meta-row">
                  <span class="meta-k">Worker URL (<code>WORKER_URL</code>)</span>
                  <span class="meta-v" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                    <span class="mono" id="sh-worker-url"></span>
                    <button class="btn btn-sec btn-sm" type="button" id="btn-copy-sh-url">Copy URL</button>
                  </span>
                </div>
                <div class="meta-row">
                  <span class="meta-k">WebSocket endpoint</span>
                  <span class="meta-v mono" id="sh-ws-url"></span>
                </div>
              </div>
              <div class="hint" style="margin-top:8px">
                Point your runner at <code>WORKER_URL</code> with your Worker's <code>RUNNER_TOKEN</code> secret (authenticated via <code>Authorization: Bearer &lt;RUNNER_TOKEN&gt;</code>). AI model, encrypted API keys, and review flags configured above are pushed automatically when it connects — any env vars set locally on the runner override <code>/admin</code>.
              </div>
              <div class="step-head" style="margin-top:12px;margin-bottom:6px;flex-wrap:wrap;gap:8px">
                <span style="font-weight:600;font-size:12.5px;color:var(--muted)">Quick-start command</span>
                <div class="seg" id="sh-cmd-toggle">
                  <button type="button" class="seg-btn active" data-sh-tab="docker">Docker</button>
                  <button type="button" class="seg-btn" data-sh-tab="node">Node.js CLI</button>
                </div>
              </div>
              <pre class="an-code-block" id="sh-run-cmd" style="max-height:140px;margin:0 0 8px"></pre>
              <div class="actions">
                <button class="btn btn-sec btn-sm" type="button" id="btn-copy-sh-cmd">Copy command</button>
              </div>
            </div>
            <div class="field" style="margin-top:10px">
              <div class="field-head"><label for="sh-offline">Offline grace period (seconds)</label></div>
              <input id="sh-offline" type="number" min="5" max="3600" value="60">
              <div class="hint">How long to wait for a briefly disconnected runner before treating it as offline.</div>
            </div>
          </div>

          <div class="subpanel hidden" id="mode-panel-github-actions">
            <div class="subpanel-title">GitHub Actions Runner</div>
            <div class="step-box" style="margin-bottom:12px">
              <div class="step-head" style="flex-wrap:wrap;gap:8px">
                <span style="font-weight:600;font-size:13.5px">Runner repository secrets &amp; docs</span>
                <div class="actions" style="margin:0;gap:10px">
                  <a class="btn-link" href="https://github.com/litecr/litecr/blob/main/examples/runner-repo/.github/workflows/review.yml" target="_blank" rel="noopener noreferrer">Workflow Example ↗</a>
                  <a class="btn-link" href="https://github.com/litecr/litecr#option-c-github-actions-runner-one-shot-or-warm-pool" target="_blank" rel="noopener noreferrer">Setup Guide ↗</a>
                </div>
              </div>
              <div class="hint" style="margin-top:6px">
                Add <code>RUNNER_TOKEN</code> (Repository Secret) and <code>WORKER_URL</code> = <code id="gh-worker-url"></code> (Repository Variable) to your runner repository, then grant this GitHub App access to it. AI model &amp; keys configured above are delivered securely at claim time and automatically masked in Actions logs.
              </div>
            </div>
            <div class="field">
              <div class="field-head"><label for="gh-repo">Runner repository</label></div>
              <input id="gh-repo" class="mono-input" type="text" placeholder="owner/pr-review-runner">
              <div class="hint">Repository containing your review runner workflow.</div>
            </div>
            <div class="row-3 field">
              <div>
                <div class="field-head"><label for="gh-workflow">Workflow file</label></div>
                <input id="gh-workflow" class="mono-input" type="text" placeholder="review.yml">
              </div>
              <div>
                <div class="field-head"><label for="gh-ref">Branch</label></div>
                <input id="gh-ref" class="mono-input" type="text" placeholder="main">
              </div>
              <div>
                <div class="field-head"><label for="gh-concurrency">Max concurrent</label></div>
                <input id="gh-concurrency" type="number" min="1" max="16" value="2">
              </div>
            </div>
            <div class="field">
              <div class="toggle-row">
                <div>
                  <div class="toggle-title">Keep warm runner pool</div>
                  <div class="toggle-desc">Keep idle Actions runners ready between reviews for faster startup.</div>
                </div>
                <label class="switch" aria-label="Keep warm runner pool">
                  <input id="gh-pool" type="checkbox">
                  <span class="switch-slider"></span>
                </label>
              </div>
            </div>
            <div class="row-2 hidden" id="gh-pool-fields">
              <div>
                <div class="field-head"><label for="gh-pool-idle">Idle timeout (seconds)</label></div>
                <input id="gh-pool-idle" type="number" min="10" max="3600" value="300">
              </div>
              <div>
                <div class="field-head"><label for="gh-pool-min">Minimum idle runners</label></div>
                <input id="gh-pool-min" type="number" min="0" max="8" value="1">
              </div>
            </div>
          </div>

          <div class="subpanel hidden" id="mode-panel-cascade">
            <div class="subpanel-title">Fallback Order</div>
            <div class="step-box">
              <div class="step-head">
                <label class="step-check"><input id="c-use-sh" type="checkbox"><span>1. Self-Hosted Runner</span></label>
                <span class="pill">Preferred</span>
              </div>
              <div class="step-body hidden" id="c-sh-body">
                <div class="hint" style="margin-bottom:8px">
                  Connect your runner with <code>WORKER_URL=</code><code id="c-sh-worker-url"></code> and <code>RUNNER_TOKEN</code>.
                  <a class="btn-link" href="https://github.com/litecr/litecr#option-b-self-hosted-runner" target="_blank" rel="noopener noreferrer" style="margin-left:6px">Setup Guide ↗</a>
                </div>
                <div class="field-head"><label for="c-sh-offline">Offline grace period (seconds)</label></div>
                <input id="c-sh-offline" type="number" min="5" max="3600" value="60">
              </div>
            </div>
            <div class="step-box">
              <div class="step-head">
                <label class="step-check"><input id="c-use-http" type="checkbox"><span>2. Cloud Run / HTTP</span></label>
                <span class="pill">Serverless</span>
              </div>
              <div class="step-body hidden" id="c-http-body">
                <div class="field">
                  <div class="field-head"><label for="c-http-url">Runner endpoint URL</label></div>
                  <div class="owner-add-row">
                    <input id="c-http-url" class="mono-input" type="text" placeholder="https://litecr-runner-xxxx.a.run.app">
                    <button class="btn btn-sec btn-sm" type="button" id="btn-verify-c-http">Verify</button>
                  </div>
                  <div id="c-http-verify-result" class="hint hidden" style="margin-top:6px"></div>
                </div>
                <div class="field">
                  <div class="field-head"><label for="c-http-concurrency">Max concurrent</label></div>
                  <input id="c-http-concurrency" type="number" min="1" max="16" value="2">
                </div>
              </div>
            </div>
            <div class="step-box">
              <div class="step-head">
                <label class="step-check"><input id="c-use-gh" type="checkbox"><span>3. GitHub Actions</span></label>
                <span class="pill">Secondary</span>
              </div>
              <div class="step-body hidden" id="c-gh-body">
                <div class="row-2 field">
                  <div>
                    <div class="field-head"><label for="c-gh-repo">Runner repository</label></div>
                    <input id="c-gh-repo" class="mono-input" type="text" placeholder="owner/pr-review-runner">
                  </div>
                  <div>
                    <div class="field-head"><label for="c-gh-concurrency">Max concurrent</label></div>
                    <input id="c-gh-concurrency" type="number" min="1" max="16" value="2">
                  </div>
                </div>
                <div class="toggle-row">
                  <div>
                    <div class="toggle-title">Warm runner pool</div>
                    <div class="toggle-desc">Keep runners warm for subsequent pull requests.</div>
                  </div>
                  <label class="switch" aria-label="Enable warm runner pool for fallback">
                    <input id="c-gh-pool" type="checkbox">
                    <span class="switch-slider"></span>
                  </label>
                </div>
              </div>
            </div>
            <div class="step-box">
              <div class="step-head">
                <label class="step-check"><input id="c-use-w" type="checkbox"><span>4. Cloudflare Worker</span></label>
                <span class="pill">Zero-server fallback</span>
              </div>
              <div class="step-body hidden" id="c-w-body">
                <div class="hint" style="margin:0">Uses the AI model and credentials configured above for zero-server diff-only fallback when external runners are unavailable.</div>
              </div>
            </div>
            <div class="field" style="margin-top:12px">
              <div class="field-head"><label for="c-after">Wait before falling back (seconds)</label></div>
              <input id="c-after" type="number" min="10" max="3600" value="180">
            </div>
          </div>

          <div class="subpanel hidden" id="mode-panel-custom">
            <div class="subpanel-title">Custom Routing Rule</div>
            <textarea id="f-provider-raw" spellcheck="false"></textarea>
            <div class="hint" id="custom-routing-hint">Used for advanced rules such as splitting public and private repositories.</div>
          </div>

          <div class="card-footer-row">
            <button class="btn-link" type="button" id="btn-toggle-custom">Advanced custom routing…</button>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h2>Access &amp; Notifications</h2>
              <p class="sub">Control which GitHub accounts can use this bot, who can sign in, and where failure alerts go.</p>
            </div>
          </div>

          <div class="field">
            <div class="field-head">
              <label for="f-owner-add">Allowed GitHub owners &amp; organizations</label>
              <span class="pill" id="owners-mode-pill">App owner only</span>
            </div>
            <div class="chip-box" id="owners-chips"></div>
            <div class="owner-add-row">
              <input id="f-owner-add" type="text" placeholder="Add GitHub user or org (e.g. my-org), or * for all">
              <button class="btn btn-sec btn-sm" type="button" id="btn-owner-add">Add</button>
            </div>
            <div class="hint" id="owners-hint"></div>
          </div>

          <div class="row-2">
            <div class="field">
              <div class="field-head"><label for="f-admin-users">Dashboard admins</label></div>
              <input id="f-admin-users" type="text" placeholder="App owner by default (or alice, bob)">
              <div class="hint" id="admin-users-hint">Comma-separated GitHub usernames allowed to sign in with GitHub.</div>
            </div>
            <div class="field">
              <div class="field-head"><label for="f-webhook">Alert &amp; digest webhook</label></div>
              <input id="f-webhook" class="mono-input" type="text" placeholder="https://hooks.slack.com/... (optional)">
              <div class="hint">Optional HTTPS URL for failure alerts and scheduled weekly analytics digests.</div>
            </div>
          </div>

          <div class="row-2" style="margin-top:12px">
            <div class="field">
              <div class="field-head"><label for="f-weekly-digest">Weekly analytics digest</label></div>
              <select id="f-weekly-digest">
                <option value="off">Off (manual send only)</option>
                <option value="mon-09">Monday 09:00 UTC</option>
                <option value="mon-14">Monday 14:00 UTC</option>
                <option value="wed-09">Wednesday 09:00 UTC</option>
                <option value="fri-16">Friday 16:00 UTC</option>
                <option value="sun-18">Sunday 18:00 UTC</option>
              </select>
              <div class="hint">Automatically posts a 7-day PR quality summary to the webhook above once per week.</div>
            </div>
          </div>
        </section>

        <div class="save-bar">
          <div class="save-left">
            <button class="btn" type="submit" id="btn-save">Save changes</button>
            <span class="pill pill-warn hidden" id="dirty-pill">Unsaved changes</span>
          </div>
          <button class="btn btn-danger btn-sm" type="button" id="btn-reset">Reset to defaults</button>
        </div>
      </form>
    </div>

    <div class="tab-panel" id="panel-activity" role="tabpanel">
      <div class="card-head" style="margin-bottom:14px">
        <div>
          <h2>Live Activity</h2>
          <p class="sub">Connected review runners and recent pull request reviews.</p>
        </div>
        <div class="actions">
          <button class="btn btn-sec btn-sm" type="button" id="btn-refresh">Refresh</button>
          <button class="btn btn-sec btn-sm" type="button" id="btn-reconcile">Scan Open PRs</button>
        </div>
      </div>

      <section class="kpis" id="kpis">
        <div class="kpi"><div class="kpi-label">Runners Online</div><div class="kpi-val" id="kpi-runners">0</div></div>
        <div class="kpi"><div class="kpi-label">Pending</div><div class="kpi-val" id="kpi-pending">0</div></div>
        <div class="kpi"><div class="kpi-label">In Progress</div><div class="kpi-val" id="kpi-assigned">0</div></div>
        <div class="kpi"><div class="kpi-label">Completed</div><div class="kpi-val" id="kpi-done">0</div></div>
        <div class="kpi"><div class="kpi-label">Skipped</div><div class="kpi-val" id="kpi-skipped">0</div></div>
        <div class="kpi"><div class="kpi-label">Failed</div><div class="kpi-val" id="kpi-failed">0</div></div>
      </section>

      <section class="card">
        <div class="card-head">
          <div>
            <h2>Connected Runners</h2>
            <p class="sub">Self-hosted machines and warm Actions workers currently ready to pick up reviews.</p>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Name</th><th>Group</th><th>Capacity</th><th>Status</th><th>Connected Since</th></tr></thead>
            <tbody id="runners-body"></tbody>
          </table>
        </div>
        <div id="booting-wrap" class="hint" style="margin-top:10px"></div>
      </section>

      <section class="card">
        <div class="card-head">
          <div>
            <h2>Recent Reviews</h2>
            <p class="sub">Latest 20 pull request review jobs.</p>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>ID</th><th>Pull Request</th><th>Commit</th><th>Trigger</th><th>Status</th><th>Attempts</th><th>Detail</th><th>Updated</th></tr></thead>
            <tbody id="tasks-body"></tbody>
          </table>
        </div>
      </section>
    </div>

    <div class="tab-panel" id="panel-analytics" role="tabpanel">
      <div class="an-toolbar">
        <div class="an-filters">
          <div class="seg-group" id="an-days-group" role="group" aria-label="Time window">
            <button class="seg-btn" type="button" data-days="7">7d</button>
            <button class="seg-btn active" type="button" data-days="30">30d</button>
            <button class="seg-btn" type="button" data-days="90">90d</button>
            <button class="seg-btn" type="button" data-days="0">All</button>
          </div>
          <select id="an-filter-repo" class="an-select" aria-label="Filter by repository">
            <option value="">All repositories</option>
          </select>
          <select id="an-filter-author" class="an-select" aria-label="Filter by author">
            <option value="">All authors</option>
          </select>
          <select id="an-filter-agent" class="an-select" aria-label="Filter by coding agent">
            <option value="">All agents</option>
          </select>
        </div>
        <div class="actions">
          <button class="btn btn-sec btn-sm" type="button" id="btn-an-backfill">Sync 30d history</button>
          <a class="btn btn-sec btn-sm" id="btn-an-csv" href="/admin/api/analytics.csv?days=30">Export CSV</a>
          <button class="btn btn-sec btn-sm" type="button" id="btn-an-refresh">Refresh</button>
        </div>
      </div>

      <section class="kpis" id="an-kpis">
        <div class="kpi"><div class="kpi-label">Reviewed PRs</div><div class="kpi-val" id="an-kpi-prs">—</div><div class="kpi-sub" id="an-kpi-prs-sub"></div></div>
        <div class="kpi"><div class="kpi-label">Avg Rounds / PR</div><div class="kpi-val" id="an-kpi-rounds">—</div><div class="kpi-sub" id="an-kpi-rounds-sub"></div></div>
        <div class="kpi"><div class="kpi-label">First-Pass Clean</div><div class="kpi-val" id="an-kpi-clean">—</div><div class="kpi-sub" id="an-kpi-clean-sub"></div></div>
        <div class="kpi"><div class="kpi-label">Findings &amp; Fix Rate</div><div class="kpi-val" id="an-kpi-findings">—</div><div class="kpi-sub" id="an-kpi-findings-sub"></div></div>
        <div class="kpi"><div class="kpi-label">Avg Complexity</div><div class="kpi-val" id="an-kpi-complexity">—</div><div class="kpi-sub" id="an-kpi-complexity-sub"></div></div>
        <div class="kpi"><div class="kpi-label">Avg Quality Score</div><div class="kpi-val" id="an-kpi-quality">—</div><div class="kpi-sub" id="an-kpi-quality-sub"></div></div>
        <div class="kpi"><div class="kpi-label">Tokens &amp; Est. Cost</div><div class="kpi-val" id="an-kpi-cost">—</div><div class="kpi-sub" id="an-kpi-cost-sub"></div></div>
        <div class="kpi"><div class="kpi-label">Runner Health</div><div class="kpi-val" id="an-kpi-health">—</div><div class="kpi-sub" id="an-kpi-health-sub"></div></div>
      </section>

      <div class="an-grid-2">
        <section class="card">
          <div class="card-head">
            <div>
              <h2>PR Throughput &amp; First-Pass Trend</h2>
              <p class="sub">Reviewed PRs over time, split by first-round clean vs. needed fixes.</p>
            </div>
          </div>
          <div class="an-svg-wrap" id="an-trend-chart"></div>
          <div class="an-legend">
            <span class="an-legend-item"><span class="an-dot" style="background:var(--ok)"></span>First-pass clean</span>
            <span class="an-legend-item"><span class="an-dot" style="background:var(--warn)"></span>Had blocking findings</span>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h2>Complexity &amp; Quality Grades</h2>
              <p class="sub">Distribution across complexity levels (1–5) and explainable PR quality grades.</p>
            </div>
          </div>
          <div class="an-dist-split">
            <div>
              <div class="an-subhead">Complexity (1–5)</div>
              <div class="bar-list" id="an-complexity-bars"></div>
            </div>
            <div>
              <div class="an-subhead">Quality Grade (A–D)</div>
              <div class="bar-list" id="an-grade-bars"></div>
            </div>
          </div>
        </section>
      </div>

      <div class="an-grid-2">
        <section class="card">
          <div class="card-head">
            <div>
              <h2>Finding Categories</h2>
              <p class="sub">Issue breakdown tagged by AI during live reviews.</p>
            </div>
          </div>
          <div class="bar-list" id="an-category-bars"></div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h2>Breakdown</h2>
              <p class="sub">Compare volume, review rounds, quality score, and model cost.</p>
            </div>
            <div class="seg-group" id="an-group-toggle" role="group" aria-label="Group breakdown by">
              <button class="seg-btn active" type="button" data-group="repo">Repos</button>
              <button class="seg-btn" type="button" data-group="author">Authors</button>
              <button class="seg-btn" type="button" data-group="agent">Agents</button>
              <button class="seg-btn" type="button" data-group="model">Models</button>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead id="an-group-head"><tr><th id="an-group-col">Repository</th><th>PRs</th><th>Avg Rounds</th><th>Clean %</th><th>Avg Cpx</th><th>Score</th></tr></thead>
              <tbody id="an-group-body"></tbody>
            </table>
          </div>
        </section>
      </div>

      <div class="an-grid-2">
        <section class="card">
          <div class="card-head">
            <div>
              <h2>Codebase Hotspots</h2>
              <p class="sub">Files with the most frequent review findings across pull requests.</p>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>File</th><th>PRs</th><th>Findings</th><th>Blocking</th></tr></thead>
              <tbody id="an-hotspots-body"></tbody>
            </table>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h2>Stage Latency &amp; Provider Health</h2>
              <p class="sub">Average time spent per stage and runner/provider reliability.</p>
            </div>
          </div>
          <div id="an-stages-wrap"></div>
          <div class="table-wrap" style="margin-top:12px">
            <table>
              <thead><tr><th>Provider</th><th>Tasks</th><th>Success</th><th>Retries</th><th>429s</th></tr></thead>
              <tbody id="an-health-body"></tbody>
            </table>
          </div>
          <div class="an-err-list" id="an-errors-list"></div>
        </section>
      </div>

      <div class="an-grid-2">
        <section class="card">
          <div class="card-head">
            <div>
              <h2>Review Signal &amp; Verifier Impact</h2>
              <p class="sub">Noise filtered before posting and severity breakdown by finding category.</p>
            </div>
          </div>
          <div class="an-signal-grid" id="an-signal-stats"></div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Category</th><th>Total</th><th>Blocking</th><th>Notes</th><th>Block %</th><th>Avg Score</th></tr></thead>
              <tbody id="an-signal-body"></tbody>
            </table>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h2>Tuning Hints &amp; Merge Risks</h2>
              <p class="sub">Actionable suggestions derived from false-positive rate, verifier filtering, and merge hygiene.</p>
            </div>
          </div>
          <div class="an-hint-list" id="an-hints-list"></div>
          <div id="an-mwb-wrap"></div>
        </section>
      </div>

      <div class="an-grid-cycle">
        <section class="card">
          <div class="card-head">
            <div>
              <h2>Cycle Time Breakdown</h2>
              <p class="sub">PR open &rarr; first review &rarr; rework &amp; fix &rarr; merge (median &amp; p90).</p>
            </div>
          </div>
          <div id="an-cycle-bar"></div>
          <div class="an-cycle-grid" id="an-cycle-stats"></div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h2>PR Size vs. Rework</h2>
              <p class="sub">How diff size correlates with blocking rate, review rounds, and merge time.</p>
            </div>
          </div>
          <div class="table-wrap">
            <table class="an-compact-table">
              <thead><tr><th>Size</th><th>PRs</th><th>Rounds</th><th>Block %</th><th>Findings</th><th>Cycle</th></tr></thead>
              <tbody id="an-size-body"></tbody>
            </table>
          </div>
        </section>
      </div>

      <div class="an-grid-rules">
        <section class="card">
          <div class="card-head">
            <div>
              <h2>Suggested Rules &amp; Checklist</h2>
              <p class="sub">Synthesized from recurring hotspots, categories, verifier signal, and PR size.</p>
            </div>
            <div class="seg" id="an-rule-toggle">
              <button type="button" class="seg-btn active" data-rule-tab="yaml">.github/review-bot.yml</button>
              <button type="button" class="seg-btn" data-rule-tab="agents">AGENTS.md</button>
            </div>
          </div>
          <div class="an-rule-chips" id="an-rule-chips"></div>
          <pre class="an-code-block" id="an-rule-code"></pre>
          <div class="an-card-actions">
            <button class="btn btn-sec btn-sm" type="button" id="btn-an-copy-rule">Copy snippet</button>
            <span class="muted" style="font-size:11.5px" id="an-rule-foot"></span>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <div>
              <h2>Weekly Digest</h2>
              <p class="sub">7-day summary delivered to your alert webhook on schedule or on demand.</p>
            </div>
          </div>
          <div class="an-digest-meta" id="an-digest-meta"></div>
          <pre class="an-digest-preview" id="an-digest-preview">Loading weekly digest preview…</pre>
          <div class="an-card-actions">
            <button class="btn btn-sm" type="button" id="btn-an-send-digest">Send Digest Now</button>
            <button class="btn btn-sec btn-sm" type="button" id="btn-an-copy-digest">Copy text</button>
            <button class="btn btn-sec btn-sm hidden" type="button" id="btn-an-goto-webhook">Configure webhook</button>
          </div>
        </section>
      </div>

      <section class="card">
        <div class="card-head">
          <div>
            <h2>Pull Request Quality Details</h2>
            <p class="sub" id="an-prs-sub">Click any row to inspect transparent quality factors and per-round review history.</p>
          </div>
          <select id="an-sort" class="an-select" aria-label="Sort pull requests">
            <option value="recent">Most recent</option>
            <option value="merged_blocking">Merged w/ blocking first</option>
            <option value="cycle_desc">Longest cycle time</option>
            <option value="quality_asc">Lowest quality first</option>
            <option value="complexity_desc">Highest complexity</option>
            <option value="rounds_desc">Most review rounds</option>
            <option value="findings_desc">Most findings</option>
          </select>
        </div>
        <div class="table-wrap">
          <table class="an-compact-table">
            <thead>
              <tr>
                <th>Pull Request</th>
                <th>Author</th>
                <th>Size &amp; Complexity</th>
                <th>Rounds</th>
                <th>Findings</th>
                <th>Quality</th>
              </tr>
            </thead>
            <tbody id="an-prs-body"></tbody>
          </table>
        </div>
      </section>
    </div>

    <div class="tab-panel" id="panel-system" role="tabpanel">
      <section class="card">
        <div class="card-head">
          <div>
            <h2>Service Readiness</h2>
            <p class="sub">Core credentials managed on the hosting platform. Values are never readable from the browser.</p>
          </div>
        </div>
        <ul class="secret-list" id="secret-list"></ul>
      </section>

      <section class="card">
        <div class="card-head">
          <div>
            <h2>Instance Details</h2>
            <p class="sub">Read-only identity and connection settings for this deployment.</p>
          </div>
        </div>
        <div class="meta-list" id="readonly-meta"></div>
      </section>
    </div>
  </div>

  <script type="application/json" id="initial-state">${initialJson}</script>
  <script nonce="${nonce}">
    (function () {
      var CSRF = ${safeJsonForScript(payload.csrf)};
      var state = JSON.parse(document.getElementById('initial-state').textContent || '{}');
      var selectedCheck = 'info';
      var selectedMode = 'worker';
      var selectedAiProvider = 'anthropic';
      var selectedAiModelId = 'claude-sonnet-5-5';
      var modelExplicitlySet = true;
      var useCustomModelInput = false;
      var CUSTOM_MODEL_VALUE = '__custom__';
      var currentFetchedModels = [];
      var fetchedModelsCache = {};
      var modelFetchSeq = 0;
      var modelFetchTimer = null;
      var originalProviderSpec = null;
      var providerDirty = false;
      var formDirty = false;
      var expandedEndpoints = {};
      var draftAiKeys = {};
      var draftAiUrls = {};
      var renderedAiSignature = '';
      var lastCustomProviders = [];
      var OWNER_LOGIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
      var allowedOwnersWildcard = false;
      var allowedOwnersList = [];
      var allowedOwnersInvalidRaw = '';

      var MODEL_PLACEHOLDERS = {
        anthropic: 'claude-sonnet-5-5',
        openai: 'gpt-5',
        google: 'gemini-2.5-flash',
        compatible: 'deepseek-chat'
      };
      var PROVIDER_SUBTITLES = {
        anthropic: 'Claude models',
        openai: 'GPT & reasoning models',
        google: 'Gemini models',
        compatible: 'OpenRouter, AI Gateway, LiteLLM, vLLM'
      };
      var SECRET_LABELS = {
        GITHUB_APP_PRIVATE_KEY: ['GitHub App Key', 'Signs GitHub API requests as your bot'],
        GITHUB_WEBHOOK_SECRET: ['Webhook Verification', 'Verifies incoming GitHub webhook payloads'],
        RUNNER_TOKEN: ['Runner Authentication', 'Authenticates connected self-hosted runners'],
        GITHUB_OAUTH_CLIENT_SECRET: ['GitHub Sign-In', 'Authenticates dashboard admins via GitHub OAuth']
      };

      function showBanner(msg, isError) {
        var el = document.getElementById('banner');
        el.textContent = msg;
        el.className = 'banner show ' + (isError ? 'banner-err' : 'banner-ok');
      }

      function setDirty(flag) {
        formDirty = Boolean(flag);
        document.getElementById('dirty-pill').classList.toggle('hidden', !formDirty);
        var bar = document.querySelector('.save-bar');
        if (bar) bar.classList.toggle('dirty', formDirty);
      }

      function clearChildren(el) {
        while (el.firstChild) el.removeChild(el.firstChild);
      }

      function td(text, cls) {
        var cell = document.createElement('td');
        if (cls) cell.className = cls;
        cell.textContent = text;
        return cell;
      }

      function pill(text, kind) {
        var s = document.createElement('span');
        s.className = 'pill' + (kind ? ' pill-' + kind : '');
        s.textContent = text;
        return s;
      }

      function fmtTime(ms) {
        if (!ms) return '—';
        try { return new Date(ms).toLocaleString(); } catch (_) { return String(ms); }
      }

      function splitModel(spec) {
        var s = String(spec || '').trim();
        if (!s) return { provider: 'anthropic', id: 'claude-sonnet-5-5' };
        var i = s.indexOf(':');
        if (i > 0) {
          var p = s.slice(0, i).toLowerCase();
          if (MODEL_PLACEHOLDERS[p]) return { provider: p, id: s.slice(i + 1).trim() };
        }
        return { provider: 'anthropic', id: s };
      }

      function joinModel(provider, id) {
        var p = MODEL_PLACEHOLDERS[provider] ? provider : 'anthropic';
        var m = String(id || '').trim() || MODEL_PLACEHOLDERS[p];
        return p + ':' + m;
      }

      function isDefaultModelName(val) {
        var v = String(val || '').trim();
        if (!v) return true;
        return Object.keys(MODEL_PLACEHOLDERS).some(function (k) { return MODEL_PLACEHOLDERS[k] === v; });
      }

      function getPrimaryModelId() {
        var sel = document.getElementById('ai-model-select');
        var custom = document.getElementById('ai-model-custom');
        if (useCustomModelInput || !sel || !sel.value || sel.value === CUSTOM_MODEL_VALUE) {
          return String((custom && custom.value) || selectedAiModelId || '').trim() || (MODEL_PLACEHOLDERS[selectedAiProvider] || '');
        }
        return String(sel.value || '').trim() || (MODEL_PLACEHOLDERS[selectedAiProvider] || '');
      }

      function getAiProviderItem(provider) {
        var items = state.aiSecrets || [];
        for (var i = 0; i < items.length; i++) {
          if (items[i].provider === provider) return items[i];
        }
        return null;
      }

      function getEffectiveAiUrl(provider) {
        if (draftAiUrls[provider] !== undefined) return String(draftAiUrls[provider] || '').trim();
        var item = getAiProviderItem(provider);
        var eff = (state.config && state.config.effective) || {};
        return item ? String(eff[item.baseUrlKey] || '').trim() : '';
      }

      function setModelsStatus(text, colorVar) {
        var el = document.getElementById('ai-models-status');
        if (!el) return;
        el.textContent = text;
        el.style.color = colorVar || '';
      }

      function renderModelsDatalist(provider, models) {
        var dl = document.getElementById('ai-models-datalist');
        if (!dl) return;
        clearChildren(dl);
        for (var i = 0; i < models.length; i++) {
          var opt = document.createElement('option');
          opt.value = provider + ':' + models[i].id;
          dl.appendChild(opt);
        }
      }

      function renderModelPicker() {
        var sel = document.getElementById('ai-model-select');
        var custom = document.getElementById('ai-model-custom');
        var filterEl = document.getElementById('ai-model-filter');
        var countPill = document.getElementById('ai-models-count-pill');
        if (!sel || !custom) return;

        var provider = selectedAiProvider;
        custom.placeholder = MODEL_PLACEHOLDERS[provider] || 'model-id';
        var allModels = currentFetchedModels || [];
        renderModelsDatalist(provider, allModels);

        if (countPill) {
          if (allModels.length > 0) {
            countPill.textContent = String(allModels.length) + (allModels.length === 1 ? ' model' : ' models');
            countPill.className = 'pill pill-ok';
          } else {
            countPill.className = 'pill hidden';
          }
        }

        var showFilter = allModels.length > 15;
        if (filterEl) {
          filterEl.classList.toggle('hidden', !showFilter);
          if (!showFilter) filterEl.value = '';
        }
        var q = (showFilter && filterEl) ? String(filterEl.value || '').trim().toLowerCase() : '';
        var filtered = q
          ? allModels.filter(function (m) {
              return m.id.toLowerCase().indexOf(q) !== -1 || (m.label && m.label.toLowerCase().indexOf(q) !== -1);
            })
          : allModels;

        var curId = String(selectedAiModelId || '').trim();
        var inAll = allModels.some(function (m) { return m.id === curId; });
        var inFiltered = filtered.some(function (m) { return m.id === curId; });

        clearChildren(sel);
        var addOpt = function (val, text) {
          var opt = document.createElement('option');
          opt.value = val;
          opt.textContent = text;
          sel.appendChild(opt);
        };

        if (allModels.length > 0) {
          if (curId && !inFiltered && !useCustomModelInput) {
            addOpt(curId, curId + (inAll ? ' (selected)' : ' (current)'));
          }
          for (var i = 0; i < filtered.length; i++) {
            var m = filtered[i];
            var text = (m.label && m.label !== m.id) ? (m.id + ' — ' + m.label) : m.id;
            addOpt(m.id, text);
          }
          addOpt(CUSTOM_MODEL_VALUE, 'Custom model ID…');
          if (useCustomModelInput) {
            sel.value = CUSTOM_MODEL_VALUE;
            custom.value = curId;
            custom.classList.remove('hidden');
          } else if (curId) {
            sel.value = curId;
            custom.value = curId;
            custom.classList.add('hidden');
          } else {
            selectedAiModelId = filtered[0] ? filtered[0].id : allModels[0].id;
            sel.value = selectedAiModelId;
            custom.value = selectedAiModelId;
            custom.classList.add('hidden');
          }
        } else {
          if (curId && !useCustomModelInput) {
            addOpt(curId, curId + ' (current)');
          }
          addOpt(CUSTOM_MODEL_VALUE, 'Custom model ID…');
          sel.value = CUSTOM_MODEL_VALUE;
          custom.value = curId;
          custom.classList.remove('hidden');
        }
      }

      function canAutoFetchModels(provider) {
        var item = getAiProviderItem(provider);
        var draftKey = String(draftAiKeys[provider] || '').trim();
        var hasSavedKey = Boolean(item && item.configured && !item.overrideUnreadable);
        if (!draftKey && !hasSavedKey) return false;
        var url = getEffectiveAiUrl(provider);
        if (provider === 'compatible') {
          return /^https:\\/\\/[^\\/\\s]+/i.test(url);
        }
        if (draftAiUrls[provider] !== undefined && url) {
          if (!/^https:\\/\\/[^\\/\\s]+/i.test(url)) return false;
          if (!draftKey && !(item && item.hasOverride)) return false;
        }
        return true;
      }

      function modelCacheKey(provider) {
        var draftKey = String(draftAiKeys[provider] || '').trim();
        var url = getEffectiveAiUrl(provider);
        return provider + '|' + url + '|' + (draftKey ? ('d:' + draftKey.length + ':' + draftKey.slice(-4)) : 'saved');
      }

      function cancelScheduledModelFetch() {
        if (modelFetchTimer && typeof clearTimeout === 'function') {
          clearTimeout(modelFetchTimer);
        }
        modelFetchTimer = null;
      }

      function scheduleAutoFetchModels(provider) {
        cancelScheduledModelFetch();
        if (provider !== selectedAiProvider) return;
        if (!canAutoFetchModels(provider)) {
          if (provider === 'compatible') {
            setModelsStatus('Enter your API key and HTTPS endpoint URL to automatically load available models.');
          } else {
            setModelsStatus('Enter your API key to automatically load available models, or type a custom model ID.');
          }
          return;
        }
        if (typeof setTimeout === 'function') {
          modelFetchTimer = setTimeout(function () {
            modelFetchTimer = null;
            fetchAvailableModels({ silent: true });
          }, 600);
        }
      }

      async function fetchAvailableModels(opts) {
        opts = opts || {};
        cancelScheduledModelFetch();
        var provider = selectedAiProvider;
        var btn = document.getElementById('btn-fetch-models');
        var cacheKey = modelCacheKey(provider);

        if (!opts.force && fetchedModelsCache[cacheKey]) {
          currentFetchedModels = fetchedModelsCache[cacheKey];
          if (currentFetchedModels.length > 0 && !modelExplicitlySet && !currentFetchedModels.some(function (m) { return m.id === selectedAiModelId; })) {
            selectedAiModelId = currentFetchedModels[0].id;
          }
          useCustomModelInput = false;
          renderModelPicker();
          setModelsStatus(
            currentFetchedModels.length
              ? ('✓ ' + currentFetchedModels.length + ' available models loaded.')
              : 'Endpoint returned no models — enter a custom model ID below.',
            currentFetchedModels.length ? 'var(--ok)' : ''
          );
          return;
        }

        if (opts.silent && !canAutoFetchModels(provider)) {
          currentFetchedModels = [];
          renderModelPicker();
          setModelsStatus(
            provider === 'compatible'
              ? 'Enter your API key and HTTPS endpoint URL to automatically load available models.'
              : 'Enter your API key to automatically load available models, or type a custom model ID.'
          );
          return;
        }

        var draftKey = String(draftAiKeys[provider] || '').trim();
        var hasDraftUrl = draftAiUrls[provider] !== undefined;
        var draftUrl = hasDraftUrl ? String(draftAiUrls[provider] || '').trim() : undefined;

        var seq = ++modelFetchSeq;
        if (btn) {
          btn.disabled = true;
          btn.textContent = 'Loading…';
        }
        setModelsStatus('Fetching available models from ' + provider + ' endpoint…');

        try {
          var payload = { provider: provider };
          if (draftKey) payload.apiKey = draftKey;
          if (hasDraftUrl) payload.baseUrl = draftUrl;
          var data = await apiPost('/admin/api/models', payload);
          if (seq !== modelFetchSeq || provider !== selectedAiProvider) return;
          var models = Array.isArray(data.models) ? data.models : [];
          fetchedModelsCache[cacheKey] = models;
          currentFetchedModels = models;
          if (models.length > 0 && !modelExplicitlySet && !models.some(function (m) { return m.id === selectedAiModelId; })) {
            selectedAiModelId = models[0].id;
          }
          useCustomModelInput = false;
          renderModelPicker();
          if (models.length > 0) {
            var suffix = data.truncated ? ' (showing first ' + models.length + ')' : '';
            setModelsStatus('✓ Loaded ' + models.length + (models.length === 1 ? ' model' : ' models') + suffix + '.', 'var(--ok)');
          } else {
            setModelsStatus('Endpoint returned 0 models — enter a custom model ID below.');
          }
        } catch (err) {
          if (seq !== modelFetchSeq || provider !== selectedAiProvider) return;
          currentFetchedModels = [];
          renderModelPicker();
          setModelsStatus('✗ ' + err.message + ' — you can still enter a custom model ID.', 'var(--danger)');
        } finally {
          if (btn && seq === modelFetchSeq) {
            btn.disabled = false;
            btn.textContent = 'Fetch models';
          }
        }
      }

      function collectWorkerProviders(node, out) {
        if (!node || typeof node !== 'object' || Array.isArray(node)) return;
        if (node.type === 'worker' && node.model) {
          var p = splitModel(node.model).provider;
          if (MODEL_PLACEHOLDERS[p] && out.indexOf(p) === -1) out.push(p);
          return;
        }
        if (Array.isArray(node.providers)) {
          for (var i = 0; i < node.providers.length; i++) {
            collectWorkerProviders(node.providers[i], out);
          }
        }
      }

      function extractLegacyWorkerModel(raw) {
        var obj;
        try { obj = JSON.parse(raw || '{}'); } catch (_) { return ''; }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
        if (obj.type === 'worker' && typeof obj.model === 'string' && obj.model.trim()) return obj.model.trim();
        if (obj.type === 'cascade' && Array.isArray(obj.providers)) {
          for (var i = 0; i < obj.providers.length; i++) {
            var c = obj.providers[i];
            if (c && typeof c === 'object' && c.type === 'worker' && typeof c.model === 'string' && c.model.trim()) {
              return c.model.trim();
            }
          }
        }
        return '';
      }

      function getExtraAiProviders() {
        var out = [];
        var primary = selectedAiProvider;
        var add = function (p) {
          if (MODEL_PLACEHOLDERS[p] && p !== primary && out.indexOf(p) === -1) out.push(p);
        };
        var verEl = document.getElementById('rr-verify');
        var ver = (verEl && verEl.value) || 'blocking';
        var vmEl = document.getElementById('rr-verify-model');
        var vm = String((vmEl && vmEl.value) || '').trim();
        if (ver !== 'off' && vm) add(splitModel(vm).provider);

        var diaEl = document.getElementById('rr-diagram');
        var dia = (diaEl && diaEl.value) || 'off';
        var dmEl = document.getElementById('rr-diagram-model');
        var dm = String((dmEl && dmEl.value) || '').trim();
        if (dia !== 'off' && dm) add(splitModel(dm).provider);

        if (selectedMode === 'custom') {
          var raw = document.getElementById('f-provider-raw').value;
          try {
            var parsed = JSON.parse(raw || '{}');
            var found = [];
            collectWorkerProviders(parsed, found);
            lastCustomProviders = found;
          } catch (_) {}
          for (var i = 0; i < lastCustomProviders.length; i++) {
            add(lastCustomProviders[i]);
          }
        }
        return out;
      }

      function cloneObj(o) {
        return (o && typeof o === 'object' && !Array.isArray(o)) ? JSON.parse(JSON.stringify(o)) : {};
      }

      function parseProviderToForm(raw) {
        var obj;
        try { obj = JSON.parse(raw || '{"type":"worker"}'); } catch (_) { return { mode: 'custom', raw: String(raw || '') }; }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.visibility) {
          return { mode: 'custom', raw: JSON.stringify(obj, null, 2) };
        }
        if (obj.type === 'worker') {
          return {
            mode: 'worker',
            base: cloneObj(obj),
            maxConcurrency: obj.maxConcurrency || 2,
            maxDiffKB: obj.maxDiffKB || 300
          };
        }
        if (obj.type === 'http') {
          return {
            mode: 'http',
            base: cloneObj(obj),
            url: obj.url || '',
            maxConcurrency: obj.maxConcurrency || 2,
            timeoutSec: obj.timeoutSec || 900
          };
        }
        if (obj.type === 'self-hosted') {
          return { mode: 'self-hosted', base: cloneObj(obj), offlineAfter: obj.offlineAfter || 60 };
        }
        if (obj.type === 'github-actions') {
          var poolObj = obj.pool && typeof obj.pool === 'object' && !Array.isArray(obj.pool) ? obj.pool : {};
          return {
            mode: 'github-actions',
            base: cloneObj(obj),
            repo: obj.repo || '',
            workflow: obj.workflow || 'review.yml',
            ref: obj.ref || 'main',
            maxConcurrency: obj.maxConcurrency || 2,
            poolEnabled: Boolean(obj.pool),
            poolIdle: poolObj.idleTimeoutSec || 300,
            poolMinIdle: poolObj.minIdle !== undefined ? poolObj.minIdle : 1
          };
        }
        if (obj.type === 'cascade' && Array.isArray(obj.providers) && obj.providers.length > 0) {
          var order = { 'self-hosted': 1, http: 2, 'github-actions': 3, worker: 4 };
          var lastOrd = 0;
          var sh = null; var ht = null; var gh = null; var wk = null;
          for (var i = 0; i < obj.providers.length; i++) {
            var child = obj.providers[i];
            if (!child || typeof child !== 'object' || Array.isArray(child) || child.visibility || !order[child.type] || order[child.type] <= lastOrd) {
              return { mode: 'custom', raw: JSON.stringify(obj, null, 2) };
            }
            lastOrd = order[child.type];
            if (child.type === 'self-hosted') sh = child;
            if (child.type === 'http') ht = child;
            if (child.type === 'github-actions') gh = child;
            if (child.type === 'worker') wk = child;
          }
          return {
            mode: 'cascade',
            base: cloneObj(obj),
            after: obj.after || 180,
            useSh: Boolean(sh),
            shOffline: (sh && sh.offlineAfter) || 60,
            useHttp: Boolean(ht),
            httpUrl: (ht && ht.url) || '',
            httpConcurrency: (ht && ht.maxConcurrency) || 2,
            useGh: Boolean(gh),
            ghRepo: (gh && gh.repo) || '',
            ghConcurrency: (gh && gh.maxConcurrency) || 2,
            ghPool: Boolean(gh && gh.pool),
            useW: Boolean(wk)
          };
        }
        return { mode: 'custom', raw: JSON.stringify(obj, null, 2) };
      }

      function buildProviderFromForm(clearWorkerModel) {
        if (selectedMode === 'custom') {
          var raw = document.getElementById('f-provider-raw').value.trim();
          var parsed;
          try { parsed = JSON.parse(raw); } catch (err) { throw new Error('Custom routing rule is not valid JSON: ' + err.message); }
          return JSON.stringify(parsed);
        }
        if (selectedMode === 'worker') {
          var wConc = Math.max(1, parseInt(document.getElementById('w-concurrency').value, 10) || 2);
          var wDiff = Math.max(10, parseInt(document.getElementById('w-maxdiff').value, 10) || 300);
          var wSpec = (originalProviderSpec && originalProviderSpec.type === 'worker') ? cloneObj(originalProviderSpec) : {};
          wSpec.type = 'worker';
          if (clearWorkerModel) delete wSpec.model;
          wSpec.maxConcurrency = wConc;
          wSpec.maxDiffKB = wDiff;
          return JSON.stringify(wSpec);
        }
        if (selectedMode === 'http') {
          var hUrl = document.getElementById('http-url').value.trim();
          if (!hUrl) throw new Error('Please enter your Cloud Run / HTTP runner endpoint URL (e.g. https://litecr-runner-xxxx.a.run.app).');
          var hSpec = (originalProviderSpec && originalProviderSpec.type === 'http') ? cloneObj(originalProviderSpec) : {};
          hSpec.type = 'http';
          hSpec.url = hUrl;
          hSpec.maxConcurrency = Math.max(1, parseInt(document.getElementById('http-concurrency').value, 10) || 2);
          hSpec.timeoutSec = Math.max(30, parseInt(document.getElementById('http-timeout').value, 10) || 900);
          return JSON.stringify(hSpec);
        }
        if (selectedMode === 'self-hosted') {
          var off = Math.max(5, parseInt(document.getElementById('sh-offline').value, 10) || 60);
          var shSpec = (originalProviderSpec && originalProviderSpec.type === 'self-hosted') ? cloneObj(originalProviderSpec) : {};
          shSpec.type = 'self-hosted';
          shSpec.offlineAfter = off;
          return JSON.stringify(shSpec);
        }
        if (selectedMode === 'github-actions') {
          var repo = document.getElementById('gh-repo').value.trim();
          if (!repo) throw new Error('Please enter a GitHub Actions runner repository (e.g. owner/pr-review-runner).');
          var spec = (originalProviderSpec && originalProviderSpec.type === 'github-actions') ? cloneObj(originalProviderSpec) : {};
          spec.type = 'github-actions';
          spec.repo = repo;
          spec.workflow = document.getElementById('gh-workflow').value.trim() || 'review.yml';
          spec.ref = document.getElementById('gh-ref').value.trim() || 'main';
          spec.maxConcurrency = Math.max(1, parseInt(document.getElementById('gh-concurrency').value, 10) || 2);
          if (document.getElementById('gh-pool').checked) {
            var poolSpec = (spec.pool && typeof spec.pool === 'object' && !Array.isArray(spec.pool)) ? cloneObj(spec.pool) : {};
            poolSpec.idleTimeoutSec = Math.max(10, parseInt(document.getElementById('gh-pool-idle').value, 10) || 300);
            poolSpec.minIdle = Math.max(0, parseInt(document.getElementById('gh-pool-min').value, 10) || 0);
            spec.pool = poolSpec;
          } else {
            delete spec.pool;
          }
          return JSON.stringify(spec);
        }
        if (selectedMode === 'cascade') {
          var cSpec = (originalProviderSpec && originalProviderSpec.type === 'cascade') ? cloneObj(originalProviderSpec) : {};
          var origChildren = Array.isArray(cSpec.providers) ? cSpec.providers : [];
          var origSh = null; var origHt = null; var origGa = null; var origWk = null;
          for (var j = 0; j < origChildren.length; j++) {
            var oc = origChildren[j];
            if (!oc || typeof oc !== 'object' || Array.isArray(oc)) continue;
            if (oc.type === 'self-hosted' && !origSh) origSh = oc;
            if (oc.type === 'http' && !origHt) origHt = oc;
            if (oc.type === 'github-actions' && !origGa) origGa = oc;
            if (oc.type === 'worker' && !origWk) origWk = oc;
          }
          var list = [];
          if (document.getElementById('c-use-sh').checked) {
            var cShSpec = origSh ? cloneObj(origSh) : {};
            cShSpec.type = 'self-hosted';
            cShSpec.offlineAfter = Math.max(5, parseInt(document.getElementById('c-sh-offline').value, 10) || 60);
            list.push(cShSpec);
          }
          if (document.getElementById('c-use-http').checked) {
            var cHttpUrl = document.getElementById('c-http-url').value.trim();
            if (!cHttpUrl) throw new Error('Please enter a Cloud Run / HTTP runner endpoint URL for the fallback chain.');
            var cHtSpec = origHt ? cloneObj(origHt) : {};
            cHtSpec.type = 'http';
            cHtSpec.url = cHttpUrl;
            cHtSpec.maxConcurrency = Math.max(1, parseInt(document.getElementById('c-http-concurrency').value, 10) || 2);
            list.push(cHtSpec);
          }
          if (document.getElementById('c-use-gh').checked) {
            var cRepo = document.getElementById('c-gh-repo').value.trim();
            if (!cRepo) throw new Error('Please enter a GitHub Actions runner repository for the fallback chain.');
            var ghSpec = origGa ? cloneObj(origGa) : {};
            ghSpec.type = 'github-actions';
            ghSpec.repo = cRepo;
            ghSpec.maxConcurrency = Math.max(1, parseInt(document.getElementById('c-gh-concurrency').value, 10) || 2);
            if (document.getElementById('c-gh-pool').checked) {
              if (!ghSpec.pool || typeof ghSpec.pool !== 'object' || Array.isArray(ghSpec.pool)) {
                ghSpec.pool = true;
              }
            } else {
              delete ghSpec.pool;
            }
            list.push(ghSpec);
          }
          if (document.getElementById('c-use-w').checked) {
            var cWkSpec = origWk ? cloneObj(origWk) : {};
            cWkSpec.type = 'worker';
            if (clearWorkerModel) delete cWkSpec.model;
            list.push(cWkSpec);
          }
          if (!list.length) throw new Error('Select at least one runner in Automatic Fallback.');
          cSpec.type = 'cascade';
          cSpec.after = Math.max(10, parseInt(document.getElementById('c-after').value, 10) || 180);
          cSpec.providers = list;
          return JSON.stringify(cSpec);
        }
        return '{"type":"worker"}';
      }

      function selectCheck(val) {
        selectedCheck = val || 'info';
        document.querySelectorAll('#check-choices .choice-card').forEach(function (card) {
          card.classList.toggle('selected', card.getAttribute('data-check') === selectedCheck);
        });
      }

      function selectMode(mode) {
        selectedMode = mode;
        document.querySelectorAll('#mode-choices .choice-card').forEach(function (card) {
          card.classList.toggle('selected', card.getAttribute('data-mode') === mode);
        });
        ['worker', 'http', 'self-hosted', 'github-actions', 'cascade', 'custom'].forEach(function (m) {
          document.getElementById('mode-panel-' + m).classList.toggle('hidden', m !== mode);
        });
        document.getElementById('custom-routing-notice').classList.toggle('hidden', mode !== 'custom');
        document.getElementById('btn-toggle-custom').textContent = mode === 'custom'
          ? 'Switch back to standard mode'
          : 'Advanced custom routing…';
      }

      function syncConditionalPanels() {
        document.getElementById('wrap-diagram-branch').classList.toggle('hidden', !document.getElementById('f-diagrams').checked);
        document.getElementById('gh-pool-fields').classList.toggle('hidden', !document.getElementById('gh-pool').checked);
        document.getElementById('c-sh-body').classList.toggle('hidden', !document.getElementById('c-use-sh').checked);
        document.getElementById('c-http-body').classList.toggle('hidden', !document.getElementById('c-use-http').checked);
        document.getElementById('c-gh-body').classList.toggle('hidden', !document.getElementById('c-use-gh').checked);
        document.getElementById('c-w-body').classList.toggle('hidden', !document.getElementById('c-use-w').checked);
        syncAiProviders();
      }

      function renderStatus() {
        var st = state.status || { counts: {}, runners: [], booting: [], recent: [] };
        var counts = st.counts || {};
        var runnersLen = (st.runners || []).length;
        document.getElementById('kpi-runners').textContent = String(runnersLen);
        document.getElementById('kpi-pending').textContent = String(counts.pending || 0);
        document.getElementById('kpi-assigned').textContent = String(counts.assigned || 0);
        document.getElementById('kpi-done').textContent = String(counts.done || 0);
        document.getElementById('kpi-skipped').textContent = String(counts.skipped || 0);
        document.getElementById('kpi-failed').textContent = String(counts.failed || 0);
        var activeNum = (counts.pending || 0) + (counts.assigned || 0);
        document.getElementById('tab-activity-count').textContent = activeNum > 0
          ? String(activeNum) + ' active'
          : String(runnersLen) + (runnersLen === 1 ? ' runner' : ' runners');

        var shPill = document.getElementById('sh-connected-pill');
        if (shPill) {
          var onlineRunners = (st.runners || []).filter(function (r) { return !r.draining; });
          if (onlineRunners.length > 0) {
            var names = onlineRunners.map(function (r) { return r.name || String(r.id || '').slice(0, 8); }).slice(0, 3).join(', ');
            shPill.className = 'pill pill-ok';
            shPill.textContent = String(onlineRunners.length) + ' online' + (names ? ': ' + names : '');
          } else if (runnersLen > 0) {
            shPill.className = 'pill pill-warn';
            shPill.textContent = String(runnersLen) + ' draining';
          } else {
            shPill.className = 'pill';
            shPill.textContent = 'Waiting for runner';
          }
        }

        var rb = document.getElementById('runners-body');
        clearChildren(rb);
        if (!st.runners || !st.runners.length) {
          var trEmpty = document.createElement('tr');
          var tdEmpty = document.createElement('td');
          tdEmpty.colSpan = 5;
          tdEmpty.className = 'empty';
          tdEmpty.textContent = 'No runners currently connected.';
          trEmpty.appendChild(tdEmpty);
          rb.appendChild(trEmpty);
        } else {
          st.runners.forEach(function (r) {
            var tr = document.createElement('tr');
            tr.appendChild(td(r.name || r.id, 'mono'));
            tr.appendChild(td(r.group || 'default', 'mono'));
            tr.appendChild(td(String(r.capacity)));
            var tdState = document.createElement('td');
            tdState.appendChild(pill(r.draining ? 'Draining' : 'Online', r.draining ? 'warn' : 'ok'));
            tr.appendChild(tdState);
            tr.appendChild(td(fmtTime(r.since)));
            rb.appendChild(tr);
          });
        }

        var bw = document.getElementById('booting-wrap');
        if (st.booting && st.booting.length) {
          bw.textContent = 'Starting warm-pool workers: ' + st.booting.map(function (b) {
            return b.provider + ' (' + b.id.slice(0, 8) + ', started ' + fmtTime(b.started_at) + ')';
          }).join('; ');
        } else {
          bw.textContent = '';
        }

        var tb = document.getElementById('tasks-body');
        clearChildren(tb);
        if (!st.recent || !st.recent.length) {
          var trNo = document.createElement('tr');
          var tdNo = document.createElement('td');
          tdNo.colSpan = 8;
          tdNo.className = 'empty';
          tdNo.textContent = 'No pull request reviews recorded yet.';
          trNo.appendChild(tdNo);
          tb.appendChild(trNo);
        } else {
          st.recent.forEach(function (t) {
            var tr = document.createElement('tr');
            tr.appendChild(td('#' + t.id, 'mono'));
            tr.appendChild(td(t.repo + '#' + t.pr, 'mono'));
            tr.appendChild(td(t.head_sha ? t.head_sha.slice(0, 7) : '—', 'mono'));
            tr.appendChild(td(t.trigger));
            var tdSt = document.createElement('td');
            var kind = t.state === 'done' ? 'ok' : t.state === 'failed' ? 'err' : (t.state === 'pending' || t.state === 'assigned') ? 'warn' : '';
            tdSt.appendChild(pill(t.state, kind));
            tr.appendChild(tdSt);
            tr.appendChild(td(String(t.attempts)));
            tr.appendChild(td(t.detail || '—', 'detail-cell'));
            tr.appendChild(td(fmtTime(t.updated_at)));
            tb.appendChild(tr);
          });
        }
      }

      function renderSystem() {
        var ul = document.getElementById('secret-list');
        clearChildren(ul);
        (state.secrets || []).forEach(function (s) {
          var li = document.createElement('li');
          li.className = 'secret-item';
          var pair = SECRET_LABELS[s.name] || [s.name, s.note];
          var left = document.createElement('div');
          var n = document.createElement('div');
          n.className = 'secret-name';
          n.textContent = pair[0];
          var note = document.createElement('div');
          note.className = 'secret-note';
          note.textContent = pair[1];
          left.appendChild(n);
          left.appendChild(note);

          var right = document.createElement('span');
          right.className = 'pill ' + (s.configured ? 'pill-ok' : '');
          var dot = document.createElement('span');
          dot.className = 'dot' + (s.configured ? ' dot-ok' : '');
          right.appendChild(dot);
          right.appendChild(document.createTextNode(s.configured ? 'Ready' : 'Not configured'));
          li.appendChild(left);
          li.appendChild(right);
          ul.appendChild(li);
        });

        var meta = document.getElementById('readonly-meta');
        clearChildren(meta);
        var ro = (state.config && state.config.readonly) || {};
        [
          ['Bot Account', ro.botSlug ? '@' + ro.botSlug : 'Not set'],
          ['App Owner', ro.appOwner ? '@' + ro.appOwner : 'Not detected'],
          ['GitHub App ID', ro.appId || 'Not set'],
          ['GitHub OAuth Client ID', ro.oauthClientId || 'Not configured'],
          ['GitHub API', ro.githubApi || 'https://api.github.com']
        ].forEach(function (pair) {
          var row = document.createElement('div');
          row.className = 'meta-row';
          var k = document.createElement('span');
          k.className = 'meta-key';
          k.textContent = pair[0];
          var v = document.createElement('span');
          v.className = 'meta-val';
          v.textContent = pair[1];
          row.appendChild(k);
          row.appendChild(v);
          meta.appendChild(row);
        });
      }

      function buildAiCard(item, eff) {
        var card = document.createElement('div');
        card.className = 'ai-card';
        card.setAttribute('data-ai-provider', item.provider);

        var head = document.createElement('div');
        head.className = 'ai-head';
        var left = document.createElement('div');
        var name = document.createElement('div');
        name.className = 'ai-name';
        name.textContent = item.label + ' API Key';
        var sub = document.createElement('div');
        sub.className = 'ai-sub';
        sub.textContent = PROVIDER_SUBTITLES[item.provider] || item.note;
        left.appendChild(name);
        left.appendChild(sub);

        var statusText = 'Not configured';
        var statusKind = '';
        var dotCls = 'dot';
        if (item.overrideUnreadable) {
          statusText = 'Needs re-entry';
          statusKind = 'err';
          dotCls = 'dot dot-err';
        } else if (item.configured) {
          statusText = 'Configured';
          statusKind = 'ok';
          dotCls = 'dot dot-ok';
        }
        var badge = document.createElement('span');
        badge.className = 'pill' + (statusKind ? ' pill-' + statusKind : '');
        var d = document.createElement('span');
        d.className = dotCls;
        badge.appendChild(d);
        badge.appendChild(document.createTextNode(statusText));
        head.appendChild(left);
        head.appendChild(badge);
        card.appendChild(head);

        var keyRow = document.createElement('div');
        keyRow.className = 'ai-input-row';
        var keyInput = document.createElement('input');
        keyInput.type = 'password';
        keyInput.className = 'mono-input';
        keyInput.id = 'ai-key-' + item.provider;
        keyInput.setAttribute('data-ai-key', item.keyName);
        keyInput.setAttribute('aria-label', item.label + ' API key');
        keyInput.autocomplete = 'new-password';
        keyInput.spellcheck = false;
        keyInput.placeholder = item.configured ? '•••••••• (enter new key to replace)' : 'Paste ' + item.label + ' API key…';
        if (draftAiKeys[item.provider]) keyInput.value = draftAiKeys[item.provider];
        keyInput.addEventListener('input', function () {
          draftAiKeys[item.provider] = keyInput.value;
          setDirty(true);
          if (item.provider === selectedAiProvider) scheduleAutoFetchModels(item.provider);
        });
        keyRow.appendChild(keyInput);

        if (item.hasOverride) {
          var clearBtn = document.createElement('button');
          clearBtn.type = 'button';
          clearBtn.className = 'btn btn-danger btn-sm';
          clearBtn.setAttribute('data-clear-key', item.keyName);
          clearBtn.textContent = 'Remove';
          clearBtn.addEventListener('click', function () { removeSavedAiKey(item, clearBtn); });
          keyRow.appendChild(clearBtn);
        }
        card.appendChild(keyRow);

        if (item.overrideUnreadable) {
          var warn = document.createElement('div');
          warn.className = 'ai-warn';
          warn.textContent = 'Previously saved key could not be unlocked after a server secret rotation. Enter a new key or click Remove.';
          card.appendChild(warn);
        }

        var curUrl = draftAiUrls[item.provider] !== undefined
          ? draftAiUrls[item.provider]
          : String(eff[item.baseUrlKey] || '').trim();
        var showEndpoint = item.provider === 'compatible' || Boolean(curUrl) || Boolean(expandedEndpoints[item.provider]);

        var epWrap = document.createElement('div');
        epWrap.className = 'ai-endpoint-wrap' + (showEndpoint ? '' : ' hidden');
        var epLabel = document.createElement('label');
        epLabel.setAttribute('for', 'ai-url-' + item.provider);
        epLabel.textContent = item.provider === 'compatible' ? 'API endpoint URL' : 'Custom API endpoint (optional)';
        var epInput = document.createElement('input');
        epInput.type = 'text';
        epInput.className = 'mono-input';
        epInput.id = 'ai-url-' + item.provider;
        epInput.setAttribute('data-ai-url', item.baseUrlKey);
        epInput.placeholder = item.provider === 'compatible'
          ? 'https://ai-gateway.vercel.sh/v1'
          : (item.baseUrlPlaceholder || 'https://…').replace(/\s*\(optional\)$/i, '');
        epInput.value = curUrl;
        epInput.addEventListener('input', function () {
          draftAiUrls[item.provider] = epInput.value;
          setDirty(true);
          if (item.provider === selectedAiProvider) scheduleAutoFetchModels(item.provider);
        });
        epWrap.appendChild(epLabel);
        epWrap.appendChild(epInput);
        card.appendChild(epWrap);

        var foot = document.createElement('div');
        foot.className = 'ai-foot';
        var note = document.createElement('span');
        note.className = 'hint';
        note.style.marginTop = '0';
        note.textContent = showEndpoint
          ? 'Encrypted at rest. Using a custom endpoint requires saving an API key here.'
          : 'Encrypted at rest and never shown again. Leave blank to keep unchanged.';
        foot.appendChild(note);

        if (!showEndpoint) {
          var toggleEp = document.createElement('button');
          toggleEp.type = 'button';
          toggleEp.className = 'btn-link';
          toggleEp.textContent = '+ Custom endpoint';
          toggleEp.addEventListener('click', function () {
            expandedEndpoints[item.provider] = true;
            epWrap.classList.remove('hidden');
            toggleEp.classList.add('hidden');
            note.textContent = 'Encrypted at rest. Using a custom endpoint requires saving an API key here.';
            epInput.focus();
          });
          foot.appendChild(toggleEp);
        }
        card.appendChild(foot);
        return card;
      }

      async function removeSavedAiKey(item, btn) {
        btn.disabled = true;
        try {
          var keysPatch = {};
          keysPatch[item.keyName] = null;
          var data = await apiPost('/admin/api/ai-secrets', { keys: keysPatch });
          if (data.config) state.config = data.config;
          if (data.aiSecrets) state.aiSecrets = data.aiSecrets;
          delete expandedEndpoints[item.provider];
          delete draftAiKeys[item.provider];
          delete draftAiUrls[item.provider];
          fetchedModelsCache = {};
          renderAiProviders();
          if (item.provider === selectedAiProvider) {
            currentFetchedModels = [];
            renderModelPicker();
            if (canAutoFetchModels(selectedAiProvider)) {
              fetchAvailableModels({ silent: true });
            } else {
              setModelsStatus('API key removed. Enter a key to load available models.');
            }
          }
          showBanner('Removed saved API key for ' + item.label + '.', false);
        } catch (err) {
          showBanner(err.message, true);
        } finally {
          btn.disabled = false;
        }
      }

      function renderAiProviders() {
        var primarySlot = document.getElementById('ai-primary-creds');
        var extraSlot = document.getElementById('ai-extra-creds');
        if (primarySlot) clearChildren(primarySlot);
        if (extraSlot) clearChildren(extraSlot);

        var cfg = state.config || {};
        var eff = cfg.effective || {};
        var items = state.aiSecrets || [];
        var byProvider = {};
        items.forEach(function (it) { byProvider[it.provider] = it; });

        var extraProviders = getExtraAiProviders();
        renderedAiSignature = selectedAiProvider + '|' + extraProviders.join(',');
        var allRendered = [];
        if (primarySlot && byProvider[selectedAiProvider]) {
          primarySlot.appendChild(buildAiCard(byProvider[selectedAiProvider], eff));
          allRendered.push(selectedAiProvider);
        }
        if (extraSlot) {
          extraProviders.forEach(function (p) {
            if (allRendered.indexOf(p) === -1 && byProvider[p]) {
              extraSlot.appendChild(buildAiCard(byProvider[p], eff));
              allRendered.push(p);
            }
          });
        }

        // Only surface a quiet collapsible list for saved keys belonging to other (non-active) providers
        var otherWrap = document.getElementById('other-saved-keys');
        var otherSummary = document.getElementById('other-saved-keys-summary');
        var otherList = document.getElementById('other-saved-keys-list');
        if (otherWrap && otherSummary && otherList) {
          var others = items.filter(function (it) {
            return allRendered.indexOf(it.provider) === -1 && (it.hasOverride || it.overrideUnreadable);
          });
          clearChildren(otherList);
          if (!others.length) {
            otherWrap.classList.add('hidden');
          } else {
            otherWrap.classList.remove('hidden');
            clearChildren(otherSummary);
            var names = others.map(function (it) { return it.label; }).join(', ');
            otherSummary.appendChild(document.createTextNode(
              String(others.length) + ' other saved API ' + (others.length === 1 ? 'key' : 'keys') + ' (' + names + ')'
            ));
            if (others.some(function (it) { return it.overrideUnreadable; })) {
              otherSummary.appendChild(pill('Needs re-entry', 'err'));
            }
            others.forEach(function (it) {
              var row = document.createElement('div');
              row.className = 'other-key-row';
              var info = document.createElement('div');
              info.className = 'other-key-info';
              info.appendChild(document.createTextNode(it.label));
              info.appendChild(pill(it.overrideUnreadable ? 'Needs re-entry' : 'Saved', it.overrideUnreadable ? 'err' : 'ok'));
              var rm = document.createElement('button');
              rm.type = 'button';
              rm.className = 'btn btn-danger btn-sm';
              rm.setAttribute('data-clear-key', it.keyName);
              rm.textContent = 'Remove';
              rm.addEventListener('click', function () { removeSavedAiKey(it, rm); });
              row.appendChild(info);
              row.appendChild(rm);
              otherList.appendChild(row);
            });
          }
        }
      }

      function syncAiProviders() {
        var sig = selectedAiProvider + '|' + getExtraAiProviders().join(',');
        if (sig !== renderedAiSignature) renderAiProviders();
      }

      var shCmdTab = 'docker';

      function getWorkerOrigin() {
        var origin = '';
        try {
          origin = (window && window.location && window.location.origin) || '';
          if (!origin && window && window.location && window.location.href) {
            origin = new URL(window.location.href).origin;
          }
        } catch (_) {}
        return origin || 'https://your-worker.workers.dev';
      }

      function getWorkerWsEndpoint(origin) {
        return String(origin || '').replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:').replace(/\\/+$/, '') + '/connect';
      }

      function renderSelfHostedCommand() {
        var pre = document.getElementById('sh-run-cmd');
        if (!pre) return;
        var wUrl = getWorkerOrigin();
        if (shCmdTab === 'node') {
          pre.textContent =
            'WORKER_URL=' + wUrl + ' \\\\\\n' +
            'RUNNER_TOKEN=<your-runner-token> \\\\\\n' +
            'RUNNER_NAME=$(hostname) \\\\\\n' +
            'node cli.ts runner';
        } else {
          pre.textContent =
            'docker run -d --name litecr-runner --restart unless-stopped \\\\\\n' +
            '  -e WORKER_URL=' + wUrl + ' \\\\\\n' +
            '  -e RUNNER_TOKEN=<your-runner-token> \\\\\\n' +
            '  -e RUNNER_NAME=$(hostname) \\\\\\n' +
            '  ghcr.io/litecr/litecr:latest';
        }
      }

      function renderRunnerSetupCommands() {
        var wUrl = getWorkerOrigin();
        var pre = document.getElementById('http-gcloud-cmd');
        if (pre) {
          pre.textContent =
            'gcloud run deploy litecr-runner \\\\\\n' +
            '  --image ghcr.io/litecr/litecr:latest \\\\\\n' +
            '  --region us-central1 --allow-unauthenticated \\\\\\n' +
            '  --cpu 1 --memory 1Gi --timeout 3600 --concurrency 1 --max-instances 3 \\\\\\n' +
            '  --set-env-vars "WORKER_URL=' + wUrl + ',RUNNER_TOKEN=<your-runner-token>"';
        }
        var shUrl = document.getElementById('sh-worker-url');
        if (shUrl) shUrl.textContent = wUrl;
        var shWs = document.getElementById('sh-ws-url');
        if (shWs) shWs.textContent = getWorkerWsEndpoint(wUrl);
        var ghUrl = document.getElementById('gh-worker-url');
        if (ghUrl) ghUrl.textContent = wUrl;
        var cShUrl = document.getElementById('c-sh-worker-url');
        if (cShUrl) cShUrl.textContent = wUrl;
        renderSelfHostedCommand();
      }

      function applyProviderForm(raw, fallbackToWorker) {
        var pf = parseProviderToForm(raw);
        originalProviderSpec = pf.base || null;
        document.getElementById('f-provider-raw').value = pf.raw || raw;
        document.getElementById('w-concurrency').value = String(pf.mode === 'worker' ? pf.maxConcurrency : 2);
        document.getElementById('w-maxdiff').value = String(pf.mode === 'worker' ? pf.maxDiffKB : 300);

        document.getElementById('http-url').value = pf.mode === 'http' ? pf.url : '';
        document.getElementById('http-concurrency').value = String(pf.mode === 'http' ? pf.maxConcurrency : 2);
        document.getElementById('http-timeout').value = String(pf.mode === 'http' ? pf.timeoutSec : 900);
        if (typeof updateHttpTokenBadge === 'function') updateHttpTokenBadge();

        document.getElementById('sh-offline').value = String(pf.mode === 'self-hosted' ? pf.offlineAfter : 60);

        document.getElementById('gh-repo').value = pf.mode === 'github-actions' ? pf.repo : '';
        document.getElementById('gh-workflow').value = pf.mode === 'github-actions' ? pf.workflow : 'review.yml';
        document.getElementById('gh-ref').value = pf.mode === 'github-actions' ? pf.ref : 'main';
        document.getElementById('gh-concurrency').value = String(pf.mode === 'github-actions' ? pf.maxConcurrency : 2);
        document.getElementById('gh-pool').checked = pf.mode === 'github-actions' ? pf.poolEnabled : true;
        document.getElementById('gh-pool-idle').value = String(pf.mode === 'github-actions' ? pf.poolIdle : 300);
        document.getElementById('gh-pool-min').value = String(pf.mode === 'github-actions' ? pf.poolMinIdle : 1);

        document.getElementById('c-after').value = String(pf.mode === 'cascade' ? pf.after : 180);
        document.getElementById('c-use-sh').checked = pf.mode === 'cascade' ? pf.useSh : true;
        document.getElementById('c-sh-offline').value = String(pf.mode === 'cascade' ? pf.shOffline : 60);
        document.getElementById('c-use-http').checked = pf.mode === 'cascade' ? pf.useHttp : false;
        document.getElementById('c-http-url').value = pf.mode === 'cascade' ? pf.httpUrl : '';
        document.getElementById('c-http-concurrency').value = String(pf.mode === 'cascade' ? pf.httpConcurrency : 2);
        document.getElementById('c-use-gh').checked = pf.mode === 'cascade' ? pf.useGh : false;
        document.getElementById('c-gh-repo').value = pf.mode === 'cascade' ? pf.ghRepo : '';
        document.getElementById('c-gh-concurrency').value = String(pf.mode === 'cascade' ? pf.ghConcurrency : 2);
        document.getElementById('c-gh-pool').checked = pf.mode === 'cascade' ? pf.ghPool : true;
        document.getElementById('c-use-w').checked = pf.mode === 'cascade' ? pf.useW : true;
        selectMode(fallbackToWorker && pf.mode === 'custom' ? 'worker' : pf.mode);
      }

      function getAppOwner() {
        var ro = (state.config && state.config.readonly) || {};
        return String(ro.appOwner || '').trim().toLowerCase();
      }

      function loadAllowedOwners(raw) {
        var s = String(raw || '').trim();
        allowedOwnersWildcard = false;
        allowedOwnersList = [];
        allowedOwnersInvalidRaw = '';
        if (!s) {
          renderAllowedOwners();
          return;
        }
        var items = s.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
        if (items.length === 1 && items[0] === '*') {
          allowedOwnersWildcard = true;
          renderAllowedOwners();
          return;
        }
        if (!items.length || items.indexOf('*') !== -1) {
          allowedOwnersInvalidRaw = s;
          renderAllowedOwners();
          return;
        }
        var seen = {};
        for (var i = 0; i < items.length; i++) {
          var lower = items[i].toLowerCase();
          if (!OWNER_LOGIN_RE.test(lower)) {
            allowedOwnersList = [];
            allowedOwnersInvalidRaw = s;
            renderAllowedOwners();
            return;
          }
          if (!seen[lower]) {
            seen[lower] = true;
            allowedOwnersList.push(lower);
          }
        }
        renderAllowedOwners();
      }

      function serializeAllowedOwners() {
        if (allowedOwnersInvalidRaw) return allowedOwnersInvalidRaw;
        if (allowedOwnersWildcard) return '*';
        return allowedOwnersList.join(', ');
      }

      function makeOwnerChip(label, cls, tagText, onRemove) {
        var el = document.createElement('span');
        el.className = 'chip' + (cls ? ' ' + cls : '');
        el.appendChild(document.createTextNode(label));
        if (tagText) {
          var tag = document.createElement('span');
          tag.className = 'chip-tag';
          tag.textContent = tagText;
          el.appendChild(tag);
        }
        if (onRemove) {
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'chip-rm';
          btn.setAttribute('aria-label', 'Remove ' + label);
          btn.textContent = '×';
          btn.addEventListener('click', onRemove);
          el.appendChild(btn);
        }
        return el;
      }

      function renderAllowedOwners() {
        var box = document.getElementById('owners-chips');
        var modePill = document.getElementById('owners-mode-pill');
        var hint = document.getElementById('owners-hint');
        if (!box || !modePill || !hint) return;
        clearChildren(box);
        var appOwner = getAppOwner();

        if (allowedOwnersInvalidRaw) {
          modePill.className = 'pill pill-err';
          modePill.textContent = 'Invalid config (blocked)';
          box.appendChild(makeOwnerChip('Blocked: ' + allowedOwnersInvalidRaw, 'chip-err', 'invalid', function () {
            allowedOwnersInvalidRaw = '';
            renderAllowedOwners();
            setDirty(true);
          }));
          hint.textContent = 'The server environment has an invalid owner allowlist, so all reviews are currently blocked. Remove it or add valid GitHub users/orgs and save.';
          return;
        }

        if (allowedOwnersWildcard) {
          modePill.className = 'pill pill-warn';
          modePill.textContent = 'All accounts (*)';
          box.appendChild(makeOwnerChip('All GitHub accounts (*)', 'chip-warn', null, function () {
            allowedOwnersWildcard = false;
            allowedOwnersList = [];
            renderAllowedOwners();
            setDirty(true);
          }));
          hint.textContent = 'Any GitHub user or organization that installs this App can trigger reviews. Remove * to restrict access.';
          return;
        }

        if (!allowedOwnersList.length) {
          modePill.className = 'pill pill-ok';
          modePill.textContent = 'App owner only';
          if (appOwner) {
            box.appendChild(makeOwnerChip('@' + appOwner, 'chip-default', 'App owner · default', null));
            hint.textContent = 'By default, only repositories owned by @' + appOwner + ' are reviewed. Add organizations or other GitHub accounts below, or enter * to allow any installation.';
          } else {
            box.appendChild(makeOwnerChip('GitHub App owner', 'chip-default', 'default', null));
            hint.textContent = 'By default, only repositories owned by the GitHub App owner are reviewed. Add organizations or accounts below, or enter * to allow any installation.';
          }
          return;
        }

        modePill.className = 'pill pill-cyan';
        modePill.textContent = String(allowedOwnersList.length) + ' allowed';
        allowedOwnersList.forEach(function (owner) {
          var isOwner = appOwner && owner === appOwner;
          box.appendChild(makeOwnerChip('@' + owner, '', isOwner ? 'App owner' : null, function () {
            allowedOwnersList = allowedOwnersList.filter(function (x) { return x !== owner; });
            renderAllowedOwners();
            setDirty(true);
          }));
        });
        hint.textContent = 'Only repositories owned by the accounts above can trigger reviews. Remove all chips to return to the App owner default.';
      }

      function commitOwnerInput() {
        var input = document.getElementById('f-owner-add');
        if (!input) return true;
        var raw = String(input.value || '').trim();
        if (!raw) return true;

        var parts = raw.split(/[\\s,]+/).map(function (s) {
          return s.trim().replace(/^@+/, '');
        }).filter(Boolean);
        if (!parts.length) {
          input.value = '';
          return true;
        }

        if (parts.indexOf('*') !== -1) {
          if (parts.length > 1) {
            showBanner('Enter "*" by itself to allow all GitHub accounts, or list specific users/organizations.', true);
            return false;
          }
          allowedOwnersInvalidRaw = '';
          allowedOwnersWildcard = true;
          allowedOwnersList = [];
          input.value = '';
          renderAllowedOwners();
          setDirty(true);
          return true;
        }

        var next = allowedOwnersWildcard || allowedOwnersInvalidRaw ? [] : allowedOwnersList.slice();
        var wasDefault = !allowedOwnersWildcard && !allowedOwnersInvalidRaw && next.length === 0;
        var appOwner = getAppOwner();
        if (wasDefault && appOwner) {
          next.push(appOwner);
        }

        for (var i = 0; i < parts.length; i++) {
          var lower = parts[i].toLowerCase();
          if (!OWNER_LOGIN_RE.test(lower)) {
            showBanner('Invalid GitHub user or organization: "' + parts[i] + '"', true);
            return false;
          }
          if (next.indexOf(lower) === -1) next.push(lower);
        }

        if (next.length > 100) {
          showBanner('Allowed owners supports at most 100 accounts.', true);
          return false;
        }

        if (wasDefault && !appOwner) {
          var ok = confirm(
            'GitHub App owner has not been detected yet. Switching to an explicit list (' +
            next.join(', ') +
            ') will block repositories owned by the App owner unless you include that account too. Continue?'
          );
          if (!ok) {
            showBanner('App owner not detected yet — include your own GitHub username in the list or reload once GitHub is reachable.', true);
            return false;
          }
        }

        allowedOwnersInvalidRaw = '';
        allowedOwnersWildcard = false;
        allowedOwnersList = next;
        input.value = '';
        renderAllowedOwners();
        setDirty(true);
        return true;
      }

      function renderConfigForm() {
        var cfg = state.config || {};
        var eff = cfg.effective || {};
        selectCheck(eff.CHECK || 'info');
        document.getElementById('f-authors').value = eff.REVIEW_AUTHORS || '';
        document.getElementById('f-diagrams').checked = (eff.DIAGRAMS || 'off') === 'on';
        document.getElementById('f-branch').value = eff.DIAGRAM_BRANCH || 'pr-review-bot-assets';
        document.getElementById('f-admin-users').value = eff.ADMIN_USERS || '';
        var adminUsersInput = document.getElementById('f-admin-users');
        var adminUsersHint = document.getElementById('admin-users-hint');
        var ro = cfg.readonly || {};
        if (adminUsersInput && adminUsersHint) {
          if (ro.appOwner && ro.appOwnerType === 'User') {
            adminUsersInput.placeholder = '@' + ro.appOwner + ' (App owner default)';
            adminUsersHint.textContent = 'Leave blank to allow only the App owner (@' + ro.appOwner + '). Or enter comma-separated GitHub usernames.';
          } else if (ro.appOwnerType === 'Organization') {
            adminUsersInput.placeholder = 'alice, bob (required for org App)';
            adminUsersHint.textContent = 'Organization-owned Apps require explicit personal GitHub usernames allowed to sign in.';
          } else {
            adminUsersInput.placeholder = 'App owner by default (or alice, bob)';
            adminUsersHint.textContent = 'Comma-separated GitHub usernames allowed to sign in with GitHub (blank defaults to a personal App owner).';
          }
        }
        document.getElementById('f-webhook').value = eff.NOTIFY_WEBHOOK || '';
        var wdEl = document.getElementById('f-weekly-digest');
        if (wdEl) {
          var wdVal = String(eff.WEEKLY_DIGEST || 'off').toLowerCase();
          if (wdEl.options && typeof wdEl.options.length === 'number') {
            var hasWdOpt = false;
            for (var wi = 0; wi < wdEl.options.length; wi++) {
              if (wdEl.options[wi].value === wdVal) { hasWdOpt = true; break; }
            }
            if (!hasWdOpt && wdVal && typeof wdEl.appendChild === 'function') {
              var cOpt = document.createElement('option');
              cOpt.value = wdVal;
              cOpt.textContent = formatDigestSchedule(wdVal);
              wdEl.appendChild(cOpt);
            }
          }
          wdEl.value = wdVal;
        }
        var ownerAddEl = document.getElementById('f-owner-add');
        if (ownerAddEl) ownerAddEl.value = '';
        loadAllowedOwners(eff.ALLOWED_OWNERS || '');

        var effectiveModelStr = String(eff.REVIEW_MODEL || '').trim() || extractLegacyWorkerModel(eff.PROVIDER) || 'anthropic:claude-sonnet-5-5';
        var pm = splitModel(effectiveModelStr);
        selectedAiProvider = pm.provider;
        selectedAiModelId = pm.id;
        modelExplicitlySet = true;
        useCustomModelInput = false;
        var aiProvEl = document.getElementById('ai-provider');
        if (aiProvEl) aiProvEl.value = selectedAiProvider;

        var rrVer = document.getElementById('rr-verify');
        if (rrVer) rrVer.value = eff.REVIEW_VERIFY || 'blocking';
        var rrVerMod = document.getElementById('rr-verify-model');
        if (rrVerMod) rrVerMod.value = eff.REVIEW_VERIFY_MODEL || '';
        var rrDia = document.getElementById('rr-diagram');
        if (rrDia) rrDia.value = eff.REVIEW_DIAGRAM || 'off';
        var rrDiaMod = document.getElementById('rr-diagram-model');
        if (rrDiaMod) rrDiaMod.value = eff.REVIEW_DIAGRAM_MODEL || '';
        var rrSteps = document.getElementById('rr-max-steps');
        if (rrSteps) rrSteps.value = String(eff.REVIEW_MAX_STEPS || '40');
        renderRunnerSetupCommands();

        applyProviderForm(eff.PROVIDER || '{"type":"worker"}', false);
        syncConditionalPanels();
        renderAiProviders();
        currentFetchedModels = fetchedModelsCache[modelCacheKey(selectedAiProvider)] || [];
        renderModelPicker();
        if (canAutoFetchModels(selectedAiProvider)) {
          fetchAvailableModels({ silent: true });
        } else {
          setModelsStatus(
            selectedAiProvider === 'compatible'
              ? 'Enter your API key and HTTPS endpoint URL to automatically load available models.'
              : 'Enter your API key to automatically load available models, or type a custom model ID.'
          );
        }
        providerDirty = false;
        setDirty(false);
      }

      // Tab navigation
      var analyticsState = {
        days: 30,
        repo: '',
        author: '',
        agent: '',
        groupBy: 'repo',
        sortBy: 'recent',
        ruleTab: 'yaml',
        loaded: false,
        loading: false,
        data: null,
        digestData: null,
        expanded: {}
      };

      document.querySelectorAll('.tab').forEach(function (tab) {
        tab.addEventListener('click', function () {
          var target = tab.getAttribute('data-tab');
          document.querySelectorAll('.tab').forEach(function (t) {
            var isAct = t.getAttribute('data-tab') === target;
            t.classList.toggle('active', isAct);
            t.setAttribute('aria-selected', isAct ? 'true' : 'false');
          });
          document.querySelectorAll('.tab-panel').forEach(function (p) {
            p.classList.toggle('active', p.id === 'panel-' + target);
          });
          if (target === 'analytics' && !analyticsState.loaded && !analyticsState.loading) {
            loadAnalytics(false);
          }
        });
      });

      var COMPLEXITY_NAMES = { 1: '1 Trivial', 2: '2 Small', 3: '3 Moderate', 4: '4 Complex', 5: '5 High-Risk' };

      function safeHttpsUrl(u) {
        var s = String(u || '').trim();
        return /^https:\/\//i.test(s) ? s : '';
      }

      function fmtPct(v) {
        if (v === null || v === undefined || isNaN(v)) return '—';
        return Math.round(Number(v) * 100) + '%';
      }

      function fmtDuration(ms) {
        var n = Number(ms) || 0;
        if (!n) return '—';
        if (n < 60000) return Math.round(n / 1000) + 's';
        return (n / 60000).toFixed(1) + 'm';
      }

      function fmtTokens(n) {
        var v = Number(n) || 0;
        if (!v) return '0';
        if (v >= 1000000) return (v / 1000000).toFixed(1) + 'M';
        if (v >= 1000) return (v / 1000).toFixed(1) + 'k';
        return String(v);
      }

      function fmtUsd(v) {
        if (v === null || v === undefined || isNaN(v)) return '—';
        var n = Number(v);
        if (n === 0) return '$0.00';
        if (n < 0.01) return '$' + n.toFixed(4);
        if (n < 1) return '$' + n.toFixed(3);
        return '$' + n.toFixed(2);
      }

      function analyticsQueryString() {
        var params = new URLSearchParams();
        params.set('days', String(analyticsState.days));
        if (analyticsState.repo) params.set('repo', analyticsState.repo);
        if (analyticsState.author) params.set('author', analyticsState.author);
        if (analyticsState.agent) params.set('agent', analyticsState.agent);
        return params.toString();
      }

      function updateAnalyticsCsvLink() {
        var a = document.getElementById('btn-an-csv');
        if (a) a.setAttribute('href', '/admin/api/analytics.csv?' + analyticsQueryString());
      }

      function renderBarList(containerId, items, emptyText) {
        var el = document.getElementById(containerId);
        if (!el) return;
        clearChildren(el);
        if (!items.length) {
          var em = document.createElement('div');
          em.className = 'empty';
          em.textContent = emptyText;
          el.appendChild(em);
          return;
        }
        var max = 1;
        for (var i = 0; i < items.length; i++) if (items[i].count > max) max = items[i].count;
        for (var j = 0; j < items.length; j++) {
          var it = items[j];
          var row = document.createElement('div');
          row.className = 'bar-row';
          var lbl = document.createElement('div');
          lbl.className = 'bar-label';
          lbl.textContent = it.label;
          lbl.title = it.label;
          var track = document.createElement('div');
          track.className = 'bar-track';
          var fill = document.createElement('div');
          fill.className = 'bar-fill' + (it.cls ? ' ' + it.cls : '');
          fill.style.width = (it.count > 0 ? Math.max(4, Math.round((it.count / max) * 100)) : 0) + '%';
          track.appendChild(fill);
          var val = document.createElement('div');
          val.className = 'bar-val';
          val.textContent = it.valueText !== undefined ? it.valueText : String(it.count);
          row.appendChild(lbl);
          row.appendChild(track);
          row.appendChild(val);
          el.appendChild(row);
        }
      }

      function renderTrendSvg(trend) {
        var wrap = document.getElementById('an-trend-chart');
        if (!wrap) return;
        clearChildren(wrap);
        if (!trend || !trend.length) {
          var box = document.createElement('div');
          box.className = 'an-empty-box';
          box.textContent = 'No reviewed pull requests in this window yet.';
          wrap.appendChild(box);
          return;
        }
        var svgNS = 'http://www.w3.org/2000/svg';
        var W = 520;
        var H = 175;
        var padL = 28;
        var padR = 10;
        var padT = 14;
        var padB = 26;
        var chartW = W - padL - padR;
        var chartH = H - padT - padB;

        var maxVal = 1;
        for (var i = 0; i < trend.length; i++) {
          if (trend[i].prs > maxVal) maxVal = trend[i].prs;
        }

        var svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
        svg.setAttribute('class', 'an-svg');
        svg.setAttribute('role', 'img');
        svg.setAttribute('aria-label', 'Reviewed pull requests trend chart');

        // Horizontal grid lines (0, mid, max)
        var ticks = [0, Math.ceil(maxVal / 2), maxVal];
        for (var t = 0; t < ticks.length; t++) {
          var tv = ticks[t];
          var y = padT + chartH - (tv / maxVal) * chartH;
          var line = document.createElementNS(svgNS, 'line');
          line.setAttribute('x1', String(padL));
          line.setAttribute('x2', String(W - padR));
          line.setAttribute('y1', String(y));
          line.setAttribute('y2', String(y));
          line.setAttribute('stroke', 'var(--border)');
          line.setAttribute('stroke-dasharray', t === 0 ? '' : '3,3');
          svg.appendChild(line);

          var lbl = document.createElementNS(svgNS, 'text');
          lbl.setAttribute('x', String(padL - 5));
          lbl.setAttribute('y', String(y + 4));
          lbl.setAttribute('text-anchor', 'end');
          lbl.setAttribute('fill', 'var(--muted)');
          lbl.setAttribute('font-size', '10');
          lbl.textContent = String(tv);
          svg.appendChild(lbl);
        }

        var n = trend.length;
        var step = chartW / Math.max(1, n);
        var barW = Math.max(4, Math.min(24, step * 0.65));
        var labelEvery = Math.max(1, Math.ceil(n / 6));

        for (var b = 0; b < n; b++) {
          var pt = trend[b];
          var cx = padL + b * step + (step - barW) / 2;
          var cleanN = Math.max(0, pt.firstPassClean || 0);
          var blockN = Math.max(0, (pt.prs || 0) - cleanN);
          var cleanH = (cleanN / maxVal) * chartH;
          var blockH = (blockN / maxVal) * chartH;

          var g = document.createElementNS(svgNS, 'g');
          var title = document.createElementNS(svgNS, 'title');
          title.textContent = pt.bucket + ': ' + pt.prs + ' PR(s) (' + cleanN + ' first-pass clean, ' + blockN + ' with blockers, ' + pt.rounds + ' round(s))';
          g.appendChild(title);

          if (cleanH > 0) {
            var rClean = document.createElementNS(svgNS, 'rect');
            rClean.setAttribute('x', String(cx));
            rClean.setAttribute('y', String(padT + chartH - cleanH));
            rClean.setAttribute('width', String(barW));
            rClean.setAttribute('height', String(cleanH));
            rClean.setAttribute('rx', '2');
            rClean.setAttribute('fill', 'var(--ok)');
            g.appendChild(rClean);
          }
          if (blockH > 0) {
            var rBlk = document.createElementNS(svgNS, 'rect');
            rBlk.setAttribute('x', String(cx));
            rBlk.setAttribute('y', String(padT + chartH - cleanH - blockH));
            rBlk.setAttribute('width', String(barW));
            rBlk.setAttribute('height', String(blockH));
            rBlk.setAttribute('rx', '2');
            rBlk.setAttribute('fill', 'var(--warn)');
            g.appendChild(rBlk);
          }
          svg.appendChild(g);

          if (b % labelEvery === 0 || b === n - 1) {
            var xl = document.createElementNS(svgNS, 'text');
            xl.setAttribute('x', String(cx + barW / 2));
            xl.setAttribute('y', String(H - 7));
            xl.setAttribute('text-anchor', 'middle');
            xl.setAttribute('fill', 'var(--muted)');
            xl.setAttribute('font-size', '10');
            xl.textContent = String(pt.bucket || '').slice(5);
            svg.appendChild(xl);
          }
        }
        wrap.appendChild(svg);
      }

      function populateSelect(id, allLabel, values, current) {
        var sel = document.getElementById(id);
        if (!sel) return;
        clearChildren(sel);
        var opt0 = document.createElement('option');
        opt0.value = '';
        opt0.textContent = allLabel;
        sel.appendChild(opt0);
        for (var i = 0; i < (values || []).length; i++) {
          var v = values[i];
          var opt = document.createElement('option');
          opt.value = v;
          opt.textContent = v;
          sel.appendChild(opt);
        }
        sel.value = current || '';
      }

      function makeVerdictPill(v) {
        var cls = v === 'clean' ? 'pill pill-ok' : (v === 'blocking' ? 'pill pill-err' : 'pill pill-warn');
        var sp = document.createElement('span');
        sp.className = cls;
        sp.textContent = v;
        return sp;
      }

      function renderAnalyticsGroups(data) {
        var thead = document.getElementById('an-group-head');
        var tbody = document.getElementById('an-group-body');
        if (!tbody || !thead) return;
        clearChildren(thead);
        clearChildren(tbody);
        var mode = analyticsState.groupBy;

        var htr = document.createElement('tr');
        var headers = mode === 'model'
          ? ['Model', 'Rounds (PRs)', 'Blocking %', 'Avg Lat', 'Tokens / Cost', 'Drop / FP']
          : [mode === 'author' ? 'Author' : (mode === 'agent' ? 'Coding Agent' : 'Repository'), 'PRs', 'Avg Rounds', 'Clean %', 'Avg Cpx', 'Score'];
        headers.forEach(function (h) {
          var th = document.createElement('th');
          th.textContent = h;
          htr.appendChild(th);
        });
        thead.appendChild(htr);

        if (mode === 'model') {
          var mRows = data.byModel || [];
          if (!mRows.length) {
            var mtr0 = document.createElement('tr');
            var mtd0 = document.createElement('td');
            mtd0.colSpan = 6;
            mtd0.className = 'empty';
            mtd0.textContent = 'Model breakdown appears as live AI reviews run.';
            mtr0.appendChild(mtd0);
            tbody.appendChild(mtr0);
            return;
          }
          mRows.slice(0, 12).forEach(function (m) {
            var tr = document.createElement('tr');
            var c1 = document.createElement('td');
            c1.className = 'mono';
            c1.textContent = m.model || '(unknown)';
            var c2 = document.createElement('td');
            c2.className = 'an-nowrap';
            c2.textContent = m.rounds + ' (' + m.prs + ' PRs)';
            var c3 = document.createElement('td');
            c3.textContent = fmtPct(m.blockingRate);
            var c4 = document.createElement('td');
            c4.textContent = fmtDuration(m.avgDurationMs);
            var c5 = document.createElement('td');
            var totTok = (m.totalInputTokens || 0) + (m.totalOutputTokens || 0);
            c5.textContent = totTok > 0
              ? (fmtTokens(totTok) + (m.totalEstCostUsd !== null ? (' · ' + fmtUsd(m.totalEstCostUsd)) : ''))
              : '—';
            var c6 = document.createElement('td');
            var dParts = [];
            if (m.verifyDropRate !== null && m.verifyDropRate !== undefined) dParts.push('Drop ' + fmtPct(m.verifyDropRate));
            if (m.falsePositiveRate !== null && m.falsePositiveRate !== undefined) dParts.push('FP ' + fmtPct(m.falsePositiveRate));
            c6.textContent = dParts.length ? dParts.join(' · ') : '—';
            tr.appendChild(c1); tr.appendChild(c2); tr.appendChild(c3);
            tr.appendChild(c4); tr.appendChild(c5); tr.appendChild(c6);
            tbody.appendChild(tr);
          });
          return;
        }

        var rows = mode === 'author'
          ? (data.byAuthor || [])
          : (mode === 'agent' ? (data.byAgent || []) : (data.byRepo || []));
        if (!rows.length) {
          var tr0 = document.createElement('tr');
          var td0 = document.createElement('td');
          td0.colSpan = 6;
          td0.className = 'empty';
          td0.textContent = 'No data in this window.';
          tr0.appendChild(td0);
          tbody.appendChild(tr0);
          return;
        }
        rows.slice(0, 12).forEach(function (r) {
          var tr = document.createElement('tr');
          var c1 = document.createElement('td');
          c1.className = mode === 'agent' ? '' : 'mono';
          c1.textContent = mode === 'author' && r.name !== '(unknown)' ? ('@' + r.name) : r.name;
          var c2 = document.createElement('td');
          c2.className = 'an-nowrap';
          c2.textContent = r.prs + (r.merged ? (' (' + r.merged + 'm)') : '');
          var c3 = document.createElement('td');
          c3.textContent = String(r.avgRounds);
          var c4 = document.createElement('td');
          c4.textContent = fmtPct(r.firstPassCleanRate);
          var c5 = document.createElement('td');
          c5.textContent = String(r.avgComplexity);
          var c6 = document.createElement('td');
          c6.textContent = String(r.avgQualityScore);
          tr.appendChild(c1); tr.appendChild(c2); tr.appendChild(c3);
          tr.appendChild(c4); tr.appendChild(c5); tr.appendChild(c6);
          tbody.appendChild(tr);
        });
      }

      function renderAnalyticsHotspots(data) {
        var tbody = document.getElementById('an-hotspots-body');
        if (!tbody) return;
        clearChildren(tbody);
        var list = data.hotspots || [];
        if (!list.length) {
          var tr0 = document.createElement('tr');
          var td0 = document.createElement('td');
          td0.colSpan = 4;
          td0.className = 'empty';
          td0.textContent = 'File hotspots appear from live reviews and synced inline comments.';
          tr0.appendChild(td0);
          tbody.appendChild(tr0);
          return;
        }
        list.slice(0, 10).forEach(function (h) {
          var tr = document.createElement('tr');
          var c1 = document.createElement('td');
          var pathEl = document.createElement('div');
          pathEl.className = 'an-hotspot-path';
          pathEl.textContent = h.path;
          pathEl.title = h.repo + '/' + h.path;
          var repoEl = document.createElement('div');
          repoEl.className = 'kpi-sub';
          repoEl.textContent = h.repo;
          c1.appendChild(pathEl);
          c1.appendChild(repoEl);

          var c2 = document.createElement('td');
          c2.textContent = String(h.prs);

          var c3 = document.createElement('td');
          c3.textContent = String(h.findings);
          if (h.p1 || h.p2 || h.p3) {
            var sevEl = document.createElement('div');
            sevEl.className = 'kpi-sub';
            sevEl.textContent = 'P1:' + h.p1 + ' P2:' + h.p2 + ' P3:' + h.p3;
            c3.appendChild(sevEl);
          }

          var c4 = document.createElement('td');
          if (h.blocking > 0) {
            var bp = document.createElement('span');
            bp.className = 'pill pill-err';
            bp.textContent = String(h.blocking);
            c4.appendChild(bp);
          } else {
            c4.textContent = '0';
          }

          tr.appendChild(c1); tr.appendChild(c2); tr.appendChild(c3); tr.appendChild(c4);
          tbody.appendChild(tr);
        });
      }

      function renderAnalyticsOpsAndStages(data) {
        var stagesWrap = document.getElementById('an-stages-wrap');
        if (stagesWrap) {
          clearChildren(stagesWrap);
          var s = data.summary || {};
          var rMs = Number(s.avgReviewMs) || 0;
          var vMs = Number(s.avgVerifyMs) || 0;
          var dMs = Number(s.avgDiagramMs) || 0;
          var stageTot = rMs + vMs + dMs;
          if (stageTot > 0) {
            var bar = document.createElement('div');
            bar.className = 'an-stage-bar';
            if (rMs > 0) {
              var s1 = document.createElement('div');
              s1.className = 'an-stage-seg an-stage-rev';
              s1.style.width = ((rMs / stageTot) * 100).toFixed(1) + '%';
              s1.title = 'Review: ' + fmtDuration(rMs);
              bar.appendChild(s1);
            }
            if (vMs > 0) {
              var s2 = document.createElement('div');
              s2.className = 'an-stage-seg an-stage-ver';
              s2.style.width = ((vMs / stageTot) * 100).toFixed(1) + '%';
              s2.title = 'Verify: ' + fmtDuration(vMs);
              bar.appendChild(s2);
            }
            if (dMs > 0) {
              var s3 = document.createElement('div');
              s3.className = 'an-stage-seg an-stage-dia';
              s3.style.width = ((dMs / stageTot) * 100).toFixed(1) + '%';
              s3.title = 'Diagram: ' + fmtDuration(dMs);
              bar.appendChild(s3);
            }
            stagesWrap.appendChild(bar);
            var leg = document.createElement('div');
            leg.className = 'an-legend';
            [
              { label: 'Review ' + fmtDuration(rMs), color: 'var(--accent)' },
              { label: 'Verify ' + fmtDuration(vMs), color: 'var(--cyan)' },
              { label: 'Diagram ' + fmtDuration(dMs), color: 'var(--ok)' }
            ].forEach(function (it) {
              var sp = document.createElement('span');
              sp.className = 'an-legend-item';
              var dt = document.createElement('span');
              dt.className = 'an-dot';
              dt.style.background = it.color;
              sp.appendChild(dt);
              sp.appendChild(document.createTextNode(it.label));
              leg.appendChild(sp);
            });
            stagesWrap.appendChild(leg);
          } else {
            var noSt = document.createElement('div');
            noSt.className = 'kpi-sub';
            noSt.textContent = 'Stage latency breakdown (Review / Verify / Diagram) will populate on new live reviews.';
            stagesWrap.appendChild(noSt);
          }
        }

        var hBody = document.getElementById('an-health-body');
        var errWrap = document.getElementById('an-errors-list');
        var ops = data.opsHealth || { available: false, byProvider: [], recentErrors: [] };
        if (hBody) {
          clearChildren(hBody);
          var provs = ops.byProvider || [];
          if (!ops.available || !provs.length) {
            var tr0 = document.createElement('tr');
            var td0 = document.createElement('td');
            td0.colSpan = 5;
            td0.className = 'empty';
            td0.textContent = 'No runner/provider task history in this window.';
            tr0.appendChild(td0);
            hBody.appendChild(tr0);
          } else {
            provs.forEach(function (p) {
              var tr = document.createElement('tr');
              var c1 = document.createElement('td');
              c1.className = 'mono';
              c1.textContent = p.provider;
              var c2 = document.createElement('td');
              c2.textContent = p.total + ' (' + p.done + ' ok' + (p.failed ? (', ' + p.failed + ' err') : '') + ')';
              var c3 = document.createElement('td');
              c3.textContent = p.successRate !== null ? fmtPct(p.successRate) : '—';
              var c4 = document.createElement('td');
              c4.textContent = String(p.retried);
              var c5 = document.createElement('td');
              if (p.rateLimitErrors > 0) {
                var rp = document.createElement('span');
                rp.className = 'pill pill-warn';
                rp.textContent = String(p.rateLimitErrors);
                c5.appendChild(rp);
              } else {
                c5.textContent = '0';
              }
              tr.appendChild(c1); tr.appendChild(c2); tr.appendChild(c3); tr.appendChild(c4); tr.appendChild(c5);
              hBody.appendChild(tr);
            });
          }
        }

        if (errWrap) {
          clearChildren(errWrap);
          var errs = ops.recentErrors || [];
          errs.slice(0, 5).forEach(function (er) {
            var item = document.createElement('div');
            item.className = 'an-err-item';
            var head = document.createElement('div');
            head.className = 'an-err-head';
            var left = document.createElement('span');
            left.className = 'mono';
            left.textContent = er.repo + '#' + er.pr + ' · ' + er.provider + ' (' + er.attempts + 'x)';
            head.appendChild(left);
            if (er.rateLimited) {
              var tag = document.createElement('span');
              tag.className = 'pill pill-warn';
              tag.textContent = '429 Rate Limit';
              head.appendChild(tag);
            }
            item.appendChild(head);
            if (er.detail) {
              var det = document.createElement('div');
              det.className = 'an-err-detail';
              det.textContent = er.detail;
              item.appendChild(det);
            }
            errWrap.appendChild(item);
          });
        }
      }

      function renderAnalyticsSignalAndHints(data) {
        var s = data.summary || {};
        var statsEl = document.getElementById('an-signal-stats');
        if (statsEl) {
          clearChildren(statsEl);
          var items = [
            {
              val: String(s.verifyDroppedTotal || 0),
              lbl: s.verifyDropRate !== null && s.verifyDropRate !== undefined
                ? ('Verifier dropped (' + fmtPct(s.verifyDropRate) + ')')
                : 'Verifier dropped'
            },
            {
              val: String(s.verifyDowngradedTotal || 0),
              lbl: s.verifyDowngradeRate !== null && s.verifyDowngradeRate !== undefined
                ? ('Downgraded (' + fmtPct(s.verifyDowngradeRate) + ')')
                : 'Downgraded'
            },
            {
              val: s.falsePositiveRate !== null && s.falsePositiveRate !== undefined ? fmtPct(s.falsePositiveRate) : '—',
              lbl: 'Withdrawn FP (' + (s.withdrawnCount || 0) + ')'
            },
            {
              val: String(s.mergedWithBlockingCount || 0),
              lbl: s.mergedWithBlockingRate !== null && s.mergedWithBlockingRate !== undefined && s.mergedWithBlockingCount > 0
                ? ('Merged w/ blocking (' + fmtPct(s.mergedWithBlockingRate) + ')')
                : 'Merged w/ blocking'
            }
          ];
          items.forEach(function (it, idx) {
            var box = document.createElement('div');
            box.className = 'an-signal-stat';
            var v = document.createElement('div');
            v.className = 'an-signal-val';
            if (idx === 3 && (s.mergedWithBlockingCount || 0) > 0) v.style.color = 'var(--danger)';
            if (idx === 0 && (s.verifyDroppedTotal || 0) > 0) v.style.color = 'var(--ok)';
            v.textContent = it.val;
            var l = document.createElement('div');
            l.className = 'an-signal-lbl';
            l.textContent = it.lbl;
            box.appendChild(v);
            box.appendChild(l);
            statsEl.appendChild(box);
          });
        }

        var sigBody = document.getElementById('an-signal-body');
        if (sigBody) {
          clearChildren(sigBody);
          var rows = data.categorySignal || [];
          if (!rows.length) {
            var tr0 = document.createElement('tr');
            var td0 = document.createElement('td');
            td0.colSpan = 6;
            td0.className = 'empty';
            td0.textContent = 'Category signal populates as live AI reviews run.';
            tr0.appendChild(td0);
            sigBody.appendChild(tr0);
          } else {
            rows.forEach(function (r) {
              var tr = document.createElement('tr');
              var c1 = document.createElement('td'); c1.className = 'mono'; c1.textContent = r.category;
              var c2 = document.createElement('td'); c2.textContent = String(r.total);
              var c3 = document.createElement('td');
              if (r.blocking > 0) {
                var bp = document.createElement('span');
                bp.className = 'pill pill-err';
                bp.textContent = String(r.blocking);
                c3.appendChild(bp);
              } else {
                c3.textContent = '0';
              }
              var c4 = document.createElement('td'); c4.textContent = String(r.notes);
              var c5 = document.createElement('td');
              c5.textContent = r.blockingShare !== null && r.blockingShare !== undefined ? fmtPct(r.blockingShare) : '—';
              var c6 = document.createElement('td'); c6.textContent = String(r.avgQualityScore);
              tr.appendChild(c1); tr.appendChild(c2); tr.appendChild(c3);
              tr.appendChild(c4); tr.appendChild(c5); tr.appendChild(c6);
              sigBody.appendChild(tr);
            });
          }
        }

        var hintsEl = document.getElementById('an-hints-list');
        if (hintsEl) {
          clearChildren(hintsEl);
          var hints = data.tuningHints || [];
          if (!hints.length) {
            var empty = document.createElement('div');
            empty.className = 'kpi-sub';
            empty.textContent = 'No tuning alerts right now. Suggestions appear automatically as review history accumulates.';
            hintsEl.appendChild(empty);
          } else {
            hints.forEach(function (h) {
              var item = document.createElement('div');
              var lvl = h.level === 'warn' ? 'an-hint-warn' : (h.level === 'good' ? 'an-hint-good' : 'an-hint-info');
              item.className = 'an-hint ' + lvl;
              var title = document.createElement('div');
              title.className = 'an-hint-title';
              title.textContent = h.title || '';
              var det = document.createElement('div');
              det.className = 'an-hint-detail';
              det.textContent = h.detail || '';
              item.appendChild(title);
              item.appendChild(det);
              if (h.configSnippet) {
                var pre = document.createElement('pre');
                pre.className = 'an-hint-code';
                pre.textContent = h.configSnippet;
                item.appendChild(pre);
              }
              hintsEl.appendChild(item);
            });
          }
        }

        var mwbWrap = document.getElementById('an-mwb-wrap');
        if (mwbWrap) {
          clearChildren(mwbWrap);
          var riskyPrs = Array.isArray(data.mergedWithBlockingPrs)
            ? data.mergedWithBlockingPrs
            : (data.prs || []).filter(function (p) { return Boolean(p.mergedWithBlocking); });
          var totalRisky = (s.mergedWithBlockingCount || riskyPrs.length);
          if (riskyPrs.length) {
            var box = document.createElement('div');
            box.className = 'an-mwb-box';
            var head = document.createElement('div');
            head.className = 'an-mwb-head';
            head.textContent = 'Merged with unresolved blocking (' + totalRisky + ')';
            box.appendChild(head);
            var links = document.createElement('div');
            links.className = 'an-mwb-links';
            riskyPrs.slice(0, 12).forEach(function (p) {
              var href = safeHttpsUrl(p.reviewUrl) || safeHttpsUrl('https://github.com/' + p.repo + '/pull/' + p.pr);
              var el = document.createElement(href ? 'a' : 'span');
              el.className = 'an-mwb-link';
              if (href) {
                el.href = href;
                el.target = '_blank';
                el.rel = 'noopener noreferrer';
              }
              el.title = p.title || '';
              el.textContent = p.repo + '#' + p.pr;
              links.appendChild(el);
            });
            box.appendChild(links);
            mwbWrap.appendChild(box);
          }
        }
      }

      function fmtDurationHours(hours) {
        if (hours === null || hours === undefined || !isFinite(hours)) return '—';
        if (hours < 1) return Math.round(hours * 60) + 'm';
        if (hours < 48) return hours.toFixed(1) + 'h';
        return (hours / 24).toFixed(1) + 'd';
      }

      function fmtDurationMinutes(mins) {
        if (mins === null || mins === undefined || !isFinite(mins)) return '—';
        if (mins < 60) return (mins < 10 ? mins.toFixed(1) : Math.round(mins)) + 'm';
        return fmtDurationHours(mins / 60);
      }

      function makeSizeBadge(bucket) {
        var b = bucket || 'XS';
        var el = document.createElement('span');
        el.className = 'an-size-pill' + (b === 'XL' ? ' an-size-xl' : (b === 'L' ? ' an-size-lg' : ''));
        el.textContent = b;
        return el;
      }

      function renderAnalyticsCycleAndSize(data) {
        var s = data.summary || {};
        var ct = data.cycleTime || {};
        var ttfr = ct.ttfr || { count: 0, avgHours: null, p50Hours: null, p90Hours: null };
        var fix = ct.timeToFix || { count: 0, avgHours: null, p50Hours: null, p90Hours: null };
        var wait = ct.waitToMerge || { count: 0, avgHours: null, p50Hours: null, p90Hours: null };
        var total = ct.totalCycle || { count: 0, avgHours: null, p50Hours: null, p90Hours: null };
        var aligned = ct.alignedStages || { count: 0, ttfrAvgHours: null, reviewReworkAvgHours: null, waitToMergeAvgHours: null };

        var barWrap = document.getElementById('an-cycle-bar');
        if (barWrap) {
          clearChildren(barWrap);
          var segs = [
            { label: 'Open → 1st Review', val: aligned.ttfrAvgHours, cls: 'an-cycle-ttfr', dot: 'var(--accent)' },
            { label: 'Review & Rework', val: aligned.reviewReworkAvgHours, cls: 'an-cycle-rework', dot: 'var(--warn)' },
            { label: 'Wait to Merge', val: aligned.waitToMergeAvgHours, cls: 'an-cycle-wait', dot: 'var(--ok)' }
          ];
          var segTotal = segs.reduce(function (acc, seg) { return acc + (seg.val && seg.val > 0 ? seg.val : 0); }, 0);
          if (segTotal > 0) {
            var bar = document.createElement('div');
            bar.className = 'an-stage-bar';
            segs.forEach(function (seg) {
              if (!seg.val || seg.val <= 0) return;
              var el = document.createElement('div');
              el.className = 'an-stage-seg ' + seg.cls;
              el.style.width = ((seg.val / segTotal) * 100).toFixed(1) + '%';
              el.title = seg.label + ': avg ' + fmtDurationHours(seg.val);
              bar.appendChild(el);
            });
            barWrap.appendChild(bar);
            var leg = document.createElement('div');
            leg.className = 'an-legend';
            segs.forEach(function (seg) {
              var sp = document.createElement('span');
              sp.className = 'an-legend-item';
              var dot = document.createElement('span');
              dot.className = 'an-dot';
              dot.style.background = seg.dot;
              sp.appendChild(dot);
              sp.appendChild(document.createTextNode(seg.label + ': avg ' + fmtDurationHours(seg.val)));
              leg.appendChild(sp);
            });
            barWrap.appendChild(leg);
          } else {
            var empty = document.createElement('div');
            empty.className = 'kpi-sub';
            empty.textContent = 'Stage breakdown appears once PRs have creation and merge timestamps (sync history or complete new reviews).';
            barWrap.appendChild(empty);
          }
        }

        var statsEl = document.getElementById('an-cycle-stats');
        if (statsEl) {
          clearChildren(statsEl);
          var tiles = [
            {
              label: 'First Review (p50)',
              value: fmtDurationMinutes(s.medianTtfrMinutes),
              sub: ttfr.count ? ('p90 ' + fmtDurationHours(ttfr.p90Hours) + ' · n=' + ttfr.count) : 'Needs PR created_at'
            },
            {
              label: 'Time to Fix (p50)',
              value: fmtDurationHours(fix.p50Hours),
              sub: fix.count ? ('p90 ' + fmtDurationHours(fix.p90Hours) + ' · n=' + fix.count) : 'No fixed blockers yet'
            },
            {
              label: 'Wait to Merge (p50)',
              value: fmtDurationHours(wait.p50Hours),
              sub: wait.count ? ('p90 ' + fmtDurationHours(wait.p90Hours) + ' · n=' + wait.count) : 'No merged PRs yet'
            },
            {
              label: 'Total Cycle (p50)',
              value: fmtDurationHours(total.p50Hours),
              sub: total.count ? ('p90 ' + fmtDurationHours(total.p90Hours) + ' · n=' + total.count) : 'Open → merge'
            }
          ];
          tiles.forEach(function (t) {
            var box = document.createElement('div');
            box.className = 'an-signal-stat';
            var v = document.createElement('div');
            v.className = 'an-signal-val';
            v.textContent = t.value;
            var l = document.createElement('div');
            l.className = 'an-signal-lbl';
            l.textContent = t.label;
            var sb = document.createElement('div');
            sb.className = 'kpi-sub';
            sb.textContent = t.sub;
            box.appendChild(v);
            box.appendChild(l);
            box.appendChild(sb);
            statsEl.appendChild(box);
          });
        }

        var sizeBody = document.getElementById('an-size-body');
        if (sizeBody) {
          clearChildren(sizeBody);
          var rows = data.byPrSize || [];
          var hasAny = rows.some(function (r) { return r.prs > 0; });
          if (!hasAny) {
            var tr0 = document.createElement('tr');
            var td0 = document.createElement('td');
            td0.colSpan = 6;
            td0.className = 'empty';
            td0.textContent = 'No PR size data in this filter yet.';
            tr0.appendChild(td0);
            sizeBody.appendChild(tr0);
          } else {
            rows.forEach(function (r) {
              var tr = document.createElement('tr');
              if (!r.prs) tr.style.opacity = '0.5';

              var tdSize = document.createElement('td');
              var cell = document.createElement('span');
              cell.className = 'an-size-cell';
              cell.appendChild(makeSizeBadge(r.bucket));
              var lbl = document.createElement('span');
              lbl.className = 'kpi-sub';
              lbl.style.marginTop = '0';
              lbl.textContent = r.label;
              cell.appendChild(lbl);
              tdSize.appendChild(cell);

              var tdPrs = document.createElement('td');
              tdPrs.className = 'an-nowrap';
              tdPrs.textContent = r.prs ? (r.prs + (r.merged ? (' (' + r.merged + 'm)') : '')) : '0';

              var tdRounds = document.createElement('td');
              tdRounds.textContent = r.prs ? r.avgRounds.toFixed(1) : '—';

              var tdBlock = document.createElement('td');
              if (r.prs) {
                var bp = Math.round(r.blockingPrRate * 100);
                var pill = document.createElement('span');
                pill.className = bp >= 50 ? 'pill pill-err' : (bp >= 25 ? 'pill pill-warn' : 'pill pill-ok');
                pill.textContent = bp + '%';
                tdBlock.appendChild(pill);
              } else {
                tdBlock.textContent = '—';
              }

              var tdFind = document.createElement('td');
              tdFind.textContent = r.prs ? r.avgFindingsPerPr.toFixed(1) : '—';

              var tdCycle = document.createElement('td');
              if (r.avgCycleHours !== null) {
                tdCycle.textContent = fmtDurationHours(r.avgCycleHours);
              } else if (r.avgMergeHours !== null) {
                tdCycle.textContent = fmtDurationHours(r.avgMergeHours) + '*';
                tdCycle.title = 'First review to merge (PR creation timestamp unavailable)';
              } else {
                tdCycle.textContent = '—';
              }

              tr.appendChild(tdSize);
              tr.appendChild(tdPrs);
              tr.appendChild(tdRounds);
              tr.appendChild(tdBlock);
              tr.appendChild(tdFind);
              tr.appendChild(tdCycle);
              sizeBody.appendChild(tr);
            });
          }
        }
      }

      function renderAnalyticsPrs(data) {
        var tbody = document.getElementById('an-prs-body');
        if (!tbody) return;
        clearChildren(tbody);
        var list = (data.prs || []).slice();
        var subEl = document.getElementById('an-prs-sub');
        if (subEl) {
          var totalPrs = (data.summary && data.summary.totalPrs) || list.length;
          if (data.prsTruncated && totalPrs > list.length) {
            subEl.textContent = 'Showing the latest ' + list.length + ' of ' + totalPrs + ' matching PRs — click any row for details, or Export CSV for all.';
          } else {
            subEl.textContent = 'Click any row to inspect transparent quality factors and per-round review history.';
          }
        }
        if (!list.length) {
          var tr0 = document.createElement('tr');
          var td0 = document.createElement('td');
          td0.colSpan = 6;
          var box = document.createElement('div');
          box.className = 'an-empty-box';
          box.textContent = 'No pull request review metrics recorded for this filter yet. Click "Sync 30d history" above to backfill existing reviews from GitHub.';
          td0.appendChild(box);
          tr0.appendChild(td0);
          tbody.appendChild(tr0);
          return;
        }
        var sort = analyticsState.sortBy;
        list.sort(function (a, b) {
          if (sort === 'merged_blocking') return (Number(Boolean(b.mergedWithBlocking)) - Number(Boolean(a.mergedWithBlocking))) || (b.lastReviewedAt - a.lastReviewedAt);
          if (sort === 'cycle_desc') return ((b.cycleHours !== null && b.cycleHours !== undefined ? b.cycleHours : -1) - (a.cycleHours !== null && a.cycleHours !== undefined ? a.cycleHours : -1)) || (b.lastReviewedAt - a.lastReviewedAt);
          if (sort === 'quality_asc') return (a.qualityScore - b.qualityScore) || (b.lastReviewedAt - a.lastReviewedAt);
          if (sort === 'complexity_desc') return (b.maxComplexity - a.maxComplexity) || ((b.additions + b.deletions) - (a.additions + a.deletions));
          if (sort === 'rounds_desc') return (b.rounds - a.rounds) || (b.lastReviewedAt - a.lastReviewedAt);
          if (sort === 'findings_desc') return ((b.totalBlocking + b.totalNotes) - (a.totalBlocking + a.totalNotes)) || (b.lastReviewedAt - a.lastReviewedAt);
          return (b.lastReviewedAt - a.lastReviewedAt);
        });

        list.forEach(function (p) {
          var key = p.repo + '#' + p.pr;
          var isOpen = Boolean(analyticsState.expanded[key]);
          var tr = document.createElement('tr');
          tr.className = 'an-pr-row';
          tr.addEventListener('click', function (ev) {
            if (ev.target && ev.target.tagName === 'A') return;
            analyticsState.expanded[key] = !analyticsState.expanded[key];
            renderAnalyticsPrs(analyticsState.data);
          });

          // Column 1: PR info
          var tdPr = document.createElement('td');
          var titleEl = document.createElement('div');
          titleEl.className = 'an-pr-title';
          titleEl.textContent = (isOpen ? '▾ ' : '▸ ') + (p.title || ('PR #' + p.pr));
          titleEl.title = p.title || '';
          var metaEl = document.createElement('div');
          metaEl.className = 'an-pr-meta';
          var href = safeHttpsUrl(p.reviewUrl) || safeHttpsUrl('https://github.com/' + p.repo + '/pull/' + p.pr);
          if (href) {
            var a = document.createElement('a');
            a.href = href;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.textContent = key;
            metaEl.appendChild(a);
          } else {
            metaEl.appendChild(document.createTextNode(key));
          }
          var stPill = document.createElement('span');
          stPill.className = p.prState === 'merged' ? 'pill pill-ok' : (p.prState === 'closed' ? 'pill' : 'pill pill-cyan');
          stPill.textContent = p.prState;
          metaEl.appendChild(stPill);
          if (p.mergedWithBlocking) {
            var riskPill = document.createElement('span');
            riskPill.className = 'pill pill-err';
            riskPill.textContent = 'merged w/ blocking';
            metaEl.appendChild(riskPill);
          }
          tdPr.appendChild(titleEl);
          tdPr.appendChild(metaEl);

          // Column 2: Author (+ Coding Agent tag)
          var tdAuth = document.createElement('td');
          var authLine = document.createElement('div');
          authLine.className = 'mono';
          authLine.textContent = p.author ? ('@' + p.author) : '—';
          tdAuth.appendChild(authLine);
          if (p.aiAgent && p.aiAgent !== 'Human') {
            var agTag = document.createElement('span');
            agTag.className = 'an-agent-tag';
            agTag.textContent = p.aiAgent;
            tdAuth.appendChild(agTag);
          }

          // Column 3: Size & Complexity
          var tdSize = document.createElement('td');
          var szTop = document.createElement('div');
          szTop.style.display = 'flex';
          szTop.style.alignItems = 'center';
          szTop.style.gap = '5px';
          if (p.sizeBucket) szTop.appendChild(makeSizeBadge(p.sizeBucket));
          var cPill = document.createElement('span');
          cPill.className = p.maxComplexity >= 4 ? 'pill pill-warn' : 'pill';
          cPill.textContent = 'C' + p.maxComplexity + '/5' + (p.complexitySource === 'ai' ? ' AI' : '');
          szTop.appendChild(cPill);
          tdSize.appendChild(szTop);
          var diffInfo = document.createElement('div');
          diffInfo.className = 'kpi-sub';
          diffInfo.textContent = '+' + p.additions + '/-' + p.deletions + ' · ' + p.filesChanged + 'f · ~' + p.estReviewMinutes + 'm';
          tdSize.appendChild(diffInfo);

          // Column 4: Rounds & verdict evolution
          var tdRounds = document.createElement('td');
          var rTop = document.createElement('div');
          rTop.style.display = 'flex';
          rTop.style.alignItems = 'center';
          rTop.style.gap = '6px';
          var rNum = document.createElement('strong');
          rNum.textContent = String(p.rounds);
          rTop.appendChild(rNum);
          rTop.appendChild(makeVerdictPill(p.latestVerdict));
          tdRounds.appendChild(rTop);
          if (p.rounds > 1 && p.firstVerdict !== p.latestVerdict) {
            var rSub = document.createElement('div');
            rSub.className = 'kpi-sub';
            rSub.textContent = p.firstVerdict + ' → ' + p.latestVerdict;
            tdRounds.appendChild(rSub);
          }

          // Column 5: Findings
          var tdFind = document.createElement('td');
          tdFind.textContent = 'P1:' + p.p1Count + ' P2:' + p.p2Count + ' P3:' + p.p3Count;
          if (p.fixedCount || p.withdrawnCount) {
            var fSub = document.createElement('div');
            fSub.className = 'kpi-sub';
            fSub.textContent = (p.fixedCount ? ('✅ ' + p.fixedCount + ' fixed') : '') + (p.fixedCount && p.withdrawnCount ? ' · ' : '') + (p.withdrawnCount ? ('🚫 ' + p.withdrawnCount + ' FP') : '');
            tdFind.appendChild(fSub);
          }

          // Column 6: Quality Grade
          var tdQual = document.createElement('td');
          var qWrap = document.createElement('div');
          qWrap.style.display = 'flex';
          qWrap.style.alignItems = 'center';
          qWrap.style.gap = '7px';
          var badge = document.createElement('span');
          badge.className = 'grade-badge grade-' + p.qualityGrade;
          badge.textContent = p.qualityGrade;
          var scoreEl = document.createElement('span');
          scoreEl.className = 'mono';
          scoreEl.textContent = String(p.qualityScore);
          qWrap.appendChild(badge);
          qWrap.appendChild(scoreEl);
          tdQual.appendChild(qWrap);

          tr.appendChild(tdPr); tr.appendChild(tdAuth); tr.appendChild(tdSize);
          tr.appendChild(tdRounds); tr.appendChild(tdFind); tr.appendChild(tdQual);
          tbody.appendChild(tr);

          if (isOpen) {
            var exTr = document.createElement('tr');
            exTr.className = 'an-expand-row';
            var exTd = document.createElement('td');
            exTd.colSpan = 6;

            var reasonsWrap = document.createElement('div');
            reasonsWrap.className = 'an-reasons';
            var rLabel = document.createElement('span');
            rLabel.className = 'pill pill-cyan';
            rLabel.textContent = 'Grade ' + p.qualityGrade + ' (' + p.qualityScore + '/100)';
            reasonsWrap.appendChild(rLabel);
            (p.qualityReasons || []).forEach(function (rs) {
              var rp = document.createElement('span');
              rp.className = 'pill';
              rp.textContent = rs;
              reasonsWrap.appendChild(rp);
            });
            if (p.ttfrMinutes !== null && p.ttfrMinutes !== undefined) {
              var tp = document.createElement('span');
              tp.className = 'pill';
              tp.textContent = 'TTFR ' + fmtDurationMinutes(p.ttfrMinutes);
              reasonsWrap.appendChild(tp);
            }
            if (p.fixHours !== null && p.fixHours !== undefined) {
              var fp = document.createElement('span');
              fp.className = 'pill';
              fp.textContent = 'Fix ' + fmtDurationHours(p.fixHours);
              reasonsWrap.appendChild(fp);
            }
            if (p.cycleHours !== null && p.cycleHours !== undefined) {
              var cp = document.createElement('span');
              cp.className = 'pill';
              cp.textContent = 'Cycle ' + fmtDurationHours(p.cycleHours);
              reasonsWrap.appendChild(cp);
            }
            exTd.appendChild(reasonsWrap);

            if (p.roundDetails && p.roundDetails.length) {
              var rtWrap = document.createElement('div');
              rtWrap.className = 'table-wrap';
              var rt = document.createElement('table');
              rt.className = 'an-round-tbl';
              var rhead = document.createElement('thead');
              var htr = document.createElement('tr');
              ['#', 'Commit', 'Verdict', 'Complexity', 'Findings', 'Prev', 'Duration', 'Tokens / Cost', 'Model', 'Reviewed'].forEach(function (h) {
                var th = document.createElement('th');
                th.textContent = h;
                htr.appendChild(th);
              });
              rhead.appendChild(htr);
              rt.appendChild(rhead);

              var rbody = document.createElement('tbody');
              p.roundDetails.forEach(function (rd, idx) {
                var rtr = document.createElement('tr');
                var td1 = document.createElement('td'); td1.textContent = String(idx + 1);
                var td2 = document.createElement('td'); td2.className = 'mono';
                var rUrl = safeHttpsUrl(rd.reviewUrl);
                if (rUrl) {
                  var ra = document.createElement('a');
                  ra.href = rUrl; ra.target = '_blank'; ra.rel = 'noopener noreferrer';
                  ra.style.color = 'var(--accent)';
                  ra.textContent = String(rd.headSha || '').slice(0, 7);
                  td2.appendChild(ra);
                } else {
                  td2.textContent = String(rd.headSha || '').slice(0, 7);
                }
                var td3 = document.createElement('td'); td3.appendChild(makeVerdictPill(rd.verdict));
                var td4 = document.createElement('td'); td4.textContent = 'C' + rd.complexity + '/5 (' + rd.complexitySource + ')';
                var td5 = document.createElement('td'); td5.textContent = 'P1:' + rd.p1Count + ' P2:' + rd.p2Count + ' P3:' + rd.p3Count;
                var td6 = document.createElement('td');
                var prevParts = [];
                if (rd.prevFixed) prevParts.push('✅' + rd.prevFixed);
                if (rd.prevStillPresent) prevParts.push('⚠️' + rd.prevStillPresent);
                if (rd.prevWithdrawn) prevParts.push('🚫' + rd.prevWithdrawn);
                td6.textContent = prevParts.length ? prevParts.join(' ') : '—';
                var td7 = document.createElement('td');
                td7.textContent = fmtDuration(rd.durationMs);
                var stageBits = [];
                if (rd.reviewMs) stageBits.push('R:' + fmtDuration(rd.reviewMs));
                if (rd.verifyMs) stageBits.push('V:' + fmtDuration(rd.verifyMs));
                if (rd.diagramMs) stageBits.push('D:' + fmtDuration(rd.diagramMs));
                if (stageBits.length) {
                  var stSub = document.createElement('div');
                  stSub.className = 'kpi-sub';
                  stSub.textContent = stageBits.join(' ');
                  td7.appendChild(stSub);
                }
                var tdTok = document.createElement('td');
                var rdTotTok = (rd.inputTokens || 0) + (rd.outputTokens || 0);
                if (rdTotTok > 0) {
                  tdTok.textContent = fmtTokens(rd.inputTokens) + ' / ' + fmtTokens(rd.outputTokens);
                  if (rd.estCostUsd !== null && rd.estCostUsd !== undefined) {
                    var cSub = document.createElement('div');
                    cSub.className = 'kpi-sub';
                    cSub.textContent = fmtUsd(rd.estCostUsd);
                    tdTok.appendChild(cSub);
                  }
                } else {
                  tdTok.textContent = '—';
                }
                var td8 = document.createElement('td'); td8.className = 'mono'; td8.textContent = rd.model || '—';
                var td9 = document.createElement('td'); td9.className = 'mono';
                var rdDate = rd.reviewedAt ? new Date(rd.reviewedAt) : null;
                td9.textContent = rdDate && !isNaN(rdDate.getTime())
                  ? (rdDate.getFullYear() + '-' + String(rdDate.getMonth() + 1).padStart(2, '0') + '-' + String(rdDate.getDate()).padStart(2, '0') + ' ' + String(rdDate.getHours()).padStart(2, '0') + ':' + String(rdDate.getMinutes()).padStart(2, '0'))
                  : '—';
                rtr.appendChild(td1); rtr.appendChild(td2); rtr.appendChild(td3);
                rtr.appendChild(td4); rtr.appendChild(td5); rtr.appendChild(td6);
                rtr.appendChild(td7); rtr.appendChild(tdTok); rtr.appendChild(td8); rtr.appendChild(td9);
                rbody.appendChild(rtr);
              });
              rt.appendChild(rbody);
              rtWrap.appendChild(rt);
              exTd.appendChild(rtWrap);
            }
            exTr.appendChild(exTd);
            tbody.appendChild(exTr);
          }
        });
      }

      function renderAnalytics() {
        var data = analyticsState.data;
        if (!data) return;
        updateAnalyticsCsvLink();
        var s = data.summary || {};

        document.getElementById('an-kpi-prs').textContent = String(s.totalPrs || 0);
        var prBits = [(s.mergedPrs || 0) + ' merged', (s.openPrs || 0) + ' open'];
        if (s.mergedWithBlockingCount > 0) prBits.push(s.mergedWithBlockingCount + ' merged w/ blocking');
        document.getElementById('an-kpi-prs-sub').textContent = prBits.join(' · ');
        document.getElementById('an-kpi-rounds').textContent = s.totalPrs ? String(s.avgRoundsPerPr) : '—';
        document.getElementById('an-kpi-rounds-sub').textContent = (s.totalRounds || 0) + ' total rounds';
        document.getElementById('an-kpi-clean').textContent = s.totalPrs ? fmtPct(s.firstPassCleanRate) : '—';
        document.getElementById('an-kpi-clean-sub').textContent = (s.firstPassCleanCount || 0) + '/' + (s.totalPrs || 0) + ' clean first round';
        document.getElementById('an-kpi-findings').textContent = String((s.totalBlocking || 0) + (s.totalNotes || 0));
        var fixBits = ['P1:' + (s.totalP1 || 0) + ' P2:' + (s.totalP2 || 0) + ' P3:' + (s.totalP3 || 0)];
        if (s.resolutionRate !== null && s.resolutionRate !== undefined) {
          fixBits.push('Fix ' + fmtPct(s.resolutionRate) + ' · FP ' + fmtPct(s.falsePositiveRate));
        }
        if ((s.verifyDroppedTotal || 0) + (s.verifyDowngradedTotal || 0) > 0) {
          fixBits.push('Verifier -' + (s.verifyDroppedTotal || 0) + ' / ↓' + (s.verifyDowngradedTotal || 0));
        }
        document.getElementById('an-kpi-findings-sub').textContent = fixBits.join(' · ');
        document.getElementById('an-kpi-complexity').textContent = s.totalPrs ? (s.avgComplexity + ' / 5') : '—';
        document.getElementById('an-kpi-complexity-sub').textContent = s.totalPrs ? ('~' + s.avgEstReviewMinutes + 'm est. review / PR') : '';
        document.getElementById('an-kpi-quality').textContent = s.totalPrs ? (s.avgQualityScore + ' / 100') : '—';
        var qualSub = s.avgMergeHours !== null && s.avgMergeHours !== undefined
          ? ('Avg ' + s.avgMergeHours + 'h to merge')
          : (s.avgDurationMs ? ('Bot avg ' + fmtDuration(s.avgDurationMs)) : 'Transparent formula');
        document.getElementById('an-kpi-quality-sub').textContent = qualSub;

        var totTok = (s.totalInputTokens || 0) + (s.totalOutputTokens || 0);
        if (s.totalEstCostUsd !== null && s.totalEstCostUsd !== undefined) {
          document.getElementById('an-kpi-cost').textContent = fmtUsd(s.totalEstCostUsd);
          var costBits = [fmtTokens(s.totalInputTokens) + ' in / ' + fmtTokens(s.totalOutputTokens) + ' out'];
          if (s.cacheHitRate !== null && s.cacheHitRate !== undefined && s.totalCacheReadTokens > 0) {
            costBits.push('Cache ' + fmtPct(s.cacheHitRate));
          }
          if (s.avgCostPerRoundUsd !== null && s.avgCostPerRoundUsd !== undefined) {
            costBits.push(fmtUsd(s.avgCostPerRoundUsd) + '/rnd');
          }
          document.getElementById('an-kpi-cost-sub').textContent = costBits.join(' · ');
        } else if (totTok > 0) {
          document.getElementById('an-kpi-cost').textContent = fmtTokens(totTok) + ' tok';
          document.getElementById('an-kpi-cost-sub').textContent = fmtTokens(s.totalInputTokens) + ' in / ' + fmtTokens(s.totalOutputTokens) + ' out';
        } else {
          document.getElementById('an-kpi-cost').textContent = '—';
          document.getElementById('an-kpi-cost-sub').textContent = 'Captured on live reviews';
        }

        var ops = data.opsHealth || {};
        if (ops.available && ops.totalTasks > 0) {
          document.getElementById('an-kpi-health').textContent = ops.successRate !== null && ops.successRate !== undefined
            ? fmtPct(ops.successRate)
            : (ops.totalTasks + ' tasks');
          var hBits = [ops.done + ' ok · ' + ops.failed + ' err'];
          if (ops.retryRate !== null && ops.retryRate !== undefined && ops.retriedTasks > 0) {
            hBits.push('Retry ' + fmtPct(ops.retryRate));
          }
          if (ops.rateLimitErrors > 0) hBits.push(ops.rateLimitErrors + '× 429');
          document.getElementById('an-kpi-health-sub').textContent = hBits.join(' · ');
        } else {
          document.getElementById('an-kpi-health').textContent = s.avgDurationMs ? fmtDuration(s.avgDurationMs) : '—';
          document.getElementById('an-kpi-health-sub').textContent = s.avgDurationMs ? 'Avg bot latency' : 'No task history yet';
        }

        populateSelect('an-filter-repo', 'All repositories', data.filters && data.filters.repos, analyticsState.repo);
        populateSelect('an-filter-author', 'All authors', data.filters && data.filters.authors, analyticsState.author);
        populateSelect('an-filter-agent', 'All agents', data.filters && data.filters.agents, analyticsState.agent);

        renderTrendSvg(data.trend || []);

        var cDist = data.complexityDistribution || {};
        renderBarList('an-complexity-bars', [1, 2, 3, 4, 5].map(function (lvl) {
          return {
            label: COMPLEXITY_NAMES[lvl],
            count: Number(cDist[lvl] || 0),
            cls: lvl >= 4 ? 'bar-fill-warn' : 'bar-fill-cyan'
          };
        }), 'No data');

        var gDist = data.gradeDistribution || {};
        renderBarList('an-grade-bars', [
          { label: 'Grade A (85–100)', count: Number(gDist.A || 0), cls: 'bar-fill-ok' },
          { label: 'Grade B (70–84)', count: Number(gDist.B || 0), cls: '' },
          { label: 'Grade C (50–69)', count: Number(gDist.C || 0), cls: 'bar-fill-warn' },
          { label: 'Grade D (<50)', count: Number(gDist.D || 0), cls: 'bar-fill-err' }
        ], 'No data');

        var catItems = (data.categoryDistribution || []).map(function (c) {
          return { label: c.category, count: c.count, cls: c.category === 'security' || c.category === 'bug' ? 'bar-fill-err' : '' };
        });
        renderBarList('an-category-bars', catItems, 'Categories appear as live AI reviews run.');

        renderAnalyticsGroups(data);
        renderAnalyticsHotspots(data);
        renderAnalyticsOpsAndStages(data);
        renderAnalyticsSignalAndHints(data);
        renderAnalyticsCycleAndSize(data);
        renderAnalyticsRules(data);
        renderAnalyticsDigest(analyticsState.digestData);
        renderAnalyticsPrs(data);
      }

      var DIGEST_DAY_NAMES = {
        sun: 'Sunday',
        mon: 'Monday',
        tue: 'Tuesday',
        wed: 'Wednesday',
        thu: 'Thursday',
        fri: 'Friday',
        sat: 'Saturday'
      };

      function formatDigestSchedule(spec) {
        var s = String(spec || 'off').trim().toLowerCase();
        if (!s || s === 'off') return 'Off';
        var parts = s.split('-');
        if (parts.length === 2 && DIGEST_DAY_NAMES[parts[0]]) {
          return DIGEST_DAY_NAMES[parts[0]] + ' ' + parts[1] + ':00 UTC';
        }
        return s;
      }

      async function copyTextWithFeedback(btn, text) {
        if (!text) return;
        var ok = false;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            ok = true;
          }
        } catch (_) {}
        if (!ok) {
          try {
            var ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            ok = document.execCommand('copy');
            document.body.removeChild(ta);
          } catch (_) {}
        }
        if (btn) {
          var prev = btn.getAttribute('data-orig-label') || btn.textContent;
          btn.setAttribute('data-orig-label', prev);
          btn.textContent = ok ? 'Copied!' : 'Copy failed';
          setTimeout(function () { btn.textContent = prev; }, 1600);
        }
      }

      function renderAnalyticsRules(data) {
        var chipsEl = document.getElementById('an-rule-chips');
        var codeEl = document.getElementById('an-rule-code');
        var footEl = document.getElementById('an-rule-foot');
        if (!chipsEl || !codeEl || !footEl) return;
        clearChildren(chipsEl);
        var rs = data && data.ruleSuggestions;
        if (!rs) {
          codeEl.textContent = '';
          footEl.textContent = '';
          return;
        }
        var rules = rs.rules || [];
        if (rules.length) {
          rules.forEach(function (r) {
            var chip = document.createElement('span');
            chip.className = 'an-rule-chip';
            chip.title = r.evidence || r.summary || '';
            var kindEl = document.createElement('span');
            kindEl.className = 'an-rule-chip-kind';
            kindEl.textContent = String(r.kind || '');
            var pathEl = document.createElement('span');
            pathEl.textContent = String(r.path || '');
            chip.appendChild(kindEl);
            chip.appendChild(pathEl);
            chipsEl.appendChild(chip);
          });
          footEl.textContent = 'Synthesized from ' + rules.length + ' recurring signal' + (rules.length === 1 ? '' : 's') + '.';
        } else {
          var baseChip = document.createElement('span');
          baseChip.className = 'an-rule-chip';
          var baseKind = document.createElement('span');
          baseKind.className = 'an-rule-chip-kind';
          baseKind.textContent = 'baseline';
          var baseText = document.createElement('span');
          baseText.textContent = 'starter template';
          baseChip.appendChild(baseKind);
          baseChip.appendChild(baseText);
          chipsEl.appendChild(baseChip);
          footEl.textContent = 'Not enough recurring findings yet — showing baseline template.';
        }
        codeEl.textContent = analyticsState.ruleTab === 'agents' ? (rs.agentsMarkdown || '') : (rs.reviewBotYaml || '');
      }

      function renderAnalyticsDigest(dd) {
        var metaEl = document.getElementById('an-digest-meta');
        var preEl = document.getElementById('an-digest-preview');
        var sendBtn = document.getElementById('btn-an-send-digest');
        var gotoBtn = document.getElementById('btn-an-goto-webhook');
        if (!metaEl || !preEl) return;
        clearChildren(metaEl);
        if (!dd) {
          preEl.textContent = 'Weekly digest preview unavailable.';
          if (sendBtn) sendBtn.disabled = true;
          if (gotoBtn) gotoBtn.classList.add('hidden');
          return;
        }
        var sched = String(dd.schedule || 'off').toLowerCase();
        var schedPill = document.createElement('span');
        schedPill.className = sched !== 'off' ? 'pill pill-ok' : 'pill';
        schedPill.textContent = sched !== 'off' ? ('Schedule: ' + formatDigestSchedule(sched)) : 'Schedule: Off';
        metaEl.appendChild(schedPill);

        var whPill = document.createElement('span');
        whPill.className = dd.webhookConfigured ? 'pill pill-ok' : 'pill pill-warn';
        whPill.textContent = dd.webhookConfigured ? 'Webhook ready' : 'Webhook not set';
        metaEl.appendChild(whPill);

        if (dd.lastSentAt) {
          var lastPill = document.createElement('span');
          lastPill.className = 'pill';
          lastPill.textContent = 'Last sent ' + fmtTime(dd.lastSentAt);
          metaEl.appendChild(lastPill);
        }

        preEl.textContent = (dd.digest && dd.digest.text) ? dd.digest.text : 'No digest content.';
        if (sendBtn) {
          sendBtn.disabled = !dd.webhookConfigured;
          sendBtn.title = dd.webhookConfigured ? 'Send this 7-day digest to your configured webhook now' : 'Configure an alert webhook in Settings first';
        }
        if (gotoBtn) {
          gotoBtn.classList.toggle('hidden', !!dd.webhookConfigured);
        }
      }

      async function loadAnalytics(showToast) {
        analyticsState.loading = true;
        var btn = document.getElementById('btn-an-refresh');
        if (btn) btn.disabled = true;
        try {
          var digestParams = new URLSearchParams();
          digestParams.set('days', '7');
          if (analyticsState.repo) digestParams.set('repo', analyticsState.repo);
          var results = await Promise.all([
            fetch('/admin/api/analytics?' + analyticsQueryString(), { cache: 'no-store' }),
            fetch('/admin/api/analytics/digest?' + digestParams.toString(), { cache: 'no-store' }).catch(function () { return null; })
          ]);
          var res = results[0];
          var dRes = results[1];
          if (res.status === 401) { window.location.reload(); return; }
          var data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Failed to load analytics');
          analyticsState.data = data;
          if (dRes && dRes.ok) {
            try { analyticsState.digestData = await dRes.json(); } catch (_) { analyticsState.digestData = null; }
          } else {
            analyticsState.digestData = null;
          }
          analyticsState.loaded = true;
          renderAnalytics();
          if (showToast) showBanner('Analytics refreshed.', false);
        } catch (err) {
          showBanner(err.message, true);
        } finally {
          analyticsState.loading = false;
          if (btn) btn.disabled = false;
        }
      }

      document.querySelectorAll('#an-days-group .seg-btn').forEach(function (b) {
        b.addEventListener('click', function () {
          analyticsState.days = Number(b.getAttribute('data-days'));
          document.querySelectorAll('#an-days-group .seg-btn').forEach(function (x) {
            x.classList.toggle('active', x === b);
          });
          updateAnalyticsCsvLink();
          loadAnalytics(false);
        });
      });

      document.getElementById('an-filter-repo').addEventListener('change', function (ev) {
        analyticsState.repo = ev.target.value || '';
        updateAnalyticsCsvLink();
        loadAnalytics(false);
      });

      document.getElementById('an-filter-author').addEventListener('change', function (ev) {
        analyticsState.author = ev.target.value || '';
        updateAnalyticsCsvLink();
        loadAnalytics(false);
      });

      document.getElementById('an-filter-agent').addEventListener('change', function (ev) {
        analyticsState.agent = ev.target.value || '';
        updateAnalyticsCsvLink();
        loadAnalytics(false);
      });

      document.querySelectorAll('#an-group-toggle .seg-btn').forEach(function (b) {
        b.addEventListener('click', function () {
          analyticsState.groupBy = b.getAttribute('data-group') || 'repo';
          document.querySelectorAll('#an-group-toggle .seg-btn').forEach(function (x) {
            x.classList.toggle('active', x === b);
          });
          if (analyticsState.data) renderAnalyticsGroups(analyticsState.data);
        });
      });

      document.getElementById('an-sort').addEventListener('change', function (ev) {
        analyticsState.sortBy = ev.target.value || 'recent';
        if (analyticsState.data) renderAnalyticsPrs(analyticsState.data);
      });

      document.getElementById('btn-an-refresh').addEventListener('click', function () {
        loadAnalytics(true);
      });

      document.querySelectorAll('#an-rule-toggle .seg-btn').forEach(function (b) {
        b.addEventListener('click', function () {
          analyticsState.ruleTab = b.getAttribute('data-rule-tab') || 'yaml';
          document.querySelectorAll('#an-rule-toggle .seg-btn').forEach(function (x) {
            x.classList.toggle('active', x === b);
          });
          if (analyticsState.data) renderAnalyticsRules(analyticsState.data);
        });
      });

      document.getElementById('btn-an-copy-rule').addEventListener('click', function () {
        var rs = analyticsState.data && analyticsState.data.ruleSuggestions;
        var text = rs ? (analyticsState.ruleTab === 'agents' ? rs.agentsMarkdown : rs.reviewBotYaml) : '';
        copyTextWithFeedback(document.getElementById('btn-an-copy-rule'), text);
      });

      document.getElementById('btn-an-copy-digest').addEventListener('click', function () {
        var text = analyticsState.digestData && analyticsState.digestData.digest ? analyticsState.digestData.digest.text : '';
        copyTextWithFeedback(document.getElementById('btn-an-copy-digest'), text);
      });

      document.getElementById('btn-an-goto-webhook').addEventListener('click', function () {
        var settingsTab = document.querySelector('.tab[data-tab="settings"]');
        if (settingsTab) settingsTab.click();
        var wh = document.getElementById('f-webhook');
        if (wh) wh.focus();
      });

      document.getElementById('btn-an-send-digest').addEventListener('click', async function () {
        var btn = document.getElementById('btn-an-send-digest');
        btn.disabled = true;
        var prevText = btn.textContent;
        btn.textContent = 'Sending…';
        try {
          var payload = { days: 7 };
          if (analyticsState.repo) payload.repo = analyticsState.repo;
          await apiPost('/admin/api/analytics/digest', payload);
          showBanner('Weekly digest sent to webhook.', false);
        } catch (err) {
          showBanner(err.message, true);
        } finally {
          btn.textContent = prevText;
          btn.disabled = !(analyticsState.digestData && analyticsState.digestData.webhookConfigured);
        }
      });

      document.getElementById('btn-an-backfill').addEventListener('click', async function () {
        var btn = document.getElementById('btn-an-backfill');
        btn.disabled = true;
        var prevText = btn.textContent;
        btn.textContent = 'Syncing…';
        try {
          var days = analyticsState.days > 0 ? Math.min(90, Math.max(7, analyticsState.days)) : 30;
          var data = await apiPost('/admin/api/analytics/backfill', { days: days });
          var msg = 'Synced ' + (data.prsSynced || 0) + ' PR(s) (' + (data.roundsInserted || 0) + ' new round(s)) across ' + (data.installationsScanned || 0) + ' installation(s).';
          if (data.warnings && data.warnings.length) msg += ' Warnings: ' + data.warnings.join('; ');
          await loadAnalytics(false);
          showBanner(msg, false);
        } catch (err) {
          showBanner(err.message, true);
        } finally {
          btn.disabled = false;
          btn.textContent = prevText;
        }
      });

      // Review strictness cards
      document.querySelectorAll('#check-choices .choice-card').forEach(function (card) {
        card.addEventListener('click', function () {
          selectCheck(card.getAttribute('data-check'));
          setDirty(true);
        });
      });

      // Execution mode cards
      document.querySelectorAll('#mode-choices .choice-card').forEach(function (card) {
        card.addEventListener('click', function () {
          var m = card.getAttribute('data-mode');
          if (m === 'cascade' && !document.getElementById('c-use-sh').checked && !document.getElementById('c-use-http').checked && !document.getElementById('c-use-gh').checked && !document.getElementById('c-use-w').checked) {
            document.getElementById('c-use-sh').checked = true;
            document.getElementById('c-use-w').checked = true;
          }
          selectMode(m);
          syncConditionalPanels();
          providerDirty = true;
          setDirty(true);
        });
      });

      document.getElementById('btn-toggle-custom').addEventListener('click', function () {
        if (selectedMode === 'custom') {
          applyProviderForm(document.getElementById('f-provider-raw').value, true);
        } else {
          try {
            var built = buildProviderFromForm();
            document.getElementById('f-provider-raw').value = JSON.stringify(JSON.parse(built), null, 2);
          } catch (_) {
            document.getElementById('f-provider-raw').value = (state.config && state.config.effective && state.config.effective.PROVIDER) || '{"type":"worker"}';
          }
          selectMode('custom');
        }
        syncConditionalPanels();
        providerDirty = true;
        setDirty(true);
      });

      var aiProvEl = document.getElementById('ai-provider');
      if (aiProvEl) {
        aiProvEl.addEventListener('change', function () {
          var nextP = aiProvEl.value || 'anthropic';
          if (nextP !== selectedAiProvider) {
            selectedAiProvider = nextP;
            selectedAiModelId = MODEL_PLACEHOLDERS[nextP] || '';
            modelExplicitlySet = false;
            useCustomModelInput = false;
            currentFetchedModels = fetchedModelsCache[modelCacheKey(nextP)] || [];
            setDirty(true);
            renderAiProviders();
            renderModelPicker();
            if (canAutoFetchModels(nextP)) {
              fetchAvailableModels({ silent: true });
            } else {
              setModelsStatus(
                nextP === 'compatible'
                  ? 'Enter your API key and HTTPS endpoint URL to automatically load available models.'
                  : 'Enter your API key to automatically load available models, or type a custom model ID.'
              );
            }
          }
        });
      }

      var aiModelSel = document.getElementById('ai-model-select');
      if (aiModelSel) {
        aiModelSel.addEventListener('change', function () {
          var val = String(aiModelSel.value || '');
          var custom = document.getElementById('ai-model-custom');
          if (val === CUSTOM_MODEL_VALUE) {
            useCustomModelInput = true;
            if (custom) {
              custom.classList.remove('hidden');
              if (typeof custom.focus === 'function') custom.focus();
            }
          } else {
            useCustomModelInput = false;
            selectedAiModelId = val;
            modelExplicitlySet = true;
            if (custom) {
              custom.value = val;
              custom.classList.add('hidden');
            }
            setDirty(true);
          }
        });
      }

      var aiModelCustom = document.getElementById('ai-model-custom');
      if (aiModelCustom) {
        var onCustomModel = function () {
          selectedAiModelId = String(aiModelCustom.value || '').trim();
          modelExplicitlySet = true;
          setDirty(true);
        };
        aiModelCustom.addEventListener('input', onCustomModel);
        aiModelCustom.addEventListener('change', onCustomModel);
      }

      var aiModelFilter = document.getElementById('ai-model-filter');
      if (aiModelFilter) {
        aiModelFilter.addEventListener('input', function () {
          renderModelPicker();
        });
      }

      var fetchModelsBtn = document.getElementById('btn-fetch-models');
      if (fetchModelsBtn) {
        fetchModelsBtn.addEventListener('click', function () {
          fetchAvailableModels({ force: true });
        });
      }

      ['w-concurrency', 'w-maxdiff', 'http-url', 'http-concurrency', 'http-timeout', 'sh-offline', 'gh-repo', 'gh-workflow', 'gh-ref', 'gh-concurrency', 'gh-pool', 'gh-pool-idle', 'gh-pool-min', 'c-after', 'c-use-sh', 'c-sh-offline', 'c-use-http', 'c-http-url', 'c-http-concurrency', 'c-use-gh', 'c-gh-repo', 'c-gh-concurrency', 'c-gh-pool', 'c-use-w', 'f-provider-raw'].forEach(function (id) {
        var el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('input', function () { syncConditionalPanels(); providerDirty = true; setDirty(true); });
        el.addEventListener('change', function () { syncConditionalPanels(); providerDirty = true; setDirty(true); });
      });

      ['rr-verify', 'rr-verify-model', 'rr-diagram', 'rr-diagram-model', 'rr-max-steps'].forEach(function (id) {
        var el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('input', function () { syncAiProviders(); setDirty(true); });
        el.addEventListener('change', function () { syncAiProviders(); setDirty(true); });
      });

      var pendingHttpRunnerToken = null;

      function normalizeEndpointUrl(u) {
        return String(u || '').trim().replace(/\\/+$/, '');
      }

      function updateHttpTokenBadge() {
        var pill = document.getElementById('http-token-pill');
        var inp = document.getElementById('http-url');
        if (!pill || !inp) return;
        var cur = normalizeEndpointUrl(inp.value);
        var ro = (state.config && state.config.readonly) || {};
        if (pendingHttpRunnerToken && cur && cur === normalizeEndpointUrl(pendingHttpRunnerToken.url)) {
          pill.textContent = 'Token parsed · ready to save';
          pill.classList.remove('hidden');
          return;
        }
        if (ro.httpRunnerTokenConfigured && cur && cur === normalizeEndpointUrl(ro.httpRunnerAuthUrl)) {
          pill.textContent = 'Dedicated token saved';
          pill.classList.remove('hidden');
          return;
        }
        pill.classList.add('hidden');
      }

      function consumeUrlFragmentToken(inputEl) {
        if (!inputEl) return false;
        var raw = String(inputEl.value || '').trim();
        var hashIdx = raw.indexOf('#');
        if (hashIdx === -1) return false;
        var cleanUrl = normalizeEndpointUrl(raw.slice(0, hashIdx));
        var tok = raw.slice(hashIdx + 1).trim();
        if (!cleanUrl || !tok) return false;
        inputEl.value = cleanUrl;
        pendingHttpRunnerToken = { url: cleanUrl, token: tok };
        updateHttpTokenBadge();
        return true;
      }

      async function verifyHttpRunner(urlInputId, btnId, resultId) {
        var inp = document.getElementById(urlInputId);
        var btn = document.getElementById(btnId);
        var resBox = document.getElementById(resultId);
        if (!inp || !btn || !resBox) return;
        consumeUrlFragmentToken(inp);
        var targetUrl = normalizeEndpointUrl(inp.value);
        if (!targetUrl) {
          resBox.classList.remove('hidden');
          resBox.style.color = 'var(--danger)';
          resBox.textContent = 'Enter an HTTPS runner URL first.';
          return;
        }
        btn.disabled = true;
        var prevLabel = btn.textContent;
        btn.textContent = 'Verifying…';
        resBox.classList.remove('hidden');
        resBox.style.color = 'var(--muted)';
        resBox.textContent = 'Checking endpoint reachability and runner token authentication…';
        try {
          var payload = { url: targetUrl };
          if (pendingHttpRunnerToken && targetUrl === normalizeEndpointUrl(pendingHttpRunnerToken.url)) {
            payload.token = pendingHttpRunnerToken.token;
          }
          var data = await apiPost('/admin/api/verify-http-runner', payload);
          if (data.ok) {
            resBox.style.color = 'var(--ok)';
            var bits = ['Connected'];
            var runnerInfo = data.runner || data;
            if (runnerInfo.capacity) bits.push('capacity ' + runnerInfo.capacity + (runnerInfo.busy !== undefined ? (' (' + runnerInfo.busy + ' busy)') : ''));
            if (data.latencyMs !== undefined) bits.push(data.latencyMs + 'ms');
            resBox.textContent = '✓ ' + bits.join(' · ');
          } else {
            resBox.style.color = 'var(--danger)';
            resBox.textContent = '✗ ' + (data.error || ('Endpoint returned HTTP ' + (data.status || 'error')));
          }
        } catch (err) {
          resBox.style.color = 'var(--danger)';
          resBox.textContent = '✗ ' + err.message;
        } finally {
          btn.disabled = false;
          btn.textContent = prevLabel;
        }
      }

      ['http-url', 'c-http-url'].forEach(function (id) {
        var el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('input', function () {
          consumeUrlFragmentToken(el);
          updateHttpTokenBadge();
        });
        el.addEventListener('change', function () {
          consumeUrlFragmentToken(el);
          updateHttpTokenBadge();
        });
      });

      var copyGcloudBtn = document.getElementById('btn-copy-gcloud');
      if (copyGcloudBtn) {
        copyGcloudBtn.addEventListener('click', function () {
          var pre = document.getElementById('http-gcloud-cmd');
          copyTextWithFeedback(copyGcloudBtn, pre ? pre.textContent : '');
        });
      }
      var copyShUrlBtn = document.getElementById('btn-copy-sh-url');
      if (copyShUrlBtn) {
        copyShUrlBtn.addEventListener('click', function () {
          copyTextWithFeedback(copyShUrlBtn, getWorkerOrigin());
        });
      }
      var copyShCmdBtn = document.getElementById('btn-copy-sh-cmd');
      if (copyShCmdBtn) {
        copyShCmdBtn.addEventListener('click', function () {
          var pre = document.getElementById('sh-run-cmd');
          copyTextWithFeedback(copyShCmdBtn, pre ? pre.textContent : '');
        });
      }
      document.querySelectorAll('#sh-cmd-toggle .seg-btn').forEach(function (b) {
        b.addEventListener('click', function () {
          shCmdTab = b.getAttribute('data-sh-tab') || 'docker';
          document.querySelectorAll('#sh-cmd-toggle .seg-btn').forEach(function (x) {
            x.classList.toggle('active', x.getAttribute('data-sh-tab') === shCmdTab);
          });
          renderSelfHostedCommand();
        });
      });
      var verifyHttpBtn = document.getElementById('btn-verify-http');
      if (verifyHttpBtn) {
        verifyHttpBtn.addEventListener('click', function () {
          verifyHttpRunner('http-url', 'btn-verify-http', 'http-verify-result');
        });
      }
      var verifyCHttpBtn = document.getElementById('btn-verify-c-http');
      if (verifyCHttpBtn) {
        verifyCHttpBtn.addEventListener('click', function () {
          verifyHttpRunner('c-http-url', 'btn-verify-c-http', 'c-http-verify-result');
        });
      }

      ['f-authors', 'f-diagrams', 'f-branch', 'f-admin-users', 'f-webhook', 'f-weekly-digest'].forEach(function (id) {
        var el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('input', function () { syncConditionalPanels(); setDirty(true); });
        el.addEventListener('change', function () { syncConditionalPanels(); setDirty(true); });
      });

      var ownerAddBtn = document.getElementById('btn-owner-add');
      if (ownerAddBtn) {
        ownerAddBtn.addEventListener('click', function () { commitOwnerInput(); });
      }
      var ownerAddInput = document.getElementById('f-owner-add');
      if (ownerAddInput) {
        ownerAddInput.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            commitOwnerInput();
          }
        });
        ownerAddInput.addEventListener('input', function () {
          if (String(ownerAddInput.value || '').trim()) setDirty(true);
        });
      }

      async function apiPost(path, body) {
        var res = await fetch(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-csrf-token': CSRF },
          body: JSON.stringify(body || {})
        });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok) throw new Error(data.error || ('Request failed (' + res.status + ')'));
        return data;
      }

      function normProvider(raw) {
        try { return JSON.stringify(JSON.parse(String(raw || ''))); } catch (_) { return String(raw || '').trim(); }
      }

      document.getElementById('settings-form').addEventListener('submit', async function (ev) {
        ev.preventDefault();
        if (!commitOwnerInput()) return;
        var eff = (state.config && state.config.effective) || {};
        var patch = {};
        var vAuthors = document.getElementById('f-authors').value;
        var vDiagrams = document.getElementById('f-diagrams').checked ? 'on' : 'off';
        var vBranch = document.getElementById('f-branch').value;
        var vAdminUsers = document.getElementById('f-admin-users').value;
        var vWebhook = document.getElementById('f-webhook').value;
        var vWeeklyDigest = document.getElementById('f-weekly-digest').value;
        var vAllowedOwners = serializeAllowedOwners();

        if (selectedCheck !== (eff.CHECK || 'info')) patch.CHECK = selectedCheck;
        if (vAuthors.trim() !== String(eff.REVIEW_AUTHORS || '').trim()) patch.REVIEW_AUTHORS = vAuthors;
        if (!allowedOwnersInvalidRaw && vAllowedOwners !== String(eff.ALLOWED_OWNERS || '').trim()) {
          patch.ALLOWED_OWNERS = vAllowedOwners;
        }
        if (vDiagrams !== (eff.DIAGRAMS || 'off')) patch.DIAGRAMS = vDiagrams;
        if (vBranch.trim() !== String(eff.DIAGRAM_BRANCH || '').trim()) patch.DIAGRAM_BRANCH = vBranch;
        if (vAdminUsers.trim() !== String(eff.ADMIN_USERS || '').trim()) patch.ADMIN_USERS = vAdminUsers;
        if (vWebhook.trim() !== String(eff.NOTIFY_WEBHOOK || '').trim()) patch.NOTIFY_WEBHOOK = vWebhook;
        if (String(vWeeklyDigest || 'off').trim().toLowerCase() !== String(eff.WEEKLY_DIGEST || 'off').trim().toLowerCase()) {
          patch.WEEKLY_DIGEST = vWeeklyDigest;
        }

        var legacyWorkerModel = extractLegacyWorkerModel(eff.PROVIDER);
        var effPrimaryStr = String(eff.REVIEW_MODEL || '').trim() || legacyWorkerModel || 'anthropic:claude-sonnet-5-5';
        var effPm = splitModel(effPrimaryStr);
        var vPrimaryModel = joinModel(selectedAiProvider, getPrimaryModelId());
        if (vPrimaryModel !== joinModel(effPm.provider, effPm.id)) {
          patch.REVIEW_MODEL = vPrimaryModel;
          if (legacyWorkerModel && selectedMode !== 'custom') {
            providerDirty = true;
          }
        }
        var rrVer = document.getElementById('rr-verify');
        if (rrVer && String(rrVer.value || 'blocking') !== String(eff.REVIEW_VERIFY || 'blocking')) {
          patch.REVIEW_VERIFY = rrVer.value;
        }
        var rrVerMod = document.getElementById('rr-verify-model');
        if (rrVerMod && String(rrVerMod.value || '').trim() !== String(eff.REVIEW_VERIFY_MODEL || '').trim()) {
          patch.REVIEW_VERIFY_MODEL = rrVerMod.value;
        }
        var rrDia = document.getElementById('rr-diagram');
        if (rrDia && String(rrDia.value || 'off') !== String(eff.REVIEW_DIAGRAM || 'off')) {
          patch.REVIEW_DIAGRAM = rrDia.value;
        }
        var rrDiaMod = document.getElementById('rr-diagram-model');
        if (rrDiaMod && String(rrDiaMod.value || '').trim() !== String(eff.REVIEW_DIAGRAM_MODEL || '').trim()) {
          patch.REVIEW_DIAGRAM_MODEL = rrDiaMod.value;
        }
        var rrSteps = document.getElementById('rr-max-steps');
        if (rrSteps && String(rrSteps.value || '').trim() !== String(eff.REVIEW_MAX_STEPS || '40').trim()) {
          patch.REVIEW_MAX_STEPS = rrSteps.value;
        }

        if (providerDirty) {
          var builtProvider;
          try {
            builtProvider = buildProviderFromForm(Boolean(patch.REVIEW_MODEL));
          } catch (err) {
            showBanner(err.message, true);
            return;
          }
          if (normProvider(builtProvider) !== normProvider(eff.PROVIDER)) {
            patch.PROVIDER = builtProvider;
            if (!patch.REVIEW_MODEL && !String(eff.REVIEW_MODEL || '').trim() && legacyWorkerModel && !extractLegacyWorkerModel(builtProvider)) {
              patch.REVIEW_MODEL = vPrimaryModel;
            }
          }
        }

        var keys = {};
        var baseUrls = {};
        document.querySelectorAll('[data-ai-key]').forEach(function (el) {
          var k = el.getAttribute('data-ai-key');
          var val = String(el.value || '').trim();
          if (k && val) keys[k] = val;
        });
        document.querySelectorAll('[data-ai-url]').forEach(function (el) {
          var k = el.getAttribute('data-ai-url');
          var val = String(el.value || '').trim();
          if (k && val !== String(eff[k] || '').trim()) baseUrls[k] = val;
        });

        var settingsPayload = Object.assign({}, patch);
        var activeHttpUrl = selectedMode === 'http'
          ? normalizeEndpointUrl(document.getElementById('http-url').value)
          : (selectedMode === 'cascade' && document.getElementById('c-use-http').checked
            ? normalizeEndpointUrl(document.getElementById('c-http-url').value)
            : '');
        var hasPendingHttpAuth = false;
        if (pendingHttpRunnerToken && activeHttpUrl && activeHttpUrl === normalizeEndpointUrl(pendingHttpRunnerToken.url)) {
          settingsPayload.httpRunnerToken = pendingHttpRunnerToken.token;
          hasPendingHttpAuth = true;
        }

        var hasAiChanges = Object.keys(keys).length > 0 || Object.keys(baseUrls).length > 0;
        var hasSettingsChanges = Object.keys(patch).length > 0 || hasPendingHttpAuth;
        if (!hasAiChanges && !hasSettingsChanges) {
          showBanner('No changes to save.', false);
          return;
        }

        var btn = document.getElementById('btn-save');
        btn.disabled = true;
        var aiSaved = false;
        try {
          if (hasAiChanges) {
            var aiData = await apiPost('/admin/api/ai-secrets', { keys: keys, baseUrls: baseUrls });
            if (aiData.config) state.config = aiData.config;
            if (aiData.aiSecrets) state.aiSecrets = aiData.aiSecrets;
            draftAiKeys = {};
            draftAiUrls = {};
            fetchedModelsCache = {};
            aiSaved = true;
          }
          if (hasSettingsChanges) {
            var cfgData = await apiPost('/admin/api/settings', settingsPayload);
            if (cfgData.config) state.config = cfgData.config;
            if (hasPendingHttpAuth) {
              pendingHttpRunnerToken = null;
            }
            analyticsState.loaded = false;
          }
          renderConfigForm();
          showBanner('Settings saved and applied.', false);
        } catch (err) {
          if (aiSaved) renderAiProviders();
          showBanner(err.message, true);
        } finally {
          btn.disabled = false;
        }
      });

      document.getElementById('btn-reset').addEventListener('click', async function () {
        if (!window.confirm('Reset all settings and saved AI API keys back to server defaults?')) return;
        var btn = document.getElementById('btn-reset');
        btn.disabled = true;
        try {
          var data = await apiPost('/admin/api/reset', {});
          if (data.config) state.config = data.config;
          if (data.aiSecrets) state.aiSecrets = data.aiSecrets;
          expandedEndpoints = {};
          draftAiKeys = {};
          draftAiUrls = {};
          fetchedModelsCache = {};
          pendingHttpRunnerToken = null;
          renderConfigForm();
          showBanner('All settings reset to defaults.', false);
        } catch (err) {
          showBanner(err.message, true);
        } finally {
          btn.disabled = false;
        }
      });

      document.getElementById('btn-refresh').addEventListener('click', async function () {
        var btn = document.getElementById('btn-refresh');
        btn.disabled = true;
        try {
          var res = await fetch('/admin/api/state', { cache: 'no-store' });
          if (res.status === 401) { window.location.reload(); return; }
          var data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Refresh failed');
          state = data;
          expandedEndpoints = {};
          draftAiKeys = {};
          draftAiUrls = {};
          fetchedModelsCache = {};
          renderStatus();
          renderSystem();
          renderConfigForm();
          showBanner('Refreshed.', false);
        } catch (err) {
          showBanner(err.message, true);
        } finally {
          btn.disabled = false;
        }
      });

      document.getElementById('btn-reconcile').addEventListener('click', async function () {
        var btn = document.getElementById('btn-reconcile');
        btn.disabled = true;
        try {
          var data = await apiPost('/admin/api/reconcile', {});
          if (data.status) state.status = data.status;
          renderStatus();
          showBanner('Scan complete — ' + (data.created || 0) + ' review(s) queued.', false);
        } catch (err) {
          showBanner(err.message, true);
        } finally {
          btn.disabled = false;
        }
      });

      renderStatus();
      renderSystem();
      renderConfigForm();
    })();
  </script>
</body></html>`;
}

export interface AdminHubStub {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

export async function handleAdmin(
  req: Request,
  env: WorkerEnvVars,
  hub: AdminHubStub,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  if (String(env.ADMIN_ENABLED || '').trim().toLowerCase() === 'off') {
    return new Response('not found', { status: 404 });
  }

  if (!hasOAuthClient(env)) return new Response('not found', { status: 404 });
  const effectiveAdminUsers = await fetchEffectiveAdminUsers(env, hub);
  if (!isGitHubOAuthEnabled(env, effectiveAdminUsers)) return new Response('not found', { status: 404 });

  const url = new URL(req.url);
  const path = url.pathname === '/admin/' ? '/admin' : url.pathname;
  const isHttps = url.protocol === 'https:';
  const loginPage = (error?: string, status = 200, headers?: Record<string, string>): Response =>
    htmlResponse(renderLoginPage({ error }), { status, headers });

  if (path === '/admin/oauth/login') {
    if (req.method !== 'GET') return new Response('method not allowed', { status: 405 });
    if (!checkSameOrigin(req, url)) return new Response('forbidden', { status: 403 });
    const dest = (req.headers.get('sec-fetch-dest') || '').toLowerCase();
    if (dest && dest !== 'document') return new Response('forbidden', { status: 403 });
    const state = randomHex(16);
    const authorizeUrl = new URL('/login/oauth/authorize', GITHUB_WEB_ORIGIN);
    authorizeUrl.searchParams.set('client_id', (env.GITHUB_OAUTH_CLIENT_ID || '').trim());
    authorizeUrl.searchParams.set('redirect_uri', `${url.origin}/admin/oauth/callback`);
    authorizeUrl.searchParams.set('state', state);
    return new Response(null, {
      status: 302,
      headers: securityHeaders({
        location: authorizeUrl.toString(),
        'set-cookie': oauthStateCookieHeader(state, isHttps, OAUTH_STATE_TTL_SEC),
      }),
    });
  }

  if (path === '/admin/oauth/callback') {
    if (req.method !== 'GET') return new Response('method not allowed', { status: 405 });

    const state = url.searchParams.get('state') || '';
    const cookieState = readCookie(req, OAUTH_STATE_COOKIE);
    if (!state || !cookieState || !safeEqual(state, cookieState)) {
      return loginPage('GitHub sign-in session expired or state mismatch. Please try again.', 400);
    }

    const clearStateCookie = oauthStateCookieHeader('', isHttps, 0);
    const ghError = url.searchParams.get('error') || '';
    if (ghError) {
      const msg = ghError === 'access_denied'
        ? 'GitHub sign-in was cancelled.'
        : 'GitHub sign-in failed. Please try again.';
      return loginPage(msg, 400, { 'set-cookie': clearStateCookie });
    }

    const code = url.searchParams.get('code') || '';
    if (!OAUTH_CODE_RE.test(code)) {
      return loginPage('Missing or malformed GitHub OAuth code.', 400, { 'set-cookie': clearStateCookie });
    }

    const clientId = (env.GITHUB_OAUTH_CLIENT_ID || '').trim();
    const clientSecret = (env.GITHUB_OAUTH_CLIENT_SECRET || '').trim();
    let tokenRes: Response;
    try {
      tokenRes = await fetchFn(`${GITHUB_WEB_ORIGIN}/login/oauth/access_token`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'user-agent': 'litecr',
        },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: `${url.origin}/admin/oauth/callback`,
        }),
      });
    } catch {
      return loginPage('Could not reach GitHub OAuth endpoint. Please try again.', 502, { 'set-cookie': clearStateCookie });
    }

    if (!tokenRes.ok) {
      return loginPage(`GitHub OAuth token exchange failed (${tokenRes.status}).`, 502, { 'set-cookie': clearStateCookie });
    }

    let tokenData: { access_token?: unknown; error?: unknown };
    try {
      tokenData = await tokenRes.json() as { access_token?: unknown; error?: unknown };
    } catch {
      return loginPage('GitHub returned malformed OAuth token response.', 502, { 'set-cookie': clearStateCookie });
    }

    if (typeof tokenData.access_token !== 'string' || !tokenData.access_token) {
      const codeErr = typeof tokenData.error === 'string' ? tokenData.error : '';
      const msg = codeErr === 'incorrect_client_credentials'
        ? 'GitHub OAuth credentials rejected. Check GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET.'
        : codeErr === 'bad_verification_code'
          ? 'GitHub sign-in code expired or was already used. Please try again.'
          : 'GitHub OAuth token exchange failed. Please try again.';
      return loginPage(msg, codeErr === 'bad_verification_code' ? 401 : 502, { 'set-cookie': clearStateCookie });
    }

    const api = (env.GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
    let userRes: Response;
    try {
      userRes = await fetchFn(`${api}/user`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${tokenData.access_token}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'litecr',
          'x-github-api-version': '2022-11-28',
        },
      });
    } catch {
      return loginPage('Could not reach GitHub API to verify your account.', 502, { 'set-cookie': clearStateCookie });
    }

    if (!userRes.ok) {
      return loginPage(`GitHub user lookup failed (${userRes.status}).`, 502, { 'set-cookie': clearStateCookie });
    }

    let userData: { login?: unknown };
    try {
      userData = await userRes.json() as { login?: unknown };
    } catch {
      return loginPage('GitHub returned malformed user profile.', 502, { 'set-cookie': clearStateCookie });
    }

    const rawLogin = typeof userData.login === 'string' ? userData.login.trim() : '';
    const normLogin = rawLogin.toLowerCase();
    if (!normLogin || !GITHUB_LOGIN_RE.test(normLogin)) {
      return loginPage('GitHub returned an invalid user login.', 502, { 'set-cookie': clearStateCookie });
    }

    if (!effectiveAdminUsers.includes(normLogin)) {
      return loginPage(
        `GitHub account @${rawLogin} is not authorized. Add it to ADMIN_USERS in your Worker config or /admin Runtime Settings.`,
        403,
        { 'set-cookie': clearStateCookie },
      );
    }

    const oauthSession = await createOAuthSessionCookieValue(clientSecret, normLogin);
    const headers = new Headers(securityHeaders({ location: '/admin' }));
    headers.append('set-cookie', clearStateCookie);
    headers.append('set-cookie', sessionCookieHeader(oauthSession.value, isHttps, SESSION_TTL_SEC));
    return new Response(null, { status: 303, headers });
  }

  const session = await resolveAdminSession(req, env, effectiveAdminUsers);

  if (path === '/admin/logout') {
    if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
    if (!checkSameOrigin(req, url)) return new Response('forbidden', { status: 403 });
    if (session) {
      let submitted = '';
      try {
        const form = await req.formData();
        submitted = String(form.get('csrf') ?? '');
      } catch {}
      const expected = await deriveCsrfToken(session.signingKey, session.nonce);
      if (!safeEqual(submitted, expected)) return new Response('invalid csrf token', { status: 403 });
    }
    return new Response(null, {
      status: 303,
      headers: securityHeaders({
        location: '/admin',
        'set-cookie': sessionCookieHeader('', isHttps, 0),
      }),
    });
  }

  if (path === '/admin') {
    if (req.method !== 'GET') return new Response('method not allowed', { status: 405 });
    if (!session) {
      return loginPage();
    }
    const hubRes = await hub.fetch('https://hub/admin/state', { method: 'GET' });
    if (!hubRes.ok) {
      return loginPage(`Hub state error (${hubRes.status}). Check Worker configuration.`, 502);
    }
    const hubState = await hubRes.json() as AdminHubState;
    const aiSecrets = Array.isArray(hubState.aiSecrets) ? hubState.aiSecrets : aiSecretStatus(env, {});
    const csrf = await deriveCsrfToken(session.signingKey, session.nonce);
    const cspNonce = randomHex(16);
    return htmlResponse(
      renderDashboardPage({
        state: hubState,
        secrets: secretStatus(env),
        aiSecrets,
        authLabel: session.label,
        authUser: session.login,
        csrf,
      }, cspNonce),
      { cspNonce },
    );
  }

  if (path === '/admin/api/state') {
    if (req.method !== 'GET') return jsonResponse({ error: 'method not allowed' }, 405);
    if (!session) return jsonResponse({ error: 'unauthorized' }, 401);
    const hubRes = await hub.fetch('https://hub/admin/state', { method: 'GET' });
    if (!hubRes.ok) return jsonResponse({ error: `hub returned ${hubRes.status}` }, 502);
    const hubState = await hubRes.json() as AdminHubState;
    const aiSecrets = Array.isArray(hubState.aiSecrets) ? hubState.aiSecrets : aiSecretStatus(env, {});
    return jsonResponse({
      status: hubState.status,
      config: hubState.config,
      secrets: secretStatus(env),
      aiSecrets,
      authLabel: session.label,
      authUser: session.login,
    });
  }

  if (path === '/admin/api/analytics' || path === '/admin/api/analytics.csv') {
    if (req.method !== 'GET') return jsonResponse({ error: 'method not allowed' }, 405);
    if (!session) return jsonResponse({ error: 'unauthorized' }, 401);
    const hubParams = new URLSearchParams();
    const rawDays = url.searchParams.get('days');
    if (rawDays !== null && rawDays !== '') {
      const n = Number(rawDays);
      if (!Number.isFinite(n) || n < 0 || n > 365) {
        return jsonResponse({ error: 'days must be an integer between 0 and 365' }, 400);
      }
      hubParams.set('days', String(Math.round(n)));
    }
    const repoParam = (url.searchParams.get('repo') || '').trim();
    const authorParam = (url.searchParams.get('author') || '').trim();
    const agentParam = (url.searchParams.get('agent') || '').trim();
    if (repoParam) hubParams.set('repo', repoParam);
    if (authorParam) hubParams.set('author', authorParam);
    if (agentParam) hubParams.set('agent', agentParam);
    if (path === '/admin/api/analytics.csv') hubParams.set('limit', '0');

    const qs = hubParams.toString();
    const hubRes = await hub.fetch(`https://hub/admin/analytics${qs ? `?${qs}` : ''}`, { method: 'GET' });
    if (!hubRes.ok) return jsonResponse({ error: `hub returned ${hubRes.status}` }, 502);
    const data = await hubRes.json() as AnalyticsResponse;
    if (path === '/admin/api/analytics.csv') {
      const daysLabel = data.days > 0 ? `${data.days}d` : 'all';
      return new Response(serializeAnalyticsCsv(data.prs || []), {
        status: 200,
        headers: securityHeaders({
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="litecr-pr-analytics-${daysLabel}.csv"`,
        }),
      });
    }
    return jsonResponse(data);
  }

  if (path === '/admin/api/analytics/digest' && req.method === 'GET') {
    if (!session) return jsonResponse({ error: 'unauthorized' }, 401);
    const hubParams = new URLSearchParams();
    const rawDays = url.searchParams.get('days');
    if (rawDays !== null && rawDays !== '') {
      const n = Number(rawDays);
      if (!Number.isFinite(n) || n < 0 || n > 365) {
        return jsonResponse({ error: 'days must be an integer between 0 and 365' }, 400);
      }
      hubParams.set('days', String(Math.round(n)));
    }
    const repoParam = (url.searchParams.get('repo') || '').trim();
    if (repoParam) hubParams.set('repo', repoParam);
    hubParams.set('dashboardUrl', `${url.origin}/admin`);
    const hubRes = await hub.fetch(`https://hub/admin/analytics/digest?${hubParams.toString()}`, { method: 'GET' });
    if (!hubRes.ok) return jsonResponse({ error: `hub returned ${hubRes.status}` }, 502);
    const text = await hubRes.text();
    return new Response(text, {
      status: hubRes.status,
      headers: securityHeaders({ 'content-type': 'application/json; charset=utf-8' }),
    });
  }

  if (
    path === '/admin/api/settings' ||
    path === '/admin/api/ai-secrets' ||
    path === '/admin/api/models' ||
    path === '/admin/api/verify-http-runner' ||
    path === '/admin/api/reset' ||
    path === '/admin/api/reconcile' ||
    path === '/admin/api/analytics/backfill' ||
    path === '/admin/api/analytics/digest'
  ) {
    if (req.method !== 'POST') return jsonResponse({ error: 'method not allowed' }, 405);
    if (!checkSameOrigin(req, url)) return jsonResponse({ error: 'cross-origin request blocked' }, 403);
    if (!session) return jsonResponse({ error: 'unauthorized' }, 401);
    const expectedCsrf = await deriveCsrfToken(session.signingKey, session.nonce);
    const headerCsrf = req.headers.get('x-csrf-token') || '';
    let bodyObj: Record<string, unknown> = {};
    if (
      path === '/admin/api/settings' ||
      path === '/admin/api/ai-secrets' ||
      path === '/admin/api/models' ||
      path === '/admin/api/verify-http-runner' ||
      path === '/admin/api/analytics/backfill' ||
      path === '/admin/api/analytics/digest'
    ) {
      try {
        const parsed = await req.json();
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return jsonResponse({ error: 'Request body must be a JSON object' }, 400);
        }
        bodyObj = parsed as Record<string, unknown>;
      } catch {
        if (
          path !== '/admin/api/analytics/backfill' &&
          path !== '/admin/api/analytics/digest'
        ) {
          return jsonResponse({ error: 'Invalid JSON body' }, 400);
        }
      }
    }
    const csrf = headerCsrf || (typeof bodyObj.csrf === 'string' ? bodyObj.csrf : '');
    if (!safeEqual(csrf, expectedCsrf)) return jsonResponse({ error: 'invalid csrf token' }, 403);

    if (path === '/admin/api/models') {
      const modelsPayload: Record<string, unknown> = {
        provider: typeof bodyObj.provider === 'string' ? bodyObj.provider : '',
      };
      if (typeof bodyObj.apiKey === 'string') modelsPayload.apiKey = bodyObj.apiKey;
      if (typeof bodyObj.baseUrl === 'string') modelsPayload.baseUrl = bodyObj.baseUrl;
      const modelsRes = await hub.fetch('https://hub/admin/models', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(modelsPayload),
      });
      const text = await modelsRes.text();
      return new Response(text, {
        status: modelsRes.status,
        headers: securityHeaders({ 'content-type': 'application/json; charset=utf-8' }),
      });
    }

    if (path === '/admin/api/verify-http-runner') {
      const verifyRes = await hub.fetch('https://hub/admin/verify-http-runner', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: typeof bodyObj.url === 'string' ? bodyObj.url : '',
          ...(typeof bodyObj.token === 'string' && bodyObj.token.trim() ? { token: bodyObj.token } : {}),
          ...(url.protocol === 'https:' ? { workerOrigin: url.origin } : {}),
        }),
      });
      const text = await verifyRes.text();
      return new Response(text, {
        status: verifyRes.status,
        headers: securityHeaders({ 'content-type': 'application/json; charset=utf-8' }),
      });
    }

    if (path === '/admin/api/analytics/digest') {
      const rawDays = bodyObj.days !== undefined ? Number(bodyObj.days) : 7;
      if (!Number.isFinite(rawDays) || rawDays < 0 || rawDays > 365) {
        return jsonResponse({ error: 'days must be an integer between 0 and 365' }, 400);
      }
      const days = Math.round(rawDays);
      const repo = typeof bodyObj.repo === 'string' ? bodyObj.repo.trim() : '';
      const digRes = await hub.fetch('https://hub/admin/analytics/digest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ days, ...(repo ? { repo } : {}), dashboardUrl: `${url.origin}/admin` }),
      });
      const text = await digRes.text();
      return new Response(text, {
        status: digRes.status,
        headers: securityHeaders({ 'content-type': 'application/json; charset=utf-8' }),
      });
    }

    if (path === '/admin/api/analytics/backfill') {
      const rawDays = bodyObj.days !== undefined ? Number(bodyObj.days) : 30;
      const days = Number.isFinite(rawDays) ? Math.max(1, Math.min(90, Math.round(rawDays))) : 30;
      const bfRes = await hub.fetch('https://hub/admin/analytics/backfill', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ days }),
      });
      const text = await bfRes.text();
      return new Response(text, {
        status: bfRes.status,
        headers: securityHeaders({ 'content-type': 'application/json; charset=utf-8' }),
      });
    }

    if (path === '/admin/api/reconcile') {
      const recRes = await hub.fetch('https://hub/reconcile', { method: 'POST' });
      if (!recRes.ok) return jsonResponse({ error: `reconcile failed (${recRes.status})` }, 502);
      const recData = await recRes.json() as { created?: number };
      const stRes = await hub.fetch('https://hub/admin/state', { method: 'GET' });
      const hubState = stRes.ok ? (await stRes.json() as AdminHubState) : null;
      return jsonResponse({
        created: recData.created ?? 0,
        ...(hubState ? { status: hubState.status } : {}),
      });
    }

    if (path === '/admin/api/ai-secrets') {
      const hubRes = await hub.fetch('https://hub/admin/ai-secrets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(bodyObj.keys !== undefined ? { keys: bodyObj.keys } : {}),
          ...(bodyObj.baseUrls !== undefined ? { baseUrls: bodyObj.baseUrls } : {}),
        }),
      });
      const text = await hubRes.text();
      return new Response(text, {
        status: hubRes.status,
        headers: securityHeaders({ 'content-type': 'application/json; charset=utf-8' }),
      });
    }

    const actorLogin = session.auth === 'github' ? session.login : null;
    const workerOrigin = url.protocol === 'https:' ? url.origin : '';
    let hubPayload: Record<string, unknown>;
    if (path === '/admin/api/reset') {
      hubPayload = { reset: true, actorLogin, ...(workerOrigin ? { workerOrigin } : {}) };
    } else {
      const { httpRunnerToken, csrf: _csrf, ...patchFields } = bodyObj;
      hubPayload = {
        patch: patchFields,
        actorLogin,
        ...(workerOrigin ? { workerOrigin } : {}),
        ...(typeof httpRunnerToken === 'string' && httpRunnerToken.trim() ? { httpRunnerToken } : {}),
      };
    }
    const hubRes = await hub.fetch('https://hub/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(hubPayload),
    });
    const text = await hubRes.text();
    return new Response(text, {
      status: hubRes.status,
      headers: securityHeaders({ 'content-type': 'application/json; charset=utf-8' }),
    });
  }

  return new Response('not found', { status: 404 });
}
