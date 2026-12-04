import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createCheckoutTools, resolveInsideWorktree, runAgent } from '../core/agent.ts';
import type { ModelEnv } from '../core/llm.ts';
import { RESULT_SCHEMA } from '../core/prompt.ts';
import { runTask } from '../core/review.ts';
import { loadConfig } from '../core/config.ts';
import type { ModelReviewOutput } from '../core/types.ts';
import { BOT, makeGitRemote, startFakeGitHub } from './fake-github.ts';

function makeFixtureRepo(): { root: string; outside: string; cleanup: () => void } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'prb-agent-'));
  const root = path.join(base, 'repo');
  const outside = path.join(base, 'secret.txt');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, '.pr-review'), { recursive: true });
  fs.writeFileSync(outside, 'TOP_SECRET_VALUE\n');
  fs.writeFileSync(path.join(root, '.git', 'config'), '[core]\n  repositoryformatversion = 0\n');
  fs.writeFileSync(path.join(root, 'src', 'app.ts'), 'export function add(a: number, b: number): number {\n  return a + b;\n}\n');
  fs.writeFileSync(path.join(root, 'src', 'binary.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  fs.writeFileSync(path.join(root, 'src', 'huge.txt'), 'x'.repeat(5 * 1024 * 1024 + 16));
  fs.writeFileSync(path.join(root, '.pr-review', 'changes.diff'), 'diff --git a/src/app.ts b/src/app.ts\n+export const y = 1;\n');
  fs.symlinkSync(outside, path.join(root, 'src', 'escape-link.txt'));
  fs.symlinkSync(path.join(root, 'src', 'app.ts'), path.join(root, 'src', 'in-repo-link.ts'));
  return { root, outside, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('resolveInsideWorktree enforces containment, blocks .git and escaping symlinks', t => {
  const fx = makeFixtureRepo();
  t.after(fx.cleanup);
  const realRoot = fs.realpathSync(fx.root);

  const okApp = resolveInsideWorktree(realRoot, 'src/app.ts');
  assert.equal(okApp.ok, true);
  if (okApp.ok) assert.equal(okApp.real, path.join(realRoot, 'src', 'app.ts'));

  const okLink = resolveInsideWorktree(realRoot, './src/in-repo-link.ts');
  assert.equal(okLink.ok, true);
  if (okLink.ok) assert.equal(okLink.real, path.join(realRoot, 'src', 'app.ts'));

  const okDiff = resolveInsideWorktree(realRoot, '.pr-review/changes.diff');
  assert.equal(okDiff.ok, true);

  const absRes = resolveInsideWorktree(realRoot, '/etc/passwd');
  assert.equal(absRes.ok, false);
  if (!absRes.ok) assert.match(absRes.error, /relative/);

  const dotDot = resolveInsideWorktree(realRoot, '../secret.txt');
  assert.equal(dotDot.ok, false);
  if (!dotDot.ok) assert.match(dotDot.error, /escapes/);

  const escapeLink = resolveInsideWorktree(realRoot, 'src/escape-link.txt');
  assert.equal(escapeLink.ok, false);
  if (!escapeLink.ok) assert.match(escapeLink.error, /symlink/);

  const gitDir = resolveInsideWorktree(realRoot, '.git');
  assert.equal(gitDir.ok, false);
  if (!gitDir.ok) assert.match(gitDir.error, /\.git/);

  const gitCfg = resolveInsideWorktree(realRoot, '.git/config');
  assert.equal(gitCfg.ok, false);
  if (!gitCfg.ok) assert.match(gitCfg.error, /\.git/);
});

test('checkout tools read, list, glob and grep safely inside the worktree', async t => {
  const fx = makeFixtureRepo();
  t.after(fx.cleanup);
  const tools = createCheckoutTools(fx.root);
  const execCtx = { toolCallId: 't1', messages: [], context: {} } as Parameters<NonNullable<typeof tools.read_file.execute>>[1];

  const readApp = await tools.read_file.execute!({ path: 'src/app.ts', start_line: 2, max_lines: 2 }, execCtx) as Record<string, unknown>;
  assert.match(String(readApp.content), /^2 \|   return a \+ b;\n3 \| \}/);

  const readBin = await tools.read_file.execute!({ path: 'src/binary.bin' }, execCtx) as Record<string, unknown>;
  assert.match(String(readBin.error), /binary file/);

  const readHuge = await tools.read_file.execute!({ path: 'src/huge.txt' }, execCtx) as Record<string, unknown>;
  assert.match(String(readHuge.error), /too large/);

  const readEscape = await tools.read_file.execute!({ path: 'src/escape-link.txt' }, execCtx) as Record<string, unknown>;
  assert.match(String(readEscape.error), /symlink/);
  assert.ok(!JSON.stringify(readEscape).includes('TOP_SECRET_VALUE'));

  const readGit = await tools.read_file.execute!({ path: '.git/config' }, execCtx) as Record<string, unknown>;
  assert.match(String(readGit.error), /\.git/);

  const listedRoot = await tools.list_dir.execute!({}, execCtx) as { entries: Array<{ name: string; type: string }> };
  assert.ok(listedRoot.entries.some(e => e.name === 'src' && e.type === 'dir'));
  assert.ok(listedRoot.entries.some(e => e.name === '.pr-review' && e.type === 'dir'));
  assert.ok(!listedRoot.entries.some(e => e.name === '.git'));

  const listedSrc = await tools.list_dir.execute!({ path: 'src' }, execCtx) as { entries: Array<{ name: string; type: string }> };
  assert.ok(listedSrc.entries.some(e => e.name === 'app.ts' && e.type === 'file'));
  assert.ok(!listedSrc.entries.some(e => e.name === 'escape-link.txt'), 'escaping symlink hidden from list_dir');

  const globbed = await tools.glob_files.execute!({ pattern: '**/*.ts' }, execCtx) as { files: string[] };
  assert.ok(globbed.files.includes('src/app.ts'));
  assert.ok(!globbed.files.some(f => f.includes('.git')));

  const grepped = await tools.grep_files.execute!({ query: 'return a \\+ b', is_regex: true, glob: 'src/*.ts' }, execCtx) as { matches: Array<{ path: string; line: number; text: string }> };
  assert.ok(grepped.matches.some(m => m.path === 'src/app.ts' && m.line === 2));
  assert.ok(!JSON.stringify(grepped).includes('TOP_SECRET_VALUE'));

  const badRegex = await tools.grep_files.execute!({ query: '[unclosed', is_regex: true }, execCtx) as Record<string, unknown>;
  assert.match(String(badRegex.error), /invalid regex/);
});

test('grep_files isolates regex matching in a worker and times out catastrophic backtracking', async t => {
  const fx = makeFixtureRepo();
  t.after(fx.cleanup);
  fs.writeFileSync(path.join(fx.root, 'src', 'evil.txt'), `${'a'.repeat(40)}!\n`);
  const tools = createCheckoutTools(fx.root, undefined, { regexTimeoutMs: 300 });
  const execCtx = { toolCallId: 't-redos', messages: [], context: {} } as Parameters<NonNullable<typeof tools.grep_files.execute>>[1];

  const started = Date.now();
  const res = await tools.grep_files.execute!({ query: '^(a+)+$', is_regex: true, path: 'src/evil.txt' }, execCtx) as Record<string, unknown>;
  const elapsed = Date.now() - started;

  assert.match(String(res.error), /timed out/);
  assert.ok(elapsed < 4000, `expected timeout in <4s, took ${elapsed}ms`);
});

test('runAgent fails fast when credentials for the configured provider are missing', async t => {
  const fx = makeFixtureRepo();
  t.after(fx.cleanup);
  await assert.rejects(
    runAgent({
      cwd: fx.root,
      env: {},
      model: 'openai:gpt-5',
      prompt: 'review this',
      schema: RESULT_SCHEMA,
      timeoutMs: 5000,
    }),
    /OPENAI_API_KEY/,
  );
});

const providerCases: ReadonlyArray<readonly [string, string, (api: string) => ModelEnv]> = [
  ['anthropic', 'anthropic:claude-sonnet-5-5', api => ({ ANTHROPIC_API_KEY: 'test-model-key', ANTHROPIC_BASE_URL: api })],
  ['openai', 'openai:gpt-5', api => ({ OPENAI_API_KEY: 'test-model-key', OPENAI_BASE_URL: api })],
  ['google', 'google:gemini-2.5-flash', api => ({ GOOGLE_GENERATIVE_AI_API_KEY: 'test-model-key', GOOGLE_BASE_URL: api + '/v1beta' })],
  ['compatible', 'compatible:qwen/qwen3-coder', api => ({ MODEL_API_KEY: 'test-model-key', MODEL_BASE_URL: api })],
];

for (const [label, model, makeEnv] of providerCases) {
  test(`checkout runTask works end-to-end with ${label} provider through AI SDK`, async t => {
    const git = makeGitRemote();
    const gh = await startFakeGitHub({ head: git.head, bare: git.bare });
    t.after(() => { gh.server.close(); fs.rmSync(git.root, { recursive: true, force: true }); });
    const config = loadConfig({
      BOT_SLUG: BOT,
      GITHUB_API: gh.api,
      GITHUB_GIT_BASE: git.gitBase,
      WORK_DIR: path.join(git.root, 'wd'),
      REVIEW_MODEL: model,
      REVIEW_AUTHORS: 'alice',
      ...makeEnv(gh.api),
    });
    const res = await runTask({ repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head }, { token: 'inst-token', config });
    assert.equal(res.status, 'done');
    const rev = gh.s.reviews['acme/app#1']![0]!;
    assert.ok(rev);
    assert.equal(rev.comments.length, 1);
    assert.equal(rev.comments[0]!.path, 'app.js');
    assert.equal(rev.comments[0]!.line, 2);
    assert.ok(rev.body.includes(model), `footer should name configured model ${model}`);
  });
}

test('runAgent finalizes with a tool-less wrap-up call when maxSteps ends on tool-calls', async t => {
  const fx = makeFixtureRepo();
  t.after(fx.cleanup);
  let calls = 0;
  let wrapUpHadTools: boolean | null = null;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tools?: unknown[] };
    calls++;
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    if (calls <= 2) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: `msg_${calls}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [{ type: 'tool_use', id: `tu_${calls}`, name: 'read_file', input: { path: 'src/app.ts' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 10 },
      }));
      return;
    }
    wrapUpHadTools = hasTools;
    const finalOutput: ModelReviewOutput = {
      summary: 'Wrapped up after maxSteps.',
      comments: [],
      previous: [],
      validation: 'Read src/app.ts.',
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: `msg_${calls}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-test',
      content: [{ type: 'text', text: JSON.stringify(finalOutput) }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 20 },
    }));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;

  const out = await runAgent<ModelReviewOutput>({
    cwd: fx.root,
    env: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}` },
    model: 'anthropic:claude-test',
    prompt: 'review',
    schema: RESULT_SCHEMA,
    timeoutMs: 10_000,
    maxSteps: 2,
  });
  assert.equal(calls, 3, '2 tool steps + 1 wrap-up call');
  assert.equal(wrapUpHadTools, false, 'wrap-up call must omit tools');
  assert.equal(out.summary, 'Wrapped up after maxSteps.');
});

test('runAgent aborts with timeout error when model stalls past timeoutMs', async t => {
  const fx = makeFixtureRepo();
  t.after(fx.cleanup);
  const server = http.createServer((_req, _res) => {
    // intentionally stall until client aborts
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;

  await assert.rejects(
    runAgent({
      cwd: fx.root,
      env: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}` },
      model: 'anthropic:claude-test',
      prompt: 'review',
      schema: RESULT_SCHEMA,
      timeoutMs: 250,
    }),
    /timed out/,
  );
});
