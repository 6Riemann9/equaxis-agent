import type {
  AgentStreamEvent,
  ChatMessageAttachment,
  InlineReviewComment,
  PromptImageAttachment
} from "@shared/protocol";
import { stripCommandInstructionBlocks } from "@shared/prompt-instruction";
import type { Locale } from "./i18n";
import { parseCompositeSlashCommands } from "./slash-commands";

export interface QueuedPromptItem {
  id: string;
  sessionId: string;
  ownerCwd?: string;
  text: string;
  reviewComments?: InlineReviewComment[];
  images?: PromptImageAttachment[];
  displayAttachments?: ChatMessageAttachment[];
  promptPrefix?: string;
  createdAt: number;
}

export type QueuedPromptMap = Record<string, QueuedPromptItem[]>;
export type QueueEditDraftMap = Record<string, Record<string, string>>;
export type QueueHold =
  | "manual"
  | "editing"
  | "failed"
  | "stopped"
  | "denied"
  | "restored"
  | "interrupted"
  | "moved"
  | "unavailable";

export function isWorkspaceUnavailableMessage(message?: string | null): boolean {
  return Boolean(message && /workspace_unavailable|Workspace directory does not exist/i.test(message));
}

function normalizeQueuePath(rawPath?: string | null): string {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed) return "";
  const noTrailing = trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
  return /^[a-z]:/i.test(noTrailing) ? noTrailing.toLowerCase() : noTrailing;
}

export function isWorkspaceKnownUnavailable(
  registeredProjects: ReadonlyArray<{ path?: string; exists?: boolean }> | undefined,
  cwd?: string | null
): boolean {
  const key = normalizeQueuePath(cwd);
  if (!key || !registeredProjects?.length) return false;
  return registeredProjects.some(
    (proj) => proj.exists === false && normalizeQueuePath(proj.path) === key
  );
}

export function queueMatchesProject(items: readonly QueuedPromptItem[], cwd?: string) {
  return items.every(item => Boolean(cwd) && item.ownerCwd === cwd);
}

export function queueHoldForEvent(event: AgentStreamEvent): QueueHold | null {
  if (event.type === "error") {
    return isWorkspaceUnavailableMessage(event.message) ? "unavailable" : "failed";
  }
  if (event.type === "message_end" && event.aborted) return "stopped";
  if (event.type === "approval_resolved" &&
      (event.decision === "deny" || (event.outcome && event.outcome !== "approved"))) return "denied";
  return null;
}

export function moveQueuedPrompt(map: QueuedPromptMap, sessionId: string, itemId: string, direction: -1 | 1) {
  const items = map[sessionId];
  const index = items?.findIndex(item => item.id === itemId) ?? -1;
  const target = index + direction;
  if (index < 0 || target < 0 || target >= items.length) return map;
  const next = items.slice();
  [next[index], next[target]] = [next[target], next[index]];
  return { ...map, [sessionId]: next };
}

export function clearQueueHold(holds: Record<string, QueueHold>, sessionId: string) {
  if (!holds?.[sessionId]) return holds;
  const next = { ...holds };
  delete next[sessionId];
  return next;
}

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

/** 检查排队消息除斜杠命令指令块之外是否仍携带真实附加内容 */
export function hasQueuedPromptExtras(
  item: Pick<
    QueuedPromptItem,
    "reviewComments" | "images" | "displayAttachments" | "promptPrefix"
  >
): boolean {
  const nonCommandPrefix = item.promptPrefix
    ? stripCommandInstructionBlocks(item.promptPrefix)
    : "";
  return Boolean(
    item.reviewComments?.length ||
      item.images?.length ||
      item.displayAttachments?.length ||
      nonCommandPrefix
  );
}

/** 剥离旧斜杠命令指令块后，按最终文本重新构建命令指令并保留引用/附件前缀 */
export function rebuildQueuedPromptPrefix(
  text: string,
  rawPrefix: string | undefined,
  locale: Locale = "zh"
): string | undefined {
  const parsed = parseCompositeSlashCommands(text.trim(), locale);
  const nonCommandPrefix = rawPrefix ? stripCommandInstructionBlocks(rawPrefix) : "";
  return [parsed.promptPrefix, nonCommandPrefix].filter(Boolean).join("\n\n") || undefined;
}

/** 行内更新指定排队消息的文本并重建命令指令；若文本为空且无附件/评审评论则保持原样 */
export function updateQueuedPromptInMap(
  map: QueuedPromptMap,
  sessionId: string,
  itemId: string,
  nextText: string,
  locale: Locale = "zh"
): QueuedPromptMap {
  const current = map[sessionId];
  if (!current?.length) return map;
  const trimmed = nextText.trim();
  let changed = false;
  const updated = current.map((item) => {
    if (item.id !== itemId) return item;
    if (!trimmed && !hasQueuedPromptExtras(item)) return item;
    changed = true;
    const parsed = parseCompositeSlashCommands(trimmed, locale);
    const nextPrefix = rebuildQueuedPromptPrefix(trimmed, item.promptPrefix, locale);
    const nextItem: QueuedPromptItem = {
      ...item,
      text: parsed.displayText || trimmed
    };
    if (nextPrefix) {
      nextItem.promptPrefix = nextPrefix;
    } else {
      delete nextItem.promptPrefix;
    }
    return nextItem;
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

/** 写入指定会话中某条排队消息的未保存行内编辑草稿（按 (sessionId, itemId) 隔离存储） */
export function setQueueEditDraftInMap(
  map: QueueEditDraftMap | undefined,
  sessionId: string,
  itemId: string,
  draft: string
): QueueEditDraftMap {
  const base = map ?? {};
  if (!sessionId || !itemId) return base;
  const prevSession = base[sessionId];
  if (prevSession && prevSession[itemId] === draft) return base;
  return {
    ...base,
    [sessionId]: { ...(prevSession ?? {}), [itemId]: draft }
  };
}

/** 清理指定会话（或指定条目）的排队编辑草稿，并在空表时移除会话键 */
export function clearQueueEditDraftInMap(
  map: QueueEditDraftMap | undefined,
  sessionId: string,
  itemId?: string
): QueueEditDraftMap {
  const base = map ?? {};
  if (!sessionId || !(sessionId in base)) return base;
  if (!itemId) {
    const next = { ...base };
    delete next[sessionId];
    return next;
  }
  const prevSession = base[sessionId];
  if (!prevSession || !(itemId in prevSession)) return base;
  const nextSession = { ...prevSession };
  delete nextSession[itemId];
  const next = { ...base };
  if (Object.keys(nextSession).length === 0) {
    delete next[sessionId];
  } else {
    next[sessionId] = nextSession;
  }
  return next;
}

/** 判断指定会话当前是否存在对应现存队列项的未保存编辑草稿 */
export function hasActiveQueueEdit(
  queueMap: QueuedPromptMap | undefined,
  draftMap: QueueEditDraftMap | undefined,
  sessionId: string
): boolean {
  if (!sessionId) return false;
  const drafts = draftMap?.[sessionId];
  if (!drafts) return false;
  const items = queueMap?.[sessionId];
  if (!items?.length) return false;
  return items.some((item) => Object.prototype.hasOwnProperty.call(drafts, item.id));
}
