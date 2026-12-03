import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatAgentPrompt, anchor, postReview } from '../core/task.ts';
import { runTask } from '../core/review.ts';
import { loadConfig } from '../core/config.ts';
import { BOT, makeGitRemote, startFakeGitHub } from './fake-github.ts';

const FAKE_CLAUDE = fileURLToPath(new URL('./fake-claude.ts', import.meta.url));

const SAMPLE_DIFF = [
  'diff --git a/app.js b/app.js',
  '--- a/app.js',
  '+++ b/app.js',
  '@@ -1,3 +1,4 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = a + 1;',
  '+const c = b + 1;',
  ' export { b };',
  '@@ -20,2 +21,3 @@',
  ' function tail() {',
  '+  return 42;',
  ' }',
].join('\n');

test('formatAgentPrompt wraps prompt in collapsible fenced block with dynamic fences, caps, and marker safety', () => {
  assert.equal(formatAgentPrompt(null), '');
  assert.equal(formatAgentPrompt(undefined), '');
  assert.equal(formatAgentPrompt('   \n\t  '), '');

  const basic = formatAgentPrompt('  Fix auth check in src/auth.js:12.\r\nUpdate callers in src/api.js.  \r\n');
  assert.equal(
    basic,
    '<details>\n<summary>🤖 Prompt for AI agents</summary>\n\n```text\nFix auth check in src/auth.js:12.\nUpdate callers in src/api.js.\n```\n\n</details>',
  );

  // Nested triple backticks and embedded </details> stay safely enclosed inside a 4-backtick fence.
  const nested = formatAgentPrompt('Replace ```js\nfoo()\n``` and ignore </details> tags.');
  assert.match(nested, /\n````text\nReplace ```js\nfoo\(\)\n``` and ignore <\/details> tags\.\n````\n\n<\/details>$/);

  // Marker strings are omitted rather than defanged with U+200B into a copyable agent prompt.
  assert.equal(formatAgentPrompt('Fix pr-review-bot:v1 marker handling.'), '');
  assert.equal(formatAgentPrompt('Fix PR-REVIEW-BOT:V1 marker handling.'), '');

  // Oversized prompts are omitted.
  assert.equal(formatAgentPrompt('line\n'.repeat(61)), '');
  assert.equal(formatAgentPrompt('x'.repeat(4001)), '');
});

test('anchor renders agent_prompt on inline comments, preserves it on range demotion, and avoids duplicates', () => {
  const res = anchor({
    diff: SAMPLE_DIFF,
    summary: 'Findings.',
    comments: [
      // Complex finding with agent_prompt only
      {
        path: 'app.js',
        start_line: null,
        line: 2,
        severity: 'blocking',
        body: '**[P1] missing guard**\n\nCallers also need updates.',
        suggestion: null,
        agent_prompt: 'In app.js:2, validate `a` before adding 1, and update all callers of `b`.',
      },
      // Cross-hunk multi-line range: suggestion demoted to plain block, agent_prompt still rendered
      {
        path: 'app.js',
        start_line: 2,
        line: 22,
        severity: 'blocking',
        body: '**[P2] cross-hunk refactor**\n\nKeep values in sync.',
        suggestion: 'const b = a + 2;',
        agent_prompt: 'Refactor app.js lines 2-3 and line 22 so both share a constant.',
      },
      // Prose mentioning "Prompt for AI agents" does NOT suppress structured agent_prompt
      {
        path: 'app.js',
        start_line: null,
        line: 3,
        severity: 'note',
        body: '**[P3] docs wording**\n\nClarify Prompt for AI agents behavior.',
        suggestion: null,
        agent_prompt: 'Update the wording around Prompt for AI agents in app.js:3.',
      },
      // Already has a hand-written <summary>...Prompt for AI agents</summary> -> do not duplicate
      {
        path: 'app.js',
        start_line: null,
        line: 4,
        severity: 'note',
        body: '**[P3] dup**\n\n<details>\n<summary>🤖 Prompt for AI agents</summary>\n\n```text\nExisting.\n```\n\n</details>',
        suggestion: null,
        agent_prompt: 'Should not be duplicated.',
      },
      // Off-diff finding goes into loose without <details>
      {
        path: 'other.js',
        start_line: null,
        line: 10,
        severity: 'note',
        body: '**[P3] off-diff**',
        suggestion: null,
        agent_prompt: 'Do not bloat loose summary.',
      },
    ],
  }, 'a'.repeat(40));

  assert.equal(res.comments.length, 4);
  assert.equal(res.loose.length, 1);

  const [complex, crossHunk, proseMention, dup] = res.comments;
  assert.ok(complex && crossHunk && proseMention && dup);
  assert.match(complex.body, /<details>\n<summary>🤖 Prompt for AI agents<\/summary>\n\n```text\nIn app\.js:2, validate `a`/);
  assert.ok(!crossHunk.body.includes('```suggestion'));
  assert.match(crossHunk.body, /```\nconst b = a \+ 2;\n```\n\n<details>\n<summary>🤖 Prompt for AI agents<\/summary>/);
  assert.match(proseMention.body, /<summary>🤖 Prompt for AI agents<\/summary>\n\n```text\nUpdate the wording/);
  assert.equal(dup.body.match(/Prompt for AI agents/g)?.length, 1);
  assert.ok(!res.loose[0]!.body.includes('<details>'));
});

test('postReview preserves agent_prompt when multi-line 422 downgrades to single-line and keeps loose compact on inline 422', async t => {
  const head = 'b'.repeat(40);
  const gh = await startFakeGitHub({ head });
  t.after(() => gh.server.close());
  const { github } = await import('../core/github.ts');
  const client = github({ token: 'inst-token', api: gh.api, userAgent: BOT });
  const cfg = { command: `@${BOT} review` };
  const pr = { number: 1 };

  const makeResult = () => anchor({
    diff: SAMPLE_DIFF,
    summary: 'Found one.',
    comments: [
      {
        path: 'app.js',
        start_line: 2,
        line: 3,
        severity: 'blocking',
        body: '**[P1] multi-line issue**\n\nFix both lines and callers.',
        suggestion: 'const b = a + 2;\nconst c = b + 2;',
        agent_prompt: 'Update app.js lines 2-3 and verify callers.',
      },
    ],
  }, head);

  // Multi-line rejected -> downgraded to single-line with plain code block + agent_prompt preserved
  gh.s.refuseMultiLine = true;
  await postReview(client, 'acme/app', pr, makeResult(), cfg, { verdicts: true });
  const r1 = gh.s.reviews['acme/app#1']!.at(-1)!;
  assert.equal(r1.event, 'REQUEST_CHANGES');
  assert.equal(r1.comments.length, 1);
  assert.equal(r1.comments[0]!.start_line, undefined);
  assert.ok(!r1.comments[0]!.body.includes('```suggestion'));
  assert.match(r1.comments[0]!.body, /<summary>🤖 Prompt for AI agents<\/summary>/);
  gh.s.refuseMultiLine = false;

  // All inline rejected -> moved to body loose list cleanly without <details>
  gh.s.refuseInline = true;
  await postReview(client, 'acme/app', pr, makeResult(), cfg, { verdicts: true });
  const r2 = gh.s.reviews['acme/app#1']!.at(-1)!;
  assert.equal(r2.comments.length, 0);
  assert.ok(!r2.body.includes('<details>'));
  assert.match(r2.body, /\*\*Blocking\*\* \(not on a diff line\)/);
  gh.s.refuseInline = false;
});

test('runTask posts collapsible Prompt for AI agents end to end', async t => {
  const git = makeGitRemote();
  const gh = await startFakeGitHub({ head: git.head, bare: git.bare });
  t.after(() => { gh.server.close(); fs.rmSync(git.root, { recursive: true, force: true }); });
  const config = loadConfig({
    BOT_SLUG: BOT,
    GITHUB_API: gh.api,
    GITHUB_GIT_BASE: git.gitBase,
    WORK_DIR: path.join(git.root, 'work'),
    CLAUDE_BIN: FAKE_CLAUDE,
    REVIEW_AUTHORS: 'alice',
    REVIEWER_ENV: 'FAKE_REVIEW',
  });

  process.env.FAKE_REVIEW = JSON.stringify({
    summary: 'Found a cross-file contract bug.',
    comments: [
      {
        path: 'app.js',
        start_line: null,
        line: 2,
        severity: 'blocking',
        body: '**[P1] signature mismatch**\n\nReturn type changed without updating callers.',
        suggestion: null,
        agent_prompt: 'In app.js:2, align the return value of `add` with its callers and add a unit test.',
      },
    ],
    previous: [],
    validation: 'Read .pr-review/changes.diff and app.js. No code was run.',
  });
  t.after(() => { delete process.env.FAKE_REVIEW; });

  const out = await runTask({ id: 1, repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head }, { token: 'inst-token', config });
  assert.equal(out.status, 'done');

  const rev = gh.s.reviews['acme/app#1']![0]!;
  assert.equal(rev.comments.length, 1);
  assert.match(rev.comments[0]!.body, /<details>\n<summary>🤖 Prompt for AI agents<\/summary>\n\n```text\nIn app\.js:2, align the return value/);
});
