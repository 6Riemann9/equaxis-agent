import type {
  AgentStreamEvent,
  ApprovalItem,
  BootstrapPayload,
  BrowserConnectionTestResult,
  BrowserNavigateResult,
  BrowserRuntimeStatus,
  BrowserScreenshotResult,
  CompanionOverviewData,
  CompanionTaskSummary,
  ConnectorPolicyMap,
  DesktopSessionInfo,
  DesktopSettings,
  DesktopSettingsPatch,
  DetectedBrowserEntry,
  EquaxisDesktopApi,
  ExecutionEnv,
  ExtensionsListData,
  FileReadResult,
  FileSearchResult,
  FileTreeNode,
  FileWriteResult,
  GitDiffResult,
  GitStatusResult,
  GitWorktreeCreateResult,
  GitWorktreeInfo,
  GlobalSessionEntry,
  HarnessSnapshotData,
  InlineReviewComment,
  McpConfigData,
  MemoryEntityDetail,
  MemoryGraphData,
  MemorySearchItem,
  MemoryStatsData,
  ModelConnectionTestResult,
  ModelDescriptor,
  ModelsConfigSnapshot,
  NotificationDispatchResult,
  PermissionCheckResult,
  PermissionMode,
  PreviewServerState,
  PrivacyOverviewData,
  ProjectConfigData,
  PromptImageAttachment,
  PtyDataEvent,
  PtyExitEvent,
  PtySpawnResult,
  RegisteredProjectItem,
  ScheduledTaskItem,
  SessionDetailPayload,
  SessionExportResult,
  SessionMetaOverride,
  SettingsExportBundle,
  SettingsImportResult,
  SkillItem,
  SlashCommandItem,
  SshHostEntry,
  StorageStatsData,
  UpdateCheckResult,
  UsageSummaryData
} from "@shared/protocol";

declare global {
  interface Window {
    equaxis?: EquaxisDesktopApi;
    __EQUAXIS_BRIDGE_TOKEN__?: string;
  }
}

function readBridgeToken(): string {
  if (typeof window !== "undefined" && typeof window.__EQUAXIS_BRIDGE_TOKEN__ === "string") {
    const winToken = window.__EQUAXIS_BRIDGE_TOKEN__.trim();
    if (winToken) return winToken;
  }
  if (typeof document !== "undefined") {
    const meta = document.querySelector('meta[name="equaxis-bridge-token"]');
    const content = meta?.getAttribute("content")?.trim();
    if (content) return content;
  }
  return "";
}

type RpcResponseEnvelope<T> =
  | { ok: true; result: T }
  | { ok: false; error?: string };

type WsServerFrame =
  | { event: "pty.data"; payload: PtyDataEvent }
  | { event: "pty.exit"; payload: PtyExitEvent }
  | { event: "agent.event"; payload: AgentStreamEvent }
  | { event: "preview.event"; payload: PreviewServerState };

class WebSocketEventBus {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private backoffMs = 400;
  private closedManually = false;
  private hasConnectedOnce = false;

  private ptyDataListeners = new Set<(ev: PtyDataEvent) => void>();
  private ptyExitListeners = new Set<(ev: PtyExitEvent) => void>();
  private agentListeners = new Set<(ev: AgentStreamEvent) => void>();
  private previewListeners = new Set<(ev: PreviewServerState) => void>();

  private ensureConnected() {
    if (typeof window === "undefined" || this.closedManually) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const token = readBridgeToken();
    const tokenQuery = token ? `?token=${encodeURIComponent(token)}` : "";
    const wsUrl = `${proto}//${window.location.host}/ws${tokenQuery}`;

    try {
      const socket = new WebSocket(wsUrl);
      this.ws = socket;

      socket.onopen = () => {
        const isReconnect = this.hasConnectedOnce;
        this.hasConnectedOnce = true;
        this.backoffMs = 400;
        if (isReconnect && typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("equaxis:ws-reconnected"));
        }
      };

      socket.onmessage = (msg) => {
        try {
          const parsed = JSON.parse(String(msg.data)) as WsServerFrame;
          if (!parsed || typeof parsed !== "object") return;
          switch (parsed.event) {
            case "pty.data":
              for (const fn of this.ptyDataListeners) fn(parsed.payload);
              break;
            case "pty.exit":
              for (const fn of this.ptyExitListeners) fn(parsed.payload);
              break;
            case "agent.event":
              for (const fn of this.agentListeners) fn(parsed.payload);
              break;
            case "preview.event":
              for (const fn of this.previewListeners) fn(parsed.payload);
              break;
          }
        } catch {
          // Ignore malformed frame
        }
      };

      socket.onclose = () => {
        if (this.ws === socket) {
          this.ws = null;
        }
        this.scheduleReconnect();
      };

      socket.onerror = () => {
        // onclose will trigger reconnect
      };
    } catch {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect() {
    if (this.closedManually || this.reconnectTimer !== null) return;
    const delay = Math.min(this.backoffMs, 6000);
    this.backoffMs = Math.min(this.backoffMs * 1.6, 6000);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureConnected();
    }, delay);
  }

  onPtyData(listener: (event: PtyDataEvent) => void): () => void {
    this.ptyDataListeners.add(listener);
    this.ensureConnected();
    return () => {
      this.ptyDataListeners.delete(listener);
    };
  }

  onPtyExit(listener: (event: PtyExitEvent) => void): () => void {
    this.ptyExitListeners.add(listener);
    this.ensureConnected();
    return () => {
      this.ptyExitListeners.delete(listener);
    };
  }

  onAgentEvent(listener: (event: AgentStreamEvent) => void): () => void {
    this.agentListeners.add(listener);
    this.ensureConnected();
    return () => {
      this.agentListeners.delete(listener);
    };
  }

  onPreviewEvent(listener: (state: PreviewServerState) => void): () => void {
    this.previewListeners.add(listener);
    this.ensureConnected();
    return () => {
      this.previewListeners.delete(listener);
    };
  }

  dispose(): void {
    this.closedManually = true;
    if (this.reconnectTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.ptyDataListeners.clear();
    this.ptyExitListeners.clear();
    this.agentListeners.clear();
    this.previewListeners.clear();
  }
}

async function rpcCall<T>(method: string, params?: unknown): Promise<T> {
  const token = readBridgeToken();
  const headers: Record<string, string> = {
    "Content-Type": "application/json"
  };
  if (token) {
    headers["X-Equaxis-Token"] = token;
  }

  const res = await fetch("/api/rpc", {
    method: "POST",
    headers,
    body: JSON.stringify({ method, params })
  });

  let data: RpcResponseEnvelope<T> | null = null;
  try {
    data = (await res.json()) as RpcResponseEnvelope<T>;
  } catch {
    throw new Error(`RPC ${method} failed with HTTP ${res.status}`);
  }

  if (!res.ok || !data || !data.ok) {
    const errMsg = data && !data.ok && data.error ? data.error : `RPC ${method} failed (${res.status})`;
    throw new Error(errMsg);
  }

  return data.result;
}

function createHttpBridgeClient(): EquaxisDesktopApi {
  const bus = new WebSocketEventBus();
  cachedBus?.dispose();
  cachedBus = bus;
  const detectedPlatform =
    typeof navigator !== "undefined" && /Win/i.test(navigator.platform)
      ? "win32"
      : typeof navigator !== "undefined" && /Mac/i.test(navigator.platform)
        ? "darwin"
        : "linux";

  return {
    isElectron: false,
    platform: detectedPlatform,

    getBootstrap: () => rpcCall<BootstrapPayload>("getBootstrap"),
    pickDirectory: () => rpcCall<string | null>("pickDirectory"),
    switchWorkspace: (params: { cwd: string }) =>
      rpcCall<{ ok: boolean; cwd: string }>("switchWorkspace", params),

    fsTree: (params) => rpcCall<FileTreeNode[]>("fsTree", params),
    fsSearch: (params) => rpcCall<FileSearchResult>("fsSearch", params),
    fsRead: (params) => rpcCall<FileReadResult>("fsRead", params),
    fsWrite: (params) => rpcCall<FileWriteResult>("fsWrite", params),

    gitStatus: (params) => rpcCall<GitStatusResult>("gitStatus", params),
    gitDiff: (params) => rpcCall<GitDiffResult>("gitDiff", params),
    gitWorktrees: (params) => rpcCall<GitWorktreeInfo[]>("gitWorktrees", params),
    gitWorktreeCreate: (params) => rpcCall<GitWorktreeCreateResult>("gitWorktreeCreate", params),
    gitWorktreeRemove: (params) => rpcCall<{ ok: boolean }>("gitWorktreeRemove", params),
    gitDiscard: (params) => rpcCall<{ ok: boolean }>("gitDiscard", params),
    gitDiscardHunk: (params) => rpcCall<{ ok: boolean }>("gitDiscardHunk", params),

    ptySpawn: (params) => rpcCall<PtySpawnResult>("ptySpawn", params),
    ptyWrite: (params) => rpcCall<void>("ptyWrite", params),
    ptyResize: (params) => rpcCall<void>("ptyResize", params),
    ptyKill: (params) => rpcCall<void>("ptyKill", params),
    onPtyData: (listener) => bus.onPtyData(listener),
    onPtyExit: (listener) => bus.onPtyExit(listener),

    setPermissionMode: (params) => rpcCall<PermissionCheckResult>("setPermissionMode", params),

    sessionsList: (params) => rpcCall<DesktopSessionInfo[]>("sessionsList", params),
    sessionsRead: (params) => rpcCall<SessionDetailPayload>("sessionsRead", params),
    sessionsCreate: (params: {
      cwd: string;
      isolatedWorktree?: boolean;
      branchName?: string;
      permissionMode?: PermissionMode;
      executionEnv?: ExecutionEnv;
      sshHost?: string;
    }) => rpcCall<SessionDetailPayload>("sessionsCreate", params),

    agentSend: (params: {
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
    }) => rpcCall<{ accepted: boolean; disposition?: string }>("agentSend", params),
    agentAbort: (params) => rpcCall<void>("agentAbort", params),
    agentCompact: (params) => rpcCall<void>("agentCompact", params),
    agentSetModel: (params) => rpcCall<void>("agentSetModel", params),
    agentSetThinkingLevel: (params) => rpcCall<void>("agentSetThinkingLevel", params),
    modelsList: () => rpcCall<ModelDescriptor[]>("modelsList"),
    commandsList: (params) => rpcCall<SlashCommandItem[]>("commandsList", params),
    onAgentEvent: (listener) => bus.onAgentEvent(listener),

    harnessSnapshot: (params) => rpcCall<HarnessSnapshotData>("harnessSnapshot", params),
    memoryStats: (params) => rpcCall<MemoryStatsData>("memoryStats", params),
    memorySearch: (params) => rpcCall<MemorySearchItem[]>("memorySearch", params),
    memoryGraph: (params) => rpcCall<MemoryGraphData>("memoryGraph", params),
    memoryEntity: (params) => rpcCall<MemoryEntityDetail>("memoryEntity", params),
    approvalsList: (params) => rpcCall<ApprovalItem[]>("approvalsList", params),
    approvalsResolve: (params) => rpcCall<{ ok: boolean }>("approvalsResolve", params),

    previewState: (params) => rpcCall<PreviewServerState>("previewState", params),
    previewStart: (params) => rpcCall<PreviewServerState>("previewStart", params),
    previewStop: (params) => rpcCall<PreviewServerState>("previewStop", params),
    previewOpenTarget: (params) => rpcCall<PreviewServerState>("previewOpenTarget", params),
    onPreviewEvent: (listener) => bus.onPreviewEvent(listener),

    sessionMetaList: () => rpcCall<Record<string, SessionMetaOverride>>("sessionMetaList"),
    sessionMetaUpdate: (params) =>
      rpcCall<Record<string, SessionMetaOverride>>("sessionMetaUpdate", params),
    sshHostsList: () => rpcCall<SshHostEntry[]>("sshHostsList"),
    scheduledList: (params) => rpcCall<ScheduledTaskItem[]>("scheduledList", params),
    scheduledUpsert: (params) => rpcCall<ScheduledTaskItem[]>("scheduledUpsert", params),
    scheduledDelete: (params) => rpcCall<ScheduledTaskItem[]>("scheduledDelete", params),
    schedulesRunNow: (params) =>
      rpcCall<{ ok: boolean; task: ScheduledTaskItem; tasks: ScheduledTaskItem[] }>(
        "schedulesRunNow",
        params
      ),
    companionOverview: (params) => rpcCall<CompanionOverviewData>("companionOverview", params),
    companionSubmitTask: (params) =>
      rpcCall<{ ok: boolean; task: CompanionTaskSummary; overview: CompanionOverviewData }>(
        "companionSubmitTask",
        params
      ),
    connectorPoliciesGet: () => rpcCall<ConnectorPolicyMap>("connectorPoliciesGet"),
    connectorPoliciesSet: (params) =>
      rpcCall<ConnectorPolicyMap>("connectorPoliciesSet", params),
    sideChatAsk: (params) =>
      rpcCall<{ reply: string; degraded?: boolean; reason?: string }>("sideChatAsk", params),

    settingsGet: () => rpcCall<DesktopSettings>("settingsGet"),
    settingsUpdate: (params) => rpcCall<DesktopSettings>("settingsUpdate", params),
    privacyOverview: (params) => rpcCall<PrivacyOverviewData>("privacyOverview", params),
    usageSummary: (params) => rpcCall<UsageSummaryData>("usageSummary", params),
    storageStats: (params) => rpcCall<StorageStatsData>("storageStats", params),
    storageClearCache: (params) => rpcCall<StorageStatsData>("storageClearCache", params),
    mcpServersGet: (params) => rpcCall<McpConfigData>("mcpServersGet", params),
    mcpServersSave: (params) => rpcCall<McpConfigData>("mcpServersSave", params),
    skillsList: (params) => rpcCall<SkillItem[]>("skillsList", params),
    skillsUpsert: (params) => rpcCall<SkillItem[]>("skillsUpsert", params),
    skillsDelete: (params) => rpcCall<SkillItem[]>("skillsDelete", params),
    extensionsList: (params) => rpcCall<ExtensionsListData>("extensionsList", params),
    extensionsUpdate: (params) => rpcCall<ExtensionsListData>("extensionsUpdate", params),
    settingsExport: (params) => rpcCall<SettingsExportBundle>("settingsExport", params),
    settingsImport: (params) => rpcCall<SettingsImportResult>("settingsImport", params),

    modelsConfigGet: (params) => rpcCall<ModelsConfigSnapshot>("modelsConfigGet", params),
    modelsProviderUpsert: (params) =>
      rpcCall<ModelsConfigSnapshot>("modelsProviderUpsert", params),
    modelsProviderDelete: (params) =>
      rpcCall<ModelsConfigSnapshot>("modelsProviderDelete", params),
    modelsSlotUpdate: (params) => rpcCall<ModelsConfigSnapshot>("modelsSlotUpdate", params),
    modelsProviderTest: (params) =>
      rpcCall<ModelConnectionTestResult>("modelsProviderTest", params),

    projectsList: () => rpcCall<RegisteredProjectItem[]>("projectsList"),
    projectsAdd: (params) =>
      rpcCall<{
        project: RegisteredProjectItem | null;
        projects: RegisteredProjectItem[];
        canceled?: boolean;
      }>("projectsAdd", params),
    projectsUpdate: (params) => rpcCall<RegisteredProjectItem[]>("projectsUpdate", params),
    projectsRemove: (params) => rpcCall<RegisteredProjectItem[]>("projectsRemove", params),
    projectConfigGet: (params) => rpcCall<ProjectConfigData>("projectConfigGet", params),
    projectConfigUpdate: (params) =>
      rpcCall<ProjectConfigData>("projectConfigUpdate", params),
    sessionsListAll: (params) => rpcCall<GlobalSessionEntry[]>("sessionsListAll", params),
    sessionsDelete: (params) =>
      rpcCall<{
        ok: boolean;
        deletedIds: string[];
        errors: Array<{ sessionId: string; error: string }>;
      }>("sessionsDelete", params),
    sessionsReassign: (params) =>
      rpcCall<{ ok: boolean; session: GlobalSessionEntry }>("sessionsReassign", params),
    sessionsExport: (params) => rpcCall<SessionExportResult>("sessionsExport", params),
    sessionsCreateUnassigned: (params) =>
      rpcCall<SessionDetailPayload>("sessionsCreateUnassigned", params),
    notificationsDispatch: (params) =>
      rpcCall<NotificationDispatchResult>("notificationsDispatch", params),
    notificationsTest: (params) =>
      rpcCall<NotificationDispatchResult>("notificationsTest", params),
    systemCheckUpdates: () => rpcCall<UpdateCheckResult>("systemCheckUpdates"),
    browserStatus: () => rpcCall<BrowserRuntimeStatus>("browserStatus"),
    browserDetect: () => rpcCall<DetectedBrowserEntry[]>("browserDetect"),
    browserTestConnection: (params) =>
      rpcCall<BrowserConnectionTestResult>("browserTestConnection", params),
    browserLaunch: () => rpcCall<BrowserRuntimeStatus>("browserLaunch"),
    browserStop: () => rpcCall<BrowserRuntimeStatus>("browserStop"),
    browserNavigate: (params) => rpcCall<BrowserNavigateResult>("browserNavigate", params),
    browserScreenshot: (params) => rpcCall<BrowserScreenshotResult>("browserScreenshot", params),
    browserClearProfile: () =>
      rpcCall<{ cleared: boolean; profileDir: string }>("browserClearProfile"),

    openExternal: async (url: string) => {
      window.open(url, "_blank", "noopener,noreferrer");
    },
    openPath: async () => {},
    getPathForFile: (file: File) => {
      const legacyPath = (file as File & { path?: unknown }).path;
      return typeof legacyPath === "string" && legacyPath.trim() ? legacyPath.trim() : null;
    },
    systemFlashAttention: async () => {}
  };
}

let cachedClient: EquaxisDesktopApi | null = null;
let cachedBus: WebSocketEventBus | null = null;

export function getDesktopClient(): EquaxisDesktopApi {
  if (typeof window !== "undefined" && window.equaxis) {
    return window.equaxis;
  }
  if (!cachedClient) {
    cachedClient = createHttpBridgeClient();
  }
  return cachedClient;
}

export function disposeDesktopClient(): void {
  cachedBus?.dispose();
  cachedBus = null;
  cachedClient = null;
}

export function encodeUtf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function decodeBase64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function decodeBase64ToUtf8(base64: string): string {
  return new TextDecoder().decode(decodeBase64ToUint8Array(base64));
}
