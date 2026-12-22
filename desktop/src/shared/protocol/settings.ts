/**
 * 桌面端偏好设置、外观布局预设、快捷键、语音、定时任务、通知与统计导出协议类型。
 */

import type { ConnectorPolicyMap, PermissionMode } from "./governance.js";
import type { NetworkProfile } from "../network-profile.js";
import type { MascotSettings } from "../mascot.js";
import type { BrowserMode } from "./updates-browser.js";

export type { NetworkProfile };
export type {
  SshWorkspaceBootstrapProbe,
  SshWorkspaceChannel,
  SshWorkspaceConnectParams,
  SshWorkspaceListFilesParams,
  SshWorkspaceListFilesResult,
  SshWorkspacePtyMeta,
  SshWorkspaceRemoteFileEntry,
  SshWorkspaceState,
  SshWorkspaceStatus,
  SshWorkspaceTransitionRecord,
  SshWorkspaceTunnelStatus
} from "./ssh-workspace.js";

/** Cowork 协同工作台总开关：当前暂行停用，保留底层兼容以便后续按需重新开启。 */
export const COWORK_ENABLED = false;

export type TopNavMode = "chat" | "code";

export type SidebarView = "sessions" | "cowork" | "scheduled" | "observability" | "customize";

export type BuiltinWorkspacePaneId =
  | "chat"
  | "diff"
  | "files"
  | "terminal"
  | "preview"
  | "sidechat"
  | "inspector"
  | "swarm";

export type SessionWorkspacePaneId = `session:${string}`;

export type WorkspacePaneId = BuiltinWorkspacePaneId | SessionWorkspacePaneId;

export type VerbosityMode = "normal" | "verbose" | "summary";

export interface SshHostEntry {
  alias: string;
  hostName?: string;
  user?: string;
  port?: number;
}

export interface ScheduledTaskItem {
  maxTotalBudgetUsd?: number;
  goalId?: string;
  createdBy?: "user" | "agent";
  pauseReason?: "manual" | "goal_completed" | "budget_exhausted" | "quota_exhausted" | "gate_open";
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
  /** 是否持久化复用隔离 Git Worktree（为 true 时结束后不自动清理） */
  persistentWorktree?: boolean;
  /** 隔离 Worktree 分支策略 */
  worktreeBranchStrategy?: "ephemeral" | "persistent";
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

export type ThemePreference = "system" | "light" | "dark";
export type BrandThemeId = "obsidian" | "celadon" | "atelier";
export type AccentColorOption = "teal" | "cobalt" | "emerald" | "amber";
export type InterfaceFontOption = import("../fonts.js").DesktopFontChoice;
export type ResponseFontOption = InterfaceFontOption;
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
export type MidTurnSendMode = "queue" | "steer";
export type InactiveArchivePolicy = "never" | "7d" | "14d" | "30d";
export type WorktreeLocationOption = "inside-project" | "global-equaxis";
export type OutputStyleOption = "default" | "concise" | "detailed" | "technical";
export type ExternalIdeId =
  | "vscode"
  | "vscode-insiders"
  | "cursor"
  | "windsurf"
  | "antigravity"
  | "zed"
  | "trae"
  | "webstorm"
  | "terminal"
  | "git-bash"
  | "wsl"
  | "custom";
export type ExternalIdePreference = "auto" | ExternalIdeId;

export interface DetectedExternalIde {
  id: ExternalIdeId;
  label: string;
  command: string;
  available: boolean;
  supportsLineJump: boolean;
}

export interface SystemListExternalIdesParams {
  forceRefresh?: boolean;
}

export interface SystemListExternalIdesResult {
  ides: DetectedExternalIde[];
  preferredIde: ExternalIdePreference;
  customIdeCommand: string;
  platform: string;
}

export interface SystemOpenInIdeParams {
  path: string;
  line?: number;
  column?: number;
  ideId?: ExternalIdeId;
}

export interface SystemOpenInIdeResult {
  ok: boolean;
  ideId: ExternalIdeId;
  ideLabel: string;
  command: string;
  targetPath: string;
  line?: number;
  column?: number;
}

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
  midTurnSendMode: MidTurnSendMode;
  recoverTextQueueOnReload?: boolean;
  defaultPermissionMode: PermissionMode;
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
  preferredExternalIde?: ExternalIdePreference;
  customExternalIdeCommand?: string;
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
  /** 网络运行配置（online | low-bandwidth | offline，默认 online） */
  networkProfile?: NetworkProfile;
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

export interface DesktopTtsSettings {
  enabled: boolean;
  autoRead: boolean;
  endpoint: string;
  voice: string;
  useIcl: boolean;
  temperature: number;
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

export interface DesktopSettings {
  version: 1;
  mascot?: MascotSettings;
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
  tts?: DesktopTtsSettings;
  layoutPresets?: DesktopLayoutPresetsSettings;
}

export interface DesktopSettingsPatch {
  mascot?: Partial<MascotSettings>;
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
  tts?: Partial<DesktopTtsSettings>;
  layoutPresets?: Partial<DesktopLayoutPresetsSettings>;
}

export interface PrivacyOverviewData {
  /** Windows project root handle permissions only, not a test write. */
  sandboxWriteConditions?: "ready" | "limited" | "unknown";
  defaultProvider: string;
  endpointHost: string;
  endpointUrl: string;
  isLocalEndpoint: boolean;
  isLocalRelay?: boolean;
  endpointConflict?: boolean;
  modelId?: string;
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

export interface UsageModelBreakdown extends Omit<UsageModeBreakdown, "webSearches"> {
  provider: string | null;
  model: string | null;
}

export interface UsageSummaryData {
  days: 7 | 30 | 90;
  byMode: {
    chat: UsageModeBreakdown;
    cowork: UsageModeBreakdown;
    code: UsageModeBreakdown;
  };
  daily: UsageDailyPoint[];
  byModel: UsageModelBreakdown[];
  totalTokens: number;
  sourceLabel: string;
  partial?: boolean;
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
  slimPresetManaged?: boolean;
  disabledBySlim?: boolean;
  provides: string[];
  requires: string[];
  notes?: string;
}

export interface ExtensionsListData {
  profile: "raw" | "minimal" | "full";
  globalConfigPath: string;
  slim?: boolean;
  slimConfigured?: boolean;
  slimSource?: "default" | "config" | "env";
  slimExtensionIds?: string[];
  extensions: ExtensionPluginItem[];
}

export interface ExtensionsUpdateParams {
  cwd: string;
  profile?: "raw" | "minimal" | "full";
  extensionId?: string;
  enabled?: boolean;
  slim?: boolean;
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

export type QuickEntryStatus = "active" | "disabled" | "invalid" | "unavailable" | "unsupported";

export interface QuickEntryReport {
  state: QuickEntryStatus;
  otherEquaxisPid?: number;
  alternative?: string;
}

export type DesktopAppAction =
  | { type: "quick_entry" }
  | { type: "new_session" | "open_command_palette" | "check_updates" | "export_diagnostics" }
  | { type: "open_settings"; tab?: string }
  | { type: "switch_route"; route: "chat" | "code" | "cowork" | "scheduled" | "observability" | "customize" }
  | { type: "select_session"; sessionId: string; cwd?: string }
  | { type: "open-session"; sessionId: string; projectRoot?: string; compact?: boolean }
  | { type: "open-project"; projectRoot: string }
  | { type: "teleport-session"; sessionId: string; code?: string };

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
