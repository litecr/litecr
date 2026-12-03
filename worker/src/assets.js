// Worker-only orphan-branch SVG asset publisher and sticky PR diagram comment updater.
// Runs exclusively in the Worker with a short-lived repository-scoped `contents: write` token so
// runners never hold write permissions to any repository.
import {
  DIAGRAM_MARKER,
  DIAGRAM_BRANCH_MARKER,
  validateDiagramBranch,
  validateDiagramBundle,
  composeDiagramComment,
  webBaseFromApi,
} from '../../core/diagram-shared.js';

const enc = new TextEncoder();
const MAX_COMMIT_ATTEMPTS = 3;
const MARKER_FILE_CONTENT =
  'This orphan branch is managed by pr-review-bot to store PR visual diagram SVGs.\nDo not merge this branch into default or feature branches.\n';

/** Computes the exact Git blob SHA-1 hex digest for UTF-8 text (used for content-exact dedup). */
async function gitBlobSha(text) {
  const data = enc.encode(text);
  const header = enc.encode(`blob ${data.byteLength}\0`);
  const buf = new Uint8Array(header.byteLength + data.byteLength);
  buf.set(header, 0);
  buf.set(data, header.byteLength);
  const digest = await crypto.subtle.digest('SHA-1', buf);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const encodeRefPath = branch => branch.split('/').map(encodeURIComponent).join('/');

function isBotLogin(bot, login) {
  const b = String(bot || '').toLowerCase();
  const l = String(login || '').toLowerCase();
  return !!b && (l === b || l === `${b}[bot]`);
}

async function createBlob(app, token, repo, content) {
  const res = await app.request('POST', `/repos/${repo}/git/blobs`, {
    token,
    body: { content, encoding: 'utf-8' },
  });
  return res.sha;
}

async function fetchExactRef(app, token, repo, branch) {
  const fullRef = `refs/heads/${branch}`;
  try {
    const res = await app.request('GET', `/repos/${repo}/git/ref/heads/${encodeRefPath(branch)}`, { token });
    if (Array.isArray(res)) return res.find(r => r?.ref === fullRef) || null;
    return res?.ref === fullRef ? res : null;
  } catch (e) {
    if (e.status === 404 || e.status === 409) return null; // 409 = empty repository
    throw e;
  }
}

/**
 * Atomically publishes `pr-<N>/*.svg` onto the orphan branch using GitHub's Git Data API.
 * - Creates a parentless root commit with `.pr-review-bot-assets` when the branch does not exist.
 * - Refuses to modify an existing branch unless `.pr-review-bot-assets` exists at its root.
 * - Deletes stale files under `pr-<N>/` while leaving every other PR's folder untouched.
 * - Retries up to 3 times on 422 non-fast-forward conflicts from concurrent PR reviews.
 */
async function commitOrphanAssets({ app, token, repo, pr, branch, bundle }) {
  const prDir = `pr-${pr}`;
  const shortSha = bundle.head.slice(0, 7);
  const wantShas = new Map(await Promise.all(bundle.assets.map(async a => [a.name, await gitBlobSha(a.svg)])));

  for (let attempt = 1; attempt <= MAX_COMMIT_ATTEMPTS; attempt++) {
    const ref = await fetchExactRef(app, token, repo, branch);

    if (!ref) {
      const [markerSha, ...assetShas] = await Promise.all([
        createBlob(app, token, repo, MARKER_FILE_CONTENT),
        ...bundle.assets.map(a => createBlob(app, token, repo, a.svg)),
      ]);
      const treeEntries = [
        { path: DIAGRAM_BRANCH_MARKER, mode: '100644', type: 'blob', sha: markerSha },
        ...bundle.assets.map((a, i) => ({ path: `${prDir}/${a.name}`, mode: '100644', type: 'blob', sha: assetShas[i] })),
      ];
      const tree = await app.request('POST', `/repos/${repo}/git/trees`, { token, body: { tree: treeEntries } });
      const commit = await app.request('POST', `/repos/${repo}/git/commits`, {
        token,
        body: { message: `Add diagrams for PR #${pr} (${shortSha})`, tree: tree.sha, parents: [] },
      });
      try {
        await app.request('POST', `/repos/${repo}/git/refs`, {
          token,
          body: { ref: `refs/heads/${branch}`, sha: commit.sha },
        });
        return { commitSha: commit.sha, createdBranch: true, changed: true };
      } catch (e) {
        if (e.status === 422 && attempt < MAX_COMMIT_ATTEMPTS) continue;
        throw e;
      }
    }

    const tipSha = ref.object?.sha;
    const tipCommit = await app.request('GET', `/repos/${repo}/git/commits/${tipSha}`, { token });
    const tipTreeSha = tipCommit.tree?.sha;
    const rootTree = await app.request('GET', `/repos/${repo}/git/trees/${tipTreeSha}`, { token });
    const rootEntries = Array.isArray(rootTree.tree) ? rootTree.tree : [];

    const hasMarker = rootEntries.some(e => e.path === DIAGRAM_BRANCH_MARKER && e.type === 'blob');
    if (!hasMarker) {
      throw new Error(`refusing to push diagrams to branch "${branch}": missing ${DIAGRAM_BRANCH_MARKER} ownership marker`);
    }

    const existingPr = new Map(); // filename -> blob sha
    const prTreeEntry = rootEntries.find(e => e.path === prDir && e.type === 'tree');
    if (prTreeEntry) {
      const prTree = await app.request('GET', `/repos/${repo}/git/trees/${prTreeEntry.sha}`, { token });
      for (const e of Array.isArray(prTree.tree) ? prTree.tree : []) {
        if (e.type === 'blob' && e.path) existingPr.set(e.path, e.sha);
      }
    }

    const toDelete = [];
    for (const existingName of existingPr.keys()) {
      if (!wantShas.has(existingName)) {
        toDelete.push({ path: `${prDir}/${existingName}`, mode: '100644', type: 'blob', sha: null });
      }
    }
    const toUpload = bundle.assets.filter(a => existingPr.get(a.name) !== wantShas.get(a.name));
    if (!toDelete.length && !toUpload.length) {
      return { commitSha: tipSha, createdBranch: false, changed: false };
    }

    const uploadedShas = await Promise.all(toUpload.map(a => createBlob(app, token, repo, a.svg)));
    const treeEntries = [
      ...toDelete,
      ...toUpload.map((a, i) => ({ path: `${prDir}/${a.name}`, mode: '100644', type: 'blob', sha: uploadedShas[i] })),
    ];
    const newTree = await app.request('POST', `/repos/${repo}/git/trees`, {
      token,
      body: { base_tree: tipTreeSha, tree: treeEntries },
    });
    if (newTree.sha === tipTreeSha) {
      return { commitSha: tipSha, createdBranch: false, changed: false };
    }
    const commit = await app.request('POST', `/repos/${repo}/git/commits`, {
      token,
      body: { message: `Update diagrams for PR #${pr} (${shortSha})`, tree: newTree.sha, parents: [tipSha] },
    });
    try {
      await app.request('PATCH', `/repos/${repo}/git/refs/heads/${encodeRefPath(branch)}`, {
        token,
        body: { sha: commit.sha, force: false },
      });
      return { commitSha: commit.sha, createdBranch: false, changed: true };
    } catch (e) {
      if (e.status === 422 && attempt < MAX_COMMIT_ATTEMPTS) continue;
      throw e;
    }
  }
  throw new Error(`failed to update orphan branch "${branch}" after ${MAX_COMMIT_ATTEMPTS} attempts`);
}

async function upsertStickyComment({ app, token, repo, pr, bot, body }) {
  let existing = null;
  for (let page = 1; page <= 10; page++) {
    const comments = await app.request('GET', `/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`, { token });
    if (!Array.isArray(comments) || !comments.length) break;
    const hit = comments.find(c => isBotLogin(bot, c.user?.login) && String(c.body || '').includes(DIAGRAM_MARKER));
    if (hit) { existing = hit; break; }
    if (comments.length < 100) break;
  }
  if (existing) {
    if (String(existing.body || '').trim() === body.trim()) {
      return { commentId: existing.id, action: 'unchanged' };
    }
    await app.request('PATCH', `/repos/${repo}/issues/comments/${existing.id}`, { token, body: { body } });
    return { commentId: existing.id, action: 'updated' };
  }
  const created = await app.request('POST', `/repos/${repo}/issues/${pr}/comments`, { token, body: { body } });
  return { commentId: created.id, action: 'created' };
}

/**
 * Validates a runner's diagram bundle, publishes its SVGs to the configured orphan branch,
 * and creates or updates the PR's sticky diagram comment.
 */
export async function publishDiagram({ app, installationId, repo, pr, branch, bot, api, diagram, expectedHead = null }) {
  const safeBranch = validateDiagramBranch(branch);
  const checked = validateDiagramBundle(diagram);
  if (!checked.ok) throw new Error(`invalid diagram bundle: ${checked.error}`);
  const bundle = checked.value;
  if (expectedHead && bundle.head !== expectedHead) {
    return { skipped: 'diagram head does not match task head' };
  }

  const inst = installationId || await app.repoInstallation(repo);
  // Keep git writes and PR comment writes on separate least-privilege tokens: GitHub requires
  // `pull_requests: write` (not only `issues: write`) to post/edit `/issues/{pr}/comments` on a PR.
  const { token: gitToken } = await app.installationToken(inst, repo, undefined, {
    contents: 'write',
    pull_requests: 'read',
    metadata: 'read',
  });

  // Never touch the repository's default branch regardless of configuration.
  const repoInfo = await app.request('GET', `/repos/${repo}`, { token: gitToken });
  if (repoInfo?.default_branch && repoInfo.default_branch.toLowerCase() === safeBranch.toLowerCase()) {
    throw new Error(`refusing to push diagrams to default branch "${safeBranch}"`);
  }

  // Revision fence: do not publish diagrams to a closed PR or overwrite a newer push's sticky diagram.
  const prInfo = await app.request('GET', `/repos/${repo}/pulls/${pr}`, { token: gitToken });
  if (prInfo?.state !== 'open') return { skipped: 'closed' };
  if (prInfo?.head?.sha && prInfo.head.sha !== bundle.head) {
    return { skipped: 'superseded by a newer head' };
  }

  const published = await commitOrphanAssets({ app, token: gitToken, repo, pr, branch: safeBranch, bundle });
  const { token: commentToken } = await app.installationToken(inst, repo, undefined, {
    pull_requests: 'write',
    issues: 'write',
    metadata: 'read',
  });
  const body = composeDiagramComment({
    diagram: bundle,
    repo,
    pr,
    head: bundle.head,
    branch: safeBranch,
    webBase: webBaseFromApi(api),
  });
  const comment = await upsertStickyComment({ app, token: commentToken, repo, pr, bot, body });
  return { ...published, ...comment, branch: safeBranch };
}
