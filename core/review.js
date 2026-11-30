// The review core: given a task and an installation token, review the PR's current head and post
// the result as a COMMENT review. Stateless: whether a head was reviewed is read from GitHub itself
// (the bot's reviews and its 👀 on review commands), so any runner can take any task.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { github, GitHubError } from './github.js';
import { buildPrompt, RESULT_SCHEMA, ALLOWED_TOOLS, DISALLOWED_TOOLS } from './prompt.js';

/**
 * @param {{repo: string, pr: number, trigger: 'auto'|'command', commentId?: number}} task
 * @param {{token: string, config: object, log?: Function}} ctx
 * @returns {Promise<{status: 'done'|'skipped', reason?: string, reviewId?: number, head?: string, findings?: number}>}
 */
export async function runTask(task, { token, config, log = () => {} }) {
  const gh = github({ token, api: config.api, userAgent: config.bot });
  const pr = await gh('GET', `/repos/${task.repo}/pulls/${task.pr}`);
  const head = pr.head.sha;
  const where = `${task.repo}#${task.pr}@${head.slice(0, 7)}`;
  if (pr.state !== 'open') return { status: 'skipped', reason: 'closed', head };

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
    if (config.authors.length && !config.authors.includes(pr.user?.login)) return { status: 'skipped', reason: `author ${pr.user?.login} not in REVIEW_AUTHORS`, head };
    if (await reviewedHead(gh, task.repo, task.pr, head, config.botLogin)) return { status: 'skipped', reason: 'head already reviewed', head };
  }

  log('reviewing', where, task.trigger);
  const result = await review(task.repo, pr, token, config, log);
  const posted = await post(gh, task.repo, pr, result, config);
  log('posted review', posted.html_url || posted.id);
  return { status: 'done', reviewId: posted.id, head, findings: result.comments.length + result.loose.length };
}

async function canCommand(gh, repo, user) {
  if (!user || user.type === 'Bot') return false;
  try {
    const p = await gh('GET', `/repos/${repo}/collaborators/${encodeURIComponent(user.login)}/permission`);
    return ['admin', 'maintain', 'write'].includes(p.permission);
  } catch (e) { if (e instanceof GitHubError && (e.status === 404 || e.status === 403)) return false; throw e; }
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

function git(cwd, args, token) {
  const auth = token ? ['-c', 'http.extraHeader=Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64')] : [];
  return execFileSync('git', [...auth, ...args], { cwd, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

async function review(repo, pr, token, config, log) {
  const cache = path.join(config.workDir, 'repos', repo.replace('/', '__'));
  const runs = path.join(config.workDir, 'runs');
  fs.mkdirSync(runs, { recursive: true });
  if (!fs.existsSync(path.join(cache, 'HEAD')) && !fs.existsSync(path.join(cache, '.git'))) {
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    git(config.workDir, ['clone', '--bare', '--filter=blob:none', `${config.gitBase}/${repo}.git`, cache], token);
  }
  git(cache, ['fetch', '--no-tags', '--force', 'origin',
    `+refs/pull/${pr.number}/head:refs/review/pr-${pr.number}`,
    `+refs/heads/${pr.base.ref}:refs/review/base-${pr.number}`], token);
  const head = pr.head.sha;
  const base = git(cache, ['merge-base', `refs/review/base-${pr.number}`, head]).trim();
  const run = path.join(runs, `${repo.replace('/', '__')}-${pr.number}-${head.slice(0, 7)}-${Date.now()}`);
  git(cache, ['worktree', 'add', '--detach', run, head]);
  try {
    const diff = git(run, ['diff', '--no-color', '-U3', `${base}...${head}`]);
    if (Buffer.byteLength(diff) > config.maxDiffBytes) log('large diff', Buffer.byteLength(diff), 'bytes');
    const valid = diffLines(diff);
    const out = await runClaude(run, buildPrompt({ bot: config.bot, repo, pr, base, head }), config);
    const parsed = parseResult(out);
    const comments = [], loose = [];
    for (const c of parsed.comments || []) {
      const line = Number(c.line);
      if (c.path && valid[c.path] && valid[c.path].has(line)) comments.push({ path: c.path, line, side: 'RIGHT', body: String(c.body) });
      else loose.push(c);
    }
    return { summary: String(parsed.summary || ''), comments, loose, head };
  } finally {
    try { git(cache, ['worktree', 'remove', '--force', run]); }
    catch { fs.rmSync(run, { recursive: true, force: true }); try { git(cache, ['worktree', 'prune']); } catch {} }
  }
}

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

function runClaude(cwd, prompt, config) {
  return new Promise((resolve, reject) => {
    const args = ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(RESULT_SCHEMA),
      '--allowedTools', ALLOWED_TOOLS, '--disallowedTools', DISALLOWED_TOOLS];
    if (config.model) args.push('--model', config.model);
    const env = { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
    // A reviewer started from inside another Claude Code session must not attach to it.
    for (const k of Object.keys(env)) if (/^CLAUDE_CODE_(SESSION|CHILD|MESSAGING|ENTRYPOINT)|^CLAUDECODE$|^CLAUDE_PID$/.test(k)) delete env[k];
    // A .js/.mjs reviewer (a stand-in, in tests) runs under this Node; a .cmd shim needs a shell.
    const js = /\.m?js$/i.test(config.claudeBin);
    const p = spawn(js ? process.execPath : config.claudeBin, js ? [config.claudeBin, ...args] : args,
      { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: /\.(cmd|bat)$/i.test(config.claudeBin) });
    let out = '', err = '';
    const t = setTimeout(() => { p.kill(); reject(new Error('reviewer timed out')); }, config.timeoutMs);
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('exit', code => {
      clearTimeout(t);
      if (code !== 0) return reject(new Error(`reviewer exited ${code}: ${(err || out).slice(-500)}`));
      try {
        const j = JSON.parse(out);
        if (j.is_error) return reject(new Error('reviewer error: ' + String(j.result).slice(0, 300)));
        resolve(j.structured_output || j.result || '');
      } catch { resolve(out); }
    });
    p.stdin.end(prompt);
  });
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

async function post(gh, repo, pr, r, config) {
  const body = reviewBody(r, config);
  try {
    return await gh('POST', `/repos/${repo}/pulls/${pr.number}/reviews`, { body: { commit_id: r.head, event: 'COMMENT', body, comments: r.comments } });
  } catch (e) {
    if (!(e instanceof GitHubError) || e.status !== 422 || !r.comments.length) throw e;
    const all = body + '\n\n' + r.comments.map(c => `- \`${c.path}:${c.line}\` ${c.body.replace(/\n+/g, ' ')}`).join('\n');
    return gh('POST', `/repos/${repo}/pulls/${pr.number}/reviews`, { body: { commit_id: r.head, event: 'COMMENT', body: all } });
  }
}
