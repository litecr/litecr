import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_REVIEW_MODEL,
  extractModelEnv,
  missingModelKeyMessage,
  reviewWithModelWithUsage,
  type ModelEnv,
} from '../core/llm.ts';
import { runAgentWithUsage } from '../core/agent.ts';
import {
  DIFF_FILE,
  LOG_FILE,
  RESULT_SCHEMA,
  VERIFY_SCHEMA,
  buildDiffPrompt,
  buildPrompt,
  buildVerifyPrompt,
} from '../core/prompt.ts';
import {
  applyVerifyDecisions,
  formatVerifyCandidates,
  parseVerifyMode,
  selectVerifyCandidates,
  validateVerifyResult,
} from '../core/verify.ts';
import { estimateUsageCostUsd } from '../core/metrics.ts';
import type { ModelComment, ModelReviewOutput, VerifyMode } from '../core/types.ts';
import {
  compareScorecards,
  formatScorecardMarkdown,
  formatScorecardText,
  scoreCase,
  scoreSuite,
  validateDataset,
  type EvalCase,
  type EvalRunInput,
  type EvalScorecard,
} from './scorer.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CASES_PATH = path.join(HERE, 'cases.json');

export type EvalMode = 'auto' | 'diff' | 'checkout';

export interface EvalCliOptions {
  casesPath: string;
  caseIds: string[];
  runs: number;
  model: string;
  verifyModel: string;
  verifyMode: VerifyMode;
  mode: EvalMode;
  dryRun: boolean;
  outPath?: string;
  markdownPath?: string;
  comparePath?: string;
}

export function parseEvalArgs(argv: readonly string[]): EvalCliOptions {
  const opts: EvalCliOptions = {
    casesPath: DEFAULT_CASES_PATH,
    caseIds: [],
    runs: 1,
    model: process.env.REVIEW_MODEL || DEFAULT_REVIEW_MODEL,
    verifyModel: process.env.REVIEW_VERIFY_MODEL || process.env.REVIEW_MODEL || DEFAULT_REVIEW_MODEL,
    verifyMode: parseVerifyMode(process.env.REVIEW_VERIFY) || 'off',
    mode: 'auto',
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = (): string => {
      const v = argv[++i];
      if (!v) throw new Error(`missing value for ${a}`);
      return v;
    };
    if (a === '--cases') opts.casesPath = path.resolve(next());
    else if (a === '--case') opts.caseIds.push(next());
    else if (a === '--runs') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 1 || n > 20) throw new Error('--runs must be an integer between 1 and 20');
      opts.runs = n;
    } else if (a === '--model') {
      opts.model = next();
      if (!process.env.REVIEW_VERIFY_MODEL) opts.verifyModel = opts.model;
    } else if (a === '--verify-model') {
      opts.verifyModel = next();
    } else if (a === '--verify') {
      const parsed = parseVerifyMode(next());
      if (!parsed) throw new Error('--verify must be off, blocking, or all');
      opts.verifyMode = parsed;
    } else if (a === '--mode') {
      const m = next();
      if (m !== 'auto' && m !== 'diff' && m !== 'checkout') throw new Error('--mode must be auto, diff, or checkout');
      opts.mode = m;
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--out') {
      opts.outPath = path.resolve(next());
    } else if (a === '--markdown') {
      opts.markdownPath = path.resolve(next());
    } else if (a === '--compare') {
      opts.comparePath = path.resolve(next());
    } else if (a === '--help' || a === '-h') {
      console.log(
        [
          'Usage: npm run eval -- [options]',
          '  --cases <file>          Path to eval cases JSON (default: eval/cases.json)',
          '  --case <id>             Run only matching case ID (repeatable)',
          '  --runs <n>              Repeat each case N times (default: 1)',
          '  --model <provider:id>   Model spec (default: REVIEW_MODEL or anthropic:claude-sonnet-5-5)',
          '  --verify <mode>         off | blocking | all (default: REVIEW_VERIFY or off)',
          '  --verify-model <spec>   Model spec for verifier pass',
          '  --mode <mode>           auto | diff | checkout (default: auto; uses checkout agent when case defines files)',
          '  --dry-run               Validate dataset & run deterministic mock self-check (no LLM calls)',
          '  --out <file>            Write JSON scorecard to file',
          '  --markdown <file>       Write Markdown scorecard to file',
          '  --compare <file>        Compare against baseline JSON scorecard; exit 2 on regression',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return opts;
}

export interface MaterializedCheckout {
  dir: string;
  cleanup: () => void;
}

/** Materializes a case's multi-file fixture and .pr-review metadata into a temporary checkout directory. */
export function materializeCaseCheckout(c: EvalCase, diff: string): MaterializedCheckout {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `litecr-eval-${c.id.replace(/[^a-zA-Z0-9_-]/g, '_')}-`));
  const rootReal = fs.realpathSync(dir);
  for (const [rel, content] of Object.entries(c.files || {})) {
    const clean = rel.replace(/\\/g, '/').trim();
    if (!clean || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean) || clean.split('/').includes('..')) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw new Error(`unsafe fixture path: ${rel}`);
    }
    const target = path.resolve(rootReal, clean);
    if (!target.startsWith(rootReal + path.sep)) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw new Error(`fixture path escapes temp root: ${rel}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
  fs.mkdirSync(path.join(rootReal, '.pr-review'), { recursive: true });
  fs.writeFileSync(path.join(rootReal, DIFF_FILE), diff, 'utf8');
  fs.writeFileSync(path.join(rootReal, LOG_FILE), `eval-head ${c.prTitle || c.title}\n`, 'utf8');
  return {
    dir: rootReal,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

async function resolveCaseDiff(c: EvalCase): Promise<string> {
  if (c.diff) return c.diff;
  if (!c.github) throw new Error(`case "${c.id}" has neither diff nor github source`);
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github.diff',
    'User-Agent': 'litecr-eval',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const url = `https://api.github.com/repos/${c.github.repo}/compare/${c.github.baseSha}...${c.github.headSha}`;
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`failed to fetch diff for ${c.id} (${res.status} ${res.statusText})`);
  return await res.text();
}

function dryRunComments(c: EvalCase): ModelComment[] {
  return c.expectedFindings.map(ef => ({
    path: ef.path,
    line: ef.lineRange[0],
    severity: ef.expectedSeverity === 'note' ? 'note' : 'blocking',
    body: `**[P1] ${ef.id}** — ${ef.description ?? ef.anyKeywords?.[0] ?? 'expected finding'}`,
    suggestion: null,
    agent_prompt: null,
  }));
}

async function runSingleCasePass(
  c: EvalCase,
  diff: string,
  opts: EvalCliOptions,
  env: ModelEnv,
): Promise<{ comments: ModelComment[]; latencyMs: number; estCostUsd: number }> {
  const started = Date.now();
  if (opts.dryRun) {
    return { comments: dryRunComments(c), latencyMs: 1, estCostUsd: 0 };
  }
  const repo = c.repo || c.github?.repo || 'eval/repo';
  const head = c.github?.headSha || '0000000000000000000000000000000000000000';
  const base = c.github?.baseSha || '1111111111111111111111111111111111111111';
  const pr = {
    number: c.github?.pr ?? 1,
    title: c.prTitle || c.title,
    body: c.prBody || '',
    head: { sha: head, ref: 'eval-head' },
    base: { sha: base, ref: 'main' },
  };
  const hasFiles = Boolean(c.files && Object.keys(c.files).length > 0);
  const useCheckout = opts.mode === 'checkout' || (opts.mode === 'auto' && hasFiles);
  let totalCost = 0;
  let parsed: ModelReviewOutput;

  if (useCheckout) {
    const checkout = materializeCaseCheckout(c, diff);
    try {
      const prompt = buildPrompt({
        bot: 'litecr-eval',
        repo,
        pr,
        base,
        head,
      });
      const first = await runAgentWithUsage<ModelReviewOutput>({
        cwd: checkout.dir,
        model: opts.model,
        prompt,
        schema: RESULT_SCHEMA,
        env,
        timeoutMs: 180_000,
      });
      totalCost += estimateUsageCostUsd(opts.model, first.usage) ?? 0;
      parsed = first.output;

      const candidates = selectVerifyCandidates(parsed.comments || [], opts.verifyMode);
      if (candidates.length > 0) {
        const verifyPrompt = buildVerifyPrompt({
          bot: 'litecr-eval',
          repo,
          pr,
          base,
          head,
          candidatesText: formatVerifyCandidates(candidates),
        });
        const verified = await runAgentWithUsage({
          cwd: checkout.dir,
          model: opts.verifyModel,
          prompt: verifyPrompt,
          schema: VERIFY_SCHEMA,
          env,
          timeoutMs: 120_000,
        });
        totalCost += estimateUsageCostUsd(opts.verifyModel, verified.usage) ?? 0;
        const decisions = validateVerifyResult(verified.output);
        parsed = applyVerifyDecisions(parsed, decisions, candidates).result;
      }
    } finally {
      checkout.cleanup();
    }
  } else {
    const prompt = buildDiffPrompt({
      bot: 'litecr-eval',
      repo,
      pr,
      diff,
      truncated: false,
    });
    const first = await reviewWithModelWithUsage<ModelReviewOutput>({
      model: opts.model,
      prompt,
      schema: RESULT_SCHEMA,
      env,
    });
    totalCost += estimateUsageCostUsd(opts.model, first.usage) ?? 0;
    parsed = first.output;

    const candidates = selectVerifyCandidates(parsed.comments || [], opts.verifyMode);
    if (candidates.length > 0) {
      const verifyPrompt = buildVerifyPrompt({
        bot: 'litecr-eval',
        repo,
        pr,
        base,
        head,
        candidatesText: formatVerifyCandidates(candidates),
      });
      const verified = await reviewWithModelWithUsage({
        model: opts.verifyModel,
        prompt: `${verifyPrompt}\n\n<pr-diff>\n${diff}\n</pr-diff>`,
        schema: VERIFY_SCHEMA,
        env,
      });
      totalCost += estimateUsageCostUsd(opts.verifyModel, verified.usage) ?? 0;
      const decisions = validateVerifyResult(verified.output);
      parsed = applyVerifyDecisions(parsed, decisions, candidates).result;
    }
  }

  return {
    comments: parsed.comments || [],
    latencyMs: Date.now() - started,
    estCostUsd: totalCost,
  };
}

async function main(): Promise<void> {
  const opts = parseEvalArgs(process.argv.slice(2));
  const raw = JSON.parse(fs.readFileSync(opts.casesPath, 'utf8'));
  const dataset = validateDataset(raw);
  const selected = opts.caseIds.length
    ? dataset.cases.filter(c => opts.caseIds.includes(c.id))
    : dataset.cases;
  if (!selected.length) throw new Error('no eval cases matched the given --case filter');

  const modelEnv = extractModelEnv(process.env);
  if (!opts.dryRun) {
    const missing = missingModelKeyMessage(opts.model, modelEnv);
    if (missing) throw new Error(`${missing} (or pass --dry-run to validate the benchmark offline)`);
  }

  const caseScores = [];
  for (const c of selected) {
    const diff = await resolveCaseDiff(c);
    const runs: EvalRunInput[] = [];
    for (let r = 0; r < opts.runs; r++) {
      try {
        const res = await runSingleCasePass(c, diff, opts, modelEnv);
        runs.push({ runIndex: r + 1, ...res });
      } catch (err) {
        runs.push({
          runIndex: r + 1,
          comments: [],
          latencyMs: 0,
          estCostUsd: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    caseScores.push(scoreCase(c, runs));
  }

  const scorecard = scoreSuite(caseScores, {
    model: opts.dryRun ? 'dry-run' : opts.model,
    verifyMode: opts.verifyMode,
    runsPerCase: opts.runs,
  });

  let diff;
  if (opts.comparePath) {
    const baseline = JSON.parse(fs.readFileSync(opts.comparePath, 'utf8')) as EvalScorecard;
    diff = compareScorecards(baseline, scorecard);
  }

  console.log(formatScorecardText(scorecard, diff));
  if (opts.outPath) {
    fs.writeFileSync(opts.outPath, `${JSON.stringify(scorecard, null, 2)}\n`);
  }
  if (opts.markdownPath) {
    fs.writeFileSync(opts.markdownPath, `${formatScorecardMarkdown(scorecard, diff)}\n`);
  }
  if (diff?.regressed) {
    process.exitCode = 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
