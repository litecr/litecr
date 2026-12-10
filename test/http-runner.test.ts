import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHttpRunnerServer, validateDynamicWorkerUrl } from '../runner/http.ts';
import { loadConfig } from '../core/config.ts';
import {
  createTaskCallbackToken,
  parseHttpRunnerEndpointInput,
  verifyTaskCallbackToken,
} from '../worker/src/util.ts';
import { decryptSecret, encryptSecret } from '../worker/src/secrets.ts';

test('HTTP runner server handles healthz, verify auth, NDJSON streaming, duplicate 409, and capacity 503', async () => {
  const reports: Array<{ id: number; body: Record<string, unknown> }> = [];
  const workerServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const mClaim = req.url?.match(/^\/tasks\/(\d+)\/claim$/);
      if (mClaim && req.method === 'POST') {
        const id = Number(mClaim[1]);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          task: { repo: 'acme/app', pr: id, trigger: 'auto', headSha: 'abc123' },
          token: 'ghs_tok',
          attempt: 1,
          runtimeConfig: {
            bot: 'sayu-bot',
            model: 'google:gemini-2.5-pro',
            modelEnv: { GOOGLE_GENERATIVE_AI_API_KEY: 'sk-goog' },
          },
        }));
        return;
      }
      const mResult = req.url?.match(/^\/tasks\/(\d+)\/result$/);
      if (mResult && req.method === 'POST') {
        reports.push({
          id: Number(mResult[1]),
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>(resolve => workerServer.listen(0, '127.0.0.1', resolve));
  const workerPort = (workerServer.address() as { port: number }).port;
  const workerUrl = `http://127.0.0.1:${workerPort}`;

  let releaseFirst!: () => void;
  let notifyStarted!: () => void;
  const startedPromise = new Promise<void>(resolve => { notifyStarted = resolve; });
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

  const srv = createHttpRunnerServer({
    workerUrl,
    runnerToken: 'super-secret-runner-token',
    config: loadConfig({}, { requireBot: false }),
    explicitKeys: new Set<string>(),
    capacity: 1,
    heartbeatIntervalMs: 100,
    log: () => {},
    runTaskImpl: async (task) => {
      if (task.id === 101) {
        notifyStarted();
        await firstGate;
        return { status: 'done', reason: 'reviewed-101', verdict: 'clean' };
      }
      if (task.id === 102) {
        throw new Error('boom-102');
      }
      return { status: 'skipped', reason: 'noop' };
    },
  });
  const addr = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Public healthz
    const hz = await fetch(`${base}/healthz`);
    assert.equal(hz.status, 200);
    const hzJson = await hz.json() as { ok: boolean; mode: string };
    assert.equal(hzJson.ok, true);
    assert.equal(hzJson.mode, 'http');

    // 2. /verify rejects missing/wrong token and accepts valid Bearer token
    const badVerify = await fetch(`${base}/verify`, { method: 'POST' });
    assert.equal(badVerify.status, 401);
    const wrongVerify = await fetch(`${base}/verify`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrongVerify.status, 401);
    const okVerify = await fetch(`${base}/verify`, {
      method: 'POST',
      headers: { authorization: 'Bearer super-secret-runner-token' },
    });
    assert.equal(okVerify.status, 200);
    const okVerifyJson = await okVerify.json() as { ok: boolean; capacity: number; busy: number };
    assert.equal(okVerifyJson.ok, true);
    assert.equal(okVerifyJson.capacity, 1);

    // 3. /run validates auth and payload
    const unauthRun = await fetch(`${base}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 101 }),
    });
    assert.equal(unauthRun.status, 401);

    const badPayload = await fetch(`${base}/run`, {
      method: 'POST',
      headers: { authorization: 'Bearer super-secret-runner-token', 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: -1 }),
    });
    assert.equal(badPayload.status, 400);

    // 4. Start task 101 -> streams accepted + heartbeats + done
    const run1Promise = fetch(`${base}/run`, {
      method: 'POST',
      headers: { authorization: 'Bearer super-secret-runner-token', 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 101 }),
    });
    await startedPromise;

    // 5. While task 101 is running: duplicate taskId -> 409; different taskId at capacity -> 503
    const dup = await fetch(`${base}/run`, {
      method: 'POST',
      headers: { authorization: 'Bearer super-secret-runner-token', 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 101 }),
    });
    assert.equal(dup.status, 409);

    const busy = await fetch(`${base}/run`, {
      method: 'POST',
      headers: { authorization: 'Bearer super-secret-runner-token', 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 202 }),
    });
    assert.equal(busy.status, 503);

    // Allow at least one heartbeat before releasing task 101
    await new Promise(r => setTimeout(r, 150));
    releaseFirst();

    const run1 = await run1Promise;
    assert.equal(run1.status, 200);
    assert.match(run1.headers.get('content-type') || '', /application\/x-ndjson/);
    const lines1 = (await run1.text()).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
    assert.equal(lines1[0]?.type, 'accepted');
    assert.ok(lines1.some(e => e.type === 'heartbeat'), 'stream includes heartbeat event');
    assert.equal(lines1.at(-1)?.type, 'done');
    assert.equal(lines1.at(-1)?.status, 'done');

    // 6. Task 102 throws -> reports failed result and emits done(status=failed), freeing capacity
    const run2 = await fetch(`${base}/run`, {
      method: 'POST',
      headers: { authorization: 'Bearer super-secret-runner-token', 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 102 }),
    });
    assert.equal(run2.status, 200);
    const lines2 = (await run2.text()).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
    assert.equal(lines2[0]?.type, 'accepted');
    assert.equal(lines2.at(-1)?.type, 'done');
    assert.equal(lines2.at(-1)?.status, 'failed');
    assert.equal(reports.find(r => r.id === 102)?.body.status, 'failed');
    assert.match(String(reports.find(r => r.id === 102)?.body.reason || ''), /boom-102/);

    // Capacity is back to 0 busy
    const verifyAfter = await fetch(`${base}/verify`, {
      method: 'POST',
      headers: { authorization: 'Bearer super-secret-runner-token' },
    });
    const verifyAfterJson = await verifyAfter.json() as { busy: number };
    assert.equal(verifyAfterJson.busy, 0);
  } finally {
    releaseFirst();
    await srv.stop();
    await new Promise<void>(resolve => {
      workerServer.close(() => resolve());
      workerServer.closeIdleConnections?.();
    });
  }
});

test('app.json and deploy/cloudrun/app.json strictly conform to GoogleCloudPlatform/cloud-run-button schema', () => {
  // Mirrors cmd/cloudshell_open/appfile.go (DisallowUnknownFields) so 1-click Cloud Run deploy never fails to parse.
  const repoRoot = path.join(import.meta.dirname, '..');
  const allowedTop = new Set([
    'name', 'env', 'options', 'build', 'hooks',
    'description', 'keywords', 'logo', 'repository', 'website', 'stack', 'formation',
  ]);
  const allowedOptions = new Set([
    'allow-unauthenticated', 'memory', 'cpu', 'port', 'http2', 'concurrency', 'max-instances',
  ]);
  const allowedEnvKeys = new Set(['description', 'value', 'required', 'generator', 'order']);
  const allowedHooks = new Set(['precreate', 'postcreate', 'prebuild', 'postbuild']);

  for (const relPath of ['app.json', path.join('deploy', 'cloudrun', 'app.json')]) {
    const absPath = path.join(repoRoot, relPath);
    const appDir = path.dirname(absPath);
    const app = JSON.parse(fs.readFileSync(absPath, 'utf8')) as Record<string, unknown>;

    for (const k of Object.keys(app)) {
      assert.ok(allowedTop.has(k), `unexpected top-level ${relPath} key: ${k}`);
    }

    const opts = (app.options || {}) as Record<string, unknown>;
    for (const k of Object.keys(opts)) {
      assert.ok(allowedOptions.has(k), `unexpected ${relPath} options key: ${k}`);
    }
    assert.equal(typeof opts['allow-unauthenticated'], 'boolean');
    assert.equal(typeof opts.memory, 'string');
    assert.equal(typeof opts.cpu, 'string');
    assert.equal(typeof opts.concurrency, 'number');
    assert.equal(typeof opts['max-instances'], 'number');

    const env = (app.env || {}) as Record<string, Record<string, unknown>>;
    for (const [name, def] of Object.entries(env)) {
      for (const k of Object.keys(def)) {
        assert.ok(allowedEnvKeys.has(k), `unexpected ${relPath} env.${name} key: ${k}`);
      }
      assert.ok(!(def.generator === 'secret' && typeof def.value === 'string' && def.value !== ''));
    }

    const hooks = (app.hooks || {}) as Record<string, Record<string, unknown>>;
    for (const [hookName, def] of Object.entries(hooks)) {
      assert.ok(allowedHooks.has(hookName), `unexpected ${relPath} hooks key: ${hookName}`);
      for (const k of Object.keys(def)) {
        assert.equal(k, 'commands', `unexpected ${relPath} hooks.${hookName} key: ${k}`);
      }
      assert.ok(Array.isArray(def.commands));
      for (const cmd of def.commands as string[]) {
        const m = /^bash\s+(.+)$/.exec(cmd);
        assert.ok(m, `expected bash script command in ${relPath} hooks.${hookName}: ${cmd}`);
        assert.ok(fs.existsSync(path.resolve(appDir, m[1]!)), `missing hook script referenced by ${relPath}: ${m[1]}`);
      }
    }

    // Zero-prompt guarantee: RUNNER_TOKEN uses generator="secret" and no other required prompt exists.
    assert.equal(env.RUNNER_TOKEN?.generator, 'secret');
    assert.deepEqual(Object.keys(env), ['RUNNER_TOKEN']);
  }

  // deploy/cloudrun/Dockerfile must pull the prebuilt image directly for fast Cloud Run button deploys.
  const cloudrunDockerfile = fs.readFileSync(
    path.join(repoRoot, 'deploy', 'cloudrun', 'Dockerfile'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  assert.match(cloudrunDockerfile, /^FROM ghcr\.io\/litecr\/litecr:latest$/m);
});

test('task callback HMAC tokens validate taskId, expiration, and secret binding', async () => {
  const nowSec = 1_700_000_000;
  const tok = await createTaskCallbackToken('master-secret-123456', 42, 600, nowSec);
  assert.equal(await verifyTaskCallbackToken(tok, 'master-secret-123456', 42, nowSec + 10), true);
  assert.equal(await verifyTaskCallbackToken(tok, 'master-secret-123456', 43, nowSec + 10), false);
  assert.equal(await verifyTaskCallbackToken(tok, 'other-secret-123456', 42, nowSec + 10), false);
  assert.equal(await verifyTaskCallbackToken(tok, 'master-secret-123456', 42, nowSec + 601), false);
  assert.equal(await verifyTaskCallbackToken(`${tok}a`, 'master-secret-123456', 42, nowSec + 10), false);
});

test('parseHttpRunnerEndpointInput parses plain HTTPS URLs and URL#token fallback format', () => {
  const plain = parseHttpRunnerEndpointInput('https://litecr-runner-abc.run.app/');
  assert.deepEqual(plain, { url: 'https://litecr-runner-abc.run.app' });

  const withTok = parseHttpRunnerEndpointInput('https://litecr-runner-abc.run.app/#my-secret-token-12345678');
  assert.deepEqual(withTok, {
    url: 'https://litecr-runner-abc.run.app',
    token: 'my-secret-token-12345678',
  });

  assert.throws(() => parseHttpRunnerEndpointInput('http://litecr-runner-abc.run.app'));
  assert.throws(() => parseHttpRunnerEndpointInput('https://127.0.0.1/#secret-token-12345678'));
  assert.throws(() => parseHttpRunnerEndpointInput('https://litecr-runner-abc.run.app/#short'));
});

test('encryptSecret and decryptSecret round-trip HTTP runner token with HKDF-AES-GCM', async () => {
  const env = { GITHUB_APP_PRIVATE_KEY: 'test-root-secret-material' };
  const envelope = await encryptSecret(env, 'HTTP_RUNNER_TOKEN', 'runner-secret-xyz');
  assert.equal(envelope.v, 1);
  assert.notEqual(envelope.ct, 'runner-secret-xyz');
  const plain = await decryptSecret(env, 'HTTP_RUNNER_TOKEN', envelope);
  assert.equal(plain, 'runner-secret-xyz');
  assert.equal(await decryptSecret(env, 'OTHER_KEY', envelope), null);
});

test('HTTP runner without static WORKER_URL accepts dynamic workerUrl + callbackToken and enforces SSRF checks', async () => {
  // SSRF validation on validateDynamicWorkerUrl
  assert.equal(validateDynamicWorkerUrl('https://litecr.divcat.net/'), 'https://litecr.divcat.net');
  assert.throws(() => validateDynamicWorkerUrl('http://litecr.divcat.net'));
  assert.throws(() => validateDynamicWorkerUrl('https://127.0.0.1:8787'));
  assert.throws(() => validateDynamicWorkerUrl('https://169.254.169.254'));
  assert.throws(() => validateDynamicWorkerUrl('https://10.0.0.1'));
  assert.throws(() => validateDynamicWorkerUrl('https://localhost'));

  const seenAuthHeaders: Array<{ path: string; auth: string }> = [];
  const workerServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      seenAuthHeaders.push({ path: req.url || '', auth: String(req.headers.authorization || '') });
      if (req.url === '/tasks/501/claim') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          task: { repo: 'acme/app', pr: 7, trigger: 'auto', headSha: 'deadbeef' },
          token: 'ghs_tok',
          attempt: 1,
          runtimeConfig: {
            bot: 'sayu-bot',
            model: 'google:gemini-2.5-pro',
            modelEnv: { GOOGLE_GENERATIVE_AI_API_KEY: 'sk-goog' },
          },
        }));
        return;
      }
      if (req.url === '/tasks/501/result') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>(resolve => workerServer.listen(0, '127.0.0.1', resolve));
  const workerPort = (workerServer.address() as { port: number }).port;
  const workerUrl = `http://127.0.0.1:${workerPort}`;

  const srv = createHttpRunnerServer({
    runnerToken: 'cloud-run-generated-token-1234',
    allowInsecureWorkerUrl: true,
    config: loadConfig({}, { requireBot: false }),
    explicitKeys: new Set<string>(),
    capacity: 2,
    log: () => {},
    runTaskImpl: async () => ({ status: 'done', reason: 'ok', verdict: 'clean' }),
  });
  const addr = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const ver = await fetch(`${base}/verify`, {
      method: 'POST',
      headers: { authorization: 'Bearer cloud-run-generated-token-1234' },
    });
    assert.equal(ver.status, 200);
    const verJson = await ver.json() as { ok: boolean; dynamicWorkerUrl: boolean };
    assert.equal(verJson.ok, true);
    assert.equal(verJson.dynamicWorkerUrl, true);

    // Missing workerUrl when static WORKER_URL is unset -> 400
    const missingUrl = await fetch(`${base}/run`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer cloud-run-generated-token-1234',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ taskId: 501 }),
    });
    assert.equal(missingUrl.status, 400);

    // Valid dynamic workerUrl + task-scoped callbackToken -> runner authenticates back with callbackToken
    const runRes = await fetch(`${base}/run`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer cloud-run-generated-token-1234',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        taskId: 501,
        workerUrl,
        callbackToken: 't1.501.9999999999.deadbeef',
      }),
    });
    assert.equal(runRes.status, 200);
    const lines = (await runRes.text()).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
    assert.equal(lines.at(-1)?.type, 'done');
    assert.equal(lines.at(-1)?.status, 'done');
    assert.deepEqual(seenAuthHeaders, [
      { path: '/tasks/501/claim', auth: 'Bearer t1.501.9999999999.deadbeef' },
      { path: '/tasks/501/result', auth: 'Bearer t1.501.9999999999.deadbeef' },
    ]);
  } finally {
    await srv.stop();
    await new Promise<void>(resolve => {
      workerServer.close(() => resolve());
      workerServer.closeIdleConnections?.();
    });
  }
});

test('Worker HTTP runner fetch calls use redirect: manual instead of redirect: error for Cloudflare Workers compatibility', () => {
  const hubSource = fs.readFileSync(new URL('../worker/src/hub.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(
    hubSource,
    /redirect\s*:\s*['"]error['"]/,
    'Cloudflare Workers rejects fetch redirect: "error" without fetch_redirect_error compatibility flag',
  );
  assert.match(hubSource, /\/verify[\s\S]{0,250}redirect\s*:\s*['"]manual['"]/);
  assert.match(hubSource, /\/run[\s\S]{0,250}redirect\s*:\s*['"]manual['"]/);
});

