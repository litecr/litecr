import { parseDiagramFlag, validateDiagramBranch, DEFAULT_DIAGRAM_BRANCH } from '../../core/diagram-shared.ts';

export interface WorkerEnvVars {
  BOT_SLUG?: string;
  CHECK?: string;
  CHECKS?: string;
  CHECK_MODE?: string;
  DIAGRAMS?: string;
  DIAGRAM_BRANCH?: string;
  REVIEW_AUTHORS?: string;
  GITHUB_API?: string;
  PROVIDER?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  RUNNER_TOKEN?: string;
  SETUP_ENABLED?: string;
  NOTIFY_WEBHOOK?: string;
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

export async function hmacHex(secret: string, body: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, body);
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

export interface WorkerSettings {
  bot: string;
  command: string;
  authors: string[];
  api: string;
  provider: string;
  appId: string;
  check: CheckLevel;
  diagrams: boolean;
  diagramBranch: string;
}

export function settings(env: WorkerEnvVars): WorkerSettings {
  if (!env.BOT_SLUG) throw new Error('BOT_SLUG is not set');
  const diagrams = parseDiagramFlag(env.DIAGRAMS);
  const diagramBranch = validateDiagramBranch(env.DIAGRAM_BRANCH || DEFAULT_DIAGRAM_BRANCH);
  return {
    bot: env.BOT_SLUG,
    command: `@${env.BOT_SLUG} review`,
    authors: logins(env.REVIEW_AUTHORS),
    api: env.GITHUB_API || 'https://api.github.com',
    provider: env.PROVIDER || '{"type":"worker"}',
    appId: String(env.GITHUB_APP_ID || ''),
    check: checkLevel(env),
    diagrams,
    diagramBranch,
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
