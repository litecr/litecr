import { parseDiagramFlag, validateDiagramBranch, DEFAULT_DIAGRAM_BRANCH } from '../../core/diagram-shared.js';

const enc = new TextEncoder();

export function safeEqual(a, b) {
  const x = enc.encode(String(a)), y = enc.encode(String(b));
  if (x.length !== y.length || !x.length) return false;
  return crypto.subtle.timingSafeEqual(x, y);
}

export async function hmacHex(secret, body) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, body);
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const list = v => String(v || '').split(',').map(s => s.trim()).filter(Boolean);
const logins = v => list(v).map(s => s.toLowerCase()); // GitHub logins are case-insensitive

// CHECK: how much the bot's verdict counts.
//   off    no Check; reviews are comments
//   info   (default) a Check that is a success only for "No issues found", otherwise neutral
//   strict the Check fails on blocking findings (make it required in a ruleset to block merging)
//   full   strict, and reviews carry the verdict: REQUEST_CHANGES on blocking findings, APPROVE when clean
// The older CHECKS=off / CHECK_MODE=strict still work.
export const CHECK_LEVELS = ['off', 'info', 'strict', 'full'];
export function checkLevel(env) {
  const v = String(env.CHECK || '').toLowerCase();
  if (CHECK_LEVELS.includes(v)) return v;
  if (v) throw new Error(`CHECK must be one of ${CHECK_LEVELS.join(', ')}`);
  if (env.CHECKS === 'off') return 'off';
  return env.CHECK_MODE === 'strict' ? 'strict' : 'info';
}

export function settings(env) {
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
export function graphqlAuthorAllowed(authors, login) {
  const l = String(login || '').toLowerCase();
  return authors.some(a => a.replace(/\[bot\]$/, '') === l);
}

// How long reconciliation waits before re-opening a finished task: done/skipped wait 6 h;
// a failed task gets one quick reopen after 30 min, then backs off to 6 h and 24 h.
const FAILED_REOPEN_S = [30 * 60, 6 * 3600, 24 * 3600];
export function reopenWaitMs(state, reopens = 0) {
  if (state !== 'failed') return 6 * 3600 * 1000;
  return FAILED_REOPEN_S[Math.min(Math.max(0, reopens | 0), FAILED_REOPEN_S.length - 1)] * 1000;
}
