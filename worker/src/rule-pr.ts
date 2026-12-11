// One-click guardrail Rule PR creator for /admin Suggested Rules & Checklist.
// Creates a branch, commits .github/review-bot.yml or AGENTS.md, and opens a PR via GitHub REST API.
import type { AnalyticsGeneratedRuleItem } from '../../core/metrics.ts';
import { GitHubApp, GitHubAppError } from './github.ts';
import { isOwnerAllowed, repoOwner, type AllowedOwnersPolicy } from './util.ts';

export type GuardrailTarget = 'yaml' | 'agents';

export const GUARDRAIL_START_MARKER = '<!-- litecr-guardrails:start -->';
export const GUARDRAIL_END_MARKER = '<!-- litecr-guardrails:end -->';

const WRITE_PERMISSIONS = { contents: 'write', pull_requests: 'write', metadata: 'read' } as const;

export interface CreateGuardrailPrArgs {
  app: Pick<GitHubApp, 'repoInstallation' | 'installationToken' | 'request'>;
  repo: string;
  target: GuardrailTarget;
  content: string;
  rules: readonly AnalyticsGeneratedRuleItem[];
  days: number;
  policy: AllowedOwnersPolicy;
  resolveAppOwner: () => Promise<string>;
  now?: number;
}

export interface CreateGuardrailPrResult {
  prUrl: string;
  prNumber: number;
  branch: string;
  path: string;
  existed: boolean;
}

export class RulePrError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

export function base64ToUtf8(b64: string): string {
  const cleaned = String(b64 || '').replace(/\s+/g, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** Merges generated guardrail markdown into an existing AGENTS.md using idempotent HTML markers. */
export function mergeAgentsMarkdown(existing: string | null, generated: string): string {
  const block = `${GUARDRAIL_START_MARKER}\n${generated.trim()}\n${GUARDRAIL_END_MARKER}`;
  if (!existing || !existing.trim()) return `${block}\n`;
  const startIdx = existing.indexOf(GUARDRAIL_START_MARKER);
  const endIdx = existing.indexOf(GUARDRAIL_END_MARKER);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + GUARDRAIL_END_MARKER.length);
    return `${before}${block}${after}`;
  }
  const sep = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  return `${existing}${sep}${block}\n`;
}

export function isValidRepoName(repo: string): boolean {
  return /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo) && !repo.includes('..');
}

function buildPrBody(args: {
  path: string;
  target: GuardrailTarget;
  days: number;
  existed: boolean;
  rules: readonly AnalyticsGeneratedRuleItem[];
}): string {
  const windowLabel = args.days > 0 ? `last ${args.days} days` : 'all recorded history';
  const lines: string[] = [
    `Generated from LiteCR review analytics (${windowLabel}) via \`/admin\`.`,
    '',
    `- **Target file**: \`${args.path}\` (${args.existed ? 'updated existing file' : 'created new file'})`,
  ];
  if (args.existed && args.target === 'yaml') {
    lines.push('- **Note**: An existing `.github/review-bot.yml` was present; please review the diff carefully to preserve any custom settings before merging.');
  }
  if (args.rules.length > 0) {
    lines.push('', '### Signals behind these rules');
    for (const r of args.rules) {
      lines.push(`- **${r.kind}** (\`${r.path}\`): ${r.summary}${r.evidence ? ` — ${r.evidence}` : ''}`);
    }
  }
  return lines.join('\n');
}

export async function createGuardrailRulePr(args: CreateGuardrailPrArgs): Promise<CreateGuardrailPrResult> {
  const repo = String(args.repo || '').trim();
  if (!isValidRepoName(repo)) {
    throw new RulePrError('repo must be a valid owner/repo slug', 400);
  }
  const appOwner = await args.resolveAppOwner().catch(() => '');
  if (!isOwnerAllowed(repoOwner(repo), args.policy, appOwner)) {
    throw new RulePrError(`Repository ${repo} is outside ALLOWED_OWNERS`, 403);
  }

  const path = args.target === 'agents' ? 'AGENTS.md' : '.github/review-bot.yml';
  const rawContent = String(args.content || '').trim();
  if (!rawContent) {
    throw new RulePrError('Generated rule content is empty', 400);
  }

  let installationId: number;
  try {
    installationId = await args.app.repoInstallation(repo);
  } catch (err) {
    const status = err instanceof GitHubAppError ? err.status : 502;
    throw new RulePrError(
      status === 404
        ? `GitHub App is not installed on ${repo}`
        : `Could not resolve GitHub App installation for ${repo}: ${err instanceof Error ? err.message : String(err)}`,
      status === 404 ? 404 : 502,
    );
  }

  let token: string;
  try {
    const tok = await args.app.installationToken(installationId, repo, 5 * 60 * 1000, WRITE_PERMISSIONS);
    token = tok.token;
  } catch (err) {
    const status = err instanceof GitHubAppError ? err.status : 502;
    if (status === 403 || status === 422) {
      throw new RulePrError(
        `GitHub App lacks write permissions on ${repo}. Grant "Contents: Read & write" and "Pull requests: Read & write" in your GitHub App settings to enable one-click Rule PRs.`,
        403,
      );
    }
    throw new RulePrError(
      `Could not mint write installation token for ${repo}: ${err instanceof Error ? err.message : String(err)}`,
      502,
    );
  }

  const repoInfo = await args.app.request<{ default_branch: string }>('GET', `/repos/${repo}`, { token });
  const defaultBranch = String(repoInfo.default_branch || 'main').trim();
  const encodedBranch = defaultBranch.split('/').map(encodeURIComponent).join('/');
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');

  const baseRef = await args.app.request<{ object: { sha: string } }>(
    'GET',
    `/repos/${repo}/git/ref/heads/${encodedBranch}`,
    { token },
  );
  const baseSha = baseRef.object.sha;

  // Read target file on the default branch BEFORE creating a remote branch,
  // so no-op updates or transient read failures never leave orphaned branches.
  let existingSha: string | undefined;
  let existingText: string | null = null;
  try {
    const existing = await args.app.request<{ type?: string; sha?: string; content?: string; encoding?: string }>(
      'GET',
      `/repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(defaultBranch)}`,
      { token },
    );
    if (existing?.sha) existingSha = existing.sha;
    if (existing?.content && existing.encoding === 'base64') {
      existingText = base64ToUtf8(existing.content);
    } else if (existingSha && args.target === 'agents') {
      throw new RulePrError(
        `Existing ${path} on ${repo} could not be read as a regular UTF-8 file (e.g. >1 MB or non-file); refusing to overwrite.`,
        409,
      );
    }
  } catch (err) {
    if (err instanceof RulePrError) throw err;
    if (!(err instanceof GitHubAppError && err.status === 404)) {
      throw err;
    }
  }

  const finalContent = args.target === 'agents'
    ? mergeAgentsMarkdown(existingText, rawContent)
    : `${rawContent}\n`;

  if (existingText !== null && finalContent === existingText) {
    throw new RulePrError(`${path} is already up to date with the suggested guardrails.`, 409);
  }

  const now = args.now ?? Date.now();
  const dateStamp = new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = (now % 100000).toString(36).padStart(4, '0');
  const targetSlug = args.target === 'agents' ? 'agents-md' : 'review-bot-yml';
  const branch = `litecr/guardrail-${targetSlug}-${dateStamp}-${suffix}`;

  await args.app.request('POST', `/repos/${repo}/git/refs`, {
    token,
    body: { ref: `refs/heads/${branch}`, sha: baseSha },
  });

  const commitMessage = args.target === 'agents'
    ? 'docs(agents): update review checklist guardrails from analytics'
    : 'chore(review-bot): update .github/review-bot.yml guardrails from analytics';

  await args.app.request(
    'PUT',
    `/repos/${repo}/contents/${encodedPath}`,
    {
      token,
      body: {
        message: commitMessage,
        content: utf8ToBase64(finalContent),
        branch,
        ...(existingSha ? { sha: existingSha } : {}),
      },
    },
  );

  const title = args.target === 'agents'
    ? 'docs(agents): add suggested review checklist guardrails'
    : 'chore(review-bot): add suggested review guardrails';
  const pr = await args.app.request<{ html_url: string; number: number }>(
    'POST',
    `/repos/${repo}/pulls`,
    {
      token,
      body: {
        title,
        head: branch,
        base: defaultBranch,
        body: buildPrBody({
          path,
          target: args.target,
          days: args.days,
          existed: Boolean(existingSha),
          rules: args.rules,
        }),
      },
    },
  );

  return {
    prUrl: pr.html_url,
    prNumber: pr.number,
    branch,
    path,
    existed: Boolean(existingSha),
  };
}
