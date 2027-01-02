// The Hub Durable Object: keeps review tasks in SQLite, hands them to providers, holds the
// self-hosted runners' WebSockets, and reconciles against GitHub so no head goes unreviewed.
import { DurableObject } from 'cloudflare:workers';
import { GitHubApp } from './github.ts';
import { createGuardrailRulePr, RulePrError, type GuardrailTarget } from './rule-pr.ts';
import {
  buildProvider,
  InWorker,
  type CascadeStage,
  type ContainerRunner,
  type HttpRunner,
  type ProviderNode,
  type SchedulableTask,
} from './providers.ts';
import {
  AI_BASE_URL_KEYS,
  AI_SECRET_KEYS,
  createTaskCallbackToken,
  envDefaultsSnapshot,
  evaluateWeeklyDigestSlot,
  graphqlAuthorAllowed,
  isAppOwnerCacheFresh,
  isOwnerAllowed,
  mergeValidatedOverrides,
  normalizeAppOwnerResponse,
  parseAllowedOwners,
  parseCachedAppOwnerInfo,
  parseHttpRunnerEndpointInput,
  parseHttpRunnerVerifyResponse,
  prReviewKey,
  reopenWaitMs,
  repoOwner,
  safeEqual,
  sanitizeStoredOverrides,
  settings,
  shouldDeferThreadTask,
  validateAiBaseUrl,
  validateAiSecretValue,
  validateHttpRunnerUrl,
  validateRunnerTokenValue,
  type AiBaseUrlKey,
  type AiSecretKey,
  type AppOwnerInfo,
  type RuntimeSettingsOverrides,
  type WorkerEnvVars,
  type WorkerSettings,
} from './util.ts';
import type { AdminConfigSnapshot } from './admin.ts';
import {
  AI_PROVIDER_SPECS,
  aiSecretStatus,
  assertBaseUrlOverridesHaveKeys,
  buildEffectiveModelEnv,
  decryptAiSecretsMap,
  decryptSecret,
  encryptAiSecret,
  encryptSecret,
  sanitizeEncryptedAiSecretsMap,
  sanitizeEncryptedSecretEnvelope,
  type AiSecretStatusItem,
  type EncryptedAiSecretsMap,
  type EncryptedSecretEnvelope,
} from './secrets.ts';
import type { ModelEnv } from './llm.ts';
import { fetchProviderModels, resolveModelListCredentials } from './models.ts';
import { DEFAULT_REVIEW_MODEL, scopeModelEnv } from '../../core/llm.ts';
import type { RunnerRuntimeConfig } from '../../core/types.ts';
import { publishDiagram } from './assets.ts';
import {
  advanceWorkerRunStage,
  prepareWorkerStageAttempt,
  runWorkerThreadReview,
  type WorkerReviewConfig,
  type WorkerRunState,
} from './worker-runner.ts';
import {
  backfillAnalyticsFromGitHub,
  initAnalyticsSchema,
  purgeExpiredAnalytics,
  queryAnalytics,
  recordPrLifecycle,
  recordReviewRound,
} from './analytics.ts';
import type { PrLifecycleEvent } from './events.ts';
import {
  buildWeeklyDigest,
  normalizeVerdict,
  sanitizeReviewRoundMetrics,
  type AnalyticsDigestReport,
} from '../../core/metrics.ts';
import { github } from '../../core/github.ts';
import { runControlTask } from '../../core/task.ts';
import {
  parseCommand,
  lastPauseMarkerInfo,
  controlHandledInComments,
  isControlSuperseded,
} from '../../core/repo-config.ts';
import type {
  TaskExecutionResult,
  TaskPayload,
  TaskTrigger,
  Verdict,
} from '../../core/types.ts';

export interface WorkerEnv extends WorkerEnvVars {
  HUB: DurableObjectNamespace;
  REVIEWER_CONTAINER?: DurableObjectNamespace;
}

const MAX_ATTEMPTS = 3;
const LEASE_MS = 60 * 60 * 1000;        // no result this long after it started (claimed / assigned) = retried; > the 45-minute job timeout
const CLAIM_MS = 10 * 60 * 1000;        // a dispatched HTTP/container run that never claimed its task by then is retried
const ORPHAN_MS = 2 * 60 * 1000;        // a task whose self-hosted runner dropped and did not come back is re-offered
const TICK_MS = 15 * 1000;              // alarm cadence while tasks are pending or assigned
const WORKER_STAGE_DELAY_MS = 50;       // near-immediate alarm hop between staged in-Worker review phases
const KEEP_MS = 14 * 24 * 3600 * 1000;  // finished tasks are kept this long
const APP_OWNER_TTL_MS = 24 * 3600 * 1000; // cached GET /app owner login for default ALLOWED_OWNERS
const TERMINAL: readonly TaskState[] = ['done', 'skipped', 'failed'];
const CHECK_NAME = 'pr-review-bot';
// What runners may do with a task's token (never push code), and what reconciliation needs.
const RUNNER_PERMISSIONS = { contents: 'read', pull_requests: 'write', issues: 'write', metadata: 'read' } as const;
const READ_ONLY = { contents: 'read', pull_requests: 'read', issues: 'read', metadata: 'read' } as const;

type TaskState = 'pending' | 'assigned' | 'done' | 'skipped' | 'failed';

type TaskRow = {
  id: number;
  key: string;
  repo: string;
  pr: number;
  head_sha: string | null;
  trigger: string;
  comment_id: number | null;
  installation_id: number | null;
  state: string;
  provider: string | null;
  runner: string | null;
  assigned_at: number | null;
  claimed_at: number | null;
  orphan_at: number | null;
  attempts: number;
  sched: string;
  detail: string | null;
  source: string | null;
  created_at: number;
  updated_at: number;
  pending_since: number | null;
  again: number;
  check_id: number | null;
  check_state: string | null;
  verdict: string | null;
  review_url: string | null;
  requester: string | null;
  retry_at: number | null;
  reopens: number;
  repo_private: number | null;
};

type LoadedTask = Omit<TaskRow, 'sched' | 'trigger' | 'state'> & SchedulableTask & {
  trigger: TaskTrigger;
  state: TaskState;
};

type TaskUpdateFields = Partial<Omit<TaskRow, 'id' | 'sched' | 'updated_at'>>;

type IdRow = { id: number };
type CountRow = { n: number };
type KvRow = { v: string };
type StateCountRow = { state: string; n: number };
type RecentTaskRow = {
  id: number;
  repo: string;
  pr: number;
  head_sha: string | null;
  trigger: string;
  state: string;
  provider: string | null;
  attempts: number;
  detail: string | null;
  updated_at: number;
};

interface RunnerAttachment {
  authed: boolean;
  id?: string;
  name?: string;
  capacity?: number;
  at?: number;
  group?: string;
  bootId?: string;
  draining?: boolean;
}

interface AuthedRunnerAttachment {
  authed: true;
  id: string;
  name: string;
  capacity: number;
  at: number;
  group: string;
  bootId?: string;
  draining: boolean;
}

interface ConnectedRunner {
  ws: WebSocket;
  st: AuthedRunnerAttachment;
}

interface FreeRunner extends ConnectedRunner {
  free: number;
}

interface HubEventPayload {
  trigger: TaskTrigger;
  repo: string;
  repoPrivate?: boolean;
  pr: number;
  prAuthor?: string;
  headSha?: string;
  commentId?: number;
  rootId?: number;
  requester?: string;
  installationId?: number;
  delivery?: string;
}

interface UpsertTaskInput {
  repo: string;
  repoPrivate?: boolean;
  pr: number;
  headSha?: string;
  trigger: TaskTrigger;
  commentId?: number;
  rootId?: number;
  requester?: string;
  installationId?: number;
  source: string;
  force?: boolean;
}

interface ResultPayload {
  attempt?: number;
  runnerId?: string;
  status?: string;
  reason?: string;
  reviewId?: number;
  head?: string;
  findings?: number;
  verdict?: Verdict | string;
  reviewUrl?: string;
  resolve?: unknown[];
  diagram?: unknown;
  metrics?: unknown;
}

interface RunnerWsMessage extends ResultPayload {
  type?: string;
  token?: string;
  name?: string;
  capacity?: number;
  group?: string;
  bootId?: string;
  draining?: boolean;
  running?: unknown[];
  id?: number;
}

interface InstallationSummary {
  id: number;
  suspended_at?: string | null;
  account: {
    login: string;
    type: string;
  };
}

interface ResolveNodesData {
  nodes?: Array<{
    id?: string;
    isResolved?: boolean;
    pullRequest?: {
      number?: number;
      repository?: { nameWithOwner?: string };
    };
    comments?: {
      nodes?: Array<{ author?: { login?: string } }>;
    };
  } | null>;
}

interface ReconcileSearchPr {
  number: number;
  headRefOid: string;
  author?: { login?: string } | null;
  repository?: { nameWithOwner: string; isPrivate?: boolean } | null;
  reviews: {
    nodes: Array<{
      author?: { login?: string } | null;
      commit?: { oid?: string } | null;
      submittedAt: string;
      body?: string | null;
    }>;
  };
  comments: {
    nodes: Array<{
      databaseId: number;
      body?: string | null;
      createdAt: string;
      author?: { login?: string } | null;
    } | null>;
  };
  reviewThreads?: {
    nodes: Array<{
      isResolved: boolean;
      opening: { nodes: Array<{ databaseId: number; author?: { login?: string } | null }> };
      latest: { nodes: Array<{ databaseId: number; createdAt: string; author?: { login?: string } | null }> };
    }>;
  };
}

interface ReconcileSearchData {
  search: {
    pageInfo?: { hasNextPage: boolean; endCursor: string | null };
    nodes: Array<ReconcileSearchPr | null>;
  };
}

interface CheckRunOutcome {
  conclusion: 'neutral' | 'skipped' | 'success' | 'failure';
  output: {
    title: string;
    summary: string;
  };
}

interface StoredHttpRunnerAuth {
  url: string;
  token: EncryptedSecretEnvelope;
}

const HTTP_RUNNER_SECRET_KEY = 'HTTP_RUNNER_TOKEN';

function extractHttpProviderUrls(providerJson: string): string[] {
  let root: unknown;
  try {
    root = JSON.parse(providerJson);
  } catch {
    return [];
  }
  const urls: string[] = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const obj = node as Record<string, unknown>;
    if (obj.type === 'http' && typeof obj.url === 'string') {
      try { urls.push(validateHttpRunnerUrl(obj.url)); } catch {}
    }
    if (Array.isArray(obj.providers)) {
      for (const child of obj.providers) visit(child);
    }
  };
  visit(root);
  return urls;
}

export class Hub extends DurableObject<WorkerEnv> {
  declare env: WorkerEnv;
  sql: SqlStorage;
  overrides: RuntimeSettingsOverrides;
  cfg: WorkerSettings;
  aiSecretEnvelopes: EncryptedAiSecretsMap = {};
  aiSecretValues: Partial<Record<AiSecretKey, string>> = {};
  aiSecretUnreadable: AiSecretKey[] = [];
  httpRunnerAuth: StoredHttpRunnerAuth | null = null;
  httpRunnerToken: string | null = null;
  workerOrigin = '';
  checkChains: Map<number, Promise<void>>;
  diagramChains: Map<string, Promise<void>>;
  app: GitHubApp;
  provider: ProviderNode<LoadedTask>;
  dispatching = false;
  redispatch = false;
  containerBusySlots = new Map<string, Set<number>>();
  appOwnerCache: AppOwnerInfo | null = null;
  appOwnerPending: Promise<AppOwnerInfo | null> | null = null;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL,
      repo TEXT NOT NULL, pr INTEGER NOT NULL, head_sha TEXT, trigger TEXT NOT NULL, comment_id INTEGER,
      installation_id INTEGER, state TEXT NOT NULL, provider TEXT, runner TEXT, assigned_at INTEGER,
      claimed_at INTEGER, orphan_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, sched TEXT NOT NULL DEFAULT '{}',
      detail TEXT, source TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS tasks_state ON tasks (state)');
    try { this.sql.exec('ALTER TABLE tasks ADD COLUMN pending_since INTEGER'); } catch {} // since it last became pending
    try { this.sql.exec('ALTER TABLE tasks ADD COLUMN again INTEGER NOT NULL DEFAULT 0'); } catch {} // run once more when it ends
    for (const col of ['check_id INTEGER', 'check_state TEXT', 'verdict TEXT', 'review_url TEXT', 'requester TEXT', 'retry_at INTEGER', 'reopens INTEGER NOT NULL DEFAULT 0', 'repo_private INTEGER']) {
      try { this.sql.exec(`ALTER TABLE tasks ADD COLUMN ${col}`); } catch {} // the task's Check Run, visibility, and what it reports
    }
    this.checkChains = new Map();
    this.diagramChains = new Map();
    this.sql.exec('CREATE TABLE IF NOT EXISTS deliveries (delivery TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS worker_runs (task_id INTEGER PRIMARY KEY, state_json TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    initAnalyticsSchema(this.sql);
    this.overrides = this.loadOverrides();
    this.cfg = settings(env, this.overrides);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
    this.app = new GitHubApp({
      appId: env.GITHUB_APP_ID || '',
      privateKey: env.GITHUB_APP_PRIVATE_KEY || '',
      api: this.cfg.api,
      userAgent: this.cfg.bot,
    });
    this.provider = buildProvider<LoadedTask, FreeRunner>(this.cfg.provider, this);
    ctx.blockConcurrencyWhile(async () => {
      this.loadWorkerOrigin();
      await Promise.all([this.loadAiSecrets(), this.loadHttpRunnerAuth()]);
    });
  }

  loadWorkerOrigin(): void {
    const raw = this.sql.exec<KvRow>(`SELECT v FROM kv WHERE k = 'worker_origin'`).toArray()[0]?.v;
    if (!raw) {
      this.workerOrigin = '';
      return;
    }
    try {
      const parsed = new URL(validateHttpRunnerUrl(raw));
      this.workerOrigin = parsed.origin;
    } catch {
      this.workerOrigin = '';
    }
  }

  recordWorkerOrigin(raw: unknown): void {
    if (typeof raw !== 'string' || !raw.trim()) return;
    let origin: string;
    try {
      const parsed = new URL(validateHttpRunnerUrl(raw.trim()));
      origin = parsed.origin;
    } catch {
      return;
    }
    if (origin === this.workerOrigin) return;
    this.workerOrigin = origin;
    this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('worker_origin', ?)`, origin);
  }

  async loadHttpRunnerAuth(): Promise<void> {
    const raw = this.sql.exec<KvRow>(`SELECT v FROM kv WHERE k = 'admin_http_runner_auth'`).toArray()[0]?.v;
    if (!raw) {
      this.httpRunnerAuth = null;
      this.httpRunnerToken = null;
      return;
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const url = validateHttpRunnerUrl(parsed?.url);
      const token = sanitizeEncryptedSecretEnvelope(parsed?.token);
      if (!token) {
        this.httpRunnerAuth = null;
        this.httpRunnerToken = null;
        return;
      }
      const plain = await decryptSecret(this.env, HTTP_RUNNER_SECRET_KEY, token);
      this.httpRunnerAuth = { url, token };
      this.httpRunnerToken = plain && plain.length > 0 ? plain : null;
    } catch {
      this.httpRunnerAuth = null;
      this.httpRunnerToken = null;
    }
  }

  async verifyHttpRunnerEndpoint(
    cleanUrl: string,
    token: string,
    opts: { maxAttempts?: number; retryDelayMs?: number } = {},
  ): Promise<ReturnType<typeof parseHttpRunnerVerifyResponse>> {
    const maxAttempts = Math.max(1, opts.maxAttempts ?? 1);
    const retryDelayMs = opts.retryDelayMs ?? 1500;
    let last: ReturnType<typeof parseHttpRunnerVerifyResponse> = {
      ok: false,
      status: 0,
      latencyMs: 0,
      error: `Could not reach ${cleanUrl}/verify`,
    };
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const started = Date.now();
      try {
        // Cloudflare Workers rejects error-mode redirects unless fetch_redirect_error is enabled;
        // redirect: 'manual' prevents following redirects or forwarding Bearer tokens everywhere.
        const res = await fetch(`${cleanUrl}/verify`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: '{}',
          redirect: 'manual',
          signal: AbortSignal.timeout(15_000),
        });
        const latencyMs = Date.now() - started;
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel().catch(() => {});
          return parseHttpRunnerVerifyResponse(res.status, false, '', latencyMs);
        }
        const text = await res.text();
        last = parseHttpRunnerVerifyResponse(res.status, res.ok, text, latencyMs);
        if (last.ok || (res.status !== 502 && res.status !== 503 && res.status !== 504)) {
          return last;
        }
      } catch (err) {
        const latencyMs = Date.now() - started;
        last = {
          ok: false,
          status: 0,
          latencyMs,
          error: `Could not reach ${cleanUrl}/verify: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      }
    }
    return last;
  }

  async resolveHttpRunnerToken(
    cleanUrl: string,
    opts: { explicitToken?: string } = {},
  ): Promise<string> {
    if (opts.explicitToken) return opts.explicitToken;
    if (this.httpRunnerAuth && this.httpRunnerAuth.url === cleanUrl && this.httpRunnerToken) {
      return this.httpRunnerToken;
    }
    return String(this.env.RUNNER_TOKEN || '').trim();
  }

  async loadAiSecrets(): Promise<void> {
    const raw = this.sql.exec<KvRow>(`SELECT v FROM kv WHERE k = 'admin_ai_secrets'`).toArray()[0]?.v;
    if (!raw) {
      this.aiSecretEnvelopes = {};
      this.aiSecretValues = {};
      this.aiSecretUnreadable = [];
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.aiSecretEnvelopes = {};
      this.aiSecretValues = {};
      this.aiSecretUnreadable = [];
      return;
    }
    const envelopes = sanitizeEncryptedAiSecretsMap(parsed);
    const { values, unreadable } = await decryptAiSecretsMap(this.env, envelopes);
    this.aiSecretEnvelopes = envelopes;
    this.aiSecretValues = values;
    this.aiSecretUnreadable = unreadable;
  }

  aiSecretsSnapshot(): AiSecretStatusItem[] {
    return aiSecretStatus(this.env, this.aiSecretEnvelopes, this.aiSecretUnreadable);
  }

  modelEnv(): ModelEnv {
    return buildEffectiveModelEnv(this.env, this.overrides, this.aiSecretValues);
  }

  defaultModel(): string {
    return this.cfg.reviewModel || DEFAULT_REVIEW_MODEL;
  }

  /**
   * Builds the runtime configuration pushed to authenticated external runners (GitHub Actions,
   * HTTP / Cloud Run, Self-Hosted). Least-privilege: only includes credentials for the provider(s)
   * actually referenced by the configured runner models.
   */
  runnerRuntimeConfig(): RunnerRuntimeConfig {
    const mainModel = this.cfg.reviewModel || DEFAULT_REVIEW_MODEL;
    const activeModels: string[] = [mainModel];
    if (this.cfg.reviewVerify !== 'off' && this.cfg.reviewVerifyModel) {
      activeModels.push(this.cfg.reviewVerifyModel);
    }
    if (this.cfg.reviewDiagram !== 'off' && this.cfg.reviewDiagramModel) {
      activeModels.push(this.cfg.reviewDiagramModel);
    }
    const scopedEnv = scopeModelEnv(activeModels, this.modelEnv());
    const out: RunnerRuntimeConfig = {
      bot: this.cfg.bot,
      authors: [...this.cfg.authors],
      api: this.cfg.api,
      verify: this.cfg.reviewVerify,
      diagram: this.cfg.reviewDiagram,
    };
    if (this.cfg.reviewModel) out.model = this.cfg.reviewModel;
    if (this.cfg.reviewVerifyModel) out.verifyModel = this.cfg.reviewVerifyModel;
    if (this.cfg.reviewDiagramModel) out.diagramModel = this.cfg.reviewDiagramModel;
    if (this.cfg.reviewMaxSteps > 0) out.maxSteps = this.cfg.reviewMaxSteps;
    if (Object.keys(scopedEnv).length > 0) out.modelEnv = scopedEnv;
    return out;
  }

  loadOverrides(): RuntimeSettingsOverrides {
    const raw = this.sql.exec<KvRow>(`SELECT v FROM kv WHERE k = 'admin_settings'`).toArray()[0]?.v;
    if (!raw) return {};
    try {
      return sanitizeStoredOverrides(JSON.parse(raw));
    } catch {
      return {};
    }
  }

  cachedAppOwnerInfo(): AppOwnerInfo | null {
    const appId = this.cfg.appId;
    if (!appId) return null;
    if (this.appOwnerCache && this.appOwnerCache.appId === appId) return this.appOwnerCache;
    const raw = this.sql.exec<KvRow>(`SELECT v FROM kv WHERE k = 'app_owner'`).toArray()[0]?.v;
    const parsed = parseCachedAppOwnerInfo(raw, appId);
    if (parsed) this.appOwnerCache = parsed;
    return parsed;
  }

  cachedAppOwner(): string {
    return this.cachedAppOwnerInfo()?.login || '';
  }

  /**
   * Resolves the GitHub App's owner login and account type via GET /app (cached 24h in SQLite + memory per appId).
   * Used when ALLOWED_OWNERS is unset (any owner) and when ADMIN_USERS is unset (personal User owners only).
   */
  async resolveAppOwnerInfo(): Promise<AppOwnerInfo | null> {
    const appId = this.cfg.appId;
    if (!appId || !this.env.GITHUB_APP_PRIVATE_KEY) return null;
    const cached = this.cachedAppOwnerInfo();
    if (isAppOwnerCacheFresh(cached, APP_OWNER_TTL_MS)) {
      return cached;
    }
    if (this.appOwnerPending) return this.appOwnerPending;
    this.appOwnerPending = (async () => {
      try {
        const res = await this.app.request<{ owner?: { login?: string; type?: string } }>('GET', '/app');
        const entry = normalizeAppOwnerResponse(appId, res);
        if (entry) {
          this.appOwnerCache = entry;
          this.sql.exec(
            `INSERT OR REPLACE INTO kv (k, v) VALUES ('app_owner', ?)`,
            JSON.stringify({ v: entry.v, appId: entry.appId, login: entry.login, type: entry.type, at: entry.at }),
          );
          return entry;
        }
        return cached;
      } catch {
        return cached;
      } finally {
        this.appOwnerPending = null;
      }
    })();
    return this.appOwnerPending;
  }

  async resolveAppOwner(): Promise<string> {
    return (await this.resolveAppOwnerInfo())?.login || '';
  }

  /**
   * Resolves effective GitHub logins allowed to access /admin.
   * Explicit ADMIN_USERS (from overrides or wrangler.jsonc) takes precedence.
   * When ADMIN_USERS is blank, defaults to the GitHub App's owner ONLY if owner.type === 'User'
   * (organizations cannot sign in via OAuth, so org-owned Apps stay fail-closed until ADMIN_USERS is set).
   */
  async resolveEffectiveAdminUsers(
    overrides: RuntimeSettingsOverrides = this.overrides,
  ): Promise<{ users: string[]; isDefault: boolean; appOwner: string; appOwnerType: 'User' | 'Organization' | '' }> {
    const explicit = settings(this.env, overrides).adminUsers;
    const cached = this.cachedAppOwnerInfo();
    if (explicit.length > 0) {
      return { users: explicit, isDefault: false, appOwner: cached?.login || '', appOwnerType: cached?.type || '' };
    }
    const info = await this.resolveAppOwnerInfo();
    if (info && info.type === 'User' && info.login) {
      return { users: [info.login], isDefault: true, appOwner: info.login, appOwnerType: 'User' };
    }
    return { users: [], isDefault: true, appOwner: info?.login || '', appOwnerType: info?.type || '' };
  }

  async checkOwnerAllowed(owner: string): Promise<'allowed' | 'denied' | 'error'> {
    const policy = this.cfg.allowedOwners;
    if (policy.mode !== 'default') {
      return isOwnerAllowed(owner, policy) ? 'allowed' : 'denied';
    }
    if (!owner) return 'denied';
    const appOwner = await this.resolveAppOwner();
    if (!appOwner) return 'error';
    return isOwnerAllowed(owner, policy, appOwner) ? 'allowed' : 'denied';
  }

  configSnapshot(): AdminConfigSnapshot {
    const defaults = envDefaultsSnapshot(this.env);
    const ownerInfo = this.cachedAppOwnerInfo();
    return {
      effective: {
        CHECK: this.cfg.check,
        REVIEW_AUTHORS: this.cfg.authors.join(', '),
        REVIEW_MODEL: this.cfg.reviewModel,
        REVIEW_VERIFY: this.cfg.reviewVerify,
        REVIEW_VERIFY_MODEL: this.cfg.reviewVerifyModel,
        REVIEW_DIAGRAM: this.cfg.reviewDiagram,
        REVIEW_DIAGRAM_MODEL: this.cfg.reviewDiagramModel,
        REVIEW_MAX_STEPS: this.cfg.reviewMaxSteps ? String(this.cfg.reviewMaxSteps) : '',
        ALLOWED_OWNERS: this.overrides.ALLOWED_OWNERS !== undefined ? this.overrides.ALLOWED_OWNERS : defaults.ALLOWED_OWNERS,
        ADMIN_USERS: this.cfg.adminUsers.join(', '),
        DIAGRAMS: this.cfg.diagrams ? 'on' : 'off',
        DIAGRAM_BRANCH: this.cfg.diagramBranch,
        PROVIDER: this.cfg.provider,
        NOTIFY_WEBHOOK: this.cfg.notifyWebhook,
        WEEKLY_DIGEST: this.cfg.weeklyDigest,
        ANTHROPIC_BASE_URL: this.overrides.ANTHROPIC_BASE_URL ?? defaults.ANTHROPIC_BASE_URL,
        OPENAI_BASE_URL: this.overrides.OPENAI_BASE_URL ?? defaults.OPENAI_BASE_URL,
        GOOGLE_BASE_URL: this.overrides.GOOGLE_BASE_URL ?? defaults.GOOGLE_BASE_URL,
        MODEL_BASE_URL: this.overrides.MODEL_BASE_URL ?? defaults.MODEL_BASE_URL,
      },
      envDefaults: defaults,
      overrides: { ...this.overrides },
      readonly: {
        botSlug: this.cfg.bot,
        appId: this.cfg.appId,
        appOwner: ownerInfo?.login || '',
        appOwnerType: ownerInfo?.type || '',
        githubApi: this.cfg.api,
        oauthClientId: (this.env.GITHUB_OAUTH_CLIENT_ID || '').trim(),
        httpRunnerAuthUrl: this.httpRunnerAuth?.url || '',
        httpRunnerTokenConfigured: Boolean(this.httpRunnerAuth && this.httpRunnerToken),
      },
    };
  }

  async applyOverrides(
    nextOverrides: RuntimeSettingsOverrides,
    opts: {
      clearAiSecrets?: boolean;
      clearHttpRunnerAuth?: boolean;
      httpRunnerAuth?: { url: string; envelope: EncryptedSecretEnvelope; plain: string };
    } = {},
  ): Promise<AdminConfigSnapshot> {
    const prevProvider = this.cfg.provider;
    const nextCfg = settings(this.env, nextOverrides);
    const nextProvider = buildProvider<LoadedTask, FreeRunner>(nextCfg.provider, this);
    if (Object.keys(nextOverrides).length === 0) {
      this.sql.exec(`DELETE FROM kv WHERE k = 'admin_settings'`);
    } else {
      this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('admin_settings', ?)`, JSON.stringify(nextOverrides));
    }
    if (opts.clearAiSecrets) {
      this.sql.exec(`DELETE FROM kv WHERE k = 'admin_ai_secrets'`);
      this.aiSecretEnvelopes = {};
      this.aiSecretValues = {};
      this.aiSecretUnreadable = [];
    }
    if (opts.clearHttpRunnerAuth) {
      this.sql.exec(`DELETE FROM kv WHERE k = 'admin_http_runner_auth'`);
      this.httpRunnerAuth = null;
      this.httpRunnerToken = null;
    } else if (opts.httpRunnerAuth) {
      const stored: StoredHttpRunnerAuth = { url: opts.httpRunnerAuth.url, token: opts.httpRunnerAuth.envelope };
      this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('admin_http_runner_auth', ?)`, JSON.stringify(stored));
      this.httpRunnerAuth = stored;
      this.httpRunnerToken = opts.httpRunnerAuth.plain;
    }
    if (nextCfg.provider !== prevProvider) {
      this.sql.exec(`UPDATE tasks SET sched = '{}' WHERE state = 'pending'`);
    }
    this.overrides = nextOverrides;
    this.cfg = nextCfg;
    this.provider = nextProvider;
    await this.dispatch();
    if (!this.cachedAppOwner()) await this.resolveAppOwner().catch(() => '');
    return this.configSnapshot();
  }

  async applyAiProvidersUpdate(body: {
    keys?: Record<string, unknown>;
    baseUrls?: Record<string, unknown>;
  }): Promise<{ config: AdminConfigSnapshot; aiSecrets: AiSecretStatusItem[] }> {
    const allowedSecretSet = new Set<string>(AI_SECRET_KEYS);
    const allowedBaseUrlSet = new Set<string>(AI_BASE_URL_KEYS);

    // 1. Validate inputs and perform all async Web Crypto encryption BEFORE reading
    // mutable Hub state so concurrent admin saves cannot suffer a lost update across awaits.
    const validatedBaseUrls: Partial<Record<AiBaseUrlKey, string>> = {};
    if (body.baseUrls !== undefined) {
      if (!body.baseUrls || typeof body.baseUrls !== 'object' || Array.isArray(body.baseUrls)) {
        throw new Error('baseUrls must be an object');
      }
      for (const [k, v] of Object.entries(body.baseUrls)) {
        if (!allowedBaseUrlSet.has(k)) throw new Error(`Unknown AI base URL setting: "${k}"`);
        const urlKey = k as AiBaseUrlKey;
        validatedBaseUrls[urlKey] = validateAiBaseUrl(urlKey, v);
      }
    }

    const clearedKeys = new Set<AiSecretKey>();
    const encryptedUpdates = new Map<AiSecretKey, { valid: string; envelope: EncryptedSecretEnvelope }>();
    if (body.keys !== undefined) {
      if (!body.keys || typeof body.keys !== 'object' || Array.isArray(body.keys)) {
        throw new Error('keys must be an object');
      }
      for (const [k, v] of Object.entries(body.keys)) {
        if (!allowedSecretSet.has(k)) throw new Error(`Unknown AI secret key: "${k}"`);
        const keyName = k as AiSecretKey;
        if (v === null) {
          clearedKeys.add(keyName);
        } else {
          const valid = validateAiSecretValue(keyName, v);
          const envelope = await encryptAiSecret(this.env, keyName, valid);
          encryptedUpdates.set(keyName, { valid, envelope });
        }
      }
    }

    // 2. Read latest state, merge, validate invariants, and commit to SQLite synchronously
    // (zero awaits between reading this.overrides/this.aiSecret* and writing SQLite).
    const nextEnvelopes: EncryptedAiSecretsMap = { ...this.aiSecretEnvelopes };
    const nextValues: Partial<Record<AiSecretKey, string>> = { ...this.aiSecretValues };
    const nextUnreadable = new Set<AiSecretKey>(this.aiSecretUnreadable);
    const secretsChanged = clearedKeys.size > 0 || encryptedUpdates.size > 0;

    for (const keyName of clearedKeys) {
      delete nextEnvelopes[keyName];
      delete nextValues[keyName];
      nextUnreadable.delete(keyName);
    }
    for (const [keyName, { valid, envelope }] of encryptedUpdates) {
      nextEnvelopes[keyName] = envelope;
      nextValues[keyName] = valid;
      nextUnreadable.delete(keyName);
    }

    // When clearing a key override, also drop any matching *_BASE_URL override back to env default
    // (unless the caller explicitly set that baseUrlKey) so Worker env secrets are never sent to an
    // overridden host and the Clear button never fails on an orphaned URL override.
    const autoClearedBaseUrls: AiBaseUrlKey[] = [];
    for (const keyName of clearedKeys) {
      const spec = AI_PROVIDER_SPECS.find(s => s.keyName === keyName);
      if (
        spec &&
        !Object.prototype.hasOwnProperty.call(validatedBaseUrls, spec.baseUrlKey) &&
        Object.prototype.hasOwnProperty.call(this.overrides, spec.baseUrlKey)
      ) {
        autoClearedBaseUrls.push(spec.baseUrlKey);
      }
    }

    const overridesTouched = Object.keys(validatedBaseUrls).length > 0 || autoClearedBaseUrls.length > 0;
    const baseOverrides: RuntimeSettingsOverrides = { ...this.overrides };
    for (const urlKey of autoClearedBaseUrls) {
      delete baseOverrides[urlKey];
    }
    const nextOverrides = Object.keys(validatedBaseUrls).length > 0
      ? mergeValidatedOverrides(baseOverrides, validatedBaseUrls, this.env)
      : baseOverrides;

    const touchedBaseUrls = new Set<AiBaseUrlKey>(Object.keys(validatedBaseUrls) as AiBaseUrlKey[]);
    for (const keyName of clearedKeys) {
      const spec = AI_PROVIDER_SPECS.find(s => s.keyName === keyName);
      if (spec) touchedBaseUrls.add(spec.baseUrlKey);
    }
    for (const keyName of encryptedUpdates.keys()) {
      const spec = AI_PROVIDER_SPECS.find(s => s.keyName === keyName);
      if (spec) touchedBaseUrls.add(spec.baseUrlKey);
    }
    assertBaseUrlOverridesHaveKeys(nextOverrides, nextValues, touchedBaseUrls);

    let nextCfg = this.cfg;
    let nextProvider = this.provider;
    if (overridesTouched) {
      nextCfg = settings(this.env, nextOverrides);
      nextProvider = buildProvider<LoadedTask, FreeRunner>(nextCfg.provider, this);
    }

    if (secretsChanged) {
      if (Object.keys(nextEnvelopes).length === 0) {
        this.sql.exec(`DELETE FROM kv WHERE k = 'admin_ai_secrets'`);
      } else {
        this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('admin_ai_secrets', ?)`, JSON.stringify(nextEnvelopes));
      }
      this.aiSecretEnvelopes = nextEnvelopes;
      this.aiSecretValues = nextValues;
      this.aiSecretUnreadable = [...nextUnreadable];
    }

    if (overridesTouched) {
      const prevProvider = this.cfg.provider;
      if (Object.keys(nextOverrides).length === 0) {
        this.sql.exec(`DELETE FROM kv WHERE k = 'admin_settings'`);
      } else {
        this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('admin_settings', ?)`, JSON.stringify(nextOverrides));
      }
      if (nextCfg.provider !== prevProvider) {
        this.sql.exec(`UPDATE tasks SET sched = '{}' WHERE state = 'pending'`);
      }
      this.overrides = nextOverrides;
      this.cfg = nextCfg;
      this.provider = nextProvider;
    }

    if (secretsChanged || overridesTouched) {
      await this.dispatch();
    }
    if (!this.cachedAppOwner()) await this.resolveAppOwner().catch(() => '');

    return { config: this.configSnapshot(), aiSecrets: this.aiSecretsSnapshot() };
  }

  // ---------- HTTP from the Worker ----------
  override async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === '/connect') return this.accept();
    if (p === '/event') {
      this.recordWorkerOrigin(req.headers.get('x-litecr-origin'));
      const ev = await req.json<HubEventPayload>();
      const ownerCheck = await this.checkOwnerAllowed(repoOwner(ev.repo));
      if (ownerCheck === 'error') {
        return new Response('unable to verify allowed owners', { status: 503 });
      }
      if (ownerCheck === 'denied') {
        return new Response(null, { status: 204 });
      }
      if (ev.trigger === 'auto' && ev.prAuthor !== undefined && this.cfg.authors.length &&
          !this.cfg.authors.includes(String(ev.prAuthor).toLowerCase())) {
        return new Response(null, { status: 204 });
      }
      if (ev.delivery) {
        const fresh = this.sql.exec('INSERT OR IGNORE INTO deliveries (delivery, at) VALUES (?, ?) RETURNING delivery', ev.delivery, Date.now()).toArray().length;
        if (!fresh) return new Response('duplicate delivery', { status: 202 });
      }
      if (ev.trigger === 'pause' || ev.trigger === 'resume') {
        const r = await this.handleControl(ev);
        return new Response(r?.status === 'done' ? (r.paused ? 'paused' : 'resumed') : (r?.reason || 'ignored'), { status: 202 });
      }
      const t = this.upsertTask({ ...ev, source: 'webhook', force: true });
      await this.dispatch();
      return new Response(t ? `task ${t}` : 'nothing to do', { status: 202 });
    }
    if (p === '/pr-lifecycle' && req.method === 'POST') {
      let ev: PrLifecycleEvent;
      try { ev = await req.json<PrLifecycleEvent>(); } catch { return new Response('bad json', { status: 400 }); }
      if (!ev?.repo || !Number.isInteger(ev.pr)) return new Response('bad payload', { status: 400 });
      const check = await this.checkOwnerAllowed(repoOwner(ev.repo));
      if (check !== 'allowed') return new Response(null, { status: 204 });
      const updated = recordPrLifecycle(this.sql, ev);
      return updated ? new Response('updated', { status: 202 }) : new Response(null, { status: 204 });
    }
    if (p === '/reconcile') { const n = await this.reconcile(); return Response.json({ created: n }); }
    if (p === '/digest/tick' && req.method === 'POST') {
      return Response.json(await this.maybeSendWeeklyDigest());
    }
    if (p === '/admin/analytics' && req.method === 'GET') {
      const daysParam = url.searchParams.get('days');
      const days = daysParam !== null && daysParam !== '' ? Number(daysParam) : 30;
      const repo = url.searchParams.get('repo') || '';
      const author = url.searchParams.get('author') || '';
      const agent = url.searchParams.get('agent') || '';
      const limitParam = url.searchParams.get('limit');
      const maxPrs = limitParam !== null && limitParam !== '' ? Number(limitParam) : undefined;
      return Response.json(queryAnalytics(this.sql, { days, repo, author, agent, maxPrs }));
    }
    if (p === '/admin/analytics/digest' && req.method === 'GET') {
      const daysParam = url.searchParams.get('days');
      const rawDays = daysParam !== null && daysParam !== '' ? Number(daysParam) : 7;
      const days = Number.isFinite(rawDays) ? Math.max(0, Math.min(365, Math.round(rawDays))) : 7;
      const repo = (url.searchParams.get('repo') || '').trim();
      const dashboardUrl = (url.searchParams.get('dashboardUrl') || '').trim();
      const analytics = queryAnalytics(this.sql, { days, repo, maxPrs: 1 });
      const digest = buildWeeklyDigest(analytics, {
        botName: this.cfg.bot,
        ...(dashboardUrl ? { dashboardUrl } : {}),
      });
      const lastSentAtRaw = Number(this.sql.exec<KvRow>(`SELECT v FROM kv WHERE k = 'weekly_digest_last_sent_at'`).toArray()[0]?.v || 0);
      const lastSentSlot = this.sql.exec<KvRow>(`SELECT v FROM kv WHERE k = 'weekly_digest_last_slot'`).toArray()[0]?.v || '';
      return Response.json({
        digest,
        schedule: this.cfg.weeklyDigest,
        webhookConfigured: Boolean(this.cfg.notifyWebhook),
        lastSentAt: lastSentAtRaw > 0 ? lastSentAtRaw : null,
        lastSentSlot: lastSentSlot || null,
      });
    }
    if (p === '/admin/analytics/digest' && req.method === 'POST') {
      let body: { days?: number; repo?: string; dashboardUrl?: string } = {};
      try { body = await req.json<{ days?: number; repo?: string; dashboardUrl?: string }>(); } catch {}
      if (!this.cfg.notifyWebhook) {
        return Response.json({ error: 'NOTIFY_WEBHOOK is not configured. Add a webhook URL in Settings first.' }, { status: 400 });
      }
      const rawDays = body?.days !== undefined ? Number(body.days) : 7;
      const days = Number.isFinite(rawDays) ? Math.max(0, Math.min(365, Math.round(rawDays))) : 7;
      const repo = typeof body?.repo === 'string' ? body.repo.trim() : '';
      const dashboardUrl = typeof body?.dashboardUrl === 'string' ? body.dashboardUrl.trim() : '';
      const analytics = queryAnalytics(this.sql, { days, repo, maxPrs: 1 });
      const digest = buildWeeklyDigest(analytics, {
        botName: this.cfg.bot,
        ...(dashboardUrl ? { dashboardUrl } : {}),
      });
      try {
        const res = await fetch(this.cfg.notifyWebhook, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: digest.text }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          return Response.json({ error: `Webhook returned HTTP ${res.status}` }, { status: 502 });
        }
        return Response.json({ ok: true, status: res.status, digest });
      } catch (err) {
        return Response.json({ error: `Webhook request failed: ${err instanceof Error ? err.message : String(err)}` }, { status: 502 });
      }
    }
    if (p === '/admin/analytics/backfill' && req.method === 'POST') {
      let body: { days?: number } = {};
      try { body = await req.json<{ days?: number }>(); } catch {}
      try {
        const res = await backfillAnalyticsFromGitHub(this.sql, {
          app: this.app,
          bot: this.cfg.bot,
          policy: this.cfg.allowedOwners,
          resolveAppOwner: () => this.resolveAppOwner(),
          days: body?.days,
        });
        return Response.json({ ok: true, ...res });
      } catch (err) {
        return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
      }
    }
    if (p === '/admin/analytics/rule-pr' && req.method === 'POST') {
      let body: { repo?: string; target?: string; days?: number } = {};
      try { body = await req.json<typeof body>(); } catch {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      const repo = typeof body?.repo === 'string' ? body.repo.trim() : '';
      const target: GuardrailTarget = body?.target === 'agents' ? 'agents' : 'yaml';
      const rawDays = body?.days !== undefined ? Number(body.days) : 30;
      const days = Number.isFinite(rawDays) && rawDays >= 0 ? Math.min(365, Math.round(rawDays)) : 30;
      if (!repo) {
        return Response.json({ error: 'repo is required (select a specific repository first)' }, { status: 400 });
      }
      try {
        const analytics = queryAnalytics(this.sql, { days, repo });
        const content = target === 'agents'
          ? analytics.ruleSuggestions.agentsMarkdown
          : analytics.ruleSuggestions.reviewBotYaml;
        const result = await createGuardrailRulePr({
          app: this.app,
          repo,
          target,
          content,
          rules: analytics.ruleSuggestions.rules,
          days,
          policy: this.cfg.allowedOwners,
          resolveAppOwner: () => this.resolveAppOwner(),
        });
        return Response.json({ ok: true, ...result });
      } catch (err) {
        if (err instanceof RulePrError) {
          return Response.json({ error: err.message }, { status: err.status });
        }
        return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
      }
    }
    if (p === '/admin/auth-config' && req.method === 'GET') {
      const resolved = await this.resolveEffectiveAdminUsers(this.overrides);
      return Response.json({
        hasOverride: Object.prototype.hasOwnProperty.call(this.overrides, 'ADMIN_USERS'),
        adminUsers: resolved.users,
        isDefault: resolved.isDefault,
        appOwner: resolved.appOwner,
        appOwnerType: resolved.appOwnerType,
      });
    }
    if (p === '/admin/state' && req.method === 'GET') {
      await this.resolveAppOwnerInfo().catch(() => null);
      return Response.json({
        status: this.status(),
        config: this.configSnapshot(),
        aiSecrets: this.aiSecretsSnapshot(),
      });
    }
    if (p === '/admin/settings' && req.method === 'POST') {
      let body: {
        reset?: boolean;
        patch?: Record<string, unknown>;
        actorLogin?: string | null;
        workerOrigin?: string;
        httpRunnerToken?: string;
      };
      try {
        body = await req.json<typeof body>();
      } catch {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      try {
        this.recordWorkerOrigin(body.workerOrigin);
        const patch = body.patch || {};

        // Perform async encryption of any new HTTP runner token before reading mutable overrides.
        let pendingManualToken: { plain: string; envelope: EncryptedSecretEnvelope } | null = null;
        if (!body.reset) {
          const rawRunnerToken = typeof body.httpRunnerToken === 'string' ? body.httpRunnerToken.trim() : '';
          if (rawRunnerToken) {
            const validToken = validateRunnerTokenValue('httpRunnerToken', rawRunnerToken);
            const envelope = await encryptSecret(this.env, HTTP_RUNNER_SECRET_KEY, validToken);
            pendingManualToken = { plain: validToken, envelope };
          }
        }

        const nextOverrides = body.reset
          ? {}
          : mergeValidatedOverrides(this.overrides, patch, this.env);
        if (!body.reset) {
          const touchedBaseUrls = AI_BASE_URL_KEYS.filter(k => Object.prototype.hasOwnProperty.call(patch, k));
          assertBaseUrlOverridesHaveKeys(nextOverrides, this.aiSecretValues, touchedBaseUrls);
        }

        let httpRunnerAuth: { url: string; envelope: EncryptedSecretEnvelope; plain: string } | undefined;
        if (!body.reset && pendingManualToken) {
          const nextCfgPreview = settings(this.env, nextOverrides);
          const httpUrls = extractHttpProviderUrls(nextCfgPreview.provider);
          if (httpUrls.length === 0) {
            throw new Error('httpRunnerToken can only be saved when an HTTP runner provider is configured.');
          }
          httpRunnerAuth = { url: httpUrls[0]!, envelope: pendingManualToken.envelope, plain: pendingManualToken.plain };
        }

        const actor = typeof body.actorLogin === 'string' ? body.actorLogin.trim().toLowerCase() : '';
        if (actor) {
          const nextEffective = await this.resolveEffectiveAdminUsers(nextOverrides);
          if (!nextEffective.users.includes(actor)) {
            const errMsg = body.reset
              ? (nextEffective.isDefault
                ? `Cannot reset ADMIN_USERS to defaults because your GitHub login (@${actor}) is not the personal App owner.`
                : `Cannot reset ADMIN_USERS to env defaults because your GitHub login (@${actor}) is not in wrangler.jsonc ADMIN_USERS.`)
              : (nextEffective.isDefault && nextEffective.appOwnerType === 'Organization'
                ? `Cannot clear ADMIN_USERS on an organization-owned GitHub App — at least one personal GitHub username (including @${actor}) is required.`
                : `Cannot remove your own GitHub login (@${actor}) from ADMIN_USERS while signed in with GitHub.`);
            return Response.json({ error: errMsg }, { status: 400 });
          }
        }
        const config = await this.applyOverrides(nextOverrides, {
          clearAiSecrets: Boolean(body.reset),
          clearHttpRunnerAuth: Boolean(body.reset),
          httpRunnerAuth,
        });
        return Response.json({ ok: true, config, aiSecrets: this.aiSecretsSnapshot() });
      } catch (err) {
        return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
      }
    }
    if (p === '/admin/ai-secrets' && req.method === 'POST') {
      let body: { keys?: Record<string, unknown>; baseUrls?: Record<string, unknown> };
      try {
        body = await req.json<{ keys?: Record<string, unknown>; baseUrls?: Record<string, unknown> }>();
      } catch {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      try {
        const updated = await this.applyAiProvidersUpdate(body || {});
        return Response.json({ ok: true, ...updated });
      } catch (err) {
        return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
      }
    }
    if (p === '/admin/models' && req.method === 'POST') {
      let body: { provider?: unknown; apiKey?: unknown; baseUrl?: unknown };
      try {
        body = await req.json<typeof body>();
      } catch {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      let resolved: { provider: 'anthropic' | 'openai' | 'google' | 'compatible'; apiKey: string; baseUrl: string };
      try {
        resolved = resolveModelListCredentials({
          provider: body?.provider,
          apiKey: body?.apiKey,
          baseUrl: body?.baseUrl,
          env: this.env,
          effectiveModelEnv: this.modelEnv(),
          aiSecretValues: this.aiSecretValues,
        });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
      }
      const result = await fetchProviderModels({
        provider: resolved.provider,
        apiKey: resolved.apiKey,
        baseUrl: resolved.baseUrl || undefined,
      });
      if (!result.ok) {
        return Response.json({ ok: false, error: result.error }, { status: result.status });
      }
      return Response.json({
        ok: true,
        provider: result.provider,
        models: result.models,
        truncated: result.truncated,
      });
    }
    if (p === '/admin/verify-http-runner' && req.method === 'POST') {
      let body: { url?: unknown; token?: unknown; workerOrigin?: unknown };
      try {
        body = await req.json<typeof body>();
      } catch {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      this.recordWorkerOrigin(body?.workerOrigin);
      let cleanUrl: string;
      let parsedToken: string | undefined;
      try {
        const parsed = parseHttpRunnerEndpointInput(body?.url);
        cleanUrl = parsed.url;
        parsedToken = parsed.token;
        if (!parsedToken && typeof body?.token === 'string' && body.token.trim()) {
          parsedToken = validateRunnerTokenValue('httpRunnerToken', body.token);
        }
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
      }
      const token = await this.resolveHttpRunnerToken(cleanUrl, { explicitToken: parsedToken });
      if (!token) {
        return Response.json({
          ok: false,
          error: 'No runner token is available. Paste the https://<url>#<token> printed by Cloud Run, or set RUNNER_TOKEN on this Worker.',
        }, { status: 400 });
      }
      const result = await this.verifyHttpRunnerEndpoint(cleanUrl, token);
      return Response.json({ ...result, url: cleanUrl });
    }
    let m: RegExpMatchArray | null;
    if ((m = p.match(/^\/tasks\/(\d+)\/claim$/))) return this.claim(Number(m[1]));
    if ((m = p.match(/^\/tasks\/(\d+)\/result$/))) {
      const body = await req.json<ResultPayload>();
      const ok = await this.result(Number(m[1]), body, row => {
        const kind = row.provider && this.kindOf(row.provider);
        if ((kind === 'http' || kind === 'container') && !row.runner) return true;
        return kind === 'self-hosted'
          && typeof body.runnerId === 'string' && body.runnerId.length > 0
          && (row.runner === body.runnerId || row.orphan_at != null);
      });
      return new Response(ok ? 'ok' : 'unknown task', { status: ok ? 200 : 404 });
    }
    if (p === '/status') return Response.json(this.status());
    return new Response('not found', { status: 404 });
  }

  // ---------- tasks ----------
  row(id: number): TaskRow | undefined {
    return this.sql.exec<TaskRow>('SELECT * FROM tasks WHERE id = ?', id).toArray()[0];
  }

  load(r: TaskRow | undefined): LoadedTask | null {
    if (!r) return null;
    return {
      ...r,
      trigger: r.trigger as TaskTrigger,
      state: r.state as TaskState,
      sched: JSON.parse(r.sched || '{}') as Record<string, CascadeStage>,
    };
  }

  save(t: LoadedTask, fields: TaskUpdateFields): void {
    const now = Date.now();
    const nextFields: TaskUpdateFields = fields.state === 'pending' ? { ...fields, pending_since: now } : fields;
    const entries = Object.entries(nextFields) as Array<[keyof TaskUpdateFields, SqlStorageValue]>;
    // An empty `fields` still saves the schedule (a cascade's stage while the task waits).
    this.sql.exec(
      `UPDATE tasks SET ${entries.map(([c]) => `${c} = ?, `).join('')}sched = ?, updated_at = ? WHERE id = ?`,
      ...entries.map(([, v]) => v),
      JSON.stringify(t.sched || {}),
      now,
      t.id,
    );
    Object.assign(t, nextFields, { updated_at: now });
    if (nextFields.state) this.syncCheckLater(t.id);
  }

  /** Creates or re-opens the task for an event; returns its id, or null when nothing is to be done. */
  upsertTask({ repo, repoPrivate, pr, headSha, trigger, commentId, rootId, requester, installationId, source, force }: UpsertTaskInput): number | null {
    const now = Date.now();
    const repoPrivateVal = typeof repoPrivate === 'boolean' ? (repoPrivate ? 1 : 0) : null;
    // One task per review thread: follow-ups of one thread never run side by side.
    const key = trigger === 'command' ? `cmd:${repo}:${commentId}` : trigger === 'thread' ? `thread:${repo}:${rootId || commentId}`
      : trigger === 'rerun' ? `rerun:${repo}:${commentId}` : `${repo}#${pr}@${headSha}`;
    if (trigger === 'auto') {
      // A newer head supersedes reviews of older ones that have not started yet.
      const gone = this.sql.exec<IdRow>(`UPDATE tasks SET state = 'skipped', detail = 'superseded by a newer head', updated_at = ?
        WHERE repo = ? AND pr = ? AND trigger = 'auto' AND state = 'pending' AND key != ? RETURNING id`, now, repo, pr, key).toArray();
      for (const g of gone) this.syncCheckLater(g.id); // their Checks complete as skipped
    }
    const old = this.sql.exec<TaskRow>('SELECT * FROM tasks WHERE key = ?', key).toArray()[0];
    if (!old) {
      const id = this.sql.exec<IdRow>(`INSERT INTO tasks (key, repo, pr, head_sha, trigger, comment_id, requester, installation_id, repo_private, state, source, created_at, updated_at, pending_since)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?) RETURNING id`, key, repo, pr, headSha || null, trigger, commentId || null, requester || null,
        installationId || null, repoPrivateVal, source, now, now, now).one().id;
      this.syncCheckLater(id);
      return id;
    }
    if (!TERMINAL.includes(old.state as TaskState)) {
      if (repoPrivateVal !== null && repoPrivateVal !== old.repo_private) {
        this.sql.exec('UPDATE tasks SET repo_private = ? WHERE id = ?', repoPrivateVal, old.id);
      }
      if (trigger === 'thread' && commentId && commentId !== old.comment_id) {
        // A new reply in a thread being followed up: a pending task picks it up anyway; a running one runs again.
        this.sql.exec('UPDATE tasks SET comment_id = ?, again = CASE WHEN state = ? THEN 1 ELSE again END WHERE id = ?', commentId, 'assigned', old.id);
      }
      return old.id;
    }
    let reopenForce = !!force;
    if (trigger === 'thread' && commentId && commentId !== old.comment_id) reopenForce = true; // a new reply, not a repeat
    // Finished before. A webhook (reopened, redelivered) re-opens it; the reviewer checks GitHub and skips
    // what is already reviewed. The reconciliation leaves recently finished tasks alone (and backs off
    // repeated reopens of a failing task so a lasting error does not spin forever).
    if (!reopenForce && now - old.updated_at < reopenWaitMs(old.state, old.reopens)) return null;
    const reopens = !reopenForce && old.state === 'failed' ? (old.reopens || 0) + 1 : 0;
    this.sql.exec(`UPDATE tasks SET state = 'pending', attempts = 0, reopens = ?, sched = '{}', provider = NULL, runner = NULL, assigned_at = NULL,
      claimed_at = NULL, orphan_at = NULL, detail = NULL, retry_at = NULL, pending_since = ?, source = ?, installation_id = COALESCE(?, installation_id),
      repo_private = COALESCE(?, repo_private), comment_id = COALESCE(?, comment_id), again = 0, requester = COALESCE(?, requester), updated_at = ? WHERE id = ?`,
      reopens, now, source, installationId || null, repoPrivateVal, commentId || null, requester || null, now, old.id);
    // A re-run asked for again, or a task that ended without a review (skipped, failed) and now runs
    // again, gets a Check of its own; a reviewed task keeps its completed Check, so a redelivered event
    // cannot turn a finished verdict back into "queued".
    if (trigger === 'rerun' || old.state !== 'done') this.sql.exec('UPDATE tasks SET check_id = NULL, check_state = NULL, verdict = NULL, review_url = NULL WHERE id = ?', old.id);
    this.syncCheckLater(old.id);
    return old.id;
  }

  /** The provider at a stored path, or null when the configured tree no longer has it (PROVIDER changed). */
  nodeAt(path: string | null): ProviderNode<LoadedTask> | null {
    if (!path) return null;
    let node: ProviderNode<LoadedTask> | undefined = this.provider;
    for (const i of String(path).split('.').slice(1)) {
      node = node?.children?.[Number(i)];
      if (!node) return null;
    }
    return node;
  }

  kindOf(path: string | null): ProviderNode<LoadedTask>['kind'] | null {
    return this.nodeAt(path)?.kind || null;
  }

  inflight(path: string): number {
    return this.sql.exec<CountRow>(`SELECT COUNT(*) AS n FROM tasks WHERE state = 'assigned' AND provider = ?`, path).one().n;
  }

  async tokenFor(t: LoadedTask): Promise<string> {
    let id = t.installation_id;
    if (!id) { id = await this.app.repoInstallation(t.repo); this.save(t, { installation_id: id }); }
    // Reviews may run 40 minutes: hand out a token with most of its hour left.
    return (await this.app.installationToken(id, t.repo, 50 * 60 * 1000, { ...RUNNER_PERMISSIONS })).token;
  }

  taskBody(t: LoadedTask): TaskPayload {
    return {
      repo: t.repo,
      pr: t.pr,
      trigger: t.trigger,
      ...(t.head_sha ? { headSha: t.head_sha } : {}),
      ...(t.comment_id ? { commentId: t.comment_id } : {}),
      ...(t.requester ? { requester: t.requester } : {}),
      ...(this.cfg.check === 'full' && t.trigger !== 'thread' ? { verdicts: true } : {}),
      ...(this.cfg.diagrams && !['thread', 'control'].includes(t.trigger) ? { diagrams: true } : {}),
    };
  }

  /** Offers every pending task to the provider tree, oldest first. */
  async dispatch(): Promise<void> {
    if (this.dispatching) { this.redispatch = true; return; }
    this.dispatching = true;
    try {
      do {
        this.redispatch = false;
        const pending = this.sql
          .exec<TaskRow>(`SELECT * FROM tasks WHERE state = 'pending' AND (retry_at IS NULL OR retry_at <= ?) ORDER BY id LIMIT 50`, Date.now())
          .toArray()
          .map(r => this.load(r))
          .filter((t): t is LoadedTask => t !== null);
        if (pending.length) {
          const policy = this.cfg.allowedOwners;
          let appOwner = '';
          if (policy.mode === 'default') {
            appOwner = await this.resolveAppOwner();
            if (!appOwner) {
              this.notify('could not resolve GitHub App owner for default ALLOWED_OWNERS; pausing dispatch', 'app-owner');
              break;
            }
          }
          const activeReviewPrs = new Set(
            this.sql
              .exec<{ repo: string; pr: number }>(
                `SELECT DISTINCT repo, pr FROM tasks WHERE state IN ('pending', 'assigned') AND trigger IN ('auto', 'command', 'rerun')`,
              )
              .toArray()
              .map(r => prReviewKey(r.repo, r.pr)),
          );
          for (const t of pending) {
            if (!isOwnerAllowed(repoOwner(t.repo), policy, appOwner)) {
              this.save(t, { state: 'skipped', detail: 'owner not in ALLOWED_OWNERS' });
              continue;
            }
            if (shouldDeferThreadTask(t, activeReviewPrs)) continue;
            try {
              const r = await this.provider.offer(t);
              if (r !== 'assigned') this.save(t, {}); // keep the cascade's stage
            } catch (e) { this.notify(`dispatching ${t.repo}#${t.pr} failed: ${e instanceof Error ? e.message : String(e)}`, 'dispatch-error'); }
          }
        }
      } while (this.redispatch);
    } finally { this.dispatching = false; }
    await this.schedule();
  }

  // ---------- self-hosted and pooled WebSocket runners ----------
  runners(group?: string, includeDraining = false): ConnectedRunner[] {
    const out: ConnectedRunner[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const st = ws.deserializeAttachment() as RunnerAttachment | null;
      if (!st?.authed || !st.id) continue;
      const g = st.group || '';
      const draining = Boolean(st.draining);
      if (group !== undefined && g !== group) continue;
      if (!includeDraining && draining) continue;
      out.push({
        ws,
        st: {
          authed: true,
          id: st.id,
          name: st.name || '',
          capacity: st.capacity || 1,
          at: st.at || 0,
          group: g,
          draining,
        },
      });
    }
    return out;
  }

  runnerCount(group = ''): number { return this.runners(group).length; }

  lastRunnerSeen(): number {
    if (this.runnerCount('')) return Date.now();
    return Number(this.sql.exec<KvRow>(`SELECT v FROM kv WHERE k = 'runner_seen'`).toArray()[0]?.v || 0);
  }

  freeRunner(group = ''): FreeRunner | null {
    let best: FreeRunner | null = null;
    for (const r of this.runners(group)) {
      const busy = this.sql.exec<CountRow>(`SELECT COUNT(*) AS n FROM tasks WHERE state = 'assigned' AND runner = ?`, r.st.id).one().n;
      const free = r.st.capacity - busy;
      if (free > 0 && (!best || free > best.free)) best = { ...r, free };
    }
    return best;
  }

  async assignToRunner(t: LoadedTask, path: string, runner: FreeRunner): Promise<void> {
    const token = await this.tokenFor(t);
    const now = Date.now();
    this.save(t, { state: 'assigned', provider: path, runner: runner.st.id, assigned_at: now, claimed_at: now, orphan_at: null });
    runner.ws.send(JSON.stringify({
      type: 'task',
      id: t.id,
      attempt: t.attempts,
      task: this.taskBody(t),
      token,
      runtimeConfig: this.runnerRuntimeConfig(),
    }));
  }

  accept(): Response {
    for (const ws of this.ctx.getWebSockets()) {
      const st = ws.deserializeAttachment() as RunnerAttachment | null;
      if (!st?.authed && Date.now() - (st?.at || 0) > 10000) { try { ws.close(4001, 'unauthorized'); } catch {} }
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ authed: false, at: Date.now() } satisfies RunnerAttachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    let m: RunnerWsMessage;
    try { m = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)) as RunnerWsMessage; }
    catch { ws.close(1003, 'bad message'); return; }
    const st = (ws.deserializeAttachment() as RunnerAttachment | null) || { authed: false };
    if (!st.authed) {
      if (m.type !== 'hello' || typeof m.token !== 'string' || !safeEqual(m.token, this.env.RUNNER_TOKEN || '')) {
        ws.close(4001, 'unauthorized');
        return;
      }
      const id = crypto.randomUUID();
      const group = String(m.group || '').slice(0, 64);
      const bootId = String(m.bootId || '').slice(0, 64);
      const att: AuthedRunnerAttachment = {
        authed: true,
        id,
        name: String(m.name || '').slice(0, 64),
        capacity: Math.max(1, Math.min(16, Number(m.capacity) || 1)),
        at: Date.now(),
        group,
        ...(bootId ? { bootId } : {}),
        draining: Boolean(m.draining),
      };
      ws.serializeAttachment(att);
      ws.send(JSON.stringify({ type: 'ready', runnerId: id, runtimeConfig: this.runnerRuntimeConfig() }));
      if (att.draining) ws.send(JSON.stringify({ type: 'drain_ack' }));
      // Tasks this runner was already working on before a reconnect stay with it.
      for (const tid of Array.isArray(m.running) ? m.running : []) {
        this.sql.exec(`UPDATE tasks SET runner = ?, orphan_at = NULL WHERE id = ? AND state = 'assigned'`, id, Number(tid));
      }
      // Close any stale half-open socket left behind by the same runner process reconnecting.
      if (bootId) {
        const now = Date.now();
        for (const other of this.ctx.getWebSockets()) {
          if (other === ws) continue;
          const ost = other.deserializeAttachment() as RunnerAttachment | null;
          if (!ost?.authed || !ost.id || !ost.bootId || ost.bootId !== bootId) continue;
          this.sql.exec(`UPDATE tasks SET orphan_at = ? WHERE runner = ? AND state = 'assigned'`, now, ost.id);
          try { other.serializeAttachment({ ...ost, authed: false }); } catch {}
          try { other.close(4002, 'replaced by reconnect'); } catch {}
        }
      }
      this.touchRunner();
      await this.dispatch();
      return;
    }
    if (m.type === 'draining') {
      ws.serializeAttachment({ ...st, draining: true });
      try { ws.send(JSON.stringify({ type: 'drain_ack' })); } catch {}
      await this.dispatch();
      return;
    }
    if (m.type === 'result' && typeof m.id === 'number' && Number.isInteger(m.id)) {
      await this.result(m.id, m, row => row.runner === st.id || row.orphan_at != null);
    }
  }

  touchRunner(): void {
    this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('runner_seen', ?)`, String(Date.now()));
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    const st = ws.deserializeAttachment() as RunnerAttachment | null;
    try { ws.close(1000, 'closing'); } catch {}
    if (!st?.authed || !st.id) return;
    if (!st.group) this.touchRunner();
    // Its tasks wait a little for it to come back (it reports them as running), then are re-offered.
    this.sql.exec(`UPDATE tasks SET orphan_at = ? WHERE runner = ? AND state = 'assigned'`, Date.now(), st.id);
    await this.schedule();
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    return this.webSocketClose(ws);
  }

  // ---------- HTTP Serverless Runner (Cloud Run, Fly.io, Render, …) ----------
  async dispatchHttp(t: LoadedTask, path: string, p: HttpRunner): Promise<'assigned' | 'wait'> {
    const masterRunnerToken = String(this.env.RUNNER_TOKEN || '').trim();
    if (!masterRunnerToken) throw new Error('RUNNER_TOKEN is required for http provider');
    const cleanUrl = validateHttpRunnerUrl(p.url);
    const dispatchToken = await this.resolveHttpRunnerToken(cleanUrl);
    const workerUrl = (this.env.WORKER_URL || '').trim().replace(/\/+$/, '') || this.workerOrigin;
    const callbackToken = await createTaskCallbackToken(masterRunnerToken, t.id, Math.max(p.timeoutSec + 600, 3600));
    const assignedAt = Date.now();
    this.save(t, { state: 'assigned', provider: path, runner: null, assigned_at: assignedAt, claimed_at: null, orphan_at: null });

    const revertIfUnclaimed = (): void => {
      const fresh = this.load(this.row(t.id));
      if (fresh && fresh.state === 'assigned' && fresh.provider === path && !fresh.claimed_at && fresh.assigned_at === assignedAt) {
        this.save(fresh, { state: 'pending', provider: null, runner: null, assigned_at: null, claimed_at: null, orphan_at: null });
      }
    };

    const ac = new AbortController();
    const connectTimer = setTimeout(() => ac.abort(), 30_000);
    const runPayload: Record<string, unknown> = { taskId: t.id };
    if (workerUrl) runPayload.workerUrl = workerUrl;
    if (callbackToken) runPayload.callbackToken = callbackToken;
    let res: Response;
    try {
      res = await fetch(`${cleanUrl}/run`, {
        method: 'POST',
        headers: { authorization: `Bearer ${dispatchToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(runPayload),
        redirect: 'manual',
        signal: ac.signal,
      });
    } catch (err) {
      clearTimeout(connectTimer);
      revertIfUnclaimed();
      throw err;
    }
    clearTimeout(connectTimer);

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      revertIfUnclaimed();
      throw new Error(`HTTP ${res.status} redirect (redirects are not allowed)`);
    }
    if (res.status === 503 || res.status === 429) {
      await res.body?.cancel().catch(() => {});
      revertIfUnclaimed();
      return 'wait';
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      revertIfUnclaimed();
      throw new Error(`HTTP ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`);
    }

    // Drain the NDJSON heartbeat stream in the background so Cloudflare keeps the connection open
    // (preserving Cloud Run request-based CPU allocation) while avoiding idle timeouts.
    if (res.body) {
      const body = res.body;
      this.ctx.waitUntil((async () => {
        const reader = body.getReader();
        try {
          for (;;) {
            const { done } = await reader.read();
            if (done) break;
          }
        } catch {
          // Disconnects are benign once the runner has claimed the task; lease recovery handles crashes.
        } finally {
          reader.releaseLock();
        }
      })());
    }
    return 'assigned';
  }

  // ---------- Cloudflare Containers (REVIEWER_CONTAINER DO binding) ----------
  hasContainerBinding(): boolean {
    return Boolean(this.env.REVIEWER_CONTAINER);
  }

  private acquireContainerSlot(path: string, max: number): number {
    let busy = this.containerBusySlots.get(path);
    if (!busy) {
      busy = new Set();
      this.containerBusySlots.set(path, busy);
    }
    for (let i = 0; i < max; i++) {
      if (!busy.has(i)) {
        busy.add(i);
        return i;
      }
    }
    return 0;
  }

  private releaseContainerSlot(path: string, slot: number): void {
    const busy = this.containerBusySlots.get(path);
    if (!busy) return;
    busy.delete(slot);
    if (busy.size === 0) this.containerBusySlots.delete(path);
  }

  async dispatchContainer(t: LoadedTask, path: string, p: ContainerRunner): Promise<'assigned' | 'wait'> {
    const ns = this.env.REVIEWER_CONTAINER;
    if (!ns) throw new Error('REVIEWER_CONTAINER Durable Object binding is not configured');
    const masterRunnerToken = String(this.env.RUNNER_TOKEN || '').trim();
    if (!masterRunnerToken) throw new Error('RUNNER_TOKEN is required for container provider');
    const workerUrl = (this.env.WORKER_URL || '').trim().replace(/\/+$/, '') || this.workerOrigin;
    const callbackToken = await createTaskCallbackToken(masterRunnerToken, t.id, Math.max(p.timeoutSec + 600, 3600));
    const assignedAt = Date.now();
    this.save(t, { state: 'assigned', provider: path, runner: null, assigned_at: assignedAt, claimed_at: null, orphan_at: null });

    const revertIfUnclaimed = (): void => {
      const fresh = this.load(this.row(t.id));
      if (fresh && fresh.state === 'assigned' && fresh.provider === path && !fresh.claimed_at && fresh.assigned_at === assignedAt) {
        this.save(fresh, { state: 'pending', provider: null, runner: null, assigned_at: null, claimed_at: null, orphan_at: null });
      }
    };

    const slot = this.acquireContainerSlot(path, p.max);
    const stub = ns.get(ns.idFromName(`slot-${path}-${slot}`));
    const runPayload: Record<string, unknown> = { taskId: t.id };
    if (workerUrl) runPayload.workerUrl = workerUrl;
    if (callbackToken) runPayload.callbackToken = callbackToken;

    const headers: Record<string, string> = {
      authorization: `Bearer ${masterRunnerToken}`,
      'content-type': 'application/json',
      'x-litecr-sleep-after-ms': String(p.sleepAfterSec * 1000),
    };
    if (workerUrl) headers['x-litecr-worker-url'] = workerUrl;
    if (p.instance) headers['x-litecr-instance'] = p.instance;

    let res: Response;
    try {
      res = await stub.fetch('https://container/run', {
        method: 'POST',
        headers,
        body: JSON.stringify(runPayload),
      });
    } catch (err) {
      this.releaseContainerSlot(path, slot);
      revertIfUnclaimed();
      throw err;
    }

    if (res.status === 503 || res.status === 429) {
      await res.body?.cancel().catch(() => {});
      this.releaseContainerSlot(path, slot);
      revertIfUnclaimed();
      return 'wait';
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      this.releaseContainerSlot(path, slot);
      revertIfUnclaimed();
      throw new Error(`Container HTTP ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`);
    }

    if (res.body) {
      const body = res.body;
      this.ctx.waitUntil((async () => {
        const reader = body.getReader();
        try {
          for (;;) {
            const { done } = await reader.read();
            if (done) break;
          }
        } catch {
          // Disconnects are benign once the container runner has claimed the task; lease recovery handles crashes.
        } finally {
          reader.releaseLock();
          this.releaseContainerSlot(path, slot);
        }
      })());
    } else {
      this.releaseContainerSlot(path, slot);
    }
    return 'assigned';
  }

  async claim(id: number): Promise<Response> {
    const t = this.load(this.row(id));
    const kind = t ? this.kindOf(t.provider) : null;
    if (!t || t.state !== 'assigned' || (kind !== 'http' && kind !== 'container') || t.runner) return new Response('no such task', { status: 404 });
    if (t.claimed_at) return new Response('already claimed', { status: 409 }); // one run per dispatch
    const token = await this.tokenFor(t);
    this.save(t, { claimed_at: Date.now() });
    return Response.json({
      task: this.taskBody(t),
      attempt: t.attempts,
      token,
      runtimeConfig: this.runnerRuntimeConfig(),
    });
  }

  // ---------- in-Worker reviews ----------
  workerReviewConfig(p: InWorker): WorkerReviewConfig {
    return {
      bot: this.cfg.bot,
      botLogin: `${this.cfg.bot}[bot]`,
      command: this.cfg.command,
      authors: this.cfg.authors,
      api: this.cfg.api,
      via: 'worker',
      model: p.model,
      maxDiffBytes: p.maxDiffBytes,
      maxSteps: this.cfg.reviewMaxSteps || 10,
      verifyMode: this.cfg.reviewVerify,
      verifyModel: this.cfg.reviewVerifyModel,
      diagramMode: this.cfg.reviewDiagram,
      diagramModel: this.cfg.reviewDiagramModel,
      diagramsEnabled: this.cfg.diagrams,
    };
  }

  async reviewInWorker(t: LoadedTask, path: string, p: InWorker): Promise<void> {
    this.save(t, { state: 'assigned', provider: path, runner: null, assigned_at: Date.now(), claimed_at: null, orphan_at: null });
    const attempt = t.attempts;
    const config = this.workerReviewConfig(p);

    if (t.trigger === 'thread') {
      // Thread follow-ups are lightweight and finish in a single invocation with read-only GitHub API tools.
      const run = (async () => {
        let res: TaskExecutionResult;
        try {
          const token = await this.tokenFor(t);
          const gh = github({ token, api: this.cfg.api, userAgent: this.cfg.bot });
          res = await runWorkerThreadReview(
            { ...this.taskBody(t), id: t.id },
            { gh, modelEnv: this.modelEnv(), config, attempt: `${t.id}.${attempt}` },
          );
        } catch (e) { res = { status: 'failed', reason: e instanceof Error ? e.message : String(e) }; }
        await this.result(t.id, { ...res, attempt }, row => row.provider === path);
      })();
      this.ctx.waitUntil(run);
      return;
    }

    // PR reviews run through a persisted DO alarm state machine (prepare -> review -> verify -> diagram -> publish)
    // so each stage gets a fresh CPU and subrequest budget on Cloudflare Workers Free Plan.
    const initialState: WorkerRunState = {
      taskId: t.id,
      providerPath: path,
      attempt,
      stage: 'prepare',
      task: { ...this.taskBody(t), id: t.id },
    };
    this.sql.exec(
      'INSERT OR REPLACE INTO worker_runs (task_id, state_json, updated_at) VALUES (?, ?, ?)',
      t.id,
      JSON.stringify(initialState),
      Date.now(),
    );
    await this.schedule();
  }

  async stepWorkerRuns(): Promise<void> {
    const rows = this.sql.exec<{ task_id: number; state_json: string; updated_at: number }>(
      'SELECT task_id, state_json, updated_at FROM worker_runs ORDER BY updated_at ASC',
    ).toArray();
    for (const row of rows) {
      let state: WorkerRunState;
      try {
        state = JSON.parse(row.state_json) as WorkerRunState;
      } catch {
        this.sql.exec('DELETE FROM worker_runs WHERE task_id = ?', row.task_id);
        continue;
      }
      const taskRow = this.sql.exec<TaskRow>('SELECT * FROM tasks WHERE id = ?', state.taskId).toArray()[0];
      const t = taskRow ? this.load(taskRow) : null;
      const node = t ? this.nodeAt(t.provider) : null;
      if (!t || t.state !== 'assigned' || t.provider !== state.providerPath || t.attempts !== state.attempt || !(node instanceof InWorker)) {
        this.sql.exec('DELETE FROM worker_runs WHERE task_id = ?', row.task_id);
        continue;
      }

      // Guard against isolate-crash poison pills (CPU limit / OOM / eviction) that bypass try/catch:
      // fail the task after MAX_WORKER_STAGE_ATTEMPTS aborted attempts on the same stage, and bump
      // stageAttempts + updated_at synchronously *before* awaiting advanceWorkerRunStage so the queue always rotates.
      const decision = prepareWorkerStageAttempt(state);
      if (decision.action === 'abort') {
        this.sql.exec('DELETE FROM worker_runs WHERE task_id = ?', row.task_id);
        await this.result(
          t.id,
          { status: 'failed', reason: decision.reason, attempt: state.attempt },
          r => r.provider === state.providerPath,
        );
        continue;
      }
      const runningState = decision.state;
      this.sql.exec(
        'INSERT OR REPLACE INTO worker_runs (task_id, state_json, updated_at) VALUES (?, ?, ?)',
        state.taskId,
        JSON.stringify(runningState),
        Date.now(),
      );

      // Advance exactly one stage per alarm invocation to stay within Free Plan CPU/subrequest budgets.
      try {
        const inst = t.installation_id || await this.app.repoInstallation(t.repo);
        const token = await this.tokenFor(t);
        const gh = github({ token, api: this.cfg.api, userAgent: this.cfg.bot });
        const config = this.workerReviewConfig(node);
        const outcome = await advanceWorkerRunStage(runningState, {
          gh,
          app: this.app,
          inst,
          modelEnv: this.modelEnv(),
          config,
        });
        if (outcome.done) {
          this.sql.exec('DELETE FROM worker_runs WHERE task_id = ?', row.task_id);
          await this.result(t.id, { ...outcome.result, attempt: state.attempt }, r => r.provider === state.providerPath);
        } else {
          this.sql.exec(
            'INSERT OR REPLACE INTO worker_runs (task_id, state_json, updated_at) VALUES (?, ?, ?)',
            state.taskId,
            JSON.stringify(outcome.state),
            Date.now(),
          );
        }
      } catch (e) {
        this.sql.exec('DELETE FROM worker_runs WHERE task_id = ?', row.task_id);
        const reason = e instanceof Error ? e.message : String(e);
        await this.result(t.id, { status: 'failed', reason, attempt: state.attempt }, r => r.provider === state.providerPath);
      }
      return;
    }
  }

  // ---------- results ----------
  async result(id: number, m: ResultPayload, mayReport: (row: LoadedTask) => boolean): Promise<boolean> {
    const t = this.load(this.row(id));
    // Results carry the attempt they belong to: a late result from an attempt already given up on is ignored.
    if (!t || t.state !== 'assigned' || !mayReport(t) || Number(m.attempt) !== t.attempts) return false;
    if (m.status === 'done' || m.status === 'skipped') {
      if (m.status === 'done' && Array.isArray(m.resolve) && m.resolve.length) await this.resolveThreads(t, m.resolve.slice(0, 50));
      const diagramTarget = m.status === 'done' && this.cfg.diagrams && m.diagram && !['thread', 'control'].includes(t.trigger)
        ? { installation_id: t.installation_id, repo: t.repo, pr: t.pr, head_sha: t.head_sha }
        : null;
      if (m.status === 'done' && !['thread', 'pause', 'resume'].includes(t.trigger)) {
        const metrics = sanitizeReviewRoundMetrics(m.metrics) || (
          (m.head || t.head_sha)
            ? {
                prTitle: '',
                prAuthor: '',
                headSha: String(m.head || t.head_sha || ''),
                verdict: normalizeVerdict(m.verdict),
                complexity: 2 as const,
                complexitySource: 'heuristic' as const,
                reviewMinutes: 5,
                filesChanged: 0,
                additions: 0,
                deletions: 0,
                directoriesTouched: 0,
                blockingCount: m.verdict === 'blocking' ? Math.max(1, Number(m.findings) || 0) : 0,
                noteCount: m.verdict === 'notes' ? Math.max(1, Number(m.findings) || 0) : 0,
                p1Count: m.verdict === 'blocking' ? Math.max(1, Number(m.findings) || 0) : 0,
                p2Count: 0,
                p3Count: m.verdict === 'notes' ? Math.max(1, Number(m.findings) || 0) : 0,
                categories: {},
                prevFixed: 0,
                prevStillPresent: 0,
                prevWithdrawn: 0,
                verifyDropped: 0,
                durationMs: t.assigned_at ? Math.max(0, Date.now() - t.assigned_at) : 0,
                model: '',
                ...(m.reviewUrl ? { reviewUrl: String(m.reviewUrl).slice(0, 300) } : {}),
                reviewedAt: Date.now(),
              }
            : null
        );
        if (metrics) {
          try {
            recordReviewRound(this.sql, {
              repo: t.repo,
              pr: t.pr,
              repoPrivate: t.repo_private === 1 ? true : (t.repo_private === 0 ? false : null),
              metrics,
              source: 'live',
            });
          } catch {}
        }
      }
      if (t.again) {
        t.sched = {};
        this.save(t, { state: 'pending', again: 0, provider: null, runner: null, assigned_at: null, claimed_at: null, orphan_at: null });
      } else {
        this.save(t, {
          state: m.status,
          detail: String(m.reason || m.reviewId || '').slice(0, 300),
          verdict: m.status === 'done' ? String(m.verdict || '') || null : null,
          review_url: m.reviewUrl ? String(m.reviewUrl).slice(0, 300) : null,
        });
      }
      if (diagramTarget) this.publishTaskDiagramLater(diagramTarget, m.diagram);
    } else {
      this.failed(t, String(m.reason || 'failed'));
    }
    await this.dispatch();
    return true;
  }

  // ---------- Check Runs ----------
  // Auto reviews and re-runs have a Check "pr-review-bot" on their head: queued -> in_progress -> completed.
  // syncCheck brings the Check in line with the task row; calls for one task run one after another.
  syncCheckLater(id: number): void {
    if (this.cfg.check === 'off') return;
    const prev = this.checkChains.get(id) || Promise.resolve();
    const next = prev.then(() => this.syncCheck(id)).catch(e => this.notify(`could not update the Check of task ${id}: ${e instanceof Error ? e.message : String(e)}`, 'checks'));
    this.checkChains.set(id, next);
    next.finally(() => { if (this.checkChains.get(id) === next) this.checkChains.delete(id); });
    this.ctx.waitUntil(next);
  }

  async syncCheck(id: number): Promise<void> {
    const t = this.row(id);
    if (!t || !['auto', 'rerun'].includes(t.trigger) || !t.head_sha || t.check_state === 'completed') return;
    const stateMap: Record<string, string> = { pending: 'queued', assigned: 'in_progress', done: 'completed', skipped: 'completed', failed: 'completed' };
    const want = stateMap[t.state];
    if (!want || want === t.check_state) return;
    // A task skipped before any Check existed (e.g. its head was already reviewed) needs none.
    if (t.state === 'skipped' && !t.check_id) return;
    const inst = t.installation_id || await this.app.repoInstallation(t.repo);
    const { token } = await this.app.installationToken(inst, t.repo, undefined, { checks: 'write', metadata: 'read' });
    const now = new Date().toISOString();
    const body: Record<string, unknown> = { status: want };
    if (want === 'in_progress') body.started_at = now;
    if (want === 'completed') Object.assign(body, { completed_at: now, ...this.checkOutcome(t) });
    if (!t.check_id) {
      const c = await this.app.request<{ id: number }>('POST', `/repos/${t.repo}/check-runs`, { token, body: { name: CHECK_NAME, head_sha: t.head_sha, external_id: String(t.id), ...body } });
      this.sql.exec('UPDATE tasks SET check_id = ?, check_state = ? WHERE id = ?', c.id, want, t.id);
    } else {
      await this.app.request('PATCH', `/repos/${t.repo}/check-runs/${t.check_id}`, { token, body });
      this.sql.exec('UPDATE tasks SET check_state = ? WHERE id = ?', want, t.id);
    }
  }

  /** The completed Check: informational by default (only "No issues found" is a success); strict fails on blocking findings. */
  checkOutcome(t: TaskRow): CheckRunOutcome {
    const link = t.review_url ? `\n\n[The review](${t.review_url})` : '';
    if (t.state === 'failed') return { conclusion: 'neutral', output: { title: 'Review failed', summary: `The review could not be completed: ${t.detail || 'unknown error'}` } };
    if (t.state === 'skipped') return { conclusion: 'skipped', output: { title: 'Skipped', summary: String(t.detail || '') } };
    const strict = this.cfg.check === 'strict' || this.cfg.check === 'full';
    const v = t.verdict || 'blocking';
    const titles: Record<string, string> = { clean: 'No issues found', notes: 'Minor notes', blocking: 'Issues found' };
    const conclusion: CheckRunOutcome['conclusion'] = v === 'clean' ? 'success' : strict ? (v === 'blocking' ? 'failure' : 'success') : 'neutral';
    const title = titles[v] || titles.blocking!;
    return { conclusion, output: { title, summary: `${title} at ${(t.head_sha || '').slice(0, 7)}.${link}` } };
  }

  /**
   * Resolves review threads a runner judged settled. Resolving needs Contents: write, so only the Worker
   * holds such a token, briefly and for this repository; each thread is checked to be one the bot opened
   * on this very pull request first.
   */
  async resolveThreads(t: LoadedTask, ids: unknown[]): Promise<void> {
    try {
      const inst = t.installation_id || await this.app.repoInstallation(t.repo);
      const read = await this.app.installationToken(inst, t.repo, undefined, { ...READ_ONLY });
      const data = await this.app.graphql<ResolveNodesData>(read.token, `query($ids: [ID!]!) { nodes(ids: $ids) { ... on PullRequestReviewThread {
        id isResolved pullRequest { number repository { nameWithOwner } } comments(first: 1) { nodes { author { login } } } } } }`, { ids: ids.map(String) });
      const bot = this.cfg.bot.toLowerCase();
      const ok = (data.nodes || []).filter((n): n is NonNullable<typeof n> & { id: string } =>
        Boolean(
          n && n.id && !n.isResolved && n.pullRequest?.number === t.pr
          && n.pullRequest.repository?.nameWithOwner?.toLowerCase() === t.repo.toLowerCase()
          && [bot, bot + '[bot]'].includes(String(n.comments?.nodes?.[0]?.author?.login).toLowerCase()),
        ));
      if (!ok.length) return;
      const write = await this.app.installationToken(inst, t.repo, undefined, { contents: 'write', pull_requests: 'write', metadata: 'read' });
      for (const n of ok) {
        await this.app.graphql(write.token, 'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }', { id: n.id });
      }
    } catch (e) { this.notify(`could not resolve review threads on ${t.repo}#${t.pr}: ${e instanceof Error ? e.message : String(e)}`, 'resolve'); }
  }

  /**
   * Publishes runner-rendered PR diagram SVGs in the background via `ctx.waitUntil`, serialized per PR,
   * so Check completion and subsequent task dispatch are never blocked on GitHub Git Data API round-trips.
   */
  publishTaskDiagramLater(
    target: Pick<LoadedTask, 'installation_id' | 'repo' | 'pr' | 'head_sha'>,
    diagram: unknown,
  ): void {
    const key = `${target.repo}#${target.pr}`;
    const prev = this.diagramChains.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => this.publishTaskDiagram(target, diagram));
    this.diagramChains.set(key, next);
    next.finally(() => { if (this.diagramChains.get(key) === next) this.diagramChains.delete(key); });
    this.ctx.waitUntil(next);
  }

  /**
   * Publishes runner-rendered PR diagram SVGs onto the repository's orphan asset branch and upserts a
   * sticky diagram comment. Only the Worker holds `contents: write`, briefly and for this repository.
   */
  async publishTaskDiagram(
    t: Pick<LoadedTask, 'installation_id' | 'repo' | 'pr' | 'head_sha'>,
    diagram: unknown,
  ): Promise<void> {
    try {
      await publishDiagram({
        app: this.app,
        installationId: t.installation_id,
        repo: t.repo,
        pr: t.pr,
        branch: this.cfg.diagramBranch,
        bot: this.cfg.bot,
        api: this.cfg.api,
        diagram,
        expectedHead: t.head_sha || null,
      });
    } catch (e) {
      this.notify(`could not publish PR diagram on ${t.repo}#${t.pr}: ${e instanceof Error ? e.message : String(e)}`, `diagram:${t.repo}#${t.pr}`);
    }
  }

  failed(t: LoadedTask, reason: string): void {
    const attempts = t.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) {
      this.save(t, { state: 'failed', attempts, detail: reason.slice(0, 300) });
      this.notify(`review of ${t.repo}#${t.pr} failed ${attempts} times, giving up: ${reason}`, `fail:${t.key}`);
      return;
    }
    this.provider.fail(t, t.provider || '');
    // Wait before the retry (30 s, then 2 min): a cause like a missing ref or a busy model often passes.
    const retryAt = Date.now() + (attempts === 1 ? 30 : 120) * 1000;
    this.save(t, {
      state: 'pending',
      attempts,
      provider: null,
      runner: null,
      assigned_at: null,
      claimed_at: null,
      orphan_at: null,
      retry_at: retryAt,
      detail: reason.slice(0, 300),
    });
  }

  // ---------- timers ----------
  async schedule(): Promise<void> {
    const workerRuns = this.sql.exec<CountRow>('SELECT COUNT(*) AS n FROM worker_runs').one().n;
    const busy = this.sql.exec<CountRow>(`SELECT COUNT(*) AS n FROM tasks WHERE state IN ('pending', 'assigned')`).one().n;
    const delay = workerRuns ? WORKER_STAGE_DELAY_MS : (busy ? TICK_MS : 24 * 3600 * 1000);
    const want = Date.now() + delay;
    const cur = await this.ctx.storage.getAlarm();
    if (!cur || cur > want) await this.ctx.storage.setAlarm(want);
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    for (const r of this.sql.exec<TaskRow>(`SELECT * FROM tasks WHERE state = 'assigned'`).toArray()) {
      const t = this.load(r);
      if (!t) continue;
      const node = this.nodeAt(t.provider);
      const kind = node?.kind || null;
      if (!kind) { // its provider is gone from PROVIDER: start over with the current tree
        this.save(t, { state: 'pending', provider: null, runner: null, assigned_at: null, claimed_at: null, orphan_at: null });
        t.sched = {};
        this.save(t, {});
        continue;
      }
      if (now - (t.claimed_at || t.assigned_at || 0) > (node?.leaseMs || LEASE_MS)) this.failed(t, 'no result before the lease ran out');
      else if ((kind === 'http' || kind === 'container') && !t.runner && !t.claimed_at && now - (t.assigned_at || 0) > CLAIM_MS) {
        this.failed(t, kind === 'container' ? 'the container runner never claimed the task' : 'the HTTP runner never claimed the task');
      }
      else if (kind === 'self-hosted' && t.orphan_at && now - t.orphan_at > ORPHAN_MS) {
        // Not a failure of the review: offer it again (a cascade moves on if the runner stays away).
        this.save(t, { state: 'pending', provider: null, runner: null, assigned_at: null, claimed_at: null, orphan_at: null });
      }
    }
    // Run lease-expiry sweep before stepping in-Worker stages so an isolate crash during a stage
    // cannot starve expired-task cleanup.
    await this.stepWorkerRuns();
    const last = Number(this.sql.exec<KvRow>(`SELECT v FROM kv WHERE k = 'cleaned'`).toArray()[0]?.v || 0);
    if (now - last > 24 * 3600 * 1000) {
      this.sql.exec(`DELETE FROM tasks WHERE state IN ('done', 'skipped', 'failed') AND updated_at < ?`, now - KEEP_MS);
      this.sql.exec(`DELETE FROM worker_runs WHERE task_id NOT IN (SELECT id FROM tasks WHERE state = 'assigned')`);
      this.sql.exec('DELETE FROM deliveries WHERE at < ?', now - 3 * 24 * 3600 * 1000);
      this.sql.exec(`DELETE FROM kv WHERE k LIKE 'notified:%' AND CAST(v AS INTEGER) < ?`, now - 2 * 3600 * 1000);
      purgeExpiredAnalytics(this.sql, now);
      this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('cleaned', ?)`, String(now));
    }
    await this.dispatch();
  }

  /** Handles `@<bot> pause` / `@<bot> resume` immediately without queuing a review provider. */
  async handleControl(ev: HubEventPayload): Promise<TaskExecutionResult> {
    try {
      const inst = ev.installationId || await this.app.repoInstallation(ev.repo);
      const { token } = await this.app.installationToken(inst, ev.repo, undefined, { issues: 'write', pull_requests: 'write', metadata: 'read' });
      const gh = github({ token, api: this.cfg.api, userAgent: this.cfg.bot });
      const config = { bot: this.cfg.bot, botLogin: `${this.cfg.bot}[bot]`, command: this.cfg.command, api: this.cfg.api, authors: this.cfg.authors };
      const r = await runControlTask(ev, { gh, config });
      if (r.status === 'done' && r.paused) {
        const gone = this.sql.exec<IdRow>(`UPDATE tasks SET state = 'skipped', detail = 'paused', updated_at = ?
          WHERE repo = ? AND pr = ? AND trigger = 'auto' AND state = 'pending' RETURNING id`, Date.now(), ev.repo, ev.pr).toArray();
        for (const g of gone) this.syncCheckLater(g.id);
      } else if (r.status === 'skipped' && ev.commentId) {
        // Remember permanently skipped control comments (e.g. non-writer) so reconciliation does not re-check them every 15 min.
        this.sql.exec('INSERT OR IGNORE INTO deliveries (delivery, at) VALUES (?, ?)', `control-skip:${ev.repo}:${ev.commentId}`, Date.now());
      }
      return r;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.notify(`handling ${ev.trigger} on ${ev.repo}#${ev.pr} failed: ${msg}`, `control:${ev.repo}:${ev.commentId}`);
      return { status: 'failed', reason: msg };
    }
  }

  // ---------- reconciliation ----------
  // Open, non-draft PRs (by REVIEW_AUTHORS when set) whose head has no review by the bot, and review
  // commands of the last day the bot has not answered with a review since.
  async reconcile(): Promise<number> {
    const since = Date.now() - 24 * 3600 * 1000;
    const bot = this.cfg.bot.toLowerCase();
    const isBot = (login?: string | null): boolean => {
      const l = String(login || '').toLowerCase();
      return l === bot || l === `${bot}[bot]`;
    };
    const policy = this.cfg.allowedOwners;
    let appOwner = '';
    if (policy.mode === 'default') {
      appOwner = await this.resolveAppOwner();
      if (!appOwner) {
        this.notify('reconciliation skipped: could not resolve GitHub App owner for default ALLOWED_OWNERS', 'reconcile:app-owner');
        return 0;
      }
    }
    let created = 0;
    const installs = await this.app.request<InstallationSummary[]>('GET', '/app/installations?per_page=100');
    for (const inst of installs) {
      if (inst.suspended_at) continue;
      if (!isOwnerAllowed(inst.account?.login, policy, appOwner)) continue;
      try { created += await this.reconcileInstallation(inst, { since, isBot }); }
      catch (e) { this.notify(`reconciliation of ${inst.account?.login} failed: ${e instanceof Error ? e.message : String(e)}`, 'reconcile:' + inst.id); }
    }
    const stuck = this.sql.exec<CountRow>(`SELECT COUNT(*) AS n FROM tasks WHERE state = 'pending' AND pending_since < ?`, Date.now() - 2 * 3600 * 1000).one().n;
    if (stuck) this.notify(`${stuck} review tasks have been waiting for over 2 hours`, 'stuck');
    await this.dispatch();
    return created;
  }

  async reconcileInstallation(
    inst: InstallationSummary,
    { since, isBot }: { since: number; isBot: (login?: string | null) => boolean },
  ): Promise<number> {
    let created = 0;
    const { token } = await this.app.installationToken(inst.id, undefined, undefined, { ...READ_ONLY });
    const owner = inst.account.login;
    const scope = inst.account.type === 'Organization' ? `org:${owner}` : `user:${owner}`;
    const queries = this.cfg.authors.length ? this.cfg.authors.map(a => `author:${a}`) : [''];
    for (const q of queries) {
      const prs: Array<ReconcileSearchPr | null> = [];
      for (let page = 0, after: string | null = null; page < 10; page++) { // most recently updated first, up to 500
        const data: ReconcileSearchData = await this.app.graphql<ReconcileSearchData>(token, RECONCILE_QUERY, {
          q: `is:pr is:open draft:false archived:false sort:updated-desc ${scope} ${q}`.trim(),
          after,
        });
        prs.push(...data.search.nodes);
        if (!data.search.pageInfo?.hasNextPage) break;
        after = data.search.pageInfo.endCursor;
      }
      for (const pr of prs) {
        if (!pr?.repository) continue;
        const repo = pr.repository.nameWithOwner;
        if (repoOwner(repo) !== String(inst.account?.login || '').toLowerCase()) continue;
        const repoPrivate = typeof pr.repository.isPrivate === 'boolean' ? pr.repository.isPrivate : undefined;
        // A thread reply is a review with an empty body on GitHub; only real reviews count.
        const reviews = pr.reviews.nodes.filter(r => isBot(r.author?.login) && String(r.body || '').trim());
        const validComments = pr.comments.nodes.filter((c): c is NonNullable<typeof c> => c !== null);
        const latestMarker = lastPauseMarkerInfo(validComments, isBot);
        let paused = latestMarker?.paused === true;
        const controls: Array<{ c: NonNullable<ReconcileSearchPr['comments']['nodes'][number]>; cmd: 'pause' | 'resume' }> = [];
        for (const c of validComments) {
          if (isBot(c.author?.login) || Date.parse(c.createdAt) < since) continue;
          const cmd = parseCommand(c.body, this.cfg.bot);
          if (cmd === 'review') {
            if (reviews.some(r => Date.parse(r.submittedAt) > Date.parse(c.createdAt))) continue;
            if (this.upsertTask({ repo, ...(repoPrivate !== undefined ? { repoPrivate } : {}), pr: pr.number, trigger: 'command', commentId: c.databaseId, installationId: inst.id, source: 'reconcile' })) created++;
          } else if (cmd === 'pause' || cmd === 'resume') {
            controls.push({ c, cmd });
          }
        }
        // Only act on the newest unhandled control command (by monotonic comment id); never replay an older pause/resume past a newer one.
        controls.sort((a, b) => (Number(b.c.databaseId) - Number(a.c.databaseId)) || (Date.parse(b.c.createdAt) - Date.parse(a.c.createdAt)));
        for (const { c, cmd } of controls) {
          if (controlHandledInComments(validComments, c.databaseId, isBot)) break;
          if (isControlSuperseded(c, latestMarker)) break;
          if (this.sql.exec('SELECT 1 FROM deliveries WHERE delivery = ?', `control-skip:${repo}:${c.databaseId}`).toArray().length) continue;
          const r = await this.handleControl({ trigger: cmd, repo, pr: pr.number, commentId: c.databaseId, installationId: inst.id });
          if (r?.status === 'done') { paused = !!r.paused; break; }
          if (r?.status === 'failed' || /superseded|already handled/.test(String(r?.reason || ''))) break;
        }
        // Search's author: qualifier also matches PRs an agent opened for that user, so check the real
        // author before an auto review (commands above work on any PR). GraphQL drops a bot's "[bot]".
        const authorOk = !this.cfg.authors.length || graphqlAuthorAllowed(this.cfg.authors, pr.author?.login);
        if (authorOk && !paused && !reviews.some(r => r.commit?.oid === pr.headRefOid)) {
          if (this.upsertTask({ repo, ...(repoPrivate !== undefined ? { repoPrivate } : {}), pr: pr.number, headSha: pr.headRefOid, trigger: 'auto', installationId: inst.id, source: 'reconcile' })) created++;
        }
        // Replies in the bot's open threads that the bot has not answered (the reply is the thread's last word).
        for (const th of pr.reviewThreads?.nodes || []) {
          const last = th.latest.nodes[0];
          const opening = th.opening.nodes[0];
          if (th.isResolved || !isBot(opening?.author?.login) || !last || isBot(last.author?.login) || Date.parse(last.createdAt) < since) continue;
          if (this.upsertTask({ repo, ...(repoPrivate !== undefined ? { repoPrivate } : {}), pr: pr.number, trigger: 'thread', commentId: last.databaseId, rootId: opening?.databaseId, installationId: inst.id, source: 'reconcile' })) created++;
        }
      }
    }
    return created;
  }

  status(): {
    counts: Record<string, number>;
    runners: Array<{ id: string; name: string; capacity: number; since: number; group?: string; draining?: boolean }>;
    booting: Array<{ id: string; provider: string; started_at: number }>;
    recent: RecentTaskRow[];
    containerAvailable: boolean;
  } {
    const counts = Object.fromEntries(this.sql.exec<StateCountRow>('SELECT state, COUNT(*) AS n FROM tasks GROUP BY state').toArray().map(r => [r.state, r.n]));
    const recent = this.sql.exec<RecentTaskRow>('SELECT id, repo, pr, head_sha, trigger, state, provider, attempts, detail, updated_at FROM tasks ORDER BY updated_at DESC LIMIT 20').toArray();
    return {
      counts,
      runners: this.runners(undefined, true).map(r => ({
        id: r.st.id,
        name: r.st.name,
        capacity: r.st.capacity,
        since: r.st.at,
        ...(r.st.group ? { group: r.st.group } : {}),
        ...(r.st.draining ? { draining: true } : {}),
      })),
      booting: [],
      recent,
      containerAvailable: this.hasContainerBinding(),
    };
  }

  // ---------- notifications & weekly digest ----------
  /** Sends the scheduled 7-day analytics digest over NOTIFY_WEBHOOK once per UTC weekly slot. */
  async maybeSendWeeklyDigest(nowMs = Date.now()): Promise<{
    sent: boolean;
    reason: string;
    slotKey?: string;
    status?: number;
    digest?: AnalyticsDigestReport;
  }> {
    if (!this.cfg.weeklyDigest || this.cfg.weeklyDigest === 'off') {
      return { sent: false, reason: 'disabled' };
    }
    if (!this.cfg.notifyWebhook) {
      return { sent: false, reason: 'no_webhook' };
    }
    const lastSlot = this.sql.exec<KvRow>(`SELECT v FROM kv WHERE k = 'weekly_digest_last_slot'`).toArray()[0]?.v || '';
    const slot = evaluateWeeklyDigestSlot(this.cfg.weeklyDigest, nowMs, lastSlot);
    if (!slot || !slot.due) {
      return { sent: false, reason: 'not_due', ...(slot ? { slotKey: slot.slotKey } : {}) };
    }
    const analytics = queryAnalytics(this.sql, { days: 7, maxPrs: 1 }, nowMs);
    if (analytics.summary.totalPrs === 0) {
      this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('weekly_digest_last_slot', ?)`, slot.slotKey);
      return { sent: false, reason: 'no_activity', slotKey: slot.slotKey };
    }
    const digest = buildWeeklyDigest(analytics, { botName: this.cfg.bot });
    try {
      const res = await fetch(this.cfg.notifyWebhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: digest.text }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        return { sent: false, reason: 'webhook_error', status: res.status, slotKey: slot.slotKey };
      }
      this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('weekly_digest_last_slot', ?)`, slot.slotKey);
      this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('weekly_digest_last_sent_at', ?)`, String(nowMs));
      return { sent: true, reason: 'sent', slotKey: slot.slotKey, status: res.status, digest };
    } catch {
      return { sent: false, reason: 'webhook_error', slotKey: slot.slotKey };
    }
  }

  /** With a key, the same problem is reported at most once an hour. */
  notify(text: string, key?: string): void {
    if (key) {
      const k = 'notified:' + key;
      const last = Number(this.sql.exec<KvRow>('SELECT v FROM kv WHERE k = ?', k).toArray()[0]?.v || 0);
      if (Date.now() - last < 3600 * 1000) return;
      this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, String(Date.now()));
    }
    const msg = `${this.cfg.bot}: ${text}`;
    console.log('NOTIFY', msg);
    for (const r of this.runners('')) { try { r.ws.send(JSON.stringify({ type: 'notify', text: msg })); } catch {} }
    if (this.cfg.notifyWebhook) {
      this.ctx.waitUntil(fetch(this.cfg.notifyWebhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: msg }) }).catch(() => {}));
    }
  }
}

const RECONCILE_QUERY = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      number headRefOid author { login } repository { nameWithOwner isPrivate }
      reviews(last: 50) { nodes { author { login } commit { oid } submittedAt body } }
      comments(last: 30) { nodes { databaseId body createdAt author { login } } }
      reviewThreads(last: 50) { nodes { isResolved opening: comments(first: 1) { nodes { databaseId author { login } } } latest: comments(last: 1) { nodes { databaseId createdAt author { login } } } } }
    } }
  }
}`;
