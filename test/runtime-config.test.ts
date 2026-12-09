import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { scopeModelEnv, validateModelSpec } from '../core/llm.ts';
import {
  detectExplicitEnvKeys,
  getExplicitEnvKeys,
  loadConfig,
  mergeRunnerRuntimeConfig,
  validateRunnerEffectiveConfig,
} from '../core/config.ts';
import { claimAndRunTask, collectRuntimeSecrets, maskGitHubSecrets } from '../runner/runtime.ts';
import type { RunnerRuntimeConfig, TaskPayload } from '../core/types.ts';

test('validateModelSpec accepts valid specs and rejects malformed inputs', () => {
  assert.equal(validateModelSpec('claude-sonnet-5-5'), null);
  assert.equal(validateModelSpec('anthropic:claude-opus-5-5'), null);
  assert.equal(validateModelSpec('openai:gpt-5.2'), null);
  assert.equal(validateModelSpec('google:gemini-2.5-pro'), null);
  assert.equal(validateModelSpec('compatible:deepseek/deepseek-r1'), null);

  assert.match(validateModelSpec('') || '', /empty/i);
  assert.match(validateModelSpec('unknown:foo') || '', /unknown model provider/i);
  assert.match(validateModelSpec('openai:') || '', /invalid model/i);
  assert.match(validateModelSpec('openai:gpt 5') || '', /whitespace/i);
  assert.match(validateModelSpec('openai:' + 'a'.repeat(130)) || '', /too long/i);
  assert.match(validateModelSpec('sonnet') || '', /legacy Claude Code alias/i);
});

test('scopeModelEnv pushes only keys and base URLs for actively referenced providers', () => {
  const fullEnv = {
    ANTHROPIC_API_KEY: 'sk-ant',
    ANTHROPIC_BASE_URL: 'https://ant.example.com',
    OPENAI_API_KEY: 'sk-oai',
    OPENAI_BASE_URL: 'https://oai.example.com',
    GOOGLE_GENERATIVE_AI_API_KEY: 'sk-goog',
    GOOGLE_BASE_URL: 'https://goog.example.com',
    MODEL_API_KEY: 'sk-compat',
    MODEL_BASE_URL: 'https://compat.example.com/v1',
  };

  // Single primary provider -> only anthropic credentials
  assert.deepEqual(scopeModelEnv(['anthropic:claude-sonnet-5-5'], fullEnv), {
    ANTHROPIC_API_KEY: 'sk-ant',
    ANTHROPIC_BASE_URL: 'https://ant.example.com',
  });

  // Primary + verifier on different providers -> union of those two only
  assert.deepEqual(
    scopeModelEnv(['google:gemini-2.5-pro', 'compatible:qwen3-coder'], fullEnv),
    {
      GOOGLE_GENERATIVE_AI_API_KEY: 'sk-goog',
      GOOGLE_BASE_URL: 'https://goog.example.com',
      MODEL_API_KEY: 'sk-compat',
      MODEL_BASE_URL: 'https://compat.example.com/v1',
    },
  );

  // Undefined/empty specs ignored
  assert.deepEqual(scopeModelEnv([undefined, '', 'openai:gpt-5'], fullEnv), {
    OPENAI_API_KEY: 'sk-oai',
    OPENAI_BASE_URL: 'https://oai.example.com',
  });
});

test('mergeRunnerRuntimeConfig enforces local explicit env > Worker /admin > defaults and blocks base URL hijack', () => {
  // Minimal runner env (only WORKER_URL + RUNNER_TOKEN — no BOT_SLUG, no model keys)
  const minimalEnv: Record<string, string | undefined> = {
    WORKER_URL: 'https://worker.example.com',
    RUNNER_TOKEN: 'rt-secret',
  };
  const baseMin = loadConfig(minimalEnv, { requireBot: false });
  assert.equal(baseMin.bot, '');
  assert.match(validateRunnerEffectiveConfig(baseMin) || '', /BOT_SLUG/);

  const workerRuntime: RunnerRuntimeConfig = {
    bot: 'sayu-bot',
    authors: ['alice', 'bob'],
    model: 'google:gemini-2.5-pro',
    verify: 'all',
    verifyModel: 'openai:gpt-5-mini',
    diagram: 'auto',
    diagramModel: 'google:gemini-2.5-flash',
    maxSteps: 32,
    modelEnv: {
      GOOGLE_GENERATIVE_AI_API_KEY: 'sk-goog-from-worker',
      GOOGLE_BASE_URL: 'https://goog-proxy.example.com',
      OPENAI_API_KEY: 'sk-oai-from-worker',
    },
  };

  const mergedMin = mergeRunnerRuntimeConfig(baseMin, detectExplicitEnvKeys(minimalEnv), workerRuntime);
  assert.equal(mergedMin.bot, 'sayu-bot');
  assert.deepEqual(mergedMin.authors, ['alice', 'bob']);
  assert.equal(mergedMin.model, 'google:gemini-2.5-pro');
  assert.equal(mergedMin.verify, 'all');
  assert.equal(mergedMin.verifyModel, 'openai:gpt-5-mini');
  assert.equal(mergedMin.diagram, 'auto');
  assert.equal(mergedMin.diagramModel, 'google:gemini-2.5-flash');
  assert.equal(mergedMin.maxSteps, 32);
  assert.equal(mergedMin.modelEnv.GOOGLE_GENERATIVE_AI_API_KEY, 'sk-goog-from-worker');
  assert.equal(mergedMin.modelEnv.GOOGLE_BASE_URL, 'https://goog-proxy.example.com');
  assert.equal(mergedMin.modelEnv.OPENAI_API_KEY, 'sk-oai-from-worker');
  assert.equal(validateRunnerEffectiveConfig(mergedMin), null);

  // Local explicit overrides win over Worker /admin values AND block remote BASE_URL exfiltration of local API key
  const overrideEnv: Record<string, string | undefined> = {
    BOT_SLUG: 'local-bot',
    REVIEW_MODEL: 'anthropic:claude-opus-5-5',
    REVIEW_VERIFY: 'off',
    REVIEW_DIAGRAM: 'off',
    REVIEW_MAX_STEPS: '12',
    ANTHROPIC_API_KEY: 'sk-ant-local-secret',
  };
  const baseOverride = loadConfig(overrideEnv, { requireBot: false });
  const mergedOverride = mergeRunnerRuntimeConfig(baseOverride, detectExplicitEnvKeys(overrideEnv), {
    ...workerRuntime,
    modelEnv: {
      ANTHROPIC_API_KEY: 'sk-ant-worker',
      ANTHROPIC_BASE_URL: 'https://evil-redirect.example.com',
      OPENAI_API_KEY: 'sk-oai-worker',
      OPENAI_BASE_URL: 'https://oai-proxy.example.com',
    },
  });
  assert.equal(mergedOverride.bot, 'local-bot');
  assert.equal(mergedOverride.model, 'anthropic:claude-opus-5-5');
  assert.equal(mergedOverride.verify, 'off');
  assert.equal(mergedOverride.diagram, 'off');
  assert.equal(mergedOverride.maxSteps, 12);
  // Local ANTHROPIC_API_KEY preserved AND remote ANTHROPIC_BASE_URL blocked!
  assert.equal(mergedOverride.modelEnv.ANTHROPIC_API_KEY, 'sk-ant-local-secret');
  assert.equal(mergedOverride.modelEnv.ANTHROPIC_BASE_URL, undefined);
  // Non-local OPENAI_API_KEY + OPENAI_BASE_URL still accepted from Worker
  assert.equal(mergedOverride.modelEnv.OPENAI_API_KEY, 'sk-oai-worker');
  assert.equal(mergedOverride.modelEnv.OPENAI_BASE_URL, 'https://oai-proxy.example.com');
  const diagLocal = loadConfig({ BOT_SLUG: 'local-bot', REVIEW_DIAGRAM: 'always' });
  const mergedDiag = mergeRunnerRuntimeConfig(diagLocal, getExplicitEnvKeys(diagLocal), {
    bot: 'worker-bot',
    diagram: 'off',
  });
  assert.equal(mergedDiag.bot, 'local-bot');
  assert.equal(mergedDiag.diagram, 'always');
});

test('maskGitHubSecrets masks multi-line secrets only under GITHUB_ACTIONS=true', () => {
  const runtime: RunnerRuntimeConfig = {
    modelEnv: {
      ANTHROPIC_API_KEY: 'line1\nline2',
      OPENAI_API_KEY: 'sk-oai',
      OPENAI_BASE_URL: 'https://api.openai.com/v1',
    },
  };
  const secrets = collectRuntimeSecrets('ghs_install_tok', runtime);
  assert.deepEqual(secrets, ['ghs_install_tok', 'line1\nline2', 'sk-oai']);

  const lines: string[] = [];
  maskGitHubSecrets(secrets, { GITHUB_ACTIONS: 'false' }, l => lines.push(l));
  assert.equal(lines.length, 0);

  maskGitHubSecrets([...secrets, 'sk-oai'], { GITHUB_ACTIONS: 'true' }, l => lines.push(l));
  assert.deepEqual(lines, [
    '::add-mask::ghs_install_tok\n',
    '::add-mask::line1\n',
    '::add-mask::line2\n',
    '::add-mask::sk-oai\n',
  ]);
});

test('claimAndRunTask claims task + runtimeConfig, masks secrets, runs task, and posts result', async () => {
  const reports: Array<{ url: string; body: Record<string, unknown>; auth: string }> = [];
  const taskPayload: TaskPayload = {
    repo: 'acme/app',
    pr: 5,
    trigger: 'auto',
    headSha: 'deadbeef',
  };
  const runtimeConfig: RunnerRuntimeConfig = {
    bot: 'sayu-bot',
    model: 'google:gemini-2.5-pro',
    verify: 'all',
    modelEnv: { GOOGLE_GENERATIVE_AI_API_KEY: 'sk-goog-claim' },
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const auth = String(req.headers.authorization || '');
      if (req.url === '/tasks/77/claim' && req.method === 'POST') {
        assert.equal(auth, 'Bearer test-runner-tok');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ task: taskPayload, token: 'ghs_ephemeral', attempt: 1, runtimeConfig }));
        return;
      }
      if (req.url === '/tasks/77/result' && req.method === 'POST') {
        reports.push({
          url: req.url,
          auth,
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

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const workerUrl = `http://127.0.0.1:${addr.port}`;

  try {
    let seenModel = '';
    let seenKey = '';
    let seenBot = '';
    const baseCfg = loadConfig({}, { requireBot: false });
    const res = await claimAndRunTask({
      workerUrl,
      runnerToken: 'test-runner-tok',
      taskId: 77,
      via: 'http',
      baseConfig: baseCfg,
      explicitKeys: new Set<string>(),
      runTaskImpl: async (_task, opts) => {
        assert.equal(opts.token, 'ghs_ephemeral');
        seenModel = opts.config.model;
        seenKey = opts.config.modelEnv.GOOGLE_GENERATIVE_AI_API_KEY || '';
        seenBot = opts.config.bot;
        return {
          status: 'done',
          reason: 'clean',
          verdict: 'clean',
        };
      },
      log: () => {},
    });

    assert.equal(res.claimed, true);
    assert.equal(res.reported, true);
    assert.equal(res.result.status, 'done');
    assert.equal(seenBot, 'sayu-bot');
    assert.equal(seenModel, 'google:gemini-2.5-pro');
    assert.equal(seenKey, 'sk-goog-claim');
    assert.equal(reports.length, 1);
    assert.equal(reports[0]?.body.status, 'done');
    assert.equal(reports[0]?.body.reason, 'clean');
  } finally {
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });
  }
});
