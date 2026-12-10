// A small in-memory GitHub (REST + the one GraphQL query the Worker uses) plus a local git remote,
// enough to run the reviewer and the Worker end to end without the network.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';

export const BOT = 'test-review-bot';
const BOT_LOGIN = `${BOT}[bot]`;

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export interface GitRemoteFixture {
  root: string;
  gitBase: string;
  head: string;
  work: string;
  bare: string;
}

/** A repo acme/app with main and a PR branch (PR #1) adding app.js; returns the git base URL and shas. */
export function makeGitRemote(): GitRemoteFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prb-git-'));
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  sh(work, 'init', '-q', '-b', 'main');
  sh(work, 'config', 'core.autocrlf', 'false');
  sh(work, 'config', 'core.safecrlf', 'false');
  sh(work, 'config', 'user.email', 't@example.com');
  sh(work, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(work, 'README.md'), 'hello\n');
  sh(work, 'add', '-A');
  sh(work, 'commit', '-qm', 'init');
  sh(work, 'checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(work, 'app.js'), 'const a = 1;\nconst b = a + 1;\nexport { b };\n');
  sh(work, 'add', '-A');
  sh(work, 'commit', '-qm', 'feature');
  const head = sh(work, 'rev-parse', 'HEAD');
  const bare = path.join(root, 'remote', 'acme', 'app.git');
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  sh(root, 'clone', '-q', '--bare', work, bare);
  sh(bare, 'update-ref', 'refs/pull/1/head', head);
  sh(bare, 'config', 'uploadpack.allowFilter', 'true');
  return { root, gitBase: 'file:///' + path.join(root, 'remote').replace(/\\/g, '/').replace(/^\//, ''), head, work, bare };
}

export interface FakeReviewReply {
  id: number;
  login: string;
  body: string;
  at: string;
}

export interface FakeReviewComment {
  id: number;
  path: string;
  line: number;
  side?: string;
  start_line?: number;
  start_side?: string;
  body: string;
  replies: FakeReviewReply[];
  resolved: boolean;
}

export interface FakeReview {
  id: number;
  user: { login: string; type: string };
  commit_id: string;
  event?: string;
  body: string;
  comments: FakeReviewComment[];
  submitted_at: string;
  html_url?: string;
}

export interface FakeIssueComment {
  id: number;
  body: string;
  user: { login: string; type: string };
  created_at: string;
  pr: string;
}

export interface FakePr {
  number: number;
  state: string;
  draft: boolean;
  title: string;
  body: string;
  user: { login: string };
  head: { sha: string; ref: string };
  base: { ref: string; sha?: string };
  labels?: Array<{ name: string }>;
}

export interface FakeGitTreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

export interface FakeGitCommit {
  sha: string;
  message: string;
  tree: { sha: string };
  parents: Array<{ sha: string }>;
}

export interface FakeGitRef {
  ref: string;
  object: { sha: string; type: string };
}

export interface FakeCheckRun {
  id: number;
  repo: string;
  name?: string;
  head_sha?: string;
  status?: string;
  conclusion?: string;
  output?: { title?: string; summary?: string };
  history: string[];
  [key: string]: unknown;
}

export interface FakeGitHubState {
  repos: Record<string, { full_name: string; default_branch: string }>;
  prs: Record<string, FakePr>;
  reviews: Record<string, FakeReview[]>;
  comments: Record<string, FakeIssueComment>;
  linkedIssues: Record<string, unknown[]>;
  files: Record<string, string>;
  reactions: Record<string, Array<{ content: string; user: { login: string } }>>;
  permissions: Record<string, string>;
  git: {
    blobs: Record<string, string>;
    trees: Record<string, FakeGitTreeEntry[]>;
    commits: Record<string, FakeGitCommit>;
    refs: Record<string, FakeGitRef>;
  };
  dispatches: Array<Record<string, unknown>>;
  modelCalls: Array<{ api: string; prompt: string; body: Record<string, unknown> }>;
  threadModelCalls?: Array<{ api: string; prompt: string }>;
  threadReplies?: FakeReviewReply[];
  resolvedThreads?: number[];
  checks?: FakeCheckRun[];
  tokenPermissions?: Array<Record<string, string>>;
  tokensByValue?: Record<string, Record<string, string>>;
  refuseVerdicts?: boolean;
  refuseMultiLine?: boolean;
  refuseInline?: boolean;
  failNextRefCreate?: number;
  failNextRefPatch?: number;
  calls: string[];
  nextId: number;
}

export interface FakeGitHubServer {
  s: FakeGitHubState;
  server: http.Server;
  api: string;
}

interface JsonObject {
  [key: string]: unknown;
}

function asObj(v: unknown): JsonObject {
  return (v && typeof v === 'object' ? v : {}) as JsonObject;
}

export function startFakeGitHub({ head, author = 'alice', bare }: { head: string; author?: string; bare?: string }): Promise<FakeGitHubServer> {
  const s: FakeGitHubState = {
    repos: { 'acme/app': { full_name: 'acme/app', default_branch: 'main' } },
    prs: {
      'acme/app#1': {
        number: 1,
        state: 'open',
        draft: false,
        title: 'Add app',
        body: 'adds app.js',
        user: { login: author },
        head: { sha: head, ref: 'feature' },
        base: { ref: 'main', sha: bare ? execFileSync('git', ['rev-parse', 'main'], { cwd: bare, encoding: 'utf8' }).trim() : undefined },
      },
    },
    reviews: { 'acme/app#1': [] },
    comments: {},
    linkedIssues: {},
    files: {},
    reactions: {},
    permissions: { alice: 'write', mallory: 'read' },
    git: { blobs: {}, trees: {}, commits: {}, refs: {} },
    dispatches: [],
    modelCalls: [],
    calls: [],
    nextId: 1000,
  };
  const sha1 = (buf: Buffer | string): string => crypto.createHash('sha1').update(buf).digest('hex');
  const gitBlobSha = (text: unknown): string => {
    const data = Buffer.from(String(text ?? ''), 'utf8');
    return sha1(Buffer.concat([Buffer.from(`blob ${data.byteLength}\0`), data]));
  };
  const storeTree = (entries: FakeGitTreeEntry[]): { sha: string; tree: FakeGitTreeEntry[] } => {
    const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));
    const sha = sha1(JSON.stringify(sorted));
    s.git.trees[sha] = sorted;
    return { sha, tree: sorted };
  };
  const flattenTree = (treeSha: string, prefix = ''): Map<string, { mode: string; type: string; sha: string }> => {
    const out = new Map<string, { mode: string; type: string; sha: string }>();
    for (const e of s.git.trees[treeSha] || []) {
      const full = prefix ? `${prefix}/${e.path}` : e.path;
      if (e.type === 'tree') {
        for (const [k, v] of flattenTree(e.sha, full)) out.set(k, v);
      } else {
        out.set(full, { mode: e.mode || '100644', type: e.type || 'blob', sha: e.sha });
      }
    }
    return out;
  };
  const buildNestedTree = (flatMap: Map<string, { mode: string; type: string; sha: string }>): { sha: string; tree: FakeGitTreeEntry[] } => {
    const rootEntries: FakeGitTreeEntry[] = [];
    const subdirs = new Map<string, Map<string, { mode: string; type: string; sha: string }>>();
    for (const [fullPath, meta] of flatMap.entries()) {
      const slash = fullPath.indexOf('/');
      if (slash === -1) {
        rootEntries.push({ path: fullPath, mode: meta.mode, type: meta.type, sha: meta.sha });
      } else {
        const dir = fullPath.slice(0, slash);
        const rest = fullPath.slice(slash + 1);
        let child = subdirs.get(dir);
        if (!child) { child = new Map(); subdirs.set(dir, child); }
        child.set(rest, meta);
      }
    }
    for (const [dir, childMap] of subdirs.entries()) {
      const childTree = buildNestedTree(childMap);
      rootEntries.push({ path: dir, mode: '040000', type: 'tree', sha: childTree.sha });
    }
    return storeTree(rootEntries);
  };
  const json = (res: http.ServerResponse, code: number, body?: unknown): void => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d: Buffer | string) => { raw += String(d); });
    req.on('end', () => {
      const u = new URL(req.url || '/', 'http://x');
      const p = u.pathname;
      const body = raw ? asObj(JSON.parse(raw)) : null;
      s.calls.push(`${req.method} ${p}`);
      let m: RegExpMatchArray | null;
      if (req.method === 'GET' && p === '/app') {
        return json(res, 200, { id: 1, slug: BOT, owner: { login: 'acme', type: 'User' } });
      }
      if (req.method === 'GET' && p === '/app/installations') {
        return json(res, 200, [
          { id: 2, account: { login: 'broken', type: 'Organization' } },
          { id: 3, account: { login: 'paused', type: 'User' }, suspended_at: '2026-01-01T00:00:00Z' },
          { id: 1, account: { login: 'acme', type: 'User' } },
        ]);
      }
      if (req.method === 'POST' && /^\/app\/installations\/[23]\/access_tokens$/.test(p)) {
        s.calls.push('denied ' + p);
        return json(res, 403, { message: 'This installation has been suspended' });
      }
      if (req.method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(p)) {
        const perms = (body?.permissions && typeof body.permissions === 'object' ? body.permissions : {}) as Record<string, string>;
        const token = `inst-token-${s.nextId++}`;
        (s.tokenPermissions ||= []).push(perms);
        (s.tokensByValue ||= {})[token] = perms;
        return json(res, 201, { token, expires_at: new Date(Date.now() + 3600e3).toISOString() });
      }
      const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const tokenPerms = s.tokensByValue?.[bearer];
      const forbidPrComment = (): boolean => Boolean(tokenPerms && tokenPerms.pull_requests !== 'write');
      const forbidGitWrite = (): boolean => Boolean(tokenPerms && tokenPerms.contents !== 'write');
      if (req.method === 'GET' && /^\/repos\/[^/]+\/[^/]+\/installation$/.test(p)) return json(res, 200, { id: 1 });
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)$/)) && req.method === 'GET') {
        return json(res, 200, s.repos[m[1]!] || { full_name: m[1]!, default_branch: 'main' });
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/blobs$/)) && req.method === 'POST') {
        if (forbidGitWrite()) return json(res, 403, { message: 'Resource not accessible by integration' });
        const content = body?.encoding === 'base64' ? Buffer.from(String(body.content || ''), 'base64').toString('utf8') : String(body?.content ?? '');
        const sha = gitBlobSha(content);
        s.git.blobs[sha] = content;
        return json(res, 201, { sha });
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/trees$/)) && req.method === 'POST') {
        if (forbidGitWrite()) return json(res, 403, { message: 'Resource not accessible by integration' });
        const flat = typeof body?.base_tree === 'string' ? flattenTree(body.base_tree) : new Map<string, { mode: string; type: string; sha: string }>();
        const items = Array.isArray(body?.tree) ? body.tree as Array<{ path: string; mode?: string; type?: string; sha: string | null }> : [];
        for (const item of items) {
          if (item.sha === null) flat.delete(item.path);
          else flat.set(item.path, { mode: item.mode || '100644', type: item.type || 'blob', sha: item.sha });
        }
        return json(res, 201, buildNestedTree(flat));
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/trees\/([0-9a-f]+)$/)) && req.method === 'GET') {
        const tree = s.git.trees[m[2]!];
        if (!tree) return json(res, 404, { message: 'Not Found' });
        return json(res, 200, { sha: m[2]!, tree, truncated: false });
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/commits$/)) && req.method === 'POST') {
        if (forbidGitWrite()) return json(res, 403, { message: 'Resource not accessible by integration' });
        const rawParents = Array.isArray(body?.parents) ? body.parents as string[] : [];
        const parents = rawParents.map(sha => ({ sha }));
        const treeSha = String(body?.tree || '');
        const message = String(body?.message || '');
        const sha = sha1(JSON.stringify({ message, tree: treeSha, parents, n: s.nextId++ }));
        const commit: FakeGitCommit = { sha, message, tree: { sha: treeSha }, parents };
        s.git.commits[sha] = commit;
        return json(res, 201, commit);
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/commits\/([0-9a-f]+)$/)) && req.method === 'GET') {
        const commit = s.git.commits[m[2]!];
        return commit ? json(res, 200, commit) : json(res, 404, { message: 'Not Found' });
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/ref\/(.+)$/)) && req.method === 'GET') {
        const refPath = 'refs/' + m[2]!.split('/').map(decodeURIComponent).join('/');
        if (s.git.refs[refPath]) return json(res, 200, s.git.refs[refPath]);
        const prefix = Object.values(s.git.refs).filter(r => r.ref.startsWith(refPath + '/'));
        if (prefix.length) return json(res, 200, prefix);
        return json(res, 404, { message: 'Not Found' });
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/refs$/)) && req.method === 'POST') {
        if (forbidGitWrite()) return json(res, 403, { message: 'Resource not accessible by integration' });
        if ((s.failNextRefCreate || 0) > 0) { s.failNextRefCreate = (s.failNextRefCreate || 1) - 1; return json(res, 422, { message: 'Reference already exists' }); }
        const refName = String(body?.ref || '');
        if (s.git.refs[refName]) return json(res, 422, { message: 'Reference already exists' });
        const ref: FakeGitRef = { ref: refName, object: { sha: String(body?.sha || ''), type: 'commit' } };
        s.git.refs[refName] = ref;
        return json(res, 201, ref);
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/refs\/(.+)$/)) && req.method === 'PATCH') {
        if (forbidGitWrite()) return json(res, 403, { message: 'Resource not accessible by integration' });
        const refPath = 'refs/' + m[2]!.split('/').map(decodeURIComponent).join('/');
        if (!s.git.refs[refPath]) return json(res, 404, { message: 'Not Found' });
        if ((s.failNextRefPatch || 0) > 0) { s.failNextRefPatch = (s.failNextRefPatch || 1) - 1; return json(res, 422, { message: 'Update is not a fast forward' }); }
        s.git.refs[refPath] = { ...s.git.refs[refPath], object: { ...s.git.refs[refPath].object, sha: String(body?.sha || '') } };
        return json(res, 200, s.git.refs[refPath]);
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/)) && req.method === 'GET') {
        const pr = s.prs[`${m[1]}#${m[2]}`];
        if (!pr) return json(res, 404, { message: 'Not Found' });
        if (String(req.headers.accept).includes('diff') && bare) {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end(execFileSync('git', ['diff', `main...${pr.head.sha}`], { cwd: bare, encoding: 'utf8' }));
          return;
        }
        return json(res, 200, pr);
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/reviews$/))) {
        const list = (s.reviews[`${m[1]}#${m[2]}`] ||= []);
        if (req.method === 'GET') return json(res, 200, list);
        if (bearer !== 'inst-token' && !tokenPerms) return json(res, 401, { message: 'bad token' });
        if (forbidPrComment()) return json(res, 403, { message: 'Resource not accessible by integration' });
        if (s.refuseVerdicts && body?.event !== 'COMMENT') return json(res, 422, { message: 'Can not approve your own pull request' });
        const rawComments = Array.isArray(body?.comments) ? body.comments as Array<Record<string, unknown>> : [];
        for (const c of rawComments) {
          if (c.start_line !== undefined) {
            if (s.refuseMultiLine || !Number.isInteger(c.start_line) || Number(c.start_line) >= Number(c.line) || !c.start_side) {
              return json(res, 422, { message: 'Invalid multi-line comment range' });
            }
          }
        }
        if (s.refuseInline && rawComments.length) return json(res, 422, { message: 'Invalid inline comments' });
        const r: FakeReview = {
          id: s.nextId++,
          user: { login: BOT_LOGIN, type: 'Bot' },
          commit_id: String(body?.commit_id || ''),
          event: body?.event ? String(body.event) : undefined,
          body: String(body?.body || ''),
          comments: rawComments.map(c => ({
            path: String(c.path || ''),
            line: Number(c.line || 0),
            side: c.side ? String(c.side) : undefined,
            start_line: typeof c.start_line === 'number' ? c.start_line : undefined,
            start_side: c.start_side ? String(c.start_side) : undefined,
            body: String(c.body || ''),
            id: s.nextId++,
            replies: [],
            resolved: false,
          })),
          submitted_at: new Date().toISOString(),
          html_url: `https://github.test/r/${s.nextId}`,
        };
        list.push(r);
        return json(res, 200, r);
      }
      const reviewComments = (k: string) => (s.reviews[k] || []).flatMap(r => r.comments.flatMap(c => [
        { id: c.id, user: { login: BOT_LOGIN, type: 'Bot' }, body: c.body, path: c.path, line: c.line, created_at: r.submitted_at, in_reply_to_id: undefined, _pr: k },
        ...c.replies.map(x => ({ id: x.id, user: { login: x.login, type: x.login.endsWith('[bot]') ? 'Bot' : 'User' }, body: x.body, path: c.path, line: c.line, created_at: x.at, in_reply_to_id: c.id, _pr: k })),
      ]));
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/comments\/(\d+)$/)) && req.method === 'GET') {
        const c = Object.keys(s.reviews).flatMap(reviewComments).find(x => x.id === Number(m![2]));
        return c ? json(res, 200, c) : json(res, 404, { message: 'Not Found' });
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/comments$/)) && req.method === 'GET') {
        return json(res, 200, Number(u.searchParams.get('page') || 1) > 1 ? [] : reviewComments(`${m[1]}#${m[2]}`));
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/comments\/(\d+)\/replies$/)) && req.method === 'POST') {
        const k = `${m[1]}#${m[2]}`;
        const root = (s.reviews[k] || []).flatMap(r => r.comments).find(c => c.id === Number(m![3]));
        if (!root) return json(res, 404, { message: 'Not Found' });
        const x: FakeReviewReply = { id: s.nextId++, login: BOT_LOGIN, body: String(body?.body || ''), at: new Date().toISOString() };
        root.replies.push(x);
        (s.threadReplies ||= []).push(x);
        // GitHub also records the reply as a review with an empty body on the current head
        const reviewsList = (s.reviews[k] ||= []);
        reviewsList.push({ id: s.nextId++, user: { login: BOT_LOGIN, type: 'Bot' }, commit_id: s.prs[k]!.head.sha, body: '', comments: [], submitted_at: x.at });
        return json(res, 201, { id: x.id });
      }
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/)) && req.method === 'GET') {
        const filePath = decodeURIComponent(m[1]!);
        const ref = u.searchParams.get('ref') || '';
        const kRef = `${ref}:${filePath}`;
        if (Object.hasOwn(s.files, kRef)) { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(s.files[kRef]); return; }
        if (Object.hasOwn(s.files, filePath)) { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(s.files[filePath]); return; }
        if (bare) {
          try {
            const text = execFileSync('git', ['show', `${ref}:${filePath}`], { cwd: bare, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end(text);
            return;
          } catch { return json(res, 404, { message: 'Not Found' }); }
        }
        return json(res, 404, { message: 'Not Found' });
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/)) && req.method === 'GET') {
        const page = Number(u.searchParams.get('page') || 1);
        const key = `${m[1]}#${m[2]}`;
        return json(res, 200, page > 1 ? [] : Object.values(s.comments).filter(c => c.pr === key));
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/)) && req.method === 'POST') {
        if (forbidPrComment()) return json(res, 403, { message: 'Resource not accessible by integration' });
        const id = s.nextId++;
        const c: FakeIssueComment = { id, body: String(body?.body || ''), user: { login: BOT_LOGIN, type: 'Bot' }, created_at: new Date().toISOString(), pr: `${m[1]}#${m[2]}` };
        s.comments[String(id)] = c;
        return json(res, 201, c);
      }
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/issues\/comments\/(\d+)$/)) && req.method === 'PATCH') {
        if (forbidPrComment()) return json(res, 403, { message: 'Resource not accessible by integration' });
        const c = s.comments[m[1]!];
        if (!c) return json(res, 404, { message: 'Not Found' });
        c.body = String(body?.body || '');
        return json(res, 200, c);
      }
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/issues\/comments\/(\d+)$/)) && req.method === 'GET') {
        const c = s.comments[m[1]!];
        return c ? json(res, 200, c) : json(res, 404, { message: 'Not Found' });
      }
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/issues\/comments\/(\d+)\/reactions$/))) {
        const list = (s.reactions[m[1]!] ||= []);
        if (req.method === 'GET') return json(res, 200, list.filter(r => !u.searchParams.get('content') || r.content === u.searchParams.get('content')));
        if (forbidPrComment()) return json(res, 403, { message: 'Resource not accessible by integration' });
        list.push({ content: String(body?.content || ''), user: { login: BOT_LOGIN } });
        return json(res, 201, {});
      }
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/collaborators\/([^/]+)\/permission$/))) {
        const perm = s.permissions[decodeURIComponent(m[1]!)];
        return perm ? json(res, 200, { permission: perm }) : json(res, 404, {});
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/actions\/workflows\/([^/]+)\/dispatches$/)) && req.method === 'POST') {
        s.dispatches.push({ repo: m[1]!, workflow: decodeURIComponent(m[2]!), ...(body || {}) });
        res.writeHead(204);
        res.end();
        return;
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/check-runs$/)) && req.method === 'POST') {
        const statusStr = String(body?.status || '');
        const c: FakeCheckRun = { id: s.nextId++, repo: m[1]!, ...(body || {}), history: [statusStr] };
        (s.checks ||= []).push(c);
        return json(res, 201, { id: c.id });
      }
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/check-runs\/(\d+)$/)) && req.method === 'PATCH') {
        const c = (s.checks || []).find(x => x.id === Number(m![1]));
        if (!c) return json(res, 404, {});
        Object.assign(c, body || {});
        c.history.push(String(body?.status || ''));
        return json(res, 200, { id: c.id });
      }
      // Model APIs for both the in-Worker reviewer and the checkout agent (through the AI SDK):
      // Anthropic, Gemini, OpenAI, and OpenAI-compatible.
      const modelApi = p === '/v1/messages' ? 'anthropic' : /^\/v1beta\/models\/[^/]+:generateContent$/.test(p) ? 'google' : p === '/chat/completions' ? 'compatible' : null;
      if (modelApi && req.method === 'POST' && body) {
        const key = req.headers['x-api-key'] || req.headers['x-goog-api-key'] || String(req.headers.authorization || '').replace(/^Bearer /, '');
        if (key !== 'test-model-key') return json(res, 401, { error: 'bad key' });
        const textOf = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.map(x => String(asObj(x).text || '')).join('') : '');
        const prompt = modelApi === 'google'
          ? (Array.isArray(body.contents) ? body.contents : []).map(c => (Array.isArray(asObj(c).parts) ? asObj(c).parts as unknown[] : []).map(x => String(asObj(x).text || '')).join('')).join('')
          : (Array.isArray(body.messages) ? body.messages : [])
              .filter(msg => asObj(msg).role !== 'system' && asObj(msg).role !== 'developer')
              .map(msg => textOf(asObj(msg).content)).join('\n');
        s.modelCalls.push({ api: modelApi, prompt, body });
        // like OpenAI's strict structured outputs: every object closed and fully required
        const rf = asObj(asObj(body.response_format).json_schema);
        if (rf.strict) {
          const bad: string[] = [];
          const walk = (sc: unknown, at: string): void => {
            if (!sc || typeof sc !== 'object') return;
            const o = asObj(sc);
            if (o.type === 'object') {
              if (o.additionalProperties !== false) bad.push(at);
              const props = asObj(o.properties);
              const reqKeys = Array.isArray(o.required) ? o.required as string[] : [];
              if (Object.keys(props).some(k => !reqKeys.includes(k))) bad.push(at + ' required');
            }
            for (const [k, v] of Object.entries(asObj(o.properties))) walk(v, at + '.' + k);
            if (o.items) walk(o.items, at + '[]');
          };
          walk(rf.schema, 'root');
          if (bad.length) return json(res, 400, { error: { message: 'Invalid schema for response_format: ' + bad.join(', ') } });
        }

        const rawTools = Array.isArray(body.tools) ? body.tools : [];
        const toolNames = modelApi === 'google'
          ? rawTools.flatMap(t => Array.isArray(asObj(t).functionDeclarations) ? (asObj(t).functionDeclarations as unknown[]).map(f => String(asObj(f).name || '')) : [])
          : rawTools.map(t => String(asObj(t).name || asObj(asObj(t).function).name || ''));
        const isCheckoutAgent = toolNames.includes('read_file');

        const sendFinalAnswer = (answer: Record<string, unknown>): void => {
          const usage = { input_tokens: 10, output_tokens: 10 };
          if (modelApi === 'anthropic') {
            const hasJsonTool = toolNames.includes('json');
            const content = hasJsonTool
              ? [{ type: 'tool_use', id: 'toolu_1', name: 'json', input: answer }]
              : [{ type: 'text', text: JSON.stringify(answer) }];
            return json(res, 200, { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content, stop_reason: hasJsonTool ? 'tool_use' : 'end_turn', usage });
          }
          if (modelApi === 'google') {
            const jsonTool = toolNames.find(n => n === 'json' || n.startsWith('json_response'));
            const parts = jsonTool
              ? [{ functionCall: { name: jsonTool, args: answer } }]
              : [{ text: JSON.stringify(answer) }];
            return json(res, 200, {
              candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
            });
          }
          return json(res, 200, {
            id: 'c1', object: 'chat.completion', created: 1, model: body.model,
            choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(answer) }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          });
        };

        if (isCheckoutAgent) {
          // Verify read-only checkout toolset: must expose read_file/list_dir/glob_files/grep_files and no bash/write tools.
          if (!toolNames.includes('list_dir') || !toolNames.includes('glob_files') || !toolNames.includes('grep_files') || toolNames.some(n => /bash|write|edit/i.test(n))) {
            return json(res, 400, { error: { type: 'invalid_request_error', message: 'bad checkout toolset' } });
          }
          if (!prompt.includes('automated code reviewer')) {
            return json(res, 400, { error: { type: 'invalid_request_error', message: 'bad prompt' } });
          }

          // Collect tool results from previous step (if any).
          const toolResults: Array<{ path?: string; content?: string; error?: string }> = [];
          const parseToolPayload = (raw: unknown): void => {
            if (typeof raw === 'string') {
              try { toolResults.push(asObj(JSON.parse(raw)) as { path?: string; content?: string; error?: string }); } catch {}
            } else if (raw && typeof raw === 'object') {
              toolResults.push(asObj(raw) as { path?: string; content?: string; error?: string });
            }
          };
          if (modelApi === 'anthropic' && Array.isArray(body.messages)) {
            for (const msg of body.messages) {
              const content = asObj(msg).content;
              if (Array.isArray(content)) {
                for (const part of content) {
                  if (asObj(part).type === 'tool_result') parseToolPayload(asObj(part).content);
                }
              }
            }
          } else if (modelApi === 'compatible' && Array.isArray(body.messages)) {
            for (const msg of body.messages) {
              if (asObj(msg).role === 'tool') parseToolPayload(asObj(msg).content);
            }
          } else if (modelApi === 'google' && Array.isArray(body.contents)) {
            for (const c of body.contents) {
              const parts = Array.isArray(asObj(c).parts) ? asObj(c).parts as unknown[] : [];
              for (const part of parts) {
                const fr = asObj(part).functionResponse;
                if (fr) {
                  const resp = asObj(asObj(fr).response);
                  parseToolPayload(resp.content ?? resp.result ?? resp);
                }
              }
            }
          }

          const modelName = modelApi === 'google'
            ? (p.match(/^\/v1beta\/models\/([^/:]+)/)?.[1] || '(default)')
            : String(body.model || '(default)');

          // Step 1: log prompt, check injected failures, and issue real read_file tool call(s) into the checkout.
          if (toolResults.length === 0) {
            if (process.env.FAKE_PROMPT_LOG) fs.appendFileSync(process.env.FAKE_PROMPT_LOG, prompt + '\n=====\n');
            if (process.env.FAKE_LLM_FAIL === '1') {
              return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'model unavailable' } });
            }
            const filesToRead = ['.pr-review/changes.diff'];
            if (prompt.includes('.pr-review/since-last.diff')) filesToRead.push('.pr-review/since-last.diff');
            if (prompt.includes('visual architecture diagram')) {
              if (!prompt.includes('.pr-review/archify-schemas') || prompt.includes('node_modules')) {
                return json(res, 400, { error: { type: 'invalid_request_error', message: 'diagram prompt must reference relative .pr-review/archify-schemas path' } });
              }
              filesToRead.push('.pr-review/archify-schemas/erd.schema.json', '.pr-review/archify-schemas/pr-pack.schema.json');
            }
            const usage = { input_tokens: 10, output_tokens: 10 };
            if (modelApi === 'anthropic') {
              const content = filesToRead.map((fp, i) => ({ type: 'tool_use', id: `tu_${i + 1}`, name: 'read_file', input: { path: fp } }));
              return json(res, 200, { id: 'msg_step1', type: 'message', role: 'assistant', model: body.model, content, stop_reason: 'tool_use', usage });
            }
            if (modelApi === 'google') {
              const parts = filesToRead.map(fp => ({ functionCall: { name: 'read_file', args: { path: fp } } }));
              return json(res, 200, { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 } });
            }
            const tool_calls = filesToRead.map((fp, i) => ({
              id: `call_${i + 1}`,
              type: 'function',
              function: { name: 'read_file', arguments: JSON.stringify({ path: fp }) },
            }));
            return json(res, 200, {
              id: 'c_step1', object: 'chat.completion', created: 1, model: body.model,
              choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls }, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            });
          }

          // Step 2: validate tool results returned by the real read-only sandbox, then produce structured JSON.
          const stripLineNumbers = (numbered: string): string => numbered.split('\n').map(l => l.replace(/^\d+ \| /, '')).join('\n');
          const failedRead = toolResults.find(r => r.error);
          if (failedRead) {
            return json(res, 400, { error: { type: 'invalid_request_error', message: `checkout read failed: ${failedRead.error}` } });
          }
          const diffRead = toolResults.find(r => r.path === '.pr-review/changes.diff');
          const diffText = diffRead?.content ? stripLineNumbers(diffRead.content) : '';
          if (process.env.FAKE_DIFF_LOG && diffText) fs.writeFileSync(process.env.FAKE_DIFF_LOG, diffText);
          if (!diffText.includes('+++ b/app.js')) {
            return json(res, 400, { error: { type: 'invalid_request_error', message: 'no diff file content' } });
          }

          if (prompt.includes('visual architecture diagram')) {
            if (process.env.FAKE_DIAGRAM_MODEL_LOG) fs.appendFileSync(process.env.FAKE_DIAGRAM_MODEL_LOG, modelName + '\n');
            if (process.env.FAKE_DIAGRAM_FAIL === '1') {
              return json(res, 400, { error: { type: 'invalid_request_error', message: 'diagram model unavailable' } });
            }
            if (process.env.FAKE_DIAGRAM_REPAIR === '1' && !prompt.includes('Validation diagnostics:')) {
              return sendFinalAnswer({
                skip: false,
                skip_reason: null,
                title: 'App Architecture',
                summary: 'Adds app.js exporting b = a + 1.',
                views: [{
                  id: 'architecture',
                  title: 'Architecture',
                  caption: null,
                  type: 'architecture',
                  collapsed: false,
                  story_only: false,
                  diagram_json: JSON.stringify({
                    schema_version: 1,
                    diagram_type: 'architecture',
                    meta: { title: 'App Architecture', output: 'architecture.html' },
                    components: [],
                  }),
                }],
                story_json: null,
              });
            }
            const diagram = (process.env.FAKE_DIAGRAM ? JSON.parse(process.env.FAKE_DIAGRAM) : {
              skip: false,
              skip_reason: null,
              title: 'App Architecture',
              summary: 'Adds app.js exporting b = a + 1.',
              views: [{
                id: 'architecture',
                title: 'Architecture',
                caption: 'Shows README and the new app.js module.',
                type: 'architecture',
                collapsed: false,
                story_only: false,
                diagram_json: JSON.stringify({
                  schema_version: 1,
                  diagram_type: 'architecture',
                  meta: { title: 'App Architecture', output: 'architecture.html' },
                  layout: { mode: 'auto' },
                  components: [
                    { id: 'readme', type: 'external', label: 'README', sublabel: 'README.md', change: 'unchanged' },
                    { id: 'app_js', type: 'backend', label: 'app.js', sublabel: 'app.js', change: 'added' },
                  ],
                  connections: [
                    { from: 'readme', to: 'app_js', label: 'documents', change: 'added' },
                  ],
                }),
              }],
              story_json: null,
            }) as Record<string, unknown>;
            return sendFinalAnswer(diagram);
          }

          if (prompt.includes('verifying candidate findings')) {
            if (process.env.FAKE_VERIFY_MODEL_LOG) fs.appendFileSync(process.env.FAKE_VERIFY_MODEL_LOG, modelName + '\n');
            if (process.env.FAKE_VERIFY_FAIL === '1') {
              return json(res, 400, { error: { type: 'invalid_request_error', message: 'verifier unavailable' } });
            }
            const ids = [...prompt.matchAll(/^### Candidate #(\d+)$/gm)].map(mm => Number(mm[1]));
            const verified = (process.env.FAKE_VERIFY ? JSON.parse(process.env.FAKE_VERIFY) : {
              decisions: ids.map(id => ({ id, verdict: 'keep', drop_suggestion: false, reason: 'confirmed against app.js' })),
              validation: 'Checked candidate files in checkout. No code was run.',
            }) as Record<string, unknown>;
            return sendFinalAnswer(verified);
          }

          if (prompt.includes('following up one of your review threads')) {
            if (!/LATEST REPLY by/.test(prompt)) {
              return json(res, 400, { error: { type: 'invalid_request_error', message: 'no latest reply in the thread prompt' } });
            }
            s.threadModelCalls = [...(s.threadModelCalls || []), { api: modelApi, prompt }];
            const status = process.env.FAKE_THREAD_STATUS || 'fixed';
            return sendFinalAnswer({ status, reply: `Checked app.js:2 (${status}).` });
          }

          const refs = [...prompt.matchAll(/^- Finding #(\d+) /gm)].map(mm => Number(mm[1]));
          const review = (process.env.FAKE_REVIEW ? JSON.parse(process.env.FAKE_REVIEW) : {
            summary: 'Adds app.js.',
            comments: [
              { path: 'app.js', start_line: null, line: 2, severity: 'blocking', body: '**[P2] off by one**\n\ndetails', suggestion: null, agent_prompt: null },
              { path: 'other.js', start_line: null, line: 9, severity: 'note', body: 'outside', suggestion: null, agent_prompt: null },
            ],
            previous: refs.map(ref => ({ ref, status: 'fixed', note: 'the line changed' })),
            validation: 'Read app.js and the diff.',
          }) as Record<string, unknown>;
          const delayMs = Number(process.env.FAKE_FIRST_PASS_DELAY_MS) || 0;
          if (delayMs > 0) {
            setTimeout(() => sendFinalAnswer(review), delayMs);
            return;
          }
          return sendFinalAnswer(review);
        }

        if (!prompt.includes('<diff>')) return json(res, 400, { error: 'bad request' });
        let answer: Record<string, unknown>;
        if (prompt.includes('following up one of your review threads')) {
          s.threadModelCalls = [...(s.threadModelCalls || []), { api: modelApi, prompt }];
          answer = { status: 'still_present', reply: 'app.js:2 still adds 1.' };
        } else {
          const refs = [...prompt.matchAll(/^- Finding #(\d+) /gm)].map(mm => Number(mm[1]));
          answer = {
            summary: 'Diff-only review.',
            comments: [{ path: 'app.js', start_line: null, line: 1, severity: 'note', body: '**[P3] magic number** x', suggestion: null, agent_prompt: null }],
            previous: refs.map(ref => ({ ref, status: 'still_present', note: 'unchanged' })),
            validation: 'Diff only.',
          };
        }
        return sendFinalAnswer(answer);
      }
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/)) && bare) {
        if (!String(req.headers.accept).includes('diff')) {
          let ahead = true;
          try { execFileSync('git', ['merge-base', '--is-ancestor', m[1]!, m[2]!], { cwd: bare }); } catch { ahead = false; }
          let mb: string | null = null;
          try { mb = execFileSync('git', ['merge-base', m[1]!, m[2]!], { cwd: bare, encoding: 'utf8' }).trim(); } catch {}
          return json(res, 200, { status: ahead ? 'ahead' : 'diverged', merge_base_commit: { sha: mb } });
        }
        try {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end(execFileSync('git', ['diff', m[1]!, m[2]!], { cwd: bare, encoding: 'utf8' }));
          return;
        } catch { return json(res, 404, { message: 'Not Found' }); }
      }
      if (p === '/graphql' && req.method === 'POST' && body && String(body.query).includes('nodes(ids')) {
        const vars = asObj(body.variables);
        const ids = Array.isArray(vars.ids) ? vars.ids as string[] : [];
        const nodes = ids.map(gid => {
          for (const [k, rs] of Object.entries(s.reviews)) {
            for (const r of rs) {
              for (const c of r.comments) {
                if (`T${c.id}` === gid) {
                  return {
                    id: gid,
                    isResolved: c.resolved,
                    pullRequest: { number: Number(k.split('#')[1]), repository: { nameWithOwner: k.split('#')[0] } },
                    comments: { nodes: [{ author: { login: BOT } }] },
                  };
                }
              }
            }
          }
          return null;
        });
        return json(res, 200, { data: { nodes } });
      }
      if (p === '/graphql' && req.method === 'POST' && body && String(body.query).includes('resolveReviewThread')) {
        if (!s.tokenPermissions?.some(pm => pm.contents === 'write')) {
          return json(res, 200, { data: { resolveReviewThread: null }, errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] });
        }
        const vars = asObj(body.variables);
        const id = Number(String(vars.id || '').replace(/^T/, ''));
        for (const r of Object.values(s.reviews).flat()) for (const c of r.comments) if (c.id === id) c.resolved = true;
        s.resolvedThreads = [...(s.resolvedThreads || []), id];
        return json(res, 200, { data: { resolveReviewThread: { thread: { isResolved: true } } } });
      }
      if (p === '/graphql' && req.method === 'POST' && body && String(body.query).includes('pullRequest(number')) {
        const vars = asObj(body.variables);
        const k = `${vars.owner}/${vars.name}#${vars.number}`;
        const rs = s.reviews[k] || [];
        const cs = Object.values(s.comments).filter(c => c.pr === k);
        const li = s.linkedIssues?.[k] || [];
        return json(res, 200, {
          data: {
            repository: {
              pullRequest: {
                reviews: { pageInfo: { hasPreviousPage: false }, nodes: rs.map(r => ({ author: { login: BOT }, commit: { oid: r.commit_id }, submittedAt: r.submitted_at, body: r.body })) },
                comments: { pageInfo: { hasPreviousPage: false }, nodes: cs.map(c => ({ databaseId: c.id, body: c.body, createdAt: c.created_at, author: { login: c.user.login.replace(/\[bot\]$/, '') } })) },
                closingIssuesReferences: { nodes: li },
                reviewThreads: {
                  pageInfo: { hasPreviousPage: false },
                  nodes: rs.flatMap(r => r.comments.map(c => {
                    const all = [
                      { databaseId: c.id, author: { login: BOT }, body: c.body, createdAt: r.submitted_at },
                      ...c.replies.map(x => ({ databaseId: x.id, author: { login: x.login.replace(/\[bot\]$/, '') }, body: x.body, createdAt: x.at })),
                    ];
                    return {
                      id: `T${c.id}`,
                      isResolved: c.resolved,
                      isOutdated: false,
                      path: c.path,
                      line: c.line,
                      originalLine: c.line,
                      opening: { nodes: all.slice(0, 1) },
                      recent: { nodes: all.slice(-6) },
                    };
                  })),
                },
              },
            },
          },
        });
      }
      if (p === '/graphql' && req.method === 'POST') {
        const nodes = Object.entries(s.prs).filter(([, pr]) => pr.state === 'open' && !pr.draft).map(([k, pr]) => ({
          number: pr.number,
          headRefOid: pr.head.sha,
          author: { login: pr.user.login },
          repository: { nameWithOwner: k.split('#')[0] },
          reviews: { nodes: (s.reviews[k] || []).map(r => ({ author: { login: BOT }, commit: { oid: r.commit_id }, submittedAt: r.submitted_at, body: r.body })) },
          comments: { nodes: Object.values(s.comments).filter(c => c.pr === k).map(c => ({ databaseId: c.id, body: c.body, createdAt: c.created_at, author: { login: c.user.login.replace(/\[bot\]$/, '') } })) },
          reviewThreads: {
            nodes: (s.reviews[k] || []).flatMap(r => r.comments.map(c => {
              const last = c.replies.at(-1);
              return {
                isResolved: c.resolved,
                opening: { nodes: [{ author: { login: BOT } }] },
                latest: {
                  nodes: [last
                    ? { databaseId: last.id, createdAt: last.at, author: { login: last.login.replace(/\[bot\]$/, '') } }
                    : { databaseId: c.id, createdAt: r.submitted_at, author: { login: BOT } }],
                },
              };
            })),
          },
        }));
        return json(res, 200, { data: { search: { nodes } } });
      }
      json(res, 404, { message: `fake github: no route ${req.method} ${p}` });
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const addr = server.address() as AddressInfo;
    resolve({ s, server, api: `http://127.0.0.1:${addr.port}` });
  }));
}

export function replyInThread(
  s: FakeGitHubState,
  { pr = 'acme/app#1', rootId, body, login = 'alice', at = new Date() }: { pr?: string; rootId: number; body: string; login?: string; at?: Date },
): number {
  const root = (s.reviews[pr] || []).flatMap(r => r.comments).find(c => c.id === rootId);
  if (!root) throw new Error(`root review comment ${rootId} not found`);
  const x: FakeReviewReply = { id: s.nextId++, login, body, at: at.toISOString() };
  root.replies.push(x);
  return x.id;
}

export function addComment(
  s: FakeGitHubState,
  { pr = 'acme/app#1', body, login = 'alice', at = new Date() }: { pr?: string; body: string; login?: string; at?: Date },
): number {
  const id = s.nextId++;
  s.comments[String(id)] = { id, body, user: { login, type: 'User' }, created_at: at.toISOString(), pr };
  return id;
}
