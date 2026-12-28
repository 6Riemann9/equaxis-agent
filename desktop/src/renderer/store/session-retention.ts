import type { ChatMessage, DesktopSessionInfo, ToolExecutionCard } from "@shared/protocol";

/** 默认最多保留在内存中的完整会话缓存数量 */
export const DEFAULT_MAX_CACHED_SESSIONS = 12;

/** 单会话默认保留的最大消息条数 */
export const DEFAULT_MAX_MESSAGES_PER_SESSION = 400;

/** 单会话默认保留的最大工具执行卡片数 */
export const DEFAULT_MAX_TOOL_CARDS_PER_SESSION = 200;

/** 向上分页拉取历史消息时的默认每页条数 */
export const DEFAULT_OLDER_MESSAGES_PAGE_SIZE = 100;

/** 会话当前内存消息滑动窗口的元数据 */
export interface SessionMessageWindowMeta {
  /** 当前内存窗口第一条消息在完整持久化会话中的 0-based 索引偏移 */
  windowStart: number;
  /** 持久化会话总消息数（至少 >= windowStart + currentCount） */
  totalMessages: number;
  /** 顶部是否还有更早历史消息可向上加载 */
  hasMoreBefore: boolean;
  /** 尾部是否还有更新消息未在当前滑动窗口内（向上翻到头后尾部被裁时为 true） */
  hasMoreAfter: boolean;
  /** 是否正在拉取更早批次 */
  loadingOlder?: boolean;
}

/** 会话内存保留策略上限配置 */
export interface SessionRetentionLimits {
  maxCachedSessions?: number;
  maxMessagesPerSession?: number;
  maxToolCardsPerSession?: number;
}

/** pruneSessionCaches 的输入结构 */
export interface PruneSessionCachesInput extends SessionRetentionLimits {
  messagesBySession: Record<string, ChatMessage[]>;
  accessOrder?: readonly string[];
  activeSessionId?: string | null;
  splitSessionId?: string | null;
  exemptSessionIds?: Iterable<string | null | undefined>;
  streamingSessionIds?: Iterable<string>;
  sessions?: readonly Pick<DesktopSessionInfo, "id" | "isRunning">[];
  draftsBySession?: Record<string, string>;
  extraCaches?: Record<string, Record<string, unknown>>;
}

/** pruneSessionCaches 的裁剪结果 */
export interface PruneSessionCachesResult {
  messagesBySession: Record<string, ChatMessage[]>;
  accessOrder: string[];
  evictedSessionIds: string[];
  keptSessionIds: string[];
  exemptSessionIds: string[];
  draftsBySession?: Record<string, string>;
  extraCaches?: Record<string, Record<string, unknown>>;
  changed: boolean;
}

function normalizeLimit(raw: number | undefined, fallback: number): number {
  if (typeof raw !== "number" || Number.isNaN(raw)) {
    return fallback;
  }
  if (!Number.isFinite(raw)) {
    return raw > 0 ? Number.MAX_SAFE_INTEGER : 0;
  }
  return Math.max(0, Math.floor(raw));
}

function isMessageActiveOrStreaming(message: ChatMessage): boolean {
  if (message.streaming) return true;
  if (!message.tools || message.tools.length === 0) return false;
  return message.tools.some((tool) => tool.status === "running");
}

function isChatMessageArray(
  items: readonly ChatMessage[] | readonly ToolExecutionCard[]
): items is readonly ChatMessage[] {
  if (items.length === 0) return true;
  return "role" in items[0];
}

/**
 * 更新会话 LRU 访问顺序列表（队首为最久未访问，队尾为最近访问）。
 * 返回新数组且自动去重，不修改传入原数组。
 */
export function touchSessionAccess(
  accessOrder: readonly string[],
  sessionId: string | null | undefined
): string[] {
  const seen = new Set<string>();
  const next: string[] = [];
  for (const id of accessOrder) {
    if (!id || id === sessionId || seen.has(id)) continue;
    seen.add(id);
    next.push(id);
  }
  if (sessionId) {
    next.push(sessionId);
  }
  return next;
}

/**
 * 从 LRU 访问顺序列表中移除指定会话（例如删除会话时调用）。
 */
export function removeSessionAccess(
  accessOrder: readonly string[],
  sessionId: string | null | undefined
): string[] {
  if (!sessionId) return [...accessOrder];
  return accessOrder.filter((id) => Boolean(id) && id !== sessionId);
}

/**
 * 截断单会话消息列表至上限，优先淘汰最旧的已落盘消息，
 * 保护仍处于流式输出或包含运行中工具卡片的消息，并严格遵守 maxMessages 上限。
 */
export function trimSessionMessages(
  messages: readonly ChatMessage[],
  maxMessages = DEFAULT_MAX_MESSAGES_PER_SESSION
): ChatMessage[] {
  const limit = normalizeLimit(maxMessages, DEFAULT_MAX_MESSAGES_PER_SESSION);
  if (limit === 0) return [];
  if (messages.length <= limit) {
    return messages as ChatMessage[];
  }

  let toDrop = messages.length - limit;
  // 快路径：最旧的 toDrop 条消息均无流式或运行中工具时直接 slice，避免分配位图与二次遍历
  let hasEarlyActive = false;
  for (let i = 0; i < toDrop; i += 1) {
    if (isMessageActiveOrStreaming(messages[i])) {
      hasEarlyActive = true;
      break;
    }
  }
  if (!hasEarlyActive) {
    return messages.slice(toDrop);
  }

  const dropped = new Uint8Array(messages.length);

  // 第一轮：按从旧到新顺序优先淘汰非流式消息
  for (let i = 0; i < messages.length && toDrop > 0; i += 1) {
    if (!isMessageActiveOrStreaming(messages[i])) {
      dropped[i] = 1;
      toDrop -= 1;
    }
  }

  // 第二轮：若受保护消息本身也超出上限，仍按最旧优先裁齐上限
  for (let i = 0; i < messages.length && toDrop > 0; i += 1) {
    if (dropped[i] === 0) {
      dropped[i] = 1;
      toDrop -= 1;
    }
  }

  const kept: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (dropped[i] === 0) kept.push(messages[i]);
  }
  return kept;
}

function buildDroppedCardMask<T>(
  items: readonly T[],
  totalCount: number,
  limit: number,
  isRunning: (item: T) => boolean
): Uint8Array {
  let toDrop = totalCount - limit;
  const dropped = new Uint8Array(totalCount);

  for (let i = 0; i < totalCount && toDrop > 0; i += 1) {
    if (!isRunning(items[i])) {
      dropped[i] = 1;
      toDrop -= 1;
    }
  }

  for (let i = 0; i < totalCount && toDrop > 0; i += 1) {
    if (dropped[i] === 0) {
      dropped[i] = 1;
      toDrop -= 1;
    }
  }

  return dropped;
}

/**
 * 截断单会话中的工具卡片总量（支持直接传入消息数组或扁平 ToolExecutionCard 数组）。
 * 优先淘汰最旧的已完成/失败卡片，尽量保留运行中卡片并严格不超过 maxToolCards。
 */
export function trimSessionToolCards(
  messages: readonly ChatMessage[],
  maxToolCards?: number
): ChatMessage[];
export function trimSessionToolCards(
  toolCards: readonly ToolExecutionCard[],
  maxToolCards?: number
): ToolExecutionCard[];
export function trimSessionToolCards(
  items: readonly ChatMessage[] | readonly ToolExecutionCard[],
  maxToolCards = DEFAULT_MAX_TOOL_CARDS_PER_SESSION
): ChatMessage[] | ToolExecutionCard[] {
  if (items.length === 0) return [];
  const limit = normalizeLimit(maxToolCards, DEFAULT_MAX_TOOL_CARDS_PER_SESSION);

  if (!isChatMessageArray(items)) {
    const cards = items as readonly ToolExecutionCard[];
    if (limit === 0) return [];
    if (cards.length <= limit) return cards as ToolExecutionCard[];
    const dropped = buildDroppedCardMask(
      cards,
      cards.length,
      limit,
      (card) => card.status === "running"
    );
    const kept: ToolExecutionCard[] = [];
    for (let i = 0; i < cards.length; i += 1) {
      if (dropped[i] === 0) kept.push(cards[i]);
    }
    return kept;
  }

  const messages = items;
  let totalCards = 0;
  for (let i = 0; i < messages.length; i += 1) {
    const tools = messages[i].tools;
    if (tools && tools.length > 0) {
      totalCards += tools.length;
    }
  }
  if (totalCards <= limit) {
    return messages as ChatMessage[];
  }

  if (limit === 0) {
    return messages.map((msg) =>
      msg.tools && msg.tools.length > 0 ? { ...msg, tools: [] } : msg
    );
  }

  const flatCards: ToolExecutionCard[] = [];
  for (let msgIndex = 0; msgIndex < messages.length; msgIndex += 1) {
    const tools = messages[msgIndex].tools;
    if (!tools || tools.length === 0) continue;
    for (let toolIndex = 0; toolIndex < tools.length; toolIndex += 1) {
      flatCards.push(tools[toolIndex]);
    }
  }

  const dropped = buildDroppedCardMask(
    flatCards,
    totalCards,
    limit,
    (card) => card.status === "running"
  );

  let flatCursor = 0;
  return messages.map((msg) => {
    const tools = msg.tools;
    if (!tools || tools.length === 0) return msg;
    let droppedAnyInMsg = false;
    for (let toolIndex = 0; toolIndex < tools.length; toolIndex += 1) {
      if (dropped[flatCursor + toolIndex] === 1) {
        droppedAnyInMsg = true;
        break;
      }
    }
    if (!droppedAnyInMsg) {
      flatCursor += tools.length;
      return msg;
    }
    const keptTools: ToolExecutionCard[] = [];
    for (let toolIndex = 0; toolIndex < tools.length; toolIndex += 1) {
      if (dropped[flatCursor + toolIndex] === 0) {
        keptTools.push(tools[toolIndex]);
      }
    }
    flatCursor += tools.length;
    return { ...msg, tools: keptTools };
  });
}

/**
 * 汇总当前所有处于流式输出或有工具运行中的会话 ID 集合。
 */
export function collectStreamingSessionIds(params: {
  messagesBySession?: Record<string, readonly ChatMessage[]>;
  sessions?: readonly Pick<DesktopSessionInfo, "id" | "isRunning">[];
  streamingSessionIds?: Iterable<string>;
}): Set<string> {
  const streaming = new Set<string>();

  if (params.streamingSessionIds) {
    for (const id of params.streamingSessionIds) {
      if (id) streaming.add(id);
    }
  }

  if (params.sessions) {
    for (const session of params.sessions) {
      if (session.id && session.isRunning) {
        streaming.add(session.id);
      }
    }
  }

  if (params.messagesBySession) {
    for (const [sessionId, messages] of Object.entries(params.messagesBySession)) {
      if (!sessionId || streaming.has(sessionId) || !Array.isArray(messages)) continue;
      if (messages.some(isMessageActiveOrStreaming)) {
        streaming.add(sessionId);
      }
    }
  }

  return streaming;
}

function omitKeys<T>(
  source: Record<string, T>,
  evictedSet: ReadonlySet<string>
): { record: Record<string, T>; removedAny: boolean } {
  const next: Record<string, T> = {};
  let removedAny = false;
  for (const key of Object.keys(source)) {
    if (evictedSet.has(key)) {
      removedAny = true;
      continue;
    }
    next[key] = source[key];
  }
  return { record: removedAny ? next : source, removedAny };
}

/**
 * 按 LRU 策略裁剪多会话内存缓存（消息、工具卡片及可选草稿/附属大缓存）：
 * - 强制豁免当前 activeSessionId、对比分屏 splitSessionId 及所有处于 streaming 中的会话；
 * - 仅淘汰缓存内容，不触碰会话列表与 sessionMeta 元数据；
 * - 对保留会话同步执行消息条数与工具卡片数上限截断。
 */
export function pruneSessionCaches(
  input: PruneSessionCachesInput
): PruneSessionCachesResult {
  const maxCachedSessions = normalizeLimit(
    input.maxCachedSessions,
    DEFAULT_MAX_CACHED_SESSIONS
  );
  const maxMessagesPerSession = normalizeLimit(
    input.maxMessagesPerSession,
    DEFAULT_MAX_MESSAGES_PER_SESSION
  );
  const maxToolCardsPerSession = normalizeLimit(
    input.maxToolCardsPerSession,
    DEFAULT_MAX_TOOL_CARDS_PER_SESSION
  );

  // 收集所有缓存键（含消息缓存及可选草稿/附属缓存）
  const cachedIdSet = new Set<string>(Object.keys(input.messagesBySession));
  if (input.draftsBySession) {
    for (const key of Object.keys(input.draftsBySession)) {
      cachedIdSet.add(key);
    }
  }
  if (input.extraCaches) {
    for (const cacheMap of Object.values(input.extraCaches)) {
      if (!cacheMap) continue;
      for (const key of Object.keys(cacheMap)) {
        cachedIdSet.add(key);
      }
    }
  }

  // 计算强制豁免集合：当前激活会话、分屏对照会话、显式豁免会话、所有流式运行中会话
  const exemptSet = collectStreamingSessionIds({
    messagesBySession: input.messagesBySession,
    sessions: input.sessions,
    streamingSessionIds: input.streamingSessionIds
  });
  if (input.activeSessionId) {
    exemptSet.add(input.activeSessionId);
  }
  if (input.splitSessionId) {
    exemptSet.add(input.splitSessionId);
  }
  if (input.exemptSessionIds) {
    for (const id of input.exemptSessionIds) {
      if (id) exemptSet.add(id);
    }
  }

  // 构建从最久未访问（LRU）到最近访问（MRU）的候选序列
  const rawAccessOrder = input.accessOrder ?? [];
  const recordedSet = new Set<string>();
  const recordedCachedOrder: string[] = [];
  for (const id of rawAccessOrder) {
    if (!id || recordedSet.has(id)) continue;
    recordedSet.add(id);
    if (cachedIdSet.has(id)) {
      recordedCachedOrder.push(id);
    }
  }

  const unrecordedCachedIds: string[] = [];
  for (const id of cachedIdSet) {
    if (!recordedSet.has(id)) {
      unrecordedCachedIds.push(id);
    }
  }

  const lruCandidates = [...unrecordedCachedIds, ...recordedCachedOrder];
  let remainingCount = lruCandidates.length;
  const evictedSessionIds: string[] = [];
  const evictedSet = new Set<string>();

  if (remainingCount > maxCachedSessions) {
    for (const id of lruCandidates) {
      if (remainingCount <= maxCachedSessions) break;
      if (exemptSet.has(id)) continue;
      evictedSessionIds.push(id);
      evictedSet.add(id);
      remainingCount -= 1;
    }
  }

  // 裁剪并重建 messagesBySession
  const nextMessagesBySession: Record<string, ChatMessage[]> = {};
  const keptSessionIds: string[] = [];
  let messagesChanged = false;
  let changed = evictedSessionIds.length > 0;

  for (const sessionId of Object.keys(input.messagesBySession)) {
    if (evictedSet.has(sessionId)) {
      messagesChanged = true;
      continue;
    }
    const prevMessages = input.messagesBySession[sessionId];
    const trimmedMessages = trimSessionToolCards(
      trimSessionMessages(prevMessages, maxMessagesPerSession),
      maxToolCardsPerSession
    );
    if (trimmedMessages !== prevMessages) {
      messagesChanged = true;
      changed = true;
    }
    nextMessagesBySession[sessionId] = trimmedMessages;
    keptSessionIds.push(sessionId);
  }

  // 同步清理可选草稿与附属缓存
  let nextDraftsBySession: Record<string, string> | undefined;
  if (input.draftsBySession) {
    const omitted = omitKeys(input.draftsBySession, evictedSet);
    nextDraftsBySession = omitted.record;
    if (omitted.removedAny) changed = true;
  }

  let nextExtraCaches: Record<string, Record<string, unknown>> | undefined;
  if (input.extraCaches) {
    nextExtraCaches = {};
    for (const [cacheName, cacheMap] of Object.entries(input.extraCaches)) {
      const omitted = omitKeys(cacheMap, evictedSet);
      nextExtraCaches[cacheName] = omitted.record;
      if (omitted.removedAny) changed = true;
    }
  }

  // 同步维护 accessOrder：保留未淘汰且仍在缓存中（或处于豁免态）的会话顺序
  const nextAccessOrder: string[] = [];
  const seenAccess = new Set<string>();
  for (const id of unrecordedCachedIds) {
    if (!evictedSet.has(id) && !seenAccess.has(id)) {
      seenAccess.add(id);
      nextAccessOrder.push(id);
    }
  }
  for (const id of rawAccessOrder) {
    if (!id || seenAccess.has(id) || evictedSet.has(id)) continue;
    if (cachedIdSet.has(id) || exemptSet.has(id)) {
      seenAccess.add(id);
      nextAccessOrder.push(id);
    }
  }

  return {
    messagesBySession: messagesChanged ? nextMessagesBySession : input.messagesBySession,
    accessOrder: nextAccessOrder,
    evictedSessionIds,
    keptSessionIds,
    exemptSessionIds: Array.from(exemptSet),
    ...(nextDraftsBySession !== undefined ? { draftsBySession: nextDraftsBySession } : {}),
    ...(nextExtraCaches !== undefined ? { extraCaches: nextExtraCaches } : {}),
    changed
  };
}

/**
 * 根据消息截断前后长度与历史窗口元数据，计算更新后的滑动窗口起止偏移与边界标志。
 * - `replace` 模式：全量替换或重新加载窗口，视当前保留消息位于会话末尾；
 * - `append` 模式：基于既有窗口递增总消息数，并在超出上限时同步推进头部起始偏移。
 */
export function computeTrimmedWindowMeta(params: {
  rawLength: number;
  keptLength: number;
  prevMeta?: SessionMessageWindowMeta;
  mode: "replace" | "append";
}): SessionMessageWindowMeta {
  const safeRaw = Math.max(0, Math.floor(Number.isFinite(params.rawLength) ? params.rawLength : 0));
  const safeKept = Math.max(0, Math.floor(Number.isFinite(params.keptLength) ? params.keptLength : 0));
  const prev = params.prevMeta;

  if (params.mode === "append" && prev) {
    const returnIfUnchanged = (next: SessionMessageWindowMeta): SessionMessageWindowMeta =>
      prev.windowStart === next.windowStart &&
      prev.totalMessages === next.totalMessages &&
      prev.hasMoreBefore === next.hasMoreBefore &&
      prev.hasMoreAfter === next.hasMoreAfter &&
      Boolean(prev.loadingOlder) === Boolean(next.loadingOlder)
        ? prev
        : next;

    if (safeRaw === 0 && safeKept === 0) {
      return returnIfUnchanged({
        windowStart: 0,
        totalMessages: 0,
        hasMoreBefore: false,
        hasMoreAfter: false,
        ...(prev.loadingOlder ? { loadingOlder: true } : {})
      });
    }

    const droppedFromHead = Math.max(0, safeRaw - safeKept);
    if (!prev.hasMoreAfter) {
      const prevKept = Math.max(0, prev.totalMessages - prev.windowStart);
      const delta = safeRaw - prevKept;
      const windowStart = Math.max(0, prev.windowStart + droppedFromHead);
      const totalMessages = Math.max(windowStart + safeKept, prev.totalMessages + delta);
      return returnIfUnchanged({
        windowStart,
        totalMessages,
        hasMoreBefore: windowStart > 0,
        hasMoreAfter: windowStart + safeKept < totalMessages,
        ...(prev.loadingOlder ? { loadingOlder: true } : {})
      });
    }

    const windowStart = Math.max(0, prev.windowStart + droppedFromHead);
    const totalMessages = Math.max(prev.totalMessages, windowStart + safeKept);
    return returnIfUnchanged({
      windowStart,
      totalMessages,
      hasMoreBefore: windowStart > 0,
      hasMoreAfter: true,
      ...(prev.loadingOlder ? { loadingOlder: true } : {})
    });
  }

  const totalMessages = Math.max(safeKept, safeRaw);
  const windowStart = Math.max(0, totalMessages - safeKept);
  return {
    windowStart,
    totalMessages,
    hasMoreBefore: windowStart > 0,
    hasMoreAfter: false
  };
}

/**
 * 将向上分页拉取的较早历史消息去重拼接到当前窗口之前，并在超出上限时从尾部截断旧窗口末尾。
 * 优先保留完整的新加载历史片段，若尾部存在活跃流式消息则在不超过上限的前提下优先保护。
 */
export function mergeOlderMessagesWindow(params: {
  currentMessages: readonly ChatMessage[];
  olderMessages: readonly ChatMessage[];
  olderOffset: number;
  totalMessages: number;
  maxMessages?: number;
}): {
  messages: ChatMessage[];
  meta: SessionMessageWindowMeta;
  prependedCount: number;
} {
  const limit = normalizeLimit(params.maxMessages, DEFAULT_MAX_MESSAGES_PER_SESSION);
  const windowStart = Math.max(
    0,
    Math.floor(Number.isFinite(params.olderOffset) ? params.olderOffset : 0)
  );
  const safeTotalInput = Math.max(
    0,
    Math.floor(Number.isFinite(params.totalMessages) ? params.totalMessages : 0)
  );

  const currentIds = new Set<string>();
  for (const msg of params.currentMessages) {
    if (msg.id) currentIds.add(msg.id);
  }

  const seenOlderIds = new Set<string>();
  const uniqueOlder: ChatMessage[] = [];
  for (const msg of params.olderMessages) {
    if (msg.id) {
      if (currentIds.has(msg.id) || seenOlderIds.has(msg.id)) continue;
      seenOlderIds.add(msg.id);
    }
    uniqueOlder.push(msg);
  }

  if (limit === 0) {
    const total = Math.max(safeTotalInput, windowStart);
    return {
      messages: [],
      meta: {
        windowStart,
        totalMessages: total,
        hasMoreBefore: windowStart > 0,
        hasMoreAfter: windowStart < total,
        loadingOlder: false
      },
      prependedCount: 0
    };
  }

  const merged: ChatMessage[] = [...uniqueOlder, ...params.currentMessages];
  let bounded: ChatMessage[];
  let prependedCount = uniqueOlder.length;

  if (merged.length <= limit) {
    bounded = merged;
  } else {
    let toDrop = merged.length - limit;
    const droppedIndices = new Set<number>();

    // 第一轮：从尾部向头部优先淘汰非流式且无运行中工具的旧消息
    for (let i = merged.length - 1; i >= 0 && toDrop > 0; i -= 1) {
      if (!isMessageActiveOrStreaming(merged[i])) {
        droppedIndices.add(i);
        toDrop -= 1;
      }
    }

    // 第二轮：若受保护消息仍超出上限，继续按从尾到头顺序裁齐至 limit
    for (let i = merged.length - 1; i >= 0 && toDrop > 0; i -= 1) {
      if (!droppedIndices.has(i)) {
        droppedIndices.add(i);
        toDrop -= 1;
      }
    }

    bounded = [];
    prependedCount = 0;
    for (let i = 0; i < merged.length; i += 1) {
      if (droppedIndices.has(i)) continue;
      bounded.push(merged[i]);
      if (i < uniqueOlder.length) {
        prependedCount += 1;
      }
    }
  }

  const total = Math.max(safeTotalInput, windowStart + bounded.length);
  return {
    messages: bounded,
    meta: {
      windowStart,
      totalMessages: total,
      hasMoreBefore: windowStart > 0,
      hasMoreAfter: windowStart + bounded.length < total,
      loadingOlder: false
    },
    prependedCount
  };
}
