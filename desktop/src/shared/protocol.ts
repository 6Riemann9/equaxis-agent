/**
 * Shared typed protocol between Renderer (React), Electron Main / Bridge Server,
 * and Rust Native Engine (equaxis-native).
 *
 * Single source of truth across all desktop layers.
 */

import type { DesktopRpcApi, DesktopRpcMethod, DesktopRpcSchema } from "./rpc/registry.js";
import type { ThinkingLevel } from "./thinking-levels.js";

export type { DesktopRpcApi, DesktopRpcMethod, DesktopRpcSchema, ThinkingLevel };

export type PermissionMode =
  | "default"
  | "acceptEdits"
  | "plan"
  | "auto"
  | "dontAsk"
  | "bypass";

export interface PermissionModeMeta {
  id: PermissionMode;
  label: string;
  labelZh: string;
  description: string;
  descriptionZh: string;
  readOnly?: boolean;
  requiresSandbox?: boolean;
}

export const PERMISSION_MODES: readonly PermissionModeMeta[] = [
  {
    id: "default",
    label: "Default",
    labelZh: "默认审批",
    description: "Prompts on high-risk actions and sensitive path writes.",
    descriptionZh: "常规操作放行，高风险命令与敏感路径写入需审批。"
  },
  {
    id: "acceptEdits",
    label: "Accept Edits",
    labelZh: "自动接受编辑",
    description: "Auto-approves workspace edits; high-risk shell & protected paths stay guarded.",
    descriptionZh: "自动放行工作区内文件编辑；受保护路径与高风险 Bash 仍拦截。"
  },
  {
    id: "plan",
    label: "Plan Mode",
    labelZh: "只读规划",
    description: "Strict read-only exploration; produces an execution plan for confirmation.",
    descriptionZh: "强制只读探索，拦截一切写入与变更命令，输出计划卡片待确认。",
    readOnly: true
  },
  {
    id: "auto",
    label: "Auto",
    labelZh: "受控自治",
    description: "Low-friction execution bounded by Equaxis deterministic policy and cost brake.",
    descriptionZh: "受确定性安全策略与成本熔断保护的低摩擦自治执行。"
  },
  {
    id: "dontAsk",
    label: "Don't Ask",
    labelZh: "静默拒批",
    description: "Headless-strict: rejects any operation requiring interactive approval.",
    descriptionZh: "严格无头模式：自动拒绝所有需要人工审批的高风险动作。"
  },
  {
    id: "bypass",
    label: "Bypass",
    labelZh: "沙箱跳过",
    description: "Allowed only inside isolated bwrap/container/os-sandbox environments; blocked on host.",
    descriptionZh: "仅限隔离沙箱（bwrap/container/os-sandbox）内允许启用，宿主机强制禁止。",
    requiresSandbox: true
  }
] as const;

export interface PermissionCheckResult {
  ok: boolean;
  mode: PermissionMode;
  reason?: string;
  policyRuleVersion: string;
  sandboxed: boolean;
}

export interface NativeHealthResult {
  ok: boolean;
  engine: "rust" | "unavailable";
  binaryPath?: string;
  version?: string;
  latencyMs?: number;
  error?: string;
}

export interface BootstrapPayload {
  defaultCwd: string;
  equaxisVersion: string;
  piVersion: string;
  sandboxed: boolean;
  engineHealth: NativeHealthResult;
  recentWorkspaces: string[];
}

export interface FileTreeNode {
  name: string;
  relPath: string;
  kind: "file" | "dir";
  size?: number;
  children?: FileTreeNode[];
}

export interface FileSearchMatch {
  relPath: string;
  score: number;
}

export interface FileSearchResult {
  root: string;
  query: string;
  matches: FileSearchMatch[];
  totalScanned: number;
  elapsedMs: number;
  engine: "rust";
}

export interface FileReadResult {
  relPath: string;
  content: string;
  bytes: number;
  lines: number;
  truncated: boolean;
  binary?: boolean;
}

export interface GitFileChange {
  path: string;
  status: string;
  staged: boolean;
  added: number;
  removed: number;
}

export interface GitStatusResult {
  isRepo: boolean;
  branch: string;
  head?: string;
  ahead: number;
  behind: number;
  added: number;
  removed: number;
  dirty: boolean;
  files: GitFileChange[];
  elapsedMs: number;
}

export interface GitDiffLine {
  type: "context" | "add" | "del";
  oldLine: number | null;
  newLine: number | null;
  content: string;
}

export interface GitDiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: GitDiffLine[];
}

export interface GitDiffFile {
  path: string;
  oldPath?: string;
  status: "modified" | "added" | "deleted" | "renamed";
  added: number;
  removed: number;
  binary: boolean;
  hunks: GitDiffHunk[];
}

export interface GitDiffResult {
  cwd: string;
  files: GitDiffFile[];
  added: number;
  removed: number;
  elapsedMs: number;
}

export interface GitWorktreeInfo {
  path: string;
  branch: string;
  head: string;
  isMain: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  dirty: boolean;
  changedCount: number;
}

export interface GitWorktreeCreateResult {
  ok: boolean;
  path: string;
  branch: string;
  copiedIncludes: string[];
  skippedIncludes: string[];
}

export interface PrCheckItem {
  name: string;
  status: "pass" | "fail" | "pending" | "skipped";
  conclusion?: string;
  workflowName?: string;
  detailsUrl?: string;
  runId?: string;
}

export interface PrStatusSnapshot {
  available: boolean;
  ghAvailable: boolean;
  hasPr: boolean;
  branch: string;
  number: number | null;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED" | "UNKNOWN";
  isDraft: boolean;
  baseRefName: string;
  headRefName: string;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeStateStatus?: string;
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | "NONE";
  ciStatus: "pass" | "fail" | "pending" | "none";
  checks: PrCheckItem[];
  checksSummary: {
    total: number;
    passed: number;
    failed: number;
    pending: number;
    skipped: number;
  };
  unresolvedCommentCount: number;
  reason?: string;
  fetchedAt: string;
}

export interface PrAutofixInput {
  cwd: string;
  prNumber?: number;
  branch?: string;
  maxRounds?: number;
  currentRound?: number;
  maxCostUsd?: number;
  spentUsd?: number;
  worktreePath?: string;
  worktreeBranch?: string;
  createWorktree?: boolean;
}

export interface PrAutofixStep {
  id: string;
  title: string;
  detail: string;
  kind: "worktree" | "diagnose" | "fix" | "verify" | "push";
}

export interface PrAutofixResult {
  ok: boolean;
  blocked: boolean;
  blockReason?: string;
  prNumber: number;
  branch: string;
  url: string;
  isolatedWorktree: true;
  worktreeBranch: string;
  worktreePath: string;
  maxRounds: number;
  currentRound: number;
  costBrake: {
    enabled: boolean;
    maxCostUsd: number;
    spentUsd: number;
    remainingUsd: number;
    triggered: boolean;
  };
  failedChecks: Array<{
    name: string;
    workflowName?: string;
    conclusion?: string;
    detailsUrl?: string;
    runId?: string;
    logExcerpt?: string;
  }>;
  unresolvedReviews: Array<{
    author: string;
    state: string;
    path?: string;
    line?: number;
    body: string;
  }>;
  steps: PrAutofixStep[];
  summary: string;
  prompt: string;
  generatedAt: string;
}

export interface PrAutoMergeInput {
  cwd: string;
  prNumber?: number;
  branch?: string;
  userAutoMergeEnabled: boolean;
  equaxisGatePassed?: boolean;
  mergeMethod?: "squash" | "merge" | "rebase";
  deleteBranch?: boolean;
  dryRun?: boolean;
}

export interface PrAutoMergeGateCheck {
  ciGreen: boolean;
  reviewApproved: boolean;
  equaxisGatePassed: boolean;
  userAutoMergeEnabled: boolean;
  mergeable: boolean;
  prOpenAndReady: boolean;
}

export interface PrAutoMergeResult {
  ok: boolean;
  merged: boolean;
  allowed: boolean;
  prNumber: number | null;
  mergeMethod: "squash" | "merge" | "rebase";
  reasons: string[];
  gate: PrAutoMergeGateCheck;
  pr: PrStatusSnapshot | null;
  commandArgs?: string[];
  output?: string;
}

export interface PtySpawnResult {
  id: string;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
}

export interface PtyDataEvent {
  id: string;
  dataBase64: string;
}

export interface PtyExitEvent {
  id: string;
  code: number | null;
}

export interface InlineReviewComment {
  id: string;
  filePath: string;
  side: "old" | "new";
  line: number;
  body: string;
  codeSnippet?: string;
  createdAt: number;
}

export interface ToolExecutionCard {
  id: string;
  name: string;
  argsSummary: string;
  status: "running" | "done" | "error";
  output?: string;
  durationMs?: number;
  startedAt?: number;
}

export interface PromptImageAttachment {
  type: "image";
  data: string;
  mimeType: string;
  name?: string;
}

export interface ChatMessageAttachment {
  kind: "image" | "file" | "folder";
  name: string;
  mimeType?: string;
  size?: number;
  previewUrl?: string;
  path?: string;
  referenceOnly?: boolean;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  thinking?: string;
  tools?: ToolExecutionCard[];
  reviewComments?: InlineReviewComment[];
  attachments?: ChatMessageAttachment[];
  planPending?: boolean;
  timestamp: number;
  streaming?: boolean;
  modelLabel?: string;
}

export interface DesktopSessionInfo {
  id: string;
  path: string;
  cwd: string;
  name: string;
  branch?: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  firstMessage: string;
  isRunning: boolean;
  permissionMode: PermissionMode;
}

export interface SessionDetailPayload {
  session: DesktopSessionInfo;
  messages: ChatMessage[];
  model?: { provider: string; id: string };
  thinkingLevel?: string;
}

export type TeleportTarget = "cli" | "companion" | "pwa" | "desktop";

export interface TeleportLockState {
  sessionId: string;
  locked: boolean;
  holder: TeleportTarget | null;
  holderId?: string;
  previousHolder?: TeleportTarget | null;
  lastTarget?: TeleportTarget | null;
  pid: number | null;
  hostname?: string;
  cwd?: string;
  sessionFile?: string;
  seq: number;
  leaseMs: number;
  acquiredAt: string | null;
  updatedAt: string | null;
  expiresAt: string | null;
  stale?: boolean;
  staleReason?: "expired" | "dead_pid" | "corrupt" | null;
  staleRecovered?: boolean;
  lockFile?: string;
}

export interface TeleportSessionInput {
  sessionId: string;
  target: TeleportTarget;
  cwd?: string;
  sessionFile?: string;
  expectedSeq?: number;
  holderId?: string;
  leaseMs?: number;
  note?: string;
}

export interface TeleportSessionResult {
  ok: boolean;
  code?: "OK" | "TELEPORT_SEQ_CONFLICT" | "TELEPORT_LOCK_HELD" | "TELEPORT_INVALID_INPUT";
  error?: string;
  sessionId: string;
  from: TeleportTarget | null;
  target: TeleportTarget;
  seq: number;
  expectedSeq?: number;
  actualSeq?: number;
  staleRecovered: boolean;
  command: string;
  commands: Record<TeleportTarget, string>;
  lock: TeleportLockState;
}

export interface TeleportReleaseResult {
  ok: boolean;
  released: boolean;
  code?: "OK" | "TELEPORT_SEQ_CONFLICT" | "TELEPORT_LOCK_HELD";
  error?: string;
  expectedSeq?: number;
  actualSeq?: number;
  staleRecovered: boolean;
  seq: number;
  lock: TeleportLockState;
}

export interface ModelDescriptor {
  provider: string;
  id: string;
  name: string;
  contextWindow?: number;
  reasoning?: boolean;
  thinkingLevels?: ThinkingLevel[];
  api?: string;
}

export interface SlashCommandItem {
  name: string;
  description: string;
  source: "builtin" | "extension" | "prompt" | "skill";
}

export type ApprovalDecision = "approve" | "deny" | "approve_session";
export type ApprovalOutcome = "approved" | "denied" | "timeout" | "cancelled";

export type AgentStreamEvent =
  | { sessionId: string; type: "status"; isRunning: boolean; cursor?: number }
  | { sessionId: string; type: "message_start"; messageId: string; modelLabel?: string; cursor?: number }
  | { sessionId: string; type: "text_delta"; messageId: string; delta: string; cursor?: number }
  | { sessionId: string; type: "thinking_delta"; messageId: string; delta: string; cursor?: number }
  | { sessionId: string; type: "tool_start"; messageId: string; tool: ToolExecutionCard; cursor?: number }
  | { sessionId: string; type: "tool_update"; messageId: string; toolId: string; output: string; cursor?: number }
  | { sessionId: string; type: "tool_end"; messageId: string; toolId: string; status: "done" | "error"; output?: string; durationMs?: number; cursor?: number }
  | { sessionId: string; type: "message_end"; messageId: string; planPending?: boolean; expectingTools?: boolean; cursor?: number }
  | { sessionId: string; type: "error"; message: string; cursor?: number }
  | { sessionId: string; type: "agent_end"; cursor?: number }
  | { sessionId: string; type: "system_notice"; level: "info" | "warn" | "error"; message: string; cursor?: number }
  | { sessionId: string; type: "approval_requested"; approval: ApprovalItem; cursor?: number }
  | {
      sessionId: string;
      type: "approval_resolved";
      id: string;
      decision: ApprovalDecision;
      outcome?: ApprovalOutcome;
      reason?: string;
      cursor?: number;
    };

export type CursoredAgentStreamEvent = AgentStreamEvent & {
  cursor: number;
  timestamp?: string;
};

export interface AgentEventsDeltaPayload {
  events: CursoredAgentStreamEvent[];
  latestCursor: number;
  oldestCursor: number;
  gap: boolean;
  hasMore: boolean;
}

export interface HarnessSnapshotData {
  ok: boolean;
  profile: string;
  reliabilityMode: string;
  policyRuleVersion: string;
  doctor: {
    ok: boolean;
    checks: Array<{ id: string; label: string; ok: boolean; detail: string }>;
  };
  runtime: {
    activeExtensions: number;
    traceCount: number;
    costUsd?: number;
    approvalsPending?: number;
  };
  eval: {
    samples: number;
    successRate: number | null;
    avgLatencyMs: number | null;
  };
  observability?: {
    storage: string;
    telemetryFile?: string;
    otlpEnabled: boolean;
    otlpEndpoint?: string;
    p95ToolLatencyMs: number | null;
    prefixAvgRatio: number | null;
    usage: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
      totalTokens: number;
    };
  };
  timestamp: string;
}

export interface MemoryStatsData {
  ok: boolean;
  backend: string;
  totalMemories: number;
  totalEntities: number;
  totalFacts: number;
  wings: number;
  error?: string;
}

export interface MemorySearchItem {
  id: string;
  content: string;
  wing?: string;
  room?: string;
  hall?: string;
  score?: number;
  createdAt?: string;
}

export interface MemoryGraphNode {
  id: string;
  label: string;
  kind: string;
  degree: number;
}

export interface MemoryGraphEdge {
  source: string;
  target: string;
  predicate: string;
  weight?: number;
}

export interface MemoryGraphData {
  ok: boolean;
  nodes: MemoryGraphNode[];
  edges: MemoryGraphEdge[];
  error?: string;
}

export interface MemoryEntityDetail {
  ok: boolean;
  entity: string;
  incoming: Array<{ subject: string; predicate: string; source?: string }>;
  outgoing: Array<{ predicate: string; object: string; source?: string }>;
  neighbors: Array<{ name: string; degree: number }>;
  error?: string;
}

export interface ApprovalItem {
  id: string;
  toolName: string;
  summary: string;
  risk: string;
  createdAt: string;
  status: string;
  reason?: string;
  ruleId?: string;
  allowHint?: string;
  signature?: string;
  timeoutMs?: number;
  isEscalation?: boolean;
  rememberForSession?: boolean;
  sessionId?: string;
}

export interface SessionApprovalRuleItem {
  id: string;
  signature: string;
  toolName: string;
  createdAt: string;
  matchCount?: number;
  sessionId?: string;
}

/** 后台会话或队列中的待审批条目 */
export interface BackgroundApprovalItem extends ApprovalItem {
  sessionId: string;
  cwd: string;
  source?: "session" | "queue" | "companion";
}

/** 后台运行中或由 Hub Daemon 托管的会话摘要 */
export interface BackgroundSessionTaskItem {
  sessionId: string;
  cwd: string;
  name?: string;
  status: string;
  isRunning: boolean;
  startedAt: string;
  elapsedMs: number;
  lastCursor: number;
  managedByHub: boolean;
  detached: boolean;
  pendingApprovals: BackgroundApprovalItem[];
  pendingApprovalCount: number;
}

/** 桌面端与托盘共用的后台任务及待审批聚合快照 */
export interface BackgroundTasksSnapshot {
  managedByHub: boolean;
  sessions: BackgroundSessionTaskItem[];
  pendingApprovals: BackgroundApprovalItem[];
  pendingApprovalCount: number;
  totalRunning: number;
  totalPendingApprovals: number;
  latestCursor: number;
  updatedAt: string;
}

/** 免开窗后台审批决议参数 */
export interface BackgroundApprovalResolveInput {
  approvalId: string;
  decision: "approve" | "deny";
  sessionId?: string;
  cwd?: string;
}

/** 免开窗后台审批决议结果 */
export interface BackgroundApprovalResolveResult {
  ok: boolean;
  approvalId: string;
  decision: "approve" | "deny";
  sessionId?: string;
  source?: "bridge" | "queue" | "companion";
}

export interface PreviewScriptOption {
  name: string;
  command: string;
}

export interface PreviewLogEntry {
  id: string;
  stream: "stdout" | "stderr" | "system";
  text: string;
  timestamp: number;
}

export type TopNavMode = "chat" | "code";

export type SidebarView = "sessions" | "cowork" | "scheduled" | "customize";

export type WorkspacePaneId =
  | "chat"
  | "diff"
  | "files"
  | "terminal"
  | "preview"
  | "sidechat"
  | "inspector";

export type VerbosityMode = "normal" | "verbose" | "summary";

export type ExecutionEnv = "local" | "cloud" | "ssh";

export type ToolPolicyDecision = "allow" | "ask" | "block";

export type ConnectorPolicyMap = Record<string, ToolPolicyDecision>;

export interface CompanionTeammateSummary {
  id: string;
  name: string;
  persona: string;
  workspace: string;
  model: string | null;
  budgetUsd: number | null;
  hiredBy: string | null;
  sessionId: string | null;
  createdAt: string;
  updatedAt: string;
  stats: {
    completed: number;
    failed: number;
    totalTokens: number;
    totalCostUsd: number;
  };
}

export interface CompanionTaskSummary {
  id: string;
  teammateId: string;
  teammateName?: string;
  instruction: string;
  status: "pending" | "running" | "cancelling" | "done" | "failed" | "cancelled";
  priority: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  result: string | null;
  error: string | null;
  attempts: number;
  runSource: string;
}

export interface CompanionFeedEntry {
  kind?: string;
  from?: string;
  to?: string;
  teammate?: string;
  message?: string;
  text?: string;
  at?: string;
  timestamp?: string;
  [key: string]: unknown;
}

export interface CompanionRoutineSummary {
  id: string;
  teammate: string;
  instruction: string;
  everyMs: number;
  enabled: boolean;
  lastRunAt: string | null;
  lastTaskId: string | null;
  createdAt: string;
}

export interface CompanionBudgetSummary {
  teamBudgetUsd: number | null;
  teamSpendUsd: number;
  teamRemainingUsd: number | null;
  teamExceeded: boolean;
  updatedAt: string | null;
  teammates: Array<{
    name: string;
    budgetUsd: number | null;
    spendUsd: number;
    remainingUsd: number | null;
    exceeded: boolean;
  }>;
}

export interface CompanionOverviewData {
  available: boolean;
  dir: string;
  teammates: CompanionTeammateSummary[];
  tasks: CompanionTaskSummary[];
  feed: CompanionFeedEntry[];
  routines: CompanionRoutineSummary[];
  budget: CompanionBudgetSummary;
}

export interface FileWriteResult {
  ok: boolean;
  relPath: string;
  bytes: number;
}

export interface SshHostEntry {
  alias: string;
  hostName?: string;
  user?: string;
  port?: number;
}

export interface ScheduledTaskItem {
  id: string;
  name: string;
  schedule: string;
  prompt: string;
  cwd: string;
  isolatedWorktree: boolean;
  enabled: boolean;
  source: "goal" | "routine" | "desktop";
  lastRunAt?: string;
  lastStatus?: "ok" | "error" | "running";
  lastError?: string;
  nextRunAt?: string;
  /** 单次执行预算上限（USD） */
  maxBudgetUsd?: number;
  /** 是否强制在独立 Git Worktree 中执行（fail-closed） */
  enforceIsolatedWorktree?: boolean;
  /** 累计消费金额（USD） */
  totalCostUsd?: number;
  /** 累计执行次数 */
  runCount?: number;
  /** 最近一次执行消费（USD） */
  lastCostUsd?: number;
  /** 最近一次隔离执行使用的 Worktree 分支名 */
  lastWorktreeBranch?: string;
}

export type ScheduledTaskRunStatus = "ok" | "error" | "budget_exceeded";

export interface ScheduledTaskRunRecord {
  runId: string;
  taskId: string;
  taskName: string;
  cwd: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: ScheduledTaskRunStatus;
  isolatedWorktree: boolean;
  worktreePath?: string;
  worktreeBranch?: string;
  costUsd: number;
  inputTokens?: number;
  outputTokens?: number;
  budgetUsdLimit?: number;
  changedFilesCount?: number;
  diffStat?: string;
  patchPreview?: string;
  error?: string;
}

export interface ScheduledRunHistoryResult {
  runs: ScheduledTaskRunRecord[];
  totalCostUsd: number;
  totalRuns: number;
}

export interface SessionMetaOverride {
  pinned?: boolean;
  archived?: boolean;
  customName?: string;
  env?: ExecutionEnv;
  sshHost?: string;
}

export interface SideChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  timestamp: number;
}

export interface PreviewServerState {
  cwd: string;
  status: "stopped" | "starting" | "running" | "error";
  mode?: "script" | "static" | "url";
  scriptName?: string;
  targetPath?: string;
  revision?: number;
  url?: string;
  pid?: number;
  scripts: PreviewScriptOption[];
  logs: PreviewLogEntry[];
  error?: string;
}

export type ThemePreference = "system" | "light" | "dark";
export type BrandThemeId = "obsidian" | "celadon" | "atelier";
export type AccentColorOption = "teal" | "cobalt" | "emerald" | "amber";
export type InterfaceFontOption = "sans" | "system" | "serif";
export type ResponseFontOption = "serif" | "sans" | "mono";
export type TranscriptTextSize = "small" | "medium" | "large";
export type MotionPreference = "system" | "full" | "reduced";
export type CodeThemeLight =
  | "github-light-default"
  | "vitesse-light"
  | "one-light"
  | "catppuccin-latte"
  | "min-light";
export type CodeThemeDark =
  | "github-dark-default"
  | "vitesse-dark"
  | "one-dark-pro"
  | "tokyo-night"
  | "catppuccin-mocha";
export type TranscriptWidthOption = "narrow" | "wide" | "full";
export type DefaultTranscriptView = "normal" | "thinking" | "verbose";
export type InactiveArchivePolicy = "never" | "7d" | "14d" | "30d";
export type WorktreeLocationOption = "inside-project" | "global-equaxis";
export type OutputStyleOption = "default" | "concise" | "detailed" | "technical";

export interface DesktopProfileSettings {
  displayName: string;
  avatar: string;
  workRole: string;
  globalInstructions: string;
}

export interface DesktopAppearanceSettings {
  theme: ThemePreference;
  brandTheme?: BrandThemeId;
  accentColor: AccentColorOption;
  locale: "zh" | "en";
  interfaceFont: InterfaceFontOption;
  responseFont: ResponseFontOption;
  transcriptTextSize: TranscriptTextSize;
  motion: MotionPreference;
}

export interface DesktopPrivacySettings {
  redactDiagnostics: boolean;
  localTelemetryEnabled: boolean;
  checkUpdatesOnStart: boolean;
}

export interface DesktopCodeSettings {
  lightCodeTheme: CodeThemeLight;
  darkCodeTheme: CodeThemeDark;
  codeFont: string;
  codeFontSize: number;
  transcriptWidth: TranscriptWidthOption;
  defaultTranscriptView: DefaultTranscriptView;
  allowBypassInSandbox: boolean;
  parallelWorkflows: boolean;
  notifyAttention: boolean;
  keepAwakeWhileWorking: boolean;
  keepAwakeOnBattery: boolean;
  promptSuggestions: boolean;
  summaryAndNextSteps: boolean;
  archiveInactiveSessions: InactiveArchivePolicy;
  worktreeLocation: WorktreeLocationOption;
  autoSwitchModels: boolean;
  fallbackProvider?: string;
  fallbackModel?: string;
  outputStyle: OutputStyleOption;
}

export interface DesktopCoworkSettings {
  artifactsDir: string;
  trustedFolders: string[];
  globalInstructions: string;
}

export type WindowCloseBehavior = "tray" | "quit";
export type ProxyMode = "system" | "direct" | "custom";

export interface DesktopSystemSettings {
  runOnStartup: boolean;
  quickEntryShortcut: string;
  systemTray: boolean;
  keepComputerAwake: boolean;
  closeBehavior: WindowCloseBehavior;
  /** 是否启用 Hub Daemon 常驻托管会话（默认 false） */
  hubDaemonManaged?: boolean;
  /** 退出桌面端时是否保留托管后台会话（Detach，默认 true） */
  detachOnQuit?: boolean;
  proxyMode: ProxyMode;
  proxyUrl: string;
  proxyBypassRules: string;
}

export type NotificationSoundPreset = "subtle" | "bell" | "none";
export type NotificationEventType =
  | "agentCompleted"
  | "approvalRequested"
  | "agentError"
  | "scheduleCompleted";

export interface DesktopNotificationEvents {
  agentCompleted: boolean;
  approvalRequested: boolean;
  agentError: boolean;
  scheduleCompleted: boolean;
}

export interface DesktopNotificationChannels {
  webhookUrl: string;
  ntfyUrl: string;
  telegramBotToken: string;
  telegramChatId: string;
}

export interface DesktopNotificationSettings {
  enabled: boolean;
  nativeBanner: boolean;
  soundEnabled: boolean;
  soundPreset: NotificationSoundPreset;
  onlyWhenUnfocused: boolean;
  flashTaskbar: boolean;
  events: DesktopNotificationEvents;
  channels: DesktopNotificationChannels;
}

export type WorkbenchShortcutActionId =
  | "commandPalette"
  | "toggleSidebar"
  | "newSession"
  | "cyclePermissionMode"
  | "toggleTerminal"
  | "toggleSideChat"
  | "cycleVerbosity"
  | "openSettings"
  | "openShortcutCheatsheet"
  | "toggleVoiceDictation";

export type DesktopShortcutBindings = Record<WorkbenchShortcutActionId, string>;

export type BrowserMode = "managed" | "cdp" | "disabled";

export interface DesktopBrowserSettings {
  mode: BrowserMode;
  executablePath: string;
  cdpEndpoint: string;
  headless: boolean;
  persistProfile: boolean;
  profileDir: string;
  allowLocalhost: boolean;
  allowedDomains: string[];
  blockedDomains: string[];
  useSystemProxy: boolean;
  timeoutMs: number;
  viewportWidth: number;
  viewportHeight: number;
}

export type VoiceSttProvider = "browser-speech" | "local-whisper" | "openai-compatible";

export interface DesktopVoiceSettings {
  enabled: boolean;
  provider: VoiceSttProvider;
  endpoint: string;
  model: string;
  language: string;
  localBinary: string;
  /** 仅保存环境变量名称（如 OPENAI_API_KEY），绝不存储明文密钥 */
  apiKeyEnvVar: string;
}

export interface VoiceTranscribeInput {
  audioBase64: string;
  mimeType: string;
  fileName?: string;
  language?: string;
  prompt?: string;
}

export interface VoiceTranscribeResult {
  ok: boolean;
  text: string;
  provider: VoiceSttProvider;
  model?: string;
  language?: string;
  durationMs: number;
  warnings?: string[];
  error?: string;
}

export type WorkspaceSplitDirection = "horizontal" | "vertical";

export type WorkspaceSplitLayoutNode =
  | {
      type: "leaf";
      id: string;
      pane: WorkspacePaneId;
    }
  | {
      type: "split";
      id: string;
      direction: WorkspaceSplitDirection;
      ratio: number;
      first: WorkspaceSplitLayoutNode;
      second: WorkspaceSplitLayoutNode;
    };

export interface WorkspaceLayoutPreset {
  id: string;
  name: string;
  nameZh?: string;
  description?: string;
  descriptionZh?: string;
  builtin: boolean;
  layout: WorkspaceSplitLayoutNode;
  minimizedPanes?: Exclude<WorkspacePaneId, "chat">[];
  updatedAt?: string;
}

export interface DesktopLayoutPresetsSettings {
  customPresets: WorkspaceLayoutPreset[];
  /** 按规范化项目路径绑定的默认预设 ID */
  projectBindings: Record<string, string>;
  activePresetId?: string;
}

export type HookLifecycleEventId =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse"
  | "SessionShutdown";

export type HookFailurePolicyId = "block" | "warn" | "ignore";

export type HookRuleScope = "project" | "global";

export type HookExecutionStatus = "ok" | "blocked" | "warn" | "error" | "timeout";

export interface HookRuleRecord {
  id: string;
  name: string;
  event: HookLifecycleEventId;
  enabled: boolean;
  matcher: string;
  command: string;
  args: string[];
  timeoutMs: number;
  onFailure: HookFailurePolicyId;
  description?: string;
  scope?: HookRuleScope;
}

export interface HookExecutionLogRecord {
  runId: string;
  timestamp: string;
  event: HookLifecycleEventId;
  ruleId: string;
  ruleName: string;
  matcher: string;
  onFailure: HookFailurePolicyId;
  target?: string;
  ok: boolean;
  status: HookExecutionStatus;
  exitCode: number | null;
  signal?: string | null;
  timedOut: boolean;
  blocked: boolean;
  durationMs: number;
  stdout?: string;
  stderr?: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  error?: string | null;
  reason?: string | null;
}

export interface HooksConfigData {
  version: 1;
  globalConfigPath: string;
  projectConfigPath: string;
  logPath: string;
  hooks: HookRuleRecord[];
  projectHooks: HookRuleRecord[];
  logs: HookExecutionLogRecord[];
  validationError?: string;
}

export interface DesktopSettings {
  version: 1;
  profile: DesktopProfileSettings;
  appearance: DesktopAppearanceSettings;
  privacy: DesktopPrivacySettings;
  code: DesktopCodeSettings;
  cowork: DesktopCoworkSettings;
  system: DesktopSystemSettings;
  notifications: DesktopNotificationSettings;
  shortcuts: DesktopShortcutBindings;
  browser: DesktopBrowserSettings;
  voice?: DesktopVoiceSettings;
  layoutPresets?: DesktopLayoutPresetsSettings;
}

export interface DesktopSettingsPatch {
  profile?: Partial<DesktopProfileSettings>;
  appearance?: Partial<DesktopAppearanceSettings>;
  privacy?: Partial<DesktopPrivacySettings>;
  code?: Partial<DesktopCodeSettings>;
  cowork?: Partial<DesktopCoworkSettings>;
  system?: Partial<DesktopSystemSettings>;
  notifications?: Partial<Omit<DesktopNotificationSettings, "events" | "channels">> & {
    events?: Partial<DesktopNotificationEvents>;
    channels?: Partial<DesktopNotificationChannels>;
  };
  shortcuts?: Partial<DesktopShortcutBindings>;
  browser?: Partial<DesktopBrowserSettings>;
  voice?: Partial<DesktopVoiceSettings>;
  layoutPresets?: Partial<DesktopLayoutPresetsSettings>;
}

export interface PrivacyOverviewData {
  defaultProvider: string;
  endpointHost: string;
  endpointUrl: string;
  isLocalEndpoint: boolean;
  telemetryFile: string;
  otlpEnabled: boolean;
  otlpEndpoint?: string;
  sandboxed: boolean;
  globalConfigPath: string;
  projectConfigPath: string;
}

export interface UsageModeBreakdown {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  webSearches: number;
  costUsd: number;
}

export interface UsageDailyPoint {
  date: string;
  chat: number;
  cowork: number;
  code: number;
  total: number;
}

export interface UsageSummaryData {
  days: 7 | 30 | 90;
  byMode: {
    chat: UsageModeBreakdown;
    cowork: UsageModeBreakdown;
    code: UsageModeBreakdown;
  };
  daily: UsageDailyPoint[];
  totalTokens: number;
  sourceLabel: string;
}

export interface StorageBucketItem {
  id: string;
  label: string;
  path: string;
  bytes: number;
  files: number;
  clearable: boolean;
}

export interface StorageStatsData {
  totalBytes: number;
  dataDir: string;
  buckets: StorageBucketItem[];
}

export interface McpServerEntry {
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  enabled: boolean;
  scope: "user" | "project";
}

export interface McpConfigData {
  userConfigPath: string;
  projectConfigPath?: string;
  servers: McpServerEntry[];
}

export interface SkillItem {
  name: string;
  description: string;
  triggers: string[];
  category: string;
  scope: "user" | "project";
  filePath: string;
  updatedAt: string;
  body: string;
}

export interface SkillUpsertInput {
  name: string;
  description?: string;
  triggers?: string[];
  category?: string;
  body: string;
  scope?: "user" | "project";
}

export interface ExtensionPluginItem {
  id: string;
  entry: string;
  failureMode: "fatal" | "degrade";
  enabled: boolean;
  active: boolean;
  provides: string[];
  requires: string[];
  notes?: string;
}

export interface ExtensionsListData {
  profile: "raw" | "minimal" | "standard" | "full";
  globalConfigPath: string;
  extensions: ExtensionPluginItem[];
}

export interface SettingsExportBundle {
  schemaVersion: 1;
  exportedAt: string;
  settings: DesktopSettings;
  connectorPolicies: ConnectorPolicyMap;
  sessions?: Array<{
    id: string;
    name: string;
    cwd: string;
    createdAt: string;
    updatedAt: string;
    messageCount: number;
  }>;
}

export interface SettingsImportResult {
  ok: boolean;
  settingsUpdated: boolean;
  policiesUpdated: boolean;
  importedSettings: DesktopSettings;
  importedPolicies: ConnectorPolicyMap;
  warnings: string[];
}

export type ModelApiProtocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export interface ModelEntryConfig {
  id: string;
  name: string;
  reasoning: boolean;
  input: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
}

export interface ModelProviderSummary {
  id: string;
  name: string;
  kind: "builtin" | "custom";
  configured: boolean;
  api: string;
  baseUrl: string;
  defaultBaseUrl?: string;
  headers: Record<string, string>;
  authHeader?: boolean;
  hasApiKey: boolean;
  apiKeySource: "auth.json" | "models.json" | "env" | null;
  apiKeyMask: string | null;
  envVarName?: string;
  models: ModelEntryConfig[];
  builtinModelCount: number;
}

export type ModelSlotId = "main" | "dream" | "advisor";

export interface ModelSlotSummary {
  slot: ModelSlotId;
  label: string;
  fallback: string;
  configured: boolean;
  provider: string | null;
  model: string | null;
  resolved: string | null;
  known: boolean;
  unverified: boolean;
  error: string | null;
}

export interface ModelsConfigSnapshot {
  modelsJsonPath: string;
  authJsonPath: string;
  projectSettingsPath: string;
  projectConfigPath: string;
  providers: ModelProviderSummary[];
  slots: ModelSlotSummary[];
  fallbackProvider: string;
  fallbackModel: string;
  availableModels: ModelDescriptor[];
}

export interface ModelProviderUpsertInput {
  id: string;
  name?: string;
  api?: ModelApiProtocol | string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  headers?: Record<string, string>;
  authHeader?: boolean;
  models?: ModelEntryConfig[];
}

export interface ModelConnectionTestInput {
  providerId?: string;
  api?: ModelApiProtocol | string;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

export interface ModelConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  statusCode?: number;
  endpoint: string;
  message: string;
  discoveredModels: string[];
}

export type DesktopAppAction =
  | { type: "new_session" | "open_command_palette" | "check_updates" }
  | { type: "open_settings"; tab?: string }
  | { type: "switch_route"; route: "chat" | "code" | "cowork" | "scheduled" | "customize" }
  | { type: "select_session"; sessionId: string; cwd?: string };

/**
 * 桌面端统一 API 契约（Electron Preload 与 HTTP/WS Bridge 共用）。
 * RPC 方法签名由 `DesktopRpcApi` 从单源注册表自动派生，
 * 此处仅声明运行环境信息、流式事件监听与 Electron 本地扩展能力。
 */
export interface EquaxisDesktopApi extends DesktopRpcApi {
  readonly isElectron: boolean;
  readonly platform: string;

  onPtyData(listener: (event: PtyDataEvent) => void): () => void;
  onPtyExit(listener: (event: PtyExitEvent) => void): () => void;
  onAgentEvent(listener: (event: AgentStreamEvent) => void): () => void;
  onPreviewEvent(listener: (state: PreviewServerState) => void): () => void;
  onAppAction?(listener: (action: DesktopAppAction) => void): () => void;

  windowAction?(action: "minimize" | "maximize" | "close"): Promise<void>;
  openExternal?(url: string): Promise<void>;
  openPath?(targetPath: string): Promise<void>;
  getPathForFile?(file: File): string | null;
  systemFlashAttention?(): Promise<void>;
}

export type RuntimeProfileId = "raw" | "minimal" | "standard" | "full";
export type ReliabilityMode = "enforce" | "audit" | "off";
export type WorktreeLocationMode = "project-local" | "global-root";

export interface RegisteredProjectItem {
  id: string;
  name: string;
  path: string;
  pinned: boolean;
  lastOpenedAt: number;
  addedAt: number;
  exists: boolean;
  hasEquaxisConfig: boolean;
  hasPiSettings: boolean;
  sessionCount: number;
}

export interface ProjectEnvEntry {
  key: string;
  value: string;
}

export interface ProjectConfigData {
  projectPath: string;
  exists: boolean;
  equaxisConfigPath: string;
  piSettingsPath: string;
  hasEquaxisConfig: boolean;
  hasPiSettings: boolean;
  instructions: string;
  defaultProvider: string;
  defaultModel: string;
  effectiveDefaultProvider?: string;
  effectiveDefaultModel?: string;
  effectiveDefaultSource?: "project" | "global" | "none";
  defaultPermissionMode: PermissionMode | "";
  runtimeProfile: RuntimeProfileId;
  reliabilityMode: ReliabilityMode;
  worktreeEnabled: boolean;
  worktreeLocation: WorktreeLocationMode;
  env: ProjectEnvEntry[];
  availableModels: ModelDescriptor[];
  validationError?: string;
}

export interface ProjectConfigPatch {
  instructions?: string;
  defaultProvider?: string;
  defaultModel?: string;
  defaultPermissionMode?: PermissionMode | "";
  runtimeProfile?: RuntimeProfileId;
  reliabilityMode?: ReliabilityMode;
  worktreeEnabled?: boolean;
  worktreeLocation?: WorktreeLocationMode;
  env?: ProjectEnvEntry[];
}

export interface GlobalSessionEntry extends DesktopSessionInfo {
  isUnassigned: boolean;
  isScratchSession: boolean;
  cwdExists: boolean;
  registeredProjectId?: string;
  registeredProjectName?: string;
  registeredProjectPath?: string;
  archived?: boolean;
  pinned?: boolean;
  customName?: string;
  fileSizeBytes: number;
}

export interface SessionExportResult {
  format: "json" | "markdown";
  fileName: string;
  content: string;
  savedPath?: string;
}

export interface NotificationDispatchInput {
  event: NotificationEventType;
  title: string;
  body: string;
  sessionId?: string;
  force?: boolean;
}

export interface NotificationDispatchResult {
  delivered: boolean;
  skippedReason?: string;
  channels: {
    native: boolean;
    flash: boolean;
    webhook: boolean | null;
    ntfy: boolean | null;
    telegram: boolean | null;
  };
  errors: string[];
}

export interface UpdateCheckResult {
  ok: boolean;
  currentVersion: string;
  latestVersion?: string;
  hasUpdate: boolean;
  releaseUrl?: string;
  publishedAt?: string;
  releaseNotes?: string;
  checkedAt: string;
  error?: string;
  channel?: "stable" | "beta";
  artifactUrl?: string;
  artifactName?: string;
  blockmapAvailable?: boolean;
  expectedSha512Base64?: string;
  expectedSha256Hex?: string;
  releaseDate?: string;
}

export interface UpdateDownloadResult {
  ok: boolean;
  version: string;
  channel: "stable" | "beta";
  filePath: string;
  byteLength: number;
  sha256Hex: string;
  sha512Base64: string;
  differentialUsed: boolean;
  reusedBytes: number;
  downloadedBytes: number;
  error?: string;
}

export interface DetectedBrowserEntry {
  id: string;
  name: string;
  channel: string;
  executablePath: string;
}

export interface BrowserTabInfo {
  id: string;
  title: string;
  url: string;
  type: string;
  webSocketDebuggerUrl?: string;
}

export interface BrowserRuntimeStatus {
  running: boolean;
  mode: BrowserMode;
  ownedProcess: boolean;
  browserVersion?: string;
  cdpEndpoint?: string;
  executablePath?: string;
  profileDir: string;
  activeUrl: string;
  activeTitle: string;
  tabs: BrowserTabInfo[];
  consoleCount: number;
  networkCount: number;
  lastError?: string;
}

export interface BrowserConnectionTestResult {
  ok: boolean;
  mode: BrowserMode;
  cdpEndpoint?: string;
  executablePath?: string;
  browserVersion?: string;
  tabs: BrowserTabInfo[];
  latencyMs?: number;
  detectedBrowsers: DetectedBrowserEntry[];
  error?: string;
}

export type { BrowserNavigateResult, BrowserScreenshotResult } from "./browser-protocol.js";
