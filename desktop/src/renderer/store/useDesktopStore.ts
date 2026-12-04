import { create } from "zustand";
import {
  PERMISSION_MODES,
  type AgentStreamEvent,
  type ApprovalItem,
  type BootstrapPayload,
  type BrandThemeId,
  type ChatMessage,
  type ChatMessageAttachment,
  type CompanionOverviewData,
  type CompanionTaskSummary,
  type DesktopSessionInfo,
  type DesktopSettings,
  type DesktopSettingsPatch,
  type ExecutionEnv,
  type FileReadResult,
  type FileTreeNode,
  type GitDiffResult,
  type GitStatusResult,
  type GitWorktreeInfo,
  type HarnessSnapshotData,
  type InlineReviewComment,
  type MemoryGraphData,
  type MemorySearchItem,
  type MemoryStatsData,
  type ModelDescriptor,
  type PermissionMode,
  type PreviewServerState,
  type PromptImageAttachment,
  type RegisteredProjectItem,
  type ScheduledTaskItem,
  type SessionDetailPayload,
  type SessionMetaOverride,
  type SideChatMessage,
  type SidebarView,
  type SlashCommandItem,
  type SshHostEntry,
  type ThemePreference,
  type ToolExecutionCard,
  type TopNavMode,
  type TranscriptWidthOption,
  type UpdateCheckResult,
  type VerbosityMode,
  type WorkspacePaneId
} from "@shared/protocol";
import { DEFAULT_WORKBENCH_SHORTCUTS } from "@shared/shortcuts";
import { getDesktopClient } from "../lib/client";
import { shouldAutoPreviewWrittenHtml } from "../lib/chat-file-links";
import type { ComposerAttachment } from "../lib/composer-attachments";
import { translate, type Locale } from "../lib/i18n";
import { playNotificationSound } from "../lib/sound";
import {
  clampRatio,
  collectPanes,
  containsPane,
  createDefaultLayout,
  insertPane,
  movePane as moveSplitLayoutPane,
  removePane as removeSplitLayoutPane,
  resetPaneLayout as buildResetPaneLayout,
  setSplitRatio as updateSplitLayoutRatio,
  toggleParentSplitDirection,
  validateAndNormalizeLayout,
  type PaneDropZone,
  type SplitDirection,
  type SplitLayoutNode
} from "../lib/split-layout";

export type RightTab = "diff" | "preview" | "governance" | "file";
export type ThemeMode = "dark" | "light";
export type SessionFilter = "active" | "archived";
export type SessionGroupBy = "recent" | "project";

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
}

export type SecondaryPaneId = Exclude<WorkspacePaneId, "chat">;

const PANE_LAYOUT_STORAGE_KEY = "equaxis.desktop.paneLayout.v1";
const MINIMIZED_PANES_STORAGE_KEY = "equaxis.desktop.minimizedPanes.v1";
const VALID_SECONDARY_PANES = new Set<string>([
  "diff",
  "files",
  "terminal",
  "preview",
  "sidechat",
  "inspector"
]);

function readInitialPaneLayout(): SplitLayoutNode {
  try {
    const raw = localStorage.getItem(PANE_LAYOUT_STORAGE_KEY);
    if (raw) {
      return validateAndNormalizeLayout(JSON.parse(raw));
    }
  } catch {
    // ignore
  }
  return createDefaultLayout();
}

function persistPaneLayout(layout: SplitLayoutNode): void {
  try {
    localStorage.setItem(PANE_LAYOUT_STORAGE_KEY, JSON.stringify(layout));
  } catch {
    // ignore quota errors
  }
}

function readInitialMinimizedPanes(openPanes: WorkspacePaneId[]): SecondaryPaneId[] {
  try {
    const raw = localStorage.getItem(MINIMIZED_PANES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<SecondaryPaneId>();
    for (const item of parsed) {
      if (
        typeof item === "string" &&
        VALID_SECONDARY_PANES.has(item) &&
        !openPanes.includes(item as WorkspacePaneId)
      ) {
        seen.add(item as SecondaryPaneId);
      }
    }
    return Array.from(seen);
  } catch {
    return [];
  }
}

function persistMinimizedPanes(panes: SecondaryPaneId[]): void {
  try {
    localStorage.setItem(MINIMIZED_PANES_STORAGE_KEY, JSON.stringify(panes));
  } catch {
    // ignore quota errors
  }
}

const THEME_STORAGE_KEY = "equaxis.desktop.theme";
const BRAND_THEME_STORAGE_KEY = "equaxis.desktop.brandTheme";
const LOCALE_STORAGE_KEY = "equaxis.desktop.locale";
const VERBOSITY_STORAGE_KEY = "equaxis.desktop.verbosity";

function readInitialThemePreference(): ThemePreference {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "system" || saved === "light" || saved === "dark") return saved;
  } catch {
    // ignore
  }
  return "dark";
}

function readInitialBrandTheme(): BrandThemeId {
  try {
    const saved = localStorage.getItem(BRAND_THEME_STORAGE_KEY);
    if (saved === "obsidian" || saved === "celadon" || saved === "atelier") return saved;
  } catch {
    // ignore
  }
  return "obsidian";
}

function readInitialLocale(): Locale {
  try {
    const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === "zh" || saved === "en") return saved;
  } catch {
    // ignore
  }
  return "zh";
}

function readInitialVerbosity(): VerbosityMode {
  try {
    const saved = localStorage.getItem(VERBOSITY_STORAGE_KEY);
    if (saved === "normal" || saved === "verbose" || saved === "summary") return saved;
  } catch {
    // ignore
  }
  return "normal";
}

const DEFAULT_CLIENT_SETTINGS: DesktopSettings = {
  version: 1,
  profile: {
    displayName: "",
    avatar: "",
    workRole: "",
    globalInstructions: ""
  },
  appearance: {
    theme: readInitialThemePreference(),
    brandTheme: readInitialBrandTheme(),
    accentColor: "teal",
    locale: readInitialLocale(),
    interfaceFont: "sans",
    responseFont: "sans",
    transcriptTextSize: "medium",
    motion: "system"
  },
  privacy: {
    redactDiagnostics: true,
    localTelemetryEnabled: true,
    checkUpdatesOnStart: false
  },
  code: {
    lightCodeTheme: "github-light-default",
    darkCodeTheme: "github-dark-default",
    codeFont: "",
    codeFontSize: 13,
    transcriptWidth: "narrow",
    defaultTranscriptView: "normal",
    allowBypassInSandbox: false,
    parallelWorkflows: false,
    notifyAttention: false,
    keepAwakeWhileWorking: true,
    keepAwakeOnBattery: true,
    promptSuggestions: true,
    summaryAndNextSteps: true,
    archiveInactiveSessions: "never",
    worktreeLocation: "inside-project",
    autoSwitchModels: true,
    fallbackProvider: "",
    fallbackModel: "",
    outputStyle: "default"
  },
  cowork: {
    artifactsDir: "",
    trustedFolders: [],
    globalInstructions: ""
  },
  system: {
    runOnStartup: false,
    quickEntryShortcut: "Ctrl+Alt+Space",
    systemTray: true,
    keepComputerAwake: false,
    closeBehavior: "tray",
    proxyMode: "system",
    proxyUrl: "",
    proxyBypassRules: "localhost;127.0.0.1;[::1]"
  },
  notifications: {
    enabled: true,
    nativeBanner: true,
    soundEnabled: true,
    soundPreset: "subtle",
    onlyWhenUnfocused: true,
    flashTaskbar: false,
    events: {
      agentCompleted: true,
      approvalRequested: true,
      agentError: true,
      scheduleCompleted: true
    },
    channels: {
      webhookUrl: "",
      ntfyUrl: "",
      telegramBotToken: "",
      telegramChatId: ""
    }
  },
  shortcuts: { ...DEFAULT_WORKBENCH_SHORTCUTS },
  browser: {
    mode: "managed",
    executablePath: "",
    cdpEndpoint: "http://127.0.0.1:9222",
    headless: false,
    persistProfile: true,
    profileDir: "",
    allowLocalhost: true,
    allowedDomains: [],
    blockedDomains: [],
    useSystemProxy: true,
    timeoutMs: 15000,
    viewportWidth: 1280,
    viewportHeight: 800
  }
};

const INTERFACE_FONT_STACKS = {
  sans: '"IBM Plex Sans", "IBM Plex Sans SC", "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei UI", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  system: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif',
  serif: 'Georgia, "Iowan Old Style", "Noto Serif SC", "Songti SC", serif'
} as const;

const RESPONSE_FONT_STACKS = {
  serif: 'Georgia, "Iowan Old Style", "Noto Serif SC", "Songti SC", serif',
  sans: '"IBM Plex Sans", "IBM Plex Sans SC", "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei UI", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  mono: '"IBM Plex Mono", "JetBrains Mono", "Cascadia Code", ui-monospace, monospace'
} as const;

const TRANSCRIPT_SIZE_VALUES = {
  small: "13px",
  medium: "14px",
  large: "15.5px"
} as const;

const DEFAULT_CODE_FONT_STACK =
  '"IBM Plex Mono", "JetBrains Mono", "Cascadia Code", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

export function buildCodeFontStack(customFont: string): string {
  const safe = customFont.replace(/["\\;{}]/g, "").trim();
  if (!safe) return DEFAULT_CODE_FONT_STACK;
  return `"${safe}", ${DEFAULT_CODE_FONT_STACK}`;
}

export function getTranscriptWidthClass(width: TranscriptWidthOption | undefined): string {
  if (width === "full") return "max-w-none";
  if (width === "wide") return "max-w-[980px]";
  return "max-w-[740px]";
}

export function resolveThemePreference(pref: ThemePreference): ThemeMode {
  if (pref === "light" || pref === "dark") return pref;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "dark";
}

export function resolveBrandTheme(
  appearance: DesktopSettings["appearance"],
  resolvedTheme: ThemeMode
): BrandThemeId {
  if (resolvedTheme === "dark") return "obsidian";
  return appearance.brandTheme === "atelier" ? "atelier" : "celadon";
}

function applyThemeToDom(theme: ThemeMode, brandTheme: BrandThemeId) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const bgMap: Record<BrandThemeId, string> = {
    obsidian: "#0C0D10",
    celadon: "#F2F6F8",
    atelier: "#F7F5EF"
  };
  root.classList.remove("dark", "light");
  root.classList.add(theme);
  root.dataset.brand = brandTheme;
  root.style.backgroundColor = bgMap[brandTheme] ?? "#0C0D10";
}

function applyLocaleToDom(locale: Locale) {
  if (typeof document === "undefined") return;
  document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
}

function applySettingsToDom(settings: DesktopSettings): {
  theme: ThemeMode;
  brandTheme: BrandThemeId;
} {
  const resolved = resolveThemePreference(settings.appearance.theme);
  const brandTheme = resolveBrandTheme(settings.appearance, resolved);
  applyThemeToDom(resolved, brandTheme);
  applyLocaleToDom(settings.appearance.locale);
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.dataset.accent = settings.appearance.accentColor || "teal";
    root.dataset.motion = settings.appearance.motion || "system";
    root.style.setProperty(
      "--font-ui",
      INTERFACE_FONT_STACKS[settings.appearance.interfaceFont] ?? INTERFACE_FONT_STACKS.sans
    );
    root.style.setProperty(
      "--font-response",
      RESPONSE_FONT_STACKS[settings.appearance.responseFont] ?? RESPONSE_FONT_STACKS.sans
    );
    root.style.setProperty(
      "--font-code",
      buildCodeFontStack(settings.code.codeFont)
    );
    root.style.setProperty(
      "--font-transcript-size",
      TRANSCRIPT_SIZE_VALUES[settings.appearance.transcriptTextSize] ?? "14px"
    );
    const codePx = Math.max(11, Math.min(18, Math.round(settings.code.codeFontSize || 13)));
    root.style.setProperty("--font-code-size", `${codePx}px`);
  }
  return { theme: resolved, brandTheme };
}

function mergeSettingsPatch(base: DesktopSettings, patch: DesktopSettingsPatch): DesktopSettings {
  const nextFlash =
    patch.notifications?.flashTaskbar !== undefined
      ? patch.notifications.flashTaskbar
      : patch.code?.notifyAttention !== undefined
        ? patch.code.notifyAttention
        : base.notifications.flashTaskbar;
  return {
    version: 1,
    profile: { ...base.profile, ...(patch.profile ?? {}) },
    appearance: { ...base.appearance, ...(patch.appearance ?? {}) },
    privacy: { ...base.privacy, ...(patch.privacy ?? {}) },
    code: { ...base.code, ...(patch.code ?? {}), notifyAttention: nextFlash },
    cowork: {
      ...base.cowork,
      ...(patch.cowork ?? {}),
      trustedFolders: patch.cowork?.trustedFolders ?? base.cowork.trustedFolders
    },
    system: { ...base.system, ...(patch.system ?? {}) },
    notifications: {
      ...base.notifications,
      ...(patch.notifications ?? {}),
      flashTaskbar: nextFlash,
      events: {
        ...base.notifications.events,
        ...(patch.notifications?.events ?? {})
      },
      channels: {
        ...base.notifications.channels,
        ...(patch.notifications?.channels ?? {})
      }
    },
    shortcuts: {
      ...base.shortcuts,
      ...(patch.shortcuts ?? {})
    },
    browser: {
      ...base.browser,
      ...(patch.browser ?? {}),
      allowedDomains: patch.browser?.allowedDomains ?? base.browser.allowedDomains,
      blockedDomains: patch.browser?.blockedDomains ?? base.browser.blockedDomains
    }
  };
}

function stripAnsi(input: string): string {
  return input
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "");
}

function makeLocalId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

let initializedOnce = false;
let refreshGitDebounce: number | null = null;
let workspaceEpoch = 0;
let gitRefreshEpoch = 0;
let fileTreeRefreshEpoch = 0;
let governanceRefreshEpoch = 0;
let sessionSelectEpoch = 0;

export interface DesktopState {
  // Shell & navigation
  topMode: TopNavMode;
  sidebarView: SidebarView;
  navHistory: NavHistoryEntry[];
  navHistoryIndex: number;
  sidebarOpen: boolean;
  sidebarWidth: number;
  settingsOpen: boolean;
  settingsActiveTab: string;
  settingsSelectedProject: string | null;
  commandPaletteOpen: boolean;

  // Preferences & Unified Settings
  settings: DesktopSettings;
  theme: ThemeMode;
  brandTheme: BrandThemeId;
  themePreference: ThemePreference;
  locale: Locale;
  verbosity: VerbosityMode;

  // Execution environment
  executionEnv: ExecutionEnv;
  sshHosts: SshHostEntry[];
  selectedSshHost: string | null;

  // Modular workspace panes (binary split tree)
  paneLayout: SplitLayoutNode;
  openPanes: WorkspacePaneId[];
  minimizedPanes: SecondaryPaneId[];
  maximizedPane: WorkspacePaneId | null;
  splitCompareRatio: number;

  // Legacy layout fields retained temporarily until old components are removed
  rightPanelOpen: boolean;
  rightPanelWidth: number;
  rightTab: RightTab;
  terminalOpen: boolean;
  terminalHeight: number;

  // Engine & workspace
  bootstrapping: boolean;
  bootstrap: BootstrapPayload | null;
  cwd: string;
  recentWorkspaces: string[];
  registeredProjects: RegisteredProjectItem[];
  gitStatus: GitStatusResult | null;
  gitDiff: GitDiffResult | null;
  worktrees: GitWorktreeInfo[];
  fileTree: FileTreeNode[];
  treeLoading: boolean;
  previewFile: FileReadResult | null;
  previewFileLoading: boolean;

  // Code editor drafts
  activeEditorPath: string | null;
  editorDrafts: Record<string, string>;
  editorDirty: Record<string, boolean>;
  editorSaving: boolean;

  // Sessions & chat
  sessions: DesktopSessionInfo[];
  activeSessionId: string | null;
  activeSessionPath: string | null;
  activeSessionCwd: string;
  splitSessionId: string | null;
  sessionMeta: Record<string, SessionMetaOverride>;
  sessionFilter: SessionFilter;
  sessionGroupBy: SessionGroupBy;
  messagesBySession: Record<string, ChatMessage[]>;
  models: ModelDescriptor[];
  activeModel: { provider: string; id: string } | null;
  thinkingLevel: string;
  slashCommands: SlashCommandItem[];
  permissionMode: PermissionMode;
  permissionNotice: string | null;
  updateStatus: UpdateCheckResult | null;
  checkingUpdates: boolean;
  reviewComments: InlineReviewComment[];
  composerDraft: string;
  composerAttachments: ComposerAttachment[];

  // Side chat scratchpad
  sideChatMessages: SideChatMessage[];
  sideChatLoading: boolean;

  // Governance, Memory, Scheduled & Preview
  harnessSnapshot: HarnessSnapshotData | null;
  memoryStats: MemoryStatsData | null;
  memoryResults: MemorySearchItem[];
  memoryGraph: MemoryGraphData | null;
  approvals: ApprovalItem[];
  companionOverview: CompanionOverviewData | null;
  previewState: PreviewServerState | null;
  scheduledTasks: ScheduledTaskItem[];

  // Terminal tabs
  terminalTabs: TerminalTabItem[];
  activeTerminalTabId: string | null;

  // Shell & navigation actions
  initDesktop: () => Promise<void>;
  setTopMode: (mode: TopNavMode) => void;
  setSidebarView: (view: SidebarView) => void;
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

  // Preferences & Settings actions
  checkUpdates: () => Promise<UpdateCheckResult | null>;
  updateSettings: (
    patch: DesktopSettingsPatch,
    opts?: { throwOnError?: boolean }
  ) => Promise<void>;
  setTheme: (theme: ThemeMode) => void;
  setBrandTheme: (brandTheme: BrandThemeId) => void;
  toggleTheme: () => void;
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  setVerbosity: (mode: VerbosityMode) => void;
  cycleVerbosity: () => void;

  // Environment & SSH actions
  setExecutionEnv: (env: ExecutionEnv) => void;
  setSelectedSshHost: (alias: string | null) => void;
  refreshSshHosts: () => Promise<void>;

  // Modular pane actions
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
  setMaximizedPane: (pane: WorkspacePaneId | null) => void;

  // Legacy layout actions
  setRightPanelOpen: (open: boolean) => void;
  setRightPanelWidth: (width: number) => void;
  setRightTab: (tab: RightTab) => void;
  setTerminalOpen: (open: boolean) => void;
  setTerminalHeight: (height: number) => void;
  openFilePreview: (relPath: string) => Promise<void>;

  // Workspace, git & file editor actions
  switchWorkspace: (nextCwd: string) => Promise<void>;
  pickWorkspaceDirectory: () => Promise<void>;
  refreshWorkspace: (targetCwd?: string) => Promise<void>;
  refreshProjects: () => Promise<void>;
  addProject: (path?: string, name?: string) => Promise<RegisteredProjectItem | null>;
  updateProject: (projectPath: string, patch: { name?: string; pinned?: boolean }) => Promise<void>;
  removeProject: (projectPath: string) => Promise<void>;
  refreshGit: (targetCwd?: string) => Promise<void>;
  refreshFileTree: (targetCwd?: string) => Promise<void>;
  refreshGovernance: (targetCwd?: string) => Promise<void>;
  openFileEditor: (relPath: string) => Promise<void>;
  setEditorDraft: (relPath: string, content: string) => void;
  saveFileEditor: (relPath: string) => Promise<boolean>;
  discardGitFile: (filePath: string) => Promise<void>;
  discardGitHunk: (params: {
    filePath: string;
    hunkIndex: number;
    oldStart?: number;
    newStart?: number;
    staged?: boolean;
  }) => Promise<void>;
  createWorktree: (branch: string, includeSync?: boolean) => Promise<void>;
  removeWorktree: (worktreePath: string, force?: boolean) => Promise<void>;

  // Session & meta actions
  selectSession: (
    session: DesktopSessionInfo,
    opts?: { split?: boolean; keepWorkspace?: boolean }
  ) => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  createUnassignedSession: () => Promise<DesktopSessionInfo | null>;
  setSplitSessionId: (sessionId: string | null) => void;
  setSessionFilter: (filter: SessionFilter) => void;
  setSessionGroupBy: (groupBy: SessionGroupBy) => void;
  pinSession: (sessionId: string, pinned?: boolean) => Promise<void>;
  archiveSession: (sessionId: string, archived?: boolean) => Promise<void>;
  renameSession: (sessionId: string, customName: string) => Promise<void>;
  createSession: (opts?: { cwd?: string; isolatedWorktree?: boolean; branchName?: string }) => Promise<DesktopSessionInfo | null>;
  setPermissionMode: (mode: PermissionMode) => Promise<void>;
  cyclePermissionMode: () => Promise<void>;
  clearPermissionNotice: () => void;

  // Composer & agent actions
  setComposerDraft: (value: string) => void;
  setComposerAttachments: (
    updater: ComposerAttachment[] | ((prev: ComposerAttachment[]) => ComposerAttachment[])
  ) => void;
  appendToComposer: (snippet: string) => void;
  sendPrompt: (
    text: string,
    overrideComments?: InlineReviewComment[],
    opts?: {
      images?: PromptImageAttachment[];
      displayAttachments?: ChatMessageAttachment[];
      promptPrefix?: string;
    }
  ) => Promise<void>;
  abortAgent: () => Promise<void>;
  compactSession: () => Promise<void>;
  setModel: (provider: string, modelId: string) => Promise<void>;
  refreshModels: () => Promise<void>;
  setThinkingLevel: (level: string) => Promise<void>;
  handleAgentEvent: (event: AgentStreamEvent) => void;

  // Side chat actions
  askSideChat: (question: string) => Promise<void>;
  clearSideChat: () => void;

  // Review comments actions
  addReviewComment: (comment: Omit<InlineReviewComment, "id" | "createdAt">) => void;
  removeReviewComment: (id: string) => void;
  clearReviewComments: () => void;

  // Governance, Memory, Scheduled & Preview actions
  resolveApproval: (id: string, decision: "approve" | "deny") => Promise<void>;
  refreshCompanion: (targetCwd?: string) => Promise<void>;
  submitCompanionTask: (params: {
    teammate: string;
    instruction: string;
    priority?: number;
  }) => Promise<CompanionTaskSummary | null>;
  searchMemory: (query: string) => Promise<void>;
  refreshScheduled: (targetCwd?: string) => Promise<void>;
  upsertScheduledTask: (task: Omit<ScheduledTaskItem, "source">) => Promise<void>;
  deleteScheduledTask: (id: string) => Promise<void>;
  runScheduledNow: (
    id: string,
    targetCwd?: string
  ) => Promise<{ ok: boolean; task: ScheduledTaskItem; tasks: ScheduledTaskItem[] } | null>;
  startPreview: (scriptName?: string) => Promise<void>;
  stopPreview: () => Promise<void>;
  openPreviewTarget: (
    target: string,
    opts?: { focusPane?: boolean }
  ) => Promise<PreviewServerState | null>;
  setPreviewState: (state: PreviewServerState) => void;

  // Terminal actions
  addTerminalTab: (cwdOverride?: string) => void;
  closeTerminalTab: (tabId: string) => Promise<void>;
  setActiveTerminalTab: (tabId: string) => void;
  setTerminalTabPty: (tabId: string, ptyId: string, title?: string) => void;
  markTerminalTabExited: (ptyId: string, code: number | null) => void;
  appendTerminalOutput: (ptyId: string, chunk: string) => void;
}

const initialThemePref = DEFAULT_CLIENT_SETTINGS.appearance.theme;
const initialDomVisuals = applySettingsToDom(DEFAULT_CLIENT_SETTINGS);
const initialLocale = DEFAULT_CLIENT_SETTINGS.appearance.locale;
const initialVerbosity = readInitialVerbosity();
const initialPaneLayout = readInitialPaneLayout();
const initialOpenPanes = collectPanes(initialPaneLayout);
const initialMinimizedPanes = readInitialMinimizedPanes(initialOpenPanes);

export const useDesktopStore = create<DesktopState>((set, get) => ({
  topMode: "code",
  sidebarView: "sessions",
  navHistory: [{ topMode: "code", sidebarView: "sessions" }],
  navHistoryIndex: 0,
  sidebarOpen: true,
  sidebarWidth: 240,
  settingsOpen: false,
  settingsActiveTab: "general",
  settingsSelectedProject: null,
  commandPaletteOpen: false,

  settings: DEFAULT_CLIENT_SETTINGS,
  theme: initialDomVisuals.theme,
  brandTheme: initialDomVisuals.brandTheme,
  themePreference: initialThemePref,
  locale: initialLocale,
  verbosity: initialVerbosity,

  executionEnv: "local",
  sshHosts: [],
  selectedSshHost: null,

  paneLayout: initialPaneLayout,
  openPanes: initialOpenPanes,
  minimizedPanes: initialMinimizedPanes,
  maximizedPane: null,
  splitCompareRatio: 0.5,

  rightPanelOpen: true,
  rightPanelWidth: 370,
  rightTab: "diff",
  terminalOpen: false,
  terminalHeight: 240,

  bootstrapping: true,
  bootstrap: null,
  cwd: "",
  recentWorkspaces: [],
  registeredProjects: [],
  gitStatus: null,
  gitDiff: null,
  worktrees: [],
  fileTree: [],
  treeLoading: false,
  previewFile: null,
  previewFileLoading: false,

  activeEditorPath: null,
  editorDrafts: {},
  editorDirty: {},
  editorSaving: false,

  sessions: [],
  activeSessionId: null,
  activeSessionPath: null,
  activeSessionCwd: "",
  splitSessionId: null,
  sessionMeta: {},
  sessionFilter: "active",
  sessionGroupBy: "project",
  messagesBySession: {},
  models: [],
  activeModel: null,
  thinkingLevel: "medium",
  slashCommands: [],
  permissionMode: "default",
  permissionNotice: null,
  updateStatus: null,
  checkingUpdates: false,
  reviewComments: [],
  composerDraft: "",
  composerAttachments: [],

  sideChatMessages: [],
  sideChatLoading: false,

  harnessSnapshot: null,
  memoryStats: null,
  memoryResults: [],
  memoryGraph: null,
  approvals: [],
  companionOverview: null,
  previewState: null,
  scheduledTasks: [],

  terminalTabs: [],
  activeTerminalTabId: null,

  initDesktop: async () => {
    if (initializedOnce) return;
    initializedOnce = true;

    const api = getDesktopClient();

    api.onAgentEvent((event) => {
      get().handleAgentEvent(event);
    });

    api.onPreviewEvent((state) => {
      set({ previewState: state });
    });

    if (typeof window !== "undefined") {
      window.addEventListener("equaxis:ws-reconnected", () => {
        const curCwd = get().cwd;
        if (curCwd) {
          void get().refreshGovernance(curCwd);
          void get().refreshGit(curCwd);
          void api
            .sessionsList({ cwd: curCwd })
            .then((sessions) => {
              if (get().cwd === curCwd) {
                set({ sessions });
              }
            })
            .catch(() => undefined);
        }
        const activeId = get().activeSessionId;
        const activePath = get().activeSessionPath;
        if (activeId && activePath) {
          void api
            .sessionsRead({
              sessionPath: activePath,
              permissionMode: get().permissionMode
            })
            .then((detail) => {
              if (get().activeSessionId !== detail.session.id) return;
              set((state) => ({
                messagesBySession: {
                  ...state.messagesBySession,
                  [detail.session.id]: detail.messages
                }
              }));
            })
            .catch(() => undefined);
        }
      });
    }

    try {
      const [bootstrap, models, sessionMeta, sshHosts, serverSettings, registeredProjects] =
        await Promise.all([
          api.getBootstrap(),
          api.modelsList().catch(() => [] as ModelDescriptor[]),
          api.sessionMetaList().catch(() => ({} as Record<string, SessionMetaOverride>)),
          api.sshHostsList().catch(() => [] as SshHostEntry[]),
          api.settingsGet().catch(() => null),
          api.projectsList().catch(() => [] as RegisteredProjectItem[])
        ]);

      const initialCwd = bootstrap.defaultCwd || "";
      const defaultModel =
        models.length > 0 ? { provider: models[0].provider, id: models[0].id } : null;

      if (serverSettings) {
        const resolved = applySettingsToDom(serverSettings);
        try {
          localStorage.setItem(THEME_STORAGE_KEY, serverSettings.appearance.theme);
          localStorage.setItem(BRAND_THEME_STORAGE_KEY, resolved.brandTheme);
          localStorage.setItem(LOCALE_STORAGE_KEY, serverSettings.appearance.locale);
        } catch {
          // ignore
        }
        set({
          settings: serverSettings,
          theme: resolved.theme,
          brandTheme: resolved.brandTheme,
          themePreference: serverSettings.appearance.theme,
          locale: serverSettings.appearance.locale
        });
      }

      if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
        const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
        mediaQuery.addEventListener?.("change", () => {
          const cur = get().settings;
          if (cur.appearance.theme === "system") {
            const nextVisuals = applySettingsToDom(cur);
            set({ theme: nextVisuals.theme, brandTheme: nextVisuals.brandTheme });
          }
        });
      }

      set({
        bootstrapping: false,
        bootstrap,
        cwd: initialCwd,
        activeSessionCwd: initialCwd,
        recentWorkspaces: bootstrap.recentWorkspaces ?? (initialCwd ? [initialCwd] : []),
        registeredProjects,
        settingsSelectedProject: registeredProjects[0]?.path ?? (initialCwd || null),
        models,
        activeModel: defaultModel,
        sessionMeta: sessionMeta ?? {},
        sshHosts: sshHosts ?? [],
        selectedSshHost: sshHosts?.[0]?.alias ?? null
      });

      if (initialCwd) {
        await get().refreshWorkspace(initialCwd);
      }

      if ((serverSettings ?? get().settings).privacy.checkUpdatesOnStart) {
        void get().checkUpdates().catch(() => undefined);
      }
    } catch (err) {
      set({
        bootstrapping: false,
        permissionNotice: err instanceof Error ? err.message : String(err)
      });
    }
  },

  setTopMode: (topMode) => {
    set((state) => {
      const targetView: SidebarView = "sessions";
      if (state.topMode === topMode && state.sidebarView === targetView) {
        return state;
      }
      const base = state.navHistory.slice(0, state.navHistoryIndex + 1);
      const nextEntry: NavHistoryEntry = { topMode, sidebarView: targetView };
      return {
        topMode,
        sidebarView: targetView,
        navHistory: [...base, nextEntry].slice(-30),
        navHistoryIndex: Math.min(base.length, 29)
      };
    });
  },

  setSidebarView: (sidebarView) => {
    set((state) => {
      if (state.sidebarView === sidebarView) return state;
      const base = state.navHistory.slice(0, state.navHistoryIndex + 1);
      const nextEntry: NavHistoryEntry = { topMode: state.topMode, sidebarView };
      return {
        sidebarView,
        navHistory: [...base, nextEntry].slice(-30),
        navHistoryIndex: Math.min(base.length, 29)
      };
    });
  },

  navigateBack: () => {
    set((state) => {
      if (state.navHistoryIndex <= 0) return state;
      const nextIdx = state.navHistoryIndex - 1;
      const entry = state.navHistory[nextIdx];
      if (!entry) return state;
      return {
        topMode: entry.topMode,
        sidebarView: entry.sidebarView,
        navHistoryIndex: nextIdx
      };
    });
  },

  navigateForward: () => {
    set((state) => {
      if (state.navHistoryIndex >= state.navHistory.length - 1) return state;
      const nextIdx = state.navHistoryIndex + 1;
      const entry = state.navHistory[nextIdx];
      if (!entry) return state;
      return {
        topMode: entry.topMode,
        sidebarView: entry.sidebarView,
        navHistoryIndex: nextIdx
      };
    });
  },

  setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
  setSidebarWidth: (sidebarWidth) =>
    set({ sidebarWidth: Math.max(216, Math.min(420, Math.round(sidebarWidth))) }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  setSettingsActiveTab: (settingsActiveTab) => set({ settingsActiveTab }),
  setSettingsSelectedProject: (settingsSelectedProject) => set({ settingsSelectedProject }),
  openSettingsAt: (tab) =>
    set((state) => ({
      settingsOpen: true,
      settingsActiveTab: tab ?? state.settingsActiveTab
    })),
  openProjectSettings: (projectPath) =>
    set({
      settingsOpen: true,
      settingsActiveTab: "projects",
      settingsSelectedProject: projectPath
    }),
  setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),

  checkUpdates: async () => {
    set({ checkingUpdates: true });
    try {
      const result = await getDesktopClient().systemCheckUpdates();
      set({ updateStatus: result, checkingUpdates: false });
      return result;
    } catch (err) {
      const fallback: UpdateCheckResult = {
        ok: false,
        currentVersion: "0.0.0",
        hasUpdate: false,
        checkedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err)
      };
      set({ updateStatus: fallback, checkingUpdates: false });
      return fallback;
    }
  },

  updateSettings: async (patch, opts) => {
    const prevSettings = get().settings;
    const prevResolved = applySettingsToDom(prevSettings);
    const optimistic = mergeSettingsPatch(prevSettings, patch);
    const resolved = applySettingsToDom(optimistic);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, optimistic.appearance.theme);
      localStorage.setItem(BRAND_THEME_STORAGE_KEY, resolved.brandTheme);
      localStorage.setItem(LOCALE_STORAGE_KEY, optimistic.appearance.locale);
    } catch {
      // ignore
    }
    set({
      settings: optimistic,
      theme: resolved.theme,
      brandTheme: resolved.brandTheme,
      themePreference: optimistic.appearance.theme,
      locale: optimistic.appearance.locale
    });

    try {
      const saved = await getDesktopClient().settingsUpdate({ patch });
      const savedResolved = applySettingsToDom(saved);
      set({
        settings: saved,
        theme: savedResolved.theme,
        brandTheme: savedResolved.brandTheme,
        themePreference: saved.appearance.theme,
        locale: saved.appearance.locale
      });
    } catch (err) {
      if (opts?.throwOnError) {
        applySettingsToDom(prevSettings);
        try {
          localStorage.setItem(THEME_STORAGE_KEY, prevSettings.appearance.theme);
          localStorage.setItem(BRAND_THEME_STORAGE_KEY, prevResolved.brandTheme);
          localStorage.setItem(LOCALE_STORAGE_KEY, prevSettings.appearance.locale);
        } catch {
          // ignore
        }
        set({
          settings: prevSettings,
          theme: prevResolved.theme,
          brandTheme: prevResolved.brandTheme,
          themePreference: prevSettings.appearance.theme,
          locale: prevSettings.appearance.locale
        });
        throw err;
      }
      // 桥接未就绪时保留本地已应用的视图设置
    }
  },

  setTheme: (theme) => {
    void get().updateSettings({ appearance: { theme } });
  },

  setBrandTheme: (brandTheme) => {
    const theme: ThemePreference = brandTheme === "obsidian" ? "dark" : "light";
    void get().updateSettings({ appearance: { brandTheme, theme } });
  },

  toggleTheme: () => {
    const order: BrandThemeId[] = ["obsidian", "celadon", "atelier"];
    const idx = order.indexOf(get().brandTheme);
    const next = order[(idx + 1) % order.length];
    get().setBrandTheme(next);
  },

  setLocale: (locale) => {
    void get().updateSettings({ appearance: { locale } });
  },

  toggleLocale: () => {
    const next: Locale = get().locale === "zh" ? "en" : "zh";
    void get().updateSettings({ appearance: { locale: next } });
  },

  setVerbosity: (verbosity) => {
    try {
      localStorage.setItem(VERBOSITY_STORAGE_KEY, verbosity);
    } catch {
      // ignore
    }
    set({ verbosity });
  },

  cycleVerbosity: () => {
    const order: VerbosityMode[] = ["normal", "verbose", "summary"];
    const idx = order.indexOf(get().verbosity);
    get().setVerbosity(order[(idx + 1) % order.length]);
  },

  setExecutionEnv: (executionEnv) => {
    set((state) => {
      const sid = state.activeSessionId;
      return {
        executionEnv,
        ...(sid
          ? {
              sessionMeta: {
                ...state.sessionMeta,
                [sid]: {
                  ...state.sessionMeta[sid],
                  env: executionEnv
                }
              }
            }
          : {})
      };
    });
    const sid = get().activeSessionId;
    if (sid) {
      void getDesktopClient()
        .sessionMetaUpdate({ sessionId: sid, patch: { env: executionEnv } })
        .then((sessionMeta) => set({ sessionMeta }))
        .catch(() => undefined);
    }
  },
  setSelectedSshHost: (selectedSshHost) => {
    set((state) => {
      const sid = state.activeSessionId;
      return {
        selectedSshHost,
        ...(sid
          ? {
              sessionMeta: {
                ...state.sessionMeta,
                [sid]: {
                  ...state.sessionMeta[sid],
                  sshHost: selectedSshHost ?? undefined
                }
              }
            }
          : {})
      };
    });
    const sid = get().activeSessionId;
    if (sid) {
      void getDesktopClient()
        .sessionMetaUpdate({
          sessionId: sid,
          patch: { sshHost: selectedSshHost ?? "" }
        })
        .then((sessionMeta) => set({ sessionMeta }))
        .catch(() => undefined);
    }
  },
  refreshSshHosts: async () => {
    const sshHosts = await getDesktopClient()
      .sshHostsList()
      .catch(() => [] as SshHostEntry[]);
    set((state) => ({
      sshHosts,
      selectedSshHost:
        state.selectedSshHost && sshHosts.some((h) => h.alias === state.selectedSshHost)
          ? state.selectedSshHost
          : sshHosts[0]?.alias ?? null
    }));
  },

  togglePane: (pane) => {
    const isCurrentlyOpen = get().openPanes.includes(pane);
    if (isCurrentlyOpen) {
      get().closePane(pane);
    } else {
      get().openPane(pane);
    }
  },

  openPane: (pane, opts) => {
    let shouldAddTerminal = false;
    let shouldRefreshGit = false;

    set((state) => {
      if (pane === "terminal" && state.terminalTabs.length === 0) {
        shouldAddTerminal = true;
      }
      if (pane === "diff" && !state.gitDiff && state.cwd) {
        shouldRefreshGit = true;
      }
      const nextMinimized = state.minimizedPanes.filter((p) => p !== pane);
      if (nextMinimized.length !== state.minimizedPanes.length) {
        persistMinimizedPanes(nextMinimized);
      }
      const nextLayout = insertPane(state.paneLayout, pane, opts);
      if (nextLayout !== state.paneLayout) {
        persistPaneLayout(nextLayout);
      }
      return {
        paneLayout: nextLayout,
        openPanes: collectPanes(nextLayout),
        minimizedPanes: nextMinimized,
        maximizedPane: state.maximizedPane && state.maximizedPane !== pane ? null : state.maximizedPane
      };
    });

    if (shouldAddTerminal) {
      get().addTerminalTab();
    }
    if (shouldRefreshGit) {
      void get().refreshGit();
    }
  },

  closePane: (pane) => {
    const tabsToKill = pane === "terminal" ? [...get().terminalTabs] : [];
    set((state) => {
      const nextLayout = removeSplitLayoutPane(state.paneLayout, pane);
      persistPaneLayout(nextLayout);
      const nextMinimized = state.minimizedPanes.filter((p) => p !== pane);
      if (nextMinimized.length !== state.minimizedPanes.length) {
        persistMinimizedPanes(nextMinimized);
      }
      return {
        paneLayout: nextLayout,
        openPanes: collectPanes(nextLayout),
        minimizedPanes: nextMinimized,
        maximizedPane: state.maximizedPane === pane ? null : state.maximizedPane,
        ...(pane === "terminal"
          ? { terminalTabs: [], activeTerminalTabId: null, terminalOpen: false }
          : {})
      };
    });
    if (tabsToKill.length > 0) {
      const api = getDesktopClient();
      for (const tab of tabsToKill) {
        if (tab.ptyId) {
          void api.ptyKill({ id: tab.ptyId }).catch(() => undefined);
        }
      }
    }
  },

  minimizePane: (pane) => {
    set((state) => {
      const nextLayout = removeSplitLayoutPane(state.paneLayout, pane);
      persistPaneLayout(nextLayout);
      const nextMinimized = state.minimizedPanes.includes(pane)
        ? state.minimizedPanes
        : [...state.minimizedPanes, pane];
      persistMinimizedPanes(nextMinimized);
      return {
        paneLayout: nextLayout,
        openPanes: collectPanes(nextLayout),
        minimizedPanes: nextMinimized,
        maximizedPane: state.maximizedPane === pane ? null : state.maximizedPane
      };
    });
  },

  restoreMinimizedPane: (pane) => {
    get().openPane(pane);
  },

  movePane: (sourcePane, targetPane, zone) => {
    set((state) => {
      const nextLayout = moveSplitLayoutPane(state.paneLayout, sourcePane, targetPane, zone);
      if (nextLayout === state.paneLayout) return state;
      persistPaneLayout(nextLayout);
      return {
        paneLayout: nextLayout,
        openPanes: collectPanes(nextLayout)
      };
    });
  },

  setSplitRatio: (splitId, ratio, persist = false) => {
    set((state) => {
      const nextLayout = updateSplitLayoutRatio(state.paneLayout, splitId, ratio);
      if (nextLayout === state.paneLayout) return state;
      if (persist) {
        persistPaneLayout(nextLayout);
      }
      return {
        paneLayout: nextLayout
      };
    });
  },

  commitPaneLayout: () => {
    persistPaneLayout(get().paneLayout);
  },

  togglePaneSplitDirection: (pane) => {
    set((state) => {
      const nextLayout = toggleParentSplitDirection(state.paneLayout, pane);
      if (nextLayout === state.paneLayout) return state;
      persistPaneLayout(nextLayout);
      return {
        paneLayout: nextLayout,
        openPanes: collectPanes(nextLayout)
      };
    });
  },

  resetPaneLayout: () => {
    set((state) => {
      const nextLayout = buildResetPaneLayout(state.openPanes);
      persistPaneLayout(nextLayout);
      return {
        paneLayout: nextLayout,
        openPanes: collectPanes(nextLayout),
        maximizedPane: null
      };
    });
  },

  setSplitCompareRatio: (ratio) => set({ splitCompareRatio: clampRatio(ratio, 0.2, 0.8) }),

  setMaximizedPane: (maximizedPane) => set({ maximizedPane }),

  // Legacy panel setters retained until old components are deleted
  setRightPanelOpen: (rightPanelOpen) => set({ rightPanelOpen }),
  setRightPanelWidth: (rightPanelWidth) =>
    set({ rightPanelWidth: Math.max(320, Math.min(780, rightPanelWidth)) }),
  setRightTab: (rightTab) => set({ rightTab, rightPanelOpen: true }),
  setTerminalOpen: (terminalOpen) => {
    const tabs = get().terminalTabs;
    set({ terminalOpen });
    if (terminalOpen && tabs.length === 0) {
      get().addTerminalTab();
    }
  },
  setTerminalHeight: (terminalHeight) =>
    set({ terminalHeight: Math.max(150, Math.min(520, terminalHeight)) }),
  openFilePreview: async (relPath) => {
    await get().openFileEditor(relPath);
  },

  refreshProjects: async () => {
    const registeredProjects = await getDesktopClient()
      .projectsList()
      .catch(() => get().registeredProjects);
    set((state) => {
      const keepSelected =
        state.settingsSelectedProject &&
        registeredProjects.some((p) => p.path === state.settingsSelectedProject);
      return {
        registeredProjects,
        settingsSelectedProject: keepSelected
          ? state.settingsSelectedProject
          : registeredProjects[0]?.path ?? state.settingsSelectedProject
      };
    });
  },

  addProject: async (projectPath, name) => {
    const res = await getDesktopClient().projectsAdd({
      ...(projectPath ? { path: projectPath } : {}),
      ...(name ? { name } : {})
    });
    set((state) => ({
      registeredProjects: res.projects,
      settingsSelectedProject: res.project?.path ?? state.settingsSelectedProject
    }));
    return res.project;
  },

  updateProject: async (projectPath, patch) => {
    const registeredProjects = await getDesktopClient().projectsUpdate({
      projectPath,
      ...patch
    });
    set({ registeredProjects });
  },

  removeProject: async (projectPath) => {
    const registeredProjects = await getDesktopClient().projectsRemove({ projectPath });
    set((state) => ({
      registeredProjects,
      settingsSelectedProject:
        state.settingsSelectedProject === projectPath
          ? registeredProjects[0]?.path ?? null
          : state.settingsSelectedProject
    }));
  },

  switchWorkspace: async (nextCwd) => {
    const trimmed = nextCwd.trim();
    if (!trimmed) return;
    const epoch = ++workspaceEpoch;
    gitRefreshEpoch++;
    fileTreeRefreshEpoch++;
    governanceRefreshEpoch++;
    sessionSelectEpoch++;
    const prevRecent = get().recentWorkspaces.filter((p) => p !== trimmed);
    set({
      cwd: trimmed,
      activeSessionCwd: trimmed,
      recentWorkspaces: [trimmed, ...prevRecent].slice(0, 8),
      previewFile: null,
      activeEditorPath: null
    });
    await getDesktopClient()
      .switchWorkspace?.({ cwd: trimmed })
      .catch(() => undefined);
    if (workspaceEpoch !== epoch) return;
    await Promise.all([get().refreshWorkspace(trimmed), get().refreshProjects()]);
    if (workspaceEpoch !== epoch) return;

    try {
      const projCfg = await getDesktopClient().projectConfigGet({ projectPath: trimmed });
      if (workspaceEpoch !== epoch) return;
      if (projCfg.defaultPermissionMode) {
        const sandboxed = Boolean(get().bootstrap?.sandboxed);
        if (projCfg.defaultPermissionMode !== "bypass" || sandboxed) {
          await get().setPermissionMode(projCfg.defaultPermissionMode);
        }
      }
      if (projCfg.defaultProvider && projCfg.defaultModel) {
        const matched = get().models.find(
          (m) => m.provider === projCfg.defaultProvider && m.id === projCfg.defaultModel
        );
        if (matched) {
          set({ activeModel: { provider: matched.provider, id: matched.id } });
        }
      }
    } catch {
      // ignore missing/invalid per-project overrides during switch
    }
  },

  pickWorkspaceDirectory: async () => {
    const api = getDesktopClient();
    const chosen = await api.pickDirectory();
    if (chosen) {
      await get().switchWorkspace(chosen);
    }
  },

  refreshWorkspace: async (targetCwd) => {
    const cwd = targetCwd ?? get().cwd;
    if (!cwd) return;
    const epoch = workspaceEpoch;
    const api = getDesktopClient();

    set({ treeLoading: true });
    await Promise.all([
      get().refreshGit(cwd),
      get().refreshFileTree(cwd),
      api
        .sessionsList({ cwd })
        .then(async (sessions) => {
          if (workspaceEpoch !== epoch || get().cwd !== cwd) return;
          set({ sessions });

          // 根据设置自动归档超时非活跃、未运行、非置顶会话
          const archivePolicy = get().settings.code.archiveInactiveSessions;
          const daysLimit =
            archivePolicy === "7d" ? 7 : archivePolicy === "14d" ? 14 : archivePolicy === "30d" ? 30 : 0;
          if (daysLimit > 0) {
            const cutoffMs = Date.now() - daysLimit * 86_400_000;
            const metaMap = get().sessionMeta;
            const stale = sessions.filter((s) => {
              if (s.isRunning) return false;
              const meta = metaMap[s.id];
              if (meta?.pinned || meta?.archived) return false;
              const ts = Date.parse(s.updatedAt);
              return Number.isFinite(ts) && ts < cutoffMs;
            });
            for (const s of stale.slice(0, 12)) {
              void get().archiveSession(s.id, true);
            }
          }

          const currentActive = get().activeSessionId;
          const stillExists = currentActive && sessions.some((s) => s.id === currentActive);
          if (!stillExists && sessions.length > 0) {
            await get().selectSession(sessions[0]);
          }
        })
        .catch(() => undefined),
      api
        .commandsList({ cwd })
        .then((slashCommands) => {
          if (workspaceEpoch !== epoch || get().cwd !== cwd) return;
          set({ slashCommands });
        })
        .catch(() => undefined),
      api
        .previewState({ cwd })
        .then((previewState) => {
          if (workspaceEpoch !== epoch || get().cwd !== cwd) return;
          set({ previewState });
        })
        .catch(() => undefined),
      get().refreshScheduled(cwd),
      get().refreshGovernance(cwd)
    ]);
  },

  refreshGit: async (targetCwd) => {
    const cwd = targetCwd ?? get().cwd;
    if (!cwd) return;
    const wEpoch = workspaceEpoch;
    const gEpoch = ++gitRefreshEpoch;
    const api = getDesktopClient();
    const [gitStatus, gitDiff, worktrees] = await Promise.all([
      api.gitStatus({ cwd }).catch(() => null),
      api.gitDiff({ cwd }).catch(() => null),
      api.gitWorktrees({ cwd }).catch(() => [] as GitWorktreeInfo[])
    ]);
    if (workspaceEpoch !== wEpoch || gitRefreshEpoch !== gEpoch || get().cwd !== cwd) return;
    set({ gitStatus, gitDiff, worktrees });
  },

  refreshFileTree: async (targetCwd) => {
    const cwd = targetCwd ?? get().cwd;
    if (!cwd) return;
    const wEpoch = workspaceEpoch;
    const fEpoch = ++fileTreeRefreshEpoch;
    const api = getDesktopClient();
    set({ treeLoading: true });
    try {
      const fileTree = await api.fsTree({ root: cwd, depth: 3 });
      if (workspaceEpoch !== wEpoch || fileTreeRefreshEpoch !== fEpoch || get().cwd !== cwd) return;
      set({ fileTree, treeLoading: false });
    } catch {
      if (workspaceEpoch !== wEpoch || fileTreeRefreshEpoch !== fEpoch) return;
      set({ treeLoading: false });
    }
  },

  refreshGovernance: async (targetCwd) => {
    const cwd = targetCwd ?? get().cwd;
    if (!cwd) return;
    const wEpoch = workspaceEpoch;
    const govEpoch = ++governanceRefreshEpoch;
    const api = getDesktopClient();
    const [harnessSnapshot, memoryStats, memoryGraph, approvals, companionOverview] =
      await Promise.all([
        api.harnessSnapshot({ cwd }).catch(() => null),
        api.memoryStats({ cwd }).catch(() => null),
        api.memoryGraph({ cwd, limit: 36 }).catch(() => null),
        api.approvalsList({ cwd }).catch(() => [] as ApprovalItem[]),
        api.companionOverview({ cwd }).catch(() => null)
      ]);
    if (workspaceEpoch !== wEpoch || governanceRefreshEpoch !== govEpoch || get().cwd !== cwd) return;
    set({ harnessSnapshot, memoryStats, memoryGraph, approvals, companionOverview });
  },

  openFileEditor: async (relPath) => {
    const cwd = get().cwd;
    if (!cwd || !relPath) return;
    const api = getDesktopClient();

    if (get().sidebarView !== "sessions") {
      get().setSidebarView("sessions");
    }
    if (get().topMode !== "code") {
      get().setTopMode("code");
    }
    get().openPane("files");
    set({
      previewFileLoading: true,
      activeEditorPath: relPath,
      rightPanelOpen: true,
      rightTab: "file"
    });

    try {
      const previewFile = await api.fsRead({ root: cwd, relPath, maxBytes: 512 * 1024 });
      set((state) => {
        const keepDirty = Boolean(state.editorDirty[previewFile.relPath]);
        return {
          previewFile,
          previewFileLoading: false,
          activeEditorPath: previewFile.relPath,
          editorDrafts: keepDirty
            ? state.editorDrafts
            : {
                ...state.editorDrafts,
                [previewFile.relPath]: previewFile.content
              }
        };
      });
    } catch {
      set({ previewFileLoading: false });
    }
  },

  setEditorDraft: (relPath, content) => {
    set((state) => ({
      editorDrafts: {
        ...state.editorDrafts,
        [relPath]: content
      },
      editorDirty: {
        ...state.editorDirty,
        [relPath]: true
      }
    }));
  },

  saveFileEditor: async (relPath) => {
    const cwd = get().cwd;
    const content = get().editorDrafts[relPath];
    if (!cwd || !relPath || typeof content !== "string") return false;
    const api = getDesktopClient();
    set({ editorSaving: true });
    try {
      await api.fsWrite({ root: cwd, relPath, content });
      set((state) => ({
        editorSaving: false,
        editorDirty: {
          ...state.editorDirty,
          [relPath]: false
        },
        previewFile:
          state.previewFile && state.previewFile.relPath === relPath
            ? { ...state.previewFile, content }
            : state.previewFile
      }));
      void get().refreshGit(cwd);
      return true;
    } catch (err) {
      set({
        editorSaving: false,
        permissionNotice: err instanceof Error ? err.message : String(err)
      });
      return false;
    }
  },

  discardGitFile: async (filePath) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const api = getDesktopClient();
    await api.gitDiscard({ cwd, filePath });
    if (get().cwd === cwd) {
      await get().refreshGit(cwd);
    }
  },

  discardGitHunk: async (params) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const api = getDesktopClient();
    await api.gitDiscardHunk({
      cwd,
      filePath: params.filePath,
      hunkIndex: params.hunkIndex,
      oldStart: params.oldStart,
      newStart: params.newStart,
      staged: params.staged
    });
    if (get().cwd !== cwd) return;
    await get().refreshGit(cwd);

    // 若当前编辑器正打开该文件且无未保存草稿，同步刷新编辑器预览内容
    const normTarget = params.filePath.replace(/\\/g, "/");
    const activePath = get().activeEditorPath;
    if (
      activePath &&
      activePath.replace(/\\/g, "/") === normTarget &&
      !get().editorDirty[activePath]
    ) {
      try {
        const refreshed = await api.fsRead({ root: cwd, relPath: activePath, maxBytes: 512 * 1024 });
        if (get().cwd === cwd) {
          set((state) => ({
            previewFile: refreshed,
            editorDrafts: state.editorDirty[refreshed.relPath]
              ? state.editorDrafts
              : {
                  ...state.editorDrafts,
                  [refreshed.relPath]: refreshed.content
                }
          }));
        }
      } catch {
        // ignore background preview refresh failure
      }
    }
  },

  createWorktree: async (branch, includeSync = true) => {
    const cwd = get().cwd;
    if (!cwd || !branch.trim()) return;
    const api = getDesktopClient();
    await api.gitWorktreeCreate({ cwd, branch: branch.trim(), includeSync });
    if (get().cwd === cwd) {
      await get().refreshGit(cwd);
    }
  },

  removeWorktree: async (worktreePath, force = false) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const api = getDesktopClient();
    await api.gitWorktreeRemove({ cwd, worktreePath, force });
    if (get().cwd === cwd) {
      await get().refreshGit(cwd);
    }
  },

  selectSession: async (session, opts) => {
    const api = getDesktopClient();

    if (opts?.split) {
      if (session.id === get().activeSessionId) return;
      set((state) => {
        const nextLayout = insertPane(state.paneLayout, "chat");
        if (nextLayout !== state.paneLayout) {
          persistPaneLayout(nextLayout);
        }
        return {
          splitSessionId: session.id,
          topMode: "code",
          sidebarView: "sessions",
          paneLayout: nextLayout,
          openPanes: collectPanes(nextLayout)
        };
      });

      try {
        const detail = await api.sessionsRead({
          sessionPath: session.path,
          permissionMode: session.permissionMode
        });
        if (get().splitSessionId !== detail.session.id) return;
        set((state) => ({
          messagesBySession: {
            ...state.messagesBySession,
            [detail.session.id]: detail.messages
          }
        }));
      } catch {
        // ignore read errors on split compare
      }
      return;
    }

    const wEpoch = workspaceEpoch;
    const sEpoch = ++sessionSelectEpoch;

    set((state) => {
      const meta = state.sessionMeta[session.id];
      return {
        activeSessionId: session.id,
        activeSessionPath: session.path,
        activeSessionCwd: session.cwd || state.cwd,
        splitSessionId: state.splitSessionId === session.id ? null : state.splitSessionId,
        sidebarView: "sessions",
        permissionMode: session.permissionMode ?? state.permissionMode,
        executionEnv: meta?.env ?? state.executionEnv,
        selectedSshHost: meta?.sshHost ?? state.selectedSshHost
      };
    });

    if (!opts?.keepWorkspace && session.cwd && session.cwd !== get().cwd) {
      const swEpoch = ++workspaceEpoch;
      gitRefreshEpoch++;
      fileTreeRefreshEpoch++;
      governanceRefreshEpoch++;
      set({ cwd: session.cwd });
      await api.switchWorkspace?.({ cwd: session.cwd }).catch(() => undefined);
      if (workspaceEpoch !== swEpoch || sessionSelectEpoch !== sEpoch || get().activeSessionId !== session.id) {
        return;
      }
      void get().refreshGit(session.cwd);
      void get().refreshFileTree(session.cwd);
      void get().refreshScheduled(session.cwd);
    }

    try {
      const detail = await api.sessionsRead({
        sessionPath: session.path,
        permissionMode: session.permissionMode
      });
      if (
        (session.cwd === get().cwd ? false : workspaceEpoch !== wEpoch) ||
        sessionSelectEpoch !== sEpoch ||
        get().activeSessionId !== session.id
      ) {
        return;
      }
      set((state) => ({
        messagesBySession: {
          ...state.messagesBySession,
          [detail.session.id]: detail.messages
        },
        activeModel: detail.model ?? state.activeModel,
        thinkingLevel: detail.thinkingLevel ?? state.thinkingLevel,
        permissionMode: detail.session.permissionMode ?? state.permissionMode
      }));
    } catch {
      // keep existing optimistic messages if read fails
    }
  },

  setSplitSessionId: (splitSessionId) => {
    set({ splitSessionId });
    if (!splitSessionId) return;
    const existing = get().messagesBySession[splitSessionId];
    if (existing) return;
    const target = get().sessions.find((s) => s.id === splitSessionId);
    if (!target) return;
    void getDesktopClient()
      .sessionsRead({
        sessionPath: target.path,
        permissionMode: target.permissionMode
      })
      .then((detail) => {
        if (get().splitSessionId !== detail.session.id) return;
        set((state) => ({
          messagesBySession: {
            ...state.messagesBySession,
            [detail.session.id]: detail.messages
          }
        }));
      })
      .catch(() => undefined);
  },

  setSessionFilter: (sessionFilter) => set({ sessionFilter }),
  setSessionGroupBy: (sessionGroupBy) => set({ sessionGroupBy }),

  pinSession: async (sessionId, pinned) => {
    const current = Boolean(get().sessionMeta[sessionId]?.pinned);
    const nextPinned = typeof pinned === "boolean" ? pinned : !current;
    set((state) => ({
      sessionMeta: {
        ...state.sessionMeta,
        [sessionId]: {
          ...state.sessionMeta[sessionId],
          pinned: nextPinned
        }
      }
    }));
    try {
      const updated = await getDesktopClient().sessionMetaUpdate({
        sessionId,
        patch: { pinned: nextPinned }
      });
      set({ sessionMeta: updated });
    } catch {
      // retain optimistic update
    }
  },

  archiveSession: async (sessionId, archived) => {
    const current = Boolean(get().sessionMeta[sessionId]?.archived);
    const nextArchived = typeof archived === "boolean" ? archived : !current;
    set((state) => ({
      splitSessionId: nextArchived && state.splitSessionId === sessionId ? null : state.splitSessionId,
      sessionMeta: {
        ...state.sessionMeta,
        [sessionId]: {
          ...state.sessionMeta[sessionId],
          archived: nextArchived
        }
      }
    }));
    try {
      const updated = await getDesktopClient().sessionMetaUpdate({
        sessionId,
        patch: { archived: nextArchived }
      });
      set({ sessionMeta: updated });
    } catch {
      // retain optimistic update
    }
  },

  renameSession: async (sessionId, customName) => {
    const trimmed = customName.trim();
    set((state) => ({
      sessionMeta: {
        ...state.sessionMeta,
        [sessionId]: {
          ...state.sessionMeta[sessionId],
          customName: trimmed || undefined
        }
      }
    }));
    try {
      const updated = await getDesktopClient().sessionMetaUpdate({
        sessionId,
        patch: { customName: trimmed }
      });
      set({ sessionMeta: updated });
    } catch {
      // retain optimistic update
    }
  },

  createSession: async (opts) => {
    const cwd = opts?.cwd?.trim() || get().cwd;
    if (!cwd) return null;
    const api = getDesktopClient();
    const { executionEnv, selectedSshHost, permissionMode } = get();
    const detail = await api.sessionsCreate({
      cwd,
      isolatedWorktree: opts?.isolatedWorktree,
      branchName: opts?.branchName,
      permissionMode,
      executionEnv,
      ...(executionEnv === "ssh" && selectedSshHost ? { sshHost: selectedSshHost } : {})
    });

    set((state) => ({
      sessions: [detail.session, ...state.sessions.filter((s) => s.id !== detail.session.id)],
      activeSessionId: detail.session.id,
      activeSessionPath: detail.session.path,
      activeSessionCwd: detail.session.cwd || state.cwd,
      sidebarView: "sessions",
      messagesBySession: {
        ...state.messagesBySession,
        [detail.session.id]: detail.messages
      },
      activeModel: detail.model ?? state.activeModel,
      thinkingLevel: detail.thinkingLevel ?? state.thinkingLevel,
      cwd: detail.session.cwd || state.cwd
    }));

    if (opts?.isolatedWorktree) {
      await get().refreshWorkspace(detail.session.cwd || cwd);
    }

    return detail.session;
  },

  deleteSession: async (sessionId) => {
    const res = await getDesktopClient().sessionsDelete({ sessionIds: [sessionId] });
    if (!res.deletedIds.includes(sessionId)) {
      const reason = res.errors[0]?.error || "Failed to delete session";
      throw new Error(reason);
    }
    set((state) => {
      const nextMeta = { ...state.sessionMeta };
      delete nextMeta[sessionId];
      const nextMessages = { ...state.messagesBySession };
      delete nextMessages[sessionId];
      const isRemovingActive = state.activeSessionId === sessionId;
      return {
        sessions: state.sessions.filter((s) => s.id !== sessionId),
        sessionMeta: nextMeta,
        messagesBySession: nextMessages,
        activeSessionId: isRemovingActive ? null : state.activeSessionId,
        activeSessionPath: isRemovingActive ? null : state.activeSessionPath,
        activeSessionCwd: isRemovingActive ? state.cwd : state.activeSessionCwd,
        splitSessionId: state.splitSessionId === sessionId ? null : state.splitSessionId
      };
    });
    void get().refreshProjects();
  },

  createUnassignedSession: async () => {
    const api = getDesktopClient();
    const { permissionMode, executionEnv, selectedSshHost } = get();
    const detail = await api.sessionsCreateUnassigned({
      permissionMode,
      executionEnv,
      ...(executionEnv === "ssh" && selectedSshHost ? { sshHost: selectedSshHost } : {})
    });
    set((state) => ({
      activeSessionId: detail.session.id,
      activeSessionPath: detail.session.path,
      activeSessionCwd: detail.session.cwd || state.cwd,
      sidebarView: "sessions",
      settingsOpen: false,
      messagesBySession: {
        ...state.messagesBySession,
        [detail.session.id]: detail.messages
      },
      activeModel: detail.model ?? state.activeModel,
      thinkingLevel: detail.thinkingLevel ?? state.thinkingLevel
    }));
    return detail.session;
  },

  setPermissionMode: async (mode) => {
    const { bootstrap, cwd, activeSessionId, locale } = get();
    const sandboxed = Boolean(bootstrap?.sandboxed);
    if (mode === "bypass" && !sandboxed) {
      set({ permissionNotice: translate(locale, "sandboxOnlyBypass") });
      return;
    }

    const api = getDesktopClient();
    try {
      const check = await api.setPermissionMode({
        sessionId: activeSessionId ?? "preview",
        cwd,
        mode
      });
      if (!check.ok) {
        set({ permissionNotice: check.reason || translate(locale, "sandboxOnlyBypass") });
        return;
      }
      set((state) => ({
        permissionMode: check.mode,
        permissionNotice: null,
        sessions: state.sessions.map((s) =>
          s.id === state.activeSessionId ? { ...s, permissionMode: check.mode } : s
        )
      }));
    } catch (err) {
      set({ permissionNotice: err instanceof Error ? err.message : String(err) });
    }
  },

  cyclePermissionMode: async () => {
    const { permissionMode, bootstrap } = get();
    const sandboxed = Boolean(bootstrap?.sandboxed);
    const available = PERMISSION_MODES.filter((m) => !m.requiresSandbox || sandboxed).map(
      (m) => m.id
    );
    const idx = available.indexOf(permissionMode);
    const next = available[(idx + 1) % available.length] ?? "default";
    await get().setPermissionMode(next);
  },

  clearPermissionNotice: () => set({ permissionNotice: null }),

  setComposerDraft: (composerDraft) => set({ composerDraft }),

  setComposerAttachments: (updater) => {
    set((state) => ({
      composerAttachments:
        typeof updater === "function" ? updater(state.composerAttachments) : updater
    }));
  },

  appendToComposer: (snippet) => {
    set((state) => {
      const cur = state.composerDraft;
      const sep = cur && !cur.endsWith("\n") && !cur.endsWith(" ") ? "\n" : "";
      return { composerDraft: `${cur}${sep}${snippet}` };
    });
  },

  sendPrompt: async (text, overrideComments, opts) => {
    const trimmed = text.trim();
    const commentsToSend = overrideComments ?? get().reviewComments;
    const promptImages = opts?.images?.length ? opts.images : undefined;
    const displayAttachments = opts?.displayAttachments?.length ? opts.displayAttachments : undefined;
    const hasAttachments = Boolean(promptImages?.length || displayAttachments?.length || opts?.promptPrefix);
    if (!trimmed && commentsToSend.length === 0 && !hasAttachments) return;

    const api = getDesktopClient();
    let sessionId = get().activeSessionId;
    let sessionPath = get().activeSessionPath;

    if (!sessionId) {
      const created = await get().createSession();
      if (!created) return;
      sessionId = created.id;
      sessionPath = created.path;
    }

    const activeSessionRecord = get().sessions.find((s) => s.id === sessionId);
    const cwd = activeSessionRecord?.cwd || get().activeSessionCwd || get().cwd;
    const permissionMode = get().permissionMode;
    const displayText =
      trimmed ||
      (hasAttachments
        ? get().locale === "zh"
          ? "请查看附加内容。"
          : "Please review the attached items."
        : get().locale === "zh"
          ? "请处理以下行内代码评审意见："
          : "Please address the following inline review comments:");
    const userMessage: ChatMessage = {
      id: makeLocalId("user"),
      role: "user",
      text: displayText,
      reviewComments: commentsToSend.length > 0 ? commentsToSend : undefined,
      attachments: displayAttachments,
      timestamp: Date.now()
    };

    set((state) => ({
      messagesBySession: {
        ...state.messagesBySession,
        [sessionId!]: [...(state.messagesBySession[sessionId!] ?? []), userMessage]
      },
      sessions: state.sessions.map((s) =>
        s.id === sessionId
          ? {
              ...s,
              isRunning: true,
              messageCount: s.messageCount + 1,
              firstMessage: s.firstMessage || userMessage.text,
              updatedAt: new Date().toISOString()
            }
          : s
      ),
      reviewComments: overrideComments ? state.reviewComments : []
    }));

    try {
      const { activeModel, thinkingLevel, executionEnv, selectedSshHost, sessionMeta } = get();
      const meta = sessionId ? sessionMeta[sessionId] : undefined;
      const effectiveEnv = meta?.env ?? executionEnv;
      const effectiveSshHost =
        effectiveEnv === "ssh" ? meta?.sshHost || selectedSshHost || undefined : undefined;
      const outgoingMessage = opts?.promptPrefix
        ? `${opts.promptPrefix}\n\n${displayText}`
        : displayText;
      const result = await api.agentSend({
        sessionId,
        cwd,
        sessionFile: sessionPath ?? undefined,
        message: outgoingMessage,
        permissionMode,
        reviewComments: commentsToSend.length > 0 ? commentsToSend : undefined,
        ...(promptImages ? { images: promptImages } : {}),
        ...(activeModel ? { model: { provider: activeModel.provider, modelId: activeModel.id } } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        executionEnv: effectiveEnv,
        ...(effectiveSshHost ? { sshHost: effectiveSshHost } : {})
      });

      if (!result.accepted) {
        const noticeMsg: ChatMessage = {
          id: makeLocalId("sys"),
          role: "system",
          text: result.disposition || "Request was rejected by policy.",
          timestamp: Date.now()
        };
        set((state) => ({
          messagesBySession: {
            ...state.messagesBySession,
            [sessionId!]: [...(state.messagesBySession[sessionId!] ?? []), noticeMsg]
          },
          sessions: state.sessions.map((s) =>
            s.id === sessionId ? { ...s, isRunning: false } : s
          )
        }));
      }
    } catch (err) {
      const errMsg: ChatMessage = {
        id: makeLocalId("err"),
        role: "system",
        text: err instanceof Error ? err.message : String(err),
        timestamp: Date.now()
      };
      set((state) => ({
        messagesBySession: {
          ...state.messagesBySession,
          [sessionId!]: [...(state.messagesBySession[sessionId!] ?? []), errMsg]
        },
        sessions: state.sessions.map((s) =>
          s.id === sessionId ? { ...s, isRunning: false } : s
        )
      }));
    }
  },

  abortAgent: async () => {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    await getDesktopClient().agentAbort({ sessionId });
    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.id === sessionId ? { ...s, isRunning: false } : s
      )
    }));
  },

  compactSession: async () => {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    await getDesktopClient().agentCompact({ sessionId });
  },

  setModel: async (provider, modelId) => {
    set({ activeModel: { provider, id: modelId } });
    const sessionId = get().activeSessionId;
    if (sessionId) {
      try {
        await getDesktopClient().agentSetModel({ sessionId, provider, modelId });
      } catch (err) {
        set({ permissionNotice: err instanceof Error ? err.message : String(err) });
      }
    }
  },

  refreshModels: async () => {
    try {
      const models = await getDesktopClient().modelsList();
      set((state) => ({
        models,
        activeModel: state.activeModel ?? (models[0] ? { provider: models[0].provider, id: models[0].id } : null)
      }));
    } catch {
      // ignore refresh failures
    }
  },

  setThinkingLevel: async (level) => {
    set({ thinkingLevel: level });
    const sessionId = get().activeSessionId;
    if (sessionId) {
      try {
        await getDesktopClient().agentSetThinkingLevel({ sessionId, level });
      } catch (err) {
        set({ permissionNotice: err instanceof Error ? err.message : String(err) });
      }
    }
  },

  handleAgentEvent: (event) => {
    const { sessionId } = event;

    set((state) => {
      const prevMessages = state.messagesBySession[sessionId] ?? [];
      let nextMessages = prevMessages;
      let nextSessions = state.sessions;
      let nextApprovals = state.approvals;

      switch (event.type) {
        case "status": {
          nextSessions = state.sessions.map((s) =>
            s.id === sessionId ? { ...s, isRunning: event.isRunning } : s
          );
          if (!event.isRunning) {
            nextMessages = prevMessages.map((m) =>
              m.streaming ? { ...m, streaming: false } : m
            );
          }
          break;
        }
        case "message_start": {
          const exists = prevMessages.some((m) => m.id === event.messageId);
          if (!exists) {
            const settled = prevMessages.map((m) =>
              m.streaming ? { ...m, streaming: false } : m
            );
            nextMessages = [
              ...settled,
              {
                id: event.messageId,
                role: "assistant",
                text: "",
                thinking: "",
                tools: [],
                timestamp: Date.now(),
                streaming: true,
                modelLabel: event.modelLabel
              }
            ];
          }
          break;
        }
        case "text_delta": {
          const idx = prevMessages.findIndex((m) => m.id === event.messageId);
          if (idx === -1) {
            nextMessages = [
              ...prevMessages,
              {
                id: event.messageId,
                role: "assistant",
                text: event.delta,
                timestamp: Date.now(),
                streaming: true
              }
            ];
          } else {
            nextMessages = prevMessages.map((m, i) =>
              i === idx ? { ...m, text: `${m.text}${event.delta}`, streaming: true } : m
            );
          }
          break;
        }
        case "thinking_delta": {
          const idx = prevMessages.findIndex((m) => m.id === event.messageId);
          if (idx === -1) {
            nextMessages = [
              ...prevMessages,
              {
                id: event.messageId,
                role: "assistant",
                text: "",
                thinking: event.delta,
                timestamp: Date.now(),
                streaming: true
              }
            ];
          } else {
            nextMessages = prevMessages.map((m, i) =>
              i === idx
                ? { ...m, thinking: `${m.thinking ?? ""}${event.delta}`, streaming: true }
                : m
            );
          }
          break;
        }
        case "tool_start": {
          const toolWithStart: ToolExecutionCard = {
            ...event.tool,
            startedAt: event.tool.startedAt ?? Date.now()
          };
          const idx = prevMessages.findIndex((m) => m.id === event.messageId);
          if (idx === -1) {
            nextMessages = [
              ...prevMessages,
              {
                id: event.messageId,
                role: "assistant",
                text: "",
                tools: [toolWithStart],
                timestamp: Date.now(),
                streaming: true
              }
            ];
          } else {
            nextMessages = prevMessages.map((m, i) => {
              if (i !== idx) return m;
              const tools = m.tools ?? [];
              const existing = tools.some((t) => t.id === toolWithStart.id);
              return {
                ...m,
                streaming: true,
                tools: existing
                  ? tools.map((t) => (t.id === toolWithStart.id ? toolWithStart : t))
                  : [...tools, toolWithStart]
              };
            });
          }
          break;
        }
        case "tool_update": {
          if (!event.output) break;
          nextMessages = prevMessages.map((m) => {
            if (m.id !== event.messageId || !m.tools) return m;
            return {
              ...m,
              tools: m.tools.map((t) =>
                t.id === event.toolId ? { ...t, output: event.output } : t
              )
            };
          });
          break;
        }
        case "tool_end": {
          nextMessages = prevMessages.map((m) => {
            if (m.id !== event.messageId || !m.tools) return m;
            return {
              ...m,
              tools: m.tools.map((t) =>
                t.id === event.toolId
                  ? {
                      ...t,
                      status: event.status,
                      output: event.output && event.output.length > 0 ? event.output : t.output,
                      durationMs: event.durationMs ?? t.durationMs
                    }
                  : t
              )
            };
          });
          break;
        }
        case "message_end": {
          nextMessages = prevMessages.map((m) =>
            m.id === event.messageId
              ? {
                  ...m,
                  streaming: Boolean(event.expectingTools),
                  planPending: event.planPending ?? m.planPending
                }
              : m
          );
          break;
        }
        case "error": {
          nextMessages = [
            ...prevMessages.map((m) => (m.streaming ? { ...m, streaming: false } : m)),
            {
              id: makeLocalId("err"),
              role: "system",
              text: event.message,
              timestamp: Date.now()
            }
          ];
          nextSessions = state.sessions.map((s) =>
            s.id === sessionId ? { ...s, isRunning: false } : s
          );
          break;
        }
        case "system_notice": {
          nextMessages = [
            ...prevMessages,
            {
              id: makeLocalId("notice"),
              role: "system",
              text: event.message,
              timestamp: Date.now()
            }
          ];
          break;
        }
        case "approval_requested": {
          const exists = state.approvals.some((a) => a.id === event.approval.id);
          nextApprovals = exists
            ? state.approvals.map((a) => (a.id === event.approval.id ? event.approval : a))
            : [event.approval, ...state.approvals];
          break;
        }
        case "approval_resolved": {
          nextApprovals = state.approvals.filter((a) => a.id !== event.id);
          break;
        }
        case "agent_end": {
          nextMessages = prevMessages.map((m) =>
            m.streaming ? { ...m, streaming: false } : m
          );
          break;
        }
      }

      return {
        messagesBySession: {
          ...state.messagesBySession,
          [sessionId]: nextMessages
        },
        sessions: nextSessions,
        ...(nextApprovals !== state.approvals ? { approvals: nextApprovals } : {})
      };
    });

    const currentSettings = get().settings;
    const isUnfocused =
      typeof document !== "undefined" &&
      (!document.hasFocus() || document.visibilityState === "hidden");

    if (
      currentSettings.notifications.enabled &&
      (event.type === "agent_end" ||
        event.type === "approval_requested" ||
        event.type === "error")
    ) {
      const eventKey =
        event.type === "agent_end"
          ? "agentCompleted"
          : event.type === "approval_requested"
            ? "approvalRequested"
            : "agentError";
      const eventEnabled = currentSettings.notifications.events[eventKey];
      if (eventEnabled && (!currentSettings.notifications.onlyWhenUnfocused || isUnfocused)) {
        if (
          currentSettings.notifications.soundEnabled &&
          currentSettings.notifications.soundPreset !== "none"
        ) {
          playNotificationSound(currentSettings.notifications.soundPreset);
        }
        const hasElectronBridge =
          typeof window !== "undefined" &&
          Boolean((window as unknown as { equaxisDesktop?: unknown }).equaxisDesktop);
        if (
          !hasElectronBridge &&
          currentSettings.notifications.nativeBanner &&
          typeof window !== "undefined" &&
          typeof window.Notification === "function" &&
          window.Notification.permission === "granted"
        ) {
          const title =
            event.type === "agent_end"
              ? "Equaxis · 任务已完成"
              : event.type === "approval_requested"
                ? "Equaxis · 等待审批"
                : "Equaxis · 执行失败";
          const body =
            event.type === "approval_requested"
              ? event.approval?.summary || "请确认工具审批请求"
              : event.type === "error"
                ? event.message || "执行出现异常"
                : "当前会话已完成回复";
          try {
            new window.Notification(title, { body });
          } catch {
            // ignore browser Notification failures
          }
        }
      }
    }

    if (
      (event.type === "agent_end" || event.type === "approval_requested") &&
      (currentSettings.notifications.flashTaskbar || currentSettings.code.notifyAttention) &&
      typeof document !== "undefined" &&
      !document.hasFocus()
    ) {
      void getDesktopClient().systemFlashAttention?.().catch(() => undefined);
    }

    if (
      event.type === "approval_requested" ||
      event.type === "approval_resolved" ||
      (event.type === "system_notice" && /approval/i.test(event.message))
    ) {
      const currentCwd = get().cwd;
      if (currentCwd) {
        void getDesktopClient()
          .approvalsList({ cwd: currentCwd })
          .then((approvals) => {
            if (get().cwd === currentCwd) {
              set({ approvals });
            }
          })
          .catch(() => undefined);
      }
    }

    if (event.type === "tool_end" || event.type === "agent_end") {
      if (event.type === "tool_end" && event.status === "done") {
        const stateAfter = get();
        const sessionMsgs = stateAfter.messagesBySession[sessionId] ?? [];
        const ownerMsg = sessionMsgs.find((m) => m.id === event.messageId);
        const finishedTool = ownerMsg?.tools?.find((t) => t.id === event.toolId);
        if (finishedTool) {
          if (/^(?:write|write_file|create_file|edit)$/i.test(finishedTool.name) && stateAfter.cwd) {
            void get().refreshFileTree(stateAfter.cwd);
          }
          const autoPreviewRelPath = shouldAutoPreviewWrittenHtml({
            toolName: finishedTool.name,
            argsSummary: finishedTool.argsSummary,
            status: event.status,
            cwd: stateAfter.cwd,
            isActiveSession: sessionId === stateAfter.activeSessionId,
            topMode: stateAfter.topMode,
            sidebarView: stateAfter.sidebarView,
            previewState: stateAfter.previewState
          });
          if (autoPreviewRelPath) {
            void get().openPreviewTarget(autoPreviewRelPath).catch(() => undefined);
          }
        }
      }

      if (refreshGitDebounce !== null) {
        window.clearTimeout(refreshGitDebounce);
      }
      refreshGitDebounce = window.setTimeout(() => {
        refreshGitDebounce = null;
        void get().refreshGit();
        if (event.type === "agent_end") {
          void get().refreshFileTree();
          void get().refreshGovernance();
        }
      }, 280);
    }
  },

  askSideChat: async (question) => {
    const trimmed = question.trim();
    if (!trimmed || get().sideChatLoading) return;
    const { cwd, activeSessionId, messagesBySession, gitStatus } = get();
    const userMsg: SideChatMessage = {
      id: makeLocalId("sc-u"),
      role: "user",
      text: trimmed,
      timestamp: Date.now()
    };

    const mainMessages = activeSessionId ? messagesBySession[activeSessionId] ?? [] : [];
    const recentSnippets = mainMessages
      .slice(-5)
      .map((m) => `${m.role}: ${m.text.slice(0, 220)}`)
      .join("\n");
    const mainContextSummary = [
      `cwd=${cwd || "(none)"}`,
      gitStatus?.isRepo ? `branch=${gitStatus.branch}` : "non-git",
      recentSnippets ? `recent:\n${recentSnippets}` : ""
    ]
      .filter(Boolean)
      .join(" | ");

    set((state) => ({
      sideChatMessages: [...state.sideChatMessages, userMsg],
      sideChatLoading: true
    }));

    try {
      const res = await getDesktopClient().sideChatAsk({
        cwd,
        question: trimmed,
        mainContextSummary
      });
      const fallbackTag = get().locale === "zh" ? "只读降级提示" : "Read-only fallback";
      const replyText =
        res.degraded && res.reason
          ? `${res.reply}\n\n---\n> [${fallbackTag}] ${res.reason}`
          : res.reply;
      const replyMsg: SideChatMessage = {
        id: makeLocalId("sc-a"),
        role: "assistant",
        text: replyText,
        timestamp: Date.now()
      };
      set((state) => ({
        sideChatMessages: [...state.sideChatMessages, replyMsg],
        sideChatLoading: false
      }));
    } catch (err) {
      const errMsg: SideChatMessage = {
        id: makeLocalId("sc-e"),
        role: "assistant",
        text: err instanceof Error ? err.message : String(err),
        timestamp: Date.now()
      };
      set((state) => ({
        sideChatMessages: [...state.sideChatMessages, errMsg],
        sideChatLoading: false
      }));
    }
  },

  clearSideChat: () => set({ sideChatMessages: [] }),

  addReviewComment: (comment) => {
    const newItem: InlineReviewComment = {
      ...comment,
      id: makeLocalId("rc"),
      createdAt: Date.now()
    };
    set((state) => ({
      reviewComments: [...state.reviewComments, newItem]
    }));
  },

  removeReviewComment: (id) => {
    set((state) => ({
      reviewComments: state.reviewComments.filter((c) => c.id !== id)
    }));
  },

  clearReviewComments: () => set({ reviewComments: [] }),

  resolveApproval: async (id, decision) => {
    const cwd = get().cwd;
    if (!cwd) return;
    await getDesktopClient().approvalsResolve({ cwd, id, decision });
    await get().refreshGovernance(cwd);
  },

  refreshCompanion: async (targetCwd) => {
    const cwd = targetCwd ?? get().cwd;
    if (!cwd) return;
    const wEpoch = workspaceEpoch;
    const companionOverview = await getDesktopClient()
      .companionOverview({ cwd })
      .catch(() => null);
    if (workspaceEpoch !== wEpoch || get().cwd !== cwd) return;
    set({ companionOverview });
  },

  submitCompanionTask: async ({ teammate, instruction, priority }) => {
    const cwd = get().cwd;
    if (!cwd) return null;
    const res = await getDesktopClient().companionSubmitTask({
      cwd,
      teammate,
      instruction,
      priority
    });
    if (get().cwd === cwd) {
      set({ companionOverview: res.overview });
    }
    return res.task;
  },

  searchMemory: async (query) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const memoryResults = await getDesktopClient().memorySearch({ cwd, query, limit: 20 });
    set({ memoryResults });
  },

  refreshScheduled: async (targetCwd) => {
    const cwd = targetCwd ?? get().cwd;
    if (!cwd) return;
    const wEpoch = workspaceEpoch;
    const scheduledTasks = await getDesktopClient()
      .scheduledList({ cwd })
      .catch(() => [] as ScheduledTaskItem[]);
    if (workspaceEpoch !== wEpoch || get().cwd !== cwd) return;
    set({ scheduledTasks });
  },

  upsertScheduledTask: async (task) => {
    const cwd = task.cwd || get().cwd;
    if (!cwd) return;
    const scheduledTasks = await getDesktopClient().scheduledUpsert({ cwd, task });
    set({ scheduledTasks });
  },

  deleteScheduledTask: async (id) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const scheduledTasks = await getDesktopClient().scheduledDelete({ cwd, id });
    set({ scheduledTasks });
  },

  runScheduledNow: async (id, targetCwd) => {
    const cwd = targetCwd?.trim() || get().cwd;
    if (!cwd || !id) return null;
    const res = await getDesktopClient().schedulesRunNow({ cwd, id });
    if (get().cwd === cwd) {
      set({ scheduledTasks: res.tasks });
    }
    return res;
  },

  startPreview: async (scriptName) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const previewState = await getDesktopClient().previewStart({ cwd, scriptName });
    set({ previewState });
  },

  stopPreview: async () => {
    const cwd = get().cwd;
    if (!cwd) return;
    const previewState = await getDesktopClient().previewStop({ cwd });
    set({ previewState });
  },

  openPreviewTarget: async (target, opts) => {
    const cwd = get().cwd;
    const trimmed = target.trim();
    if (!cwd || !trimmed) return null;
    if (opts?.focusPane !== false) {
      if (get().sidebarView !== "sessions") {
        get().setSidebarView("sessions");
      }
      if (get().topMode !== "code") {
        get().setTopMode("code");
      }
      get().openPane("preview");
    }
    const next = await getDesktopClient().previewOpenTarget({ cwd, target: trimmed });
    set({ previewState: next });
    return next;
  },

  setPreviewState: (previewState) => set({ previewState }),

  addTerminalTab: (cwdOverride) => {
    const cwd = cwdOverride ?? get().cwd;
    const id = makeLocalId("term");
    const index = get().terminalTabs.length + 1;
    const tab: TerminalTabItem = {
      id,
      ptyId: null,
      title: `Shell ${index}`,
      cwd,
      status: "connecting",
      recentOutput: ""
    };
    set((state) => {
      const nextLayout = containsPane(state.paneLayout, "terminal")
        ? state.paneLayout
        : insertPane(state.paneLayout, "terminal");
      if (nextLayout !== state.paneLayout) {
        persistPaneLayout(nextLayout);
      }
      return {
        terminalOpen: true,
        paneLayout: nextLayout,
        openPanes: collectPanes(nextLayout),
        terminalTabs: [...state.terminalTabs, tab],
        activeTerminalTabId: id
      };
    });
  },

  closeTerminalTab: async (tabId) => {
    const tab = get().terminalTabs.find((t) => t.id === tabId);
    if (tab?.ptyId) {
      await getDesktopClient().ptyKill({ id: tab.ptyId }).catch(() => undefined);
    }
    set((state) => {
      const remaining = state.terminalTabs.filter((t) => t.id !== tabId);
      const nextActive =
        state.activeTerminalTabId === tabId
          ? remaining[remaining.length - 1]?.id ?? null
          : state.activeTerminalTabId;
      const nextLayout =
        remaining.length === 0
          ? removeSplitLayoutPane(state.paneLayout, "terminal")
          : state.paneLayout;
      if (nextLayout !== state.paneLayout) {
        persistPaneLayout(nextLayout);
      }
      return {
        terminalTabs: remaining,
        activeTerminalTabId: nextActive,
        terminalOpen: remaining.length > 0 ? state.terminalOpen : false,
        paneLayout: nextLayout,
        openPanes: collectPanes(nextLayout)
      };
    });
  },

  setActiveTerminalTab: (activeTerminalTabId) => set({ activeTerminalTabId }),

  setTerminalTabPty: (tabId, ptyId, title) => {
    set((state) => ({
      terminalTabs: state.terminalTabs.map((t) =>
        t.id === tabId ? { ...t, ptyId, title: title ?? t.title, status: "ready" } : t
      )
    }));
  },

  markTerminalTabExited: (ptyId, exitCode) => {
    set((state) => ({
      terminalTabs: state.terminalTabs.map((t) =>
        t.ptyId === ptyId ? { ...t, status: "exited", exitCode } : t
      )
    }));
  },

  appendTerminalOutput: (ptyId, chunk) => {
    const clean = stripAnsi(chunk);
    if (!clean) return;
    set((state) => ({
      terminalTabs: state.terminalTabs.map((t) => {
        if (t.ptyId !== ptyId) return t;
        const combined = `${t.recentOutput}${clean}`;
        const sliced =
          combined.length > 4500 ? combined.slice(combined.length - 4500) : combined;
        return { ...t, recentOutput: sliced };
      })
    }));
  }
}));
