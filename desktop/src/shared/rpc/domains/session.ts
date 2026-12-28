import type { QueueOwner, SaveQueue, SaveResult, StoredQueue } from "../../pending-queues.js";
import type {
  DesktopSessionInfo,
  ExecutionEnv,
  GlobalSessionEntry,
  InlineReviewComment,
  PermissionMode,
  PromptImageAttachment,
  SessionDetailPayload,
  SessionExportResult,
  SessionForkParams,
  SessionForkResult,
  SessionMetaOverride,
  SessionReadRangeParams,
  SessionReadRangeResult,
  SessionRewindParams,
  SessionRewindResult,
  SessionSearchParams,
  SessionSearchResult,
  SlashCommandItem,
  TeleportLockState,
  TeleportReleaseResult,
  TeleportSessionInput,
  TeleportSessionResult
} from "../../protocol.js";

/** 会话管理、Agent 执行控制、斜杠命令与侧边对话领域 RPC 方法列表 */
export const SESSION_RPC_METHODS = [
  "sessionsList",
  "sessionsRead",
  "sessionsReadRange",
  "sessionsCreate",
  "sessionsListAll",
  "sessionsSearch",
  "sessionsDelete",
  "sessionPendingQueuesGet",
  "sessionPendingQueuesSave",
  "sessionPendingQueueCanRebind",
  "sessionsReassign",
  "sessionsExport",
  "sessionsCreateUnassigned",
  "sessionRewind",
  "sessionFork",
  "sessionMetaList",
  "sessionMetaUpdate",
  "sessionTeleport",
  "sessionTeleportStatus",
  "sessionTeleportRelease",
  "agentSend",
  "agentAbort",
  "agentCompact",
  "agentSetModel",
  "agentSetThinkingLevel",
  "commandsList",
  "sideChatAsk"
] as const;

/** 会话与 Agent 领域 RPC 参数与返回类型契约 */
export interface SessionRpcSchema {
  sessionPendingQueuesGet: { params: void; result: StoredQueue[] };
  sessionPendingQueuesSave: { params: SaveQueue; result: SaveResult };
  sessionPendingQueueCanRebind: { params: QueueOwner; result: boolean };
  sessionsList: {
    params?: { cwd?: string };
    result: DesktopSessionInfo[];
  };
  sessionsRead: {
    params: { sessionPath: string; permissionMode?: PermissionMode };
    result: SessionDetailPayload;
  };
  sessionsReadRange: {
    params: SessionReadRangeParams;
    result: SessionReadRangeResult;
  };
  sessionRewind: {
    params: SessionRewindParams;
    result: SessionRewindResult;
  };
  sessionFork: {
    params: SessionForkParams;
    result: SessionForkResult;
  };
  sessionsCreate: {
    params: {
      cwd: string;
      isolatedWorktree?: boolean;
      branchName?: string;
      permissionMode?: PermissionMode;
      executionEnv?: ExecutionEnv;
      sshHost?: string;
    };
    result: SessionDetailPayload;
  };
  sessionsListAll: {
    params?: {
      query?: string;
      filter?: "all" | "unassigned" | "archived";
    };
    result: GlobalSessionEntry[];
  };
  sessionsSearch: {
    params: SessionSearchParams;
    result: SessionSearchResult;
  };
  sessionsDelete: {
    params: { sessionIds: string[] };
    result: {
      ok: boolean;
      deletedIds: string[];
      errors: Array<{ sessionId: string; error: string }>;
    };
  };
  sessionsReassign: {
    params: {
      sessionId: string;
      targetCwd: string;
    };
    result: { ok: boolean; session: GlobalSessionEntry };
  };
  sessionsExport: {
    params: {
      sessionId: string;
      format: "json" | "markdown" | "html";
      saveToDisk?: boolean;
    };
    result: SessionExportResult;
  };
  sessionsCreateUnassigned: {
    params?: {
      permissionMode?: PermissionMode;
      executionEnv?: ExecutionEnv;
      sshHost?: string;
    };
    result: SessionDetailPayload;
  };
  sessionMetaList: {
    params: void;
    result: Record<string, SessionMetaOverride>;
  };
  sessionMetaUpdate: {
    params: {
      sessionId: string;
      patch: SessionMetaOverride;
    };
    result: Record<string, SessionMetaOverride>;
  };
  sessionTeleport: {
    params: TeleportSessionInput;
    result: TeleportSessionResult;
  };
  sessionTeleportStatus: {
    params: { sessionId: string };
    result: TeleportLockState;
  };
  sessionTeleportRelease: {
    params: {
      sessionId: string;
      expectedSeq?: number;
      holderId?: string;
      force?: boolean;
    };
    result: TeleportReleaseResult;
  };
  agentSend: {
    params: {
      sessionId: string;
      cwd: string;
      sessionFile?: string;
      message: string;
      permissionMode: PermissionMode;
      reviewComments?: InlineReviewComment[];
      images?: PromptImageAttachment[];
      streamingBehavior?: "steer" | "followUp";
      model?: { provider: string; modelId: string };
      thinkingLevel?: string;
      executionEnv?: ExecutionEnv;
      sshHost?: string;
    };
    result: { accepted: boolean; disposition?: string; error?: string };
  };
  agentAbort: {
    params: { sessionId: string; expectedRunStartedAtMs?: number };
    result: void;
  };
  agentCompact: {
    params: { sessionId: string; customInstructions?: string };
    result: void;
  };
  agentSetModel: {
    params: { sessionId: string; provider: string; modelId: string };
    result: void;
  };
  agentSetThinkingLevel: {
    params: { sessionId: string; level: string };
    result: void;
  };
  commandsList: {
    params: { cwd: string };
    result: SlashCommandItem[];
  };
  sideChatAsk: {
    params: {
      cwd: string;
      question: string;
      mainContextSummary: string;
      images?: PromptImageAttachment[];
    };
    result: { reply: string; degraded?: boolean; reason?: string };
  };
}
