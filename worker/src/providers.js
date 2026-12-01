import { modelKeys } from './llm.js';
// Review providers. Each one answers an offer of a pending task with
//   'assigned'     it took the task (the hub has marked it assigned to this provider)
//   'wait'         it could take it later (busy, briefly offline)
//   'unavailable'  it cannot take it now; a cascade moves on at once
// The PROVIDER setting is a JSON tree of them (default: {"type":"worker"}), e.g.
//   {"type":"cascade","after":180,"providers":[{"type":"self-hosted"},{"type":"github-actions","repo":"me/runner"}]}

export function buildProvider(spec, hub, path = 'p') {
  if (typeof spec === 'string') spec = JSON.parse(spec);
  switch (spec.type) {
    case 'self-hosted': return new SelfHosted(spec, hub, path);
    case 'github-actions': return new GitHubActions(spec, hub, path);
    case 'cascade': return new Cascade(spec, hub, path);
    case 'worker': return new InWorker(spec, hub, path);
    default: throw new Error(`unknown provider type ${spec.type}`);
  }
}

const MIN = 60 * 1000;

class SelfHosted {
  constructor(spec, hub, path) {
    this.hub = hub; this.path = path; this.kind = 'self-hosted';
    this.leaseMs = 60 * MIN;
    this.offlineAfter = Number(spec.offlineAfter ?? 60) * 1000; // no runner for this long = unavailable
  }
  async offer(task) {
    const runner = this.hub.freeRunner();
    if (runner) {
      await this.hub.assignToRunner(task, this.path, runner);
      return 'assigned';
    }
    if (this.hub.runnerCount() > 0) return 'wait'; // connected but busy
    return Date.now() - this.hub.lastRunnerSeen() > this.offlineAfter ? 'unavailable' : 'wait';
  }
  fail() { return false; }
}

class GitHubActions {
  constructor(spec, hub, path) {
    if (!spec.repo) throw new Error('github-actions provider needs "repo" (owner/name of the runner repository)');
    this.hub = hub; this.path = path; this.kind = 'github-actions';
    this.leaseMs = 60 * MIN; // counted from the run's claim; the job itself times out at 45 minutes
    this.repo = spec.repo;
    this.workflow = spec.workflow || 'review.yml';
    this.ref = spec.ref || 'main';
    this.max = Number(spec.maxConcurrency ?? 2);
  }
  async offer(task) {
    if (this.hub.inflight(this.path) >= this.max) return 'wait';
    try {
      await this.hub.dispatchWorkflow(task, this.path, this);
      return 'assigned';
    } catch (e) {
      this.hub.notify(`could not start the review workflow in ${this.repo}: ${e.message}`, `dispatch:${this.path}`);
      return 'unavailable';
    }
  }
  fail() { return false; }
}

// Reviews in the Worker itself from the diff alone (GitHub API + a model API call). Needs the
// model API key (see worker/src/llm.js for providers and their keys); without it, unavailable.
class InWorker {
  constructor(spec, hub, path) {
    this.hub = hub; this.path = path; this.kind = 'worker';
    this.leaseMs = 15 * MIN;
    this.model = spec.model || 'claude-sonnet-5-5';
    this.max = Number(spec.maxConcurrency ?? 2);
    this.maxDiffBytes = Number(spec.maxDiffKB ?? 300) * 1024;
  }
  async offer(task) {
    if (!modelKeys(this.model, this.hub.env)) return 'unavailable';
    if (this.hub.inflight(this.path) >= this.max) return 'wait';
    await this.hub.reviewInWorker(task, this.path, this);
    return 'assigned';
  }
  fail() { return false; }
}

// Tries its providers in order. Moves to the next one when the current one is unavailable, has kept
// the task waiting longer than `after` seconds, or failed it (a retry goes to the next provider).
class Cascade {
  constructor(spec, hub, path) {
    if (!Array.isArray(spec.providers) || !spec.providers.length) throw new Error('cascade provider needs "providers"');
    this.hub = hub; this.path = path; this.kind = 'cascade';
    this.after = Number(spec.after ?? 180) * 1000;
    this.children = spec.providers.map((s, i) => buildProvider(s, hub, `${path}.${i}`));
  }
  stage(task) {
    const st = task.sched[this.path];
    return st && st.i < this.children.length ? st : { i: 0, since: task.updated_at || Date.now() };
  }
  async offer(task) {
    const now = Date.now();
    let st = this.stage(task);
    for (;;) {
      task.sched[this.path] = st; // before the offer: a child that takes the task saves it with this stage
      const r = await this.children[st.i].offer(task);
      if (r === 'assigned') return r;
      const last = st.i === this.children.length - 1;
      if (!last && (r === 'unavailable' || now - st.since >= this.after)) { st = { i: st.i + 1, since: now }; continue; }
      task.sched[this.path] = st;
      return r;
    }
  }
  fail(task, providerPath) {
    const st = this.stage(task);
    const child = this.children[st.i];
    if (providerPath !== child.path && !providerPath.startsWith(child.path + '.')) return false;
    if (child.fail(task, providerPath)) return true; // a nested cascade moved on
    if (st.i === this.children.length - 1) return false;
    task.sched[this.path] = { i: st.i + 1, since: Date.now() };
    return true;
  }
}
