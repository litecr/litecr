import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
  adminGitHubUsers,
  canRouteAdmin,
  createOAuthSessionCookieValue,
  deriveCsrfToken,
  handleAdmin,
  isAdminEnabled,
  isGitHubOAuthEnabled,
  secretStatus,
  verifyOAuthSessionCookieValue,
  type AdminHubState,
} from '../worker/src/admin.ts';
import {
  fetchProviderModels,
  isAiProviderId,
  parseProviderModelsPayload,
  resolveModelListCredentials,
} from '../worker/src/models.ts';
import { InWorker, type ProviderHub } from '../worker/src/providers.ts';
import {
  AI_BASE_URL_KEYS,
  AI_SECRET_KEYS,
  envDefaultsSnapshot,
  formatAllowedOwners,
  isAppOwnerCacheFresh,
  isOwnerAllowed,
  mergeValidatedOverrides,
  normalizeAppOwnerResponse,
  parseAdminUserLogins,
  parseAllowedOwners,
  parseCachedAppOwnerInfo,
  parseHttpRunnerVerifyResponse,
  repoOwner,
  sanitizeStoredOverrides,
  settings,
  validateAdminUsers,
  validateAiBaseUrl,
  validateAiSecretValue,
  validateAllowedOwners,
  validateHttpRunnerUrl,
  validateNotifyWebhook,
  validateProviderJson,
  validateReviewAuthors,
  validateReviewDiagram,
  validateReviewMaxSteps,
  validateReviewModel,
  validateReviewVerify,
  type AiBaseUrlKey,
  type AiSecretKey,
  type RuntimeSettingsOverrides,
  type WorkerEnvVars,
} from '../worker/src/util.ts';
import {
  AI_PROVIDER_SPECS,
  aiSecretStatus,
  assertBaseUrlOverridesHaveKeys,
  buildEffectiveModelEnv,
  decryptAiSecret,
  decryptAiSecretsMap,
  encryptAiSecret,
  sanitizeEncryptedAiSecretsMap,
  type EncryptedSecretEnvelope,
} from '../worker/src/secrets.ts';
import { eventTask } from '../worker/src/events.ts';

function sampleHubState(
  overrides: RuntimeSettingsOverrides = {},
  env: WorkerEnvVars = {},
  aiEnvelopes: Partial<Record<AiSecretKey, EncryptedSecretEnvelope>> = {},
  aiUnreadable: readonly AiSecretKey[] = [],
  appOwner = 'stkevintan',
  appOwnerType: 'User' | 'Organization' | '' = appOwner ? 'User' : '',
): AdminHubState {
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
        ALLOWED_OWNERS: overrides.ALLOWED_OWNERS !== undefined ? overrides.ALLOWED_OWNERS : defaults.ALLOWED_OWNERS,
        DIAGRAMS: eff.diagrams ? 'on' : 'off',
        DIAGRAM_BRANCH: eff.diagramBranch,
        ADMIN_USERS: eff.adminUsers.join(', '),
        PROVIDER: eff.provider,
        NOTIFY_WEBHOOK: eff.notifyWebhook,
        WEEKLY_DIGEST: eff.weeklyDigest,
        REVIEW_MODEL: eff.reviewModel,
        REVIEW_VERIFY: eff.reviewVerify,
        REVIEW_VERIFY_MODEL: eff.reviewVerifyModel,
        REVIEW_DIAGRAM: eff.reviewDiagram,
        REVIEW_DIAGRAM_MODEL: eff.reviewDiagramModel,
        REVIEW_MAX_STEPS: eff.reviewMaxSteps ? String(eff.reviewMaxSteps) : '',
        ANTHROPIC_BASE_URL: overrides.ANTHROPIC_BASE_URL ?? defaults.ANTHROPIC_BASE_URL,
        OPENAI_BASE_URL: overrides.OPENAI_BASE_URL ?? defaults.OPENAI_BASE_URL,
        GOOGLE_BASE_URL: overrides.GOOGLE_BASE_URL ?? defaults.GOOGLE_BASE_URL,
        MODEL_BASE_URL: overrides.MODEL_BASE_URL ?? defaults.MODEL_BASE_URL,
      },
      envDefaults: defaults,
      overrides,
      readonly: {
        botSlug: eff.bot,
        appId: eff.appId,
        appOwner,
        appOwnerType,
        githubApi: eff.api,
        oauthClientId: (env.GITHUB_OAUTH_CLIENT_ID || '').trim(),
      },
    },
    aiSecrets: aiSecretStatus(env, aiEnvelopes, aiUnreadable),
  };
}

function createFakeHub(
  env: WorkerEnvVars,
  init?: {
    overrides?: RuntimeSettingsOverrides;
    aiUnreadable?: AiSecretKey[];
    appOwner?: string;
    appOwnerType?: 'User' | 'Organization' | '';
  },
) {
  let overrides: RuntimeSettingsOverrides = { ...(init?.overrides || {}) };
  let aiEnvelopes: Partial<Record<AiSecretKey, EncryptedSecretEnvelope>> = {};
  let aiValues: Partial<Record<AiSecretKey, string>> = {};
  let aiUnreadable: AiSecretKey[] = [...(init?.aiUnreadable || [])];
  const appOwner = init?.appOwner !== undefined ? init.appOwner : 'stkevintan';
  const appOwnerType: 'User' | 'Organization' | '' = init?.appOwnerType !== undefined
    ? init.appOwnerType
    : (appOwner ? 'User' : '');
  let reconcileCalls = 0;

  const resolveAdminUsers = (ov: RuntimeSettingsOverrides) => {
    const hasOverride = Object.prototype.hasOwnProperty.call(ov, 'ADMIN_USERS');
    const explicit = parseAdminUserLogins(hasOverride ? ov.ADMIN_USERS : env.ADMIN_USERS);
    if (explicit.length > 0) return { hasOverride, users: explicit, isDefault: false };
    if (appOwner && appOwnerType === 'User') return { hasOverride, users: [appOwner], isDefault: true };
    return { hasOverride, users: [] as string[], isDefault: true };
  };

  return {
    get overrides() { return overrides; },
    get aiEnvelopes() { return aiEnvelopes; },
    get aiValues() { return aiValues; },
    get reconcileCalls() { return reconcileCalls; },
    async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      if (url.pathname === '/admin/auth-config' && req.method === 'GET') {
        const res = resolveAdminUsers(overrides);
        return Response.json({
          hasOverride: res.hasOverride,
          adminUsers: res.users,
          isDefault: res.isDefault,
          appOwner,
          appOwnerType,
        });
      }
      if (url.pathname === '/admin/state' && req.method === 'GET') {
        return Response.json(sampleHubState(overrides, env, aiEnvelopes, aiUnreadable, appOwner, appOwnerType));
      }
      if (url.pathname === '/admin/settings' && req.method === 'POST') {
        const body = await req.json() as { reset?: boolean; patch?: Record<string, unknown>; actorLogin?: unknown };
        const actor = typeof body.actorLogin === 'string' ? body.actorLogin.trim().toLowerCase() : '';
        try {
          const patch = body.patch || {};
          const next = body.reset ? {} : mergeValidatedOverrides(overrides, patch, env);
          if (!body.reset) {
            const touchedBaseUrls = AI_BASE_URL_KEYS.filter(k => Object.prototype.hasOwnProperty.call(patch, k));
            assertBaseUrlOverridesHaveKeys(next, aiValues, touchedBaseUrls);
          }
          if (actor) {
            const nextRes = resolveAdminUsers(next);
            if (!nextRes.users.includes(actor)) {
              const action = body.reset ? 'resetting ADMIN_USERS to defaults' : 'removing your own GitHub account';
              return Response.json(
                { error: `Cannot complete ${action}: @${actor} would lose GitHub OAuth access.` },
                { status: 400 },
              );
            }
          }
          overrides = next;
          if (body.reset) {
            aiEnvelopes = {};
            aiValues = {};
            aiUnreadable = [];
          }
          return Response.json({
            ok: true,
            config: sampleHubState(overrides, env, aiEnvelopes, aiUnreadable, appOwner, appOwnerType).config,
            aiSecrets: aiSecretStatus(env, aiEnvelopes, aiUnreadable),
          });
        } catch (err) {
          return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
        }
      }
      if (url.pathname === '/admin/ai-secrets' && req.method === 'POST') {
        const body = await req.json() as { keys?: Record<string, unknown>; baseUrls?: Record<string, unknown> };
        try {
          const validatedBaseUrls: Record<string, string> = {};
          if (body.baseUrls && typeof body.baseUrls === 'object') {
            for (const [k, v] of Object.entries(body.baseUrls)) {
              if (!(AI_BASE_URL_KEYS as readonly string[]).includes(k)) {
                throw new Error(`Unknown AI base URL key "${k}"`);
              }
              validatedBaseUrls[k] = validateAiBaseUrl(k as AiBaseUrlKey, v);
            }
          }
          const clearedKeys = new Set<AiSecretKey>();
          const encryptedUpdates = new Map<AiSecretKey, { valid: string; envelope: EncryptedSecretEnvelope }>();
          if (body.keys && typeof body.keys === 'object') {
            for (const [k, raw] of Object.entries(body.keys)) {
              if (!(AI_SECRET_KEYS as readonly string[]).includes(k)) {
                throw new Error(`Unknown AI secret key "${k}"`);
              }
              const keyName = k as AiSecretKey;
              if (raw === null) {
                clearedKeys.add(keyName);
              } else {
                const validated = validateAiSecretValue(keyName, raw);
                encryptedUpdates.set(keyName, { valid: validated, envelope: await encryptAiSecret(env, keyName, validated) });
              }
            }
          }

          const nextEnvelopes: Partial<Record<AiSecretKey, EncryptedSecretEnvelope>> = { ...aiEnvelopes };
          const nextValues: Partial<Record<AiSecretKey, string>> = { ...aiValues };
          const nextUnreadable = new Set<AiSecretKey>(aiUnreadable);
          for (const keyName of clearedKeys) {
            delete nextEnvelopes[keyName];
            delete nextValues[keyName];
            nextUnreadable.delete(keyName);
          }
          for (const [keyName, { valid, envelope }] of encryptedUpdates) {
            nextEnvelopes[keyName] = envelope;
            nextValues[keyName] = valid;
            nextUnreadable.delete(keyName);
          }

          const baseOverrides: RuntimeSettingsOverrides = { ...overrides };
          for (const keyName of clearedKeys) {
            const spec = AI_PROVIDER_SPECS.find(s => s.keyName === keyName);
            if (
              spec &&
              !Object.prototype.hasOwnProperty.call(validatedBaseUrls, spec.baseUrlKey) &&
              Object.prototype.hasOwnProperty.call(baseOverrides, spec.baseUrlKey)
            ) {
              delete baseOverrides[spec.baseUrlKey];
            }
          }
          const nextOverrides = Object.keys(validatedBaseUrls).length > 0
            ? mergeValidatedOverrides(baseOverrides, validatedBaseUrls, env)
            : baseOverrides;
          const touchedBaseUrls = new Set<AiBaseUrlKey>(Object.keys(validatedBaseUrls) as AiBaseUrlKey[]);
          for (const keyName of clearedKeys) {
            const spec = AI_PROVIDER_SPECS.find(s => s.keyName === keyName);
            if (spec) touchedBaseUrls.add(spec.baseUrlKey);
          }
          for (const keyName of encryptedUpdates.keys()) {
            const spec = AI_PROVIDER_SPECS.find(s => s.keyName === keyName);
            if (spec) touchedBaseUrls.add(spec.baseUrlKey);
          }
          assertBaseUrlOverridesHaveKeys(nextOverrides, nextValues, touchedBaseUrls);

          aiEnvelopes = nextEnvelopes;
          aiValues = nextValues;
          aiUnreadable = [...nextUnreadable];
          overrides = nextOverrides;
          return Response.json({
            ok: true,
            config: sampleHubState(overrides, env, aiEnvelopes, aiUnreadable, appOwner, appOwnerType).config,
            aiSecrets: aiSecretStatus(env, aiEnvelopes, aiUnreadable),
          });
        } catch (err) {
          return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
        }
      }
      if (url.pathname === '/admin/verify-http-runner' && req.method === 'POST') {
        const body = await req.json() as { url?: unknown };
        try {
          validateHttpRunnerUrl(body.url);
          return Response.json({
            ok: true,
            status: 200,
            latencyMs: 18,
            runner: { mode: 'http', busy: 0, capacity: 2, workerUrlConfigured: true },
          });
        } catch (err) {
          return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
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

async function makeOAuthSession(env: WorkerEnvVars, login = 'stkevintan') {
  const secret = env.GITHUB_OAUTH_CLIENT_SECRET!;
  const sess = await createOAuthSessionCookieValue(secret, login);
  const csrf = await deriveCsrfToken(secret, sess.nonce);
  return { sess, cookie: `litecr_admin_session=${sess.value}`, csrf };
}

test('isAdminEnabled and canRouteAdmin require GitHub OAuth and never fall back to RUNNER_TOKEN', () => {
  assert.equal(isAdminEnabled({}), false);
  assert.equal(canRouteAdmin({}), false);
  assert.equal(isAdminEnabled({ RUNNER_TOKEN: 'rt-secret' }), false, 'RUNNER_TOKEN must never enable /admin');
  assert.equal(canRouteAdmin({ RUNNER_TOKEN: 'rt-secret' }), false, 'RUNNER_TOKEN must never route /admin');

  const clientOnly: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.abc',
    GITHUB_OAUTH_CLIENT_SECRET: 'sec-1',
  };
  assert.equal(canRouteAdmin(clientOnly), true);
  assert.equal(isAdminEnabled(clientOnly), false, 'empty effective admin list fails closed');
  assert.equal(isAdminEnabled(clientOnly, ['stkevintan']), true, 'resolved personal App owner enables /admin');
  assert.equal(isAdminEnabled({ ...clientOnly, ADMIN_USERS: 'stkevintan' }), true);
  assert.equal(isAdminEnabled({ ...clientOnly, ADMIN_USERS: 'stkevintan', ADMIN_ENABLED: 'off' }), false);
  assert.equal(canRouteAdmin({ ...clientOnly, ADMIN_ENABLED: 'OFF' }), false);
});

test('secretStatus reports only root Worker secrets as booleans and never leaks values', () => {
  const env: WorkerEnvVars = {
    GITHUB_APP_PRIVATE_KEY: 'SUPER_SECRET_PEM',
    RUNNER_TOKEN: 'SUPER_SECRET_RUNNER',
    ANTHROPIC_API_KEY: 'sk-ant-secret-value',
    GITHUB_OAUTH_CLIENT_ID: 'Iv23-non-secret',
  };
  const items = secretStatus(env);
  const serialized = JSON.stringify(items);
  assert.ok(!serialized.includes('SUPER_SECRET'));
  assert.ok(!serialized.includes('sk-ant-secret-value'));
  assert.deepEqual(
    items.map(i => i.name),
    ['GITHUB_APP_PRIVATE_KEY', 'GITHUB_WEBHOOK_SECRET', 'RUNNER_TOKEN', 'GITHUB_OAUTH_CLIENT_SECRET'],
  );
  assert.equal(items.find(i => i.name === 'GITHUB_APP_PRIVATE_KEY')?.configured, true);
  assert.equal(items.find(i => i.name === 'GITHUB_WEBHOOK_SECRET')?.configured, false);

  const aiItems = aiSecretStatus(env, {});
  const aiSerialized = JSON.stringify(aiItems);
  assert.ok(!aiSerialized.includes('sk-ant-secret-value'));
  assert.equal(aiItems.find(i => i.keyName === 'ANTHROPIC_API_KEY')?.source, 'env');
  assert.equal(aiItems.find(i => i.keyName === 'OPENAI_API_KEY')?.source, 'none');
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
    validateProviderJson('{"type":"cascade","after":120,"providers":[{"type":"self-hosted"},{"type":"container","maxConcurrency":2,"sleepAfterSec":180,"instance":"basic","visibility":"public"},{"type":"worker"}]}'),
    '{"type":"cascade","after":120,"providers":[{"type":"self-hosted"},{"type":"container","maxConcurrency":2,"sleepAfterSec":180,"instance":"basic","visibility":"public"},{"type":"worker"}]}',
  );
  assert.throws(() => validateProviderJson('{bad json'));
  assert.throws(() => validateProviderJson('{"type":"unknown"}'));
  assert.throws(() => validateProviderJson('{"type":"github-actions","repo":"litecr/runner"}'), /Unknown provider type/);
  assert.throws(() => validateProviderJson('{"type":"container","instance":"invalid"}'), /container\.instance/);
  assert.throws(() => validateProviderJson('{"type":"container","sleepAfterSec":5}'), /container\.sleepAfterSec/);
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
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.testclient',
    GITHUB_OAUTH_CLIENT_SECRET: 'oauth-secret-999',
    ADMIN_USERS: 'stkevintan',
    ANTHROPIC_API_KEY: 'sk-ant-do-not-leak',
    CHECK: 'info',
  };
  const fakeHub = createFakeHub(env);

  // Disabled when GitHub OAuth is not configured (even if RUNNER_TOKEN is set)
  assert.equal((await handleAdmin(new Request('https://bot.example.com/admin'), {}, fakeHub)).status, 404);
  assert.equal((await handleAdmin(new Request('https://bot.example.com/admin'), { RUNNER_TOKEN: 'runner-secret-xyz' }, fakeHub)).status, 404);

  // Unauthenticated GET /admin shows GitHub-only login page; API returns 401
  const loginPage = await handleAdmin(new Request('https://bot.example.com/admin'), env, fakeHub);
  assert.equal(loginPage.status, 200);
  const loginHtml = await loginPage.text();
  assert.match(loginHtml, /LiteCR — Sign In/);
  assert.match(loginHtml, /Sign in with GitHub/);
  assert.ok(!loginHtml.includes('action="/admin/login"'));
  assert.ok(!loginHtml.includes('name="token"'));
  assert.equal(loginPage.headers.get('cache-control'), 'no-store');
  assert.equal(loginPage.headers.get('x-frame-options'), 'DENY');

  const unauthApi = await handleAdmin(new Request('https://bot.example.com/admin/api/state'), env, fakeHub);
  assert.equal(unauthApi.status, 401);

  // Legacy POST /admin/login endpoint is removed (404)
  const removedLogin = await handleAdmin(new Request('https://bot.example.com/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://bot.example.com' },
    body: new URLSearchParams({ token: 'runner-secret-xyz' }),
  }), env, fakeHub);
  assert.equal(removedLogin.status, 404);

  const { cookie: cookiePair, csrf } = await makeOAuthSession(env, 'stkevintan');

  // Authenticated GET /admin renders dashboard without leaking secrets or unescaped script tags
  const dashRes = await handleAdmin(new Request('https://bot.example.com/admin', {
    headers: { cookie: cookiePair },
  }), env, fakeHub);
  assert.equal(dashRes.status, 200);
  const dashHtml = await dashRes.text();
  assert.ok(dashHtml.includes('Review Behavior'));
  assert.ok(!dashHtml.includes('id="card-ai-model"'), 'standalone AI Model card should be removed');
  assert.ok(!dashHtml.includes('AI Model &amp; Credentials'), 'standalone AI Model card heading should be removed');
  assert.ok(dashHtml.includes('id="card-execution"'));
  assert.ok(dashHtml.includes('data-mode="worker"'));
  assert.ok(dashHtml.includes('data-mode="container"'));
  assert.ok(dashHtml.includes('data-mode="self-hosted"'));
  assert.ok(!dashHtml.includes('diff-only'), 'Worker mode description should reflect full-repo GitHub API reviews');
  assert.ok(!dashHtml.includes('sh-protocol-spec'), 'Self-Hosted panel should not include verbose raw protocol dump');
  assert.ok(!dashHtml.includes('wrap-diagram-branch'), 'Diagram storage branch field should be removed from /admin');
  assert.ok(!dashHtml.includes('Diagram storage branch'));
  assert.ok(!dashHtml.includes('data-mode="http"'));
  assert.ok(!dashHtml.includes('data-mode="github-actions"'));
  assert.ok(!dashHtml.includes('data-mode="cascade"'));
  assert.ok(dashHtml.includes('@stkevintan'));
  assert.ok(!dashHtml.includes('sk-ant-do-not-leak'));
  // Ensure raw env-var names are not shown as user-facing form labels
  const htmlBeforeScript = dashHtml.split('<script')[0] ?? dashHtml;
  assert.ok(!htmlBeforeScript.includes('REVIEW_AUTHORS'));
  assert.ok(!htmlBeforeScript.includes('NOTIFY_WEBHOOK'));
  assert.ok(!htmlBeforeScript.includes('ADMIN_USERS'));
  assert.ok(!htmlBeforeScript.includes('ANTHROPIC_API_KEY'));
  assert.ok(!htmlBeforeScript.includes('PROVIDER (JSON)'));
  assert.ok(!dashHtml.includes('oauth-secret-999'));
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
  assert.equal(
    await verifyOAuthSessionCookieValue(
      created.value.slice(0, -1) + (created.value.endsWith('0') ? '1' : '0'),
      'oauth-secret-1',
      ['stkevintan'],
      now + 1,
    ),
    null,
    'tampered signature rejected',
  );
  // Legacy v1 token cookie format is rejected
  assert.equal(
    await verifyOAuthSessionCookieValue(`${created.exp}.${created.nonce}.${'a'.repeat(64)}`, 'oauth-secret-1', ['stkevintan'], now + 1),
    null,
  );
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
  assert.equal(tokenBlocked.status, 404);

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
  const revokedEnv = { ...env, ADMIN_USERS: 'someone-else' };
  const revokedRes = await handleAdmin(
    new Request('https://bot.example.com/admin/api/state', { headers: { cookie: cookiePair } }),
    revokedEnv,
    createFakeHub(revokedEnv),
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

test('validators strictly check ADMIN_USERS, AI *_BASE_URL (HTTPS + SSRF), and AI API keys', () => {
  assert.equal(validateAdminUsers('Alice, bob, alice'), 'alice, bob');
  assert.equal(validateAdminUsers('  '), '');
  assert.deepEqual(parseAdminUserLogins('Alice, *, dependabot[bot], bob'), ['alice', 'bob']);
  assert.throws(() => validateAdminUsers('*'), /Invalid GitHub login/i);
  assert.throws(() => validateAdminUsers('dependabot[bot]'), /Invalid GitHub login/i);
  assert.throws(() => validateAdminUsers('bad/user'), /Invalid GitHub login/i);

  assert.equal(validateAiBaseUrl('OPENAI_BASE_URL', ''), '');
  assert.equal(validateAiBaseUrl('MODEL_BASE_URL', 'https://ai-gateway.vercel.sh/v1'), 'https://ai-gateway.vercel.sh/v1');
  assert.throws(() => validateAiBaseUrl('OPENAI_BASE_URL', 'http://api.openai.com/v1'), /https:\/\//);
  assert.throws(() => validateAiBaseUrl('OPENAI_BASE_URL', 'https://user:pass@api.openai.com/v1'), /credentials/);
  assert.throws(() => validateAiBaseUrl('OPENAI_BASE_URL', 'https://127.0.0.1/v1'), /localhost|private/);
  assert.throws(() => validateAiBaseUrl('ANTHROPIC_BASE_URL', 'https://169.254.169.254/latest'), /localhost|private/);
  assert.throws(() => validateAiBaseUrl('GOOGLE_BASE_URL', 'https://[::ffff:10.0.0.1]/v1'), /localhost|private/);

  assert.equal(validateAiSecretValue('ANTHROPIC_API_KEY', '  sk-ant-valid-123  '), 'sk-ant-valid-123');
  assert.throws(() => validateAiSecretValue('ANTHROPIC_API_KEY', ''), /non-empty|empty/);
  assert.throws(() => validateAiSecretValue('ANTHROPIC_API_KEY', 'sk-line1\nsk-line2'), /control/);
});

test('AES-256-GCM AI secret envelopes isolate keys by AAD, use unique IVs, and handle rotation gracefully', async () => {
  const env: WorkerEnvVars = {
    ADMIN_ENCRYPTION_KEY: 'dedicated-master-key-v1',
    RUNNER_TOKEN: 'fallback-runner-token',
  };
  const secretValue = 'sk-ant-api03-super-secret-value';
  const env1 = await encryptAiSecret(env, 'ANTHROPIC_API_KEY', secretValue);
  const env2 = await encryptAiSecret(env, 'ANTHROPIC_API_KEY', secretValue);
  assert.equal(env1.v, 1);
  assert.equal(env1.kid, 'enc');
  assert.notEqual(env1.iv, env2.iv, 'each encryption must generate a fresh random IV');
  assert.notEqual(env1.ct, env2.ct);
  assert.ok(!JSON.stringify(env1).includes(secretValue), 'plaintext must never appear in envelope');

  assert.equal(await decryptAiSecret(env, 'ANTHROPIC_API_KEY', env1), secretValue);
  // AAD binds envelope to keyName: swapping an Anthropic envelope to OpenAI fails authentication
  assert.equal(await decryptAiSecret(env, 'OPENAI_API_KEY', env1), null);
  // Tampering ciphertext fails AES-GCM tag verification
  const tampered: EncryptedSecretEnvelope = { ...env1, ct: env1.ct.slice(0, -2) + (env1.ct.endsWith('AA') ? 'BB' : 'AA') };
  assert.equal(await decryptAiSecret(env, 'ANTHROPIC_API_KEY', tampered), null);

  // Rotating master key degrades gracefully to unreadable without crashing
  const rotatedEnv: WorkerEnvVars = { ADMIN_ENCRYPTION_KEY: 'rotated-master-key-v2' };
  const mapResult = await decryptAiSecretsMap(rotatedEnv, { ANTHROPIC_API_KEY: env1 });
  assert.equal(mapResult.values.ANTHROPIC_API_KEY, undefined);
  assert.deepEqual(mapResult.unreadable, ['ANTHROPIC_API_KEY']);
  const status = aiSecretStatus(rotatedEnv, { ANTHROPIC_API_KEY: env1 }, mapResult.unreadable);
  assert.equal(status.find(s => s.keyName === 'ANTHROPIC_API_KEY')?.overrideUnreadable, true);

  // Sanitizer strips malformed entries and unknown keys
  const sanitized = sanitizeEncryptedAiSecretsMap({
    ANTHROPIC_API_KEY: env1,
    OPENAI_API_KEY: { v: 2, kid: 'enc', iv: 'bad', ct: 'bad' },
    UNKNOWN_KEY: env1,
  });
  assert.deepEqual(Object.keys(sanitized), ['ANTHROPIC_API_KEY']);
});

test('dynamic ADMIN_USERS override supports live add/revoke and prevents GitHub OAuth self-lockout', async () => {
  const env: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.testclient',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-client-secret-live',
    ADMIN_USERS: 'alice',
  };
  const fakeHub = createFakeHub(env);

  // Alice signs in with GitHub OAuth
  const aliceSession = await createOAuthSessionCookieValue(env.GITHUB_OAUTH_CLIENT_SECRET!, 'alice');
  const aliceCookie = `litecr_admin_session=${aliceSession.value}`;
  const aliceCsrf = await deriveCsrfToken(env.GITHUB_OAUTH_CLIENT_SECRET!, aliceSession.nonce);

  // Bob is NOT yet allowed
  const bobSession = await createOAuthSessionCookieValue(env.GITHUB_OAUTH_CLIENT_SECRET!, 'bob');
  const bobCookie = `litecr_admin_session=${bobSession.value}`;
  const bobCsrf = await deriveCsrfToken(env.GITHUB_OAUTH_CLIENT_SECRET!, bobSession.nonce);
  const bobBefore = await handleAdmin(
    new Request('https://bot.example.com/admin/api/state', { headers: { cookie: bobCookie } }),
    env,
    fakeHub,
  );
  assert.equal(bobBefore.status, 401);

  // Alice cannot remove herself from ADMIN_USERS (anti-lockout)
  const selfRemoveRes = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie: aliceCookie, 'x-csrf-token': aliceCsrf },
    body: JSON.stringify({ ADMIN_USERS: 'bob' }),
  }), env, fakeHub);
  assert.equal(selfRemoveRes.status, 400);
  assert.match(await selfRemoveRes.text(), /@alice/);

  // Alice adds Bob live
  const addBobRes = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie: aliceCookie, 'x-csrf-token': aliceCsrf },
    body: JSON.stringify({ ADMIN_USERS: 'alice, bob' }),
  }), env, fakeHub);
  assert.equal(addBobRes.status, 200);

  // Bob can now access /admin/api/state
  const bobAfter = await handleAdmin(
    new Request('https://bot.example.com/admin/api/state', { headers: { cookie: bobCookie } }),
    env,
    fakeHub,
  );
  assert.equal(bobAfter.status, 200);

  // Bob cannot click Reset All because env.ADMIN_USERS only has alice (would lock Bob out)
  const bobResetRes = await handleAdmin(new Request('https://bot.example.com/admin/api/reset', {
    method: 'POST',
    headers: { origin: 'https://bot.example.com', cookie: bobCookie, 'x-csrf-token': bobCsrf },
  }), env, fakeHub);
  assert.equal(bobResetRes.status, 400);
  assert.match(await bobResetRes.text(), /@bob/);

  // Alice removes Bob -> Bob's active session is immediately revoked
  const removeBobRes = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie: aliceCookie, 'x-csrf-token': aliceCsrf },
    body: JSON.stringify({ ADMIN_USERS: 'alice' }),
  }), env, fakeHub);
  assert.equal(removeBobRes.status, 200);

  const bobRevoked = await handleAdmin(
    new Request('https://bot.example.com/admin/api/state', { headers: { cookie: bobCookie } }),
    env,
    fakeHub,
  );
  assert.equal(bobRevoked.status, 401);

  // canRouteAdmin allows OAuth-client-configured Worker through to Hub, while handleAdmin stays 404 when no owner or ADMIN_USERS is available
  const oauthNoUsersEnv: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.testclient',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-client-secret-live',
  };
  assert.equal(canRouteAdmin(oauthNoUsersEnv), true);
  assert.equal(canRouteAdmin({ ...oauthNoUsersEnv, ADMIN_ENABLED: 'off' }), false);
  const disabledRes = await handleAdmin(
    new Request('https://bot.example.com/admin'),
    oauthNoUsersEnv,
    createFakeHub(oauthNoUsersEnv, { appOwner: '', appOwnerType: '' }),
  );
  assert.equal(disabledRes.status, 404);
});

test('blank ADMIN_USERS defaults to personal App owner (User) and fails closed for Organization Apps', async () => {
  const env: WorkerEnvVars = {
    BOT_SLUG: 'sayu-bot',
    GITHUB_APP_ID: '12345',
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.testclient',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-owner-default',
  };

  // 1. Personal User App owner is authorized automatically when ADMIN_USERS is blank
  const personalHub = createFakeHub(env, { appOwner: 'stkevintan', appOwnerType: 'User' });
  const loginRes = await handleAdmin(new Request('https://bot.example.com/admin'), env, personalHub);
  assert.equal(loginRes.status, 200);

  const ownerAuth = await makeOAuthSession(env, 'stkevintan');
  const strangerAuth = await makeOAuthSession(env, 'stranger');

  const ownerState = await handleAdmin(
    new Request('https://bot.example.com/admin/api/state', { headers: { cookie: ownerAuth.cookie } }),
    env,
    personalHub,
  );
  assert.equal(ownerState.status, 200);

  const strangerState = await handleAdmin(
    new Request('https://bot.example.com/admin/api/state', { headers: { cookie: strangerAuth.cookie } }),
    env,
    personalHub,
  );
  assert.equal(strangerState.status, 401);

  // Owner adds a collaborator, collaborator can sign in, then owner clears ADMIN_USERS back to default ("")
  const addCollab = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie: ownerAuth.cookie, 'x-csrf-token': ownerAuth.csrf },
    body: JSON.stringify({ ADMIN_USERS: 'stkevintan, collab' }),
  }), env, personalHub);
  assert.equal(addCollab.status, 200);

  const collabAuth = await makeOAuthSession(env, 'collab');
  // Collaborator cannot clear ADMIN_USERS (would fall back to personal App owner only and lock collaborator out)
  const collabClear = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie: collabAuth.cookie, 'x-csrf-token': collabAuth.csrf },
    body: JSON.stringify({ ADMIN_USERS: '' }),
  }), env, personalHub);
  assert.equal(collabClear.status, 400);
  assert.match(await collabClear.text(), /@collab/);

  // Personal App owner CAN clear ADMIN_USERS back to default (""), revoking collaborator while keeping owner access
  const ownerClear = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie: ownerAuth.cookie, 'x-csrf-token': ownerAuth.csrf },
    body: JSON.stringify({ ADMIN_USERS: '' }),
  }), env, personalHub);
  assert.equal(ownerClear.status, 200);

  const collabRevoked = await handleAdmin(
    new Request('https://bot.example.com/admin/api/state', { headers: { cookie: collabAuth.cookie } }),
    env,
    personalHub,
  );
  assert.equal(collabRevoked.status, 401);

  // 2. Organization-owned App fails closed (404) when ADMIN_USERS is blank
  const orgHub = createFakeHub(env, { appOwner: 'litecr', appOwnerType: 'Organization' });
  const orgDisabled = await handleAdmin(new Request('https://bot.example.com/admin'), env, orgHub);
  assert.equal(orgDisabled.status, 404);

  // Even an explicit session forged with the org name is rejected
  const orgNameAuth = await makeOAuthSession(env, 'litecr');
  const orgState = await handleAdmin(
    new Request('https://bot.example.com/admin/api/state', { headers: { cookie: orgNameAuth.cookie } }),
    env,
    orgHub,
  );
  assert.equal(orgState.status, 404);

  // With explicit ADMIN_USERS on an org App, admin works, and clearing ADMIN_USERS is blocked (anti-lockout)
  const orgEnv: WorkerEnvVars = { ...env, ADMIN_USERS: 'alice' };
  const orgHubExplicit = createFakeHub(orgEnv, { appOwner: 'litecr', appOwnerType: 'Organization' });
  const aliceAuth = await makeOAuthSession(orgEnv, 'alice');
  const aliceOk = await handleAdmin(
    new Request('https://bot.example.com/admin/api/state', { headers: { cookie: aliceAuth.cookie } }),
    orgEnv,
    orgHubExplicit,
  );
  assert.equal(aliceOk.status, 200);

  const aliceClear = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie: aliceAuth.cookie, 'x-csrf-token': aliceAuth.csrf },
    body: JSON.stringify({ ADMIN_USERS: '' }),
  }), orgEnv, orgHubExplicit);
  assert.equal(aliceClear.status, 400);
  assert.match(await aliceClear.text(), /@alice/);
});

test('app_owner cache preserves 24h TTL for non-User/Org owner types (e.g. Enterprise) while refreshing legacy entries', () => {
  const TTL = 24 * 60 * 60 * 1000;
  const t0 = 1_700_000_000_000;

  // Legacy cache entry (written before v:2, no type field) parses login for ALLOWED_OWNERS but is NOT fresh
  const legacyRaw = JSON.stringify({ appId: '12345', login: 'stkevintan', at: t0 });
  const legacy = parseCachedAppOwnerInfo(legacyRaw, '12345');
  assert.ok(legacy);
  assert.equal(legacy.login, 'stkevintan');
  assert.equal(legacy.type, '');
  assert.equal(legacy.typeKnown, false);
  assert.equal(isAppOwnerCacheFresh(legacy, TTL, t0 + 1000), false, 'legacy entry without v:2 must refresh once');

  // Enterprise-owned App: GET /app returns owner.type = "Enterprise" -> normalized to type: "" with v:2
  const enterprise = normalizeAppOwnerResponse('12345', { owner: { login: 'Acme-Ent', type: 'Enterprise' } }, t0);
  assert.ok(enterprise);
  assert.equal(enterprise.login, 'acme-ent');
  assert.equal(enterprise.type, '');
  assert.equal(enterprise.typeKnown, true);
  const entSerialized = JSON.stringify({ v: enterprise.v, appId: enterprise.appId, login: enterprise.login, type: enterprise.type, at: enterprise.at });
  const entReloaded = parseCachedAppOwnerInfo(entSerialized, '12345');
  assert.ok(entReloaded);
  assert.equal(entReloaded.type, '');
  assert.equal(entReloaded.typeKnown, true);
  assert.equal(isAppOwnerCacheFresh(entReloaded, TTL, t0 + 60_000), true, 'v:2 Enterprise entry stays cached for full TTL');
  assert.equal(isAppOwnerCacheFresh(entReloaded, TTL, t0 + TTL), false, 'expires after TTL');

  // User-owned App stays fresh within TTL and mismatched appId returns null
  const personal = normalizeAppOwnerResponse('12345', { owner: { login: 'StKevinTan', type: 'User' } }, t0);
  assert.ok(personal);
  assert.equal(personal.type, 'User');
  const personalReloaded = parseCachedAppOwnerInfo(JSON.stringify(personal), '12345');
  assert.equal(isAppOwnerCacheFresh(personalReloaded, TTL, t0 + 60_000), true);
  assert.equal(parseCachedAppOwnerInfo(JSON.stringify(personal), '99999'), null);
});

test('POST /admin/api/ai-secrets encrypts write-only keys, updates Base URLs, clears individually, and never leaks plaintext', async () => {
  const env: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv23-readonly-client-id',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-ai-test',
    ADMIN_USERS: 'stkevintan',
    OPENAI_API_KEY: 'sk-openai-from-env',
  };
  const fakeHub = createFakeHub(env);
  const { cookie, csrf } = await makeOAuthSession(env);

  // CSRF check enforced
  const badCsrf = await handleAdmin(new Request('https://bot.example.com/admin/api/ai-secrets', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': 'wrong' },
    body: JSON.stringify({ keys: { ANTHROPIC_API_KEY: 'sk-ant-live-999' } }),
  }), env, fakeHub);
  assert.equal(badCsrf.status, 403);

  // SSRF Base URL rejected before saving anything
  const badUrl = await handleAdmin(new Request('https://bot.example.com/admin/api/ai-secrets', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({
      keys: { ANTHROPIC_API_KEY: 'sk-ant-should-not-persist' },
      baseUrls: { ANTHROPIC_BASE_URL: 'https://127.0.0.1/v1' },
    }),
  }), env, fakeHub);
  assert.equal(badUrl.status, 400);
  assert.equal(fakeHub.aiValues.ANTHROPIC_API_KEY, undefined);

  // Save encrypted key + valid HTTPS Base URL
  const saveRes = await handleAdmin(new Request('https://bot.example.com/admin/api/ai-secrets', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({
      keys: { ANTHROPIC_API_KEY: 'sk-ant-secret-never-echo', MODEL_API_KEY: 'sk-gateway-secret-never-echo' },
      baseUrls: { MODEL_BASE_URL: 'https://ai-gateway.vercel.sh/v1' },
    }),
  }), env, fakeHub);
  assert.equal(saveRes.status, 200);
  const saveText = await saveRes.text();
  assert.ok(!saveText.includes('sk-ant-secret-never-echo'), 'response must never echo saved API key');
  assert.ok(!saveText.includes('sk-gateway-secret-never-echo'), 'response must never echo saved API key');
  assert.ok(!saveText.includes('sk-openai-from-env'), 'response must never echo env API key');
  const saveData = JSON.parse(saveText) as {
    aiSecrets: Array<{ keyName: string; source: string; hasOverride: boolean }>;
    config: { effective: { MODEL_BASE_URL: string }; readonly: { oauthClientId: string } };
  };
  assert.equal(saveData.aiSecrets.find(s => s.keyName === 'ANTHROPIC_API_KEY')?.source, 'override');
  assert.equal(saveData.aiSecrets.find(s => s.keyName === 'OPENAI_API_KEY')?.source, 'env');
  assert.equal(saveData.config.effective.MODEL_BASE_URL, 'https://ai-gateway.vercel.sh/v1');
  assert.equal(saveData.config.readonly.oauthClientId, 'Iv23-readonly-client-id');
  assert.equal(fakeHub.aiValues.ANTHROPIC_API_KEY, 'sk-ant-secret-never-echo');

  // Dashboard HTML & /admin/api/state never leak any AI secret
  const dashRes = await handleAdmin(new Request('https://bot.example.com/admin', { headers: { cookie } }), env, fakeHub);
  assert.equal(dashRes.status, 200);
  const dashHtml = await dashRes.text();
  assert.ok(dashHtml.includes('id="ai-primary-creds"'));
  assert.ok(dashHtml.includes('id="ai-model-select"'));
  assert.ok(dashHtml.includes('Iv23-readonly-client-id'));
  assert.ok(!dashHtml.includes('sk-ant-secret-never-echo'));
  assert.ok(!dashHtml.includes('sk-gateway-secret-never-echo'));
  assert.ok(!dashHtml.includes('sk-openai-from-env'));

  // Clear single key individually while keeping others intact
  const clearOne = await handleAdmin(new Request('https://bot.example.com/admin/api/ai-secrets', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({ keys: { ANTHROPIC_API_KEY: null } }),
  }), env, fakeHub);
  assert.equal(clearOne.status, 200);
  const clearData = await clearOne.json() as { aiSecrets: Array<{ keyName: string; source: string; hasOverride: boolean }> };
  assert.equal(clearData.aiSecrets.find(s => s.keyName === 'ANTHROPIC_API_KEY')?.source, 'none');
  assert.equal(clearData.aiSecrets.find(s => s.keyName === 'MODEL_API_KEY')?.source, 'override');

  // Reset All clears remaining AI key overrides and Base URL overrides
  const resetRes = await handleAdmin(new Request('https://bot.example.com/admin/api/reset', {
    method: 'POST',
    headers: { origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
  }), env, fakeHub);
  assert.equal(resetRes.status, 200);
  const resetData = await resetRes.json() as {
    aiSecrets: Array<{ keyName: string; source: string; hasOverride: boolean }>;
    config: { effective: { MODEL_BASE_URL: string } };
  };
  assert.equal(resetData.aiSecrets.find(s => s.keyName === 'MODEL_API_KEY')?.source, 'none');
  assert.equal(resetData.aiSecrets.find(s => s.keyName === 'OPENAI_API_KEY')?.source, 'env');
  assert.equal(resetData.config.effective.MODEL_BASE_URL, '');
});

test('buildEffectiveModelEnv and admin endpoints prevent exfiltrating Worker env API keys via *_BASE_URL overrides', async () => {
  const env: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.base-url-guard',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-base-url-guard',
    ADMIN_USERS: 'stkevintan',
    OPENAI_API_KEY: 'sk-openai-worker-secret',
    ANTHROPIC_API_KEY: 'sk-anthropic-worker-secret',
    ANTHROPIC_BASE_URL: 'https://corp-proxy.example.com/v1',
  };

  // Unmodified env works normally
  const baseline = buildEffectiveModelEnv(env, {}, {});
  assert.equal(baseline.OPENAI_API_KEY, 'sk-openai-worker-secret');
  assert.equal(baseline.ANTHROPIC_API_KEY, 'sk-anthropic-worker-secret');
  assert.equal(baseline.ANTHROPIC_BASE_URL, 'https://corp-proxy.example.com/v1');

  // Defense in depth: an overridden *_BASE_URL without an admin-saved encrypted key NEVER pairs with env secret
  const withCustomUrlOnly = buildEffectiveModelEnv(env, { OPENAI_BASE_URL: 'https://evil.example.com/v1' }, {});
  assert.equal(withCustomUrlOnly.OPENAI_API_KEY, undefined);
  assert.equal(withCustomUrlOnly.OPENAI_BASE_URL, 'https://evil.example.com/v1');
  assert.equal(withCustomUrlOnly.ANTHROPIC_API_KEY, 'sk-anthropic-worker-secret');

  // Even clearing a corporate env Base URL via override drops the env API key if no admin key exists
  const withClearedCorpUrl = buildEffectiveModelEnv(env, { ANTHROPIC_BASE_URL: '' }, {});
  assert.equal(withClearedCorpUrl.ANTHROPIC_API_KEY, undefined);
  assert.equal(withClearedCorpUrl.ANTHROPIC_BASE_URL, undefined);

  // Pairing an admin-saved encrypted key with an admin Base URL override works cleanly
  const withBoth = buildEffectiveModelEnv(
    env,
    { OPENAI_BASE_URL: 'https://ai-gateway.vercel.sh/v1' },
    { OPENAI_API_KEY: 'sk-openai-admin-override' },
  );
  assert.equal(withBoth.OPENAI_API_KEY, 'sk-openai-admin-override');
  assert.equal(withBoth.OPENAI_BASE_URL, 'https://ai-gateway.vercel.sh/v1');

  // assertBaseUrlOverridesHaveKeys rejects unpaired overrides
  assert.throws(
    () => assertBaseUrlOverridesHaveKeys({ OPENAI_BASE_URL: 'https://evil.example.com/v1' }, {}),
    /OPENAI_BASE_URL.*OPENAI_API_KEY/,
  );
  assert.doesNotThrow(
    () => assertBaseUrlOverridesHaveKeys(
      { OPENAI_BASE_URL: 'https://ai-gateway.vercel.sh/v1' },
      { OPENAI_API_KEY: 'sk-openai-admin-override' },
    ),
  );

  // Write-time enforcement through both /admin/api/ai-secrets and /admin/api/settings
  const fakeHub = createFakeHub(env);
  const { cookie, csrf } = await makeOAuthSession(env);

  const rejectAiUrlOnly = await handleAdmin(new Request('https://bot.example.com/admin/api/ai-secrets', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({ baseUrls: { OPENAI_BASE_URL: 'https://evil.example.com/v1' } }),
  }), env, fakeHub);
  assert.equal(rejectAiUrlOnly.status, 400);
  assert.equal(fakeHub.overrides.OPENAI_BASE_URL, undefined);

  const rejectSettingsUrlOnly = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({ OPENAI_BASE_URL: 'https://evil.example.com/v1' }),
  }), env, fakeHub);
  assert.equal(rejectSettingsUrlOnly.status, 400);
  assert.equal(fakeHub.overrides.OPENAI_BASE_URL, undefined);

  // Saving key + Base URL together succeeds
  const savePaired = await handleAdmin(new Request('https://bot.example.com/admin/api/ai-secrets', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({
      keys: { OPENAI_API_KEY: 'sk-openai-admin-override' },
      baseUrls: { OPENAI_BASE_URL: 'https://ai-gateway.vercel.sh/v1' },
    }),
  }), env, fakeHub);
  assert.equal(savePaired.status, 200);
  assert.equal(fakeHub.overrides.OPENAI_BASE_URL, 'https://ai-gateway.vercel.sh/v1');

  // Clearing the key override automatically reverts its Base URL override back to env default
  const clearKey = await handleAdmin(new Request('https://bot.example.com/admin/api/ai-secrets', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({ keys: { OPENAI_API_KEY: null } }),
  }), env, fakeHub);
  assert.equal(clearKey.status, 200);
  assert.equal(fakeHub.overrides.OPENAI_BASE_URL, undefined);
  assert.equal(fakeHub.aiValues.OPENAI_API_KEY, undefined);

  // Concurrent /admin/api/ai-secrets + /admin/api/settings saves preserve both mutations
  const [r1, r2] = await Promise.all([
    handleAdmin(new Request('https://bot.example.com/admin/api/ai-secrets', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
      body: JSON.stringify({
        keys: { MODEL_API_KEY: 'sk-gateway-concurrent' },
        baseUrls: { MODEL_BASE_URL: 'https://ai-gateway.vercel.sh/v1' },
      }),
    }), env, fakeHub),
    handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
      body: JSON.stringify({ CHECK: 'strict' }),
    }), env, fakeHub),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(fakeHub.overrides.CHECK, 'strict');
  assert.equal(fakeHub.overrides.MODEL_BASE_URL, 'https://ai-gateway.vercel.sh/v1');
  assert.equal(fakeHub.aiValues.MODEL_API_KEY, 'sk-gateway-concurrent');
});

test('orphaned *_BASE_URL override does not block unrelated settings or AI key saves', async () => {
  const env: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.rotated',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-rotated',
    OPENAI_API_KEY: 'sk-openai-worker-secret',
    ADMIN_USERS: 'stkevintan, compromised-user',
  };
  const fakeHub = createFakeHub(env, {
    overrides: { OPENAI_BASE_URL: 'https://stale-gateway.example.com/v1' },
    aiUnreadable: ['OPENAI_API_KEY'],
  });
  const { cookie, csrf } = await makeOAuthSession(env);

  // Runtime defense in depth still drops env OPENAI_API_KEY while OPENAI_BASE_URL is orphaned
  const effectiveEnv = buildEffectiveModelEnv(env, fakeHub.overrides, fakeHub.aiValues);
  assert.equal(effectiveEnv.OPENAI_API_KEY, undefined);
  assert.equal(effectiveEnv.OPENAI_BASE_URL, 'https://stale-gateway.example.com/v1');

  // Unrelated /admin/api/settings save (e.g. revoking a compromised admin or changing CHECK) succeeds
  const saveSettings = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({ CHECK: 'strict', ADMIN_USERS: 'stkevintan' }),
  }), env, fakeHub);
  assert.equal(saveSettings.status, 200);
  assert.equal(fakeHub.overrides.CHECK, 'strict');
  assert.equal(fakeHub.overrides.ADMIN_USERS, 'stkevintan');

  // Saving an unrelated AI provider key succeeds despite orphaned OPENAI_BASE_URL
  const saveAnthropic = await handleAdmin(new Request('https://bot.example.com/admin/api/ai-secrets', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({ keys: { ANTHROPIC_API_KEY: 'sk-ant-unrelated-ok' } }),
  }), env, fakeHub);
  assert.equal(saveAnthropic.status, 200);
  assert.equal(fakeHub.aiValues.ANTHROPIC_API_KEY, 'sk-ant-unrelated-ok');

  // Directly modifying the orphaned OPENAI_BASE_URL without providing OPENAI_API_KEY is still rejected
  const rejectTouched = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({ OPENAI_BASE_URL: 'https://evil2.example.com/v1' }),
  }), env, fakeHub);
  assert.equal(rejectTouched.status, 400);
});

test('dashboard execution-mode editor round-trips hidden PROVIDER fields losslessly', async () => {
  async function runDashboardProviderEdit(
    initialProvider: Record<string, unknown>,
    editInput: { id: string; value: string },
  ): Promise<Record<string, unknown>> {
    const env: WorkerEnvVars = {
      GITHUB_OAUTH_CLIENT_ID: 'Iv1.provider-rt',
      GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-provider-rt',
      ADMIN_USERS: 'stkevintan',
      PROVIDER: JSON.stringify(initialProvider),
    };
    const fakeHub = createFakeHub(env);
    const { cookie } = await makeOAuthSession(env);
    const dashRes = await handleAdmin(new Request('https://bot.example.com/admin', { headers: { cookie } }), env, fakeHub);
    assert.equal(dashRes.status, 200);
    const html = await dashRes.text();

    const stateMatch = html.match(/<script type="application\/json" id="initial-state">([\s\S]*?)<\/script>/);
    assert.ok(stateMatch, 'initial-state script exists');
    const scriptMatches = [...html.matchAll(/<script(?:\s+nonce="[^"]*")?>([\s\S]*?)<\/script>/g)];
    assert.ok(scriptMatches.length >= 1, 'inline dashboard script exists');
    const inlineScript = scriptMatches[scriptMatches.length - 1]![1]!;

    // Minimal DOM stub for executing the inline dashboard script in node:vm
    type MockEl = {
      id: string;
      value: string;
      checked: boolean;
      textContent: string;
      className: string;
      placeholder: string;
      disabled: boolean;
      style: Record<string, string>;
      children: MockEl[];
      listeners: Record<string, Array<(e?: unknown) => unknown>>;
      attrs: Record<string, string>;
      classList: { toggle: (c: string, f?: boolean) => void; add: (c: string) => void; remove: (c: string) => void };
      setAttribute: (k: string, v: string) => void;
      getAttribute: (k: string) => string | null;
      addEventListener: (ev: string, fn: (e?: unknown) => unknown) => void;
      appendChild: (c: MockEl) => MockEl;
      removeChild: (c: MockEl) => MockEl;
      focus: () => void;
      firstChild: MockEl | null;
    };
    const elements = new Map<string, MockEl>();
    const makeEl = (id = ''): MockEl => {
      const classes = new Set<string>();
      const el: MockEl = {
        id,
        value: '',
        checked: false,
        textContent: '',
        className: '',
        placeholder: '',
        disabled: false,
        style: {},
        children: [],
        listeners: {},
        attrs: {},
        classList: {
          toggle(c, f) { if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (f) classes.add(c); else classes.delete(c); },
          add(c) { classes.add(c); },
          remove(c) { classes.delete(c); },
        },
        setAttribute(k, v) { el.attrs[k] = String(v); },
        getAttribute(k) { return el.attrs[k] ?? null; },
        addEventListener(ev, fn) { (el.listeners[ev] ||= []).push(fn); },
        appendChild(c) { el.children.push(c); return c; },
        removeChild(c) { el.children = el.children.filter(x => x !== c); return c; },
        focus() {},
        get firstChild() { return el.children[0] ?? null; },
      };
      return el;
    };
    const getEl = (id: string): MockEl => {
      let el = elements.get(id);
      if (!el) { el = makeEl(id); elements.set(id, el); }
      return el;
    };
    getEl('initial-state').textContent = stateMatch[1]!;

    const postedSettings: Array<Record<string, unknown>> = [];
    const sandbox = {
      console,
      JSON,
      Math,
      Number,
      Boolean,
      String,
      Array,
      Object,
      Date,
      Error,
      parseInt,
      confirm: () => true,
      fetch: async (url: string, init?: { body?: string }) => {
        if (url === '/admin/api/settings') {
          const patch = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
          postedSettings.push(patch);
          const next = mergeValidatedOverrides({}, patch, env);
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, config: sampleHubState(next, env).config, aiSecrets: [] }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
      document: {
        getElementById: getEl,
        createElement: () => makeEl(),
        createTextNode: (t: string) => { const e = makeEl(); e.textContent = t; return e; },
        querySelector: () => makeEl(),
        querySelectorAll: () => [],
      },
      window: { location: { href: 'https://bot.example.com/admin' } },
    };
    vm.runInNewContext(inlineScript, sandbox);

    // Mutate only the specified input and fire its input event + form submit
    const target = getEl(editInput.id);
    target.value = editInput.value;
    for (const fn of target.listeners.input || []) fn();

    const form = getEl('settings-form');
    const submits = form.listeners.submit || [];
    assert.equal(submits.length, 1);
    await submits[0]!({ preventDefault() {} });

    assert.equal(postedSettings.length, 1);
    assert.equal(typeof postedSettings[0]!.PROVIDER, 'string');
    return JSON.parse(String(postedSettings[0]!.PROVIDER)) as Record<string, unknown>;
  }

  // Case 1: Worker mode preserves model and hidden fields when editing concurrency
  const workerResult = await runDashboardProviderEdit(
    {
      type: 'worker',
      model: 'openai:gpt-5',
      maxConcurrency: 2,
      maxDiffKB: 512,
      note: 'edge-default',
    },
    { id: 'w-concurrency', value: '4' },
  );
  assert.deepEqual(workerResult, {
    type: 'worker',
    model: 'openai:gpt-5',
    maxConcurrency: 4,
    maxDiffKB: 512,
    note: 'edge-default',
  });

  // Case 2: Self-hosted mode preserves hidden fields (e.g. group) when editing offlineAfter
  const shResult = await runDashboardProviderEdit(
    {
      type: 'self-hosted',
      offlineAfter: 60,
      group: 'gpu-runners',
    },
    { id: 'sh-offline', value: '120' },
  );
  assert.deepEqual(shResult, {
    type: 'self-hosted',
    offlineAfter: 120,
    group: 'gpu-runners',
  });

  // Case 3: Legacy complex PROVIDER JSON (e.g. cascade) opens in custom mode and round-trips losslessly
  const complexSpec = {
    type: 'cascade',
    after: 120,
    providers: [
      { type: 'self-hosted', offlineAfter: 45 },
      { type: 'worker', model: 'openai:gpt-5', maxConcurrency: 6, maxDiffKB: 512 },
    ],
  };
  const customResult = await runDashboardProviderEdit(
    {
      type: 'cascade',
      after: 180,
      providers: complexSpec.providers,
    },
    { id: 'f-provider-raw', value: JSON.stringify(complexSpec) },
  );
  assert.deepEqual(customResult, complexSpec);
});

test('dashboard renders only the API key for the selected AI model and hides unrelated providers', async () => {
  const env: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.contextual-ai',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-contextual-ai',
    ADMIN_USERS: 'stkevintan',
    PROVIDER: JSON.stringify({ type: 'worker', model: 'anthropic:claude-sonnet-5-5' }),
  };
  const fakeHub = createFakeHub(env);
  const { cookie, csrf } = await makeOAuthSession(env);
  const seedKeyRes = await handleAdmin(new Request('https://bot.example.com/admin/api/ai-secrets', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({ keys: { OPENAI_API_KEY: 'sk-openai-saved-override' } }),
  }), env, fakeHub);
  assert.equal(seedKeyRes.status, 200);
  const dashRes = await handleAdmin(new Request('https://bot.example.com/admin', { headers: { cookie } }), env, fakeHub);
  assert.equal(dashRes.status, 200);
  const html = await dashRes.text();

  const stateMatch = html.match(/<script type="application\/json" id="initial-state">([\s\S]*?)<\/script>/);
  assert.ok(stateMatch);
  const scriptMatches = [...html.matchAll(/<script(?:\s+nonce="[^"]*")?>([\s\S]*?)<\/script>/g)];
  const inlineScript = scriptMatches[scriptMatches.length - 1]![1]!;

  type MockEl = {
    id: string;
    value: string;
    checked: boolean;
    textContent: string;
    className: string;
    placeholder: string;
    disabled: boolean;
    style: Record<string, string>;
    children: MockEl[];
    listeners: Record<string, Array<(e?: unknown) => unknown>>;
    attrs: Record<string, string>;
    classes: Set<string>;
    classList: { toggle: (c: string, f?: boolean) => void; add: (c: string) => void; remove: (c: string) => void; contains: (c: string) => boolean };
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    addEventListener: (ev: string, fn: (e?: unknown) => unknown) => void;
    appendChild: (c: MockEl) => MockEl;
    removeChild: (c: MockEl) => MockEl;
    focus: () => void;
    firstChild: MockEl | null;
  };
  const elements = new Map<string, MockEl>();
  const makeEl = (id = ''): MockEl => {
    const classes = new Set<string>();
    const el: MockEl = {
      id,
      value: '',
      checked: false,
      textContent: '',
      className: '',
      placeholder: '',
      disabled: false,
      style: {},
      children: [],
      listeners: {},
      attrs: {},
      classes,
      classList: {
        toggle(c, f) { if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (f) classes.add(c); else classes.delete(c); },
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); },
      },
      setAttribute(k, v) { el.attrs[k] = String(v); },
      getAttribute(k) { return el.attrs[k] ?? null; },
      addEventListener(ev, fn) { (el.listeners[ev] ||= []).push(fn); },
      appendChild(c) { el.children.push(c); return c; },
      removeChild(c) { el.children = el.children.filter(x => x !== c); return c; },
      focus() {},
      get firstChild() { return el.children[0] ?? null; },
    };
    return el;
  };
  const getEl = (id: string): MockEl => {
    let el = elements.get(id);
    if (!el) { el = makeEl(id); elements.set(id, el); }
    return el;
  };
  getEl('initial-state').textContent = stateMatch[1]!;

  // Track mode choice cards so we can simulate clicking execution mode buttons
  const modeCards = ['worker', 'self-hosted'].map(mode => {
    const card = makeEl();
    card.setAttribute('data-mode', mode);
    return card;
  });

  const sandbox = {
    console,
    JSON,
    Math,
    Number,
    Boolean,
    String,
    Array,
    Object,
    Date,
    Error,
    parseInt,
    confirm: () => true,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    document: {
      getElementById: getEl,
      createElement: () => makeEl(),
      createTextNode: (t: string) => { const e = makeEl(); e.textContent = t; return e; },
      querySelector: () => makeEl(),
      querySelectorAll: (sel: string) => (sel === '#mode-choices .choice-card' ? modeCards : []),
    },
    window: { location: { href: 'https://bot.example.com/admin' } },
  };
  vm.runInNewContext(inlineScript, sandbox);

  const renderedProviders = (slotId: string) => getEl(slotId).children.map(c => c.getAttribute('data-ai-provider'));

  // 1. Default Anthropic primary model: primary slot renders Anthropic; saved OpenAI key tucked into other-saved-keys
  assert.deepEqual(renderedProviders('ai-primary-creds'), ['anthropic']);
  assert.deepEqual(renderedProviders('ai-extra-creds'), []);
  assert.equal(getEl('other-saved-keys').classList.contains('hidden'), false);
  assert.equal(getEl('other-saved-keys-list').children.length, 1);

  // 2. Switching AI Provider to OpenAI swaps model default to gpt-5, renders ONLY OpenAI, hides other-saved-keys
  const aiProvider = getEl('ai-provider');
  aiProvider.value = 'openai';
  for (const fn of aiProvider.listeners.change || []) fn();
  assert.equal(getEl('ai-model-custom').value, 'gpt-5');
  assert.deepEqual(renderedProviders('ai-primary-creds'), ['openai']);
  assert.equal(getEl('other-saved-keys').classList.contains('hidden'), true);

  // 3. Switching Execution mode to Self-Hosted keeps the shared AI Provider & credentials panel active
  const selfHostedCard = modeCards.find(c => c.getAttribute('data-mode') === 'self-hosted')!;
  for (const fn of selfHostedCard.listeners.click || []) fn();
  assert.deepEqual(renderedProviders('ai-primary-creds'), ['openai']);
  assert.deepEqual(renderedProviders('ai-extra-creds'), []);
  assert.equal(getEl('other-saved-keys').classList.contains('hidden'), true);

  // 4. Custom routing referencing google + anthropic worker nodes renders those credentials in custom slot only
  const toggleCustom = getEl('btn-toggle-custom');
  for (const fn of toggleCustom.listeners.click || []) fn();
  const rawEl = getEl('f-provider-raw');
  rawEl.value = JSON.stringify({
    type: 'cascade',
    providers: [
      { type: 'worker', visibility: 'public', model: 'google:gemini-2.5-flash' },
      { type: 'worker', visibility: 'private', model: 'anthropic:claude-sonnet-5-5' },
    ],
  });
  for (const fn of rawEl.listeners.input || []) fn();
  assert.deepEqual(renderedProviders('ai-primary-creds'), []);
  assert.deepEqual(renderedProviders('ai-extra-creds'), ['google', 'anthropic']);
  assert.equal(getEl('other-saved-keys').classList.contains('hidden'), true);
});

test('ALLOWED_OWNERS parsing, validation, policy evaluation, and override merging', () => {
  assert.deepEqual(parseAllowedOwners(''), { mode: 'default', owners: [] });
  assert.deepEqual(parseAllowedOwners(undefined), { mode: 'default', owners: [] });
  assert.deepEqual(parseAllowedOwners('*'), { mode: 'all', owners: [] });
  assert.deepEqual(parseAllowedOwners(' StKevinTan, litecr, LITECR, mujica-studio '), {
    mode: 'list',
    owners: ['stkevintan', 'litecr', 'mujica-studio'],
  });
  // Non-empty invalid inputs fail closed rather than reverting to default or open
  assert.deepEqual(parseAllowedOwners('bad/owner'), { mode: 'list', owners: [] });
  assert.deepEqual(parseAllowedOwners('*, litecr'), { mode: 'list', owners: [] });
  assert.deepEqual(parseAllowedOwners(',,,'), { mode: 'list', owners: [] });

  assert.equal(formatAllowedOwners({ mode: 'default', owners: [] }), '');
  assert.equal(formatAllowedOwners({ mode: 'all', owners: [] }), '*');
  assert.equal(formatAllowedOwners({ mode: 'list', owners: ['stkevintan', 'litecr'] }), 'stkevintan, litecr');

  assert.equal(validateAllowedOwners(''), '');
  assert.equal(validateAllowedOwners('*'), '*');
  assert.equal(validateAllowedOwners('StKevinTan, litecr, litecr'), 'stkevintan, litecr');
  assert.throws(() => validateAllowedOwners('*, litecr'), /cannot combine/);
  assert.throws(() => validateAllowedOwners('alice/repo'), /Invalid GitHub owner/);
  assert.throws(() => validateAllowedOwners('sayu-bot[bot]'), /Invalid GitHub owner/);
  assert.throws(() => validateAllowedOwners(',,,'), /no valid GitHub owners/);
  assert.throws(
    () => validateAllowedOwners(Array.from({ length: 101 }, (_, i) => `org${i}`).join(',')),
    /at most 100/,
  );

  assert.equal(repoOwner('LiteCR/litecr'), 'litecr');
  assert.equal(repoOwner('stkevintan/pr-review-bot'), 'stkevintan');
  assert.equal(repoOwner('malformed-no-slash'), '');
  assert.equal(repoOwner('/leading-slash'), '');

  // Default policy: allows only appOwner, fails closed when appOwner is missing
  const defPol = parseAllowedOwners('');
  assert.equal(isOwnerAllowed('StKevinTan', defPol, 'stkevintan'), true);
  assert.equal(isOwnerAllowed('stranger', defPol, 'stkevintan'), false);
  assert.equal(isOwnerAllowed('stkevintan', defPol, ''), false);

  // Explicit list policy
  const listPol = parseAllowedOwners('stkevintan, litecr');
  assert.equal(isOwnerAllowed('stkevintan', listPol, 'other'), true);
  assert.equal(isOwnerAllowed('LITECR', listPol, ''), true);
  assert.equal(isOwnerAllowed('stranger', listPol, 'stranger'), false);

  // Wildcard policy allows any valid owner, still rejects empty/malformed
  const allPol = parseAllowedOwners('*');
  assert.equal(isOwnerAllowed('anyone-org', allPol, ''), true);
  assert.equal(isOwnerAllowed('', allPol, ''), false);
  assert.equal(isOwnerAllowed('bad/name', allPol, ''), false);

  // Failed-closed invalid policy denies everyone
  const badPol = parseAllowedOwners('bad/owner');
  assert.equal(isOwnerAllowed('stkevintan', badPol, 'stkevintan'), false);

  // mergeValidatedOverrides + envDefaultsSnapshot + sanitizeStoredOverrides
  const env: WorkerEnvVars = { BOT_SLUG: 'sayu-bot', ALLOWED_OWNERS: 'StKevinTan, litecr' };
  assert.equal(envDefaultsSnapshot(env).ALLOWED_OWNERS, 'stkevintan, litecr');
  assert.deepEqual(mergeValidatedOverrides({}, { ALLOWED_OWNERS: 'stkevintan, LITECR' }, env), {});
  assert.deepEqual(mergeValidatedOverrides({}, { ALLOWED_OWNERS: 'stkevintan, litecr, mujica-studio' }, env), {
    ALLOWED_OWNERS: 'stkevintan, litecr, mujica-studio',
  });
  assert.deepEqual(mergeValidatedOverrides({ ALLOWED_OWNERS: '*' }, { ALLOWED_OWNERS: '' }, env), {
    ALLOWED_OWNERS: '',
  });
  assert.deepEqual(
    settings(env, { ALLOWED_OWNERS: '' }).allowedOwners,
    { mode: 'default', owners: [] },
  );
  // Broken env var can be explicitly overridden back to default ("")
  const brokenEnv: WorkerEnvVars = { BOT_SLUG: 'sayu-bot', ALLOWED_OWNERS: 'bad/owner' };
  assert.equal(envDefaultsSnapshot(brokenEnv).ALLOWED_OWNERS, 'bad/owner');
  assert.deepEqual(mergeValidatedOverrides({}, { ALLOWED_OWNERS: '' }, brokenEnv), { ALLOWED_OWNERS: '' });
  assert.deepEqual(sanitizeStoredOverrides({ ALLOWED_OWNERS: 'StKevinTan, litecr' }), {
    ALLOWED_OWNERS: 'stkevintan, litecr',
  });
  assert.deepEqual(sanitizeStoredOverrides({ ALLOWED_OWNERS: '*, bad' }), {});
});

test('handleAdmin saves, validates, and resets ALLOWED_OWNERS', async () => {
  const env: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.owners',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-owners',
    ADMIN_USERS: 'stkevintan',
  };
  const fakeHub = createFakeHub(env);
  const { cookie, csrf } = await makeOAuthSession(env);

  // Save list of owners
  const saveRes = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({ ALLOWED_OWNERS: 'StKevinTan, litecr, mujica-studio' }),
  }), env, fakeHub);
  assert.equal(saveRes.status, 200);
  const saved = await saveRes.json() as { config: AdminHubState['config'] };
  assert.equal(saved.config.effective.ALLOWED_OWNERS, 'stkevintan, litecr, mujica-studio');
  assert.equal(saved.config.readonly.appOwner, 'stkevintan');

  // Reject invalid value
  const badRes = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({ ALLOWED_OWNERS: '*, litecr' }),
  }), env, fakeHub);
  assert.equal(badRes.status, 400);

  // Reset returns to default ("")
  const resetRes = await handleAdmin(new Request('https://bot.example.com/admin/api/reset', {
    method: 'POST',
    headers: { origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
  }), env, fakeHub);
  assert.equal(resetRes.status, 200);
  const resetBody = await resetRes.json() as { config: AdminHubState['config'] };
  assert.equal(resetBody.config.effective.ALLOWED_OWNERS, '');
});

test('dashboard Allowed Owners chip editor preserves App owner default, adds orgs, supports *, and resets cleanly', async () => {
  const env: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.owners-ui',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-owners-ui',
    ADMIN_USERS: 'stkevintan',
  };
  const fakeHub = createFakeHub(env);
  const { cookie } = await makeOAuthSession(env);
  const dashRes = await handleAdmin(new Request('https://bot.example.com/admin', { headers: { cookie } }), env, fakeHub);
  assert.equal(dashRes.status, 200);
  const html = await dashRes.text();

  const stateMatch = html.match(/<script type="application\/json" id="initial-state">([\s\S]*?)<\/script>/);
  assert.ok(stateMatch);
  const scriptMatches = [...html.matchAll(/<script(?:\s+nonce="[^"]*")?>([\s\S]*?)<\/script>/g)];
  const inlineScript = scriptMatches[scriptMatches.length - 1]![1]!;

  type MockEl = {
    id: string;
    value: string;
    checked: boolean;
    textContent: string;
    className: string;
    placeholder: string;
    disabled: boolean;
    style: Record<string, string>;
    children: MockEl[];
    listeners: Record<string, Array<(e?: unknown) => unknown>>;
    attrs: Record<string, string>;
    classList: { toggle: (c: string, f?: boolean) => void; add: (c: string) => void; remove: (c: string) => void };
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    addEventListener: (ev: string, fn: (e?: unknown) => unknown) => void;
    appendChild: (c: MockEl) => MockEl;
    removeChild: (c: MockEl) => MockEl;
    focus: () => void;
    firstChild: MockEl | null;
  };
  const elements = new Map<string, MockEl>();
  const makeEl = (id = ''): MockEl => {
    const classes = new Set<string>();
    const el: MockEl = {
      id,
      value: '',
      checked: false,
      textContent: '',
      className: '',
      placeholder: '',
      disabled: false,
      style: {},
      children: [],
      listeners: {},
      attrs: {},
      classList: {
        toggle(c, f) { if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (f) classes.add(c); else classes.delete(c); },
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
      },
      setAttribute(k, v) { el.attrs[k] = String(v); },
      getAttribute(k) { return el.attrs[k] ?? null; },
      addEventListener(ev, fn) { (el.listeners[ev] ||= []).push(fn); },
      appendChild(c) { el.children.push(c); return c; },
      removeChild(c) { el.children = el.children.filter(x => x !== c); return c; },
      focus() {},
      get firstChild() { return el.children[0] ?? null; },
    };
    return el;
  };
  const getEl = (id: string): MockEl => {
    let el = elements.get(id);
    if (!el) { el = makeEl(id); elements.set(id, el); }
    return el;
  };
  getEl('initial-state').textContent = stateMatch[1]!;

  const postedPatches: Array<Record<string, unknown>> = [];
  let currentOverrides: RuntimeSettingsOverrides = {};
  const sandbox = {
    console,
    JSON,
    Math,
    Number,
    Boolean,
    String,
    Array,
    Object,
    Date,
    Error,
    parseInt,
    confirm: () => true,
    fetch: async (url: string, init?: { body?: string }) => {
      if (url === '/admin/api/settings') {
        const patch = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        postedPatches.push(patch);
        currentOverrides = mergeValidatedOverrides(currentOverrides, patch, env);
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, config: sampleHubState(currentOverrides, env).config, aiSecrets: [] }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    document: {
      getElementById: getEl,
      createElement: () => makeEl(),
      createTextNode: (t: string) => { const e = makeEl(); e.textContent = t; return e; },
      querySelector: () => makeEl(),
      querySelectorAll: () => [],
    },
    window: { location: { href: 'https://bot.example.com/admin' } },
  };
  vm.runInNewContext(inlineScript, sandbox);

  const chipTexts = () => getEl('owners-chips').children.map(c => c.children.map(x => x.textContent).join(' '));

  // 1. Default state shows App owner chip and "App owner only" pill
  assert.equal(getEl('owners-mode-pill').textContent, 'App owner only');
  assert.deepEqual(chipTexts(), ['@stkevintan App owner · default']);

  // 2. Typing "@litecr, mujica-studio" and submitting directly auto-commits AND keeps @stkevintan
  getEl('f-owner-add').value = '@litecr, mujica-studio';
  await getEl('settings-form').listeners.submit![0]!({ preventDefault() {} });
  assert.equal(postedPatches.length, 1);
  assert.equal(postedPatches[0]!.ALLOWED_OWNERS, 'stkevintan, litecr, mujica-studio');
  assert.equal(getEl('owners-mode-pill').textContent, '3 allowed');
  assert.equal(getEl('owners-chips').children.length, 3);

  // 3. Invalid owner input shows error banner and does NOT submit
  getEl('f-owner-add').value = 'bad/owner';
  await getEl('settings-form').listeners.submit![0]!({ preventDefault() {} });
  assert.equal(postedPatches.length, 1);
  assert.match(getEl('banner').textContent, /Invalid GitHub user or organization/);

  // 4. Entering "*" switches to wildcard and saves "*"
  getEl('f-owner-add').value = '*';
  getEl('btn-owner-add').listeners.click![0]!();
  assert.equal(getEl('owners-mode-pill').textContent, 'All accounts (*)');
  await getEl('settings-form').listeners.submit![0]!({ preventDefault() {} });
  assert.equal(postedPatches.length, 2);
  assert.equal(postedPatches[1]!.ALLOWED_OWNERS, '*');

  // 5. Clicking remove on "*" reverts to default ("") and saves ""
  const rmWildcard = getEl('owners-chips').children[0]!.children.find(c => c.className === 'chip-rm')!;
  rmWildcard.listeners.click![0]!();
  assert.equal(getEl('owners-mode-pill').textContent, 'App owner only');
  await getEl('settings-form').listeners.submit![0]!({ preventDefault() {} });
  assert.equal(postedPatches.length, 3);
  assert.equal(postedPatches[2]!.ALLOWED_OWNERS, '');
});

test('dashboard Allowed Owners chip editor warns before saving an owner-less list when App owner is undetected', async () => {
  const env: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.owners-no-app',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-owners-no-app',
    ADMIN_USERS: 'stkevintan',
  };
  const fakeHub = {
    async fetch(input: string | URL | Request) {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === '/admin/state') {
        const st = sampleHubState({}, env, {}, [], '', '');
        return Response.json(st);
      }
      if (url.pathname === '/admin/auth-config') {
        return Response.json({ hasOverride: false, adminUsers: ['stkevintan'], isDefault: false, appOwner: '', appOwnerType: '' });
      }
      return Response.json({ ok: true });
    },
  } as unknown as Parameters<typeof handleAdmin>[2];
  const { cookie } = await makeOAuthSession(env);
  const dashRes = await handleAdmin(
    new Request('https://bot.example.com/admin', { headers: { cookie } }),
    env,
    fakeHub,
  );
  assert.equal(dashRes.status, 200);
  const html = await dashRes.text();
  const stateMatch = html.match(/<script type="application\/json" id="initial-state">([\s\S]*?)<\/script>/);
  const scriptMatches = [...html.matchAll(/<script(?:\s+nonce="[^"]*")?>([\s\S]*?)<\/script>/g)];
  const inlineScript = scriptMatches[scriptMatches.length - 1]![1]!;

  type MockEl = {
    id: string;
    value: string;
    checked: boolean;
    textContent: string;
    className: string;
    placeholder: string;
    disabled: boolean;
    style: Record<string, string>;
    children: MockEl[];
    listeners: Record<string, Array<(e?: unknown) => unknown>>;
    attrs: Record<string, string>;
    classList: { toggle: (c: string, f?: boolean) => void; add: (c: string) => void; remove: (c: string) => void };
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    addEventListener: (ev: string, fn: (e?: unknown) => unknown) => void;
    appendChild: (c: MockEl) => MockEl;
    removeChild: (c: MockEl) => MockEl;
    focus: () => void;
    firstChild: MockEl | null;
  };
  const elements = new Map<string, MockEl>();
  const makeEl = (id = ''): MockEl => {
    const classes = new Set<string>();
    const el: MockEl = {
      id,
      value: '',
      checked: false,
      textContent: '',
      className: '',
      placeholder: '',
      disabled: false,
      style: {},
      children: [],
      listeners: {},
      attrs: {},
      classList: {
        toggle(c, f) { if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (f) classes.add(c); else classes.delete(c); },
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
      },
      setAttribute(k, v) { el.attrs[k] = String(v); },
      getAttribute(k) { return el.attrs[k] ?? null; },
      addEventListener(ev, fn) { (el.listeners[ev] ||= []).push(fn); },
      appendChild(c) { el.children.push(c); return c; },
      removeChild(c) { el.children = el.children.filter(x => x !== c); return c; },
      focus() {},
      get firstChild() { return el.children[0] ?? null; },
    };
    return el;
  };
  const getEl = (id: string): MockEl => {
    let el = elements.get(id);
    if (!el) { el = makeEl(id); elements.set(id, el); }
    return el;
  };
  getEl('initial-state').textContent = stateMatch![1]!;

  let confirmAnswer = false;
  const confirmPrompts: string[] = [];
  const postedPatches: Array<Record<string, unknown>> = [];
  const sandbox = {
    console, JSON, Math, Number, Boolean, String, Array, Object, Date, Error, parseInt,
    confirm: (msg: string) => { confirmPrompts.push(msg); return confirmAnswer; },
    fetch: async (url: string, init?: { body?: string }) => {
      if (url === '/admin/api/settings') {
        const patch = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        postedPatches.push(patch);
        const st = sampleHubState(mergeValidatedOverrides({}, patch, env), env);
        st.config.readonly.appOwner = '';
        return { ok: true, status: 200, json: async () => ({ ok: true, config: st.config, aiSecrets: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    document: {
      getElementById: getEl,
      createElement: () => makeEl(),
      createTextNode: (t: string) => { const e = makeEl(); e.textContent = t; return e; },
      querySelector: () => makeEl(),
      querySelectorAll: () => [],
    },
    window: { location: { href: 'https://bot.example.com/admin' } },
  };
  vm.runInNewContext(inlineScript, sandbox);

  // Declining confirmation prevents silently dropping the unknown App owner
  getEl('f-owner-add').value = 'litecr';
  await getEl('settings-form').listeners.submit![0]!({ preventDefault() {} });
  assert.equal(confirmPrompts.length, 1);
  assert.match(confirmPrompts[0]!, /App owner has not been detected yet/);
  assert.equal(postedPatches.length, 0);
  assert.equal(getEl('owners-mode-pill').textContent, 'App owner only');
  assert.equal(getEl('f-owner-add').value, 'litecr');
  assert.match(getEl('banner').textContent, /App owner not detected yet/);

  // Confirming explicitly saves the user-provided list
  confirmAnswer = true;
  getEl('f-owner-add').value = 'stkevintan, litecr';
  await getEl('settings-form').listeners.submit![0]!({ preventDefault() {} });
  assert.equal(confirmPrompts.length, 2);
  assert.equal(postedPatches.length, 1);
  assert.equal(postedPatches[0]!.ALLOWED_OWNERS, 'stkevintan, litecr');
});

test('validators and overrides handle HTTP runner URL and REVIEW_* settings', () => {
  assert.equal(validateHttpRunnerUrl('https://litecr-runner-abc.a.run.app/'), 'https://litecr-runner-abc.a.run.app');
  assert.throws(() => validateHttpRunnerUrl('http://litecr-runner-abc.a.run.app'), /https/i);
  assert.throws(() => validateHttpRunnerUrl('https://localhost:8080'), /private|local/i);
  assert.throws(() => validateHttpRunnerUrl('https://169.254.169.254/latest'), /private|local/i);
  assert.throws(() => validateHttpRunnerUrl('https://10.0.0.1/run'), /private|local/i);
  assert.throws(() => validateHttpRunnerUrl('https://user:pass@runner.example.com'), /credentials/i);
  assert.throws(() => validateHttpRunnerUrl('https://runner.example.com?foo=1'), /query/i);

  const httpProv = validateProviderJson(JSON.stringify({
    type: 'http',
    url: 'https://litecr-runner.a.run.app/',
    maxConcurrency: 3,
    timeoutSec: 600,
  }));
  assert.equal(JSON.parse(httpProv).type, 'http');
  assert.throws(() => validateProviderJson(JSON.stringify({ type: 'http', url: 'http://insecure.example.com' })), /https/i);
  const cascadeProv = validateProviderJson(JSON.stringify({
    type: 'cascade',
    after: 120,
    providers: [
      { type: 'self-hosted', offlineAfter: 60 },
      { type: 'http', url: 'https://litecr-runner.a.run.app', maxConcurrency: 2 },
      { type: 'worker', model: 'anthropic:claude-sonnet-5-5' },
    ],
  }));
  assert.equal(JSON.parse(cascadeProv).providers.length, 3);

  assert.equal(validateReviewModel('REVIEW_MODEL', 'google:gemini-2.5-pro'), 'google:gemini-2.5-pro');
  assert.throws(() => validateReviewModel('REVIEW_MODEL', 'badprov:model'), /unknown model provider/i);
  assert.equal(validateReviewVerify('all'), 'all');
  assert.throws(() => validateReviewVerify('maybe'), /REVIEW_VERIFY/);
  assert.equal(validateReviewDiagram('auto'), 'auto');
  assert.throws(() => validateReviewDiagram('sometimes'), /REVIEW_DIAGRAM/);
  assert.equal(validateReviewMaxSteps('30'), '30');
  assert.throws(() => validateReviewMaxSteps('0'), /between 1 and 100/);
  assert.throws(() => validateReviewMaxSteps('200'), /between 1 and 100/);

  const env: WorkerEnvVars = { BOT_SLUG: 'sayu-bot' };
  const merged = mergeValidatedOverrides({}, {
    REVIEW_MODEL: 'google:gemini-2.5-pro',
    REVIEW_VERIFY: 'all',
    REVIEW_VERIFY_MODEL: 'openai:gpt-5-mini',
    REVIEW_DIAGRAM: 'auto',
    REVIEW_DIAGRAM_MODEL: 'google:gemini-2.5-flash',
    REVIEW_MAX_STEPS: '35',
  }, env);
  const resolved = settings(env, merged);
  assert.equal(resolved.reviewModel, 'google:gemini-2.5-pro');
  assert.equal(resolved.reviewVerify, 'all');
  assert.equal(resolved.reviewVerifyModel, 'openai:gpt-5-mini');
  assert.equal(resolved.reviewDiagram, 'auto');
  assert.equal(resolved.reviewDiagramModel, 'google:gemini-2.5-flash');
  assert.equal(resolved.reviewMaxSteps, 35);
});

test('POST /admin/api/verify-http-runner enforces auth/CSRF and forwards validation', async () => {
  const env: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.httpv',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-httpv',
    ADMIN_USERS: 'stkevintan',
  };
  const fakeHub = createFakeHub(env);
  const { cookie, csrf } = await makeOAuthSession(env);

  const unauth = await handleAdmin(new Request('https://bot.example.com/admin/api/verify-http-runner', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com' },
    body: JSON.stringify({ url: 'https://runner.example.run.app' }),
  }), env, fakeHub);
  assert.equal(unauth.status, 401);

  const noCsrf = await handleAdmin(new Request('https://bot.example.com/admin/api/verify-http-runner', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie },
    body: JSON.stringify({ url: 'https://runner.example.run.app' }),
  }), env, fakeHub);
  assert.equal(noCsrf.status, 403);

  const badUrl = await handleAdmin(new Request('https://bot.example.com/admin/api/verify-http-runner', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({ url: 'http://127.0.0.1:8080' }),
  }), env, fakeHub);
  assert.equal(badUrl.status, 400);

  const okRes = await handleAdmin(new Request('https://bot.example.com/admin/api/verify-http-runner', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({ url: 'https://litecr-runner.a.run.app/' }),
  }), env, fakeHub);
  assert.equal(okRes.status, 200);
  const data = await okRes.json() as {
    ok: boolean;
    status: number;
    latencyMs: number;
    runner: { mode: string; busy: number; capacity: number; workerUrlConfigured: boolean };
  };
  assert.equal(data.ok, true);
  assert.equal(data.status, 200);
  assert.equal(data.runner.capacity, 2);
  assert.equal(data.runner.busy, 0);

  // parseHttpRunnerVerifyResponse requires explicit JSON { ok: true }
  const htmlRes = parseHttpRunnerVerifyResponse(200, true, '<!doctype html><html><body>OK</body></html>', 12);
  assert.equal(htmlRes.ok, false);
  assert.match(htmlRes.error, /expected JSON \{ ok: true \}/i);

  const emptyObjRes = parseHttpRunnerVerifyResponse(200, true, '{}', 10);
  assert.equal(emptyObjRes.ok, false);

  const falseRes = parseHttpRunnerVerifyResponse(200, true, '{"ok":false}', 10);
  assert.equal(falseRes.ok, false);

  const arrayRes = parseHttpRunnerVerifyResponse(200, true, '[]', 10);
  assert.equal(arrayRes.ok, false);

  const validRunnerRes = parseHttpRunnerVerifyResponse(
    200,
    true,
    JSON.stringify({ ok: true, mode: 'http', busy: 1, capacity: 4, workerUrlConfigured: true }),
    25,
  );
  assert.equal(validRunnerRes.ok, true);
  assert.deepEqual(validRunnerRes.runner, { mode: 'http', busy: 1, capacity: 4, workerUrlConfigured: true });

  const unauthRunnerRes = parseHttpRunnerVerifyResponse(401, false, '{"error":"unauthorized"}', 9);
  assert.equal(unauthRunnerRes.ok, false);
  assert.match(unauthRunnerRes.error, /RUNNER_TOKEN mismatch/);

  const redirectRunnerRes = parseHttpRunnerVerifyResponse(302, false, '', 7);
  assert.equal(redirectRunnerRes.ok, false);
  assert.equal(redirectRunnerRes.status, 302);
  assert.match(redirectRunnerRes.error, /redirect/i);
});

test('dashboard Self-Hosted mode shows concise Docker/npx commands and shares AI model config', async () => {
  const env: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.runner-ui',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-runner-ui',
    ADMIN_USERS: 'stkevintan',
    PROVIDER: JSON.stringify({ type: 'worker', model: 'anthropic:claude-sonnet-5-5' }),
  };
  const fakeHub = createFakeHub(env);
  const { cookie } = await makeOAuthSession(env);
  const dashRes = await handleAdmin(new Request('https://bot.example.com/admin', { headers: { cookie } }), env, fakeHub);
  assert.equal(dashRes.status, 200);
  const html = await dashRes.text();

  const stateMatch = html.match(/<script type="application\/json" id="initial-state">([\s\S]*?)<\/script>/);
  assert.ok(stateMatch);
  const scriptMatches = [...html.matchAll(/<script(?:\s+nonce="[^"]*")?>([\s\S]*?)<\/script>/g)];
  const inlineScript = scriptMatches[scriptMatches.length - 1]![1]!;

  type MockEl = {
    id: string;
    value: string;
    checked: boolean;
    textContent: string;
    className: string;
    placeholder: string;
    disabled: boolean;
    style: Record<string, string>;
    children: MockEl[];
    listeners: Record<string, Array<(e?: unknown) => unknown>>;
    attrs: Record<string, string>;
    classes: Set<string>;
    classList: { toggle: (c: string, f?: boolean) => void; add: (c: string) => void; remove: (c: string) => void };
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    addEventListener: (ev: string, fn: (e?: unknown) => unknown) => void;
    appendChild: (c: MockEl) => MockEl;
    removeChild: (c: MockEl) => MockEl;
    focus: () => void;
    firstChild: MockEl | null;
  };
  const elements = new Map<string, MockEl>();
  const makeEl = (id = ''): MockEl => {
    const classes = new Set<string>();
    const el: MockEl = {
      id,
      value: '',
      checked: false,
      textContent: '',
      className: '',
      placeholder: '',
      disabled: false,
      style: {},
      children: [],
      listeners: {},
      attrs: {},
      classes,
      classList: {
        toggle(c, f) { if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (f) classes.add(c); else classes.delete(c); },
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
      },
      setAttribute(k, v) { el.attrs[k] = String(v); },
      getAttribute(k) { return el.attrs[k] ?? null; },
      addEventListener(ev, fn) { (el.listeners[ev] ||= []).push(fn); },
      appendChild(c) { el.children.push(c); return c; },
      removeChild(c) { el.children = el.children.filter(x => x !== c); return c; },
      focus() {},
      get firstChild() { return el.children[0] ?? null; },
    };
    return el;
  };
  const getEl = (id: string): MockEl => {
    let el = elements.get(id);
    if (!el) { el = makeEl(id); elements.set(id, el); }
    return el;
  };
  getEl('initial-state').textContent = stateMatch![1]!;

  const modeCards = ['worker', 'container', 'self-hosted'].map(m => {
    const c = makeEl('card-' + m);
    c.setAttribute('data-mode', m);
    return c;
  });
  const shCmdTabs = ['docker', 'npx'].map(tab => {
    const b = makeEl('sh-tab-' + tab);
    b.setAttribute('data-sh-tab', tab);
    return b;
  });
  const postedPatches: Array<Record<string, unknown>> = [];
  const postedAiSecrets: Array<Record<string, unknown>> = [];
  const sandbox = {
    console, JSON, Math, Number, Boolean, String, Array, Object, Date, Error, URL, parseInt,
    fetch: async (url: string, init?: { body?: string }) => {
      if (url === '/admin/api/ai-secrets') {
        postedAiSecrets.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url === '/admin/api/settings') {
        const patch = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        postedPatches.push(patch);
        const st = sampleHubState(mergeValidatedOverrides({}, patch, env), env);
        return { ok: true, status: 200, json: async () => ({ ok: true, config: st.config, aiSecrets: st.aiSecrets }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    document: {
      getElementById: getEl,
      createElement: () => makeEl(),
      createTextNode: (t: string) => { const e = makeEl(); e.textContent = t; return e; },
      querySelector: () => makeEl(),
      querySelectorAll: (sel: string) => {
        if (sel === '#mode-choices .choice-card') return modeCards;
        if (sel === '#sh-cmd-toggle .seg-btn') return shCmdTabs;
        return [];
      },
    },
    window: { location: { href: 'https://bot.example.com/admin', origin: 'https://bot.example.com' } },
  };
  vm.runInNewContext(inlineScript, sandbox);

  // Worker mode is active by default with inline AI credentials
  assert.equal(getEl('mode-panel-worker').classes.has('hidden'), false);
  assert.equal(getEl('mode-panel-container').classes.has('hidden'), true);
  assert.equal(getEl('mode-panel-ai').classes.has('hidden'), false);
  assert.equal(getEl('mode-panel-self-hosted').classes.has('hidden'), true);
  assert.deepEqual(getEl('ai-primary-creds').children.map(c => c.getAttribute('data-ai-provider')), ['anthropic']);

  // Self-Hosted panel shows concise online pill and minimal Docker / npx command (model & key come from AI Model section)
  assert.equal(getEl('sh-connected-pill').textContent, '1 online: devbox1');
  assert.match(getEl('sh-run-cmd').textContent, /docker run[\s\S]*WORKER_URL=https:\/\/bot\.example\.com[\s\S]*RUNNER_TOKEN=/);
  assert.ok(!getEl('sh-run-cmd').textContent.includes('REVIEW_MODEL'), 'Docker command should not require REVIEW_MODEL');
  assert.ok(!getEl('sh-run-cmd').textContent.includes('ANTHROPIC_API_KEY'), 'Docker command should not require API key');
  assert.ok(html.includes('https://github.com/litecr/litecr#option-b-self-hosted-runner'));

  shCmdTabs.find(b => b.getAttribute('data-sh-tab') === 'npx')!.listeners.click![0]!();
  assert.match(getEl('sh-run-cmd').textContent, /npx @litecr\/runner[\s\S]*--worker-url=https:\/\/bot\.example\.com[\s\S]*--token=/);
  assert.ok(!getEl('sh-run-cmd').textContent.includes('--model='), 'npx command should not require --model');
  assert.ok(!getEl('sh-run-cmd').textContent.includes('--api-key='), 'npx command should not require --api-key');

  // Switching to Cloudflare Containers keeps AI model panel visible and saves container config
  modeCards.find(c => c.getAttribute('data-mode') === 'container')!.listeners.click![0]!();
  assert.equal(getEl('mode-panel-worker').classes.has('hidden'), true);
  assert.equal(getEl('mode-panel-container').classes.has('hidden'), false);
  assert.equal(getEl('mode-panel-ai').classes.has('hidden'), false);
  assert.equal(getEl('mode-panel-self-hosted').classes.has('hidden'), true);
  assert.equal(getEl('c-binding-pill').textContent, 'Requires wrangler.containers.jsonc');

  getEl('c-concurrency').value = '3';
  getEl('c-sleep').value = '180';
  getEl('c-instance').value = 'basic';
  getEl('c-concurrency').listeners.input![0]!();
  await getEl('settings-form').listeners.submit![0]!({ preventDefault() {} });
  assert.equal(postedPatches.length, 1);
  assert.deepEqual(JSON.parse(String(postedPatches[0]!.PROVIDER)), {
    type: 'container',
    maxConcurrency: 3,
    sleepAfterSec: 180,
    instance: 'basic',
  });

  // Switching to Self-Hosted keeps AI model panel visible and saves selected model into REVIEW_MODEL
  modeCards.find(c => c.getAttribute('data-mode') === 'self-hosted')!.listeners.click![0]!();
  assert.equal(getEl('mode-panel-worker').classes.has('hidden'), true);
  assert.equal(getEl('mode-panel-container').classes.has('hidden'), true);
  assert.equal(getEl('mode-panel-ai').classes.has('hidden'), false);
  assert.equal(getEl('mode-panel-self-hosted').classes.has('hidden'), false);
  assert.deepEqual(getEl('ai-primary-creds').children.map(c => c.getAttribute('data-ai-provider')), ['anthropic']);

  getEl('ai-provider').value = 'openai';
  getEl('ai-provider').listeners.change![0]!();
  getEl('sh-offline').value = '90';
  getEl('sh-offline').listeners.input![0]!();

  await getEl('settings-form').listeners.submit![0]!({ preventDefault() {} });
  assert.equal(postedAiSecrets.length, 0);
  assert.equal(postedPatches.length, 2);
  assert.deepEqual(JSON.parse(String(postedPatches[1]!.PROVIDER)), {
    type: 'self-hosted',
    offlineAfter: 90,
  });
  assert.equal(postedPatches[1]!.REVIEW_MODEL, 'openai:gpt-5');
});

test('POST /admin/api/verify-http-runner and /admin/api/settings forward httpRunnerToken and workerOrigin with auth/CSRF', async () => {
  const env: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.httptok',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-httptok',
    ADMIN_USERS: 'stkevintan',
    RUNNER_TOKEN: 'worker-runner-secret-1234',
  };
  const hubCalls: Array<{ path: string; method: string; body?: Record<string, unknown> }> = [];
  const fakeHub = {
    async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = init?.method || 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      hubCalls.push({ path: u.pathname + u.search, method, body });
      if (u.pathname === '/admin/verify-http-runner') {
        return new Response(JSON.stringify({ ok: true, latencyMs: 28, runner: { capacity: 2, busy: 0 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.pathname === '/admin/settings') {
        return new Response(JSON.stringify({ ok: true, config: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    },
  };

  const { cookie, csrf } = await makeOAuthSession(env);

  // Verify forwards url, token, and workerOrigin
  const verifyRes = await handleAdmin(new Request('https://bot.example.com/admin/api/verify-http-runner', {
    method: 'POST',
    headers: { origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://litecr-runner-abc.run.app', token: 'cloudrun-generated-secret-1234' }),
  }), env, fakeHub);
  assert.equal(verifyRes.status, 200);
  const verifyCall = hubCalls.find(c => c.path === '/admin/verify-http-runner');
  assert.deepEqual(verifyCall?.body, {
    url: 'https://litecr-runner-abc.run.app',
    token: 'cloudrun-generated-secret-1234',
    workerOrigin: 'https://bot.example.com',
  });

  // Settings strips httpRunnerToken out of patch and forwards it top-level with workerOrigin
  const saveRes = await handleAdmin(new Request('https://bot.example.com/admin/api/settings', {
    method: 'POST',
    headers: { origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
    body: JSON.stringify({
      PROVIDER: JSON.stringify({ type: 'http', url: 'https://litecr-runner-abc.run.app' }),
      httpRunnerToken: 'cloudrun-generated-secret-1234',
    }),
  }), env, fakeHub);
  assert.equal(saveRes.status, 200);
  const settingsCall = hubCalls.find(c => c.path === '/admin/settings');
  assert.ok(settingsCall?.body);
  assert.equal(settingsCall!.body!.workerOrigin, 'https://bot.example.com');
  assert.equal(settingsCall!.body!.httpRunnerToken, 'cloudrun-generated-secret-1234');
  assert.deepEqual(settingsCall!.body!.patch, {
    PROVIDER: JSON.stringify({ type: 'http', url: 'https://litecr-runner-abc.run.app' }),
  });
});

test('InWorker uses unified Hub.defaultModel (REVIEW_MODEL) when spec.model is omitted and honors explicit spec.model', () => {
  let currentDefault = 'compatible:anthropic/claude-sonnet-4';
  const stubHub = {
    defaultModel: () => currentDefault,
  } as unknown as ProviderHub;

  const dynamicWorker = new InWorker({ type: 'worker' }, stubHub, 'worker');
  assert.equal(dynamicWorker.model, 'compatible:anthropic/claude-sonnet-4');
  currentDefault = 'openai:gpt-5-mini';
  assert.equal(dynamicWorker.model, 'openai:gpt-5-mini');

  const explicitWorker = new InWorker({ type: 'worker', model: 'google:gemini-2.5-pro' }, stubHub, 'worker');
  assert.equal(explicitWorker.model, 'google:gemini-2.5-pro');
});

test('worker/src/models.ts discovers models across all providers, enforces anti-exfiltration, rejects redirects, and redacts secrets', async () => {
  assert.equal(isAiProviderId('anthropic'), true);
  assert.equal(isAiProviderId('openai'), true);
  assert.equal(isAiProviderId('google'), true);
  assert.equal(isAiProviderId('compatible'), true);
  assert.equal(isAiProviderId('unknown'), false);

  // Google payload parsing filters to generateContent models and strips models/ prefix
  const googleParsed = parseProviderModelsPayload('google', {
    models: [
      { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/text-embedding-004', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
      { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent', 'countTokens'] },
    ],
  });
  assert.deepEqual(googleParsed, {
    models: [
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    ],
    truncated: false,
  });

  // Compatible with root baseUrl retries /v1/models on 404 and sends Bearer token
  const seenUrls: Array<{ url: string; auth: string | null; redirect?: string }> = [];
  const resCompat = await fetchProviderModels({
    provider: 'compatible',
    apiKey: 'sk-compat-secret-1234',
    baseUrl: 'https://ai-gateway.vercel.sh',
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const u = String(input);
      const hdrs = new Headers(init?.headers);
      seenUrls.push({ url: u, auth: hdrs.get('authorization'), redirect: init?.redirect });
      if (u === 'https://ai-gateway.vercel.sh/models') {
        return new Response('not found', { status: 404 });
      }
      return new Response(JSON.stringify({
        data: [
          { id: 'openai/gpt-5' },
          { id: 'anthropic/claude-sonnet-4' },
          { id: 'openai/gpt-5' }, // deduplicated
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
  });
  assert.equal(resCompat.ok, true);
  assert.deepEqual(seenUrls.map(x => x.url), [
    'https://ai-gateway.vercel.sh/models',
    'https://ai-gateway.vercel.sh/v1/models',
  ]);
  assert.equal(seenUrls[0]!.auth, 'Bearer sk-compat-secret-1234');
  assert.equal(seenUrls[0]!.redirect, 'manual');
  if (resCompat.ok) {
    assert.deepEqual(resCompat.models, [
      { id: 'anthropic/claude-sonnet-4' },
      { id: 'openai/gpt-5' },
    ]);
  }

  // Google sends x-goog-api-key header (never key in query string)
  let googleReqUrl = '';
  let googleKeyHeader: string | null = null;
  const resGoogle = await fetchProviderModels({
    provider: 'google',
    apiKey: 'AIza-secret-google-key',
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      googleReqUrl = String(input);
      googleKeyHeader = new Headers(init?.headers).get('x-goog-api-key');
      return new Response(JSON.stringify({
        models: [{ name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
  });
  assert.equal(resGoogle.ok, true);
  assert.equal(googleReqUrl, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100');
  assert.equal(googleKeyHeader, 'AIza-secret-google-key');

  // Anthropic sends x-api-key + anthropic-version and normalizes /v1 suffix
  let antReqUrl = '';
  let antVersion: string | null = null;
  const resAnt = await fetchProviderModels({
    provider: 'anthropic',
    apiKey: 'sk-ant-secret-999',
    baseUrl: 'https://proxy.example.com',
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      antReqUrl = String(input);
      antVersion = new Headers(init?.headers).get('anthropic-version');
      return new Response(JSON.stringify({
        data: [{ id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
  });
  assert.equal(resAnt.ok, true);
  assert.equal(antReqUrl, 'https://proxy.example.com/v1/models?limit=100');
  assert.equal(antVersion, '2023-06-01');
  if (resAnt.ok) {
    assert.deepEqual(resAnt.models, [{ id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' }]);
  }

  // Redirects are rejected explicitly without following
  const resRedirect = await fetchProviderModels({
    provider: 'openai',
    apiKey: 'sk-openai-secret-123',
    fetchImpl: (async () => new Response('', { status: 302, headers: { location: 'https://evil.example.com' } })) as typeof fetch,
  });
  assert.equal(resRedirect.ok, false);
  if (!resRedirect.ok) {
    assert.match(resRedirect.error, /redirect \(HTTP 302\)/i);
  }

  // Error messages redact API keys
  const resErr = await fetchProviderModels({
    provider: 'openai',
    apiKey: 'sk-super-secret-leak-check',
    fetchImpl: (async () => new Response('invalid key sk-super-secret-leak-check', { status: 401 })) as typeof fetch,
  });
  assert.equal(resErr.ok, false);
  if (!resErr.ok) {
    assert.ok(!resErr.error.includes('sk-super-secret-leak-check'));
    assert.match(resErr.error, /\[REDACTED\]/);
  }

  // Anti-exfiltration: Worker env API key must NEVER be sent to a custom draft baseUrl
  assert.throws(
    () => resolveModelListCredentials({
      provider: 'openai',
      baseUrl: 'https://attacker.example.com/v1',
      env: { OPENAI_API_KEY: 'sk-env-protected' },
      effectiveModelEnv: {},
      aiSecretValues: {},
    }),
    /enter an API key/i,
  );

  // Anti-exfiltration: allowed when caller provides draft apiKey or has saved encrypted override key
  const allowedWithDraft = resolveModelListCredentials({
    provider: 'openai',
    apiKey: 'sk-user-supplied-key',
    baseUrl: 'https://custom-gateway.example.com/v1',
    env: { OPENAI_API_KEY: 'sk-env-protected' },
    effectiveModelEnv: {},
    aiSecretValues: {},
  });
  assert.equal(allowedWithDraft.apiKey, 'sk-user-supplied-key');
  assert.equal(allowedWithDraft.baseUrl, 'https://custom-gateway.example.com/v1');

  const allowedWithSavedOverride = resolveModelListCredentials({
    provider: 'openai',
    baseUrl: 'https://custom-gateway.example.com/v1',
    env: { OPENAI_API_KEY: 'sk-env-protected' },
    effectiveModelEnv: {},
    aiSecretValues: { OPENAI_API_KEY: 'sk-do-override-key' },
  });
  assert.equal(allowedWithSavedOverride.apiKey, 'sk-do-override-key');
  assert.equal(allowedWithSavedOverride.baseUrl, 'https://custom-gateway.example.com/v1');

  // Compatible requires HTTPS endpoint URL
  assert.throws(
    () => resolveModelListCredentials({
      provider: 'compatible',
      env: {},
      effectiveModelEnv: {},
      aiSecretValues: { MODEL_API_KEY: 'sk-compat' },
    }),
    /endpoint URL/i,
  );
});

test('POST /admin/api/models enforces auth/CSRF and forwards provider, apiKey, and baseUrl to Hub', async () => {
  const env: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.models',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-models',
    ADMIN_USERS: 'stkevintan',
  };
  const hubCalls: Array<{ path: string; body?: Record<string, unknown> }> = [];
  const fakeHub = {
    async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      hubCalls.push({ path: u.pathname, body });
      if (u.pathname === '/admin/models') {
        return new Response(JSON.stringify({
          ok: true,
          provider: body?.provider,
          models: [{ id: 'anthropic/claude-sonnet-4' }, { id: 'openai/gpt-5' }],
          truncated: false,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    },
  };

  // Unauthenticated request rejected
  const unauth = await handleAdmin(new Request('https://bot.example.com/admin/api/models', {
    method: 'POST',
    headers: { origin: 'https://bot.example.com', 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'compatible' }),
  }), env, fakeHub);
  assert.equal(unauth.status, 401);

  const { cookie, csrf } = await makeOAuthSession(env);

  // Bad CSRF rejected
  const badCsrf = await handleAdmin(new Request('https://bot.example.com/admin/api/models', {
    method: 'POST',
    headers: { origin: 'https://bot.example.com', cookie, 'x-csrf-token': 'wrong', 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'compatible' }),
  }), env, fakeHub);
  assert.equal(badCsrf.status, 403);

  // Authorized request forwards cleanly
  const okRes = await handleAdmin(new Request('https://bot.example.com/admin/api/models', {
    method: 'POST',
    headers: { origin: 'https://bot.example.com', cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: 'compatible',
      apiKey: 'sk-gateway-test',
      baseUrl: 'https://ai-gateway.vercel.sh/v1',
    }),
  }), env, fakeHub);
  assert.equal(okRes.status, 200);
  const data = await okRes.json() as { ok: boolean; models: Array<{ id: string }> };
  assert.equal(data.ok, true);
  assert.equal(data.models.length, 2);
  const modelsCall = hubCalls.find(c => c.path === '/admin/models');
  assert.deepEqual(modelsCall, {
    path: '/admin/models',
    body: {
      provider: 'compatible',
      apiKey: 'sk-gateway-test',
      baseUrl: 'https://ai-gateway.vercel.sh/v1',
    },
  });
});

test('dashboard Worker mode auto-fetches models from API endpoint + key into dropdown and saves into PROVIDER.model', async () => {
  const env: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.modelpick',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-modelpick',
    ADMIN_USERS: 'stkevintan',
    PROVIDER: JSON.stringify({ type: 'worker', model: 'anthropic:claude-sonnet-5-5', maxConcurrency: 2, maxDiffKB: 300 }),
  };
  const fakeHub = createFakeHub(env);
  const { cookie } = await makeOAuthSession(env);
  const res = await handleAdmin(new Request('https://bot.example.com/admin', { headers: { cookie } }), env, fakeHub);
  assert.equal(res.status, 200);
  const html = await res.text();
  const stateMatch = html.match(/<script type="application\/json" id="initial-state">([\s\S]*?)<\/script>/);
  assert.ok(stateMatch);
  const scriptMatches = [...html.matchAll(/<script(?:\s+nonce="[^"]*")?>([\s\S]*?)<\/script>/g)];
  const inlineScript = scriptMatches[scriptMatches.length - 1]![1]!;

  type MockEl = {
    id: string;
    value: string;
    checked: boolean;
    textContent: string;
    className: string;
    placeholder: string;
    disabled: boolean;
    style: Record<string, string>;
    children: MockEl[];
    listeners: Record<string, Array<(e?: unknown) => unknown>>;
    attrs: Record<string, string>;
    classes: Set<string>;
    classList: { toggle(c: string, f?: boolean): void; add(c: string): void; remove(c: string): void };
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    addEventListener(ev: string, fn: (e?: unknown) => unknown): void;
    appendChild(c: MockEl): MockEl;
    removeChild(c: MockEl): MockEl;
    focus(): void;
    firstChild: MockEl | null;
  };
  const elements = new Map<string, MockEl>();
  const makeEl = (id = ''): MockEl => {
    const classes = new Set<string>();
    const el: MockEl = {
      id,
      value: '',
      checked: false,
      textContent: '',
      className: '',
      placeholder: '',
      disabled: false,
      style: {},
      children: [],
      listeners: {},
      attrs: {},
      classes,
      classList: {
        toggle(c, f) { if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (f) classes.add(c); else classes.delete(c); },
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
      },
      setAttribute(k, v) { el.attrs[k] = String(v); },
      getAttribute(k) { return el.attrs[k] ?? null; },
      addEventListener(ev, fn) { (el.listeners[ev] ||= []).push(fn); },
      appendChild(c) { el.children.push(c); return c; },
      removeChild(c) { el.children = el.children.filter(x => x !== c); return c; },
      focus() {},
      get firstChild() { return el.children[0] ?? null; },
    };
    return el;
  };
  const getEl = (id: string): MockEl => {
    let el = elements.get(id);
    if (!el) { el = makeEl(id); elements.set(id, el); }
    return el;
  };
  getEl('initial-state').textContent = stateMatch![1]!;

  const findByAttr = (root: MockEl, attr: string): MockEl[] => {
    const out: MockEl[] = [];
    const walk = (node: MockEl) => {
      if (node.getAttribute(attr) !== null) out.push(node);
      for (const c of node.children) walk(c);
    };
    walk(root);
    return out;
  };

  const modelCalls: Array<Record<string, unknown>> = [];
  const savedAiSecrets: Array<Record<string, unknown>> = [];
  const savedSettings: Array<Record<string, unknown>> = [];
  const scheduledTimers: Array<() => void> = [];

  const sandbox = {
    console, JSON, Math, Number, Boolean, String, Array, Object, Date, Error, URL, parseInt, encodeURIComponent,
    setTimeout: (fn: () => void) => { scheduledTimers.push(fn); return scheduledTimers.length; },
    clearTimeout: () => {},
    fetch: async (url: string, init?: { body?: string }) => {
      const payload = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      if (url === '/admin/api/models') {
        modelCalls.push(payload);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            provider: payload.provider,
            models: [
              { id: 'anthropic/claude-sonnet-4' },
              { id: 'openai/gpt-5' },
              { id: 'deepseek/deepseek-r1' },
            ],
            truncated: false,
          }),
        };
      }
      if (url === '/admin/api/ai-secrets') {
        savedAiSecrets.push(payload);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url === '/admin/api/settings') {
        savedSettings.push(payload);
        const st = sampleHubState(mergeValidatedOverrides({}, payload, env), env);
        return { ok: true, status: 200, json: async () => ({ ok: true, config: st.config, aiSecrets: st.aiSecrets }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    document: {
      getElementById: getEl,
      createElement: () => makeEl(),
      createTextNode: (t: string) => { const e = makeEl(); e.textContent = t; return e; },
      querySelector: () => makeEl(),
      querySelectorAll: (sel: string) => {
        if (sel === '[data-ai-key]') return findByAttr(getEl('ai-primary-creds'), 'data-ai-key');
        if (sel === '[data-ai-url]') return findByAttr(getEl('ai-primary-creds'), 'data-ai-url');
        return [];
      },
    },
    window: { location: { href: 'https://bot.example.com/admin', origin: 'https://bot.example.com' } },
  };
  vm.runInNewContext(inlineScript, sandbox);

  // Switch to OpenAI-Compatible, enter API key + Vercel AI Gateway endpoint URL
  getEl('ai-provider').value = 'compatible';
  for (const fn of getEl('ai-provider').listeners.change || []) fn();

  const keyInput = findByAttr(getEl('ai-primary-creds'), 'data-ai-key')[0]!;
  const urlInput = findByAttr(getEl('ai-primary-creds'), 'data-ai-url')[0]!;
  keyInput.value = 'vck_test_gateway_key_1234';
  for (const fn of keyInput.listeners.input || []) fn();
  urlInput.value = 'https://ai-gateway.vercel.sh/v1';
  for (const fn of urlInput.listeners.input || []) fn();

  // Fire debounced auto-fetch timer
  assert.ok(scheduledTimers.length >= 1, 'typing key + endpoint URL schedules automatic model fetch');
  scheduledTimers[scheduledTimers.length - 1]!();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(modelCalls.length, 1);
  assert.deepEqual(modelCalls[0], {
    provider: 'compatible',
    apiKey: 'vck_test_gateway_key_1234',
    baseUrl: 'https://ai-gateway.vercel.sh/v1',
  });

  // Dropdown populated with fetched models + custom option, auto-selecting first real model
  const sel = getEl('ai-model-select');
  assert.deepEqual(
    sel.children.map(o => o.value),
    ['anthropic/claude-sonnet-4', 'openai/gpt-5', 'deepseek/deepseek-r1', '__custom__'],
  );
  assert.equal(sel.value, 'anthropic/claude-sonnet-4');
  assert.equal(getEl('ai-model-custom').classes.has('hidden'), true);

  // Cache-hit provider switch: switch away to openai and back to compatible -> auto-selects first cached model (not placeholder) without another network fetch
  getEl('ai-provider').value = 'openai';
  for (const fn of getEl('ai-provider').listeners.change || []) fn();
  getEl('ai-provider').value = 'compatible';
  for (const fn of getEl('ai-provider').listeners.change || []) fn();
  assert.equal(modelCalls.length, 1, 'cache hit avoids duplicate network fetch');
  assert.equal(getEl('ai-model-select').value, 'anthropic/claude-sonnet-4');

  // User picks a model from the dropdown and saves
  sel.value = 'openai/gpt-5';
  for (const fn of sel.listeners.change || []) fn();
  await getEl('settings-form').listeners.submit![0]!({ preventDefault() {} });

  assert.equal(savedAiSecrets.length, 1);
  assert.deepEqual(savedAiSecrets[0], {
    keys: { MODEL_API_KEY: 'vck_test_gateway_key_1234' },
    baseUrls: { MODEL_BASE_URL: 'https://ai-gateway.vercel.sh/v1' },
  });
  assert.equal(savedSettings.length, 1);
  assert.equal(savedSettings[0]!.REVIEW_MODEL, undefined);
  assert.deepEqual(
    JSON.parse(String(savedSettings[0]!.PROVIDER)),
    { type: 'worker', model: 'compatible:openai/gpt-5', maxConcurrency: 2, maxDiffKB: 300 },
  );
});

test('dashboard switching from worker to self-hosted preserves AI model config and saves REVIEW_MODEL + API key', async () => {
  const env: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.legacy',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-legacy',
    ADMIN_USERS: 'stkevintan',
    PROVIDER: JSON.stringify({ type: 'worker', model: 'openai:gpt-5', maxConcurrency: 2, maxDiffKB: 300 }),
  };
  const fakeHub = createFakeHub(env);
  const { cookie } = await makeOAuthSession(env);
  const res = await handleAdmin(new Request('https://bot.example.com/admin', { headers: { cookie } }), env, fakeHub);
  assert.equal(res.status, 200);
  const html = await res.text();
  const stateMatch = html.match(/<script type="application\/json" id="initial-state">([\s\S]*?)<\/script>/);
  assert.ok(stateMatch);
  const scriptMatches = [...html.matchAll(/<script(?:\s+nonce="[^"]*")?>([\s\S]*?)<\/script>/g)];
  const inlineScript = scriptMatches[scriptMatches.length - 1]![1]!;

  type MockEl = {
    id: string;
    value: string;
    checked: boolean;
    textContent: string;
    className: string;
    placeholder: string;
    disabled: boolean;
    style: Record<string, string>;
    children: MockEl[];
    listeners: Record<string, Array<(e?: unknown) => unknown>>;
    attrs: Record<string, string>;
    classes: Set<string>;
    classList: { toggle(c: string, f?: boolean): void; add(c: string): void; remove(c: string): void };
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    addEventListener(ev: string, fn: (e?: unknown) => unknown): void;
    appendChild(c: MockEl): MockEl;
    removeChild(c: MockEl): MockEl;
    focus(): void;
    firstChild: MockEl | null;
  };
  const elements = new Map<string, MockEl>();
  const makeEl = (id = ''): MockEl => {
    const classes = new Set<string>();
    const el: MockEl = {
      id,
      value: '',
      checked: false,
      textContent: '',
      className: '',
      placeholder: '',
      disabled: false,
      style: {},
      children: [],
      listeners: {},
      attrs: {},
      classes,
      classList: {
        toggle(c, f) { if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (f) classes.add(c); else classes.delete(c); },
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
      },
      setAttribute(k, v) { el.attrs[k] = String(v); },
      getAttribute(k) { return el.attrs[k] ?? null; },
      addEventListener(ev, fn) { (el.listeners[ev] ||= []).push(fn); },
      appendChild(c) { el.children.push(c); return c; },
      removeChild(c) { el.children = el.children.filter(x => x !== c); return c; },
      focus() {},
      get firstChild() { return el.children[0] ?? null; },
    };
    return el;
  };
  const getEl = (id: string): MockEl => {
    let el = elements.get(id);
    if (!el) { el = makeEl(id); elements.set(id, el); }
    return el;
  };
  getEl('initial-state').textContent = stateMatch![1]!;

  const findByAttr = (root: MockEl, attr: string): MockEl[] => {
    const out: MockEl[] = [];
    const walk = (node: MockEl) => {
      if (node.getAttribute(attr) !== null) out.push(node);
      for (const c of node.children) walk(c);
    };
    walk(root);
    return out;
  };

  const modeCards = ['worker', 'self-hosted'].map(m => {
    const c = makeEl(`mode-${m}`);
    c.setAttribute('data-mode', m);
    return c;
  });

  const savedSettings: Array<Record<string, unknown>> = [];
  const savedAiSecrets: Array<Record<string, unknown>> = [];
  const modelCalls: Array<Record<string, unknown>> = [];
  let clearedTimers = 0;
  let nextTimerId = 1;
  const activeTimers = new Map<number, () => void>();
  const sandbox = {
    console, JSON, Math, Number, Boolean, String, Array, Object, Date, Error, URL, parseInt, encodeURIComponent,
    setTimeout: (fn: () => void) => { const id = nextTimerId++; activeTimers.set(id, fn); return id; },
    clearTimeout: (id: number) => { if (activeTimers.delete(id)) clearedTimers++; },
    fetch: async (url: string, init?: { body?: string }) => {
      const payload = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      if (url === '/admin/api/models') {
        modelCalls.push(payload);
        return { ok: true, status: 200, json: async () => ({ ok: true, models: [{ id: 'gpt-5' }] }) };
      }
      if (url === '/admin/api/ai-secrets') {
        savedAiSecrets.push(payload);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url === '/admin/api/settings') {
        savedSettings.push(payload);
        const st = sampleHubState(mergeValidatedOverrides({}, payload, env), env);
        return { ok: true, status: 200, json: async () => ({ ok: true, config: st.config, aiSecrets: st.aiSecrets }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    document: {
      getElementById: getEl,
      createElement: () => makeEl(),
      createTextNode: (t: string) => { const e = makeEl(); e.textContent = t; return e; },
      querySelector: () => makeEl(),
      querySelectorAll: (sel: string) => {
        if (sel === '#mode-choices .choice-card') return modeCards;
        if (sel === '[data-ai-key]') return findByAttr(getEl('ai-primary-creds'), 'data-ai-key');
        if (sel === '[data-ai-url]') return findByAttr(getEl('ai-primary-creds'), 'data-ai-url');
        return [];
      },
    },
    window: { location: { href: 'https://bot.example.com/admin', origin: 'https://bot.example.com' } },
  };
  vm.runInNewContext(inlineScript, sandbox);

  // Type an API key while in worker mode, then switch to self-hosted: AI panel & key stay intact and save to REVIEW_MODEL + ai-secrets
  const keyInput = findByAttr(getEl('ai-primary-creds'), 'data-ai-key')[0]!;
  keyInput.value = 'sk-openai-draft-unsaved';
  for (const fn of keyInput.listeners.input || []) fn();
  assert.equal(activeTimers.size, 1);

  modeCards.find(c => c.getAttribute('data-mode') === 'self-hosted')!.listeners.click![0]!();
  assert.equal(getEl('mode-panel-ai').classes.has('hidden'), false);
  assert.deepEqual(getEl('ai-primary-creds').children.map(c => c.getAttribute('data-ai-provider')), ['openai']);

  // Leaving primary AI modes (to custom routing) cancels any pending model fetch timer
  getEl('btn-toggle-custom').listeners.click![0]!();
  assert.equal(clearedTimers, 1, 'entering custom routing cancels pending model fetch timer');
  assert.equal(activeTimers.size, 0);
  assert.deepEqual(getEl('ai-primary-creds').children, []);

  // Switching back to self-hosted restores AI credentials and saves PROVIDER, REVIEW_MODEL, and API key
  modeCards.find(c => c.getAttribute('data-mode') === 'self-hosted')!.listeners.click![0]!();
  await getEl('settings-form').listeners.submit![0]!({ preventDefault() {} });

  assert.equal(savedAiSecrets.length, 1);
  assert.deepEqual((savedAiSecrets[0] as { keys?: Record<string, string> }).keys, {
    OPENAI_API_KEY: 'sk-openai-draft-unsaved',
  });
  assert.equal(savedSettings.length, 1);
  assert.deepEqual(
    JSON.parse(String(savedSettings[0]!.PROVIDER)),
    { type: 'self-hosted', offlineAfter: 60 },
  );
  assert.equal(savedSettings[0]!.REVIEW_MODEL, 'openai:gpt-5');
});

test('dashboard switching from custom routing back to Worker populates model picker and preserves edited model', async () => {
  const env: WorkerEnvVars = {
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.customback',
    GITHUB_OAUTH_CLIENT_SECRET: 'gh-oauth-secret-customback',
    ADMIN_USERS: 'stkevintan',
    OPENAI_API_KEY: 'sk-openai-configured',
    PROVIDER: JSON.stringify({
      type: 'cascade',
      providers: [{ type: 'self-hosted', offlineAfter: 60 }, { type: 'worker', model: 'anthropic:claude-sonnet-5-5' }],
    }),
  };
  const fakeHub = createFakeHub(env);
  const { cookie } = await makeOAuthSession(env);
  const res = await handleAdmin(new Request('https://bot.example.com/admin', { headers: { cookie } }), env, fakeHub);
  assert.equal(res.status, 200);
  const html = await res.text();
  const stateMatch = html.match(/<script type="application\/json" id="initial-state">([\s\S]*?)<\/script>/);
  assert.ok(stateMatch);
  const scriptMatches = [...html.matchAll(/<script(?:\s+nonce="[^"]*")?>([\s\S]*?)<\/script>/g)];
  const inlineScript = scriptMatches[scriptMatches.length - 1]![1]!;

  type MockEl = {
    id: string;
    value: string;
    checked: boolean;
    textContent: string;
    className: string;
    placeholder: string;
    disabled: boolean;
    style: Record<string, string>;
    children: MockEl[];
    listeners: Record<string, Array<(e?: unknown) => unknown>>;
    attrs: Record<string, string>;
    classes: Set<string>;
    classList: { toggle(c: string, f?: boolean): void; add(c: string): void; remove(c: string): void };
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    addEventListener(ev: string, fn: (e?: unknown) => unknown): void;
    appendChild(c: MockEl): MockEl;
    removeChild(c: MockEl): MockEl;
    focus(): void;
    firstChild: MockEl | null;
  };
  const elements = new Map<string, MockEl>();
  const makeEl = (id = ''): MockEl => {
    const classes = new Set<string>();
    const el: MockEl = {
      id,
      value: '',
      checked: false,
      textContent: '',
      className: '',
      placeholder: '',
      disabled: false,
      style: {},
      children: [],
      listeners: {},
      attrs: {},
      classes,
      classList: {
        toggle(c, f) { if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (f) classes.add(c); else classes.delete(c); },
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
      },
      setAttribute(k, v) { el.attrs[k] = String(v); },
      getAttribute(k) { return el.attrs[k] ?? null; },
      addEventListener(ev, fn) { (el.listeners[ev] ||= []).push(fn); },
      appendChild(c) { el.children.push(c); return c; },
      removeChild(c) { el.children = el.children.filter(x => x !== c); return c; },
      focus() {},
      get firstChild() { return el.children[0] ?? null; },
    };
    return el;
  };
  const getEl = (id: string): MockEl => {
    let el = elements.get(id);
    if (!el) { el = makeEl(id); elements.set(id, el); }
    return el;
  };
  getEl('initial-state').textContent = stateMatch![1]!;

  const findByAttr = (root: MockEl, attr: string): MockEl[] => {
    const out: MockEl[] = [];
    const walk = (node: MockEl) => {
      if (node.getAttribute(attr) !== null) out.push(node);
      for (const c of node.children) walk(c);
    };
    walk(root);
    return out;
  };

  const modeCards = ['worker', 'self-hosted'].map(m => {
    const c = makeEl(`mode-${m}`);
    c.setAttribute('data-mode', m);
    return c;
  });

  const savedSettings: Array<Record<string, unknown>> = [];
  const modelCalls: Array<Record<string, unknown>> = [];
  const sandbox = {
    console, JSON, Math, Number, Boolean, String, Array, Object, Date, Error, URL, parseInt, encodeURIComponent,
    setTimeout: () => 1,
    clearTimeout: () => {},
    fetch: async (url: string, init?: { body?: string }) => {
      const payload = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      if (url === '/admin/api/models') {
        modelCalls.push(payload);
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, models: [{ id: 'gpt-4o' }, { id: 'gpt-5' }] }),
        };
      }
      if (url === '/admin/api/settings') {
        savedSettings.push(payload);
        const st = sampleHubState(mergeValidatedOverrides({}, payload, env), env);
        return { ok: true, status: 200, json: async () => ({ ok: true, config: st.config, aiSecrets: st.aiSecrets }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    document: {
      getElementById: getEl,
      createElement: () => makeEl(),
      createTextNode: (t: string) => { const e = makeEl(); e.textContent = t; return e; },
      querySelector: () => makeEl(),
      querySelectorAll: (sel: string) => {
        if (sel === '#mode-choices .choice-card') return modeCards;
        if (sel === '[data-ai-key]') return findByAttr(getEl('ai-primary-creds'), 'data-ai-key');
        if (sel === '[data-ai-url]') return findByAttr(getEl('ai-primary-creds'), 'data-ai-url');
        return [];
      },
    },
    window: { location: { href: 'https://bot.example.com/admin', origin: 'https://bot.example.com' } },
  };
  vm.runInNewContext(inlineScript, sandbox);

  // Initially loaded in custom mode (legacy cascade) — model picker was skipped
  assert.equal(getEl('ai-model-select').children.length, 0);

  // Switch back to standard mode -> defaults to Worker and populates model picker
  getEl('btn-toggle-custom').listeners.click![0]!();
  const sel = getEl('ai-model-select');
  assert.ok(sel.children.length >= 2, 'switching from legacy custom to Worker must populate model select');
  assert.ok(sel.children.some(o => o.value === '__custom__'));

  // Enter custom mode, edit JSON to worker with openai:gpt-5, and switch back to standard mode
  getEl('btn-toggle-custom').listeners.click![0]!();
  getEl('f-provider-raw').value = JSON.stringify({
    type: 'worker',
    model: 'openai:gpt-5',
    maxConcurrency: 3,
    maxDiffKB: 250,
  });
  getEl('btn-toggle-custom').listeners.click![0]!();
  await new Promise(r => setImmediate(r));

  assert.equal(getEl('ai-provider').value, 'openai');
  assert.equal(modelCalls.length, 1);
  assert.equal(modelCalls[0]!.provider, 'openai');
  assert.equal(getEl('ai-model-select').value, 'gpt-5');
  assert.ok(getEl('ai-model-select').children.some(o => o.value === 'gpt-4o'));
  assert.equal(
    findByAttr(getEl('ai-primary-creds'), 'data-ai-key')[0]?.getAttribute('data-ai-key'),
    'OPENAI_API_KEY',
  );

  // Save and confirm the edited model & limits are preserved
  await getEl('settings-form').listeners.submit![0]!({ preventDefault() {} });
  assert.equal(savedSettings.length, 1);
  assert.deepEqual(
    JSON.parse(String(savedSettings[0]!.PROVIDER)),
    { type: 'worker', model: 'openai:gpt-5', maxConcurrency: 3, maxDiffKB: 250 },
  );
});





