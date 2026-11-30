// Minimal GitHub REST client on fetch. The API base is configurable so tests can point it at a fake.
export class GitHubError extends Error {
  constructor(message, status, body) { super(message); this.status = status; this.body = body; }
}

export function github({ token, api = 'https://api.github.com', userAgent = 'pr-review-bot' }) {
  // raw: return the body as text (file contents and diffs must not be parsed as JSON).
  return async function gh(method, url, { body, accept, raw = false } = {}) {
    const r = await fetch(url.startsWith('http') ? url : api + url, {
      method,
      headers: {
        authorization: 'Bearer ' + token,
        accept: accept || 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': userAgent,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    if (raw && r.ok) return text;
    let json; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    if (!r.ok) throw new GitHubError(`${method} ${url} -> ${r.status}: ${text.slice(0, 300)}`, r.status, json);
    return json;
  };
}
