import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MAX_STEPS, DEFAULT_MAX_TOKENS } from './agent.ts';
import { DEFAULT_REVIEW_MODEL, extractModelEnv } from './llm.ts';
import { parseVerifyMode } from './verify.ts';
import { parseDiagramMode } from './diagram-shared.ts';
import type { RunnerConfig } from './types.ts';

const list = (v: string | undefined): string[] => String(v || '').split(',').map(s => s.trim()).filter(Boolean);

// Reviewer settings, from the environment. Everything has a default except the bot's slug.
export function loadConfig(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): RunnerConfig {
  const bot = env.BOT_SLUG;
  if (!bot) throw new Error('BOT_SLUG is required (the GitHub App slug, e.g. my-review-bot)');
  const commandBot = String(env.REVIEW_COMMAND_BOT || '').trim().replace(/^@+/, '');
  const mention = commandBot || bot;
  const timeoutMs = Number(env.REVIEW_TIMEOUT_MS || 40 * 60 * 1000);
  const rawVerifyTimeout = Number(env.REVIEW_VERIFY_TIMEOUT_MS);
  const rawDiagramTimeout = Number(env.REVIEW_DIAGRAM_TIMEOUT_MS);
  const rawMaxSteps = Number(env.REVIEW_MAX_STEPS);
  const rawMaxTokens = Number(env.REVIEW_MAX_TOKENS);
  return {
    bot,
    botLogin: `${bot}[bot]`,
    command: `@${mention} review`,
    ...(commandBot ? { commandBot } : {}),
    // Authors whose PRs are reviewed automatically; empty = everyone. Commands work for anyone with write access.
    authors: list(env.REVIEW_AUTHORS).map(s => s.toLowerCase()), // logins are case-insensitive
    api: env.GITHUB_API || 'https://api.github.com',
    gitBase: env.GITHUB_GIT_BASE || 'https://github.com',
    workDir: env.WORK_DIR || path.join(os.tmpdir(), 'pr-review-bot'),
    model: env.REVIEW_MODEL || DEFAULT_REVIEW_MODEL,
    modelEnv: extractModelEnv(env),
    maxSteps: Number.isFinite(rawMaxSteps) && rawMaxSteps > 0 ? Math.floor(rawMaxSteps) : DEFAULT_MAX_STEPS,
    maxTokens: Number.isFinite(rawMaxTokens) && rawMaxTokens > 0 ? Math.floor(rawMaxTokens) : DEFAULT_MAX_TOKENS,
    timeoutMs,
    // Optional independent read-only verification pass ('off' | 'blocking' | 'all').
    verify: parseVerifyMode(env.REVIEW_VERIFY) || 'off',
    verifyModel: env.REVIEW_VERIFY_MODEL || '',
    verifyTimeoutMs: Number.isFinite(rawVerifyTimeout) && rawVerifyTimeout > 0 ? rawVerifyTimeout : Math.min(timeoutMs, 10 * 60 * 1000),
    // Optional visual PR diagram pass ('off' | 'auto' | 'always'); requires Worker DIAGRAMS=on.
    diagram: parseDiagramMode(env.REVIEW_DIAGRAM) || 'off',
    diagramModel: env.REVIEW_DIAGRAM_MODEL || '',
    diagramTimeoutMs: Number.isFinite(rawDiagramTimeout) && rawDiagramTimeout > 0 ? rawDiagramTimeout : Math.min(timeoutMs, 5 * 60 * 1000),
    maxDiffBytes: Number(env.REVIEW_MAX_DIFF_BYTES || 2 * 1024 * 1024),
  };
}
