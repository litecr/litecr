// Stateless dynamic SVG diagram engine for Cloudflare Workers Free Plan.
// Encodes compact diagram specs into deflate-raw + base64url + HMAC-signed URLs served by
// GET /diagram.svg?t=light|dark&g=<encoded>&s=<sig> with zero storage and zero repo branch writes.
import { DIAGRAM_MARKER } from './diagram-shared.ts';
import type { GitHubPullRequest } from './types.ts';
import type { PromptPullRequest } from './prompt.ts';

export type StatelessTheme = 'light' | 'dark';
export type StatelessDiagramKind = 'architecture' | 'flow' | 'sequence';
export type StatelessNodeKind = 'service' | 'db' | 'queue' | 'client' | 'external' | 'module' | 'store' | 'worker';
export type StatelessChangeStatus = 'added' | 'modified' | 'removed' | 'unchanged';

export interface StatelessDiagramNode {
  id: string;
  label: string;
  sub?: string;
  kind?: StatelessNodeKind;
  group?: string;
  status?: StatelessChangeStatus;
}

export interface StatelessDiagramEdge {
  from: string;
  to: string;
  label?: string;
  style?: 'solid' | 'dashed';
}

export interface StatelessDiagramGroup {
  id: string;
  label: string;
}

export interface StatelessSequenceMessage {
  from: string;
  to: string;
  label: string;
  style?: 'solid' | 'dashed';
}

export interface StatelessDiagramSpec {
  v: 1;
  kind: StatelessDiagramKind;
  title: string;
  // For architecture / flow
  groups?: StatelessDiagramGroup[];
  nodes?: StatelessDiagramNode[];
  edges?: StatelessDiagramEdge[];
  // For sequence
  participants?: StatelessDiagramNode[];
  messages?: StatelessSequenceMessage[];
}

export interface StatelessDiagramItem {
  id: string;
  title: string;
  caption?: string | null;
  collapsed?: boolean;
  spec: StatelessDiagramSpec;
}

export interface StatelessDiagramBundle {
  skip: boolean;
  skip_reason?: string | null;
  title: string;
  summary: string;
  headSha: string;
  diagrams: StatelessDiagramItem[];
}

export interface StatelessRenderedView {
  id: string;
  title: string;
  caption?: string | null;
  collapsed?: boolean;
  lightUrl: string;
  darkUrl: string;
}

// Strict bounds to keep CPU < 2ms on Free Plan and prevent decompression bombs / Camo truncation.
export const MAX_ENCODED_G_CHARS = 4096;
export const MAX_DECODED_JSON_BYTES = 24 * 1024;
export const MAX_CAMO_SAFE_URL_BYTES = 3200; // GitHub Camo hex-encodes URLs (~2x), staying safely under 8KB.
export const MAX_DIAGRAM_NODES = 32;
export const MAX_DIAGRAM_EDGES = 60;
export const MAX_DIAGRAM_GROUPS = 10;
export const MAX_SEQUENCE_PARTICIPANTS = 10;
export const MAX_SEQUENCE_MESSAGES = 36;
export const MAX_STATELESS_VIEWS = 2;

const ALLOWED_KINDS = new Set<StatelessDiagramKind>(['architecture', 'flow', 'sequence']);
const ALLOWED_NODE_KINDS = new Set<StatelessNodeKind>(['service', 'db', 'queue', 'client', 'external', 'module', 'store', 'worker']);
const ALLOWED_STATUSES = new Set<StatelessChangeStatus>(['added', 'modified', 'removed', 'unchanged']);
const SIGN_DOMAIN = 'litecr-stateless-diagram-v1:';
const enc = new TextEncoder();
const dec = new TextDecoder();

export const STATELESS_DIAGRAM_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['skip', 'skip_reason', 'title', 'summary', 'diagrams'],
  properties: {
    skip: { type: 'boolean', description: 'True when the PR does not warrant a diagram.' },
    skip_reason: { type: ['string', 'null'] },
    title: { type: 'string', description: 'Short descriptive title for the PR visual overview.' },
    summary: { type: 'string', description: '1-2 sentence architectural summary of what changed.' },
    diagrams: {
      type: 'array',
      description: `Up to ${MAX_STATELESS_VIEWS} diagrams.`,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'caption', 'collapsed', 'spec'],
        properties: {
          id: { type: 'string', description: 'Short slug id (e.g. "architecture", "request-flow").' },
          title: { type: 'string' },
          caption: { type: ['string', 'null'] },
          collapsed: { type: 'boolean' },
          spec: {
            type: 'object',
            additionalProperties: false,
            required: ['v', 'kind', 'title', 'groups', 'nodes', 'edges', 'participants', 'messages'],
            properties: {
              v: { type: 'integer', enum: [1] },
              kind: { type: 'string', enum: ['architecture', 'flow', 'sequence'] },
              title: { type: 'string' },
              groups: {
                type: ['array', 'null'],
                description: `Optional groups (up to ${MAX_DIAGRAM_GROUPS}) for architecture/flow; null when unused.`,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['id', 'label'],
                  properties: {
                    id: { type: 'string' },
                    label: { type: 'string' },
                  },
                },
              },
              nodes: {
                type: ['array', 'null'],
                description: `Nodes (up to ${MAX_DIAGRAM_NODES}) for architecture/flow; null for sequence.`,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['id', 'label', 'sub', 'kind', 'group', 'status'],
                  properties: {
                    id: { type: 'string' },
                    label: { type: 'string' },
                    sub: { type: ['string', 'null'] },
                    kind: { type: ['string', 'null'], enum: ['service', 'db', 'queue', 'client', 'external', 'module', 'store', 'worker', null] },
                    group: { type: ['string', 'null'] },
                    status: { type: ['string', 'null'], enum: ['added', 'modified', 'removed', 'unchanged', null] },
                  },
                },
              },
              edges: {
                type: ['array', 'null'],
                description: `Directed edges (up to ${MAX_DIAGRAM_EDGES}) for architecture/flow; null for sequence.`,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['from', 'to', 'label', 'style'],
                  properties: {
                    from: { type: 'string' },
                    to: { type: 'string' },
                    label: { type: ['string', 'null'] },
                    style: { type: ['string', 'null'], enum: ['solid', 'dashed', null] },
                  },
                },
              },
              participants: {
                type: ['array', 'null'],
                description: `Participants (up to ${MAX_SEQUENCE_PARTICIPANTS}) for sequence; null for architecture/flow.`,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['id', 'label', 'sub', 'kind', 'status'],
                  properties: {
                    id: { type: 'string' },
                    label: { type: 'string' },
                    sub: { type: ['string', 'null'] },
                    kind: { type: ['string', 'null'], enum: ['service', 'db', 'queue', 'client', 'external', 'module', 'store', 'worker', null] },
                    status: { type: ['string', 'null'], enum: ['added', 'modified', 'removed', 'unchanged', null] },
                  },
                },
              },
              messages: {
                type: ['array', 'null'],
                description: `Messages (up to ${MAX_SEQUENCE_MESSAGES}) for sequence; null for architecture/flow.`,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['from', 'to', 'label', 'style'],
                  properties: {
                    from: { type: 'string' },
                    to: { type: 'string' },
                    label: { type: 'string' },
                    style: { type: ['string', 'null'], enum: ['solid', 'dashed', null] },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const pad = input.length % 4 === 0 ? '' : '='.repeat(4 - (input.length % 4));
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/') + pad;
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function readStreamCapped(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`decompressed payload exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

export async function encodeStatelessSpec(spec: StatelessDiagramSpec): Promise<string> {
  const jsonBytes = enc.encode(JSON.stringify(spec));
  if (jsonBytes.byteLength > MAX_DECODED_JSON_BYTES) {
    throw new Error(`diagram spec exceeds ${MAX_DECODED_JSON_BYTES} bytes`);
  }
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  const writePromise = writer.write(jsonBytes).then(() => writer.close());
  const compressedPromise = readStreamCapped(cs.readable, MAX_DECODED_JSON_BYTES);
  const [, compressed] = await Promise.all([writePromise, compressedPromise]);
  return bytesToBase64Url(compressed);
}

export async function decodeStatelessSpec(encoded: string): Promise<{ ok: true; spec: StatelessDiagramSpec } | { ok: false; error: string }> {
  if (!encoded || encoded.length > MAX_ENCODED_G_CHARS) {
    return { ok: false, error: 'encoded diagram payload is empty or too large' };
  }
  const compressed = base64UrlToBytes(encoded);
  if (!compressed) return { ok: false, error: 'invalid base64url payload' };
  let rawBytes: Uint8Array;
  try {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    const writePromise = writer.write(new Uint8Array(compressed)).then(() => writer.close()).catch(() => {});
    rawBytes = await readStreamCapped(ds.readable, MAX_DECODED_JSON_BYTES);
    await writePromise;
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'failed to decompress payload' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(dec.decode(rawBytes));
  } catch {
    return { ok: false, error: 'invalid JSON in diagram payload' };
  }
  return validateStatelessSpec(parsed);
}

function cleanText(raw: unknown, maxLen: number): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function cleanId(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .slice(0, 40);
}

export function validateStatelessSpec(input: unknown): { ok: true; spec: StatelessDiagramSpec } | { ok: false; error: string } {
  if (!input || typeof input !== 'object') return { ok: false, error: 'spec must be an object' };
  const raw = input as Record<string, unknown>;
  const kind = String(raw.kind || '').trim() as StatelessDiagramKind;
  if (!ALLOWED_KINDS.has(kind)) return { ok: false, error: `unsupported diagram kind: ${kind || '(empty)'}` };
  const title = cleanText(raw.title, 90);
  if (!title) return { ok: false, error: 'diagram title is required' };

  if (kind === 'sequence') {
    const rawParts = Array.isArray(raw.participants) ? raw.participants : [];
    const rawMsgs = Array.isArray(raw.messages) ? raw.messages : [];
    if (rawParts.length < 2 || rawParts.length > MAX_SEQUENCE_PARTICIPANTS) {
      return { ok: false, error: `sequence diagram needs 2..${MAX_SEQUENCE_PARTICIPANTS} participants` };
    }
    if (rawMsgs.length < 1 || rawMsgs.length > MAX_SEQUENCE_MESSAGES) {
      return { ok: false, error: `sequence diagram needs 1..${MAX_SEQUENCE_MESSAGES} messages` };
    }
    const seen = new Set<string>();
    const participants: StatelessDiagramNode[] = [];
    for (const p of rawParts) {
      if (!p || typeof p !== 'object') continue;
      const rec = p as Record<string, unknown>;
      const id = cleanId(rec.id);
      const label = cleanText(rec.label, 36);
      if (!id || !label || seen.has(id)) continue;
      seen.add(id);
      const nodeKind = ALLOWED_NODE_KINDS.has(rec.kind as StatelessNodeKind) ? (rec.kind as StatelessNodeKind) : undefined;
      const status = ALLOWED_STATUSES.has(rec.status as StatelessChangeStatus) ? (rec.status as StatelessChangeStatus) : undefined;
      const sub = cleanText(rec.sub, 36) || undefined;
      participants.push({ id, label, ...(sub ? { sub } : {}), ...(nodeKind ? { kind: nodeKind } : {}), ...(status ? { status } : {}) });
    }
    if (participants.length < 2) return { ok: false, error: 'sequence diagram has fewer than 2 valid participants' };
    const messages: StatelessSequenceMessage[] = [];
    for (const m of rawMsgs) {
      if (!m || typeof m !== 'object') continue;
      const rec = m as Record<string, unknown>;
      const from = cleanId(rec.from);
      const to = cleanId(rec.to);
      const label = cleanText(rec.label, 64);
      if (!seen.has(from) || !seen.has(to) || !label) continue;
      const style = rec.style === 'dashed' ? 'dashed' : undefined;
      messages.push({ from, to, label, ...(style ? { style } : {}) });
    }
    if (!messages.length) return { ok: false, error: 'sequence diagram has no valid messages' };
    return { ok: true, spec: { v: 1, kind: 'sequence', title, participants, messages } };
  }

  // architecture | flow
  const rawNodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  const rawEdges = Array.isArray(raw.edges) ? raw.edges : [];
  const rawGroups = Array.isArray(raw.groups) ? raw.groups : [];
  if (rawNodes.length < 2 || rawNodes.length > MAX_DIAGRAM_NODES) {
    return { ok: false, error: `${kind} diagram needs 2..${MAX_DIAGRAM_NODES} nodes` };
  }
  const groupIds = new Set<string>();
  const groups: StatelessDiagramGroup[] = [];
  for (const g of rawGroups.slice(0, MAX_DIAGRAM_GROUPS)) {
    if (!g || typeof g !== 'object') continue;
    const rec = g as Record<string, unknown>;
    const id = cleanId(rec.id);
    const label = cleanText(rec.label, 42);
    if (!id || !label || groupIds.has(id)) continue;
    groupIds.add(id);
    groups.push({ id, label });
  }

  const nodeIds = new Set<string>();
  const nodes: StatelessDiagramNode[] = [];
  for (const n of rawNodes) {
    if (!n || typeof n !== 'object') continue;
    const rec = n as Record<string, unknown>;
    const id = cleanId(rec.id);
    const label = cleanText(rec.label, 38);
    if (!id || !label || nodeIds.has(id)) continue;
    nodeIds.add(id);
    const nodeKind = ALLOWED_NODE_KINDS.has(rec.kind as StatelessNodeKind) ? (rec.kind as StatelessNodeKind) : undefined;
    const status = ALLOWED_STATUSES.has(rec.status as StatelessChangeStatus) ? (rec.status as StatelessChangeStatus) : undefined;
    const group = rec.group ? cleanId(rec.group) : undefined;
    const sub = cleanText(rec.sub, 42) || undefined;
    nodes.push({
      id,
      label,
      ...(sub ? { sub } : {}),
      ...(nodeKind ? { kind: nodeKind } : {}),
      ...(group && groupIds.has(group) ? { group } : {}),
      ...(status ? { status } : {}),
    });
  }
  if (nodes.length < 2) return { ok: false, error: `${kind} diagram has fewer than 2 valid nodes` };

  const edges: StatelessDiagramEdge[] = [];
  for (const e of rawEdges.slice(0, MAX_DIAGRAM_EDGES)) {
    if (!e || typeof e !== 'object') continue;
    const rec = e as Record<string, unknown>;
    const from = cleanId(rec.from);
    const to = cleanId(rec.to);
    if (!nodeIds.has(from) || !nodeIds.has(to)) continue;
    const label = cleanText(rec.label, 36) || undefined;
    const style = rec.style === 'dashed' ? 'dashed' : undefined;
    edges.push({ from, to, ...(label ? { label } : {}), ...(style ? { style } : {}) });
  }
  return {
    ok: true,
    spec: {
      v: 1,
      kind,
      title,
      ...(groups.length ? { groups } : {}),
      nodes,
      edges,
    },
  };
}

export async function signDiagramPayload(secret: string, encodedG: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(SIGN_DOMAIN + encodedG)));
  // 16 bytes (128 bits) -> 22 base64url chars: compact for Camo URLs while cryptographically strong.
  return bytesToBase64Url(sig.subarray(0, 16));
}

export async function verifyDiagramSignature(secret: string, encodedG: string, providedSig: string): Promise<boolean> {
  if (!secret || !encodedG || !providedSig) return false;
  const expected = await signDiagramPayload(secret, encodedG);
  if (expected.length !== providedSig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ providedSig.charCodeAt(i);
  return diff === 0;
}

export async function buildSignedDiagramUrls(opts: {
  workerOrigin: string;
  secret: string;
  spec: StatelessDiagramSpec;
}): Promise<{ ok: true; lightUrl: string; darkUrl: string; encodedBytes: number } | { ok: false; reason: string }> {
  const origin = String(opts.workerOrigin || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^/\s]+$/i.test(origin)) {
    return { ok: false, reason: 'workerOrigin must be an https:// origin' };
  }
  if (!opts.secret) return { ok: false, reason: 'missing signing secret' };
  const validated = validateStatelessSpec(opts.spec);
  if (!validated.ok) return { ok: false, reason: validated.error };

  const g = await encodeStatelessSpec(validated.spec);
  if (g.length > MAX_ENCODED_G_CHARS) {
    return { ok: false, reason: `encoded payload length ${g.length} exceeds ${MAX_ENCODED_G_CHARS}` };
  }
  const s = await signDiagramPayload(opts.secret, g);
  const lightUrl = `${origin}/diagram.svg?t=light&g=${g}&s=${s}`;
  const darkUrl = `${origin}/diagram.svg?t=dark&g=${g}&s=${s}`;
  const maxUrlBytes = Math.max(enc.encode(lightUrl).byteLength, enc.encode(darkUrl).byteLength);
  if (maxUrlBytes > MAX_CAMO_SAFE_URL_BYTES) {
    return { ok: false, reason: `URL length ${maxUrlBytes} exceeds GitHub Camo safe limit ${MAX_CAMO_SAFE_URL_BYTES}` };
  }
  return { ok: true, lightUrl, darkUrl, encodedBytes: g.length };
}

// ---------- Deterministic Pure-Memory SVG Renderer ----------

interface Palette {
  bg: string;
  bgSubtle: string;
  cardBg: string;
  cardBorder: string;
  groupBg: string;
  groupBorder: string;
  groupText: string;
  text: string;
  textMuted: string;
  edge: string;
  edgeLabelBg: string;
  edgeLabelText: string;
  accent: string;
  kindAccents: Record<StatelessNodeKind, { fill: string; stroke: string; badge: string }>;
  statusBadges: Record<StatelessChangeStatus, { stroke: string; pillBg: string; pillText: string; label: string }>;
}

const LIGHT_PALETTE: Palette = {
  bg: '#ffffff',
  bgSubtle: '#f6f8fa',
  cardBg: '#ffffff',
  cardBorder: '#d0d7de',
  groupBg: '#f6f8fa',
  groupBorder: '#d0d7de',
  groupText: '#57606a',
  text: '#1f2328',
  textMuted: '#656d76',
  edge: '#6e7781',
  edgeLabelBg: '#ffffff',
  edgeLabelText: '#57606a',
  accent: '#0969da',
  kindAccents: {
    service: { fill: '#ddf4ff', stroke: '#0969da', badge: '#0969da' },
    worker: { fill: '#fff1e5', stroke: '#bc4c00', badge: '#bc4c00' },
    db: { fill: '#fbefff', stroke: '#8250df', badge: '#8250df' },
    store: { fill: '#fbefff', stroke: '#8250df', badge: '#8250df' },
    queue: { fill: '#fff8c5', stroke: '#9a6700', badge: '#9a6700' },
    client: { fill: '#dafbe1', stroke: '#1a7f37', badge: '#1a7f37' },
    external: { fill: '#eaeef2', stroke: '#57606a', badge: '#57606a' },
    module: { fill: '#f6f8fa', stroke: '#57606a', badge: '#57606a' },
  },
  statusBadges: {
    added: { stroke: '#1a7f37', pillBg: '#dafbe1', pillText: '#116329', label: 'NEW' },
    modified: { stroke: '#9a6700', pillBg: '#fff8c5', pillText: '#7d4e00', label: 'MOD' },
    removed: { stroke: '#cf222e', pillBg: '#ffebe9', pillText: '#a40e26', label: 'DEL' },
    unchanged: { stroke: '#d0d7de', pillBg: '#f6f8fa', pillText: '#57606a', label: '' },
  },
};

const DARK_PALETTE: Palette = {
  bg: '#0d1117',
  bgSubtle: '#161b22',
  cardBg: '#161b22',
  cardBorder: '#30363d',
  groupBg: '#121820',
  groupBorder: '#30363d',
  groupText: '#8b949e',
  text: '#e6edf3',
  textMuted: '#8b949e',
  edge: '#8b949e',
  edgeLabelBg: '#0d1117',
  edgeLabelText: '#adbac7',
  accent: '#58a6ff',
  kindAccents: {
    service: { fill: '#12263a', stroke: '#58a6ff', badge: '#58a6ff' },
    worker: { fill: '#2c1e12', stroke: '#f0883e', badge: '#f0883e' },
    db: { fill: '#261b3a', stroke: '#bc8cff', badge: '#bc8cff' },
    store: { fill: '#261b3a', stroke: '#bc8cff', badge: '#bc8cff' },
    queue: { fill: '#2c2410', stroke: '#d29922', badge: '#d29922' },
    client: { fill: '#122b1b', stroke: '#3fb950', badge: '#3fb950' },
    external: { fill: '#21262d', stroke: '#8b949e', badge: '#8b949e' },
    module: { fill: '#1c2128', stroke: '#8b949e', badge: '#8b949e' },
  },
  statusBadges: {
    added: { stroke: '#3fb950', pillBg: '#122b1b', pillText: '#56d364', label: 'NEW' },
    modified: { stroke: '#d29922', pillBg: '#2c2410', pillText: '#e3b341', label: 'MOD' },
    removed: { stroke: '#f85149', pillBg: '#301417', pillText: '#ff7b72', label: 'DEL' },
    unchanged: { stroke: '#30363d', pillBg: '#21262d', pillText: '#8b949e', label: '' },
  },
};

function escXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(1, maxChars - 1)) + '…';
}

function renderSequenceSvg(spec: StatelessDiagramSpec, pal: Palette): string {
  const parts = spec.participants || [];
  const msgs = spec.messages || [];
  const colW = 172;
  const colGap = 24;
  const padX = 36;
  const headerH = 56;
  const boxH = 48;
  const topY = headerH + 14;
  const rowH = 44;
  const width = Math.max(540, padX * 2 + parts.length * colW + Math.max(0, parts.length - 1) * colGap);
  const startMsgY = topY + boxH + 30;
  const bottomY = startMsgY + msgs.length * rowH + 28;
  const height = bottomY + 24;

  const cx = new Map<string, number>();
  parts.forEach((p, idx) => {
    cx.set(p.id, padX + idx * (colW + colGap) + colW / 2);
  });

  const out: string[] = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escXml(spec.title)}">`,
    `<defs>`,
    `<marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${pal.edge}"/></marker>`,
    `</defs>`,
    `<style>`,
    `text { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; }`,
    `.mono { font-family: ui-monospace, SFMono-Regular, SF Mono, Menlo, Consolas, monospace; }`,
    `</style>`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="${pal.bg}" stroke="${pal.cardBorder}"/>`,
    `<text x="${padX}" y="34" font-size="16" font-weight="600" fill="${pal.text}">${escXml(truncateText(spec.title, 72))}</text>`,
    `<line x1="${padX}" y1="${headerH - 4}" x2="${width - padX}" y2="${headerH - 4}" stroke="${pal.cardBorder}" stroke-opacity="0.7"/>`,
  );

  // Lifelines
  for (const p of parts) {
    const x = cx.get(p.id)!;
    out.push(`<line x1="${x}" y1="${topY + boxH}" x2="${x}" y2="${bottomY}" stroke="${pal.cardBorder}" stroke-width="1.5" stroke-dasharray="5 5"/>`);
  }

  // Participant header boxes
  for (const p of parts) {
    const x = cx.get(p.id)! - colW / 2;
    const accent = pal.kindAccents[p.kind || 'service'];
    const st = p.status && p.status !== 'unchanged' ? pal.statusBadges[p.status] : null;
    const border = st ? st.stroke : accent.stroke;
    out.push(
      `<rect x="${x}" y="${topY}" width="${colW}" height="${boxH}" rx="8" fill="${pal.cardBg}" stroke="${border}" stroke-width="${st ? 1.8 : 1.3}"/>`,
      `<rect x="${x}" y="${topY}" width="5" height="${boxH}" rx="2.5" fill="${border}"/>`,
      `<text x="${x + colW / 2 + 2}" y="${topY + (p.sub ? 21 : 29)}" text-anchor="middle" font-size="12.5" font-weight="600" fill="${pal.text}">${escXml(truncateText(p.label, 20))}</text>`,
    );
    if (p.sub) {
      out.push(`<text x="${x + colW / 2 + 2}" y="${topY + 37}" text-anchor="middle" font-size="10.5" fill="${pal.textMuted}">${escXml(truncateText(p.sub, 24))}</text>`);
    }
  }

  // Messages
  msgs.forEach((m, i) => {
    const y = startMsgY + i * rowH;
    const x1 = cx.get(m.from)!;
    const x2 = cx.get(m.to)!;
    const dash = m.style === 'dashed' ? ' stroke-dasharray="5 4"' : '';
    if (x1 === x2) {
      const loopW = 42;
      out.push(
        `<path d="M ${x1} ${y - 8} H ${x1 + loopW} V ${y + 10} H ${x1 + 4}" fill="none" stroke="${pal.edge}" stroke-width="1.5"${dash} marker-end="url(#arrow)"/>`,
        `<text x="${x1 + loopW + 6}" y="${y + 4}" font-size="11.5" fill="${pal.text}">${escXml(truncateText(m.label, 36))}</text>`,
      );
    } else {
      const dir = x2 > x1 ? 1 : -1;
      const sx = x1 + dir * 4;
      const ex = x2 - dir * 6;
      const midX = (x1 + x2) / 2;
      const labelTxt = truncateText(m.label, 42);
      const pillW = Math.min(Math.abs(x2 - x1) - 16, Math.max(48, labelTxt.length * 6.6 + 14));
      out.push(
        `<line x1="${sx}" y1="${y}" x2="${ex}" y2="${y}" stroke="${pal.edge}" stroke-width="1.5"${dash} marker-end="url(#arrow)"/>`,
        `<rect x="${midX - pillW / 2}" y="${y - 20}" width="${pillW}" height="17" rx="4" fill="${pal.edgeLabelBg}" fill-opacity="0.94"/>`,
        `<text x="${midX}" y="${y - 8}" text-anchor="middle" font-size="11.5" fill="${pal.edgeLabelText}">${escXml(labelTxt)}</text>`,
      );
    }
  });

  out.push(`</svg>`);
  return out.join('');
}

function renderGraphSvg(spec: StatelessDiagramSpec, pal: Palette): string {
  const nodes = spec.nodes || [];
  const edges = spec.edges || [];
  const groups = spec.groups || [];

  // 1. Assign topological layers (Kahn's algorithm, cycle-safe).
  const indeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of nodes) {
    indeg.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const e of edges) {
    if (e.from === e.to) continue;
    adj.get(e.from)!.push(e.to);
    indeg.set(e.to, (indeg.get(e.to) || 0) + 1);
  }

  const layer = new Map<string, number>();
  const queue: string[] = [];
  for (const n of nodes) {
    if ((indeg.get(n.id) || 0) === 0) {
      layer.set(n.id, 0);
      queue.push(n.id);
    }
  }
  let qi = 0;
  while (qi < queue.length) {
    const u = queue[qi++]!;
    const lu = layer.get(u) || 0;
    for (const v of adj.get(u) || []) {
      layer.set(v, Math.max(layer.get(v) || 0, lu + 1));
      const d = (indeg.get(v) || 1) - 1;
      indeg.set(v, d);
      if (d === 0) queue.push(v);
    }
  }
  // Remaining nodes (if cycles exist) placed on the next available layer.
  let maxLayer = 0;
  for (const l of layer.values()) if (l > maxLayer) maxLayer = l;
  for (const n of nodes) {
    if (!layer.has(n.id)) layer.set(n.id, Math.min(maxLayer + 1, 6));
  }

  const columns = new Map<number, StatelessDiagramNode[]>();
  for (const n of nodes) {
    const l = layer.get(n.id) || 0;
    const arr = columns.get(l) || [];
    arr.push(n);
    columns.set(l, arr);
  }
  const layerKeys = [...columns.keys()].sort((a, b) => a - b);

  // Sort nodes inside each layer by group id so grouped nodes cluster vertically.
  const groupOrder = new Map<string, number>();
  groups.forEach((g, idx) => groupOrder.set(g.id, idx));
  for (const k of layerKeys) {
    columns.get(k)!.sort((a, b) => {
      const ga = a.group ? (groupOrder.get(a.group) ?? 999) : 999;
      const gb = b.group ? (groupOrder.get(b.group) ?? 999) : 999;
      return ga - gb;
    });
  }

  const nodeW = 196;
  const nodeH = 62;
  const colGap = 64;
  const rowGap = 28;
  const padX = 38;
  const headerH = 58;
  const topPad = headerH + 34;
  const bottomPad = 36;

  const maxRows = Math.max(1, ...layerKeys.map(k => columns.get(k)!.length));
  const contentW = layerKeys.length * nodeW + Math.max(0, layerKeys.length - 1) * colGap;
  const contentH = maxRows * nodeH + Math.max(0, maxRows - 1) * rowGap;
  const width = Math.max(580, padX * 2 + contentW);
  const height = topPad + contentH + bottomPad;

  const pos = new Map<string, { x: number; y: number }>();
  layerKeys.forEach((lk, ci) => {
    const colNodes = columns.get(lk)!;
    const colH = colNodes.length * nodeH + Math.max(0, colNodes.length - 1) * rowGap;
    const startY = topPad + Math.round((contentH - colH) / 2);
    const x = padX + ci * (nodeW + colGap);
    colNodes.forEach((n, ri) => {
      pos.set(n.id, { x, y: startY + ri * (nodeH + rowGap) });
    });
  });

  // Legend when any node carries a diff change status.
  const hasDiffStatus = nodes.some(n => n.status && n.status !== 'unchanged');

  const out: string[] = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escXml(spec.title)}">`,
    `<defs>`,
    `<marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${pal.edge}"/></marker>`,
    `</defs>`,
    `<style>`,
    `text { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; }`,
    `</style>`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="${pal.bg}" stroke="${pal.cardBorder}"/>`,
    `<text x="${padX}" y="35" font-size="16" font-weight="600" fill="${pal.text}">${escXml(truncateText(spec.title, 66))}</text>`,
  );

  if (hasDiffStatus) {
    const legendItems: Array<{ status: StatelessChangeStatus; xOff: number }> = [
      { status: 'added', xOff: 162 },
      { status: 'modified', xOff: 108 },
      { status: 'removed', xOff: 54 },
    ];
    for (const item of legendItems) {
      const b = pal.statusBadges[item.status];
      const lx = width - padX - item.xOff;
      out.push(
        `<rect x="${lx}" y="19" width="46" height="20" rx="10" fill="${b.pillBg}" stroke="${b.stroke}" stroke-width="1"/>`,
        `<text x="${lx + 23}" y="32.5" text-anchor="middle" font-size="10" font-weight="600" fill="${b.pillText}">${b.label}</text>`,
      );
    }
  }
  out.push(`<line x1="${padX}" y1="${headerH - 4}" x2="${width - padX}" y2="${headerH - 4}" stroke="${pal.cardBorder}" stroke-opacity="0.7"/>`);

  // Group bounding containers
  for (const g of groups) {
    const members = nodes.filter(n => n.group === g.id);
    if (!members.length) continue;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const m of members) {
      const p = pos.get(m.id)!;
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x + nodeW > maxX) maxX = p.x + nodeW;
      if (p.y + nodeH > maxY) maxY = p.y + nodeH;
    }
    const gx = minX - 14;
    const gy = minY - 26;
    const gw = maxX - minX + 28;
    const gh = maxY - minY + 40;
    out.push(
      `<rect x="${gx}" y="${gy}" width="${gw}" height="${gh}" rx="10" fill="${pal.groupBg}" stroke="${pal.groupBorder}" stroke-dasharray="4 3"/>`,
      `<text x="${gx + 12}" y="${gy + 16}" font-size="11" font-weight="600" fill="${pal.groupText}">${escXml(truncateText(g.label, 34))}</text>`,
    );
  }

  // Edges (cubic Bezier curves)
  for (const e of edges) {
    const p1 = pos.get(e.from);
    const p2 = pos.get(e.to);
    if (!p1 || !p2) continue;
    const dash = e.style === 'dashed' ? ' stroke-dasharray="5 4"' : '';

    if (e.from === e.to) {
      const sx = p1.x + nodeW;
      const sy = p1.y + nodeH / 2 - 8;
      out.push(
        `<path d="M ${sx} ${sy} C ${sx + 34} ${sy - 16}, ${sx + 34} ${sy + 32}, ${sx + 2} ${sy + 16}" fill="none" stroke="${pal.edge}" stroke-width="1.5"${dash} marker-end="url(#arrow)"/>`,
      );
      continue;
    }

    let pathD: string;
    let lx: number;
    let ly: number;

    if (p2.x > p1.x) {
      const x1 = p1.x + nodeW;
      const y1 = p1.y + nodeH / 2;
      const x2 = p2.x - 3;
      const y2 = p2.y + nodeH / 2;
      const dx = Math.max(24, (x2 - x1) * 0.48);
      pathD = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      lx = (x1 + x2) / 2;
      ly = (y1 + y2) / 2 - 6;
    } else if (p2.x < p1.x) {
      // Back-edge routed cleanly slightly below/above nodes
      const x1 = p1.x;
      const y1 = p1.y + nodeH / 2;
      const x2 = p2.x + nodeW + 3;
      const y2 = p2.y + nodeH / 2;
      const arc = 26;
      pathD = `M ${x1} ${y1} C ${x1 - arc} ${y1 + arc}, ${x2 + arc} ${y2 + arc}, ${x2} ${y2}`;
      lx = (x1 + x2) / 2;
      ly = Math.max(y1, y2) + 22;
    } else {
      // Same column vertical edge
      const down = p2.y > p1.y;
      const x1 = p1.x + nodeW / 2;
      const y1 = down ? p1.y + nodeH : p1.y;
      const x2 = p2.x + nodeW / 2;
      const y2 = down ? p2.y - 3 : p2.y + nodeH + 3;
      pathD = `M ${x1} ${y1} L ${x2} ${y2}`;
      lx = x1 + 8;
      ly = (y1 + y2) / 2;
    }

    out.push(`<path d="${pathD}" fill="none" stroke="${pal.edge}" stroke-width="1.5"${dash} marker-end="url(#arrow)"/>`);
    if (e.label) {
      const txt = truncateText(e.label, 24);
      const pw = Math.max(36, txt.length * 6.3 + 12);
      out.push(
        `<rect x="${lx - pw / 2}" y="${ly - 11}" width="${pw}" height="16" rx="4" fill="${pal.edgeLabelBg}" fill-opacity="0.94"/>`,
        `<text x="${lx}" y="${ly + 1}" text-anchor="middle" font-size="10.5" fill="${pal.edgeLabelText}">${escXml(txt)}</text>`,
      );
    }
  }

  // Nodes
  for (const n of nodes) {
    const p = pos.get(n.id)!;
    const accent = pal.kindAccents[n.kind || 'module'];
    const st = n.status && n.status !== 'unchanged' ? pal.statusBadges[n.status] : null;
    const border = st ? st.stroke : pal.cardBorder;
    const barColor = st ? st.stroke : accent.stroke;
    const hasSub = Boolean(n.sub);

    out.push(
      `<rect x="${p.x}" y="${p.y}" width="${nodeW}" height="${nodeH}" rx="9" fill="${pal.cardBg}" stroke="${border}" stroke-width="${st ? 1.8 : 1.2}"/>`,
      `<rect x="${p.x}" y="${p.y}" width="5" height="${nodeH}" rx="2.5" fill="${barColor}"/>`,
      `<text x="${p.x + 15}" y="${p.y + (hasSub ? 25 : 35)}" font-size="12.5" font-weight="600" fill="${pal.text}">${escXml(truncateText(n.label, st ? 19 : 24))}</text>`,
    );
    if (hasSub) {
      out.push(`<text x="${p.x + 15}" y="${p.y + 44}" font-size="10.5" fill="${pal.textMuted}">${escXml(truncateText(n.sub!, 28))}</text>`);
    }
    if (st) {
      const bx = p.x + nodeW - 42;
      const by = p.y + 8;
      out.push(
        `<rect x="${bx}" y="${by}" width="34" height="16" rx="8" fill="${st.pillBg}"/>`,
        `<text x="${bx + 17}" y="${by + 11.5}" text-anchor="middle" font-size="9" font-weight="700" fill="${st.pillText}">${st.label}</text>`,
      );
    }
  }

  out.push(`</svg>`);
  return out.join('');
}

export function renderStatelessSvg(spec: StatelessDiagramSpec, theme: StatelessTheme = 'light'): string {
  const pal = theme === 'dark' ? DARK_PALETTE : LIGHT_PALETTE;
  if (spec.kind === 'sequence') return renderSequenceSvg(spec, pal);
  return renderGraphSvg(spec, pal);
}

// ---------- Prompt & PR Comment Composer ----------

export function buildStatelessDiagramPrompt({
  bot,
  repo,
  pr,
  head,
  diff,
  reviewSummary,
}: {
  bot: string;
  repo: string;
  pr: GitHubPullRequest | PromptPullRequest;
  head: string;
  diff: string;
  reviewSummary?: string;
}): string {
  return `You are ${bot}, generating a crisp, accurate visual architecture diagram for GitHub pull request ${repo}#${pr.number}: "${pr.title}" (head ${head}).

Produce a JSON object matching the schema with 1-2 compact diagrams (skip: true only if the PR has no meaningful architectural or control-flow change).
Rules:
- Use "architecture" or "flow" for component/data-flow changes (2-14 nodes, optional groups, concise edges).
- Use "sequence" for multi-step request/protocol interactions (2-6 participants, 2-14 messages).
- Mark nodes changed by this PR with status: "added", "modified", or "removed" (leave unchanged context nodes as "unchanged").
- Keep labels concise (2-5 words) and grounded in real symbols/files from the diff.
- Generate directly from the diff and review summary without inventing symbols.
${reviewSummary ? `\nReview summary:\n${reviewSummary}\n` : ''}
<diff>
${diff.slice(0, 60_000)}
</diff>
`;
}

export function composeStatelessSvgComment(opts: {
  title: string;
  summary: string;
  headSha: string;
  views: StatelessRenderedView[];
}): string {
  const shortSha = (opts.headSha || '').slice(0, 7);
  const parts: string[] = [
    DIAGRAM_MARKER,
    `<!-- pr-review-bot:diagram-rev head=${opts.headSha} format=stateless-svg -->`,
    `## ${opts.title || 'PR Architecture Diagram'}`,
    '',
  ];
  if (opts.summary) {
    parts.push(opts.summary.trim(), '');
  }
  for (const view of opts.views) {
    const safeTitle = (view.title || 'Diagram').replace(/\r?\n/g, ' ').trim();
    const picture = [
      '<picture>',
      `  <source media="(prefers-color-scheme: dark)" srcset="${view.darkUrl}">`,
      `  <source media="(prefers-color-scheme: light)" srcset="${view.lightUrl}">`,
      `  <img alt="${escXml(safeTitle)}" src="${view.lightUrl}">`,
      '</picture>',
    ].join('\n');

    if (view.collapsed) {
      parts.push(`<details>`, `<summary>${escXml(safeTitle)}</summary>`, '');
      if (view.caption) parts.push(view.caption.trim(), '');
      parts.push(picture, '', `</details>`, '');
    } else {
      parts.push(`### ${safeTitle}`, '');
      if (view.caption) parts.push(view.caption.trim(), '');
      parts.push(picture, '');
    }
  }
  parts.push(`<sub>Generated for \`${shortSha}\` · stateless Worker SVG (no repository branch created).</sub>`);
  return parts.join('\n').trim() + '\n';
}

export async function handleStatelessDiagramRequest(req: Request, secret: string): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response('method not allowed', { status: 405 });
  }
  const url = new URL(req.url);
  const g = url.searchParams.get('g') || '';
  const sig = url.searchParams.get('s') || '';
  const rawTheme = (url.searchParams.get('t') || 'light').toLowerCase();
  if (rawTheme !== 'light' && rawTheme !== 'dark') {
    return new Response('invalid theme', { status: 400 });
  }
  if (!secret || !g || !sig || !(await verifyDiagramSignature(secret, g, sig))) {
    return new Response('forbidden', { status: 403 });
  }
  const decoded = await decodeStatelessSpec(g);
  if (!decoded.ok) {
    return new Response(decoded.error, { status: 400 });
  }
  const svg = renderStatelessSvg(decoded.spec, rawTheme as StatelessTheme);
  return new Response(req.method === 'HEAD' ? null : svg, {
    status: 200,
    headers: {
      'content-type': 'image/svg+xml; charset=utf-8',
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    },
  });
}
