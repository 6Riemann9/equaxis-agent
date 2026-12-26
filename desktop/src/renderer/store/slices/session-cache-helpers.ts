import type { ChatMessage, DesktopSessionInfo } from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { clearComposerUiState } from "../../lib/composer-ui-state";
import { collectOpenSessionIds } from "../../lib/split-layout";
import {
  computeTrimmedWindowMeta,
  DEFAULT_MAX_MESSAGES_PER_SESSION,
  DEFAULT_OLDER_MESSAGES_PAGE_SIZE,
  mergeOlderMessagesWindow,
  pruneSessionCaches,
  touchSessionAccess,
  trimSessionMessages,
  trimSessionToolCards,
  type SessionMessageWindowMeta
} from "../session-retention";
import {
  addStreamingId,
  applyDeltaOpToMessages,
  buildExtraSessionCachesInput,
  collectExtraCacheDiff,
  collectQueueExemptSessionIds,
  commitBufferedDeltaBatch,
  omitEvictedWindowMeta,
  pickPrunedExtraCaches,
  removeStreamingId,
  type BufferedDeltaOp,
  type CommittedSessionCacheResult
} from "./session-cache-delta-ops";
import type { DesktopSliceCreator, DesktopStoreState, SessionSlice } from "./types";
import { syncSessionReviewComments } from "./session/review-comments-actions";

export {
  addStreamingId,
  applyDeltaOpToMessages,
  commitBufferedDeltaBatch,
  pickPrunedExtraCaches,
  removeStreamingId,
  type BufferedDeltaOp,
  type CommittedSessionCacheResult
};

type SliceSet = Parameters<DesktopSliceCreator<SessionSlice>>[0];
type SliceGet = Parameters<DesktopSliceCreator<SessionSlice>>[1];

/** 切换或新建激活会话前暂存旧会话输入/附件/评注并执行缓存淘汰，再恢复目标会话对应状态 */
export function commitSessionSwitchWithComposerCaches(params: {
  state: DesktopStoreState;
  targetSessionId: string;
  messages?: ChatMessage[];
  windowMode?: "replace" | "append";
  splitSessionId?: string | null;
  sessions?: DesktopSessionInfo[];
}) {
  const { state, targetSessionId } = params;
  const nextDrafts = { ...state.composerDraftsBySession };
  const nextAtts = { ...state.composerAttachmentsBySession };
  let nextReviewComments = state.reviewCommentsBySession ?? {};
  if (state.activeSessionId && state.activeSessionId !== targetSessionId) {
    nextDrafts[state.activeSessionId] = state.composerDraft;
    nextAtts[state.activeSessionId] = state.composerAttachments;
    nextReviewComments = syncSessionReviewComments(
      nextReviewComments,
      state.activeSessionId,
      state.reviewComments
    );
  }
  const cache = commitSessionCacheUpdate({
    state: {
      ...state,
      composerDraftsBySession: nextDrafts,
      composerAttachmentsBySession: nextAtts,
      reviewCommentsBySession: nextReviewComments
    },
    sessionId: targetSessionId,
    ...(params.messages !== undefined ? { messages: params.messages } : {}),
    ...(params.windowMode !== undefined ? { windowMode: params.windowMode } : {}),
    touch: true,
    prune: true,
    activeSessionId: targetSessionId,
    ...(params.splitSessionId !== undefined ? { splitSessionId: params.splitSessionId } : {}),
    ...(params.sessions !== undefined ? { sessions: params.sessions } : {})
  });
  const resolvedDrafts = cache.composerDraftsBySession ?? nextDrafts;
  const resolvedAtts = cache.composerAttachmentsBySession ?? nextAtts;
  const resolvedReviewComments = cache.reviewCommentsBySession ?? nextReviewComments;
  return {
    composerDraft: resolvedDrafts[targetSessionId] ?? "",
    composerAttachments: resolvedAtts[targetSessionId] ?? [],
    reviewComments: resolvedReviewComments[targetSessionId] ?? [],
    composerDraftsBySession: resolvedDrafts,
    composerAttachmentsBySession: resolvedAtts,
    reviewCommentsBySession: resolvedReviewComments,
    ...(cache.queueEditDraftsBySession ? { queueEditDraftsBySession: cache.queueEditDraftsBySession } : {}),
    ...(cache.taskGraphsBySession ? { taskGraphsBySession: cache.taskGraphsBySession } : {}),
    ...(cache.modelBySession ? { modelBySession: cache.modelBySession } : {}),
    ...(cache.thinkingLevelBySession ? { thinkingLevelBySession: cache.thinkingLevelBySession } : {}),
    ...(cache.queueRecoveryStatus ? { queueRecoveryStatus: cache.queueRecoveryStatus } : {}),
    messagesBySession: cache.messagesBySession,
    sessionAccessOrder: cache.sessionAccessOrder,
    messageWindowBySession: cache.messageWindowBySession
  };
}

/** 提交会话消息更新并执行 LRU 访问更新、滑动窗口元信息更新与缓存裁剪 */
export function commitSessionCacheUpdate(params: {
  state: DesktopStoreState;
  sessionId: string;
  messages?: ChatMessage[];
  preserveNonEmptyMemory?: boolean;
  touch?: boolean;
  prune?: boolean;
  activeSessionId?: string | null;
  splitSessionId?: string | null;
  streamingSessionIds?: readonly string[];
  sessions?: DesktopSessionInfo[];
  windowMode?: "replace" | "append";
  messageWindowOverride?: SessionMessageWindowMeta;
}): CommittedSessionCacheResult {
  let nextMessagesBySession = params.state.messagesBySession;
  let nextMessageWindowBySession: Record<string, SessionMessageWindowMeta> =
    params.state.messageWindowBySession ?? {};

  if (params.messages !== undefined) {
    const existingMessages = params.state.messagesBySession[params.sessionId];
    const hasActiveStreamingInMemory =
      Array.isArray(existingMessages) &&
      existingMessages.some(
        (m) => m.streaming || Boolean(m.tools?.some((t) => t.status === "running"))
      );
    const isSessionStreaming =
      params.state.streamingSessionIds.includes(params.sessionId) ||
      Boolean(params.streamingSessionIds?.includes(params.sessionId)) ||
      hasActiveStreamingInMemory;
    const shouldKeepExisting =
      params.preserveNonEmptyMemory === true &&
      Array.isArray(existingMessages) &&
      existingMessages.length > 0 &&
      (params.messages.length === 0 || isSessionStreaming);
    const effectiveMessages = shouldKeepExisting ? existingMessages : params.messages;
    const bounded = trimSessionToolCards(trimSessionMessages(effectiveMessages));
    nextMessagesBySession = {
      ...params.state.messagesBySession,
      [params.sessionId]: bounded
    };

    if (params.messageWindowOverride !== undefined) {
      nextMessageWindowBySession = {
        ...nextMessageWindowBySession,
        [params.sessionId]: params.messageWindowOverride
      };
    } else if (!shouldKeepExisting || !nextMessageWindowBySession[params.sessionId]) {
      const computedMeta = computeTrimmedWindowMeta({
        rawLength: effectiveMessages.length,
        keptLength: bounded.length,
        prevMeta: nextMessageWindowBySession[params.sessionId],
        mode: params.windowMode ?? "replace"
      });
      if (computedMeta !== nextMessageWindowBySession[params.sessionId]) {
        nextMessageWindowBySession = {
          ...nextMessageWindowBySession,
          [params.sessionId]: computedMeta
        };
      }
    }
  } else if (params.messageWindowOverride !== undefined) {
    nextMessageWindowBySession = {
      ...nextMessageWindowBySession,
      [params.sessionId]: params.messageWindowOverride
    };
  }

  const nextAccessOrder =
    params.touch !== false
      ? touchSessionAccess(params.state.sessionAccessOrder, params.sessionId)
      : params.state.sessionAccessOrder;

  if (params.prune === false) {
    return {
      messagesBySession: nextMessagesBySession,
      sessionAccessOrder: nextAccessOrder,
      messageWindowBySession: nextMessageWindowBySession
    };
  }

  const extraCachesInput = buildExtraSessionCachesInput(params.state);
  const openExemptIds = [
    ...collectOpenSessionIds(params.state.paneLayout),
    ...collectOpenSessionIds(params.state.chatPaneLayout),
    ...collectQueueExemptSessionIds(params.state)
  ];
  const pruned = pruneSessionCaches({
    messagesBySession: nextMessagesBySession,
    accessOrder: nextAccessOrder,
    activeSessionId:
      params.activeSessionId !== undefined ? params.activeSessionId : params.state.activeSessionId,
    splitSessionId:
      params.splitSessionId !== undefined ? params.splitSessionId : params.state.splitSessionId,
    exemptSessionIds: openExemptIds,
    streamingSessionIds: params.streamingSessionIds ?? params.state.streamingSessionIds,
    sessions: params.sessions ?? params.state.sessions,
    ...(params.state.composerDraftsBySession
      ? { draftsBySession: params.state.composerDraftsBySession }
      : {}),
    ...(Object.keys(extraCachesInput).length > 0 ? { extraCaches: extraCachesInput } : {})
  });

  for (const evictedId of pruned.evictedSessionIds) {
    clearComposerUiState(evictedId);
  }

  return {
    messagesBySession: pruned.messagesBySession,
    sessionAccessOrder: pruned.accessOrder,
    messageWindowBySession: omitEvictedWindowMeta(
      nextMessageWindowBySession,
      pruned.evictedSessionIds
    ),
    ...collectExtraCacheDiff(params.state, pruned)
  };
}

export type SessionWindowActions = Pick<
  SessionSlice,
  "loadOlderMessages" | "loadLatestMessagesWindow"
>;

/** 构造长会话向上分页加载与回到底部恢复最新窗口的 Store Action */
export function createSessionWindowActions(
  set: SliceSet,
  get: SliceGet
): SessionWindowActions {
  return {
    loadOlderMessages: async (sessionId, opts) => {
      const state = get();
      const sid = sessionId ?? state.activeSessionId;
      if (!sid) {
        return { loaded: 0, hasMoreBefore: false, windowStart: 0, totalMessages: 0 };
      }

      const meta = state.messageWindowBySession?.[sid];
      const sessionPath =
        state.sessions.find((s) => s.id === sid)?.path ??
        (state.activeSessionId === sid ? state.activeSessionPath : null);
      if (
        !meta ||
        !meta.hasMoreBefore ||
        meta.windowStart <= 0 ||
        meta.loadingOlder ||
        !sessionPath
      ) {
        return {
          loaded: 0,
          hasMoreBefore: Boolean(meta?.hasMoreBefore && (meta?.windowStart ?? 0) > 0),
          windowStart: meta?.windowStart ?? 0,
          totalMessages: meta?.totalMessages ?? (state.messagesBySession[sid]?.length ?? 0)
        };
      }

      const api = getDesktopClient();
      if (typeof api.sessionsReadRange !== "function") {
        return {
          loaded: 0,
          hasMoreBefore: meta.hasMoreBefore,
          windowStart: meta.windowStart,
          totalMessages: meta.totalMessages
        };
      }

      set((cur) => {
        const curMeta = cur.messageWindowBySession?.[sid];
        if (!curMeta) return cur;
        return {
          messageWindowBySession: {
            ...(cur.messageWindowBySession ?? {}),
            [sid]: { ...curMeta, loadingOlder: true }
          }
        };
      });

      try {
        const page = await api.sessionsReadRange({
          sessionId: sid,
          sessionPath,
          beforeIndex: meta.windowStart,
          limit: opts?.limit ?? DEFAULT_OLDER_MESSAGES_PAGE_SIZE
        });

        if (!page || !Array.isArray(page.messages) || page.messages.length === 0) {
          let emptyResult = {
            loaded: 0,
            hasMoreBefore: false,
            windowStart: meta.windowStart,
            totalMessages: meta.totalMessages
          };
          set((cur) => {
            const curMeta = cur.messageWindowBySession?.[sid];
            if (!curMeta) return cur;
            const nextMeta: SessionMessageWindowMeta = {
              ...curMeta,
              hasMoreBefore: false,
              loadingOlder: false
            };
            emptyResult = {
              loaded: 0,
              hasMoreBefore: false,
              windowStart: nextMeta.windowStart,
              totalMessages: nextMeta.totalMessages
            };
            return {
              messageWindowBySession: {
                ...(cur.messageWindowBySession ?? {}),
                [sid]: nextMeta
              }
            };
          });
          return emptyResult;
        }

        let result = {
          loaded: 0,
          hasMoreBefore: false,
          windowStart: meta.windowStart,
          totalMessages: meta.totalMessages
        };
        set((cur) => {
          const curMeta = cur.messageWindowBySession?.[sid];
          if (!curMeta) return cur;
          const currentMessages = cur.messagesBySession[sid] ?? [];
          const merged = mergeOlderMessagesWindow({
            currentMessages,
            olderMessages: page.messages,
            olderOffset: page.offset,
            totalMessages: Math.max(page.totalMessages ?? 0, curMeta.totalMessages)
          });
          const finalMessages = trimSessionToolCards(merged.messages);
          const nextMeta: SessionMessageWindowMeta = {
            ...merged.meta,
            loadingOlder: false
          };
          const cache = commitSessionCacheUpdate({
            state: cur,
            sessionId: sid,
            messages: finalMessages,
            messageWindowOverride: nextMeta,
            touch: true,
            prune: true
          });
          result = {
            loaded: merged.prependedCount,
            hasMoreBefore: nextMeta.hasMoreBefore,
            windowStart: nextMeta.windowStart,
            totalMessages: nextMeta.totalMessages
          };
          return {
            messagesBySession: cache.messagesBySession,
            sessionAccessOrder: cache.sessionAccessOrder,
            messageWindowBySession: cache.messageWindowBySession,
            ...pickPrunedExtraCaches(cache)
          };
        });
        return result;
      } catch {
        // catch-ok: 分页加载更早消息失败时复位加载态，避免界面锁死
        let fallback: {
          loaded: number;
          hasMoreBefore: boolean;
          windowStart: number;
          totalMessages: number;
        } = {
          loaded: 0,
          hasMoreBefore: meta.hasMoreBefore,
          windowStart: meta.windowStart,
          totalMessages: meta.totalMessages
        };
        set((cur) => {
          const curMeta = cur.messageWindowBySession?.[sid];
          if (!curMeta) return cur;
          const resetMeta: SessionMessageWindowMeta = {
            ...curMeta,
            loadingOlder: false
          };
          fallback = {
            loaded: 0,
            hasMoreBefore: resetMeta.hasMoreBefore,
            windowStart: resetMeta.windowStart,
            totalMessages: resetMeta.totalMessages
          };
          return {
            messageWindowBySession: {
              ...(cur.messageWindowBySession ?? {}),
              [sid]: resetMeta
            }
          };
        });
        return fallback;
      }
    },

    loadLatestMessagesWindow: async (sessionId) => {
      const state = get();
      const sid = sessionId ?? state.activeSessionId;
      if (!sid) return;
      const meta = state.messageWindowBySession?.[sid];
      const sessionPath =
        state.sessions.find((s) => s.id === sid)?.path ??
        (state.activeSessionId === sid ? state.activeSessionPath : null);
      if (!meta?.hasMoreAfter || !sessionPath) return;

      const api = getDesktopClient();
      try {
        if (typeof api.sessionsReadRange === "function") {
          let page = await api.sessionsReadRange({
            sessionId: sid,
            sessionPath,
            beforeIndex: meta.totalMessages,
            limit: DEFAULT_MAX_MESSAGES_PER_SESSION
          });
          if (page && page.hasMoreAfter && page.totalMessages > meta.totalMessages) {
            page = await api.sessionsReadRange({
              sessionId: sid,
              sessionPath,
              beforeIndex: page.totalMessages,
              limit: DEFAULT_MAX_MESSAGES_PER_SESSION
            });
          }
          if (page && Array.isArray(page.messages)) {
            set((cur) => {
              if (!cur.messageWindowBySession?.[sid]) return cur;
              const kept = trimSessionToolCards(trimSessionMessages(page.messages));
              const total = Math.max(page.totalMessages ?? 0, page.offset + kept.length);
              const windowStart = Math.max(0, total - kept.length);
              const nextMeta: SessionMessageWindowMeta = {
                windowStart,
                totalMessages: total,
                hasMoreBefore: windowStart > 0,
                hasMoreAfter: false,
                loadingOlder: false
              };
              const cache = commitSessionCacheUpdate({
                state: cur,
                sessionId: sid,
                messages: kept,
                messageWindowOverride: nextMeta,
                touch: true,
                prune: true
              });
              return {
                messagesBySession: cache.messagesBySession,
                sessionAccessOrder: cache.sessionAccessOrder,
                messageWindowBySession: cache.messageWindowBySession,
                ...pickPrunedExtraCaches(cache)
              };
            });
            return;
          }
        }

        if (typeof api.sessionsRead === "function") {
          const detail = await api.sessionsRead({
            sessionPath,
            permissionMode: state.permissionMode
          });
          set((cur) => {
            if (!cur.messageWindowBySession?.[sid]) return cur;
            const cache = commitSessionCacheUpdate({
              state: cur,
              sessionId: sid,
              messages: detail.messages,
              windowMode: "replace",
              touch: true,
              prune: true
            });
            return {
              messagesBySession: cache.messagesBySession,
              sessionAccessOrder: cache.sessionAccessOrder,
              messageWindowBySession: cache.messageWindowBySession,
              ...pickPrunedExtraCaches(cache)
            };
          });
        }
      } catch {
        // catch-ok: 切回最新消息窗口失败时保留当前窗口状态，避免界面崩溃
      }
    }
  };
}
