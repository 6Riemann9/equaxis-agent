import type { PermissionMode } from "@shared/protocol";
import { createSessionWindowActions } from "./session-cache-helpers";
import { createPromptQueueActions } from "./session-queue-actions";
import { createReviewCommentsActions } from "./session/review-comments-actions";
import { createSessionAgentActions } from "./session/session-agent-actions";
import { createSessionBackgroundSync } from "./session/session-background-sync";
import { createSessionCrudActions } from "./session/session-crud-actions";
import { createSessionStreamBuffer } from "./session/session-stream-buffer";
import { createSessionWatchdog } from "./session/session-watchdog";
import { createSideChatActions } from "./session/side-chat-actions";
import type { DesktopSliceCreator, SessionSlice } from "./types";

export { commitSessionCacheUpdate } from "./session-cache-helpers";
export { reduceAgentEvent } from "./session/session-event-reducer";
export {
  findStaleStreamingSessionIds,
  STREAMING_WATCHDOG_INTERVAL_MS,
  STREAMING_WATCHDOG_TIMEOUT_MS,
  type WatchdogApprovalLike
} from "./session/session-watchdog";

/** 创建会话管理、有界缓存淘汰、Agent 流式事件节流与 SideChat Slice */
export const createSessionSlice: DesktopSliceCreator<SessionSlice> = (set, get) => {
  const lastEventAtBySession = new Map<string, number>();
  const approvalSessionById = new Map<string, string>();
  const explicitSessionPermissionModes = new Map<string, PermissionMode>();
  const manuallyAbortedSessions = new Set<string>();
  const flushingQueueSessions = new Set<string>();

  let watchdogRef: ReturnType<typeof createSessionWatchdog> | null = null;
  const streamBuffer = createSessionStreamBuffer({
    set,
    onDeltaEnqueued: (sessionId) => {
      lastEventAtBySession.set(sessionId, Date.now());
      watchdogRef?.scheduleStreamingWatchdog();
    }
  });
  const watchdog = createSessionWatchdog({
    get,
    set,
    lastEventAtBySession,
    approvalSessionById,
    clearSessionPendingDeltas: streamBuffer.clearSessionPendingDeltas
  });
  watchdogRef = watchdog;

  const { scheduleBackgroundRefresh, refreshBackgroundTasks, resolveBackgroundApproval } =
    createSessionBackgroundSync(set, get);
  const backgroundSync = {
    scheduleBackgroundRefresh,
    refreshBackgroundTasks,
    resolveBackgroundApproval
  };

  const promptQueueActions = createPromptQueueActions(
    set,
    get,
    manuallyAbortedSessions,
    flushingQueueSessions,
    approvalSessionById
  );
  const sessionWindowActions = createSessionWindowActions(set, get);
  const sessionCrudActions = createSessionCrudActions({
    set,
    get,
    streamBuffer,
    watchdog,
    lastEventAtBySession,
    explicitSessionPermissionModes,
    manuallyAbortedSessions,
    flushingQueueSessions
  });
  const sessionAgentActions = createSessionAgentActions({
    set,
    get,
    streamBuffer,
    watchdog,
    backgroundSync,
    lastEventAtBySession,
    approvalSessionById,
    explicitSessionPermissionModes,
    manuallyAbortedSessions
  });
  const sideChatActions = createSideChatActions(set, get);
  const reviewCommentsActions = createReviewCommentsActions(set);

  return {
    sessions: [],
    activeSessionId: null,
    activeSessionPath: null,
    activeSessionCwd: "",
    splitSessionId: null,
    sessionMeta: {},
    messagesBySession: {},
    messageWindowBySession: {},
    sessionAccessOrder: [],
    streamingSessionIds: [],
    queuedPromptsBySession: {},
    backgroundTasks: null,

    activeModel: null,
    thinkingLevel: "medium",
    slashCommands: [],
    permissionMode: "default",
    permissionNotice: null,
    reviewComments: [],
    composerDraft: "",
    composerAttachments: [],

    executionEnv: "local",
    sshHosts: [],
    selectedSshHost: null,

    sideChatMessages: [],
    sideChatLoading: false,

    ...sessionCrudActions,
    ...sessionWindowActions,
    ...sessionAgentActions,
    ...promptQueueActions,
    refreshBackgroundTasks,
    resolveBackgroundApproval,
    ...sideChatActions,
    ...reviewCommentsActions
  };
};
