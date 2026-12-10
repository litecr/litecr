/**
 * Staged Cloudflare Worker review engine designed for Free Plan constraints
 * (10ms CPU / 50 subrequests per invocation).
 *
 * Each PR review runs across Durable Object alarm stages:
 *   prepare -> review -> verify -> diagram -> publish
 *
 * Thread follow-up reviews are lightweight and run in a single invocation with
 * read-only GitHub API tools.
 */

import { generateText, jsonSchema, Output } from 'ai';
import {
  buildStructuredPrDiff,
  buildWorkerAgentPrompt,
  fetchRepoTree,
  runGitHubAgentWithUsage,
  type StructuredDiffFileStat,
} from '../../core/github-agent.ts';
import { BASE_MERGED_NOTE, previousSection } from '../../core/history.ts';
import { formatLinkedIssues } from '../../core/issues.ts';
import { languageModel, type LanguageModelInstance, type ModelEnv } from '../../core/llm.ts';
import {
  buildMermaidDiagramPrompt,
  buildMermaidRepairPrompt,
  isMaterialForMermaid,
  MAX_MERMAID_DIAGRAMS,
  MERMAID_SCHEMA,
  validateMermaidCode,
  type MermaidModelOutput,
  type ValidatedMermaidBundle,
} from '../../core/mermaid.ts';
import {
  buildSignedDiagramUrls,
  buildStatelessDiagramPrompt,
  STATELESS_DIAGRAM_SCHEMA,
  type StatelessDiagramBundle,
  type StatelessRenderedView,
} from '../../core/stateless-svg.ts';
import {
  addUsageStats,
  detectCodingAgent,
  estimateUsageCostUsd,
  extractAiSdkUsage,
  type StageTimings,
  type UsageStats,
} from '../../core/metrics.ts';
import {
  buildThreadDiffPrompt,
  buildVerifyPrompt,
  RESULT_SCHEMA,
  THREAD_SCHEMA,
  VERIFY_SCHEMA,
} from '../../core/prompt.ts';
import { filterDiff, formatPathInstructions, matchPathInstructions } from '../../core/repo-config.ts';
import { finalizeReviewTask, prepareReviewContext, type PreparedReviewContext } from '../../core/task.ts';
import { runThreadTask, threadText } from '../../core/thread.ts';
import type {
  DiagramMode,
  GitHubClient,
  ModelReviewOutput,
  ReviewProduceOutput,
  ReviewProduceResult,
  TaskConfig,
  TaskExecutionResult,
  TaskPayload,
  ThreadModelOutput,
  VerifyMode,
  VerifyResultPayload,
} from '../../core/types.ts';
import {
  applyVerifyDecisions,
  formatVerifyCandidates,
  resolveVerifyMode,
  selectVerifyCandidates,
  validateVerifyResult,
} from '../../core/verify.ts';
import { publishMermaidDiagram, publishStatelessSvgDiagram } from './assets.ts';
import type { GitHubApp } from './github.ts';

export type WorkerRunStage = 'prepare' | 'review' | 'verify' | 'diagram' | 'publish';

export const MAX_WORKER_STAGE_ATTEMPTS = 3;

export type WorkerStageAttemptDecision =
  | { action: 'abort'; reason: string }
  | { action: 'run'; state: WorkerRunState };

export function prepareWorkerStageAttempt(state: WorkerRunState): WorkerStageAttemptDecision {
  const prevAttempts = state.stageAttempts || 0;
  if (prevAttempts >= MAX_WORKER_STAGE_ATTEMPTS) {
    return {
      action: 'abort',
      reason: `worker stage "${state.stage}" aborted repeatedly`,
    };
  }
  return {
    action: 'run',
    state: { ...state, stageAttempts: prevAttempts + 1 },
  };
}

export interface WorkerReviewConfig extends TaskConfig {
  model: string;
  maxDiffBytes: number;
  maxSteps: number;
  verifyMode: VerifyMode;
  verifyModel: string;
  diagramMode: DiagramMode;
  diagramModel: string;
  diagramsEnabled: boolean;
  workerOrigin?: string;
  diagramSigningSecret?: string;
}

export interface PersistedStatelessSvgBundle {
  title: string;
  summary: string;
  headSha: string;
  views: StatelessRenderedView[];
}

export type PersistedProducedReview = Omit<ReviewProduceOutput, 'diff'>;

export interface WorkerRunState {
  taskId: number;
  providerPath: string;
  attempt: number;
  stage: WorkerRunStage;
  stageAttempts?: number;
  task: TaskPayload;
  prepared?: PreparedReviewContext;
  diff?: string;
  truncated?: boolean;
  since?: string | null;
  sinceCut?: boolean;
  sinceNote?: string | null;
  rewritten?: boolean;
  includedFiles?: string[];
  excludedFiles?: number;
  changedFiles?: StructuredDiffFileStat[];
  allExcluded?: number;
  repoTree?: string[];
  produced?: PersistedProducedReview;
  mermaidBundle?: ValidatedMermaidBundle;
  statelessSvgBundle?: PersistedStatelessSvgBundle;
  usage?: UsageStats;
  stages?: StageTimings;
  estCostUsd?: number;
  aiAgent?: string;
}

export interface AdvanceStageDeps {
  gh: GitHubClient;
  app: GitHubApp;
  inst: number;
  modelEnv: ModelEnv;
  config: WorkerReviewConfig;
  log?: (...args: unknown[]) => void;
  modelOverride?: LanguageModelInstance;
}

export type AdvanceStageOutcome =
  | { done: false; state: WorkerRunState }
  | { done: true; result: TaskExecutionResult };

const asText = (d: unknown): string => (typeof d === 'string' ? d : JSON.stringify(d));

function mergeCost(
  prev: number | undefined,
  modelId: string,
  usage: UsageStats | undefined,
): number | undefined {
  const c = estimateUsageCostUsd(modelId, usage);
  if (c == null) return prev;
  return Number(((prev ?? 0) + c).toFixed(6));
}

function resolveDiagramMode(state: WorkerRunState, config: WorkerReviewConfig): DiagramMode {
  if (!config.diagramsEnabled) return 'off';
  const repoMode = state.prepared?.repoConfig.diagram;
  if (repoMode === 'off' || repoMode === 'auto' || repoMode === 'always') return repoMode;
  return config.diagramMode;
}

function shouldVerify(state: WorkerRunState, config: WorkerReviewConfig): boolean {
  const mode = resolveVerifyMode({ verify: config.verifyMode }, state.prepared?.repoConfig);
  if (mode === 'off') return false;
  const produced = state.produced;
  if (!produced) return false;
  return selectVerifyCandidates(produced.comments, mode).length > 0;
}

function shouldDiagram(state: WorkerRunState, config: WorkerReviewConfig): boolean {
  const mode = resolveDiagramMode(state, config);
  if (mode === 'off') return false;
  if (!state.changedFiles?.length || !state.diff) return false;
  return isMaterialForMermaid(state.changedFiles, mode).material;
}

function validateMermaidOutput(raw: MermaidModelOutput | null | undefined, head: string): {
  bundle: ValidatedMermaidBundle | null;
  errors: string[];
} {
  if (!raw || raw.skip) return { bundle: null, errors: [] };
  const entries = Array.isArray(raw.diagrams) ? raw.diagrams.slice(0, MAX_MERMAID_DIAGRAMS) : [];
  if (!entries.length) return { bundle: null, errors: ['diagrams array is empty'] };

  const valid: Array<{ title: string; caption?: string; code: string }> = [];
  const errors: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i]!;
    const check = validateMermaidCode(item.code);
    if (check.ok) {
      valid.push({
        title: String(item.title || `Diagram ${i + 1}`).trim(),
        ...(item.caption ? { caption: String(item.caption).trim() } : {}),
        code: check.code,
      });
    } else {
      errors.push(`Diagram #${i + 1} ("${item.title || 'untitled'}"): ${check.errors.join('; ')}`);
    }
  }
  if (!valid.length) return { bundle: null, errors };
  return {
    bundle: {
      title: String(raw.title || 'Architecture & Flow Overview').trim(),
      summary: String(raw.summary || '').trim(),
      head,
      diagrams: valid,
    },
    errors,
  };
}

/**
 * Executes a single stage of a PR review state machine so each Durable Object
 * alarm invocation stays well under Cloudflare Workers Free Plan CPU and
 * subrequest limits.
 */
export async function advanceWorkerRunStage(
  state: WorkerRunState,
  deps: AdvanceStageDeps,
): Promise<AdvanceStageOutcome> {
  const { gh, app, inst, modelEnv, config, log = () => {} } = deps;
  const { task } = state;

  if (state.stage === 'prepare') {
    const prep = await prepareReviewContext(task, { gh, config, log });
    if ('status' in prep) {
      return { done: true, result: prep };
    }

    log('worker stage=prepare', `${task.repo}#${task.pr}@${prep.head.slice(0, 7)}`, task.trigger);
    const diffRes = await buildStructuredPrDiff({
      gh,
      repo: task.repo,
      prNumber: task.pr,
      pathFilters: prep.repoConfig.path_filters,
      maxDiffBytes: config.maxDiffBytes,
    });
    const allExcluded =
      prep.repoConfig.path_filters?.length && !diffRes.includedFiles.length && diffRes.excludedFiles.length
        ? diffRes.excludedFiles.length
        : 0;
    if (allExcluded) {
      if (task.trigger !== 'auto') {
        return {
          done: false,
          state: {
            ...state,
            prepared: prep,
            allExcluded,
            stageAttempts: 0,
            stage: 'publish',
          },
        };
      }
      return {
        done: true,
        result: { status: 'skipped', reason: 'all changed files excluded by path_filters', head: prep.head },
      };
    }

    // Compute since-last-review diff if previous round is an ancestor of head.
    let since: string | null = null;
    let rewritten = false;
    let baseMerged = false;
    let sinceFilteredOut = false;
    if (prep.previous?.lastSha && prep.previous.lastSha !== prep.head) {
      const url = `/repos/${task.repo}/compare/${prep.previous.lastSha}...${prep.head}`;
      const cmp = await gh<{ status?: string }>('GET', url).catch(() => null);
      rewritten = cmp?.status === 'diverged' || cmp?.status === 'behind';
      if (cmp?.status === 'ahead') {
        const mb = (sha: string): Promise<string | undefined> =>
          gh<{ merge_base_commit?: { sha?: string } }>('GET', `/repos/${task.repo}/compare/${prep.pr.base.sha}...${sha}`)
            .then(c => c?.merge_base_commit?.sha, () => undefined);
        const [oldBase, newBase] = await Promise.all([mb(prep.previous.lastSha), mb(prep.head)]);
        if (oldBase && newBase && oldBase !== newBase) baseMerged = true;
        else if (oldBase && newBase) {
          const rawSince = await gh('GET', url, { accept: 'application/vnd.github.diff', raw: true }).then(asText, () => null);
          if (rawSince != null) {
            const fs = filterDiff(rawSince, prep.repoConfig.path_filters);
            if (rawSince.trim() && !fs.diff.trim() && fs.excludedFiles.length) sinceFilteredOut = true;
            else since = fs.diff;
          }
        }
      }
    }

    let sinceCut = false;
    let sinceNote: string | null = baseMerged
      ? BASE_MERGED_NOTE
      : sinceFilteredOut
        ? 'Changes since the last review only touched files excluded by path_filters.'
        : null;
    if (since && since.length > config.maxDiffBytes - diffRes.diff.length) {
      const room = config.maxDiffBytes - diffRes.diff.length;
      if (room < 2048) {
        since = null;
        sinceNote = 'The diff since then did not fit in this prompt; judge earlier findings against the full diff.';
      } else {
        since = since.slice(0, room);
        sinceCut = true;
      }
    }

    // Fetch repo tree & commits in parallel (2 lightweight GitHub API calls).
    const [treeRes, commits] = await Promise.all([
      fetchRepoTree({ gh, repo: task.repo, sha: prep.head }),
      gh<Array<{ commit?: { message?: string } }>>('GET', `/repos/${task.repo}/pulls/${task.pr}/commits?per_page=100`).catch(() => null),
    ]);
    const repoTree = treeRes.paths;
    const commitMessages = Array.isArray(commits)
      ? commits.map(c => c?.commit?.message || '').filter(Boolean)
      : [];
    const aiAgent = detectCodingAgent(commitMessages, prep.pr.user?.login);

    return {
      done: false,
      state: {
        ...state,
        prepared: prep,
        diff: diffRes.diff,
        truncated: diffRes.truncated,
        since,
        sinceCut,
        sinceNote,
        rewritten,
        includedFiles: diffRes.includedFiles,
        excludedFiles: diffRes.excludedFiles.length,
        changedFiles: diffRes.files,
        repoTree,
        aiAgent,
        stages: { reviewMs: 0, verifyMs: 0, diagramMs: 0 },
        stageAttempts: 0,
        stage: 'review',
      },
    };
  }

  if (state.stage === 'review') {
    const prep = state.prepared;
    if (!prep || state.diff === undefined) {
      throw new Error('worker review stage missing prepared context or diff');
    }

    const stageStart = Date.now();
    const prev = previousSection(prep.previous, {
      head: prep.head,
      sinceNote: state.sinceNote,
      rewritten: state.rewritten,
      sinceDiff: state.since
        ? `the <since-last-review> block below${state.sinceCut ? ' (cut: only its start is shown, so a file missing from it may still have changed)' : ''}`
        : null,
    });
    const pathInstructions = formatPathInstructions(matchPathInstructions(prep.repoConfig, state.includedFiles || []));
    const prompt = buildWorkerAgentPrompt({
      bot: config.bot,
      repo: task.repo,
      pr: prep.pr,
      head: prep.head,
      diff: state.diff,
      truncated: state.truncated,
      previous: prev,
      since: state.since,
      pathInstructions,
      linkedIssues: formatLinkedIssues(prep.linkedIssues, task.repo),
      excludedFiles: state.excludedFiles || 0,
      hasTree: (state.repoTree?.length ?? 0) > 0,
    });

    const maxSteps = Math.max(2, Math.min(config.maxSteps || 10, 12));
    const { output, usage, apiCalls, toolCalls } = await runGitHubAgentWithUsage<ModelReviewOutput>({
      gh,
      repo: task.repo,
      head: prep.head,
      diff: state.diff,
      since: state.since,
      treePaths: state.repoTree || [],
      env: modelEnv,
      model: config.model,
      prompt,
      schema: RESULT_SCHEMA,
      maxSteps,
      maxSubrequests: 22,
      modelOverride: deps.modelOverride,
    });

    const reviewMs = Date.now() - stageStart;
    log('worker stage=review', `tools=${toolCalls}`, `ghReqs=${apiCalls}`, `findings=${output.comments?.length ?? 0}`);

    const produced: PersistedProducedReview = {
      ...output,
      usage,
      aiAgent: state.aiAgent,
    };
    const nextState: WorkerRunState = {
      ...state,
      produced,
      usage: addUsageStats(state.usage, usage),
      estCostUsd: mergeCost(state.estCostUsd, config.model, usage),
      stages: {
        reviewMs,
        verifyMs: state.stages?.verifyMs ?? 0,
        diagramMs: state.stages?.diagramMs ?? 0,
      },
      stageAttempts: 0,
      stage: 'publish',
    };
    if (shouldVerify(nextState, config)) {
      nextState.stage = 'verify';
    } else if (shouldDiagram(nextState, config)) {
      nextState.since = undefined;
      nextState.includedFiles = undefined;
      nextState.stage = 'diagram';
    } else {
      nextState.since = undefined;
      nextState.includedFiles = undefined;
      nextState.repoTree = undefined;
      nextState.changedFiles = undefined;
    }
    return { done: false, state: nextState };
  }

  if (state.stage === 'verify') {
    const prep = state.prepared;
    const produced = state.produced;
    if (!prep || !produced || state.diff === undefined) {
      throw new Error('worker verify stage missing produced review');
    }

    const stageStart = Date.now();
    let updatedProduced = produced;
    let verifyUsage: UsageStats | undefined;
    let estCostUsd = state.estCostUsd;

    try {
      const mode = resolveVerifyMode({ verify: config.verifyMode }, prep.repoConfig);
      const candidates = selectVerifyCandidates(produced.comments, mode);
      if (candidates.length > 0) {
        const verifyModel = config.verifyModel || config.model;
        const pathInstructions = formatPathInstructions(matchPathInstructions(prep.repoConfig, state.includedFiles || []));
        const verifyPrompt = buildVerifyPrompt({
          bot: config.bot,
          repo: task.repo,
          pr: prep.pr,
          base: prep.pr.base?.sha || prep.pr.base?.ref || '',
          head: prep.head,
          candidatesText: formatVerifyCandidates(candidates),
          pathInstructions,
          linkedIssues: formatLinkedIssues(prep.linkedIssues, task.repo),
        });
        const { output, usage } = await runGitHubAgentWithUsage<VerifyResultPayload>({
          gh,
          repo: task.repo,
          head: prep.head,
          diff: state.diff,
          since: state.since,
          treePaths: state.repoTree || [],
          env: modelEnv,
          model: verifyModel,
          prompt: verifyPrompt,
          schema: VERIFY_SCHEMA,
          maxSteps: 6,
          maxSubrequests: 14,
          modelOverride: deps.modelOverride,
        });
        verifyUsage = usage;
        estCostUsd = mergeCost(estCostUsd, verifyModel, usage);

        const validated = validateVerifyResult(output);
        const prevMap = new Map((produced.previous || []).map(p => [p.ref, p.status]));
        const hasOpenPrevious = (prep.previous?.findings || []).some(f => {
          const st = prevMap.get(f.ref);
          return !st || st === 'still_present';
        });
        const applied = applyVerifyDecisions(produced, validated, candidates, { hasOpenPrevious });
        updatedProduced = {
          ...produced,
          ...applied.result,
          verifyDropped: applied.stats.dropped,
          verifyDowngraded: applied.stats.downgraded,
          verifyChecked: candidates.length,
        };
        log('worker stage=verify', `checked=${candidates.length}`, `dropped=${applied.stats.dropped}`, `downgraded=${applied.stats.downgraded}`);
      }
    } catch (e) {
      log('worker stage=verify error (fail-safe):', e instanceof Error ? e.message : String(e));
    }

    const verifyMs = Date.now() - stageStart;
    const nextState: WorkerRunState = {
      ...state,
      produced: updatedProduced,
      since: undefined,
      includedFiles: undefined,
      usage: addUsageStats(state.usage, verifyUsage),
      estCostUsd,
      stages: {
        reviewMs: state.stages?.reviewMs ?? 0,
        verifyMs,
        diagramMs: state.stages?.diagramMs ?? 0,
      },
      stageAttempts: 0,
      stage: 'publish',
    };
    if (shouldDiagram(nextState, config)) {
      nextState.stage = 'diagram';
    } else {
      nextState.repoTree = undefined;
      nextState.changedFiles = undefined;
    }
    return { done: false, state: nextState };
  }

  if (state.stage === 'diagram') {
    const prep = state.prepared;
    if (!prep || state.diff === undefined) {
      return {
        done: false,
        state: { ...state, repoTree: undefined, changedFiles: undefined, stageAttempts: 0, stage: 'publish' },
      };
    }

    const stageStart = Date.now();
    let diagramUsage: UsageStats | undefined;
    let estCostUsd = state.estCostUsd;
    let mermaidBundle: ValidatedMermaidBundle | undefined;
    let statelessSvgBundle: PersistedStatelessSvgBundle | undefined;

    try {
      const diagModel = config.diagramModel || config.model;
      const model = deps.modelOverride || languageModel(diagModel, modelEnv);
      const normalizedOrigin = (config.workerOrigin || '').trim().replace(/\/+$/, '');
      const canStatelessSvg = Boolean(
        normalizedOrigin
        && /^https:\/\/[^/\s]+$/i.test(normalizedOrigin)
        && config.diagramSigningSecret,
      );

      let fallbackToMermaid = !canStatelessSvg;

      if (canStatelessSvg) {
        try {
          const svgPrompt = buildStatelessDiagramPrompt({
            bot: config.bot,
            repo: task.repo,
            pr: prep.pr,
            head: prep.head,
            diff: state.diff,
            reviewSummary: state.produced?.summary,
          });
          const svgRes = await generateText({
            model,
            prompt: svgPrompt,
            output: Output.object({ schema: jsonSchema<StatelessDiagramBundle>(STATELESS_DIAGRAM_SCHEMA) }),
          });
          const uSvg = extractAiSdkUsage(svgRes.totalUsage ?? svgRes.usage);
          diagramUsage = addUsageStats(diagramUsage, uSvg);
          estCostUsd = mergeCost(estCostUsd, diagModel, uSvg);

          const out = svgRes.output;
          if (out && !out.skip && Array.isArray(out.diagrams) && out.diagrams.length) {
            const views: StatelessRenderedView[] = [];
            for (const item of out.diagrams.slice(0, MAX_MERMAID_DIAGRAMS)) {
              const built = await buildSignedDiagramUrls({
                workerOrigin: normalizedOrigin,
                secret: config.diagramSigningSecret!,
                spec: item.spec,
              });
              if (built.ok) {
                views.push({
                  id: item.id,
                  title: item.title || item.spec.title,
                  caption: item.caption ?? null,
                  collapsed: Boolean(item.collapsed),
                  lightUrl: built.lightUrl,
                  darkUrl: built.darkUrl,
                });
              } else {
                log('worker stage=diagram stateless-svg view skipped:', item.id, built.reason);
              }
            }
            if (views.length) {
              statelessSvgBundle = {
                title: out.title || 'PR Architecture Diagram',
                summary: out.summary || '',
                headSha: prep.head,
                views,
              };
            } else {
              // All candidate views exceeded Camo URL limits or failed validation: fall back to native Mermaid.
              fallbackToMermaid = true;
            }
          }
        } catch (svgErr) {
          log('worker stage=diagram stateless-svg failed, falling back to mermaid:', svgErr instanceof Error ? svgErr.message : String(svgErr));
          fallbackToMermaid = true;
        }
      }

      if (fallbackToMermaid) {
        const prompt = buildMermaidDiagramPrompt({
          bot: config.bot,
          repo: task.repo,
          pr: prep.pr,
          head: prep.head,
          diff: state.diff,
          reviewSummary: state.produced?.summary,
        });
        const res = await generateText({
          model,
          prompt,
          output: Output.object({ schema: jsonSchema<MermaidModelOutput>(MERMAID_SCHEMA) }),
        });
        const u1 = extractAiSdkUsage(res.totalUsage ?? res.usage);
        diagramUsage = addUsageStats(diagramUsage, u1);
        estCostUsd = mergeCost(estCostUsd, diagModel, u1);

        const first = validateMermaidOutput(res.output, prep.head);
        if (first.bundle && !first.errors.length) {
          mermaidBundle = first.bundle;
        } else if (first.errors.length && res.output && !res.output.skip) {
          // One lightweight repair pass for syntax errors.
          try {
            const repairPrompt = buildMermaidRepairPrompt(res.output, first.errors);
            const repaired = await generateText({
              model,
              prompt: repairPrompt,
              output: Output.object({ schema: jsonSchema<MermaidModelOutput>(MERMAID_SCHEMA) }),
            });
            const u2 = extractAiSdkUsage(repaired.totalUsage ?? repaired.usage);
            diagramUsage = addUsageStats(diagramUsage, u2);
            estCostUsd = mergeCost(estCostUsd, diagModel, u2);
            const second = validateMermaidOutput(repaired.output, prep.head);
            if (second.bundle) {
              mermaidBundle = second.bundle;
            } else if (first.bundle) {
              mermaidBundle = first.bundle;
            }
          } catch (repairErr) {
            log('worker stage=diagram repair failed:', repairErr instanceof Error ? repairErr.message : String(repairErr));
            if (first.bundle) mermaidBundle = first.bundle;
          }
        } else if (first.bundle) {
          mermaidBundle = first.bundle;
        }
      }
      log(
        'worker stage=diagram',
        statelessSvgBundle
          ? `statelessSvg=${statelessSvgBundle.views.length}`
          : `mermaid=${mermaidBundle?.diagrams.length ?? 0}`,
      );
    } catch (e) {
      log('worker stage=diagram error (fail-safe):', e instanceof Error ? e.message : String(e));
    }

    const diagramMs = Date.now() - stageStart;
    return {
      done: false,
      state: {
        ...state,
        repoTree: undefined,
        changedFiles: undefined,
        mermaidBundle,
        statelessSvgBundle,
        usage: addUsageStats(state.usage, diagramUsage),
        estCostUsd,
        stages: {
          reviewMs: state.stages?.reviewMs ?? 0,
          verifyMs: state.stages?.verifyMs ?? 0,
          diagramMs,
        },
        stageAttempts: 0,
        stage: 'publish',
      },
    };
  }

  // stage === 'publish'
  const prep = state.prepared;
  if (!prep) {
    throw new Error('worker publish stage missing prepared context');
  }

  const rawOut: ReviewProduceResult = state.allExcluded
    ? { skipped: 'all changed files excluded by path_filters', allExcluded: state.allExcluded }
    : {
        ...(state.produced as PersistedProducedReview),
        diff: state.diff ?? '',
        usage: state.usage,
        estCostUsd: state.estCostUsd,
        stages: state.stages,
        aiAgent: state.aiAgent,
      };

  const result = await finalizeReviewTask(task, prep, rawOut, {
    gh,
    config,
    log,
    attempt: `${state.taskId}.${state.attempt}`,
  });

  if (result.status === 'done' && state.statelessSvgBundle?.views.length) {
    try {
      const pub = await publishStatelessSvgDiagram({
        app,
        inst,
        repo: task.repo,
        pr: task.pr,
        bot: config.botLogin,
        bundle: state.statelessSvgBundle,
      });
      if (pub.commentId) {
        log('worker stateless svg diagram published', pub.commentId);
      } else if (pub.skipped) {
        log('worker stateless svg diagram skipped:', pub.skipped);
      }
    } catch (e) {
      log('worker stateless svg diagram publish failed (non-fatal):', e instanceof Error ? e.message : String(e));
    }
  } else if (result.status === 'done' && state.mermaidBundle?.diagrams.length) {
    try {
      const pub = await publishMermaidDiagram({
        app,
        inst,
        repo: task.repo,
        pr: task.pr,
        bot: config.botLogin,
        bundle: state.mermaidBundle,
      });
      if (pub.commentUrl) {
        log('worker mermaid diagram published', pub.commentUrl);
      } else if (pub.skipped) {
        log('worker mermaid diagram skipped:', pub.skipped);
      }
    } catch (e) {
      log('worker mermaid publish error (fail-safe):', e instanceof Error ? e.message : String(e));
    }
  }

  return { done: true, result };
}

/**
 * Runs a lightweight thread follow-up in the Worker with read-only GitHub API tools
 * so the bot can inspect surrounding code before answering a developer's reply.
 */
export async function runWorkerThreadReview(
  task: TaskPayload,
  { gh, modelEnv, config, attempt = '', log = () => {} }: {
    gh: GitHubClient;
    modelEnv: ModelEnv;
    config: WorkerReviewConfig;
    attempt?: string;
    log?: (...args: unknown[]) => void;
  },
): Promise<TaskExecutionResult> {
  return runThreadTask(task, {
    gh,
    config,
    attempt,
    log,
    produce: async (ctx) => {
      const [diff, file, treeRes] = await Promise.all([
        gh('GET', `/repos/${task.repo}/pulls/${task.pr}`, { accept: 'application/vnd.github.diff', raw: true })
          .then(d => asText(d).slice(0, Math.floor(config.maxDiffBytes / 2)), () => ''),
        gh('GET', `/repos/${task.repo}/contents/${ctx.path.split('/').map(encodeURIComponent).join('/')}?ref=${ctx.pr.head.sha}`, { accept: 'application/vnd.github.raw', raw: true })
          .then(d => asText(d).slice(0, Math.floor(config.maxDiffBytes / 2)), () => null),
        fetchRepoTree({ gh, repo: task.repo, sha: ctx.pr.head.sha }),
      ]);
      const repoTree = treeRes.paths;
      const basePrompt = buildThreadDiffPrompt({
        bot: config.bot,
        repo: task.repo,
        pr: ctx.pr,
        head: ctx.pr.head.sha,
        path: ctx.path,
        line: ctx.line,
        thread: threadText(ctx),
        file,
        diff,
      });
      const toolHint = repoTree.length
        ? `\n\nYou also have read-only GitHub repository tools (list_dir, glob_files, read_file, grep_files) at commit ${ctx.pr.head.sha.slice(0, 12)}. Use them sparingly if you need to check another referenced file or caller before answering.`
        : '';
      const { output } = await runGitHubAgentWithUsage<ThreadModelOutput>({
        gh,
        repo: task.repo,
        head: ctx.pr.head.sha,
        diff,
        treePaths: repoTree,
        env: modelEnv,
        model: config.model,
        prompt: basePrompt + toolHint,
        schema: THREAD_SCHEMA,
        maxSteps: 6,
        maxSubrequests: 12,
      });
      return output;
    },
  });
}

