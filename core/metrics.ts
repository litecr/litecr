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

export interface ReviewRoundMetrics {
  prTitle: string;
  prAuthor: string;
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
  prevFixed: number;
  prevStillPresent: number;
  prevWithdrawn: number;
  verifyDropped: number;
  durationMs: number;
  model: string;
  reviewUrl?: string;
  reviewedAt?: number;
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
  prevFixed: number;
  prevStillPresent: number;
  prevWithdrawn: number;
  verifyDropped: number;
  durationMs: number;
  model: string;
  reviewUrl: string;
}

export interface AnalyticsPrItem {
  repo: string;
  pr: number;
  title: string;
  author: string;
  repoPrivate: boolean;
  prState: PrLifecycleState;
  firstReviewedAt: number;
  lastReviewedAt: number;
  mergedAt: number | null;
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
  avgDurationMs: number;
  qualityGrade: QualityGrade;
  qualityScore: number;
  qualityReasons: string[];
  categories: Partial<Record<FindingCategory, number>>;
  reviewUrl: string;
  roundDetails: AnalyticsRoundItem[];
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
  avgComplexity: number;
  avgEstReviewMinutes: number;
  totalEstReviewMinutes: number;
  avgDurationMs: number;
  avgMergeHours: number | null;
  avgQualityScore: number;
}

export interface AnalyticsResponse {
  days: number;
  repo: string;
  author: string;
  generatedAt: number;
  summary: AnalyticsSummary;
  complexityDistribution: Record<ComplexityLevel, number>;
  gradeDistribution: Record<QualityGrade, number>;
  categoryDistribution: Array<{ category: FindingCategory; count: number }>;
  trend: AnalyticsTrendPoint[];
  byRepo: AnalyticsGroupRow[];
  byAuthor: AnalyticsGroupRow[];
  prs: AnalyticsPrItem[];
  prsTruncated?: boolean;
  filters: {
    repos: string[];
    authors: string[];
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

export interface BuildReviewRoundMetricsArgs {
  pr: Pick<GitHubPullRequest, 'title' | 'user'>;
  head: string;
  diff: string;
  produced: Pick<ModelReviewOutput, 'complexity' | 'review_minutes'>;
  comments: readonly (Pick<AnchoredComment, 'body' | 'severity' | 'category'> | Pick<LooseComment, 'body' | 'severity' | 'category'>)[];
  previous?: readonly PreviousStatusEntry[];
  verdict: ReviewVerdict;
  verifyDropped?: number;
  durationMs?: number;
  model?: string;
  reviewUrl?: string;
  reviewedAt?: number;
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
  }

  let prevFixed = 0;
  let prevStillPresent = 0;
  let prevWithdrawn = 0;
  for (const p of args.previous || []) {
    if (p.status === 'fixed') prevFixed++;
    else if (p.status === 'still_present') prevStillPresent++;
    else if (p.status === 'withdrawn') prevWithdrawn++;
  }

  return {
    prTitle: String(args.pr?.title || '').trim().slice(0, 300),
    prAuthor: String(args.pr?.user?.login || '').trim().toLowerCase().slice(0, 100),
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
    prevFixed,
    prevStillPresent,
    prevWithdrawn,
    verifyDropped: clampInt(args.verifyDropped || 0, 0, 1000),
    durationMs: clampInt(args.durationMs || 0, 0, 4 * 3600 * 1000),
    model: String(args.model || '').trim().slice(0, 120),
    ...(args.reviewUrl ? { reviewUrl: String(args.reviewUrl).slice(0, 300) } : {}),
    ...(args.reviewedAt !== undefined ? { reviewedAt: Math.round(args.reviewedAt) } : {}),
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

  const rawUrl = typeof r.reviewUrl === 'string' ? r.reviewUrl.trim() : '';
  const safeReviewUrl = /^https:\/\//i.test(rawUrl) ? rawUrl.slice(0, 300) : '';

  return {
    prTitle: String(r.prTitle ?? '').trim().slice(0, 300),
    prAuthor: String(r.prAuthor ?? '').trim().toLowerCase().slice(0, 100),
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
    prevFixed: clampInt(Number(r.prevFixed) || 0, 0, 1000),
    prevStillPresent: clampInt(Number(r.prevStillPresent) || 0, 0, 1000),
    prevWithdrawn: clampInt(Number(r.prevWithdrawn) || 0, 0, 1000),
    verifyDropped: clampInt(Number(r.verifyDropped) || 0, 0, 1000),
    durationMs: clampInt(Number(r.durationMs) || 0, 0, 4 * 3600 * 1000),
    model: String(r.model ?? '').trim().slice(0, 120),
    ...(safeReviewUrl ? { reviewUrl: safeReviewUrl } : {}),
    ...(reviewedAt !== undefined ? { reviewedAt } : {}),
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
  inlineComments?: ReadonlyArray<{ body?: string | null }>;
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

  const comments = args.inlineComments || [];
  for (const c of comments) {
    const text = String(c?.body || '');
    const m = text.match(/\[P([0-3])\]/i);
    if (m) {
      const n = Number(m[1]);
      if (n <= 1) { p1Count++; blockingCount++; }
      else if (n === 2) { p2Count++; noteCount++; }
      else { p3Count++; noteCount++; }
    } else if (text.trim()) {
      p3Count++;
      noteCount++;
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
      if (n <= 1) { p1Count++; blockingCount++; }
      else if (n === 2) { p2Count++; noteCount++; }
      else { p3Count++; noteCount++; }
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
    'quality_grade',
    'quality_score',
    'quality_reasons',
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
      p.qualityGrade,
      p.qualityScore,
      p.qualityReasons.join('; '),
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
