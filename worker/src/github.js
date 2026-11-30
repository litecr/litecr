// GitHub App auth for the Worker: App JWT (RS256 with WebCrypto) and cached installation tokens.

const enc = new TextEncoder();
const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlJson = o => b64url(enc.encode(JSON.stringify(o)));

function derLen(n) {
  if (n < 0x80) return [n];
  const out = []; while (n > 0) { out.unshift(n & 0xff); n >>= 8; }
  return [0x80 | out.length, ...out];
}
const der = (tag, body) => new Uint8Array([tag, ...derLen(body.length), ...body]);

// GitHub hands out PKCS#1 ("BEGIN RSA PRIVATE KEY"); WebCrypto takes PKCS#8. Wrap it when needed.
export function pemToPkcs8(pem) {
  const pkcs1 = /BEGIN RSA PRIVATE KEY/.test(pem);
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const raw = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  if (!pkcs1) return raw;
  const version = [0x02, 0x01, 0x00];
  const algo = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  return der(0x30, [...version, ...algo, ...der(0x04, raw)]);
}

export class GitHubApp {
  constructor({ appId, privateKey, api = 'https://api.github.com', userAgent = 'pr-review-bot' }) {
    this.appId = String(appId); this.pem = privateKey; this.api = api; this.ua = userAgent;
    this.tokens = new Map(); // installation id -> {token, exp}
    this.repoInstall = new Map(); // owner/repo -> installation id
  }

  async key() {
    this._key ||= crypto.subtle.importKey('pkcs8', pemToPkcs8(this.pem), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    return this._key;
  }

  async jwt() {
    const now = Math.floor(Date.now() / 1000);
    if (this._jwt && this._jwtExp - now > 60) return this._jwt;
    const body = b64urlJson({ alg: 'RS256', typ: 'JWT' }) + '.' + b64urlJson({ iat: now - 60, exp: now + 540, iss: this.appId });
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await this.key(), enc.encode(body));
    this._jwt = body + '.' + b64url(sig); this._jwtExp = now + 540;
    return this._jwt;
  }

  async request(method, url, { token, body } = {}) {
    const r = await fetch(url.startsWith('http') ? url : this.api + url, {
      method,
      headers: {
        authorization: 'Bearer ' + (token || await this.jwt()),
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': this.ua,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    if (!r.ok) { const e = new Error(`${method} ${url} -> ${r.status}: ${String(text).slice(0, 200)}`); e.status = r.status; throw e; }
    return json;
  }

  // A token for an installation, optionally narrowed to one repository (runners get only the repo they
  // review), reused until 10 minutes before it expires (they last an hour).
  async installationToken(installationId, repo, minLifeMs = 10 * 60 * 1000, permissions) {
    const key = installationId + ':' + (repo || '*') + ':' + JSON.stringify(permissions || {});
    const c = this.tokens.get(key);
    if (c && c.exp - Date.now() > minLifeMs) return c;
    const body = repo || permissions ? { ...(repo ? { repositories: [repo.split('/')[1]] } : {}), ...(permissions ? { permissions } : {}) } : undefined;
    const t = await this.request('POST', `/app/installations/${installationId}/access_tokens`, { body });
    const v = { token: t.token, exp: Date.parse(t.expires_at) };
    this.tokens.set(key, v);
    return v;
  }

  async repoInstallation(repo) {
    let id = this.repoInstall.get(repo);
    if (!id) { id = (await this.request('GET', `/repos/${repo}/installation`)).id; this.repoInstall.set(repo, id); }
    return id;
  }

  async graphql(token, query, variables) {
    const url = this.api.replace(/\/$/, '') + '/graphql';
    const r = await this.request('POST', url, { token, body: { query, variables } });
    if (r.errors?.length) throw new Error('graphql: ' + r.errors.map(e => e.message).join('; '));
    return r.data;
  }
}
