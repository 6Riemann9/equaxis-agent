import type { DesktopSessionInfo, SessionMetaOverride } from "@shared/protocol";

export type SessionSortBy = "updated" | "created" | "name";

export const SESSION_SORT_STORAGE_KEY = "equaxis.desktop.sessionSortBy.v1";

/**
 * 读取持久化保存的会话排序偏好，不可用或无记录时回退为 `updated`。
 */
export function readSessionSortBy(): SessionSortBy {
  if (typeof localStorage === "undefined") return "updated";
  try {
    const raw = localStorage.getItem(SESSION_SORT_STORAGE_KEY);
    if (raw === "updated" || raw === "created" || raw === "name") return raw;
  } catch {
    // ignore storage failures
  }
  return "updated";
}

/**
 * 按“置顶优先 + 用户排序方式”对给定会话列表排序。
 */
export function sortSessionList(
  sessions: readonly DesktopSessionInfo[],
  sessionMeta: Record<string, SessionMetaOverride>,
  sortBy: SessionSortBy
): DesktopSessionInfo[] {
  return [...sessions].sort((a, b) => {
    const pinA = sessionMeta[a.id]?.pinned ? 1 : 0;
    const pinB = sessionMeta[b.id]?.pinned ? 1 : 0;
    if (pinA !== pinB) return pinB - pinA;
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
  sortBy: SessionSortBy
): DesktopSessionInfo[] {
  const active = sessions.filter((session) => !sessionMeta[session.id]?.archived);
  return sortSessionList(active, sessionMeta, sortBy);
}
