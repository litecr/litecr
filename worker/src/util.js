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

export function settings(env) {
  if (!env.BOT_SLUG) throw new Error('BOT_SLUG is not set');
  return {
    bot: env.BOT_SLUG,
    command: `@${env.BOT_SLUG} review`,
    authors: logins(env.REVIEW_AUTHORS),
    api: env.GITHUB_API || 'https://api.github.com',
    provider: env.PROVIDER || '{"type":"worker"}',
    appId: String(env.GITHUB_APP_ID || ''),
    checks: env.CHECKS === 'off' ? 'off' : 'on',          // Check Runs for auto reviews and re-runs
    checkMode: env.CHECK_MODE === 'strict' ? 'strict' : 'informational',
  };
}

/** REVIEW_AUTHORS (lower-cased) against a GraphQL login, which drops a bot's "[bot]" suffix. */
export function graphqlAuthorAllowed(authors, login) {
  const l = String(login || '').toLowerCase();
  return authors.some(a => a.replace(/\[bot\]$/, '') === l);
}
