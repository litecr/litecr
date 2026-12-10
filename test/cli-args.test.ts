import assert from 'node:assert/strict';
import test from 'node:test';
import { extractModelEnv } from '../core/llm.ts';
import { parseCliArgs } from '../runner/cli-args.ts';

test('parseCliArgs parses --flag=value and --flag value for npx runner invocation', () => {
  const res = parseCliArgs([
    '--worker-url=https://litecr.example.com',
    '--token=tok-123',
    '--model=openai:gpt-5',
    '--api-key',
    'sk-openai-abc',
    '--base-url=https://proxy.example.com/v1',
    '--name=my-box',
    '--capacity=3',
  ], {});
  assert.equal(res.cmd, 'runner');
  assert.equal(res.env.WORKER_URL, 'https://litecr.example.com');
  assert.equal(res.env.RUNNER_TOKEN, 'tok-123');
  assert.equal(res.env.REVIEW_MODEL, 'openai:gpt-5');
  assert.equal(res.env.OPENAI_API_KEY, 'sk-openai-abc');
  assert.equal(res.env.OPENAI_BASE_URL, 'https://proxy.example.com/v1');
  assert.equal(res.env.RUNNER_NAME, 'my-box');
  assert.equal(res.env.RUNNER_CAPACITY, '3');
});

test('parseCliArgs defaults to serve when --port is given and maps provider keys cleanly', () => {
  const res = parseCliArgs(['--port=8080', '--token=t', '--api-key=sk-ant'], {});
  assert.equal(res.cmd, 'serve');
  assert.equal(res.env.PORT, '8080');
  assert.equal(res.env.ANTHROPIC_API_KEY, 'sk-ant');

  const googleRes = parseCliArgs([
    '--model=google:gemini-2.5-flash',
    '--api-key=sk-gem',
    '--base-url=https://proxy.example.com/google',
  ], {});
  assert.deepEqual(extractModelEnv(googleRes.env), {
    GOOGLE_GENERATIVE_AI_API_KEY: 'sk-gem',
    GOOGLE_BASE_URL: 'https://proxy.example.com/google',
  });

  const compatRes = parseCliArgs([
    '--model=compatible:openrouter/auto',
    '--api-key=sk-compat',
    '--base-url=https://openrouter.ai/api/v1',
  ], {});
  assert.deepEqual(extractModelEnv(compatRes.env), {
    MODEL_API_KEY: 'sk-compat',
    MODEL_BASE_URL: 'https://openrouter.ai/api/v1',
  });

  const help = parseCliArgs(['--help'], {});
  assert.equal(help.cmd, 'help');

  assert.throws(() => parseCliArgs(['--unknown=1'], {}), /Unknown flag/);
  assert.throws(() => parseCliArgs(['--token'], {}), /requires a value/);
});
