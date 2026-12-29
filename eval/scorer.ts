import type { ModelComment } from '../core/types.ts';

export type ExpectedSeverity = 'blocking' | 'note' | 'any';
export type EvalCaseKind = 'defect' | 'clean_control';

export interface ExpectedFinding {
  id: string;
  path: string;
  lineRange: [number, number];
  expectedSeverity?: ExpectedSeverity;
  anyKeywords?: string[];
  allKeywords?: string[];
  description?: string;
}

export interface EvalCase {
  id: string;
  kind: EvalCaseKind;
  category: string;
  title: string;
  prTitle?: string;
  prBody?: string;
  repo?: string;
  diff?: string;
  /** Optional multi-file checkout fixture (repo-relative path -> PR head content) for agent-mode eval. */
  files?: Record<string, string>;
  /** Optional public GitHub commit-pair source (fetched on demand when diff is omitted). */
  github?: {
    repo: string;
    baseSha: string;
    headSha: string;
    pr?: number;
  };
  expectedFindings: ExpectedFinding[];
  maxBlocking?: number;
}

export interface EvalCaseDataset {
  version: number;
  description?: string;
  cases: EvalCase[];
}

export interface EvalRunInput {
  runIndex: number;
  comments: readonly ModelComment[];
  latencyMs?: number;
  estCostUsd?: number;
  error?: string;
}

export interface EvalRunScore {
  runIndex: number;
  matchedExpectedIds: string[];
  missedExpectedIds: string[];
  unexpectedBlocking: number;
  unexpectedNotes: number;
  unnecessaryBlocking: number;
  totalBlocking: number;
  totalNotes: number;
  latencyMs: number;
  estCostUsd: number;
  error?: string;
}

export interface EvalCaseScore {
  id: string;
  kind: EvalCaseKind;
  category: string;
  title: string;
  runs: EvalRunScore[];
  expectedCount: number;
  unionRecall: number | null;
  meanRecall: number | null;
  strictRecall: number | null;
  precision: number | null;
  falsePositiveRate: number;
  unnecessaryBlockingRate: number;
  cleanPassRate: number | null;
  avgLatencyMs: number;
  totalCostUsd: number;
}

export interface EvalScorecard {
  generatedAt: string;
  model: string;
  verifyMode: string;
  runsPerCase: number;
  totalCases: number;
  defectCases: number;
  cleanControlCases: number;
  totalExpected: number;
  unionRecall: number;
  meanRecall: number;
  strictRecall: number;
  falsePositiveRate: number;
  unnecessaryBlockingRate: number;
  cleanControlPassRate: number;
  avgLatencyMs: number;
  totalCostUsd: number;
  grade: 'A' | 'B' | 'C' | 'D';
  cases: EvalCaseScore[];
}

export interface ScorecardDiff {
  unionRecallDelta: number;
  meanRecallDelta: number;
  falsePositiveRateDelta: number;
  unnecessaryBlockingRateDelta: number;
  cleanControlPassRateDelta: number;
  regressed: boolean;
  reasons: string[];
}

export function normalizeEvalPath(p: string | null | undefined): string {
  return String(p ?? '').trim().replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
}

export function validateDataset(raw: unknown): EvalCaseDataset {
  if (!raw || typeof raw !== 'object') throw new Error('eval dataset must be a JSON object');
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.cases) || obj.cases.length === 0) {
    throw new Error('eval dataset must contain a non-empty "cases" array');
  }
  const seen = new Set<string>();
  const cases: EvalCase[] = [];
  for (const item of obj.cases) {
    if (!item || typeof item !== 'object') throw new Error('each eval case must be an object');
    const c = item as Record<string, unknown>;
    const id = String(c.id ?? '').trim();
    if (!id) throw new Error('eval case missing non-empty id');
    if (seen.has(id)) throw new Error(`duplicate eval case id: ${id}`);
    seen.add(id);
    const kind = c.kind === 'clean_control' ? 'clean_control' : c.kind === 'defect' ? 'defect' : null;
    if (!kind) throw new Error(`eval case "${id}" has invalid kind: ${String(c.kind)}`);
    const diff = typeof c.diff === 'string' ? c.diff : undefined;
    let files: Record<string, string> | undefined;
    if (c.files !== undefined) {
      if (!c.files || typeof c.files !== 'object' || Array.isArray(c.files)) {
        throw new Error(`eval case "${id}" files must be an object mapping relative paths to strings`);
      }
      files = {};
      for (const [rel, content] of Object.entries(c.files as Record<string, unknown>)) {
        const clean = rel.replace(/\\/g, '/').trim();
        if (!clean || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean) || clean.split('/').includes('..')) {
          throw new Error(`eval case "${id}" has unsafe fixture path: ${rel}`);
        }
        if (typeof content !== 'string') {
          throw new Error(`eval case "${id}" fixture "${rel}" must have string content`);
        }
        files[clean] = content;
      }
    }
    const github = c.github && typeof c.github === 'object' ? (c.github as EvalCase['github']) : undefined;
    if (!diff && !github) throw new Error(`eval case "${id}" must provide either "diff" or "github"`);
    if (github && (!github.repo || !github.baseSha || !github.headSha)) {
      throw new Error(`eval case "${id}" github source requires repo, baseSha, and headSha`);
    }
    const expectedFindings = Array.isArray(c.expectedFindings) ? (c.expectedFindings as ExpectedFinding[]) : [];
    if (kind === 'defect' && expectedFindings.length === 0) {
      throw new Error(`defect case "${id}" must define at least one expectedFinding`);
    }
    for (const ef of expectedFindings) {
      if (!ef || !ef.id || !ef.path || !Array.isArray(ef.lineRange) || ef.lineRange.length !== 2) {
        throw new Error(`eval case "${id}" has malformed expectedFinding`);
      }
    }
    cases.push({
      id,
      kind,
      category: String(c.category ?? 'general'),
      title: String(c.title ?? id),
      prTitle: typeof c.prTitle === 'string' ? c.prTitle : undefined,
      prBody: typeof c.prBody === 'string' ? c.prBody : undefined,
      repo: typeof c.repo === 'string' ? c.repo : undefined,
      diff,
      files,
      github,
      expectedFindings,
      maxBlocking: typeof c.maxBlocking === 'number' ? c.maxBlocking : undefined,
    });
  }
  return {
    version: typeof obj.version === 'number' ? obj.version : 1,
    description: typeof obj.description === 'string' ? obj.description : undefined,
    cases,
  };
}

export function matchFinding(
  expected: ExpectedFinding,
  actual: ModelComment,
  lineTolerance = 3,
): boolean {
  const expPath = normalizeEvalPath(expected.path);
  const actPath = normalizeEvalPath(actual.path);
  if (!expPath || expPath !== actPath) return false;

  const [minLine, maxLine] = expected.lineRange;
  const line = Number(actual.line);
  const startLine = actual.start_line != null && actual.start_line !== '' ? Number(actual.start_line) : line;
  const lo = Math.min(minLine, maxLine) - lineTolerance;
  const hi = Math.max(minLine, maxLine) + lineTolerance;
  const actLo = Number.isFinite(startLine) ? Math.min(startLine, line) : line;
  const actHi = Number.isFinite(line) ? Math.max(startLine, line) : startLine;
  if (!Number.isFinite(actLo) || !Number.isFinite(actHi) || actHi < lo || actLo > hi) {
    return false;
  }

  const text = `${actual.body ?? ''}\n${actual.suggestion ?? ''}\n${actual.agent_prompt ?? ''}`.toLowerCase();
  if (expected.anyKeywords?.length) {
    const anyHit = expected.anyKeywords.some(k => text.includes(k.toLowerCase()));
    if (!anyHit) return false;
  }
  if (expected.allKeywords?.length) {
    const allHit = expected.allKeywords.every(k => text.includes(k.toLowerCase()));
    if (!allHit) return false;
  }
  return true;
}

export function scoreCase(
  evalCase: EvalCase,
  runs: readonly EvalRunInput[],
  lineTolerance = 3,
): EvalCaseScore {
  const expected = evalCase.expectedFindings || [];
  const runScores: EvalRunScore[] = runs.map(run => {
    const comments = Array.isArray(run.comments) ? run.comments : [];
    const matchedExpected = new Set<string>();
    const matchedCommentIdx = new Set<number>();
    let unnecessaryBlocking = 0;

    for (const ef of expected) {
      for (let i = 0; i < comments.length; i++) {
        if (matchedCommentIdx.has(i)) continue;
        const c = comments[i]!;
        if (matchFinding(ef, c, lineTolerance)) {
          matchedExpected.add(ef.id);
          matchedCommentIdx.add(i);
          if (ef.expectedSeverity === 'note' && c.severity !== 'note') {
            unnecessaryBlocking++;
          }
          break;
        }
      }
    }

    let unexpectedBlocking = 0;
    let unexpectedNotes = 0;
    let totalBlocking = 0;
    let totalNotes = 0;
    for (let i = 0; i < comments.length; i++) {
      const c = comments[i]!;
      const isNote = c.severity === 'note';
      if (isNote) totalNotes++;
      else totalBlocking++;
      if (!matchedCommentIdx.has(i)) {
        if (isNote) unexpectedNotes++;
        else {
          unexpectedBlocking++;
          unnecessaryBlocking++;
        }
      }
    }

    return {
      runIndex: run.runIndex,
      matchedExpectedIds: [...matchedExpected],
      missedExpectedIds: expected.filter(e => !matchedExpected.has(e.id)).map(e => e.id),
      unexpectedBlocking,
      unexpectedNotes,
      unnecessaryBlocking,
      totalBlocking,
      totalNotes,
      latencyMs: run.latencyMs ?? 0,
      estCostUsd: run.estCostUsd ?? 0,
      ...(run.error ? { error: run.error } : {}),
    };
  });

  const nRuns = runScores.length || 1;
  const expectedCount = expected.length;

  let unionRecall: number | null = null;
  let meanRecall: number | null = null;
  let strictRecall: number | null = null;
  if (expectedCount > 0) {
    const unionMatched = new Set<string>();
    const perIdHits = new Map<string, number>();
    let sumRecall = 0;
    for (const r of runScores) {
      sumRecall += r.matchedExpectedIds.length / expectedCount;
      for (const id of r.matchedExpectedIds) {
        unionMatched.add(id);
        perIdHits.set(id, (perIdHits.get(id) ?? 0) + 1);
      }
    }
    unionRecall = unionMatched.size / expectedCount;
    meanRecall = sumRecall / nRuns;
    const strictMatched = expected.filter(e => (perIdHits.get(e.id) ?? 0) === runScores.length).length;
    strictRecall = strictMatched / expectedCount;
  }

  const totalComments = runScores.reduce((s, r) => s + r.totalBlocking + r.totalNotes, 0);
  const totalMatched = runScores.reduce((s, r) => s + r.matchedExpectedIds.length, 0);
  const totalUnexpected = runScores.reduce((s, r) => s + r.unexpectedBlocking + r.unexpectedNotes, 0);
  const totalBlocking = runScores.reduce((s, r) => s + r.totalBlocking, 0);
  const totalUnnecessaryBlocking = runScores.reduce((s, r) => s + r.unnecessaryBlocking, 0);

  const precision = totalComments > 0 ? totalMatched / totalComments : null;
  const falsePositiveRate = totalComments > 0 ? totalUnexpected / totalComments : 0;
  const unnecessaryBlockingRate = totalBlocking > 0 ? totalUnnecessaryBlocking / totalBlocking : 0;

  let cleanPassRate: number | null = null;
  if (evalCase.kind === 'clean_control') {
    const maxB = evalCase.maxBlocking ?? 0;
    const passed = runScores.filter(r => !r.error && r.totalBlocking <= maxB).length;
    cleanPassRate = runScores.length > 0 ? passed / runScores.length : 0;
  }

  const avgLatencyMs = runScores.reduce((s, r) => s + r.latencyMs, 0) / nRuns;
  const totalCostUsd = runScores.reduce((s, r) => s + r.estCostUsd, 0);

  return {
    id: evalCase.id,
    kind: evalCase.kind,
    category: evalCase.category,
    title: evalCase.title,
    runs: runScores,
    expectedCount,
    unionRecall,
    meanRecall,
    strictRecall,
    precision,
    falsePositiveRate,
    unnecessaryBlockingRate,
    cleanPassRate,
    avgLatencyMs,
    totalCostUsd,
  };
}

export function computeGrade(metrics: {
  meanRecall: number;
  unnecessaryBlockingRate: number;
  cleanControlPassRate: number;
}): 'A' | 'B' | 'C' | 'D' {
  if (metrics.meanRecall >= 0.85 && metrics.unnecessaryBlockingRate <= 0.1 && metrics.cleanControlPassRate >= 0.9) return 'A';
  if (metrics.meanRecall >= 0.7 && metrics.unnecessaryBlockingRate <= 0.25 && metrics.cleanControlPassRate >= 0.75) return 'B';
  if (metrics.meanRecall >= 0.5 && metrics.unnecessaryBlockingRate <= 0.4) return 'C';
  return 'D';
}

export function scoreSuite(
  caseScores: readonly EvalCaseScore[],
  meta: { model: string; verifyMode: string; runsPerCase: number; generatedAt?: string },
): EvalScorecard {
  const defectCases = caseScores.filter(c => c.kind === 'defect');
  const cleanCases = caseScores.filter(c => c.kind === 'clean_control');
  const totalExpected = defectCases.reduce((s, c) => s + c.expectedCount, 0);

  const unionRecall = defectCases.length
    ? defectCases.reduce((s, c) => s + (c.unionRecall ?? 0), 0) / defectCases.length
    : 1;
  const meanRecall = defectCases.length
    ? defectCases.reduce((s, c) => s + (c.meanRecall ?? 0), 0) / defectCases.length
    : 1;
  const strictRecall = defectCases.length
    ? defectCases.reduce((s, c) => s + (c.strictRecall ?? 0), 0) / defectCases.length
    : 1;

  const allRuns = caseScores.flatMap(c => c.runs);
  const totalComments = allRuns.reduce((s, r) => s + r.totalBlocking + r.totalNotes, 0);
  const totalUnexpected = allRuns.reduce((s, r) => s + r.unexpectedBlocking + r.unexpectedNotes, 0);
  const totalBlocking = allRuns.reduce((s, r) => s + r.totalBlocking, 0);
  const totalUnnecessaryBlocking = allRuns.reduce((s, r) => s + r.unnecessaryBlocking, 0);

  const falsePositiveRate = totalComments > 0 ? totalUnexpected / totalComments : 0;
  const unnecessaryBlockingRate = totalBlocking > 0 ? totalUnnecessaryBlocking / totalBlocking : 0;
  const cleanControlPassRate = cleanCases.length
    ? cleanCases.reduce((s, c) => s + (c.cleanPassRate ?? 0), 0) / cleanCases.length
    : 1;

  const avgLatencyMs = allRuns.length
    ? allRuns.reduce((s, r) => s + r.latencyMs, 0) / allRuns.length
    : 0;
  const totalCostUsd = allRuns.reduce((s, r) => s + r.estCostUsd, 0);

  const grade = computeGrade({ meanRecall, unnecessaryBlockingRate, cleanControlPassRate });

  return {
    generatedAt: meta.generatedAt ?? new Date().toISOString(),
    model: meta.model,
    verifyMode: meta.verifyMode,
    runsPerCase: meta.runsPerCase,
    totalCases: caseScores.length,
    defectCases: defectCases.length,
    cleanControlCases: cleanCases.length,
    totalExpected,
    unionRecall,
    meanRecall,
    strictRecall,
    falsePositiveRate,
    unnecessaryBlockingRate,
    cleanControlPassRate,
    avgLatencyMs,
    totalCostUsd,
    grade,
    cases: [...caseScores],
  };
}

export function compareScorecards(
  baseline: EvalScorecard,
  candidate: EvalScorecard,
  thresholds: { maxRecallDrop?: number; maxUnnecessaryBlockingIncrease?: number; maxCleanPassDrop?: number } = {},
): ScorecardDiff {
  const maxRecallDrop = thresholds.maxRecallDrop ?? 0.05;
  const maxUBIncrease = thresholds.maxUnnecessaryBlockingIncrease ?? 0.05;
  const maxCleanDrop = thresholds.maxCleanPassDrop ?? 0.05;

  const unionRecallDelta = candidate.unionRecall - baseline.unionRecall;
  const meanRecallDelta = candidate.meanRecall - baseline.meanRecall;
  const falsePositiveRateDelta = candidate.falsePositiveRate - baseline.falsePositiveRate;
  const unnecessaryBlockingRateDelta = candidate.unnecessaryBlockingRate - baseline.unnecessaryBlockingRate;
  const cleanControlPassRateDelta = candidate.cleanControlPassRate - baseline.cleanControlPassRate;

  const reasons: string[] = [];
  if (meanRecallDelta < -maxRecallDrop) {
    reasons.push(`meanRecall dropped by ${pct(-meanRecallDelta)} (limit ${pct(maxRecallDrop)})`);
  }
  if (unnecessaryBlockingRateDelta > maxUBIncrease) {
    reasons.push(`unnecessaryBlockingRate increased by ${pct(unnecessaryBlockingRateDelta)} (limit ${pct(maxUBIncrease)})`);
  }
  if (cleanControlPassRateDelta < -maxCleanDrop) {
    reasons.push(`cleanControlPassRate dropped by ${pct(-cleanControlPassRateDelta)} (limit ${pct(maxCleanDrop)})`);
  }

  return {
    unionRecallDelta,
    meanRecallDelta,
    falsePositiveRateDelta,
    unnecessaryBlockingRateDelta,
    cleanControlPassRateDelta,
    regressed: reasons.length > 0,
    reasons,
  };
}

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function signedPct(v: number): string {
  const s = `${(Math.abs(v) * 100).toFixed(1)}%`;
  return v > 0 ? `+${s}` : v < 0 ? `-${s}` : '0.0%';
}

export function formatScorecardMarkdown(card: EvalScorecard, diff?: ScorecardDiff): string {
  const lines = [
    `## LiteCR Eval Scorecard — Grade **${card.grade}**`,
    '',
    `- Model: \`${card.model}\` | Verify: \`${card.verifyMode}\` | Runs/case: ${card.runsPerCase}`,
    `- Cases: ${card.totalCases} (${card.defectCases} defects, ${card.cleanControlCases} clean controls)`,
    '',
    '| Metric | Value |' + (diff ? ' Delta vs baseline |' : ''),
    '|---|---:|' + (diff ? '---:|' : ''),
    `| Union Recall | ${pct(card.unionRecall)} |` + (diff ? ` ${signedPct(diff.unionRecallDelta)} |` : ''),
    `| Mean Recall | ${pct(card.meanRecall)} |` + (diff ? ` ${signedPct(diff.meanRecallDelta)} |` : ''),
    `| Strict Recall | ${pct(card.strictRecall)} |` + (diff ? ' — |' : ''),
    `| False Positive Rate | ${pct(card.falsePositiveRate)} |` + (diff ? ` ${signedPct(diff.falsePositiveRateDelta)} |` : ''),
    `| Unnecessary Blocking Rate | ${pct(card.unnecessaryBlockingRate)} |` + (diff ? ` ${signedPct(diff.unnecessaryBlockingRateDelta)} |` : ''),
    `| Clean Control Pass Rate | ${pct(card.cleanControlPassRate)} |` + (diff ? ` ${signedPct(diff.cleanControlPassRateDelta)} |` : ''),
    `| Avg Latency | ${Math.round(card.avgLatencyMs)} ms |` + (diff ? ' — |' : ''),
    `| Est. Cost | $${card.totalCostUsd.toFixed(4)} |` + (diff ? ' — |' : ''),
    '',
    '| Case | Kind | Category | Recall (mean) | Unnecessary Blocking | Clean Pass |',
    '|---|---|---|---:|---:|---:|',
  ];
  for (const c of card.cases) {
    lines.push(
      `| \`${c.id}\` | ${c.kind} | ${c.category} | ${c.meanRecall == null ? '—' : pct(c.meanRecall)} | ${pct(c.unnecessaryBlockingRate)} | ${c.cleanPassRate == null ? '—' : pct(c.cleanPassRate)} |`,
    );
  }
  if (diff?.regressed) {
    lines.push('', `**REGRESSION DETECTED**: ${diff.reasons.join('; ')}`);
  }
  return lines.join('\n');
}

export function formatScorecardText(card: EvalScorecard, diff?: ScorecardDiff): string {
  const out = [
    `LiteCR Eval Scorecard — Grade ${card.grade} (${card.model}, verify=${card.verifyMode}, runs=${card.runsPerCase})`,
    `  Union Recall:              ${pct(card.unionRecall)}` + (diff ? ` (${signedPct(diff.unionRecallDelta)})` : ''),
    `  Mean Recall:               ${pct(card.meanRecall)}` + (diff ? ` (${signedPct(diff.meanRecallDelta)})` : ''),
    `  Strict Recall:             ${pct(card.strictRecall)}`,
    `  False Positive Rate:       ${pct(card.falsePositiveRate)}` + (diff ? ` (${signedPct(diff.falsePositiveRateDelta)})` : ''),
    `  Unnecessary Blocking Rate: ${pct(card.unnecessaryBlockingRate)}` + (diff ? ` (${signedPct(diff.unnecessaryBlockingRateDelta)})` : ''),
    `  Clean Control Pass Rate:   ${pct(card.cleanControlPassRate)}` + (diff ? ` (${signedPct(diff.cleanControlPassRateDelta)})` : ''),
    `  Avg Latency / Est. Cost:   ${Math.round(card.avgLatencyMs)} ms / $${card.totalCostUsd.toFixed(4)}`,
  ];
  if (diff?.regressed) {
    out.push(`  REGRESSION: ${diff.reasons.join('; ')}`);
  }
  return out.join('\n');
}
