import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addUsageStats,
  analyzeUnifiedDiff,
  buildReviewRoundMetrics,
  buildRuleSuggestions,
  buildTuningHints,
  buildWeeklyDigest,
  classifyPrSizeBucket,
  computePercentile,
  computePrCycleMetrics,
  computePrQuality,
  detectCodingAgent,
  estimateHeuristicComplexity,
  estimateUsageCostUsd,
  extractAiSdkUsage,
  extractPriorityFromBody,
  formatCsvCell,
  isMergedWithBlocking,
  isRateLimitDetail,
  parseBotReviewBodyMetrics,
  sanitizeReviewRoundMetrics,
  serializeAnalyticsCsv,
  summarizeStageHours,
  type AnalyticsResponse,
  type ReviewRoundMetrics,
} from '../core/metrics.ts';
import { parseRepoConfig } from '../core/repo-config.ts';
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
import {
  createGuardrailRulePr,
  GUARDRAIL_END_MARKER,
  GUARDRAIL_START_MARKER,
  mergeAgentsMarkdown,
  RulePrError,
  utf8ToBase64,
} from '../worker/src/rule-pr.ts';
import { GitHubAppError } from '../worker/src/github.ts';
import type { WorkerEnvVars } from '../worker/src/util.ts';
import {
  envDefaultsSnapshot,
  evaluateWeeklyDigestSlot,
  mergeValidatedOverrides,
  parseAllowedOwners,
  settings,
  validateWeeklyDigest,
} from '../worker/src/util.ts';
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
        WEEKLY_DIGEST: defaults.WEEKLY_DIGEST,
        PROVIDER: defaults.PROVIDER,
        REVIEW_MODEL: defaults.REVIEW_MODEL,
        REVIEW_VERIFY: defaults.REVIEW_VERIFY,
        REVIEW_VERIFY_MODEL: defaults.REVIEW_VERIFY_MODEL,
        REVIEW_DIAGRAM: defaults.REVIEW_DIAGRAM,
        REVIEW_DIAGRAM_MODEL: defaults.REVIEW_DIAGRAM_MODEL,
        REVIEW_MAX_STEPS: defaults.REVIEW_MAX_STEPS,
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
    aiAgent: 'Claude Code',
    repoPrivate: false,
    prState: 'merged',
    prCreatedAt: 1699999400000,
    firstReviewedAt: 1700000000000,
    lastReviewedAt: 1700003600000,
    mergedAt: 1700007200000,
    sizeBucket: 'S',
    ttfrMinutes: 10,
    fixHours: 1,
    cycleHours: 2.17,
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
    verifyDowngraded: 1,
    verifyChecked: 4,
    mergedWithBlocking: false,
    avgDurationMs: 14000,
    avgReviewMs: 9000,
    avgVerifyMs: 3000,
    avgDiagramMs: 2000,
    totalInputTokens: 20000,
    totalOutputTokens: 2500,
    totalCacheReadTokens: 12000,
    totalReasoningTokens: 0,
    estCostUsd: 0.082,
    qualityScore: 86,
    qualityGrade: 'A',
    qualityReasons: ['1 blocking finding'],
    categories: { bug: 1 },
    reviewUrl: 'https://github.com/acme/app/pull/12',
    roundDetails: [],
  }]);
  const lines = csv.trimEnd().split('\r\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^repo,pr,title,author,ai_agent,/);
  assert.ok(lines[1]!.includes('"\'=HYPERLINK(""http://evil"")"'));
  assert.ok(lines[1]!.includes(',Claude Code,'));
  assert.ok(lines[1]!.includes(',20000,2500,12000,0.082,'));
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
    agent: '',
    generatedAt: 1700000000000,
    summary: {
      totalPrs: 1, mergedPrs: 1, openPrs: 0, totalRounds: 1,
      avgRoundsPerPr: 1, firstPassCleanCount: 1, firstPassCleanRate: 1,
      totalBlocking: 0, totalNotes: 0, totalP1: 0, totalP2: 0, totalP3: 0,
      fixedCount: 0, stillPresentCount: 0, withdrawnCount: 0,
      resolutionRate: null, falsePositiveRate: null, verifyDroppedTotal: 0,
      verifyDowngradedTotal: 0, verifyCheckedTotal: 0, verifyDropRate: null, verifyDowngradeRate: null,
      mergedWithBlockingCount: 0, mergedWithBlockingRate: null,
      avgComplexity: 2, avgEstReviewMinutes: 8, totalEstReviewMinutes: 8,
      avgQualityScore: 100, avgDurationMs: 12000, avgReviewMs: 8000, avgVerifyMs: 2500, avgDiagramMs: 1500,
      totalInputTokens: 15000, totalOutputTokens: 1200, totalCacheReadTokens: 8000, totalReasoningTokens: 0,
      cacheHitRate: 0.533, totalEstCostUsd: 0.041, avgCostPerRoundUsd: 0.041, avgMergeHours: 1.5,
      medianTtfrMinutes: 5, medianFixHours: null, medianCycleHours: 1.58,
    },
    trend: [{ bucket: '2026-12-06', prs: 1, firstPassClean: 1, rounds: 1, blockingRounds: 0 }],
    complexityDistribution: { 1: 0, 2: 1, 3: 0, 4: 0, 5: 0 },
    gradeDistribution: { A: 1, B: 0, C: 0, D: 0 },
    categoryDistribution: [],
    categorySignal: [],
    tuningHints: [],
    mergedWithBlockingPrs: [],
    cycleTime: {
      ttfr: { count: 1, avgHours: 0.08, p50Hours: 0.08, p90Hours: 0.08 },
      reviewRework: { count: 1, avgHours: 0, p50Hours: 0, p90Hours: 0 },
      timeToFix: { count: 0, avgHours: null, p50Hours: null, p90Hours: null },
      waitToMerge: { count: 1, avgHours: 1.5, p50Hours: 1.5, p90Hours: 1.5 },
      totalCycle: { count: 1, avgHours: 1.58, p50Hours: 1.58, p90Hours: 1.58 },
      alignedStages: { count: 1, ttfrAvgHours: 0.08, reviewReworkAvgHours: 0, waitToMergeAvgHours: 1.5 },
    },
    byPrSize: [],
    byRepo: [],
    byAuthor: [],
    byAgent: [],
    byModel: [],
    hotspots: [],
    ruleSuggestions: {
      hasSignal: false,
      rules: [],
      reviewBotYaml: 'path_instructions:\n  - path: "src/**"\n',
      agentsMarkdown: '# Code Review Guardrails\n',
    },
    opsHealth: {
      available: false, totalTasks: 0, done: 0, failed: 0, skipped: 0, inFlight: 0,
      successRate: null, retriedTasks: 0, retryRate: null, rateLimitErrors: 0,
      byProvider: [], recentErrors: [],
    },
    filters: { repos: ['acme/app'], authors: ['alice'], agents: ['Human'] },
    prs: [{
      repo: 'acme/app', pr: 7, title: 'Clean PR', author: 'alice', aiAgent: 'Human', repoPrivate: false,
      prState: 'merged', prCreatedAt: 1699999700000, firstReviewedAt: 1700000000000, lastReviewedAt: 1700000000000,
      mergedAt: 1700005400000, sizeBucket: 'XS', ttfrMinutes: 5, fixHours: null, cycleHours: 1.58,
      rounds: 1, firstVerdict: 'clean', latestVerdict: 'clean',
      maxComplexity: 2, complexitySource: 'ai', estReviewMinutes: 8, filesChanged: 2,
      additions: 40, deletions: 10, directoriesTouched: 1, totalBlocking: 0, totalNotes: 0,
      p1Count: 0, p2Count: 0, p3Count: 0, fixedCount: 0, stillPresentCount: 0,
      withdrawnCount: 0, verifyDropped: 0, verifyDowngraded: 0, verifyChecked: 0, mergedWithBlocking: false,
      avgDurationMs: 12000, avgReviewMs: 8000, avgVerifyMs: 2500, avgDiagramMs: 1500,
      totalInputTokens: 15000, totalOutputTokens: 1200, totalCacheReadTokens: 8000, totalReasoningTokens: 0, estCostUsd: 0.041,
      qualityScore: 100, qualityGrade: 'A', qualityReasons: ['Clean on first review'],
      categories: {}, reviewUrl: 'https://github.com/acme/app/pull/7', roundDetails: [],
    }],
  };

  let lastHubUrl = '';
  let lastBackfillDays = 0;
  let lastDigestPostBody: Record<string, unknown> | null = null;
  const hub = {
    async fetch(input: string | URL | Request, init?: RequestInit) {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      lastHubUrl = u;
      if (u.includes('/admin/state')) return Response.json(makeHubState(env));
      if (u.includes('/admin/analytics/digest')) {
        if ((init?.method || 'GET').toUpperCase() === 'POST') {
          lastDigestPostBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
          return Response.json({ ok: true, status: 200, digest: { headline: 'LiteCR Weekly Digest', text: 'Digest body', totalPrs: 1, days: 7 } });
        }
        return Response.json({
          schedule: 'mon-09',
          webhookConfigured: true,
          lastSentAt: 1700000000000,
          lastSlotKey: '2026-12-07T09Z',
          digest: { headline: 'LiteCR Weekly Digest', text: 'Digest preview text', totalPrs: 1, days: 7 },
        });
      }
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
  assert.equal((await handleAdmin(new Request('https://bot.example/admin/api/analytics/digest'), env, hub)).status, 401);

  const session = await createOAuthSessionCookieValue(env.GITHUB_OAUTH_CLIENT_SECRET!, 'alice');
  const csrf = await deriveCsrfToken(env.GITHUB_OAUTH_CLIENT_SECRET!, session.nonce);
  const authHeaders = { cookie: `litecr_admin_session=${session.value}` };

  // Invalid days rejected with 400
  const badDays = await handleAdmin(new Request('https://bot.example/admin/api/analytics?days=999', { headers: authHeaders }), env, hub);
  assert.equal(badDays.status, 400);

  // Valid JSON analytics (including agent filter forwarding)
  const okJson = await handleAdmin(new Request('https://bot.example/admin/api/analytics?days=7&repo=acme/app&author=alice&agent=Claude+Code', { headers: authHeaders }), env, hub);
  assert.equal(okJson.status, 200);
  assert.equal(okJson.headers.get('cache-control'), 'no-store');
  assert.match(lastHubUrl, /days=7&repo=acme%2Fapp&author=alice&agent=Claude\+Code/);
  const jsonBody = await okJson.json() as AnalyticsResponse;
  assert.equal(jsonBody.summary.totalPrs, 1);

  // CSV export requests limit=0 from Hub so all matching PRs are exported
  const okCsv = await handleAdmin(new Request('https://bot.example/admin/api/analytics.csv?days=30', { headers: authHeaders }), env, hub);
  assert.equal(okCsv.status, 200);
  assert.match(lastHubUrl, /limit=0/);
  assert.match(okCsv.headers.get('content-type') || '', /text\/csv/);
  assert.match(okCsv.headers.get('content-disposition') || '', /litecr-pr-analytics-30d\.csv/);
  const csvText = await okCsv.text();
  assert.match(csvText, /acme\/app,7,Clean PR,alice,Human/);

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

  // Weekly digest preview GET validates days and forwards server-derived dashboardUrl
  const badDigDays = await handleAdmin(new Request('https://bot.example/admin/api/analytics/digest?days=999', { headers: authHeaders }), env, hub);
  assert.equal(badDigDays.status, 400);
  const okDigGet = await handleAdmin(new Request('https://bot.example/admin/api/analytics/digest?days=7&repo=acme/app', { headers: authHeaders }), env, hub);
  assert.equal(okDigGet.status, 200);
  assert.match(lastHubUrl, /dashboardUrl=https%3A%2F%2Fbot\.example%2Fadmin/);
  assert.match(lastHubUrl, /repo=acme%2Fapp/);

  // Weekly digest manual send POST enforces CSRF + same-origin and forwards dashboardUrl
  const digNoCsrf = await handleAdmin(new Request('https://bot.example/admin/api/analytics/digest', {
    method: 'POST',
    headers: { ...authHeaders, origin: 'https://bot.example', 'content-type': 'application/json' },
    body: JSON.stringify({ days: 7 }),
  }), env, hub);
  assert.equal(digNoCsrf.status, 403);
  const okDigPost = await handleAdmin(new Request('https://bot.example/admin/api/analytics/digest', {
    method: 'POST',
    headers: { ...authHeaders, origin: 'https://bot.example', 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: JSON.stringify({ days: 7, repo: 'acme/app' }),
  }), env, hub);
  assert.equal(okDigPost.status, 200);
  assert.deepEqual(lastDigestPostBody, { days: 7, repo: 'acme/app', dashboardUrl: 'https://bot.example/admin' });

  // Dashboard HTML includes the Analytics tab and Phase 2 panels
  const pageRes = await handleAdmin(new Request('https://bot.example/admin', { headers: authHeaders }), env, hub);
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.match(html, /data-tab="analytics"/);
  assert.match(html, /id="panel-analytics"/);
  assert.match(html, /id="btn-an-backfill"/);
  assert.match(html, /id="an-filter-agent"/);
  assert.match(html, /id="an-kpi-cost"/);
  assert.match(html, /id="an-kpi-health"/);
  assert.match(html, /id="an-hotspots-body"/);
  assert.match(html, /id="an-health-body"/);
  assert.match(html, /data-group="model"/);
  assert.match(html, /data-group="agent"/);
});

test('Phase 2 helpers: usage extraction, USD cost estimation, coding agent detection, and 429 classification', () => {
  const u1 = extractAiSdkUsage({
    inputTokens: 100_000,
    outputTokens: 4_000,
    cachedInputTokens: 60_000,
    reasoningTokens: 500,
  });
  const u2 = extractAiSdkUsage({
    promptTokens: 50_000,
    completionTokens: 1_000,
    inputTokenDetails: { cacheReadTokens: 20_000 },
  });
  const total = addUsageStats(u1, u2);
  assert.deepEqual(total, {
    inputTokens: 150_000,
    outputTokens: 5_000,
    cacheReadTokens: 80_000,
    reasoningTokens: 500,
  });

  // Claude Sonnet: $3/M uncached input, $0.3/M cache read, $15/M output
  // uncached = 70k * 3e-6 = 0.21; cache = 80k * 0.3e-6 = 0.024; out = 5k * 15e-6 = 0.075 => 0.309
  const sonnetCost = estimateUsageCostUsd('claude-sonnet-5-5', total);
  assert.equal(sonnetCost, 0.309);
  assert.equal(estimateUsageCostUsd('unknown-local-model', total), null);
  assert.equal(estimateUsageCostUsd('claude-sonnet-5-5', { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 }), null);

  // Claude Opus pricing: 4.0 / 4.1 use legacy $15/$75/$1.5; 4.5+ / 5.x use $5/$25/$0.5
  const opusUsage = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 };
  assert.equal(estimateUsageCostUsd('claude-opus-4', opusUsage), 15);
  assert.equal(estimateUsageCostUsd('claude-opus-4-0', opusUsage), 15);
  assert.equal(estimateUsageCostUsd('claude-opus-4-1', opusUsage), 15);
  assert.equal(estimateUsageCostUsd('claude-opus-4-1-20250805', opusUsage), 15);
  assert.equal(estimateUsageCostUsd('claude-opus-4-20250514', opusUsage), 15);
  assert.equal(estimateUsageCostUsd('claude-opus-4-5', opusUsage), 5);
  assert.equal(estimateUsageCostUsd('claude-opus-4-5-20251101', opusUsage), 5);
  assert.equal(estimateUsageCostUsd('claude-opus-4.5', opusUsage), 5);
  assert.equal(estimateUsageCostUsd('claude-opus-4-6', opusUsage), 5);
  assert.equal(estimateUsageCostUsd('claude-opus-4-10', opusUsage), 5);
  assert.equal(estimateUsageCostUsd('claude-opus-5-5', opusUsage), 5);

  // Per-stage cost override: main (Opus $5/M) + verifier (Haiku $1/M) summed per stage
  const mainCost = estimateUsageCostUsd('claude-opus-4-5', { inputTokens: 100_000, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 })!;
  const verifyCost = estimateUsageCostUsd('claude-haiku-4-5', { inputTokens: 200_000, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 })!;
  const mixedRound = buildReviewRoundMetrics({
    pr: { title: 'Mixed models', user: { login: 'alice' } },
    head: 'abc1234',
    diff: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n',
    produced: { complexity: 2, review_minutes: 5 },
    comments: [],
    verdict: 'clean',
    model: 'claude-opus-4-5',
    usage: { inputTokens: 300_000, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 },
    estCostUsd: mainCost + verifyCost,
  });
  // 100k Opus ($0.5) + 200k Haiku ($0.2) = $0.7 (not 300k Opus = $1.5)
  assert.equal(mixedRound.estCostUsd, 0.7);

  // Unknown main model still keeps known verifier cost when passed via estCostUsd
  const unknownMainRound = buildReviewRoundMetrics({
    pr: { title: 'Unknown main', user: { login: 'alice' } },
    head: 'def5678',
    diff: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n',
    produced: { complexity: 2, review_minutes: 5 },
    comments: [],
    verdict: 'clean',
    model: 'custom-local-model',
    usage: { inputTokens: 200_000, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 },
    estCostUsd: verifyCost,
  });
  assert.equal(unknownMainRound.estCostUsd, 0.2);

  assert.equal(detectCodingAgent('feat: x\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>'), 'GitHub Copilot');
  assert.equal(detectCodingAgent(['feat: worker commit\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>'], 'alice'), 'GitHub Copilot');
  assert.equal(detectCodingAgent([], 'Copilot'), 'GitHub Copilot');
  assert.equal(detectCodingAgent('fix: y\n\nCo-Authored-By: Claude <noreply@anthropic.com>'), 'Claude Code');
  assert.equal(detectCodingAgent('refactor: z\n\nCo-authored-by: Codex <noreply@openai.com>'), 'Codex');
  assert.equal(detectCodingAgent('', 'dependabot[bot]'), 'Dependency Bot');
  assert.equal(detectCodingAgent('feat: normal commit', 'alice'), 'Human');

  assert.equal(isRateLimitDetail('AI_APICallError: Too Many Requests'), true);
  assert.equal(isRateLimitDetail('HTTP 429 rate limit exceeded'), true);
  assert.equal(isRateLimitDetail('git clone failed: permission denied'), false);
});

test('Phase 2 SQLite: v1-to-v2 schema migration, byAgent/byModel/hotspots, agent filtering, and opsHealth', () => {
  const sql = makeMockSqlStorage();
  // Seed a legacy v1 schema (without Phase 2 columns) + tasks table
  sql.exec(`CREATE TABLE review_rounds (
    repo TEXT NOT NULL, pr INTEGER NOT NULL, head_sha TEXT NOT NULL,
    reviewed_at INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'live',
    verdict TEXT NOT NULL, complexity INTEGER NOT NULL, complexity_source TEXT NOT NULL,
    review_minutes INTEGER NOT NULL, files_changed INTEGER NOT NULL,
    additions INTEGER NOT NULL, deletions INTEGER NOT NULL, directories_touched INTEGER NOT NULL,
    blocking_count INTEGER NOT NULL, note_count INTEGER NOT NULL,
    p1_count INTEGER NOT NULL, p2_count INTEGER NOT NULL, p3_count INTEGER NOT NULL,
    prev_fixed INTEGER NOT NULL, prev_still_present INTEGER NOT NULL, prev_withdrawn INTEGER NOT NULL,
    verify_dropped INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
    model TEXT NOT NULL DEFAULT '', categories_json TEXT NOT NULL DEFAULT '{}',
    review_url TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (repo, pr, head_sha)
  )`);
  sql.exec(`CREATE TABLE pr_metrics (
    repo TEXT NOT NULL, pr INTEGER NOT NULL, title TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL DEFAULT '', repo_private INTEGER,
    pr_state TEXT NOT NULL DEFAULT 'open', first_reviewed_at INTEGER NOT NULL,
    last_reviewed_at INTEGER NOT NULL, merged_at INTEGER, rounds INTEGER NOT NULL,
    first_verdict TEXT NOT NULL, latest_verdict TEXT NOT NULL, max_complexity INTEGER NOT NULL,
    complexity_source TEXT NOT NULL, est_review_minutes INTEGER NOT NULL,
    files_changed INTEGER NOT NULL, additions INTEGER NOT NULL, deletions INTEGER NOT NULL,
    directories_touched INTEGER NOT NULL, total_blocking INTEGER NOT NULL, total_notes INTEGER NOT NULL,
    p1_count INTEGER NOT NULL, p2_count INTEGER NOT NULL, p3_count INTEGER NOT NULL,
    fixed_count INTEGER NOT NULL, still_present_count INTEGER NOT NULL, withdrawn_count INTEGER NOT NULL,
    verify_dropped INTEGER NOT NULL, avg_duration_ms INTEGER NOT NULL,
    quality_grade TEXT NOT NULL, quality_score INTEGER NOT NULL,
    quality_reasons_json TEXT NOT NULL DEFAULT '[]', categories_json TEXT NOT NULL DEFAULT '{}',
    review_url TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL,
    PRIMARY KEY (repo, pr)
  )`);
  sql.exec(`CREATE TABLE tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, pr INTEGER NOT NULL,
    trigger TEXT NOT NULL, state TEXT NOT NULL, provider TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`);

  const now = Date.now();
  // Insert a pre-existing v1 row before migrating
  sql.exec(
    `INSERT INTO review_rounds (repo, pr, head_sha, reviewed_at, source, verdict, complexity, complexity_source,
      review_minutes, files_changed, additions, deletions, directories_touched,
      blocking_count, note_count, p1_count, p2_count, p3_count,
      prev_fixed, prev_still_present, prev_withdrawn, verify_dropped, duration_ms, model, categories_json, review_url)
     VALUES ('acme/app', 1, 'old1111', ?, 'live', 'clean', 2, 'ai', 8, 2, 20, 5, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 10000, 'claude-sonnet-5-5', '{}', '')`,
    now - 5 * 3600_000,
  );
  sql.exec(
    `INSERT INTO pr_metrics (repo, pr, title, author, repo_private, pr_state, first_reviewed_at, last_reviewed_at, merged_at,
      rounds, first_verdict, latest_verdict, max_complexity, complexity_source, est_review_minutes,
      files_changed, additions, deletions, directories_touched, total_blocking, total_notes,
      p1_count, p2_count, p3_count, fixed_count, still_present_count, withdrawn_count, verify_dropped,
      avg_duration_ms, quality_grade, quality_score, quality_reasons_json, categories_json, review_url, updated_at)
     VALUES ('acme/app', 1, 'Legacy PR', 'alice', 0, 'merged', ?, ?, ?, 1, 'clean', 'clean', 2, 'ai', 8, 2, 20, 5, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 10000, 'A', 100, '[]', '{}', '', ?)`,
    now - 5 * 3600_000, now - 5 * 3600_000, now - 4 * 3600_000, now - 4 * 3600_000,
  );

  // Idempotent migration adds Phase 2 columns without losing legacy rows
  initAnalyticsSchema(sql);
  initAnalyticsSchema(sql);

  // Record a Phase 2 live round with tokens, cost, stage timings, coding agent, and file hotspots
  const p2Metrics = buildReviewRoundMetrics({
    pr: { title: 'AI Auth Refactor', user: { login: 'bob' } },
    head: 'new2222',
    diff: 'diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1,1 +1,2 @@\n-a\n+b\n+c\n',
    produced: { complexity: 3, review_minutes: 15 },
    verdict: 'blocking',
    comments: [
      { path: 'src/auth.ts', severity: 'blocking', category: 'security', body: '**[P1] Missing auth** Check token' },
      { path: 'src/auth.ts', severity: 'note', category: 'maintainability', body: '**[P3] Nit** Rename' },
      { path: 'src/db.ts', severity: 'blocking', category: 'bug', body: '**[P2] Null ref** Guard null' },
    ],
    verifyDropped: 1,
    durationMs: 28000,
    model: 'claude-opus-5-5',
    usage: { inputTokens: 80_000, outputTokens: 3_000, cacheReadTokens: 40_000, reasoningTokens: 200 },
    stages: { reviewMs: 16000, verifyMs: 8000, diagramMs: 4000 },
    aiAgent: 'Claude Code',
    reviewedAt: now - 1800_000,
  });
  recordReviewRound(sql, {
    repo: 'acme/app',
    pr: 2,
    metrics: p2Metrics,
    source: 'live',
  });

  // Seed tasks rows for opsHealth (including retries + 429 failure + reopened old task + stale old task)
  const dayMs = 24 * 3600_000;
  sql.exec(
    `INSERT INTO tasks (repo, pr, trigger, state, provider, attempts, detail, created_at, updated_at)
     VALUES ('acme/app', 1, 'opened', 'done', 'self-hosted', 1, '', ?, ?),
            ('acme/app', 2, 'opened', 'done', 'self-hosted', 2, 'recovered after retry', ?, ?),
            ('acme/app', 3, 'opened', 'failed', 'self-hosted', 3, 'AI_APICallError: Too Many Requests', ?, ?),
            ('acme/app', 4, 'opened', 'done', 'worker', 1, '', ?, ?),
            ('acme/app', 5, 'reopened', 'failed', 'self-hosted', 2, 'HTTP 429 rate limited on reopen', ?, ?),
            ('acme/app', 6, 'opened', 'failed', 'self-hosted', 1, 'old stale failure', ?, ?)`,
    now - 3600_000, now - 3500_000,
    now - 2400_000, now - 2300_000,
    now - 1200_000, now - 1100_000,
    now - 600_000, now - 500_000,
    now - 40 * dayMs, now - 300_000, // created 40d ago, reopened & failed 5m ago -> MUST be included
    now - 45 * dayMs, now - 40 * dayMs, // stale 40d ago -> MUST be excluded from 30d window
  );

  const report = queryAnalytics(sql, { days: 30 }, now);
  assert.equal(report.summary.totalPrs, 2);
  assert.equal(report.summary.totalInputTokens, 80_000);
  assert.equal(report.summary.totalOutputTokens, 3_000);
  assert.equal(report.summary.totalCacheReadTokens, 40_000);
  assert.equal(report.summary.cacheHitRate, 0.5);
  assert.ok(report.summary.totalEstCostUsd !== null && report.summary.totalEstCostUsd > 0);
  assert.equal(report.summary.avgReviewMs, 16000);
  assert.equal(report.summary.avgVerifyMs, 8000);
  assert.equal(report.summary.avgDiagramMs, 4000);

  // Breakdown by agent & model
  assert.deepEqual(report.filters.agents, ['Claude Code', 'Human']);
  assert.equal(report.byAgent.length, 2);
  assert.equal(report.byModel.length, 2);
  const opusRow = report.byModel.find(m => m.model === 'claude-opus-5-5')!;
  assert.equal(opusRow.rounds, 1);
  assert.equal(opusRow.blockingRate, 1);
  assert.equal(opusRow.verifyDropRate, 0.25); // 1 dropped / (3 findings + 1 dropped)

  // Hotspots sorted by blocking desc
  assert.equal(report.hotspots.length, 2);
  assert.equal(report.hotspots[0]!.path, 'src/auth.ts');
  assert.equal(report.hotspots[0]!.findings, 2);
  assert.equal(report.hotspots[0]!.blocking, 1);
  assert.equal(report.hotspots[0]!.p1, 1);

  // Ops health (includes reopened PR #5 with old created_at, excludes stale PR #6)
  assert.equal(report.opsHealth.available, true);
  assert.equal(report.opsHealth.totalTasks, 5);
  assert.equal(report.opsHealth.done, 3);
  assert.equal(report.opsHealth.failed, 2);
  assert.equal(report.opsHealth.successRate, 0.6);
  assert.equal(report.opsHealth.retriedTasks, 3);
  assert.equal(report.opsHealth.rateLimitErrors, 2);
  assert.equal(report.opsHealth.byProvider.length, 2);
  assert.equal(report.opsHealth.recentErrors.length, 2);
  assert.equal(report.opsHealth.recentErrors[0]!.pr, 5);
  assert.equal(report.opsHealth.recentErrors[0]!.rateLimited, true);
  assert.equal(report.opsHealth.recentErrors[1]!.pr, 3);
  assert.equal(report.opsHealth.recentErrors[1]!.rateLimited, true);

  // Filter by coding agent
  const claudeOnly = queryAnalytics(sql, { days: 30, agent: 'Claude Code' }, now);
  assert.equal(claudeOnly.summary.totalPrs, 1);
  assert.equal(claudeOnly.prs[0]!.pr, 2);
  const humanOnly = queryAnalytics(sql, { days: 30, agent: 'Human' }, now);
  assert.equal(humanOnly.summary.totalPrs, 1);
  assert.equal(humanOnly.prs[0]!.pr, 1);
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

test('Batch 2: verifier impact, category signal, merged-with-blocking tracking, and tuning hints', () => {
  const sql = makeMockSqlStorage();
  initAnalyticsSchema(sql);
  const now = 1_760_000_000_000;

  // PR #10: merged while latest verdict is still blocking, with verifier stats and mixed category severities
  const pr10Metrics = buildReviewRoundMetrics({
    pr: { title: 'Risky payment hotfix', user: { login: 'alice' } },
    head: 'aaa1010',
    diff: 'diff --git a/src/pay.ts b/src/pay.ts\n--- a/src/pay.ts\n+++ b/src/pay.ts\n@@ -1,1 +1,3 @@\n-old\n+new1\n+new2\n',
    produced: { complexity: 4, review_minutes: 25 },
    verdict: 'blocking',
    comments: [
      { path: 'src/pay.ts', severity: 'blocking', category: 'security', body: '**[P1] Missing HMAC check** Verify signature' },
      { path: 'src/pay.ts', severity: 'blocking', category: 'bug', body: '**[P1] Double charge** Missing idempotency key' },
      { path: 'src/pay.ts', severity: 'note', category: 'maintainability', body: '**[P3] Rename helper** Clarify intent' },
    ],
    previous: [
      { ref: 1, path: 'src/pay.ts', line: 10, title: 'Guard', status: 'withdrawn', note: 'Already guarded upstream' },
      { ref: 2, path: 'src/pay.ts', line: 20, title: 'Test path', status: 'withdrawn', note: 'Test-only path' },
      { ref: 3, path: 'src/pay.ts', line: 30, title: 'Fallback', status: 'withdrawn', note: 'Intentional fallback' },
      { ref: 4, path: 'src/pay.ts', line: 40, title: 'Fixed bug', status: 'fixed', note: 'Fixed' },
    ],
    verifyDropped: 2,
    verifyDowngraded: 1,
    verifyChecked: 8,
    durationMs: 22_000,
    model: 'claude-opus-5-5',
    reviewedAt: now - 7200_000,
  });
  recordReviewRound(sql, {
    repo: 'acme/pay',
    pr: 10,
    prState: 'merged',
    mergedAt: now - 3600_000,
    metrics: pr10Metrics,
    source: 'live',
  });

  // PR #11: clean merged PR (should NOT be flagged mergedWithBlocking)
  const pr11Metrics = buildReviewRoundMetrics({
    pr: { title: 'Clean refactor', user: { login: 'bob' } },
    head: 'bbb1111',
    diff: 'diff --git a/src/util.ts b/src/util.ts\n--- a/src/util.ts\n+++ b/src/util.ts\n@@ -1,1 +1,2 @@\n-a\n+b\n',
    produced: { complexity: 2, review_minutes: 6 },
    verdict: 'clean',
    comments: [],
    verifyDropped: 0,
    verifyDowngraded: 0,
    verifyChecked: 2,
    durationMs: 9_000,
    model: 'claude-opus-5-5',
    reviewedAt: now - 5400_000,
  });
  recordReviewRound(sql, {
    repo: 'acme/pay',
    pr: 11,
    prState: 'merged',
    mergedAt: now - 1800_000,
    metrics: pr11Metrics,
    source: 'live',
  });

  // PR #12: open PR with blocking finding (NOT merged -> NOT mergedWithBlocking)
  const pr12Metrics = buildReviewRoundMetrics({
    pr: { title: 'WIP auth migration', user: { login: 'carol' } },
    head: 'ccc1212',
    diff: 'diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1,1 +1,2 @@\n-x\n+y\n',
    produced: { complexity: 3, review_minutes: 12 },
    verdict: 'blocking',
    comments: [
      { path: 'src/auth.ts', severity: 'blocking', category: 'security', body: '**[P1] Weak token** Use CSPRNG' },
      { path: 'src/auth.ts', severity: 'note', category: 'security', body: '**[P2] Log context** Add request id' },
    ],
    verifyDropped: 1,
    verifyDowngraded: 1,
    verifyChecked: 5,
    durationMs: 15_000,
    model: 'claude-opus-5-5',
    reviewedAt: now - 1200_000,
  });
  recordReviewRound(sql, {
    repo: 'acme/pay',
    pr: 12,
    prState: 'open',
    metrics: pr12Metrics,
    source: 'live',
  });

  const report = queryAnalytics(sql, { days: 30 }, now);
  // Verifier aggregates
  assert.equal(report.summary.verifyDroppedTotal, 3);
  assert.equal(report.summary.verifyDowngradedTotal, 2);
  assert.equal(report.summary.verifyCheckedTotal, 15);
  assert.equal(report.summary.verifyDropRate, 0.2); // 3 / 15
  assert.equal(report.summary.verifyDowngradeRate, 0.133); // 2 / 15

  // Merged-with-blocking tracking
  assert.equal(report.summary.mergedWithBlockingCount, 1);
  assert.equal(report.summary.mergedWithBlockingRate, 0.5); // 1 of 2 merged PRs
  assert.equal(report.mergedWithBlockingPrs.length, 1);
  assert.equal(report.mergedWithBlockingPrs[0]!.pr, 10);
  const pr10 = report.prs.find(p => p.pr === 10)!;
  const pr11 = report.prs.find(p => p.pr === 11)!;
  const pr12 = report.prs.find(p => p.pr === 12)!;
  assert.equal(pr10.mergedWithBlocking, true);
  assert.equal(pr11.mergedWithBlocking, false);
  assert.equal(pr12.mergedWithBlocking, false);

  // Model verifyDropRate uses exact verifyChecked when present
  assert.equal(report.byModel[0]!.verifyDropRate, 0.2);

  // Category signal sorted by blocking desc
  const secRow = report.categorySignal.find(c => c.category === 'security')!;
  assert.equal(secRow.total, 3);
  assert.equal(secRow.blocking, 2);
  assert.equal(secRow.notes, 1);
  assert.equal(secRow.blockingShare, 0.667);
  assert.equal(secRow.prs, 2);

  const maintRow = report.categorySignal.find(c => c.category === 'maintainability')!;
  assert.equal(maintRow.total, 1);
  assert.equal(maintRow.blocking, 0);
  assert.equal(maintRow.notes, 1);
  assert.equal(maintRow.blockingShare, 0);

  // Tuning hints include merged-with-blocking warning, high false-positive rate warning, and positive verifier filtering hint
  assert.ok(report.tuningHints.some(h => h.level === 'warn' && /merged with unresolved blocking/i.test(h.title)));
  assert.ok(report.tuningHints.some(h => h.level === 'warn' && /false-positive withdrawal/i.test(h.title) && Boolean(h.configSnippet)));
  assert.ok(report.tuningHints.some(h => h.level === 'good' && /Verifier filtered 5 noisy findings/i.test(h.title)));

  // CSV includes new Batch 2 columns
  const csv = serializeAnalyticsCsv(report.prs);
  assert.ok(csv.includes('verify_dropped,verify_downgraded,verify_checked,merged_with_blocking'));
  assert.ok(csv.includes(',2,1,8,true,'));

  // Tuning hints reference .github/review-bot.yml and emit valid parseRepoConfig YAML
  for (const h of report.tuningHints) {
    assert.ok(!h.detail.includes('.litecr.yml'), `unexpected .litecr.yml mention in ${h.title}`);
  }
  const fpAndP3Hints = buildTuningHints({
    summary: {
      ...report.summary,
      falsePositiveRate: 0.35,
      withdrawnCount: 5,
      totalP1: 1,
      totalP2: 2,
      totalP3: 15,
      resolutionRate: 0.2,
    },
    categorySignal: report.categorySignal,
    opsHealth: report.opsHealth,
  });
  const fpHint = fpAndP3Hints.find(h => /false-positive withdrawal/i.test(h.title));
  assert.ok(fpHint?.configSnippet);
  const parsedFp = parseRepoConfig(fpHint!.configSnippet!);
  assert.equal(parsedFp.verify, 'all');
  assert.ok(parsedFp.path_instructions.length > 0);

  const p3Hint = fpAndP3Hints.find(h => /P3 notes dominate/i.test(h.title));
  assert.ok(p3Hint?.configSnippet);
  const parsedP3 = parseRepoConfig(p3Hint!.configSnippet!);
  assert.ok(parsedP3.path_filters.length > 0);
});

test('Batch 2 edge cases: notes-only merged PR is not mergedWithBlocking and mixed legacy/new verifier rates stay <= 1', () => {
  // Merged notes-only PR with an open P3 note (prevStillPresent > 0) must NOT be flagged mergedWithBlocking
  assert.equal(
    isMergedWithBlocking({
      prState: 'merged',
      latestVerdict: 'notes',
      roundDetails: [{ verdict: 'notes', blockingCount: 0 }],
    }),
    false,
  );

  const sql = makeMockSqlStorage();
  initAnalyticsSchema(sql);
  const now = 1_760_100_000_000;

  // Legacy round: verifyDropped=5, verifyChecked=0 (recorded before verify_checked column existed)
  const legacyRound = buildReviewRoundMetrics({
    pr: { title: 'Legacy PR', user: { login: 'alice' } },
    head: '111aaaa',
    diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,2 @@\n-a\n+b\n',
    produced: { complexity: 2, review_minutes: 8 },
    verdict: 'notes',
    comments: [
      { path: 'src/a.ts', severity: 'note', category: 'style', body: '**[P3] Minor naming** Rename' },
    ],
    previous: [
      { ref: 1, path: 'src/a.ts', line: 5, title: 'Minor nit', status: 'still_present', note: 'Still open P3 note' },
    ],
    verifyDropped: 5,
    verifyChecked: 0,
    durationMs: 10_000,
    model: 'claude-opus-5-5',
    reviewedAt: now - 7200_000,
  });
  recordReviewRound(sql, {
    repo: 'acme/app',
    pr: 20,
    prState: 'merged',
    mergedAt: now - 3600_000,
    metrics: legacyRound,
    source: 'live',
  });

  // New round: verifyChecked=4, verifyDropped=0, verifyDowngraded=1
  const newRound = buildReviewRoundMetrics({
    pr: { title: 'New PR', user: { login: 'bob' } },
    head: '222bbbb',
    diff: 'diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1,1 +1,2 @@\n-x\n+y\n',
    produced: { complexity: 2, review_minutes: 8 },
    verdict: 'clean',
    comments: [],
    verifyDropped: 0,
    verifyDowngraded: 1,
    verifyChecked: 4,
    durationMs: 11_000,
    model: 'claude-opus-5-5',
    reviewedAt: now - 1800_000,
  });
  recordReviewRound(sql, {
    repo: 'acme/app',
    pr: 21,
    prState: 'merged',
    mergedAt: now - 900_000,
    metrics: newRound,
    source: 'live',
  });

  // PR #22: verifier never ran (verifyChecked=0, verifyDropped=0, verifyMs=0) on same model
  // Must NOT dilute claude-opus-5-5's verifyDropRate
  const unverifiedRound = buildReviewRoundMetrics({
    pr: { title: 'Unverified PR', user: { login: 'carol' } },
    head: '333cccc',
    diff: 'diff --git a/src/c.ts b/src/c.ts\n--- a/src/c.ts\n+++ b/src/c.ts\n@@ -1,1 +1,2 @@\n-m\n+n\n',
    produced: { complexity: 2, review_minutes: 8 },
    verdict: 'notes',
    comments: [
      { path: 'src/c.ts', severity: 'note', category: 'style', body: '**[P3] Nit 1**' },
      { path: 'src/c.ts', severity: 'note', category: 'style', body: '**[P3] Nit 2**' },
      { path: 'src/c.ts', severity: 'note', category: 'style', body: '**[P3] Nit 3**' },
    ],
    verifyDropped: 0,
    verifyChecked: 0,
    durationMs: 9_000,
    model: 'claude-opus-5-5',
    reviewedAt: now - 1200_000,
  });
  recordReviewRound(sql, {
    repo: 'acme/app',
    pr: 22,
    prState: 'merged',
    mergedAt: now - 600_000,
    metrics: unverifiedRound,
    source: 'live',
  });

  // PR #23: model used ONLY on repos with verify off -> verifyDropRate must be null (not 0)
  const verifyOffModelRound = buildReviewRoundMetrics({
    pr: { title: 'Verify-off model PR', user: { login: 'dave' } },
    head: '444dddd',
    diff: 'diff --git a/src/d.ts b/src/d.ts\n--- a/src/d.ts\n+++ b/src/d.ts\n@@ -1,1 +1,2 @@\n-p\n+q\n',
    produced: { complexity: 2, review_minutes: 8 },
    verdict: 'notes',
    comments: [
      { path: 'src/d.ts', severity: 'note', category: 'style', body: '**[P3] Nit**' },
    ],
    verifyDropped: 0,
    verifyChecked: 0,
    durationMs: 8_000,
    model: 'gpt-5-mini',
    reviewedAt: now - 900_000,
  });
  recordReviewRound(sql, {
    repo: 'acme/app',
    pr: 23,
    prState: 'merged',
    mergedAt: now - 300_000,
    metrics: verifyOffModelRound,
    source: 'live',
  });

  const report = queryAnalytics(sql, { days: 30 }, now);
  // PR #20 was notes-only with prevStillPresent=1; must NOT count as mergedWithBlocking
  assert.equal(report.summary.mergedWithBlockingCount, 0);
  assert.equal(report.prs.find(p => p.pr === 20)!.mergedWithBlocking, false);

  // Summary drop rate only uses rounds with verifyChecked > 0 (0 / 4 = 0, never 5 / 4 = 1.25)
  assert.equal(report.summary.verifyDroppedTotal, 5);
  assert.equal(report.summary.verifyCheckedTotal, 4);
  assert.equal(report.summary.verifyDropRate, 0);
  assert.equal(report.summary.verifyDowngradeRate, 0.25);

  // Model drop rate excludes PR #22 (verify off) and combines checked & legacy cleanly: (0 + 5) / (4 + 1 + 5) = 0.5 <= 1
  const opusModel = report.byModel.find(m => m.model === 'claude-opus-5-5')!;
  assert.equal(opusModel.verifyDropRate, 0.5);
  assert.ok((opusModel.verifyDropRate ?? 0) <= 1);
  // Model used exclusively with verify off has verifyDropRate === null
  const miniModel = report.byModel.find(m => m.model === 'gpt-5-mini')!;
  assert.equal(miniModel.verifyDropRate, null);
});

test('classifyPrSizeBucket, computePercentile, summarizeStageHours, and computePrCycleMetrics handle boundaries & edge cases', () => {
  assert.equal(classifyPrSizeBucket(-10), 'XS');
  assert.equal(classifyPrSizeBucket(0), 'XS');
  assert.equal(classifyPrSizeBucket(50), 'XS');
  assert.equal(classifyPrSizeBucket(51), 'S');
  assert.equal(classifyPrSizeBucket(200), 'S');
  assert.equal(classifyPrSizeBucket(201), 'M');
  assert.equal(classifyPrSizeBucket(500), 'M');
  assert.equal(classifyPrSizeBucket(501), 'L');
  assert.equal(classifyPrSizeBucket(1000), 'L');
  assert.equal(classifyPrSizeBucket(1001), 'XL');

  assert.equal(computePercentile([], 0.5), null);
  assert.equal(computePercentile([4], 0.5), 4);
  assert.equal(computePercentile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(computePercentile([1, 2, 3, 4, 5], 0.9), 4.6);

  const stage = summarizeStageHours([-1000, 3_600_000, 7_200_000, 10_800_000]);
  assert.deepEqual(stage, { count: 3, avgHours: 2, p50Hours: 2, p90Hours: 2.8 });

  // Multi-round PR: blocking at t+1h, still blocking at t+2h, clean at t+4h, extra polish notes at t+10h, merged at t+12h
  // Time to Fix must measure first blocking (t+1h) -> first resolved round after last blocking (t+4h) = 3h, NOT 9h.
  const t0 = 1_700_000_000_000;
  const H = 3_600_000;
  const m1 = computePrCycleMetrics({
    prState: 'merged',
    prCreatedAt: t0,
    firstReviewedAt: t0 + 15 * 60_000, // 15m TTFR
    lastReviewedAt: t0 + 10 * H,
    mergedAt: t0 + 12 * H,
    roundDetails: [
      { reviewedAt: t0 + 1 * H, verdict: 'blocking' },
      { reviewedAt: t0 + 2 * H, verdict: 'blocking' },
      { reviewedAt: t0 + 4 * H, verdict: 'clean' },
      { reviewedAt: t0 + 10 * H, verdict: 'notes' },
    ],
  });
  assert.equal(m1.ttfrMinutes, 15);
  assert.equal(m1.fixHours, 3);
  assert.equal(m1.waitToMergeHours, 2);
  assert.equal(m1.cycleHours, 12);

  // Unresolved blocking round -> fixHours is null
  const mUnresolved = computePrCycleMetrics({
    prState: 'open',
    prCreatedAt: t0,
    firstReviewedAt: t0 + 600_000,
    lastReviewedAt: t0 + 3_600_000,
    mergedAt: null,
    roundDetails: [
      { reviewedAt: t0 + 600_000, verdict: 'blocking' },
      { reviewedAt: t0 + 3_600_000, verdict: 'blocking' },
    ],
  });
  assert.equal(mUnresolved.ttfrMinutes, 10);
  assert.equal(mUnresolved.fixHours, null);
  assert.equal(mUnresolved.cycleHours, null);

  // Clock skew guard: never returns negative values
  const mSkew = computePrCycleMetrics({
    prState: 'merged',
    prCreatedAt: t0 + 5 * H,
    firstReviewedAt: t0 + 2 * H,
    lastReviewedAt: t0 + 4 * H,
    mergedAt: t0 + 3 * H,
    roundDetails: [],
  });
  assert.equal(mSkew.ttfrMinutes, null);
  assert.equal(mSkew.waitToMergeHours, null);
  assert.equal(mSkew.cycleHours, null);
});

test('Batch 3 analytics: cycle time breakdown, PR size vs rework, tuning hint, lifecycle created_at, and CSV', () => {
  const sql = makeMockSqlStorage();
  initAnalyticsSchema(sql);
  const now = Date.UTC(2026, 11, 7, 16, 0, 0);
  const H = 3_600_000;
  const MIN = 60_000;

  const makeDiff = (addedLines: number, file = 'src/mod.ts'): string => {
    const body = Array.from({ length: addedLines }, (_, i) => `+const v${i} = ${i};`).join('\n');
    return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,0 +1,${addedLines} @@\n${body}\n`;
  };

  // 3 small clean PRs (XS/S) with fast TTFR & short cycle
  for (let i = 1; i <= 3; i++) {
    const created = now - (20 - i) * H;
    const rev1 = created + 6 * MIN;
    const merged = created + 1 * H;
    const metrics = buildReviewRoundMetrics({
      pr: { title: `Small PR #${i}`, user: { login: 'alice' }, created_at: new Date(created).toISOString() },
      head: `small${i}aaa`,
      diff: makeDiff(i === 1 ? 20 : 80, `src/s${i}.ts`),
      produced: { complexity: 1, review_minutes: 4 },
      verdict: 'clean',
      comments: [],
      durationMs: 9_000,
      model: 'claude-opus-5-5',
      reviewedAt: rev1,
    });
    recordReviewRound(sql, { repo: 'acme/app', pr: i, prState: 'open', metrics, source: 'live' });
    // Lifecycle webhook without created_at must preserve existing pr_created_at
    recordPrLifecycle(sql, { repo: 'acme/app', pr: i, state: 'merged', mergedAt: merged });
  }

  // 3 large PRs (L/XL) that all hit blocking on round 1 and get fixed on round 2
  for (let i = 4; i <= 6; i++) {
    const created = now - (15 - i) * H;
    const rev1 = created + 30 * MIN;
    const rev2 = rev1 + 2 * H; // 2h to fix
    const merged = rev2 + 1 * H; // 1h wait to merge -> 3.5h total cycle
    const diff = makeDiff(i === 4 ? 600 : 1200, `src/big${i}.ts`);
    const r1 = buildReviewRoundMetrics({
      pr: { title: `Big PR #${i}`, user: { login: 'bob' }, created_at: new Date(created).toISOString() },
      head: `big${i}r1`,
      diff,
      produced: { complexity: 4, review_minutes: 25 },
      verdict: 'blocking',
      comments: [{ path: `src/big${i}.ts`, severity: 'blocking', category: 'bug', body: '**[P1] Race condition**' }],
      durationMs: 22_000,
      model: 'claude-opus-5-5',
      reviewedAt: rev1,
    });
    const r2 = buildReviewRoundMetrics({
      pr: { title: `Big PR #${i}`, user: { login: 'bob' } }, // omit created_at on round 2 to test preservation
      head: `big${i}r2`,
      diff,
      produced: { complexity: 4, review_minutes: 15 },
      verdict: 'clean',
      comments: [],
      previous: [{ ref: 1, path: 'src/big.ts', line: 10, title: 'Null check', status: 'fixed', note: 'Fixed' }],
      durationMs: 14_000,
      model: 'claude-opus-5-5',
      reviewedAt: rev2,
    });
    recordReviewRound(sql, { repo: 'acme/app', pr: i, prState: 'open', metrics: r1, source: 'live' });
    recordReviewRound(sql, { repo: 'acme/app', pr: i, prState: 'merged', mergedAt: merged, metrics: r2, source: 'live' });
  }

  // Check eventPrLifecycle captures created_at
  const lifeEv = eventPrLifecycle('pull_request', {
    action: 'closed',
    repository: { full_name: 'acme/app', private: false },
    pull_request: {
      number: 99,
      title: 'With created_at',
      created_at: '2026-12-07T10:00:00Z',
      merged: true,
      merged_at: '2026-12-07T12:00:00Z',
      user: { login: 'alice' },
      head: { sha: 'a'.repeat(40) },
    },
  });
  assert.equal(lifeEv?.prCreatedAt, Date.parse('2026-12-07T10:00:00Z'));

  const report = queryAnalytics(sql, { days: 30 }, now);
  assert.equal(report.summary.totalPrs, 6);
  // TTFR samples: [6m, 6m, 6m, 30m, 30m, 30m] -> median 18m
  assert.equal(report.summary.medianTtfrMinutes, 18);
  // Time to fix samples: [2h, 2h, 2h] -> median 2h
  assert.equal(report.summary.medianFixHours, 2);
  assert.equal(report.cycleTime.timeToFix.count, 3);
  assert.equal(report.cycleTime.timeToFix.p50Hours, 2);
  // Total cycle samples: [1h, 1h, 1h, 3.5h, 3.5h, 3.5h] -> median 2.25h
  assert.equal(report.summary.medianCycleHours, 2.25);
  assert.equal(report.cycleTime.totalCycle.count, 6);
  assert.equal(report.cycleTime.totalCycle.p50Hours, 2.25);
  assert.equal(report.cycleTime.waitToMerge.count, 6);

  // Size bucket distribution: XS=1, S=2, M=0, L=1, XL=2
  assert.deepEqual(
    report.byPrSize.map(r => [r.bucket, r.prs, r.blockingPrRate]),
    [
      ['XS', 1, 0],
      ['S', 2, 0],
      ['M', 0, 0],
      ['L', 1, 1],
      ['XL', 2, 1],
    ],
  );
  const xlRow = report.byPrSize.find(r => r.bucket === 'XL')!;
  assert.equal(xlRow.avgRounds, 2);
  assert.equal(xlRow.avgFixHours, 2);
  assert.equal(xlRow.avgCycleHours, 3.5);

  // Large-PR tuning hint should fire (L+XL blocking rate 100% vs XS+S 0%)
  assert.ok(report.tuningHints.some(h => /Large PRs \(>500 lines\)/.test(h.title)));

  // CSV includes new Batch 3 columns
  const csv = serializeAnalyticsCsv(report.prs);
  const header = csv.split('\r\n')[0]!;
  assert.ok(header.includes(',pr_created_at,size_bucket,ttfr_min,fix_hours,cycle_hours,'));
  assert.ok(csv.includes(',XL,30,2,3.5,'));

  // Neither open PRs nor legacy merged PRs missing pr_created_at may skew alignedStages
  assert.equal(report.cycleTime.alignedStages.count, 6);
  const alignedBefore = { ...report.cycleTime.alignedStages };
  const openCreated = now - 50 * H;
  recordReviewRound(sql, {
    repo: 'acme/app',
    pr: 30,
    prState: 'open',
    metrics: buildReviewRoundMetrics({
      pr: { title: 'Long-lived open draft', user: { login: 'carol' }, created_at: new Date(openCreated).toISOString() },
      head: 'open30aa',
      diff: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ a/a.ts\n@@ -1,1 +1,2 @@\n a\n+b\n',
      produced: { complexity: 1, review_minutes: 3 },
      verdict: 'clean',
      comments: [],
      durationMs: 5_000,
      model: 'claude-opus-5-5',
      reviewedAt: openCreated + 48 * H,
    }),
  });
  // Legacy merged PR without pr_created_at and with a huge 24h wait-to-merge
  recordReviewRound(sql, {
    repo: 'acme/app',
    pr: 31,
    prState: 'merged',
    mergedAt: now - 1 * H,
    metrics: buildReviewRoundMetrics({
      pr: { title: 'Legacy merged without created_at', user: { login: 'dave' } },
      head: 'leg31aa',
      diff: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ a/a.ts\n@@ -1,1 +1,2 @@\n a\n+b\n',
      produced: { complexity: 1, review_minutes: 3 },
      verdict: 'clean',
      comments: [],
      durationMs: 5_000,
      model: 'claude-opus-5-5',
      reviewedAt: now - 25 * H,
    }),
  });
  const afterExtra = queryAnalytics(sql, { days: 30 }, now);
  assert.equal(afterExtra.cycleTime.ttfr.count, 7);
  assert.ok((afterExtra.cycleTime.ttfr.avgHours ?? 0) > 6);
  assert.equal(afterExtra.cycleTime.waitToMerge.count, 7);
  assert.deepEqual(afterExtra.cycleTime.alignedStages, alignedBefore);
});

test('Batch 4: buildRuleSuggestions emits parseRepoConfig-valid YAML & AGENTS.md even for special paths, plus baseline fallback', () => {
  // Empty signals -> baseline fallback
  const empty = buildRuleSuggestions({
    summary: {
      totalPrs: 0, mergedPrs: 0, openPrs: 0, totalRounds: 0, avgRoundsPerPr: 0,
      firstPassCleanCount: 0, firstPassCleanRate: 0, totalBlocking: 0, totalNotes: 0,
      totalP1: 0, totalP2: 0, totalP3: 0, fixedCount: 0, stillPresentCount: 0, withdrawnCount: 0,
      resolutionRate: null, falsePositiveRate: null, verifyDroppedTotal: 0, verifyDowngradedTotal: 0,
      verifyCheckedTotal: 0, verifyDropRate: null, verifyDowngradeRate: null,
      mergedWithBlockingCount: 0, mergedWithBlockingRate: null, avgComplexity: 0,
      avgEstReviewMinutes: 0, totalEstReviewMinutes: 0, avgQualityScore: 0,
      avgDurationMs: 0, avgReviewMs: 0, avgVerifyMs: 0, avgDiagramMs: 0,
      totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalReasoningTokens: 0,
      cacheHitRate: null, totalEstCostUsd: 0, avgCostPerRoundUsd: 0,
      avgMergeHours: null, medianTtfrMinutes: null, medianFixHours: null, medianCycleHours: null,
    },
    hotspots: [],
    categorySignal: [],
    byPrSize: [],
    days: 30,
  });
  assert.equal(empty.hasSignal, false);
  assert.equal(empty.rules.length, 0);
  const parsedEmpty = parseRepoConfig(empty.reviewBotYaml);
  assert.ok(parsedEmpty.path_instructions.length >= 1);
  assert.match(empty.agentsMarkdown, /Code Review Checklist/);
  assert.match(empty.agentsMarkdown, /Verify edge cases/);

  // Rich recurring signals including adversarial file path characters (colon, hash, quotes, brackets)
  const rich = buildRuleSuggestions({
    summary: {
      totalPrs: 12, mergedPrs: 10, openPrs: 2, totalRounds: 20, avgRoundsPerPr: 1.7,
      firstPassCleanCount: 5, firstPassCleanRate: 0.417, totalBlocking: 14, totalNotes: 20,
      totalP1: 6, totalP2: 8, totalP3: 30, fixedCount: 10, stillPresentCount: 2, withdrawnCount: 6,
      resolutionRate: 0.35, falsePositiveRate: 0.333, verifyDroppedTotal: 5, verifyDowngradedTotal: 2,
      verifyCheckedTotal: 18, verifyDropRate: 0.278, verifyDowngradeRate: 0.111,
      mergedWithBlockingCount: 1, mergedWithBlockingRate: 0.1, avgComplexity: 3.2,
      avgEstReviewMinutes: 14, totalEstReviewMinutes: 168, avgQualityScore: 76,
      avgDurationMs: 18000, avgReviewMs: 12000, avgVerifyMs: 4000, avgDiagramMs: 2000,
      totalInputTokens: 200000, totalOutputTokens: 15000, totalCacheReadTokens: 120000, totalReasoningTokens: 0,
      cacheHitRate: 0.6, totalEstCostUsd: 0.85, avgCostPerRoundUsd: 0.0425,
      avgMergeHours: 5.5, medianTtfrMinutes: 8, medianFixHours: 1.5, medianCycleHours: 4.2,
    },
    hotspots: [
      { path: 'worker/src/auth:v2#check.ts', repo: 'acme/pay', findings: 6, blocking: 4, notes: 2, p1: 3, p2: 1, p3: 2, prs: 3 },
      { path: 'src/api/orders.ts', repo: 'acme/pay', findings: 4, blocking: 2, notes: 2, p1: 1, p2: 1, p3: 2, prs: 2 },
    ],
    categorySignal: [
      { category: 'security', total: 6, blocking: 4, notes: 2, blockingShare: 0.667, prs: 4, avgQualityScore: 68 },
      { category: 'concurrency', total: 5, blocking: 3, notes: 2, blockingShare: 0.6, prs: 3, avgQualityScore: 72 },
      { category: 'bug', total: 4, blocking: 2, notes: 2, blockingShare: 0.5, prs: 3, avgQualityScore: 74 },
    ],
    byPrSize: [
      { bucket: 'XS', label: '<=50', prs: 3, merged: 3, avgRounds: 1.0, firstPassCleanRate: 1, blockingPrRate: 0.0, avgBlockingPerPr: 0, avgFindingsPerPr: 0.3, avgQualityScore: 96, avgMergeHours: 0.8, avgFixHours: null, avgCycleHours: 1.0 },
      { bucket: 'S', label: '51-200', prs: 3, merged: 3, avgRounds: 1.2, firstPassCleanRate: 0.83, blockingPrRate: 0.17, avgBlockingPerPr: 0.2, avgFindingsPerPr: 0.7, avgQualityScore: 90, avgMergeHours: 1.5, avgFixHours: 0.5, avgCycleHours: 2.0 },
      { bucket: 'M', label: '201-500', prs: 2, merged: 2, avgRounds: 1.5, firstPassCleanRate: 0.5, blockingPrRate: 0.5, avgBlockingPerPr: 0.5, avgFindingsPerPr: 1.5, avgQualityScore: 80, avgMergeHours: 2.5, avgFixHours: 1.0, avgCycleHours: 3.0 },
      { bucket: 'L', label: '501-1000', prs: 2, merged: 2, avgRounds: 2.5, firstPassCleanRate: 0, blockingPrRate: 1.0, avgBlockingPerPr: 1.5, avgFindingsPerPr: 3.5, avgQualityScore: 65, avgMergeHours: 6.0, avgFixHours: 2.5, avgCycleHours: 8.0 },
      { bucket: 'XL', label: '>1000', prs: 2, merged: 2, avgRounds: 3.0, firstPassCleanRate: 0, blockingPrRate: 1.0, avgBlockingPerPr: 2.0, avgFindingsPerPr: 4.5, avgQualityScore: 55, avgMergeHours: 9.0, avgFixHours: 4.0, avgCycleHours: 12.0 },
    ],
    repo: 'acme/pay',
    days: 30,
  });

  assert.equal(rich.hasSignal, true);
  assert.ok(rich.rules.some(r => r.kind === 'hotspot' && r.path === 'worker/src/auth:v2#check.ts'));
  assert.ok(rich.rules.some(r => r.kind === 'category' && /security/i.test(r.summary)));
  assert.ok(rich.rules.some(r => r.kind === 'size'));

  // Generated YAML MUST parse cleanly with parseRepoConfig and preserve adversarial path + verify: all
  const parsed = parseRepoConfig(rich.reviewBotYaml);
  assert.equal(parsed.verify, 'all');
  assert.ok(parsed.path_filters.includes('!**/fixtures/**'));
  assert.ok(parsed.path_instructions.some(p => p.path.includes('worker/src/auth:v2#check.ts')));
  assert.ok(parsed.path_instructions.some(p => p.path.includes('src/api/orders.ts')));

  // AGENTS.md checklist contains hotspots, category guardrails, and PR size guidance
  assert.match(rich.agentsMarkdown, /acme\/pay/);
  assert.match(rich.agentsMarkdown, /worker\/src\/auth:v2#check\.ts/);
  assert.match(rich.agentsMarkdown, /PR Hygiene/);
  assert.match(rich.agentsMarkdown, /Keep PRs under 500/);
  assert.match(rich.agentsMarkdown, /concurrency/i);

  // Multi-repo isolation: same directory in different repos must NOT combine counts across repos
  const crossRepoBelowThreshold = buildRuleSuggestions({
    summary: {
      totalPrs: 2, mergedPrs: 2, openPrs: 0, totalRounds: 2, avgRoundsPerPr: 1,
      firstPassCleanCount: 0, firstPassCleanRate: 0, totalBlocking: 2, totalNotes: 0,
      totalP1: 2, totalP2: 0, totalP3: 0, fixedCount: 0, stillPresentCount: 0, withdrawnCount: 0,
      resolutionRate: null, falsePositiveRate: null, verifyDroppedTotal: 0, verifyDowngradedTotal: 0,
      verifyCheckedTotal: 0, verifyDropRate: null, verifyDowngradeRate: null,
      mergedWithBlockingCount: 0, mergedWithBlockingRate: 0, avgComplexity: 2,
      avgEstReviewMinutes: 10, totalEstReviewMinutes: 20, avgQualityScore: 80,
      avgDurationMs: 10000, avgReviewMs: 10000, avgVerifyMs: 0, avgDiagramMs: 0,
      totalInputTokens: 10000, totalOutputTokens: 500, totalCacheReadTokens: 0, totalReasoningTokens: 0,
      cacheHitRate: 0, totalEstCostUsd: 0.05, avgCostPerRoundUsd: 0.025,
      avgMergeHours: 2, medianTtfrMinutes: 5, medianFixHours: null, medianCycleHours: 2,
    },
    hotspots: [
      { path: 'src/api/a.ts', repo: 'acme/pay', findings: 1, blocking: 1, notes: 0, p1: 1, p2: 0, p3: 0, prs: 1 },
      { path: 'src/api/b.ts', repo: 'acme/web', findings: 1, blocking: 1, notes: 0, p1: 1, p2: 0, p3: 0, prs: 1 },
    ],
    categorySignal: [],
    byPrSize: [],
    repo: '',
    days: 30,
  });
  assert.equal(crossRepoBelowThreshold.rules.filter(r => r.kind === 'hotspot').length, 0);
  assert.ok(!crossRepoBelowThreshold.reviewBotYaml.includes('src/api/**'));

  // Two repos independently qualifying on the same directory keep per-repo attribution and valid non-duplicate YAML
  const crossRepoBothQualify = buildRuleSuggestions({
    summary: {
      totalPrs: 4, mergedPrs: 4, openPrs: 0, totalRounds: 4, avgRoundsPerPr: 1,
      firstPassCleanCount: 0, firstPassCleanRate: 0, totalBlocking: 6, totalNotes: 0,
      totalP1: 6, totalP2: 0, totalP3: 0, fixedCount: 0, stillPresentCount: 0, withdrawnCount: 0,
      resolutionRate: null, falsePositiveRate: null, verifyDroppedTotal: 0, verifyDowngradedTotal: 0,
      verifyCheckedTotal: 0, verifyDropRate: null, verifyDowngradeRate: null,
      mergedWithBlockingCount: 0, mergedWithBlockingRate: 0, avgComplexity: 2,
      avgEstReviewMinutes: 10, totalEstReviewMinutes: 40, avgQualityScore: 70,
      avgDurationMs: 10000, avgReviewMs: 10000, avgVerifyMs: 0, avgDiagramMs: 0,
      totalInputTokens: 20000, totalOutputTokens: 1000, totalCacheReadTokens: 0, totalReasoningTokens: 0,
      cacheHitRate: 0, totalEstCostUsd: 0.1, avgCostPerRoundUsd: 0.025,
      avgMergeHours: 2, medianTtfrMinutes: 5, medianFixHours: null, medianCycleHours: 2,
    },
    hotspots: [
      { path: 'src/api/a.ts', repo: 'acme/pay', findings: 2, blocking: 2, notes: 0, p1: 2, p2: 0, p3: 0, prs: 2 },
      { path: 'src/api/b.ts', repo: 'acme/pay', findings: 1, blocking: 1, notes: 0, p1: 1, p2: 0, p3: 0, prs: 1 },
      { path: 'src/api/c.ts', repo: 'acme/web', findings: 2, blocking: 2, notes: 0, p1: 2, p2: 0, p3: 0, prs: 2 },
      { path: 'src/api/d.ts', repo: 'acme/web', findings: 1, blocking: 1, notes: 0, p1: 1, p2: 0, p3: 0, prs: 1 },
    ],
    categorySignal: [],
    byPrSize: [],
    repo: '',
    days: 30,
  });
  const hsRules = crossRepoBothQualify.rules.filter(r => r.kind === 'hotspot');
  assert.equal(hsRules.length, 2);
  assert.ok(hsRules.some(r => r.evidence.startsWith('acme/pay · ')));
  assert.ok(hsRules.some(r => r.evidence.startsWith('acme/web · ')));
  assert.match(crossRepoBothQualify.agentsMarkdown, /acme\/pay · `src\/api\/\*\*`/);
  assert.match(crossRepoBothQualify.agentsMarkdown, /acme\/web · `src\/api\/\*\*`/);
  const parsedCross = parseRepoConfig(crossRepoBothQualify.reviewBotYaml);
  assert.equal(parsedCross.path_instructions.filter(p => p.path.includes('src/api/**')).length, 1);
});

test('Batch 4: buildWeeklyDigest, validateWeeklyDigest, and evaluateWeeklyDigestSlot handle formatting, catch-up, midnight wrap, and dedup', () => {
  // Schedule validation
  assert.equal(validateWeeklyDigest(''), 'off');
  assert.equal(validateWeeklyDigest('OFF'), 'off');
  assert.equal(validateWeeklyDigest('Mon-09'), 'mon-09');
  assert.equal(validateWeeklyDigest('sun-23'), 'sun-23');
  assert.equal(validateWeeklyDigest('fri-00'), 'fri-00');
  assert.throws(() => validateWeeklyDigest('mon-24'), /WEEKLY_DIGEST/);
  assert.throws(() => validateWeeklyDigest('monday-09'), /WEEKLY_DIGEST/);
  assert.throws(() => validateWeeklyDigest('mon-9'), /WEEKLY_DIGEST/);

  // mergeValidatedOverrides stores WEEKLY_DIGEST cleanly and strips default 'off'
  const env: WorkerEnvVars = makeAdminEnv();
  const enabled = mergeValidatedOverrides({}, { WEEKLY_DIGEST: 'Mon-09' }, env);
  assert.equal(enabled.WEEKLY_DIGEST, 'mon-09');
  assert.equal(settings(env, enabled).weeklyDigest, 'mon-09');
  const disabled = mergeValidatedOverrides(enabled, { WEEKLY_DIGEST: 'off' }, env);
  assert.equal(disabled.WEEKLY_DIGEST, undefined);

  // Slot evaluation: Monday 2026-12-07 09:05 UTC matches mon-09
  const mon0905 = Date.UTC(2026, 11, 7, 9, 5, 0);
  const dueExact = evaluateWeeklyDigestSlot('mon-09', mon0905, null);
  assert.ok(dueExact);
  assert.equal(dueExact.due, true);
  assert.equal(dueExact.slotKey, '2026-12-07T09Z');

  // Same slot already sent -> NOT due
  const deduped = evaluateWeeklyDigestSlot('mon-09', mon0905 + 15 * 60_000, '2026-12-07T09Z');
  assert.ok(deduped);
  assert.equal(deduped.due, false);

  // 5h 45m late (within 6h catch-up grace window) -> STILL due
  const lateCatchup = evaluateWeeklyDigestSlot('mon-09', Date.UTC(2026, 11, 7, 14, 45, 0), null);
  assert.ok(lateCatchup);
  assert.equal(lateCatchup.due, true);
  assert.equal(lateCatchup.slotKey, '2026-12-07T09Z');

  // 6h 05m late (mid-week enablement) -> NOT due (waits for next week instead of surprise-spamming)
  const pastGrace = evaluateWeeklyDigestSlot('mon-09', Date.UTC(2026, 11, 7, 15, 5, 0), null);
  assert.ok(pastGrace);
  assert.equal(pastGrace.due, false);

  // Midnight wrap: sun-23 catches up at Mon 00:15 UTC on the Sunday 23Z slot
  const mon0015 = Date.UTC(2026, 11, 7, 0, 15, 0); // Monday 00:15 UTC (2026-12-06 was Sunday)
  const wrapped = evaluateWeeklyDigestSlot('sun-23', mon0015, null);
  assert.ok(wrapped);
  assert.equal(wrapped.due, true);
  assert.equal(wrapped.slotKey, '2026-12-06T23Z');

  // Disabled schedule -> returns null
  assert.equal(evaluateWeeklyDigestSlot('off', mon0905, null), null);

  // Digest formatting on real SQLite queryAnalytics output
  const sql = makeMockSqlStorage();
  initAnalyticsSchema(sql);
  const emptyReport = queryAnalytics(sql, { days: 7 }, mon0905);
  const emptyDigest = buildWeeklyDigest(emptyReport, { dashboardUrl: 'https://bot.example/admin' });
  assert.equal(emptyDigest.prsReviewed, 0);
  assert.match(emptyDigest.text, /No pull requests were reviewed in last 7d/);

  const H = 3_600_000;
  const r = buildReviewRoundMetrics({
    pr: { title: 'Harden webhook auth', user: { login: 'alice' }, created_at: new Date(mon0905 - 5 * H).toISOString() },
    head: 'deadbeef1',
    diff: 'diff --git a/worker/src/auth.ts b/worker/src/auth.ts\n--- a/worker/src/auth.ts\n+++ b/worker/src/auth.ts\n@@ -1,1 +1,4 @@\n-old\n+a\n+b\n+c\n',
    produced: { complexity: 3, review_minutes: 10 },
    verdict: 'blocking',
    comments: [{ path: 'worker/src/auth.ts', severity: 'blocking', category: 'security', body: '**[P1] Timing leak**' }],
    durationMs: 14_000,
    model: 'claude-opus-5-5',
    reviewedAt: mon0905 - 4 * H,
    usage: { inputTokens: 10_000, outputTokens: 800, cacheReadTokens: 6_000, reasoningTokens: 0 },
  });
  recordReviewRound(sql, { repo: 'acme/app', pr: 42, prState: 'merged', mergedAt: mon0905 - 1 * H, metrics: r, source: 'live' });

  const activeReport = queryAnalytics(sql, { days: 7 }, mon0905);
  const activeDigest = buildWeeklyDigest(activeReport, { dashboardUrl: 'https://bot.example/admin' });
  assert.equal(activeDigest.prsReviewed, 1);
  assert.match(activeDigest.text, /Weekly PR Review Digest/);
  assert.match(activeDigest.text, /worker\/src\/auth\.ts/);
  assert.match(activeDigest.text, /merged with unresolved blocking/i);
  assert.match(activeDigest.text, /https:\/\/bot\.example\/admin/);
});

test('Phase 3: analytics separates False Positive from Unnecessary Blocking across summary, models, hints, and rule suggestions', () => {
  const sql = makeMockSqlStorage();
  initAnalyticsSchema(sql);
  const now = 1_760_200_000_000;

  // 2 rounds: totalBlocking = 3, verifyDowngraded = 3 -> unnecessaryBlockingRate = 3 / (3 + 3) = 0.5
  // prevWithdrawn = 0, prevFixed = 2 -> falsePositiveRate = 0 (clean separation!)
  const r1 = buildReviewRoundMetrics({
    pr: { title: 'Feature A', user: { login: 'alice' } },
    head: 'aaa1111',
    diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,2 @@\n-x\n+y\n',
    produced: { complexity: 2, review_minutes: 6 },
    verdict: 'blocking',
    comments: [
      { path: 'src/a.ts', severity: 'blocking', category: 'bug', body: '**[P1] Real bug**' },
      { path: 'src/a.ts', severity: 'blocking', category: 'bug', body: '**[P1] Real bug 2**' },
    ],
    previous: [
      { ref: 1, path: 'src/a.ts', line: 1, title: 'Prev 1', status: 'fixed', note: 'Fixed' },
      { ref: 2, path: 'src/a.ts', line: 2, title: 'Prev 2', status: 'fixed', note: 'Fixed' },
    ],
    verifyDropped: 0,
    verifyDowngraded: 2,
    verifyChecked: 4,
    model: 'anthropic:claude-sonnet-5-5',
    reviewedAt: now - 3600_000,
  });
  recordReviewRound(sql, { repo: 'acme/app', pr: 101, prState: 'open', metrics: r1, source: 'live' });

  const r2 = buildReviewRoundMetrics({
    pr: { title: 'Feature B', user: { login: 'bob' } },
    head: 'bbb2222',
    diff: 'diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1,1 +1,2 @@\n-m\n+n\n',
    produced: { complexity: 2, review_minutes: 6 },
    verdict: 'blocking',
    comments: [
      { path: 'src/b.ts', severity: 'blocking', category: 'logic', body: '**[P1] Logic bug**' },
    ],
    verifyDropped: 0,
    verifyDowngraded: 1,
    verifyChecked: 2,
    model: 'anthropic:claude-sonnet-5-5',
    reviewedAt: now - 1800_000,
  });
  recordReviewRound(sql, { repo: 'acme/app', pr: 102, prState: 'open', metrics: r2, source: 'live' });

  const report = queryAnalytics(sql, { days: 30 }, now);
  assert.equal(report.summary.falsePositiveRate, 0);
  assert.equal(report.summary.unnecessaryBlockingCount, 3);
  assert.equal(report.summary.unnecessaryBlockingRate, 0.5);
  assert.equal(report.byModel[0]?.unnecessaryBlockingRate, 0.5);

  assert.ok(
    report.tuningHints.some(h => /unnecessary blocking/i.test(h.title) && h.level === 'warn'),
    'expected unnecessary blocking warning hint',
  );
  assert.ok(
    !report.tuningHints.some(h => /false-positive withdrawal/i.test(h.title)),
    'should not trigger false-positive withdrawal hint when withdrawnCount is 0',
  );
  assert.ok(
    report.ruleSuggestions.rules.some(r => r.path === 'severity' && /blocking/i.test(r.summary)),
    'expected severity calibration rule suggestion',
  );
});

test('Phase 3: mergeAgentsMarkdown is idempotent and preserves surrounding user content', () => {
  const first = mergeAgentsMarkdown(null, '## Checklist\n- Check auth');
  assert.ok(first.startsWith(GUARDRAIL_START_MARKER));
  assert.ok(first.trim().endsWith(GUARDRAIL_END_MARKER));

  const existing = '# Repo Guide\n\nExisting team notes.\n';
  const appended = mergeAgentsMarkdown(existing, '## Checklist\n- Rule 1');
  assert.ok(appended.startsWith('# Repo Guide\n\nExisting team notes.\n\n'));
  assert.match(appended, /Rule 1/);

  const updated = mergeAgentsMarkdown(appended, '## Checklist\n- Rule 2');
  assert.ok(updated.includes('Existing team notes.'));
  assert.ok(!updated.includes('Rule 1'));
  assert.ok(updated.includes('Rule 2'));
  assert.equal(updated.split(GUARDRAIL_START_MARKER).length - 1, 1);
});

test('Phase 3: createGuardrailRulePr creates YAML PR, merges existing AGENTS.md, and reports missing permissions cleanly', async () => {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const fakeApp = {
    async repoInstallation(repo: string) {
      assert.equal(repo, 'acme/app');
      return 77;
    },
    async installationToken(_id: number, _repo?: string, _minLife?: number, perms?: Record<string, string>) {
      assert.equal(perms?.contents, 'write');
      assert.equal(perms?.pull_requests, 'write');
      return { token: 'ghs_write_tok', exp: Date.now() + 3600_000 };
    },
    async request<T = unknown>(method: string, url: string, opts?: { token?: string; body?: unknown }): Promise<T> {
      calls.push({ method, url, body: opts?.body });
      if (method === 'GET' && url === '/repos/acme/app') return { default_branch: 'main' } as T;
      if (method === 'GET' && url === '/repos/acme/app/git/ref/heads/main') return { object: { sha: 'base123' } } as T;
      if (method === 'POST' && url === '/repos/acme/app/git/refs') return { ref: 'refs/heads/x' } as T;
      if (method === 'GET' && url.includes('/contents/.github/review-bot.yml')) {
        throw new GitHubAppError('Not Found', 404);
      }
      if (method === 'GET' && url.includes('/contents/AGENTS.md')) {
        return {
          sha: 'existing-sha-9',
          encoding: 'base64',
          content: utf8ToBase64('# Custom AGENTS\nKeep tests fast.\n'),
        } as T;
      }
      if (method === 'PUT' && url.includes('/contents/')) return { commit: { sha: 'newcommit' } } as T;
      if (method === 'POST' && url === '/repos/acme/app/pulls') {
        return { html_url: 'https://github.com/acme/app/pull/88', number: 88 } as T;
      }
      throw new Error(`unexpected ${method} ${url}`);
    },
  };

  // 1. Fresh .github/review-bot.yml PR
  const yamlRes = await createGuardrailRulePr({
    app: fakeApp,
    repo: 'acme/app',
    target: 'yaml',
    content: 'verify: all\n',
    rules: [{ kind: 'verify', path: 'verify: all', summary: 'Enable verifier', evidence: '30% FP' }],
    days: 30,
    policy: parseAllowedOwners('acme'),
    resolveAppOwner: async () => 'acme',
    now: 1_760_200_000_000,
  });
  assert.equal(yamlRes.prNumber, 88);
  assert.equal(yamlRes.prUrl, 'https://github.com/acme/app/pull/88');
  assert.equal(yamlRes.path, '.github/review-bot.yml');
  assert.equal(yamlRes.existed, false);
  const putYaml = calls.find(c => c.method === 'PUT');
  assert.ok(putYaml && !(putYaml.body as Record<string, unknown>).sha);

  // 2. Existing AGENTS.md PR preserves user content & sends sha
  calls.length = 0;
  const agentsRes = await createGuardrailRulePr({
    app: fakeApp,
    repo: 'acme/app',
    target: 'agents',
    content: '## Guardrails\n- Check auth',
    rules: [],
    days: 14,
    policy: parseAllowedOwners('acme'),
    resolveAppOwner: async () => 'acme',
    now: 1_760_200_001_000,
  });
  assert.equal(agentsRes.path, 'AGENTS.md');
  assert.equal(agentsRes.existed, true);
  const putAgents = calls.find(c => c.method === 'PUT')!.body as { sha?: string; content: string };
  assert.equal(putAgents.sha, 'existing-sha-9');
  const decodedAgents = Buffer.from(putAgents.content, 'base64').toString('utf8');
  assert.ok(decodedAgents.includes('# Custom AGENTS'));
  assert.ok(decodedAgents.includes('Check auth'));

  // 3. Missing write permissions returns actionable 403 RulePrError
  const noWriteApp = {
    ...fakeApp,
    async installationToken() {
      throw new GitHubAppError('Unprocessable Entity', 422);
    },
  };
  await assert.rejects(
    () => createGuardrailRulePr({
      app: noWriteApp,
      repo: 'acme/app',
      target: 'yaml',
      content: 'verify: all\n',
      rules: [],
      days: 30,
      policy: parseAllowedOwners('acme'),
      resolveAppOwner: async () => 'acme',
    }),
    (err: unknown) => err instanceof RulePrError && err.status === 403 && /Contents: Read & write/.test(err.message),
  );

  // 4. Disallowed owner returns 403
  await assert.rejects(
    () => createGuardrailRulePr({
      app: fakeApp,
      repo: 'evil/repo',
      target: 'yaml',
      content: 'verify: all\n',
      rules: [],
      days: 30,
      policy: parseAllowedOwners('acme'),
      resolveAppOwner: async () => 'acme',
    }),
    (err: unknown) => err instanceof RulePrError && err.status === 403,
  );

  // 5. No-op update (already up to date) returns 409 BEFORE creating any branch
  const noopCalls: Array<{ method: string; path: string }> = [];
  const noopApp = {
    async repoInstallation() { return 42; },
    async installationToken() { return { token: 'ghs_write', exp: Date.now() + 60_000 }; },
    async request<T>(method: string, path: string): Promise<T> {
      noopCalls.push({ method, path });
      if (method === 'GET' && path === '/repos/acme/app') return { default_branch: 'release/main' } as T;
      if (method === 'GET' && path === '/repos/acme/app/git/ref/heads/release/main') return { object: { sha: 'base-sha' } } as T;
      if (method === 'GET' && path.startsWith('/repos/acme/app/contents/.github/review-bot.yml')) {
        return { sha: 'existing-sha', encoding: 'base64', content: Buffer.from('verify: all\n', 'utf8').toString('base64') } as T;
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
  await assert.rejects(
    () => createGuardrailRulePr({
      app: noopApp,
      repo: 'acme/app',
      target: 'yaml',
      content: 'verify: all\n',
      rules: [],
      days: 30,
      policy: parseAllowedOwners('acme'),
      resolveAppOwner: async () => 'acme',
    }),
    (err: unknown) => err instanceof RulePrError && err.status === 409 && /already up to date/i.test(err.message),
  );
  // Verifies slash-containing defaultBranch was encoded per segment and NO branch was created
  assert.ok(noopCalls.some(c => c.path === '/repos/acme/app/git/ref/heads/release/main'));
  assert.ok(!noopCalls.some(c => c.method === 'POST' && c.path.endsWith('/git/refs')));

  // 6. Existing AGENTS.md without base64 content (e.g. >1MB) refuses to overwrite with 409 and creates no branch
  const oversizedCalls: Array<{ method: string; path: string }> = [];
  const oversizedApp = {
    async repoInstallation() { return 42; },
    async installationToken() { return { token: 'ghs_write', exp: Date.now() + 60_000 }; },
    async request<T>(method: string, path: string): Promise<T> {
      oversizedCalls.push({ method, path });
      if (method === 'GET' && path === '/repos/acme/app') return { default_branch: 'main' } as T;
      if (method === 'GET' && path === '/repos/acme/app/git/ref/heads/main') return { object: { sha: 'base-sha' } } as T;
      if (method === 'GET' && path.startsWith('/repos/acme/app/contents/AGENTS.md')) {
        return { sha: 'big-sha', type: 'file' } as T;
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
  await assert.rejects(
    () => createGuardrailRulePr({
      app: oversizedApp,
      repo: 'acme/app',
      target: 'agents',
      content: '## Review Guardrails\n- Check auth\n',
      rules: [],
      days: 30,
      policy: parseAllowedOwners('acme'),
      resolveAppOwner: async () => 'acme',
    }),
    (err: unknown) => err instanceof RulePrError && err.status === 409 && /refusing to overwrite/i.test(err.message),
  );
  assert.ok(!oversizedCalls.some(c => c.method === 'POST' && c.path.endsWith('/git/refs')));
});

test('Phase 3: handleAdmin POST /admin/api/analytics/rule-pr validates auth, CSRF, repo, and forwards to Hub', async () => {
  const env = makeAdminEnv();
  const hubCalls: Array<{ path: string; body: unknown }> = [];
  const hub = {
    async fetch(urlStr: string, init?: RequestInit) {
      const u = new URL(urlStr);
      if (u.pathname === '/admin/auth-config') {
        return Response.json({ hasOverride: false, adminUsers: ['alice'], isDefault: false, appOwner: 'alice', appOwnerType: 'User' });
      }
      if (u.pathname === '/admin/analytics/rule-pr') {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        hubCalls.push({ path: u.pathname, body });
        return Response.json({
          ok: true,
          prUrl: 'https://github.com/acme/app/pull/99',
          prNumber: 99,
          branch: 'litecr/guardrail-review-bot-yml-20261211-0001',
          path: '.github/review-bot.yml',
          existed: false,
        });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  };

  const session = await createOAuthSessionCookieValue(env.GITHUB_OAUTH_CLIENT_SECRET!, 'alice');
  const csrf = await deriveCsrfToken(env.GITHUB_OAUTH_CLIENT_SECRET!, session.nonce);
  const headers = {
    cookie: `litecr_admin_session=${session.value}`,
    origin: 'https://bot.example',
    'content-type': 'application/json',
    'x-csrf-token': csrf,
  };

  // Missing repo -> 400
  const badRes = await handleAdmin(
    new Request('https://bot.example/admin/api/analytics/rule-pr', {
      method: 'POST',
      headers,
      body: JSON.stringify({ target: 'yaml', days: 30 }),
    }),
    env,
    hub as never,
  );
  assert.equal(badRes.status, 400);

  // Valid request -> forwards to Hub and returns PR metadata
  const okRes = await handleAdmin(
    new Request('https://bot.example/admin/api/analytics/rule-pr', {
      method: 'POST',
      headers,
      body: JSON.stringify({ repo: 'acme/app', target: 'yaml', days: 30 }),
    }),
    env,
    hub as never,
  );
  assert.equal(okRes.status, 200);
  const data = await okRes.json() as { ok: boolean; prNumber: number; prUrl: string };
  assert.equal(data.ok, true);
  assert.equal(data.prNumber, 99);
  assert.equal(data.prUrl, 'https://github.com/acme/app/pull/99');
  assert.equal(hubCalls.length, 1);
  assert.deepEqual(hubCalls[0]!.body, { repo: 'acme/app', target: 'yaml', days: 30 });
});




