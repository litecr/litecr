import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildStructuredPrDiff,
  createGitHubTools,
  fetchRepoTree,
  normalizeRepoPath,
  runGitHubAgentWithUsage,
} from '../core/github-agent.ts';
import {
  composeMermaidComment,
  isMaterialForMermaid,
  validateMermaidCode,
} from '../core/mermaid.ts';
import { DIAGRAM_MARKER } from '../core/diagram-shared.ts';
import {
  advanceWorkerRunStage,
  prepareWorkerStageAttempt,
  type WorkerReviewConfig,
  type WorkerRunState,
} from '../worker/src/worker-runner.ts';
import { publishMermaidDiagram } from '../worker/src/assets.ts';
import type { GitHubClient } from '../core/types.ts';
import type { GitHubApp } from '../worker/src/github.ts';

function makeMockGh(routes: Record<string, unknown | ((url: string, opts?: unknown) => unknown)>): {
  gh: GitHubClient;
  calls: Array<{ method: string; url: string }>;
} {
  const calls: Array<{ method: string; url: string }> = [];
  const gh = (async <T = unknown>(method: string, url: string, opts?: unknown): Promise<T> => {
    calls.push({ method, url });
    const key = `${method} ${url}`;
    const handler = routes[key] ?? routes[url];
    if (handler === undefined) {
      const err = Object.assign(new Error(`unexpected request: ${key}`), { status: 404 });
      throw err;
    }
    if (typeof handler === 'function') {
      return (await (handler as (u: string, o?: unknown) => unknown)(url, opts)) as T;
    }
    if (handler instanceof Error) throw handler;
    return handler as T;
  }) as GitHubClient;
  return { gh, calls };
}

test('normalizeRepoPath rejects path traversal, absolute paths, and .git access', () => {
  assert.deepEqual(normalizeRepoPath('.'), { ok: true, path: '' });
  assert.deepEqual(normalizeRepoPath('./src/app.ts'), { ok: true, path: 'src/app.ts' });
  assert.equal(normalizeRepoPath('../secret.txt').ok, false);
  assert.equal(normalizeRepoPath('/etc/passwd').ok, false);
  assert.equal(normalizeRepoPath('.git/config').ok, false);
  assert.equal(normalizeRepoPath('src/.git/HEAD').ok, false);
});

test('buildStructuredPrDiff builds filtered unified diff from /pulls/{pr}/files and falls back to raw .diff', async () => {
  const { gh } = makeMockGh({
    'GET /repos/o/r/pulls/7/files?per_page=100&page=1': [
      {
        filename: 'src/auth.ts',
        status: 'modified',
        additions: 3,
        deletions: 1,
        patch: '@@ -1,3 +1,5 @@\n export function auth() {\n-  return false;\n+  return true;\n }',
      },
      {
        filename: 'docs/readme.md',
        status: 'modified',
        additions: 2,
        deletions: 0,
        patch: '@@ -1 +1,3 @@\n # Title\n+hello',
      },
    ],
  });

  const res = await buildStructuredPrDiff({
    gh,
    repo: 'o/r',
    prNumber: 7,
    pathFilters: ['!docs/**'],
    maxDiffBytes: 10_000,
  });

  assert.deepEqual(res.includedFiles, ['src/auth.ts']);
  assert.deepEqual(res.excludedFiles, ['docs/readme.md']);
  assert.equal(res.files.length, 1);
  assert.equal(res.files[0]!.additions, 3);
  assert.equal(res.truncated, false);
  assert.match(res.diff, /^diff --git a\/src\/auth\.ts b\/src\/auth\.ts/m);
  assert.ok(!res.diff.includes('docs/readme.md'));

  // Fallback to raw .diff when structured endpoint errors.
  const { gh: fallbackGh } = makeMockGh({
    'GET /repos/o/r/pulls/8/files?per_page=100&page=1': new Error('500'),
    'GET /repos/o/r/pulls/8': 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
  });
  const fb = await buildStructuredPrDiff({ gh: fallbackGh, repo: 'o/r', prNumber: 8 });
  assert.deepEqual(fb.includedFiles, ['a.ts']);
  assert.match(fb.diff, /\+new/);

  // Truncating diff text at maxDiffBytes must still classify all subsequent PR files.
  const { gh: truncGh } = makeMockGh({
    'GET /repos/o/r/pulls/9/files?per_page=100&page=1': [
      {
        filename: 'assets/huge.json',
        status: 'modified',
        additions: 50,
        deletions: 0,
        patch: `@@ -1 +1,50 @@\n+${'x'.repeat(800)}`,
      },
      {
        filename: 'docs/ignored.md',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: '@@ -1 +1 @@\n+doc',
      },
      {
        filename: 'src/auth.ts',
        status: 'modified',
        additions: 20,
        deletions: 5,
        patch: '@@ -1,5 +1,20 @@\n+export const ok = true;',
      },
    ],
  });
  const tr = await buildStructuredPrDiff({
    gh: truncGh,
    repo: 'o/r',
    prNumber: 9,
    pathFilters: ['!docs/**'],
    maxDiffBytes: 400,
  });
  assert.equal(tr.truncated, true);
  assert.deepEqual(tr.includedFiles, ['assets/huge.json', 'src/auth.ts']);
  assert.deepEqual(tr.excludedFiles, ['docs/ignored.md']);
  assert.deepEqual(tr.files.map(f => f.path), ['assets/huge.json', 'src/auth.ts']);
});

test('createGitHubTools serves tree/diff from memory, caches files, enforces subrequest budget, and handles search rate limits', async () => {
  let contentReads = 0;
  const { gh } = makeMockGh({
    'GET /repos/o/r/contents/src/a.ts?ref=head123': () => {
      contentReads++;
      return 'line1\nexport const token = 42;\nline3\n';
    },
    'GET /search/code?q=%22needle%22%20repo%3Ao%2Fr&per_page=20': () => {
      throw Object.assign(new Error('rate limited'), { status: 403 });
    },
  });

  const { tools, stats } = createGitHubTools({
    gh,
    repo: 'o/r',
    head: 'head123',
    diff: 'diff --git a/src/a.ts b/src/a.ts\n+export const token = 42;\n',
    treePaths: ['src/a.ts', 'src/b.ts', 'src/nested/c.ts', 'README.md'],
    maxSubrequests: 2,
  });

  const toolCtx = (id: string) => ({ toolCallId: id, messages: [], context: {} as never });

  // In-memory list_dir and glob_files consume 0 API subrequests.
  const dirOut = await tools.list_dir.execute!({ path: 'src' }, toolCtx('1'));
  assert.match(String(dirOut), /a\.ts/);
  assert.match(String(dirOut), /nested\//);
  assert.equal(stats.apiCalls, 0);

  const globOut = await tools.glob_files.execute!({ pattern: 'src/**/*.ts' }, toolCtx('2'));
  assert.match(String(globOut), /src\/nested\/c\.ts/);
  assert.equal(stats.apiCalls, 0);

  // Reading virtual diff file consumes 0 API subrequests.
  const diffOut = await tools.read_file.execute!({ path: '.pr-review/changes.diff' }, toolCtx('3')) as { content?: string; error?: string };
  assert.match(String(diffOut.content), /token = 42/);
  assert.equal(stats.apiCalls, 0);

  // Reading a repo file hits API once and caches subsequent reads.
  const f1 = await tools.read_file.execute!({ path: 'src/a.ts', start_line: 1, end_line: 3 }, toolCtx('4')) as { content?: string; error?: string };
  const f2 = await tools.read_file.execute!({ path: 'src/a.ts', start_line: 2, end_line: 2 }, toolCtx('5')) as { content?: string; error?: string };
  assert.match(String(f1.content), /2 \| export const token = 42;/);
  assert.match(String(f2.content), /2 \| export const token = 42;/);
  assert.equal(contentReads, 1);
  assert.equal(stats.apiCalls, 1);

  // Grep hits rate-limited Code Search (consumes 2nd and final budget slot) and degrades gracefully.
  const grepOut = await tools.grep_files.execute!({ pattern: 'needle' }, toolCtx('6'));
  assert.match(String(grepOut), /rate-limited/i);
  assert.equal(stats.apiCalls, 2);

  // Further uncached read_file respects budget cap without throwing.
  const capped = await tools.read_file.execute!({ path: 'src/b.ts' }, toolCtx('7')) as { content?: string; error?: string };
  assert.match(String(capped.error), /budget reached/i);
  assert.equal(stats.apiCalls, 2);
});

test('fetchRepoTree returns blob paths and skips .git entries', async () => {
  const { gh } = makeMockGh({
    'GET /repos/o/r/git/trees/sha1?recursive=1': {
      truncated: false,
      tree: [
        { path: 'src/index.ts', type: 'blob' },
        { path: 'src', type: 'tree' },
        { path: '.git/config', type: 'blob' },
      ],
    },
  });
  const res = await fetchRepoTree({ gh, repo: 'o/r', sha: 'sha1' });
  assert.deepEqual(res.paths, ['src/index.ts']);
  assert.equal(res.truncated, false);
});

test('Mermaid materiality, static validation, and sticky comment composition', () => {
  assert.equal(
    isMaterialForMermaid([{ path: 'README.md', additions: 100, deletions: 20 }], 'auto').material,
    false,
  );
  assert.equal(
    isMaterialForMermaid([{ path: 'src/a.ts', additions: 10, deletions: 2 }], 'auto').material,
    false,
  );
  assert.equal(
    isMaterialForMermaid([{ path: 'src/a.ts', additions: 10, deletions: 2 }], 'always').material,
    true,
  );
  assert.equal(
    isMaterialForMermaid(
      [
        { path: 'src/a.ts', additions: 15, deletions: 2 },
        { path: 'src/b.ts', additions: 10, deletions: 5 },
      ],
      'auto',
    ).material,
    true,
  );

  // Valid flowchart & sequenceDiagram.
  const okFlow = validateMermaidCode('```mermaid\nflowchart LR\n  A["Hub DO"] --> B["GitHub API"]\n```');
  assert.equal(okFlow.ok, true);
  if (okFlow.ok) assert.match(okFlow.code, /^flowchart LR/);

  // Security & syntax rejections.
  const badInit = validateMermaidCode('%%{init: {"theme":"dark"}}%%\nflowchart LR\n  A --> B');
  assert.equal(badInit.ok, false);

  const badScript = validateMermaidCode('flowchart LR\n  A["<script>alert(1)</script>"] --> B');
  assert.equal(badScript.ok, false);

  const badSubgraph = validateMermaidCode('flowchart TB\n  subgraph S1\n    A --> B');
  assert.equal(badSubgraph.ok, false);

  const badHeader = validateMermaidCode('gantt\n  title Foo');
  assert.equal(badHeader.ok, false);

  const comment = composeMermaidComment({
    title: 'Worker Staged Flow',
    summary: 'Splits review into DO alarm stages.',
    head: 'abcdef1234567890',
    diagrams: [{ title: 'Stage Machine', code: 'flowchart LR\n  A["Prepare"] --> B["Review"]' }],
  });
  assert.ok(comment.includes(DIAGRAM_MARKER));
  assert.ok(comment.includes('```mermaid'));
  assert.ok(comment.includes('abcdef1'));
  assert.ok(comment.includes('no repository branches modified'));
});

test('publishMermaidDiagram requests only PR/issue comment permissions (no contents: write)', async () => {
  let requestedPerms: Record<string, string> | undefined;
  let postedBody = '';
  const mockApp = {
    installationToken: async (_inst: number, _repo: string, _?: unknown, perms?: Record<string, string>) => {
      requestedPerms = perms;
      return { token: 'tok' };
    },
    request: async (method: string, url: string, opts?: { body?: { body?: string } }) => {
      if (method === 'GET' && url === '/repos/o/r/pulls/5') {
        return { state: 'open', head: { sha: 'head555' } };
      }
      if (method === 'GET' && url.includes('/issues/5/comments')) {
        return [];
      }
      if (method === 'POST' && url === '/repos/o/r/issues/5/comments') {
        postedBody = opts?.body?.body || '';
        return { id: 99, html_url: 'https://github.com/o/r/pull/5#issuecomment-99' };
      }
      throw new Error(`unexpected app request: ${method} ${url}`);
    },
  } as unknown as GitHubApp;

  const res = await publishMermaidDiagram({
    app: mockApp,
    inst: 1,
    repo: 'o/r',
    pr: 5,
    bot: 'bot[bot]',
    bundle: {
      title: 'Architecture',
      summary: 'Overview',
      head: 'head555',
      diagrams: [{ title: 'Flow', code: 'flowchart LR\n  A --> B' }],
    },
  });

  assert.equal(res.commentId, 99);
  assert.equal(requestedPerms?.contents, undefined);
  assert.equal(requestedPerms?.pull_requests, 'write');
  assert.equal(requestedPerms?.issues, 'write');
  assert.ok(postedBody.includes('```mermaid'));
});

test('advanceWorkerRunStage progresses through prepare -> review -> verify -> diagram -> publish cleanly', async () => {
  const responsesQueue = [
    // 1. Review stage output: 2 findings (1 real, 1 false positive)
    JSON.stringify({
      summary: 'Found two issues.',
      comments: [
        { path: 'src/a.ts', start_line: null, line: 2, severity: 'blocking', body: '**[P1] Real bug**', suggestion: null, agent_prompt: 'Fix real bug' },
        { path: 'src/b.ts', start_line: null, line: 2, severity: 'blocking', body: '**[P1] False positive**', suggestion: null, agent_prompt: 'Ignore' },
      ],
      previous: [],
      validation: 'Checked src/a.ts and src/b.ts via read_file.',
    }),
    // 2. Verify stage output: keep #1, drop #2
    JSON.stringify({
      decisions: [
        { id: 1, verdict: 'keep', drop_suggestion: false, reason: 'Confirmed real bug in src/a.ts:2.' },
        { id: 2, verdict: 'drop', drop_suggestion: false, reason: 'Guarded in src/b.ts.' },
      ],
      validation: 'Verified both candidates.',
    }),
    // 3. Diagram stage output: valid Mermaid flowchart
    JSON.stringify({
      skip: false,
      skip_reason: null,
      title: 'Auth Flow Update',
      summary: 'Shows updated auth check.',
      diagrams: [
        { title: 'Request Path', caption: 'High-level flow', code: 'flowchart LR\n  A["Client"] --> B["Auth"]' },
      ],
    }),
  ];

  let modelCalls = 0;
  const fakeModel = {
    specificationVersion: 'v3',
    provider: 'mock',
    modelId: 'mock-model',
    supportedUrls: {},
    doGenerate: async () => {
      const text = responsesQueue[modelCalls++] ?? '{}';
      return {
        content: [{ type: 'text', text }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 50, text: 50, reasoning: 0 },
        },
        warnings: [],
      };
    },
  };

  let postedReviewComments = 0;
  let postedMermaidComment = false;

  const { gh } = makeMockGh({
    'GET /repos/o/r/pulls/12': {
      number: 12,
      title: 'Update auth flow',
      body: 'Refactors auth',
      state: 'open',
      draft: false,
      user: { login: 'alice', type: 'User' },
      head: { sha: 'head12', ref: 'feat/auth' },
      base: { sha: 'base12', ref: 'main' },
    },
    'GET /repos/o/r/pulls/12/reviews?per_page=100&page=1': [],
    'GET /repos/o/r/contents/.github/review-bot.yml?ref=base12': Object.assign(new Error('not found'), { status: 404 }),
    'GET /repos/o/r/pulls/12/comments?per_page=100&page=1': [],
    'POST https://api.github.com/graphql': {
      data: {
        repository: {
          pullRequest: {
            reviews: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            closingIssuesReferences: { nodes: [] },
          },
        },
      },
    },
    'GET /repos/o/r/issues/12/comments?per_page=100&page=1': [],
    'GET /repos/o/r/pulls/12/files?per_page=100&page=1': [
      { filename: 'src/a.ts', status: 'modified', additions: 25, deletions: 5, patch: '@@ -1,2 +1,3 @@\n const x = 1;\n+const y = 2;\n' },
      { filename: 'src/b.ts', status: 'modified', additions: 20, deletions: 2, patch: '@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n' },
    ],
    'GET /repos/o/r/git/trees/head12?recursive=1': {
      truncated: false,
      tree: [{ path: 'src/a.ts', type: 'blob' }, { path: 'src/b.ts', type: 'blob' }],
    },
    'GET /repos/o/r/pulls/12/commits?per_page=100': [{ commit: { message: 'feat: auth update' } }],
    'POST /repos/o/r/pulls/12/reviews': (_u: string, opts: unknown) => {
      const b = (opts as { body?: { comments?: unknown[] } })?.body;
      postedReviewComments = b?.comments?.length ?? 0;
      return { id: 777, html_url: 'https://github.com/o/r/pull/12#pullrequestreview-777' };
    },
  });

  const mockApp = {
    installationToken: async () => ({ token: 'tok' }),
    request: async (method: string, url: string) => {
      if (method === 'GET' && url === '/repos/o/r/pulls/12') return { state: 'open', head: { sha: 'head12' } };
      if (method === 'GET' && url.includes('/issues/12/comments')) return [];
      if (method === 'POST' && url === '/repos/o/r/issues/12/comments') {
        postedMermaidComment = true;
        return { id: 888, html_url: 'https://github.com/o/r/pull/12#issuecomment-888' };
      }
      throw new Error(`unexpected app call: ${method} ${url}`);
    },
  } as unknown as GitHubApp;

  const config: WorkerReviewConfig = {
    bot: 'bot',
    botLogin: 'bot[bot]',
    command: '@bot',
    authors: [],
    api: 'https://api.github.com',
    via: 'worker',
    model: 'openai:gpt-5',
    maxDiffBytes: 100_000,
    maxSteps: 6,
    verifyMode: 'all',
    verifyModel: '',
    diagramMode: 'auto',
    diagramModel: '',
    diagramsEnabled: true,
  };

  let state: WorkerRunState = {
    taskId: 1,
    providerPath: 'worker',
    attempt: 0,
    stage: 'prepare',
    task: { id: 1, repo: 'o/r', pr: 12, headSha: 'head12', trigger: 'auto', verdicts: true },
  };

  const visitedStages: string[] = [];
  let finalResult = null;
  for (let i = 0; i < 6; i++) {
    visitedStages.push(state.stage);
    const out = await advanceWorkerRunStage(state, {
      gh,
      app: mockApp,
      inst: 1,
      modelEnv: {},
      config,
      modelOverride: fakeModel as never,
    });
    if (out.done) {
      finalResult = out.result;
      break;
    }
    state = out.state;
    assert.equal(state.stageAttempts, 0);
    if (state.produced) {
      assert.equal('diff' in state.produced, false, 'produced review should not duplicate state.diff');
    }
    if (state.stage === 'verify') {
      assert.ok((state.includedFiles?.length ?? 0) > 0, 'includedFiles must remain available for verify path_instructions');
    }
    if (state.stage === 'diagram') {
      assert.equal(state.includedFiles, undefined);
      assert.equal(state.since, undefined);
    }
    if (state.stage === 'publish') {
      assert.equal(state.includedFiles, undefined);
      assert.equal(state.repoTree, undefined);
      assert.equal(state.changedFiles, undefined);
      assert.equal(state.since, undefined);
    }
  }

  assert.deepEqual(visitedStages, ['prepare', 'review', 'verify', 'diagram', 'publish']);
  assert.equal(finalResult?.status, 'done');
  assert.equal(finalResult?.findings, 1); // 1 false positive dropped by verifier!
  assert.equal(postedReviewComments, 1);
  assert.equal(postedMermaidComment, true);
  assert.equal(modelCalls, 3);
});

test('prepareWorkerStageAttempt aborts poison-pill stages after 3 attempts and rotates subsequent runs', () => {
  const runs = new Map<number, { state_json: string; updated_at: number }>();
  const failedResults: Array<{ taskId: number; reason: string }> = [];

  const poisonState: WorkerRunState = {
    taskId: 101,
    providerPath: 'worker',
    attempt: 1,
    stage: 'review',
    stageAttempts: 3,
    task: { id: 101, repo: 'o/r', pr: 1, headSha: 'aaa', trigger: 'auto', verdicts: true },
  };
  const healthyState: WorkerRunState = {
    taskId: 102,
    providerPath: 'worker',
    attempt: 1,
    stage: 'prepare',
    stageAttempts: 0,
    task: { id: 102, repo: 'o/r', pr: 2, headSha: 'bbb', trigger: 'auto', verdicts: true },
  };
  runs.set(101, { state_json: JSON.stringify(poisonState), updated_at: 1000 });
  runs.set(102, { state_json: JSON.stringify(healthyState), updated_at: 2000 });

  const ordered = [...runs.entries()].sort((a, b) => a[1].updated_at - b[1].updated_at);
  let advancedTaskId = 0;
  for (const [taskId, row] of ordered) {
    const st = JSON.parse(row.state_json) as WorkerRunState;
    const decision = prepareWorkerStageAttempt(st);
    if (decision.action === 'abort') {
      runs.delete(taskId);
      failedResults.push({ taskId, reason: decision.reason });
      continue;
    }
    runs.set(taskId, { state_json: JSON.stringify(decision.state), updated_at: Date.now() });
    advancedTaskId = taskId;
    break;
  }

  assert.equal(runs.has(101), false, 'poison-pill task is removed from worker_runs');
  assert.equal(failedResults.length, 1);
  assert.match(failedResults[0]!.reason, /aborted repeatedly/);
  assert.equal(advancedTaskId, 102, 'subsequent queued task is not starved');
  assert.equal((JSON.parse(runs.get(102)!.state_json) as WorkerRunState).stageAttempts, 1);
});

test('runGitHubAgentWithUsage finalizes with a tool-less wrap-up call when maxSteps ends on tool-calls', async () => {
  const { gh } = makeMockGh({
    'GET /repos/o/r/contents/src/a.ts?ref=head123': 'export const ok = true;\n',
  });

  let calls = 0;
  let wrapUpToolsCount = -1;
  let wrapUpHasLimitNotice = false;

  const fakeModel = {
    specificationVersion: 'v3',
    provider: 'mock',
    modelId: 'mock-model',
    supportedUrls: {},
    doGenerate: async (opts: { tools?: unknown[]; prompt?: Array<{ role: string; content: unknown }> }) => {
      calls++;
      if (calls <= 2) {
        return {
          content: [
            {
              type: 'tool-call',
              toolCallId: `tc_${calls}`,
              toolName: calls === 1 ? 'list_dir' : 'read_file',
              input: calls === 1 ? JSON.stringify({ path: 'src' }) : JSON.stringify({ path: 'src/a.ts' }),
            },
          ],
          finishReason: { unified: 'tool-calls', raw: 'tool_use' },
          usage: {
            inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 20, text: 20, reasoning: 0 },
          },
          warnings: [],
        };
      }
      wrapUpToolsCount = Array.isArray(opts.tools) ? opts.tools.length : 0;
      wrapUpHasLimitNotice = JSON.stringify(opts.prompt || []).includes('reached the tool step limit');
      return {
        content: [{ type: 'text', text: JSON.stringify({ summary: 'Wrapped up cleanly.' }) }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 150, noCache: 150, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 30, text: 30, reasoning: 0 },
        },
        warnings: [],
      };
    },
  };

  const res = await runGitHubAgentWithUsage<{ summary: string }>({
    gh,
    repo: 'o/r',
    head: 'head123',
    diff: 'diff --git a/src/a.ts b/src/a.ts\n+export const ok = true;\n',
    treePaths: ['src/a.ts'],
    env: {},
    model: 'openai:mock-model',
    prompt: 'Review this PR.',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['summary'],
      properties: { summary: { type: 'string' } },
    },
    maxSteps: 2,
    modelOverride: fakeModel as never,
  });

  assert.equal(calls, 3, '2 tool steps + 1 wrap-up call');
  assert.equal(wrapUpToolsCount, 0, 'wrap-up call must omit tools');
  assert.equal(wrapUpHasLimitNotice, true, 'wrap-up prompt must instruct the model to finalize');
  assert.equal(res.output.summary, 'Wrapped up cleanly.');
  assert.equal(res.toolCalls, 2);
  assert.equal(res.apiCalls, 1);
  assert.equal(res.usage.inputTokens, 350);
  assert.equal(res.usage.outputTokens, 70);
});

test('runGitHubAgentWithUsage rethrows without wrap-up when output fails for non-tool-calls finishReason', async () => {
  const { gh } = makeMockGh({});
  let calls = 0;

  const fakeModel = {
    specificationVersion: 'v3',
    provider: 'mock',
    modelId: 'mock-model',
    supportedUrls: {},
    doGenerate: async () => {
      calls++;
      return {
        content: [],
        finishReason: { unified: 'length', raw: 'max_tokens' },
        usage: {
          inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, text: 0, reasoning: 0 },
        },
        warnings: [],
      };
    },
  };

  await assert.rejects(
    runGitHubAgentWithUsage<{ summary: string }>({
      gh,
      repo: 'o/r',
      head: 'head123',
      diff: '',
      treePaths: [],
      env: {},
      model: 'openai:mock-model',
      prompt: 'Review this PR.',
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['summary'],
        properties: { summary: { type: 'string' } },
      },
      maxSteps: 2,
      modelOverride: fakeModel as never,
    }),
    /No output generated/i,
  );
  assert.equal(calls, 1, 'should not issue a wrap-up call when finishReason is not tool-calls');
});
