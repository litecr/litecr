import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createCheckoutTools, isAnthropicModel, resolveInsideWorktree, runAgent } from '../core/agent.ts';
import type { ModelEnv } from '../core/llm.ts';
import { buildPrompt, fenceDiff, formatDiffStat, RESULT_SCHEMA } from '../core/prompt.ts';
import { discoverInstructionFiles, runTask } from '../core/review.ts';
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

test('grep_files returns surrounding context_lines for both literal and regex search', async t => {
  const fx = makeFixtureRepo();
  t.after(fx.cleanup);
  fs.writeFileSync(
    path.join(fx.root, 'src', 'ctx.ts'),
    ['line1', 'line2', 'const targetValue = 42;', 'line4', 'line5'].join('\n') + '\n',
  );
  const tools = createCheckoutTools(fx.root);
  const lit = await tools.grep_files.execute!({ query: 'targetValue', context_lines: 1 }, {} as never) as {
    matches: Array<{ path: string; line: number; text: string; context?: string[] }>;
  };
  assert.equal(lit.matches.length, 1);
  assert.equal(lit.matches[0]?.line, 3);
  assert.deepEqual(lit.matches[0]?.context, ['2 | line2', '3 | const targetValue = 42;', '4 | line4']);

  const re = await tools.grep_files.execute!({ query: 'target[A-Z]\\w+', is_regex: true, context_lines: 2 }, {} as never) as {
    matches: Array<{ path: string; line: number; text: string; context?: string[] }>;
  };
  assert.equal(re.matches.length, 1);
  assert.equal(re.matches[0]?.context?.length, 5);

  const noCtx = await tools.grep_files.execute!({ query: 'targetValue' }, {} as never) as {
    matches: Array<{ context?: string[] }>;
  };
  assert.equal(noCtx.matches[0]?.context, undefined);
});

test('file_history returns recent commits for tracked files and rejects escapes/.pr-review', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'prb-hist-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const sh = (...args: string[]) => execFileSync('git', args, { cwd: base, stdio: 'pipe' });
  sh('init');
  sh('config', 'core.autocrlf', 'false');
  sh('config', 'user.email', 'dev@example.com');
  sh('config', 'user.name', 'Dev');
  fs.mkdirSync(path.join(base, 'src'), { recursive: true });
  fs.mkdirSync(path.join(base, '.pr-review'), { recursive: true });
  fs.writeFileSync(path.join(base, '.pr-review', 'changes.diff'), 'diff\n');
  fs.writeFileSync(path.join(base, 'src', 'a.ts'), 'export const v = 1;\n');
  sh('add', 'src/a.ts');
  sh('commit', '-m', 'initial version');
  fs.writeFileSync(path.join(base, 'src', 'a.ts'), 'export const v = 2;\n');
  sh('add', 'src/a.ts');
  sh('commit', '-m', 'fix off-by-one bug');

  const tools = createCheckoutTools(base);
  const res = await tools.file_history.execute!({ path: 'src/a.ts', max_commits: 5 }, {} as never) as {
    commits: Array<{ sha: string; author: string; subject: string }>;
  };
  assert.equal(res.commits.length, 2);
  assert.equal(res.commits[0]?.subject, 'fix off-by-one bug');
  assert.equal(res.commits[1]?.subject, 'initial version');

  const blockedPr = await tools.file_history.execute!({ path: '.pr-review/changes.diff' }, {} as never) as { error?: string };
  assert.match(String(blockedPr.error || ''), /cannot read git history/);
  const blockedEscape = await tools.file_history.execute!({ path: '../outside.txt' }, {} as never) as { error?: string };
  assert.match(String(blockedEscape.error || ''), /escapes repository root/);
});

test('formatDiffStat summarizes file counts and buildPrompt injects Changed files summary', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,2 +1,3 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
    'diff --git a/src/b.ts b/src/b.ts',
    '--- a/src/b.ts',
    '+++ b/src/b.ts',
    '@@ -1 +1 @@',
    '-old',
    '---',
    '+new',
    '+++count;',
  ].join('\n');
  const stat = formatDiffStat(diff);
  assert.match(stat, /- src\/a\.ts \(\+2 \/ -1\)/);
  assert.match(stat, /- src\/b\.ts \(\+2 \/ -2\)/);
  assert.match(stat, /Total: 2 files \(\+4 \/ -3\)/);

  const prompt = buildPrompt({
    bot: 'sayu-bot',
    repo: 'acme/app',
    pr: { number: 7, title: 'Test PR', body: 'desc' },
    base: 'aaa',
    head: 'bbb',
    diffStat: stat,
  });
  assert.match(prompt, /Changed files summary:\n- src\/a\.ts/);
});

test('runAgent sends Anthropic ephemeral cache_control on system and initial user message', async t => {
  assert.equal(isAnthropicModel('anthropic:claude-sonnet-4-6'), true);
  assert.equal(isAnthropicModel('claude-sonnet-4-6'), true);
  assert.equal(isAnthropicModel('openai:gpt-5'), false);
  assert.equal(isAnthropicModel(''), false);

  const fx = makeFixtureRepo();
  t.after(fx.cleanup);
  let capturedBody: Record<string, unknown> | null = null;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'msg_cache',
      type: 'message',
      role: 'assistant',
      model: 'claude-test',
      content: [{
        type: 'text',
        text: JSON.stringify({
          summary: 'Clean.',
          comments: [],
          previous: [],
          validation: 'Read diff.',
          complexity: 1,
          review_minutes: 2,
        }),
      }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 10 },
    }));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;

  await runAgent<ModelReviewOutput>({
    cwd: fx.root,
    env: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}` },
    model: 'anthropic:claude-test',
    prompt: 'review this PR',
    schema: RESULT_SCHEMA,
    timeoutMs: 10_000,
    maxSteps: 2,
  });

  const body = capturedBody as {
    system?: Array<{ cache_control?: { type?: string } }>;
    messages?: Array<{ content?: Array<{ cache_control?: { type?: string } }> }>;
  } | null;
  assert.equal(body?.system?.[0]?.cache_control?.type, 'ephemeral');
  assert.equal(body?.messages?.[0]?.content?.[0]?.cache_control?.type, 'ephemeral');
});

test('read_file defaults to 500 lines and supports up to 1000 lines', async t => {
  const fx = makeFixtureRepo();
  t.after(fx.cleanup);
  const longLines = Array.from({ length: 620 }, (_, i) => `const v${i + 1} = ${i + 1};`).join('\n') + '\n';
  fs.writeFileSync(path.join(fx.root, 'src', 'long.ts'), longLines);
  const tools = createCheckoutTools(fx.root);
  const execCtx = { toolCallId: 't-long', messages: [], context: {} } as Parameters<NonNullable<typeof tools.read_file.execute>>[1];

  const defRead = await tools.read_file.execute!({ path: 'src/long.ts' }, execCtx) as Record<string, unknown>;
  assert.equal(defRead.start_line, 1);
  assert.equal(defRead.end_line, 500);
  assert.equal(defRead.truncated, true);

  const bigRead = await tools.read_file.execute!({ path: 'src/long.ts', max_lines: 1000 }, execCtx) as Record<string, unknown>;
  assert.equal(bigRead.end_line, 621);
  assert.equal(bigRead.truncated, false);
});

test('discoverInstructionFiles finds root and touched-dir files while blocking symlinks and missing paths', t => {
  const fx = makeFixtureRepo();
  t.after(fx.cleanup);
  fs.mkdirSync(path.join(fx.root, 'src', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(fx.root, 'unrelated'), { recursive: true });
  fs.mkdirSync(path.join(fx.root, '.github'), { recursive: true });
  fs.writeFileSync(path.join(fx.root, 'AGENTS.md'), '# root rules\n');
  fs.symlinkSync(path.join(fx.root, 'AGENTS.md'), path.join(fx.root, 'CLAUDE.md'));
  fs.writeFileSync(path.join(fx.root, '.github', 'copilot-instructions.md'), '# copilot\n');
  fs.writeFileSync(path.join(fx.root, 'src', 'CLAUDE.md'), '# src rules\n');
  fs.writeFileSync(path.join(fx.root, 'unrelated', 'AGENTS.md'), '# untouched\n');
  fs.symlinkSync(fx.outside, path.join(fx.root, 'CONTRIBUTING.md'));

  const found = discoverInstructionFiles(fx.root, ['src/nested/file.ts']);
  assert.deepEqual(found, ['.github/copilot-instructions.md', 'AGENTS.md', 'src/CLAUDE.md']);
  assert.ok(!found.includes('CONTRIBUTING.md'), 'escaping symlink must be ignored');
  assert.ok(!found.includes('unrelated/AGENTS.md'), 'untouched directory instruction file must be ignored');
});

test('buildPrompt handles pre-detected instructionFiles and safely fences inline diffs', () => {
  const baseArgs = {
    bot: BOT,
    repo: 'acme/app',
    pr: { number: 7, title: 'Fix parser', body: '' },
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
  };

  const pNone = buildPrompt({ ...baseArgs, instructionFiles: [] });
  assert.match(pNone, /No repository instruction files .* skip searching for them/);

  const pFound = buildPrompt({
    ...baseArgs,
    instructionFiles: ['AGENTS.md', 'src/CLAUDE.md'],
    inlineDiff: 'diff --git a/a.md b/a.md\n+```ts\n+const x = 1;\n+```',
    inlineSinceDiff: 'diff --git a/a.md b/a.md\n+const y = 2;',
  });
  assert.match(pFound, /Read these repository instruction files present in the checkout: AGENTS\.md, src\/CLAUDE\.md/);
  assert.match(pFound, /Review the full diff included below/);
  assert.match(pFound, /````diff\ndiff --git a\/a\.md b\/a\.md\n\+```ts/);
  assert.match(pFound, /Incremental diff since previous review/);
  assert.equal(fenceDiff('a\n```b\nc'), '````diff\na\n```b\nc\n````');
});


