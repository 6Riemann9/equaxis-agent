/**
 * Shared typed protocol between Renderer (React), Electron Main / Bridge Server,
 * and Rust Native Engine (equaxis-native).
 *
 * Single source of truth across all desktop layers.
 */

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

export interface ModelDescriptor {
  provider: string;
  id: string;
  name: string;
  contextWindow?: number;
  reasoning?: boolean;
}

export interface SlashCommandItem {
  name: string;
  description: string;
  source: "builtin" | "extension" | "prompt" | "skill";
}

export type AgentStreamEvent =
  | { sessionId: string; type: "status"; isRunning: boolean }
  | { sessionId: string; type: "message_start"; messageId: string; modelLabel?: string }
  | { sessionId: string; type: "text_delta"; messageId: string; delta: string }
  | { sessionId: string; type: "thinking_delta"; messageId: string; delta: string }
  | { sessionId: string; type: "tool_start"; messageId: string; tool: ToolExecutionCard }
  | { sessionId: string; type: "tool_update"; messageId: string; toolId: string; output: string }
  | { sessionId: string; type: "tool_end"; messageId: string; toolId: string; status: "done" | "error"; output?: string; durationMs?: number }
  | { sessionId: string; type: "message_end"; messageId: string; planPending?: boolean; expectingTools?: boolean }
  | { sessionId: string; type: "error"; message: string }
  | { sessionId: string; type: "agent_end" }
  | { sessionId: string; type: "system_notice"; level: "info" | "warn" | "error"; message: string }
  | { sessionId: string; type: "approval_requested"; approval: ApprovalItem }
  | { sessionId: string; type: "approval_resolved"; id: string; decision: "approve" | "deny" };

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
  | "openSettings";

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

export interface EquaxisDesktopApi {
  readonly isElectron: boolean;
  readonly platform: string;

  getBootstrap(): Promise<BootstrapPayload>;
  pickDirectory(): Promise<string | null>;
  switchWorkspace?(params: { cwd: string }): Promise<{ ok: boolean; cwd: string }>;

  fsTree(params: { root: string; relPath?: string; depth?: number }): Promise<FileTreeNode[]>;
  fsSearch(params: { root: string; query: string; limit?: number }): Promise<FileSearchResult>;
  fsRead(params: { root: string; relPath: string; maxBytes?: number }): Promise<FileReadResult>;
  fsWrite(params: { root: string; relPath: string; content: string }): Promise<FileWriteResult>;

  gitStatus(params: { cwd: string }): Promise<GitStatusResult>;
  gitDiff(params: { cwd: string; filePath?: string; staged?: boolean }): Promise<GitDiffResult>;
  gitWorktrees(params: { cwd: string }): Promise<GitWorktreeInfo[]>;
  gitWorktreeCreate(params: {
    cwd: string;
    branch: string;
    dirName?: string;
    includeSync?: boolean;
  }): Promise<GitWorktreeCreateResult>;
  gitWorktreeRemove(params: {
    cwd: string;
    worktreePath: string;
    force?: boolean;
  }): Promise<{ ok: boolean }>;
  gitDiscard(params: { cwd: string; filePath: string }): Promise<{ ok: boolean }>;
  gitDiscardHunk(params: {
    cwd: string;
    filePath: string;
    hunkIndex: number;
    oldStart?: number;
    newStart?: number;
    staged?: boolean;
  }): Promise<{ ok: boolean }>;

  ptySpawn(params: { cwd: string; cols: number; rows: number; shell?: string }): Promise<PtySpawnResult>;
  ptyWrite(params: { id: string; dataBase64: string }): Promise<void>;
  ptyResize(params: { id: string; cols: number; rows: number }): Promise<void>;
  ptyKill(params: { id: string }): Promise<void>;
  onPtyData(listener: (event: PtyDataEvent) => void): () => void;
  onPtyExit(listener: (event: PtyExitEvent) => void): () => void;

  setPermissionMode(params: {
    sessionId: string;
    cwd: string;
    mode: PermissionMode;
  }): Promise<PermissionCheckResult>;

  sessionsList(params?: { cwd?: string }): Promise<DesktopSessionInfo[]>;
  sessionsRead(params: { sessionPath: string; permissionMode?: PermissionMode }): Promise<SessionDetailPayload>;
  sessionsCreate(params: {
    cwd: string;
    isolatedWorktree?: boolean;
    branchName?: string;
    permissionMode?: PermissionMode;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
  }): Promise<SessionDetailPayload>;

  agentSend(params: {
    sessionId: string;
    cwd: string;
    sessionFile?: string;
    message: string;
    permissionMode: PermissionMode;
    reviewComments?: InlineReviewComment[];
    images?: PromptImageAttachment[];
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
  }): Promise<{ accepted: boolean; disposition?: string }>;
  agentAbort(params: { sessionId: string }): Promise<void>;
  agentCompact(params: { sessionId: string; customInstructions?: string }): Promise<void>;
  agentSetModel(params: { sessionId: string; provider: string; modelId: string }): Promise<void>;
  agentSetThinkingLevel(params: { sessionId: string; level: string }): Promise<void>;
  modelsList(): Promise<ModelDescriptor[]>;
  commandsList(params: { cwd: string }): Promise<SlashCommandItem[]>;
  onAgentEvent(listener: (event: AgentStreamEvent) => void): () => void;

  harnessSnapshot(params: { cwd: string }): Promise<HarnessSnapshotData>;
  memoryStats(params: { cwd: string }): Promise<MemoryStatsData>;
  memorySearch(params: { cwd: string; query: string; limit?: number }): Promise<MemorySearchItem[]>;
  memoryGraph(params: { cwd: string; limit?: number }): Promise<MemoryGraphData>;
  memoryEntity(params: { cwd: string; entity: string }): Promise<MemoryEntityDetail>;
  approvalsList(params: { cwd: string }): Promise<ApprovalItem[]>;
  approvalsResolve(params: { cwd: string; id: string; decision: "approve" | "deny" }): Promise<{ ok: boolean }>;

  previewState(params: { cwd: string }): Promise<PreviewServerState>;
  previewStart(params: { cwd: string; scriptName?: string }): Promise<PreviewServerState>;
  previewStop(params: { cwd: string }): Promise<PreviewServerState>;
  previewOpenTarget(params: { cwd: string; target: string }): Promise<PreviewServerState>;
  onPreviewEvent(listener: (state: PreviewServerState) => void): () => void;

  sessionMetaList(): Promise<Record<string, SessionMetaOverride>>;
  sessionMetaUpdate(params: {
    sessionId: string;
    patch: SessionMetaOverride;
  }): Promise<Record<string, SessionMetaOverride>>;
  sshHostsList(): Promise<SshHostEntry[]>;
  scheduledList(params: { cwd: string }): Promise<ScheduledTaskItem[]>;
  scheduledUpsert(params: {
    cwd: string;
    task: Omit<ScheduledTaskItem, "source">;
  }): Promise<ScheduledTaskItem[]>;
  scheduledDelete(params: { cwd: string; id: string }): Promise<ScheduledTaskItem[]>;
  schedulesRunNow(params: {
    cwd: string;
    id: string;
  }): Promise<{ ok: boolean; task: ScheduledTaskItem; tasks: ScheduledTaskItem[] }>;
  companionOverview(params: { cwd: string }): Promise<CompanionOverviewData>;
  companionSubmitTask(params: {
    cwd: string;
    teammate: string;
    instruction: string;
    priority?: number;
  }): Promise<{ ok: boolean; task: CompanionTaskSummary; overview: CompanionOverviewData }>;
  connectorPoliciesGet(): Promise<ConnectorPolicyMap>;
  connectorPoliciesSet(params: { policies: ConnectorPolicyMap }): Promise<ConnectorPolicyMap>;
  sideChatAsk(params: {
    cwd: string;
    question: string;
    mainContextSummary: string;
  }): Promise<{ reply: string; degraded?: boolean; reason?: string }>;

  settingsGet(): Promise<DesktopSettings>;
  settingsUpdate(params: { patch: DesktopSettingsPatch }): Promise<DesktopSettings>;
  privacyOverview(params: { cwd: string }): Promise<PrivacyOverviewData>;
  usageSummary(params: { cwd: string; days?: 7 | 30 | 90 }): Promise<UsageSummaryData>;
  storageStats(params: { cwd: string }): Promise<StorageStatsData>;
  storageClearCache(params: { cwd: string; target: "logs" | "cache" }): Promise<StorageStatsData>;
  mcpServersGet(params: { cwd: string }): Promise<McpConfigData>;
  mcpServersSave(params: { cwd: string; servers: McpServerEntry[]; rawJson?: string }): Promise<McpConfigData>;
  skillsList(params: { cwd: string }): Promise<SkillItem[]>;
  skillsUpsert(params: { cwd: string; skill: SkillUpsertInput }): Promise<SkillItem[]>;
  skillsDelete(params: { cwd: string; filePath: string }): Promise<SkillItem[]>;
  extensionsList(params: { cwd: string }): Promise<ExtensionsListData>;
  extensionsUpdate(params: {
    cwd: string;
    profile?: "raw" | "minimal" | "standard" | "full";
    extensionId?: string;
    enabled?: boolean;
  }): Promise<ExtensionsListData>;
  settingsExport(params: { cwd: string; includeSessions?: boolean }): Promise<SettingsExportBundle>;
  settingsImport(params: { cwd: string; bundle: unknown }): Promise<SettingsImportResult>;

  modelsConfigGet(params: { cwd: string }): Promise<ModelsConfigSnapshot>;
  modelsProviderUpsert(params: {
    cwd: string;
    provider: ModelProviderUpsertInput;
  }): Promise<ModelsConfigSnapshot>;
  modelsProviderDelete(params: {
    cwd: string;
    providerId: string;
  }): Promise<ModelsConfigSnapshot>;
  modelsSlotUpdate(params: {
    cwd: string;
    slotId: ModelSlotId;
    provider?: string;
    model?: string;
    clear?: boolean;
  }): Promise<ModelsConfigSnapshot>;
  modelsProviderTest(params: ModelConnectionTestInput): Promise<ModelConnectionTestResult>;

  projectsList(): Promise<RegisteredProjectItem[]>;
  projectsAdd(params?: {
    path?: string;
    name?: string;
  }): Promise<{
    project: RegisteredProjectItem | null;
    projects: RegisteredProjectItem[];
    canceled?: boolean;
  }>;
  projectsUpdate(params: {
    projectPath: string;
    name?: string;
    pinned?: boolean;
  }): Promise<RegisteredProjectItem[]>;
  projectsRemove(params: { projectPath: string }): Promise<RegisteredProjectItem[]>;
  projectConfigGet(params: { projectPath: string }): Promise<ProjectConfigData>;
  projectConfigUpdate(params: {
    projectPath: string;
    patch: ProjectConfigPatch;
  }): Promise<ProjectConfigData>;

  sessionsListAll(params?: {
    query?: string;
    filter?: "all" | "unassigned" | "archived";
  }): Promise<GlobalSessionEntry[]>;
  sessionsDelete(params: { sessionIds: string[] }): Promise<{
    ok: boolean;
    deletedIds: string[];
    errors: Array<{ sessionId: string; error: string }>;
  }>;
  sessionsReassign(params: {
    sessionId: string;
    targetCwd: string;
  }): Promise<{ ok: boolean; session: GlobalSessionEntry }>;
  sessionsExport(params: {
    sessionId: string;
    format: "json" | "markdown";
    saveToDisk?: boolean;
  }): Promise<SessionExportResult>;
  sessionsCreateUnassigned(params?: {
    permissionMode?: PermissionMode;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
  }): Promise<SessionDetailPayload>;

  notificationsDispatch(params: NotificationDispatchInput): Promise<NotificationDispatchResult>;
  notificationsTest(params?: {
    channel?: "all" | "native" | "webhook" | "ntfy" | "telegram";
  }): Promise<NotificationDispatchResult>;
  systemCheckUpdates(): Promise<UpdateCheckResult>;

  browserStatus(): Promise<BrowserRuntimeStatus>;
  browserDetect(): Promise<DetectedBrowserEntry[]>;
  browserTestConnection(params?: {
    override?: Partial<DesktopBrowserSettings>;
  }): Promise<BrowserConnectionTestResult>;
  browserLaunch(): Promise<BrowserRuntimeStatus>;
  browserStop(): Promise<BrowserRuntimeStatus>;
  browserNavigate(params: { url: string }): Promise<BrowserNavigateResult>;
  browserScreenshot(params?: { fullPage?: boolean }): Promise<BrowserScreenshotResult>;
  browserClearProfile(): Promise<{ cleared: boolean; profileDir: string }>;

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

export interface BrowserNavigateResult {
  ok: boolean;
  url: string;
  title: string;
}

export interface BrowserScreenshotResult {
  ok: boolean;
  mimeType: "image/png";
  dataBase64: string;
  dataUrl: string;
  url: string;
  title: string;
  capturedAt: string;
  savedPath?: string;
}
