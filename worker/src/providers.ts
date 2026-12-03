import { modelKeys } from './llm.ts';
import type { WorkerEnvVars } from './util.ts';
// Review providers. Each one answers an offer of a pending task with
//   'assigned'     it took the task (the hub has marked it assigned to this provider)
//   'wait'         it could take it later (busy, briefly offline)
//   'unavailable'  it cannot take it now; a cascade moves on at once
// The PROVIDER setting is a JSON tree of them (default: {"type":"worker"}), e.g.
//   {"type":"cascade","after":180,"providers":[{"type":"self-hosted"},{"type":"github-actions","repo":"me/runner"}]}

export type OfferOutcome = 'assigned' | 'wait' | 'unavailable';

export interface CascadeStage {
  i: number;
  since: number;
}

export interface SchedulableTask {
  id: number;
  repo: string;
  pr: number;
  updated_at?: number;
  sched: Record<string, CascadeStage>;
}

export interface ProviderHub<TTask extends SchedulableTask = SchedulableTask, TRunner = unknown> {
  env: WorkerEnvVars;
  freeRunner(): TRunner | null;
  runnerCount(): number;
  lastRunnerSeen(): number;
  assignToRunner(task: TTask, path: string, runner: TRunner): Promise<void>;
  inflight(path: string): number;
  dispatchWorkflow(task: TTask, path: string, provider: GitHubActions): Promise<void>;
  reviewInWorker(task: TTask, path: string, provider: InWorker): Promise<void>;
  notify(text: string, key?: string): void;
}

export interface ProviderSpec {
  type: string;
  offlineAfter?: number;
  repo?: string;
  workflow?: string;
  ref?: string;
  maxConcurrency?: number;
  model?: string;
  maxDiffKB?: number;
  after?: number;
  providers?: ProviderSpec[];
}

export interface ProviderNode<TTask extends SchedulableTask = SchedulableTask> {
  readonly path: string;
  readonly kind: 'self-hosted' | 'github-actions' | 'worker' | 'cascade';
  readonly leaseMs?: number;
  readonly children?: ProviderNode<TTask>[];
  offer(task: TTask): Promise<OfferOutcome>;
  fail(task: TTask, providerPath: string): boolean;
}

export function buildProvider<TTask extends SchedulableTask = SchedulableTask, TRunner = unknown>(
  spec: string | ProviderSpec,
  hub: ProviderHub<TTask, TRunner>,
  path = 'p',
): ProviderNode<TTask> {
  const parsed: ProviderSpec = typeof spec === 'string' ? JSON.parse(spec) as ProviderSpec : spec;
  switch (parsed.type) {
    case 'self-hosted': return new SelfHosted(parsed, hub, path);
    case 'github-actions': return new GitHubActions(parsed, hub, path);
    case 'cascade': return new Cascade(parsed, hub, path);
    case 'worker': return new InWorker(parsed, hub, path);
    default: throw new Error(`unknown provider type ${parsed.type}`);
  }
}

const MIN = 60 * 1000;

export class SelfHosted<TTask extends SchedulableTask = SchedulableTask, TRunner = unknown> implements ProviderNode<TTask> {
  hub: ProviderHub<TTask, TRunner>;
  path: string;
  kind: 'self-hosted' = 'self-hosted';
  leaseMs = 60 * MIN;
  offlineAfter: number;

  constructor(spec: ProviderSpec, hub: ProviderHub<TTask, TRunner>, path: string) {
    this.hub = hub;
    this.path = path;
    this.offlineAfter = Number(spec.offlineAfter ?? 60) * 1000; // no runner for this long = unavailable
  }

  async offer(task: TTask): Promise<OfferOutcome> {
    const runner = this.hub.freeRunner();
    if (runner) {
      await this.hub.assignToRunner(task, this.path, runner);
      return 'assigned';
    }
    if (this.hub.runnerCount() > 0) return 'wait'; // connected but busy
    return Date.now() - this.hub.lastRunnerSeen() > this.offlineAfter ? 'unavailable' : 'wait';
  }

  fail(): boolean { return false; }
}

export class GitHubActions<TTask extends SchedulableTask = SchedulableTask, TRunner = unknown> implements ProviderNode<TTask> {
  hub: ProviderHub<TTask, TRunner>;
  path: string;
  kind: 'github-actions' = 'github-actions';
  leaseMs = 60 * MIN; // counted from the run's claim; the job itself times out at 45 minutes
  repo: string;
  workflow: string;
  ref: string;
  max: number;

  constructor(spec: ProviderSpec, hub: ProviderHub<TTask, TRunner>, path: string) {
    if (!spec.repo) throw new Error('github-actions provider needs "repo" (owner/name of the runner repository)');
    this.hub = hub;
    this.path = path;
    this.repo = spec.repo;
    this.workflow = spec.workflow || 'review.yml';
    this.ref = spec.ref || 'main';
    this.max = Number(spec.maxConcurrency ?? 2);
  }

  async offer(task: TTask): Promise<OfferOutcome> {
    if (this.hub.inflight(this.path) >= this.max) return 'wait';
    try {
      await this.hub.dispatchWorkflow(task, this.path, this as unknown as GitHubActions);
      return 'assigned';
    } catch (e) {
      this.hub.notify(`could not start the review workflow in ${this.repo}: ${e instanceof Error ? e.message : String(e)}`, `dispatch:${this.path}`);
      return 'unavailable';
    }
  }

  fail(): boolean { return false; }
}

// Reviews in the Worker itself from the diff alone (GitHub API + a model API call). Needs the
// model API key (see worker/src/llm.ts for providers and their keys); without it, unavailable.
export class InWorker<TTask extends SchedulableTask = SchedulableTask, TRunner = unknown> implements ProviderNode<TTask> {
  hub: ProviderHub<TTask, TRunner>;
  path: string;
  kind: 'worker' = 'worker';
  leaseMs = 15 * MIN;
  model: string;
  max: number;
  maxDiffBytes: number;

  constructor(spec: ProviderSpec, hub: ProviderHub<TTask, TRunner>, path: string) {
    this.hub = hub;
    this.path = path;
    this.model = spec.model || 'claude-sonnet-5-5';
    this.max = Number(spec.maxConcurrency ?? 2);
    this.maxDiffBytes = Number(spec.maxDiffKB ?? 300) * 1024;
  }

  async offer(task: TTask): Promise<OfferOutcome> {
    if (!modelKeys(this.model, this.hub.env)) return 'unavailable';
    if (this.hub.inflight(this.path) >= this.max) return 'wait';
    await this.hub.reviewInWorker(task, this.path, this as unknown as InWorker);
    return 'assigned';
  }

  fail(): boolean { return false; }
}

// Tries its providers in order. Moves to the next one when the current one is unavailable, has kept
// the task waiting longer than `after` seconds, or failed it (a retry goes to the next provider).
export class Cascade<TTask extends SchedulableTask = SchedulableTask, TRunner = unknown> implements ProviderNode<TTask> {
  hub: ProviderHub<TTask, TRunner>;
  path: string;
  kind: 'cascade' = 'cascade';
  after: number;
  children: ProviderNode<TTask>[];

  constructor(spec: ProviderSpec, hub: ProviderHub<TTask, TRunner>, path: string) {
    if (!Array.isArray(spec.providers) || !spec.providers.length) throw new Error('cascade provider needs "providers"');
    this.hub = hub;
    this.path = path;
    this.after = Number(spec.after ?? 180) * 1000;
    this.children = spec.providers.map((s, i) => buildProvider(s, hub, `${path}.${i}`));
  }

  stage(task: TTask): CascadeStage {
    const st = task.sched[this.path];
    return st && st.i < this.children.length ? st : { i: 0, since: task.updated_at || Date.now() };
  }

  async offer(task: TTask): Promise<OfferOutcome> {
    const now = Date.now();
    let st = this.stage(task);
    for (;;) {
      task.sched[this.path] = st; // before the offer: a child that takes the task saves it with this stage
      const r = await this.children[st.i]!.offer(task);
      if (r === 'assigned') return r;
      const last = st.i === this.children.length - 1;
      if (!last && (r === 'unavailable' || now - st.since >= this.after)) { st = { i: st.i + 1, since: now }; continue; }
      task.sched[this.path] = st;
      return r;
    }
  }

  fail(task: TTask, providerPath: string): boolean {
    const st = this.stage(task);
    const child = this.children[st.i]!;
    if (providerPath !== child.path && !providerPath.startsWith(child.path + '.')) return false;
    if (child.fail(task, providerPath)) return true; // a nested cascade moved on
    if (st.i === this.children.length - 1) return false;
    task.sched[this.path] = { i: st.i + 1, since: Date.now() };
    return true;
  }
}
