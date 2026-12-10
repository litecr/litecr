import { parseDiagramFlag, validateDiagramBranch, DEFAULT_DIAGRAM_BRANCH } from '../../core/diagram-shared.ts';
import { validateModelSpec } from '../../core/llm.ts';
import type { DiagramMode, VerifyMode } from '../../core/types.ts';

export interface WorkerEnvVars {
  BOT_SLUG?: string;
  CHECK?: string;
  CHECKS?: string;
  CHECK_MODE?: string;
  DIAGRAMS?: string;
  DIAGRAM_BRANCH?: string;
  DIAGRAM_SIGNING_SECRET?: string;
  REVIEW_AUTHORS?: string;
  REVIEW_MODEL?: string;
  REVIEW_VERIFY?: string;
  REVIEW_VERIFY_MODEL?: string;
  REVIEW_DIAGRAM?: string;
  REVIEW_DIAGRAM_MODEL?: string;
  REVIEW_MAX_STEPS?: string;
  ALLOWED_OWNERS?: string;
  GITHUB_API?: string;
  PROVIDER?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  RUNNER_TOKEN?: string;
  WORKER_URL?: string;
  ADMIN_USERS?: string;
  ADMIN_ENABLED?: string;
  ADMIN_ENCRYPTION_KEY?: string;
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  SETUP_ENABLED?: string;
  NOTIFY_WEBHOOK?: string;
  WEEKLY_DIGEST?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_BASE_URL?: string;
  GOOGLE_GENERATIVE_AI_API_KEY?: string;
  GOOGLE_BASE_URL?: string;
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  MODEL_API_KEY?: string;
  MODEL_BASE_URL?: string;
}

const enc = new TextEncoder();

type TimingSafeSubtle = typeof crypto.subtle & {
  timingSafeEqual?: (a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer) => boolean;
};

export function diagramSigningSecret(env: WorkerEnvVars): string {
  return (env.DIAGRAM_SIGNING_SECRET || env.GITHUB_WEBHOOK_SECRET || env.RUNNER_TOKEN || '').trim();
}

export function safeEqual(a: unknown, b: unknown): boolean {
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  if (x.length !== y.length || !x.length) return false;
  const subtle = crypto.subtle as TimingSafeSubtle;
  if (typeof subtle.timingSafeEqual === 'function') return subtle.timingSafeEqual(x, y);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

export async function hmacHex(secret: string, body: string | ArrayBuffer | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const data = typeof body === 'string' ? enc.encode(body) : body;
  const sig = await crypto.subtle.sign('HMAC', key, data as ArrayBuffer | Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const list = (v: unknown): string[] => String(v || '').split(',').map(s => s.trim()).filter(Boolean);
const logins = (v: unknown): string[] => list(v).map(s => s.toLowerCase()); // GitHub logins are case-insensitive

// CHECK: how much the bot's verdict counts.
//   off    no Check; reviews are comments
//   info   (default) a Check that is a success only for "No issues found", otherwise neutral
//   strict the Check fails on blocking findings (make it required in a ruleset to block merging)
//   full   strict, and reviews carry the verdict: REQUEST_CHANGES on blocking findings, APPROVE when clean
// The older CHECKS=off / CHECK_MODE=strict still work.
export const CHECK_LEVELS = ['off', 'info', 'strict', 'full'] as const;
export type CheckLevel = (typeof CHECK_LEVELS)[number];

function isCheckLevel(v: string): v is CheckLevel {
  return (CHECK_LEVELS as readonly string[]).includes(v);
}

export function checkLevel(env: WorkerEnvVars): CheckLevel {
  const v = String(env.CHECK || '').toLowerCase();
  if (isCheckLevel(v)) return v;
  if (v) throw new Error(`CHECK must be one of ${CHECK_LEVELS.join(', ')}`);
  if (env.CHECKS === 'off') return 'off';
  return env.CHECK_MODE === 'strict' ? 'strict' : 'info';
}

export const AI_SECRET_KEYS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'MODEL_API_KEY',
] as const;
export type AiSecretKey = (typeof AI_SECRET_KEYS)[number];

export const AI_BASE_URL_KEYS = [
  'ANTHROPIC_BASE_URL',
  'OPENAI_BASE_URL',
  'GOOGLE_BASE_URL',
  'MODEL_BASE_URL',
] as const;
export type AiBaseUrlKey = (typeof AI_BASE_URL_KEYS)[number];

export interface AllowedOwnersPolicy {
  mode: 'default' | 'all' | 'list';
  owners: string[];
}

export interface WorkerSettings {
  bot: string;
  command: string;
  authors: string[];
  allowedOwners: AllowedOwnersPolicy;
  adminUsers: string[];
  api: string;
  provider: string;
  appId: string;
  check: CheckLevel;
  diagrams: boolean;
  diagramBranch: string;
  notifyWebhook: string;
  weeklyDigest: string;
  reviewModel: string;
  reviewVerify: VerifyMode;
  reviewVerifyModel: string;
  reviewDiagram: DiagramMode;
  reviewDiagramModel: string;
  reviewMaxSteps: number;
}

export interface RuntimeSettingsOverrides {
  CHECK?: CheckLevel;
  REVIEW_AUTHORS?: string;
  REVIEW_MODEL?: string;
  REVIEW_VERIFY?: VerifyMode;
  REVIEW_VERIFY_MODEL?: string;
  REVIEW_DIAGRAM?: DiagramMode;
  REVIEW_DIAGRAM_MODEL?: string;
  REVIEW_MAX_STEPS?: string;
  ALLOWED_OWNERS?: string;
  ADMIN_USERS?: string;
  DIAGRAMS?: 'on' | 'off';
  DIAGRAM_BRANCH?: string;
  PROVIDER?: string;
  NOTIFY_WEBHOOK?: string;
  WEEKLY_DIGEST?: string;
  ANTHROPIC_BASE_URL?: string;
  OPENAI_BASE_URL?: string;
  GOOGLE_BASE_URL?: string;
  MODEL_BASE_URL?: string;
}

export interface EffectiveAdminSettings {
  CHECK: CheckLevel;
  REVIEW_AUTHORS: string;
  REVIEW_MODEL: string;
  REVIEW_VERIFY: VerifyMode;
  REVIEW_VERIFY_MODEL: string;
  REVIEW_DIAGRAM: DiagramMode;
  REVIEW_DIAGRAM_MODEL: string;
  REVIEW_MAX_STEPS: string;
  ALLOWED_OWNERS: string;
  ADMIN_USERS: string;
  DIAGRAMS: 'on' | 'off';
  DIAGRAM_BRANCH: string;
  PROVIDER: string;
  NOTIFY_WEBHOOK: string;
  WEEKLY_DIGEST: string;
  ANTHROPIC_BASE_URL: string;
  OPENAI_BASE_URL: string;
  GOOGLE_BASE_URL: string;
  MODEL_BASE_URL: string;
}

export const OVERRIDE_KEYS = [
  'CHECK',
  'REVIEW_AUTHORS',
  'REVIEW_MODEL',
  'REVIEW_VERIFY',
  'REVIEW_VERIFY_MODEL',
  'REVIEW_DIAGRAM',
  'REVIEW_DIAGRAM_MODEL',
  'REVIEW_MAX_STEPS',
  'ALLOWED_OWNERS',
  'ADMIN_USERS',
  'DIAGRAMS',
  'DIAGRAM_BRANCH',
  'PROVIDER',
  'NOTIFY_WEBHOOK',
  'WEEKLY_DIGEST',
  'ANTHROPIC_BASE_URL',
  'OPENAI_BASE_URL',
  'GOOGLE_BASE_URL',
  'MODEL_BASE_URL',
] as const;

const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?:\[bot\])?$/;
const ADMIN_LOGIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const WORKFLOW_RE = /^[A-Za-z0-9._-]{1,128}$/;
const REF_RE = /^[A-Za-z0-9._/-]{1,128}$/;

export function parseAdminUserLogins(raw: unknown): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list(raw)) {
    const lower = item.toLowerCase();
    if (!ADMIN_LOGIN_RE.test(lower) || seen.has(lower)) continue;
    seen.add(lower);
    out.push(lower);
  }
  return out;
}

export function validateAdminUsers(raw: unknown): string {
  const items = list(raw);
  if (items.length > 100) throw new Error('ADMIN_USERS supports at most 100 logins');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const lower = item.toLowerCase();
    if (!ADMIN_LOGIN_RE.test(lower)) {
      throw new Error(`Invalid GitHub login in ADMIN_USERS: "${item}" (only standard GitHub user logins are allowed)`);
    }
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(lower);
    }
  }
  return out.join(', ');
}

/**
 * Parses ALLOWED_OWNERS into an access policy:
 *   - unset / blank: default to the GitHub App's own owner (resolved via GET /app)
 *   - "*": allow all GitHub users and organizations that install the App
 *   - comma-separated GitHub user/org logins: allow only those owners (case-insensitive)
 * Non-empty strings containing invalid entries fail closed (empty allowlist) rather than falling back.
 */
export function parseAllowedOwners(raw: unknown): AllowedOwnersPolicy {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { mode: 'default', owners: [] };
  const items = list(trimmed);
  if (!items.length) return { mode: 'list', owners: [] };
  if (items.length === 1 && items[0] === '*') return { mode: 'all', owners: [] };
  if (items.includes('*')) return { mode: 'list', owners: [] };
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const lower = item.toLowerCase();
    if (!ADMIN_LOGIN_RE.test(lower)) return { mode: 'list', owners: [] };
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(lower);
    }
  }
  return { mode: 'list', owners: out };
}

export function formatAllowedOwners(policy: AllowedOwnersPolicy): string {
  if (policy.mode === 'default') return '';
  if (policy.mode === 'all') return '*';
  return policy.owners.join(', ');
}

export function validateAllowedOwners(raw: unknown): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const items = list(trimmed);
  if (!items.length) throw new Error('ALLOWED_OWNERS contains no valid GitHub owners or organizations');
  if (items.includes('*')) {
    if (items.length > 1) throw new Error('ALLOWED_OWNERS cannot combine "*" with specific owners or organizations');
    return '*';
  }
  if (items.length > 100) throw new Error('ALLOWED_OWNERS supports at most 100 owners or organizations');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const lower = item.toLowerCase();
    if (!ADMIN_LOGIN_RE.test(lower)) {
      throw new Error(`Invalid GitHub owner or organization in ALLOWED_OWNERS: "${item}"`);
    }
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(lower);
    }
  }
  return out.join(', ');
}

export interface AppOwnerInfo {
  v: 2;
  appId: string;
  login: string;
  type: 'User' | 'Organization' | '';
  typeKnown: boolean;
  at: number;
}

export function normalizeAppOwnerResponse(
  appId: string,
  res: { owner?: { login?: unknown; type?: unknown } } | null | undefined,
  now = Date.now(),
): AppOwnerInfo | null {
  if (!appId) return null;
  const rawLogin = String(res?.owner?.login || '').trim().toLowerCase();
  const check = parseAllowedOwners(rawLogin);
  if (check.mode !== 'list' || check.owners.length !== 1) return null;
  const rawType = res?.owner?.type === 'User' || res?.owner?.type === 'Organization' ? res.owner.type : '';
  return { v: 2, appId, login: check.owners[0]!, type: rawType, typeKnown: true, at: now };
}

export function parseCachedAppOwnerInfo(raw: string | undefined | null, appId: string): AppOwnerInfo | null {
  if (!appId || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; appId?: unknown; login?: unknown; type?: unknown; at?: unknown };
    const login = typeof parsed.login === 'string' ? parsed.login.trim().toLowerCase() : '';
    const type = parsed.type === 'User' || parsed.type === 'Organization' ? parsed.type : '';
    const typeKnown = parsed.v === 2;
    const at = Number(parsed.at) || 0;
    const check = parseAllowedOwners(login);
    if (parsed.appId === appId && check.mode === 'list' && check.owners.length === 1) {
      return { v: 2, appId, login: check.owners[0]!, type, typeKnown, at };
    }
  } catch {}
  return null;
}

export function isAppOwnerCacheFresh(cached: AppOwnerInfo | null | undefined, ttlMs: number, now = Date.now()): boolean {
  return Boolean(cached && cached.typeKnown && now - cached.at < ttlMs);
}

export function repoOwner(repo: string | undefined | null): string {
  const s = String(repo || '').trim();
  const slash = s.indexOf('/');
  if (slash <= 0) return '';
  return s.slice(0, slash).toLowerCase();
}

export function isOwnerAllowed(
  owner: string | undefined | null,
  policy: AllowedOwnersPolicy,
  appOwner?: string | null,
): boolean {
  const norm = String(owner || '').trim().toLowerCase();
  if (!norm || !ADMIN_LOGIN_RE.test(norm)) return false;
  if (policy.mode === 'all') return true;
  if (policy.mode === 'list') return policy.owners.includes(norm);
  const normAppOwner = String(appOwner || '').trim().toLowerCase();
  return Boolean(normAppOwner && ADMIN_LOGIN_RE.test(normAppOwner) && norm === normAppOwner);
}

export function validateReviewAuthors(raw: unknown): string {
  const items = list(raw);
  if (items.length > 100) throw new Error('REVIEW_AUTHORS supports at most 100 logins');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!LOGIN_RE.test(item)) {
      throw new Error(`Invalid GitHub login in REVIEW_AUTHORS: "${item}"`);
    }
    const lower = item.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(lower);
    }
  }
  return out.join(', ');
}

function isBlockedWebhookHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h.includes(':') && (h === '::1' || h === '::' || h.startsWith('::ffff:') || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd'))) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

function validateHttpsEndpoint(field: string, raw: unknown): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.length > 2048 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`${field} must be a valid HTTPS URL (max 2048 chars)`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${field} must be a valid HTTPS URL`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${field} must use https://`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${field} must not embed credentials in the URL`);
  }
  if (!parsed.hostname || isBlockedWebhookHost(parsed.hostname)) {
    throw new Error(`${field} cannot target localhost or private/link-local addresses`);
  }
  return trimmed;
}

export function validateNotifyWebhook(raw: unknown): string {
  return validateHttpsEndpoint('NOTIFY_WEBHOOK', raw);
}

const WEEKLY_DIGEST_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const WEEKLY_DIGEST_RE = /^(sun|mon|tue|wed|thu|fri|sat)-([01]\d|2[0-3])$/i;
export const WEEKLY_DIGEST_GRACE_MS = 6 * 3600 * 1000;

export function validateWeeklyDigest(raw: unknown): string {
  const trimmed = String(raw ?? '').trim().toLowerCase();
  if (!trimmed || trimmed === 'off') return 'off';
  const m = WEEKLY_DIGEST_RE.exec(trimmed);
  if (!m) {
    throw new Error('WEEKLY_DIGEST must be "off" or "<day>-<HH>" in UTC (e.g. "mon-09", "fri-16")');
  }
  return `${m[1]!.toLowerCase()}-${m[2]!}`;
}

export function parseWeeklyDigestSchedule(spec: unknown): { day: number; hour: number; dayName: string } | null {
  const trimmed = String(spec ?? '').trim().toLowerCase();
  const m = WEEKLY_DIGEST_RE.exec(trimmed);
  if (!m) return null;
  const dayName = m[1]!.toLowerCase();
  const day = WEEKLY_DIGEST_DAYS.indexOf(dayName as (typeof WEEKLY_DIGEST_DAYS)[number]);
  const hour = Number(m[2]);
  if (day < 0 || !Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  return { day, hour, dayName };
}

export interface WeeklyDigestSlotEval {
  due: boolean;
  slotKey: string;
  slotMs: number;
  elapsedMs: number;
}

/**
 * Evaluates whether a configured UTC weekly digest schedule (`<day>-<HH>`) should fire at `nowMs`.
 * Uses the most recent slot occurrence <= `nowMs` with a 6-hour catch-up window and UTC slot-key
 * deduplication so cron jitter/restarts never double-send and mid-week enablement never surprise-fires.
 */
export function evaluateWeeklyDigestSlot(
  spec: unknown,
  nowMs: number,
  lastSentSlotKey?: string | null,
  graceMs = WEEKLY_DIGEST_GRACE_MS,
): WeeklyDigestSlotEval | null {
  const parsed = parseWeeklyDigestSchedule(spec);
  if (!parsed || !Number.isFinite(nowMs)) return null;
  const d = new Date(nowMs);
  const todaySlotMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), parsed.hour, 0, 0, 0);
  const dayDiff = (d.getUTCDay() - parsed.day + 7) % 7;
  let slotMs = todaySlotMs - dayDiff * 86_400_000;
  if (slotMs > nowMs) slotMs -= 7 * 86_400_000;
  const elapsedMs = nowMs - slotMs;
  const slotKey = new Date(slotMs).toISOString().slice(0, 13) + 'Z';
  const due = elapsedMs >= 0 && elapsedMs < graceMs && String(lastSentSlotKey || '') !== slotKey;
  return { due, slotKey, slotMs, elapsedMs };
}

export function validateAiBaseUrl(field: AiBaseUrlKey, raw: unknown): string {
  return validateHttpsEndpoint(field, raw);
}

const TASK_CALLBACK_PREFIX = 't1.';

export async function createTaskCallbackToken(
  secret: string,
  taskId: number,
  ttlSec: number,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  if (!secret) throw new Error('Cannot sign task callback token: RUNNER_TOKEN is empty');
  const exp = nowSec + Math.max(60, Math.min(86400, Math.floor(ttlSec)));
  const mac = await hmacHex(secret, `litecr-task-v1:${taskId}:${exp}`);
  return `${TASK_CALLBACK_PREFIX}${taskId}.${exp}.${mac}`;
}

export async function verifyTaskCallbackToken(
  token: string,
  secret: string,
  taskId: number,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!token || !secret || !token.startsWith(TASK_CALLBACK_PREFIX)) return false;
  const parts = token.split('.');
  if (parts.length !== 4) return false;
  const [, rawId, rawExp, mac] = parts;
  if (!/^\d+$/.test(rawId!) || !/^\d+$/.test(rawExp!) || !/^[0-9a-f]{64}$/.test(mac!)) return false;
  if (Number(rawId) !== taskId) return false;
  const exp = Number(rawExp);
  if (!Number.isSafeInteger(exp) || exp < nowSec) return false;
  const expected = await hmacHex(secret, `litecr-task-v1:${taskId}:${exp}`);
  return safeEqual(mac, expected);
}

export function validateRunnerTokenValue(field: string, raw: unknown): string {
  const trimmed = String(raw ?? '').trim();
  if (trimmed.length < 8 || trimmed.length > 512 || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`${field} must be 8–512 printable non-whitespace characters`);
  }
  return trimmed;
}

export function validateHttpRunnerUrl(raw: unknown): string {
  const checked = validateHttpsEndpoint('http.url', raw);
  if (!checked) throw new Error('http provider requires a non-empty HTTPS "url"');
  const parsed = new URL(checked);
  if (parsed.search || parsed.hash) {
    throw new Error('http.url must not contain query parameters or fragments');
  }
  return checked.replace(/\/+$/, '');
}

// Accept either a bare runner URL (`https://...`) or the one-line connection string
// printed by the Cloud Run Deploy Button fallback (`https://...#<runnerToken>`).
export function parseHttpRunnerEndpointInput(raw: unknown): { url: string; token?: string } {
  const trimmed = String(raw ?? '').trim();
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx === -1) return { url: validateHttpRunnerUrl(trimmed) };
  const urlPart = trimmed.slice(0, hashIdx).trim();
  const rawToken = trimmed.slice(hashIdx + 1).trim();
  const url = validateHttpRunnerUrl(urlPart);
  if (!rawToken) return { url };
  return { url, token: validateRunnerTokenValue('httpRunnerToken', rawToken) };
}

const VERIFY_MODES = ['off', 'blocking', 'all'] as const;
const DIAGRAM_MODES = ['off', 'auto', 'always'] as const;

export function validateReviewModel(field: string, raw: unknown): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const err = validateModelSpec(trimmed);
  if (err) throw new Error(`${field}: ${err}`);
  return trimmed;
}

export function validateReviewVerify(raw: unknown): VerifyMode {
  const trimmed = String(raw ?? '').trim().toLowerCase();
  if (!trimmed) return 'off';
  if ((VERIFY_MODES as readonly string[]).includes(trimmed)) return trimmed as VerifyMode;
  throw new Error(`REVIEW_VERIFY must be one of ${VERIFY_MODES.join(', ')}`);
}

export function validateReviewDiagram(raw: unknown): DiagramMode {
  const trimmed = String(raw ?? '').trim().toLowerCase();
  if (!trimmed) return 'off';
  if ((DIAGRAM_MODES as readonly string[]).includes(trimmed)) return trimmed as DiagramMode;
  throw new Error(`REVIEW_DIAGRAM must be one of ${DIAGRAM_MODES.join(', ')}`);
}

export function validateReviewMaxSteps(raw: unknown): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  if (!/^\d+$/.test(trimmed)) throw new Error('REVIEW_MAX_STEPS must be an integer between 1 and 100');
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new Error('REVIEW_MAX_STEPS must be an integer between 1 and 100');
  }
  return String(n);
}

export function validateAiSecretValue(field: AiSecretKey, raw: unknown): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) throw new Error(`${field} cannot be empty`);
  if (trimmed.length > 4096 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`${field} must be 1–4096 printable characters with no control characters`);
  }
  return trimmed;
}

function assertFiniteRange(value: unknown, field: string, min: number, max: number): void {
  if (value === undefined) return;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`${field} must be a number between ${min} and ${max}`);
  }
}

function validateProviderNode(node: unknown, depth: number): void {
  if (depth > 8) throw new Error('PROVIDER nesting depth exceeds maximum (8)');
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    throw new Error('PROVIDER must be a JSON object');
  }
  const spec = node as Record<string, unknown>;
  const type = spec.type;
  if (typeof type !== 'string') throw new Error('PROVIDER node is missing string "type"');

  if (spec.visibility !== undefined && spec.visibility !== null && spec.visibility !== '') {
    if (spec.visibility !== 'public' && spec.visibility !== 'private') {
      throw new Error(`Invalid provider visibility "${String(spec.visibility)}" (expected "public" or "private")`);
    }
  }

  switch (type) {
    case 'worker':
      if (spec.model !== undefined) {
        if (typeof spec.model !== 'string' || !spec.model.trim() || spec.model.length > 128) {
          throw new Error('worker provider "model" must be a non-empty string (max 128 chars)');
        }
      }
      assertFiniteRange(spec.maxConcurrency, 'worker.maxConcurrency', 1, 16);
      assertFiniteRange(spec.maxDiffKB, 'worker.maxDiffKB', 1, 2048);
      break;
    case 'self-hosted':
      assertFiniteRange(spec.offlineAfter, 'self-hosted.offlineAfter', 0, 86400);
      break;
    case 'http':
      if (typeof spec.url !== 'string') {
        throw new Error('http provider requires string "url"');
      }
      validateHttpRunnerUrl(spec.url);
      assertFiniteRange(spec.maxConcurrency, 'http.maxConcurrency', 1, 32);
      assertFiniteRange(spec.timeoutSec, 'http.timeoutSec', 30, 3600);
      break;
    case 'github-actions':
      if (typeof spec.repo !== 'string' || !REPO_RE.test(spec.repo) || spec.repo.includes('..')) {
        throw new Error('github-actions provider requires "repo" in "owner/name" format');
      }
      if (spec.workflow !== undefined) {
        if (typeof spec.workflow !== 'string' || !WORKFLOW_RE.test(spec.workflow) || spec.workflow.includes('..')) {
          throw new Error('github-actions provider "workflow" must be a safe filename');
        }
      }
      if (spec.ref !== undefined) {
        if (typeof spec.ref !== 'string' || !REF_RE.test(spec.ref) || spec.ref.includes('..')) {
          throw new Error('github-actions provider "ref" must be a valid git ref');
        }
      }
      assertFiniteRange(spec.maxConcurrency, 'github-actions.maxConcurrency', 1, 32);
      if (spec.pool !== undefined && spec.pool !== false && spec.pool !== true) {
        if (!spec.pool || typeof spec.pool !== 'object' || Array.isArray(spec.pool)) {
          throw new Error('github-actions "pool" must be a boolean or object');
        }
        const pool = spec.pool as Record<string, unknown>;
        assertFiniteRange(pool.idleTimeoutSec, 'pool.idleTimeoutSec', 0, 3600);
        assertFiniteRange(pool.maxRuntimeSec, 'pool.maxRuntimeSec', 60, 3000);
        assertFiniteRange(pool.minIdle, 'pool.minIdle', 0, 32);
        assertFiniteRange(pool.startupTimeoutSec, 'pool.startupTimeoutSec', 30, 1800);
      }
      break;
    case 'cascade':
      assertFiniteRange(spec.after, 'cascade.after', 0, 86400);
      if (!Array.isArray(spec.providers) || spec.providers.length === 0 || spec.providers.length > 16) {
        throw new Error('cascade provider requires "providers" with 1 to 16 entries');
      }
      for (const child of spec.providers) validateProviderNode(child, depth + 1);
      break;
    default:
      throw new Error(`Unknown provider type "${type}"`);
  }
}

export function validateProviderJson(raw: unknown): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) throw new Error('PROVIDER cannot be empty');
  if (trimmed.length > 16384) throw new Error('PROVIDER JSON exceeds maximum size (16 KB)');
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`PROVIDER is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  validateProviderNode(parsed, 0);
  return JSON.stringify(parsed);
}

function normalizeProviderForCompare(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw));
  } catch {
    return raw.trim();
  }
}

export function envDefaultsSnapshot(env: WorkerEnvVars): EffectiveAdminSettings {
  let check: CheckLevel = 'info';
  try { check = checkLevel(env); } catch {}
  let diagrams = false;
  try { diagrams = parseDiagramFlag(env.DIAGRAMS); } catch {}
  let diagramBranch = DEFAULT_DIAGRAM_BRANCH;
  try { diagramBranch = validateDiagramBranch(env.DIAGRAM_BRANCH || DEFAULT_DIAGRAM_BRANCH); } catch {}
  let allowedOwners = '';
  try { allowedOwners = validateAllowedOwners(env.ALLOWED_OWNERS); }
  catch { allowedOwners = String(env.ALLOWED_OWNERS || '').trim(); }
  let weeklyDigest = 'off';
  try { weeklyDigest = validateWeeklyDigest(env.WEEKLY_DIGEST); } catch {}
  let reviewModel = '';
  try { reviewModel = validateReviewModel('REVIEW_MODEL', env.REVIEW_MODEL); } catch {}
  let reviewVerify: VerifyMode = 'off';
  try { reviewVerify = validateReviewVerify(env.REVIEW_VERIFY); } catch {}
  let reviewVerifyModel = '';
  try { reviewVerifyModel = validateReviewModel('REVIEW_VERIFY_MODEL', env.REVIEW_VERIFY_MODEL); } catch {}
  let reviewDiagram: DiagramMode = 'off';
  try { reviewDiagram = validateReviewDiagram(env.REVIEW_DIAGRAM); } catch {}
  let reviewDiagramModel = '';
  try { reviewDiagramModel = validateReviewModel('REVIEW_DIAGRAM_MODEL', env.REVIEW_DIAGRAM_MODEL); } catch {}
  let reviewMaxSteps = '';
  try { reviewMaxSteps = validateReviewMaxSteps(env.REVIEW_MAX_STEPS); } catch {}
  return {
    CHECK: check,
    REVIEW_AUTHORS: logins(env.REVIEW_AUTHORS).join(', '),
    REVIEW_MODEL: reviewModel,
    REVIEW_VERIFY: reviewVerify,
    REVIEW_VERIFY_MODEL: reviewVerifyModel,
    REVIEW_DIAGRAM: reviewDiagram,
    REVIEW_DIAGRAM_MODEL: reviewDiagramModel,
    REVIEW_MAX_STEPS: reviewMaxSteps,
    ALLOWED_OWNERS: allowedOwners,
    ADMIN_USERS: parseAdminUserLogins(env.ADMIN_USERS).join(', '),
    DIAGRAMS: diagrams ? 'on' : 'off',
    DIAGRAM_BRANCH: diagramBranch,
    PROVIDER: normalizeProviderForCompare(env.PROVIDER || '{"type":"worker"}'),
    NOTIFY_WEBHOOK: String(env.NOTIFY_WEBHOOK || '').trim(),
    WEEKLY_DIGEST: weeklyDigest,
    ANTHROPIC_BASE_URL: String(env.ANTHROPIC_BASE_URL || '').trim(),
    OPENAI_BASE_URL: String(env.OPENAI_BASE_URL || '').trim(),
    GOOGLE_BASE_URL: String(env.GOOGLE_BASE_URL || '').trim(),
    MODEL_BASE_URL: String(env.MODEL_BASE_URL || '').trim(),
  };
}

/** Safely parses persisted DO overrides, ignoring invalid or unknown entries so startup never crashes. */
export function sanitizeStoredOverrides(raw: unknown): RuntimeSettingsOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: RuntimeSettingsOverrides = {};
  if (typeof obj.CHECK === 'string' && isCheckLevel(obj.CHECK.toLowerCase())) {
    out.CHECK = obj.CHECK.toLowerCase() as CheckLevel;
  }
  if (typeof obj.REVIEW_AUTHORS === 'string') {
    try { out.REVIEW_AUTHORS = validateReviewAuthors(obj.REVIEW_AUTHORS); } catch {}
  }
  if (typeof obj.REVIEW_MODEL === 'string') {
    try { out.REVIEW_MODEL = validateReviewModel('REVIEW_MODEL', obj.REVIEW_MODEL); } catch {}
  }
  if (typeof obj.REVIEW_VERIFY === 'string') {
    try { out.REVIEW_VERIFY = validateReviewVerify(obj.REVIEW_VERIFY); } catch {}
  }
  if (typeof obj.REVIEW_VERIFY_MODEL === 'string') {
    try { out.REVIEW_VERIFY_MODEL = validateReviewModel('REVIEW_VERIFY_MODEL', obj.REVIEW_VERIFY_MODEL); } catch {}
  }
  if (typeof obj.REVIEW_DIAGRAM === 'string') {
    try { out.REVIEW_DIAGRAM = validateReviewDiagram(obj.REVIEW_DIAGRAM); } catch {}
  }
  if (typeof obj.REVIEW_DIAGRAM_MODEL === 'string') {
    try { out.REVIEW_DIAGRAM_MODEL = validateReviewModel('REVIEW_DIAGRAM_MODEL', obj.REVIEW_DIAGRAM_MODEL); } catch {}
  }
  if (typeof obj.REVIEW_MAX_STEPS === 'string' || typeof obj.REVIEW_MAX_STEPS === 'number') {
    try { out.REVIEW_MAX_STEPS = validateReviewMaxSteps(obj.REVIEW_MAX_STEPS); } catch {}
  }
  if (typeof obj.ALLOWED_OWNERS === 'string') {
    try { out.ALLOWED_OWNERS = validateAllowedOwners(obj.ALLOWED_OWNERS); } catch {}
  }
  if (typeof obj.ADMIN_USERS === 'string') {
    try { out.ADMIN_USERS = validateAdminUsers(obj.ADMIN_USERS); } catch {}
  }
  if (obj.DIAGRAMS === 'on' || obj.DIAGRAMS === 'off') {
    out.DIAGRAMS = obj.DIAGRAMS;
  }
  if (typeof obj.DIAGRAM_BRANCH === 'string') {
    try { out.DIAGRAM_BRANCH = validateDiagramBranch(obj.DIAGRAM_BRANCH); } catch {}
  }
  if (typeof obj.PROVIDER === 'string') {
    try { out.PROVIDER = validateProviderJson(obj.PROVIDER); } catch {}
  }
  if (typeof obj.NOTIFY_WEBHOOK === 'string') {
    try { out.NOTIFY_WEBHOOK = validateNotifyWebhook(obj.NOTIFY_WEBHOOK); } catch {}
  }
  if (typeof obj.WEEKLY_DIGEST === 'string') {
    try { out.WEEKLY_DIGEST = validateWeeklyDigest(obj.WEEKLY_DIGEST); } catch {}
  }
  for (const key of AI_BASE_URL_KEYS) {
    if (typeof obj[key] === 'string') {
      try { out[key] = validateAiBaseUrl(key, obj[key]); } catch {}
    }
  }
  return out;
}

/**
 * Validates an admin settings update and merges it with existing overrides.
 * Fields equal to the normalized env default (or explicitly null) are dropped from overrides
 * so future wrangler.jsonc env updates continue to apply to untouched keys.
 */
export function mergeValidatedOverrides(
  current: RuntimeSettingsOverrides,
  patch: Record<string, unknown>,
  env: WorkerEnvVars,
): RuntimeSettingsOverrides {
  const defaults = envDefaultsSnapshot(env);
  const next: RuntimeSettingsOverrides = { ...current };

  if ('CHECK' in patch) {
    if (patch.CHECK === null) delete next.CHECK;
    else {
      const v = String(patch.CHECK ?? '').trim().toLowerCase();
      if (v === defaults.CHECK) delete next.CHECK;
      else {
        if (!isCheckLevel(v)) throw new Error(`CHECK must be one of ${CHECK_LEVELS.join(', ')}`);
        next.CHECK = v;
      }
    }
  }

  if ('REVIEW_AUTHORS' in patch) {
    if (patch.REVIEW_AUTHORS === null) delete next.REVIEW_AUTHORS;
    else {
      const rawNorm = logins(patch.REVIEW_AUTHORS).join(', ');
      if (rawNorm === defaults.REVIEW_AUTHORS) delete next.REVIEW_AUTHORS;
      else {
        const v = validateReviewAuthors(patch.REVIEW_AUTHORS);
        if (v === defaults.REVIEW_AUTHORS) delete next.REVIEW_AUTHORS;
        else next.REVIEW_AUTHORS = v;
      }
    }
  }

  if ('REVIEW_MODEL' in patch) {
    if (patch.REVIEW_MODEL === null) delete next.REVIEW_MODEL;
    else {
      const v = validateReviewModel('REVIEW_MODEL', patch.REVIEW_MODEL);
      if (v === defaults.REVIEW_MODEL) delete next.REVIEW_MODEL;
      else next.REVIEW_MODEL = v;
    }
  }

  if ('REVIEW_VERIFY' in patch) {
    if (patch.REVIEW_VERIFY === null) delete next.REVIEW_VERIFY;
    else {
      const v = validateReviewVerify(patch.REVIEW_VERIFY);
      if (v === defaults.REVIEW_VERIFY) delete next.REVIEW_VERIFY;
      else next.REVIEW_VERIFY = v;
    }
  }

  if ('REVIEW_VERIFY_MODEL' in patch) {
    if (patch.REVIEW_VERIFY_MODEL === null) delete next.REVIEW_VERIFY_MODEL;
    else {
      const v = validateReviewModel('REVIEW_VERIFY_MODEL', patch.REVIEW_VERIFY_MODEL);
      if (v === defaults.REVIEW_VERIFY_MODEL) delete next.REVIEW_VERIFY_MODEL;
      else next.REVIEW_VERIFY_MODEL = v;
    }
  }

  if ('REVIEW_DIAGRAM' in patch) {
    if (patch.REVIEW_DIAGRAM === null) delete next.REVIEW_DIAGRAM;
    else {
      const v = validateReviewDiagram(patch.REVIEW_DIAGRAM);
      if (v === defaults.REVIEW_DIAGRAM) delete next.REVIEW_DIAGRAM;
      else next.REVIEW_DIAGRAM = v;
    }
  }

  if ('REVIEW_DIAGRAM_MODEL' in patch) {
    if (patch.REVIEW_DIAGRAM_MODEL === null) delete next.REVIEW_DIAGRAM_MODEL;
    else {
      const v = validateReviewModel('REVIEW_DIAGRAM_MODEL', patch.REVIEW_DIAGRAM_MODEL);
      if (v === defaults.REVIEW_DIAGRAM_MODEL) delete next.REVIEW_DIAGRAM_MODEL;
      else next.REVIEW_DIAGRAM_MODEL = v;
    }
  }

  if ('REVIEW_MAX_STEPS' in patch) {
    if (patch.REVIEW_MAX_STEPS === null) delete next.REVIEW_MAX_STEPS;
    else {
      const v = validateReviewMaxSteps(patch.REVIEW_MAX_STEPS);
      if (v === defaults.REVIEW_MAX_STEPS) delete next.REVIEW_MAX_STEPS;
      else next.REVIEW_MAX_STEPS = v;
    }
  }

  if ('ALLOWED_OWNERS' in patch) {
    if (patch.ALLOWED_OWNERS === null) delete next.ALLOWED_OWNERS;
    else {
      const v = validateAllowedOwners(patch.ALLOWED_OWNERS);
      if (v === defaults.ALLOWED_OWNERS) delete next.ALLOWED_OWNERS;
      else next.ALLOWED_OWNERS = v;
    }
  }

  if ('ADMIN_USERS' in patch) {
    if (patch.ADMIN_USERS === null) delete next.ADMIN_USERS;
    else {
      const rawItems = list(patch.ADMIN_USERS);
      const rawNorm = rawItems.map(s => s.toLowerCase()).join(', ');
      if (rawNorm === defaults.ADMIN_USERS && rawItems.every(s => ADMIN_LOGIN_RE.test(s.toLowerCase()))) {
        delete next.ADMIN_USERS;
      } else {
        const v = validateAdminUsers(patch.ADMIN_USERS);
        if (v === defaults.ADMIN_USERS) delete next.ADMIN_USERS;
        else next.ADMIN_USERS = v;
      }
    }
  }

  if ('DIAGRAMS' in patch) {
    if (patch.DIAGRAMS === null) delete next.DIAGRAMS;
    else {
      const v = String(patch.DIAGRAMS ?? '').trim().toLowerCase();
      if (v === defaults.DIAGRAMS) delete next.DIAGRAMS;
      else {
        if (v !== 'on' && v !== 'off') throw new Error('DIAGRAMS must be "on" or "off"');
        next.DIAGRAMS = v;
      }
    }
  }

  if ('DIAGRAM_BRANCH' in patch) {
    if (patch.DIAGRAM_BRANCH === null) delete next.DIAGRAM_BRANCH;
    else {
      const trimmed = String(patch.DIAGRAM_BRANCH ?? '').trim() || DEFAULT_DIAGRAM_BRANCH;
      if (trimmed === defaults.DIAGRAM_BRANCH) delete next.DIAGRAM_BRANCH;
      else {
        const v = validateDiagramBranch(trimmed);
        if (v === defaults.DIAGRAM_BRANCH) delete next.DIAGRAM_BRANCH;
        else next.DIAGRAM_BRANCH = v;
      }
    }
  }

  if ('PROVIDER' in patch) {
    if (patch.PROVIDER === null) delete next.PROVIDER;
    else {
      const rawNorm = normalizeProviderForCompare(String(patch.PROVIDER ?? ''));
      if (rawNorm === defaults.PROVIDER) delete next.PROVIDER;
      else {
        const v = validateProviderJson(patch.PROVIDER);
        if (v === defaults.PROVIDER) delete next.PROVIDER;
        else next.PROVIDER = v;
      }
    }
  }

  if ('NOTIFY_WEBHOOK' in patch) {
    if (patch.NOTIFY_WEBHOOK === null) delete next.NOTIFY_WEBHOOK;
    else {
      const trimmed = String(patch.NOTIFY_WEBHOOK ?? '').trim();
      if (trimmed === defaults.NOTIFY_WEBHOOK) delete next.NOTIFY_WEBHOOK;
      else {
        const v = validateNotifyWebhook(trimmed);
        if (v === defaults.NOTIFY_WEBHOOK) delete next.NOTIFY_WEBHOOK;
        else next.NOTIFY_WEBHOOK = v;
      }
    }
  }

  if ('WEEKLY_DIGEST' in patch) {
    if (patch.WEEKLY_DIGEST === null) delete next.WEEKLY_DIGEST;
    else {
      const v = validateWeeklyDigest(patch.WEEKLY_DIGEST);
      if (v === defaults.WEEKLY_DIGEST) delete next.WEEKLY_DIGEST;
      else next.WEEKLY_DIGEST = v;
    }
  }

  for (const key of AI_BASE_URL_KEYS) {
    if (!(key in patch)) continue;
    if (patch[key] === null) delete next[key];
    else {
      const trimmed = String(patch[key] ?? '').trim();
      if (trimmed === defaults[key]) delete next[key];
      else {
        const v = validateAiBaseUrl(key, trimmed);
        if (v === defaults[key]) delete next[key];
        else next[key] = v;
      }
    }
  }

  return next;
}

export function settings(env: WorkerEnvVars, overrides?: RuntimeSettingsOverrides): WorkerSettings {
  const eff: WorkerEnvVars = overrides ? { ...env, ...overrides } : env;
  if (!eff.BOT_SLUG) throw new Error('BOT_SLUG is not set');
  const diagrams = parseDiagramFlag(eff.DIAGRAMS);
  const diagramBranch = validateDiagramBranch(eff.DIAGRAM_BRANCH || DEFAULT_DIAGRAM_BRANCH);
  let weeklyDigest = 'off';
  try { weeklyDigest = validateWeeklyDigest(eff.WEEKLY_DIGEST); } catch {}
  let reviewModel = '';
  try { reviewModel = validateReviewModel('REVIEW_MODEL', eff.REVIEW_MODEL); } catch {}
  let reviewVerify: VerifyMode = 'off';
  try { reviewVerify = validateReviewVerify(eff.REVIEW_VERIFY); } catch {}
  let reviewVerifyModel = '';
  try { reviewVerifyModel = validateReviewModel('REVIEW_VERIFY_MODEL', eff.REVIEW_VERIFY_MODEL); } catch {}
  let reviewDiagram: DiagramMode = 'off';
  try { reviewDiagram = validateReviewDiagram(eff.REVIEW_DIAGRAM); } catch {}
  let reviewDiagramModel = '';
  try { reviewDiagramModel = validateReviewModel('REVIEW_DIAGRAM_MODEL', eff.REVIEW_DIAGRAM_MODEL); } catch {}
  let reviewMaxSteps = 0;
  try {
    const parsedSteps = validateReviewMaxSteps(eff.REVIEW_MAX_STEPS);
    if (parsedSteps) reviewMaxSteps = Number(parsedSteps);
  } catch {}
  return {
    bot: eff.BOT_SLUG,
    command: `@${eff.BOT_SLUG} review`,
    authors: logins(eff.REVIEW_AUTHORS),
    allowedOwners: parseAllowedOwners(eff.ALLOWED_OWNERS),
    adminUsers: parseAdminUserLogins(eff.ADMIN_USERS),
    api: eff.GITHUB_API || 'https://api.github.com',
    provider: eff.PROVIDER || '{"type":"worker"}',
    appId: String(eff.GITHUB_APP_ID || ''),
    check: checkLevel(eff),
    diagrams,
    diagramBranch,
    notifyWebhook: String(eff.NOTIFY_WEBHOOK || '').trim(),
    weeklyDigest,
    reviewModel,
    reviewVerify,
    reviewVerifyModel,
    reviewDiagram,
    reviewDiagramModel,
    reviewMaxSteps,
  };
}

/** REVIEW_AUTHORS (lower-cased) against a GraphQL login, which drops a bot's "[bot]" suffix. */
export function graphqlAuthorAllowed(authors: readonly string[], login: string | undefined | null): boolean {
  const l = String(login || '').toLowerCase();
  return authors.some(a => a.replace(/\[bot\]$/, '') === l);
}

// How long reconciliation waits before re-opening a finished task: done/skipped wait 6 h;
// a failed task gets one quick reopen after 30 min, then backs off to 6 h and 24 h.
const FAILED_REOPEN_S = [30 * 60, 6 * 3600, 24 * 3600] as const;
export function reopenWaitMs(state: string, reopens = 0): number {
  if (state !== 'failed') return 6 * 3600 * 1000;
  return FAILED_REOPEN_S[Math.min(Math.max(0, reopens | 0), FAILED_REOPEN_S.length - 1)]! * 1000;
}

export type HttpRunnerVerifyResult =
  | {
    ok: true;
    status: number;
    latencyMs: number;
    runner: {
      mode: string;
      busy: number;
      capacity: number;
      workerUrlConfigured: boolean;
    };
  }
  | {
    ok: false;
    status: number;
    latencyMs: number;
    error: string;
  };

/**
 * Parses an HTTP runner's POST /verify response.
 * Requires an explicit JSON object with `ok: true` so generic HTTP 200 pages (HTML / SPA fallbacks)
 * are never misreported as a connected LiteCR HTTP runner.
 */
export function parseHttpRunnerVerifyResponse(
  status: number,
  ok: boolean,
  text: string,
  latencyMs: number,
): HttpRunnerVerifyResult {
  let data: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = text ? JSON.parse(text) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {}
  if (!ok) {
    const hint = status === 401 || status === 403
      ? 'RUNNER_TOKEN mismatch: the runner rejected this Worker\'s RUNNER_TOKEN.'
      : status === 404
        ? 'Endpoint returned 404 on POST /verify. Make sure the service is running LiteCR HTTP runner (`serve`).'
        : status >= 300 && status < 400
          ? `Endpoint returned HTTP ${status} redirect (redirects are not allowed for HTTP runner endpoints).`
          : `Runner returned HTTP ${status}${data?.error ? `: ${String(data.error)}` : ''}`;
    return { ok: false, status, latencyMs, error: hint };
  }
  if (!data || data.ok !== true) {
    return {
      ok: false,
      status,
      latencyMs,
      error: 'Endpoint did not return a valid LiteCR HTTP runner verification response (expected JSON { ok: true }).',
    };
  }
  return {
    ok: true,
    status,
    latencyMs,
    runner: {
      mode: typeof data.mode === 'string' ? data.mode : 'http',
      busy: typeof data.busy === 'number' ? data.busy : 0,
      capacity: typeof data.capacity === 'number' ? data.capacity : 1,
      workerUrlConfigured: Boolean(data.workerUrlConfigured),
    },
  };
}
