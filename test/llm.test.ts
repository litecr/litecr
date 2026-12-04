import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeGitHub } from './fake-github.ts';
import { reviewWithModel, parseModel, modelKeys, extractModelEnv, missingModelKeyMessage } from '../worker/src/llm.ts';
import type { WorkerEnvVars } from '../worker/src/util.ts';
import { THREAD_SCHEMA } from '../core/prompt.ts';
import type { ModelReviewOutput, ThreadModelOutput } from '../core/types.ts';

const prompt = 'You are x, an automated code reviewer.\n- Finding #1 at a.js:1 [open]: t\n<diff>\n+x\n</diff>';

test('parseModel, modelKeys, extractModelEnv and missingModelKeyMessage', () => {
  assert.deepEqual(parseModel('google:gemini-2.5-flash'), { provider: 'google', id: 'gemini-2.5-flash' });
  assert.deepEqual(parseModel('claude-sonnet-5-5'), { provider: 'anthropic', id: 'claude-sonnet-5-5' });
  assert.equal(modelKeys('google:x', {}), null);
  assert.ok(modelKeys('google:x', { GOOGLE_GENERATIVE_AI_API_KEY: 'k' }));
  assert.equal(modelKeys('compatible:x', { MODEL_API_KEY: 'k' }), null); // needs MODEL_BASE_URL too
  assert.equal(modelKeys('mystery:x', { ANTHROPIC_API_KEY: 'k' }), null);
  assert.deepEqual(
    extractModelEnv({ ANTHROPIC_API_KEY: 'a', ANTHROPIC_BASE_URL: 'http://x', SECRET: 'no', EMPTY: '' }),
    { ANTHROPIC_API_KEY: 'a', ANTHROPIC_BASE_URL: 'http://x' },
  );
  assert.match(missingModelKeyMessage('openai:gpt-5', {}) || '', /OPENAI_API_KEY/);
  assert.match(missingModelKeyMessage('compatible:qwen', {}) || '', /MODEL_API_KEY and MODEL_BASE_URL/);
  assert.match(missingModelKeyMessage('mystery:x', {}) || '', /unknown model provider/);
  assert.equal(missingModelKeyMessage('openai:gpt-5', { OPENAI_API_KEY: 'k' }), null);
  for (const legacy of ['sonnet', 'opus', 'haiku', 'anthropic:sonnet', 'sonnet[1m]', 'claude-opus-5-5[1m]']) {
    assert.equal(modelKeys(legacy, { ANTHROPIC_API_KEY: 'k' }), null, `${legacy} rejected by modelKeys`);
    assert.match(missingModelKeyMessage(legacy, { ANTHROPIC_API_KEY: 'k' }) || '', /legacy Claude Code alias/);
  }
});

const cases: ReadonlyArray<readonly [string, string, (api: string) => WorkerEnvVars]> = [
  ['anthropic', 'anthropic:claude-sonnet-5-5', api => ({ ANTHROPIC_API_KEY: 'test-model-key', ANTHROPIC_BASE_URL: api })],
  ['anthropic (with /v1 suffix)', 'anthropic:claude-sonnet-5-5', api => ({ ANTHROPIC_API_KEY: 'test-model-key', ANTHROPIC_BASE_URL: api + '/v1' })],
  ['google (Gemini)', 'google:gemini-2.5-flash', api => ({ GOOGLE_GENERATIVE_AI_API_KEY: 'test-model-key', GOOGLE_BASE_URL: api + '/v1beta' })],
  ['OpenAI-compatible', 'compatible:some/model', api => ({ MODEL_API_KEY: 'test-model-key', MODEL_BASE_URL: api })],
  ['OpenAI (strict structured outputs)', 'openai:gpt-5', api => ({ OPENAI_API_KEY: 'test-model-key', OPENAI_BASE_URL: api })],
];

for (const [name, model, env] of cases) {
  test(`reviewWithModel through the AI SDK: ${name}`, async t => {
    const gh = await startFakeGitHub({ head: 'a'.repeat(40) });
    t.after(() => gh.server.close());
    const out = await reviewWithModel<ModelReviewOutput>({ env: env(gh.api), model, prompt });
    assert.equal(out.summary, 'Diff-only review.');
    assert.deepEqual(out.previous, [{ ref: 1, status: 'still_present', note: 'unchanged' }]);
    assert.equal(out.comments?.[0]?.severity, 'note');
    const thread = await reviewWithModel<ThreadModelOutput>({
      env: env(gh.api),
      model,
      schema: THREAD_SCHEMA,
      prompt: 'following up one of your review threads\n<diff>\n</diff>',
    });
    assert.equal(thread.status, 'still_present');
  });
}
