import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAppManifest,
  escapeHtml,
  handleSetup,
  isSetupEnabled,
  validateAppName,
  validateOrg,
} from '../worker/src/setup.ts';

test('isSetupEnabled disables /setup once secrets are configured or explicitly turned off', () => {
  assert.equal(isSetupEnabled({}), true);
  assert.equal(isSetupEnabled({ BOT_SLUG: 'my-bot', GITHUB_APP_ID: '123456' }), true);
  assert.equal(isSetupEnabled({ GITHUB_APP_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----' }), false);
  assert.equal(isSetupEnabled({ GITHUB_WEBHOOK_SECRET: 'secret' }), false);
  assert.equal(isSetupEnabled({ SETUP_ENABLED: 'off' }), false);
  assert.equal(isSetupEnabled({ SETUP_ENABLED: 'OFF' }), false);
  assert.equal(isSetupEnabled({ GITHUB_APP_PRIVATE_KEY: '   ', GITHUB_WEBHOOK_SECRET: '' }), true);
});

test('buildAppManifest includes minimal permissions, events, and optional actions write', () => {
  const m = buildAppManifest({
    name: 'my-litecr',
    origin: 'https://bot.example.com/',
    includeActions: true,
    isPublic: false,
  });
  assert.equal(m.name, 'my-litecr');
  assert.equal(m.hook_attributes.url, 'https://bot.example.com/webhook');
  assert.equal(m.hook_attributes.active, true);
  assert.equal(m.redirect_url, 'https://bot.example.com/setup/callback');
  assert.deepEqual(m.callback_urls, ['https://bot.example.com/admin/oauth/callback']);
  assert.equal(m.public, false);
  assert.deepEqual(m.default_permissions, {
    pull_requests: 'write',
    issues: 'write',
    contents: 'write',
    checks: 'write',
    metadata: 'read',
    actions: 'write',
  });
  assert.deepEqual(m.default_events, [
    'pull_request',
    'issue_comment',
    'pull_request_review_comment',
    'check_run',
  ]);

  const withoutActions = buildAppManifest({
    name: 'worker-only',
    origin: 'https://bot.example.com',
    includeActions: false,
    isPublic: true,
  });
  assert.equal(withoutActions.default_permissions.actions, undefined);
  assert.equal(withoutActions.public, true);
});

test('validateAppName and validateOrg enforce GitHub constraints', () => {
  assert.equal(validateAppName('  litecr-bot  '), 'litecr-bot');
  assert.equal(validateAppName(''), null);
  assert.equal(validateAppName('a'.repeat(35)), null);
  assert.equal(validateAppName('bad\nname'), null);

  assert.equal(validateOrg(''), '');
  assert.equal(validateOrg('  '), '');
  assert.equal(validateOrg('litecr'), 'litecr');
  assert.equal(validateOrg('a'), 'a');
  assert.equal(validateOrg('my-org-123'), 'my-org-123');
  assert.equal(validateOrg('-bad'), null);
  assert.equal(validateOrg('bad-'), null);
  assert.equal(validateOrg('../evil'), null);
  assert.equal(validateOrg('org/sub'), null);
});

test('GET /setup returns form with security headers and 404 when disabled', async () => {
  const disabled = await handleSetup(
    new Request('https://bot.example.com/setup'),
    { GITHUB_WEBHOOK_SECRET: 'configured' },
  );
  assert.equal(disabled.status, 404);

  const res = await handleSetup(new Request('https://bot.example.com/setup'), {});
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('referrer-policy'), 'same-origin');
  const html = await res.text();
  assert.match(html, /https:\/\/bot\.example\.com\/webhook/);
  assert.match(html, /form method="POST" action="\/setup"/);
});

test('POST /setup sets state cookie, validates origin & org, and returns auto-submit manifest form', async () => {
  const form = new URLSearchParams({ name: 'my-litecr', org: 'acme-dev', actions: '1' });
  const crossOrigin = await handleSetup(
    new Request('https://bot.example.com/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' },
      body: form,
    }),
    {},
  );
  assert.equal(crossOrigin.status, 403);

  const badOrg = await handleSetup(
    new Request('https://bot.example.com/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://bot.example.com' },
      body: new URLSearchParams({ name: 'my-litecr', org: '../evil' }),
    }),
    {},
  );
  assert.equal(badOrg.status, 400);

  const ok = await handleSetup(
    new Request('https://bot.example.com/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://bot.example.com' },
      body: form,
    }),
    {},
  );
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get('set-cookie') || '';
  const mCookie = cookie.match(/litecr_setup_state=([0-9a-f]{32})/);
  assert.ok(mCookie, 'sets 32-hex state cookie');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);

  const html = await ok.text();
  assert.ok(html.includes(`https://github.com/organizations/acme-dev/settings/apps/new?state=${mCookie[1]}`));
  assert.ok(html.includes(escapeHtml('"redirect_url":"https://bot.example.com/setup/callback"')));
  assert.match(ok.headers.get('content-security-policy') || '', /form-action https:\/\/github\.com/);
});

test('GET /setup/callback verifies state & code, converts manifest, escapes output, and clears cookie', async () => {
  const badState = await handleSetup(
    new Request('https://bot.example.com/setup/callback?code=abc123&state=wrong', {
      headers: { cookie: 'litecr_setup_state=00112233445566778899aabbccddeeff' },
    }),
    {},
  );
  assert.equal(badState.status, 400);
  assert.equal(badState.headers.get('set-cookie'), null, 'does not clear legitimate cookie on state mismatch');

  const badCode = await handleSetup(
    new Request('https://bot.example.com/setup/callback?code=../bad&state=00112233445566778899aabbccddeeff', {
      headers: { cookie: 'litecr_setup_state=00112233445566778899aabbccddeeff' },
    }),
    {},
  );
  assert.equal(badCode.status, 400);
  assert.match(badCode.headers.get('set-cookie') || '', /Max-Age=0/);

  let calledUrl = '';
  let calledMethod = '';
  const fakeFetch: typeof fetch = async (input, init) => {
    calledUrl = String(input);
    calledMethod = init?.method || 'GET';
    return new Response(JSON.stringify({
      id: 987654,
      slug: 'my-litecr-bot',
      name: 'My <LiteCR>',
      html_url: 'https://github.com/apps/my-litecr-bot',
      webhook_secret: 'whsec_<test>&123',
      pem: '-----BEGIN RSA PRIVATE KEY-----\nMIIE<fake>\n-----END RSA PRIVATE KEY-----\n',
      client_id: 'Iv1.testclient99',
      client_secret: 'csec_<oauth>&456',
      owner: { login: 'StKevinTan', type: 'User' },
    }), { status: 201, headers: { 'content-type': 'application/json' } });
  };

  const ok = await handleSetup(
    new Request('https://bot.example.com/setup/callback?code=gh_code_42&state=00112233445566778899aabbccddeeff', {
      headers: { cookie: 'other=1; litecr_setup_state=00112233445566778899aabbccddeeff' },
    }),
    { GITHUB_API: 'https://api.github.test/' },
    fakeFetch,
  );
  assert.equal(ok.status, 200);
  assert.equal(calledUrl, 'https://api.github.test/app-manifests/gh_code_42/conversions');
  assert.equal(calledMethod, 'POST');
  assert.match(ok.headers.get('set-cookie') || '', /Max-Age=0/);
  assert.equal(ok.headers.get('cache-control'), 'no-store');

  const html = await ok.text();
  assert.ok(html.includes('https://github.com/apps/my-litecr-bot/installations/new'));
  assert.ok(html.includes('987654'));
  assert.ok(html.includes('whsec_&lt;test&gt;&amp;123'));
  assert.ok(html.includes('MIIE&lt;fake&gt;'));
  assert.ok(!html.includes('whsec_<test>'));
  assert.ok(html.includes('Iv1.testclient99'));
  assert.ok(html.includes('stkevintan'));
  assert.ok(html.includes('csec_&lt;oauth&gt;&amp;456'));
  assert.ok(!html.includes('csec_<oauth>'));
});

test('GET /setup/callback handles upstream GitHub errors cleanly', async () => {
  const errFetch: typeof fetch = async () => new Response('{"message":"Not Found"}', { status: 404 });
  const res = await handleSetup(
    new Request('https://bot.example.com/setup/callback?code=expired_code&state=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', {
      headers: { cookie: 'litecr_setup_state=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    }),
    {},
    errFetch,
  );
  assert.equal(res.status, 502);
  const html = await res.text();
  assert.match(html, /GitHub returned 404/);
});
