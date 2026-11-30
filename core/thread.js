// Following up a reply in one of the bot's review threads (no Node-only dependencies): check the reply's
// claim against the current head, answer in the thread, and resolve the thread when the finding is
// settled (the thread ids are returned for the Worker to resolve). One answer per reply; whether a reply
// was answered is read from GitHub.

const MARKER = 'pr-review-bot:v1';
const defang = s => String(s ?? '').replace(/pr-review-bot:v1/gi, 'pr-review-bot​:v1');
const LABEL = {
  fixed: '✅ **Confirmed fixed**',
  still_present: '⚠️ **Still present**',
  withdrawn: '↩️ **Withdrawn**',
  needs_info: '❔ **Need more information**',
};

async function listReviewComments(gh, repo, pr) {
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const cs = await gh('GET', `/repos/${repo}/pulls/${pr}/comments?per_page=100&page=${page}`);
    all.push(...cs);
    if (cs.length < 100) break;
  }
  return all;
}

async function threadNode(gh, api, repo, pr, rootId) {
  const [owner, name] = repo.split('/');
  const q = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(last: 100) { nodes { id isResolved opening: comments(first: 1) { nodes { databaseId } } } } } } }`;
  const r = await gh('POST', api.replace(/\/$/, '') + '/graphql', { body: { query: q, variables: { owner, name, number: pr } } });
  if (r?.errors?.length) throw new Error('graphql: ' + r.errors.map(e => e.message).join('; '));
  return r?.data?.repository?.pullRequest?.reviewThreads?.nodes?.find(t => t.opening.nodes[0]?.databaseId === rootId) || null;
}

async function mayDiscuss(gh, repo, pr, user) {
  if (!user || user.type === 'Bot') return false;
  if (user.login === pr.user?.login) return true;
  try {
    const p = await gh('GET', `/repos/${repo}/collaborators/${encodeURIComponent(user.login)}/permission`);
    return ['admin', 'maintain', 'write'].includes(p.permission);
  } catch (e) { if (e.status === 404 || e.status === 403) return false; throw e; }
}

/**
 * task: {repo, pr, trigger: 'thread', commentId} where commentId is the reply. produce(ctx) gets
 * {pr, root, replies, path, line} and returns the model's {status, reply}.
 */
export async function runThreadTask(task, { gh, config, log = () => {}, produce, attempt = '' }) {
  const pr = await gh('GET', `/repos/${task.repo}/pulls/${task.pr}`);
  const head = pr.head.sha;
  if (pr.state !== 'open') return { status: 'skipped', reason: 'closed', head };
  const reply = await gh('GET', `/repos/${task.repo}/pulls/comments/${task.commentId}`);
  const rootId = reply.in_reply_to_id;
  if (!rootId) return { status: 'skipped', reason: 'not a reply', head };
  const root = await gh('GET', `/repos/${task.repo}/pulls/comments/${rootId}`);
  if (root.user?.login !== config.botLogin) return { status: 'skipped', reason: 'not a thread the bot opened', head };
  if (reply.user?.login === config.botLogin) return { status: 'skipped', reason: 'the bot\'s own reply', head };

  const comments = (await listReviewComments(gh, task.repo, task.pr))
    .filter(c => c.id === rootId || c.in_reply_to_id === rootId)
    .sort((x, y) => Date.parse(x.created_at) - Date.parse(y.created_at));
  const thread = await threadNode(gh, config.api, task.repo, task.pr, rootId);
  if (thread?.isResolved) return { status: 'skipped', reason: 'thread already resolved', head };

  // The reply to answer: the newest one from someone the bot answers (the PR author or a writer; never a
  // bot). Replies from others neither get an answer nor hide one. The bot's answers name the reply they
  // answer in their marker, so a reply posted while an answer was being written is not taken as answered.
  const answered = new Set(comments.filter(c => c.user?.login === config.botLogin)
    .flatMap(c => [...String(c.body).matchAll(/pr-review-bot:v1 thread [^>]*\breply=(\d+)/g)].map(m => Number(m[1]))));
  const candidates = comments.filter(c => c.id !== rootId && c.user?.type !== 'Bot' && c.user?.login !== config.botLogin);
  let target = null;
  for (const c of [...candidates].reverse()) if (await mayDiscuss(gh, task.repo, pr, c.user)) { target = c; break; }
  if (!target) return { status: 'skipped', reason: `no reply to answer (${reply.user?.login} is not the author and has no write access)`, head };
  if (answered.has(target.id)) return { status: 'skipped', reason: 'reply already answered', head };
  // A newer answerable reply has its own task; this one stands down (an older or ignored reply's task,
  // e.g. one queued by reconciliation, answers the newest answerable reply instead).
  if (target.id !== reply.id && Date.parse(target.created_at) > Date.parse(reply.created_at)) return { status: 'skipped', reason: 'superseded by a later reply', head };

  log('following up', `${task.repo}#${task.pr}`, 'thread', rootId, 'reply', target.id);
  const replies = comments.filter(c => c.id !== rootId).map(c => ({ author: c.user?.login || 'ghost', bot: c.user?.login === config.botLogin, body: c.body, latest: c.id === target.id }));
  const out = await produce({ pr, root, replies, path: root.path, line: root.line ?? root.original_line ?? null });
  const status = Object.hasOwn(LABEL, out?.status) ? out.status : 'needs_info';

  // The head may have moved while checking; the answer is about the head that was read.
  const body = `${LABEL[status]} at ${head.slice(0, 7)}. ${defang(out?.reply || '')}`.trim()
    + `\n\n<sub>${[config.via, config.model].filter(Boolean).join(' · ') || config.bot}</sub>`
    + `\n<!-- ${MARKER} thread task=${task.id ?? '-'} attempt=${attempt || '-'} head=${head} reply=${target.id} status=${status} -->`;
  const posted = await gh('POST', `/repos/${task.repo}/pulls/${task.pr}/comments/${rootId}/replies`, { body: { body } });
  // Resolving needs Contents: write, which runners never get: the Worker resolves what is reported here.
  const resolve = (status === 'fixed' || status === 'withdrawn') && thread?.id ? [thread.id] : [];
  return { status: 'done', reviewId: posted.id, head, reason: `thread ${status}`, resolve };
}

/** The thread as text for a prompt. */
export function threadText({ root, replies }) {
  const lines = [`Your finding (opening comment):\n${String(root.body).slice(0, 3000)}`];
  for (const r of replies.slice(-12)) lines.push(`${r.latest ? 'LATEST REPLY' : 'reply'} by ${r.author}${r.bot ? ' (you)' : ''}:\n${String(r.body).slice(0, 2000)}`);
  return lines.join('\n\n');
}
