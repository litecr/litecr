// Zero-trust one-click GitHub App creation via GitHub App Manifests (/setup).
// Automatically disabled as soon as GITHUB_APP_PRIVATE_KEY or GITHUB_WEBHOOK_SECRET is configured,
// or explicitly via SETUP_ENABLED=off. Secrets never pass through any third-party service.
import { safeEqual, type WorkerEnvVars } from './util.ts';

const STATE_COOKIE = 'litecr_setup_state';
const ORG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const CODE_RE = /^[A-Za-z0-9_-]{1,200}$/;
const SLUG_RE = /^[A-Za-z0-9-]+$/;
const GITHUB_WEB_ORIGIN = 'https://github.com';

export interface ManifestOptions {
  name: string;
  origin: string;
  includeActions: boolean;
  isPublic: boolean;
}

export interface GitHubAppManifest {
  name: string;
  url: string;
  hook_attributes: { url: string; active: boolean };
  redirect_url: string;
  callback_urls: string[];
  public: boolean;
  default_permissions: Record<string, 'read' | 'write'>;
  default_events: string[];
}

export interface ManifestConversion {
  id: number | string;
  slug: string;
  name?: string;
  html_url?: string;
  webhook_secret: string;
  pem: string;
  client_id?: string;
  client_secret?: string;
  owner?: {
    login?: string;
    type?: string;
  };
}

export function isSetupEnabled(env: WorkerEnvVars): boolean {
  if (String(env.SETUP_ENABLED || '').trim().toLowerCase() === 'off') return false;
  if ((env.GITHUB_APP_PRIVATE_KEY || '').trim()) return false;
  if ((env.GITHUB_WEBHOOK_SECRET || '').trim()) return false;
  return true;
}

export function buildAppManifest(opts: ManifestOptions): GitHubAppManifest {
  const baseOrigin = opts.origin.replace(/\/+$/, '');
  const permissions: Record<string, 'read' | 'write'> = {
    pull_requests: 'write',
    issues: 'write',
    contents: 'write',
    checks: 'write',
    metadata: 'read',
  };
  if (opts.includeActions) permissions.actions = 'write';
  return {
    name: opts.name,
    url: 'https://litecr.github.io/',
    hook_attributes: {
      url: `${baseOrigin}/webhook`,
      active: true,
    },
    redirect_url: `${baseOrigin}/setup/callback`,
    callback_urls: [`${baseOrigin}/admin/oauth/callback`],
    public: opts.isPublic,
    default_permissions: permissions,
    default_events: [
      'pull_request',
      'issue_comment',
      'pull_request_review_comment',
      'check_run',
    ],
  };
}

export function validateAppName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 34) return null;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;
  return trimmed;
}

export function validateOrg(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return ORG_RE.test(trimmed) ? trimmed : null;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map(b => b.toString(16).padStart(2, '0')).join('');
}

function readCookie(req: Request, name: string): string {
  const raw = req.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) return part.slice(eq + 1).trim();
  }
  return '';
}

function stateCookieHeader(value: string, isHttps: boolean, maxAge: number): string {
  const attrs = [
    `${STATE_COOKIE}=${value}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/setup',
    `Max-Age=${maxAge}`,
  ];
  if (isHttps) attrs.push('Secure');
  return attrs.join('; ');
}

function htmlResponse(
  body: string,
  opts: { status?: number; headers?: Record<string, string>; cspNonce?: string; formAction?: string } = {},
): Response {
  const scriptSrc = opts.cspNonce ? `'nonce-${opts.cspNonce}'` : `'none'`;
  const formAction = opts.formAction || `'self'`;
  const headers: Record<string, string> = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'content-security-policy':
      `default-src 'none'; style-src 'unsafe-inline'; script-src ${scriptSrc}; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`,
    ...opts.headers,
  };
  return new Response(body, { status: opts.status ?? 200, headers });
}

const BASE_CSS = `
  :root { color-scheme: light dark; --bg:#0d1117; --card:#161b22; --border:#30363d; --fg:#e6edf3; --muted:#8b949e; --accent:#10b981; --accent2:#06b6d4; --danger:#f87171; }
  @media (prefers-color-scheme: light) { :root { --bg:#f6f8fa; --card:#ffffff; --border:#d0d7de; --fg:#1f2328; --muted:#59636e; --accent:#059669; --accent2:#0891b2; --danger:#dc2626; } }
  * { box-sizing: border-box; }
  body { margin:0; padding:32px 16px; font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--fg); }
  .wrap { max-width:740px; margin:0 auto; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:24px; margin-bottom:18px; }
  h1 { margin:0 0 8px; font-size:24px; }
  h2 { margin:0 0 10px; font-size:16px; }
  p { margin:0 0 14px; color:var(--muted); }
  label { display:block; font-weight:600; margin:14px 0 6px; font-size:14px; }
  input[type=text] { width:100%; padding:10px 12px; border-radius:8px; border:1px solid var(--border); background:var(--bg); color:var(--fg); font:14px ui-monospace,SFMono-Regular,Menlo,monospace; }
  .chk { display:flex; align-items:flex-start; gap:8px; font-weight:400; margin:10px 0; color:var(--fg); cursor:pointer; }
  .chk input { margin-top:4px; }
  .btn { display:inline-flex; align-items:center; gap:6px; padding:10px 18px; border-radius:8px; border:none; background:var(--accent); color:#fff; font-weight:600; font-size:14px; cursor:pointer; text-decoration:none; }
  .btn:hover { opacity:0.92; }
  .btn-sec { background:transparent; color:var(--fg); border:1px solid var(--border); padding:6px 12px; font-size:13px; }
  code, pre, textarea { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:13px; }
  pre, textarea { width:100%; padding:12px; border-radius:8px; border:1px solid var(--border); background:var(--bg); color:var(--fg); overflow-x:auto; margin:8px 0; }
  textarea { resize:vertical; min-height:110px; }
  .row { display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; }
  .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; font-weight:600; background:rgba(16,185,129,.16); color:var(--accent); }
  .err { color:var(--danger); font-weight:600; }
  ul.meta { margin:8px 0 0; padding-left:20px; color:var(--muted); font-size:14px; }
  .note { font-size:13px; color:var(--muted); margin-top:8px; }
`;

function page(title: string, inner: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${BASE_CSS}</style></head><body><div class="wrap">${inner}</div></body></html>`;
}

function renderSetupForm(origin: string, error?: string): string {
  const webhookUrl = `${origin.replace(/\/+$/, '')}/webhook`;
  const errBlock = error ? `<p class="err">${escapeHtml(error)}</p>` : '';
  return page('LiteCR — One-Click GitHub App Setup', `
    <div class="card">
      <div class="row"><h1>LiteCR — Create GitHub App</h1><span class="badge">Zero-SaaS Setup</span></div>
      <p>Register your own GitHub App with pre-filled minimal permissions and webhook settings. Your private key and webhook secret are exchanged directly between GitHub and this Worker.</p>
      ${errBlock}
      <form method="POST" action="/setup">
        <label for="name">GitHub App name (must be globally unique on GitHub)</label>
        <input id="name" name="name" type="text" value="litecr-reviewer" maxlength="34" required autocomplete="off">

        <label for="org">GitHub Organization (optional — leave blank for your personal account)</label>
        <input id="org" name="org" type="text" placeholder="e.g. my-org" maxlength="39" autocomplete="off">

        <label class="chk"><input type="checkbox" name="actions" value="1" checked> Include <code>actions: write</code> permission (required for GitHub Actions runner / warm pool)</label>
        <label class="chk"><input type="checkbox" name="public" value="1"> Make App public (leave unchecked so only your account/org can install it)</label>

        <p class="note">Webhook URL: <code>${escapeHtml(webhookUrl)}</code></p>
        <p><button class="btn" type="submit">Create GitHub App on GitHub →</button></p>
      </form>
    </div>
    <div class="card">
      <h2>Permissions &amp; Events Included</h2>
      <ul class="meta">
        <li><strong>Permissions:</strong> Pull requests (R/W), Issues (R/W), Contents (R/W, used only by the Worker for resolving threads &amp; optional diagram branch; runners get read-only tokens), Checks (R/W), Metadata (R), optional Actions (R/W)</li>
        <li><strong>Events:</strong> <code>pull_request</code>, <code>issue_comment</code>, <code>pull_request_review_comment</code>, <code>check_run</code></li>
      </ul>
      <p class="note">Once you save <code>GITHUB_APP_PRIVATE_KEY</code> or <code>GITHUB_WEBHOOK_SECRET</code> on this Worker, <code>/setup</code> disables itself automatically (returns 404).</p>
    </div>
  `);
}

function renderManifestRedirect(actionUrl: string, manifestJson: string, nonce: string): string {
  return page('Redirecting to GitHub…', `
    <div class="card">
      <h1>Redirecting to GitHub…</h1>
      <p>Submitting your LiteCR App manifest to GitHub. Click below if you are not redirected automatically.</p>
      <form id="manifest-form" method="POST" action="${escapeHtml(actionUrl)}">
        <input type="hidden" name="manifest" value="${escapeHtml(manifestJson)}">
        <button class="btn" type="submit">Continue to GitHub →</button>
      </form>
    </div>
    <script nonce="${nonce}">document.getElementById('manifest-form').submit();</script>
  `);
}

function renderCallbackSuccess(app: ManifestConversion, runnerToken: string, nonce: string): string {
  const idStr = String(app.id);
  const slug = app.slug;
  const installUrl = SLUG_RE.test(slug) ? `${GITHUB_WEB_ORIGIN}/apps/${slug}/installations/new` : '';
  const pemFilename = SLUG_RE.test(slug) ? `${slug}.private-key.pem` : 'litecr-app.private-key.pem';
  const varsObj: Record<string, string> = { BOT_SLUG: slug, GITHUB_APP_ID: idStr };
  const hasOAuth = Boolean(app.client_id && app.client_secret);
  const personalOwner = app.owner?.type === 'User' && app.owner.login
    ? app.owner.login.toLowerCase()
    : '';
  const oauthVarsObj: Record<string, string> = hasOAuth
    ? (personalOwner
      ? { GITHUB_OAUTH_CLIENT_ID: app.client_id! }
      : { GITHUB_OAUTH_CLIENT_ID: app.client_id!, ADMIN_USERS: 'your-github-username' })
    : {};
  const oauthVarsSnippet = hasOAuth ? JSON.stringify(oauthVarsObj, null, 2) : '';
  const varsSnippet = JSON.stringify(varsObj, null, 2);
  const secretCommands = [
    `npx wrangler secret put GITHUB_WEBHOOK_SECRET`,
    `npx wrangler secret put GITHUB_APP_PRIVATE_KEY < ${pemFilename}`,
    `npx wrangler secret put RUNNER_TOKEN`,
    ...(hasOAuth ? [`npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET   # enables GitHub sign-in on /admin`] : []),
    `npx wrangler secret put ANTHROPIC_API_KEY   # or OPENAI_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY / MODEL_API_KEY`,
  ].join('\n');

  const oauthNote = personalOwner
    ? `Your App already has <code>/admin/oauth/callback</code> registered. Add <code>GITHUB_OAUTH_CLIENT_ID</code> and save <code>GITHUB_OAUTH_CLIENT_SECRET</code> to enable <code>/admin</code> — as a personal App, <code>@${escapeHtml(personalOwner)}</code> is authorized automatically when <code>ADMIN_USERS</code> is left blank:`
    : `Your App already has <code>/admin/oauth/callback</code> registered. Add <code>GITHUB_OAUTH_CLIENT_ID</code>, set <code>ADMIN_USERS</code> to the GitHub username(s) allowed to administer this org App, and save <code>GITHUB_OAUTH_CLIENT_SECRET</code> to enable <code>/admin</code>:`;

  const oauthCard = hasOAuth ? `
    <div class="card">
      <div class="row"><h2>4. Enable GitHub Sign-In for <code>/admin</code></h2><button class="btn btn-sec" type="button" data-copy="oauth-vars-json">Copy Vars JSON</button></div>
      <p>${oauthNote}</p>
      <pre id="oauth-vars-json">${escapeHtml(oauthVarsSnippet)}</pre>
      <div class="row"><label>GITHUB_OAUTH_CLIENT_SECRET</label><button class="btn btn-sec" type="button" data-copy="val-oauth-secret">Copy</button></div>
      <pre id="val-oauth-secret">${escapeHtml(app.client_secret!)}</pre>
    </div>` : '';

  const installBtn = installUrl
    ? `<a class="btn" href="${escapeHtml(installUrl)}" target="_blank" rel="noopener noreferrer">1. Install ${escapeHtml(slug)} on Repositories →</a>`
    : '';

  return page('LiteCR — GitHub App Created', `
    <div class="card">
      <div class="row"><h1>GitHub App Created</h1><span class="badge">${escapeHtml(slug)}</span></div>
      <p>Save these credentials now — this Worker does <strong>not</strong> store them. Once you run <code>wrangler secret put</code>, <code>/setup</code> automatically locks itself (404).</p>
      <p>${installBtn}</p>
    </div>

    <div class="card">
      <div class="row"><h2>2. Update <code>worker/wrangler.jsonc</code> vars</h2><button class="btn btn-sec" type="button" data-copy="vars-json">Copy JSON</button></div>
      <pre id="vars-json">${escapeHtml(varsSnippet)}</pre>
    </div>

    <div class="card">
      <div class="row"><h2>3. Save Worker Secrets</h2><button class="btn btn-sec" type="button" data-copy="secret-cmds">Copy Commands</button></div>
      <pre id="secret-cmds">${escapeHtml(secretCommands)}</pre>

      <div class="row"><label>GITHUB_WEBHOOK_SECRET</label><button class="btn btn-sec" type="button" data-copy="val-wh">Copy</button></div>
      <pre id="val-wh">${escapeHtml(app.webhook_secret)}</pre>

      <div class="row"><label>RUNNER_TOKEN (randomly generated for you)</label><button class="btn btn-sec" type="button" data-copy="val-rt">Copy</button></div>
      <pre id="val-rt">${escapeHtml(runnerToken)}</pre>

      <div class="row">
        <label>GITHUB_APP_PRIVATE_KEY (PEM)</label>
        <div>
          <button class="btn btn-sec" type="button" data-copy="val-pem">Copy PEM</button>
          <button class="btn btn-sec" type="button" id="dl-pem" data-filename="${escapeHtml(pemFilename)}">Download .pem</button>
        </div>
      </div>
      <textarea id="val-pem" readonly>${escapeHtml(app.pem)}</textarea>
      <p class="note">Then re-deploy with <code>npx wrangler deploy</code> so the new <code>BOT_SLUG</code> and <code>GITHUB_APP_ID</code> vars take effect. Once GitHub OAuth (<code>GITHUB_OAUTH_CLIENT_ID</code> + <code>GITHUB_OAUTH_CLIENT_SECRET</code>) is configured, open <code>/admin</code> on this Worker to sign in with GitHub and manage runtime settings.</p>
    </div>
    ${oauthCard}

    <script nonce="${nonce}">
      document.querySelectorAll('[data-copy]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var el = document.getElementById(btn.getAttribute('data-copy'));
          var text = el ? (el.value !== undefined ? el.value : el.textContent) : '';
          if (navigator.clipboard && text) {
            navigator.clipboard.writeText(text).then(function () {
              var orig = btn.textContent;
              btn.textContent = 'Copied!';
              setTimeout(function () { btn.textContent = orig; }, 1500);
            });
          }
        });
      });
      var dl = document.getElementById('dl-pem');
      if (dl) {
        dl.addEventListener('click', function () {
          var el = document.getElementById('val-pem');
          if (!el) return;
          var blob = new Blob([el.value], { type: 'application/x-pem-file' });
          var url = URL.createObjectURL(blob);
          var a = document.createElement('a');
          a.href = url;
          a.download = dl.getAttribute('data-filename') || 'litecr-app.private-key.pem';
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        });
      }
    </script>
  `);
}

function renderError(title: string, detail: string): string {
  return page(`LiteCR Setup — ${title}`, `
    <div class="card">
      <h1>${escapeHtml(title)}</h1>
      <p class="err">${escapeHtml(detail)}</p>
      <p><a class="btn" href="/setup">← Back to Setup</a></p>
    </div>
  `);
}

export async function handleSetup(
  req: Request,
  env: WorkerEnvVars,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  if (!isSetupEnabled(env)) return new Response('not found', { status: 404 });

  const url = new URL(req.url);
  const path = url.pathname;
  const isHttps = url.protocol === 'https:';

  if (path === '/setup' && req.method === 'GET') {
    return htmlResponse(renderSetupForm(url.origin));
  }

  if (path === '/setup' && req.method === 'POST') {
    const reqOrigin = req.headers.get('origin');
    if (reqOrigin && reqOrigin !== url.origin) {
      return htmlResponse(renderError('Invalid Origin', 'Cross-origin setup submissions are not allowed.'), { status: 403 });
    }
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return htmlResponse(renderSetupForm(url.origin, 'Invalid form submission.'), { status: 400 });
    }
    const name = validateAppName(String(form.get('name') ?? ''));
    if (!name) {
      return htmlResponse(renderSetupForm(url.origin, 'App name must be 1–34 characters without control characters.'), { status: 400 });
    }
    const org = validateOrg(String(form.get('org') ?? ''));
    if (org === null) {
      return htmlResponse(renderSetupForm(url.origin, 'Invalid GitHub organization name.'), { status: 400 });
    }
    const includeActions = Boolean(form.get('actions'));
    const isPublic = Boolean(form.get('public'));

    const state = randomHex(16);
    const cspNonce = randomHex(16);
    const manifest = buildAppManifest({ name, origin: url.origin, includeActions, isPublic });
    const ghPath = org ? `/organizations/${org}/settings/apps/new` : '/settings/apps/new';
    const actionUrl = `${GITHUB_WEB_ORIGIN}${ghPath}?state=${state}`;

    return htmlResponse(renderManifestRedirect(actionUrl, JSON.stringify(manifest), cspNonce), {
      cspNonce,
      formAction: GITHUB_WEB_ORIGIN,
      headers: { 'set-cookie': stateCookieHeader(state, isHttps, 900) },
    });
  }

  if (path === '/setup/callback' && req.method === 'GET') {
    const code = url.searchParams.get('code') || '';
    const state = url.searchParams.get('state') || '';
    const cookieState = readCookie(req, STATE_COOKIE);

    if (!state || !cookieState || !safeEqual(state, cookieState)) {
      return htmlResponse(
        renderError('Invalid State', 'Setup session expired or state mismatch. Please start again from /setup.'),
        { status: 400 },
      );
    }
    const clearCookie = stateCookieHeader('', isHttps, 0);
    if (!CODE_RE.test(code)) {
      return htmlResponse(
        renderError('Invalid Code', 'Missing or malformed GitHub App manifest code.'),
        { status: 400, headers: { 'set-cookie': clearCookie } },
      );
    }

    const api = (env.GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
    let res: Response;
    try {
      res = await fetchFn(`${api}/app-manifests/${code}/conversions`, {
        method: 'POST',
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'litecr',
          'x-github-api-version': '2022-11-28',
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return htmlResponse(
        renderError('GitHub API Unreachable', `Could not reach GitHub API: ${msg.slice(0, 200)}`),
        { status: 502, headers: { 'set-cookie': clearCookie } },
      );
    }

    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 200);
      return htmlResponse(
        renderError('Manifest Conversion Failed', `GitHub returned ${res.status}${text ? `: ${text}` : ''}`),
        { status: 502, headers: { 'set-cookie': clearCookie } },
      );
    }

    let data: Partial<ManifestConversion>;
    try {
      data = await res.json() as Partial<ManifestConversion>;
    } catch {
      return htmlResponse(
        renderError('Invalid Response', 'GitHub returned malformed JSON during manifest conversion.'),
        { status: 502, headers: { 'set-cookie': clearCookie } },
      );
    }

    if ((typeof data.id !== 'number' && typeof data.id !== 'string') ||
        typeof data.slug !== 'string' || !data.slug ||
        typeof data.pem !== 'string' || !data.pem ||
        typeof data.webhook_secret !== 'string' || !data.webhook_secret) {
      return htmlResponse(
        renderError('Incomplete Response', 'GitHub response is missing required App credentials (id, slug, pem, webhook_secret).'),
        { status: 502, headers: { 'set-cookie': clearCookie } },
      );
    }

    const cspNonce = randomHex(16);
    const runnerToken = randomHex(32);
    return htmlResponse(
      renderCallbackSuccess(data as ManifestConversion, runnerToken, cspNonce),
      { cspNonce, formAction: `'none'`, headers: { 'set-cookie': clearCookie } },
    );
  }

  return new Response('method not allowed', { status: 405 });
}
