// Persistent PR review analytics storage, aggregation, and 30-day GitHub GraphQL backfill
// inside the Hub Durable Object's SQLite database.
import {
  buildRuleSuggestions,
  buildTuningHints,
  classifyPrSizeBucket,
  computePercentile,
  computePrCycleMetrics,
  computePrQuality,
  detectCodingAgent,
  estimateHeuristicComplexity,
  estimateUsageCostUsd,
  FINDING_CATEGORIES,
  isMergedWithBlocking,
  isRateLimitDetail,
  normalizeCategory,
  normalizeComplexity,
  normalizePrState,
  normalizeVerdict,
  parseBotReviewBodyMetrics,
  PR_SIZE_BUCKET_LABELS,
  PR_SIZE_BUCKETS,
  sanitizeCategoryBreakdown,
  sanitizeFindingFiles,
  sanitizeReviewRoundMetrics,
  summarizeStageHours,
  type AnalyticsCategorySignalRow,
  type AnalyticsCycleTimeBreakdown,
  type AnalyticsGroupRow,
  type AnalyticsHotspotRow,
  type AnalyticsMergedBlockingPr,
  type AnalyticsModelRow,
  type AnalyticsOpsHealth,
  type AnalyticsPrItem,
  type AnalyticsPrSizeBucketRow,
  type AnalyticsProviderHealthRow,
  type AnalyticsRecentError,
  type AnalyticsResponse,
  type AnalyticsRoundItem,
  type AnalyticsSummary,
  type AnalyticsTrendPoint,
  type CategorySeverityStats,
  type ComplexityLevel,
  type ComplexitySource,
  type FileFindingStats,
  type FindingCategory,
  type PrLifecycleState,
  type PrSizeBucket,
  type QualityGrade,
  type ReviewRoundMetrics,
} from '../../core/metrics.ts';
import type { ReviewVerdict } from '../../core/types.ts';
import type { PrLifecycleEvent } from './events.ts';
import type { GitHubApp } from './github.ts';
import { isOwnerAllowed, repoOwner, type AllowedOwnersPolicy } from './util.ts';

export const ANALYTICS_KEEP_MS = 365 * 24 * 3600 * 1000;
const READ_ONLY = { contents: 'read', pull_requests: 'read', issues: 'read', metadata: 'read' } as const;
const MAX_BACKFILL_PAGES_PER_INSTALL = 4; // 4 * 50 = 200 PRs per installation

/** Structural subset of Cloudflare Durable Object `SqlStorage` so Node unit tests typecheck cleanly too. */
export type AnalyticsSqlValue = ArrayBuffer | string | number | null;
export interface AnalyticsSqlCursor<T extends Record<string, AnalyticsSqlValue> = Record<string, AnalyticsSqlValue>> {
  toArray(): T[];
}
export interface AnalyticsSqlStorage {
  exec<T extends Record<string, AnalyticsSqlValue> = Record<string, AnalyticsSqlValue>>(
    query: string,
    ...bindings: unknown[]
  ): AnalyticsSqlCursor<T>;
}

type RoundRow = {
  repo: string;
  pr: number;
  head_sha: string;
  reviewed_at: number;
  verdict: string;
  complexity: number;
  complexity_source: string;
  review_minutes: number;
  files_changed: number;
  additions: number;
  deletions: number;
  directories_touched: number;
  blocking_count: number;
  note_count: number;
  p1_count: number;
  p2_count: number;
  p3_count: number;
  categories_json: string;
  prev_fixed: number;
  prev_still_present: number;
  prev_withdrawn: number;
  verify_dropped: number;
  duration_ms: number;
  model: string;
  review_url: string;
  source: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  reasoning_tokens: number;
  est_cost_usd: number | null;
  review_ms: number;
  verify_ms: number;
  diagram_ms: number;
  finding_files_json: string;
  ai_agent: string;
  verify_downgraded: number;
  verify_checked: number;
  category_breakdown_json: string;
};

type PrMetricsRow = {
  repo: string;
  pr: number;
  title: string;
  author: string;
  repo_private: number | null;
  pr_state: string;
  first_reviewed_at: number;
  last_reviewed_at: number;
  merged_at: number | null;
  rounds: number;
  first_verdict: string;
  latest_verdict: string;
  max_complexity: number;
  complexity_source: string;
  est_review_minutes: number;
  files_changed: number;
  additions: number;
  deletions: number;
  directories_touched: number;
  total_blocking: number;
  total_notes: number;
  p1_count: number;
  p2_count: number;
  p3_count: number;
  fixed_count: number;
  still_present_count: number;
  withdrawn_count: number;
  verify_dropped: number;
  avg_duration_ms: number;
  quality_grade: string;
  quality_score: number;
  quality_reasons_json: string;
  categories_json: string;
  review_url: string;
  updated_at: number;
  ai_agent: string;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cache_read_tokens: number;
  total_reasoning_tokens: number;
  est_cost_usd: number | null;
  avg_review_ms: number;
  avg_verify_ms: number;
  avg_diagram_ms: number;
  finding_files_json: string;
  verify_downgraded: number;
  verify_checked: number;
  category_breakdown_json: string;
  pr_created_at: number | null;
};

type TaskHealthRow = {
  id: number;
  repo: string;
  pr: number;
  trigger: string;
  state: string;
  provider: string | null;
  attempts: number;
  detail: string | null;
  created_at: number;
  updated_at: number;
};

type DistinctStringRow = { v: string };

interface InstallationSummary {
  id: number;
  suspended_at?: string | null;
  account: { login: string; type?: string };
}

interface BackfillReviewNode {
  databaseId?: number | null;
  state?: string | null;
  submittedAt?: string | null;
  url?: string | null;
  body?: string | null;
  author?: { login?: string | null } | null;
  commit?: { oid?: string | null } | null;
  comments?: { nodes?: Array<{ body?: string | null; path?: string | null } | null> } | null;
}

interface BackfillPrNode {
  number: number;
  title?: string | null;
  state?: string | null;
  url?: string | null;
  createdAt?: string | null;
  mergedAt?: string | null;
  closedAt?: string | null;
  additions?: number | null;
  deletions?: number | null;
  changedFiles?: number | null;
  author?: { login?: string | null } | null;
  repository?: { nameWithOwner: string; isPrivate?: boolean } | null;
  commits?: { nodes?: Array<{ commit?: { message?: string | null } | null } | null> } | null;
  reviews?: { nodes?: Array<BackfillReviewNode | null> } | null;
}

interface BackfillSearchData {
  search?: {
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
    nodes?: Array<BackfillPrNode | null>;
  };
}

const BACKFILL_QUERY = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        number
        title
        state
        url
        createdAt
        mergedAt
        closedAt
        additions
        deletions
        changedFiles
        author { login }
        repository { nameWithOwner isPrivate }
        commits(last: 50) {
          nodes {
            commit { message }
          }
        }
        reviews(first: 100) {
          nodes {
            databaseId
            state
            submittedAt
            url
            body
            author { login }
            commit { oid }
            comments(first: 50) { nodes { body path } }
          }
        }
      }
    }
  }
}`;

const ROUND_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['output_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['cache_read_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['reasoning_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['est_cost_usd', 'REAL'],
  ['review_ms', 'INTEGER NOT NULL DEFAULT 0'],
  ['verify_ms', 'INTEGER NOT NULL DEFAULT 0'],
  ['diagram_ms', 'INTEGER NOT NULL DEFAULT 0'],
  ['finding_files_json', `TEXT NOT NULL DEFAULT '{}'`],
  ['ai_agent', `TEXT NOT NULL DEFAULT ''`],
  ['verify_downgraded', 'INTEGER NOT NULL DEFAULT 0'],
  ['verify_checked', 'INTEGER NOT NULL DEFAULT 0'],
  ['category_breakdown_json', `TEXT NOT NULL DEFAULT '{}'`],
];

const PR_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['ai_agent', `TEXT NOT NULL DEFAULT ''`],
  ['total_input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['total_output_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['total_cache_read_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['total_reasoning_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['est_cost_usd', 'REAL'],
  ['avg_review_ms', 'INTEGER NOT NULL DEFAULT 0'],
  ['avg_verify_ms', 'INTEGER NOT NULL DEFAULT 0'],
  ['avg_diagram_ms', 'INTEGER NOT NULL DEFAULT 0'],
  ['finding_files_json', `TEXT NOT NULL DEFAULT '{}'`],
  ['verify_downgraded', 'INTEGER NOT NULL DEFAULT 0'],
  ['verify_checked', 'INTEGER NOT NULL DEFAULT 0'],
  ['category_breakdown_json', `TEXT NOT NULL DEFAULT '{}'`],
  ['pr_created_at', 'INTEGER'],
];

function ensureColumns(
  sql: AnalyticsSqlStorage,
  table: 'review_rounds' | 'pr_metrics',
  defs: ReadonlyArray<readonly [string, string]>,
): void {
  const existing = new Set(
    sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).toArray().map(r => r.name),
  );
  for (const [col, typeSql] of defs) {
    if (!existing.has(col)) {
      sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${typeSql}`);
    }
  }
}

export function initAnalyticsSchema(sql: AnalyticsSqlStorage): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS review_rounds (
    repo TEXT NOT NULL,
    pr INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    reviewed_at INTEGER NOT NULL,
    verdict TEXT NOT NULL,
    complexity INTEGER NOT NULL,
    complexity_source TEXT NOT NULL DEFAULT 'heuristic',
    review_minutes INTEGER NOT NULL DEFAULT 5,
    files_changed INTEGER NOT NULL DEFAULT 0,
    additions INTEGER NOT NULL DEFAULT 0,
    deletions INTEGER NOT NULL DEFAULT 0,
    directories_touched INTEGER NOT NULL DEFAULT 0,
    blocking_count INTEGER NOT NULL DEFAULT 0,
    note_count INTEGER NOT NULL DEFAULT 0,
    p1_count INTEGER NOT NULL DEFAULT 0,
    p2_count INTEGER NOT NULL DEFAULT 0,
    p3_count INTEGER NOT NULL DEFAULT 0,
    categories_json TEXT NOT NULL DEFAULT '{}',
    prev_fixed INTEGER NOT NULL DEFAULT 0,
    prev_still_present INTEGER NOT NULL DEFAULT 0,
    prev_withdrawn INTEGER NOT NULL DEFAULT 0,
    verify_dropped INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    model TEXT NOT NULL DEFAULT '',
    review_url TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'live',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    est_cost_usd REAL,
    review_ms INTEGER NOT NULL DEFAULT 0,
    verify_ms INTEGER NOT NULL DEFAULT 0,
    diagram_ms INTEGER NOT NULL DEFAULT 0,
    finding_files_json TEXT NOT NULL DEFAULT '{}',
    ai_agent TEXT NOT NULL DEFAULT '',
    verify_downgraded INTEGER NOT NULL DEFAULT 0,
    verify_checked INTEGER NOT NULL DEFAULT 0,
    category_breakdown_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (repo, pr, head_sha)
  )`);
  ensureColumns(sql, 'review_rounds', ROUND_EXTRA_COLUMNS);
  sql.exec('CREATE INDEX IF NOT EXISTS review_rounds_reviewed_at ON review_rounds (reviewed_at DESC)');
  sql.exec(`CREATE TABLE IF NOT EXISTS pr_metrics (
    repo TEXT NOT NULL,
    pr INTEGER NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL DEFAULT '',
    repo_private INTEGER,
    pr_state TEXT NOT NULL DEFAULT 'open',
    first_reviewed_at INTEGER NOT NULL,
    last_reviewed_at INTEGER NOT NULL,
    merged_at INTEGER,
    rounds INTEGER NOT NULL DEFAULT 1,
    first_verdict TEXT NOT NULL DEFAULT 'clean',
    latest_verdict TEXT NOT NULL DEFAULT 'clean',
    max_complexity INTEGER NOT NULL DEFAULT 2,
    complexity_source TEXT NOT NULL DEFAULT 'heuristic',
    est_review_minutes INTEGER NOT NULL DEFAULT 5,
    files_changed INTEGER NOT NULL DEFAULT 0,
    additions INTEGER NOT NULL DEFAULT 0,
    deletions INTEGER NOT NULL DEFAULT 0,
    directories_touched INTEGER NOT NULL DEFAULT 0,
    total_blocking INTEGER NOT NULL DEFAULT 0,
    total_notes INTEGER NOT NULL DEFAULT 0,
    p1_count INTEGER NOT NULL DEFAULT 0,
    p2_count INTEGER NOT NULL DEFAULT 0,
    p3_count INTEGER NOT NULL DEFAULT 0,
    fixed_count INTEGER NOT NULL DEFAULT 0,
    still_present_count INTEGER NOT NULL DEFAULT 0,
    withdrawn_count INTEGER NOT NULL DEFAULT 0,
    verify_dropped INTEGER NOT NULL DEFAULT 0,
    avg_duration_ms INTEGER NOT NULL DEFAULT 0,
    quality_grade TEXT NOT NULL DEFAULT 'A',
    quality_score INTEGER NOT NULL DEFAULT 100,
    quality_reasons_json TEXT NOT NULL DEFAULT '[]',
    categories_json TEXT NOT NULL DEFAULT '{}',
    review_url TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    ai_agent TEXT NOT NULL DEFAULT '',
    total_input_tokens INTEGER NOT NULL DEFAULT 0,
    total_output_tokens INTEGER NOT NULL DEFAULT 0,
    total_cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    total_reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    est_cost_usd REAL,
    avg_review_ms INTEGER NOT NULL DEFAULT 0,
    avg_verify_ms INTEGER NOT NULL DEFAULT 0,
    avg_diagram_ms INTEGER NOT NULL DEFAULT 0,
    finding_files_json TEXT NOT NULL DEFAULT '{}',
    verify_downgraded INTEGER NOT NULL DEFAULT 0,
    verify_checked INTEGER NOT NULL DEFAULT 0,
    category_breakdown_json TEXT NOT NULL DEFAULT '{}',
    pr_created_at INTEGER,
    PRIMARY KEY (repo, pr)
  )`);
  ensureColumns(sql, 'pr_metrics', PR_EXTRA_COLUMNS);
  sql.exec('CREATE INDEX IF NOT EXISTS pr_metrics_last_reviewed ON pr_metrics (last_reviewed_at DESC)');
}

export function purgeExpiredAnalytics(sql: AnalyticsSqlStorage, now = Date.now()): void {
  const cutoff = now - ANALYTICS_KEEP_MS;
  sql.exec('DELETE FROM review_rounds WHERE reviewed_at < ?', cutoff);
  sql.exec('DELETE FROM pr_metrics WHERE last_reviewed_at < ?', cutoff);
}

function parseCategoriesJson(raw: string | null | undefined): Partial<Record<FindingCategory, number>> {
  const out: Partial<Record<FindingCategory, number>> = {};
  if (!raw) return out;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
    for (const [k, v] of Object.entries(obj)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) {
        const cat = normalizeCategory(k);
        out[cat] = (out[cat] || 0) + Math.round(n);
      }
    }
  } catch {}
  return out;
}

function parseReasonsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map(x => String(x)) : [];
  } catch {
    return [];
  }
}

function parseFindingFilesJson(raw: string | null | undefined): Record<string, FileFindingStats> {
  if (!raw) return {};
  try {
    return sanitizeFindingFiles(JSON.parse(raw));
  } catch {
    return {};
  }
}

function parseCategoryBreakdownJson(raw: string | null | undefined): Partial<Record<FindingCategory, CategorySeverityStats>> {
  if (!raw) return {};
  try {
    return sanitizeCategoryBreakdown(JSON.parse(raw));
  } catch {
    return {};
  }
}

export interface UpsertRoundOptions {
  repo: string;
  pr: number;
  repoPrivate?: boolean | null;
  prState?: PrLifecycleState;
  mergedAt?: number | null;
  metrics: ReviewRoundMetrics;
  source?: 'live' | 'backfill';
}

/**
 * Inserts/updates one review round and recomputes the parent `pr_metrics` aggregate row.
 * Backfill calls never downgrade an existing `live` round (preserving AI complexity/categories/duration).
 */
export function recordReviewRound(sql: AnalyticsSqlStorage, opts: UpsertRoundOptions): { insertedRound: boolean } {
  const clean = sanitizeReviewRoundMetrics(opts.metrics);
  if (!clean) return { insertedRound: false };
  const source = opts.source === 'backfill' ? 'backfill' : 'live';
  const now = Date.now();
  const reviewedAt = clean.reviewedAt && clean.reviewedAt > 0 ? clean.reviewedAt : now;

  const existingRound = sql.exec<{ source: string }>(
    'SELECT source FROM review_rounds WHERE repo = ? AND pr = ? AND head_sha = ?',
    opts.repo,
    opts.pr,
    clean.headSha,
  ).toArray()[0];

  let insertedRound = false;
  if (!(source === 'backfill' && existingRound?.source === 'live')) {
    insertedRound = !existingRound;
    sql.exec(
      `INSERT INTO review_rounds (
        repo, pr, head_sha, reviewed_at, verdict, complexity, complexity_source, review_minutes,
        files_changed, additions, deletions, directories_touched,
        blocking_count, note_count, p1_count, p2_count, p3_count, categories_json,
        prev_fixed, prev_still_present, prev_withdrawn, verify_dropped,
        duration_ms, model, review_url, source,
        input_tokens, output_tokens, cache_read_tokens, reasoning_tokens, est_cost_usd,
        review_ms, verify_ms, diagram_ms, finding_files_json, ai_agent,
        verify_downgraded, verify_checked, category_breakdown_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(repo, pr, head_sha) DO UPDATE SET
        reviewed_at = excluded.reviewed_at,
        verdict = excluded.verdict,
        complexity = excluded.complexity,
        complexity_source = excluded.complexity_source,
        review_minutes = excluded.review_minutes,
        files_changed = excluded.files_changed,
        additions = excluded.additions,
        deletions = excluded.deletions,
        directories_touched = excluded.directories_touched,
        blocking_count = excluded.blocking_count,
        note_count = excluded.note_count,
        p1_count = excluded.p1_count,
        p2_count = excluded.p2_count,
        p3_count = excluded.p3_count,
        categories_json = excluded.categories_json,
        prev_fixed = excluded.prev_fixed,
        prev_still_present = excluded.prev_still_present,
        prev_withdrawn = excluded.prev_withdrawn,
        verify_dropped = excluded.verify_dropped,
        duration_ms = excluded.duration_ms,
        model = excluded.model,
        review_url = excluded.review_url,
        source = excluded.source,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        reasoning_tokens = excluded.reasoning_tokens,
        est_cost_usd = excluded.est_cost_usd,
        review_ms = excluded.review_ms,
        verify_ms = excluded.verify_ms,
        diagram_ms = excluded.diagram_ms,
        finding_files_json = excluded.finding_files_json,
        ai_agent = excluded.ai_agent,
        verify_downgraded = excluded.verify_downgraded,
        verify_checked = excluded.verify_checked,
        category_breakdown_json = excluded.category_breakdown_json`,
      opts.repo,
      opts.pr,
      clean.headSha,
      reviewedAt,
      clean.verdict,
      clean.complexity,
      clean.complexitySource,
      clean.reviewMinutes,
      clean.filesChanged,
      clean.additions,
      clean.deletions,
      clean.directoriesTouched,
      clean.blockingCount,
      clean.noteCount,
      clean.p1Count,
      clean.p2Count,
      clean.p3Count,
      JSON.stringify(clean.categories),
      clean.prevFixed,
      clean.prevStillPresent,
      clean.prevWithdrawn,
      clean.verifyDropped,
      clean.durationMs,
      clean.model,
      clean.reviewUrl || '',
      source,
      clean.inputTokens ?? 0,
      clean.outputTokens ?? 0,
      clean.cacheReadTokens ?? 0,
      clean.reasoningTokens ?? 0,
      clean.estCostUsd ?? null,
      clean.reviewMs ?? 0,
      clean.verifyMs ?? 0,
      clean.diagramMs ?? 0,
      JSON.stringify(clean.findingFiles ?? {}),
      clean.aiAgent || '',
      clean.verifyDowngraded ?? 0,
      clean.verifyChecked ?? 0,
      JSON.stringify(clean.categoryBreakdown ?? {}),
    );
  }

  recomputePrMetrics(sql, opts.repo, opts.pr, {
    title: clean.prTitle || undefined,
    author: clean.prAuthor || undefined,
    aiAgent: clean.aiAgent || undefined,
    prCreatedAt: clean.prCreatedAt ?? undefined,
    repoPrivate: opts.repoPrivate,
    prState: opts.prState,
    mergedAt: opts.mergedAt,
  });

  return { insertedRound };
}

export function recomputePrMetrics(
  sql: AnalyticsSqlStorage,
  repo: string,
  pr: number,
  meta?: {
    title?: string;
    author?: string;
    aiAgent?: string;
    prCreatedAt?: number | null;
    repoPrivate?: boolean | null;
    prState?: PrLifecycleState;
    mergedAt?: number | null;
  },
): boolean {
  const rounds = sql.exec<RoundRow>(
    'SELECT * FROM review_rounds WHERE repo = ? AND pr = ? ORDER BY reviewed_at ASC, head_sha ASC',
    repo,
    pr,
  ).toArray();
  if (!rounds.length) return false;

  const prev = sql.exec<Pick<PrMetricsRow, 'title' | 'author' | 'ai_agent' | 'repo_private' | 'pr_state' | 'merged_at' | 'pr_created_at'>>(
    'SELECT title, author, ai_agent, repo_private, pr_state, merged_at, pr_created_at FROM pr_metrics WHERE repo = ? AND pr = ?',
    repo,
    pr,
  ).toArray()[0];

  const first = rounds[0]!;
  const latest = rounds[rounds.length - 1]!;

  let maxComplexity: ComplexityLevel = 1;
  let complexitySource: ComplexitySource = 'heuristic';
  let totalBlocking = 0;
  let totalNotes = 0;
  let p1 = 0;
  let p2 = 0;
  let p3 = 0;
  let fixedCount = 0;
  let stillPresentCount = 0;
  let withdrawnCount = 0;
  let verifyDropped = 0;
  let verifyDowngraded = 0;
  let verifyChecked = 0;
  let durationSum = 0;
  let durationN = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalReasoningTokens = 0;
  let costSum = 0;
  let hasCost = false;
  let reviewMsSum = 0;
  let reviewMsN = 0;
  let verifyMsSum = 0;
  let verifyMsN = 0;
  let diagramMsSum = 0;
  let diagramMsN = 0;
  let roundAiAgent = '';
  const categories: Partial<Record<FindingCategory, number>> = {};
  const categoryBreakdown: Partial<Record<FindingCategory, CategorySeverityStats>> = {};
  const findingFiles: Record<string, FileFindingStats> = {};

  for (const r of rounds) {
    const c = normalizeComplexity(r.complexity) ?? 2;
    if (c > maxComplexity) maxComplexity = c;
    if (r.complexity_source === 'ai') complexitySource = 'ai';
    totalBlocking += Math.max(0, Number(r.blocking_count) || 0);
    totalNotes += Math.max(0, Number(r.note_count) || 0);
    p1 += Math.max(0, Number(r.p1_count) || 0);
    p2 += Math.max(0, Number(r.p2_count) || 0);
    p3 += Math.max(0, Number(r.p3_count) || 0);
    fixedCount += Math.max(0, Number(r.prev_fixed) || 0);
    stillPresentCount += Math.max(0, Number(r.prev_still_present) || 0);
    withdrawnCount += Math.max(0, Number(r.prev_withdrawn) || 0);
    verifyDropped += Math.max(0, Number(r.verify_dropped) || 0);
    verifyDowngraded += Math.max(0, Number(r.verify_downgraded) || 0);
    verifyChecked += Math.max(0, Number(r.verify_checked) || 0);
    if (Number(r.duration_ms) > 0) {
      durationSum += Number(r.duration_ms);
      durationN++;
    }
    const inTok = Math.max(0, Number(r.input_tokens) || 0);
    const outTok = Math.max(0, Number(r.output_tokens) || 0);
    const cacheTok = Math.max(0, Number(r.cache_read_tokens) || 0);
    const reasTok = Math.max(0, Number(r.reasoning_tokens) || 0);
    totalInputTokens += inTok;
    totalOutputTokens += outTok;
    totalCacheReadTokens += cacheTok;
    totalReasoningTokens += reasTok;
    const rCost = r.est_cost_usd != null && Number.isFinite(Number(r.est_cost_usd))
      ? Number(r.est_cost_usd)
      : estimateUsageCostUsd(r.model || '', { inputTokens: inTok, outputTokens: outTok, cacheReadTokens: cacheTok, reasoningTokens: reasTok });
    if (rCost !== null) {
      costSum += rCost;
      hasCost = true;
    }
    if (Number(r.review_ms) > 0) { reviewMsSum += Number(r.review_ms); reviewMsN++; }
    if (Number(r.verify_ms) > 0) { verifyMsSum += Number(r.verify_ms); verifyMsN++; }
    if (Number(r.diagram_ms) > 0) { diagramMsSum += Number(r.diagram_ms); diagramMsN++; }
    if (r.ai_agent && String(r.ai_agent).trim()) roundAiAgent = String(r.ai_agent).trim();

    const cats = parseCategoriesJson(r.categories_json);
    for (const [k, v] of Object.entries(cats)) {
      if (v) {
        const cat = k as FindingCategory;
        categories[cat] = (categories[cat] || 0) + v;
      }
    }
    const cb = parseCategoryBreakdownJson(r.category_breakdown_json);
    for (const [k, st] of Object.entries(cb)) {
      if (!st) continue;
      const cat = k as FindingCategory;
      const acc = categoryBreakdown[cat] || { blocking: 0, notes: 0 };
      acc.blocking += st.blocking;
      acc.notes += st.notes;
      categoryBreakdown[cat] = acc;
    }
    const files = parseFindingFilesJson(r.finding_files_json);
    for (const [fp, st] of Object.entries(files)) {
      const acc = findingFiles[fp] || { blocking: 0, notes: 0, p1: 0, p2: 0, p3: 0 };
      acc.blocking += st.blocking;
      acc.notes += st.notes;
      acc.p1 += st.p1;
      acc.p2 += st.p2;
      acc.p3 += st.p3;
      findingFiles[fp] = acc;
    }
  }

  const title = (meta?.title || prev?.title || '').slice(0, 300);
  const author = (meta?.author || prev?.author || '').toLowerCase().slice(0, 100);
  const aiAgent = (roundAiAgent || meta?.aiAgent || prev?.ai_agent || '').slice(0, 60);
  const repoPrivate = typeof meta?.repoPrivate === 'boolean'
    ? (meta.repoPrivate ? 1 : 0)
    : (prev?.repo_private ?? null);
  const prState: PrLifecycleState = meta?.prState
    ? normalizePrState(meta.prState)
    : normalizePrState(prev?.pr_state || 'open');
  const mergedAt = meta && 'mergedAt' in meta
    ? (prState === 'merged' ? (meta.mergedAt ?? prev?.merged_at ?? null) : null)
    : (prState === 'merged' ? (prev?.merged_at ?? null) : null);
  const prCreatedAt = meta?.prCreatedAt != null && Number.isFinite(meta.prCreatedAt) && meta.prCreatedAt > 0
    ? Math.round(meta.prCreatedAt)
    : (prev?.pr_created_at != null && Number.isFinite(Number(prev.pr_created_at)) && Number(prev.pr_created_at) > 0
      ? Math.round(Number(prev.pr_created_at))
      : null);

  const firstVerdict = normalizeVerdict(first.verdict);
  const latestVerdict = normalizeVerdict(latest.verdict);
  const quality = computePrQuality({
    rounds: rounds.length,
    firstVerdict,
    latestVerdict,
    maxComplexity,
    totalBlocking,
    totalP1: p1,
    totalP2: p2,
    totalP3: p3,
    withdrawnCount,
    prState,
  });

  const avgDurationMs = durationN ? Math.round(durationSum / durationN) : 0;
  const avgReviewMs = reviewMsN ? Math.round(reviewMsSum / reviewMsN) : 0;
  const avgVerifyMs = verifyMsN ? Math.round(verifyMsSum / verifyMsN) : 0;
  const avgDiagramMs = diagramMsN ? Math.round(diagramMsSum / diagramMsN) : 0;
  const estCostUsd = hasCost ? Number(costSum.toFixed(6)) : null;
  const cappedFiles: Record<string, FileFindingStats> = {};
  for (const [fp, st] of Object.entries(findingFiles)
    .sort((a, b) => (b[1].blocking + b[1].notes) - (a[1].blocking + a[1].notes) || a[0].localeCompare(b[0]))
    .slice(0, 50)) {
    cappedFiles[fp] = st;
  }
  const now = Date.now();

  sql.exec(
    `INSERT INTO pr_metrics (
      repo, pr, title, author, repo_private, pr_state,
      first_reviewed_at, last_reviewed_at, merged_at,
      rounds, first_verdict, latest_verdict,
      max_complexity, complexity_source, est_review_minutes,
      files_changed, additions, deletions, directories_touched,
      total_blocking, total_notes, p1_count, p2_count, p3_count,
      fixed_count, still_present_count, withdrawn_count, verify_dropped, avg_duration_ms,
      quality_grade, quality_score, quality_reasons_json, categories_json, review_url, updated_at,
      ai_agent, total_input_tokens, total_output_tokens, total_cache_read_tokens, total_reasoning_tokens,
      est_cost_usd, avg_review_ms, avg_verify_ms, avg_diagram_ms, finding_files_json,
      verify_downgraded, verify_checked, category_breakdown_json, pr_created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(repo, pr) DO UPDATE SET
      title = excluded.title,
      author = excluded.author,
      repo_private = excluded.repo_private,
      pr_state = excluded.pr_state,
      first_reviewed_at = excluded.first_reviewed_at,
      last_reviewed_at = excluded.last_reviewed_at,
      merged_at = excluded.merged_at,
      rounds = excluded.rounds,
      first_verdict = excluded.first_verdict,
      latest_verdict = excluded.latest_verdict,
      max_complexity = excluded.max_complexity,
      complexity_source = excluded.complexity_source,
      est_review_minutes = excluded.est_review_minutes,
      files_changed = excluded.files_changed,
      additions = excluded.additions,
      deletions = excluded.deletions,
      directories_touched = excluded.directories_touched,
      total_blocking = excluded.total_blocking,
      total_notes = excluded.total_notes,
      p1_count = excluded.p1_count,
      p2_count = excluded.p2_count,
      p3_count = excluded.p3_count,
      fixed_count = excluded.fixed_count,
      still_present_count = excluded.still_present_count,
      withdrawn_count = excluded.withdrawn_count,
      verify_dropped = excluded.verify_dropped,
      avg_duration_ms = excluded.avg_duration_ms,
      quality_grade = excluded.quality_grade,
      quality_score = excluded.quality_score,
      quality_reasons_json = excluded.quality_reasons_json,
      categories_json = excluded.categories_json,
      review_url = excluded.review_url,
      updated_at = excluded.updated_at,
      ai_agent = excluded.ai_agent,
      total_input_tokens = excluded.total_input_tokens,
      total_output_tokens = excluded.total_output_tokens,
      total_cache_read_tokens = excluded.total_cache_read_tokens,
      total_reasoning_tokens = excluded.total_reasoning_tokens,
      est_cost_usd = excluded.est_cost_usd,
      avg_review_ms = excluded.avg_review_ms,
      avg_verify_ms = excluded.avg_verify_ms,
      avg_diagram_ms = excluded.avg_diagram_ms,
      finding_files_json = excluded.finding_files_json,
      verify_downgraded = excluded.verify_downgraded,
      verify_checked = excluded.verify_checked,
      category_breakdown_json = excluded.category_breakdown_json,
      pr_created_at = excluded.pr_created_at`,
    repo,
    pr,
    title,
    author,
    repoPrivate,
    prState,
    first.reviewed_at,
    latest.reviewed_at,
    mergedAt,
    rounds.length,
    firstVerdict,
    latestVerdict,
    maxComplexity,
    complexitySource,
    Math.max(1, Number(latest.review_minutes) || 5),
    Math.max(0, Number(latest.files_changed) || 0),
    Math.max(0, Number(latest.additions) || 0),
    Math.max(0, Number(latest.deletions) || 0),
    Math.max(0, Number(latest.directories_touched) || 0),
    totalBlocking,
    totalNotes,
    p1,
    p2,
    p3,
    fixedCount,
    stillPresentCount,
    withdrawnCount,
    verifyDropped,
    avgDurationMs,
    quality.grade,
    quality.score,
    JSON.stringify(quality.reasons),
    JSON.stringify(categories),
    latest.review_url || '',
    now,
    aiAgent,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    totalReasoningTokens,
    estCostUsd,
    avgReviewMs,
    avgVerifyMs,
    avgDiagramMs,
    JSON.stringify(cappedFiles),
    verifyDowngraded,
    verifyChecked,
    JSON.stringify(categoryBreakdown),
    prCreatedAt,
  );
  return true;
}

/** Updates an already-tracked PR's lifecycle state (merged / closed / reopened) and refreshes its quality grade. */
export function recordPrLifecycle(sql: AnalyticsSqlStorage, ev: PrLifecycleEvent): boolean {
  const existing = sql.exec<{ repo: string }>('SELECT repo FROM pr_metrics WHERE repo = ? AND pr = ?', ev.repo, ev.pr).toArray()[0];
  if (!existing) return false;
  return recomputePrMetrics(sql, ev.repo, ev.pr, {
    title: ev.title,
    author: ev.author,
    prCreatedAt: ev.prCreatedAt,
    repoPrivate: ev.repoPrivate,
    prState: ev.state,
    mergedAt: ev.mergedAt,
  });
}

function utcDayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function utcWeekKey(ts: number): string {
  const d = new Date(ts);
  const day = d.getUTCDay(); // 0=Sun..6=Sat
  const diff = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().slice(0, 10);
}

function roundToItem(r: RoundRow): AnalyticsRoundItem {
  const inputTokens = Math.max(0, Number(r.input_tokens) || 0);
  const outputTokens = Math.max(0, Number(r.output_tokens) || 0);
  const cacheReadTokens = Math.max(0, Number(r.cache_read_tokens) || 0);
  const reasoningTokens = Math.max(0, Number(r.reasoning_tokens) || 0);
  const estCostUsd = r.est_cost_usd != null && Number.isFinite(Number(r.est_cost_usd))
    ? Number(r.est_cost_usd)
    : estimateUsageCostUsd(r.model || '', { inputTokens, outputTokens, cacheReadTokens, reasoningTokens });
  return {
    headSha: r.head_sha,
    reviewedAt: Number(r.reviewed_at) || 0,
    verdict: normalizeVerdict(r.verdict),
    complexity: normalizeComplexity(r.complexity) ?? 2,
    complexitySource: r.complexity_source === 'ai' ? 'ai' : 'heuristic',
    reviewMinutes: Math.max(1, Number(r.review_minutes) || 5),
    filesChanged: Math.max(0, Number(r.files_changed) || 0),
    additions: Math.max(0, Number(r.additions) || 0),
    deletions: Math.max(0, Number(r.deletions) || 0),
    directoriesTouched: Math.max(0, Number(r.directories_touched) || 0),
    blockingCount: Math.max(0, Number(r.blocking_count) || 0),
    noteCount: Math.max(0, Number(r.note_count) || 0),
    p1Count: Math.max(0, Number(r.p1_count) || 0),
    p2Count: Math.max(0, Number(r.p2_count) || 0),
    p3Count: Math.max(0, Number(r.p3_count) || 0),
    categories: parseCategoriesJson(r.categories_json),
    categoryBreakdown: parseCategoryBreakdownJson(r.category_breakdown_json),
    prevFixed: Math.max(0, Number(r.prev_fixed) || 0),
    prevStillPresent: Math.max(0, Number(r.prev_still_present) || 0),
    prevWithdrawn: Math.max(0, Number(r.prev_withdrawn) || 0),
    verifyDropped: Math.max(0, Number(r.verify_dropped) || 0),
    verifyDowngraded: Math.max(0, Number(r.verify_downgraded) || 0),
    verifyChecked: Math.max(0, Number(r.verify_checked) || 0),
    durationMs: Math.max(0, Number(r.duration_ms) || 0),
    model: r.model || '',
    reviewUrl: r.review_url || '',
    inputTokens,
    outputTokens,
    cacheReadTokens,
    reasoningTokens,
    estCostUsd,
    reviewMs: Math.max(0, Number(r.review_ms) || 0),
    verifyMs: Math.max(0, Number(r.verify_ms) || 0),
    diagramMs: Math.max(0, Number(r.diagram_ms) || 0),
    findingFiles: parseFindingFilesJson(r.finding_files_json),
    aiAgent: r.ai_agent || '',
  };
}

function aggregateModels(prs: readonly AnalyticsPrItem[]): AnalyticsModelRow[] {
  const map = new Map<string, {
    rounds: number;
    prKeys: Set<string>;
    blockingRounds: number;
    findings: number;
    durationSum: number;
    durationN: number;
    inputTokens: number;
    outputTokens: number;
    costSum: number;
    hasCost: boolean;
    droppedChecked: number;
    verifyChecked: number;
    legacyFindings: number;
    legacyDropped: number;
    evaluatedPrev: number;
    withdrawn: number;
    blockingFindings: number;
    downgraded: number;
  }>();

  for (const p of prs) {
    const prKey = `${p.repo}#${p.pr}`;
    for (const rd of p.roundDetails) {
      const model = (rd.model || '').trim() || '(unknown)';
      let acc = map.get(model);
      if (!acc) {
        acc = {
          rounds: 0,
          prKeys: new Set(),
          blockingRounds: 0,
          findings: 0,
          durationSum: 0,
          durationN: 0,
          inputTokens: 0,
          outputTokens: 0,
          costSum: 0,
          hasCost: false,
          droppedChecked: 0,
          verifyChecked: 0,
          legacyFindings: 0,
          legacyDropped: 0,
          evaluatedPrev: 0,
          withdrawn: 0,
          blockingFindings: 0,
          downgraded: 0,
        };
        map.set(model, acc);
      }
      acc.rounds++;
      acc.prKeys.add(prKey);
      if (rd.verdict === 'blocking') acc.blockingRounds++;
      const roundFindings = rd.blockingCount + rd.noteCount;
      acc.findings += roundFindings;
      acc.blockingFindings += rd.blockingCount;
      acc.downgraded += rd.verifyDowngraded;
      if (rd.durationMs > 0) {
        acc.durationSum += rd.durationMs;
        acc.durationN++;
      }
      acc.inputTokens += rd.inputTokens;
      acc.outputTokens += rd.outputTokens;
      if (rd.estCostUsd !== null) {
        acc.costSum += rd.estCostUsd;
        acc.hasCost = true;
      }
      if (rd.verifyChecked > 0) {
        acc.droppedChecked += rd.verifyDropped;
        acc.verifyChecked += rd.verifyChecked;
      } else if (rd.verifyMs > 0 || rd.verifyDropped > 0) {
        acc.legacyFindings += roundFindings;
        acc.legacyDropped += rd.verifyDropped;
      }
      acc.evaluatedPrev += rd.prevFixed + rd.prevStillPresent + rd.prevWithdrawn;
      acc.withdrawn += rd.prevWithdrawn;
    }
  }

  return [...map.entries()]
    .map(([model, a]): AnalyticsModelRow => {
      const verifyNum = a.droppedChecked + a.legacyDropped;
      const verifyDenom = a.verifyChecked + a.legacyFindings + a.legacyDropped;
      return {
        model,
        rounds: a.rounds,
        prs: a.prKeys.size,
        blockingRate: a.rounds ? Number((a.blockingRounds / a.rounds).toFixed(3)) : 0,
        avgFindingsPerRound: a.rounds ? Number((a.findings / a.rounds).toFixed(2)) : 0,
        avgDurationMs: a.durationN ? Math.round(a.durationSum / a.durationN) : 0,
        totalInputTokens: a.inputTokens,
        totalOutputTokens: a.outputTokens,
        totalEstCostUsd: a.hasCost ? Number(a.costSum.toFixed(4)) : null,
        verifyDropRate: verifyDenom ? Number((Math.min(verifyNum, verifyDenom) / verifyDenom).toFixed(3)) : null,
        falsePositiveRate: a.evaluatedPrev ? Number((a.withdrawn / a.evaluatedPrev).toFixed(3)) : null,
        unnecessaryBlockingRate: (a.blockingFindings + a.downgraded) > 0
          ? Number((a.downgraded / (a.blockingFindings + a.downgraded)).toFixed(3))
          : null,
      };
    })
    .sort((a, b) => (b.rounds - a.rounds) || (b.prs - a.prs) || a.model.localeCompare(b.model));
}

function aggregateHotspots(prs: readonly AnalyticsPrItem[]): AnalyticsHotspotRow[] {
  const map = new Map<string, {
    repo: string;
    path: string;
    prKeys: Set<string>;
    blocking: number;
    notes: number;
    p1: number;
    p2: number;
    p3: number;
  }>();

  for (const p of prs) {
    const prKey = `${p.repo}#${p.pr}`;
    for (const [filePath, st] of Object.entries(p.findingFiles || {})) {
      const total = st.blocking + st.notes;
      if (total <= 0) continue;
      const key = `${p.repo}\0${filePath}`;
      let acc = map.get(key);
      if (!acc) {
        acc = { repo: p.repo, path: filePath, prKeys: new Set(), blocking: 0, notes: 0, p1: 0, p2: 0, p3: 0 };
        map.set(key, acc);
      }
      acc.prKeys.add(prKey);
      acc.blocking += st.blocking;
      acc.notes += st.notes;
      acc.p1 += st.p1;
      acc.p2 += st.p2;
      acc.p3 += st.p3;
    }
  }

  return [...map.values()]
    .map((a): AnalyticsHotspotRow => ({
      repo: a.repo,
      path: a.path,
      prs: a.prKeys.size,
      findings: a.blocking + a.notes,
      blocking: a.blocking,
      notes: a.notes,
      p1: a.p1,
      p2: a.p2,
      p3: a.p3,
    }))
    .sort((a, b) => (b.blocking - a.blocking) || (b.findings - a.findings) || (b.prs - a.prs) || a.path.localeCompare(b.path))
    .slice(0, 30);
}

function aggregateCategorySignal(prs: readonly AnalyticsPrItem[]): AnalyticsCategorySignalRow[] {
  const map = new Map<FindingCategory, {
    total: number;
    blocking: number;
    notes: number;
    prs: number;
    scoreSum: number;
  }>();

  for (const p of prs) {
    for (const cat of FINDING_CATEGORIES) {
      const count = p.categories[cat] || 0;
      const cb = p.categoryBreakdown?.[cat];
      const cbTotal = cb ? cb.blocking + cb.notes : 0;
      const total = Math.max(count, cbTotal);
      if (total <= 0) continue;
      let acc = map.get(cat);
      if (!acc) {
        acc = { total: 0, blocking: 0, notes: 0, prs: 0, scoreSum: 0 };
        map.set(cat, acc);
      }
      acc.total += total;
      if (cb) {
        acc.blocking += cb.blocking;
        acc.notes += cb.notes;
      }
      acc.prs++;
      acc.scoreSum += p.qualityScore;
    }
  }

  return [...map.entries()]
    .map(([category, a]): AnalyticsCategorySignalRow => {
      const classified = a.blocking + a.notes;
      return {
        category,
        total: a.total,
        blocking: a.blocking,
        notes: a.notes,
        blockingShare: classified > 0 ? Number((a.blocking / classified).toFixed(3)) : null,
        prs: a.prs,
        avgQualityScore: a.prs ? Math.round(a.scoreSum / a.prs) : 0,
      };
    })
    .sort((a, b) => (b.blocking - a.blocking) || (b.total - a.total) || a.category.localeCompare(b.category));
}

export function queryOpsHealth(
  sql: AnalyticsSqlStorage,
  opts: { days: number; repo: string; now: number },
): AnalyticsOpsHealth {
  const hasTasksTable = sql.exec<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tasks'`,
  ).toArray().length > 0;
  if (!hasTasksTable) {
    return {
      available: false,
      totalTasks: 0,
      done: 0,
      failed: 0,
      skipped: 0,
      inFlight: 0,
      successRate: null,
      retriedTasks: 0,
      retryRate: null,
      rateLimitErrors: 0,
      byProvider: [],
      recentErrors: [],
    };
  }

  const where: string[] = [`trigger NOT IN ('pause', 'resume')`];
  const params: AnalyticsSqlValue[] = [];
  if (opts.days > 0) {
    where.push('updated_at >= ?');
    params.push(opts.now - opts.days * 24 * 3600 * 1000);
  }
  if (opts.repo) {
    where.push('repo = ?');
    params.push(opts.repo);
  }

  const rows = sql.exec<TaskHealthRow>(
    `SELECT id, repo, pr, trigger, state, provider, attempts, detail, created_at, updated_at
     FROM tasks WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT 2000`,
    ...params,
  ).toArray();

  let done = 0;
  let failed = 0;
  let skipped = 0;
  let inFlight = 0;
  let retriedTasks = 0;
  let rateLimitErrors = 0;
  const provMap = new Map<string, {
    total: number;
    done: number;
    failed: number;
    inFlight: number;
    retried: number;
    rateLimitErrors: number;
  }>();
  const recentErrors: AnalyticsRecentError[] = [];

  for (const r of rows) {
    const state = String(r.state || '');
    const attempts = Math.max(0, Number(r.attempts) || 0);
    const detail = String(r.detail || '');
    const rateLimited = isRateLimitDetail(detail);
    const provKey = (r.provider || '').trim() || '(unassigned)';
    let p = provMap.get(provKey);
    if (!p) {
      p = { total: 0, done: 0, failed: 0, inFlight: 0, retried: 0, rateLimitErrors: 0 };
      provMap.set(provKey, p);
    }
    p.total++;
    if (state === 'done') { done++; p.done++; }
    else if (state === 'failed') { failed++; p.failed++; }
    else if (state === 'skipped') { skipped++; }
    else { inFlight++; p.inFlight++; }

    if (attempts > 1) { retriedTasks++; p.retried++; }
    if (rateLimited && (state === 'failed' || attempts > 1)) {
      rateLimitErrors++;
      p.rateLimitErrors++;
    }
    if (recentErrors.length < 10 && (state === 'failed' || (attempts > 1 && detail.trim() !== '' && state !== 'done'))) {
      recentErrors.push({
        id: Number(r.id),
        repo: r.repo,
        pr: Number(r.pr),
        trigger: r.trigger,
        provider: provKey,
        attempts,
        detail: detail.slice(0, 220),
        updatedAt: Number(r.updated_at) || 0,
        rateLimited,
      });
    }
  }

  const settled = done + failed;
  const byProvider: AnalyticsProviderHealthRow[] = [...provMap.entries()]
    .map(([provider, p]) => {
      const ps = p.done + p.failed;
      return {
        provider,
        total: p.total,
        done: p.done,
        failed: p.failed,
        inFlight: p.inFlight,
        retried: p.retried,
        rateLimitErrors: p.rateLimitErrors,
        successRate: ps ? Number((p.done / ps).toFixed(3)) : null,
      };
    })
    .sort((a, b) => (b.total - a.total) || a.provider.localeCompare(b.provider));

  return {
    available: true,
    totalTasks: rows.length,
    done,
    failed,
    skipped,
    inFlight,
    successRate: settled ? Number((done / settled).toFixed(3)) : null,
    retriedTasks,
    retryRate: rows.length ? Number((retriedTasks / rows.length).toFixed(3)) : null,
    rateLimitErrors,
    byProvider,
    recentErrors,
  };
}

function aggregateCycleTime(prs: readonly AnalyticsPrItem[]): {
  breakdown: AnalyticsCycleTimeBreakdown;
  medianTtfrMinutes: number | null;
} {
  const ttfrMs: number[] = [];
  const reviewReworkMs: number[] = [];
  const fixMs: number[] = [];
  const waitToMergeMs: number[] = [];
  const totalCycleMs: number[] = [];
  const alignedTtfrMs: number[] = [];
  const alignedReworkMs: number[] = [];
  const alignedWaitMs: number[] = [];

  for (const p of prs) {
    if (p.prCreatedAt !== null && p.prCreatedAt > 0 && p.firstReviewedAt >= p.prCreatedAt) {
      ttfrMs.push(p.firstReviewedAt - p.prCreatedAt);
    }
    if (p.fixHours !== null && p.fixHours >= 0) {
      fixMs.push(p.fixHours * 3_600_000);
    }
    if (p.prState === 'merged' && p.mergedAt !== null && p.mergedAt > 0) {
      if (p.firstReviewedAt > 0 && p.lastReviewedAt >= p.firstReviewedAt) {
        reviewReworkMs.push(p.lastReviewedAt - p.firstReviewedAt);
      }
      if (p.lastReviewedAt > 0 && p.mergedAt >= p.lastReviewedAt) {
        waitToMergeMs.push(p.mergedAt - p.lastReviewedAt);
      }
      if (p.prCreatedAt !== null && p.prCreatedAt > 0 && p.mergedAt >= p.prCreatedAt) {
        totalCycleMs.push(p.mergedAt - p.prCreatedAt);
      }
      if (
        p.prCreatedAt !== null && p.prCreatedAt > 0
        && p.firstReviewedAt >= p.prCreatedAt
        && p.lastReviewedAt >= p.firstReviewedAt
        && p.mergedAt >= p.lastReviewedAt
      ) {
        alignedTtfrMs.push(p.firstReviewedAt - p.prCreatedAt);
        alignedReworkMs.push(p.lastReviewedAt - p.firstReviewedAt);
        alignedWaitMs.push(p.mergedAt - p.lastReviewedAt);
      }
    }
  }

  const ttfrMinsSorted = ttfrMs.map(v => v / 60_000).sort((a, b) => a - b);
  const rawMedianTtfr = computePercentile(ttfrMinsSorted, 0.5);
  const medianTtfrMinutes = rawMedianTtfr !== null ? Math.round(rawMedianTtfr * 10) / 10 : null;

  return {
    breakdown: {
      ttfr: summarizeStageHours(ttfrMs),
      reviewRework: summarizeStageHours(reviewReworkMs),
      timeToFix: summarizeStageHours(fixMs),
      waitToMerge: summarizeStageHours(waitToMergeMs),
      totalCycle: summarizeStageHours(totalCycleMs),
      alignedStages: {
        count: alignedTtfrMs.length,
        ttfrAvgHours: summarizeStageHours(alignedTtfrMs).avgHours,
        reviewReworkAvgHours: summarizeStageHours(alignedReworkMs).avgHours,
        waitToMergeAvgHours: summarizeStageHours(alignedWaitMs).avgHours,
      },
    },
    medianTtfrMinutes,
  };
}

function aggregateByPrSize(prs: readonly AnalyticsPrItem[]): AnalyticsPrSizeBucketRow[] {
  const buckets = new Map<PrSizeBucket, {
    prs: number;
    merged: number;
    rounds: number;
    firstPassClean: number;
    blockingPrs: number;
    blockingTotal: number;
    findingsTotal: number;
    scoreSum: number;
    mergeHoursSum: number;
    mergeHoursN: number;
    cycleHoursSum: number;
    cycleHoursN: number;
    fixHoursSum: number;
    fixHoursN: number;
  }>();

  for (const b of PR_SIZE_BUCKETS) {
    buckets.set(b, {
      prs: 0,
      merged: 0,
      rounds: 0,
      firstPassClean: 0,
      blockingPrs: 0,
      blockingTotal: 0,
      findingsTotal: 0,
      scoreSum: 0,
      mergeHoursSum: 0,
      mergeHoursN: 0,
      cycleHoursSum: 0,
      cycleHoursN: 0,
      fixHoursSum: 0,
      fixHoursN: 0,
    });
  }

  for (const p of prs) {
    const acc = buckets.get(p.sizeBucket)!;
    acc.prs++;
    if (p.prState === 'merged') acc.merged++;
    acc.rounds += p.rounds;
    if (p.firstVerdict !== 'blocking') acc.firstPassClean++;
    if (p.totalBlocking > 0) acc.blockingPrs++;
    acc.blockingTotal += p.totalBlocking;
    acc.findingsTotal += p.totalBlocking + p.totalNotes;
    acc.scoreSum += p.qualityScore;
    if (p.prState === 'merged' && p.mergedAt !== null && p.firstReviewedAt > 0 && p.mergedAt >= p.firstReviewedAt) {
      acc.mergeHoursSum += (p.mergedAt - p.firstReviewedAt) / 3_600_000;
      acc.mergeHoursN++;
    }
    if (p.cycleHours !== null) {
      acc.cycleHoursSum += p.cycleHours;
      acc.cycleHoursN++;
    }
    if (p.fixHours !== null) {
      acc.fixHoursSum += p.fixHours;
      acc.fixHoursN++;
    }
  }

  return PR_SIZE_BUCKETS.map((bucket): AnalyticsPrSizeBucketRow => {
    const a = buckets.get(bucket)!;
    return {
      bucket,
      label: PR_SIZE_BUCKET_LABELS[bucket],
      prs: a.prs,
      merged: a.merged,
      avgRounds: a.prs ? Number((a.rounds / a.prs).toFixed(2)) : 0,
      firstPassCleanRate: a.prs ? Number((a.firstPassClean / a.prs).toFixed(3)) : 0,
      blockingPrRate: a.prs ? Number((a.blockingPrs / a.prs).toFixed(3)) : 0,
      avgBlockingPerPr: a.prs ? Number((a.blockingTotal / a.prs).toFixed(2)) : 0,
      avgFindingsPerPr: a.prs ? Number((a.findingsTotal / a.prs).toFixed(2)) : 0,
      avgQualityScore: a.prs ? Math.round(a.scoreSum / a.prs) : 0,
      avgMergeHours: a.mergeHoursN ? Number((a.mergeHoursSum / a.mergeHoursN).toFixed(1)) : null,
      avgCycleHours: a.cycleHoursN ? Number((a.cycleHoursSum / a.cycleHoursN).toFixed(1)) : null,
      avgFixHours: a.fixHoursN ? Number((a.fixHoursSum / a.fixHoursN).toFixed(1)) : null,
    };
  });
}

function aggregateGroups(prs: readonly AnalyticsPrItem[], keyFn: (p: AnalyticsPrItem) => string): AnalyticsGroupRow[] {
  const map = new Map<string, {
    prs: number;
    merged: number;
    rounds: number;
    firstPassClean: number;
    complexitySum: number;
    blockingTotal: number;
    scoreSum: number;
  }>();
  for (const p of prs) {
    const key = keyFn(p) || '(unknown)';
    let acc = map.get(key);
    if (!acc) {
      acc = { prs: 0, merged: 0, rounds: 0, firstPassClean: 0, complexitySum: 0, blockingTotal: 0, scoreSum: 0 };
      map.set(key, acc);
    }
    acc.prs++;
    if (p.prState === 'merged') acc.merged++;
    acc.rounds += p.rounds;
    if (p.firstVerdict !== 'blocking') acc.firstPassClean++;
    acc.complexitySum += p.maxComplexity;
    acc.blockingTotal += p.totalBlocking;
    acc.scoreSum += p.qualityScore;
  }
  return [...map.entries()]
    .map(([name, a]): AnalyticsGroupRow => ({
      name,
      prs: a.prs,
      merged: a.merged,
      rounds: a.rounds,
      avgRounds: Number((a.rounds / a.prs).toFixed(2)),
      firstPassCleanRate: Number((a.firstPassClean / a.prs).toFixed(3)),
      avgComplexity: Number((a.complexitySum / a.prs).toFixed(2)),
      blockingTotal: a.blockingTotal,
      avgQualityScore: Math.round(a.scoreSum / a.prs),
    }))
    .sort((a, b) => (b.prs - a.prs) || (b.rounds - a.rounds) || a.name.localeCompare(b.name));
}

export interface QueryAnalyticsOptions {
  days?: number; // 0 means all stored (up to 365d)
  repo?: string;
  author?: string;
  agent?: string;
  /** Maximum number of per-PR detail rows returned in `prs` (default 500; 0 = unlimited, e.g. CSV export). Aggregates always cover all matching rows. */
  maxPrs?: number;
}

export function queryAnalytics(sql: AnalyticsSqlStorage, opts: QueryAnalyticsOptions = {}, now = Date.now()): AnalyticsResponse {
  const rawDays = Number(opts.days);
  const days = Number.isFinite(rawDays) && rawDays >= 0 ? Math.min(365, Math.round(rawDays)) : 30;
  const repoFilter = String(opts.repo || '').trim();
  const authorFilter = String(opts.author || '').trim().toLowerCase();
  const agentFilter = String(opts.agent || '').trim();
  const rawMax = opts.maxPrs === undefined ? 500 : Number(opts.maxPrs);
  const maxPrs = Number.isFinite(rawMax) && rawMax >= 0 ? Math.round(rawMax) : 500;

  const where: string[] = [];
  const params: AnalyticsSqlValue[] = [];
  if (days > 0) {
    where.push('last_reviewed_at >= ?');
    params.push(now - days * 24 * 3600 * 1000);
  }
  if (repoFilter) {
    where.push('repo = ?');
    params.push(repoFilter);
  }
  if (authorFilter) {
    where.push('author = ?');
    params.push(authorFilter);
  }
  if (agentFilter) {
    if (agentFilter === 'Human') {
      where.push(`(ai_agent = '' OR ai_agent = 'Human')`);
    } else {
      where.push('ai_agent = ?');
      params.push(agentFilter);
    }
  }

  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  // Fetch all matching metadata rows so KPIs, distributions, trends, and group breakdowns are never silently capped.
  const prRows = sql.exec<PrMetricsRow>(
    `SELECT * FROM pr_metrics ${clause} ORDER BY last_reviewed_at DESC`,
    ...params,
  ).toArray();

  // Fetch all rounds for matched PRs in one bounded query (filtered by earliest first_reviewed_at).
  const roundsByKey = new Map<string, AnalyticsRoundItem[]>();
  if (prRows.length) {
    const prKeySet = new Set(prRows.map(r => `${r.repo}#${r.pr}`));
    let minTs = Infinity;
    for (const r of prRows) if (r.first_reviewed_at < minTs) minTs = r.first_reviewed_at;
    const roundWhere: string[] = ['reviewed_at >= ?'];
    const roundParams: AnalyticsSqlValue[] = [Number.isFinite(minTs) ? minTs : 0];
    if (repoFilter) {
      roundWhere.push('repo = ?');
      roundParams.push(repoFilter);
    }
    const roundRows = sql.exec<RoundRow>(
      `SELECT * FROM review_rounds WHERE ${roundWhere.join(' AND ')} ORDER BY reviewed_at ASC, head_sha ASC`,
      ...roundParams,
    ).toArray();
    for (const rr of roundRows) {
      const k = `${rr.repo}#${rr.pr}`;
      if (!prKeySet.has(k)) continue;
      let list = roundsByKey.get(k);
      if (!list) {
        list = [];
        roundsByKey.set(k, list);
      }
      list.push(roundToItem(rr));
    }
  }

  const prs: AnalyticsPrItem[] = prRows.map(r => {
    const roundDetails = roundsByKey.get(`${r.repo}#${r.pr}`) || [];
    const prState = normalizePrState(r.pr_state);
    const latestVerdict = normalizeVerdict(r.latest_verdict);
    const prCreatedAt = r.pr_created_at != null && Number.isFinite(Number(r.pr_created_at)) && Number(r.pr_created_at) > 0
      ? Number(r.pr_created_at)
      : null;
    const firstReviewedAt = Number(r.first_reviewed_at) || 0;
    const lastReviewedAt = Number(r.last_reviewed_at) || 0;
    const mergedAt = r.merged_at != null ? Number(r.merged_at) : null;
    const additions = Math.max(0, Number(r.additions) || 0);
    const deletions = Math.max(0, Number(r.deletions) || 0);
    const cycle = computePrCycleMetrics({
      prState,
      prCreatedAt,
      firstReviewedAt,
      lastReviewedAt,
      mergedAt,
      roundDetails,
    });
    return {
      repo: r.repo,
      pr: Number(r.pr),
      title: r.title || `PR #${r.pr}`,
      author: r.author || '',
      repoPrivate: r.repo_private === 1,
      prState,
      prCreatedAt,
      firstReviewedAt,
      lastReviewedAt,
      mergedAt,
      sizeBucket: classifyPrSizeBucket(additions + deletions),
      ttfrMinutes: cycle.ttfrMinutes,
      fixHours: cycle.fixHours,
      cycleHours: cycle.cycleHours,
      rounds: Math.max(1, Number(r.rounds) || 1),
      firstVerdict: normalizeVerdict(r.first_verdict),
      latestVerdict,
      maxComplexity: normalizeComplexity(r.max_complexity) ?? 2,
      complexitySource: r.complexity_source === 'ai' ? 'ai' : 'heuristic',
      estReviewMinutes: Math.max(1, Number(r.est_review_minutes) || 5),
      filesChanged: Math.max(0, Number(r.files_changed) || 0),
      additions,
      deletions,
      directoriesTouched: Math.max(0, Number(r.directories_touched) || 0),
      totalBlocking: Math.max(0, Number(r.total_blocking) || 0),
      totalNotes: Math.max(0, Number(r.total_notes) || 0),
      p1Count: Math.max(0, Number(r.p1_count) || 0),
      p2Count: Math.max(0, Number(r.p2_count) || 0),
      p3Count: Math.max(0, Number(r.p3_count) || 0),
      fixedCount: Math.max(0, Number(r.fixed_count) || 0),
      stillPresentCount: Math.max(0, Number(r.still_present_count) || 0),
      withdrawnCount: Math.max(0, Number(r.withdrawn_count) || 0),
      verifyDropped: Math.max(0, Number(r.verify_dropped) || 0),
      verifyDowngraded: Math.max(0, Number(r.verify_downgraded) || 0),
      verifyChecked: Math.max(0, Number(r.verify_checked) || 0),
      mergedWithBlocking: isMergedWithBlocking({ prState, latestVerdict, roundDetails }),
      avgDurationMs: Math.max(0, Number(r.avg_duration_ms) || 0),
      qualityGrade: (['A', 'B', 'C', 'D'].includes(r.quality_grade) ? r.quality_grade : 'B') as QualityGrade,
      qualityScore: Math.max(0, Math.min(100, Number(r.quality_score) || 0)),
      qualityReasons: parseReasonsJson(r.quality_reasons_json),
      categories: parseCategoriesJson(r.categories_json),
      categoryBreakdown: parseCategoryBreakdownJson(r.category_breakdown_json),
      reviewUrl: r.review_url || `https://github.com/${r.repo}/pull/${r.pr}`,
      roundDetails,
      aiAgent: r.ai_agent || '',
      totalInputTokens: Math.max(0, Number(r.total_input_tokens) || 0),
      totalOutputTokens: Math.max(0, Number(r.total_output_tokens) || 0),
      totalCacheReadTokens: Math.max(0, Number(r.total_cache_read_tokens) || 0),
      totalReasoningTokens: Math.max(0, Number(r.total_reasoning_tokens) || 0),
      estCostUsd: r.est_cost_usd != null && Number.isFinite(Number(r.est_cost_usd)) ? Number(r.est_cost_usd) : null,
      avgReviewMs: Math.max(0, Number(r.avg_review_ms) || 0),
      avgVerifyMs: Math.max(0, Number(r.avg_verify_ms) || 0),
      avgDiagramMs: Math.max(0, Number(r.avg_diagram_ms) || 0),
      findingFiles: parseFindingFilesJson(r.finding_files_json),
    };
  });

  const complexityDistribution: Record<ComplexityLevel, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const gradeDistribution: Record<QualityGrade, number> = { A: 0, B: 0, C: 0, D: 0 };
  const catTotals: Record<FindingCategory, number> = {
    bug: 0,
    security: 0,
    logic: 0,
    concurrency: 0,
    performance: 0,
    maintainability: 0,
    testing: 0,
    other: 0,
  };

  let mergedPrs = 0;
  let openPrs = 0;
  let totalRounds = 0;
  let firstPassCleanCount = 0;
  let totalBlocking = 0;
  let totalNotes = 0;
  let totalP1 = 0;
  let totalP2 = 0;
  let totalP3 = 0;
  let fixedCount = 0;
  let stillPresentCount = 0;
  let withdrawnCount = 0;
  let verifyDroppedTotal = 0;
  let verifyDowngradedTotal = 0;
  let verifyCheckedTotal = 0;
  let mergedWithBlockingCount = 0;
  let complexitySum = 0;
  let estMinSum = 0;
  let durationSum = 0;
  let durationCount = 0;
  let reviewMsSum = 0;
  let reviewMsCount = 0;
  let verifyMsSum = 0;
  let verifyMsCount = 0;
  let diagramMsSum = 0;
  let diagramMsCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalReasoningTokens = 0;
  let costSum = 0;
  let costRoundCount = 0;
  let verifyDroppedCheckedTotal = 0;
  let verifyDowngradedCheckedTotal = 0;
  let verifyCheckedFromRounds = 0;
  let mergeHoursSum = 0;
  let mergeHoursCount = 0;
  let scoreSum = 0;

  // Trend bucket selection: daily for <=35d, weekly for longer spans.
  let minTs = Infinity;
  let maxTs = 0;
  for (const p of prs) {
    if (p.firstReviewedAt > 0 && p.firstReviewedAt < minTs) minTs = p.firstReviewedAt;
    if (p.lastReviewedAt > maxTs) maxTs = p.lastReviewedAt;
  }
  const spanDays = Number.isFinite(minTs) && maxTs >= minTs ? (maxTs - minTs) / (24 * 3600 * 1000) : 0;
  const useWeekly = (days === 0 && spanDays > 35) || days > 35;
  const bucketKey = useWeekly ? utcWeekKey : utcDayKey;
  const trendMap = new Map<string, AnalyticsTrendPoint>();

  const ensureBucket = (b: string): AnalyticsTrendPoint => {
    let pt = trendMap.get(b);
    if (!pt) {
      pt = { bucket: b, prs: 0, rounds: 0, firstPassClean: 0, blockingRounds: 0 };
      trendMap.set(b, pt);
    }
    return pt;
  };

  for (const p of prs) {
    if (p.prState === 'merged') mergedPrs++;
    else if (p.prState === 'open') openPrs++;
    totalRounds += p.rounds;
    const isCleanFirst = p.firstVerdict !== 'blocking';
    if (isCleanFirst) firstPassCleanCount++;
    totalBlocking += p.totalBlocking;
    totalNotes += p.totalNotes;
    totalP1 += p.p1Count;
    totalP2 += p.p2Count;
    totalP3 += p.p3Count;
    fixedCount += p.fixedCount;
    stillPresentCount += p.stillPresentCount;
    withdrawnCount += p.withdrawnCount;
    verifyDroppedTotal += p.verifyDropped;
    verifyDowngradedTotal += p.verifyDowngraded;
    verifyCheckedTotal += p.verifyChecked;
    if (p.mergedWithBlocking) mergedWithBlockingCount++;
    complexitySum += p.maxComplexity;
    estMinSum += p.estReviewMinutes;
    scoreSum += p.qualityScore;
    complexityDistribution[p.maxComplexity]++;
    gradeDistribution[p.qualityGrade]++;

    if (p.prState === 'merged' && p.mergedAt && p.firstReviewedAt && p.mergedAt >= p.firstReviewedAt) {
      mergeHoursSum += (p.mergedAt - p.firstReviewedAt) / 3600000;
      mergeHoursCount++;
    }

    for (const cat of FINDING_CATEGORIES) {
      const n = p.categories[cat] || 0;
      if (n > 0) catTotals[cat] += n;
    }

    const prBucket = ensureBucket(bucketKey(p.firstReviewedAt || p.lastReviewedAt || now));
    prBucket.prs++;
    if (isCleanFirst) prBucket.firstPassClean++;

    for (const rd of p.roundDetails) {
      if (rd.durationMs > 0) {
        durationSum += rd.durationMs;
        durationCount++;
      }
      if (rd.reviewMs > 0) { reviewMsSum += rd.reviewMs; reviewMsCount++; }
      if (rd.verifyMs > 0) { verifyMsSum += rd.verifyMs; verifyMsCount++; }
      if (rd.diagramMs > 0) { diagramMsSum += rd.diagramMs; diagramMsCount++; }
      totalInputTokens += rd.inputTokens;
      totalOutputTokens += rd.outputTokens;
      totalCacheReadTokens += rd.cacheReadTokens;
      totalReasoningTokens += rd.reasoningTokens;
      if (rd.estCostUsd !== null) {
        costSum += rd.estCostUsd;
        costRoundCount++;
      }
      if (rd.verifyChecked > 0) {
        verifyCheckedFromRounds += rd.verifyChecked;
        verifyDroppedCheckedTotal += rd.verifyDropped;
        verifyDowngradedCheckedTotal += rd.verifyDowngraded;
      }
      const rb = ensureBucket(bucketKey(rd.reviewedAt || p.lastReviewedAt || now));
      rb.rounds++;
      if (rd.verdict === 'blocking') rb.blockingRounds++;
    }
  }

  const { breakdown: cycleTime, medianTtfrMinutes } = aggregateCycleTime(prs);
  const byPrSize = aggregateByPrSize(prs);
  const totalPrs = prs.length;
  const evaluatedPrev = fixedCount + stillPresentCount + withdrawnCount;
  const totalEstCostUsd = costRoundCount > 0 ? Number(costSum.toFixed(4)) : null;
  const summary: AnalyticsSummary = {
    totalPrs,
    mergedPrs,
    openPrs,
    totalRounds,
    avgRoundsPerPr: totalPrs ? Number((totalRounds / totalPrs).toFixed(2)) : 0,
    firstPassCleanCount,
    firstPassCleanRate: totalPrs ? Number((firstPassCleanCount / totalPrs).toFixed(3)) : 0,
    totalBlocking,
    totalNotes,
    totalP1,
    totalP2,
    totalP3,
    fixedCount,
    stillPresentCount,
    withdrawnCount,
    resolutionRate: evaluatedPrev ? Number((fixedCount / evaluatedPrev).toFixed(3)) : null,
    falsePositiveRate: evaluatedPrev ? Number((withdrawnCount / evaluatedPrev).toFixed(3)) : null,
    verifyDroppedTotal,
    verifyDowngradedTotal,
    verifyCheckedTotal,
    verifyDropRate: verifyCheckedFromRounds > 0
      ? Number((Math.min(verifyDroppedCheckedTotal, verifyCheckedFromRounds) / verifyCheckedFromRounds).toFixed(3))
      : null,
    verifyDowngradeRate: verifyCheckedFromRounds > 0
      ? Number((Math.min(verifyDowngradedCheckedTotal, verifyCheckedFromRounds) / verifyCheckedFromRounds).toFixed(3))
      : null,
    unnecessaryBlockingCount: verifyDowngradedTotal,
    unnecessaryBlockingRate: (totalBlocking + verifyDowngradedTotal) > 0
      ? Number((verifyDowngradedTotal / (totalBlocking + verifyDowngradedTotal)).toFixed(3))
      : null,
    mergedWithBlockingCount,
    mergedWithBlockingRate: mergedPrs > 0 ? Number((mergedWithBlockingCount / mergedPrs).toFixed(3)) : null,
    avgComplexity: totalPrs ? Number((complexitySum / totalPrs).toFixed(2)) : 0,
    avgEstReviewMinutes: totalPrs ? Math.round(estMinSum / totalPrs) : 0,
    totalEstReviewMinutes: estMinSum,
    avgDurationMs: durationCount ? Math.round(durationSum / durationCount) : 0,
    avgMergeHours: mergeHoursCount ? Number((mergeHoursSum / mergeHoursCount).toFixed(1)) : null,
    medianTtfrMinutes,
    medianFixHours: cycleTime.timeToFix.p50Hours,
    medianCycleHours: cycleTime.totalCycle.p50Hours,
    avgQualityScore: totalPrs ? Math.round(scoreSum / totalPrs) : 0,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    totalReasoningTokens,
    totalEstCostUsd,
    avgCostPerRoundUsd: costRoundCount > 0 ? Number((costSum / costRoundCount).toFixed(4)) : null,
    avgReviewMs: reviewMsCount ? Math.round(reviewMsSum / reviewMsCount) : 0,
    avgVerifyMs: verifyMsCount ? Math.round(verifyMsSum / verifyMsCount) : 0,
    avgDiagramMs: diagramMsCount ? Math.round(diagramMsSum / diagramMsCount) : 0,
    cacheHitRate: totalInputTokens > 0 ? Number((Math.min(totalCacheReadTokens, totalInputTokens) / totalInputTokens).toFixed(3)) : null,
  };

  const categoryDistribution = FINDING_CATEGORIES
    .map(category => ({ category, count: catTotals[category] }))
    .filter(x => x.count > 0)
    .sort((a, b) => b.count - a.count);

  const categorySignal = aggregateCategorySignal(prs);
  const hotspots = aggregateHotspots(prs);
  const opsHealth = queryOpsHealth(sql, { days, repo: repoFilter, now });
  const tuningHints = buildTuningHints({ summary, categorySignal, opsHealth, byPrSize });
  const ruleSuggestions = buildRuleSuggestions({
    days,
    repo: repoFilter,
    summary,
    hotspots,
    categorySignal,
    byPrSize,
  });
  const mergedWithBlockingPrs: AnalyticsMergedBlockingPr[] = prs
    .filter(p => p.mergedWithBlocking)
    .slice(0, 20)
    .map(p => ({
      repo: p.repo,
      pr: p.pr,
      title: p.title,
      author: p.author,
      mergedAt: p.mergedAt,
      reviewUrl: p.reviewUrl,
    }));

  const trend = [...trendMap.values()].sort((a, b) => a.bucket.localeCompare(b.bucket));

  // Filter dropdown options span all stored PRs so switching filters doesn't hide other options.
  const repos = sql.exec<DistinctStringRow>('SELECT DISTINCT repo AS v FROM pr_metrics ORDER BY repo ASC LIMIT 200').toArray().map(r => r.v).filter(Boolean);
  const authors = sql.exec<DistinctStringRow>(`SELECT DISTINCT author AS v FROM pr_metrics WHERE author != '' ORDER BY author ASC LIMIT 200`).toArray().map(r => r.v).filter(Boolean);
  const rawAgents = sql.exec<DistinctStringRow>(`SELECT DISTINCT CASE WHEN ai_agent = '' THEN 'Human' ELSE ai_agent END AS v FROM pr_metrics ORDER BY v ASC LIMIT 50`).toArray().map(r => r.v).filter(Boolean);

  const returnedPrs = maxPrs > 0 && prs.length > maxPrs ? prs.slice(0, maxPrs) : prs;
  const prsTruncated = returnedPrs.length < prs.length;

  return {
    days,
    repo: repoFilter,
    author: authorFilter,
    agent: agentFilter,
    generatedAt: now,
    summary,
    complexityDistribution,
    gradeDistribution,
    categoryDistribution,
    categorySignal,
    tuningHints,
    ruleSuggestions,
    mergedWithBlockingPrs,
    cycleTime,
    byPrSize,
    trend,
    byRepo: aggregateGroups(prs, p => p.repo),
    byAuthor: aggregateGroups(prs, p => p.author),
    byAgent: aggregateGroups(prs, p => p.aiAgent || 'Human'),
    byModel: aggregateModels(prs),
    hotspots,
    opsHealth,
    prs: returnedPrs,
    prsTruncated,
    filters: { repos, authors, agents: rawAgents },
  };
}

export interface BackfillResult {
  days: number;
  installationsScanned: number;
  prsScanned: number;
  prsSynced: number;
  roundsInserted: number;
  warnings: string[];
}

export async function backfillAnalyticsFromGitHub(
  sql: AnalyticsSqlStorage,
  args: {
    app: GitHubApp;
    bot: string;
    policy: AllowedOwnersPolicy;
    resolveAppOwner: () => Promise<string>;
    days?: number;
  },
): Promise<BackfillResult> {
  const days = Math.max(1, Math.min(90, Math.round(Number(args.days) || 30)));
  const sinceIsoDate = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const bot = args.bot.toLowerCase();
  const isBot = (login?: string | null): boolean => {
    const l = String(login || '').toLowerCase();
    return l === bot || l === `${bot}[bot]`;
  };

  let appOwner = '';
  if (args.policy.mode === 'default') {
    appOwner = await args.resolveAppOwner();
    if (!appOwner) {
      throw new Error('Could not resolve GitHub App owner for default ALLOWED_OWNERS.');
    }
  }

  const installs = await args.app.request<InstallationSummary[]>('GET', '/app/installations?per_page=100');
  let installationsScanned = 0;
  let prsScanned = 0;
  let prsSynced = 0;
  let roundsInserted = 0;
  const warnings: string[] = [];

  for (const inst of installs) {
    if (inst.suspended_at) continue;
    if (!isOwnerAllowed(inst.account?.login, args.policy, appOwner)) continue;
    installationsScanned++;
    try {
      const { token } = await args.app.installationToken(inst.id, undefined, undefined, { ...READ_ONLY });
      const owner = inst.account.login;
      const scope = inst.account.type === 'Organization' ? `org:${owner}` : `user:${owner}`;
      const queryStr = `is:pr updated:>=${sinceIsoDate} sort:updated-desc ${scope}`;

      for (let page = 0, after: string | null = null; page < MAX_BACKFILL_PAGES_PER_INSTALL; page++) {
        const data: BackfillSearchData = await args.app.graphql<BackfillSearchData>(token, BACKFILL_QUERY, {
          q: queryStr,
          after,
        });
        const nodes = data?.search?.nodes || [];
        for (const pr of nodes) {
          if (!pr?.repository) continue;
          const repo = pr.repository.nameWithOwner;
          if (repoOwner(repo) !== owner.toLowerCase()) continue;
          prsScanned++;

          const botReviews = (pr.reviews?.nodes || [])
            .filter((r): r is BackfillReviewNode => Boolean(r && isBot(r.author?.login) && String(r.body || '').trim()))
            .sort((a, b) => (Date.parse(a.submittedAt || '') || 0) - (Date.parse(b.submittedAt || '') || 0));

          if (!botReviews.length) continue;

          const filesChanged = Math.max(0, Number(pr.changedFiles) || 0);
          const additions = Math.max(0, Number(pr.additions) || 0);
          const deletions = Math.max(0, Number(pr.deletions) || 0);
          const heuristic = estimateHeuristicComplexity({ filesChanged, additions, deletions });
          const rawState = String(pr.state || '').toUpperCase();
          const prState: PrLifecycleState = rawState === 'MERGED' ? 'merged' : (rawState === 'CLOSED' ? 'closed' : 'open');
          const createdTs = pr.createdAt ? Date.parse(pr.createdAt) : NaN;
          const prCreatedAt = Number.isFinite(createdTs) && createdTs > 0 ? Math.round(createdTs) : undefined;
          const mergedTs = pr.mergedAt ? Date.parse(pr.mergedAt) : NaN;
          const mergedAt = prState === 'merged' && Number.isFinite(mergedTs) ? mergedTs : null;

          const commitMsgs = (pr.commits?.nodes || [])
            .map(c => c?.commit?.message || '')
            .filter(Boolean);
          const aiAgent = detectCodingAgent(commitMsgs, pr.author?.login || undefined);

          let prTouched = false;
          for (const rev of botReviews) {
            const parsed = parseBotReviewBodyMetrics({
              body: rev.body || '',
              state: rev.state,
              commitOid: rev.commit?.oid,
              inlineComments: (rev.comments?.nodes || []).filter((c): c is { body?: string | null; path?: string | null } => Boolean(c)),
            });
            const headSha = parsed.headSha || (rev.databaseId ? `rev-${rev.databaseId}` : '');
            if (!headSha) continue;
            const submittedTs = rev.submittedAt ? Date.parse(rev.submittedAt) : NaN;
            const reviewedAt = Number.isFinite(submittedTs) ? submittedTs : Date.now();
            const res = recordReviewRound(sql, {
              repo,
              pr: pr.number,
              repoPrivate: typeof pr.repository.isPrivate === 'boolean' ? pr.repository.isPrivate : null,
              prState,
              mergedAt,
              source: 'backfill',
              metrics: {
                prTitle: String(pr.title || '').slice(0, 300),
                prAuthor: String(pr.author?.login || '').toLowerCase().slice(0, 100),
                ...(prCreatedAt !== undefined ? { prCreatedAt } : {}),
                headSha,
                verdict: parsed.verdict,
                complexity: heuristic.complexity,
                complexitySource: 'heuristic',
                reviewMinutes: heuristic.reviewMinutes,
                filesChanged,
                additions,
                deletions,
                directoriesTouched: filesChanged > 0 ? Math.min(filesChanged, 2) : 0,
                blockingCount: parsed.blockingCount,
                noteCount: parsed.noteCount,
                p1Count: parsed.p1Count,
                p2Count: parsed.p2Count,
                p3Count: parsed.p3Count,
                categories: {},
                prevFixed: parsed.prevFixed,
                prevStillPresent: parsed.prevStillPresent,
                prevWithdrawn: parsed.prevWithdrawn,
                verifyDropped: 0,
                durationMs: 0,
                model: parsed.model,
                reviewUrl: rev.url || pr.url || `https://github.com/${repo}/pull/${pr.number}`,
                reviewedAt,
                findingFiles: parsed.findingFiles,
                aiAgent,
              },
            });
            if (res.insertedRound) roundsInserted++;
            prTouched = true;
          }
          if (prTouched) prsSynced++;
        }

        if (!data?.search?.pageInfo?.hasNextPage || !data.search.pageInfo.endCursor) break;
        after = data.search.pageInfo.endCursor;
      }
    } catch (e) {
      warnings.push(`${inst.account?.login || inst.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { days, installationsScanned, prsScanned, prsSynced, roundsInserted, warnings };
}
