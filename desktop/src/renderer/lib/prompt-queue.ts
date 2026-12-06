import type {
  ChatMessageAttachment,
  InlineReviewComment,
  PromptImageAttachment
} from "@shared/protocol";

export interface QueuedPromptItem {
  id: string;
  sessionId: string;
  text: string;
  reviewComments?: InlineReviewComment[];
  images?: PromptImageAttachment[];
  displayAttachments?: ChatMessageAttachment[];
  promptPrefix?: string;
  createdAt: number;
}

export type QueuedPromptMap = Record<string, QueuedPromptItem[]>;

/** 生成单条待发送队列项（赋予唯一 ID 与时间戳） */
export function createQueuedPromptItem(
  params: Omit<QueuedPromptItem, "id" | "createdAt">
): QueuedPromptItem {
  return {
    ...params,
    id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: Date.now()
  };
}

/** 将待发送消息追加到指定会话队尾 */
export function appendQueuedPrompt(
  map: QueuedPromptMap,
  sessionId: string,
  item: QueuedPromptItem
): QueuedPromptMap {
  if (!sessionId) return map;
  const current = map[sessionId] ?? [];
  return { ...map, [sessionId]: [...current, item] };
}

/** 将消息回滚插回指定会话队首（发送失败保护） */
export function prependQueuedPrompt(
  map: QueuedPromptMap,
  sessionId: string,
  item: QueuedPromptItem
): QueuedPromptMap {
  if (!sessionId) return map;
  const current = map[sessionId] ?? [];
  return { ...map, [sessionId]: [item, ...current] };
}

/** 行内更新指定排队消息的文本；若文本为空且无附件/评审评论则保持原样 */
export function updateQueuedPromptInMap(
  map: QueuedPromptMap,
  sessionId: string,
  itemId: string,
  nextText: string
): QueuedPromptMap {
  const current = map[sessionId];
  if (!current?.length) return map;
  const trimmed = nextText.trim();
  let changed = false;
  const updated = current.map((item) => {
    if (item.id !== itemId) return item;
    const hasExtras = Boolean(
      item.reviewComments?.length || item.images?.length || item.displayAttachments?.length || item.promptPrefix
    );
    if (!trimmed && !hasExtras) return item;
    changed = true;
    return { ...item, text: trimmed };
  });
  return changed ? { ...map, [sessionId]: updated } : map;
}

/** 从指定会话队列移除某条消息，队列清空时删除该会话键 */
export function removeQueuedPromptFromMap(
  map: QueuedPromptMap,
  sessionId: string,
  itemId: string
): QueuedPromptMap {
  const current = map[sessionId];
  if (!current?.length) return map;
  const nextList = current.filter((item) => item.id !== itemId);
  if (nextList.length === current.length) return map;
  if (nextList.length === 0) {
    const nextMap = { ...map };
    delete nextMap[sessionId];
    return nextMap;
  }
  return { ...map, [sessionId]: nextList };
}

/** 从指定会话队列原子取出队首（未传 itemId）或指定项 */
export function takeQueuedPromptFromMap(
  map: QueuedPromptMap,
  sessionId: string,
  itemId?: string
): { item: QueuedPromptItem | null; nextMap: QueuedPromptMap } {
  const current = map[sessionId];
  if (!current?.length) return { item: null, nextMap: map };
  const idx = itemId ? current.findIndex((entry) => entry.id === itemId) : 0;
  if (idx < 0) return { item: null, nextMap: map };
  const item = current[idx] ?? null;
  const rest = [...current.slice(0, idx), ...current.slice(idx + 1)];
  if (rest.length === 0) {
    const nextMap = { ...map };
    delete nextMap[sessionId];
    return { item, nextMap };
  }
  return { item, nextMap: { ...map, [sessionId]: rest } };
}

/** 清除整个会话的待发送队列 */
export function clearSessionQueueFromMap(map: QueuedPromptMap, sessionId: string): QueuedPromptMap {
  if (!sessionId || !(sessionId in map)) return map;
  const nextMap = { ...map };
  delete nextMap[sessionId];
  return nextMap;
}
