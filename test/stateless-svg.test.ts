import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSignedDiagramUrls,
  composeStatelessSvgComment,
  decodeStatelessSpec,
  encodeStatelessSpec,
  handleStatelessDiagramRequest,
  MAX_CAMO_SAFE_URL_BYTES,
  renderStatelessSvg,
  signDiagramPayload,
  STATELESS_DIAGRAM_SCHEMA,
  validateStatelessSpec,
  verifyDiagramSignature,
  type StatelessDiagramSpec,
} from '../core/stateless-svg.ts';
import { publishStatelessSvgDiagram } from '../worker/src/assets.ts';
import {
  advanceWorkerRunStage,
  type WorkerReviewConfig,
  type WorkerRunState,
} from '../worker/src/worker-runner.ts';
import type { LanguageModelInstance } from '../core/llm.ts';
import type { GitHubApp } from '../worker/src/github.ts';

function sampleArchSpec(): StatelessDiagramSpec {
  return {
    v: 1,
    kind: 'architecture',
    title: 'Worker Diagram Flow',
    groups: [
      { id: 'edge', label: 'Cloudflare Worker' },
      { id: 'gh', label: 'GitHub' },
    ],
    nodes: [
      { id: 'webhook', label: 'Webhook Entry', sub: 'worker/src/index.ts', group: 'edge', status: 'modified' },
      { id: 'hub', label: 'Hub DO', sub: 'worker/src/hub.ts', group: 'edge', status: 'modified' },
      { id: 'svg', label: '/diagram.svg', sub: 'stateless-svg.ts', group: 'edge', status: 'added' },
      { id: 'camo', label: 'GitHub Camo', sub: 'PR comment <picture>', group: 'gh', status: 'unchanged' },
    ],
    edges: [
      { from: 'webhook', to: 'hub', label: 'enqueue' },
      { from: 'hub', to: 'camo', label: 'signed URL' },
      { from: 'camo', to: 'svg', label: 'GET /diagram.svg', style: 'dashed' },
    ],
  };
}

function sampleSeqSpec(): StatelessDiagramSpec {
  return {
    v: 1,
    kind: 'sequence',
    title: 'Signed Diagram Fetch',
    participants: [
      { id: 'gh', label: 'GitHub Camo', status: 'unchanged' },
      { id: 'w', label: 'LiteCR Worker', status: 'added' },
    ],
    messages: [
      { from: 'gh', to: 'w', label: 'GET /diagram.svg?t=dark&g=...&s=...' },
      { from: 'w', to: 'gh', label: '200 image/svg+xml (immutable)', style: 'dashed' },
    ],
  };
}

test('encodeStatelessSpec / decodeStatelessSpec roundtrip and bomb protection', async () => {
  const spec = sampleArchSpec();
  const encoded = await encodeStatelessSpec(spec);
  assert.ok(encoded.length > 20 && encoded.length < 1200, `unexpected encoded length: ${encoded.length}`);

  const decoded = await decodeStatelessSpec(encoded);
  assert.equal(decoded.ok, true);
  if (decoded.ok) {
    assert.equal(decoded.spec.kind, 'architecture');
    assert.equal(decoded.spec.nodes?.length, 4);
    assert.equal(decoded.spec.edges?.length, 3);
  }

  // Oversized g parameter rejected before decompression
  const tooLong = await decodeStatelessSpec('A'.repeat(4100));
  assert.equal(tooLong.ok, false);

  // Decompression bomb (>24 KiB uncompressed JSON from highly compressible stream) rejected
  const bombPayload = JSON.stringify({ kind: 'architecture', title: 'A'.repeat(30_000), nodes: [], edges: [] });
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  await writer.write(new TextEncoder().encode(bombPayload));
  await writer.close();
  const compressed = new Uint8Array(await new Response(cs.readable).arrayBuffer());
  let bin = '';
  for (let i = 0; i < compressed.length; i++) bin += String.fromCharCode(compressed[i]!);
  const bombB64 = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  assert.ok(bombB64.length < 4096, 'bomb should be tiny when compressed');
  const bombRes = await decodeStatelessSpec(bombB64);
  assert.equal(bombRes.ok, false);
});

test('validateStatelessSpec rejects invalid specs and sanitizes bad references', () => {
  assert.equal(validateStatelessSpec(null).ok, false);
  assert.equal(validateStatelessSpec({ kind: 'architecture', title: 'Empty', nodes: [] }).ok, false);
  assert.equal(validateStatelessSpec({ kind: 'sequence', title: 'Short', participants: [{ id: 'a', label: 'A' }], messages: [] }).ok, false);

  const cleaned = validateStatelessSpec({
    kind: 'architecture',
    title: 'Clean Test',
    nodes: [
      { id: 'a', label: 'Node A', status: 'added' },
      { id: 'b', label: 'Node B' },
    ],
    edges: [
      { from: 'a', to: 'b', label: 'ok' },
      { from: 'a', to: 'missing', label: 'dropped' },
    ],
  });
  assert.equal(cleaned.ok, true);
  if (cleaned.ok) {
    assert.equal(cleaned.spec.edges?.length, 1);
  }

  // Null optional fields produced by strict structured-output providers must validate cleanly
  const nullableArch = validateStatelessSpec({
    v: 1,
    kind: 'architecture',
    title: 'Nullable Fields',
    groups: null,
    nodes: [
      { id: 'a', label: 'A', sub: null, kind: null, group: null, status: null },
      { id: 'b', label: 'B', sub: null, kind: null, group: null, status: null },
    ],
    edges: [{ from: 'a', to: 'b', label: null, style: null }],
    participants: null,
    messages: null,
  });
  assert.equal(nullableArch.ok, true);

  const nullableSeq = validateStatelessSpec({
    v: 1,
    kind: 'sequence',
    title: 'Nullable Sequence',
    groups: null,
    nodes: null,
    edges: null,
    participants: [
      { id: 'c', label: 'Client', sub: null, kind: null, status: null },
      { id: 's', label: 'Server', sub: null, kind: null, status: null },
    ],
    messages: [{ from: 'c', to: 's', label: 'GET /', style: null }],
  });
  assert.equal(nullableSeq.ok, true);
});

test('STATELESS_DIAGRAM_SCHEMA conforms to strict OpenAI/Anthropic structured-output rules', () => {
  const walk = (node: Record<string, unknown>, path: string) => {
    assert.equal('maxItems' in node, false, `${path} must not use maxItems`);
    const t = node.type;
    const isObject = t === 'object' || (Array.isArray(t) && t.includes('object'));
    if (isObject && node.properties && typeof node.properties === 'object') {
      assert.equal(node.additionalProperties, false, `${path} must set additionalProperties: false`);
      const propKeys = Object.keys(node.properties as Record<string, unknown>);
      const req = Array.isArray(node.required) ? node.required : [];
      for (const k of propKeys) {
        assert.ok(req.includes(k), `${path}.required must include "${k}"`);
        walk((node.properties as Record<string, Record<string, unknown>>)[k]!, `${path}.${k}`);
      }
    }
    if (node.items && typeof node.items === 'object') {
      walk(node.items as Record<string, unknown>, `${path}[]`);
    }
    if (Array.isArray(node.anyOf)) {
      node.anyOf.forEach((branch, idx) => {
        if (branch && typeof branch === 'object') walk(branch as Record<string, unknown>, `${path}.anyOf[${idx}]`);
      });
    }
  };
  walk(STATELESS_DIAGRAM_SCHEMA, 'STATELESS_DIAGRAM_SCHEMA');
});

test('HMAC signing verifies valid signatures and rejects tampering', async () => {
  const secret = 'test-signing-secret-123';
  const payload = await encodeStatelessSpec(sampleArchSpec());
  const sig = await signDiagramPayload(secret, payload);
  assert.equal(sig.length, 22); // 16 bytes base64url without padding

  assert.equal(await verifyDiagramSignature(secret, payload, sig), true);
  assert.equal(await verifyDiagramSignature(secret, payload + 'x', sig), false);
  assert.equal(await verifyDiagramSignature(secret, payload, sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A')), false);
  assert.equal(await verifyDiagramSignature('other-secret', payload, sig), false);
});

test('buildSignedDiagramUrls builds Camo-safe URLs and rejects oversized payloads', async () => {
  const res = await buildSignedDiagramUrls({
    workerOrigin: 'https://litecr.example.com/',
    secret: 'sec-1',
    spec: sampleArchSpec(),
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.ok(res.lightUrl.startsWith('https://litecr.example.com/diagram.svg?t=light&g='));
    assert.ok(res.darkUrl.startsWith('https://litecr.example.com/diagram.svg?t=dark&g='));
    assert.ok(res.lightUrl.length <= MAX_CAMO_SAFE_URL_BYTES);
    assert.ok(res.darkUrl.length <= MAX_CAMO_SAFE_URL_BYTES);
  }

  // Non-HTTPS origin rejected
  const badOrigin = await buildSignedDiagramUrls({
    workerOrigin: 'http://localhost:8787',
    secret: 'sec-1',
    spec: sampleArchSpec(),
  });
  assert.equal(badOrigin.ok, false);

  // Oversized origin pushing URL over MAX_CAMO_SAFE_URL_BYTES rejected
  const hugeOrigin = await buildSignedDiagramUrls({
    workerOrigin: 'https://' + 'a'.repeat(3100) + '.example.com',
    secret: 'sec-1',
    spec: sampleArchSpec(),
  });
  assert.equal(hugeOrigin.ok, false);
});

test('renderStatelessSvg renders light/dark architecture & sequence SVGs with XML escaping', () => {
  const arch: StatelessDiagramSpec = {
    ...sampleArchSpec(),
    title: 'XSS <script>alert(1)</script> & Quotes',
  };
  const lightSvg = renderStatelessSvg(arch, 'light');
  const darkSvg = renderStatelessSvg(arch, 'dark');

  for (const svg of [lightSvg, darkSvg]) {
    assert.ok(svg.startsWith('<svg '));
    assert.ok(svg.endsWith('</svg>'));
    assert.ok(!svg.includes('<script>'), 'script tag must be XML-escaped');
    assert.ok(svg.includes('&lt;script&gt;'));
    assert.ok(svg.includes('NEW'));
    assert.ok(svg.includes('MOD'));
  }
  assert.notEqual(lightSvg, darkSvg);

  const seqLight = renderStatelessSvg(sampleSeqSpec(), 'light');
  const seqDark = renderStatelessSvg(sampleSeqSpec(), 'dark');
  assert.ok(seqLight.includes('GitHub Camo'));
  assert.ok(seqDark.includes('LiteCR Worker'));
  assert.notEqual(seqLight, seqDark);
});

test('handleStatelessDiagramRequest serves immutable SVG on GET/HEAD and rejects bad requests', async () => {
  const secret = 'route-secret';
  const built = await buildSignedDiagramUrls({
    workerOrigin: 'https://litecr.example.com',
    secret,
    spec: sampleArchSpec(),
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;

  const getRes = await handleStatelessDiagramRequest(new Request(built.darkUrl, { method: 'GET' }), secret);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.equal(getRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
  assert.ok((getRes.headers.get('content-security-policy') || '').includes('sandbox'));
  const body = await getRes.text();
  assert.ok(body.startsWith('<svg '));

  const headRes = await handleStatelessDiagramRequest(new Request(built.lightUrl, { method: 'HEAD' }), secret);
  assert.equal(headRes.status, 200);
  assert.equal(await headRes.text(), '');

  // Tampered signature -> 403
  const badSigUrl = built.lightUrl.replace(/s=[^&]+$/, 's=AAAAAAAAAAAAAAAAAAAAAA');
  const badSigRes = await handleStatelessDiagramRequest(new Request(badSigUrl), secret);
  assert.equal(badSigRes.status, 403);

  // Invalid theme -> 400
  const badThemeUrl = built.lightUrl.replace('t=light', 't=sepia');
  const badThemeRes = await handleStatelessDiagramRequest(new Request(badThemeUrl), secret);
  assert.equal(badThemeRes.status, 400);

  // Missing secret -> 403
  const noSecretRes = await handleStatelessDiagramRequest(new Request(built.lightUrl), '');
  assert.equal(noSecretRes.status, 403);
});

test('composeStatelessSvgComment emits <picture> tags and publishStatelessSvgDiagram avoids contents:write', async () => {
  const comment = composeStatelessSvgComment({
    title: 'Architecture Update',
    summary: 'Adds stateless SVG rendering.',
    headSha: 'abcdef1234567890',
    views: [
      {
        id: 'arch',
        title: 'System Flow',
        caption: 'Light/dark adaptive SVG',
        collapsed: false,
        lightUrl: 'https://litecr.example.com/diagram.svg?t=light&g=abc&s=sig',
        darkUrl: 'https://litecr.example.com/diagram.svg?t=dark&g=abc&s=sig',
      },
    ],
  });
  assert.ok(comment.includes('<picture>'));
  assert.ok(comment.includes('prefers-color-scheme: dark'));
  assert.ok(comment.includes('prefers-color-scheme: light'));
  assert.ok(comment.includes('pr-review-bot:diagram'));

  let requestedPerms: Record<string, string> | undefined;
  let postedBody = '';
  const mockApp = {
    installationToken: async (_inst: number, _repo: string, _?: unknown, perms?: Record<string, string>) => {
      requestedPerms = perms;
      return { token: 'tok' };
    },
    request: async (method: string, url: string, opts?: { body?: { body?: string } }) => {
      if (method === 'GET' && url === '/repos/o/r/pulls/7') {
        return { state: 'open', head: { sha: 'abcdef1234567890' } };
      }
      if (method === 'GET' && url.includes('/issues/7/comments')) {
        return [];
      }
      if (method === 'POST' && url === '/repos/o/r/issues/7/comments') {
        postedBody = opts?.body?.body || '';
        return { id: 99, html_url: 'https://github.com/o/r/pull/7#issuecomment-99' };
      }
      throw new Error(`unexpected app request: ${method} ${url}`);
    },
  } as unknown as GitHubApp;

  const pub = await publishStatelessSvgDiagram({
    app: mockApp,
    inst: 1,
    repo: 'o/r',
    pr: 7,
    bot: 'sayu-bot[bot]',
    bundle: {
      title: 'Architecture Update',
      summary: 'Summary text',
      headSha: 'abcdef1234567890',
      views: [
        {
          id: 'arch',
          title: 'System Flow',
          lightUrl: 'https://litecr.example.com/diagram.svg?t=light&g=abc&s=sig',
          darkUrl: 'https://litecr.example.com/diagram.svg?t=dark&g=abc&s=sig',
        },
      ],
    },
  });
  assert.equal(pub.commentId, 99);
  assert.equal(requestedPerms?.pull_requests, 'write');
  assert.equal(requestedPerms?.issues, 'write');
  assert.equal(requestedPerms?.contents, undefined);
  assert.ok(postedBody.includes('<picture>'));
});

test('advanceWorkerRunStage generates stateless SVG when workerOrigin is configured and falls back to Mermaid otherwise', async () => {
  const makeMockModel = (responseJson: unknown): LanguageModelInstance => ({
    specificationVersion: 'v3',
    provider: 'mock',
    modelId: 'mock-model',
    supportedUrls: {},
    doGenerate: async () => ({
      content: [{ type: 'text', text: JSON.stringify(responseJson) }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 50, text: 50, reasoning: 0 },
      },
      warnings: [],
    }),
    doStream: async () => {
      throw new Error('not used');
    },
  } as unknown as LanguageModelInstance);

  const baseState: WorkerRunState = {
    taskId: 42,
    providerPath: 'worker',
    attempt: 1,
    stage: 'diagram',
    task: { id: 42, repo: 'o/r', pr: 42, headSha: 'deadbeef12345678', trigger: 'auto', verdicts: true },
    prepared: {
      pr: {
        number: 42,
        title: 'Add stateless SVG',
        body: '',
        state: 'open',
        head: { sha: 'deadbeef12345678', ref: 'feat/svg' },
        base: { sha: '00000000', ref: 'main' },
      },
      head: 'deadbeef12345678',
      repoConfig: {
        auto_review: { enabled: true, base_branches: [], ignore_labels: [], labels: [] },
        path_filters: [],
        path_instructions: [],
        verify: 'off',
        diagram: 'always',
      },
      previous: null,
      linkedIssues: [],
      startedAt: Date.now(),
    },
    diff: 'diff --git a/worker/src/index.ts b/worker/src/index.ts\n+route',
    changedFiles: [
      { path: 'core/stateless-svg.ts', additions: 120, deletions: 0 },
      { path: 'worker/src/index.ts', additions: 15, deletions: 2 },
    ],
    produced: { comments: [], summary: 'Looks good' },
    stages: { reviewMs: 10, verifyMs: 5, diagramMs: 0 },
  };

  const baseConfig: WorkerReviewConfig = {
    bot: 'sayu-bot',
    botLogin: 'sayu-bot[bot]',
    command: '@sayu-bot',
    authors: [],
    api: 'https://api.github.com',
    via: 'worker',
    model: 'openai:gpt-5-mini',
    maxDiffBytes: 100_000,
    maxSteps: 6,
    verifyMode: 'off',
    verifyModel: '',
    diagramMode: 'always',
    diagramModel: '',
    diagramsEnabled: true,
    workerOrigin: 'https://litecr.example.com',
    diagramSigningSecret: 'secret-key',
  };

  const dummyGh = {} as never;
  const dummyApp = {} as unknown as GitHubApp;

  // 1) With workerOrigin + signing secret -> statelessSvgBundle populated
  const svgOut = await advanceWorkerRunStage(baseState, {
    gh: dummyGh,
    app: dummyApp,
    inst: 1,
    config: baseConfig,
    modelEnv: {},
    modelOverride: makeMockModel({
      skip: false,
      title: 'Worker Diagram Flow',
      summary: 'Stateless SVG overview',
      diagrams: [{ id: 'arch', title: 'Architecture', spec: sampleArchSpec() }],
    }),
  });
  assert.equal(svgOut.done, false);
  if (!svgOut.done) {
    assert.equal(svgOut.state.stage, 'publish');
    assert.equal(svgOut.state.statelessSvgBundle?.views.length, 1);
    assert.equal(svgOut.state.mermaidBundle, undefined);
    assert.ok(svgOut.state.statelessSvgBundle?.views[0]?.darkUrl.includes('/diagram.svg?t=dark&'));
  }

  // 2) Without workerOrigin -> falls back to native Mermaid
  const mermaidOut = await advanceWorkerRunStage(baseState, {
    gh: dummyGh,
    app: dummyApp,
    inst: 1,
    config: { ...baseConfig, workerOrigin: undefined },
    modelEnv: {},
    modelOverride: makeMockModel({
      skip: false,
      title: 'Fallback Mermaid',
      summary: 'Mermaid overview',
      diagrams: [{ id: 'arch', title: 'Flow', code: 'flowchart LR\n  A[Webhook] --> B[Hub]' }],
    }),
  });
  assert.equal(mermaidOut.done, false);
  if (!mermaidOut.done) {
    assert.equal(mermaidOut.state.stage, 'publish');
    assert.equal(mermaidOut.state.statelessSvgBundle, undefined);
    assert.equal(mermaidOut.state.mermaidBundle?.diagrams.length, 1);
  }
});
