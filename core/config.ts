import os from 'node:os';
import path from 'node:path';
import { parseVerifyMode } from './verify.ts';
import { parseDiagramMode } from './diagram-shared.ts';
import type { RunnerConfig } from './types.ts';

const list = (v: string | undefined): string[] => String(v || '').split(',').map(s => s.trim()).filter(Boolean);

// Reviewer settings, from the environment. Everything has a default except the bot's slug.
export function loadConfig(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): RunnerConfig {
  const bot = env.BOT_SLUG;
  if (!bot) throw new Error('BOT_SLUG is required (the GitHub App slug, e.g. my-review-bot)');
  const timeoutMs = Number(env.REVIEW_TIMEOUT_MS || 40 * 60 * 1000);
  const rawVerifyTimeout = Number(env.REVIEW_VERIFY_TIMEOUT_MS);
  const rawDiagramTimeout = Number(env.REVIEW_DIAGRAM_TIMEOUT_MS);
  return {
    bot,
    botLogin: `${bot}[bot]`,
    command: `@${bot} review`,
    // Authors whose PRs are reviewed automatically; empty = everyone. Commands work for anyone with write access.
    authors: list(env.REVIEW_AUTHORS).map(s => s.toLowerCase()), // logins are case-insensitive
    api: env.GITHUB_API || 'https://api.github.com',
    gitBase: env.GITHUB_GIT_BASE || 'https://github.com',
    workDir: env.WORK_DIR || path.join(os.tmpdir(), 'pr-review-bot'),
    claudeBin: env.CLAUDE_BIN || 'claude',
    model: env.REVIEW_MODEL || '',
    timeoutMs,
    // Optional independent read-only verification pass ('off' | 'blocking' | 'all').
    verify: parseVerifyMode(env.REVIEW_VERIFY) || 'off',
    verifyModel: env.REVIEW_VERIFY_MODEL || '',
    verifyTimeoutMs: Number.isFinite(rawVerifyTimeout) && rawVerifyTimeout > 0 ? rawVerifyTimeout : Math.min(timeoutMs, 10 * 60 * 1000),
    // Optional visual PR diagram pass ('off' | 'auto' | 'always'); requires Worker DIAGRAMS=on.
    diagram: parseDiagramMode(env.REVIEW_DIAGRAM) || 'off',
    diagramModel: env.REVIEW_DIAGRAM_MODEL || '',
    diagramTimeoutMs: Number.isFinite(rawDiagramTimeout) && rawDiagramTimeout > 0 ? rawDiagramTimeout : Math.min(timeoutMs, 5 * 60 * 1000),
    // Extra environment variables the reviewer process may see (it gets a minimal environment).
    reviewerEnv: list(env.REVIEWER_ENV),
    maxDiffBytes: Number(env.REVIEW_MAX_DIFF_BYTES || 2 * 1024 * 1024),
  };
}
