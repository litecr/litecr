import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  parseRepoConfig, loadRepoConfig, matchGlob, pathAllowed, filterDiff, effectivePathFilters, DEFAULT_NOISE_PATH_FILTERS,
  autoReviewSkipReason, matchPathInstructions, formatPathInstructions,
  parseCommand, pauseMarker, lastPauseMarker, pausedFromComments, controlHandledInComments,
} from '../core/repo-config.ts';
import { runTask } from '../core/review.ts';
import { isPaused } from '../core/task.ts';
import { github } from '../core/github.ts';
import { loadConfig } from '../core/config.ts';
import type { GitHubClient, GitHubCommentLike, RunnerConfig } from '../core/types.ts';
import { BOT, makeGitRemote, startFakeGitHub, addComment, type FakeGitHubServer, type GitRemoteFixture } from './fake-github.ts';

interface HttpError extends Error {
  status?: number;
}

const BOT_LOGIN = `${BOT}[bot]`;

test('parseRepoConfig handles empty, valid, normalized, and invalid YAML', () => {
  for (const blank of ['', '   \n# comment only\n']) {
    assert.deepEqual(parseRepoConfig(blank), {
      auto_review: { enabled: true, base_branches: [], ignore_labels: [], labels: [] },
      path_filters: [],
      default_path_filters: true,
      path_instructions: [],
      verify: null,
      diagram: null,
      goalpost_freeze: true,
      wait_for_checks: 0,
    });
  }

  assert.equal(parseRepoConfig('wait_for_checks: true').wait_for_checks, 120);
  assert.equal(parseRepoConfig('wait_for_checks: false').wait_for_checks, 0);
  assert.equal(parseRepoConfig('wait_for_checks: 45').wait_for_checks, 45);
  assert.equal(parseRepoConfig('wait_for_checks: 999').wait_for_checks, 300);
  assert.equal(parseRepoConfig('wait_for_checks: -5').wait_for_checks, 0);

  const cfg = parseRepoConfig(`
auto_review:
  enabled: false
  base_branches:
    - main
    - release/*
  ignore_labels:
    - No-Review
    - WIP
  labels:
    - Ready
path_filters:
  - "!**/package-lock.json"
  - "!dist/**"
  - "src/**"
path_instructions:
  - path: "src/auth/**"
    instructions: "Check authz on every endpoint."
  - path:
      - "migrations/**"
      - "db/*.sql"
    instructions: "Ensure backwards-compatible schema changes."
  - path: ""
    instructions: "ignored empty path"
verify: blocking
`);
  assert.equal(cfg.auto_review.enabled, false);
  assert.deepEqual(cfg.auto_review.base_branches, ['main', 'release/*']);
  assert.deepEqual(cfg.auto_review.ignore_labels, ['no-review', 'wip']);
  assert.deepEqual(cfg.auto_review.labels, ['ready']);
  assert.deepEqual(cfg.path_filters, ['!**/package-lock.json', '!dist/**', 'src/**']);
  assert.deepEqual(cfg.path_instructions, [
    { path: ['src/auth/**'], instructions: 'Check authz on every endpoint.' },
    { path: ['migrations/**', 'db/*.sql'], instructions: 'Ensure backwards-compatible schema changes.' },
  ]);
  assert.equal(cfg.verify, 'blocking');
  assert.equal(cfg.goalpost_freeze, true);
  assert.equal(parseRepoConfig('verify: true').verify, 'all');
  assert.equal(parseRepoConfig('verify: false').verify, 'off');
  assert.equal(parseRepoConfig('verify: bogus').verify, null);
  assert.equal(parseRepoConfig('goalpost_freeze: false').goalpost_freeze, false);
  assert.equal(parseRepoConfig('goalpost_freeze: true').goalpost_freeze, true);
  assert.equal(parseRepoConfig('goalpost_freeze: "no"').goalpost_freeze, true);
  assert.equal(parseRepoConfig('default_path_filters: false').default_path_filters, false);
  assert.equal(parseRepoConfig('default_path_filters: true').default_path_filters, true);

  // effectivePathFilters applies built-in noise exclusions by default and lets repos override them
  const defaults = effectivePathFilters(parseRepoConfig(''));
  assert.deepEqual(defaults, [...DEFAULT_NOISE_PATH_FILTERS]);
  assert.equal(pathAllowed('package-lock.json', defaults), false);
  assert.equal(pathAllowed('web/app.min.js', defaults), false);
  assert.equal(pathAllowed('src/app.ts', defaults), true);
  // Explicit re-include after `!` rules overrides built-in noise filter
  const reinclude = effectivePathFilters(parseRepoConfig('path_filters:\n  - "!dist/**"\n  - "package-lock.json"\n'));
  assert.equal(pathAllowed('package-lock.json', reinclude), true);
  assert.equal(pathAllowed('dist/out.js', reinclude), false);
  // Positive allowlist is preserved verbatim
  const allowlist = effectivePathFilters(parseRepoConfig('path_filters:\n  - "src/**"\n'));
  assert.deepEqual(allowlist, ['src/**']);
  // default_path_filters: false disables built-in exclusions
  assert.deepEqual(effectivePathFilters(parseRepoConfig('default_path_filters: false')), []);

  assert.throws(() => parseRepoConfig('- not-a-mapping'), /mapping/);
  assert.throws(() => parseRepoConfig('auto_review: [unclosed'), /YAML|unexpected|end/i);
  assert.throws(() => parseRepoConfig('a: ' + 'x'.repeat(70 * 1024)), /exceeds/);
});

test('matchGlob and pathAllowed support *, **, ?, negation order, and avoid ReDoS', () => {
  assert.equal(matchGlob('*.js', 'app.js'), true);
  assert.equal(matchGlob('*.js', 'src/app.js'), false);
  assert.equal(matchGlob('**/*.test.js', 'a.test.js'), true);
  assert.equal(matchGlob('**/*.test.js', 'src/deep/a.test.js'), true);
  assert.equal(matchGlob('src/**', 'src/a.js'), true);
  assert.equal(matchGlob('src/**', 'src/a/b/c.js'), true);
  assert.equal(matchGlob('src/**', 'src2/a.js'), false);
  assert.equal(matchGlob('a/**/b', 'a/b'), true);
  assert.equal(matchGlob('a/**/b', 'a/x/y/b'), true);
  assert.equal(matchGlob('a/?.js', 'a/x.js'), true);
  assert.equal(matchGlob('a/?.js', 'a/xy.js'), false);
  assert.equal(matchGlob('./src\\*.ts', 'src/foo.ts'), true);

  // Pathological pattern must finish quickly (linear-time DP).
  const t0 = Date.now();
  assert.equal(matchGlob('*a*a*a*a*a*a*a*a*a*a*a*a*b', 'a'.repeat(80) + 'c'), false);
  assert.ok(Date.now() - t0 < 200);

  // Leading negation => include by default, then exclude, then allow re-include.
  const excl = ['!dist/**', '!*.lock', 'dist/public/**'];
  assert.equal(pathAllowed('src/app.js', excl), true);
  assert.equal(pathAllowed('yarn.lock', excl), false);
  assert.equal(pathAllowed('dist/bundle.js', excl), false);
  assert.equal(pathAllowed('dist/public/index.js', excl), true);

  // Leading positive rule => exclude by default, then include, then exclude.
  const incl = ['src/**', '!src/generated/**'];
  assert.equal(pathAllowed('README.md', incl), false);
  assert.equal(pathAllowed('src/index.js', incl), true);
  assert.equal(pathAllowed('src/generated/types.js', incl), false);
});

test('filterDiff filters normal, deleted, C-quoted, and binary diff sections', () => {
  const diff = [
    'diff --git a/src/app.js b/src/app.js',
    '--- a/src/app.js',
    '+++ b/src/app.js',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    'diff --git a/package-lock.json b/package-lock.json',
    '--- a/package-lock.json',
    '+++ b/package-lock.json',
    '@@ -1 +1 @@',
    '-1',
    '+2',
    'diff --git a/dist/old.js b/dist/old.js',
    'deleted file mode 100644',
    '--- a/dist/old.js',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-bye',
    'diff --git "a/docs/with space.md" "b/docs/with space.md"',
    '--- "a/docs/with space.md"',
    '+++ "b/docs/with space.md"',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    'diff --git a/assets/logo.png b/assets/logo.png',
    'Binary files /dev/null and b/assets/logo.png differ',
    '',
  ].join('\n');

  const out = filterDiff(diff, ['!package-lock.json', '!dist/**', '!assets/**']);
  assert.deepEqual(out.includedFiles, ['src/app.js', 'docs/with space.md']);
  assert.deepEqual(out.excludedFiles, ['package-lock.json', 'dist/old.js', 'assets/logo.png']);
  assert.match(out.diff, /src\/app\.js/);
  assert.match(out.diff, /with space\.md/);
  assert.ok(!out.diff.includes('package-lock.json'));
  assert.ok(!out.diff.includes('dist/old.js'));
  assert.ok(!out.diff.includes('logo.png'));
  assert.ok(out.diff.endsWith('\n'));

  const none = filterDiff(diff, ['!*.js', '!**/*']);
  assert.equal(none.diff, '');
  assert.deepEqual(none.includedFiles, []);
  assert.equal(none.excludedFiles.length, 5);
});

test('autoReviewSkipReason evaluates enabled, base_branches, ignore_labels, and labels', () => {
  const pr = (over: { base?: { ref: string }; labels?: Array<{ name: string }> } = {}) => ({
    base: { ref: 'main' },
    labels: [] as Array<{ name: string }>,
    ...over,
  });
  assert.equal(autoReviewSkipReason(pr(), parseRepoConfig('')), null);
  assert.match(autoReviewSkipReason(pr(), parseRepoConfig('auto_review:\n  enabled: false')) || '', /disabled/);
  assert.match(autoReviewSkipReason(pr({ base: { ref: 'dev' } }), parseRepoConfig('auto_review:\n  base_branches: [main, release/*]')) || '', /base branch dev/);
  assert.equal(autoReviewSkipReason(pr({ base: { ref: 'release/v1' } }), parseRepoConfig('auto_review:\n  base_branches: [main, release/*]')), null);
  assert.match(autoReviewSkipReason(pr({ labels: [{ name: 'No-Review' }] }), parseRepoConfig('auto_review:\n  ignore_labels: [no-review]')) || '', /no-review/);
  assert.match(autoReviewSkipReason(pr({ labels: [{ name: 'bug' }] }), parseRepoConfig('auto_review:\n  labels: [needs-review]')) || '', /missing required label/);
  assert.equal(autoReviewSkipReason(pr({ labels: [{ name: 'Needs-Review' }] }), parseRepoConfig('auto_review:\n  labels: [needs-review]')), null);
});

test('matchPathInstructions and formatPathInstructions match only included files and cap size', () => {
  const cfg = parseRepoConfig(`
path_instructions:
  - path: "src/auth/**"
    instructions: "Check permissions."
  - path: "db/**"
    instructions: "Check indexes."
`);
  const matched = matchPathInstructions(cfg, ['src/auth/login.js', 'README.md']);
  assert.equal(matched.length, 1);
  assert.deepEqual(matched[0]!.path, ['src/auth/**']);
  const text = formatPathInstructions(matched);
  assert.match(text, /src\/auth\/\*\*/);
  assert.match(text, /Check permissions\./);
  assert.ok(!text.includes('Check indexes.'));
});

test('parseCommand recognizes review/pause/resume and ignores quotes, code, and unrelated mentions', () => {
  assert.equal(parseCommand('@my-bot review', 'my-bot'), 'review');
  assert.equal(parseCommand('请帮忙@my-bot pause谢谢', 'my-bot'), 'pause');
  assert.equal(parseCommand('@MY-BOT   RESUME', 'my-bot'), 'resume');
  assert.equal(parseCommand('@my-bot pause\nactually @my-bot resume', 'my-bot'), 'resume');
  assert.equal(parseCommand('> @my-bot pause', 'my-bot'), null);
  assert.equal(parseCommand('use `@my-bot pause` to stop', 'my-bot'), null);
  assert.equal(parseCommand('```\n@my-bot pause\n```', 'my-bot'), null);
  assert.equal(parseCommand('email me at a@my-bot review', 'my-bot'), null);
  assert.equal(parseCommand('@my-bot-2 review', 'my-bot'), null);
  assert.equal(parseCommand('@my-bot review-extra', 'my-bot'), null);
});

test('pause markers trust only bot-authored comments', () => {
  const isBot = (l: string | null | undefined): boolean => String(l || '').toLowerCase() === 'my-bot' || String(l || '').toLowerCase() === 'my-bot[bot]';
  const comments: GitHubCommentLike[] = [
    { author: { login: 'mallory' }, body: pauseMarker(true, 10) },
  ];
  assert.equal(lastPauseMarker(comments, isBot), null);
  assert.equal(pausedFromComments(comments, isBot), false);
  assert.equal(controlHandledInComments(comments, 10, isBot), false);

  comments.push({ author: { login: 'my-bot' }, body: `Paused.\n${pauseMarker(true, 11)}` });
  assert.equal(pausedFromComments(comments, isBot), true);
  assert.equal(controlHandledInComments(comments, 11, isBot), true);

  comments.push({ author: { login: 'mallory' }, body: pauseMarker(false, 12) });
  assert.equal(pausedFromComments(comments, isBot), true);

  comments.push({ author: { login: 'my-bot' }, body: `Resumed.\n${pauseMarker(false, 13)}` });
  assert.equal(pausedFromComments(comments, isBot), false);
});

test('loadRepoConfig reads base ref, falls back to .yaml / defaults on invalid YAML, and rethrows 5xx', async () => {
  const calls: string[] = [];
  const makeGh = (responses: Record<string, () => string>): GitHubClient => (async (_m: string, url: string) => {
    calls.push(url);
    const fn = responses[url];
    if (!fn) { const e: HttpError = new Error('not found'); e.status = 404; throw e; }
    return fn();
  }) as GitHubClient;
  const cfg = await loadRepoConfig(makeGh({
    '/repos/acme/app/contents/.github/review-bot.yaml?ref=base123': () => 'auto_review:\n  enabled: false\n',
  }), 'acme/app', 'base123');
  assert.equal(cfg.auto_review.enabled, false);
  assert.deepEqual(calls, [
    '/repos/acme/app/contents/.github/review-bot.yml?ref=base123',
    '/repos/acme/app/contents/.github/review-bot.yaml?ref=base123',
  ]);

  // Invalid YAML falls back safely to defaults.
  const warnings: string[] = [];
  const bad = await loadRepoConfig(makeGh({
    '/repos/acme/app/contents/.github/review-bot.yml?ref=base123': () => 'auto_review: [broken',
  }), 'acme/app', 'base123', (...a) => warnings.push(a.join(' ')));
  assert.equal(bad.auto_review.enabled, true);
  assert.equal(warnings.length, 1);

  // 502 must propagate so the task retries instead of silently ignoring repo config.
  await assert.rejects(() => loadRepoConfig(makeGh({
    '/repos/acme/app/contents/.github/review-bot.yml?ref=base123': () => { const e: HttpError = new Error('502'); e.status = 502; throw e; },
  }), 'acme/app', 'base123'), /502/);
});

async function withEnv(fn: (env: { git: GitRemoteFixture; gh: FakeGitHubServer; config: RunnerConfig }) => Promise<void>): Promise<void> {
  const git = makeGitRemote();
  const gh = await startFakeGitHub({ head: git.head, bare: git.bare });
  const config = loadConfig({
    BOT_SLUG: BOT, GITHUB_API: gh.api, GITHUB_GIT_BASE: git.gitBase,
    WORK_DIR: path.join(git.root, 'wd'), ANTHROPIC_API_KEY: 'test-model-key', ANTHROPIC_BASE_URL: gh.api,
    REVIEW_AUTHORS: 'alice',
  });
  try { await fn({ git, gh, config }); } finally { gh.server.close(); }
}

test('repo config loads from base commit (not PR head), filters diff, and injects path_instructions', () => withEnv(async ({ git, gh, config }) => {
  const sh = (...a: string[]): string => execFileSync('git', a, { cwd: git.work, encoding: 'utf8' }).trim();
  const baseSha = sh('rev-parse', 'main');
  fs.mkdirSync(path.join(git.work, '.github'), { recursive: true });
  fs.writeFileSync(path.join(git.work, '.github', 'review-bot.yml'), 'auto_review:\n  enabled: false\n');
  fs.writeFileSync(path.join(git.work, 'package-lock.json'), '{"lockfileVersion":3}\n');
  sh('add', '.github/review-bot.yml', 'package-lock.json');
  sh('commit', '-qm', 'add lockfile and untrusted head config');
  const head = sh('rev-parse', 'HEAD');
  sh('push', '-q', git.bare, 'HEAD:refs/pull/1/head', '--force');
  gh.s.prs['acme/app#1']!.head.sha = head;
  gh.s.prs['acme/app#1']!.base.sha = baseSha;

  gh.s.files[`${baseSha}:.github/review-bot.yml`] = [
    'path_filters:',
    '  - "!package-lock.json"',
    '  - "!.github/review-bot.yml"',
    'path_instructions:',
    '  - path: "*.js"',
    '    instructions: "Verify exported bindings."',
    '  - path: "package-lock.json"',
    '    instructions: "MUST_NOT_APPEAR"',
  ].join('\n');

  const promptFile = path.join(git.root, 'prompt.txt');
  const diffFile = path.join(git.root, 'diff.txt');
  process.env.FAKE_PROMPT_LOG = promptFile;
  process.env.FAKE_DIFF_LOG = diffFile;
  try {
    const res = await runTask({ id: 1, repo: 'acme/app', pr: 1, trigger: 'auto', headSha: head }, { token: 'inst-token', config });
    assert.equal(res.status, 'done');
    const prompt = fs.readFileSync(promptFile, 'utf8');
    const seenDiff = fs.readFileSync(diffFile, 'utf8');
    assert.match(prompt, /Verify exported bindings\./);
    assert.ok(!prompt.includes('MUST_NOT_APPEAR'));
    assert.match(prompt, /2 files excluded by \.github\/review-bot\.yml path_filters/);
    assert.match(seenDiff, /app\.js/);
    assert.ok(!seenDiff.includes('package-lock.json'));
  } finally {
    delete process.env.FAKE_PROMPT_LOG;
    delete process.env.FAKE_DIFF_LOG;
  }
}));

test('auto_review filter skips auto review when all files excluded or disabled, while @bot review still runs', () => withEnv(async ({ git, gh, config }) => {
  const baseSha = execFileSync('git', ['rev-parse', 'main'], { cwd: git.work, encoding: 'utf8' }).trim();
  gh.s.prs['acme/app#1']!.base.sha = baseSha;
  gh.s.files[`${baseSha}:.github/review-bot.yml`] = 'auto_review:\n  enabled: false\n';

  const autoRes = await runTask({ id: 1, repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head }, { token: 'inst-token', config });
  assert.equal(autoRes.status, 'skipped');
  assert.match(autoRes.reason || '', /disabled/);
  assert.equal(gh.s.reviews['acme/app#1']!.length, 0);

  gh.s.files[`${baseSha}:.github/review-bot.yml`] = 'path_filters:\n  - "!*.js"\n';
  const autoExcluded = await runTask({ id: 2, repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head }, { token: 'inst-token', config });
  assert.equal(autoExcluded.status, 'skipped');
  assert.match(autoExcluded.reason || '', /path_filters/);
  assert.equal(gh.s.reviews['acme/app#1']!.length, 0);

  const cid2 = addComment(gh.s, { body: `@${BOT} review`, at: new Date(Date.now() + 2000) });
  const cmdExcluded = await runTask({ id: 3, repo: 'acme/app', pr: 1, trigger: 'command', commentId: cid2 }, { token: 'inst-token', config });
  assert.equal(cmdExcluded.status, 'done');
  assert.equal(gh.s.reviews['acme/app#1']!.length, 1);
  assert.match(gh.s.reviews['acme/app#1']!.at(-1)!.body, /excluded by `\.github\/review-bot\.yml` `path_filters`/);

  gh.s.files[`${baseSha}:.github/review-bot.yml`] = 'auto_review:\n  enabled: false\n';
  const cid = addComment(gh.s, { body: `@${BOT} review`, at: new Date(Date.now() + 4000) });
  const cmdRes = await runTask({ id: 4, repo: 'acme/app', pr: 1, trigger: 'command', commentId: cid }, { token: 'inst-token', config });
  assert.equal(cmdRes.status, 'done');
  assert.equal(gh.s.reviews['acme/app#1']!.length, 2);
}));

test('pause/resume control tasks toggle auto reviews statelessly and enforce write access', () => withEnv(async ({ git, gh, config }) => {
  const api = github({ token: 'inst-token', api: config.api, userAgent: config.bot });

  const badId = addComment(gh.s, { body: `@${BOT} pause`, login: 'mallory' });
  const badRes = await runTask({ repo: 'acme/app', pr: 1, trigger: 'pause', commentId: badId }, { token: 'inst-token', config });
  assert.equal(badRes.status, 'skipped');
  assert.match(badRes.reason || '', /without write access/);
  addComment(gh.s, { body: pauseMarker(true, 999), login: 'mallory' });
  assert.equal(await isPaused(api, config, 'acme/app', 1), false);

  const stalePauseId = addComment(gh.s, { body: `@${BOT} pause`, login: 'alice', at: new Date(Date.now() - 10_000) });

  const pauseId = addComment(gh.s, { body: `@${BOT} pause`, login: 'alice' });
  const pRes = await runTask({ repo: 'acme/app', pr: 1, trigger: 'pause', commentId: pauseId }, { token: 'inst-token', config });
  assert.equal(pRes.status, 'done');
  assert.equal(pRes.paused, true);
  assert.deepEqual(gh.s.reactions[String(pauseId)]!.map(r => r.content), ['eyes']);
  assert.equal(await isPaused(api, config, 'acme/app', 1), true);

  const dup = await runTask({ repo: 'acme/app', pr: 1, trigger: 'pause', commentId: pauseId }, { token: 'inst-token', config });
  assert.equal(dup.status, 'skipped');
  assert.match(dup.reason || '', /already handled/);

  const autoSkipped = await runTask({ id: 1, repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head }, { token: 'inst-token', config });
  assert.equal(autoSkipped.status, 'skipped');
  assert.equal(autoSkipped.reason, 'paused');
  assert.equal(gh.s.reviews['acme/app#1']!.length, 0);

  const cmdId = addComment(gh.s, { body: `@${BOT} review`, login: 'alice' });
  const cmdRes = await runTask({ id: 2, repo: 'acme/app', pr: 1, trigger: 'command', commentId: cmdId }, { token: 'inst-token', config });
  assert.equal(cmdRes.status, 'done');
  assert.equal(gh.s.reviews['acme/app#1']!.length, 1);

  const pauseBotConfirm = Object.values(gh.s.comments).find(c => c.user.login === BOT_LOGIN && c.body.includes(`comment=${pauseId}`));
  assert.ok(pauseBotConfirm);
  const beforeConfirm = new Date(Date.parse(pauseBotConfirm.created_at) - 5000);
  const resumeId = addComment(gh.s, { body: `@${BOT} resume`, login: 'alice', at: beforeConfirm });
  const rRes = await runTask({ repo: 'acme/app', pr: 1, trigger: 'resume', commentId: resumeId }, { token: 'inst-token', config });
  assert.equal(rRes.status, 'done');
  assert.equal(rRes.paused, false);
  assert.equal(await isPaused(api, config, 'acme/app', 1), false);
  assert.ok(Object.values(gh.s.comments).some(c => c.user.login === BOT_LOGIN && c.body.includes(`comment=${resumeId}`)));

  const staleRes = await runTask({ repo: 'acme/app', pr: 1, trigger: 'pause', commentId: stalePauseId }, { token: 'inst-token', config });
  assert.equal(staleRes.status, 'skipped');
  assert.match(staleRes.reason || '', /superseded/);
  assert.equal(await isPaused(api, config, 'acme/app', 1), false);
}));
