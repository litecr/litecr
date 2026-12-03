// Pure TS diagram configuration, validation, SVG safety checks, and sticky PR comment rendering.
// Shared between Node runners and the Cloudflare Worker (no Node-only dependencies).
import type {
  DiagramAsset,
  DiagramBundle,
  DiagramImagePair,
  DiagramMode,
  DiagramSection,
  DiagramStatChip,
  DiagramStats,
  RepoConfig,
} from './types.ts';

export const DIAGRAM_MODES: readonly DiagramMode[] = ['off', 'auto', 'always'];
export const DIAGRAM_MARKER = '<!-- pr-review-bot:v1 diagram -->';
export const DEFAULT_DIAGRAM_BRANCH = 'pr-review-bot-assets';
export const DIAGRAM_BRANCH_MARKER = '.pr-review-bot-assets';
export const MAX_DIAGRAM_ASSETS = 12;
export const MAX_SVG_BYTES = 512 * 1024;
export const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;
export const MAX_DIAGRAM_SECTIONS = 6;

const RESERVED_BRANCHES = new Set(['main', 'master', 'head', 'develop', 'dev', 'trunk', 'release']);
const SAFE_ASSET_RE = /^[a-z0-9][a-z0-9._-]{0,90}\.svg$/i;
const FORBIDDEN_SVG_RE = /<script\b|<foreignobject\b|<iframe\b|<object\b|<embed\b|<applet\b|<meta\b|<link\b|javascript\s*:|vbscript\s*:|\son[a-z]+\s*=|(?:xlink:)?href\s*=\s*["']\s*(?:https?:|\/\/|data:(?!image\/svg))/i;

const enc = new TextEncoder();
export const utf8Bytes = (s: unknown): number => enc.encode(String(s ?? '')).length;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Parses a diagram mode value (`false|off` -> 'off', `true|on|auto` -> 'auto', `always` -> 'always'). */
export function parseDiagramMode(v: unknown): DiagramMode | null {
  if (v === false) return 'off';
  if (v === true) return 'auto';
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  if (!s) return null;
  if (['off', 'false', '0', 'no'].includes(s)) return 'off';
  if (['auto', 'on', 'true', '1', 'yes'].includes(s)) return 'auto';
  if (s === 'always') return 'always';
  return null;
}

/** Parses the Worker-level DIAGRAMS feature switch ('off' by default, 'on'/'true'/'1' enables). */
export function parseDiagramFlag(v: unknown): boolean {
  const raw = String(v ?? '').trim().toLowerCase();
  if (!raw || ['off', 'false', '0', 'no'].includes(raw)) return false;
  if (['on', 'true', '1', 'yes'].includes(raw)) return true;
  throw new Error('DIAGRAMS must be on or off');
}

export interface ResolveDiagramModeArgs {
  config?: { diagram?: unknown } | null;
  repoConfig?: Pick<RepoConfig, 'diagram'> | { diagram?: unknown } | null;
  task?: { diagrams?: boolean } | null;
}

/**
 * Resolves the effective diagram mode for a task.
 * Worker must advertise `task.diagrams: true` (DIAGRAMS=on); otherwise diagrams stay off.
 * Per-repo `.github/review-bot.yml` (`diagram`) overrides runner `REVIEW_DIAGRAM`.
 */
export function resolveDiagramMode({ config, repoConfig, task }: ResolveDiagramModeArgs = {}): DiagramMode {
  if (!task?.diagrams) return 'off';
  const repoMode = parseDiagramMode(repoConfig?.diagram);
  if (repoMode) return repoMode;
  return parseDiagramMode(config?.diagram) || 'off';
}

/** Validates an orphan asset branch name, rejecting unsafe refs and common default branches. */
export function validateDiagramBranch(name: unknown): string {
  const b = String(name ?? '').trim();
  if (!b) throw new Error('DIAGRAM_BRANCH cannot be empty');
  if (b.length > 120) throw new Error('DIAGRAM_BRANCH is too long');
  if (!/^[A-Za-z0-9._/-]+$/.test(b)) throw new Error(`invalid DIAGRAM_BRANCH: ${b}`);
  if (b.startsWith('/') || b.endsWith('/') || b.startsWith('.') || b.endsWith('.') || b.startsWith('refs/') || b.includes('//') || b.includes('..') || b.includes('@{') || b.endsWith('.lock')) {
    throw new Error(`invalid DIAGRAM_BRANCH: ${b}`);
  }
  const segments = b.split('/');
  if (segments.some(seg => !seg || seg.startsWith('.') || seg.endsWith('.') || seg.endsWith('.lock'))) {
    throw new Error(`invalid DIAGRAM_BRANCH: ${b}`);
  }
  if (RESERVED_BRANCHES.has(b.toLowerCase())) {
    throw new Error(`DIAGRAM_BRANCH cannot be a reserved default branch name: ${b}`);
  }
  return b;
}

export function isSafeAssetName(name: unknown): name is string {
  return typeof name === 'string' && SAFE_ASSET_RE.test(name) && !name.includes('..');
}

/** Validates that a string is a self-contained SVG without scripts, event handlers, foreignObject, or external links. */
export function isSafeSvg(svg: unknown): svg is string {
  if (typeof svg !== 'string') return false;
  const trimmed = svg.trim();
  if (!trimmed) return false;
  if (utf8Bytes(trimmed) > MAX_SVG_BYTES) return false;
  const start = trimmed.startsWith('<?xml') ? trimmed.replace(/^<\?xml[^?]*\?>\s*/i, '') : trimmed;
  if (!/^<svg[\s>]/i.test(start) || !/<\/svg>$/i.test(trimmed)) return false;
  if (FORBIDDEN_SVG_RE.test(trimmed)) return false;
  return true;
}

export type DiagramValidationResult =
  | { ok: true; value: DiagramBundle }
  | { ok: false; error: string };

/** Validates a diagram bundle returned by a runner before committing to the orphan branch. */
export function validateDiagramBundle(diagram: unknown): DiagramValidationResult {
  if (!isRecord(diagram)) {
    return { ok: false, error: 'diagram payload must be an object' };
  }
  const title = typeof diagram.title === 'string' ? diagram.title.trim().slice(0, 200) : '';
  const summary = typeof diagram.summary === 'string' ? diagram.summary.trim().slice(0, 1000) : '';
  const head = typeof diagram.head === 'string' ? diagram.head.trim() : '';
  if (!title) return { ok: false, error: 'diagram title is required' };
  if (!/^[0-9a-f]{7,64}$/i.test(head)) return { ok: false, error: 'diagram head sha is invalid' };

  if (!Array.isArray(diagram.assets) || !diagram.assets.length || diagram.assets.length > MAX_DIAGRAM_ASSETS) {
    return { ok: false, error: `diagram must include 1..${MAX_DIAGRAM_ASSETS} SVG assets` };
  }

  const assets: DiagramAsset[] = [];
  const names = new Set<string>();
  let totalBytes = 0;
  for (const item of diagram.assets) {
    if (!isRecord(item)) return { ok: false, error: 'invalid asset entry' };
    if (!isSafeAssetName(item.name)) return { ok: false, error: `unsafe asset name: ${String(item.name)}` };
    if (names.has(item.name)) return { ok: false, error: `duplicate asset name: ${item.name}` };
    if (!isSafeSvg(item.svg)) return { ok: false, error: `unsafe or invalid SVG: ${item.name}` };
    const bytes = utf8Bytes(item.svg);
    totalBytes += bytes;
    if (totalBytes > MAX_BUNDLE_BYTES) return { ok: false, error: `diagram bundle exceeds ${MAX_BUNDLE_BYTES} bytes` };
    names.add(item.name);
    assets.push({ name: item.name, svg: item.svg });
  }

  const checkPair = (pair: unknown, label: string): { value: DiagramImagePair; error?: undefined } | { error: string; value?: undefined } => {
    if (!isRecord(pair)) return { error: `${label} is missing` };
    if (typeof pair.light !== 'string' || !names.has(pair.light)) return { error: `${label}.light references unknown asset` };
    if (pair.dark != null && (typeof pair.dark !== 'string' || !names.has(pair.dark))) return { error: `${label}.dark references unknown asset` };
    const width = typeof pair.width === 'number' && Number.isInteger(pair.width) && pair.width >= 100 && pair.width <= 4000 ? pair.width : undefined;
    const alt = typeof pair.alt === 'string' && pair.alt.trim() ? pair.alt.trim().slice(0, 200) : title;
    const dark = typeof pair.dark === 'string' ? pair.dark : undefined;
    return {
      value: {
        alt,
        light: pair.light,
        ...(dark ? { dark } : {}),
        ...(width ? { width } : {}),
      },
    };
  };

  const heroCheck = checkPair(diagram.hero, 'hero');
  if (heroCheck.error !== undefined) return { ok: false, error: heroCheck.error };

  const sections: DiagramSection[] = [];
  if (Array.isArray(diagram.sections)) {
    for (const sec of diagram.sections.slice(0, MAX_DIAGRAM_SECTIONS)) {
      if (!isRecord(sec)) continue;
      const secTitle = typeof sec.title === 'string' ? sec.title.trim().slice(0, 120) : '';
      if (!secTitle) continue;
      const p = checkPair(sec, `section(${secTitle})`);
      if (p.error !== undefined) return { ok: false, error: p.error };
      sections.push({
        title: secTitle,
        ...(typeof sec.summary === 'string' && sec.summary.trim() ? { summary: sec.summary.trim().slice(0, 400) } : {}),
        open: sec.open === true,
        ...p.value,
      });
    }
  }

  const stats = normalizeStats(diagram.stats);
  return {
    ok: true,
    value: { head, title, summary, stats, hero: heroCheck.value, sections, assets },
  };
}

function normalizeStats(raw: unknown): DiagramStats | null {
  if (!isRecord(raw)) return null;
  const filesChanged = typeof raw.filesChanged === 'number' && Number.isInteger(raw.filesChanged) && raw.filesChanged >= 0 ? raw.filesChanged : undefined;
  const additions = typeof raw.additions === 'number' && Number.isInteger(raw.additions) && raw.additions >= 0 ? raw.additions : undefined;
  const deletions = typeof raw.deletions === 'number' && Number.isInteger(raw.deletions) && raw.deletions >= 0 ? raw.deletions : undefined;
  const chips: DiagramStatChip[] = [];
  if (Array.isArray(raw.chips)) {
    for (const c of raw.chips) {
      if (isRecord(c) && typeof c.label === 'string' && typeof c.value === 'string' && c.label.trim() && c.value.trim()) {
        chips.push({ label: c.label.trim().slice(0, 40), value: c.value.trim().slice(0, 40) });
        if (chips.length >= 6) break;
      }
    }
  }
  if (filesChanged === undefined && additions === undefined && deletions === undefined && !chips.length) return null;
  return { filesChanged, additions, deletions, chips };
}

/** Escapes HTML and defangs GitHub `@mention` / `#issue` sigils so untrusted diff prose cannot page or cross-link. */
export function safeHtmlText(value: unknown): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/pr-review-bot:v1/gi, 'pr-review-bot\u200b:v1')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replace(/([@#])(?=[\w-])/g, '$1&#8203;');
}

function escapeAttr(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Derives the GitHub web origin from an API base URL (supports github.com and GitHub Enterprise Server). */
export function webBaseFromApi(api?: string): string {
  const raw = String(api || 'https://api.github.com').trim();
  try {
    const u = new URL(raw);
    if (u.hostname.toLowerCase() === 'api.github.com') return 'https://github.com';
    const basePath = u.pathname.replace(/\/api\/v3\/?$/i, '').replace(/\/+$/, '');
    return `${u.origin}${basePath}`;
  } catch {
    return 'https://github.com';
  }
}

export interface AssetUrlContext {
  webBase?: string;
  repo: string;
  branch: string;
  pr: number;
}

/** Builds a private-repo-safe GitHub raw URL pointing into the orphan asset branch (`pr-<N>/<file>`). */
export function assetRawUrl({ webBase = 'https://github.com', repo, branch, pr, name }: AssetUrlContext & { name: string }): string {
  const base = String(webBase || 'https://github.com').replace(/\/+$/, '');
  const encodedBranch = String(branch).split('/').map(encodeURIComponent).join('/');
  return `${base}/${repo}/raw/${encodedBranch}/pr-${pr}/${encodeURIComponent(name)}`;
}

function renderPicture(pair: DiagramImagePair, ctx: AssetUrlContext): string {
  const lightUrl = escapeAttr(assetRawUrl({ ...ctx, name: pair.light }));
  const widthAttr = pair.width ? ` width="${pair.width}"` : '';
  const img = `<img alt="${safeHtmlText(pair.alt)}" src="${lightUrl}"${widthAttr}>`;
  if (!pair.dark) return `<a href="${lightUrl}">${img}</a>`;
  const darkUrl = escapeAttr(assetRawUrl({ ...ctx, name: pair.dark }));
  // Single line inside <a> avoids a stray underline rendered by GitHub Markdown around multi-line anchors.
  return `<a href="${lightUrl}"><picture><source media="(prefers-color-scheme: dark)" srcset="${darkUrl}">${img}</picture></a>`;
}

function renderStatsLine(stats: DiagramStats | null): string {
  if (!stats) return '';
  const chips: string[] = [];
  if (stats.filesChanged !== undefined) chips.push(`${stats.filesChanged} ${stats.filesChanged === 1 ? 'file' : 'files'}`);
  if (stats.additions !== undefined) chips.push(`+${stats.additions}`);
  if (stats.deletions !== undefined) chips.push(`−${stats.deletions}`);
  for (const c of stats.chips || []) chips.push(`${c.label} ${c.value}`);
  if (!chips.length) return '';
  return `<p>${chips.map(c => `<code>${safeHtmlText(c)}</code>`).join(' · ')}</p>`;
}

export interface ComposeDiagramCommentArgs {
  diagram: DiagramBundle;
  repo: string;
  pr: number;
  head?: string;
  branch: string;
  webBase?: string;
}

/** Composes the sticky PR comment body for a validated diagram bundle. */
export function composeDiagramComment({
  diagram,
  repo,
  pr,
  head,
  branch,
  webBase = 'https://github.com',
}: ComposeDiagramCommentArgs): string {
  const urlCtx: AssetUrlContext = { webBase, repo, branch, pr };
  const short = String(head || diagram.head || '').slice(0, 7);
  const blocks: string[] = [
    DIAGRAM_MARKER,
    `<h3>${safeHtmlText(diagram.title)}</h3>`,
  ];
  if (diagram.summary) blocks.push(`<p>${safeHtmlText(diagram.summary)}</p>`);
  const stats = renderStatsLine(diagram.stats);
  if (stats) blocks.push(stats);
  blocks.push(renderPicture(diagram.hero, urlCtx));

  for (const sec of diagram.sections || []) {
    const inner = [
      sec.summary ? `<p>${safeHtmlText(sec.summary)}</p>` : '',
      renderPicture(sec, urlCtx),
    ].filter(Boolean);
    blocks.push([
      `<details${sec.open ? ' open' : ''}>`,
      `<summary><b>${safeHtmlText(sec.title)}</b></summary>`,
      '',
      ...inner.flatMap(p => [p, '']),
      '</details>',
    ].join('\n'));
  }

  blocks.push(`<sub>Updated for <code>${safeHtmlText(short)}</code> · assets on orphan branch <code>${safeHtmlText(branch)}</code></sub>`);
  return blocks.join('\n\n') + '\n';
}
