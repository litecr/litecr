import test from 'node:test';
import assert from 'node:assert/strict';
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
  isMaterialDiff,
  computeDiagramBudgetMs,
  buildGraphDoc,
  renderDiagramBundle,
} from '../core/diagram.js';
import { loadConfig } from '../core/config.js';
import { parseRepoConfig } from '../core/repo-config.js';
import { runTask } from '../core/review.js';
import { settings } from '../worker/src/util.js';
import { GitHubApp } from '../worker/src/github.js';
import { publishDiagram } from '../worker/src/assets.js';
import { BOT, makeGitRemote, startFakeGitHub } from './fake-github.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = path.join(here, 'fake-claude.mjs');

const SAMPLE_HEAD = 'a'.repeat(40);
const SAMPLE_HEAD_2 = 'b'.repeat(40);

function sampleExtracted(overrides = {}) {
  return {
    skip: false,
    skip_reason: null,
    title: 'Auth & Billing Refactor',
    summary: 'Splits token validation from billing webhooks.',
    lanes: [
      { id: 'edge', label: 'Edge', subtitle: null },
      { id: 'core', label: 'Core', subtitle: null },
    ],
    nodes: [
      { id: 'gateway', label: 'API Gateway', kind: 'service', lane: 'edge', delta: 'modified', subtitle: 'src/gateway.js', badges: ['middleware'] },
      { id: 'auth', label: 'Token Verifier', kind: 'module', lane: 'core', delta: 'added', subtitle: 'src/auth.js', badges: [] },
      { id: 'billing', label: 'Billing Handler', kind: 'service', lane: 'core', delta: 'modified', subtitle: 'src/billing.js', badges: [] },
    ],
    edges: [
      { id: 'e1', from: 'gateway', to: 'auth', label: 'verifies', kind: 'call', delta: 'added', emphasis: 'hero' },
      { id: 'e2', from: 'gateway', to: 'billing', label: 'routes', kind: 'http', delta: 'modified', emphasis: 'normal' },
    ],
    flows: [
      {
        id: 'webhook',
        title: 'Webhook Ingestion',
        delta: 'modified',
        participants: [
          { node: 'gateway', label: 'Gateway' },
          { node: 'auth', label: 'Verifier' },
          { node: 'billing', label: 'Billing' },
        ],
        messages: [
          { id: 'm1', from: 'gateway', to: 'auth', label: 'verifySignature()', kind: 'sync', delta: 'added' },
          { id: 'm2', from: 'gateway', to: 'billing', label: 'handleInvoice()', kind: 'async', delta: 'modified' },
        ],
      },
    ],
    data_model: {
      stores: [{ id: 'pg', label: 'Postgres', platform: 'PostgreSQL' }],
      tables: [
        {
          id: 'sessions',
          label: 'sessions',
          store: 'pg',
          delta: 'added',
          columns: [
            { name: 'id', type: 'uuid', key: 'primary', delta: 'added' },
            { name: 'user_id', type: 'uuid', key: 'foreign', delta: 'added' },
          ],
        },
        {
          id: 'users',
          label: 'users',
          store: 'pg',
          delta: 'unchanged',
          columns: [{ name: 'id', type: 'uuid', key: 'primary', delta: 'unchanged' }],
        },
      ],
      relations: [
        { id: 'r1', from_table: 'sessions', from_column: 'user_id', to_table: 'users', to_column: 'id', delta: 'added', label: 'belongs to' },
      ],
    },
    walkthrough: [
      { id: 'w1', heading: 'Verify token', body: 'Gateway delegates JWT check to Token Verifier.', stage_kind: 'architecture', stage_id: null, focus_nodes: ['gateway', 'auth'], focus_messages: [] },
      { id: 'w2', heading: 'Dispatch billing', body: 'Verified requests flow to Billing Handler.', stage_kind: 'flow', stage_id: 'webhook', focus_nodes: [], focus_messages: ['m1', 'm2'] },
    ],
    chips: [{ label: 'New', value: '1 verifier', tone: 'added' }],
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

test('renderDiagramBundle renders dual-theme SVGs via @coldtea/pr-lens-renderer and validates output', () => {
  const extracted = sampleExtracted();
  const doc = buildGraphDoc(extracted, { repo: 'acme/app', head: SAMPLE_HEAD });
  assert.ok(doc);
  const rendered = renderDiagramBundle(extracted, { repo: 'acme/app', head: SAMPLE_HEAD, mode: 'auto' });
  assert.ok(rendered.diagram, rendered.skipped);
  const bundle = rendered.diagram;
  // Hero is animated walkthrough (light + dark), plus collapsible Architecture, Data Flow, and Data Model pairs.
  assert.ok(bundle.assets.length >= 4);
  assert.match(bundle.hero.light, /-light-[a-f0-9]+\.svg$/);
  assert.match(bundle.hero.dark, /-dark-[a-f0-9]+\.svg$/);
  assert.ok(bundle.sections.some(s => s.title.includes('Architecture')));
  assert.ok(bundle.sections.some(s => s.title.includes('Webhook Ingestion')));
  assert.ok(bundle.sections.some(s => s.title.includes('Data model')));
  for (const asset of bundle.assets) {
    assert.equal(isSafeSvg(asset.svg), true, `unsafe svg ${asset.name}`);
  }
  assert.equal(validateDiagramBundle(bundle).ok, true);

  // skip: true skips cleanly in auto mode.
  assert.match(renderDiagramBundle({ skip: true, skip_reason: 'too small' }, { head: SAMPLE_HEAD, mode: 'auto' }).skipped, /too small/);
});

test('composeDiagramComment builds private-repo-safe single-line picture markup and escapes untrusted prose', () => {
  const rendered = renderDiagramBundle(sampleExtracted({
    title: 'Refactor <script> @alice #42 pr-review-bot:v1',
    summary: 'Touches <img src=x> and @bob.',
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
    const first = renderDiagramBundle(sampleExtracted({ title: 'Round 1' }), { repo: 'acme/app', head: SAMPLE_HEAD, mode: 'always' });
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
    const second = renderDiagramBundle(sampleExtracted({ title: 'Round 2', summary: 'Updated flow.', walkthrough: [], flows: [], data_model: null }), { repo: 'acme/app', head: SAMPLE_HEAD_2, mode: 'always' });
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

test('runTask checkout integration: honors flags, repo override, custom model, and fails safe on diagram error', async () => {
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
    REVIEWER_ENV: 'FAKE_DIAGRAM_FAIL,FAKE_DIAGRAM_MODEL_LOG',
  });

  try {
    // 1. Worker DIAGRAMS=off (task.diagrams omitted): runner must NOT run diagram pass even with REVIEW_DIAGRAM=always.
    process.env.FAKE_DIAGRAM_MODEL_LOG = modelLog;
    const rOff = await runTask({ repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head }, { token: 'inst-token', config: baseConfig });
    assert.equal(rOff.status, 'done');
    assert.equal(rOff.diagram, undefined);
    assert.equal(fs.existsSync(modelLog), false);

    // 2. Worker DIAGRAMS=on (`task.diagrams: true`) + REVIEW_DIAGRAM=always: produces validated SVG bundle using REVIEW_DIAGRAM_MODEL.
    gh.s.reviews['acme/app#1'] = [];
    const rOn = await runTask({ repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head, diagrams: true }, { token: 'inst-token', config: baseConfig });
    assert.equal(rOn.status, 'done');
    assert.ok(rOn.diagram);
    assert.equal(rOn.diagram.head, git.head);
    assert.ok(rOn.diagram.assets.length >= 2);
    assert.equal(validateDiagramBundle(rOn.diagram).ok, true);
    assert.equal(fs.readFileSync(modelLog, 'utf8').trim(), 'claude-diagram-test');

    // 3. REVIEW_DIAGRAM=auto skips trivial 1-file fixture diff; `.github/review-bot.yml` `diagram: always` overrides it.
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

    // 4. Diagram failure is fail-safe: review still finishes cleanly with status: 'done' and no diagram.
    gh.s.reviews['acme/app#1'] = [];
    process.env.FAKE_DIAGRAM_FAIL = '1';
    const rFailSafe = await runTask({ repo: 'acme/app', pr: 1, trigger: 'auto', headSha: git.head, diagrams: true }, { token: 'inst-token', config: baseConfig });
    assert.equal(rFailSafe.status, 'done');
    assert.equal(rFailSafe.diagram, undefined);
  } finally {
    delete process.env.FAKE_DIAGRAM_FAIL;
    delete process.env.FAKE_DIAGRAM_MODEL_LOG;
    gh.server.close();
    fs.rmSync(git.root, { recursive: true, force: true });
  }
});
