// A small in-memory GitHub (REST + the one GraphQL query the Worker uses) plus a local git remote,
// enough to run the reviewer and the Worker end to end without the network.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const BOT = 'test-review-bot';
const BOT_LOGIN = `${BOT}[bot]`;

function sh(cwd, ...args) { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }

/** A repo acme/app with main and a PR branch (PR #1) adding app.js; returns the git base URL and shas. */
export function makeGitRemote() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prb-git-'));
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  sh(work, 'init', '-q', '-b', 'main');
  sh(work, 'config', 'core.autocrlf', 'false'); sh(work, 'config', 'core.safecrlf', 'false');
  sh(work, 'config', 'user.email', 't@example.com'); sh(work, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(work, 'README.md'), 'hello\n');
  sh(work, 'add', '-A'); sh(work, 'commit', '-qm', 'init');
  sh(work, 'checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(work, 'app.js'), 'const a = 1;\nconst b = a + 1;\nexport { b };\n');
  sh(work, 'add', '-A'); sh(work, 'commit', '-qm', 'feature');
  const head = sh(work, 'rev-parse', 'HEAD');
  const bare = path.join(root, 'remote', 'acme', 'app.git');
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  sh(root, 'clone', '-q', '--bare', work, bare);
  sh(bare, 'update-ref', 'refs/pull/1/head', head);
  sh(bare, 'config', 'uploadpack.allowFilter', 'true');
  return { root, gitBase: 'file:///' + path.join(root, 'remote').replace(/\\/g, '/').replace(/^\//, ''), head, work, bare };
}

export function startFakeGitHub({ head, author = 'alice', bare }) {
  const s = {
    repos: { 'acme/app': { full_name: 'acme/app', default_branch: 'main' } },
    prs: { 'acme/app#1': { number: 1, state: 'open', draft: false, title: 'Add app', body: 'adds app.js', user: { login: author },
      head: { sha: head, ref: 'feature' }, base: { ref: 'main', sha: bare ? execFileSync('git', ['rev-parse', 'main'], { cwd: bare, encoding: 'utf8' }).trim() : undefined } } },
    reviews: { 'acme/app#1': [] },
    comments: {},           // id -> {id, body, user, created_at, pr}
    linkedIssues: {},       // 'owner/repo#pr' -> closingIssuesReferences nodes
    files: {},              // 'ref:path' or 'path' -> text
    reactions: {},          // comment id -> [{content, user}]
    permissions: { alice: 'write', mallory: 'read' },
    git: { blobs: {}, trees: {}, commits: {}, refs: {} },
    dispatches: [],
    modelCalls: [],
    calls: [],
    nextId: 1000,
  };
  const sha1 = buf => crypto.createHash('sha1').update(buf).digest('hex');
  const gitBlobSha = text => {
    const data = Buffer.from(String(text ?? ''), 'utf8');
    return sha1(Buffer.concat([Buffer.from(`blob ${data.byteLength}\0`), data]));
  };
  const storeTree = entries => {
    const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));
    const sha = sha1(JSON.stringify(sorted));
    s.git.trees[sha] = sorted;
    return { sha, tree: sorted };
  };
  const flattenTree = (treeSha, prefix = '') => {
    const out = new Map();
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
  const buildNestedTree = flatMap => {
    const rootEntries = [];
    const subdirs = new Map();
    for (const [fullPath, meta] of flatMap.entries()) {
      const slash = fullPath.indexOf('/');
      if (slash === -1) {
        rootEntries.push({ path: fullPath, mode: meta.mode, type: meta.type, sha: meta.sha });
      } else {
        const dir = fullPath.slice(0, slash);
        const rest = fullPath.slice(slash + 1);
        if (!subdirs.has(dir)) subdirs.set(dir, new Map());
        subdirs.get(dir).set(rest, meta);
      }
    }
    for (const [dir, childMap] of subdirs.entries()) {
      const childTree = buildNestedTree(childMap);
      rootEntries.push({ path: dir, mode: '040000', type: 'tree', sha: childTree.sha });
    }
    return storeTree(rootEntries);
  };
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => raw += d);
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const p = u.pathname;
      const body = raw ? JSON.parse(raw) : null;
      s.calls.push(`${req.method} ${p}`);
      let m;
      if (req.method === 'GET' && p === '/app/installations') return json(res, 200, [{ id: 2, account: { login: 'broken', type: 'Organization' } },
        { id: 3, account: { login: 'paused', type: 'User' }, suspended_at: '2026-01-01T00:00:00Z' }, { id: 1, account: { login: 'acme', type: 'User' } }]);
      if (req.method === 'POST' && /^\/app\/installations\/[23]\/access_tokens$/.test(p)) { s.calls.push('denied ' + p); return json(res, 403, { message: 'This installation has been suspended' }); }
      if (req.method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(p)) {
        const perms = body?.permissions || {};
        const token = `inst-token-${s.nextId++}`;
        (s.tokenPermissions ||= []).push(perms);
        (s.tokensByValue ||= {})[token] = perms;
        return json(res, 201, { token, expires_at: new Date(Date.now() + 3600e3).toISOString() });
      }
      const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const tokenPerms = s.tokensByValue?.[bearer];
      const forbidPrComment = () => tokenPerms && tokenPerms.pull_requests !== 'write';
      const forbidGitWrite = () => tokenPerms && tokenPerms.contents !== 'write';
      if (req.method === 'GET' && /^\/repos\/[^/]+\/[^/]+\/installation$/.test(p)) return json(res, 200, { id: 1 });
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)$/)) && req.method === 'GET') {
        return json(res, 200, s.repos[m[1]] || { full_name: m[1], default_branch: 'main' });
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/blobs$/)) && req.method === 'POST') {
        if (forbidGitWrite()) return json(res, 403, { message: 'Resource not accessible by integration' });
        const content = body?.encoding === 'base64' ? Buffer.from(body.content || '', 'base64').toString('utf8') : String(body?.content ?? '');
        const sha = gitBlobSha(content);
        s.git.blobs[sha] = content;
        return json(res, 201, { sha });
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/trees$/)) && req.method === 'POST') {
        if (forbidGitWrite()) return json(res, 403, { message: 'Resource not accessible by integration' });
        const flat = body?.base_tree ? flattenTree(body.base_tree) : new Map();
        for (const item of body?.tree || []) {
          if (item.sha === null) flat.delete(item.path);
          else flat.set(item.path, { mode: item.mode || '100644', type: item.type || 'blob', sha: item.sha });
        }
        return json(res, 201, buildNestedTree(flat));
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/trees\/([0-9a-f]+)$/)) && req.method === 'GET') {
        const tree = s.git.trees[m[2]];
        if (!tree) return json(res, 404, { message: 'Not Found' });
        return json(res, 200, { sha: m[2], tree, truncated: false });
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/commits$/)) && req.method === 'POST') {
        if (forbidGitWrite()) return json(res, 403, { message: 'Resource not accessible by integration' });
        const parents = (body?.parents || []).map(sha => ({ sha }));
        const sha = sha1(JSON.stringify({ message: body?.message, tree: body?.tree, parents, n: s.nextId++ }));
        const commit = { sha, message: body?.message || '', tree: { sha: body?.tree }, parents };
        s.git.commits[sha] = commit;
        return json(res, 201, commit);
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/commits\/([0-9a-f]+)$/)) && req.method === 'GET') {
        const commit = s.git.commits[m[2]];
        return commit ? json(res, 200, commit) : json(res, 404, { message: 'Not Found' });
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/ref\/(.+)$/)) && req.method === 'GET') {
        const refPath = 'refs/' + m[2].split('/').map(decodeURIComponent).join('/');
        if (s.git.refs[refPath]) return json(res, 200, s.git.refs[refPath]);
        const prefix = Object.values(s.git.refs).filter(r => r.ref.startsWith(refPath + '/'));
        if (prefix.length) return json(res, 200, prefix);
        return json(res, 404, { message: 'Not Found' });
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/refs$/)) && req.method === 'POST') {
        if (forbidGitWrite()) return json(res, 403, { message: 'Resource not accessible by integration' });
        if (s.failNextRefCreate > 0) { s.failNextRefCreate--; return json(res, 422, { message: 'Reference already exists' }); }
        if (s.git.refs[body?.ref]) return json(res, 422, { message: 'Reference already exists' });
        const ref = { ref: body.ref, object: { sha: body.sha, type: 'commit' } };
        s.git.refs[body.ref] = ref;
        return json(res, 201, ref);
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/git\/refs\/(.+)$/)) && req.method === 'PATCH') {
        if (forbidGitWrite()) return json(res, 403, { message: 'Resource not accessible by integration' });
        const refPath = 'refs/' + m[2].split('/').map(decodeURIComponent).join('/');
        if (!s.git.refs[refPath]) return json(res, 404, { message: 'Not Found' });
        if (s.failNextRefPatch > 0) { s.failNextRefPatch--; return json(res, 422, { message: 'Update is not a fast forward' }); }
        s.git.refs[refPath] = { ...s.git.refs[refPath], object: { ...s.git.refs[refPath].object, sha: body.sha } };
        return json(res, 200, s.git.refs[refPath]);
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/)) && req.method === 'GET') {
        const pr = s.prs[`${m[1]}#${m[2]}`];
        if (!pr) return json(res, 404, { message: 'Not Found' });
        if (String(req.headers.accept).includes('diff') && bare) {
          res.writeHead(200, { 'content-type': 'text/plain' });
          return res.end(execFileSync('git', ['diff', `main...${pr.head.sha}`], { cwd: bare, encoding: 'utf8' }));
        }
        return json(res, 200, pr);
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/reviews$/))) {
        const list = s.reviews[`${m[1]}#${m[2]}`] ||= [];
        if (req.method === 'GET') return json(res, 200, list);
        if (bearer !== 'inst-token' && !tokenPerms) return json(res, 401, { message: 'bad token' });
        if (forbidPrComment()) return json(res, 403, { message: 'Resource not accessible by integration' });
        if (s.refuseVerdicts && body.event !== 'COMMENT') return json(res, 422, { message: 'Can not approve your own pull request' });
        for (const c of body.comments || []) {
          if (c.start_line !== undefined) {
            if (s.refuseMultiLine || !Number.isInteger(c.start_line) || c.start_line >= c.line || !c.start_side) {
              return json(res, 422, { message: 'Invalid multi-line comment range' });
            }
          }
        }
        if (s.refuseInline && (body.comments || []).length) return json(res, 422, { message: 'Invalid inline comments' });
        const r = { id: s.nextId++, user: { login: BOT_LOGIN, type: 'Bot' }, commit_id: body.commit_id, event: body.event, body: body.body,
          comments: (body.comments || []).map(c => ({ ...c, id: s.nextId++, replies: [], resolved: false })),
          submitted_at: new Date().toISOString(), html_url: `https://github.test/r/${s.nextId}` };
        list.push(r); return json(res, 200, r);
      }
      const reviewComments = k => (s.reviews[k] || []).flatMap(r => r.comments.flatMap(c => [
        { id: c.id, user: { login: BOT_LOGIN, type: 'Bot' }, body: c.body, path: c.path, line: c.line, created_at: r.submitted_at, in_reply_to_id: undefined, _pr: k },
        ...c.replies.map(x => ({ id: x.id, user: { login: x.login, type: x.login.endsWith('[bot]') ? 'Bot' : 'User' }, body: x.body, path: c.path, line: c.line, created_at: x.at, in_reply_to_id: c.id, _pr: k }))]));
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/comments\/(\d+)$/)) && req.method === 'GET') {
        const c = Object.keys(s.reviews).flatMap(reviewComments).find(x => x.id === Number(m[2]));
        return c ? json(res, 200, c) : json(res, 404, { message: 'Not Found' });
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/comments$/)) && req.method === 'GET') {
        return json(res, 200, Number(u.searchParams.get('page') || 1) > 1 ? [] : reviewComments(`${m[1]}#${m[2]}`));
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/comments\/(\d+)\/replies$/)) && req.method === 'POST') {
        const root = (s.reviews[`${m[1]}#${m[2]}`] || []).flatMap(r => r.comments).find(c => c.id === Number(m[3]));
        if (!root) return json(res, 404, { message: 'Not Found' });
        const x = { id: s.nextId++, login: BOT_LOGIN, body: body.body, at: new Date().toISOString() };
        root.replies.push(x); (s.threadReplies ||= []).push(x);
        // GitHub also records the reply as a review with an empty body on the current head
        s.reviews[`${m[1]}#${m[2]}`].push({ id: s.nextId++, user: { login: BOT_LOGIN, type: 'Bot' }, commit_id: s.prs[`${m[1]}#${m[2]}`].head.sha, body: '', comments: [], submitted_at: x.at });
        return json(res, 201, { id: x.id });
      }
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/)) && req.method === 'GET') {
        const filePath = decodeURIComponent(m[1]);
        const ref = u.searchParams.get('ref') || '';
        const kRef = `${ref}:${filePath}`;
        if (Object.hasOwn(s.files, kRef)) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(s.files[kRef]); }
        if (Object.hasOwn(s.files, filePath)) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(s.files[filePath]); }
        if (bare) {
          try {
            const text = execFileSync('git', ['show', `${ref}:${filePath}`], { cwd: bare, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
            res.writeHead(200, { 'content-type': 'text/plain' });
            return res.end(text);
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
        const c = { id, body: body.body, user: { login: BOT_LOGIN, type: 'Bot' }, created_at: new Date().toISOString(), pr: `${m[1]}#${m[2]}` };
        s.comments[id] = c;
        return json(res, 201, c);
      }
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/issues\/comments\/(\d+)$/)) && req.method === 'PATCH') {
        if (forbidPrComment()) return json(res, 403, { message: 'Resource not accessible by integration' });
        const c = s.comments[m[1]];
        if (!c) return json(res, 404, { message: 'Not Found' });
        c.body = body.body;
        return json(res, 200, c);
      }
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/issues\/comments\/(\d+)$/)) && req.method === 'GET') {
        const c = s.comments[m[1]]; return c ? json(res, 200, c) : json(res, 404, { message: 'Not Found' });
      }
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/issues\/comments\/(\d+)\/reactions$/))) {
        const list = s.reactions[m[1]] ||= [];
        if (req.method === 'GET') return json(res, 200, list.filter(r => !u.searchParams.get('content') || r.content === u.searchParams.get('content')));
        if (forbidPrComment()) return json(res, 403, { message: 'Resource not accessible by integration' });
        list.push({ content: body.content, user: { login: BOT_LOGIN } }); return json(res, 201, {});
      }
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/collaborators\/([^/]+)\/permission$/))) {
        const perm = s.permissions[decodeURIComponent(m[1])]; return perm ? json(res, 200, { permission: perm }) : json(res, 404, {});
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/actions\/workflows\/([^/]+)\/dispatches$/)) && req.method === 'POST') {
        s.dispatches.push({ repo: m[1], workflow: decodeURIComponent(m[2]), ...body }); res.writeHead(204); return res.end();
      }
      if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/check-runs$/)) && req.method === 'POST') {
        const c = { id: s.nextId++, repo: m[1], ...body, history: [body.status] };
        (s.checks ||= []).push(c);
        return json(res, 201, { id: c.id });
      }
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/check-runs\/(\d+)$/)) && req.method === 'PATCH') {
        const c = (s.checks || []).find(x => x.id === Number(m[1]));
        if (!c) return json(res, 404, {});
        Object.assign(c, body); c.history.push(body.status);
        return json(res, 200, { id: c.id });
      }
      // Model APIs for the in-Worker reviewer (through the AI SDK): Anthropic, Gemini and OpenAI-compatible.
      const modelApi = p === '/v1/messages' ? 'anthropic' : /^\/v1beta\/models\/[^/]+:generateContent$/.test(p) ? 'google' : p === '/chat/completions' ? 'compatible' : null;
      if (modelApi && req.method === 'POST') {
        const key = req.headers['x-api-key'] || req.headers['x-goog-api-key'] || String(req.headers.authorization || '').replace(/^Bearer /, '');
        if (key !== 'test-model-key') return json(res, 401, { error: 'bad key' });
        const textOf = c => (typeof c === 'string' ? c : Array.isArray(c) ? c.map(x => x.text || '').join('') : '');
        const prompt = modelApi === 'google' ? body.contents.map(c => c.parts.map(x => x.text || '').join('')).join('')
          : body.messages.map(m => textOf(m.content)).join('\n');
        s.modelCalls.push({ api: modelApi, prompt, body });
        // like OpenAI's strict structured outputs: every object closed and fully required
        const rf = body.response_format?.json_schema;
        if (rf?.strict) {
          const bad = [];
          const walk = (sc, at) => {
            if (!sc || typeof sc !== 'object') return;
            if (sc.type === 'object') {
              if (sc.additionalProperties !== false) bad.push(at);
              if (Object.keys(sc.properties || {}).some(k => !(sc.required || []).includes(k))) bad.push(at + ' required');
            }
            for (const [k, v] of Object.entries(sc.properties || {})) walk(v, at + '.' + k);
            if (sc.items) walk(sc.items, at + '[]');
          };
          walk(rf.schema, 'root');
          if (bad.length) return json(res, 400, { error: { message: 'Invalid schema for response_format: ' + bad.join(', ') } });
        }
        if (!prompt.includes('<diff>')) return json(res, 400, { error: 'bad request' });
        let answer;
        if (prompt.includes('following up one of your review threads')) {
          s.threadModelCalls = [...(s.threadModelCalls || []), { api: modelApi, prompt }];
          answer = { status: 'still_present', reply: 'app.js:2 still adds 1.' };
        } else {
          const refs = [...prompt.matchAll(/^- Finding #(\d+) /gm)].map(m => Number(m[1]));
          answer = { summary: 'Diff-only review.', comments: [{ path: 'app.js', start_line: null, line: 1, severity: 'note', body: '**[P3] magic number** x', suggestion: null, agent_prompt: null }],
            previous: refs.map(ref => ({ ref, status: 'still_present', note: 'unchanged' })), validation: 'Diff only.' };
        }
        const usage = { input_tokens: 10, output_tokens: 10 };
        if (modelApi === 'anthropic') {
          // structured output through a forced tool (whatever its name), or plain JSON text
          const tool = body.tools?.[0]?.name;
          const content = tool ? [{ type: 'tool_use', id: 'toolu_1', name: tool, input: answer }] : [{ type: 'text', text: JSON.stringify(answer) }];
          return json(res, 200, { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content, stop_reason: tool ? 'tool_use' : 'end_turn', usage });
        }
        if (modelApi === 'google') {
          return json(res, 200, { candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(answer) }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 } });
        }
        return json(res, 200, { id: 'c1', object: 'chat.completion', created: 1, model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(answer) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } });
      }
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/)) && bare) {
        if (!String(req.headers.accept).includes('diff')) {
          let ahead = true; try { execFileSync('git', ['merge-base', '--is-ancestor', m[1], m[2]], { cwd: bare }); } catch { ahead = false; }
          let mb = null; try { mb = execFileSync('git', ['merge-base', m[1], m[2]], { cwd: bare, encoding: 'utf8' }).trim(); } catch {}
          return json(res, 200, { status: ahead ? 'ahead' : 'diverged', merge_base_commit: { sha: mb } });
        }
        try { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(execFileSync('git', ['diff', m[1], m[2]], { cwd: bare, encoding: 'utf8' })); }
        catch { return json(res, 404, { message: 'Not Found' }); }
      }
      if (p === '/graphql' && req.method === 'POST' && String(body.query).includes('nodes(ids')) {
        const nodes = body.variables.ids.map(gid => {
          for (const [k, rs] of Object.entries(s.reviews)) for (const r of rs) for (const c of r.comments) {
            if (`T${c.id}` === gid) return { id: gid, isResolved: c.resolved, pullRequest: { number: Number(k.split('#')[1]), repository: { nameWithOwner: k.split('#')[0] } },
              comments: { nodes: [{ author: { login: BOT } }] } };
          }
          return null;
        });
        return json(res, 200, { data: { nodes } });
      }
      if (p === '/graphql' && req.method === 'POST' && String(body.query).includes('resolveReviewThread')) {
        if (!s.tokenPermissions?.some(pm => pm.contents === 'write')) return json(res, 200, { data: { resolveReviewThread: null }, errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] });
        const id = Number(String(body.variables.id).replace(/^T/, ''));
        for (const r of Object.values(s.reviews).flat()) for (const c of r.comments) if (c.id === id) c.resolved = true;
        s.resolvedThreads = [...(s.resolvedThreads || []), id];
        return json(res, 200, { data: { resolveReviewThread: { thread: { isResolved: true } } } });
      }
      if (p === '/graphql' && req.method === 'POST' && String(body.query).includes('pullRequest(number')) {
        const k = `${body.variables.owner}/${body.variables.name}#${body.variables.number}`;
        const rs = s.reviews[k] || [];
        const cs = Object.values(s.comments).filter(c => c.pr === k);
        const li = s.linkedIssues?.[k] || [];
        return json(res, 200, { data: { repository: { pullRequest: {
          reviews: { pageInfo: { hasPreviousPage: false }, nodes: rs.map(r => ({ author: { login: BOT }, commit: { oid: r.commit_id }, submittedAt: r.submitted_at, body: r.body })) },
          comments: { pageInfo: { hasPreviousPage: false }, nodes: cs.map(c => ({ databaseId: c.id, body: c.body, createdAt: c.created_at, author: { login: c.user.login.replace(/\[bot\]$/, '') } })) },
          closingIssuesReferences: { nodes: li },
          reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: rs.flatMap(r => r.comments.map(c => ({ id: `T${c.id}`, isResolved: c.resolved, isOutdated: false, path: c.path, line: c.line, originalLine: c.line,
            ...(all => ({ opening: { nodes: all.slice(0, 1) }, recent: { nodes: all.slice(-6) } }))([{ databaseId: c.id, author: { login: BOT }, body: c.body, createdAt: r.submitted_at },
              ...c.replies.map(x => ({ databaseId: x.id, author: { login: x.login.replace(/\[bot\]$/, '') }, body: x.body, createdAt: x.at }))]) }))) },
        } } } });
      }
      if (p === '/graphql' && req.method === 'POST') {
        const nodes = Object.entries(s.prs).filter(([, pr]) => pr.state === 'open' && !pr.draft).map(([k, pr]) => ({
          number: pr.number, headRefOid: pr.head.sha, author: { login: pr.user.login }, repository: { nameWithOwner: k.split('#')[0] },
          reviews: { nodes: (s.reviews[k] || []).map(r => ({ author: { login: BOT }, commit: { oid: r.commit_id }, submittedAt: r.submitted_at, body: r.body })) },
          comments: { nodes: Object.values(s.comments).filter(c => c.pr === k).map(c => ({ databaseId: c.id, body: c.body, createdAt: c.created_at, author: { login: c.user.login.replace(/\[bot\]$/, '') } })) },
          reviewThreads: { nodes: (s.reviews[k] || []).flatMap(r => r.comments.map(c => {
            const last = c.replies.at(-1);
            return { isResolved: c.resolved, opening: { nodes: [{ author: { login: BOT } }] },
              latest: { nodes: [last ? { databaseId: last.id, createdAt: last.at, author: { login: last.login.replace(/\[bot\]$/, '') } } : { databaseId: c.id, createdAt: r.submitted_at, author: { login: BOT } }] } };
          })) },
        }));
        return json(res, 200, { data: { search: { nodes } } });
      }
      json(res, 404, { message: `fake github: no route ${req.method} ${p}` });
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ s, server, api: `http://127.0.0.1:${server.address().port}` })));
}

export function replyInThread(s, { pr = 'acme/app#1', rootId, body, login = 'alice', at = new Date() }) {
  const root = (s.reviews[pr] || []).flatMap(r => r.comments).find(c => c.id === rootId);
  const x = { id: s.nextId++, login, body, at: at.toISOString() };
  root.replies.push(x);
  return x.id;
}

export function addComment(s, { pr = 'acme/app#1', body, login = 'alice', at = new Date() }) {
  const id = s.nextId++;
  s.comments[id] = { id, body, user: { login, type: 'User' }, created_at: at.toISOString(), pr };
  return id;
}
