import React from "react";
import type {
  DesktopSessionInfo,
  SessionMetaOverride,
  WorkspacePaneId
} from "@shared/protocol";
import { resolveSessionDisplayTitle } from "@shared/session-naming";
import { createTranslator } from "../../lib/i18n";
import { extractSessionPaneId } from "../../lib/split-layout";
import { resolveSessionActiveSwarm } from "../../lib/swarm-sessions";
import { WorkspacePaneIcon } from "../icons/WorkspacePaneIcon";

export function getPaneMeta(
  pane: WorkspacePaneId,
  locale: "zh" | "en",
  sessions: readonly DesktopSessionInfo[] = [],
  sessionMeta: Record<string, SessionMetaOverride> = {},
  activeSessionId: string | null = null,
  active = true
): { title: string; icon: React.ReactNode } {
  const t = createTranslator(locale);
  const tileSessionId = extractSessionPaneId(pane);
  const iconCls = active ? "h-3.5 w-3.5 text-[var(--text-primary)]" : "h-3.5 w-3.5";
  if (tileSessionId) {
    const s = sessions.find((item) => item.id === tileSessionId);
    const title = s ? resolveSessionDisplayTitle(s, sessionMeta[s.id]?.customName) : tileSessionId.slice(0, 8);
    return {
      title,
      icon: <WorkspacePaneIcon pane="chat" size={14} active={active} className={iconCls} />
    };
  }
  switch (pane) {
    case "diff":
    case "files":
    case "terminal":
    case "preview":
    case "sidechat":
    case "inspector":
    case "swarm":
      return {
        title: t(`vm.pane.${pane}`),
        icon: <WorkspacePaneIcon pane={pane} size={14} active={active} className={iconCls} />
      };
    case "chat":
    default: {
      const activeSession = activeSessionId ? sessions.find((s) => s.id === activeSessionId) : undefined;
      return {
        title: activeSession
          ? resolveSessionDisplayTitle(activeSession, sessionMeta[activeSession.id]?.customName)
          : t("vm.pane.chat"),
        icon: <WorkspacePaneIcon pane="chat" size={14} active={active} className={iconCls} />
      };
    }
  }
}

export function computeDockDialogPosition(
  rect: Pick<DOMRect, "top" | "bottom" | "right">,
  viewport: { width: number; height: number }
): { top: number; left: number } {
  const dlgW = 216;
  const dlgH = 264;
  const left = Math.max(8, Math.min(rect.right - dlgW, viewport.width - dlgW - 8));
  const preferBelow = rect.bottom + 6 + dlgH <= viewport.height - 8;
  const top = preferBelow
    ? Math.max(8, rect.bottom + 6)
    : Math.max(8, Math.min(rect.top - dlgH - 6, viewport.height - dlgH - 8));
  return { top, left };
}

export function resolveValidMaximizedPane(
  maximizedPane: WorkspacePaneId | null,
  openPanes: readonly WorkspacePaneId[],
  sessions: readonly DesktopSessionInfo[],
  sessionMeta: Record<string, SessionMetaOverride>
): WorkspacePaneId | null {
  if (!maximizedPane || !openPanes.includes(maximizedPane)) return null;
  const sid = extractSessionPaneId(maximizedPane);
  if (
    sid &&
    sessions.length > 0 &&
    !sessions.some((s) => s.id === sid && !sessionMeta[s.id]?.archived)
  ) {
    return null;
  }
  return maximizedPane;
}

export function summarizeWorkspaceSwarm(
  params: Parameters<typeof resolveSessionActiveSwarm>[0]
): { swarmTotalCount: number; swarmWorkingCount: number } {
  const activeSwarmObj = resolveSessionActiveSwarm(params);
  const visibleSwarmWorkers = activeSwarmObj
    ? activeSwarmObj.workers.filter((w) => w.state !== "killed")
    : [];
  return {
    swarmTotalCount: visibleSwarmWorkers.length,
    swarmWorkingCount: visibleSwarmWorkers.filter((w) => w.state === "working").length
  };
}
