// Following up a reply in one of the bot's review threads (no Node-only dependencies): check the reply's
// claim against the current head, answer in the thread, and resolve the thread when the finding is
// settled (the thread ids are returned for the Worker to resolve). One answer per reply; whether a reply
// was answered is read from GitHub.
import type {
  GitHubClient,
  GitHubPullRequest,
  GitHubReviewComment,
  GitHubUser,
  GraphQLResponse,
  LogFn,
  TaskConfig,
  TaskExecutionResult,
  TaskPayload,
  ThreadModelOutput,
  ThreadProduceContext,
  ThreadReplyEntry,
  ThreadStatus,
} from './types.ts';

const MARKER = 'pr-review-bot:v1';
const defang = (s: unknown): string => String(s ?? '').replace(/pr-review-bot:v1/gi, 'pr-review-bot\u200b:v1');
const LABEL: Record<ThreadStatus, string> = {
  fixed: '✅ **Confirmed fixed**',
  still_present: '⚠️ **Still present**',
  withdrawn: '↩️ **Withdrawn**',
  needs_info: '❔ **Need more information**',
};

function isThreadStatus(v: unknown): v is ThreadStatus {
  return typeof v === 'string' && Object.hasOwn(LABEL, v);
}

async function listReviewComments(gh: GitHubClient, repo: string, pr: number): Promise<GitHubReviewComment[]> {
  const all: GitHubReviewComment[] = [];
  for (let page = 1; page <= 10; page++) {
    const cs = await gh<GitHubReviewComment[]>('GET', `/repos/${repo}/pulls/${pr}/comments?per_page=100&page=${page}`);
    all.push(...cs);
    if (cs.length < 100) break;
  }
  return all;
}

interface ThreadNodeQueryData {
  repository?: {
    pullRequest?: {
      reviewThreads?: {
        nodes?: Array<{
          id: string;
          isResolved: boolean;
          opening: { nodes: Array<{ databaseId: number }> };
        }>;
      };
    } | null;
  } | null;
}

async function threadNode(
  gh: GitHubClient,
  api: string,
  repo: string,
  pr: number,
  rootId: number,
): Promise<{ id: string; isResolved: boolean } | null> {
  const [owner, name] = repo.split('/');
  const q = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(last: 100) { nodes { id isResolved opening: comments(first: 1) { nodes { databaseId } } } } } } }`;
  const r = await gh<GraphQLResponse<ThreadNodeQueryData>>('POST', api.replace(/\/$/, '') + '/graphql', {
    body: { query: q, variables: { owner, name, number: pr } },
  });
  if (r?.errors?.length) throw new Error('graphql: ' + r.errors.map(e => e.message).join('; '));
  return r?.data?.repository?.pullRequest?.reviewThreads?.nodes?.find(t => t.opening.nodes[0]?.databaseId === rootId) || null;
}

async function mayDiscuss(gh: GitHubClient, repo: string, pr: GitHubPullRequest, user?: GitHubUser | null): Promise<boolean> {
  if (!user || user.type === 'Bot') return false;
  if (user.login === pr.user?.login) return true;
  try {
    const p = await gh<{ permission?: string }>('GET', `/repos/${repo}/collaborators/${encodeURIComponent(user.login)}/permission`);
    return ['admin', 'maintain', 'write'].includes(p.permission ?? '');
  } catch (e) {
    if (typeof e === 'object' && e !== null && 'status' in e) {
      const st = (e as { status?: unknown }).status;
      if (st === 404 || st === 403) return false;
    }
    throw e;
  }
}

export interface RunThreadTaskOptions {
  gh: GitHubClient;
  config: TaskConfig;
  log?: LogFn;
  produce: (ctx: ThreadProduceContext) => Promise<ThreadModelOutput>;
  attempt?: string;
}

/**
 * task: {repo, pr, trigger: 'thread', commentId} where commentId is the reply. produce(ctx) gets
 * {pr, root, replies, path, line} and returns the model's {status, reply}.
 */
export async function runThreadTask(
  task: TaskPayload,
  { gh, config, log = () => {}, produce, attempt = '' }: RunThreadTaskOptions,
): Promise<TaskExecutionResult> {
  const pr = await gh<GitHubPullRequest>('GET', `/repos/${task.repo}/pulls/${task.pr}`);
  const head = pr.head.sha;
  if (pr.state !== 'open') return { status: 'skipped', reason: 'closed', head };
  const reply = await gh<GitHubReviewComment>('GET', `/repos/${task.repo}/pulls/comments/${task.commentId}`);
  const rootId = reply.in_reply_to_id;
  if (!rootId) return { status: 'skipped', reason: 'not a reply', head };
  const root = await gh<GitHubReviewComment>('GET', `/repos/${task.repo}/pulls/comments/${rootId}`);
  if (root.user?.login !== config.botLogin) return { status: 'skipped', reason: 'not a thread the bot opened', head };
  if (reply.user?.login === config.botLogin) return { status: 'skipped', reason: "the bot's own reply", head };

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
  let target: GitHubReviewComment | null = null;
  for (const c of [...candidates].reverse()) if (await mayDiscuss(gh, task.repo, pr, c.user)) { target = c; break; }
  if (!target) return { status: 'skipped', reason: `no reply to answer (${reply.user?.login} is not the author and has no write access)`, head };
  if (answered.has(target.id)) return { status: 'skipped', reason: 'reply already answered', head };
  // Whichever reply triggered this (one task per thread; webhooks may arrive out of order), the newest
  // answerable reply is the one answered.

  log('following up', `${task.repo}#${task.pr}`, 'thread', rootId, 'reply', target.id);
  const replies: ThreadReplyEntry[] = comments
    .filter(c => c.id !== rootId)
    .map(c => ({ author: c.user?.login || 'ghost', bot: c.user?.login === config.botLogin, body: c.body, latest: c.id === target.id }));
  const out = await produce({ pr, root, replies, path: root.path, line: root.line ?? root.original_line ?? null });
  const status: ThreadStatus = isThreadStatus(out?.status) ? out.status : 'needs_info';

  // The head may have moved while checking; the answer is about the head that was read.
  const body = `${LABEL[status]} at ${head.slice(0, 7)}. ${defang(out?.reply || '')}`.trim()
    + `\n\n<sub>${[config.via, config.model].filter(Boolean).join(' · ') || config.bot}</sub>`
    + `\n<!-- ${MARKER} thread task=${task.id ?? '-'} attempt=${attempt || '-'} head=${head} reply=${target.id} status=${status} -->`;
  const posted = await gh<{ id: number }>('POST', `/repos/${task.repo}/pulls/${task.pr}/comments/${rootId}/replies`, { body: { body } });
  // Resolving needs Contents: write, which runners never get: the Worker resolves what is reported here.
  const resolve = (status === 'fixed' || status === 'withdrawn') && thread?.id ? [thread.id] : [];
  return { status: 'done', reviewId: posted.id, head, reason: `thread ${status}`, resolve };
}

/** The thread as text for a prompt. */
export function threadText({ root, replies }: { root: { body: string }; replies: readonly ThreadReplyEntry[] }): string {
  const lines = [`Your finding (opening comment):\n${String(root.body).slice(0, 3000)}`];
  for (const r of replies.slice(-12)) lines.push(`${r.latest ? 'LATEST REPLY' : 'reply'} by ${r.author}${r.bot ? ' (you)' : ''}:\n${String(r.body).slice(0, 2000)}`);
  return lines.join('\n\n');
}
