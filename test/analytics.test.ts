import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeUnifiedDiff,
  buildReviewRoundMetrics,
  computePrQuality,
  estimateHeuristicComplexity,
  extractPriorityFromBody,
  formatCsvCell,
  parseBotReviewBodyMetrics,
  sanitizeReviewRoundMetrics,
  serializeAnalyticsCsv,
  type AnalyticsResponse,
  type ReviewRoundMetrics,
} from '../core/metrics.ts';
import { eventPrLifecycle } from '../worker/src/events.ts';
import {
  createOAuthSessionCookieValue,
  deriveCsrfToken,
  handleAdmin,
  type AdminHubState,
} from '../worker/src/admin.ts';
import {
  backfillAnalyticsFromGitHub,
  initAnalyticsSchema,
  purgeExpiredAnalytics,
  queryAnalytics,
  recordPrLifecycle,
  recordReviewRound,
  type AnalyticsSqlStorage,
} from '../worker/src/analytics.ts';
import type { WorkerEnvVars } from '../worker/src/util.ts';
import { envDefaultsSnapshot, parseAllowedOwners, settings } from '../worker/src/util.ts';
import { aiSecretStatus } from '../worker/src/secrets.ts';
import { DatabaseSync } from 'node:sqlite';

/** Minimal Cloudflare SqlStorage adapter over Node's built-in DatabaseSync for testing Hub analytics SQL. */
function makeMockSqlStorage(): AnalyticsSqlStorage {
  const db = new DatabaseSync(':memory:');
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const isRead = /^\s*SELECT\b/i.test(query);
      if (isRead) {
        const rows = stmt.all(...(bindings as Array<string | number | null | Uint8Array>)) as T[];
        return { toArray: () => rows };
      }
      stmt.run(...(bindings as Array<string | number | null | Uint8Array>));
      return { toArray: () => [] as T[] };
    },
  } as AnalyticsSqlStorage;
}

function makeAdminEnv(extra: WorkerEnvVars = {}): WorkerEnvVars {
  return {
    BOT_SLUG: 'sayu-bot',
    GITHUB_APP_ID: '12345',
    GITHUB_OAUTH_CLIENT_ID: 'Iv1.test',
    GITHUB_OAUTH_CLIENT_SECRET: 'oauth-secret-xyz',
    ADMIN_USERS: 'alice',
    ...extra,
  };
}

function makeHubState(env: WorkerEnvVars): AdminHubState {
  const defaults = envDefaultsSnapshot(env);
  const eff = settings(env, {});
  return {
    status: { counts: { done: 2 }, runners: [], booting: [], recent: [] },
    config: {
      effective: {
        CHECK: eff.check,
        REVIEW_AUTHORS: eff.authors.join(', '),
        ALLOWED_OWNERS: defaults.ALLOWED_OWNERS,
        DIAGRAMS: eff.diagrams ? 'on' : 'off',
        DIAGRAM_BRANCH: eff.diagramBranch,
        ADMIN_USERS: defaults.ADMIN_USERS,
        NOTIFY_WEBHOOK: defaults.NOTIFY_WEBHOOK,
        PROVIDER: defaults.PROVIDER,
        ANTHROPIC_BASE_URL: defaults.ANTHROPIC_BASE_URL,
        OPENAI_BASE_URL: defaults.OPENAI_BASE_URL,
        GOOGLE_BASE_URL: defaults.GOOGLE_BASE_URL,
        MODEL_BASE_URL: defaults.MODEL_BASE_URL,
      },
      envDefaults: defaults,
      overrides: {},
      readonly: {
        botSlug: 'sayu-bot',
        appId: '12345',
        appOwner: 'alice',
        appOwnerType: 'User',
        githubApi: 'https://api.github.com',
        oauthClientId: 'Iv1.test',
      },
    },
    aiSecrets: aiSecretStatus(env, {}),
  };
}

test('analyzeUnifiedDiff and estimateHeuristicComplexity compute diff metrics and scale 1..5', () => {
  const smallDiff = [
    'diff --git a/README.md b/README.md',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1,2 +1,3 @@',
    ' # Title',
    '-old',
    '+new',
    '+line2',
  ].join('\n');
  const smallStats = analyzeUnifiedDiff(smallDiff);
  assert.deepEqual(smallStats, { filesChanged: 1, additions: 2, deletions: 1, directoriesTouched: 1 });
  const smallEst = estimateHeuristicComplexity(smallStats);
  assert.equal(smallEst.complexity, 1);
  assert.ok(smallEst.reviewMinutes >= 2);

  const largeLines = [];
  for (let i = 0; i < 6; i++) {
    largeLines.push(`diff --git a/pkg${i}/index.ts b/pkg${i}/index.ts`);
    largeLines.push(`--- a/pkg${i}/index.ts`);
    largeLines.push(`+++ b/pkg${i}/index.ts`);
    largeLines.push('@@ -1,1 +1,200 @@');
    for (let j = 0; j < 200; j++) largeLines.push(`+export const v_${i}_${j} = ${j};`);
  }
  const largeStats = analyzeUnifiedDiff(largeLines.join('\n'));
  assert.equal(largeStats.filesChanged, 6);
  assert.equal(largeStats.additions, 1200);
  assert.equal(largeStats.directoriesTouched, 6);
  const largeEst = estimateHeuristicComplexity(largeStats);
  assert.equal(largeEst.complexity, 5);
  assert.ok(largeEst.reviewMinutes >= 30);

  // Content lines starting with `-- ` (deleted -> `--- `) or `++ ` (added -> `+++ `) inside a hunk
  // must NOT be misinterpreted as file headers or reset hunk counting.
  const trickyDiff = [
    'diff --git a/db/query.sql b/db/query.sql',
    '--- a/db/query.sql',
    '+++ b/db/query.sql',
    '@@ -1,3 +1,3 @@',
    ' SELECT 1;',
    '--- old SQL comment',
    '-DELETE FROM old;',
    '+++ new prefix line',
    '+SELECT 2;',
  ].join('\n');
  const trickyStats = analyzeUnifiedDiff(trickyDiff);
  assert.deepEqual(trickyStats, { filesChanged: 1, additions: 2, deletions: 2, directoriesTouched: 1 });
});

test('extractPriorityFromBody and buildReviewRoundMetrics handle AI fields and heuristic fallback', () => {
  assert.equal(extractPriorityFromBody('**[P1]** SQL injection', 'blocking'), 1);
  assert.equal(extractPriorityFromBody('[p2] minor issue', 'note'), 2);
  assert.equal(extractPriorityFromBody('no tag here', 'note'), 3);
  assert.equal(extractPriorityFromBody('no tag here', 'blocking'), 1);

  const m = buildReviewRoundMetrics({
    pr: { title: 'Add concurrency lock', user: { login: 'alice' } },
    head: 'abc1234567890',
    diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n+x\n+y\n',
    produced: { complexity: 4, review_minutes: 25 },
    verdict: 'blocking',
    comments: [
      { severity: 'blocking', body: '**[P1]** Race condition', category: 'concurrency' },
      { severity: 'note', body: '**[P2]** Slow query', category: 'performance' },
      { severity: 'note', body: '**[P3]** Naming', category: 'not-a-valid-cat' as never },
    ],
    previous: [
      { ref: 1, path: 'src/a.ts', line: 1, title: 'old1', status: 'fixed', note: 'ok' },
      { ref: 2, path: 'src/a.ts', line: 2, title: 'old2', status: 'still_present', note: 'still' },
      { ref: 3, path: 'src/a.ts', line: 3, title: 'old3', status: 'withdrawn', note: 'fp' },
    ],
    verifyDropped: 2,
    durationMs: 18500,
    model: 'anthropic:claude-opus-5-5',
    reviewUrl: 'https://github.com/acme/app/pull/1#pullrequestreview-10',
    reviewedAt: 1700000000000,
  });

  assert.equal(m.complexity, 4);
  assert.equal(m.complexitySource, 'ai');
  assert.equal(m.reviewMinutes, 25);
  assert.equal(m.p1Count, 1);
  assert.equal(m.p2Count, 1);
  assert.equal(m.p3Count, 1);
  assert.equal(m.blockingCount, 1);
  assert.equal(m.noteCount, 2);
  assert.deepEqual(m.categories, { concurrency: 1, performance: 1, other: 1 });
  assert.equal(m.prevFixed, 1);
  assert.equal(m.prevStillPresent, 1);
  assert.equal(m.prevWithdrawn, 1);
  assert.equal(m.verifyDropped, 2);

  // Fallback when AI omits complexity
  const fallback = buildReviewRoundMetrics({
    pr: { title: 'Tiny tweak', user: { login: 'bob' } },
    head: 'def4567890',
    diff: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n+x\n',
    produced: { complexity: null, review_minutes: null },
    verdict: 'clean',
    comments: [],
    previous: [],
  });
  assert.equal(fallback.complexitySource, 'heuristic');
  assert.equal(fallback.complexity, 1);
});

test('sanitizeReviewRoundMetrics clamps malicious or out-of-range payloads', () => {
  assert.equal(sanitizeReviewRoundMetrics({ verdict: 'clean' }), null); // missing headSha

  const s = sanitizeReviewRoundMetrics({
    headSha: 'abc1234',
    verdict: 'blocking',
    complexity: 99,
    complexitySource: 'ai',
    reviewMinutes: 999999,
    filesChanged: -5,
    additions: 1e9,
    deletions: NaN,
    categories: { bug: 3, evil: 5 },
    reviewUrl: 'javascript:alert(1)',
    prTitle: 'x'.repeat(500),
  });

  assert.ok(s);
  assert.equal(s.complexity, 5);
  assert.equal(s.complexitySource, 'heuristic'); // out-of-range AI complexity falls back
  assert.equal(s.reviewMinutes, 240);
  assert.equal(s.filesChanged, 0);
  assert.equal(s.additions, 10_000_000);
  assert.equal(s.deletions, 0);
  assert.deepEqual(s.categories, { bug: 3, other: 5 });
  assert.equal(s.reviewUrl, undefined);
  assert.equal(s.prTitle.length, 300);
});

test('computePrQuality rewards first-pass clean, normalizes by complexity, and penalizes lingering blockers', () => {
  const cleanPr = computePrQuality({
    rounds: 1,
    firstVerdict: 'clean',
    latestVerdict: 'clean',
    prState: 'merged',
    maxComplexity: 3,
    totalBlocking: 0,
    totalP1: 0,
    totalP2: 0,
    totalP3: 0,
    withdrawnCount: 0,
  });
  assert.equal(cleanPr.grade, 'A');
  assert.equal(cleanPr.score, 100);
  assert.ok(cleanPr.reasons.some(r => /Clean on first review/.test(r)));

  // High-complexity PR with 1 P1 fixed in 2 rounds scores much higher than a trivial PR with 2 P1s and 4 rounds
  const complexFixed = computePrQuality({
    rounds: 2,
    firstVerdict: 'blocking',
    latestVerdict: 'clean',
    prState: 'merged',
    maxComplexity: 5,
    totalBlocking: 1,
    totalP1: 1,
    totalP2: 1,
    totalP3: 0,
    withdrawnCount: 0,
  });
  const trivialMessy = computePrQuality({
    rounds: 4,
    firstVerdict: 'blocking',
    latestVerdict: 'blocking',
    prState: 'merged',
    maxComplexity: 1,
    totalBlocking: 2,
    totalP1: 2,
    totalP2: 1,
    totalP3: 0,
    withdrawnCount: 0,
  });
  assert.ok(complexFixed.score > trivialMessy.score);
  assert.ok(complexFixed.grade === 'A' || complexFixed.grade === 'B');
  assert.equal(trivialMessy.grade, 'D');
  assert.ok(trivialMessy.reasons.some(r => /Merged with unresolved blocking/.test(r)));

  // Withdrawn false positive cancels out P1 penalty
  const fpPr = computePrQuality({
    rounds: 2,
    firstVerdict: 'blocking',
    latestVerdict: 'clean',
    prState: 'merged',
    maxComplexity: 2,
    totalBlocking: 1,
    totalP1: 1,
    totalP2: 0,
    totalP3: 0,
    withdrawnCount: 1,
  });
  assert.equal(fpPr.grade, 'A');
  assert.ok(fpPr.reasons.some(r => /withdrawn as false positive/.test(r)));
});

test('parseBotReviewBodyMetrics extracts verdict, priorities, model, and previous-finding counts from historical reviews', () => {
  const cleanBody = [
    'No issues found for `abcdef1`.',
    '',
    '<sub>Reviewed abcdef1 · self-hosted · anthropic:claude-opus-5-5. Comment `@sayu-bot review` to re-run.</sub>',
    '<!-- pr-review-bot:v1 head=abcdef1234567890 -->',
  ].join('\n');
  const clean = parseBotReviewBodyMetrics({ body: cleanBody, state: 'APPROVED', inlineComments: [] });
  assert.equal(clean.headSha, 'abcdef1234567890');
  assert.equal(clean.verdict, 'clean');
  assert.equal(clean.blockingCount, 0);
  assert.equal(clean.model, 'anthropic:claude-opus-5-5');

  const blockingBody = [
    'Found issues.',
    '',
    '**Blocking** (not on a diff line)',
    '- `src/auth.ts:42` **[P1] Missing check** Off-diff blocking issue',
    '',
    '**Notes** (not on a diff line)',
    '- `src/util.ts:10` **[P2] Minor cleanup** Off-diff note',
    '',
    '**Previous findings**',
    '- ✅ fixed · #1 `a.ts:2`',
    '- ⚠️ still present · #2 `b.ts:5`',
    '- ↩️ withdrawn · #3 `c.ts:9`',
    '',
    '<!-- pr-review-bot:v1 head=deadbeef1234 -->',
  ].join('\n');
  const blk = parseBotReviewBodyMetrics({
    body: blockingBody,
    state: 'CHANGES_REQUESTED',
    inlineComments: [
      { body: '**[P1]** Null deref' },
      { body: '**[P2]** Missing check' },
      { body: '**[P3]** Typo' },
    ],
  });
  assert.equal(blk.headSha, 'deadbeef1234');
  assert.equal(blk.verdict, 'blocking');
  assert.equal(blk.p1Count, 2);
  assert.equal(blk.p2Count, 2);
  assert.equal(blk.p3Count, 1);
  assert.equal(blk.blockingCount, 2);
  assert.equal(blk.noteCount, 3);
  assert.equal(blk.prevFixed, 1);
  assert.equal(blk.prevStillPresent, 1);
  assert.equal(blk.prevWithdrawn, 1);

  // Demoted body-only review posted as COMMENTED (e.g. after 422 on inline comments) must not become "clean"
  const demotedBody = [
    'Found a blocking bug.',
    '',
    '**Blocking** (not on a diff line)',
    '- `worker/src/hub.ts:735` **[P1] Wrong owner check** Passes full repo instead of owner.',
    '',
    '<!-- pr-review-bot:v1 head=1122334455 -->',
  ].join('\n');
  const demoted = parseBotReviewBodyMetrics({ body: demotedBody, state: 'COMMENTED', inlineComments: [] });
  assert.equal(demoted.verdict, 'blocking');
  assert.equal(demoted.blockingCount, 1);
  assert.equal(demoted.p1Count, 1);
});

test('CSV serialization escapes quotes and neutralizes spreadsheet formula injection', () => {
  assert.equal(formatCsvCell('=CMD()'), "'=CMD()");
  assert.equal(formatCsvCell('+1+2'), "'+1+2");
  assert.equal(formatCsvCell('-SUM(A1)'), "'-SUM(A1)");
  assert.equal(formatCsvCell('@evil'), "'@evil");
  assert.equal(formatCsvCell('hello, "world"'), '"hello, ""world"""');

  const csv = serializeAnalyticsCsv([{
    repo: 'acme/app',
    pr: 12,
    title: '=HYPERLINK("http://evil")',
    author: 'alice',
    repoPrivate: false,
    prState: 'merged',
    firstReviewedAt: 1700000000000,
    lastReviewedAt: 1700003600000,
    mergedAt: 1700007200000,
    rounds: 2,
    firstVerdict: 'blocking',
    latestVerdict: 'clean',
    maxComplexity: 3,
    complexitySource: 'ai',
    estReviewMinutes: 15,
    filesChanged: 4,
    additions: 120,
    deletions: 30,
    directoriesTouched: 2,
    totalBlocking: 1,
    totalNotes: 2,
    p1Count: 1,
    p2Count: 1,
    p3Count: 1,
    fixedCount: 1,
    stillPresentCount: 0,
    withdrawnCount: 0,
    verifyDropped: 0,
    avgDurationMs: 14000,
    qualityScore: 86,
    qualityGrade: 'A',
    qualityReasons: ['1 blocking finding'],
    categories: { bug: 1 },
    reviewUrl: 'https://github.com/acme/app/pull/12',
    roundDetails: [],
  }]);
  const lines = csv.trimEnd().split('\r\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^repo,pr,title,author,/);
  assert.ok(lines[1]!.includes('"\'=HYPERLINK(""http://evil"")"'));
});

test('eventPrLifecycle parses pull_request closed (merged & closed) and reopened', () => {
  const merged = eventPrLifecycle('pull_request', {
    action: 'closed',
    repository: { full_name: 'acme/app', private: true },
    pull_request: {
      number: 9,
      title: 'Fix race',
      user: { login: 'alice' },
      head: { sha: 'a'.repeat(40) },
      merged: true,
      merged_at: '2026-12-06T10:00:00Z',
    },
  });
  assert.deepEqual(merged, {
    repo: 'acme/app',
    pr: 9,
    state: 'merged',
    mergedAt: Date.parse('2026-12-06T10:00:00Z'),
    title: 'Fix race',
    author: 'alice',
    repoPrivate: true,
    installationId: undefined,
  });

  const closed = eventPrLifecycle('pull_request', {
    action: 'closed',
    repository: { full_name: 'acme/app' },
    pull_request: { number: 10, head: { sha: 'b'.repeat(40) }, merged: false },
  });
  assert.equal(closed?.state, 'closed');
  assert.equal(closed?.mergedAt, null);

  const reopened = eventPrLifecycle('pull_request', {
    action: 'reopened',
    repository: { full_name: 'acme/app' },
    pull_request: { number: 10, head: { sha: 'b'.repeat(40) } },
  });
  assert.equal(reopened?.state, 'open');

  assert.equal(eventPrLifecycle('pull_request', {
    action: 'synchronize',
    repository: { full_name: 'acme/app' },
    pull_request: { number: 10, head: { sha: 'b'.repeat(40) } },
  }), null);
  assert.equal(eventPrLifecycle('issue_comment', { action: 'closed' }), null);
});

test('Hub analytics SQLite: idempotent round recording, lifecycle updates, aggregation, backfill preservation, and retention purge', async () => {
  const sql = makeMockSqlStorage();
  initAnalyticsSchema(sql);

  const now = Date.now();
  const r1: ReviewRoundMetrics = {
    headSha: 'aaa1111',
    verdict: 'blocking',
    complexity: 3,
    complexitySource: 'ai',
    reviewMinutes: 18,
    filesChanged: 5,
    additions: 140,
    deletions: 40,
    directoriesTouched: 2,
    blockingCount: 1,
    noteCount: 1,
    p1Count: 1,
    p2Count: 1,
    p3Count: 0,
    categories: { security: 1, maintainability: 1 },
    prevFixed: 0,
    prevStillPresent: 0,
    prevWithdrawn: 0,
    verifyDropped: 1,
    durationMs: 22000,
    model: 'anthropic:claude-opus-5-5',
    prTitle: 'Add OAuth session verification',
    prAuthor: 'alice',
    reviewUrl: 'https://github.com/acme/app/pull/1#pullrequestreview-1',
    reviewedAt: now - 3600_000,
  };
  recordReviewRound(sql, { repo: 'acme/app', pr: 1, repoPrivate: false, metrics: r1, source: 'live' });
  // Re-running on same headSha updates in place rather than duplicating round count
  recordReviewRound(sql, { repo: 'acme/app', pr: 1, repoPrivate: false, metrics: { ...r1, durationMs: 25000 }, source: 'live' });

  const r2: ReviewRoundMetrics = {
    ...r1,
    headSha: 'bbb2222',
    verdict: 'clean',
    blockingCount: 0,
    noteCount: 0,
    p1Count: 0,
    p2Count: 0,
    categories: {},
    prevFixed: 1,
    durationMs: 14000,
    reviewUrl: 'https://github.com/acme/app/pull/1#pullrequestreview-2',
    reviewedAt: now - 1800_000,
  };
  recordReviewRound(sql, { repo: 'acme/app', pr: 1, repoPrivate: false, metrics: r2, source: 'live' });

  // Lifecycle: merged
  const updated = recordPrLifecycle(sql, {
    repo: 'acme/app',
    pr: 1,
    state: 'merged',
    mergedAt: now - 600_000,
    title: 'Add OAuth session verification',
    author: 'alice',
    repoPrivate: false,
  });
  assert.equal(updated, true);
  // Untracked PR returns false
  assert.equal(recordPrLifecycle(sql, { repo: 'acme/app', pr: 999, state: 'closed', mergedAt: null }), false);

  // Backfill from GitHub: PR #1 live round 'aaa1111' must NOT be overwritten; historical PR #2 IS inserted
  const mockApp = {
    request: async () => [{ id: 1, account: { login: 'acme', type: 'User' }, suspended_at: null }],
    installationToken: async () => ({ token: 'test-installation-token' }),
    graphql: async () => ({
      search: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            number: 1,
            title: 'Add OAuth session verification',
            state: 'MERGED',
            mergedAt: new Date(now - 600_000).toISOString(),
            additions: 140,
            deletions: 40,
            changedFiles: 5,
            url: 'https://github.com/acme/app/pull/1',
            author: { login: 'alice' },
            repository: { nameWithOwner: 'acme/app', isPrivate: false },
            reviews: {
              nodes: [{
                author: { login: 'sayu-bot' },
                state: 'CHANGES_REQUESTED',
                body: 'Found bug\n<!-- pr-review-bot:v1 head=aaa1111 -->',
                submittedAt: new Date(now - 3600_000).toISOString(),
                url: 'https://github.com/acme/app/pull/1#pullrequestreview-1',
                commit: { oid: 'aaa1111' },
                comments: { nodes: [{ body: '**[P1]** From backfill' }] },
              }],
            },
          },
          {
            number: 2,
            title: 'Refactor logger',
            state: 'MERGED',
            mergedAt: new Date(now - 7200_000).toISOString(),
            additions: 30,
            deletions: 10,
            changedFiles: 2,
            url: 'https://github.com/acme/app/pull/2',
            author: { login: 'bob' },
            repository: { nameWithOwner: 'acme/app', isPrivate: false },
            reviews: {
              nodes: [{
                author: { login: 'sayu-bot' },
                state: 'APPROVED',
                body: 'No issues found for `ccc3333`.\n<!-- pr-review-bot:v1 head=ccc3333 -->',
                submittedAt: new Date(now - 8000_000).toISOString(),
                url: 'https://github.com/acme/app/pull/2#pullrequestreview-9',
                commit: { oid: 'ccc3333' },
                comments: { nodes: [] },
              }],
            },
          },
        ],
      },
    }),
  };

  const bf = await backfillAnalyticsFromGitHub(sql, {
    app: mockApp as never,
    bot: 'sayu-bot',
    policy: parseAllowedOwners(''),
    resolveAppOwner: async () => 'acme',
    days: 30,
  });
  assert.equal(bf.installationsScanned, 1);
  assert.equal(bf.prsSynced, 2);
  assert.equal(bf.roundsInserted, 1); // PR #2 inserted, PR #1 live round preserved

  const report = queryAnalytics(sql, { days: 30 }, now);
  assert.equal(report.summary.totalPrs, 2);
  assert.equal(report.summary.mergedPrs, 2);
  assert.equal(report.summary.totalRounds, 3);
  assert.equal(report.summary.firstPassCleanCount, 1);
  assert.equal(report.summary.firstPassCleanRate, 0.5);
  assert.equal(report.summary.resolutionRate, 1);
  assert.equal(report.prsTruncated, false);
  assert.equal(report.byAuthor.length, 2);

  // Verify PR #1 retained its live AI complexity & categories
  const pr1 = report.prs.find(p => p.pr === 1)!;
  assert.equal(pr1.complexitySource, 'ai');
  assert.equal(pr1.rounds, 2);
  assert.equal(pr1.roundDetails[0]!.durationMs, 25000);
  assert.equal(pr1.prState, 'merged');

  // Filter by author
  const bobOnly = queryAnalytics(sql, { days: 30, author: 'bob' }, now);
  assert.equal(bobOnly.summary.totalPrs, 1);
  assert.equal(bobOnly.prs[0]!.pr, 2);
  assert.equal(bobOnly.prs[0]!.qualityGrade, 'A');

  // Retention purge drops > 365-day-old records
  const veryOld = now - 400 * 86_400_000;
  recordReviewRound(sql, {
    repo: 'acme/app',
    pr: 50,
    metrics: { ...r2, headSha: 'old5000', reviewedAt: veryOld },
    source: 'live',
  });
  purgeExpiredAnalytics(sql, now);
  const afterPurge = queryAnalytics(sql, { days: 0 }, now);
  assert.equal(afterPurge.prs.some(p => p.pr === 50), false);
  assert.equal(afterPurge.summary.totalPrs, 2);
});

test('handleAdmin /admin/api/analytics, /admin/api/analytics.csv, and /admin/api/analytics/backfill enforce auth, CSRF, validation, and formatting', async () => {
  const env = makeAdminEnv();
  const sampleReport: AnalyticsResponse = {
    days: 30,
    repo: '',
    author: '',
    generatedAt: 1700000000000,
    summary: {
      totalPrs: 1, mergedPrs: 1, openPrs: 0, totalRounds: 1,
      avgRoundsPerPr: 1, firstPassCleanCount: 1, firstPassCleanRate: 1,
      totalBlocking: 0, totalNotes: 0, totalP1: 0, totalP2: 0, totalP3: 0,
      fixedCount: 0, stillPresentCount: 0, withdrawnCount: 0,
      resolutionRate: null, falsePositiveRate: null, verifyDroppedTotal: 0,
      avgComplexity: 2, avgEstReviewMinutes: 8, totalEstReviewMinutes: 8,
      avgQualityScore: 100, avgDurationMs: 12000, avgMergeHours: 1.5,
    },
    trend: [{ bucket: '2026-12-06', prs: 1, firstPassClean: 1, rounds: 1, blockingRounds: 0 }],
    complexityDistribution: { 1: 0, 2: 1, 3: 0, 4: 0, 5: 0 },
    gradeDistribution: { A: 1, B: 0, C: 0, D: 0 },
    categoryDistribution: [],
    byRepo: [],
    byAuthor: [],
    filters: { repos: ['acme/app'], authors: ['alice'] },
    prs: [{
      repo: 'acme/app', pr: 7, title: 'Clean PR', author: 'alice', repoPrivate: false,
      prState: 'merged', firstReviewedAt: 1700000000000, lastReviewedAt: 1700000000000,
      mergedAt: 1700005400000, rounds: 1, firstVerdict: 'clean', latestVerdict: 'clean',
      maxComplexity: 2, complexitySource: 'ai', estReviewMinutes: 8, filesChanged: 2,
      additions: 40, deletions: 10, directoriesTouched: 1, totalBlocking: 0, totalNotes: 0,
      p1Count: 0, p2Count: 0, p3Count: 0, fixedCount: 0, stillPresentCount: 0,
      withdrawnCount: 0, verifyDropped: 0, avgDurationMs: 12000,
      qualityScore: 100, qualityGrade: 'A', qualityReasons: ['Clean on first review'],
      categories: {}, reviewUrl: 'https://github.com/acme/app/pull/7', roundDetails: [],
    }],
  };

  let lastHubUrl = '';
  let lastBackfillDays = 0;
  const hub = {
    async fetch(input: string | URL | Request, init?: RequestInit) {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      lastHubUrl = u;
      if (u.includes('/admin/state')) return Response.json(makeHubState(env));
      if (u.includes('/admin/analytics/backfill')) {
        const b = JSON.parse(String(init?.body || '{}')) as { days?: number };
        lastBackfillDays = b.days ?? 0;
        return Response.json({ ok: true, installationsScanned: 1, prsSynced: 3, roundsInserted: 4, warnings: [] });
      }
      if (u.includes('/admin/analytics')) return Response.json(sampleReport);
      return new Response('not found', { status: 404 });
    },
  };

  // Unauthenticated requests are rejected with 401
  assert.equal((await handleAdmin(new Request('https://bot.example/admin/api/analytics'), env, hub)).status, 401);
  assert.equal((await handleAdmin(new Request('https://bot.example/admin/api/analytics.csv'), env, hub)).status, 401);

  const session = await createOAuthSessionCookieValue(env.GITHUB_OAUTH_CLIENT_SECRET!, 'alice');
  const csrf = await deriveCsrfToken(env.GITHUB_OAUTH_CLIENT_SECRET!, session.nonce);
  const authHeaders = { cookie: `litecr_admin_session=${session.value}` };

  // Invalid days rejected with 400
  const badDays = await handleAdmin(new Request('https://bot.example/admin/api/analytics?days=999', { headers: authHeaders }), env, hub);
  assert.equal(badDays.status, 400);

  // Valid JSON analytics
  const okJson = await handleAdmin(new Request('https://bot.example/admin/api/analytics?days=7&repo=acme/app&author=alice', { headers: authHeaders }), env, hub);
  assert.equal(okJson.status, 200);
  assert.equal(okJson.headers.get('cache-control'), 'no-store');
  assert.match(lastHubUrl, /days=7&repo=acme%2Fapp&author=alice/);
  const jsonBody = await okJson.json() as AnalyticsResponse;
  assert.equal(jsonBody.summary.totalPrs, 1);

  // CSV export requests limit=0 from Hub so all matching PRs are exported
  const okCsv = await handleAdmin(new Request('https://bot.example/admin/api/analytics.csv?days=30', { headers: authHeaders }), env, hub);
  assert.equal(okCsv.status, 200);
  assert.match(lastHubUrl, /limit=0/);
  assert.match(okCsv.headers.get('content-type') || '', /text\/csv/);
  assert.match(okCsv.headers.get('content-disposition') || '', /litecr-pr-analytics-30d\.csv/);
  const csvText = await okCsv.text();
  assert.match(csvText, /acme\/app,7,Clean PR,alice/);

  // Backfill requires CSRF + same-origin
  const noCsrf = await handleAdmin(new Request('https://bot.example/admin/api/analytics/backfill', {
    method: 'POST',
    headers: { ...authHeaders, origin: 'https://bot.example', 'content-type': 'application/json' },
    body: JSON.stringify({ days: 30 }),
  }), env, hub);
  assert.equal(noCsrf.status, 403);

  const okBf = await handleAdmin(new Request('https://bot.example/admin/api/analytics/backfill', {
    method: 'POST',
    headers: { ...authHeaders, origin: 'https://bot.example', 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: JSON.stringify({ days: 45 }),
  }), env, hub);
  assert.equal(okBf.status, 200);
  assert.equal(lastBackfillDays, 45);
  const bfJson = await okBf.json() as { prsSynced: number };
  assert.equal(bfJson.prsSynced, 3);

  // Dashboard HTML includes the Analytics tab
  const pageRes = await handleAdmin(new Request('https://bot.example/admin', { headers: authHeaders }), env, hub);
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.match(html, /data-tab="analytics"/);
  assert.match(html, /id="panel-analytics"/);
  assert.match(html, /id="btn-an-backfill"/);
});

test('queryAnalytics computes full aggregates beyond 500 PRs and flags truncated detail list', () => {
  const sql = makeMockSqlStorage();
  initAnalyticsSchema(sql);
  const now = 1_750_000_000_000;
  const total = 520;
  for (let i = 1; i <= total; i++) {
    const reviewedAt = now - (total - i) * 60_000;
    sql.exec(
      `INSERT INTO pr_metrics (
        repo, pr, title, author, repo_private, pr_state,
        first_reviewed_at, last_reviewed_at, merged_at,
        rounds, first_verdict, latest_verdict,
        max_complexity, complexity_source, est_review_minutes,
        files_changed, additions, deletions, directories_touched,
        total_blocking, total_notes, p1_count, p2_count, p3_count,
        fixed_count, still_present_count, withdrawn_count, verify_dropped,
        avg_duration_ms, quality_grade, quality_score, quality_reasons_json,
        categories_json, review_url, updated_at
      ) VALUES (?, ?, ?, ?, 0, 'merged', ?, ?, ?, 1, 'clean', 'clean', 2, 'ai', 6, 2, 20, 5, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5000, 'A', 100, '[]', '{}', ?, ?)`,
      'acme/big',
      i,
      `PR #${i}`,
      i % 2 === 0 ? 'alice' : 'bob',
      reviewedAt,
      reviewedAt,
      reviewedAt + 3600_000,
      `https://github.com/acme/big/pull/${i}`,
      reviewedAt,
    );
  }

  // Default cap applies only to the returned detail list; aggregates cover all 520 PRs
  const capped = queryAnalytics(sql, { days: 30 }, now);
  assert.equal(capped.summary.totalPrs, total);
  assert.equal(capped.summary.mergedPrs, total);
  assert.equal(capped.gradeDistribution.A, total);
  assert.equal(capped.byRepo[0]?.prs, total);
  assert.equal(capped.prs.length, 500);
  assert.equal(capped.prsTruncated, true);

  // maxPrs: 0 (used by CSV export) returns every matching PR without truncation
  const unlimited = queryAnalytics(sql, { days: 30, maxPrs: 0 }, now);
  assert.equal(unlimited.summary.totalPrs, total);
  assert.equal(unlimited.prs.length, total);
  assert.equal(unlimited.prsTruncated, false);
});
