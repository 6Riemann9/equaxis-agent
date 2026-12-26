import type {
  ChatMessage,
  InlineReviewComment,
  SessionTaskGraph
} from "@shared/protocol";
import type { ComposerAttachment } from "../../lib/composer-attachments";
import { clearComposerUiState } from "../../lib/composer-ui-state";
import { collectOpenSessionIds } from "../../lib/split-layout";
import {
  computeTrimmedWindowMeta,
  DEFAULT_MAX_CACHED_SESSIONS,
  DEFAULT_MAX_MESSAGES_PER_SESSION,
  pruneSessionCaches,
  touchSessionAccess,
  trimSessionMessages,
  trimSessionToolCards,
  type SessionMessageWindowMeta
} from "../session-retention";
import type { RecoveryStatus } from "../window-queue-recovery";
import type { DesktopStoreState } from "./types";

/** 节流缓冲的流式增量合并操作 */
export interface BufferedDeltaOp {
  sessionId: string;
  messageId: string;
  textDelta: string;
  thinkingDelta: string;
  toolUpdates: Map<string, string>;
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
  modelBySession?: Record<string, { provider: string; id: string }>;
  thinkingLevelBySession?: Record<string, string>;
  queueRecoveryStatus?: Record<string, RecoveryStatus>;
}

export function omitEvictedWindowMeta(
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

function findMessageIndexReverse(
  messages: readonly ChatMessage[],
  messageId: string
): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].id === messageId) return i;
  }
  return -1;
}

function applyDeltaOpInPlace(nextMessages: ChatMessage[], op: BufferedDeltaOp): void {
  const idx = findMessageIndexReverse(nextMessages, op.messageId);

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
    return;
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
}

/** 将单个缓冲增量合并到消息数组副本中（倒序查找流式尾部消息，避免 400 条会话 O(N) 扫描） */
export function applyDeltaOpToMessages(
  prevMessages: readonly ChatMessage[],
  op: BufferedDeltaOp
): ChatMessage[] {
  const nextMessages = [...prevMessages];
  applyDeltaOpInPlace(nextMessages, op);
  return nextMessages;
}

export function buildExtraSessionCachesInput(
  state: DesktopStoreState
): Record<string, Record<string, unknown>> {
  const extra: Record<string, Record<string, unknown>> = {};
  if (state.composerAttachmentsBySession) {
    extra.composerAttachmentsBySession = state.composerAttachmentsBySession;
  }
  if (state.reviewCommentsBySession) {
    extra.reviewCommentsBySession = state.reviewCommentsBySession;
  }
  if (state.queueEditDraftsBySession) {
    extra.queueEditDraftsBySession = state.queueEditDraftsBySession;
  }
  if (state.taskGraphsBySession) {
    extra.taskGraphsBySession = state.taskGraphsBySession;
  }
  if (state.modelBySession) {
    extra.modelBySession = state.modelBySession;
  }
  if (state.thinkingLevelBySession) {
    extra.thinkingLevelBySession = state.thinkingLevelBySession;
  }
  if (state.queueRecoveryStatus) {
    extra.queueRecoveryStatus = state.queueRecoveryStatus;
  }
  return extra;
}

export function collectExtraCacheDiff(
  state: DesktopStoreState,
  pruned: ReturnType<typeof pruneSessionCaches>
): Partial<
  Pick<
    CommittedSessionCacheResult,
    | "composerDraftsBySession"
    | "composerAttachmentsBySession"
    | "reviewCommentsBySession"
    | "queueEditDraftsBySession"
    | "taskGraphsBySession"
    | "modelBySession"
    | "thinkingLevelBySession"
    | "queueRecoveryStatus"
  >
> {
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
  const nextModels = pruned.extraCaches?.modelBySession as
    | Record<string, { provider: string; id: string }>
    | undefined;
  const nextThinking = pruned.extraCaches?.thinkingLevelBySession as
    | Record<string, string>
    | undefined;
  const nextRecovery = pruned.extraCaches?.queueRecoveryStatus as
    | Record<string, RecoveryStatus>
    | undefined;

  return {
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
      : {}),
    ...(nextModels && nextModels !== state.modelBySession
      ? { modelBySession: nextModels }
      : {}),
    ...(nextThinking && nextThinking !== state.thinkingLevelBySession
      ? { thinkingLevelBySession: nextThinking }
      : {}),
    ...(nextRecovery && nextRecovery !== state.queueRecoveryStatus
      ? { queueRecoveryStatus: nextRecovery }
      : {})
  };
}

function exceedsSessionCacheCount(
  messagesBySession: Record<string, ChatMessage[]>,
  draftsBySession: Record<string, string> | undefined,
  extraCaches: Record<string, Record<string, unknown>>,
  maxSessions: number
): boolean {
  const seen = new Set<string>();
  for (const key of Object.keys(messagesBySession)) {
    seen.add(key);
    if (seen.size > maxSessions) return true;
  }
  if (draftsBySession) {
    for (const key of Object.keys(draftsBySession)) {
      seen.add(key);
      if (seen.size > maxSessions) return true;
    }
  }
  for (const cacheMap of Object.values(extraCaches)) {
    for (const key of Object.keys(cacheMap)) {
      seen.add(key);
      if (seen.size > maxSessions) return true;
    }
  }
  return false;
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

export function collectQueueExemptSessionIds(state: DesktopStoreState): string[] {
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
  composerDraftsBySession?: Record<string, string>;
  composerAttachmentsBySession?: Record<string, ComposerAttachment[]>;
  reviewCommentsBySession?: Record<string, InlineReviewComment[]>;
  queueEditDraftsBySession?: Record<string, Record<string, string>>;
  taskGraphsBySession?: Record<string, SessionTaskGraph>;
  modelBySession?: Record<string, { provider: string; id: string }>;
  thinkingLevelBySession?: Record<string, string>;
  queueRecoveryStatus?: Record<string, RecoveryStatus>;
} {
  const nextMessagesBySession = { ...state.messagesBySession };
  const prevWindowBySession: Record<string, SessionMessageWindowMeta> =
    state.messageWindowBySession ?? {};
  let nextMessageWindowBySession: Record<string, SessionMessageWindowMeta> = prevWindowBySession;
  let windowCloned = false;
  let nextAccessOrder = state.sessionAccessOrder;
  let nextStreamingIds = state.streamingSessionIds;
  let introducedNewSession = false;

  for (const [sid, sessionOps] of opsBySession.entries()) {
    const hadPrev = Object.prototype.hasOwnProperty.call(state.messagesBySession, sid);
    if (!hadPrev) introducedNewSession = true;
    const msgs: ChatMessage[] = [...(nextMessagesBySession[sid] ?? [])];
    for (const op of sessionOps) {
      applyDeltaOpInPlace(msgs, op);
    }
    const trimmed = trimSessionToolCards(trimSessionMessages(msgs));
    nextMessagesBySession[sid] = trimmed;
    const prevMeta = prevWindowBySession[sid];
    const nextMeta = computeTrimmedWindowMeta({
      rawLength: msgs.length,
      keptLength: trimmed.length,
      prevMeta,
      mode: "append"
    });
    if (nextMeta !== prevMeta) {
      if (!windowCloned) {
        nextMessageWindowBySession = { ...prevWindowBySession };
        windowCloned = true;
      }
      nextMessageWindowBySession[sid] = nextMeta;
    }
    nextStreamingIds = addStreamingId(nextStreamingIds, sid);
    nextAccessOrder = touchSessionAccess(nextAccessOrder, sid);
  }

  const extraCachesInput = buildExtraSessionCachesInput(state);
  // 流式增量快路径：若本次未引入新会话、缓存会话总数未超上限且其余会话未超单会话消息上限，
  // 则无需每 24ms 全量重扫 11 个未改动会话的 400 条消息与 200 张工具卡片。
  const needsFullPrune =
    introducedNewSession ||
    exceedsSessionCacheCount(
      nextMessagesBySession,
      state.composerDraftsBySession,
      extraCachesInput,
      DEFAULT_MAX_CACHED_SESSIONS
    ) ||
    Object.entries(nextMessagesBySession).some(
      ([sid, list]) => !opsBySession.has(sid) && list.length > DEFAULT_MAX_MESSAGES_PER_SESSION
    );

  if (!needsFullPrune) {
    return {
      messagesBySession: nextMessagesBySession,
      sessionAccessOrder: nextAccessOrder,
      streamingSessionIds: nextStreamingIds,
      messageWindowBySession: nextMessageWindowBySession
    };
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
    ...collectExtraCacheDiff(state, pruned)
  };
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
    | "modelBySession"
    | "thinkingLevelBySession"
    | "queueRecoveryStatus"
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
    ...(cache.taskGraphsBySession ? { taskGraphsBySession: cache.taskGraphsBySession } : {}),
    ...(cache.modelBySession ? { modelBySession: cache.modelBySession } : {}),
    ...(cache.thinkingLevelBySession ? { thinkingLevelBySession: cache.thinkingLevelBySession } : {}),
    ...(cache.queueRecoveryStatus ? { queueRecoveryStatus: cache.queueRecoveryStatus } : {})
  };
}
