import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DIAGRAM_MARKER,
  DIAGRAM_BRANCH_MARKER,
  DEFAULT_DIAGRAM_BRANCH,
  parseDiagramFlag,
  parseDiagramMode,
  resolveDiagramMode,
  validateDiagramBranch,
  isSafeSvg,
  validateDiagramBundle,
  composeDiagramComment,
  webBaseFromApi,
  assetRawUrl,
} from '../core/diagram-shared.js';
import {
  ARCHIFY_SCHEMAS_DIR,
  stageArchifySchemas,
  buildDiagramPrompt,
  buildDiagramRepairPrompt,
  isMaterialDiff,
  preflightDiagram,
  computeDiagramBudgetMs,
  renderDiagramBundle,
  isRecoverableDiagramError,
  formatDiagramDiagnostics,
} from '../core/diagram.js';
import { loadConfig } from '../core/config.js';
import { parseRepoConfig } from '../core/repo-config.js';
import { runTask } from '../core/review.js';
import { settings } from '../worker/src/util.js';
import { GitHubApp } from '../worker/src/github.js';
import { publishDiagram } from '../worker/src/assets.js';
import { startSelfHosted } from '../runner/self-hosted.js';
import { BOT, makeGitRemote, startFakeGitHub } from './fake-github.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = path.join(here, 'fake-claude.mjs');

const SAMPLE_HEAD = 'a'.repeat(40);
const SAMPLE_HEAD_2 = 'b'.repeat(40);

function sampleArchView() {
  return {
    id: 'architecture',
    title: 'Architecture',
    caption: 'Splits token validation from billing webhooks.',
    type: 'architecture',
    collapsed: false,
    story_only: false,
    diagram_json: JSON.stringify({
      schema_version: 1,
      diagram_type: 'architecture',
      meta: { title: 'Auth & Billing Architecture', output: 'architecture.html' },
      layout: { mode: 'auto' },
      components: [
        { id: 'gateway', type: 'frontend', label: 'API Gateway', sublabel: 'src/gateway.js', change: 'modified' },
        { id: 'auth', type: 'security', label: 'Token Verifier', sublabel: 'src/auth.js', change: 'added' },
        { id: 'billing', type: 'backend', label: 'Billing Handler', sublabel: 'src/billing.js', change: 'modified' },
      ],
      connections: [
        { from: 'gateway', to: 'auth', label: 'verifies', change: 'added' },
        { from: 'gateway', to: 'billing', label: 'routes', change: 'modified' },
      ],
    }),
  };
}

function sampleSeqView() {
  return {
    id: 'webhook-flow',
    title: 'Webhook Ingestion',
    caption: 'Runtime verification and dispatch sequence.',
    type: 'sequence',
    collapsed: true,
    story_only: false,
    diagram_json: JSON.stringify({
      schema_version: 1,
      diagram_type: 'sequence',
      meta: { title: 'Webhook Ingestion', output: 'webhook-flow.html' },
      participants: [
        { id: 'gateway', type: 'frontend', label: 'Gateway' },
        { id: 'auth', type: 'security', label: 'Verifier' },
        { id: 'billing', type: 'backend', label: 'Billing' },
      ],
      messages: [
        { from: 'gateway', to: 'auth', y: 200, label: 'verifySignature()', variant: 'security', change: 'added' },
        { from: 'gateway', to: 'billing', y: 260, label: 'handleInvoice()', variant: 'emphasis', change: 'modified' },
      ],
    }),
  };
}

function sampleStoryJson() {
  return JSON.stringify({
    duration: 12,
    stages: [{ view: 'architecture', start: 0, end: 12 }],
    focus: [
      { view: 'architecture', nodes: ['gateway', 'auth'], at: 1 },
      { view: 'architecture', nodes: ['gateway', 'billing'], at: 6 },
    ],
    steps: [
      { at: 0, title: 'Verify token', body: 'Gateway delegates JWT check to Token Verifier.', change: 'added' },
      { at: 6, title: 'Dispatch billing', body: 'Verified requests flow to Billing Handler.', change: 'modified' },
    ],
  });
}

function sampleExtracted(overrides = {}) {
  return {
    skip: false,
    skip_reason: null,
    title: 'Auth & Billing Refactor',
    summary: 'Splits token validation from billing webhooks.',
    views: [sampleArchView(), sampleSeqView()],
    story_json: sampleStoryJson(),
    ...overrides,
  };
}

test('feature flags: parseDiagramFlag, parseDiagramMode, resolveDiagramMode, and Worker settings', () => {
  assert.equal(parseDiagramFlag(undefined), false);
  assert.equal(parseDiagramFlag(''), false);
  assert.equal(parseDiagramFlag('off'), false);
  assert.equal(parseDiagramFlag('false'), false);
  assert.equal(parseDiagramFlag('0'), false);
  assert.equal(parseDiagramFlag('on'), true);
  assert.equal(parseDiagramFlag('true'), true);
  assert.equal(parseDiagramFlag('1'), true);
  assert.throws(() => parseDiagramFlag('maybe'), /DIAGRAMS must be on or off/);

  assert.equal(parseDiagramMode(undefined), null);
  assert.equal(parseDiagramMode(false), 'off');
  assert.equal(parseDiagramMode(true), 'auto');
  assert.equal(parseDiagramMode('auto'), 'auto');
  assert.equal(parseDiagramMode('always'), 'always');
  assert.equal(parseDiagramMode('invalid'), null);

  // Worker gate must be true (`task.diagrams === true`) for any mode to activate.
  assert.equal(resolveDiagramMode({ task: { diagrams: false }, config: { diagram: 'always' }, repoConfig: { diagram: 'always' } }), 'off');
  assert.equal(resolveDiagramMode({ task: {}, config: { diagram: 'always' }, repoConfig: { diagram: 'always' } }), 'off');
  // When Worker enables diagrams, repoConfig overrides runner default in either direction.
  assert.equal(resolveDiagramMode({ task: { diagrams: true }, config: { diagram: 'off' }, repoConfig: { diagram: null } }), 'off');
  assert.equal(resolveDiagramMode({ task: { diagrams: true }, config: { diagram: 'auto' }, repoConfig: { diagram: null } }), 'auto');
  assert.equal(resolveDiagramMode({ task: { diagrams: true }, config: { diagram: 'always' }, repoConfig: { diagram: 'off' } }), 'off');
  assert.equal(resolveDiagramMode({ task: { diagrams: true }, config: { diagram: 'off' }, repoConfig: { diagram: 'always' } }), 'always');

  // Worker settings() defaults DIAGRAMS to off and validates DIAGRAM_BRANCH eagerly.
  const def = settings({ BOT_SLUG: BOT });
  assert.equal(def.diagrams, false);
  assert.equal(def.diagramBranch, DEFAULT_DIAGRAM_BRANCH);
  const on = settings({ BOT_SLUG: BOT, DIAGRAMS: 'on', DIAGRAM_BRANCH: 'bot/pr-diagrams' });
  assert.equal(on.diagrams, true);
  assert.equal(on.diagramBranch, 'bot/pr-diagrams');
  assert.throws(() => settings({ BOT_SLUG: BOT, DIAGRAM_BRANCH: 'main' }), /default branch/);
  assert.throws(() => settings({ BOT_SLUG: BOT, DIAGRAMS: 'bogus' }), /DIAGRAMS/);

  // .github/review-bot.yml parses `diagram` and loadConfig reads REVIEW_DIAGRAM*.
  assert.equal(parseRepoConfig('diagram: always\n').diagram, 'always');
  assert.equal(parseRepoConfig('diagram: true\n').diagram, 'auto');
  assert.equal(parseRepoConfig('diagram: false\n').diagram, 'off');
  const cfg = loadConfig({ BOT_SLUG: BOT, REVIEW_DIAGRAM: 'auto', REVIEW_DIAGRAM_MODEL: 'claude-haiku', REVIEW_DIAGRAM_TIMEOUT_MS: '60000' });
  assert.equal(cfg.diagram, 'auto');
  assert.equal(cfg.diagramModel, 'claude-haiku');
  assert.equal(cfg.diagramTimeoutMs, 60000);
});

test('validateDiagramBranch rejects default, reserved, and unsafe branch names', () => {
  assert.equal(validateDiagramBranch('pr-review-bot-assets'), 'pr-review-bot-assets');
  assert.equal(validateDiagramBranch('bot/diagrams_v1'), 'bot/diagrams_v1');
  for (const bad of ['main', 'master', 'HEAD', 'refs/heads/foo', 'a..b', '/leading', 'trailing/', 'a//b', 'foo.lock', 'a b', '']) {
    assert.throws(() => validateDiagramBranch(bad), `expected reject: ${bad}`);
  }
});

test('isSafeSvg and validateDiagramBundle enforce strict SVG and bundle safety', () => {
  const cleanSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
  assert.equal(isSafeSvg(cleanSvg), true);
  assert.equal(isSafeSvg('<svg><script>alert(1)</script></svg>'), false);
  assert.equal(isSafeSvg('<svg onload="alert(1)"></svg>'), false);
  assert.equal(isSafeSvg('<svg><a href="javascript:alert(1)"></a></svg>'), false);
  assert.equal(isSafeSvg('<svg><foreignObject><div>hi</div></foreignObject></svg>'), false);
  assert.equal(isSafeSvg('<svg><image href="https://evil.example/track.png"/></svg>'), false);
  assert.equal(isSafeSvg('<svg><use href="#local-marker"/></svg>'), true);

  const validBundle = {
    head: SAMPLE_HEAD,
    title: 'Test',
    summary: 'Summary',
    hero: { light: 'arch.light.svg', dark: 'arch.dark.svg', alt: 'Arch' },
    sections: [],
    assets: [
      { name: 'arch.light.svg', svg: cleanSvg },
      { name: 'arch.dark.svg', svg: cleanSvg },
    ],
  };
  assert.equal(validateDiagramBundle(validBundle).ok, true);
  assert.equal(validateDiagramBundle({ ...validBundle, head: 'not-a-sha' }).ok, false);
  assert.equal(validateDiagramBundle({ ...validBundle, assets: [{ name: '../escape.svg', svg: cleanSvg }] }).ok, false);
  assert.equal(validateDiagramBundle({ ...validBundle, hero: { light: 'missing.svg', alt: 'x' } }).ok, false);
  assert.equal(validateDiagramBundle({ ...validBundle, assets: [{ name: 'arch.light.svg', svg: '<svg><script/></svg>' }, { name: 'arch.dark.svg', svg: cleanSvg }] }).ok, false);
  const hugeSvg = '<svg>' + 'a'.repeat(700 * 1024) + '</svg>';
  assert.equal(validateDiagramBundle({ ...validBundle, assets: [{ name: 'arch.light.svg', svg: hugeSvg }, { name: 'arch.dark.svg', svg: cleanSvg }] }).ok, false);
});

test('isMaterialDiff skips trivial/docs-only diffs and accepts multi-file or large code diffs', () => {
  const trivial = [
    'diff --git a/src/a.js b/src/a.js',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1,2 +1,3 @@',
    ' const x = 1;',
    '+const y = 2;',
  ].join('\n');
  assert.equal(isMaterialDiff(trivial).material, false);

  const docsOnly = [
    'diff --git a/README.md b/README.md',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1 +1,2 @@',
    '+doc line',
    'diff --git a/package-lock.json b/package-lock.json',
    '--- a/package-lock.json',
    '+++ b/package-lock.json',
    '@@ -1 +1,2 @@',
    '+"version": "2.0.0"',
  ].join('\n');
  assert.equal(isMaterialDiff(docsOnly).material, false);

  const twoCodeFiles = [
    'diff --git a/src/a.js b/src/a.js',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1 +1,20 @@',
    ...Array.from({ length: 20 }, (_, i) => `+export const a${i} = ${i};`),
    'diff --git a/src/b.js b/src/b.js',
    '--- a/src/b.js',
    '+++ b/src/b.js',
    '@@ -1 +1,15 @@',
    ...Array.from({ length: 15 }, (_, i) => `+export const b${i} = ${i};`),
  ].join('\n');
  assert.equal(isMaterialDiff(twoCodeFiles).material, true);

  assert.equal(computeDiagramBudgetMs({ timeoutMs: 300_000, diagramTimeoutMs: 120_000 }, 250_000), 40_000);
  assert.equal(computeDiagramBudgetMs({ timeoutMs: 300_000, diagramTimeoutMs: 120_000 }, 290_000), 0);
});

test('stageArchifySchemas stages schema files inside checkout and diagram prompts reference relative path', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-review-bot-schemas-'));
  try {
    const count = stageArchifySchemas(tmp);
    assert.ok(count >= 10, `expected >= 10 schema files, got ${count}`);
    assert.ok(fs.existsSync(path.join(tmp, ARCHIFY_SCHEMAS_DIR, 'erd.schema.json')));
    assert.ok(fs.existsSync(path.join(tmp, ARCHIFY_SCHEMAS_DIR, 'common.schema.json')));
    assert.ok(fs.existsSync(path.join(tmp, ARCHIFY_SCHEMAS_DIR, 'pr-pack.schema.json')));

    const pr = { number: 1, title: 'Add ERD', user: { login: 'alice' }, body: '' };
    const p1 = buildDiagramPrompt({ bot: 'bot', repo: 'acme/app', pr, base: 'a'.repeat(40), head: 'b'.repeat(40), mode: 'always' });
    const p2 = buildDiagramRepairPrompt({ bot: 'bot', repo: 'acme/app', pr, base: 'a'.repeat(40), head: 'b'.repeat(40), mode: 'always', previousOutput: {}, diagnostics: 'bad', attempt: 1, maxAttempts: 3 });
    for (const prompt of [p1, p2]) {
      assert.ok(prompt.includes(ARCHIFY_SCHEMAS_DIR), 'prompt should reference relative .pr-review/archify-schemas');
      assert.ok(!prompt.includes('node_modules'), 'prompt must not point outside checkout into node_modules');
    }

    // Decoy schema files planted in `.pr-review/archify-schemas` must be wiped on staging.
    const decoy = path.join(tmp, ARCHIFY_SCHEMAS_DIR, 'evil.schema.json');
    fs.writeFileSync(decoy, '{"evil":true}');
    stageArchifySchemas(tmp);
    assert.equal(fs.existsSync(decoy), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('stageArchifySchemas replaces PR-controlled symlinks without writing outside checkout', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-review-bot-symlink-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-review-bot-outside-'));
  try {
    fs.mkdirSync(path.join(tmp, '.pr-review'), { recursive: true });
    const linkPath = path.join(tmp, ARCHIFY_SCHEMAS_DIR);
    try {
      fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (e) {
      t.skip(`symlink creation unavailable: ${e.code || e.message}`);
      return;
    }

    const count = stageArchifySchemas(tmp);
    assert.ok(count >= 10);
    assert.deepEqual(fs.readdirSync(outside), [], 'outside target directory must remain untouched');
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), false, 'staged directory must not be a symlink');
    assert.ok(fs.existsSync(path.join(linkPath, 'architecture.schema.json')));

    // Also test a symlinked `.pr-review` parent directory.
    fs.rmSync(path.join(tmp, '.pr-review'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(tmp, '.pr-review'), process.platform === 'win32' ? 'junction' : 'dir');
    const count2 = stageArchifySchemas(tmp);
    assert.ok(count2 >= 10);
    assert.deepEqual(fs.readdirSync(outside), [], 'outside target must remain untouched when .pr-review is a symlink');
    assert.equal(fs.lstatSync(path.join(tmp, '.pr-review')).isSymbolicLink(), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('renderDiagramBundle renders dual-theme Camo-safe SVGs via @webfuse/archify (including story & fallback)', async () => {
  const extracted = sampleExtracted();
  const rendered = await renderDiagramBundle(extracted, { repo: 'acme/app', head: SAMPLE_HEAD, mode: 'auto' });
  assert.ok(rendered.diagram, rendered.skipped);
  const bundle = rendered.diagram;
  // Hero is animated Archify story (light + dark), plus Architecture and Webhook Ingestion pairs.
  assert.ok(bundle.assets.length >= 4);
  assert.match(bundle.hero.light, /-light-[a-f0-9]+\.svg$/);
  assert.match(bundle.hero.dark, /-dark-[a-f0-9]+\.svg$/);
  assert.ok(bundle.sections.some(s => s.title.includes('Architecture')));
  assert.ok(bundle.sections.some(s => s.title.includes('Webhook Ingestion')));
  for (const asset of bundle.assets) {
    assert.equal(isSafeSvg(asset.svg), true, `unsafe svg ${asset.name}`);
  }
  assert.equal(validateDiagramBundle(bundle).ok, true);

  // Invalid story_json throws a recoverable error on normal attempts, and falls back cleanly on allowStoryFallback.
  const brokenStory = sampleExtracted({
    story_json: JSON.stringify({ duration: 12, stages: [{ view: 'missing-view', start: 0, end: 12 }], steps: [{ at: 0, title: 'x', body: 'y' }] }),
  });
  let caught;
  try { await renderDiagramBundle(brokenStory, { repo: 'acme/app', head: SAMPLE_HEAD, mode: 'auto' }); }
  catch (e) { caught = e; }
  assert.ok(caught, 'expected broken story to fail');
  assert.equal(isRecoverableDiagramError(caught), true);
  assert.ok(formatDiagramDiagnostics(caught).length > 10);

  const fallback = await renderDiagramBundle(brokenStory, { repo: 'acme/app', head: SAMPLE_HEAD, mode: 'auto', allowStoryFallback: true });
  assert.ok(fallback.diagram);
  assert.match(fallback.diagram.hero.light, /^architecture-light-/);

  // skip: true skips cleanly in auto mode.
  assert.match((await renderDiagramBundle({ skip: true, skip_reason: 'too small', title: '', summary: '', views: [], story_json: null }, { head: SAMPLE_HEAD, mode: 'auto' })).skipped, /too small/);
});

test('renderDiagramBundle handles detached HEAD and diverged base branch without headRef mismatch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-review-bot-diag-git-'));
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com',
    },
  }).trim();
  try {
    git('init', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'app.js'), 'export const v = 1;\n');
    git('add', '.');
    git('commit', '-m', 'base');

    // Create feature branch at commit 1, then advance main (diverged base).
    git('checkout', '-b', 'feature');
    fs.writeFileSync(path.join(dir, 'app.js'), 'export const v = 2;\n');
    git('add', '.');
    git('commit', '-m', 'feature v1');

    // Detach HEAD and make a second PR commit while local `feature` stays stale at commit 1.
    git('checkout', '--detach', 'HEAD');
    fs.writeFileSync(path.join(dir, 'app.js'), 'export const v = 3;\n');
    git('add', '.');
    git('commit', '-m', 'feature v2 detached');
    const headSha = git('rev-parse', 'HEAD');

    // Advance main so `baseSha` is NOT an ancestor of `headSha`.
    git('checkout', 'main');
    fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'main moved\n');
    git('add', '.');
    git('commit', '-m', 'main ahead');
    const baseSha = git('rev-parse', 'main');
    git('checkout', '--detach', headSha);

    const rendered = await renderDiagramBundle(sampleExtracted({ title: 'Detached + Diverged' }), {
      repo: 'acme/app',
      pr: { number: 7, title: 'Detached PR', base: { ref: 'main' }, head: { ref: 'feature' } },
      base: baseSha,
      head: headSha,
      repoRoot: dir,
      mode: 'always',
    });
    assert.ok(rendered.diagram, 'diagram should render cleanly with diverged base and stale local headRef');
    assert.ok(rendered.diagram.assets.length >= 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('composeDiagramComment builds private-repo-safe single-line picture markup and escapes untrusted prose', async () => {
  const rendered = await renderDiagramBundle(sampleExtracted({
    title: 'Refactor <script> @alice #42 pr-review-bot:v1',
    summary: 'Touches <img src=x> and @bob.',
    story_json: null,
  }), { repo: 'acme/private-app', head: SAMPLE_HEAD, mode: 'always' });
  assert.ok(rendered.diagram);
  const body = composeDiagramComment({
    diagram: rendered.diagram,
    repo: 'acme/private-app',
    pr: 19,
    head: SAMPLE_HEAD,
    branch: 'pr-review-bot-assets',
    webBase: webBaseFromApi('https://api.github.com'),
  });
  assert.ok(body.startsWith(DIAGRAM_MARKER));
  assert.ok(!body.includes('<script>'));
  assert.ok(!body.includes('<img src=x>'));
  assert.ok(!body.includes('@alice'));
  assert.ok(!body.includes('@bob'));
  assert.ok(!body.includes('#42'));
  // Only the leading marker itself should carry the un-defanged marker prefix.
  assert.equal(body.match(/pr-review-bot:v1/g)?.length, 1);
  assert.match(body, /<a href="https:\/\/github\.com\/acme\/private-app\/raw\/pr-review-bot-assets\/pr-19\/[^"]+-light-[a-f0-9]+\.svg"><picture><source media="\(prefers-color-scheme: dark\)" srcset="https:\/\/github\.com\/acme\/private-app\/raw\/pr-review-bot-assets\/pr-19\/[^"]+-dark-[a-f0-9]+\.svg"><img alt="[^"]+" src="https:\/\/github\.com\/acme\/private-app\/raw\/pr-review-bot-assets\/pr-19\/[^"]+-light-[a-f0-9]+\.svg"[^>]*><\/picture><\/a>/);
  assert.equal(webBaseFromApi('https://ghe.corp.example/api/v3'), 'https://ghe.corp.example');
  assert.equal(assetRawUrl({ webBase: 'https://ghe.corp.example', repo: 'o/r', branch: 'bot/assets', pr: 3, name: 'a.svg' }),
    'https://ghe.corp.example/o/r/raw/bot/assets/pr-3/a.svg');
});

test('publishDiagram creates true orphan branch, updates in place, guards markers/default_branch, and retries 422', async () => {
  const gh = await startFakeGitHub({ head: SAMPLE_HEAD });
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const app = new GitHubApp({ appId: '1', privateKey: privateKey.export({ type: 'pkcs1', format: 'pem' }), api: gh.api, userAgent: BOT });
  try {
    const first = await renderDiagramBundle(sampleExtracted({ title: 'Round 1' }), { repo: 'acme/app', head: SAMPLE_HEAD, mode: 'always' });
    assert.ok(first.diagram);

    // Pre-populate a prefix sibling branch `pr-review-bot-assets/legacy` to verify exact-ref matching
    // (GitHub returns an array on prefix match when the exact ref does not exist).
    gh.s.git.refs['refs/heads/pr-review-bot-assets/legacy'] = { ref: 'refs/heads/pr-review-bot-assets/legacy', object: { sha: '0'.repeat(40) } };

    // First publish: creates true orphan commit (0 parents) with marker + pr-1/*.svg and posts sticky comment.
    const r1 = await publishDiagram({
      app, installationId: 1, repo: 'acme/app', pr: 1, branch: 'pr-review-bot-assets',
      bot: BOT, api: gh.api, diagram: first.diagram, trigger: 'auto', expectedHead: SAMPLE_HEAD,
    });
    assert.equal(r1.createdBranch, true);
    assert.equal(r1.changed, true);
    assert.equal(r1.action, 'created');
    const c1 = gh.s.git.commits[r1.commitSha];
    assert.deepEqual(c1.parents, []); // true orphan root commit
    const root1 = gh.s.git.trees[c1.tree.sha];
    assert.ok(root1.some(e => e.path === DIAGRAM_BRANCH_MARKER && e.type === 'blob'));
    const pr1Tree1 = gh.s.git.trees[root1.find(e => e.path === 'pr-1').sha];
    assert.equal(pr1Tree1.length, first.diagram.assets.length);
    const stickyComments1 = Object.values(gh.s.comments).filter(c => c.body.includes(DIAGRAM_MARKER));
    assert.equal(stickyComments1.length, 1);
    assert.ok(gh.s.tokenPermissions.some(pm => pm.contents === 'write' && pm.pull_requests === 'read'));
    assert.ok(gh.s.tokenPermissions.some(pm => pm.pull_requests === 'write' && pm.issues === 'write' && pm.contents !== 'write'));

    // Repeating the exact same bundle makes no new commit and no redundant comment PATCH.
    const r1Same = await publishDiagram({
      app, installationId: 1, repo: 'acme/app', pr: 1, branch: 'pr-review-bot-assets',
      bot: BOT, api: gh.api, diagram: first.diagram, trigger: 'auto', expectedHead: SAMPLE_HEAD,
    });
    assert.equal(r1Same.changed, false);
    assert.equal(r1Same.action, 'unchanged');

    // Add PR #2 onto the same orphan branch so we can confirm PR #1 updates never disturb PR #2.
    gh.s.prs['acme/app#2'] = { ...gh.s.prs['acme/app#1'], number: 2, head: { sha: SAMPLE_HEAD, ref: 'feat2' } };
    const pr2Res = await publishDiagram({
      app, installationId: 1, repo: 'acme/app', pr: 2, branch: 'pr-review-bot-assets',
      bot: BOT, api: gh.api, diagram: first.diagram, trigger: 'auto', expectedHead: SAMPLE_HEAD,
    });
    assert.equal(pr2Res.createdBranch, false);

    // Second head on PR #1 with a simulated 422 race on PATCH ref: retries, deletes stale PR #1 SVGs,
    // preserves PR #2's folder, and edits the existing sticky comment in place.
    gh.s.prs['acme/app#1'].head.sha = SAMPLE_HEAD_2;
    gh.s.failNextRefPatch = 1;
    const second = await renderDiagramBundle(sampleExtracted({ title: 'Round 2', summary: 'Updated flow.', views: [sampleArchView()], story_json: null }), { repo: 'acme/app', head: SAMPLE_HEAD_2, mode: 'always' });
    assert.ok(second.diagram);
    const r2 = await publishDiagram({
      app, installationId: 1, repo: 'acme/app', pr: 1, branch: 'pr-review-bot-assets',
      bot: BOT, api: gh.api, diagram: second.diagram, trigger: 'auto', expectedHead: SAMPLE_HEAD_2,
    });
    assert.equal(r2.changed, true);
    assert.equal(r2.action, 'updated');
    assert.equal(r2.commentId, r1.commentId);
    assert.equal(Object.values(gh.s.comments).filter(c => c.pr === 'acme/app#1' && c.body.includes(DIAGRAM_MARKER)).length, 1);
    const c2 = gh.s.git.commits[r2.commitSha];
    assert.equal(c2.parents.length, 1);
    const root2 = gh.s.git.trees[c2.tree.sha];
    assert.ok(root2.some(e => e.path === 'pr-2' && e.type === 'tree'), 'PR #2 folder preserved');
    const pr1Files2 = gh.s.git.trees[root2.find(e => e.path === 'pr-1').sha].map(e => e.path).sort();
    assert.deepEqual(pr1Files2, second.diagram.assets.map(a => a.name).sort());

    // Revision fence: stale head skipped cleanly.
    const stale = await publishDiagram({
      app, installationId: 1, repo: 'acme/app', pr: 1, branch: 'pr-review-bot-assets',
      bot: BOT, api: gh.api, diagram: first.diagram, trigger: 'auto', expectedHead: SAMPLE_HEAD,
    });
    assert.match(stale.skipped, /superseded/);

    // Guard 1: refuses to touch repo's default_branch even when custom (e.g. `production`).
    gh.s.repos['acme/app'].default_branch = 'production';
    await assert.rejects(() => publishDiagram({
      app, installationId: 1, repo: 'acme/app', pr: 1, branch: 'production',
      bot: BOT, api: gh.api, diagram: second.diagram, trigger: 'auto', expectedHead: SAMPLE_HEAD_2,
    }), /default branch/);
    gh.s.repos['acme/app'].default_branch = 'main';

    // Guard 2: refuses to touch an existing branch missing `.pr-review-bot-assets`.
    gh.s.git.trees['1'.repeat(40)] = [{ path: 'README.md', mode: '100644', type: 'blob', sha: '2'.repeat(40) }];
    gh.s.git.commits['3'.repeat(40)] = { sha: '3'.repeat(40), tree: { sha: '1'.repeat(40) }, parents: [] };
    gh.s.git.refs['refs/heads/user-branch'] = { ref: 'refs/heads/user-branch', object: { sha: '3'.repeat(40) } };
    await assert.rejects(() => publishDiagram({
      app, installationId: 1, repo: 'acme/app', pr: 1, branch: 'user-branch',
      bot: BOT, api: gh.api, diagram: second.diagram, trigger: 'auto', expectedHead: SAMPLE_HEAD_2,
    }), /ownership marker/);
  } finally {
    gh.server.close();
  }
});

test('runTask checkout integration: honors flags, repo override, repair loop, custom model, and fails safe on diagram error', async () => {
  const git = makeGitRemote();
  const gh = await startFakeGitHub({ head: git.head, bare: git.bare });
  const modelLog = path.join(git.root, 'diagram-models.log');
  const baseConfig = loadConfig({
    BOT_SLUG: BOT,
    GITHUB_API: gh.api,
    GITHUB_GIT_BASE: git.gitBase,
    WORK_DIR: path.join(git.root, 'wd'),
    CLAUDE_BIN: FAKE_CLAUDE,
    REVIEW_AUTHORS: 'alice',
    REVIEW_DIAGRAM: 'always',
    REVIEW_DIAGRAM_MODEL: 'claude-diagram-test',
    REVIEWER_ENV: 'FAKE_DIAGRAM_FAIL,FAKE_DIAGRAM_REPAIR,FAKE_DIAGRAM_MODEL_LOG',
  });

  try {
    // 1. Worker DIAGRAMS=off (task.diagrams omitted): runner must NOT run diagram pass even with REVIEW_DIAGRAM=always.
    process.env.FAKE_DIAGRAM_MODEL_LOG = modelLog;
    const rOff = await runTask({ repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head }, { token: 'inst-token', config: baseConfig });
    assert.equal(rOff.status, 'done');
    assert.equal(rOff.diagram, undefined);
    assert.equal(fs.existsSync(modelLog), false);

    // 2. Worker DIAGRAMS=on (`task.diagrams: true`) + REVIEW_DIAGRAM=always: produces validated SVG bundle using REVIEW_DIAGRAM_MODEL
    // and logs real UTF-8 byte size (never `undefined B`).
    gh.s.reviews['acme/app#1'] = [];
    const logs = [];
    const rOn = await runTask({ repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head, diagrams: true }, { token: 'inst-token', config: baseConfig, log: (...a) => logs.push(a.join(' ')) });
    assert.equal(rOn.status, 'done');
    assert.ok(rOn.diagram);
    assert.equal(rOn.diagram.head, git.head);
    assert.ok(rOn.diagram.assets.length >= 2);
    assert.equal(validateDiagramBundle(rOn.diagram).ok, true);
    assert.equal(fs.readFileSync(modelLog, 'utf8').trim(), 'claude-diagram-test');
    assert.ok(logs.some(l => /rendered \d+ SVG\(s\) \(\d+ B\)/.test(l)), `expected numeric byte count in logs: ${logs.join('\n')}`);

    // 3. Bounded repair loop: attempt 1 produces schema-invalid JSON; attempt 2 repairs it and succeeds.
    gh.s.reviews['acme/app#1'] = [];
    process.env.FAKE_DIAGRAM_REPAIR = '1';
    const repairLogs = [];
    const rRepair = await runTask({ repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head, diagrams: true }, { token: 'inst-token', config: baseConfig, log: (...a) => repairLogs.push(a.join(' ')) });
    delete process.env.FAKE_DIAGRAM_REPAIR;
    assert.equal(rRepair.status, 'done');
    assert.ok(rRepair.diagram);
    assert.ok(repairLogs.some(l => l.includes('requesting repair')), 'expected repair attempt log');
    assert.ok(repairLogs.some(l => l.includes('after 1 repair(s)')), 'expected repair success log');

    // 4. REVIEW_DIAGRAM=auto skips trivial 1-file fixture diff via Archify preflight; `.github/review-bot.yml` `diagram: always` overrides it.
    gh.s.reviews['acme/app#1'] = [];
    const autoConfig = { ...baseConfig, diagram: 'auto' };
    const rAutoSkip = await runTask({ repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head, diagrams: true }, { token: 'inst-token', config: autoConfig });
    assert.equal(rAutoSkip.status, 'done');
    assert.equal(rAutoSkip.diagram, undefined);

    gh.s.reviews['acme/app#1'] = [];
    gh.s.files[`${gh.s.prs['acme/app#1'].base.sha}:.github/review-bot.yml`] = 'diagram: always\n';
    const rRepoOverride = await runTask({ repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head, diagrams: true }, { token: 'inst-token', config: autoConfig });
    assert.equal(rRepoOverride.status, 'done');
    assert.ok(rRepoOverride.diagram);
    delete gh.s.files[`${gh.s.prs['acme/app#1'].base.sha}:.github/review-bot.yml`];

    // 5. Diagram failure is fail-safe: review still finishes cleanly with status: 'done' and no diagram.
    gh.s.reviews['acme/app#1'] = [];
    process.env.FAKE_DIAGRAM_FAIL = '1';
    const rFailSafe = await runTask({ repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head, diagrams: true }, { token: 'inst-token', config: baseConfig });
    assert.equal(rFailSafe.status, 'done');
    assert.equal(rFailSafe.diagram, undefined);
  } finally {
    delete process.env.FAKE_DIAGRAM_FAIL;
    delete process.env.FAKE_DIAGRAM_REPAIR;
    delete process.env.FAKE_DIAGRAM_MODEL_LOG;
    gh.server.close();
    fs.rmSync(git.root, { recursive: true, force: true });
  }
});

test('self-hosted runner delivers oversized results via HTTP POST /tasks/:id/result with runnerId', async () => {
  const git = makeGitRemote();
  const gh = await startFakeGitHub({ head: git.head, bare: git.bare });
  const origWS = globalThis.WebSocket;
  const origFetch = globalThis.fetch;
  const wsSent = [];
  const httpPosts = [];

  class FakeWS {
    constructor() {
      this.readyState = 1;
      setTimeout(() => {
        this.onopen?.();
        setTimeout(() => {
          this.onmessage?.({ data: JSON.stringify({ type: 'ready', runnerId: 'runner-abc' }) });
          this.onmessage?.({
            data: JSON.stringify({
              type: 'task',
              id: 77,
              attempt: 1,
              token: 'inst-token',
              task: { repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head, diagrams: true },
            }),
          });
        }, 10);
      }, 10);
    }
    send(data) { wsSent.push(JSON.parse(String(data))); }
    close() { this.readyState = 3; }
  }

  let resolvePost;
  const postDone = new Promise(r => { resolvePost = r; });

  globalThis.WebSocket = FakeWS;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://worker.test/')) {
      httpPosts.push({ url: String(url), headers: init?.headers, body: JSON.parse(String(init?.body || '{}')) });
      resolvePost();
      return new Response('ok', { status: 200 });
    }
    return origFetch(url, init);
  };

  let runner;
  try {
    const cfg = loadConfig({
      BOT_SLUG: BOT,
      GITHUB_API: gh.api,
      GITHUB_GIT_BASE: git.gitBase,
      WORK_DIR: path.join(git.root, 'wd'),
      CLAUDE_BIN: FAKE_CLAUDE,
      REVIEW_AUTHORS: 'alice',
      REVIEW_DIAGRAM: 'always',
    });
    // Force HTTP fallback with a small wsResultMaxBytes threshold (1024 B) so the Archify SVG bundle uses HTTP POST.
    runner = startSelfHosted({
      workerUrl: 'https://worker.test',
      runnerToken: 'secret-token',
      config: cfg,
      notify: () => {},
      log: () => {},
      wsResultMaxBytes: 1024,
    });
    await postDone;
    assert.equal(httpPosts.length, 1);
    assert.equal(httpPosts[0].url, 'https://worker.test/tasks/77/result');
    assert.equal(httpPosts[0].headers.authorization, 'Bearer secret-token');
    assert.equal(httpPosts[0].body.runnerId, 'runner-abc');
    assert.equal(httpPosts[0].body.attempt, 1);
    assert.equal(httpPosts[0].body.status, 'done');
    assert.ok(httpPosts[0].body.diagram?.assets?.length >= 2);
    assert.equal(wsSent.some(m => m.type === 'result'), false, 'oversized result must not be sent over WebSocket');
  } finally {
    runner?.stop();
    globalThis.WebSocket = origWS;
    globalThis.fetch = origFetch;
    gh.server.close();
    fs.rmSync(git.root, { recursive: true, force: true });
  }
});
