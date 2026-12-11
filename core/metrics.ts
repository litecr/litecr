// Shared PR code review metrics, complexity estimation, transparent quality grading,
// historical bot-review parsing (for backfill), and CSV export.
// Zero Node-only or Cloudflare-only imports so both core/runner and Worker share one model.
import type {
  AnchoredComment,
  GitHubPullRequest,
  LooseComment,
  ModelComment,
  ModelReviewOutput,
  PreviousStatusEntry,
  ReviewVerdict,
} from './types.ts';

export const FINDING_CATEGORIES = [
  'bug',
  'security',
  'logic',
  'concurrency',
  'performance',
  'maintainability',
  'testing',
  'other',
] as const;

export type FindingCategory = (typeof FINDING_CATEGORIES)[number];
export type ComplexityLevel = 1 | 2 | 3 | 4 | 5;
export type ComplexitySource = 'ai' | 'heuristic';
export type QualityGrade = 'A' | 'B' | 'C' | 'D';
export type PrLifecycleState = 'open' | 'merged' | 'closed';

const CATEGORY_SET = new Set<string>(FINDING_CATEGORIES);

export const COMPLEXITY_LABELS: Record<ComplexityLevel, string> = {
  1: 'Trivial',
  2: 'Small',
  3: 'Moderate',
  4: 'Complex',
  5: 'High-Risk',
};

export interface DiffStats {
  filesChanged: number;
  additions: number;
  deletions: number;
  directoriesTouched: number;
}

export interface UsageStats {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
}

export interface StageTimings {
  reviewMs: number;
  verifyMs: number;
  diagramMs: number;
}

export interface FileFindingStats {
  blocking: number;
  notes: number;
  p1: number;
  p2: number;
  p3: number;
}

export interface CategorySeverityStats {
  blocking: number;
  notes: number;
}

export type PrSizeBucket = 'XS' | 'S' | 'M' | 'L' | 'XL';

export const PR_SIZE_BUCKETS: readonly PrSizeBucket[] = ['XS', 'S', 'M', 'L', 'XL'] as const;

export const PR_SIZE_BUCKET_LABELS: Record<PrSizeBucket, string> = {
  XS: '≤ 50 lines',
  S: '51–200 lines',
  M: '201–500 lines',
  L: '501–1000 lines',
  XL: '> 1000 lines',
};

export interface AnalyticsStageMetric {
  count: number;
  avgHours: number | null;
  p50Hours: number | null;
  p90Hours: number | null;
}

export interface AnalyticsAlignedCycleStages {
  /** Number of merged PRs with monotonic prCreatedAt <= firstReviewedAt <= lastReviewedAt <= mergedAt. */
  count: number;
  ttfrAvgHours: number | null;
  reviewReworkAvgHours: number | null;
  waitToMergeAvgHours: number | null;
}

export interface AnalyticsCycleTimeBreakdown {
  /** PR open -> first bot review across all reviewed PRs with pr_created_at. */
  ttfr: AnalyticsStageMetric;
  /** First bot review -> latest bot review (for merged PRs with valid timestamps). */
  reviewRework: AnalyticsStageMetric;
  /** First blocking round -> first clean/notes round after the last blocking round. */
  timeToFix: AnalyticsStageMetric;
  /** Latest bot review -> PR merge. */
  waitToMerge: AnalyticsStageMetric;
  /** PR open -> PR merge. */
  totalCycle: AnalyticsStageMetric;
  /** Cohort-aligned stage averages over the exact same set of merged PRs for the stacked bar. */
  alignedStages: AnalyticsAlignedCycleStages;
}

export interface AnalyticsPrSizeBucketRow {
  bucket: PrSizeBucket;
  label: string;
  prs: number;
  merged: number;
  avgRounds: number;
  firstPassCleanRate: number;
  blockingPrRate: number;
  avgBlockingPerPr: number;
  avgFindingsPerPr: number;
  avgQualityScore: number;
  avgMergeHours: number | null;
  avgCycleHours: number | null;
  avgFixHours: number | null;
}

export interface PrCycleMetrics {
  /** PR open -> first review, in minutes (null if prCreatedAt missing or clock skew). */
  ttfrMinutes: number | null;
  /** First blocking round -> resolved round after last blocking round, in hours. */
  fixHours: number | null;
  /** PR open -> PR merge, in hours. */
  cycleHours: number | null;
  /** First review -> last review (non-negative), in hours. */
  reviewReworkHours: number | null;
  /** Last review -> PR merge (non-negative), in hours. */
  waitToMergeHours: number | null;
}

export interface ReviewRoundMetrics {
  prTitle: string;
  prAuthor: string;
  prCreatedAt?: number | null;
  headSha: string;
  verdict: ReviewVerdict;
  complexity: ComplexityLevel;
  complexitySource: ComplexitySource;
  reviewMinutes: number;
  filesChanged: number;
  additions: number;
  deletions: number;
  directoriesTouched: number;
  blockingCount: number;
  noteCount: number;
  p1Count: number;
  p2Count: number;
  p3Count: number;
  categories: Partial<Record<FindingCategory, number>>;
  categoryBreakdown?: Partial<Record<FindingCategory, CategorySeverityStats>>;
  prevFixed: number;
  prevStillPresent: number;
  prevWithdrawn: number;
  verifyDropped: number;
  verifyDowngraded?: number;
  verifyChecked?: number;
  durationMs: number;
  model: string;
  reviewUrl?: string;
  reviewedAt?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  reasoningTokens?: number;
  estCostUsd?: number | null;
  reviewMs?: number;
  verifyMs?: number;
  diagramMs?: number;
  findingFiles?: Record<string, FileFindingStats>;
  aiAgent?: string;
}

export interface PrQualityEvaluation {
  grade: QualityGrade;
  score: number;
  reasons: string[];
}

export interface PrQualityInput {
  rounds: number;
  firstVerdict: ReviewVerdict | string | null;
  latestVerdict: ReviewVerdict | string | null;
  maxComplexity: number;
  totalBlocking: number;
  totalP1: number;
  totalP2: number;
  totalP3: number;
  withdrawnCount: number;
  prState: PrLifecycleState | string;
}

export interface AnalyticsRoundItem {
  headSha: string;
  reviewedAt: number;
  verdict: ReviewVerdict;
  complexity: ComplexityLevel;
  complexitySource: ComplexitySource;
  reviewMinutes: number;
  filesChanged: number;
  additions: number;
  deletions: number;
  directoriesTouched: number;
  blockingCount: number;
  noteCount: number;
  p1Count: number;
  p2Count: number;
  p3Count: number;
  categories: Partial<Record<FindingCategory, number>>;
  categoryBreakdown?: Partial<Record<FindingCategory, CategorySeverityStats>>;
  prevFixed: number;
  prevStillPresent: number;
  prevWithdrawn: number;
  verifyDropped: number;
  verifyDowngraded: number;
  verifyChecked: number;
  durationMs: number;
  model: string;
  reviewUrl: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
  estCostUsd: number | null;
  reviewMs: number;
  verifyMs: number;
  diagramMs: number;
  findingFiles: Record<string, FileFindingStats>;
  aiAgent: string;
}

export interface AnalyticsPrItem {
  repo: string;
  pr: number;
  title: string;
  author: string;
  aiAgent: string;
  repoPrivate: boolean;
  prState: PrLifecycleState;
  prCreatedAt: number | null;
  firstReviewedAt: number;
  lastReviewedAt: number;
  mergedAt: number | null;
  sizeBucket: PrSizeBucket;
  ttfrMinutes: number | null;
  fixHours: number | null;
  cycleHours: number | null;
  rounds: number;
  firstVerdict: ReviewVerdict;
  latestVerdict: ReviewVerdict;
  maxComplexity: ComplexityLevel;
  complexitySource: ComplexitySource;
  estReviewMinutes: number;
  filesChanged: number;
  additions: number;
  deletions: number;
  directoriesTouched: number;
  totalBlocking: number;
  totalNotes: number;
  p1Count: number;
  p2Count: number;
  p3Count: number;
  fixedCount: number;
  stillPresentCount: number;
  withdrawnCount: number;
  verifyDropped: number;
  verifyDowngraded: number;
  verifyChecked: number;
  mergedWithBlocking: boolean;
  avgDurationMs: number;
  avgReviewMs: number;
  avgVerifyMs: number;
  avgDiagramMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalReasoningTokens: number;
  estCostUsd: number | null;
  qualityGrade: QualityGrade;
  qualityScore: number;
  qualityReasons: string[];
  categories: Partial<Record<FindingCategory, number>>;
  categoryBreakdown?: Partial<Record<FindingCategory, CategorySeverityStats>>;
  findingFiles?: Record<string, FileFindingStats>;
  reviewUrl: string;
  roundDetails: AnalyticsRoundItem[];
}

export interface AnalyticsCategorySignalRow {
  category: FindingCategory;
  total: number;
  blocking: number;
  notes: number;
  blockingShare: number | null;
  prs: number;
  avgQualityScore: number;
}

export interface AnalyticsTuningHint {
  level: 'good' | 'info' | 'warn';
  title: string;
  detail: string;
  configSnippet?: string;
}

export interface AnalyticsGeneratedRuleItem {
  kind: 'hotspot' | 'category' | 'size' | 'verify' | 'noise';
  path: string;
  summary: string;
  evidence: string;
}

export interface AnalyticsRuleSuggestions {
  /** Ready-to-commit .github/review-bot.yml snippet (guaranteed parseRepoConfig-valid). */
  reviewBotYaml: string;
  /** Ready-to-paste AGENTS.md / team review checklist Markdown snippet. */
  agentsMarkdown: string;
  /** Structured signals that produced the generated rules. */
  rules: AnalyticsGeneratedRuleItem[];
  /** True when enough recurring signal existed to synthesize tailored rules. */
  hasSignal: boolean;
}

export interface AnalyticsDigestReport {
  days: number;
  repo: string;
  generatedAt: number;
  prsReviewed: number;
  headline: string;
  text: string;
}

export interface AnalyticsMergedBlockingPr {
  repo: string;
  pr: number;
  title: string;
  author: string;
  mergedAt: number | null;
  reviewUrl: string;
}

export interface AnalyticsTrendPoint {
  bucket: string; // YYYY-MM-DD (UTC)
  prs: number;
  rounds: number;
  firstPassClean: number;
  blockingRounds: number;
}

export interface AnalyticsGroupRow {
  name: string;
  prs: number;
  merged: number;
  rounds: number;
  avgRounds: number;
  firstPassCleanRate: number;
  avgComplexity: number;
  blockingTotal: number;
  avgQualityScore: number;
}

export interface AnalyticsModelRow {
  model: string;
  rounds: number;
  prs: number;
  blockingRate: number;
  avgFindingsPerRound: number;
  avgDurationMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalEstCostUsd: number | null;
  verifyDropRate: number | null;
  falsePositiveRate: number | null;
  unnecessaryBlockingRate?: number | null;
}

export interface AnalyticsHotspotRow {
  path: string;
  repo: string;
  prs: number;
  findings: number;
  blocking: number;
  notes: number;
  p1: number;
  p2: number;
  p3: number;
}

export interface AnalyticsProviderHealthRow {
  provider: string;
  total: number;
  done: number;
  failed: number;
  inFlight: number;
  retried: number;
  rateLimitErrors: number;
  successRate: number | null;
}

export interface AnalyticsRecentError {
  id: number;
  repo: string;
  pr: number;
  trigger: string;
  provider: string;
  attempts: number;
  detail: string;
  updatedAt: number;
  rateLimited: boolean;
}

export interface AnalyticsOpsHealth {
  available: boolean;
  totalTasks: number;
  done: number;
  failed: number;
  skipped: number;
  inFlight: number;
  successRate: number | null;
  retriedTasks: number;
  retryRate: number | null;
  rateLimitErrors: number;
  byProvider: AnalyticsProviderHealthRow[];
  recentErrors: AnalyticsRecentError[];
}

export interface AnalyticsSummary {
  totalPrs: number;
  mergedPrs: number;
  openPrs: number;
  totalRounds: number;
  avgRoundsPerPr: number;
  firstPassCleanCount: number;
  firstPassCleanRate: number;
  totalBlocking: number;
  totalNotes: number;
  totalP1: number;
  totalP2: number;
  totalP3: number;
  fixedCount: number;
  stillPresentCount: number;
  withdrawnCount: number;
  resolutionRate: number | null; // fixed / (fixed + stillPresent + withdrawn)
  falsePositiveRate: number | null; // withdrawn / (fixed + stillPresent + withdrawn)
  verifyDroppedTotal: number;
  verifyDowngradedTotal: number;
  verifyCheckedTotal: number;
  verifyDropRate: number | null;
  verifyDowngradeRate: number | null;
  unnecessaryBlockingCount?: number;
  unnecessaryBlockingRate?: number | null;
  mergedWithBlockingCount: number;
  mergedWithBlockingRate: number | null;
  avgComplexity: number;
  avgEstReviewMinutes: number;
  totalEstReviewMinutes: number;
  avgDurationMs: number;
  avgReviewMs: number;
  avgVerifyMs: number;
  avgDiagramMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalReasoningTokens: number;
  cacheHitRate: number | null;
  totalEstCostUsd: number | null;
  avgCostPerRoundUsd: number | null;
  avgMergeHours: number | null;
  medianTtfrMinutes: number | null;
  medianFixHours: number | null;
  medianCycleHours: number | null;
  avgQualityScore: number;
}

export interface AnalyticsResponse {
  days: number;
  repo: string;
  author: string;
  agent: string;
  generatedAt: number;
  summary: AnalyticsSummary;
  complexityDistribution: Record<ComplexityLevel, number>;
  gradeDistribution: Record<QualityGrade, number>;
  categoryDistribution: Array<{ category: FindingCategory; count: number }>;
  categorySignal: AnalyticsCategorySignalRow[];
  tuningHints: AnalyticsTuningHint[];
  ruleSuggestions: AnalyticsRuleSuggestions;
  mergedWithBlockingPrs: AnalyticsMergedBlockingPr[];
  cycleTime: AnalyticsCycleTimeBreakdown;
  byPrSize: AnalyticsPrSizeBucketRow[];
  trend: AnalyticsTrendPoint[];
  byRepo: AnalyticsGroupRow[];
  byAuthor: AnalyticsGroupRow[];
  byAgent: AnalyticsGroupRow[];
  byModel: AnalyticsModelRow[];
  hotspots: AnalyticsHotspotRow[];
  opsHealth: AnalyticsOpsHealth;
  prs: AnalyticsPrItem[];
  prsTruncated?: boolean;
  filters: {
    repos: string[];
    authors: string[];
    agents: string[];
  };
}

function clampInt(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function normalizeCategory(raw: unknown): FindingCategory {
  const s = String(raw ?? '').trim().toLowerCase();
  return CATEGORY_SET.has(s) ? (s as FindingCategory) : 'other';
}

export function normalizeComplexity(raw: unknown): ComplexityLevel | null {
  const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && /^\s*[1-5]\s*$/.test(raw) ? Number(raw) : NaN);
  if (!Number.isInteger(n) || n < 1 || n > 5) return null;
  return n as ComplexityLevel;
}

export function normalizeVerdict(raw: unknown): ReviewVerdict {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'blocking' || s === 'notes' || s === 'clean') return s;
  return 'clean';
}

export function normalizePrState(raw: unknown): PrLifecycleState {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'merged' || s === 'closed' || s === 'open') return s;
  return 'open';
}

/** Extracts file count, additions, deletions, and distinct top-level directories from a unified diff. */
export function analyzeUnifiedDiff(diff: string): DiffStats {
  const files = new Set<string>();
  const dirs = new Set<string>();
  let additions = 0;
  let deletions = 0;
  let remainingOld = 0;
  let remainingNew = 0;

  const recordFile = (rawPath: string): void => {
    const clean = rawPath.replace(/^[ab]\//, '').replace(/^"|"$/g, '').trim();
    if (!clean || clean === '/dev/null') return;
    files.add(clean);
    const slash = clean.indexOf('/');
    dirs.add(slash === -1 ? '.' : clean.slice(0, slash));
  };

  for (const rawLine of String(diff || '').split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (remainingOld > 0 || remainingNew > 0) {
      if (line.startsWith('+')) {
        additions++;
        if (remainingNew > 0) remainingNew--;
        continue;
      }
      if (line.startsWith('-')) {
        deletions++;
        if (remainingOld > 0) remainingOld--;
        continue;
      }
      if (line.startsWith(' ')) {
        if (remainingOld > 0) remainingOld--;
        if (remainingNew > 0) remainingNew--;
        continue;
      }
      if (line.startsWith('\\')) {
        continue;
      }
      // Malformed or truncated hunk: exit hunk and let header rules process this line.
      remainingOld = 0;
      remainingNew = 0;
    }

    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (m) recordFile(m[2] !== '/dev/null' ? m[2] : m[1]);
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).trim();
      if (p && p !== '/dev/null') recordFile(p);
      continue;
    }
    if (line.startsWith('--- ')) {
      continue;
    }
    if (line.startsWith('@@ ')) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (m) {
        remainingOld = m[2] !== undefined ? Number(m[2]) : 1;
        remainingNew = m[4] !== undefined ? Number(m[4]) : 1;
      }
      continue;
    }
  }

  return {
    filesChanged: files.size,
    additions,
    deletions,
    directoriesTouched: dirs.size,
  };
}

/** Heuristic fallback for PR complexity (1–5) and estimated human review minutes when AI fields are absent. */
export function estimateHeuristicComplexity(stats: {
  filesChanged: number;
  additions: number;
  deletions: number;
  directoriesTouched?: number;
}): { complexity: ComplexityLevel; reviewMinutes: number } {
  const files = Math.max(0, Math.round(stats.filesChanged || 0));
  const add = Math.max(0, Math.round(stats.additions || 0));
  const del = Math.max(0, Math.round(stats.deletions || 0));
  const dirs = Math.max(files > 0 ? 1 : 0, Math.round(stats.directoriesTouched ?? (files > 0 ? Math.min(files, 2) : 0)));
  const churn = add + del;

  let complexity: ComplexityLevel;
  if (churn <= 30 && files <= 2) complexity = 1;
  else if (churn <= 120 && files <= 5 && dirs <= 2) complexity = 2;
  else if (churn <= 400 && files <= 12) complexity = 3;
  else if (churn <= 1000 && files <= 25) complexity = 4;
  else complexity = 5;

  const reviewMinutes = clampInt(3 + churn / 35 + files * 1.5 + dirs * 1.5, 2, 120);
  return { complexity, reviewMinutes };
}

/** Parses `[P0]`..`[P3]` tag from a finding body; defaults to P1 for blocking and P3 for note. */
export function extractPriorityFromBody(body: string, severity: 'blocking' | 'note' = 'note'): 1 | 2 | 3 {
  const m = String(body || '').match(/\[P([0-3])\]/i);
  if (m) {
    const n = Number(m[1]);
    if (n <= 1) return 1;
    if (n === 2) return 2;
    return 3;
  }
  return severity === 'blocking' ? 1 : 3;
}

export function emptyUsageStats(): UsageStats {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 };
}

function nonNegInt(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

/** Extracts normalized token counts from a Vercel AI SDK LanguageModelUsage object (v4/v7 compatible). */
export function extractAiSdkUsage(raw: unknown): UsageStats {
  if (!raw || typeof raw !== 'object') return emptyUsageStats();
  const u = raw as Record<string, unknown>;
  const inDet = (u.inputTokenDetails && typeof u.inputTokenDetails === 'object')
    ? (u.inputTokenDetails as Record<string, unknown>)
    : null;
  const outDet = (u.outputTokenDetails && typeof u.outputTokenDetails === 'object')
    ? (u.outputTokenDetails as Record<string, unknown>)
    : null;
  const inputTokens = nonNegInt(u.inputTokens ?? u.promptTokens);
  const outputTokens = nonNegInt(u.outputTokens ?? u.completionTokens);
  const cacheReadTokens = nonNegInt(inDet?.cacheReadTokens ?? u.cachedInputTokens ?? u.cacheReadTokens);
  const reasoningTokens = nonNegInt(outDet?.reasoningTokens ?? u.reasoningTokens);
  return { inputTokens, outputTokens, cacheReadTokens, reasoningTokens };
}

export function addUsageStats(a: Partial<UsageStats> | undefined, b: Partial<UsageStats> | undefined): UsageStats {
  return {
    inputTokens: nonNegInt(a?.inputTokens) + nonNegInt(b?.inputTokens),
    outputTokens: nonNegInt(a?.outputTokens) + nonNegInt(b?.outputTokens),
    cacheReadTokens: nonNegInt(a?.cacheReadTokens) + nonNegInt(b?.cacheReadTokens),
    reasoningTokens: nonNegInt(a?.reasoningTokens) + nonNegInt(b?.reasoningTokens),
  };
}

interface ModelPricing {
  /** USD per 1M non-cached input tokens */
  inputPerM: number;
  /** USD per 1M output tokens (including reasoning tokens) */
  outputPerM: number;
  /** USD per 1M cache-read input tokens */
  cacheReadPerM: number;
}

const MODEL_PRICING_RULES: ReadonlyArray<{ pattern: RegExp; pricing: ModelPricing }> = [
  // Anthropic Claude (Opus 4.0/4.1 vs 4.5+ / 5.x)
  { pattern: /claude-opus-4(?:[.-][01](?!\d))?(?!\.\d|-[2-9]\b|-1\d)/i, pricing: { inputPerM: 15, outputPerM: 75, cacheReadPerM: 1.5 } },
  { pattern: /claude-opus/i, pricing: { inputPerM: 5, outputPerM: 25, cacheReadPerM: 0.5 } },
  { pattern: /claude-sonnet/i, pricing: { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3 } },
  { pattern: /claude-haiku/i, pricing: { inputPerM: 1, outputPerM: 5, cacheReadPerM: 0.1 } },
  // OpenAI
  { pattern: /gpt-5(?:\.\d+)?-mini\b/i, pricing: { inputPerM: 0.25, outputPerM: 2, cacheReadPerM: 0.025 } },
  { pattern: /gpt-5(?:\.\d+)?-nano\b/i, pricing: { inputPerM: 0.05, outputPerM: 0.4, cacheReadPerM: 0.005 } },
  { pattern: /gpt-5/i, pricing: { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.125 } },
  { pattern: /gpt-4o-mini/i, pricing: { inputPerM: 0.15, outputPerM: 0.6, cacheReadPerM: 0.075 } },
  { pattern: /gpt-4o/i, pricing: { inputPerM: 2.5, outputPerM: 10, cacheReadPerM: 1.25 } },
  { pattern: /gpt-4\.1-mini/i, pricing: { inputPerM: 0.4, outputPerM: 1.6, cacheReadPerM: 0.1 } },
  { pattern: /gpt-4\.1-nano/i, pricing: { inputPerM: 0.1, outputPerM: 0.4, cacheReadPerM: 0.025 } },
  { pattern: /gpt-4\.1/i, pricing: { inputPerM: 2, outputPerM: 8, cacheReadPerM: 0.5 } },
  { pattern: /\bo3-mini\b|\bo4-mini\b/i, pricing: { inputPerM: 1.1, outputPerM: 4.4, cacheReadPerM: 0.275 } },
  { pattern: /\bo3\b/i, pricing: { inputPerM: 2, outputPerM: 8, cacheReadPerM: 0.5 } },
  // Google Gemini
  { pattern: /gemini-[\d.]+-flash-lite/i, pricing: { inputPerM: 0.1, outputPerM: 0.4, cacheReadPerM: 0.025 } },
  { pattern: /gemini-[\d.]+-flash/i, pricing: { inputPerM: 0.3, outputPerM: 2.5, cacheReadPerM: 0.075 } },
  { pattern: /gemini-[\d.]+-pro/i, pricing: { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.3125 } },
  { pattern: /gemini-/i, pricing: { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.3125 } },
  // DeepSeek
  { pattern: /deepseek/i, pricing: { inputPerM: 0.27, outputPerM: 1.1, cacheReadPerM: 0.07 } },
];

/**
 * Estimates API list-price USD cost for a model + token usage.
 * Returns null when the model is unknown or no tokens were recorded.
 */
export function estimateUsageCostUsd(model: string, usage: Partial<UsageStats> | undefined): number | null {
  const input = nonNegInt(usage?.inputTokens);
  const output = nonNegInt(usage?.outputTokens);
  const cacheRead = Math.min(input, nonNegInt(usage?.cacheReadTokens));
  if (input === 0 && output === 0) return null;
  const spec = String(model || '').trim();
  const id = spec.includes(':') ? spec.slice(spec.indexOf(':') + 1).trim() : spec;
  if (!id) return null;
  const matched = MODEL_PRICING_RULES.find(r => r.pattern.test(id));
  if (!matched) return null;
  const nonCachedInput = Math.max(0, input - cacheRead);
  const usd =
    (nonCachedInput * matched.pricing.inputPerM +
      cacheRead * matched.pricing.cacheReadPerM +
      output * matched.pricing.outputPerM) / 1_000_000;
  return Number(usd.toFixed(6));
}

const AI_AGENT_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'Claude Code', pattern: /claude(?:\s+code)?\b|noreply@anthropic\.com/i },
  { name: 'GitHub Copilot', pattern: /\bcopilot\b|copilot@users\.noreply\.github\.com/i },
  { name: 'Codex', pattern: /\bcodex\b|openai\.com/i },
  { name: 'Cursor', pattern: /\bcursor\b|cursoragent@cursor\.com/i },
  { name: 'Devin', pattern: /\bdevin\b|devin-ai-integration/i },
  { name: 'Gemini', pattern: /\bgemini\b|jules@google\.com/i },
  { name: 'Aider', pattern: /\baider\b/i },
];

/**
 * Infers the primary coding agent (e.g. "Claude Code", "GitHub Copilot", "Codex", "Cursor")
 * from PR commit messages (`Co-authored-by:` / `Generated with`) or bot author login.
 * Returns "Human" when no AI agent signature is detected.
 */
export function detectCodingAgent(commitLogOrMessages: string | readonly string[], author?: string): string {
  const counts = new Map<string, number>();
  const bump = (name: string) => counts.set(name, (counts.get(name) || 0) + 1);

  const authorLower = String(author || '').trim().toLowerCase();
  if (authorLower) {
    if (authorLower.includes('copilot')) bump('GitHub Copilot');
    else if (authorLower.includes('devin')) bump('Devin');
    else if (authorLower.includes('dependabot') || authorLower.includes('renovate')) bump('Dependency Bot');
  }

  const text = Array.isArray(commitLogOrMessages)
    ? commitLogOrMessages.join('\n')
    : String(commitLogOrMessages || '');

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const isTrailer = /^co-authored-by:/i.test(line) || /generated\s+with\b/i.test(line);
    if (!isTrailer) continue;
    for (const rule of AI_AGENT_PATTERNS) {
      if (rule.pattern.test(line)) {
        bump(rule.name);
        break;
      }
    }
  }

  if (!counts.size) return 'Human';
  let bestName = 'Human';
  let bestCount = -1;
  for (const [name, count] of counts.entries()) {
    if (count > bestCount) {
      bestName = name;
      bestCount = count;
    }
  }
  return bestName;
}

export function isRateLimitDetail(detail: unknown): boolean {
  const s = String(detail || '');
  return /\b429\b|too many requests|rate[_\s-]?limit/i.test(s);
}

const MAX_FINDING_FILES_PER_ROUND = 50;

function normalizeFindingFilePath(raw: unknown): string {
  const s = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!s || s === '/dev/null' || s.length > 260) return '';
  return s;
}

function recordFileFinding(
  map: Record<string, FileFindingStats>,
  rawPath: unknown,
  severity: 'blocking' | 'note',
  prio: 1 | 2 | 3,
): void {
  const filePath = normalizeFindingFilePath(rawPath);
  if (!filePath) return;
  let entry = map[filePath];
  if (!entry) {
    if (Object.keys(map).length >= MAX_FINDING_FILES_PER_ROUND) return;
    entry = { blocking: 0, notes: 0, p1: 0, p2: 0, p3: 0 };
    map[filePath] = entry;
  }
  if (severity === 'blocking') entry.blocking++;
  else entry.notes++;
  if (prio === 1) entry.p1++;
  else if (prio === 2) entry.p2++;
  else entry.p3++;
}

export function sanitizeFindingFiles(raw: unknown): Record<string, FileFindingStats> {
  const out: Record<string, FileFindingStats> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_FINDING_FILES_PER_ROUND) break;
    const p = normalizeFindingFilePath(k);
    if (!p || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const o = v as Record<string, unknown>;
    const blocking = clampInt(Number(o.blocking) || 0, 0, 1000);
    const notes = clampInt(Number(o.notes) || 0, 0, 1000);
    const p1 = clampInt(Number(o.p1) || 0, 0, 1000);
    const p2 = clampInt(Number(o.p2) || 0, 0, 1000);
    const p3 = clampInt(Number(o.p3) || 0, 0, 1000);
    if (blocking + notes + p1 + p2 + p3 > 0) {
      out[p] = { blocking, notes, p1, p2, p3 };
    }
  }
  return out;
}

export function sanitizeCategoryBreakdown(raw: unknown): Partial<Record<FindingCategory, CategorySeverityStats>> {
  const out: Partial<Record<FindingCategory, CategorySeverityStats>> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const cat = normalizeCategory(k);
    const o = v as Record<string, unknown>;
    const blocking = clampInt(Number(o.blocking) || 0, 0, 1000);
    const notes = clampInt(Number(o.notes) || 0, 0, 1000);
    if (blocking + notes <= 0) continue;
    const prev = out[cat];
    if (prev) {
      prev.blocking = Math.min(1000, prev.blocking + blocking);
      prev.notes = Math.min(1000, prev.notes + notes);
    } else {
      out[cat] = { blocking, notes };
    }
  }
  return out;
}

/** True when a merged PR still had unresolved blocking issues on its latest reviewed round. */
export function isMergedWithBlocking(pr: {
  prState: PrLifecycleState | string;
  latestVerdict: ReviewVerdict | string;
  roundDetails?: ReadonlyArray<Pick<AnalyticsRoundItem, 'verdict' | 'blockingCount'>>;
}): boolean {
  if (normalizePrState(pr.prState) !== 'merged') return false;
  if (normalizeVerdict(pr.latestVerdict) === 'blocking') return true;
  const lastRound = pr.roundDetails && pr.roundDetails.length ? pr.roundDetails[pr.roundDetails.length - 1] : null;
  if (!lastRound) return false;
  return lastRound.verdict === 'blocking' || lastRound.blockingCount > 0;
}

/** Classifies total PR lines changed (additions + deletions) into standard T-shirt size buckets. */
export function classifyPrSizeBucket(linesChanged: number): PrSizeBucket {
  const n = Number.isFinite(linesChanged) ? Math.max(0, Math.round(linesChanged)) : 0;
  if (n <= 50) return 'XS';
  if (n <= 200) return 'S';
  if (n <= 500) return 'M';
  if (n <= 1000) return 'L';
  return 'XL';
}

/** Linear-interpolated percentile over a pre-sorted ascending array of finite numbers. */
export function computePercentile(sortedAsc: readonly number[], p: number): number | null {
  if (!sortedAsc.length) return null;
  if (sortedAsc.length === 1) return sortedAsc[0]!;
  const clampedP = Math.max(0, Math.min(1, p));
  const idx = (sortedAsc.length - 1) * clampedP;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedAsc[lo]!;
  return sortedAsc[lo]! + (sortedAsc[hi]! - sortedAsc[lo]!) * (idx - lo);
}

/** Aggregates a list of non-negative millisecond durations into avg/p50/p90 hours. */
export function summarizeStageHours(msValues: readonly number[]): AnalyticsStageMetric {
  const hours = msValues
    .filter(v => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .map(v => v / 3_600_000)
    .sort((a, b) => a - b);
  if (!hours.length) return { count: 0, avgHours: null, p50Hours: null, p90Hours: null };
  const sum = hours.reduce((acc, v) => acc + v, 0);
  const round2 = (v: number): number => Math.round(v * 100) / 100;
  const p50 = computePercentile(hours, 0.5);
  const p90 = computePercentile(hours, 0.9);
  return {
    count: hours.length,
    avgHours: round2(sum / hours.length),
    p50Hours: p50 !== null ? round2(p50) : null,
    p90Hours: p90 !== null ? round2(p90) : null,
  };
}

/** Computes per-PR cycle-time stage durations with clock-skew guards (never negative). */
export function computePrCycleMetrics(pr: {
  prState: PrLifecycleState | string;
  prCreatedAt: number | null;
  firstReviewedAt: number;
  lastReviewedAt: number;
  mergedAt: number | null;
  roundDetails?: ReadonlyArray<Pick<AnalyticsRoundItem, 'reviewedAt' | 'verdict'>>;
}): PrCycleMetrics {
  const round1 = (v: number): number => Math.round(v * 10) / 10;
  const round2 = (v: number): number => Math.round(v * 100) / 100;
  const isMerged = normalizePrState(pr.prState) === 'merged';
  const created = pr.prCreatedAt !== null && Number.isFinite(pr.prCreatedAt) && pr.prCreatedAt > 0 ? pr.prCreatedAt : null;
  const first = Number.isFinite(pr.firstReviewedAt) && pr.firstReviewedAt > 0 ? pr.firstReviewedAt : 0;
  const last = Number.isFinite(pr.lastReviewedAt) && pr.lastReviewedAt > 0 ? pr.lastReviewedAt : 0;
  const merged = isMerged && pr.mergedAt !== null && Number.isFinite(pr.mergedAt) && pr.mergedAt > 0 ? pr.mergedAt : null;

  const ttfrMinutes = created !== null && first > 0 && first >= created
    ? round1((first - created) / 60_000)
    : null;

  const reviewReworkHours = first > 0 && last >= first
    ? round2((last - first) / 3_600_000)
    : null;

  let fixHours: number | null = null;
  if (pr.roundDetails && pr.roundDetails.length >= 2) {
    const ordered = [...pr.roundDetails].sort((a, b) => a.reviewedAt - b.reviewedAt);
    let firstBlockingIdx = -1;
    let lastBlockingIdx = -1;
    for (let i = 0; i < ordered.length; i++) {
      if (ordered[i]!.verdict === 'blocking') {
        if (firstBlockingIdx < 0) firstBlockingIdx = i;
        lastBlockingIdx = i;
      }
    }
    if (firstBlockingIdx >= 0 && lastBlockingIdx + 1 < ordered.length) {
      const startTs = ordered[firstBlockingIdx]!.reviewedAt;
      const resolvedTs = ordered[lastBlockingIdx + 1]!.reviewedAt;
      if (resolvedTs >= startTs) {
        fixHours = round2((resolvedTs - startTs) / 3_600_000);
      }
    }
  }

  const waitToMergeHours = merged !== null && last > 0 && merged >= last
    ? round2((merged - last) / 3_600_000)
    : null;

  const cycleHours = merged !== null && created !== null && merged >= created
    ? round2((merged - created) / 3_600_000)
    : null;

  return { ttfrMinutes, fixHours, cycleHours, reviewReworkHours, waitToMergeHours };
}

/** Deterministic, data-backed review quality & configuration tuning hints. */
export function buildTuningHints(args: {
  summary: AnalyticsSummary;
  categorySignal: readonly AnalyticsCategorySignalRow[];
  opsHealth: AnalyticsOpsHealth;
  byPrSize?: readonly AnalyticsPrSizeBucketRow[];
}): AnalyticsTuningHint[] {
  const hints: AnalyticsTuningHint[] = [];
  const { summary, categorySignal, opsHealth, byPrSize } = args;

  if (summary.mergedWithBlockingCount > 0) {
    const pct = summary.mergedWithBlockingRate !== null ? ` (${Math.round(summary.mergedWithBlockingRate * 100)}% of merged PRs)` : '';
    hints.push({
      level: 'warn',
      title: `${summary.mergedWithBlockingCount} PR${summary.mergedWithBlockingCount === 1 ? '' : 's'} merged with unresolved blocking findings`,
      detail: `${summary.mergedWithBlockingCount} merged PR${summary.mergedWithBlockingCount === 1 ? '' : 's'}${pct} still had blocking issues on the latest review round. Enable GitHub branch protection requiring the pr-review-bot check to pass before merge.`,
    });
  }

  if (summary.falsePositiveRate !== null && summary.falsePositiveRate >= 0.2 && summary.withdrawnCount >= 3) {
    const pct = Math.round(summary.falsePositiveRate * 100);
    hints.push({
      level: 'warn',
      title: `Elevated false-positive withdrawal rate (${pct}%)`,
      detail: `${summary.withdrawnCount} finding${summary.withdrawnCount === 1 ? '' : 's'} were withdrawn on follow-up rounds. Enable full verifier cross-checking or add repo-specific boundaries in .github/review-bot.yml.`,
      configSnippet: `verify: all\npath_instructions:\n  - path: "**"\n    instructions: |\n      Only flag high-confidence bugs and regressions; skip stylistic nits.`,
    });
  }

  const unnecCount = summary.unnecessaryBlockingCount ?? summary.verifyDowngradedTotal;
  const unnecRate = summary.unnecessaryBlockingRate ?? null;
  if (unnecRate !== null && unnecRate >= 0.25 && unnecCount >= 3) {
    const pct = Math.round(unnecRate * 100);
    hints.push({
      level: 'warn',
      title: `Elevated unnecessary blocking rate (${pct}%)`,
      detail: `${unnecCount} proposed blocker${unnecCount === 1 ? '' : 's'} were downgraded to non-blocking notes (over-stated severity rather than false claims). Keep verify: blocking enabled and calibrate severity boundaries in .github/review-bot.yml.`,
      configSnippet: `verify: blocking\npath_instructions:\n  - path: "**"\n    instructions: |\n      Reserve blocking severity for concrete merge-stoppers (security, data loss, crashes); use non-blocking notes for defense-in-depth or low-impact edge cases.`,
    });
  }

  const totalP = summary.totalP1 + summary.totalP2 + summary.totalP3;
  if (summary.totalP3 >= 10 && totalP > 0 && summary.totalP3 / totalP >= 0.65 && (summary.resolutionRate === null || summary.resolutionRate < 0.45)) {
    const p3Pct = Math.round((summary.totalP3 / totalP) * 100);
    hints.push({
      level: 'info',
      title: `Low-priority P3 notes dominate review output (${p3Pct}%)`,
      detail: `${summary.totalP3} of ${totalP} findings are P3 notes while fix rate is ${summary.resolutionRate !== null ? Math.round(summary.resolutionRate * 100) + '%' : 'unmeasured'}. Tighten review noise by excluding generated or docs paths in .github/review-bot.yml.`,
      configSnippet: `path_filters:\n  - "!**/*.md"\n  - "!**/fixtures/**"`,
    });
  }

  const topNoisyCategory = categorySignal.find(c => c.total >= 8 && c.blockingShare !== null && c.blockingShare <= 0.15);
  if (topNoisyCategory) {
    hints.push({
      level: 'info',
      title: `Most "${topNoisyCategory.category}" findings are non-blocking (${topNoisyCategory.notes}/${topNoisyCategory.total})`,
      detail: `Only ${Math.round((topNoisyCategory.blockingShare || 0) * 100)}% of ${topNoisyCategory.category} comments are blocking. If reviewers ignore them, consider narrowing ${topNoisyCategory.category} guidance in .github/review-bot.yml.`,
    });
  }

  const prevented = summary.verifyDroppedTotal + summary.verifyDowngradedTotal;
  if (prevented >= 2) {
    const parts: string[] = [];
    if (summary.verifyDroppedTotal > 0) parts.push(`${summary.verifyDroppedTotal} false positive${summary.verifyDroppedTotal === 1 ? '' : 's'} dropped`);
    if (summary.verifyDowngradedTotal > 0) parts.push(`${summary.verifyDowngradedTotal} over-stated blocker${summary.verifyDowngradedTotal === 1 ? '' : 's'} downgraded`);
    const checkedText = summary.verifyCheckedTotal > 0 ? ` across ${summary.verifyCheckedTotal} verified candidates` : '';
    hints.push({
      level: 'good',
      title: `Verifier filtered ${prevented} noisy finding${prevented === 1 ? '' : 's'} before posting`,
      detail: `Independent verification recorded ${parts.join(' and ')}${checkedText}, keeping low-confidence comments off GitHub PRs.`,
    });
  }

  if (byPrSize && byPrSize.length) {
    let smallPrs = 0, smallBlockingPrs = 0, largePrs = 0, largeBlockingPrs = 0;
    for (const row of byPrSize) {
      if (row.bucket === 'XS' || row.bucket === 'S') {
        smallPrs += row.prs;
        smallBlockingPrs += Math.round(row.blockingPrRate * row.prs);
      } else if (row.bucket === 'L' || row.bucket === 'XL') {
        largePrs += row.prs;
        largeBlockingPrs += Math.round(row.blockingPrRate * row.prs);
      }
    }
    if (smallPrs >= 3 && largePrs >= 3) {
      const smallRate = smallBlockingPrs / smallPrs;
      const largeRate = largeBlockingPrs / largePrs;
      if (largeRate - smallRate >= 0.25) {
        hints.push({
          level: 'info',
          title: `Large PRs (>500 lines) hit blocking findings ${Math.round(largeRate * 100)}% of the time vs ${Math.round(smallRate * 100)}% for small PRs`,
          detail: `${largePrs} large PRs (L/XL) show substantially higher rework than ${smallPrs} small PRs (XS/S). Splitting changes under ~300 lines speeds up reviews and improves first-pass clean rate.`,
        });
      }
    }
  }

  if (opsHealth.available && opsHealth.rateLimitErrors >= 2) {
    hints.push({
      level: 'warn',
      title: `${opsHealth.rateLimitErrors} upstream 429 rate-limit errors in window`,
      detail: `Review tasks hit provider throttling ${opsHealth.rateLimitErrors} times. Consider lowering runner concurrency or configuring a fallback model/provider.`,
    });
  }

  if (!hints.length && summary.totalPrs >= 3 && summary.firstPassCleanRate >= 0.7 && (summary.falsePositiveRate === null || summary.falsePositiveRate < 0.1)) {
    hints.push({
      level: 'good',
      title: 'Review signal looks healthy',
      detail: `${Math.round(summary.firstPassCleanRate * 100)}% first-pass clean rate with low noise and zero merged-with-blocking PRs in this window.`,
    });
  }

  return hints.slice(0, 5);
}

export interface BuildReviewRoundMetricsArgs {
  pr: Pick<GitHubPullRequest, 'title' | 'user' | 'created_at'>;
  head: string;
  diff: string;
  produced: Pick<ModelReviewOutput, 'complexity' | 'review_minutes'>;
  comments: readonly (Pick<AnchoredComment, 'path' | 'body' | 'severity' | 'category'> | Pick<LooseComment, 'path' | 'body' | 'severity' | 'category'>)[];
  previous?: readonly PreviousStatusEntry[];
  verdict: ReviewVerdict;
  verifyDropped?: number;
  verifyDowngraded?: number;
  verifyChecked?: number;
  durationMs?: number;
  model?: string;
  reviewUrl?: string;
  reviewedAt?: number;
  usage?: Partial<UsageStats>;
  estCostUsd?: number | null;
  stages?: Partial<StageTimings>;
  aiAgent?: string;
}

export function buildReviewRoundMetrics(args: BuildReviewRoundMetricsArgs): ReviewRoundMetrics {
  const diffStats = analyzeUnifiedDiff(args.diff);
  const heuristic = estimateHeuristicComplexity(diffStats);
  const aiComplexity = normalizeComplexity(args.produced?.complexity);
  const aiMinutesRaw = args.produced?.review_minutes;
  const aiMinutes = typeof aiMinutesRaw === 'number' && Number.isFinite(aiMinutesRaw) && aiMinutesRaw >= 1
    ? clampInt(aiMinutesRaw, 1, 240)
    : null;

  let blockingCount = 0;
  let noteCount = 0;
  let p1Count = 0;
  let p2Count = 0;
  let p3Count = 0;
  const categories: Partial<Record<FindingCategory, number>> = {};
  const categoryBreakdown: Partial<Record<FindingCategory, CategorySeverityStats>> = {};
  const findingFiles: Record<string, FileFindingStats> = {};

  for (const c of args.comments) {
    const sev = c.severity === 'note' ? 'note' : 'blocking';
    if (sev === 'blocking') blockingCount++;
    else noteCount++;
    const prio = extractPriorityFromBody(c.body, sev);
    if (prio === 1) p1Count++;
    else if (prio === 2) p2Count++;
    else p3Count++;
    const cat = normalizeCategory(c.category);
    categories[cat] = (categories[cat] || 0) + 1;
    const cb = categoryBreakdown[cat] || { blocking: 0, notes: 0 };
    if (sev === 'blocking') cb.blocking++;
    else cb.notes++;
    categoryBreakdown[cat] = cb;
    if (c.path) recordFileFinding(findingFiles, c.path, sev, prio);
  }

  let prevFixed = 0;
  let prevStillPresent = 0;
  let prevWithdrawn = 0;
  for (const p of args.previous || []) {
    if (p.status === 'fixed') prevFixed++;
    else if (p.status === 'still_present') prevStillPresent++;
    else if (p.status === 'withdrawn') prevWithdrawn++;
  }

  const model = String(args.model || '').trim().slice(0, 120);
  const inputTokens = clampInt(Number(args.usage?.inputTokens) || 0, 0, 100_000_000);
  const outputTokens = clampInt(Number(args.usage?.outputTokens) || 0, 0, 100_000_000);
  const cacheReadTokens = clampInt(Number(args.usage?.cacheReadTokens) || 0, 0, inputTokens || 100_000_000);
  const reasoningTokens = clampInt(Number(args.usage?.reasoningTokens) || 0, 0, 100_000_000);
  const estCostUsd = args.estCostUsd !== undefined
    ? (typeof args.estCostUsd === 'number' && Number.isFinite(args.estCostUsd) && args.estCostUsd >= 0
      ? Number(Math.min(1000, args.estCostUsd).toFixed(6))
      : null)
    : estimateUsageCostUsd(model, { inputTokens, outputTokens, cacheReadTokens, reasoningTokens });
  const reviewMs = clampInt(Number(args.stages?.reviewMs) || 0, 0, 4 * 3600 * 1000);
  const verifyMs = clampInt(Number(args.stages?.verifyMs) || 0, 0, 4 * 3600 * 1000);
  const diagramMs = clampInt(Number(args.stages?.diagramMs) || 0, 0, 4 * 3600 * 1000);
  const aiAgent = String(args.aiAgent || '').trim().slice(0, 60);

  const verifyDropped = clampInt(args.verifyDropped || 0, 0, 1000);
  const verifyDowngraded = clampInt(args.verifyDowngraded || 0, 0, 1000);
  const rawVerifyChecked = clampInt(args.verifyChecked || 0, 0, 2000);
  const verifyChecked = rawVerifyChecked > 0
    ? Math.max(rawVerifyChecked, verifyDropped + verifyDowngraded)
    : 0;

  const parsedPrCreatedAt = args.pr?.created_at ? Date.parse(args.pr.created_at) : NaN;
  const prCreatedAt = Number.isFinite(parsedPrCreatedAt) && parsedPrCreatedAt >= 946_684_800_000
    ? Math.round(parsedPrCreatedAt)
    : undefined;

  return {
    prTitle: String(args.pr?.title || '').trim().slice(0, 300),
    prAuthor: String(args.pr?.user?.login || '').trim().toLowerCase().slice(0, 100),
    ...(prCreatedAt !== undefined ? { prCreatedAt } : {}),
    headSha: String(args.head || '').trim().slice(0, 64),
    verdict: args.verdict,
    complexity: aiComplexity ?? heuristic.complexity,
    complexitySource: aiComplexity ? 'ai' : 'heuristic',
    reviewMinutes: aiMinutes ?? heuristic.reviewMinutes,
    filesChanged: diffStats.filesChanged,
    additions: diffStats.additions,
    deletions: diffStats.deletions,
    directoriesTouched: diffStats.directoriesTouched,
    blockingCount,
    noteCount,
    p1Count,
    p2Count,
    p3Count,
    categories,
    categoryBreakdown,
    prevFixed,
    prevStillPresent,
    prevWithdrawn,
    verifyDropped,
    verifyDowngraded,
    verifyChecked,
    durationMs: clampInt(args.durationMs || 0, 0, 4 * 3600 * 1000),
    model,
    ...(args.reviewUrl ? { reviewUrl: String(args.reviewUrl).slice(0, 300) } : {}),
    ...(args.reviewedAt !== undefined ? { reviewedAt: Math.round(args.reviewedAt) } : {}),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    reasoningTokens,
    estCostUsd,
    reviewMs,
    verifyMs,
    diagramMs,
    findingFiles,
    ...(aiAgent ? { aiAgent } : {}),
  };
}

/** Validates and clamps an untrusted metrics payload coming from a runner over WS/HTTP. */
export function sanitizeReviewRoundMetrics(raw: unknown): ReviewRoundMetrics | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const headSha = String(r.headSha ?? '').trim().slice(0, 64);
  if (!headSha) return null;

  const filesChanged = clampInt(Number(r.filesChanged) || 0, 0, 100_000);
  const additions = clampInt(Number(r.additions) || 0, 0, 10_000_000);
  const deletions = clampInt(Number(r.deletions) || 0, 0, 10_000_000);
  const directoriesTouched = clampInt(Number(r.directoriesTouched) || 0, 0, 10_000);
  const heuristic = estimateHeuristicComplexity({ filesChanged, additions, deletions, directoriesTouched });
  const parsedComplexity = normalizeComplexity(r.complexity);
  const complexitySource: ComplexitySource = r.complexitySource === 'ai' && parsedComplexity ? 'ai' : 'heuristic';
  const complexity: ComplexityLevel = parsedComplexity ?? heuristic.complexity;
  const reviewMinutes = Number.isFinite(Number(r.reviewMinutes)) && Number(r.reviewMinutes) >= 1
    ? clampInt(Number(r.reviewMinutes), 1, 240)
    : heuristic.reviewMinutes;

  const categories: Partial<Record<FindingCategory, number>> = {};
  if (r.categories && typeof r.categories === 'object' && !Array.isArray(r.categories)) {
    for (const [k, v] of Object.entries(r.categories as Record<string, unknown>)) {
      const cat = normalizeCategory(k);
      const count = clampInt(Number(v) || 0, 0, 1000);
      if (count > 0) categories[cat] = (categories[cat] || 0) + count;
    }
  }

  const reviewedAt = typeof r.reviewedAt === 'number' && Number.isFinite(r.reviewedAt) && r.reviewedAt > 0
    ? Math.round(r.reviewedAt)
    : undefined;

  const rawPrCreatedAt = typeof r.prCreatedAt === 'number' ? r.prCreatedAt : NaN;
  const prCreatedAt = Number.isFinite(rawPrCreatedAt)
    && rawPrCreatedAt >= 946_684_800_000
    && rawPrCreatedAt <= Date.now() + 86_400_000
    ? Math.round(rawPrCreatedAt)
    : undefined;

  const rawUrl = typeof r.reviewUrl === 'string' ? r.reviewUrl.trim() : '';
  const safeReviewUrl = /^https:\/\//i.test(rawUrl) ? rawUrl.slice(0, 300) : '';
  const model = String(r.model ?? '').trim().slice(0, 120);
  const inputTokens = clampInt(Number(r.inputTokens) || 0, 0, 100_000_000);
  const outputTokens = clampInt(Number(r.outputTokens) || 0, 0, 100_000_000);
  const cacheReadTokens = clampInt(Number(r.cacheReadTokens) || 0, 0, inputTokens || 100_000_000);
  const reasoningTokens = clampInt(Number(r.reasoningTokens) || 0, 0, 100_000_000);
  const rawCost = r.estCostUsd;
  const estCostUsd = typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0
    ? Number(Math.min(1000, rawCost).toFixed(6))
    : estimateUsageCostUsd(model, { inputTokens, outputTokens, cacheReadTokens, reasoningTokens });
  const reviewMs = clampInt(Number(r.reviewMs) || 0, 0, 4 * 3600 * 1000);
  const verifyMs = clampInt(Number(r.verifyMs) || 0, 0, 4 * 3600 * 1000);
  const diagramMs = clampInt(Number(r.diagramMs) || 0, 0, 4 * 3600 * 1000);
  const findingFiles = sanitizeFindingFiles(r.findingFiles);
  const categoryBreakdown = sanitizeCategoryBreakdown(r.categoryBreakdown);
  const aiAgent = String(r.aiAgent ?? '').trim().slice(0, 60);
  const verifyDropped = clampInt(Number(r.verifyDropped) || 0, 0, 1000);
  const verifyDowngraded = clampInt(Number(r.verifyDowngraded) || 0, 0, 1000);
  const rawVerifyChecked = clampInt(Number(r.verifyChecked) || 0, 0, 2000);
  const verifyChecked = rawVerifyChecked > 0
    ? Math.max(rawVerifyChecked, verifyDropped + verifyDowngraded)
    : 0;

  return {
    prTitle: String(r.prTitle ?? '').trim().slice(0, 300),
    prAuthor: String(r.prAuthor ?? '').trim().toLowerCase().slice(0, 100),
    ...(prCreatedAt !== undefined ? { prCreatedAt } : {}),
    headSha,
    verdict: normalizeVerdict(r.verdict),
    complexity,
    complexitySource,
    reviewMinutes,
    filesChanged,
    additions,
    deletions,
    directoriesTouched,
    blockingCount: clampInt(Number(r.blockingCount) || 0, 0, 1000),
    noteCount: clampInt(Number(r.noteCount) || 0, 0, 1000),
    p1Count: clampInt(Number(r.p1Count) || 0, 0, 1000),
    p2Count: clampInt(Number(r.p2Count) || 0, 0, 1000),
    p3Count: clampInt(Number(r.p3Count) || 0, 0, 1000),
    categories,
    categoryBreakdown,
    prevFixed: clampInt(Number(r.prevFixed) || 0, 0, 1000),
    prevStillPresent: clampInt(Number(r.prevStillPresent) || 0, 0, 1000),
    prevWithdrawn: clampInt(Number(r.prevWithdrawn) || 0, 0, 1000),
    verifyDropped,
    verifyDowngraded,
    verifyChecked,
    durationMs: clampInt(Number(r.durationMs) || 0, 0, 4 * 3600 * 1000),
    model,
    ...(safeReviewUrl ? { reviewUrl: safeReviewUrl } : {}),
    ...(reviewedAt !== undefined ? { reviewedAt } : {}),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    reasoningTokens,
    estCostUsd,
    reviewMs,
    verifyMs,
    diagramMs,
    findingFiles,
    ...(aiAgent ? { aiAgent } : {}),
  };
}

const COMPLEXITY_PENALTY_FACTOR: Record<ComplexityLevel, number> = {
  1: 1.15,
  2: 1.0,
  3: 0.85,
  4: 0.72,
  5: 0.6,
};

/**
 * Transparent, deterministic PR quality evaluation (0-100 -> A/B/C/D) with human-readable reasons.
 * Normalizes finding penalties by PR complexity and excludes withdrawn false positives.
 */
export function computePrQuality(input: PrQualityInput): PrQualityEvaluation {
  const rounds = Math.max(1, Math.round(input.rounds || 1));
  const c = normalizeComplexity(input.maxComplexity) ?? 2;
  const factor = COMPLEXITY_PENALTY_FACTOR[c];
  const reasons: string[] = [];

  // Deduct withdrawn false positives starting from blocking/P1, then P2, then P3 so false positives never penalize authors.
  let credit = Math.max(0, Math.round(input.withdrawnCount || 0));
  const rawBlocking = Math.max(0, Math.round(input.totalBlocking || 0));
  const effectiveBlocking = Math.max(0, rawBlocking - credit);
  const usedOnBlocking = rawBlocking - effectiveBlocking;
  credit -= usedOnBlocking;

  // Non-blocking findings (notes) split across P2 / P3; avoid double-counting P1 already counted in blocking.
  const rawP2 = Math.max(0, Math.round(input.totalP2 || 0));
  const rawP3 = Math.max(0, Math.round(input.totalP3 || 0));
  const rawP1 = Math.max(0, Math.round(input.totalP1 || 0));
  // If P2 findings were marked blocking, subtract the excess blocking above P1 from P2 so each finding is weighed once.
  const nonBlockingP2 = Math.max(0, rawP2 - Math.max(0, rawBlocking - rawP1));
  const effP2 = Math.max(0, nonBlockingP2 - credit);
  credit -= (nonBlockingP2 - effP2);
  const effP3 = Math.max(0, rawP3 - credit);

  let score = 100;
  const findingPenalty = Math.min(65, Math.round((effectiveBlocking * 14 + effP2 * 5 + effP3 * 2) * factor));
  score -= findingPenalty;

  const firstVerdict = normalizeVerdict(input.firstVerdict);
  const latestVerdict = normalizeVerdict(input.latestVerdict);
  const prState = normalizePrState(input.prState);

  if (rounds === 1 && firstVerdict === 'clean' && effectiveBlocking === 0) {
    reasons.push('Clean on first review');
  } else {
    if (effectiveBlocking > 0) {
      reasons.push(`${effectiveBlocking} blocking finding${effectiveBlocking === 1 ? '' : 's'}`);
    } else if (rawBlocking > 0 && input.withdrawnCount > 0) {
      reasons.push('Initial blocking finding(s) withdrawn as false positive');
    }
    if (effP2 + effP3 > 0) {
      reasons.push(`${effP2 + effP3} non-blocking note${effP2 + effP3 === 1 ? '' : 's'}`);
    }
  }

  if (rounds > 1) {
    const roundPenalty = Math.min(20, Math.round((rounds - 1) * 5 * factor));
    score -= roundPenalty;
    reasons.push(`${rounds} review rounds`);
  }

  if (latestVerdict === 'blocking') {
    score -= 15;
    if (prState === 'merged') {
      score -= 10;
      reasons.push('Merged with unresolved blocking finding(s)');
    } else {
      reasons.push('Latest round still has blocking finding(s)');
    }
  }

  if (c >= 4 && findingPenalty > 0) {
    reasons.push(`Complexity ${c}/5 (${COMPLEXITY_LABELS[c]}) normalized`);
  }

  score = clampInt(score, 0, 100);
  const grade: QualityGrade = score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 50 ? 'C' : 'D';
  return { grade, score, reasons };
}

export interface ParsedHistoricalReview {
  headSha: string;
  verdict: ReviewVerdict;
  blockingCount: number;
  noteCount: number;
  p1Count: number;
  p2Count: number;
  p3Count: number;
  prevFixed: number;
  prevStillPresent: number;
  prevWithdrawn: number;
  model: string;
  findingFiles: Record<string, FileFindingStats>;
}

/**
 * Extracts structured metrics from an existing bot review posted on GitHub (for 30d history backfill).
 * Recognizes the hidden `<!-- pr-review-bot:v1 ... head=<sha> -->` marker, `<sub>` footer,
 * `**Previous findings**` status bullets, and `[P1|P2|P3]` inline/body findings.
 */
export function parseBotReviewBodyMetrics(args: {
  body: string;
  state?: string | null;
  commitOid?: string | null;
  inlineComments?: ReadonlyArray<{ body?: string | null; path?: string | null }>;
}): ParsedHistoricalReview {
  const body = String(args.body || '');
  const markerHead = body.match(/<!--\s*pr-review-bot:v1\b[^>]*\bhead=([a-f0-9]{7,64})\b/i)?.[1] || '';
  const headSha = markerHead || String(args.commitOid || '').trim();

  // Footer looks like: <sub>Reviewed abc1234 · self-hosted · claude-opus-5-5. Comment ...</sub>
  let model = '';
  const sub = body.match(/<sub>Reviewed\s+[^<]+<\/sub>/i)?.[0] || '';
  if (sub) {
    const beforeComment = sub.replace(/^<sub>/i, '').replace(/<\/sub>$/i, '').split(/\.\s+Comment\b/i)[0] || '';
    const parts = beforeComment.split('·').map(s => s.trim()).filter(Boolean);
    if (parts.length >= 2) model = parts[parts.length - 1]!.slice(0, 120);
  }

  // Previous findings section bullets: `- ✅ fixed · #1 ...`, `- ⚠️ still present · #2 ...`, `- ↩️ withdrawn · #3 ...`
  let prevFixed = 0;
  let prevStillPresent = 0;
  let prevWithdrawn = 0;
  const prevSectionMatch = body.match(/\*\*Previous findings\*\*[\s\S]*?(?=\n\*\*|\n<sub>|\n<!--|$)/i);
  if (prevSectionMatch) {
    for (const line of prevSectionMatch[0].split('\n')) {
      if (/^\s*-\s*✅\s*fixed\b/i.test(line)) prevFixed++;
      else if (/^\s*-\s*⚠️?\s*still\s+present\b/i.test(line)) prevStillPresent++;
      else if (/^\s*-\s*(?:↩️?|🚫)\s*withdrawn\b/i.test(line)) prevWithdrawn++;
    }
  }

  let p1Count = 0;
  let p2Count = 0;
  let p3Count = 0;
  let blockingCount = 0;
  let noteCount = 0;
  const findingFiles: Record<string, FileFindingStats> = {};

  const comments = args.inlineComments || [];
  for (const c of comments) {
    const text = String(c?.body || '');
    const m = text.match(/\[P([0-3])\]/i);
    if (m) {
      const n = Number(m[1]);
      if (n <= 1) { p1Count++; blockingCount++; recordFileFinding(findingFiles, c?.path, 'blocking', 1); }
      else if (n === 2) { p2Count++; noteCount++; recordFileFinding(findingFiles, c?.path, 'note', 2); }
      else { p3Count++; noteCount++; recordFileFinding(findingFiles, c?.path, 'note', 3); }
    } else if (text.trim()) {
      p3Count++;
      noteCount++;
      recordFileFinding(findingFiles, c?.path, 'note', 3);
    }
  }

  // Also count off-diff/loose findings listed directly in the review body (excluding Previous findings & details blocks).
  // `reviewBody` renders them as `- `path:line` **[P1] title** ...` (optional backticked location before priority tag).
  const bodyWithoutPrev = body
    .replace(/\*\*Previous findings\*\*[\s\S]*?(?=\n\*\*|\n<sub>|\n<!--|$)/i, '')
    .replace(/<details>[\s\S]*?<\/details>/gi, '');
  for (const line of bodyWithoutPrev.split('\n')) {
    if (/^\s*(?:[-*]\s+(?:`[^`]*`\s+)?)?\*\*\[P([0-3])\]/i.test(line)) {
      const m = line.match(/\[P([0-3])\]/i);
      const n = Number(m?.[1] ?? 3);
      const locMatch = line.match(/^\s*[-*]\s+`([^`:]+)(?::\d+)?`/);
      const locPath = locMatch?.[1] || '';
      if (n <= 1) { p1Count++; blockingCount++; recordFileFinding(findingFiles, locPath, 'blocking', 1); }
      else if (n === 2) { p2Count++; noteCount++; recordFileFinding(findingFiles, locPath, 'note', 2); }
      else { p3Count++; noteCount++; recordFileFinding(findingFiles, locPath, 'note', 3); }
    }
  }

  const ghState = String(args.state || '').toUpperCase();
  let verdict: ReviewVerdict;
  if (ghState === 'CHANGES_REQUESTED' || blockingCount > 0 || prevStillPresent > 0) {
    verdict = 'blocking';
    if (ghState === 'CHANGES_REQUESTED' && blockingCount === 0 && noteCount > 0) {
      // GitHub state says blocking even if inline tags were P2; move count so blockingCount reflects at least 1.
      blockingCount = 1;
      noteCount = Math.max(0, noteCount - 1);
    }
  } else if (noteCount > 0) {
    verdict = 'notes';
  } else if (/^No issues found for\b/i.test(body.trim())) {
    verdict = 'clean';
  } else {
    verdict = 'clean';
  }

  return {
    headSha,
    verdict,
    blockingCount,
    noteCount,
    p1Count,
    p2Count,
    p3Count,
    prevFixed,
    prevStillPresent,
    prevWithdrawn,
    model,
    findingFiles,
  };
}

/** RFC 4180 CSV cell formatter with spreadsheet formula-injection neutralization. */
export function formatCsvCell(value: unknown): string {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function serializeAnalyticsCsv(prs: readonly AnalyticsPrItem[]): string {
  const headers = [
    'repo',
    'pr',
    'title',
    'author',
    'ai_agent',
    'state',
    'rounds',
    'first_verdict',
    'latest_verdict',
    'complexity',
    'complexity_source',
    'est_review_minutes',
    'files_changed',
    'additions',
    'deletions',
    'blocking_count',
    'note_count',
    'p1_count',
    'p2_count',
    'p3_count',
    'fixed_count',
    'still_present_count',
    'withdrawn_count',
    'verify_dropped',
    'verify_downgraded',
    'verify_checked',
    'merged_with_blocking',
    'input_tokens',
    'output_tokens',
    'cache_read_tokens',
    'est_cost_usd',
    'avg_duration_ms',
    'avg_review_ms',
    'avg_verify_ms',
    'avg_diagram_ms',
    'quality_grade',
    'quality_score',
    'quality_reasons',
    'pr_created_at',
    'size_bucket',
    'ttfr_min',
    'fix_hours',
    'cycle_hours',
    'first_reviewed_at',
    'last_reviewed_at',
    'merged_at',
    'review_url',
  ];
  const rows = [headers.join(',')];
  for (const p of prs) {
    rows.push([
      p.repo,
      p.pr,
      p.title,
      p.author,
      p.aiAgent || 'Human',
      p.prState,
      p.rounds,
      p.firstVerdict,
      p.latestVerdict,
      p.maxComplexity,
      p.complexitySource,
      p.estReviewMinutes,
      p.filesChanged,
      p.additions,
      p.deletions,
      p.totalBlocking,
      p.totalNotes,
      p.p1Count,
      p.p2Count,
      p.p3Count,
      p.fixedCount,
      p.stillPresentCount,
      p.withdrawnCount,
      p.verifyDropped,
      p.verifyDowngraded,
      p.verifyChecked,
      p.mergedWithBlocking ? 'true' : 'false',
      p.totalInputTokens,
      p.totalOutputTokens,
      p.totalCacheReadTokens,
      p.estCostUsd ?? '',
      p.avgDurationMs,
      p.avgReviewMs,
      p.avgVerifyMs,
      p.avgDiagramMs,
      p.qualityGrade,
      p.qualityScore,
      p.qualityReasons.join('; '),
      p.prCreatedAt ? new Date(p.prCreatedAt).toISOString() : '',
      p.sizeBucket,
      p.ttfrMinutes ?? '',
      p.fixHours ?? '',
      p.cycleHours ?? '',
      p.firstReviewedAt ? new Date(p.firstReviewedAt).toISOString() : '',
      p.lastReviewedAt ? new Date(p.lastReviewedAt).toISOString() : '',
      p.mergedAt ? new Date(p.mergedAt).toISOString() : '',
      p.reviewUrl,
    ].map(formatCsvCell).join(','));
  }
  return rows.join('\r\n') + '\r\n';
}

export function extractModelCommentCategories(comments: readonly ModelComment[] | undefined): Partial<Record<FindingCategory, number>> {
  const out: Partial<Record<FindingCategory, number>> = {};
  for (const c of comments || []) {
    const cat = normalizeCategory(c?.category);
    out[cat] = (out[cat] || 0) + 1;
  }
  return out;
}

const CATEGORY_GUIDANCE: Record<FindingCategory, { short: string; checklist: string }> = {
  security: {
    short: 'Validate auth/authorization boundaries, input sanitization, CSRF/origin checks, and secret handling.',
    checklist: 'Verify authn/authz checks, untrusted input validation, CSRF/origin guards, and ensure secrets are never logged or leaked.',
  },
  concurrency: {
    short: 'Check race conditions, shared mutable state, lock/transaction boundaries, and idempotency on retries.',
    checklist: 'Audit shared state mutations, async ordering, retry idempotency, and race conditions across concurrent requests.',
  },
  bug: {
    short: 'Verify edge cases, null/undefined handling, boundary checks, and error propagation.',
    checklist: 'Check boundary conditions, null/empty inputs, error paths, and invariants on every modified branch.',
  },
  logic: {
    short: 'Cross-check conditional invariants, off-by-one boundaries, and cohort/filter consistency.',
    checklist: 'Validate branching invariants, edge-case state transitions, and aggregation/filter consistency before merging.',
  },
  performance: {
    short: 'Check for N+1 queries, unbounded loops/allocations, and hot-path latency regressions.',
    checklist: 'Avoid N+1 queries, unbounded scans, and avoidable allocations on hot paths.',
  },
  testing: {
    short: 'Ensure modified behavior and edge cases have focused regression tests.',
    checklist: 'Add focused regression tests covering new branches, error paths, and edge cases introduced by the PR.',
  },
  maintainability: {
    short: 'Keep interfaces cohesive, avoid duplicated invariants, and ensure types stay aligned.',
    checklist: 'Keep shared types/contracts in sync and avoid duplicating non-trivial business invariants.',
  },
  other: {
    short: 'Focus on concrete regressions, contract mismatches, and silent failure modes.',
    checklist: 'Check for silent failure modes, contract mismatches, and undocumented behavioral regressions.',
  },
};

function sanitizeRuleText(raw: string): string {
  return String(raw || '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function sanitizeGlobPath(raw: string): string {
  return String(raw || '').replace(/[\x00-\x1f\x7f]/g, '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
}

/**
 * Deterministically synthesizes a valid `.github/review-bot.yml` snippet and an `AGENTS.md`
 * review checklist from recurring hotspots, finding categories, verifier/FP rates, and PR sizing.
 */
export function buildRuleSuggestions(args: {
  days?: number;
  repo?: string;
  summary: AnalyticsSummary;
  hotspots: readonly AnalyticsHotspotRow[];
  categorySignal: readonly AnalyticsCategorySignalRow[];
  byPrSize?: readonly AnalyticsPrSizeBucketRow[];
}): AnalyticsRuleSuggestions {
  const { summary, hotspots, categorySignal, byPrSize } = args;
  const scopeLabel = sanitizeRuleText(args.repo || '') || 'all repositories';
  const windowLabel = args.days && args.days > 0 ? `last ${Math.round(args.days)}d` : 'all time';

  const rules: AnalyticsGeneratedRuleItem[] = [];
  const pathInstructions: Array<{ path: string; lines: string[] }> = [];

  // 1. Identify top recurring categories (prefer blocking-heavy categories, fallback to high-volume).
  const topCategories = [...categorySignal]
    .filter(c => c.category !== 'other' && (c.blocking >= 2 || c.total >= 3))
    .sort((a, b) => (b.blocking - a.blocking) || (b.total - a.total) || a.category.localeCompare(b.category))
    .slice(0, 3);

  // 2. Group recurring hotspots by (repo, parent directory) so files from different repositories never mix.
  const dirGroups = new Map<string, {
    repo: string;
    dir: string;
    files: string[];
    blocking: number;
    findings: number;
    prs: number;
  }>();
  for (const h of hotspots) {
    const cleanPath = sanitizeGlobPath(h.path);
    if (!cleanPath) continue;
    const repoName = sanitizeRuleText(h.repo || '');
    const slash = cleanPath.lastIndexOf('/');
    const dir = slash > 0 ? cleanPath.slice(0, slash) : '';
    const key = `${repoName}\0${dir || cleanPath}`;
    let g = dirGroups.get(key);
    if (!g) {
      g = { repo: repoName, dir, files: [], blocking: 0, findings: 0, prs: 0 };
      dirGroups.set(key, g);
    }
    if (!g.files.includes(cleanPath)) g.files.push(cleanPath);
    g.blocking += h.blocking;
    g.findings += h.findings;
    g.prs = Math.max(g.prs, h.prs);
  }

  const rankedHotspots = [...dirGroups.values()]
    .filter(g => g.blocking >= 2 || g.findings >= 3)
    .sort((a, b) => (b.blocking - a.blocking) || (b.findings - a.findings) || (b.prs - a.prs) || a.repo.localeCompare(b.repo) || (a.files[0] || '').localeCompare(b.files[0] || ''))
    .slice(0, 3);

  const primaryCatAdvice = topCategories.slice(0, 2).map(c => CATEGORY_GUIDANCE[c.category].short);
  const pathInstructionByGlob = new Map<string, { path: string; lines: string[] }>();

  for (const g of rankedHotspots) {
    const glob = g.files.length >= 2 && g.dir ? `${g.dir}/**` : g.files[0]!;
    const repoPrefix = !args.repo && g.repo ? `${g.repo} · ` : '';
    const hotspotLine = `${repoPrefix}High-churn hotspot (${g.blocking} blocking / ${g.findings} total findings). Review changes carefully for regressions and missing edge-case tests.`;
    const existing = pathInstructionByGlob.get(glob);
    if (existing) {
      existing.lines.push(hotspotLine);
    } else {
      const lines: string[] = [hotspotLine];
      for (const tip of primaryCatAdvice) lines.push(tip);
      const entry = { path: glob, lines };
      pathInstructionByGlob.set(glob, entry);
      pathInstructions.push(entry);
    }
    rules.push({
      kind: 'hotspot',
      path: glob,
      summary: `Targeted guardrails for ${glob}`,
      evidence: `${repoPrefix}${g.blocking} blocking, ${g.findings} total findings`,
    });
  }

  // 3. Global category guardrails when recurring categories exist.
  if (topCategories.length > 0) {
    const catNames = topCategories.map(c => c.category).join(', ');
    const catLines = topCategories.map(c => `[${c.category}] ${CATEGORY_GUIDANCE[c.category].short}`);
    if (summary.falsePositiveRate !== null && summary.falsePositiveRate >= 0.18 && summary.withdrawnCount >= 2) {
      catLines.push('Only flag high-confidence bugs and regressions; skip stylistic nits.');
    }
    pathInstructions.push({ path: '**', lines: catLines });
    const totalCatBlocking = topCategories.reduce((s, c) => s + c.blocking, 0);
    const totalCatFindings = topCategories.reduce((s, c) => s + c.total, 0);
    rules.push({
      kind: 'category',
      path: '**',
      summary: `Recurring categories: ${catNames}`,
      evidence: `${totalCatBlocking} blocking / ${totalCatFindings} findings across top categories`,
    });
  }

  // 4. Verifier mode & severity calibration recommendation.
  let verifyMode: 'all' | null = null;
  const unnecCount = summary.unnecessaryBlockingCount ?? summary.verifyDowngradedTotal;
  const unnecRate = summary.unnecessaryBlockingRate ?? null;
  if (summary.falsePositiveRate !== null && summary.falsePositiveRate >= 0.18 && summary.withdrawnCount >= 2) {
    verifyMode = 'all';
    rules.push({
      kind: 'verify',
      path: 'verify: all',
      summary: 'Enable independent verifier across all findings',
      evidence: `${Math.round(summary.falsePositiveRate * 100)}% withdrawal rate (${summary.withdrawnCount} withdrawn)`,
    });
  } else if (unnecRate !== null && unnecRate >= 0.25 && unnecCount >= 2) {
    verifyMode = 'all';
    rules.push({
      kind: 'verify',
      path: 'severity',
      summary: 'Reserve blocking severity for concrete merge-stoppers',
      evidence: `${Math.round(unnecRate * 100)}% unnecessary blocking (${unnecCount} downgraded to notes)`,
    });
  } else if (summary.verifyDroppedTotal + summary.verifyDowngradedTotal >= 2) {
    verifyMode = 'all';
    const filtered = summary.verifyDroppedTotal + summary.verifyDowngradedTotal;
    rules.push({
      kind: 'verify',
      path: 'verify: all',
      summary: 'Keep full verifier enabled to suppress noise',
      evidence: `${filtered} noisy finding${filtered === 1 ? '' : 's'} filtered before posting`,
    });
  }

  // 5. Noise / low-priority P3 path_filters suggestion.
  let suggestPathFilters = false;
  const totalP = summary.totalP1 + summary.totalP2 + summary.totalP3;
  if (summary.totalP3 >= 10 && totalP > 0 && summary.totalP3 / totalP >= 0.65 && (summary.resolutionRate === null || summary.resolutionRate < 0.45)) {
    suggestPathFilters = true;
    rules.push({
      kind: 'noise',
      path: 'path_filters',
      summary: 'Exclude low-signal docs & fixtures from review diff',
      evidence: `${Math.round((summary.totalP3 / totalP) * 100)}% P3 notes (${summary.totalP3}/${totalP})`,
    });
  }

  // 6. PR size guardrail for AGENTS.md.
  let sizeAdvice: { headline: string; evidence: string } | null = null;
  if (byPrSize && byPrSize.length) {
    let smallPrs = 0;
    let smallBlocking = 0;
    let largePrs = 0;
    let largeBlocking = 0;
    for (const row of byPrSize) {
      if (row.bucket === 'XS' || row.bucket === 'S') {
        smallPrs += row.prs;
        smallBlocking += Math.round(row.blockingPrRate * row.prs);
      } else if (row.bucket === 'L' || row.bucket === 'XL') {
        largePrs += row.prs;
        largeBlocking += Math.round(row.blockingPrRate * row.prs);
      }
    }
    if (largePrs >= 2) {
      const largeRate = largeBlocking / largePrs;
      const smallRate = smallPrs >= 2 ? smallBlocking / smallPrs : null;
      if ((smallRate !== null && largeRate - smallRate >= 0.2) || (smallRate === null && largeRate >= 0.5)) {
        const cmp = smallRate !== null
          ? ` (${Math.round(largeRate * 100)}% blocking vs ${Math.round(smallRate * 100)}% for XS/S)`
          : ` (${Math.round(largeRate * 100)}% blocking across ${largePrs} L/XL PRs)`;
        sizeAdvice = {
          headline: `Keep PRs under 500 changed lines where practical${cmp}.`,
          evidence: `${largePrs} L/XL PRs at ${Math.round(largeRate * 100)}% blocking rate`,
        };
        rules.push({
          kind: 'size',
          path: 'PR size',
          summary: 'Split large (>500 line) PRs to curb rework',
          evidence: sizeAdvice.evidence,
        });
      }
    }
  }

  const hasSignal = rules.length > 0;

  // Build guaranteed-valid .github/review-bot.yml
  const yamlLines: string[] = [
    `# Suggested .github/review-bot.yml (${scopeLabel}, ${windowLabel})`,
  ];
  if (!hasSignal || (!verifyMode && !suggestPathFilters && pathInstructions.length === 0)) {
    yamlLines.push(
      hasSignal
        ? '# Current signals are PR-hygiene only (see AGENTS.md tab); baseline config:'
        : '# Not enough recurring findings yet — starter baseline:',
      'verify: all',
      'path_instructions:',
      '  - path: "**"',
      '    instructions: |',
      '      Focus on high-confidence correctness, security, and regression risks; skip style nits.',
    );
  } else {
    if (verifyMode) {
      yamlLines.push(`verify: ${verifyMode}`);
    }
    if (suggestPathFilters) {
      yamlLines.push(
        'path_filters:',
        '  - "!**/*.md"',
        '  - "!**/fixtures/**"',
        '  - "!**/__snapshots__/**"',
      );
    }
    if (pathInstructions.length > 0) {
      yamlLines.push('path_instructions:');
      for (const entry of pathInstructions) {
        yamlLines.push(`  - path: ${JSON.stringify(entry.path)}`);
        yamlLines.push('    instructions: |');
        for (const line of entry.lines) {
          yamlLines.push(`      - ${sanitizeRuleText(line)}`);
        }
      }
    }
  }

  // Build ready-to-paste AGENTS.md / team review checklist
  const mdLines: string[] = [
    `## Code Review Checklist (${scopeLabel}, ${windowLabel})`,
    '',
  ];
  if (!hasSignal) {
    mdLines.push(
      '- Verify edge cases, error paths, and regression tests for every modified module.',
      '- Keep pull requests focused and small so review turnaround stays fast.',
    );
  } else {
    if (rankedHotspots.length > 0) {
      mdLines.push('### High-Risk Hotspots');
      for (const g of rankedHotspots) {
        const glob = g.files.length >= 2 && g.dir ? `${g.dir}/**` : g.files[0]!;
        const repoPrefix = !args.repo && g.repo ? `${g.repo} · ` : '';
        mdLines.push(`- ${repoPrefix}\`${glob}\` (${g.blocking} blocking / ${g.findings} total findings): add targeted regression tests and double-check invariants before opening a PR.`);
      }
      mdLines.push('');
    }
    if (topCategories.length > 0) {
      mdLines.push('### Recurring Defect Checks');
      for (const c of topCategories) {
        mdLines.push(`- **${c.category}** (${c.blocking} blocking / ${c.total} total): ${CATEGORY_GUIDANCE[c.category].checklist}`);
      }
      mdLines.push('');
    }
    if (sizeAdvice || summary.mergedWithBlockingCount > 0) {
      mdLines.push('### PR Hygiene');
      if (sizeAdvice) mdLines.push(`- ${sizeAdvice.headline}`);
      if (summary.mergedWithBlockingCount > 0) {
        mdLines.push(`- Resolve all blocking review findings before merging (${summary.mergedWithBlockingCount} PR${summary.mergedWithBlockingCount === 1 ? '' : 's'} merged with unresolved blockers in this window).`);
      }
      mdLines.push('');
    }
    if (mdLines.length <= 2) {
      mdLines.push('### Review Signal Hygiene');
      if (verifyMode) mdLines.push('- Keep independent review verification enabled (`verify: all`) to suppress low-confidence findings.');
      if (suggestPathFilters) mdLines.push('- Exclude generated files, fixtures, and snapshots via `path_filters` to keep reviews focused on production logic.');
      mdLines.push('');
    }
  }

  return {
    reviewBotYaml: yamlLines.join('\n') + '\n',
    agentsMarkdown: mdLines.join('\n').trimEnd() + '\n',
    rules,
    hasSignal,
  };
}

function formatDigestDurationHours(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) return '—';
  if (hours < 1) return `${Math.round(hours * 60)}m`;
  if (hours < 48) return `${hours.toFixed(1)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

function formatDigestMinutes(mins: number | null): string {
  if (mins === null || !Number.isFinite(mins)) return '—';
  if (mins < 60) return `${Math.round(mins)}m`;
  if (mins < 48 * 60) return `${(mins / 60).toFixed(1)}h`;
  return `${(mins / (24 * 60)).toFixed(1)}d`;
}

/**
 * Formats a concise, webhook-friendly weekly PR review digest suitable for Slack, Discord,
 * Feishu, or generic `{"text": ...}` receivers via `NOTIFY_WEBHOOK`.
 */
export function buildWeeklyDigest(
  analytics: AnalyticsResponse,
  opts: { botName?: string; dashboardUrl?: string } = {},
): AnalyticsDigestReport {
  const bot = sanitizeRuleText(opts.botName || 'litecr') || 'litecr';
  const days = analytics.days;
  const repo = sanitizeRuleText(analytics.repo || '');
  const windowText = days > 0 ? `last ${days}d` : 'all time';
  const scopeText = repo ? ` · ${repo}` : '';
  const headline = `[${bot}] Weekly PR Review Digest (${windowText}${scopeText})`;
  const s = analytics.summary;

  if (s.totalPrs === 0) {
    const lines = [
      headline,
      `No pull requests were reviewed in ${windowText}${repo ? ` for ${repo}` : ''}.`,
    ];
    if (opts.dashboardUrl) lines.push(`Dashboard: ${opts.dashboardUrl}`);
    return {
      days,
      repo,
      generatedAt: analytics.generatedAt,
      prsReviewed: 0,
      headline,
      text: lines.join('\n'),
    };
  }

  const lines: string[] = [headline];

  // Line 1: Throughput & quality
  const cleanPct = Math.round(s.firstPassCleanRate * 100);
  const fixPart = s.resolutionRate !== null ? ` · Fix rate ${Math.round(s.resolutionRate * 100)}%` : '';
  lines.push(
    `• PRs: ${s.totalPrs} reviewed (${s.mergedPrs} merged, ${s.totalRounds} rounds) · First-pass clean ${cleanPct}% · Avg quality ${s.avgQualityScore}/100`,
  );

  // Line 2: Findings, merge hygiene & verifier
  const verifiedFiltered = s.verifyDroppedTotal + s.verifyDowngradedTotal;
  const hygieneParts: string[] = [`${s.totalBlocking} blocking / ${s.totalNotes} notes${fixPart}`];
  if (s.mergedWithBlockingCount > 0) {
    hygieneParts.push(`⚠ ${s.mergedWithBlockingCount} merged w/ blocking`);
  }
  if (verifiedFiltered > 0) {
    hygieneParts.push(`Verifier filtered ${verifiedFiltered}`);
  }
  lines.push(`• Signal: ${hygieneParts.join(' · ')}`);

  // Line 3: Cycle time (if any metric present)
  const ctParts: string[] = [];
  if (s.medianTtfrMinutes !== null) ctParts.push(`TTFR ${formatDigestMinutes(s.medianTtfrMinutes)}`);
  if (s.medianFixHours !== null) ctParts.push(`Fix ${formatDigestDurationHours(s.medianFixHours)}`);
  if (s.medianCycleHours !== null) ctParts.push(`Total cycle ${formatDigestDurationHours(s.medianCycleHours)}`);
  if (ctParts.length) {
    lines.push(`• Median Cycle: ${ctParts.join(' · ')}`);
  }

  // Line 4: Cost & latency (if present)
  const perfParts: string[] = [];
  if (s.avgDurationMs > 0) perfParts.push(`Avg review ${(s.avgDurationMs / 1000).toFixed(1)}s`);
  if (s.totalEstCostUsd !== null) {
    perfParts.push(`Est. spend $${s.totalEstCostUsd.toFixed(2)}`);
  }
  if (perfParts.length) {
    lines.push(`• Efficiency: ${perfParts.join(' · ')}`);
  }

  // Hotspots (top 3)
  const topHotspots = (analytics.hotspots || []).slice(0, 3);
  if (topHotspots.length) {
    const hsText = topHotspots
      .map(h => `${h.path} (${h.blocking}B/${h.findings}T)`)
      .join(', ');
    lines.push(`• Top Hotspots: ${hsText}`);
  }

  // Top actionable hint (warn first, then info)
  const topHint = (analytics.tuningHints || []).find(h => h.level === 'warn')
    || (analytics.tuningHints || []).find(h => h.level === 'info');
  if (topHint) {
    lines.push(`• Action: ${topHint.title}`);
  }

  if (opts.dashboardUrl) {
    lines.push(`Dashboard: ${opts.dashboardUrl}`);
  }

  return {
    days,
    repo,
    generatedAt: analytics.generatedAt,
    prsReviewed: s.totalPrs,
    headline,
    text: lines.join('\n'),
  };
}
