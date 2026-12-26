import type { DesktopSessionInfo, PermissionMode } from "@shared/protocol";
import {
  deriveSessionTitleFromMessage,
  isPlaceholderSessionName,
  stripEquaxisControlBlocks
} from "@shared/session-naming";
import { getDesktopClient } from "../../lib/client";
import { createSessionWindowActions } from "./session-cache-helpers";
import { createPromptQueueActions } from "./session-queue-actions";
import { createReviewCommentsActions } from "./session/review-comments-actions";
import { createSessionAgentActions } from "./session/session-agent-actions";
import { createSessionBackgroundSync } from "./session/session-background-sync";
import { createSessionCrudActions } from "./session/session-crud-actions";
import { createSessionStreamBuffer } from "./session/session-stream-buffer";
import { createSessionWatchdog } from "./session/session-watchdog";
import { createSideChatActions } from "./session/side-chat-actions";
import { mergeServerSessionsWithLocal } from "./session-helpers";
import { storeEpochs, type DesktopSliceCreator, type SessionSlice } from "./types";

export { commitSessionCacheUpdate } from "./session-cache-helpers";
export { reduceAgentEvent } from "./session/session-event-reducer";
export {
  findStaleStreamingSessionIds,
  STREAMING_WATCHDOG_INTERVAL_MS,
  STREAMING_WATCHDOG_TIMEOUT_MS,
  type WatchdogApprovalLike
} from "./session/session-watchdog";

function promoteSessionTitleFromFirstMessage(
  session: DesktopSessionInfo,
  fallbackMessage?: string
): DesktopSessionInfo {
  const cleanFirst =
    stripEquaxisControlBlocks(session.firstMessage) ||
    stripEquaxisControlBlocks(fallbackMessage);
  const nextFirst = cleanFirst || session.firstMessage;
  if (!isPlaceholderSessionName(session.name, session.id)) {
    return nextFirst !== session.firstMessage ? { ...session, firstMessage: nextFirst } : session;
  }
  const derived = deriveSessionTitleFromMessage(nextFirst);
  if (!derived) return session;
  return {
    ...session,
    name: derived,
    ...(nextFirst ? { firstMessage: nextFirst } : {})
  };
}

function applyAutoTitleToSessionList(
  sessions: readonly DesktopSessionInfo[],
  targetSessionId?: string,
  fallbackMessage?: string
): DesktopSessionInfo[] {
  let changed = false;
  const next = sessions.map((session) => {
    if (targetSessionId && session.id !== targetSessionId) return session;
    const updated = promoteSessionTitleFromFirstMessage(session, fallbackMessage);
    if (updated !== session) changed = true;
    return updated;
  });
  return changed ? next : (sessions as DesktopSessionInfo[]);
}

/** 创建会话管理、有界缓存淘汰、Agent 流式事件节流与 SideChat Slice */
export const createSessionSlice: DesktopSliceCreator<SessionSlice> = (set, get) => {
  const lastEventAtBySession = new Map<string, number>();
  const approvalSessionById = new Map<string, string>();
  const explicitSessionPermissionModes = new Map<string, PermissionMode>();
  const manuallyAbortedSessions = new Set<string>();
  const flushingQueueSessions = new Set<string>();
  const abortingSessions = new Map<string, Promise<void>>();

  const autoNamedSet: typeof set = (partial, replace) => {
    if (typeof partial === "function") {
      set((state) => {
        const patch = partial(state);
        if (patch && typeof patch === "object" && Array.isArray((patch as Partial<SessionSlice>).sessions)) {
          return {
            ...patch,
            sessions: applyAutoTitleToSessionList((patch as Partial<SessionSlice>).sessions!)
          };
        }
        return patch;
      }, replace as never);
      return;
    }
    if (partial && typeof partial === "object" && Array.isArray((partial as Partial<SessionSlice>).sessions)) {
      set(
        {
          ...partial,
          sessions: applyAutoTitleToSessionList((partial as Partial<SessionSlice>).sessions!)
        },
        replace as never
      );
      return;
    }
    set(partial, replace as never);
  };

  let watchdogRef: ReturnType<typeof createSessionWatchdog> | null = null;
  const streamBuffer = createSessionStreamBuffer({
    set,
    onDeltaEnqueued: (sessionId) => {
      lastEventAtBySession.set(sessionId, Date.now());
      watchdogRef?.scheduleStreamingWatchdog();
    },
    onBatchCommitted: () => {
      watchdogRef?.syncStreamingWatchdog();
    }
  });
  const watchdog = createSessionWatchdog({
    get,
    set,
    lastEventAtBySession,
    approvalSessionById,
    clearSessionPendingDeltas: streamBuffer.clearSessionPendingDeltas,
    hasPendingStreamWork: streamBuffer.hasPendingDeltas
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
  let cleanupAgentSessionFn: ((sessionId: string) => void) | null = null;
  const sessionCrudActions = createSessionCrudActions({
    set,
    get,
    streamBuffer,
    watchdog,
    lastEventAtBySession,
    approvalSessionById,
    explicitSessionPermissionModes,
    manuallyAbortedSessions,
    flushingQueueSessions,
    cleanupAgentSession: (sid) => cleanupAgentSessionFn?.(sid)
  });
  const { cleanupDeletedSession, ...sessionAgentActions } = createSessionAgentActions({
    set: autoNamedSet,
    get,
    streamBuffer,
    watchdog,
    backgroundSync,
    lastEventAtBySession,
    approvalSessionById,
    explicitSessionPermissionModes,
    manuallyAbortedSessions,
    abortingSessions
  });
  cleanupAgentSessionFn = cleanupDeletedSession;
  const sideChatActions = createSideChatActions(set, get);
  const reviewCommentsActions = createReviewCommentsActions(set);

  const sendPromptWithAutoNaming: SessionSlice["sendPrompt"] = async (
    text,
    overrideComments,
    opts
  ) => {
    const targetIdBefore = opts?.targetSessionId ?? get().activeSessionId;
    const prevSession = targetIdBefore
      ? get().sessions.find((s) => s.id === targetIdBefore)
      : undefined;
    const ok = await sessionAgentActions.sendPrompt(text, overrideComments, opts);
    if (ok === false && prevSession && prevSession.messageCount === 0 && !prevSession.firstMessage) {
      set((state) => ({
        sessions: state.sessions.map((s) =>
          s.id === prevSession.id
            ? { ...s, name: prevSession.name, firstMessage: prevSession.firstMessage }
            : s
        )
      }));
    }
    return ok;
  };

  let externalSessionRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleExternalSessionsRefresh = () => {
    if (externalSessionRefreshTimer !== null) {
      clearTimeout(externalSessionRefreshTimer);
    }
    externalSessionRefreshTimer = setTimeout(() => {
      externalSessionRefreshTimer = null;
      void get().refreshSessions();
    }, 300);
  };

  const handleAgentEventWithRefresh: SessionSlice["handleAgentEvent"] = (event) => {
    const isUnknownExternalSession =
      (event.type === "status" || event.type === "message_start") &&
      Boolean(event.sessionId) &&
      !get().sessions.some((s) => s.id === event.sessionId);
    sessionAgentActions.handleAgentEvent(event);
    if (isUnknownExternalSession) {
      scheduleExternalSessionsRefresh();
    }
    if (event.type !== "agent_end") return;

    const firstUserText = (get().messagesBySession[event.sessionId] ?? []).find(
      (m) => m.role === "user" && m.text.trim()
    )?.text;
    set((state) => {
      const updated = applyAutoTitleToSessionList(state.sessions, event.sessionId, firstUserText);
      return updated === state.sessions ? {} : { sessions: updated };
    });

    const client = getDesktopClient();
    if (typeof client.sessionsList !== "function") return;
    const listEpoch = ++storeEpochs.sessionsRefresh;
    void client
      .sessionsList()
      .then((fresh) => {
        if (storeEpochs.sessionsRefresh !== listEpoch) return;
        if (!Array.isArray(fresh) || fresh.length === 0) return;
        storeEpochs.sessionsRefreshApplied = Math.max(
          storeEpochs.sessionsRefreshApplied,
          listEpoch
        );
        set((state) => {
          const baseMerged = mergeServerSessionsWithLocal(fresh, state);
          const prevById = new Map(state.sessions.map((s) => [s.id, s]));
          const merged = baseMerged.map((item) => {
            const prev = prevById.get(item.id);
            const fallbackMsg = prev?.firstMessage || (item.id === event.sessionId ? firstUserText : "");
            const promoted = promoteSessionTitleFromFirstMessage(item, fallbackMsg);
            if (
              isPlaceholderSessionName(promoted.name, promoted.id) &&
              prev &&
              !isPlaceholderSessionName(prev.name, prev.id)
            ) {
              return { ...promoted, name: prev.name };
            }
            return promoted;
          });
          return { sessions: merged };
        });
      })
      .catch(() => {
        // catch-ok: Turn 结束后后台刷新会话列表失败时保留本地派生会话名
      });
  };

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
    queueHolds: {},
    queueRecoveryFailed: false,
    queueRecoveryStatus: {},
    backgroundTasks: null,
    backgroundTasksStale: false,

    activeModel: null,
    thinkingLevel: "medium",
    modelBySession: {},
    thinkingLevelBySession: {},
    slashCommands: [],
    permissionMode: "default",
    permissionNotice: null,
    reviewComments: [],
    reviewCommentsBySession: {},
    queueEditDraftsBySession: {},
    composerDraft: "",
    composerAttachments: [],
    composerDraftsBySession: {},
    composerAttachmentsBySession: {},

    executionEnv: "local",
    sshHosts: [],
    selectedSshHost: null,

    sideChatMessages: [],
    sideChatLoading: false,
    sideChatQuotedText: null,
    sideChatDrawerOpen: false,

    ...sessionCrudActions,
    ...sessionWindowActions,
    ...sessionAgentActions,
    sendPrompt: sendPromptWithAutoNaming,
    handleAgentEvent: handleAgentEventWithRefresh,
    ...promptQueueActions,
    refreshBackgroundTasks,
    resolveBackgroundApproval,
    ...sideChatActions,
    ...reviewCommentsActions
  };
};
