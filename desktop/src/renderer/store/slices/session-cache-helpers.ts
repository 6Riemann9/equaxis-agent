import type {
  ChatMessage,
  DesktopSessionInfo,
  InlineReviewComment,
  SessionTaskGraph
} from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import type { ComposerAttachment } from "../../lib/composer-attachments";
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
import type { DesktopSliceCreator, DesktopStoreState, SessionSlice } from "./types";
import { syncSessionReviewComments } from "./session/review-comments-actions";

type SliceSet = Parameters<DesktopSliceCreator<SessionSlice>>[0];
type SliceGet = Parameters<DesktopSliceCreator<SessionSlice>>[1];

/** 节流缓冲的流式增量合并操作 */
export interface BufferedDeltaOp {
  sessionId: string;
  messageId: string;
  textDelta: string;
  thinkingDelta: string;
  toolUpdates: Map<string, string>;
}

function omitEvictedWindowMeta(
  source: Record<string, SessionMessageWindowMeta>,
  evictedIds: readonly string[]
): Record<string, SessionMessageWindowMeta> {
  if (evictedIds.length === 0) return source;
  const evictedSet = new Set(evictedIds);
  let removed = false;
  const next: Record<string, SessionMessageWindowMeta> = {};
  for (const key of Object.keys(source)) {
    if (evictedSet.has(key)) {
      removed = true;
      continue;
    }
    next[key] = source[key];
  }
  return removed ? next : source;
}

/** 将单个缓冲增量合并到消息数组副本中 */
export function applyDeltaOpToMessages(
  prevMessages: readonly ChatMessage[],
  op: BufferedDeltaOp
): ChatMessage[] {
  const nextMessages = [...prevMessages];
  const idx = nextMessages.findIndex((m) => m.id === op.messageId);

  if (idx === -1) {
    if (op.textDelta || op.thinkingDelta) {
      nextMessages.push({
        id: op.messageId,
        role: "assistant",
        text: op.textDelta,
        ...(op.thinkingDelta ? { thinking: op.thinkingDelta } : {}),
        timestamp: Date.now(),
        streaming: true
      });
    }
    return nextMessages;
  }

  const target = nextMessages[idx];
  let nextTools = target.tools;
  if (op.toolUpdates.size > 0 && target.tools && target.tools.length > 0) {
    let toolsChanged = false;
    const mappedTools = target.tools.map((tool) => {
      const updatedOutput = op.toolUpdates.get(tool.id);
      if (updatedOutput === undefined) return tool;
      toolsChanged = true;
      return { ...tool, output: updatedOutput };
    });
    if (toolsChanged) {
      nextTools = mappedTools;
    }
  }

  nextMessages[idx] = {
    ...target,
    ...(op.textDelta ? { text: `${target.text}${op.textDelta}` } : {}),
    ...(op.thinkingDelta ? { thinking: `${target.thinking ?? ""}${op.thinkingDelta}` } : {}),
    ...(nextTools !== target.tools ? { tools: nextTools } : {}),
    ...(op.textDelta || op.thinkingDelta ? { streaming: true } : {})
  };

  return nextMessages;
}

/** 将会话 ID 幂等加入流式运行中集合 */
export function addStreamingId(list: readonly string[], sessionId: string): string[] {
  if (!sessionId || list.includes(sessionId)) return list as string[];
  return [...list, sessionId];
}

/** 从流式运行中集合移除指定会话 ID */
export function removeStreamingId(list: readonly string[], sessionId: string): string[] {
  if (!sessionId || !list.includes(sessionId)) return list as string[];
  return list.filter((id) => id !== sessionId);
}

function collectQueueExemptSessionIds(state: DesktopStoreState): string[] {
  const ids: string[] = [];
  for (const [sid, list] of Object.entries(state.queuedPromptsBySession ?? {})) {
    if (Array.isArray(list) && list.length > 0) ids.push(sid);
  }
  for (const [sid, hold] of Object.entries(state.queueHolds ?? {})) {
    if (hold) ids.push(sid);
  }
  return ids;
}

/** 批量冲刷节流后的流式增量更新并同步推进窗口元数据与 LRU 缓存淘汰 */
export function commitBufferedDeltaBatch(
  state: DesktopStoreState,
  opsBySession: ReadonlyMap<string, BufferedDeltaOp[]>
): {
  messagesBySession: Record<string, ChatMessage[]>;
  sessionAccessOrder: string[];
  streamingSessionIds: string[];
  messageWindowBySession: Record<string, SessionMessageWindowMeta>;
} {
  const nextMessagesBySession = { ...state.messagesBySession };
  const nextMessageWindowBySession: Record<string, SessionMessageWindowMeta> = {
    ...(state.messageWindowBySession ?? {})
  };
  let nextAccessOrder = state.sessionAccessOrder;
  let nextStreamingIds = state.streamingSessionIds;

  for (const [sid, sessionOps] of opsBySession.entries()) {
    let msgs: ChatMessage[] = nextMessagesBySession[sid] ?? [];
    for (const op of sessionOps) {
      msgs = applyDeltaOpToMessages(msgs, op);
    }
    const trimmed = trimSessionToolCards(trimSessionMessages(msgs));
    nextMessagesBySession[sid] = trimmed;
    nextMessageWindowBySession[sid] = computeTrimmedWindowMeta({
      rawLength: msgs.length,
      keptLength: trimmed.length,
      prevMeta: nextMessageWindowBySession[sid],
      mode: "append"
    });
    nextStreamingIds = addStreamingId(nextStreamingIds, sid);
    nextAccessOrder = touchSessionAccess(nextAccessOrder, sid);
  }

  const extraCachesInput: Record<string, Record<string, unknown>> = {};
  if (state.composerAttachmentsBySession) {
    extraCachesInput.composerAttachmentsBySession = state.composerAttachmentsBySession;
  }
  if (state.reviewCommentsBySession) {
    extraCachesInput.reviewCommentsBySession = state.reviewCommentsBySession;
  }
  if (state.queueEditDraftsBySession) {
    extraCachesInput.queueEditDraftsBySession = state.queueEditDraftsBySession;
  }
  if (state.taskGraphsBySession) {
    extraCachesInput.taskGraphsBySession = state.taskGraphsBySession;
  }
  const openExemptIds = [
    ...collectOpenSessionIds(state.paneLayout),
    ...collectOpenSessionIds(state.chatPaneLayout),
    ...collectQueueExemptSessionIds(state)
  ];
  const pruned = pruneSessionCaches({
    messagesBySession: nextMessagesBySession,
    accessOrder: nextAccessOrder,
    activeSessionId: state.activeSessionId,
    splitSessionId: state.splitSessionId,
    exemptSessionIds: openExemptIds,
    streamingSessionIds: nextStreamingIds,
    sessions: state.sessions,
    ...(state.composerDraftsBySession ? { draftsBySession: state.composerDraftsBySession } : {}),
    ...(Object.keys(extraCachesInput).length > 0 ? { extraCaches: extraCachesInput } : {})
  });

  const nextDrafts = pruned.draftsBySession;
  const nextAtts = pruned.extraCaches?.composerAttachmentsBySession as
    | Record<string, ComposerAttachment[]>
    | undefined;
  const nextReviewComments = pruned.extraCaches?.reviewCommentsBySession as
    | Record<string, InlineReviewComment[]>
    | undefined;
  const nextQueueEditDrafts = pruned.extraCaches?.queueEditDraftsBySession as
    | Record<string, Record<string, string>>
    | undefined;
  const nextGraphs = pruned.extraCaches?.taskGraphsBySession as
    | Record<string, SessionTaskGraph>
    | undefined;
  for (const evictedId of pruned.evictedSessionIds) {
    clearComposerUiState(evictedId);
  }

  return {
    messagesBySession: pruned.messagesBySession,
    sessionAccessOrder: pruned.accessOrder,
    streamingSessionIds: nextStreamingIds,
    messageWindowBySession: omitEvictedWindowMeta(
      nextMessageWindowBySession,
      pruned.evictedSessionIds
    ),
    ...(nextDrafts && nextDrafts !== state.composerDraftsBySession
      ? { composerDraftsBySession: nextDrafts }
      : {}),
    ...(nextAtts && nextAtts !== state.composerAttachmentsBySession
      ? { composerAttachmentsBySession: nextAtts }
      : {}),
    ...(nextReviewComments && nextReviewComments !== state.reviewCommentsBySession
      ? { reviewCommentsBySession: nextReviewComments }
      : {}),
    ...(nextQueueEditDrafts && nextQueueEditDrafts !== state.queueEditDraftsBySession
      ? { queueEditDraftsBySession: nextQueueEditDrafts }
      : {}),
    ...(nextGraphs && nextGraphs !== state.taskGraphsBySession
      ? { taskGraphsBySession: nextGraphs }
      : {})
  };
}

/** 构造缓存提交补丁对象，仅携带真实发生过变化的派生缓存映射以减少无效状态 diff */
export interface CommittedSessionCacheResult {
  messagesBySession: Record<string, ChatMessage[]>;
  sessionAccessOrder: string[];
  messageWindowBySession: Record<string, SessionMessageWindowMeta>;
  composerDraftsBySession?: Record<string, string>;
  composerAttachmentsBySession?: Record<string, ComposerAttachment[]>;
  reviewCommentsBySession?: Record<string, InlineReviewComment[]>;
  queueEditDraftsBySession?: Record<string, Record<string, string>>;
  taskGraphsBySession?: Record<string, SessionTaskGraph>;
}

/** 提取 commitSessionCacheUpdate 中因 LRU 淘汰而发生变化的所有派生缓存字段 */
export function pickPrunedExtraCaches(
  cache: CommittedSessionCacheResult
): Partial<
  Pick<
    CommittedSessionCacheResult,
    | "composerDraftsBySession"
    | "composerAttachmentsBySession"
    | "reviewCommentsBySession"
    | "queueEditDraftsBySession"
    | "taskGraphsBySession"
  >
> {
  return {
    ...(cache.composerDraftsBySession ? { composerDraftsBySession: cache.composerDraftsBySession } : {}),
    ...(cache.composerAttachmentsBySession
      ? { composerAttachmentsBySession: cache.composerAttachmentsBySession }
      : {}),
    ...(cache.reviewCommentsBySession
      ? { reviewCommentsBySession: cache.reviewCommentsBySession }
      : {}),
    ...(cache.queueEditDraftsBySession
      ? { queueEditDraftsBySession: cache.queueEditDraftsBySession }
      : {}),
    ...(cache.taskGraphsBySession ? { taskGraphsBySession: cache.taskGraphsBySession } : {})
  };
}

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
      nextMessageWindowBySession = {
        ...nextMessageWindowBySession,
        [params.sessionId]: computedMeta
      };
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

  const extraCachesInput: Record<string, Record<string, unknown>> = {};
  if (params.state.composerAttachmentsBySession) {
    extraCachesInput.composerAttachmentsBySession = params.state.composerAttachmentsBySession;
  }
  if (params.state.reviewCommentsBySession) {
    extraCachesInput.reviewCommentsBySession = params.state.reviewCommentsBySession;
  }
  if (params.state.queueEditDraftsBySession) {
    extraCachesInput.queueEditDraftsBySession = params.state.queueEditDraftsBySession;
  }
  if (params.state.taskGraphsBySession) {
    extraCachesInput.taskGraphsBySession = params.state.taskGraphsBySession;
  }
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

  const nextDrafts = pruned.draftsBySession;
  const nextAtts = pruned.extraCaches?.composerAttachmentsBySession as
    | Record<string, ComposerAttachment[]>
    | undefined;
  const nextReviewComments = pruned.extraCaches?.reviewCommentsBySession as
    | Record<string, InlineReviewComment[]>
    | undefined;
  const nextQueueEditDrafts = pruned.extraCaches?.queueEditDraftsBySession as
    | Record<string, Record<string, string>>
    | undefined;
  const nextGraphs = pruned.extraCaches?.taskGraphsBySession as
    | Record<string, SessionTaskGraph>
    | undefined;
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
    ...(nextDrafts && nextDrafts !== params.state.composerDraftsBySession
      ? { composerDraftsBySession: nextDrafts }
      : {}),
    ...(nextAtts && nextAtts !== params.state.composerAttachmentsBySession
      ? { composerAttachmentsBySession: nextAtts }
      : {}),
    ...(nextReviewComments && nextReviewComments !== params.state.reviewCommentsBySession
      ? { reviewCommentsBySession: nextReviewComments }
      : {}),
    ...(nextQueueEditDrafts && nextQueueEditDrafts !== params.state.queueEditDraftsBySession
      ? { queueEditDraftsBySession: nextQueueEditDrafts }
      : {}),
    ...(nextGraphs && nextGraphs !== params.state.taskGraphsBySession
      ? { taskGraphsBySession: nextGraphs }
      : {})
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
