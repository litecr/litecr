// Built-in self-hosted Settings & Status Panel (/admin) backed by the Hub Durable Object.
// Disabled (404) unless ADMIN_TOKEN / RUNNER_TOKEN or GitHub OAuth (GITHUB_OAUTH_CLIENT_ID +
// GITHUB_OAUTH_CLIENT_SECRET + ADMIN_USERS) is configured (and ADMIN_ENABLED !== 'off').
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

const SESSION_COOKIE = 'litecr_admin_session';
const OAUTH_STATE_COOKIE = 'litecr_admin_oauth_state';
const SESSION_TTL_SEC = 12 * 3600;
const OAUTH_STATE_TTL_SEC = 600;
const COOKIE_RE = /^(\d{1,12})\.([0-9a-f]{32})\.([0-9a-f]{64})$/;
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
    githubApi: string;
    oauthClientId?: string;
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

export function adminSecret(env: WorkerEnvVars): string {
  return (env.ADMIN_TOKEN || '').trim() || (env.RUNNER_TOKEN || '').trim();
}

export function adminAuthSource(env: WorkerEnvVars): 'ADMIN_TOKEN' | 'RUNNER_TOKEN' | 'none' {
  if ((env.ADMIN_TOKEN || '').trim()) return 'ADMIN_TOKEN';
  if ((env.RUNNER_TOKEN || '').trim()) return 'RUNNER_TOKEN';
  return 'none';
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

function isGitHubOAuthPartial(env: WorkerEnvVars, oauthEnabled: boolean): boolean {
  if (oauthEnabled) return false;
  return Boolean(
    (env.GITHUB_OAUTH_CLIENT_ID || '').trim() ||
    (env.GITHUB_OAUTH_CLIENT_SECRET || '').trim() ||
    (env.ADMIN_USERS || '').trim(),
  );
}

export function isAdminEnabled(env: WorkerEnvVars): boolean {
  if (String(env.ADMIN_ENABLED || '').trim().toLowerCase() === 'off') return false;
  return Boolean(adminSecret(env) || isGitHubOAuthEnabled(env));
}

export function canRouteAdmin(env: WorkerEnvVars): boolean {
  if (String(env.ADMIN_ENABLED || '').trim().toLowerCase() === 'off') return false;
  return Boolean(adminSecret(env) || hasOAuthClient(env));
}

export function secretStatus(env: WorkerEnvVars): SecretStatusItem[] {
  const has = (v?: string): boolean => Boolean((v || '').trim());
  return [
    { name: 'GITHUB_APP_PRIVATE_KEY', group: 'github', configured: has(env.GITHUB_APP_PRIVATE_KEY), note: 'GitHub App PEM key' },
    { name: 'GITHUB_WEBHOOK_SECRET', group: 'github', configured: has(env.GITHUB_WEBHOOK_SECRET), note: 'Webhook HMAC verification' },
    { name: 'RUNNER_TOKEN', group: 'auth', configured: has(env.RUNNER_TOKEN), note: 'Runner WS & API auth' },
    { name: 'ADMIN_TOKEN', group: 'auth', configured: has(env.ADMIN_TOKEN), note: 'Dedicated panel password (optional)' },
    { name: 'GITHUB_OAUTH_CLIENT_SECRET', group: 'auth', configured: has(env.GITHUB_OAUTH_CLIENT_SECRET), note: 'GitHub App Client Secret for /admin OAuth (optional)' },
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

export async function createSessionCookieValue(
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<{ value: string; nonce: string; exp: number }> {
  const exp = nowSec + SESSION_TTL_SEC;
  const nonce = randomHex(16);
  const sig = await hmacHex(secret, enc.encode(`litecr-admin-v1:${exp}:${nonce}`));
  return { value: `${exp}.${nonce}.${sig}`, nonce, exp };
}

export async function verifySessionCookieValue(
  cookieVal: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<{ nonce: string; exp: number } | null> {
  const m = COOKIE_RE.exec(cookieVal);
  if (!m) return null;
  const exp = Number(m[1]);
  const nonce = m[2]!;
  const sig = m[3]!;
  if (!Number.isSafeInteger(exp) || exp <= nowSec) return null;
  const expected = await hmacHex(secret, enc.encode(`litecr-admin-v1:${exp}:${nonce}`));
  if (!safeEqual(sig, expected)) return null;
  return { nonce, exp };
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
  auth: 'token' | 'github';
  label: string;
  login: string | null;
  nonce: string;
  exp: number;
  signingKey: string;
}

async function fetchEffectiveAdminUsers(env: WorkerEnvVars, hub: AdminHubStub): Promise<string[]> {
  if (!hasOAuthClient(env)) return adminGitHubUsers(env);
  try {
    const res = await hub.fetch('https://hub/admin/auth-config', { method: 'GET' });
    if (res.status === 404) return adminGitHubUsers(env);
    if (!res.ok) return [];
    const data = await res.json() as { hasOverride?: boolean; adminUsers?: unknown };
    if (!data.hasOverride) return adminGitHubUsers(env);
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
  const tokenSecret = adminSecret(env);
  if (tokenSecret) {
    const verified = await verifySessionCookieValue(cookieVal, tokenSecret);
    if (verified) {
      return {
        auth: 'token',
        label: adminAuthSource(env),
        login: null,
        nonce: verified.nonce,
        exp: verified.exp,
        signingKey: tokenSecret,
      };
    }
  }
  if (isGitHubOAuthEnabled(env, effectiveAdminUsers)) {
    const oauthSecret = (env.GITHUB_OAUTH_CLIENT_SECRET || '').trim();
    const verified = await verifyOAuthSessionCookieValue(cookieVal, oauthSecret, effectiveAdminUsers);
    if (verified) {
      return {
        auth: 'github',
        label: `GitHub @${verified.login}`,
        login: verified.login,
        nonce: verified.nonce,
        exp: verified.exp,
        signingKey: oauthSecret,
      };
    }
  }
  return null;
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
    --bg: #0b0f17; --surface: #111827; --surface2: #0f172a; --border: #243045;
    --fg: #f1f5f9; --muted: #94a3b8; --accent: #10b981; --accent-fg: #052e1f;
    --cyan: #06b6d4; --warn: #f59e0b; --danger: #f87171; --ok: #34d399;
    --badge-env: rgba(148,163,184,0.16); --badge-ov: rgba(16,185,129,0.18);
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f8fafc; --surface: #ffffff; --surface2: #f1f5f9; --border: #cbd5e1;
      --fg: #0f172a; --muted: #475569; --accent: #059669; --accent-fg: #ffffff;
      --cyan: #0891b2; --warn: #d97706; --danger: #dc2626; --ok: #059669;
      --badge-env: rgba(100,116,139,0.12); --badge-ov: rgba(5,150,105,0.14);
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--fg); }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 24px 16px 56px; }
  .login-wrap { max-width: 440px; min-height: 100vh; margin: 0 auto; padding: 24px 16px; display: flex; align-items: center; justify-content: center; }
  .login-wrap > .card { width: 100%; margin-bottom: 0; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 20px; margin-bottom: 16px; }
  .topbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 18px; }
  .brand { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .brand h1 { margin: 0; font-size: 22px; letter-spacing: -0.02em; }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .pill { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--badge-env); color: var(--muted); }
  .pill-ok { background: var(--badge-ov); color: var(--ok); }
  .pill-warn { background: rgba(245,158,11,0.18); color: var(--warn); }
  .pill-err { background: rgba(248,113,113,0.18); color: var(--danger); }
  .pill-cyan { background: rgba(6,182,212,0.16); color: var(--cyan); }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 8px 14px; border-radius: 8px; border: 1px solid transparent; background: var(--accent); color: #fff; font-weight: 600; font-size: 13px; cursor: pointer; text-decoration: none; }
  .btn:hover:not(:disabled) { opacity: 0.92; }
  .btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .btn-sec { background: transparent; color: var(--fg); border-color: var(--border); }
  .btn-sec:hover:not(:disabled) { background: var(--surface2); }
  .btn-danger { background: transparent; color: var(--danger); border-color: rgba(248,113,113,0.45); }
  .btn-danger:hover:not(:disabled) { background: rgba(248,113,113,0.1); }
  .btn-sm { padding: 5px 10px; font-size: 12px; }
  .btn-gh { width: 100%; padding: 10px 14px; background: #24292f; color: #f8fafc; border-color: #3d444d; font-size: 14px; }
  .btn-gh:hover { background: #2f363d; opacity: 1; }
  @media (prefers-color-scheme: light) {
    .btn-gh { background: #1f2328; color: #ffffff; border-color: #1f2328; }
    .btn-gh:hover { background: #32383f; }
  }
  .divider { display: flex; align-items: center; gap: 10px; margin: 16px 0; color: var(--muted); font-size: 12px; }
  .divider::before, .divider::after { content: ''; flex: 1; height: 1px; background: var(--border); }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px; margin-bottom: 16px; }
  .kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
  .kpi-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .kpi-val { font-size: 24px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
  .grid-main { display: grid; grid-template-columns: 1.45fr 1fr; gap: 16px; align-items: start; }
  @media (max-width: 860px) { .grid-main { grid-template-columns: 1fr; } }
  h2 { margin: 0 0 6px; font-size: 16px; }
  .sub { margin: 0 0 14px; font-size: 13px; color: var(--muted); }
  .field { margin-bottom: 14px; }
  .field-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 5px; }
  label { font-weight: 600; font-size: 13px; }
  input[type=text], input[type=password], select, textarea {
    width: 100%; padding: 9px 11px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--surface2); color: var(--fg); font: 13px ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  select { font-family: inherit; }
  textarea { min-height: 150px; resize: vertical; line-height: 1.45; }
  .hint { font-size: 12px; color: var(--muted); margin-top: 4px; }
  .presets { display: flex; gap: 6px; flex-wrap: wrap; margin: 6px 0 8px; }
  .row-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  @media (max-width: 560px) { .row-2 { grid-template-columns: 1fr; } }
  .secret-list { list-style: none; margin: 0; padding: 0; }
  .secret-item { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 8px 0; border-bottom: 1px solid var(--border); font-size: 13px; }
  .secret-item:last-child { border-bottom: none; }
  .secret-name { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; font-weight: 600; }
  .secret-note { font-size: 12px; color: var(--muted); }
  .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; background: var(--muted); }
  .dot-ok { background: var(--ok); }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); white-space: nowrap; }
  td.mono, code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .detail-cell { max-width: 280px; word-break: break-word; color: var(--muted); font-size: 12px; }
  .banner { display: none; padding: 10px 14px; border-radius: 8px; margin-bottom: 14px; font-size: 13px; font-weight: 500; }
  .banner.show { display: block; }
  .banner-ok { background: var(--badge-ov); color: var(--ok); border: 1px solid rgba(16,185,129,0.35); }
  .banner-err { background: rgba(248,113,113,0.14); color: var(--danger); border: 1px solid rgba(248,113,113,0.35); }
  .err { color: var(--danger); font-weight: 600; font-size: 13px; margin: 0 0 12px; }
  .form-footer { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--border); }
  .empty { padding: 14px 4px; color: var(--muted); font-size: 13px; }
  .inline-form { margin: 0; display: inline; }
  .meta-box { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--border); font-size: 12px; color: var(--muted); display: grid; gap: 6px; }
  .meta-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
  .meta-val { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--fg); font-size: 12px; word-break: break-all; }
  .ai-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
  @media (max-width: 780px) { .ai-grid { grid-template-columns: 1fr; } }
  .ai-card { background: var(--surface2); border: 1px solid var(--border); border-radius: 10px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
  .ai-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; flex-wrap: wrap; }
  .ai-title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-weight: 700; font-size: 14px; }
  .ai-note { font-size: 12px; color: var(--muted); margin: 0; }
  .ai-field { display: flex; flex-direction: column; gap: 5px; }
  .ai-input-row { display: flex; gap: 6px; align-items: center; }
  .ai-input-row input { flex: 1; min-width: 0; }
  .ai-warn { font-size: 12px; color: var(--danger); }
`;

const GITHUB_ICON_SVG = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>';

function renderLoginPage(opts: {
  authSource: 'ADMIN_TOKEN' | 'RUNNER_TOKEN' | 'none';
  oauthEnabled: boolean;
  oauthPartial?: boolean;
  error?: string;
}): string {
  const errHtml = opts.error ? `<p class="err">${escapeHtml(opts.error)}</p>` : '';
  const hasToken = opts.authSource !== 'none';
  const hint = opts.oauthEnabled && !hasToken
    ? 'Sign in with an authorized GitHub account listed in <code>ADMIN_USERS</code>.'
    : opts.oauthEnabled
      ? `Sign in with GitHub or your Worker <code>${escapeHtml(opts.authSource)}</code> secret.`
      : opts.authSource === 'ADMIN_TOKEN'
        ? 'Sign in with your Worker <code>ADMIN_TOKEN</code> secret.'
        : 'Sign in with your Worker <code>RUNNER_TOKEN</code> secret (set <code>ADMIN_TOKEN</code> to use a dedicated password).';

  const oauthBlock = opts.oauthEnabled
    ? `<a class="btn btn-gh" href="/admin/oauth/login">${GITHUB_ICON_SVG}<span>Sign in with GitHub</span></a>`
    : '';
  const dividerBlock = opts.oauthEnabled && hasToken
    ? '<div class="divider">or sign in with token</div>'
    : '';
  const tokenBlock = hasToken
    ? `<form method="POST" action="/admin/login">
          <div class="field">
            <div class="field-head"><label for="token">Access Token</label></div>
            <input id="token" name="token" type="password" required${opts.oauthEnabled ? '' : ' autofocus'} autocomplete="current-password" placeholder="Paste your token…">
          </div>
          <button class="btn" type="submit" style="width:100%">Sign In →</button>
        </form>`
    : '';
  const partialHint = opts.oauthPartial
    ? '<p class="hint" style="margin-top:10px">GitHub OAuth is partially configured: set <code>GITHUB_OAUTH_CLIENT_ID</code>, <code>GITHUB_OAUTH_CLIENT_SECRET</code>, and <code>ADMIN_USERS</code> to enable GitHub sign-in.</p>'
    : '';

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LiteCR Admin — Sign In</title><style>${ADMIN_CSS}</style></head><body>
    <div class="login-wrap">
      <div class="card">
        <div class="brand" style="margin-bottom:8px"><h1>LiteCR Admin</h1><span class="pill pill-cyan">Worker Panel</span></div>
        <p class="sub">${hint}</p>
        ${errHtml}
        ${oauthBlock}
        ${dividerBlock}
        ${tokenBlock}
        ${partialHint}
        <p class="hint" style="margin-top:14px">Session uses an <code>HttpOnly; SameSite=Lax</code> HMAC cookie valid for 12 hours. Rotating your Worker secret or updating <code>ADMIN_USERS</code> immediately invalidates affected sessions.</p>
      </div>
    </div>
  </body></html>`;
}

function renderDashboardPage(payload: {
  state: AdminHubState;
  secrets: SecretStatusItem[];
  aiSecrets: AiSecretStatusItem[];
  authSource: 'ADMIN_TOKEN' | 'RUNNER_TOKEN' | 'none';
  authLabel: string;
  authUser: string | null;
  csrf: string;
}, nonce: string): string {
  const botSlug = payload.state.config.readonly.botSlug || 'litecr';
  const appId = payload.state.config.readonly.appId || 'unset';
  const initialJson = safeJsonForScript({
    status: payload.state.status,
    config: payload.state.config,
    secrets: payload.secrets,
    aiSecrets: payload.aiSecrets,
    authSource: payload.authSource,
    authLabel: payload.authLabel,
    authUser: payload.authUser,
  });
  const authPill = payload.authUser
    ? `<span class="pill pill-ok" id="hdr-auth">@${escapeHtml(payload.authUser)}</span>`
    : `<span class="pill" id="hdr-auth">Auth: ${escapeHtml(payload.authLabel)}</span>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LiteCR Admin — ${escapeHtml(botSlug)}</title><style>${ADMIN_CSS}</style></head><body>
  <div class="wrap">
    <header class="topbar">
      <div class="brand">
        <h1>LiteCR Admin</h1>
        <span class="pill pill-cyan" id="hdr-bot">${escapeHtml(botSlug)}</span>
        <span class="pill" id="hdr-app">App #${escapeHtml(appId)}</span>
        ${authPill}
      </div>
      <div class="actions">
        <button class="btn btn-sec" type="button" id="btn-refresh">Refresh</button>
        <button class="btn btn-sec" type="button" id="btn-reconcile">Run Reconcile</button>
        <form class="inline-form" method="POST" action="/admin/logout">
          <input type="hidden" name="csrf" value="${escapeHtml(payload.csrf)}">
          <button class="btn btn-sec" type="submit">Sign Out</button>
        </form>
      </div>
    </header>

    <div id="banner" class="banner" role="status" aria-live="polite"></div>

    <section class="kpis" id="kpis">
      <div class="kpi"><div class="kpi-label">Online Runners</div><div class="kpi-val" id="kpi-runners">0</div></div>
      <div class="kpi"><div class="kpi-label">Pending</div><div class="kpi-val" id="kpi-pending">0</div></div>
      <div class="kpi"><div class="kpi-label">Assigned</div><div class="kpi-val" id="kpi-assigned">0</div></div>
      <div class="kpi"><div class="kpi-label">Done</div><div class="kpi-val" id="kpi-done">0</div></div>
      <div class="kpi"><div class="kpi-label">Skipped</div><div class="kpi-val" id="kpi-skipped">0</div></div>
      <div class="kpi"><div class="kpi-label">Failed</div><div class="kpi-val" id="kpi-failed">0</div></div>
    </section>

    <div class="grid-main">
      <section class="card">
        <h2>Runtime Settings</h2>
        <p class="sub">Saved in Durable Object SQLite and applied immediately — no <code>wrangler deploy</code> required. Fields matching your <code>wrangler.jsonc</code> default stay inherited (<code>env</code>).</p>
        <form id="settings-form">
          <div class="row-2">
            <div class="field">
              <div class="field-head"><label for="f-check">Check Level (<code>CHECK</code>)</label><span class="pill" id="src-CHECK">env</span></div>
              <select id="f-check" name="CHECK">
                <option value="off">off — Comments only</option>
                <option value="info">info — Neutral Check (default)</option>
                <option value="strict">strict — Failing Check on blockers</option>
                <option value="full">full — Check + Approve / Request Changes</option>
              </select>
            </div>
            <div class="field">
              <div class="field-head"><label for="f-diagrams">PR Diagrams (<code>DIAGRAMS</code>)</label><span class="pill" id="src-DIAGRAMS">env</span></div>
              <select id="f-diagrams" name="DIAGRAMS">
                <option value="off">off — Disabled</option>
                <option value="on">on — Publish SVGs to orphan branch</option>
              </select>
            </div>
          </div>

          <div class="row-2">
            <div class="field">
              <div class="field-head"><label for="f-authors">Review Authors (<code>REVIEW_AUTHORS</code>)</label><span class="pill" id="src-REVIEW_AUTHORS">env</span></div>
              <input id="f-authors" name="REVIEW_AUTHORS" type="text" placeholder="alice, bob (blank = everyone)">
              <div class="hint">Comma-separated GitHub logins for automatic PR reviews.</div>
            </div>
            <div class="field">
              <div class="field-head"><label for="f-branch">Diagram Branch (<code>DIAGRAM_BRANCH</code>)</label><span class="pill" id="src-DIAGRAM_BRANCH">env</span></div>
              <input id="f-branch" name="DIAGRAM_BRANCH" type="text" placeholder="pr-review-bot-assets">
              <div class="hint">Orphan asset branch name when <code>DIAGRAMS=on</code>.</div>
            </div>
          </div>

          <div class="row-2">
            <div class="field">
              <div class="field-head"><label for="f-admin-users">Admin Users (<code>ADMIN_USERS</code>)</label><span class="pill" id="src-ADMIN_USERS">env</span></div>
              <input id="f-admin-users" name="ADMIN_USERS" type="text" placeholder="alice, bob (blank = OAuth disabled)">
              <div class="hint">Comma-separated GitHub logins allowed to sign in via GitHub OAuth (fail-closed).</div>
            </div>
            <div class="field">
              <div class="field-head"><label for="f-webhook">Alert Webhook (<code>NOTIFY_WEBHOOK</code>)</label><span class="pill" id="src-NOTIFY_WEBHOOK">env</span></div>
              <input id="f-webhook" name="NOTIFY_WEBHOOK" type="text" placeholder="https://hooks.example.com/... (blank = disabled)">
              <div class="hint">HTTPS endpoint that receives <code>{"text": "..."}</code> alerts on failures or stuck tasks.</div>
            </div>
          </div>

          <div class="field">
            <div class="field-head">
              <label for="f-provider">Compute Provider Tree (<code>PROVIDER</code> JSON)</label>
              <span class="pill" id="src-PROVIDER">env</span>
            </div>
            <div class="presets">
              <button class="btn btn-sec btn-sm" type="button" data-preset="worker">Worker (Zero-Server)</button>
              <button class="btn btn-sec btn-sm" type="button" data-preset="self-hosted">Self-Hosted</button>
              <button class="btn btn-sec btn-sm" type="button" data-preset="actions-pool">Actions Warm Pool</button>
              <button class="btn btn-sec btn-sm" type="button" data-preset="cascade">Cascade</button>
              <button class="btn btn-sec btn-sm" type="button" id="btn-format-json">Format JSON</button>
            </div>
            <textarea id="f-provider" name="PROVIDER" spellcheck="false"></textarea>
            <div class="hint" id="provider-lint">Valid JSON provider tree.</div>
          </div>

          <div class="form-footer">
            <button class="btn" type="submit" id="btn-save">Save &amp; Apply Live</button>
            <button class="btn btn-danger" type="button" id="btn-reset">Reset All to Env Defaults</button>
          </div>
        </form>
      </section>

      <aside class="card">
        <h2>Worker Secrets (Read-Only)</h2>
        <p class="sub">Root trust secrets stay strictly in Cloudflare Worker Secrets and are never persisted in Durable Object SQLite or echoed to the browser.</p>
        <ul class="secret-list" id="secret-list"></ul>
        <div class="meta-box" id="readonly-meta"></div>
      </aside>
    </div>

    <section class="card">
      <h2>AI Providers (Vercel AI SDK)</h2>
      <p class="sub">Configure API keys and optional HTTPS Base URLs for in-Worker reviews (<code>anthropic:*</code>, <code>openai:*</code>, <code>google:*</code>, <code>compatible:*</code>). Keys saved here are encrypted at rest with AES-256-GCM in Durable Object SQLite and are write-only — never sent back to the browser. Custom Base URL overrides require an encrypted API key override for the same provider so Worker env secrets are never forwarded to overridden hosts.</p>
      <form id="ai-providers-form">
        <div class="ai-grid" id="ai-providers-grid"></div>
        <div class="form-footer">
          <button class="btn" type="submit" id="btn-save-ai">Save AI Providers</button>
          <span class="hint">Leave a key input blank to keep its current value. Clearing a key override also resets its custom Base URL override back to env defaults.</span>
        </div>
      </form>
    </section>

    <section class="card">
      <h2>Connected Runners &amp; Warm Pool</h2>
      <p class="sub">Live WebSocket runners and booting GitHub Actions pool workers.</p>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Name</th><th>Group</th><th>Capacity</th><th>State</th><th>Connected Since</th></tr></thead>
          <tbody id="runners-body"></tbody>
        </table>
      </div>
      <div id="booting-wrap" class="hint" style="margin-top:10px"></div>
    </section>

    <section class="card">
      <h2>Recent Review Tasks</h2>
      <p class="sub">Latest 20 tasks recorded in Durable Object SQLite.</p>
      <div class="table-wrap">
        <table>
          <thead><tr><th>ID</th><th>PR</th><th>Head</th><th>Trigger</th><th>State</th><th>Provider</th><th>Attempts</th><th>Detail</th><th>Updated</th></tr></thead>
          <tbody id="tasks-body"></tbody>
        </table>
      </div>
    </section>
  </div>

  <script type="application/json" id="initial-state">${initialJson}</script>
  <script nonce="${nonce}">
    (function () {
      var CSRF = ${safeJsonForScript(payload.csrf)};
      var state = JSON.parse(document.getElementById('initial-state').textContent || '{}');
      var PRESETS = {
        worker: { type: 'worker', model: 'anthropic:claude-sonnet-5-5', maxConcurrency: 2, maxDiffKB: 300 },
        'self-hosted': { type: 'self-hosted', offlineAfter: 60 },
        'actions-pool': {
          type: 'github-actions',
          repo: 'owner/pr-review-runner',
          maxConcurrency: 2,
          pool: { idleTimeoutSec: 300, maxRuntimeSec: 2700, minIdle: 1 }
        },
        cascade: {
          type: 'cascade',
          after: 180,
          providers: [
            { type: 'self-hosted', offlineAfter: 60 },
            { type: 'github-actions', repo: 'owner/pr-review-runner', pool: true, maxConcurrency: 2 },
            { type: 'worker' }
          ]
        }
      };

      function showBanner(msg, isError) {
        var el = document.getElementById('banner');
        el.textContent = msg;
        el.className = 'banner show ' + (isError ? 'banner-err' : 'banner-ok');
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

      function prettyJson(raw) {
        try { return JSON.stringify(JSON.parse(raw), null, 2); } catch (_) { return raw || ''; }
      }

      function renderStatus() {
        var st = state.status || { counts: {}, runners: [], booting: [], recent: [] };
        var counts = st.counts || {};
        document.getElementById('kpi-runners').textContent = String((st.runners || []).length);
        document.getElementById('kpi-pending').textContent = String(counts.pending || 0);
        document.getElementById('kpi-assigned').textContent = String(counts.assigned || 0);
        document.getElementById('kpi-done').textContent = String(counts.done || 0);
        document.getElementById('kpi-skipped').textContent = String(counts.skipped || 0);
        document.getElementById('kpi-failed').textContent = String(counts.failed || 0);

        var rb = document.getElementById('runners-body');
        clearChildren(rb);
        if (!st.runners || !st.runners.length) {
          var trEmpty = document.createElement('tr');
          var tdEmpty = document.createElement('td');
          tdEmpty.colSpan = 5;
          tdEmpty.className = 'empty';
          tdEmpty.textContent = 'No WebSocket runners currently connected.';
          trEmpty.appendChild(tdEmpty);
          rb.appendChild(trEmpty);
        } else {
          st.runners.forEach(function (r) {
            var tr = document.createElement('tr');
            tr.appendChild(td(r.name || r.id, 'mono'));
            tr.appendChild(td(r.group || 'default', 'mono'));
            tr.appendChild(td(String(r.capacity)));
            var tdState = document.createElement('td');
            tdState.appendChild(pill(r.draining ? 'draining' : 'active', r.draining ? 'warn' : 'ok'));
            tr.appendChild(tdState);
            tr.appendChild(td(fmtTime(r.since)));
            rb.appendChild(tr);
          });
        }

        var bw = document.getElementById('booting-wrap');
        if (st.booting && st.booting.length) {
          bw.textContent = 'Booting warm-pool workers: ' + st.booting.map(function (b) {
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
          tdNo.colSpan = 9;
          tdNo.className = 'empty';
          tdNo.textContent = 'No tasks recorded yet.';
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
            tr.appendChild(td(t.provider || '—', 'mono'));
            tr.appendChild(td(String(t.attempts)));
            tr.appendChild(td(t.detail || '—', 'detail-cell'));
            tr.appendChild(td(fmtTime(t.updated_at)));
            tb.appendChild(tr);
          });
        }
      }

      function renderSecrets() {
        var ul = document.getElementById('secret-list');
        clearChildren(ul);
        (state.secrets || []).forEach(function (s) {
          var li = document.createElement('li');
          li.className = 'secret-item';
          var left = document.createElement('div');
          var n = document.createElement('div');
          n.className = 'secret-name';
          n.textContent = s.name;
          var note = document.createElement('div');
          note.className = 'secret-note';
          note.textContent = s.note;
          left.appendChild(n);
          left.appendChild(note);

          var right = document.createElement('span');
          right.className = 'pill ' + (s.configured ? 'pill-ok' : '');
          var dot = document.createElement('span');
          dot.className = 'dot' + (s.configured ? ' dot-ok' : '');
          right.appendChild(dot);
          right.appendChild(document.createTextNode(s.configured ? 'Configured' : 'Not set'));
          li.appendChild(left);
          li.appendChild(right);
          ul.appendChild(li);
        });

        var meta = document.getElementById('readonly-meta');
        if (meta) {
          clearChildren(meta);
          var ro = (state.config && state.config.readonly) || {};
          [
            ['OAuth Client ID (non-secret)', ro.oauthClientId || 'Not set'],
            ['GitHub API', ro.githubApi || 'https://api.github.com'],
          ].forEach(function (pair) {
            var row = document.createElement('div');
            row.className = 'meta-row';
            var k = document.createElement('span');
            k.textContent = pair[0];
            var v = document.createElement('span');
            v.className = 'meta-val';
            v.textContent = pair[1];
            row.appendChild(k);
            row.appendChild(v);
            meta.appendChild(row);
          });
        }
      }

      function renderAiProviders() {
        var grid = document.getElementById('ai-providers-grid');
        if (!grid) return;
        clearChildren(grid);
        var cfg = state.config || {};
        var eff = cfg.effective || {};
        var ov = cfg.overrides || {};
        var items = state.aiSecrets || [];

        items.forEach(function (item) {
          var card = document.createElement('div');
          card.className = 'ai-card';
          card.setAttribute('data-ai-provider', item.provider);

          var head = document.createElement('div');
          head.className = 'ai-head';
          var title = document.createElement('div');
          title.className = 'ai-title';
          title.appendChild(document.createTextNode(item.label));
          var prefix = document.createElement('code');
          prefix.textContent = item.modelPrefix;
          title.appendChild(prefix);

          var statusText = 'Not set';
          var statusKind = '';
          if (item.overrideUnreadable) {
            statusText = 'Unreadable override';
            statusKind = 'err';
          } else if (item.source === 'override') {
            statusText = 'Override (encrypted)';
            statusKind = 'ok';
          } else if (item.source === 'env') {
            statusText = 'Env secret';
            statusKind = 'cyan';
          }
          head.appendChild(title);
          head.appendChild(pill(statusText, statusKind));
          card.appendChild(head);

          var note = document.createElement('p');
          note.className = 'ai-note';
          note.textContent = item.note;
          card.appendChild(note);

          var keyField = document.createElement('div');
          keyField.className = 'ai-field';
          var keyHead = document.createElement('div');
          keyHead.className = 'field-head';
          var keyLabel = document.createElement('label');
          keyLabel.setAttribute('for', 'ai-key-' + item.keyName);
          keyLabel.textContent = item.keyName;
          keyHead.appendChild(keyLabel);
          if (item.hasOverride && item.envConfigured) {
            keyHead.appendChild(pill('env fallback ready', ''));
          }
          keyField.appendChild(keyHead);

          var keyRow = document.createElement('div');
          keyRow.className = 'ai-input-row';
          var keyInput = document.createElement('input');
          keyInput.type = 'password';
          keyInput.id = 'ai-key-' + item.keyName;
          keyInput.setAttribute('data-ai-key', item.keyName);
          keyInput.autocomplete = 'new-password';
          keyInput.spellcheck = false;
          keyInput.placeholder = item.configured
            ? 'Configured (write-only) — enter new key to replace…'
            : 'Enter API key…';
          keyRow.appendChild(keyInput);

          if (item.hasOverride) {
            var clearBtn = document.createElement('button');
            clearBtn.type = 'button';
            clearBtn.className = 'btn btn-danger btn-sm';
            clearBtn.setAttribute('data-clear-key', item.keyName);
            clearBtn.textContent = 'Clear';
            clearBtn.addEventListener('click', async function () {
              clearBtn.disabled = true;
              try {
                var keysPatch = {};
                keysPatch[item.keyName] = null;
                var data = await apiPost('/admin/api/ai-secrets', { keys: keysPatch });
                if (data.config) state.config = data.config;
                if (data.aiSecrets) state.aiSecrets = data.aiSecrets;
                renderAiProviders();
                showBanner(
                  'Cleared stored override for ' + item.keyName + (item.envConfigured ? ' (falling back to Worker env secret).' : '.'),
                  false,
                );
              } catch (err) {
                showBanner(err.message, true);
              } finally {
                clearBtn.disabled = false;
              }
            });
            keyRow.appendChild(clearBtn);
          }
          keyField.appendChild(keyRow);

          if (item.overrideUnreadable) {
            var warn = document.createElement('div');
            warn.className = 'ai-warn';
            warn.textContent = 'Stored encrypted key could not be decrypted (Worker root secret changed). Re-enter a key or click Clear.';
            keyField.appendChild(warn);
          }
          card.appendChild(keyField);

          var urlField = document.createElement('div');
          urlField.className = 'ai-field';
          var urlHead = document.createElement('div');
          urlHead.className = 'field-head';
          var urlLabel = document.createElement('label');
          urlLabel.setAttribute('for', 'ai-url-' + item.baseUrlKey);
          urlLabel.textContent = item.baseUrlKey;
          var urlIsOv = Object.prototype.hasOwnProperty.call(ov, item.baseUrlKey);
          urlHead.appendChild(urlLabel);
          urlHead.appendChild(pill(urlIsOv ? 'override' : 'env', urlIsOv ? 'ok' : ''));
          urlField.appendChild(urlHead);

          var urlInput = document.createElement('input');
          urlInput.type = 'text';
          urlInput.id = 'ai-url-' + item.baseUrlKey;
          urlInput.setAttribute('data-ai-url', item.baseUrlKey);
          urlInput.placeholder = item.baseUrlPlaceholder || 'https://...';
          urlInput.value = eff[item.baseUrlKey] || '';
          urlField.appendChild(urlInput);
          card.appendChild(urlField);

          grid.appendChild(card);
        });
      }

      function renderConfigForm() {
        var cfg = state.config || {};
        var eff = cfg.effective || {};
        var ov = cfg.overrides || {};
        document.getElementById('f-check').value = eff.CHECK || 'info';
        document.getElementById('f-diagrams').value = eff.DIAGRAMS || 'off';
        document.getElementById('f-authors').value = eff.REVIEW_AUTHORS || '';
        document.getElementById('f-branch').value = eff.DIAGRAM_BRANCH || 'pr-review-bot-assets';
        document.getElementById('f-admin-users').value = eff.ADMIN_USERS || '';
        document.getElementById('f-webhook').value = eff.NOTIFY_WEBHOOK || '';
        document.getElementById('f-provider').value = prettyJson(eff.PROVIDER || '{"type":"worker"}');
        lintProvider();

        ['CHECK', 'REVIEW_AUTHORS', 'DIAGRAMS', 'DIAGRAM_BRANCH', 'ADMIN_USERS', 'PROVIDER', 'NOTIFY_WEBHOOK'].forEach(function (k) {
          var badge = document.getElementById('src-' + k);
          if (!badge) return;
          var isOv = Object.prototype.hasOwnProperty.call(ov, k);
          badge.textContent = isOv ? 'override' : 'env';
          badge.className = 'pill' + (isOv ? ' pill-ok' : '');
        });
      }

      function lintProvider() {
        var el = document.getElementById('f-provider');
        var hint = document.getElementById('provider-lint');
        try {
          var obj = JSON.parse(el.value);
          if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !obj.type) {
            hint.textContent = 'JSON must be an object with a "type" field.';
            hint.style.color = 'var(--danger)';
            return false;
          }
          hint.textContent = 'Valid JSON (' + obj.type + '). Full schema is validated on save.';
          hint.style.color = 'var(--muted)';
          return true;
        } catch (err) {
          hint.textContent = 'JSON syntax error: ' + err.message;
          hint.style.color = 'var(--danger)';
          return false;
        }
      }

      document.getElementById('f-provider').addEventListener('input', lintProvider);
      document.getElementById('btn-format-json').addEventListener('click', function () {
        var el = document.getElementById('f-provider');
        try {
          el.value = JSON.stringify(JSON.parse(el.value), null, 2);
          lintProvider();
        } catch (err) {
          showBanner('Cannot format invalid JSON: ' + err.message, true);
        }
      });

      document.querySelectorAll('[data-preset]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var preset = PRESETS[btn.getAttribute('data-preset')];
          if (!preset) return;
          document.getElementById('f-provider').value = JSON.stringify(preset, null, 2);
          lintProvider();
        });
      });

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
        var eff = state.config.effective || {};
        var patch = {};
        var vCheck = document.getElementById('f-check').value;
        var vAuthors = document.getElementById('f-authors').value;
        var vDiagrams = document.getElementById('f-diagrams').value;
        var vBranch = document.getElementById('f-branch').value;
        var vAdminUsers = document.getElementById('f-admin-users').value;
        var vWebhook = document.getElementById('f-webhook').value;
        var vProvider = document.getElementById('f-provider').value;

        if (vCheck !== eff.CHECK) patch.CHECK = vCheck;
        if (vAuthors.trim() !== String(eff.REVIEW_AUTHORS || '').trim()) patch.REVIEW_AUTHORS = vAuthors;
        if (vDiagrams !== eff.DIAGRAMS) patch.DIAGRAMS = vDiagrams;
        if (vBranch.trim() !== String(eff.DIAGRAM_BRANCH || '').trim()) patch.DIAGRAM_BRANCH = vBranch;
        if (vAdminUsers.trim() !== String(eff.ADMIN_USERS || '').trim()) patch.ADMIN_USERS = vAdminUsers;
        if (vWebhook.trim() !== String(eff.NOTIFY_WEBHOOK || '').trim()) patch.NOTIFY_WEBHOOK = vWebhook;
        if (normProvider(vProvider) !== normProvider(eff.PROVIDER)) {
          if (!lintProvider()) {
            showBanner('Please fix the PROVIDER JSON syntax before saving.', true);
            return;
          }
          patch.PROVIDER = vProvider;
        }
        if (Object.keys(patch).length === 0) {
          showBanner('No changes to save.', false);
          return;
        }
        var btn = document.getElementById('btn-save');
        btn.disabled = true;
        try {
          var data = await apiPost('/admin/api/settings', patch);
          if (data.config) state.config = data.config;
          renderConfigForm();
          showBanner('Settings saved and applied live.', false);
        } catch (err) {
          showBanner(err.message, true);
        } finally {
          btn.disabled = false;
        }
      });

      document.getElementById('ai-providers-form').addEventListener('submit', async function (ev) {
        ev.preventDefault();
        var eff = (state.config && state.config.effective) || {};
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
        if (Object.keys(keys).length === 0 && Object.keys(baseUrls).length === 0) {
          showBanner('No AI provider changes to save.', false);
          return;
        }
        var btn = document.getElementById('btn-save-ai');
        btn.disabled = true;
        try {
          var data = await apiPost('/admin/api/ai-secrets', { keys: keys, baseUrls: baseUrls });
          if (data.config) state.config = data.config;
          if (data.aiSecrets) state.aiSecrets = data.aiSecrets;
          renderAiProviders();
          showBanner('AI provider settings saved and applied live.', false);
        } catch (err) {
          showBanner(err.message, true);
        } finally {
          btn.disabled = false;
        }
      });

      document.getElementById('btn-reset').addEventListener('click', async function () {
        if (!window.confirm('Reset all runtime overrides and encrypted AI provider key overrides back to wrangler.jsonc env defaults?')) return;
        var btn = document.getElementById('btn-reset');
        btn.disabled = true;
        try {
          var data = await apiPost('/admin/api/reset', {});
          if (data.config) state.config = data.config;
          if (data.aiSecrets) state.aiSecrets = data.aiSecrets;
          renderConfigForm();
          renderAiProviders();
          showBanner('All runtime and AI provider overrides cleared. Using wrangler.jsonc env defaults.', false);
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
          renderStatus();
          renderSecrets();
          renderConfigForm();
          renderAiProviders();
          showBanner('Dashboard refreshed.', false);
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
          showBanner('Reconciliation complete — ' + (data.created || 0) + ' task(s) queued.', false);
        } catch (err) {
          showBanner(err.message, true);
        } finally {
          btn.disabled = false;
        }
      });

      renderStatus();
      renderSecrets();
      renderConfigForm();
      renderAiProviders();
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

  const tokenSecret = adminSecret(env);
  const authSource = adminAuthSource(env);
  const effectiveAdminUsers = await fetchEffectiveAdminUsers(env, hub);
  const oauthEnabled = isGitHubOAuthEnabled(env, effectiveAdminUsers);
  if (!tokenSecret && !oauthEnabled) return new Response('not found', { status: 404 });

  const oauthPartial = isGitHubOAuthPartial(env, oauthEnabled);
  const url = new URL(req.url);
  const path = url.pathname === '/admin/' ? '/admin' : url.pathname;
  const isHttps = url.protocol === 'https:';
  const loginPage = (error?: string, status = 200, headers?: Record<string, string>): Response =>
    htmlResponse(renderLoginPage({ authSource, oauthEnabled, oauthPartial, error }), { status, headers });

  if (path === '/admin/oauth/login') {
    if (!oauthEnabled) return new Response('not found', { status: 404 });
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
    if (!oauthEnabled) return new Response('not found', { status: 404 });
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

  if (path === '/admin/login') {
    if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
    if (!tokenSecret) {
      return loginPage('Token sign-in is not configured; use Sign in with GitHub.', 403);
    }
    if (!checkSameOrigin(req, url)) {
      return loginPage('Cross-origin sign-in is not allowed.', 403);
    }
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return loginPage('Invalid form submission.', 400);
    }
    const token = String(form.get('token') ?? '').trim();
    if (!safeEqual(token, tokenSecret)) {
      return loginPage('Invalid token.', 401);
    }
    const session = await createSessionCookieValue(tokenSecret);
    return new Response(null, {
      status: 303,
      headers: securityHeaders({
        location: '/admin',
        'set-cookie': sessionCookieHeader(session.value, isHttps, SESSION_TTL_SEC),
      }),
    });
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
        authSource,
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
      authSource,
      authLabel: session.label,
      authUser: session.login,
    });
  }

  if (
    path === '/admin/api/settings' ||
    path === '/admin/api/ai-secrets' ||
    path === '/admin/api/reset' ||
    path === '/admin/api/reconcile'
  ) {
    if (req.method !== 'POST') return jsonResponse({ error: 'method not allowed' }, 405);
    if (!checkSameOrigin(req, url)) return jsonResponse({ error: 'cross-origin request blocked' }, 403);
    if (!session) return jsonResponse({ error: 'unauthorized' }, 401);
    const expectedCsrf = await deriveCsrfToken(session.signingKey, session.nonce);
    const headerCsrf = req.headers.get('x-csrf-token') || '';
    let bodyObj: Record<string, unknown> = {};
    if (path === '/admin/api/settings' || path === '/admin/api/ai-secrets') {
      try {
        const parsed = await req.json();
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return jsonResponse({ error: 'Request body must be a JSON object' }, 400);
        }
        bodyObj = parsed as Record<string, unknown>;
      } catch {
        return jsonResponse({ error: 'Invalid JSON body' }, 400);
      }
    }
    const csrf = headerCsrf || (typeof bodyObj.csrf === 'string' ? bodyObj.csrf : '');
    if (!safeEqual(csrf, expectedCsrf)) return jsonResponse({ error: 'invalid csrf token' }, 403);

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
    const hubPayload = path === '/admin/api/reset'
      ? { reset: true, actorLogin }
      : { patch: bodyObj, actorLogin };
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
