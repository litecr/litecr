import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { diffLines, parseResult, reviewBody, runTask } from '../core/review.js';
import { loadConfig } from '../core/config.js';
import { BOT, makeGitRemote, startFakeGitHub, addComment } from './fake-github.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

test('diffLines keeps added and context lines in new-file numbering', () => {
  const diff = ['diff --git a/x.js b/x.js', '--- a/x.js', '+++ b/x.js', '@@ -1,3 +1,4 @@', ' a', '-b', '+B', '+C', ' d',
    'diff --git a/y.js b/y.js', '--- a/y.js', '+++ /dev/null', '@@ -1 +0,0 @@', '-gone'].join('\n');
  const v = diffLines(diff);
  assert.deepEqual([...v['x.js']], [1, 2, 3, 4]);
  assert.equal(v['y.js'], undefined);
});

test('the reviewer gets a minimal environment', async () => {
  const { reviewerEnv } = await import('../core/review.js');
  const env = reviewerEnv({ PATH: '/bin', RUNNER_TOKEN: 's', NOTIFY_WEBHOOK: 'u', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_SESSION_ID: 'x', EXTRA: '1' }, ['EXTRA']);
  assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'EXTRA', 'PATH']);
});

test('parseResult takes structured output, plain JSON or the last fenced block', () => {
  assert.deepEqual(parseResult({ summary: 's', comments: [] }), { summary: 's', comments: [] });
  assert.equal(parseResult('{"summary":"x","comments":[]}').summary, 'x');
  assert.equal(parseResult('a ```json\n{"summary":"1"}``` b ```json\n{"summary":"2","comments":[]}```').summary, '2');
  assert.throws(() => parseResult('nothing'), /no JSON/);
});

test('reviewBody: "No issues found" only when there are no findings', () => {
  const cfg = { command: '@bot review' };
  const clean = reviewBody({ head: 'abcdef1234', summary: 'Fine.', comments: [], loose: [] }, cfg);
  assert.match(clean, /^No issues found for abcdef1\.\n\nFine\./);
  assert.match(clean, /Comment `@bot review` to review again/);
  const found = reviewBody({ head: 'abcdef1234', summary: 'Two bugs.', comments: [{}], loose: [{ path: 'z.js', line: 3, body: 'x\ny' }] }, cfg);
  assert.match(found, /^Two bugs\./);
  assert.match(found, /Findings outside the diff\*\*\n- `z\.js:3` x y/);
});

async function setup(t, opts = {}) {
  const git = makeGitRemote();
  const gh = await startFakeGitHub({ head: git.head, ...opts });
  t.after(() => { gh.server.close(); fs.rmSync(git.root, { recursive: true, force: true }); });
  const config = loadConfig({ BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase, WORK_DIR: path.join(git.root, 'work-dir'),
    CLAUDE_BIN: path.join(here, 'fake-claude.mjs'), REVIEW_AUTHORS: opts.authors || '', REVIEWER_ENV: 'FAKE_REVIEW,FAKE_CLAUDE_FAIL' });
  return { git, gh, config, run: task => runTask(task, { token: 'inst-token', config }) };
}

test('auto review posts one COMMENT review per head, inline where the diff allows', async t => {
  const { gh, git, run } = await setup(t);
  const r = await run({ repo: 'acme/app', pr: 1, trigger: 'auto' });
  assert.equal(r.status, 'done');
  const [rev] = gh.s.reviews['acme/app#1'];
  assert.equal(rev.event, 'COMMENT');
  assert.equal(rev.commit_id, git.head);
  assert.deepEqual(rev.comments.map(c => [c.path, c.line, c.side]), [['app.js', 2, 'RIGHT']]);
  assert.match(rev.body, /Findings outside the diff/);
  assert.equal((await run({ repo: 'acme/app', pr: 1, trigger: 'auto' })).reason, 'head already reviewed');
  assert.equal(gh.s.reviews['acme/app#1'].length, 1);
});

test('auto review skips drafts, closed PRs and authors not allowed', async t => {
  const { gh, run } = await setup(t, { authors: 'bob' });
  assert.match((await run({ repo: 'acme/app', pr: 1, trigger: 'auto' })).reason, /not in REVIEW_AUTHORS/);
  gh.s.prs['acme/app#1'].draft = true;
  assert.equal((await run({ repo: 'acme/app', pr: 1, trigger: 'auto' })).reason, 'draft');
  gh.s.prs['acme/app#1'].state = 'closed';
  assert.equal((await run({ repo: 'acme/app', pr: 1, trigger: 'auto' })).reason, 'closed');
  assert.equal(gh.s.reviews['acme/app#1'].length, 0);
});

test('a clean review says "No issues found"', async t => {
  const { gh, git, run } = await setup(t);
  process.env.FAKE_REVIEW = JSON.stringify({ summary: 'Looks right.', comments: [] });
  t.after(() => delete process.env.FAKE_REVIEW);
  await run({ repo: 'acme/app', pr: 1, trigger: 'auto' });
  assert.match(gh.s.reviews['acme/app#1'][0].body, new RegExp(`^No issues found for ${git.head.slice(0, 7)}\\.`));
});

test('a review command reacts 👀 and re-reviews, once; only from writers', async t => {
  const { gh, run } = await setup(t);
  await run({ repo: 'acme/app', pr: 1, trigger: 'auto' });
  const c = addComment(gh.s, { body: `please @${BOT.toUpperCase()} Review`, at: new Date(Date.now() + 1000) });
  await new Promise(r => setTimeout(r, 1100));
  const r = await run({ repo: 'acme/app', pr: 1, trigger: 'command', commentId: c });
  assert.equal(r.status, 'done');
  assert.equal(gh.s.reviews['acme/app#1'].length, 2);
  assert.deepEqual(gh.s.reactions[c].map(x => x.content), ['eyes']);
  assert.equal((await run({ repo: 'acme/app', pr: 1, trigger: 'command', commentId: c })).reason, 'command already answered');
  const bad = addComment(gh.s, { body: `@${BOT} review`, login: 'mallory', at: new Date(Date.now() + 5000) });
  assert.match((await run({ repo: 'acme/app', pr: 1, trigger: 'command', commentId: bad })).reason, /without write access/);
  assert.equal(gh.s.reviews['acme/app#1'].length, 2);
});

test('a failing model is an error, and nothing is posted', async t => {
  const { gh, run } = await setup(t);
  process.env.FAKE_CLAUDE_FAIL = '1';
  t.after(() => delete process.env.FAKE_CLAUDE_FAIL);
  await assert.rejects(run({ repo: 'acme/app', pr: 1, trigger: 'auto' }), /reviewer exited 3/);
  assert.equal(gh.s.reviews['acme/app#1'].length, 0);
});

test('an auto task for an older head is skipped as superseded', async t => {
  const { gh, run } = await setup(t);
  const r = await run({ repo: 'acme/app', pr: 1, trigger: 'auto', headSha: 'f'.repeat(40) });
  assert.equal(r.reason, 'superseded by a newer head');
  assert.equal(gh.s.reviews['acme/app#1'].length, 0);
});

test('REVIEW_AUTHORS matches logins regardless of case', async t => {
  const { run } = await setup(t, { authors: 'Alice' });
  assert.equal((await run({ repo: 'acme/app', pr: 1, trigger: 'auto' })).status, 'done');
});
