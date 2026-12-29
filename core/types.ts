// Shared domain types for LiteCR (pure type definitions; zero runtime code or Node-only imports).
import type { FindingCategory, ReviewRoundMetrics, StageTimings, UsageStats } from './metrics.ts';

export type LogFn = (...args: unknown[]) => void;

export type TaskTrigger = 'auto' | 'command' | 'rerun' | 'thread' | 'pause' | 'resume';
export type BotCommand = 'review' | 'pause' | 'resume';
export type CheckLevel = 'off' | 'info' | 'strict' | 'full';
export type VerifyMode = 'off' | 'blocking' | 'all';
export type DiagramMode = 'off' | 'auto' | 'always';
export type FindingSeverity = 'blocking' | 'note';
export type PreviousFindingStatus = 'fixed' | 'still_present' | 'withdrawn' | 'unchecked';
export type ThreadReplyStatus = 'fixed' | 'still_present' | 'withdrawn' | 'needs_info';
export type ThreadStatus = ThreadReplyStatus;
export type ReviewVerdict = 'blocking' | 'notes' | 'clean';
export type Verdict = ReviewVerdict;
export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';

export interface GitHubCommentLike {
  id?: number;
  databaseId?: number;
  body?: string | null;
  created_at?: string;
  createdAt?: string;
  user?: { login?: string; type?: string } | null;
  author?: { login?: string } | null;
}

export interface DiffFilterResult {
  diff: string;
  includedFiles: string[];
  excludedFiles: string[];
}

export interface PauseMarkerInfo {
  paused: boolean;
  commentId: number | null;
  createdAt: string | null;
}

export interface GitHubRequestOptions {
  body?: unknown;
  accept?: string;
  raw?: boolean;
}

export type GitHubClient = <T = unknown>(
  method: string,
  url: string,
  options?: GitHubRequestOptions,
) => Promise<T>;

export interface GitHubUser {
  login: string;
  type?: string;
}

export interface GitHubLabel {
  name?: string;
}

export interface GitHubPullRequestRef {
  sha: string;
  ref: string;
}

export interface GitHubPullRequest {
  number: number;
  title: string;
  body?: string | null;
  state: string;
  draft?: boolean;
  created_at?: string | null;
  user?: GitHubUser | null;
  head: GitHubPullRequestRef;
  base: GitHubPullRequestRef;
  labels?: Array<string | GitHubLabel>;
}

export interface GitHubReview {
  id: number;
  html_url?: string;
  body?: string | null;
  commit_id?: string;
  submitted_at: string;
  user?: GitHubUser | null;
}

export interface GitHubIssueComment {
  id: number;
  body?: string | null;
  created_at: string;
  user?: GitHubUser | null;
}

export interface GitHubReviewComment {
  id: number;
  in_reply_to_id?: number | null;
  path: string;
  line?: number | null;
  original_line?: number | null;
  body: string;
  created_at: string;
  user?: GitHubUser | null;
}

export interface GitHubReaction {
  user?: GitHubUser | null;
  content?: string;
}

export interface GitHubPermissionResponse {
  permission: string;
}

export interface GitHubCompareResponse {
  status?: string;
  merge_base_commit?: { sha?: string };
}

export interface GraphQLErrorItem {
  message: string;
}

export interface GraphQLResponse<T> {
  data?: T;
  errors?: GraphQLErrorItem[];
}

export interface RepoAutoReviewConfig {
  enabled: boolean;
  base_branches: string[];
  ignore_labels: string[];
  labels: string[];
}

export interface PathInstruction {
  path: string[];
  instructions: string;
}

export interface RepoConfig {
  auto_review: RepoAutoReviewConfig;
  path_filters: string[];
  default_path_filters?: boolean;
  path_instructions: PathInstruction[];
  verify: VerifyMode | null;
  diagram: DiagramMode | null;
  goalpost_freeze?: boolean;
  wait_for_checks?: number;
}

export interface CheckAnnotation {
  path: string;
  startLine: number;
  endLine: number;
  level: 'failure' | 'warning' | 'notice';
  title: string;
  message: string;
}

export interface FailedCheckSummary {
  name: string;
  conclusion: string;
  title: string;
  summary: string;
  annotations: CheckAnnotation[];
}

export interface RelatedLocation {
  path: string;
  line: number;
}

export interface LinkedIssueComment {
  author: string;
  body: string;
}

export interface LinkedIssue {
  repo: string;
  number: number;
  title: string;
  state: string;
  labels: string[];
  body: string;
  comments: LinkedIssueComment[];
}

export interface BodyFindingRecord {
  path: string | null;
  line: number | null;
  severity?: FindingSeverity;
  title: string;
  related?: string[];
}

export interface PreviousFindingReply {
  author: string;
  bot: boolean;
  body: string;
}

export interface PreviousFinding {
  ref: number;
  path: string | null;
  line: number | null;
  title: string;
  body: string;
  resolved: boolean;
  outdated: boolean;
  threadId?: string;
  replies: PreviousFindingReply[];
  inBody?: boolean;
  severity?: FindingSeverity;
  related?: string[];
}

export interface PreviousRound {
  lastSha: string | null;
  latestAt: string;
  block: BodyFindingRecord[];
  findings: PreviousFinding[];
  overflow: BodyFindingRecord[];
  unlistedOpen: number;
  moreThreads: boolean;
}

export interface ModelComment {
  path?: string;
  start_line?: number | string | null;
  line?: number | string | null;
  severity?: string;
  category?: FindingCategory | string | null;
  body?: string;
  suggestion?: string | null;
  agent_prompt?: string | null;
  related_locations?: RelatedLocation[] | null;
}

export interface ModelPreviousAnswer {
  ref: number | string;
  status?: string;
  note?: string;
}

export interface ModelReviewOutput {
  summary?: string;
  comments?: ModelComment[];
  previous?: ModelPreviousAnswer[];
  validation?: string;
  complexity?: number | null;
  review_minutes?: number | null;
}

export interface AnchoredComment {
  path: string;
  line: number;
  side: 'RIGHT';
  start_line?: number;
  start_side?: 'RIGHT';
  body: string;
  rawBody: string;
  suggestion: string | null;
  agentPrompt: string | null;
  relatedLocations?: RelatedLocation[];
  severity: FindingSeverity;
  category?: string;
}

export type AnchoredInlineComment = AnchoredComment;

export interface LooseComment extends ModelComment {
  body: string;
  severity: FindingSeverity;
}

export type AnchoredLooseComment = LooseComment;

export interface PreviousStatusEntry {
  ref: number;
  path: string | null;
  line: number | null;
  title: string;
  status: PreviousFindingStatus;
  note: string;
  inBody?: boolean;
  severity?: FindingSeverity;
  related?: string[];
}

export interface AnchoredReview {
  summary: string;
  comments: AnchoredComment[];
  loose: LooseComment[];
  head: string;
}

export interface ReviewDocument extends AnchoredReview {
  previous?: PreviousStatusEntry[];
  overflow?: BodyFindingRecord[];
  unlistedOpen?: number;
  moreThreads?: boolean;
  validation?: string;
  footer?: string;
  marker?: string;
}

export interface DiagramAsset {
  name: string;
  svg: string;
}

export interface DiagramImagePair {
  alt: string;
  light: string;
  dark?: string;
  width?: number;
}

export interface DiagramSection extends DiagramImagePair {
  title: string;
  summary?: string;
  open: boolean;
}

export interface DiagramStatChip {
  label: string;
  value: string;
}

export interface DiagramStats {
  filesChanged?: number;
  additions?: number;
  deletions?: number;
  chips: DiagramStatChip[];
}

export interface DiagramBundle {
  head: string;
  title: string;
  summary: string;
  stats: DiagramStats | null;
  hero: DiagramImagePair;
  sections: DiagramSection[];
  assets: DiagramAsset[];
}

export interface ReviewProduceSkipped {
  skipped: string;
  allExcluded?: number;
}

export interface ReviewProduceOutput extends ModelReviewOutput {
  skipped?: undefined;
  diff: string;
  /** Complete (non-truncated) diff since the last reviewed commit, when available, used for goalpost freeze. */
  sinceDiff?: string | null;
  diagram?: DiagramBundle;
  verifyDropped?: number;
  verifyDowngraded?: number;
  verifyChecked?: number;
  usage?: UsageStats;
  estCostUsd?: number | null;
  stages?: StageTimings;
  aiAgent?: string;
}

export type ReviewProduceResult = ReviewProduceSkipped | ReviewProduceOutput;

export interface TaskPayload {
  id?: number;
  repo: string;
  pr: number;
  trigger: TaskTrigger;
  headSha?: string;
  commentId?: number;
  rootId?: number;
  requester?: string;
  verdicts?: boolean;
  diagrams?: boolean;
}

export interface TaskConfig {
  bot: string;
  botLogin: string;
  command: string;
  /** Optional alternate `@<handle>` alias accepted for review/pause/resume commands (e.g. `litecr` when running as `github-actions[bot]`). */
  commandBot?: string;
  authors: string[];
  api: string;
  via?: string;
  model?: string;
}

export interface ControlConfig {
  bot: string;
  botLogin: string;
  command: string;
  commandBot?: string;
  api: string;
}

export interface RunnerConfig extends TaskConfig {
  gitBase: string;
  workDir: string;
  model: string;
  modelEnv: {
    ANTHROPIC_API_KEY?: string;
    ANTHROPIC_BASE_URL?: string;
    GOOGLE_GENERATIVE_AI_API_KEY?: string;
    GOOGLE_BASE_URL?: string;
    OPENAI_API_KEY?: string;
    OPENAI_BASE_URL?: string;
    MODEL_API_KEY?: string;
    MODEL_BASE_URL?: string;
  };
  maxSteps: number;
  maxTokens: number;
  timeoutMs: number;
  verify: VerifyMode;
  verifyModel: string;
  verifyTimeoutMs: number;
  diagram: DiagramMode;
  diagramModel: string;
  diagramTimeoutMs: number;
  maxDiffBytes: number;
}

export interface RunnerRuntimeConfig {
  bot?: string;
  authors?: string[];
  api?: string;
  model?: string;
  verify?: VerifyMode;
  verifyModel?: string;
  diagram?: DiagramMode;
  diagramModel?: string;
  maxSteps?: number;
  modelEnv?: RunnerConfig['modelEnv'];
}

export interface TaskExecutionResult {
  status: 'done' | 'skipped' | 'failed';
  reason?: string;
  reviewId?: number;
  reviewUrl?: string;
  head?: string;
  findings?: number;
  resolve?: string[];
  verdict?: ReviewVerdict;
  paused?: boolean;
  diagram?: DiagramBundle;
  metrics?: ReviewRoundMetrics;
}

export interface ThreadReplyItem {
  author: string;
  bot: boolean;
  body: string;
  latest: boolean;
}

export type ThreadReplyEntry = ThreadReplyItem;

export interface ThreadProduceContext {
  pr: GitHubPullRequest;
  root: GitHubReviewComment;
  replies: ThreadReplyItem[];
  path: string;
  line: number | null;
}

export interface ThreadModelOutput {
  status?: string;
  reply?: string;
}

export interface VerifyDecision {
  id: number | string;
  verdict?: string;
  drop_suggestion?: boolean;
  reason?: string;
}

export interface VerifyResultPayload {
  decisions: VerifyDecision[];
  validation?: string;
}

export interface VerifyCandidate {
  id: number;
  index: number;
  comment: ModelComment;
}

export interface VerifyStats {
  checked: number;
  kept: number;
  downgraded: number;
  dropped: number;
  strippedSuggestions: number;
  passthrough: number;
}
