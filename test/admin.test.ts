import assert from 'node:assert/strict';
import test from 'node:test';
import {
  adminAuthSource,
  adminGitHubUsers,
  adminSecret,
  createOAuthSessionCookieValue,
  createSessionCookieValue,
  deriveCsrfToken,
  handleAdmin,
  isAdminEnabled,
  isGitHubOAuthEnabled,
  secretStatus,
  verifyOAuthSessionCookieValue,
  verifySessionCookieValue,
  type AdminHubState,
} from '../worker/src/admin.ts';
import {
  envDefaultsSnapshot,
  mergeValidatedOverrides,
  sanitizeStoredOverrides,
  settings,
  validateNotifyWebhook,
  validateProviderJson,
  validateReviewAuthors,
  type RuntimeSettingsOverrides,
  type WorkerEnvVars,
} from '../worker/src/util.ts';
import { eventTask } from '../worker/src/events.ts';

function sampleHubState(overrides: RuntimeSettingsOverrides = {}, env: WorkerEnvVars = {}): AdminHubState {
  const defaults = envDefaultsSnapshot(env);
  const eff = settings({ BOT_SLUG: 'sayu-bot', GITHUB_APP_ID: '12345', ...env }, overrides);
  return {
    status: {
      counts: { done: 5, pending: 1, failed: 0 },
      runners: [{ id: 'r1', name: 'devbox1', capacity: 2, since: 1700000000000 }],
      booting: [],
      recent: [{
        id: 42,
        repo: 'litecr/litecr',
        pr: 26,
        head_sha: '90f86fc9dbc69f65',
        trigger: 'auto',
        state: 'done',
        provider: 'p.0',
        attempts: 1,
        detail: 'clean <script>alert(1)</script>',
        updated_at: 1700000100000,
      }],
    },
    config: {
      effective: {
        CHECK: eff.check,
        REVIEW_AUTHORS: eff.authors.join(', '),
        DIAGRAMS: eff.diagrams ? 'on' : 'off',
        DIAGRAM_BRANCH: eff.diagramBranch,
        PROVIDER: eff.provider,
        NOTIFY_WEBHOOK: eff.notifyWebhook,
      },
      envDefaults: defaults,
      overrides,
      readonly: {
        botSlug: eff.bot,
        appId: eff.appId,
        githubApi: eff.api,
      },
    },
  };
}

function createFakeHub(env: WorkerEnvVars) {
  let overrides: RuntimeSettingsOverrides = {};
  let reconcileCalls = 0;
  return {
    get overrides() { return overrides; },
    get reconcileCalls() { return reconcileCalls; },
    async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      if (url.pathname === '/admin/state' && req.method === 'GET') {
        return Response.json(sampleHubState(overrides, env));
      }
      if (url.pathname === '/admin/settings' && req.method === 'POST') {
        const body = await req.json() as { reset?: boolean; patch?: Record<string, unknown> };
        try {
          overrides = body.reset ? {} : mergeValidatedOverrides(overrides, body.patch || {}, env);
          return Response.json({ ok: true, config: sampleHubState(overrides, env).config });
        } catch (err) {
          return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
        }
      }
      if (url.pathname === '/reconcile' && req.method === 'POST') {
        reconcileCalls++;
        return Response.json({ created: 2 });
      }
      return new Response('not found', { status: 404 });
    },
  };
}

test('isAdminEnabled and adminAuthSource enforce fail-closed token gating', () => {
  assert.equal(isAdminEnabled({}), false);
  assert.equal(adminAuthSource({}), 'none');
  assert.equal(isAdminEnabled({ RUNNER_TOKEN: '   ' }), false);

  assert.equal(isAdminEnabled({ RUNNER_TOKEN: 'rt-secret' }), true);
  assert.equal(adminSecret({ RUNNER_TOKEN: 'rt-secret' }), 'rt-secret');
  assert.equal(adminAuthSource({ RUNNER_TOKEN: 'rt-secret' }), 'RUNNER_TOKEN');

  assert.equal(adminSecret({ RUNNER_TOKEN: 'rt-secret', ADMIN_TOKEN: 'adm-secret' }), 'adm-secret');
  assert.equal(adminAuthSource({ RUNNER_TOKEN: 'rt-secret', ADMIN_TOKEN: 'adm-secret' }), 'ADMIN_TOKEN');

  assert.equal(isAdminEnabled({ RUNNER_TOKEN: 'rt-secret', ADMIN_ENABLED: 'off' }), false);
  assert.equal(isAdminEnabled({ ADMIN_TOKEN: 'adm-secret', ADMIN_ENABLED: 'OFF' }), false);
});

test('secretStatus reports only booleans and never leaks secret values', () => {
  const env: WorkerEnvVars = {
    GITHUB_APP_PRIVATE_KEY: 'SUPER_SECRET_PEM',
    RUNNER_TOKEN: 'SUPER_SECRET_RUNNER',
    ANTHROPIC_API_KEY: 'sk-ant-secret-value',
  };
  const items = secretStatus(env);
  const serialized = JSON.stringify(items);
  assert.ok(!serialized.includes('SUPER_SECRET'));
  assert.ok(!serialized.includes('sk-ant-secret-value'));
  assert.equal(items.find(i => i.name === 'GITHUB_APP_PRIVATE_KEY')?.configured, true);
  assert.equal(items.find(i => i.name === 'GITHUB_WEBHOOK_SECRET')?.configured, false);
  assert.equal(items.find(i => i.name === 'ANTHROPIC_API_KEY')?.configured, true);
  assert.equal(items.find(i => i.name === 'OPENAI_API_KEY')?.configured, false);
});

test('session cookie HMAC verification detects expiry, tampering, and secret rotation', async () => {
  const now = 1_700_000_000;
  const created = await createSessionCookieValue('secret-1', now);
  const ok = await verifySessionCookieValue(created.value, 'secret-1', now + 60);
  assert.ok(ok);
  assert.equal(ok.nonce, created.nonce);

  assert.equal(await verifySessionCookieValue(created.value, 'secret-2', now + 60), null, 'secret rotation invalidates cookie');
  assert.equal(await verifySessionCookieValue(created.value, 'secret-1', created.exp + 1), null, 'expired cookie rejected');
  assert.equal(await verifySessionCookieValue(created.value.slice(0, -1) + (created.value.endsWith('0') ? '1' : '0'), 'secret-1', now + 60), null, 'tampered signature rejected');
  assert.equal(await verifySessionCookieValue('malformed', 'secret-1', now + 60), null);
});

test('validators enforce strict bounds on authors, webhooks, and provider JSON', () => {
  assert.equal(validateReviewAuthors('Alice, bob, alice, dependabot[bot]'), 'alice, bob, dependabot[bot]');
  assert.equal(validateReviewAuthors(''), '');
  assert.throws(() => validateReviewAuthors('bad/user'));
  assert.throws(() => validateReviewAuthors('-leading'));

  assert.equal(validateNotifyWebhook(''), '');
  assert.equal(validateNotifyWebhook('https://hooks.slack.com/services/T00/B00/XXX'), 'https://hooks.slack.com/services/T00/B00/XXX');
  assert.throws(() => validateNotifyWebhook('http://hooks.example.com/notify'), /https:\/\//);
  assert.throws(() => validateNotifyWebhook('https://127.0.0.1/hook'), /localhost|private/);
  assert.throws(() => validateNotifyWebhook('https://169.254.169.254/latest/meta-data'), /localhost|private/);
  assert.throws(() => validateNotifyWebhook('https://localhost/hook'), /localhost|private/);
  assert.throws(() => validateNotifyWebhook('https://[::ffff:127.0.0.1]/hook'), /localhost|private/);
  assert.throws(() => validateNotifyWebhook('https://[fc00::1]/hook'), /localhost|private/);
  assert.throws(() => validateNotifyWebhook('https://[fd12::1]/hook'), /localhost|private/);
  assert.throws(() => validateNotifyWebhook('https://[fe80::1]/hook'), /localhost|private/);
  // Normal public domains starting with fc/fd must NOT be treated as IPv6 ULA literals
  assert.equal(validateNotifyWebhook('https://fcm.googleapis.com/fcm/send'), 'https://fcm.googleapis.com/fcm/send');
  assert.equal(validateNotifyWebhook('https://fdroid.example.com/hook'), 'https://fdroid.example.com/hook');

  assert.equal(validateProviderJson('{"type": "worker", "maxConcurrency": 2}'), '{"type":"worker","maxConcurrency":2}');
  assert.equal(
    validateProviderJson('{"type":"cascade","after":120,"providers":[{"type":"self-hosted"},{"type":"github-actions","repo":"litecr/runner","pool":true,"visibility":"public"}]}'),
    '{"type":"cascade","after":120,"providers":[{"type":"self-hosted"},{"type":"github-actions","repo":"litecr/runner","pool":true,"visibility":"public"}]}',
  );
  assert.throws(() => validateProviderJson('{bad json'));
  assert.throws(() => validateProviderJson('{"type":"unknown"}'));
  assert.throws(() => validateProviderJson('{"type":"github-actions"}'), /repo/);
  assert.throws(() => validateProviderJson('{"type":"github-actions","repo":"../bad"}'), /repo/);
  assert.throws(() => validateProviderJson('{"type":"cascade","providers":[]}'), /1 to 16/);
  assert.throws(() => validateProviderJson('{"type":"worker","visibility":"internal"}'), /visibility/);
});

test('mergeValidatedOverrides drops fields equal to env defaults and settings() applies live overrides', () => {
  const env: WorkerEnvVars = {
    BOT_SLUG: 'sayu-bot',
    CHECK: 'info',
    REVIEW_AUTHORS: 'alice',
    DIAGRAMS: 'off',
    DIAGRAM_BRANCH: 'pr-review-bot-assets',
    PROVIDER: '{"type":"worker"}',
    NOTIFY_WEBHOOK: '',
  };

  const merged = mergeValidatedOverrides({}, {
    CHECK: 'full',
    REVIEW_AUTHORS: 'alice', // matches env default -> not stored as override
    DIAGRAMS: 'on',
    PROVIDER: '{\n  "type": "worker"\n}', // matches normalized env default -> not stored
    NOTIFY_WEBHOOK: 'https://hooks.example.com/notify',
  }, env);
  assert.deepEqual(merged, {
    CHECK: 'full',
    DIAGRAMS: 'on',
    NOTIFY_WEBHOOK: 'https://hooks.example.com/notify',
  });

  const eff = settings(env, merged);
  assert.equal(eff.check, 'full');
  assert.deepEqual(eff.authors, ['alice']);
  assert.equal(eff.diagrams, true);
  assert.equal(eff.notifyWebhook, 'https://hooks.example.com/notify');

  // Explicit empty REVIEW_AUTHORS overrides non-empty env default
  const openToAll = mergeValidatedOverrides(merged, { REVIEW_AUTHORS: '' }, env);
  assert.equal(openToAll.REVIEW_AUTHORS, '');
  assert.deepEqual(settings(env, openToAll).authors, []);

  // Setting back to env default or null clears the override
  const cleared = mergeValidatedOverrides(openToAll, { CHECK: 'info', REVIEW_AUTHORS: null }, env);
  assert.equal(cleared.CHECK, undefined);
  assert.equal(cleared.REVIEW_AUTHORS, undefined);

  // sanitizeStoredOverrides ignores corrupted entries instead of throwing
  assert.deepEqual(sanitizeStoredOverrides({ CHECK: 'strict', PROVIDER: '{broken', NOTIFY_WEBHOOK: 'http://bad' }), { CHECK: 'strict' });
  assert.deepEqual(
    sanitizeStoredOverrides({ NOTIFY_WEBHOOK: 'https://fcm.googleapis.com/hook' }),
    { NOTIFY_WEBHOOK: 'https://fcm.googleapis.com/hook' },
  );
});

test('mergeValidatedOverrides allows saving other fields when unchanged env defaults fail strict validators', () => {
  const legacyEnv: WorkerEnvVars = {
    BOT_SLUG: 'sayu-bot',
    CHECK: 'info',
    REVIEW_AUTHORS: 'alice_acme',
    DIAGRAMS: 'off',
    DIAGRAM_BRANCH: 'pr-review-bot-assets',
    PROVIDER: '{"type":"worker","maxConcurrency":32}',
    NOTIFY_WEBHOOK: 'http://internal/hook',
  };

  // Full form submission with only CHECK changed must succeed and store only CHECK
  const merged = mergeValidatedOverrides({}, {
    CHECK: 'full',
    REVIEW_AUTHORS: 'alice_acme',
    DIAGRAMS: 'off',
    DIAGRAM_BRANCH: 'pr-review-bot-assets',
    PROVIDER: '{\n  "type": "worker",\n  "maxConcurrency": 32\n}',
    NOTIFY_WEBHOOK: 'http://internal/hook',
  }, legacyEnv);
  assert.deepEqual(merged, { CHECK: 'full' });

  // Modifying a legacy field to a different invalid value still fails validation
  assert.throws(() => mergeValidatedOverrides(merged, {
    NOTIFY_WEBHOOK: 'http://other-internal/hook',
  }, legacyEnv), /https/);
});

test('eventTask supports deferred author filtering for live Hub overrides without breaking default behavior', () => {
  const payload = {
    action: 'opened',
    pull_request: { number: 7, state: 'open', draft: false, user: { login: 'Bob' }, head: { sha: 'abc123' } },
    repository: { full_name: 'litecr/litecr', private: false },
    installation: { id: 99 },
  };
  const cfg = { authors: ['alice'], appId: '1', bot: 'sayu-bot' };
  assert.equal(eventTask('pull_request', payload, cfg), null);
  const deferred = eventTask('pull_request', payload, cfg, { deferAuthorFilter: true });
  assert.ok(deferred);
  assert.equal(deferred.prAuthor, 'Bob');
  assert.equal(deferred.trigger, 'auto');
});

test('handleAdmin end-to-end auth, CSRF, settings update, reconcile, reset, and logout', async () => {
  const env: WorkerEnvVars = {
    BOT_SLUG: 'sayu-bot',
    GITHUB_APP_ID: '12345',
    RUNNER_TOKEN: 'runner-secret-xyz',
    ADMIN_TOKEN: 'admin-secret-999',
    ANTHROPIC_API_KEY: 'sk-ant-do-not-leak',
    CHECK: 'info',
  };
  const fakeHub = createFakeHub(env);

  // Disabled when no token
  const disabled = await handleAdmin(new Request('https://bot.example.com/admin'), {}, fakeHub);
  assert.equal(disabled.status, 404);

  // Unauthenticated GET /admin shows login page; API returns 401
  const loginPage = await handleAdmin(new Request('https://bot.example.com/admin'), env, fakeHub);
  assert.equal(loginPage.status, 200);
  assert.match(await loginPage.text(), /LiteCR Admin/);
  assert.equal(loginPage.headers.get('cache-control'), 'no-store');
  assert.equal(loginPage.headers.get('x-frame-options'), 'DENY');

  const unauthApi = await handleAdmin(new Request('https://bot.example.com/admin/api/state'), env, fakeHub);
  assert.equal(unauthApi.status, 401);

  // Cross-origin login blocked
  const crossLogin = await handleAdmin(new Request('https://bot.example.com/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' },
    body: new URLSearchParams({ token: 'admin-secret-999' }),
  }), env, fakeHub);
  assert.equal(crossLogin.status, 403);

  // Wrong token rejected (including RUNNER_TOKEN when ADMIN_TOKEN is set)
  const badLogin = await handleAdmin(new Request('https://bot.example.com/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://bot.example.com' },
    body: new URLSearchParams({ token: 'runner-secret-xyz' }),
  }), env, fakeHub);
  assert.equal(badLogin.status, 401);

  // Valid login sets HttpOnly Secure SameSite=Lax cookie
  const goodLogin = await handleAdmin(new Request('https://bot.example.com/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://bot.example.com' },
    body: new URLSearchParams({ token: 'admin-secret-999' }),
  }), env, fakeHub);
  assert.equal(goodLogin.status, 303);
  assert.equal(goodLogin.headers.get('location'), '/admin');
  const setCookie = goodLogin.headers.get('set-cookie') || '';
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Path=\/admin/);
  const cookiePair = setCookie.split(';')[0]!;
  const cookieVal = cookiePair.slice('litecr_admin_session='.length);
  const verified = await verifySessionCookieValue(cookieVal, 'admin-secret-999');
  assert.ok(verified);
  const csrf = await deriveCsrfToken('admin-secret-999', verified.nonce);

  // Authenticated GET /admin renders dashboard without leaking secrets or unescaped script tags
  const dashRes = await handleAdmin(new Request('https://bot.example.com/admin', {
    headers: { cookie: cookiePair },
  }), env, fakeHub);
  assert.equal(dashRes.status, 200);
  const dashHtml = await dashRes.text();
  assert.ok(dashHtml.includes('Runtime Settings'));
  assert.ok(!dashHtml.includes('sk-ant-do-not-leak'));
  assert.ok(!dashHtml.includes('admin-secret-999'));
  assert.ok(!dashHtml.includes('<script>alert(1)</script>'), 'script tag in task detail must be escaped');

  // Missing CSRF on settings POST returns 403
  const noCsrf = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie: cookiePair },
    body: JSON.stringify({ CHECK: 'full' }),
  }), env, fakeHub);
  assert.equal(noCsrf.status, 403);

  // Valid CSRF updates settings
  const saveRes = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://bot.example.com',
      cookie: cookiePair,
      'x-csrf-token': csrf,
    },
    body: JSON.stringify({ CHECK: 'full', DIAGRAMS: 'on', REVIEW_AUTHORS: 'stkevintan' }),
  }), env, fakeHub);
  assert.equal(saveRes.status, 200);
  const saveJson = await saveRes.json() as { ok: boolean; config: { effective: { CHECK: string; DIAGRAMS: string; REVIEW_AUTHORS: string } } };
  assert.equal(saveJson.ok, true);
  assert.equal(saveJson.config.effective.CHECK, 'full');
  assert.equal(saveJson.config.effective.DIAGRAMS, 'on');
  assert.equal(saveJson.config.effective.REVIEW_AUTHORS, 'stkevintan');

  // Invalid settings return 400
  const badSave = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://bot.example.com',
      cookie: cookiePair,
      'x-csrf-token': csrf,
    },
    body: JSON.stringify({ CHECK: 'invalid-level' }),
  }), env, fakeHub);
  assert.equal(badSave.status, 400);

  // Reconcile endpoint triggers hub reconcile and returns refreshed status
  const recRes = await handleAdmin(new Request('https://bot.example.com/admin/api/reconcile', {
    method: 'POST',
    headers: { origin: 'https://bot.example.com', cookie: cookiePair, 'x-csrf-token': csrf },
  }), env, fakeHub);
  assert.equal(recRes.status, 200);
  const recJson = await recRes.json() as { created: number; status?: { counts: Record<string, number> } };
  assert.equal(recJson.created, 2);
  assert.equal(fakeHub.reconcileCalls, 1);
  assert.equal(recJson.status?.counts.done, 5);

  // Reset clears overrides
  const resetRes = await handleAdmin(new Request('https://bot.example.com/admin/api/reset', {
    method: 'POST',
    headers: { origin: 'https://bot.example.com', cookie: cookiePair, 'x-csrf-token': csrf },
  }), env, fakeHub);
  assert.equal(resetRes.status, 200);
  assert.deepEqual(fakeHub.overrides, {});

  // Logout requires valid CSRF and clears cookie
  const badLogout = await handleAdmin(new Request('https://bot.example.com/admin/logout', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://bot.example.com', cookie: cookiePair },
    body: new URLSearchParams({ csrf: 'wrong' }),
  }), env, fakeHub);
  assert.equal(badLogout.status, 403);

  const okLogout = await handleAdmin(new Request('https://bot.example.com/admin/logout', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://bot.example.com', cookie: cookiePair },
    body: new URLSearchParams({ csrf }),
  }), env, fakeHub);
  assert.equal(okLogout.status, 303);
  assert.match(okLogout.headers.get('set-cookie') || '', /Max-Age=0/);
});

test('GitHub OAuth gating is strictly fail-closed on ADMIN_USERS and supports OAuth-only admin mode', () => {
  assert.deepEqual(adminGitHubUsers({ ADMIN_USERS: 'Alice, bob, alice, *, bad/user, dependabot[bot], -bad' }), ['alice', 'bob']);
  assert.equal(isGitHubOAuthEnabled({
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.abc',
    GITHUB_OAUTH_CLIENT_SECRET: 'sec-1',
  }), false, 'missing ADMIN_USERS must fail closed');
  assert.equal(isGitHubOAuthEnabled({
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.abc',
    GITHUB_OAUTH_CLIENT_SECRET: 'sec-1',
    ADMIN_USERS: '*',
  }), false, 'wildcard ADMIN_USERS must not enable OAuth');

  const oauthOnly: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.abc',
    GITHUB_OAUTH_CLIENT_SECRET: 'sec-1',
    ADMIN_USERS: 'StKevinTan',
  };
  assert.equal(isGitHubOAuthEnabled(oauthOnly), true);
  assert.equal(isAdminEnabled(oauthOnly), true);
  assert.equal(isAdminEnabled({ ...oauthOnly, ADMIN_ENABLED: 'off' }), false);
});

test('OAuth session cookie verifies user allowlist, expiry, secret rotation, and domain separation', async () => {
  const now = 1_700_000_000;
  const created = await createOAuthSessionCookieValue('oauth-secret-1', 'StKevinTan', now);
  assert.equal(created.login, 'stkevintan');

  const ok = await verifyOAuthSessionCookieValue(created.value, 'oauth-secret-1', ['stkevintan'], now + 60);
  assert.ok(ok);
  assert.equal(ok.login, 'stkevintan');

  assert.equal(
    await verifyOAuthSessionCookieValue(created.value, 'oauth-secret-1', ['other-user'], now + 60),
    null,
    'removing user from ADMIN_USERS immediately revokes session',
  );
  assert.equal(
    await verifyOAuthSessionCookieValue(created.value, 'oauth-secret-2', ['stkevintan'], now + 60),
    null,
    'rotating client secret invalidates session',
  );
  assert.equal(
    await verifyOAuthSessionCookieValue(created.value, 'oauth-secret-1', ['stkevintan'], created.exp + 1),
    null,
    'expired OAuth session rejected',
  );
  // Domain separation: v1 token cookie cannot verify as OAuth cookie and vice versa
  const v1 = await createSessionCookieValue('oauth-secret-1', now);
  assert.equal(await verifyOAuthSessionCookieValue(v1.value, 'oauth-secret-1', ['stkevintan'], now + 1), null);
  assert.equal(await verifySessionCookieValue(created.value, 'oauth-secret-1', now + 1), null);
});

test('handleAdmin GitHub OAuth flow: redirect, state CSRF, allowlist, session, API, revocation, and logout', async () => {
  const env: WorkerEnvVars = {
    BOT_SLUG: 'sayu-bot',
    GITHUB_APP_ID: '12345',
    GITHUB_API: 'https://api.github.test',
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.testclient',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-client-secret-do-not-leak',
    ADMIN_USERS: 'StKevinTan',
    CHECK: 'info',
  };
  const fakeHub = createFakeHub(env);

  // OAuth-only mode: login page shows GitHub button and omits token form; POST /admin/login rejected
  const loginRes = await handleAdmin(new Request('https://bot.example.com/admin'), env, fakeHub);
  assert.equal(loginRes.status, 200);
  const loginHtml = await loginRes.text();
  assert.match(loginHtml, /Sign in with GitHub/);
  assert.ok(!loginHtml.includes('action="/admin/login"'));
  assert.ok(!loginHtml.includes('gh-client-secret-do-not-leak'));

  const tokenBlocked = await handleAdmin(new Request('https://bot.example.com/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://bot.example.com' },
    body: new URLSearchParams({ token: 'anything' }),
  }), env, fakeHub);
  assert.equal(tokenBlocked.status, 403);

  // Non-document and cross-site requests to /admin/oauth/login blocked
  const imgDest = await handleAdmin(new Request('https://bot.example.com/admin/oauth/login', {
    headers: { 'sec-fetch-dest': 'image' },
  }), env, fakeHub);
  assert.equal(imgDest.status, 403);
  const crossSiteStart = await handleAdmin(new Request('https://bot.example.com/admin/oauth/login', {
    headers: { 'sec-fetch-dest': 'document', 'sec-fetch-site': 'cross-site' },
  }), env, fakeHub);
  assert.equal(crossSiteStart.status, 403);

  // GET /admin/oauth/login sets state cookie and redirects to GitHub authorize URL
  const startRes = await handleAdmin(new Request('https://bot.example.com/admin/oauth/login', {
    headers: { 'sec-fetch-dest': 'document' },
  }), env, fakeHub);
  assert.equal(startRes.status, 302);
  const authLoc = new URL(startRes.headers.get('location') || '');
  assert.equal(authLoc.origin, 'https://github.com');
  assert.equal(authLoc.pathname, '/login/oauth/authorize');
  assert.equal(authLoc.searchParams.get('client_id'), 'Iv1.testclient');
  assert.equal(authLoc.searchParams.get('redirect_uri'), 'https://bot.example.com/admin/oauth/callback');
  assert.equal(authLoc.searchParams.get('scope'), null);
  const state = authLoc.searchParams.get('state') || '';
  assert.match(state, /^[0-9a-f]{32}$/);
  const stateCookie = startRes.headers.get('set-cookie') || '';
  assert.ok(stateCookie.includes(`litecr_admin_oauth_state=${state}`));
  assert.match(stateCookie, /HttpOnly/);
  assert.match(stateCookie, /Secure/);
  assert.match(stateCookie, /SameSite=Lax/);
  assert.match(stateCookie, /Path=\/admin\/oauth/);

  // State mismatch rejected without clearing cookie
  const badState = await handleAdmin(
    new Request(`https://bot.example.com/admin/oauth/callback?code=abc&state=wrong`, {
      headers: { cookie: `litecr_admin_oauth_state=${state}` },
    }),
    env,
    fakeHub,
  );
  assert.equal(badState.status, 400);
  assert.equal(badState.headers.get('set-cookie'), null);

  // User cancelled on GitHub
  const cancelled = await handleAdmin(
    new Request(`https://bot.example.com/admin/oauth/callback?error=access_denied&state=${state}`, {
      headers: { cookie: `litecr_admin_oauth_state=${state}` },
    }),
    env,
    fakeHub,
  );
  assert.equal(cancelled.status, 400);
  assert.match(await cancelled.text(), /cancelled/i);
  assert.match(cancelled.headers.get('set-cookie') || '', /Max-Age=0/);

  // Unauthorized GitHub user rejected with 403 and no session cookie
  const unauthFetch: typeof fetch = async (input) => {
    const u = String(input);
    if (u.endsWith('/login/oauth/access_token')) {
      return Response.json({ access_token: 'ghu_secret_token_never_leak' });
    }
    if (u === 'https://api.github.test/user') {
      return Response.json({ login: 'random-stranger' });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };
  const forbidden = await handleAdmin(
    new Request(`https://bot.example.com/admin/oauth/callback?code=gh_code_1&state=${state}`, {
      headers: { cookie: `litecr_admin_oauth_state=${state}` },
    }),
    env,
    fakeHub,
    unauthFetch,
  );
  assert.equal(forbidden.status, 403);
  const forbiddenBody = await forbidden.text();
  assert.match(forbiddenBody, /@random-stranger/);
  assert.ok(!forbiddenBody.includes('ghu_secret_token_never_leak'));
  assert.ok(!forbiddenBody.includes('gh-client-secret-do-not-leak'));
  const forbiddenCookies = forbidden.headers.getSetCookie();
  assert.ok(forbiddenCookies.some(c => c.includes('litecr_admin_oauth_state=') && c.includes('Max-Age=0')));
  assert.ok(!forbiddenCookies.some(c => c.includes('litecr_admin_session=')));

  // Authorized user completes OAuth callback and receives signed session cookie
  let tokenReqBody = '';
  const okFetch: typeof fetch = async (input, init) => {
    const u = String(input);
    if (u === 'https://github.com/login/oauth/access_token') {
      tokenReqBody = String(init?.body || '');
      return Response.json({ access_token: 'ghu_ok_token_discarded' });
    }
    if (u === 'https://api.github.test/user') {
      const auth = new Headers(init?.headers).get('authorization');
      assert.equal(auth, 'Bearer ghu_ok_token_discarded');
      return Response.json({ login: 'StKevinTan' });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };
  const cbRes = await handleAdmin(
    new Request(`https://bot.example.com/admin/oauth/callback?code=gh_code_ok&state=${state}`, {
      headers: { cookie: `litecr_admin_oauth_state=${state}` },
    }),
    env,
    fakeHub,
    okFetch,
  );
  assert.equal(cbRes.status, 303);
  assert.equal(cbRes.headers.get('location'), '/admin');
  const parsedTokenBody = JSON.parse(tokenReqBody) as Record<string, string>;
  assert.equal(parsedTokenBody.client_id, 'Iv1.testclient');
  assert.equal(parsedTokenBody.code, 'gh_code_ok');
  assert.equal(parsedTokenBody.redirect_uri, 'https://bot.example.com/admin/oauth/callback');

  const cookies = cbRes.headers.getSetCookie();
  assert.ok(cookies.some(c => c.startsWith('litecr_admin_oauth_state=') && c.includes('Max-Age=0')));
  const sessHeader = cookies.find(c => c.startsWith('litecr_admin_session=')) || '';
  assert.ok(sessHeader, 'sets litecr_admin_session cookie');
  assert.match(sessHeader, /HttpOnly/);
  assert.match(sessHeader, /Secure/);
  assert.match(sessHeader, /SameSite=Lax/);
  assert.ok(!sessHeader.includes('ghu_ok_token_discarded'), 'GitHub access token must never be stored in cookie');

  const cookiePair = sessHeader.split(';')[0]!;
  const cookieVal = cookiePair.slice('litecr_admin_session='.length);
  const verified = await verifyOAuthSessionCookieValue(cookieVal, env.GITHUB_OAUTH_CLIENT_SECRET!, ['stkevintan']);
  assert.ok(verified);
  const csrf = await deriveCsrfToken(env.GITHUB_OAUTH_CLIENT_SECRET!, verified.nonce);

  // Dashboard renders with @stkevintan pill and allows settings update
  const dashRes = await handleAdmin(new Request('https://bot.example.com/admin', {
    headers: { cookie: cookiePair },
  }), env, fakeHub);
  assert.equal(dashRes.status, 200);
  const dashHtml = await dashRes.text();
  assert.ok(dashHtml.includes('@stkevintan'));
  assert.ok(!dashHtml.includes('gh-client-secret-do-not-leak'));

  const saveRes = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://bot.example.com',
      cookie: cookiePair,
      'x-csrf-token': csrf,
    },
    body: JSON.stringify({ CHECK: 'strict' }),
  }), env, fakeHub);
  assert.equal(saveRes.status, 200);

  // Removing user from ADMIN_USERS immediately revokes active OAuth session
  const revokedRes = await handleAdmin(
    new Request('https://bot.example.com/admin/api/state', { headers: { cookie: cookiePair } }),
    { ...env, ADMIN_USERS: 'someone-else' },
    fakeHub,
  );
  assert.equal(revokedRes.status, 401);

  // Logout works with OAuth session CSRF
  const logoutRes = await handleAdmin(new Request('https://bot.example.com/admin/logout', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://bot.example.com', cookie: cookiePair },
    body: new URLSearchParams({ csrf }),
  }), env, fakeHub);
  assert.equal(logoutRes.status, 303);
  assert.match(logoutRes.headers.get('set-cookie') || '', /Max-Age=0/);
});
