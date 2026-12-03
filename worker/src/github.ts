// GitHub App auth for the Worker: App JWT (RS256 with WebCrypto) and cached installation tokens.

const enc = new TextEncoder();

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < view.length; i++) binary += String.fromCharCode(view[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const b64urlJson = (o: Record<string, unknown>): string => b64url(enc.encode(JSON.stringify(o)));

function derLen(n: number): number[] {
  if (n < 0x80) return [n];
  const out: number[] = [];
  let v = n;
  while (v > 0) { out.unshift(v & 0xff); v >>= 8; }
  return [0x80 | out.length, ...out];
}

function der(tag: number, body: ReadonlyArray<number> | Uint8Array): Uint8Array<ArrayBuffer> {
  const len = derLen(body.length);
  const out = new Uint8Array(new ArrayBuffer(1 + len.length + body.length));
  out[0] = tag;
  out.set(len, 1);
  out.set(body, 1 + len.length);
  return out;
}

// GitHub hands out PKCS#1 ("BEGIN RSA PRIVATE KEY"); WebCrypto takes PKCS#8. Wrap it when needed.
export function pemToPkcs8(pem: string): Uint8Array<ArrayBuffer> {
  const pkcs1 = /BEGIN RSA PRIVATE KEY/.test(pem);
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(b64);
  const raw = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) raw[i] = bin.charCodeAt(i);
  if (!pkcs1) return raw;
  const version = [0x02, 0x01, 0x00];
  const algo = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  return der(0x30, [...version, ...algo, ...der(0x04, raw)]);
}

export class GitHubAppError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export interface GitHubAppOptions {
  appId: string | number;
  privateKey: string;
  api?: string;
  userAgent?: string;
}

export interface CachedInstallationToken {
  token: string;
  exp: number;
}

interface GraphQLResponse<T> {
  data: T;
  errors?: Array<{ message: string }>;
}

type SubtleCryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export class GitHubApp {
  appId: string;
  pem: string;
  api: string;
  ua: string;
  tokens: Map<string, CachedInstallationToken>;
  repoInstall: Map<string, number>;
  private _key: Promise<SubtleCryptoKey> | null = null;
  private _jwt: string | null = null;
  private _jwtExp = 0;

  constructor({ appId, privateKey, api = 'https://api.github.com', userAgent = 'pr-review-bot' }: GitHubAppOptions) {
    this.appId = String(appId);
    this.pem = privateKey;
    this.api = api;
    this.ua = userAgent;
    this.tokens = new Map(); // installation id -> {token, exp}
    this.repoInstall = new Map(); // owner/repo -> installation id
  }

  async key(): Promise<SubtleCryptoKey> {
    this._key ||= crypto.subtle.importKey('pkcs8', pemToPkcs8(this.pem), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    return this._key;
  }

  async jwt(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this._jwt && this._jwtExp - now > 60) return this._jwt;
    const body = b64urlJson({ alg: 'RS256', typ: 'JWT' }) + '.' + b64urlJson({ iat: now - 60, exp: now + 540, iss: this.appId });
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await this.key(), enc.encode(body));
    this._jwt = body + '.' + b64url(sig);
    this._jwtExp = now + 540;
    return this._jwt;
  }

  async request<T = unknown>(
    method: string,
    url: string,
    { token, body }: { token?: string; body?: unknown } = {},
  ): Promise<T> {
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
    let json: unknown;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    if (!r.ok) {
      throw new GitHubAppError(`${method} ${url} -> ${r.status}: ${String(text).slice(0, 200)}`, r.status);
    }
    return json as T;
  }

  // A token for an installation, optionally narrowed to one repository (runners get only the repo they
  // review), reused until 10 minutes before it expires (they last an hour).
  async installationToken(
    installationId: number,
    repo?: string,
    minLifeMs = 10 * 60 * 1000,
    permissions?: Record<string, string>,
  ): Promise<CachedInstallationToken> {
    const key = installationId + ':' + (repo || '*') + ':' + JSON.stringify(permissions || {});
    const c = this.tokens.get(key);
    if (c && c.exp - Date.now() > minLifeMs) return c;
    const body = repo || permissions
      ? { ...(repo ? { repositories: [repo.split('/')[1]] } : {}), ...(permissions ? { permissions } : {}) }
      : undefined;
    const t = await this.request<{ token: string; expires_at: string }>(
      'POST',
      `/app/installations/${installationId}/access_tokens`,
      { body },
    );
    const v: CachedInstallationToken = { token: t.token, exp: Date.parse(t.expires_at) };
    this.tokens.set(key, v);
    return v;
  }

  async repoInstallation(repo: string): Promise<number> {
    let id = this.repoInstall.get(repo);
    if (!id) {
      const res = await this.request<{ id: number }>('GET', `/repos/${repo}/installation`);
      id = res.id;
      this.repoInstall.set(repo, id);
    }
    return id;
  }

  async graphql<T = unknown>(token: string, query: string, variables?: Record<string, unknown>): Promise<T> {
    const url = this.api.replace(/\/$/, '') + '/graphql';
    const r = await this.request<GraphQLResponse<T>>('POST', url, { token, body: { query, variables } });
    if (r.errors?.length) throw new Error('graphql: ' + r.errors.map(e => e.message).join('; '));
    return r.data;
  }
}
