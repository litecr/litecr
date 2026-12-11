// Independent read-only verifier helpers: mode parsing, candidate selection, formatting, and
// fail-safe application of verifier decisions. Pure TS with no Node-only dependencies.
import type {
  ModelComment,
  ModelReviewOutput,
  RepoConfig,
  VerifyCandidate,
  VerifyDecision,
  VerifyMode,
  VerifyResultPayload,
  VerifyStats,
} from './types.ts';

const MAX_VERIFY_CANDIDATES = 50;
const MAX_CANDIDATE_TEXT_CHARS = 3000;
const MIN_VERIFY_BUDGET_MS = 15_000;

/**
 * Computes the verifier's effective timeout in ms within the overall `config.timeoutMs` budget,
 * so first-pass review + verifier never exceed `config.timeoutMs` (preserving fallback headroom
 * before CI job timeouts or Worker leases). Returns `0` when too little time remains.
 */
export function computeVerifyBudgetMs(
  config: { timeoutMs?: number; verifyTimeoutMs?: number } | null | undefined,
  elapsedMs: number,
): number {
  const total = Number(config?.timeoutMs) || 0;
  const cap = Number(config?.verifyTimeoutMs) || 0;
  if (total <= 0 || cap <= 0) return 0;
  const remaining = total - Math.max(0, Number(elapsedMs) || 0);
  const minBudget = Math.min(MIN_VERIFY_BUDGET_MS, cap, Math.floor(total / 4));
  if (remaining <= 0 || remaining < minBudget) return 0;
  return Math.min(cap, remaining);
}

/**
 * Parses a verifier mode from env or `.github/review-bot.yml`.
 * Returns `'off' | 'blocking' | 'all'`, or `null` when unset/unrecognized.
 */
export function parseVerifyMode(value: unknown): VerifyMode | null {
  if (typeof value === 'boolean') return value ? 'all' : 'off';
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if (!v) return null;
  if (v === 'off' || v === 'false' || v === '0' || v === 'no' || v === 'none') return 'off';
  if (v === 'blocking') return 'blocking';
  if (v === 'all' || v === 'on' || v === 'true' || v === '1' || v === 'yes') return 'all';
  return null;
}

/** Resolves effective verifier mode: base-commit repo config overrides runner config when set. */
export function resolveVerifyMode(
  config?: { verify?: unknown } | null,
  repoConfig?: Pick<RepoConfig, 'verify'> | { verify?: unknown } | null,
): VerifyMode {
  const repoMode = parseVerifyMode(repoConfig?.verify);
  if (repoMode) return repoMode;
  return parseVerifyMode(config?.verify) || 'off';
}

/** Selects candidate comments to send to the verifier, preserving original indices. */
export function selectVerifyCandidates(comments: readonly ModelComment[] | null | undefined, mode: VerifyMode): VerifyCandidate[] {
  if (mode !== 'all' && mode !== 'blocking') return [];
  if (!Array.isArray(comments) || !comments.length) return [];
  const out: VerifyCandidate[] = [];
  for (let i = 0; i < comments.length; i++) {
    const c = comments[i];
    if (!c || typeof c !== 'object') continue;
    const isNote = c.severity === 'note';
    if (mode === 'blocking' && isNote) continue;
    out.push({ id: out.length + 1, index: i, comment: c });
    if (out.length >= MAX_VERIFY_CANDIDATES) break;
  }
  return out;
}

const maxBacktickRun = (s: unknown): number => {
  let max = 0;
  for (const m of String(s).matchAll(/`+/g)) if (m[0].length > max) max = m[0].length;
  return max;
};

const clip = (s: unknown, n = MAX_CANDIDATE_TEXT_CHARS): string => {
  const text = String(s ?? '');
  return text.length > n ? text.slice(0, n) + '…' : text;
};

const fenced = (text: unknown, lang = ''): string => {
  const safe = clip(text);
  const fence = '`'.repeat(Math.max(3, maxBacktickRun(safe) + 1));
  return `${fence}${lang}\n${safe}\n${fence}`;
};

const posInt = (v: unknown): number | null =>
  v != null && v !== '' && Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null;

/** Serializes candidate findings with unambiguous dynamic fences for the verifier prompt. */
export function formatVerifyCandidates(candidates: readonly VerifyCandidate[]): string {
  return candidates.map(({ id, comment: c }) => {
    const lineNum = posInt(c.line);
    const startNum = posInt(c.start_line);
    const loc = `${c.path || '?'}:${startNum != null ? `${startNum}-` : ''}${lineNum ?? '?'}`;
    const severity = c.severity === 'note' ? 'note' : 'blocking';
    const parts = [
      `### Candidate #${id}`,
      `- location: \`${loc}\``,
      `- severity: ${severity}`,
      '- body:',
      fenced(c.body ?? '', 'markdown'),
    ];
    if (Array.isArray(c.related_locations) && c.related_locations.length) {
      const locs = c.related_locations
        .filter(r => r && typeof r.path === 'string' && r.path.trim() && posInt(r.line) != null)
        .slice(0, 10)
        .map(r => `\`${r.path.trim()}:${posInt(r.line)}\``);
      if (locs.length) parts.push(`- related_locations: ${locs.join(', ')}`);
    }
    if (typeof c.suggestion === 'string') {
      parts.push('- suggestion (exact replacement for targeted lines):', fenced(c.suggestion, 'text'));
    }
    if (typeof c.agent_prompt === 'string' && c.agent_prompt.trim()) {
      parts.push('- agent_prompt:', fenced(c.agent_prompt, 'text'));
    }
    return parts.join('\n');
  }).join('\n\n');
}

/** Validates the parsed verifier JSON structure; throws if malformed so callers fall back safely. */
export function validateVerifyResult(parsed: unknown): VerifyResultPayload {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray((parsed as { decisions?: unknown }).decisions)) {
    throw new Error('verifier returned invalid decisions payload');
  }
  return parsed as VerifyResultPayload;
}

export interface ApplyVerifyOptions {
  hasOpenPrevious?: boolean;
}

export interface ApplyVerifyResult {
  result: ModelReviewOutput;
  stats: VerifyStats;
}

/**
 * Applies verifier decisions to the first-pass review result.
 * Fail-open per candidate: missing or invalid decisions default to keeping the original finding.
 * When all first-pass findings are dropped and no earlier findings remain open, clears the stale
 * first-pass summary so `reviewBody` does not pair "No issues found" with a summary claiming bugs
 * were found; keeps the summary when earlier findings are still open (`hasOpenPrevious`).
 */
export function applyVerifyDecisions(
  parsed: ModelReviewOutput,
  verifyResult: VerifyResultPayload | null | undefined,
  candidates: readonly VerifyCandidate[],
  { hasOpenPrevious }: ApplyVerifyOptions = {},
): ApplyVerifyResult {
  const initialComments = Array.isArray(parsed?.comments) ? parsed.comments : [];
  const decisionsById = new Map<number, VerifyDecision>();
  for (const d of verifyResult?.decisions || []) {
    if (!d || typeof d !== 'object') continue;
    const id = Number(d.id);
    if (!Number.isInteger(id) || id < 1) continue;
    decisionsById.set(id, d);
  }

  const candByIndex = new Map<number, VerifyCandidate>(candidates.map(c => [c.index, c]));
  const nextComments: ModelComment[] = [];
  let kept = 0, downgraded = 0, dropped = 0, strippedSuggestions = 0, passthrough = 0;

  for (let i = 0; i < initialComments.length; i++) {
    const orig = initialComments[i];
    const cand = candByIndex.get(i);
    if (!cand) {
      nextComments.push(orig);
      passthrough++;
      continue;
    }
    const d = decisionsById.get(cand.id);
    const verdict = d?.verdict;
    if (verdict === 'drop') {
      dropped++;
      continue;
    }
    const dropSug = Boolean(d?.drop_suggestion) && typeof orig?.suggestion === 'string';
    if (verdict === 'downgrade') {
      const wasBlocking = orig?.severity !== 'note';
      const updated: ModelComment = { ...orig, severity: 'note', ...(dropSug ? { suggestion: null } : {}) };
      nextComments.push(updated);
      if (wasBlocking) downgraded++;
      else kept++;
      if (dropSug) strippedSuggestions++;
      continue;
    }
    // 'keep' or missing/unrecognized verdict -> fail-open keep.
    if (dropSug) {
      nextComments.push({ ...orig, suggestion: null });
      strippedSuggestions++;
    } else {
      nextComments.push(orig);
    }
    kept++;
  }

  const inferredOpenPrev = Array.isArray(parsed?.previous)
    && parsed.previous.some(p => !['fixed', 'withdrawn'].includes(p?.status ?? ''));
  const openPrevious = hasOpenPrevious !== undefined ? Boolean(hasOpenPrevious) : inferredOpenPrev;
  const allDropped = initialComments.length > 0 && nextComments.length === 0;
  const summary = allDropped && !openPrevious ? '' : String(parsed?.summary || '');
  const vNote = typeof verifyResult?.validation === 'string' ? verifyResult.validation.trim() : '';
  const baseVal = String(parsed?.validation || '').trim();
  const validation = vNote ? (baseVal ? `${baseVal}\nVerifier: ${vNote}` : `Verifier: ${vNote}`) : baseVal;

  return {
    result: { ...parsed, summary, comments: nextComments, validation },
    stats: { checked: candidates.length, kept, downgraded, dropped, strippedSuggestions, passthrough },
  };
}
