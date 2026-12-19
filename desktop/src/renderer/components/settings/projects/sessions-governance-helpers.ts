import type { GlobalSessionEntry, RegisteredProjectItem } from "@shared/protocol";
import { redactSessionPreview, resolveSessionDisplayTitle } from "@shared/session-naming";
import type { TranslatorFn } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { isSameWorkspacePath } from "../project-config-helpers";

export type SessionGovernanceFilter = "all" | "unassigned" | "archived";

export interface SessionGovernanceCounts {
  all: number;
  unassigned: number;
  archived: number;
}

export function formatShortTime(iso: string, t: TranslatorFn): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return t("projects.time.justNow");
  if (diffMin < 60) return t("projects.time.minutesAgo", { n: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return t("projects.time.hoursAgo", { n: diffHr });
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return t("projects.time.daysAgo", { n: diffDay });
  return iso.slice(0, 10);
}

export function triggerBrowserDownload(fileName: string, content: string, format: "json" | "markdown") {
  const mime = format === "json" ? "application/json;charset=utf-8" : "text/markdown;charset=utf-8";
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * 安全触发全局 Store 会话列表刷新（兼容并行阶段尚未合并 Store 扩展类型声明的场景）。
 */
export async function triggerStoreSessionsRefresh(): Promise<void> {
  try {
    if (typeof useDesktopStore.getState !== "function") return;
    const state = useDesktopStore.getState() as
      | {
          refreshSessions?: () => Promise<void>;
        }
      | undefined;
    if (typeof state?.refreshSessions === "function") {
      await state.refreshSessions();
    }
  } catch {
    // catch-ok: 忽略后台会话刷新瞬态异常，避免阻断设置页交互
  }
}

export function canRestoreProjectForSession(
  entry: Pick<GlobalSessionEntry, "isScratchSession" | "cwdExists" | "cwd" | "registeredProjectName">,
  registeredProjects: ReadonlyArray<{ path: string }>
): boolean {
  return (
    !entry.isScratchSession &&
    entry.cwdExists &&
    Boolean(entry.cwd?.trim()) &&
    !entry.registeredProjectName &&
    !registeredProjects.some((p) => isSameWorkspacePath(p.path, entry.cwd))
  );
}

export function countGovernanceEntries(entries: ReadonlyArray<GlobalSessionEntry>): SessionGovernanceCounts {
  let unassigned = 0;
  let archived = 0;
  for (const item of entries) {
    if (item.isUnassigned) unassigned += 1;
    if (item.archived) archived += 1;
  }
  return { all: entries.length, unassigned, archived };
}

export function filterGovernanceEntries(
  entries: ReadonlyArray<GlobalSessionEntry>,
  filter: SessionGovernanceFilter,
  query: string
): GlobalSessionEntry[] {
  const q = query.trim().toLowerCase();
  return entries.filter((item) => {
    if (filter === "unassigned" && !item.isUnassigned) return false;
    if (filter === "archived" && !item.archived) return false;
    if (!q) return true;
    const title = resolveSessionDisplayTitle(item, item.customName);
    return `${title} ${redactSessionPreview(item.firstMessage)} ${item.cwd} ${item.registeredProjectName ?? ""} ${item.id}`
      .toLowerCase()
      .includes(q);
  });
}

export function resolveDefaultReassignTarget(
  availableTargetProjects: ReadonlyArray<Pick<RegisteredProjectItem, "path">>,
  entryCwd: string
): string {
  return (
    availableTargetProjects.find((p) => !isSameWorkspacePath(p.path, entryCwd))?.path ??
    availableTargetProjects[0]?.path ??
    ""
  );
}
