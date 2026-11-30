// What every provider shares, with no Node-only dependencies (the Worker imports it too): deciding
// whether a task still needs a review, anchoring findings to the diff, and posting the COMMENT review.
// Stateless: whether a head or a command was handled is read from GitHub itself.

/**
 * Runs one task. `produce(pr)` does the actual reviewing and returns {diff, summary, comments}
 * (comments: [{path, line, body}] from the model).
 * @returns {Promise<{status: 'done'|'skipped', reason?: string, reviewId?: number, head?: string, findings?: number}>}
 */
export async function runReviewTask(task, { gh, config, log = () => {}, produce }) {
  const pr = await gh('GET', `/repos/${task.repo}/pulls/${task.pr}`);
  const head = pr.head.sha;
  if (pr.state !== 'open') return { status: 'skipped', reason: 'closed', head };
  // An auto task is for one head; once the PR moved on, the newer head's own task reviews it.
  if (task.trigger === 'auto' && task.headSha && task.headSha !== head) return { status: 'skipped', reason: 'superseded by a newer head', head };

  if (task.trigger === 'command') {
    const c = await gh('GET', `/repos/${task.repo}/issues/comments/${task.commentId}`);
    if (!String(c.body || '').toLowerCase().includes(config.command.toLowerCase())) return { status: 'skipped', reason: 'not a review command', head };
    // A command is answered once the bot has posted any review after it.
    if (await reviewedSince(gh, task.repo, task.pr, c.created_at, config.botLogin)) return { status: 'skipped', reason: 'command already answered', head };
    if (!(await canCommand(gh, task.repo, c.user))) return { status: 'skipped', reason: `command from ${c.user?.login} without write access`, head };
    const eyes = await gh('GET', `/repos/${task.repo}/issues/comments/${task.commentId}/reactions?content=eyes&per_page=100`);
    if (!eyes.some(r => r.user?.login === config.botLogin)) {
      await gh('POST', `/repos/${task.repo}/issues/comments/${task.commentId}/reactions`, { body: { content: 'eyes' } })
        .catch(e => log('reaction failed', e.message));
    }
  } else {
    if (pr.draft) return { status: 'skipped', reason: 'draft', head };
    if (config.authors.length && !config.authors.includes(String(pr.user?.login).toLowerCase())) return { status: 'skipped', reason: `author ${pr.user?.login} not in REVIEW_AUTHORS`, head };
    if (await reviewedHead(gh, task.repo, task.pr, head, config.botLogin)) return { status: 'skipped', reason: 'head already reviewed', head };
  }

  log('reviewing', `${task.repo}#${task.pr}@${head.slice(0, 7)}`, task.trigger);
  const out = await produce(pr);
  const result = anchor(out, head);
  const posted = await postReview(gh, task.repo, pr, result, config);
  log('posted review', posted.html_url || posted.id);
  return { status: 'done', reviewId: posted.id, head, findings: result.comments.length + result.loose.length };
}

async function canCommand(gh, repo, user) {
  if (!user || user.type === 'Bot') return false;
  try {
    const p = await gh('GET', `/repos/${repo}/collaborators/${encodeURIComponent(user.login)}/permission`);
    return ['admin', 'maintain', 'write'].includes(p.permission);
  } catch (e) { if (e.status === 404 || e.status === 403) return false; throw e; }
}

async function botReviews(gh, repo, pr, botLogin, pred) {
  for (let page = 1; page <= 10; page++) {
    const rs = await gh('GET', `/repos/${repo}/pulls/${pr}/reviews?per_page=100&page=${page}`);
    if (rs.some(r => r.user?.login === botLogin && pred(r))) return true;
    if (rs.length < 100) return false;
  }
  return false;
}
export const reviewedHead = (gh, repo, pr, head, botLogin) => botReviews(gh, repo, pr, botLogin, r => r.commit_id === head);
export const reviewedSince = (gh, repo, pr, at, botLogin) => botReviews(gh, repo, pr, botLogin, r => Date.parse(r.submitted_at) > Date.parse(at));

// Lines (new-file numbering) a review comment may anchor to: added and context lines inside hunks.
export function diffLines(diff) {
  const valid = {}; let file = null, n = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++ ')) { file = l.startsWith('+++ b/') ? l.slice(6) : null; if (file) valid[file] ||= new Set(); continue; }
    if (l.startsWith('--- ') || l.startsWith('diff --git')) continue;
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) { n = Number(h[1]); continue; }
    if (!file) continue;
    if (l.startsWith('+') || l.startsWith(' ')) { valid[file].add(n); n++; }
  }
  return valid;
}

/** Splits the model's findings into inline comments (on a diff line) and the rest. */
export function anchor({ diff, summary, comments }, head) {
  const valid = diffLines(diff);
  const inline = [], loose = [];
  for (const c of comments || []) {
    const line = Number(c.line);
    if (c.path && valid[c.path] && valid[c.path].has(line)) inline.push({ path: c.path, line, side: 'RIGHT', body: String(c.body) });
    else loose.push(c);
  }
  return { summary: String(summary || ''), comments: inline, loose, head };
}

export function parseResult(out) {
  if (out && typeof out === 'object') return out;
  const text = String(out);
  try { return JSON.parse(text); } catch {}
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
  if (!blocks.length) throw new Error('reviewer returned no JSON');
  return JSON.parse(blocks[blocks.length - 1][1]);
}

export function reviewBody(r, config) {
  const short = r.head.slice(0, 7);
  let body = r.comments.length || r.loose.length ? r.summary : `No issues found for ${short}.\n\n${r.summary}`.trim();
  if (r.loose.length) {
    body += '\n\n**Findings outside the diff**\n' + r.loose.map(c => `- \`${c.path || '?'}${c.line ? ':' + c.line : ''}\` ${String(c.body).replace(/\n+/g, ' ')}`).join('\n');
  }
  return body + `\n\n<sub>Automated review of ${short}. Comment \`${config.command}\` to review again.</sub>`;
}

export async function postReview(gh, repo, pr, r, config) {
  const body = reviewBody(r, config);
  try {
    return await gh('POST', `/repos/${repo}/pulls/${pr.number}/reviews`, { body: { commit_id: r.head, event: 'COMMENT', body, comments: r.comments } });
  } catch (e) {
    if (e.status !== 422 || !r.comments.length) throw e;
    const all = body + '\n\n' + r.comments.map(c => `- \`${c.path}:${c.line}\` ${c.body.replace(/\n+/g, ' ')}`).join('\n');
    return gh('POST', `/repos/${repo}/pulls/${pr.number}/reviews`, { body: { commit_id: r.head, event: 'COMMENT', body: all } });
  }
}
