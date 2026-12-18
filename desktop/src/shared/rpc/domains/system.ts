import type {
  AgentEventsDeltaPayload,
  BackgroundApprovalResolveInput,
  BackgroundApprovalResolveResult,
  BackgroundTasksSnapshot,
  BootstrapPayload,
  DiagnosticBundleExportInput,
  DiagnosticBundleExportResult,
  NotificationDispatchInput,
  NotificationDispatchResult,
  SshHostEntry,
  SshWorkspaceConnectParams,
  SshWorkspaceListFilesParams,
  SshWorkspaceListFilesResult,
  SshWorkspaceStatus,
  StartupTraceSnapshot,
  SystemDiagnosticsSnapshot,
  SystemListExternalIdesParams,
  SystemListExternalIdesResult,
  SystemOpenInIdeParams,
  SystemOpenInIdeResult,
  UpdateCheckResult,
  UpdateDownloadResult,
  UpdateInstallResult,
  WorkspaceTrustStatus
} from "../../protocol.js";

/** 系统启动、工作区切换、SSH 主机、后台任务、增量游标、通知与更新检查领域 RPC 方法列表 */
export const SYSTEM_RPC_METHODS = [
  "getBootstrap",
  "pickDirectory",
  "switchWorkspace",
  "sshHostsList",
  "sshWorkspaceConnect",
  "sshWorkspaceDisconnect",
  "sshWorkspaceStatus",
  "sshWorkspaceListFiles",
  "notificationsDispatch",
  "notificationsTest",
  "systemCheckUpdates",
  "systemDownloadUpdate",
  "systemInstallUpdate",
  "workspaceTrustStatus",
  "workspaceTrustSet",
  "backgroundTasksSnapshot",
  "backgroundApprovalResolve",
  "agentEventsDelta",
  "systemDiagnostics",
  "systemListExternalIdes",
  "systemOpenInIde",
  "startupMarkRendererFirstPaint",
  "diagnosticsExportBundle"
] as const;

/** 系统领域 RPC 参数与返回类型契约 */
export interface SystemRpcSchema {
  getBootstrap: {
    params: void;
    result: BootstrapPayload;
  };
  pickDirectory: {
    params: void;
    result: string | null;
  };
  switchWorkspace: {
    params: { cwd: string };
    result: { ok: boolean; cwd: string };
  };
  sshHostsList: {
    params: void;
    result: SshHostEntry[];
  };
  sshWorkspaceConnect: {
    params: SshWorkspaceConnectParams;
    result: SshWorkspaceStatus;
  };
  sshWorkspaceDisconnect: {
    params?: {
      reason?: string;
    };
    result: SshWorkspaceStatus;
  };
  sshWorkspaceStatus: {
    params?: {
      checkHealth?: boolean;
    };
    result: SshWorkspaceStatus;
  };
  sshWorkspaceListFiles: {
    params?: SshWorkspaceListFilesParams;
    result: SshWorkspaceListFilesResult;
  };
  notificationsDispatch: {
    params: NotificationDispatchInput;
    result: NotificationDispatchResult;
  };
  notificationsTest: {
    params?: {
      channel?: "all" | "native" | "webhook" | "ntfy" | "telegram";
    };
    result: NotificationDispatchResult;
  };
  systemCheckUpdates: {
    params?: {
      channel?: "stable" | "beta";
    };
    result: UpdateCheckResult;
  };
  systemDownloadUpdate: {
    params?: {
      channel?: "stable" | "beta";
      requireSha256?: boolean;
      baseFilePath?: string;
    };
    result: UpdateDownloadResult;
  };
  systemInstallUpdate: {
    params?: {
      channel?: "stable" | "beta";
    };
    result: UpdateInstallResult;
  };
  workspaceTrustStatus: {
    params?: {
      cwd?: string;
    };
    result: WorkspaceTrustStatus;
  };
  workspaceTrustSet: {
    params: {
      cwd: string;
      trusted: boolean;
    };
    result: WorkspaceTrustStatus;
  };
  backgroundTasksSnapshot: {
    params?: {
      cwd?: string;
    };
    result: BackgroundTasksSnapshot;
  };
  backgroundApprovalResolve: {
    params: BackgroundApprovalResolveInput;
    result: BackgroundApprovalResolveResult;
  };
  agentEventsDelta: {
    params?: {
      since?: number;
      sessionId?: string;
      limit?: number;
    };
    result: AgentEventsDeltaPayload;
  };
  systemDiagnostics: {
    params: void;
    result: SystemDiagnosticsSnapshot;
  };
  systemListExternalIdes: {
    params?: SystemListExternalIdesParams;
    result: SystemListExternalIdesResult;
  };
  systemOpenInIde: {
    params: SystemOpenInIdeParams;
    result: SystemOpenInIdeResult;
  };
  startupMarkRendererFirstPaint: {
    params?: {
      paintedAtMs?: number;
    };
    result: {
      recorded: boolean;
      startupTrace: StartupTraceSnapshot;
    };
  };
  diagnosticsExportBundle: {
    params?: DiagnosticBundleExportInput;
    result: DiagnosticBundleExportResult;
  };
}
