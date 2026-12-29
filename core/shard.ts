// Large-PR diff sharding: partitions a unified diff into balanced module-grouped shards
// for concurrent review sub-passes and merges their structured findings cleanly.
import type { ModelComment, ModelPreviousAnswer, ModelReviewOutput, PreviousFinding, PreviousRound } from './types.ts';
import { sectionPath } from './repo-config.ts';

export const DEFAULT_SHARD_MIN_FILES = 15;
export const DEFAULT_SHARD_MIN_BYTES = 40_000;
export const DEFAULT_MAX_SHARDS = 4;
export const DEFAULT_SHARD_CONCURRENCY = 3;

export interface DiffFileSection {
  path: string;
  section: string;
  bytes: number;
}

export interface DiffShard {
  index: number;
  label: string;
  files: string[];
  diff: string;
  bytes: number;
}

export interface PartitionOptions {
  minFiles?: number;
  minBytes?: number;
  maxShards?: number;
}

/** Splits a unified diff into per-file sections with normalized repo-relative paths. */
export function splitDiffSections(diff: string): DiffFileSection[] {
  if (!diff || !diff.trim()) return [];
  const rawSections = diff.split(/(?=^diff --git )/m).filter(s => s.trim().length > 0);
  const out: DiffFileSection[] = [];
  for (const section of rawSections) {
    const filePath = sectionPath(section);
    if (!filePath) continue;
    out.push({
      path: filePath,
      section,
      bytes: Buffer.byteLength(section, 'utf8'),
    });
  }
  return out;
}

function normShardPath(p: string | null | undefined): string {
  return String(p || '').replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
}

/**
 * Scopes a PreviousRound to a single shard so every shard receives follow-up context
 * (`sinceDiff`, `goalpostFreeze`, and prior findings not to duplicate) while only evaluating
 * `previous` verdicts for findings belonging to its own files (unmapped findings go to shard 0).
 */
export function scopePreviousForShard(
  previous: PreviousRound | null | undefined,
  shard: DiffShard,
  allShards: readonly DiffShard[],
): { scoped: PreviousRound | null; otherFindings: PreviousFinding[] } {
  if (!previous) return { scoped: null, otherFindings: [] };
  const shardFiles = new Set(shard.files.map(normShardPath));
  const allFiles = new Set(allShards.flatMap(s => s.files.map(normShardPath)));
  const owned: PreviousFinding[] = [];
  const other: PreviousFinding[] = [];
  for (const f of previous.findings || []) {
    const fp = normShardPath(f.path);
    const belongsHere = shardFiles.has(fp) || (shard.index === 0 && !allFiles.has(fp));
    if (belongsHere) owned.push(f);
    else other.push(f);
  }
  return {
    scoped: { ...previous, findings: owned },
    otherFindings: other,
  };
}

function moduleGroupKey(filePath: string): string {
  const parts = filePath.split('/').filter(Boolean);
  if (parts.length <= 1) return '<root>';
  if (parts.length >= 3 && (parts[0] === 'packages' || parts[0] === 'apps' || parts[0] === 'services' || parts[0] === 'worker')) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0]!;
}

/**
 * Partitions a large unified diff into 2..maxShards balanced module-grouped shards.
 * Returns null when the diff is below the sharding threshold or cannot be split into >= 2 shards.
 */
export function partitionDiffShards(diff: string, options: PartitionOptions = {}): DiffShard[] | null {
  const minFiles = options.minFiles ?? DEFAULT_SHARD_MIN_FILES;
  const minBytes = options.minBytes ?? DEFAULT_SHARD_MIN_BYTES;
  const rawMax = options.maxShards ?? DEFAULT_MAX_SHARDS;
  const maxShards = Math.max(1, Math.min(8, Number.isFinite(rawMax) ? Math.floor(rawMax) : DEFAULT_MAX_SHARDS));
  if (maxShards < 2) return null;

  const sections = splitDiffSections(diff);
  if (sections.length < 2) return null;
  const totalBytes = sections.reduce((sum, s) => sum + s.bytes, 0);
  if (sections.length < minFiles && totalBytes < minBytes) return null;

  // Group files by module directory first so closely related files stay in the same shard.
  const groupMap = new Map<string, DiffFileSection[]>();
  for (const s of sections) {
    const key = moduleGroupKey(s.path);
    const list = groupMap.get(key) || [];
    list.push(s);
    groupMap.set(key, list);
  }

  // If all files fell into a single module group, fall back to per-file packing so large single-dir PRs still shard.
  const units: Array<{ label: string; sections: DiffFileSection[]; bytes: number }> = groupMap.size >= 2
    ? [...groupMap.entries()].map(([label, list]) => ({
        label,
        sections: list,
        bytes: list.reduce((sum, x) => sum + x.bytes, 0),
      }))
    : sections.map(s => ({ label: s.path, sections: [s], bytes: s.bytes }));

  const targetCount = Math.min(maxShards, units.length, Math.max(2, Math.ceil(totalBytes / Math.max(1, minBytes * 0.6))));
  if (targetCount < 2) return null;

  // Largest-first greedy bin packing for balanced shard sizes.
  units.sort((a, b) => b.bytes - a.bytes);
  const bins: Array<{ labels: string[]; sections: DiffFileSection[]; bytes: number }> = Array.from(
    { length: targetCount },
    () => ({ labels: [], sections: [], bytes: 0 }),
  );
  for (const u of units) {
    let best = bins[0]!;
    for (let i = 1; i < bins.length; i++) {
      if (bins[i]!.bytes < best.bytes) best = bins[i]!;
    }
    best.labels.push(u.label);
    best.sections.push(...u.sections);
    best.bytes += u.bytes;
  }

  const nonEmpty = bins.filter(b => b.sections.length > 0);
  if (nonEmpty.length < 2) return null;

  return nonEmpty.map((bin, index) => {
    const uniqueLabels = [...new Set(bin.labels)];
    const label = uniqueLabels.length <= 3
      ? uniqueLabels.join(', ')
      : `${uniqueLabels.slice(0, 2).join(', ')} (+${uniqueLabels.length - 2})`;
    return {
      index,
      label,
      files: bin.sections.map(s => s.path),
      diff: bin.sections.map(s => s.section).join(''),
      bytes: bin.bytes,
    };
  });
}

const PREV_PRIORITY: Record<string, number> = {
  still_present: 3,
  fixed: 2,
  withdrawn: 1,
};

function commentDedupKey(c: ModelComment): string {
  const normBody = String(c.body || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 80);
  return `${c.path ?? ''}:${c.line ?? ''}:${normBody}`;
}

/** Merges structured review outputs from multiple shards into a single ModelReviewOutput. */
export function mergeShardResults(outputs: readonly ModelReviewOutput[]): ModelReviewOutput {
  if (!outputs.length) {
    return { summary: 'No issues found.', comments: [], previous: [], validation: '' };
  }
  if (outputs.length === 1) return outputs[0]!;

  const seenComments = new Map<string, ModelComment>();
  for (const out of outputs) {
    for (const c of out.comments || []) {
      const key = commentDedupKey(c);
      const existing = seenComments.get(key);
      if (!existing || (existing.severity !== 'blocking' && c.severity === 'blocking')) {
        seenComments.set(key, c);
      }
    }
  }
  const comments = [...seenComments.values()].sort((a, b) => {
    if (a.severity === b.severity) return 0;
    return a.severity === 'blocking' ? -1 : 1;
  });

  const prevMap = new Map<string, ModelPreviousAnswer>();
  for (const out of outputs) {
    for (const p of out.previous || []) {
      const refKey = String(p.ref);
      const existing = prevMap.get(refKey);
      const nextPrio = PREV_PRIORITY[String(p.status || '')] ?? 0;
      const curPrio = existing ? (PREV_PRIORITY[String(existing.status || '')] ?? 0) : -1;
      if (!existing || nextPrio > curPrio) {
        prevMap.set(refKey, p);
      }
    }
  }
  const previous = [...prevMap.values()].sort((a, b) => Number(a.ref) - Number(b.ref));

  const summaries = outputs.map(o => String(o.summary || '').trim()).filter(Boolean);
  const summary = summaries.length === 1
    ? summaries[0]!
    : summaries.slice(0, 4).join(' ');

  const validations = outputs.map(o => String(o.validation || '').trim()).filter(Boolean);
  const validation = validations.join(' ');

  let maxComplexity: number | null = null;
  let totalMinutes = 0;
  let hasMinutes = false;
  for (const out of outputs) {
    if (typeof out.complexity === 'number' && Number.isFinite(out.complexity)) {
      maxComplexity = maxComplexity === null ? out.complexity : Math.max(maxComplexity, out.complexity);
    }
    if (typeof out.review_minutes === 'number' && Number.isFinite(out.review_minutes) && out.review_minutes > 0) {
      totalMinutes += out.review_minutes;
      hasMinutes = true;
    }
  }

  return {
    summary,
    comments,
    previous,
    validation,
    ...(maxComplexity !== null ? { complexity: maxComplexity } : {}),
    ...(hasMinutes ? { review_minutes: Math.min(240, Math.round(totalMinutes)) } : {}),
  };
}

/** Runs async worker functions over `items` with a bounded concurrency limit. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, Math.min(items.length || 1, concurrency));
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return results;
}
