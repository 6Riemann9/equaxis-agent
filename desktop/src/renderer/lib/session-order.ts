import type { DesktopSessionInfo, SessionMetaOverride } from "@shared/protocol";

export type SessionSortBy = "manual" | "updated" | "created" | "name";
export type SessionMode = "chat" | "code";

export const SESSION_SORT_STORAGE_KEY = "equaxis.desktop.sessionSortBy.v1";
export const SESSION_MANUAL_ORDER_STORAGE_KEY = "equaxis.desktop.sessionManualOrder.v1";
export const SESSION_MODE_STORAGE_KEY = "equaxis.desktop.sessionModes.v1";

/**
 * 解析会话归属模式（未显式标记 `mode === "chat"` 的历史会话一律归属 `"code"`）。
 */
export function resolveSessionMode(
  sessionId: string,
  sessionMeta?: Record<string, SessionMetaOverride>
): SessionMode {
  return sessionMeta?.[sessionId]?.mode === "chat" ? "chat" : "code";
}

/**
 * 按当前顶部模式（Chat / Code）过滤会话列表，防止两类会话互相混杂。
 */
export function filterSessionsByMode(
  sessions: readonly DesktopSessionInfo[],
  sessionMeta: Record<string, SessionMetaOverride>,
  mode: SessionMode
): DesktopSessionInfo[] {
  return sessions.filter((session) => resolveSessionMode(session.id, sessionMeta) === mode);
}

/**
 * 读取本地持久化保存的会话模式映射（作主进程尚未重启或旧端无 `mode` 字段时的回退）。
 */
export function readLocalSessionModes(): Record<string, SessionMode> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(SESSION_MODE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, SessionMode> = {};
    for (const [id, val] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanId = id.trim();
      if (cleanId && (val === "chat" || val === "code")) {
        out[cleanId] = val;
      }
    }
    return out;
  } catch {
    // catch-ok: 本地读取会话模式失败时安全返回空映射
    return {};
  }
}

function writeLocalSessionModesMap(map: Record<string, SessionMode>): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SESSION_MODE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // catch-ok: 本地存储不可用或配额不足时忽略模式写入
  }
}

/**
 * 持久化单条会话的模式归属（`"chat"` | `"code"`）。
 */
export function writeLocalSessionMode(sessionId: string, mode: SessionMode): void {
  const cleanId = sessionId.trim();
  if (!cleanId) return;
  const map = readLocalSessionModes();
  if (map[cleanId] === mode) return;
  map[cleanId] = mode;
  writeLocalSessionModesMap(map);
}

/**
 * 删除会话时同步清理本地记录的模式映射。
 */
export function removeLocalSessionMode(sessionId: string): void {
  const cleanId = sessionId.trim();
  if (!cleanId) return;
  const map = readLocalSessionModes();
  if (!(cleanId in map)) return;
  delete map[cleanId];
  writeLocalSessionModesMap(map);
}

/**
 * 合并服务端会话元数据与本地模式回退：服务端显式返回 `mode` 时以服务端为准，缺失时补入本地值。
 */
export function mergeServerAndLocalSessionMeta(
  serverMeta: Record<string, SessionMetaOverride>
): Record<string, SessionMetaOverride> {
  const localModes = readLocalSessionModes();
  const merged: Record<string, SessionMetaOverride> = {};
  for (const [id, entry] of Object.entries(serverMeta ?? {})) {
    const localMode = localModes[id];
    merged[id] =
      !entry?.mode && localMode ? { ...entry, mode: localMode } : { ...entry };
  }
  for (const [id, mode] of Object.entries(localModes)) {
    if (!(id in merged)) {
      merged[id] = { mode };
    }
  }
  return merged;
}

/**
 * 读取持久化保存的会话排序偏好，不可用或无记录时回退为 `updated`。
 */
export function readSessionSortBy(): SessionSortBy {
  if (typeof localStorage === "undefined") return "updated";
  try {
    const raw = localStorage.getItem(SESSION_SORT_STORAGE_KEY);
    if (raw === "manual" || raw === "updated" || raw === "created" || raw === "name") return raw;
  } catch {
    // catch-ok: 本地存储不可用时回退默认排序
  }
  return "updated";
}

/**
 * 读取持久化保存的手动会话排序 ID 列表。
 */
export function readManualSessionOrder(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(SESSION_MANUAL_ORDER_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string") {
        const clean = item.trim();
        if (clean && !seen.has(clean)) {
          seen.add(clean);
          out.push(clean);
        }
      }
    }
    return out;
  } catch {
    // catch-ok: 本地存储读取手动顺序失败时回退空列表
    return [];
  }
}

/**
 * 持久化写入手动会话排序 ID 列表。
 */
export function writeManualSessionOrder(order: readonly string[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    const seen = new Set<string>();
    const clean: string[] = [];
    for (const id of order) {
      const trimmed = typeof id === "string" ? id.trim() : "";
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        clean.push(trimmed);
      }
    }
    localStorage.setItem(SESSION_MANUAL_ORDER_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // catch-ok: 本地存储写入受限时忽略持久化
  }
}

/**
 * 基于当前视觉顺序将指定会话移动到目标位置（最上方 / 目标会话之前 / 目标会话之后）。
 */
export function moveSessionInManualOrder(
  baseOrder: readonly string[],
  draggedId: string,
  targetId: string | null,
  position: "before" | "after" | "top"
): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const rawId of baseOrder) {
    const clean = rawId.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      list.push(clean);
    }
  }
  const cleanDragged = draggedId.trim();
  if (!cleanDragged) return list;
  const withoutDragged = list.filter((id) => id !== cleanDragged);

  if (position === "top" || !targetId) {
    return [cleanDragged, ...withoutDragged];
  }

  const targetIdx = withoutDragged.indexOf(targetId.trim());
  if (targetIdx === -1) {
    return position === "before" ? [cleanDragged, ...withoutDragged] : [...withoutDragged, cleanDragged];
  }
  const insertIdx = position === "before" ? targetIdx : targetIdx + 1;
  withoutDragged.splice(insertIdx, 0, cleanDragged);
  return withoutDragged;
}

/**
 * 按“置顶优先 + 用户排序方式”对给定会话列表排序。
 */
export function sortSessionList(
  sessions: readonly DesktopSessionInfo[],
  sessionMeta: Record<string, SessionMetaOverride>,
  sortBy: SessionSortBy,
  manualOrder?: readonly string[]
): DesktopSessionInfo[] {
  const rankMap = new Map<string, number>();
  if (sortBy === "manual") {
    const sourceOrder = manualOrder ?? readManualSessionOrder();
    sourceOrder.forEach((id, idx) => {
      rankMap.set(id, idx);
    });
  }

  return [...sessions].sort((a, b) => {
    const pinA = sessionMeta[a.id]?.pinned ? 1 : 0;
    const pinB = sessionMeta[b.id]?.pinned ? 1 : 0;
    if (pinA !== pinB) return pinB - pinA;
    if (sortBy === "manual") {
      const rankA = rankMap.get(a.id);
      const rankB = rankMap.get(b.id);
      if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
      if (rankA !== undefined && rankB === undefined) return 1;
      if (rankA === undefined && rankB !== undefined) return -1;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    }
    if (sortBy === "name") {
      const titleA = sessionMeta[a.id]?.customName || a.name || a.firstMessage || a.id;
      const titleB = sessionMeta[b.id]?.customName || b.name || b.firstMessage || b.id;
      return titleA.localeCompare(titleB);
    }
    if (sortBy === "created") {
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    }
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  });
}

/**
 * 返回与侧边栏一致的活跃会话有序列表（排除已归档会话），供 `Mod+Alt+1..9` 快速切换使用。
 */
export function orderQuickSwitchSessions(
  sessions: readonly DesktopSessionInfo[],
  sessionMeta: Record<string, SessionMetaOverride>,
  sortBy: SessionSortBy,
  manualOrder?: readonly string[]
): DesktopSessionInfo[] {
  const active = sessions.filter((session) => !sessionMeta[session.id]?.archived);
  return sortSessionList(active, sessionMeta, sortBy, manualOrder);
}
