import type { StateCreator } from "zustand";
import type {
  AgentStreamEvent,
  ApprovalDecision,
  ApprovalItem,
  BackgroundApprovalResolveResult,
  BackgroundTasksSnapshot,
  BootstrapPayload,
  BrandThemeId,
  BuiltinWorkspacePaneId,
  ChatMessage,
  ChatMessageAttachment,
  CompanionOverviewData,
  CompanionTaskSummary,
  DesktopLayoutPresetsSettings,
  DesktopSessionInfo,
  DesktopSettings,
  DesktopSettingsPatch,
  EquaxisTaskItem,
  EquaxisTaskStatus,
  ExecutionEnv,
  FileReadResult,
  FileTreeNode,
  GitDiffResult,
  GitStatusResult,
  GitWorktreeInfo,
  HarnessSnapshotData,
  InlineReviewComment,
  MemoryGraphData,
  MemorySearchItem,
  MemoryStatsData,
  ModelDescriptor,
  ObservabilitySection,
  PaAuthorizedDevice,
  PaDesktopConfigUpdateInput,
  PaEventPayload,
  PaNodeApprovalSnapshot,
  PaPairingTicket,
  PaPendingPairRequest,
  PaRemoteChatMessage,
  PaRemoteControlInput,
  PaRemoteDiffOverview,
  PaRemoteModelDescriptor,
  PaRemoteResolveApprovalInput,
  PaRemoteSessionSummary,
  PaStateSnapshot,
  PermissionMode,
  PreviewServerState,
  PromptImageAttachment,
  RegisteredProjectItem,
  ScheduledTaskItem,
  SessionApprovalRuleItem,
  SessionMetaOverride,
  SessionTaskGraph,
  SideChatMessage,
  SidebarView,
  SlashCommandItem,
  SshHostEntry,
  SwarmBoardMessage,
  SwarmOverviewSnapshot,
  SwarmWorktreeDiffResult,
  SwarmWorktreeMergeResult,
  TaskItemUpdatePatch,
  ThemePreference,
  TopNavMode,
  UpdateCheckResult,
  VerbosityMode,
  WorkspaceLayoutPreset,
  WorkspacePaneId
} from "@shared/protocol";
import type { ComposerAttachment } from "../../lib/composer-attachments";
import type { Locale } from "../../lib/i18n";
import type { SplitCompareSide } from "../../lib/session-screen-drop";
import type { McpAppResourceInput } from "../../lib/mcp-apps";
import type { QueuedPromptItem, QueueHold } from "../../lib/prompt-queue";
import type { PaneDropZone, SplitDirection, SplitLayoutNode } from "../../lib/split-layout";
import type { SessionGroupBy } from "../../lib/sidebar-projects";
import type { SessionMessageWindowMeta } from "../session-retention";

export type ThemeMode = "dark" | "light";
export type SessionFilter = "active" | "archived";
export type TaskCenterSection = "sessions" | "personal" | "scheduled" | "templates";
export type { SessionGroupBy };

export interface NavHistoryEntry {
  topMode: TopNavMode;
  sidebarView: SidebarView;
}

export interface TerminalTabItem {
  id: string;
  ptyId: string | null;
  title: string;
  cwd: string;
  status: "connecting" | "ready" | "exited";
  exitCode?: number | null;
  recentOutput: string;
  /** 终端标签页历史输出的累计字符游标（单调递增，清屏归零；不随 recentOutput 滑动截断停止增长） */
  outputCursor?: number;
  restartEpoch?: number;
}

export type SecondaryPaneId = Exclude<BuiltinWorkspacePaneId, "chat">;

/** 跨 Slice 共享的异步请求世代计数器，用于丢弃过期并发响应 */
export const storeEpochs = {
  workspace: 0,
  workspaceRefresh: 0,
  gitRefresh: 0,
  fileTreeRefresh: 0,
  fileOpen: 0,
  governanceRefresh: 0,
  sessionSelect: 0,
  sessionsRefresh: 0,
  sessionsRefreshApplied: 0
};

/** 生成渲染层本地消息/页签/批注 ID */
export function makeLocalId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 规范化客户端路径字符串：去除首尾空白、反斜杠转 `/`、非根路径移除末尾 `/`、
 * Windows 盘符或 UNC 路径统一小写，用于跨平台精准比对两个工作区或会话 cwd 是否一致。
 */
export function normalizeClientPath(p: string): string {
  const trimmed = typeof p === "string" ? p.trim() : "";
  if (!trimmed) return "";
  const hadBackslash = trimmed.includes("\\");
  let normalized = trimmed.replace(/\\/g, "/");
  normalized = normalized.startsWith("//")
    ? `//${normalized.slice(2).replace(/\/+/g, "/")}`
    : normalized.replace(/\/+/g, "/");
  if (normalized.length > 1 && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, "");
  }
  if (/^[a-zA-Z]:(?:$|\/)/.test(normalized) || hadBackslash || normalized.startsWith("//")) {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

/**
 * 判断目标路径是否与基准工作区路径相同，或位于其子目录下（例如 Worktree 目录）。
 */
export function isSameOrSubClientPath(basePath: string, targetPath: string): boolean {
  const base = normalizeClientPath(basePath);
  const target = normalizeClientPath(targetPath);
  if (!base || !target) return false;
  if (target === base) return true;
  const prefix = base.endsWith("/") ? base : `${base}/`;
  return target.startsWith(prefix);
}

/** 布局、外观主题、导航历史与弹窗 UI 状态 Slice */
export interface LayoutSlice {
  // Shell & navigation
  topMode: TopNavMode;
  sidebarView: SidebarView;
  taskCenterSection: TaskCenterSection;
  observabilitySection: ObservabilitySection;
  lastActiveSessionByMode: Record<TopNavMode, string | null>;
  navHistory: NavHistoryEntry[];
  navHistoryIndex: number;
  sidebarOpen: boolean;
  sidebarWidth: number;
  projectModalOpen: boolean;
  setProjectModalOpen: (open: boolean) => void;
  quickEntryPending: boolean;
  requestQuickEntry: () => void;
  insertCommandInChat: (name: string) => void;
  settingsOpen: boolean;
  settingsActiveTab: string;
  settingsSelectedProject: string | null;
  commandPaletteOpen: boolean;
  shortcutCheatsheetOpen: boolean;
  sessionFilter: SessionFilter;
  sessionGroupBy: SessionGroupBy;

  // Preferences visuals
  theme: ThemeMode;
  brandTheme: BrandThemeId;
  themePreference: ThemePreference;
  locale: Locale;
  verbosity: VerbosityMode;

  // Modular workspace panes (binary split tree)
  paneLayout: SplitLayoutNode;
  openPanes: WorkspacePaneId[];
  minimizedPanes: SecondaryPaneId[];
  maximizedPane: WorkspacePaneId | null;
  chatPaneLayout: SplitLayoutNode;
  chatMaximizedPane: WorkspacePaneId | null;
  splitCompareRatio: number;
  splitCompareSide: SplitCompareSide;
  customLayoutPresets: WorkspaceLayoutPreset[];
  projectLayoutBindings: Record<string, string>;
  activeLayoutPresetId: string | null;

  // Actions
  setTopMode: (mode: TopNavMode) => void;
  setSidebarView: (view: SidebarView, section?: TaskCenterSection) => void;
  setObservabilitySection: (section: ObservabilitySection) => void;
  navigateBack: () => void;
  navigateForward: () => void;
  setSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setSettingsOpen: (open: boolean) => void;
  setSettingsActiveTab: (tab: string) => void;
  setSettingsSelectedProject: (projectPath: string | null) => void;
  openSettingsAt: (tab?: string) => void;
  openProjectSettings: (projectPath: string) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setShortcutCheatsheetOpen: (open: boolean) => void;
  setSessionFilter: (filter: SessionFilter) => void;
  setSessionGroupBy: (groupBy: SessionGroupBy) => void;

  setTheme: (theme: ThemeMode) => void;
  setBrandTheme: (brandTheme: BrandThemeId) => void;
  toggleTheme: () => void;
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  setVerbosity: (mode: VerbosityMode) => void;
  cycleVerbosity: () => void;

  togglePane: (pane: WorkspacePaneId) => void;
  openPane: (
    pane: WorkspacePaneId,
    opts?: {
      direction?: SplitDirection;
      position?: "first" | "second";
      ratio?: number;
      targetPane?: WorkspacePaneId;
    }
  ) => void;
  closePane: (pane: WorkspacePaneId) => void;
  minimizePane: (pane: SecondaryPaneId) => void;
  restoreMinimizedPane: (pane: SecondaryPaneId) => void;
  movePane: (
    sourcePane: WorkspacePaneId,
    targetPane: WorkspacePaneId | null,
    zone: PaneDropZone
  ) => void;
  setSplitRatio: (splitId: string, ratio: number, persist?: boolean) => void;
  commitPaneLayout: () => void;
  togglePaneSplitDirection: (pane: WorkspacePaneId) => void;
  resetPaneLayout: () => void;
  setSplitCompareRatio: (ratio: number) => void;
  setSplitCompareSide: (side: SplitCompareSide) => void;
  setMaximizedPane: (pane: WorkspacePaneId | null) => void;

  moveChatPane: (
    sourcePane: WorkspacePaneId,
    targetPane: WorkspacePaneId | null,
    zone: PaneDropZone
  ) => void;
  closeChatPane: (pane: WorkspacePaneId) => void;
  setChatSplitRatio: (splitId: string, ratio: number) => void;
  toggleChatPaneSplitDirection: (pane: WorkspacePaneId) => void;
  setChatMaximizedPane: (pane: WorkspacePaneId | null) => void;

  syncLayoutPresetsFromSettings: (settingsPresets?: DesktopLayoutPresetsSettings) => void;
  applyLayoutPreset: (presetId: string, opts?: { skipPersist?: boolean }) => boolean;
  saveLayoutPreset: (name: string, presetId?: string) => WorkspaceLayoutPreset | null;
  renameLayoutPreset: (presetId: string, name: string) => boolean;
  deleteLayoutPreset: (presetId: string) => void;
  bindProjectLayoutPreset: (projectPath: string, presetId: string | null) => void;
  applyProjectBoundLayoutPreset: (projectPath: string) => boolean;
  resetWorkspaceLayoutPresets: (opts?: {
    projectPath?: string;
    clearCustomPresets?: boolean;
  }) => void;
}

/** 工作区文件树、编辑器、Git、Worktree、终端与 Preview 状态 Slice */
export interface WorkspaceSlice {
  cwd: string;
  recentWorkspaces: string[];
  gitStatus: GitStatusResult | null;
  gitDiff: GitDiffResult | null;
  worktrees: GitWorktreeInfo[];
  fileTree: FileTreeNode[];
  treeLoading: boolean;
  previewFile: FileReadResult | null;
  previewFileLoading: boolean;

  activeEditorPath: string | null;
  activeEditorAbsPath: string | null;
  activeEditorTargetLine: number | null;
  activeEditorJumpEpoch: number;
  editorDrafts: Record<string, string>;
  editorDirty: Record<string, boolean>;
  editorBaseHashes: Record<string, string>;
  editorConflicts: Record<string, boolean>;
  editorSaving: boolean;
  editorLoadError: string | null;
  editorLoadErrorKind: "not_found" | "unauthorized" | "generic" | null;

  previewState: PreviewServerState | null;
  /** 从会话流展开到 Preview 窗格的 MCP App（ui://）沙箱资源 */
  activePreviewMcpApp: McpAppResourceInput | null;

  terminalTabs: TerminalTabItem[];
  activeTerminalTabId: string | null;
  pendingTerminalCommand: string | null;

  switchWorkspace: (nextCwd: string) => Promise<void>;
  pickWorkspaceDirectory: () => Promise<void>;
  refreshWorkspace: (
    targetCwd?: string,
    options?: { restoreSavedSession?: boolean; preferredSessionId?: string | null; keepDraft?: boolean }
  ) => Promise<void>;
  refreshGit: (targetCwd?: string) => Promise<void>;
  refreshFileTree: (targetCwd?: string) => Promise<void>;
  openFilePreview: (relPath: string) => Promise<void>;
  openFileEditor: (
    relPath: string,
    opts?: { absPath?: string; line?: number; discardDirty?: boolean }
  ) => Promise<void>;
  setEditorDraft: (relPath: string, content: string) => void;
  saveFileEditor: (relPath: string, opts?: { force?: boolean }) => Promise<boolean>;
  discardGitFile: (filePath: string) => Promise<void>;
  discardGitHunk: (params: {
    filePath: string;
    hunkIndex: number;
    oldStart?: number;
    newStart?: number;
    staged?: boolean;
  }) => Promise<void>;
  stageGitHunk: (params: {
    filePath: string;
    hunkIndex: number;
    oldStart?: number;
    newStart?: number;
    staged?: boolean;
  }) => Promise<void>;
  createWorktree: (branch: string, includeSync?: boolean) => Promise<void>;
  removeWorktree: (worktreePath: string, force?: boolean) => Promise<void>;

  startPreview: (scriptName?: string) => Promise<void>;
  stopPreview: () => Promise<void>;
  openPreviewTarget: (
    target: string,
    opts?: { focusPane?: boolean }
  ) => Promise<PreviewServerState | null>;
  setPreviewState: (state: PreviewServerState) => void;
  /** 校验并打开/聚焦 Preview 窗格展示指定 MCP App（ui://）资源 */
  openMcpAppInPreview: (resource: McpAppResourceInput) => void;
  /** 清除从会话流传入 Preview 窗格的 MCP App 资源 */
  clearPreviewMcpApp?: () => void;

  addTerminalTab: (cwdOverride?: string) => void;
  closeTerminalTab: (tabId: string) => Promise<void>;
  restartTerminalTab?: (tabId: string) => Promise<void>;
  setActiveTerminalTab: (tabId: string) => void;
  setTerminalTabPty: (
    tabId: string,
    ptyId: string,
    title?: string,
    expectedRestartEpoch?: number
  ) => boolean;
  markTerminalTabExited: (ptyId: string, code: number | null) => void;
  markTerminalTabFailed: (tabId: string) => void;
  appendTerminalOutput: (ptyId: string, chunk: string) => void;
  runCommandInTerminal: (command: string) => void;
  consumePendingTerminalCommand: () => string | null;
}

/** 会话管理、消息缓存淘汰、Agent 流式事件、输入草稿与 SideChat Slice */
export interface SessionSlice {
  sessions: DesktopSessionInfo[];
  activeSessionId: string | null;
  activeSessionPath: string | null;
  activeSessionCwd: string;
  splitSessionId: string | null;
  sessionMeta: Record<string, SessionMetaOverride>;
  messagesBySession: Record<string, ChatMessage[]>;
  /** 每个会话当前内存消息窗口的分页与起止偏移元数据 */
  messageWindowBySession: Record<string, SessionMessageWindowMeta>;
  /** 会话最近访问顺序（队首最久未用，队尾最近使用），供 LRU 淘汰使用 */
  sessionAccessOrder: string[];
  /** 当前处于流式执行中的会话 ID 列表 */
  streamingSessionIds: string[];
  /** 每个会话待发送的消息队列（回答中排队模式使用） */
  queuedPromptsBySession: Record<string, QueuedPromptItem[]>;
  queueHolds: Record<string, QueueHold>;
  queueRecoveryFailed: boolean;
  queueRecoveryStatus: Record<string, import("../window-queue-recovery").RecoveryStatus>;
  /** 后台运行会话与跨会话待审批聚合快照 */
  backgroundTasks: BackgroundTasksSnapshot | null;
  backgroundTasksStale: boolean;

  activeModel: { provider: string; id: string } | null;
  thinkingLevel: string;
  modelBySession?: Record<string, { provider: string; id: string }>;
  thinkingLevelBySession?: Record<string, string>;
  slashCommands: SlashCommandItem[];
  permissionMode: PermissionMode;
  permissionNotice: string | null;
  reviewComments: InlineReviewComment[];
  reviewCommentsBySession: Record<string, InlineReviewComment[]>;
  queueEditDraftsBySession: Record<string, Record<string, string>>;
  composerDraft: string;
  composerAttachments: ComposerAttachment[];
  composerDraftsBySession: Record<string, string>;
  composerAttachmentsBySession: Record<string, ComposerAttachment[]>;

  executionEnv: ExecutionEnv;
  sshHosts: SshHostEntry[];
  selectedSshHost: string | null;

  sideChatMessages: SideChatMessage[];
  sideChatLoading: boolean;
  sideChatQuotedText: string | null;
  sideChatDrawerOpen: boolean;

  setExecutionEnv: (env: ExecutionEnv) => void;
  setSelectedSshHost: (alias: string | null) => void;
  refreshSshHosts: () => Promise<void>;

  /** 全量刷新跨项目及未归属会话列表 */
  refreshSessions: () => Promise<void>;
  /** 将指定会话迁移绑定到目标项目目录并同步刷新状态 */
  reassignSession: (sessionId: string, targetCwd: string) => Promise<void>;
  selectSession: (
    session: DesktopSessionInfo,
    opts?: { split?: boolean; splitSide?: SplitCompareSide; keepWorkspace?: boolean }
  ) => Promise<void>;
  /** 将指定会话直接平铺打开到工作区二分屏树的指定窗格与停靠方位（支持 2/3/4+ 多会话并存） */
  openSessionInSplit: (
    session: DesktopSessionInfo,
    opts?: { targetPane?: WorkspacePaneId | null; zone?: PaneDropZone; mode?: TopNavMode }
  ) => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  /** 向上分页拉取指定会话更早的历史消息并从尾部截断以维持内存窗口上限 */
  loadOlderMessages: (
    sessionId?: string,
    opts?: { limit?: number }
  ) => Promise<{
    loaded: number;
    hasMoreBefore: boolean;
    windowStart: number;
    totalMessages: number;
  }>;
  /** 当内存窗口因向上翻页裁去尾部后，重新恢复到会话最新底部消息窗口 */
  loadLatestMessagesWindow: (sessionId?: string) => Promise<void>;
  createUnassignedSession: () => Promise<DesktopSessionInfo | null>;
  setSplitSessionId: (sessionId: string | null) => void;
  pinSession: (sessionId: string, pinned?: boolean) => Promise<void>;
  archiveSession: (sessionId: string, archived?: boolean) => Promise<void>;
  renameSession: (sessionId: string, customName: string) => Promise<void>;
  createSession: (opts?: {
    /** Use the draft model when materializing a welcome-screen prompt. */
    fromComposer?: boolean;
    cwd?: string;
    isolatedWorktree?: boolean;
    branchName?: string;
    mode?: TopNavMode;
  }) => Promise<DesktopSessionInfo | null>;
  setPermissionMode: (
    mode: PermissionMode,
    opts?: { markExplicit?: boolean; sessionId?: string }
  ) => Promise<void>;
  cyclePermissionMode: () => Promise<void>;
  clearPermissionNotice: () => void;

  setComposerDraft: (value: string, sessionId?: string) => void;
  setComposerAttachments: (
    updater: ComposerAttachment[] | ((prev: ComposerAttachment[]) => ComposerAttachment[]),
    sessionId?: string
  ) => void;
  appendToComposer: (snippet: string, sessionId?: string) => void;
  sendPrompt: (
    text: string,
    overrideComments?: InlineReviewComment[],
    opts?: {
      images?: PromptImageAttachment[];
      displayAttachments?: ChatMessageAttachment[];
      promptPrefix?: string;
      streamingBehavior?: "steer" | "followUp";
      targetSessionId?: string;
      expectedCwd?: string;
      onSessionResolved?: (sessionId: string) => void;
      onDisposition?: (disposition: string) => void;
    }
  ) => Promise<boolean | void>;
  enqueuePrompt: (
    params: Omit<QueuedPromptItem, "id" | "createdAt" | "sessionId"> & { sessionId?: string }
  ) => QueuedPromptItem | null;
  updateQueuedPrompt: (sessionId: string, itemId: string, text: string) => void;
  setQueueEditDraft: (sessionId: string, itemId: string, draft: string) => void;
  clearQueueEditDraft: (sessionId: string, itemId?: string) => void;
  removeQueuedPrompt: (sessionId: string, itemId: string) => void;
  discardQueuedPrompts: (sessionId: string) => void;
  rebindQueuedPromptsToCwd: (sessionId: string, nextCwd: string) => Promise<boolean>;
  steerQueuedPrompt: (sessionId: string, itemId: string) => Promise<boolean>;
  setQueueHold: (sessionId: string, reason: QueueHold | null) => void;
  moveQueuedPrompt: (sessionId: string, itemId: string, direction: -1 | 1) => void;
  flushNextQueuedPrompt: (sessionId: string) => Promise<boolean>;
  abortAgent: (targetSessionId?: string, expectedRunStartedAtMs?: number) => Promise<void>;
  compactSession: (targetSessionId?: string) => Promise<boolean | void>;
  setModel: (provider: string, modelId: string, opts?: { sessionId?: string }) => Promise<void>;
  setThinkingLevel: (level: string, opts?: { sessionId?: string }) => Promise<void>;
  handleAgentEvent: (event: AgentStreamEvent) => void;
  refreshBackgroundTasks: (targetCwd?: string) => Promise<BackgroundTasksSnapshot | null>;
  resolveBackgroundApproval: (params: {
    approvalId: string;
    decision: "approve" | "deny";
    sessionId?: string;
    cwd?: string;
  }) => Promise<BackgroundApprovalResolveResult | null>;

  askSideChat: (question: string) => Promise<boolean | void>;
  clearSideChat: () => void;
  openSideChatWithQuote: (quote?: string | null) => void;
  clearSideChatQuote: () => void;
  setSideChatDrawerOpen: (open: boolean) => void;
  forkSessionAtMessage: (sessionId: string, targetMessageId: string) => Promise<DesktopSessionInfo | null>;
  rewindAndResendMessage: (sessionId: string, messageId: string, nextText: string) => Promise<boolean>;
  togglePinMessage: (sessionId: string, messageId: string) => Promise<void>;

  addReviewComment: (comment: Omit<InlineReviewComment, "id" | "createdAt">, sessionId?: string) => void;
  removeReviewComment: (id: string, sessionId?: string) => void;
  clearReviewComments: (sessionId?: string) => void;
}

/** 系统设置、模型、项目、审批、记忆图谱、治理快照、调度任务与 Companion Slice */
export interface GovernanceSlice {
  settings: DesktopSettings;
  settingsSaveError: string | null;
  clearSettingsSaveError: () => void;
  /** Last value confirmed by settings IPC. Null while unavailable. */
  queueRecoveryEnabled: boolean | null;
  updateStatus: UpdateCheckResult | null;
  checkingUpdates: boolean;
  models: ModelDescriptor[];
  projectDefaultModel: { provider: string; id: string } | null;
  projectDefaultPermissionMode: PermissionMode | null;
  registeredProjects: RegisteredProjectItem[];
  harnessSnapshot: HarnessSnapshotData | null;
  memoryStats: MemoryStatsData | null;
  memoryResults: MemorySearchItem[];
  memoryGraph: MemoryGraphData | null;
  approvals: ApprovalItem[];
  sessionApprovalRules: SessionApprovalRuleItem[];
  companionOverview: CompanionOverviewData | null;
  scheduledTasks: ScheduledTaskItem[];

  checkUpdates: () => Promise<UpdateCheckResult | null>;
  updateSettings: (
    patch: DesktopSettingsPatch,
    opts?: { throwOnError?: boolean }
  ) => Promise<void>;
  refreshModels: () => Promise<void>;
  syncProjectDefaultModel: (
    model: { provider: string; id: string } | null,
    opts?: { applyToActive?: boolean }
  ) => Promise<void>;
  syncProjectDefaultPermissionMode: (
    mode: PermissionMode | "" | null,
    opts?: { applyToActive?: boolean }
  ) => Promise<void>;
  refreshProjects: () => Promise<void>;
  addProject: (
    path?: string,
    name?: string,
    opts?: { createIfMissing?: boolean; switchToProject?: boolean }
  ) => Promise<RegisteredProjectItem | null>;
  updateProject: (projectPath: string, patch: { name?: string; pinned?: boolean }) => Promise<void>;
  removeProject: (projectPath: string) => Promise<void>;
  pruneMissingProjects: () => Promise<void>;
  refreshGovernance: (targetCwd?: string) => Promise<void>;
  resolveApproval: (id: string, decision: ApprovalDecision, responseValue?: string) => Promise<void>;
  refreshSessionApprovalRules: (targetCwd?: string, sessionId?: string) => Promise<void>;
  revokeSessionApprovalRule: (params?: {
    id?: string;
    signature?: string;
    sessionId?: string;
  }) => Promise<void>;
  refreshCompanion: (targetCwd?: string) => Promise<void>;
  submitCompanionTask: (params: {
    teammate: string;
    instruction: string;
    priority?: number;
  }) => Promise<CompanionTaskSummary | null>;
  startCompanionWorker: () => Promise<void>;
  stopCompanionWorker: () => Promise<void>;
  searchMemory: (query: string) => Promise<void>;
  refreshScheduled: (targetCwd?: string) => Promise<void>;
  upsertScheduledTask: (task: Omit<ScheduledTaskItem, "source">) => Promise<void>;
  deleteScheduledTask: (id: string, targetCwd?: string) => Promise<void>;
  runScheduledNow: (
    id: string,
    targetCwd?: string
  ) => Promise<{ ok: boolean; task: ScheduledTaskItem; tasks: ScheduledTaskItem[] } | null>;
}

/** 会话结构化任务图（Todos / Task Graph）状态与操作接口 */
export interface UpdateSessionTaskInput {
  sessionId: string;
  cwd?: string;
  objective?: string;
  focus?: string;
  taskId?: string;
  patch?: TaskItemUpdatePatch;
  items?: Array<Partial<EquaxisTaskItem> & { id: string; title: string }>;
}

/** 会话结构化任务图状态 Slice */
export interface TodosSlice {
  taskGraphsBySession: Record<string, SessionTaskGraph>;
  applyTodoGraph: (sessionId: string, graph: SessionTaskGraph | null) => void;
  loadSessionTasks: (
    sessionId: string,
    cwdOverride?: string,
    opts?: { status?: EquaxisTaskStatus; owner?: string; readyOnly?: boolean }
  ) => Promise<SessionTaskGraph | null>;
  updateSessionTask: (input: UpdateSessionTaskInput) => Promise<SessionTaskGraph | null>;
  clearSessionTasks: (sessionId: string, cwdOverride?: string) => Promise<boolean>;
}

/** Swarm 多智能体协同状态切片 */
export interface SwarmSlice {
  swarmsById: Record<string, SwarmOverviewSnapshot>;
  activeSwarmId: string | null;
  selectedWorkerDiff: SwarmWorktreeDiffResult | null;
  swarmLoading: boolean;
  swarmError: string | null;
  setActiveSwarmId: (swarmId: string | null) => void;
  clearSelectedWorkerDiff: () => void;
  clearSwarmError: () => void;
  applySwarmUpdate: (overview: SwarmOverviewSnapshot, opts?: { autoSelect?: boolean }) => void;
  appendSwarmBoardMessage: (
    swarmId: string,
    message: SwarmBoardMessage,
    opts?: { autoSelect?: boolean }
  ) => void;
  loadSwarmsList: (cwdOverride?: string) => Promise<SwarmOverviewSnapshot[]>;
  loadSwarmOverview: (swarmId: string, cwdOverride?: string) => Promise<SwarmOverviewSnapshot | null>;
  postSwarmMessage: (input: {
    swarmId: string;
    text: string;
    agent?: string;
    cwd?: string;
  }) => Promise<SwarmBoardMessage | null>;
  switchSwarmWorkerModel: (input: {
    swarmId: string;
    workerName: string;
    model: string;
    cwd?: string;
  }) => Promise<SwarmOverviewSnapshot | null>;
  killSwarmWorker: (input: {
    swarmId: string;
    workerName: string;
    force?: boolean;
    cwd?: string;
  }) => Promise<{ ok: boolean; error?: string; blockedByDirty?: boolean }>;
  loadSwarmWorktreeDiff: (input: {
    swarmId: string;
    workerName: string;
    cwd?: string;
  }) => Promise<SwarmWorktreeDiffResult | null>;
  mergeSwarmWorktree: (input: {
    swarmId: string;
    workerName: string;
    targetBranch?: string;
    dryRun?: boolean;
    cwd?: string;
  }) => Promise<SwarmWorktreeMergeResult | null>;
}

/** PA 远程会话消息流状态 */
export interface PaRemoteThreadState {
  nodeId: string;
  sessionId: string;
  sessionFile: string;
  cwd: string;
  messages: PaRemoteChatMessage[];
  total: number;
  loadedStart: number;
  hasMore: boolean;
  loadingHistory: boolean;
  loadingOlder: boolean;
  loadedOnce: boolean;
  isRunning: boolean;
  streaming: boolean;
  permissionMode: PermissionMode | string;
  model: { provider: string; id: string } | null;
  modelLabel?: string;
  thinkingLevel?: string;
  error?: string | null;
}

/** 单个远程节点的会话列表缓存 */
export interface PaRemoteNodeSessionsCache {
  sessions: PaRemoteSessionSummary[];
  total: number;
  loading: boolean;
  error: string | null;
  query: string;
}

/** 单个远程节点的模型目录缓存 */
export interface PaRemoteNodeModelsCache {
  models: PaRemoteModelDescriptor[];
  defaultProvider?: string;
  defaultModel?: string;
  loading: boolean;
  error?: string | null;
}

/** 单个远程文件 Diff 补丁状态 */
export interface PaRemoteDiffPatchState {
  patch: string;
  truncated: boolean;
  totalBytes: number;
  loading: boolean;
  error?: string;
}

/** 单个远程工作区 Git Diff 抽屉缓存 */
export interface PaRemoteDiffState {
  overview: PaRemoteDiffOverview | null;
  loading: boolean;
  selectedFile: string | null;
  patches: Record<string, PaRemoteDiffPatchState>;
  error?: string | null;
}

/** 单个远程工作区文件树与预览缓存 */
export interface PaRemoteFilesState {
  root: string;
  nodes: FileTreeNode[];
  loading: boolean;
  error: string | null;
  truncated: boolean;
  selectedPath: string | null;
  targetLine: number | null;
  loadingFile: boolean;
  fileError: string | null;
  filesByPath: Record<string, FileReadResult>;
}

/** PA 多机远控、远程会话调度与双向通道 Slice */
export interface PaSlice {
  paState: PaStateSnapshot | null;
  paLoading: boolean;
  paSaving: boolean;
  paError: string | null;
  paActiveNodeId: "local" | string;
  paSelectedProjectByNode: Record<string, string>;
  paSessionsByNode: Record<string, PaRemoteNodeSessionsCache>;
  paActiveSessionByNode: Record<string, { sessionId: string; sessionFile: string; cwd: string } | null>;
  paThreadsByKey: Record<string, PaRemoteThreadState>;
  paModelsByNode: Record<string, PaRemoteNodeModelsCache>;
  paSelectedModelByNode: Record<string, { provider: string; modelId: string } | null>;
  paPermissionModeByNode: Record<string, PermissionMode | string>;
  paThinkingLevelByNode: Record<string, string>;
  paLiveApprovalsByNode: Record<string, Record<string, PaNodeApprovalSnapshot>>;
  paResolvingApprovalIds: Record<string, boolean>;
  paRecentlyResolvedApprovals: Record<string, number>;
  paDiffOpen: boolean;
  paDiffByKey: Record<string, PaRemoteDiffState>;
  paFilesOpen: boolean;
  paFilesByKey: Record<string, PaRemoteFilesState>;
  paDraftByKey: Record<string, string>;
  paActivePairTicket: (PaPairingTicket & { relayUrl: string }) | null;
  paPendingClaim: {
    pairId: string;
    verifyCode: string;
    expiresAt: string;
    deviceId?: string;
  } | null;
  paAuthorizedDevices: PaAuthorizedDevice[];
  paPendingPairs: PaPendingPairRequest[];
  paDispatchStageByKey: Record<string, { stage: string; cmdId: string; updatedAt: number }>;

  paRefreshState: () => Promise<PaStateSnapshot | null>;
  paCreatePairTicket: (opts?: {
    relayUrl?: string;
    ttlMs?: number;
  }) => Promise<(PaPairingTicket & { relayUrl: string }) | null>;
  paClaimPairCode: (input: {
    pairCode: string;
    relayUrl?: string;
    deviceName?: string;
  }) => Promise<{ ok: boolean; verifyCode?: string; pairId?: string; expiresAt?: string; error?: string }>;
  paClearPendingClaim: () => void;
  paApprovePair: (pairId: string) => Promise<boolean>;
  paRejectPair: (pairId: string) => Promise<boolean>;
  paRefreshDevices: () => Promise<void>;
  paRevokeDevice: (deviceId: string) => Promise<boolean>;
  paUpdateConfig: (patch: PaDesktopConfigUpdateInput) => Promise<PaStateSnapshot | null>;
  paToggleNodeUplink: (enable: boolean) => Promise<PaStateSnapshot | null>;
  paToggleFleetClient: (enable: boolean) => Promise<PaStateSnapshot | null>;
  paSelectNode: (nodeId: "local" | string) => Promise<void>;
  paSelectRemoteProject: (nodeId: string, cwd: string) => Promise<void>;
  paLoadRemoteSessions: (
    nodeId: string,
    opts?: { cwd?: string; query?: string; offset?: number; limit?: number }
  ) => Promise<void>;
  paLoadRemoteModels: (nodeId: string, cwd?: string) => Promise<void>;
  paSelectRemoteSession: (
    nodeId: string,
    session: { sessionId: string; sessionFile?: string; cwd?: string }
  ) => Promise<void>;
  paStartNewRemoteSession: (nodeId: string, cwd?: string) => void;
  paLoadRemoteHistory: (
    nodeId: string,
    params: { sessionId?: string; sessionFile: string; older?: boolean; limit?: number }
  ) => Promise<void>;
  paDispatchRemotePrompt: (params: {
    nodeId: string;
    prompt: string;
    cwd?: string;
    sessionId?: string;
    sessionFile?: string;
    streamingBehavior?: "steer" | "followUp";
  }) => Promise<boolean>;
  paAbortRemoteSession: (nodeId: string, sessionId: string) => Promise<void>;
  paSetRemoteControl: (input: PaRemoteControlInput) => Promise<boolean>;
  paSetRemoteDraftModel: (nodeId: string, model: { provider: string; modelId: string } | null) => void;
  paSetRemoteDraftPermissionMode: (nodeId: string, mode: PermissionMode | string) => void;
  paSetRemoteDraftThinkingLevel: (nodeId: string, level: string) => void;
  paSetRemoteDraftText: (key: string, text: string) => void;
  paResolveRemoteApproval: (input: PaRemoteResolveApprovalInput) => Promise<boolean>;
  paSetDiffOpen: (open: boolean) => void;
  paLoadRemoteDiff: (nodeId: string, cwd?: string) => Promise<void>;
  paLoadRemoteDiffFile: (
    nodeId: string,
    cwd: string,
    filePath: string,
    staged?: boolean
  ) => Promise<void>;
  paSetFilesOpen: (open: boolean) => void;
  paLoadRemoteFiles: (nodeId: string, cwd?: string, dirPath?: string) => Promise<void>;
  paOpenRemoteFile: (
    nodeId: string,
    filePath: string,
    opts?: { cwd?: string; line?: number }
  ) => Promise<void>;
  paOfflineAction: (id: string, action: "flush" | "drop") => Promise<void>;
  paHandleEvent: (event: PaEventPayload) => void;
  paClearError: () => void;
}

/** 顶层应用启动与跨 Slice 初始化接口 */
export interface AppBootstrapSlice {
  bootstrapping: boolean;
  bootstrap: BootstrapPayload | null;
  bootstrapError: string | null;
  globalErrorBanner: string | null;
  initDesktop: () => Promise<void>;
  retryBootstrap: () => Promise<void>;
  reportGlobalError: (msg: string) => void;
  dismissGlobalError: () => void;
}

export type DesktopStoreState = LayoutSlice &
  WorkspaceSlice &
  SessionSlice &
  GovernanceSlice &
  TodosSlice &
  SwarmSlice &
  PaSlice &
  AppBootstrapSlice;

export type DesktopState = DesktopStoreState;

export type DesktopSliceCreator<T> = StateCreator<DesktopStoreState, [], [], T>;
