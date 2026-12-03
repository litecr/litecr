import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { diffHunks, formatSuggestion, anchor, postReview } from '../core/task.ts';
import { runTask } from '../core/review.ts';
import { loadConfig } from '../core/config.ts';
import { BOT, makeGitRemote, startFakeGitHub } from './fake-github.ts';

const FAKE_CLAUDE = fileURLToPath(new URL('./fake-claude.ts', import.meta.url));

const TWO_HUNK_DIFF = [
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

test('diffHunks groups RIGHT-side lines by hunk per file', () => {
  const h = diffHunks(TWO_HUNK_DIFF);
  assert.equal(h['app.js']!.length, 2);
  assert.deepEqual([...h['app.js']![0]!], [1, 2, 3, 4]);
  assert.deepEqual([...h['app.js']![1]!], [21, 22, 23]);
});

test('formatSuggestion handles indentation, trailing newline, deletions, nested backticks, caps, and defang', () => {
  assert.equal(formatSuggestion(null), '');
  assert.equal(formatSuggestion(undefined), '');
  assert.equal(formatSuggestion('  return x;\n'), '```suggestion\n  return x;\n```');
  assert.equal(formatSuggestion('a\r\nb\r\n'), '```suggestion\na\nb\n```');
  // Empty string deletes the line(s); single newline replaces with a blank line.
  assert.equal(formatSuggestion(''), '```suggestion\n```');
  assert.equal(formatSuggestion('\n'), '```suggestion\n\n```');
  assert.equal(formatSuggestion('', { asSuggestion: false }), '');
  // Nested triple backticks use a 4-backtick outer fence.
  assert.equal(formatSuggestion('const md = "```js\\nx\\n```";'), '````suggestion\nconst md = "```js\\nx\\n```";\n````');
  // Marker strings inside suggestions are omitted (never defanged with U+200B into committable code).
  assert.equal(formatSuggestion('// pr-review-bot:v1'), '');
  assert.equal(formatSuggestion('// PR-REVIEW-BOT:V1', { asSuggestion: false }), '');
  // Oversized suggestions are omitted.
  assert.equal(formatSuggestion('a\n'.repeat(45)), '');
  assert.equal(formatSuggestion('x'.repeat(4001)), '');
});

test('anchor attaches single-line and same-hunk multi-line suggestions and safely demotes invalid ranges', () => {
  const res = anchor({
    diff: TWO_HUNK_DIFF,
    summary: 'Findings.',
    comments: [
      // Single-line suggestion
      { path: 'app.js', start_line: null, line: 2, severity: 'blocking', body: '**[P1] wrong sum**\n\nFix.', suggestion: 'const b = a + 2;' },
      // Valid multi-line suggestion within hunk 1
      { path: 'app.js', start_line: 2, line: 3, severity: 'blocking', body: '**[P2] combine**\n\nSimplify.', suggestion: 'const b = a + 2;\nconst c = b + 2;' },
      // start_line === line normalizes to single-line
      { path: 'app.js', start_line: 22, line: 22, severity: 'note', body: '**[P3] magic**\n\nName it.', suggestion: '  return ANSWER;' },
      // Cross-hunk multi-line range (hunk 1 line 2 -> hunk 2 line 22): must NOT emit a committable single-line suggestion
      { path: 'app.js', start_line: 2, line: 22, severity: 'blocking', body: '**[P2] cross-hunk**\n\nRefactor.', suggestion: 'const x = 1;\nreturn x;' },
      // Hand-written suggestion fence on an invalid multi-line range is also disarmed
      { path: 'app.js', start_line: 100, line: 22, severity: 'note', body: '**[P3] bad range**\n\n```suggestion\nfoo()\n```', suggestion: null },
      // Already contains a suggestion fence on a valid single line -> not duplicated
      { path: 'app.js', start_line: null, line: 23, severity: 'note', body: '**[P3] dup**\n\n```suggestion\n}\n```', suggestion: '}' },
      // Hand-written suggestion fence containing the marker is disarmed so U+200B is never committed
      { path: 'app.js', start_line: null, line: 4, severity: 'note', body: '**[P3] marker in fence**\n\n```suggestion\n// pr-review-bot:v1\n```', suggestion: null },
      // Prose mentioning the marker still allows a clean suggestion field
      { path: 'app.js', start_line: null, line: 1, severity: 'note', body: '**[P3] mentions pr-review-bot:v1 in prose**', suggestion: 'const a = 2;' },
      // Off-diff comment falls into loose without a suggestion block
      { path: 'other.js', start_line: null, line: 9, severity: 'note', body: '**[P3] off-diff**', suggestion: 'nope()' },
    ],
  }, 'a'.repeat(40));

  assert.equal(res.comments.length, 8);
  assert.equal(res.loose.length, 1);

  const [single, multi, sameLine, crossHunk, handWritten, alreadyHas, markerFence, markerProse] = res.comments;
  assert.ok(single && multi && sameLine && crossHunk && handWritten && alreadyHas && markerFence && markerProse);
  assert.equal(single.start_line, undefined);
  assert.match(single.body, /\n\n```suggestion\nconst b = a \+ 2;\n```$/);

  assert.equal(multi.start_line, 2);
  assert.equal(multi.start_side, 'RIGHT');
  assert.equal(multi.line, 3);
  assert.match(multi.body, /\n\n```suggestion\nconst b = a \+ 2;\nconst c = b \+ 2;\n```$/);

  assert.equal(sameLine.start_line, undefined);
  assert.match(sameLine.body, /```suggestion\n  return ANSWER;\n```$/);

  assert.equal(crossHunk.start_line, undefined);
  assert.ok(!crossHunk.body.includes('```suggestion'));
  assert.match(crossHunk.body, /\n\n```\nconst x = 1;\nreturn x;\n```$/);

  assert.equal(handWritten.start_line, undefined);
  assert.ok(!handWritten.body.includes('```suggestion'));
  assert.match(handWritten.body, /```\nfoo\(\)\n```/);

  assert.equal(alreadyHas.body.match(/```suggestion/g)?.length, 1);
  assert.ok(!markerFence.body.includes('```suggestion'));
  assert.ok(!markerFence.body.includes('pr-review-bot:v1'));
  assert.match(markerProse.body, /\n\n```suggestion\nconst a = 2;\n```$/);
  assert.ok(!markerProse.body.includes('pr-review-bot:v1'));
  assert.ok(!res.loose[0]!.body.includes('```suggestion'));
});

test('postReview 422 fallbacks handle refused verdicts, refused multi-line ranges, and refused inline comments', async t => {
  const head = 'b'.repeat(40);
  const gh = await startFakeGitHub({ head });
  t.after(() => gh.server.close());
  const { github } = await import('../core/github.ts');
  const client = github({ token: 'inst-token', api: gh.api, userAgent: BOT });
  const cfg = { command: `@${BOT} review` };
  const pr = { number: 1 };

  const makeResult = () => anchor({
    diff: TWO_HUNK_DIFF,
    summary: 'Two issues.',
    comments: [
      { path: 'app.js', start_line: null, line: 2, severity: 'blocking', body: '**[P1] single**', suggestion: 'const b = a + 2;' },
      { path: 'app.js', start_line: 2, line: 3, severity: 'blocking', body: '**[P2] multi**', suggestion: 'const b = 1;\nconst c = 2;' },
    ],
  }, head);

  // 1) Multi-line rejected: keeps REQUEST_CHANGES verdict and single-line suggestion, demotes only the multi-line suggestion.
  gh.s.refuseMultiLine = true;
  await postReview(client, 'acme/app', pr, makeResult(), cfg, { verdicts: true });
  const r1 = gh.s.reviews['acme/app#1']!.at(-1)!;
  assert.equal(r1.event, 'REQUEST_CHANGES');
  assert.equal(r1.comments.length, 2);
  assert.equal(r1.comments[0]!.start_line, undefined);
  assert.match(r1.comments[0]!.body, /```suggestion\nconst b = a \+ 2;\n```/);
  assert.equal(r1.comments[1]!.start_line, undefined);
  assert.ok(!r1.comments[1]!.body.includes('```suggestion'));
  assert.match(r1.comments[1]!.body, /```\nconst b = 1;\nconst c = 2;\n```/);

  // 2) Verdicts rejected: downgrades to COMMENT while preserving multi-line range and suggestion.
  gh.s.refuseMultiLine = false;
  gh.s.refuseVerdicts = true;
  await postReview(client, 'acme/app', pr, makeResult(), cfg, { verdicts: true });
  const r2 = gh.s.reviews['acme/app#1']!.at(-1)!;
  assert.equal(r2.event, 'COMMENT');
  assert.equal(r2.comments[1]!.start_line, 2);
  assert.equal(r2.comments[1]!.start_side, 'RIGHT');
  assert.match(r2.comments[1]!.body, /```suggestion\nconst b = 1;\nconst c = 2;\n```/);

  // 3) Both verdicts and multi-line rejected: falls back to COMMENT + single-line inline comments.
  gh.s.refuseMultiLine = true;
  await postReview(client, 'acme/app', pr, makeResult(), cfg, { verdicts: true });
  const r3 = gh.s.reviews['acme/app#1']!.at(-1)!;
  assert.equal(r3.event, 'COMMENT');
  assert.equal(r3.comments.length, 2);
  assert.equal(r3.comments[1]!.start_line, undefined);
  assert.ok(!r3.comments[1]!.body.includes('```suggestion'));

  // 4) All inline comments rejected: falls back to review body using compact rawBody (no suggestion fences).
  gh.s.refuseInline = true;
  await postReview(client, 'acme/app', pr, makeResult(), cfg, { verdicts: true });
  const r4 = gh.s.reviews['acme/app#1']!.at(-1)!;
  assert.equal(r4.event, 'COMMENT');
  assert.equal(r4.comments.length, 0);
  assert.match(r4.body, /- `app\.js:2` \*\*\[P1\] single\*\*/);
  assert.ok(!r4.body.includes('```suggestion'));
});

test('runTask posts committable single-line and multi-line suggestion blocks end to end', async t => {
  const git = makeGitRemote();
  const gh = await startFakeGitHub({ head: git.head, bare: git.bare });
  t.after(() => { gh.server.close(); fs.rmSync(git.root, { recursive: true, force: true }); });
  const config = loadConfig({
    BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase,
    WORK_DIR: path.join(git.root, 'wd'), CLAUDE_BIN: FAKE_CLAUDE, REVIEW_AUTHORS: 'alice',
    REVIEWER_ENV: 'FAKE_REVIEW',
  });
  process.env.FAKE_REVIEW = JSON.stringify({
    summary: 'Found one multi-line fix.',
    comments: [{
      path: 'app.js',
      start_line: 1,
      line: 2,
      severity: 'blocking',
      body: '**[P1] avoid magic literal**\n\nUse a named constant.',
      suggestion: 'const BASE = 1;\nconst b = BASE + 1;',
    }],
    previous: [],
    validation: 'Read app.js.',
  });
  t.after(() => delete process.env.FAKE_REVIEW);

  const r = await runTask({ id: 1, repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head }, { token: 'inst-token', config });
  assert.equal(r.status, 'done');
  const [rev] = gh.s.reviews['acme/app#1']!;
  assert.ok(rev);
  assert.equal(rev.comments.length, 1);
  assert.equal(rev.comments[0]!.start_line, 1);
  assert.equal(rev.comments[0]!.start_side, 'RIGHT');
  assert.equal(rev.comments[0]!.line, 2);
  assert.equal(rev.comments[0]!.side, 'RIGHT');
  assert.match(rev.comments[0]!.body, /```suggestion\nconst BASE = 1;\nconst b = BASE \+ 1;\n```$/);
});
