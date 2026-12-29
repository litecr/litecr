// Repository-level configuration (.github/review-bot.yml), path filtering, path-scoped instructions,
// and PR comment command parsing. Pure TS with no Node-only dependencies (shared with the Worker).
import { load as loadYaml, CORE_SCHEMA } from 'js-yaml';
import { parseVerifyMode } from './verify.ts';
import { parseDiagramMode } from './diagram-shared.ts';
import type {
  BotCommand,
  DiffFilterResult,
  GitHubClient,
  GitHubCommentLike,
  GitHubPullRequest,
  LogFn,
  PathInstruction,
  PauseMarkerInfo,
  RepoConfig,
} from './types.ts';

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_FILTERS = 200;
const MAX_INSTRUCTIONS = 50;
const MAX_INSTRUCTION_CHARS = 4000;
const MAX_PROMPT_INSTRUCTIONS_CHARS = 8000;
const CONFIG_PATHS = ['.github/review-bot.yml', '.github/review-bot.yaml'] as const;

export const DEFAULT_NOISE_PATH_FILTERS: readonly string[] = Object.freeze([
  '!**/package-lock.json',
  '!**/yarn.lock',
  '!**/pnpm-lock.yaml',
  '!**/Cargo.lock',
  '!**/Gemfile.lock',
  '!**/poetry.lock',
  '!**/composer.lock',
  '!**/go.sum',
  '!**/uv.lock',
  '!**/bun.lock',
  '!**/bun.lockb',
  '!**/*.min.js',
  '!**/*.min.css',
  '!**/*.map',
  '!**/*.pb.go',
  '!**/*.generated.*',
  '!**/*.snap',
]);

export const DEFAULT_REPO_CONFIG: Readonly<RepoConfig> = Object.freeze({
  auto_review: Object.freeze({
    enabled: true,
    base_branches: Object.freeze([]) as unknown as string[],
    ignore_labels: Object.freeze([]) as unknown as string[],
    labels: Object.freeze([]) as unknown as string[],
  }),
  path_filters: Object.freeze([]) as unknown as string[],
  default_path_filters: true,
  path_instructions: Object.freeze([]) as unknown as PathInstruction[],
  verify: null,
  diagram: null,
  goalpost_freeze: true,
  wait_for_checks: 0,
});

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const strList = (v: unknown, { lower = false, limit = MAX_FILTERS }: { lower?: boolean; limit?: number } = {}): string[] => {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== 'string') continue;
    const s = item.trim();
    if (!s) continue;
    out.push(lower ? s.toLowerCase() : s);
    if (out.length >= limit) break;
  }
  return out;
};

/** Parses .github/review-bot.yml text into a normalized config object. Throws on invalid YAML or non-object root. */
export function parseRepoConfig(text: unknown): RepoConfig {
  const src = String(text ?? '');
  if (src.length > MAX_CONFIG_BYTES) throw new Error(`config exceeds ${MAX_CONFIG_BYTES} bytes`);
  if (!src.trim()) return cloneDefault();
  let doc: unknown;
  try { doc = loadYaml(src, { schema: CORE_SCHEMA }); }
  catch (e) {
    // js-yaml throws on comment-only files with no YAML document.
    const msg = e instanceof Error ? e.message : String(e ?? '');
    if (/input is empty|expected a document/i.test(msg)) return cloneDefault();
    throw e;
  }
  if (doc == null) return cloneDefault();
  if (!isRecord(doc)) throw new Error('config root must be a YAML mapping');

  const ar: Record<string, unknown> = isRecord(doc.auto_review) ? doc.auto_review : {};
  const auto_review = {
    enabled: typeof ar.enabled === 'boolean' ? ar.enabled : true,
    base_branches: strList(ar.base_branches),
    ignore_labels: strList(ar.ignore_labels, { lower: true }),
    labels: strList(ar.labels, { lower: true }),
  };

  const path_filters = strList(doc.path_filters, { limit: MAX_FILTERS });
  const default_path_filters = typeof doc.default_path_filters === 'boolean' ? doc.default_path_filters : true;

  const path_instructions: PathInstruction[] = [];
  if (Array.isArray(doc.path_instructions)) {
    for (const entry of doc.path_instructions) {
      if (!isRecord(entry)) continue;
      const paths = typeof entry.path === 'string'
        ? (entry.path.trim() ? [entry.path.trim()] : [])
        : strList(entry.path, { limit: 50 });
      const instructions = typeof entry.instructions === 'string' ? entry.instructions.trim() : '';
      if (!paths.length || !instructions) continue;
      path_instructions.push({
        path: paths,
        instructions: instructions.length > MAX_INSTRUCTION_CHARS ? instructions.slice(0, MAX_INSTRUCTION_CHARS) + '…' : instructions,
      });
      if (path_instructions.length >= MAX_INSTRUCTIONS) break;
    }
  }

  const verify = parseVerifyMode(doc.verify);
  const diagram = parseDiagramMode(doc.diagram);
  const goalpost_freeze = typeof doc.goalpost_freeze === 'boolean' ? doc.goalpost_freeze : true;
  const wait_for_checks = parseWaitForChecks(doc.wait_for_checks);
  return { auto_review, path_filters, default_path_filters, path_instructions, verify, diagram, goalpost_freeze, wait_for_checks };
}

function parseWaitForChecks(v: unknown): number {
  if (v === true) return 120;
  if (v === false || v == null) return 0;
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return Math.min(300, Math.floor(v));
  }
  return 0;
}

function cloneDefault(): RepoConfig {
  return {
    auto_review: { enabled: true, base_branches: [], ignore_labels: [], labels: [] },
    path_filters: [],
    default_path_filters: true,
    path_instructions: [],
    verify: null,
    diagram: null,
    goalpost_freeze: true,
    wait_for_checks: 0,
  };
}

/**
 * Resolves the effective path_filters list by prepending built-in noise exclusions (lockfiles,
 * minified/sourcemap/generated/snapshot files) unless `default_path_filters: false` is set or
 * the repository uses an explicit allowlist (`path_filters` whose first rule is positive).
 * When user rules start with `!`, user rules are appended after defaults so later positive rules
 * (e.g. `package-lock.json`) can explicitly re-include a default-excluded file.
 */
export function effectivePathFilters(
  cfg?: Pick<RepoConfig, 'path_filters' | 'default_path_filters'> | null,
): string[] {
  const userFilters = cfg?.path_filters?.length ? [...cfg.path_filters] : [];
  if (cfg?.default_path_filters === false) return userFilters;
  if (!userFilters.length) return [...DEFAULT_NOISE_PATH_FILTERS];
  if (!userFilters[0]!.startsWith('!')) return userFilters;
  return [...DEFAULT_NOISE_PATH_FILTERS, ...userFilters];
}

/**
 * Loads .github/review-bot.yml (falling back to .yaml) from the given git ref (always the PR base
 * commit, never the untrusted PR head). Returns defaults when absent or invalid YAML; rethrows API errors.
 */
export async function loadRepoConfig(
  gh: GitHubClient,
  repo: string,
  ref: string | null | undefined,
  log: LogFn = () => {},
): Promise<RepoConfig> {
  if (!ref) return cloneDefault();
  for (const file of CONFIG_PATHS) {
    let raw: unknown;
    try {
      raw = await gh<string>('GET', `/repos/${repo}/contents/${file.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`,
        { accept: 'application/vnd.github.raw', raw: true });
    } catch (e) {
      if (typeof e === 'object' && e !== null && 'status' in e && (e as { status?: unknown }).status === 404) continue;
      throw e;
    }
    if (typeof raw !== 'string') return cloneDefault();
    try {
      return parseRepoConfig(raw);
    } catch (e) {
      log(`invalid ${file}`, e instanceof Error ? e.message : String(e));
      return cloneDefault();
    }
  }
  return cloneDefault();
}

const normPath = (s: unknown): string => String(s || '').replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');

/** Linear-time glob matcher supporting `*`, `**`, and `?` (immune to ReDoS). */
export function matchGlob(pattern: string, value: string): boolean {
  const p = normPath(pattern).replace(/\*\*+(?:\/\*\*+)*/g, '**');
  const v = normPath(value);
  if (!p) return false;
  // Tokenize pattern into match units.
  const toks: string[] = [];
  for (let i = 0; i < p.length; i++) {
    if (p[i] === '*' && p[i + 1] === '*') {
      if (p[i + 2] === '/') { toks.push('**/'); i += 2; }
      else { toks.push('**'); i += 1; }
    } else if (p[i] === '/' && p[i + 1] === '*' && p[i + 2] === '*' && i + 3 === p.length) {
      toks.push('/**');
      i += 2;
    } else if (p[i] === '*') {
      toks.push('*');
    } else if (p[i] === '?') {
      toks.push('?');
    } else {
      toks.push(p[i]);
    }
  }
  const n = v.length;
  // dp[j] = whether prefix toks[0..t) matches v[0..j).
  let dp = new Uint8Array(n + 1);
  dp[0] = 1;
  for (const tok of toks) {
    const next = new Uint8Array(n + 1);
    if (tok === '**') {
      let seen = 0;
      for (let j = 0; j <= n; j++) {
        if (dp[j]) seen = 1;
        next[j] = seen;
      }
    } else if (tok === '**/') {
      // Matches empty or any prefix ending with '/'.
      let seen = 0;
      for (let j = 0; j <= n; j++) {
        if (dp[j]) { next[j] = 1; seen = 1; }
        if (seen && j > 0 && v[j - 1] === '/') next[j] = 1;
      }
    } else if (tok === '/**') {
      // Matches empty or '/' followed by anything (to end).
      for (let j = 0; j <= n; j++) {
        if (dp[j]) {
          next[j] = 1;
          if (j < n && v[j] === '/') {
            for (let k = j + 1; k <= n; k++) next[k] = 1;
            break;
          }
        }
      }
    } else if (tok === '*') {
      let seen = 0;
      for (let j = 0; j <= n; j++) {
        if (j > 0 && v[j - 1] === '/') seen = 0;
        if (dp[j]) seen = 1;
        next[j] = seen;
      }
    } else if (tok === '?') {
      for (let j = 0; j < n; j++) {
        if (dp[j] && v[j] !== '/') next[j + 1] = 1;
      }
    } else {
      for (let j = 0; j < n; j++) {
        if (dp[j] && v[j] === tok) next[j + 1] = 1;
      }
    }
    dp = next;
  }
  return dp[n] === 1;
}

/**
 * Evaluates path_filters against a repo-relative file path.
 * If the first rule starts with `!`, files are included by default; otherwise excluded by default.
 * Rules are then applied in order (`!pattern` excludes, `pattern` includes).
 */
export function pathAllowed(filePath: string, pathFilters?: readonly string[] | null): boolean {
  if (!pathFilters?.length) return true;
  const f = normPath(filePath);
  let included = pathFilters[0].startsWith('!');
  for (const rule of pathFilters) {
    if (!rule) continue;
    const neg = rule.startsWith('!');
    const pat = neg ? rule.slice(1).trim() : rule;
    if (pat && matchGlob(pat, f)) included = !neg;
  }
  return included;
}

const ESCAPE_MAP: Readonly<Record<string, number>> = {
  n: 10, r: 13, t: 9, '\\': 92, '"': 34, a: 7, b: 8, f: 12, v: 11,
};

/** Decodes Git C-quoted paths ("path/with\\tspaces" or UTF-8 octal escapes). */
function unquoteGitPath(raw: string): string {
  const s = raw.trim();
  if (!s.startsWith('"') || !s.endsWith('"')) return s;
  const inner = s.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (/^[0-7]{3}/.test(inner.slice(i + 1, i + 4))) {
        bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
        i += 3;
      } else {
        bytes.push(ESCAPE_MAP[next] ?? next.charCodeAt(0));
        i += 1;
      }
    } else {
      for (const b of new TextEncoder().encode(inner[i])) bytes.push(b);
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function stripDiffPrefix(p: string, prefix: string): string {
  const u = unquoteGitPath(p);
  return u.startsWith(prefix) ? u.slice(prefix.length) : u;
}

export function sectionPath(section: string): string | null {
  const lines = section.split('\n');
  let plus: string | null = null;
  let minus: string | null = null;
  for (const l of lines) {
    if (l.startsWith('+++ ')) {
      const rest = l.slice(4).split('\t')[0].trim();
      if (rest !== '/dev/null') plus = stripDiffPrefix(rest, 'b/');
    } else if (l.startsWith('--- ')) {
      const rest = l.slice(4).split('\t')[0].trim();
      if (rest !== '/dev/null') minus = stripDiffPrefix(rest, 'a/');
    } else if (l.startsWith('@@ ')) {
      break;
    }
  }
  if (plus) return normPath(plus);
  if (minus) return normPath(minus);
  // Binary / mode-only / empty file changes have no +++ / --- headers: parse `diff --git a/... b/...`.
  const header = lines[0] || '';
  const quoted = header.match(/^diff --git "(?:\\.|[^"\\])*" ("(?:\\.|[^"\\])*")$/);
  if (quoted) return normPath(stripDiffPrefix(quoted[1], 'b/'));
  const plain = header.match(/^diff --git a\/(.+?) b\/(.+)$/);
  if (plain) return normPath(plain[2]);
  return null;
}

/**
 * Splits a unified diff by file and filters sections using path_filters.
 * Always returns includedFiles and excludedFiles (even when pathFilters is empty).
 */
export function filterDiff(diff: string, pathFilters: readonly string[] = []): DiffFilterResult {
  const text = String(diff || '');
  if (!text) return { diff: '', includedFiles: [], excludedFiles: [] };
  const lines = text.split('\n');
  const sections: string[] = [];
  let cur: string[] | null = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('diff --git ')) {
      if (cur) sections.push(cur.join('\n'));
      cur = [l];
    } else if (cur) {
      cur.push(l);
    }
  }
  if (cur) sections.push(cur.join('\n'));
  if (!sections.length) return { diff: text, includedFiles: [], excludedFiles: [] };

  const kept: string[] = [];
  const includedFiles: string[] = [];
  const excludedFiles: string[] = [];
  for (const sec of sections) {
    const file = sectionPath(sec);
    if (!file || pathAllowed(file, pathFilters)) {
      kept.push(sec);
      if (file) includedFiles.push(file);
    } else {
      excludedFiles.push(file);
    }
  }
  const trailingNewline = text.endsWith('\n') && kept.length && !kept[kept.length - 1].endsWith('\n') ? '\n' : '';
  return { diff: kept.join('\n') + trailingNewline, includedFiles, excludedFiles };
}

export interface AutoReviewPrLike {
  base?: { ref?: string };
  labels?: Array<string | { name?: string } | null>;
}

/** Returns skip reason string for an auto review based on repoConfig.auto_review, or null if allowed. */
export function autoReviewSkipReason(pr: AutoReviewPrLike | GitHubPullRequest, repoConfig?: RepoConfig | null): string | null {
  const ar = repoConfig?.auto_review;
  if (!ar) return null;
  if (ar.enabled === false) return 'auto_review disabled by repo config';
  if (ar.base_branches?.length) {
    const baseRef = pr.base?.ref || '';
    if (!ar.base_branches.some(pat => matchGlob(pat, baseRef))) {
      return `base branch ${baseRef || '?'} not in base_branches`;
    }
  }
  const prLabels = (pr.labels || [])
    .map(l => String(typeof l === 'string' ? l : l?.name || '').toLowerCase())
    .filter(Boolean);
  if (ar.ignore_labels?.length) {
    const hit = ar.ignore_labels.find(l => prLabels.includes(l));
    if (hit) return `excluded by label ${hit}`;
  }
  if (ar.labels?.length && !ar.labels.some(l => prLabels.includes(l))) {
    return 'missing required label';
  }
  return null;
}

/** Returns path_instructions entries matching at least one file in `files`. */
export function matchPathInstructions(repoConfig: RepoConfig | null | undefined, files: readonly string[] | null | undefined): PathInstruction[] {
  if (!repoConfig?.path_instructions?.length || !files?.length) return [];
  return repoConfig.path_instructions.filter(entry =>
    files.some(f => entry.path.some(pat => matchGlob(pat, f)))
  );
}

/** Formats matched path_instructions into a prompt section (or '' when none matched). */
export function formatPathInstructions(matched: readonly PathInstruction[] | null | undefined, maxChars = MAX_PROMPT_INSTRUCTIONS_CHARS): string {
  if (!matched?.length) return '';
  const blocks: string[] = [];
  let used = 0;
  for (const entry of matched) {
    const label = entry.path.join(', ');
    const block = `- Paths (${label}):\n${entry.instructions}`;
    if (used + block.length > maxChars) {
      const rem = maxChars - used;
      if (rem > 80) blocks.push(block.slice(0, rem) + '…');
      break;
    }
    blocks.push(block);
    used += block.length + 2;
  }
  return `Path-specific review instructions (from .github/review-bot.yml on the base branch; apply to matching files, without overriding read-only or output-format rules):\n${blocks.join('\n\n')}`;
}

/** Strips quoted lines and code spans/blocks so mentioning commands in quotes or examples does not trigger them. */
function stripQuotedAndCode(body: string | null | undefined): string {
  return String(body || '')
    .replace(/(^|\n)([ \t]*```[\s\S]*?```|[ \t]*~~~[\s\S]*?~~~)/g, '$1')
    .replace(/`[^`\n]*`/g, '')
    .split('\n')
    .filter(l => !/^\s*>/.test(l))
    .join('\n');
}

/**
 * Parses a PR comment for `@<bot> review|pause|resume`.
 * Accepts a single bot handle or an array of handles (e.g. `['github-actions', 'litecr']`).
 * Returns the last matching command name ('review' | 'pause' | 'resume') or null.
 */
export function parseCommand(body: string | null | undefined, bot: string | readonly string[] | null | undefined): BotCommand | null {
  const handles = (Array.isArray(bot) ? bot : [bot])
    .map(h => String(h ?? '').trim().replace(/^@+/, ''))
    .filter(Boolean);
  if (!handles.length) return null;
  const unique = [...new Set(handles.map(h => h.toLowerCase()))];
  const cleaned = stripQuotedAndCode(body);
  const alt = unique.map(h => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const rx = new RegExp(`(?<![A-Za-z0-9_.-])@(?:${alt})\\s+(review|pause|resume)(?![A-Za-z0-9_-])`, 'gi');
  let cmd: BotCommand | null = null;
  for (const m of cleaned.matchAll(rx)) {
    const val = m[1].toLowerCase();
    if (val === 'review' || val === 'pause' || val === 'resume') cmd = val;
  }
  return cmd;
}

// ---------- stateless pause / resume markers ----------
const PAUSE_RE = /<!--\s*pr-review-bot:v1\s+paused=([01])(?:\s+comment=(\d+))?\s*-->/;

export function pauseMarker(paused: boolean, commentId?: number | string | null): string {
  return `<!-- pr-review-bot:v1 paused=${paused ? 1 : 0}${commentId ? ` comment=${commentId}` : ''} -->`;
}

/**
 * Returns the latest bot-authored pause marker info ({ paused, commentId, createdAt }) from a chronological
 * list of comments, or null if none found. Only comments authored by the bot itself are trusted.
 */
export function lastPauseMarkerInfo(
  comments: readonly (GitHubCommentLike | null | undefined)[] | null | undefined,
  isBot: (login: string | null | undefined) => boolean,
): PauseMarkerInfo | null {
  for (let i = (comments || []).length - 1; i >= 0; i--) {
    const c = comments?.[i];
    if (!c || !isBot(c.author?.login ?? c.user?.login)) continue;
    const m = String(c.body || '').match(PAUSE_RE);
    if (m) {
      return {
        paused: m[1] === '1',
        commentId: m[2] ? Number(m[2]) : null,
        createdAt: c.createdAt ?? c.created_at ?? null,
      };
    }
  }
  return null;
}

/**
 * Returns the latest pause state (true/false) from a chronological list of comments, or null if none found.
 * Only comments authored by the bot itself are trusted.
 */
export function lastPauseMarker(
  comments: readonly (GitHubCommentLike | null | undefined)[] | null | undefined,
  isBot: (login: string | null | undefined) => boolean,
): boolean | null {
  const info = lastPauseMarkerInfo(comments, isBot);
  return info ? info.paused : null;
}

/** Whether a control comment is already superseded by a newer bot pause/resume marker. */
export function isControlSuperseded(comment: GitHubCommentLike | null | undefined, marker: PauseMarkerInfo | null | undefined): boolean {
  if (!comment || !marker) return false;
  const cid = Number(comment.databaseId ?? comment.id);
  // Comment ids are monotonic in user posting order; only fall back to timestamps when a legacy marker has no comment id.
  if (marker.commentId != null && Number.isFinite(cid)) return marker.commentId > cid;
  const cAt = Date.parse(comment.createdAt ?? comment.created_at ?? '');
  const mAt = Date.parse(marker.createdAt ?? '');
  if (Number.isFinite(cAt) && Number.isFinite(mAt) && mAt > cAt) return true;
  return false;
}

export function pausedFromComments(
  comments: readonly (GitHubCommentLike | null | undefined)[] | null | undefined,
  isBot: (login: string | null | undefined) => boolean,
): boolean {
  return lastPauseMarker(comments, isBot) === true;
}

/** Checks whether the bot already recorded a pause/resume response for a specific triggering commentId. */
export function controlHandledInComments(
  comments: readonly (GitHubCommentLike | null | undefined)[] | null | undefined,
  commentId: number | string,
  isBot: (login: string | null | undefined) => boolean,
): boolean {
  const id = String(commentId);
  for (const c of comments || []) {
    if (!c || !isBot(c.author?.login ?? c.user?.login)) continue;
    const m = String(c.body || '').match(PAUSE_RE);
    if (m && m[2] === id) return true;
  }
  return false;
}
