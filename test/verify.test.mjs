import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  parseVerifyMode, resolveVerifyMode, selectVerifyCandidates,
  formatVerifyCandidates, validateVerifyResult, applyVerifyDecisions,
  computeVerifyBudgetMs,
} from '../core/verify.js';
import { runTask } from '../core/review.js';
import { loadConfig } from '../core/config.js';
import { BOT, makeGitRemote, startFakeGitHub, addComment } from './fake-github.mjs';

const FAKE_CLAUDE = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));

test('parseVerifyMode and resolveVerifyMode handle booleans, strings, and repo-config precedence', () => {
  assert.equal(parseVerifyMode(true), 'all');
  assert.equal(parseVerifyMode(false), 'off');
  assert.equal(parseVerifyMode('all'), 'all');
  assert.equal(parseVerifyMode('ON'), 'all');
  assert.equal(parseVerifyMode('1'), 'all');
  assert.equal(parseVerifyMode('blocking'), 'blocking');
  assert.equal(parseVerifyMode('off'), 'off');
  assert.equal(parseVerifyMode('0'), 'off');
  assert.equal(parseVerifyMode(''), null);
  assert.equal(parseVerifyMode('invalid'), null);
  assert.equal(parseVerifyMode(null), null);

  assert.equal(resolveVerifyMode({ verify: 'off' }, { verify: null }), 'off');
  assert.equal(resolveVerifyMode({ verify: 'all' }, { verify: null }), 'all');
  assert.equal(resolveVerifyMode({ verify: 'all' }, { verify: 'off' }), 'off');
  assert.equal(resolveVerifyMode({ verify: 'all' }, { verify: 'blocking' }), 'blocking');
  assert.equal(resolveVerifyMode({ verify: 'off' }, { verify: 'all' }), 'all');
});

test('selectVerifyCandidates filters by scope, enforces cap, and formatVerifyCandidates fences nested backticks', () => {
  const comments = [
    { path: 'a.js', start_line: null, line: 10, severity: 'blocking', body: '**[P1] bug**\n```js\nx()\n```', suggestion: 'y()', agent_prompt: 'Fix a.js:10.' },
    { path: 'b.js', start_line: 2, line: 5, severity: 'note', body: '**[P3] nit**', suggestion: null, agent_prompt: null },
  ];
  assert.deepEqual(selectVerifyCandidates(comments, 'off'), []);

  const blockingOnly = selectVerifyCandidates(comments, 'blocking');
  assert.equal(blockingOnly.length, 1);
  assert.equal(blockingOnly[0].id, 1);
  assert.equal(blockingOnly[0].index, 0);

  const all = selectVerifyCandidates(comments, 'all');
  assert.equal(all.length, 2);
  const text = formatVerifyCandidates(all);
  assert.match(text, /### Candidate #1\n- location: `a\.js:10`\n- severity: blocking/);
  assert.match(text, /````markdown\n\*\*\[P1\] bug\*\*\n```js\nx\(\)\n```\n````/);
  assert.match(text, /- suggestion \(exact replacement for targeted lines\):\n```text\ny\(\)\n```/);
  assert.match(text, /- agent_prompt:\n```text\nFix a\.js:10\.\n```/);
  assert.match(text, /### Candidate #2\n- location: `b\.js:2-5`\n- severity: note/);

  // Cap at 50 candidates
  const many = Array.from({ length: 60 }, (_, i) => ({ path: 'a.js', line: i + 1, severity: 'blocking', body: `bug ${i}` }));
  assert.equal(selectVerifyCandidates(many, 'all').length, 50);
});

test('applyVerifyDecisions handles keep, downgrade, drop, drop_suggestion, fail-open missing IDs, and all-dropped summary', () => {
  const parsed = {
    summary: 'Found 4 issues.',
    comments: [
      { path: 'a.js', line: 1, severity: 'blocking', body: '**[P1] real**', suggestion: 'bad()', agent_prompt: 'Keep prompt' },
      { path: 'a.js', line: 2, severity: 'blocking', body: '**[P2] overstated**', suggestion: 'ok()', agent_prompt: null },
      { path: 'a.js', line: 3, severity: 'blocking', body: '**[P1] false positive**', suggestion: null, agent_prompt: null },
      { path: 'a.js', line: 4, severity: 'blocking', body: '**[P2] omitted by verifier**', suggestion: null, agent_prompt: null },
      { path: 'b.js', line: 5, severity: 'note', body: '**[P3] passthrough note**', suggestion: null, agent_prompt: null },
    ],
    previous: [],
    validation: 'First pass read a.js.',
  };
  const candidates = selectVerifyCandidates(parsed.comments, 'blocking');
  const { result, stats } = applyVerifyDecisions(parsed, {
    decisions: [
      { id: 1, verdict: 'keep', drop_suggestion: true, reason: 'Bug is real but suggestion misses import.' },
      { id: 2, verdict: 'downgrade', drop_suggestion: false, reason: 'Only a minor edge case.' },
      { id: 3, verdict: 'drop', drop_suggestion: false, reason: 'Guarded by caller.' },
      { id: 99, verdict: 'drop', drop_suggestion: false, reason: 'Out of range ID ignored.' },
    ],
    validation: 'Checked callers of a.js. No code was run.',
  }, candidates);

  assert.deepEqual(stats, { checked: 4, kept: 2, downgraded: 1, dropped: 1, strippedSuggestions: 1, passthrough: 1 });
  assert.equal(result.summary, 'Found 4 issues.');
  assert.equal(result.comments.length, 4);
  // #1 kept, suggestion stripped, agent_prompt preserved
  assert.equal(result.comments[0].severity, 'blocking');
  assert.equal(result.comments[0].suggestion, null);
  assert.equal(result.comments[0].agent_prompt, 'Keep prompt');
  // #2 downgraded to note, suggestion preserved
  assert.equal(result.comments[1].severity, 'note');
  assert.equal(result.comments[1].suggestion, 'ok()');
  // #4 omitted by verifier -> fail-open kept
  assert.equal(result.comments[2].line, 4);
  assert.equal(result.comments[2].severity, 'blocking');
  // #5 note -> passed through untouched
  assert.equal(result.comments[3].path, 'b.js');
  assert.equal(result.validation, 'First pass read a.js.\nVerifier: Checked callers of a.js. No code was run.');

  // All dropped clears stale first-pass summary so "No issues found" does not contradict it.
  const one = { summary: 'Found 1 critical bug.', comments: [parsed.comments[2]], previous: [], validation: 'Read a.js.' };
  const c1 = selectVerifyCandidates(one.comments, 'all');
  const allDropped = applyVerifyDecisions(one, {
    decisions: [{ id: 1, verdict: 'drop', drop_suggestion: false, reason: 'False positive.' }],
    validation: 'Confirmed safe.',
  }, c1);
  assert.equal(allDropped.result.comments.length, 0);
  assert.equal(allDropped.result.summary, '');
  assert.match(allDropped.result.validation, /Verifier: Confirmed safe\./);

  assert.throws(() => validateVerifyResult({}), /invalid decisions/);
  assert.throws(() => validateVerifyResult(null), /invalid decisions/);
});

test('runTask runs independent read-only verifier, applies decisions, uses REVIEW_VERIFY_MODEL, and skips on clean PRs', async t => {
  const git = makeGitRemote();
  const gh = await startFakeGitHub({ head: git.head, bare: git.bare });
  t.after(() => { gh.server.close(); fs.rmSync(git.root, { recursive: true, force: true }); });
  const promptLog = path.join(git.root, 'prompts.log');
  const modelLog = path.join(git.root, 'verify-model.log');
  const config = loadConfig({
    BOT_SLUG: BOT,
    GITHUB_API: gh.api,
    GITHUB_GIT_BASE: git.gitBase,
    WORK_DIR: path.join(git.root, 'work'),
    CLAUDE_BIN: FAKE_CLAUDE,
    REVIEW_AUTHORS: 'alice',
    REVIEW_MODEL: 'claude-main',
    REVIEW_VERIFY: 'all',
    REVIEW_VERIFY_MODEL: 'claude-verifier',
    REVIEWER_ENV: 'FAKE_REVIEW,FAKE_VERIFY,FAKE_PROMPT_LOG,FAKE_VERIFY_MODEL_LOG',
  });

  process.env.FAKE_PROMPT_LOG = promptLog;
  process.env.FAKE_VERIFY_MODEL_LOG = modelLog;
  t.after(() => {
    delete process.env.FAKE_PROMPT_LOG;
    delete process.env.FAKE_VERIFY_MODEL_LOG;
    delete process.env.FAKE_REVIEW;
    delete process.env.FAKE_VERIFY;
  });

  // 1) Clean PR (0 candidates) skips verifier completely (only 1 claude invocation).
  process.env.FAKE_REVIEW = JSON.stringify({ summary: 'Clean.', comments: [], previous: [], validation: 'Read app.js.' });
  const outClean = await runTask({ id: 1, repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head }, { token: 'inst-token', config });
  assert.equal(outClean.status, 'done');
  assert.equal(outClean.verdict, 'clean');
  const cleanPrompts = fs.readFileSync(promptLog, 'utf8').split('\n=====\n').filter(Boolean);
  assert.equal(cleanPrompts.length, 1);

  // 2) Findings trigger independent read-only verifier with REVIEW_VERIFY_MODEL.
  fs.rmSync(promptLog);
  process.env.FAKE_REVIEW = JSON.stringify({
    summary: 'Found two issues.',
    comments: [
      {
        path: 'app.js', start_line: null, line: 1, severity: 'blocking',
        body: '**[P1] false positive**\n\nNot actually reachable.',
        suggestion: 'const x = 0;', agent_prompt: null,
      },
      {
        path: 'app.js', start_line: null, line: 2, severity: 'blocking',
        body: '**[P2] overstated edge case**\n\nMinor edge case.',
        suggestion: 'const b = broken_ident;', agent_prompt: 'Check app.js:2 carefully.',
      },
    ],
    previous: [],
    validation: 'Read app.js.',
  });
  process.env.FAKE_VERIFY = JSON.stringify({
    decisions: [
      { id: 1, verdict: 'drop', drop_suggestion: false, reason: 'Reachability disproved in app.js.' },
      { id: 2, verdict: 'downgrade', drop_suggestion: true, reason: 'Minor note; broken_ident is undefined.' },
    ],
    validation: 'Checked app.js lines 1-3. No code was run.',
  });

  const cmtId = addComment(gh.s, { body: `@${BOT} review` });
  const out = await runTask({ id: 2, repo: 'acme/app', pr: 1, trigger: 'command', commentId: cmtId, headSha: git.head }, { token: 'inst-token', config });
  assert.equal(out.status, 'done');
  // Blocking #1 dropped and #2 downgraded to note -> verdict is notes (not blocking)
  assert.equal(out.verdict, 'notes');
  assert.equal(fs.readFileSync(modelLog, 'utf8').trim(), 'claude-verifier');

  const rev = gh.s.reviews['acme/app#1'][1];
  assert.equal(rev.comments.length, 1);
  assert.equal(rev.comments[0].line, 2);
  assert.ok(!rev.comments[0].body.includes('```suggestion'), 'bad suggestion was stripped by verifier');
  assert.match(rev.comments[0].body, /Prompt for AI agents/, 'agent_prompt survived suggestion strip');
  assert.match(rev.body, /Verifier: Checked app\.js lines 1-3/);
});

test('runTask posts clean "No issues found" when verifier drops all first-pass findings', async t => {
  const git = makeGitRemote();
  const gh = await startFakeGitHub({ head: git.head, bare: git.bare });
  t.after(() => { gh.server.close(); fs.rmSync(git.root, { recursive: true, force: true }); });
  const config = loadConfig({
    BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase,
    WORK_DIR: path.join(git.root, 'work'), CLAUDE_BIN: FAKE_CLAUDE, REVIEW_AUTHORS: 'alice',
    REVIEW_VERIFY: 'all', REVIEWER_ENV: 'FAKE_REVIEW,FAKE_VERIFY',
  });
  process.env.FAKE_REVIEW = JSON.stringify({
    summary: 'Found 1 blocking bug in app.js.',
    comments: [{ path: 'app.js', start_line: null, line: 2, severity: 'blocking', body: '**[P1] wrong claim**', suggestion: null, agent_prompt: null }],
    previous: [],
    validation: 'Read app.js.',
  });
  process.env.FAKE_VERIFY = JSON.stringify({
    decisions: [{ id: 1, verdict: 'drop', drop_suggestion: false, reason: 'False positive.' }],
    validation: 'Verified app.js safe.',
  });
  t.after(() => { delete process.env.FAKE_REVIEW; delete process.env.FAKE_VERIFY; });

  const out = await runTask({ id: 1, repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head }, { token: 'inst-token', config });
  assert.equal(out.status, 'done');
  assert.equal(out.verdict, 'clean');
  const rev = gh.s.reviews['acme/app#1'][0];
  assert.equal(rev.comments.length, 0);
  assert.match(rev.body, /^No issues found for /);
  assert.ok(!rev.body.includes('Found 1 blocking bug'), 'stale first-pass summary cleared');
  assert.match(rev.body, /Verifier: Verified app\.js safe\./);
});

test('runTask fails safe to first-pass findings when verifier fails', async t => {
  const git = makeGitRemote();
  const gh = await startFakeGitHub({ head: git.head, bare: git.bare });
  t.after(() => { gh.server.close(); fs.rmSync(git.root, { recursive: true, force: true }); });
  const config = loadConfig({
    BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase,
    WORK_DIR: path.join(git.root, 'work'), CLAUDE_BIN: FAKE_CLAUDE, REVIEW_AUTHORS: 'alice',
    REVIEW_VERIFY: 'all', REVIEWER_ENV: 'FAKE_REVIEW,FAKE_VERIFY_FAIL',
  });
  process.env.FAKE_REVIEW = JSON.stringify({
    summary: 'Initial finding.',
    comments: [{ path: 'app.js', start_line: null, line: 2, severity: 'blocking', body: '**[P1] real bug**', suggestion: null, agent_prompt: null }],
    previous: [],
    validation: 'Read app.js.',
  });
  process.env.FAKE_VERIFY_FAIL = '1';
  t.after(() => { delete process.env.FAKE_REVIEW; delete process.env.FAKE_VERIFY_FAIL; });

  const logs = [];
  const out = await runTask({ id: 1, repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head }, { token: 'inst-token', config, log: (...a) => logs.push(a.join(' ')) });
  assert.equal(out.status, 'done');
  assert.equal(out.verdict, 'blocking');
  assert.equal(gh.s.reviews['acme/app#1'][0].comments.length, 1);
  assert.ok(logs.some(l => /verifier failed, keeping initial findings/.test(l)));
});

test('repo config verify toggle overrides runner REVIEW_VERIFY from base commit', async t => {
  const git = makeGitRemote();
  const gh = await startFakeGitHub({ head: git.head, bare: git.bare });
  t.after(() => { gh.server.close(); fs.rmSync(git.root, { recursive: true, force: true }); });
  const baseSha = execFileSync('git', ['-C', git.bare, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim();
  gh.s.prs['acme/app#1'].base.sha = baseSha;
  const promptLog = path.join(git.root, 'prompts.log');

  process.env.FAKE_PROMPT_LOG = promptLog;
  process.env.FAKE_REVIEW = JSON.stringify({
    summary: 'Found one.',
    comments: [{ path: 'app.js', start_line: null, line: 2, severity: 'blocking', body: '**[P1] candidate**', suggestion: null, agent_prompt: null }],
    previous: [],
    validation: 'Read app.js.',
  });
  t.after(() => { delete process.env.FAKE_PROMPT_LOG; delete process.env.FAKE_REVIEW; });

  // 1) Runner REVIEW_VERIFY=all, repo base config sets verify: false -> verifier skipped (1 prompt)
  gh.s.files[`${baseSha}:.github/review-bot.yml`] = 'verify: false\n';
  const cfgOn = loadConfig({
    BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase,
    WORK_DIR: path.join(git.root, 'w1'), CLAUDE_BIN: FAKE_CLAUDE, REVIEW_AUTHORS: 'alice',
    REVIEW_VERIFY: 'all', REVIEWER_ENV: 'FAKE_REVIEW,FAKE_PROMPT_LOG',
  });
  await runTask({ id: 1, repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head }, { token: 'inst-token', config: cfgOn });
  assert.equal(fs.readFileSync(promptLog, 'utf8').split('\n=====\n').filter(Boolean).length, 1);

  // 2) Runner REVIEW_VERIFY=off, repo base config sets verify: true -> verifier runs (2 prompts)
  fs.rmSync(promptLog);
  gh.s.files[`${baseSha}:.github/review-bot.yml`] = 'verify: true\n';
  const cfgOff = loadConfig({
    BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase,
    WORK_DIR: path.join(git.root, 'w2'), CLAUDE_BIN: FAKE_CLAUDE, REVIEW_AUTHORS: 'alice',
    REVIEW_VERIFY: 'off', REVIEWER_ENV: 'FAKE_REVIEW,FAKE_PROMPT_LOG',
  });
  const cmtId = addComment(gh.s, { body: `@${BOT} review` });
  await runTask({ id: 2, repo: 'acme/app', pr: 1, trigger: 'command', commentId: cmtId, headSha: git.head }, { token: 'inst-token', config: cfgOff });
  assert.equal(fs.readFileSync(promptLog, 'utf8').split('\n=====\n').filter(Boolean).length, 2);
});

test('computeVerifyBudgetMs caps verifier within overall REVIEW_TIMEOUT_MS and skips when exhausted', () => {
  const min = 60 * 1000;
  // Default: 40m total, 10m verifier cap
  assert.equal(computeVerifyBudgetMs({ timeoutMs: 40 * min, verifyTimeoutMs: 10 * min }, 5 * min), 10 * min);
  // First pass took 38m -> only 2m left, verifier capped to 2m
  assert.equal(computeVerifyBudgetMs({ timeoutMs: 40 * min, verifyTimeoutMs: 10 * min }, 38 * min), 2 * min);
  // First pass took 39m50s -> < 15s left -> skip verifier
  assert.equal(computeVerifyBudgetMs({ timeoutMs: 40 * min, verifyTimeoutMs: 10 * min }, 39 * min + 50_000), 0);
  // Oversized verifyTimeoutMs (60m) is still bounded by total timeoutMs (40m)
  assert.equal(computeVerifyBudgetMs({ timeoutMs: 40 * min, verifyTimeoutMs: 60 * min }, 10 * min), 30 * min);
  // Elapsed exceeds total -> 0
  assert.equal(computeVerifyBudgetMs({ timeoutMs: 40 * min, verifyTimeoutMs: 10 * min }, 41 * min), 0);
});

test('applyVerifyDecisions keeps summary when earlier findings remain open even if all new findings are dropped', () => {
  const parsed = {
    summary: 'Earlier auth bug is still present.',
    comments: [{ path: 'a.js', line: 10, severity: 'blocking', body: '**[P1] false positive**' }],
    previous: [{ ref: 1, status: 'still_present', note: 'Still unguarded.' }],
    validation: 'Read a.js.',
  };
  const candidates = selectVerifyCandidates(parsed.comments, 'all');
  const dropAll = { decisions: [{ id: 1, verdict: 'drop', drop_suggestion: false, reason: 'fp' }], validation: 'Checked.' };

  // Inferred from parsed.previous
  const keptByInferred = applyVerifyDecisions(parsed, dropAll, candidates);
  assert.equal(keptByInferred.result.comments.length, 0);
  assert.equal(keptByInferred.result.summary, 'Earlier auth bug is still present.');

  // Explicit hasOpenPrevious: true (e.g. unanswered/overflow/unlistedOpen) keeps summary even when parsed.previous is empty
  const keptByFlag = applyVerifyDecisions({ ...parsed, previous: [] }, dropAll, candidates, { hasOpenPrevious: true });
  assert.equal(keptByFlag.result.summary, 'Earlier auth bug is still present.');

  // When all previous findings are fixed and hasOpenPrevious is false, summary IS cleared
  const clearedWhenClean = applyVerifyDecisions(
    { ...parsed, previous: [{ ref: 1, status: 'fixed', note: 'Fixed.' }] },
    dropAll, candidates, { hasOpenPrevious: false },
  );
  assert.equal(clearedWhenClean.result.summary, '');
});

test('runTask keeps summary when follow-up has open previous finding and skips verifier when timeout budget is exhausted', async t => {
  const git = makeGitRemote();
  const gh = await startFakeGitHub({ head: git.head, bare: git.bare });
  t.after(() => { gh.server.close(); fs.rmSync(git.root, { recursive: true, force: true }); });
  const promptLog = path.join(git.root, 'prompts.log');
  const logs = [];

  process.env.FAKE_PROMPT_LOG = promptLog;
  t.after(() => {
    delete process.env.FAKE_PROMPT_LOG;
    delete process.env.FAKE_REVIEW;
    delete process.env.FAKE_VERIFY;
    delete process.env.FAKE_FIRST_PASS_DELAY_MS;
  });

  // Round 1: post one blocking finding (no verifier) so Round 2 has an open earlier thread.
  const cfgNoVerify = loadConfig({
    BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase,
    WORK_DIR: path.join(git.root, 'w1'), CLAUDE_BIN: FAKE_CLAUDE, REVIEW_AUTHORS: 'alice',
    REVIEW_VERIFY: 'off', REVIEWER_ENV: 'FAKE_REVIEW,FAKE_PROMPT_LOG',
  });
  process.env.FAKE_REVIEW = JSON.stringify({
    summary: 'Initial bug found.',
    comments: [{ path: 'app.js', start_line: null, line: 2, severity: 'blocking', body: '**[P1] real bug**', suggestion: null, agent_prompt: null }],
    previous: [],
    validation: 'Read app.js.',
  });
  await runTask({ id: 1, repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head }, { token: 'inst-token', config: cfgNoVerify });

  // Round 2: earlier finding is still_present; 1 new finding is dropped by verifier -> summary must NOT be cleared.
  const cfgVerify = loadConfig({
    BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase,
    WORK_DIR: path.join(git.root, 'w2'), CLAUDE_BIN: FAKE_CLAUDE, REVIEW_AUTHORS: 'alice',
    REVIEW_VERIFY: 'all', REVIEWER_ENV: 'FAKE_REVIEW,FAKE_VERIFY,FAKE_PROMPT_LOG,FAKE_FIRST_PASS_DELAY_MS',
  });
  process.env.FAKE_REVIEW = JSON.stringify({
    summary: 'The earlier real bug is still present on app.js:2.',
    comments: [{ path: 'app.js', start_line: null, line: 1, severity: 'blocking', body: '**[P1] false positive**', suggestion: null, agent_prompt: null }],
    previous: [{ ref: 1, status: 'still_present', note: 'Not fixed yet.' }],
    validation: 'Read app.js.',
  });
  process.env.FAKE_VERIFY = JSON.stringify({
    decisions: [{ id: 1, verdict: 'drop', drop_suggestion: false, reason: 'False positive.' }],
    validation: 'Checked app.js:1.',
  });
  const cmt2 = addComment(gh.s, { body: `@${BOT} review` });
  const out2 = await runTask({ id: 2, repo: 'acme/app', pr: 1, trigger: 'command', commentId: cmt2, headSha: git.head }, { token: 'inst-token', config: cfgVerify });
  assert.equal(out2.status, 'done');
  assert.equal(out2.verdict, 'blocking');
  const rev2 = gh.s.reviews['acme/app#1'][1];
  assert.equal(rev2.comments.length, 0);
  assert.match(rev2.body, /The earlier real bug is still present/);
  assert.ok(!rev2.body.includes('No issues found'));

  // Round 3: first pass consumes > 3/4 of timeoutMs -> remaining < minBudget on both fast Linux and Windows -> verifier skipped cleanly.
  fs.rmSync(promptLog);
  process.env.FAKE_FIRST_PASS_DELAY_MS = '3900';
  process.env.FAKE_REVIEW = JSON.stringify({
    summary: 'Budget test finding.',
    comments: [{ path: 'app.js', start_line: null, line: 2, severity: 'blocking', body: '**[P1] budget check**', suggestion: null, agent_prompt: null }],
    previous: [{ ref: 1, status: 'fixed', note: 'Fixed.' }],
    validation: 'Read app.js.',
  });
  const cfgTight = loadConfig({
    BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase,
    WORK_DIR: path.join(git.root, 'w3'), CLAUDE_BIN: FAKE_CLAUDE, REVIEW_AUTHORS: 'alice',
    REVIEW_VERIFY: 'all', REVIEW_TIMEOUT_MS: '5000', REVIEW_VERIFY_TIMEOUT_MS: '5000',
    REVIEWER_ENV: 'FAKE_REVIEW,FAKE_VERIFY,FAKE_PROMPT_LOG,FAKE_FIRST_PASS_DELAY_MS',
  });
  const cmt3 = addComment(gh.s, { body: `@${BOT} review` });
  const out3 = await runTask(
    { id: 3, repo: 'acme/app', pr: 1, trigger: 'command', commentId: cmt3, headSha: git.head },
    { token: 'inst-token', config: cfgTight, log: (...a) => logs.push(a.join(' ')) },
  );
  assert.equal(out3.status, 'done');
  assert.equal(fs.readFileSync(promptLog, 'utf8').split('\n=====\n').filter(Boolean).length, 1);
  assert.ok(logs.some(l => /skipped, insufficient remaining timeout budget/.test(l)));
});

