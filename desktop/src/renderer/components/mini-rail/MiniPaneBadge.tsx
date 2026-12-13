import React from "react";
import { StickyNote, Users } from "lucide-react";
import { createTranslator, useT, type Locale } from "../../lib/i18n";
import { pickPreviewDevScripts, splitPathDisplay, type MiniPaneId } from "../../lib/mini-pane-layout";
import { useDesktopStore, type SecondaryPaneId } from "../../store/useDesktopStore";
import {
  NerdCodeWorkspaceIcon,
  NerdGitDiffIcon,
  NerdInspectorLayersIcon,
  NerdPreviewGlobeIcon,
  NerdTerminalIcon
} from "../NerdIcons";

export function getMiniPaneMeta(pane: MiniPaneId, locale: Locale): { title: string; icon: React.ReactNode } {
  const t = createTranslator(locale);
  switch (pane) {
    case "diff":
      return {
        title: t("vm.pane.diff"),
        icon: <NerdGitDiffIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "files":
      return {
        title: t("vm.pane.files"),
        icon: <NerdCodeWorkspaceIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "terminal":
      return {
        title: t("vm.pane.terminal"),
        icon: <NerdTerminalIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "preview":
      return {
        title: t("vm.pane.preview"),
        icon: <NerdPreviewGlobeIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "sidechat":
      return {
        title: t("vm.pane.sidechat"),
        icon: <StickyNote className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "inspector":
      return {
        title: t("vm.pane.inspector"),
        icon: <NerdInspectorLayersIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "swarm":
      return {
        title: t("vm.pane.swarm"),
        icon: <Users className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
  }
}

export const MiniPaneBadge: React.FC<{
  paneId: SecondaryPaneId;
  locale: Locale;
  hasDiffChanges: boolean;
  addedCount: number;
  removedCount: number;
  previewRunning: boolean;
  branchName: string;
  peekingFilePath: string | null;
}> = ({
  paneId,
  locale,
  hasDiffChanges,
  addedCount,
  removedCount,
  previewRunning,
  branchName,
  peekingFilePath
}) => {
  const t = useT(locale);
  const previewState = useDesktopStore((s) => s.previewState);
  const terminalTabs = useDesktopStore((s) => s.terminalTabs);
  const activeTerminalTabId = useDesktopStore((s) => s.activeTerminalTabId);
  const activeEditorPath = useDesktopStore((s) => s.activeEditorPath);
  const sideChatMessages = useDesktopStore((s) => s.sideChatMessages);
  const swarmsById = useDesktopStore((s) => s.swarmsById);
  const activeSwarmId = useDesktopStore((s) => s.activeSwarmId);

  switch (paneId) {
    case "diff":
      return hasDiffChanges ? (
        <span className="shrink-0 font-mono text-[10px] tabular-nums">
          <span className="text-[var(--diff-add-text)]">+{addedCount}</span>{" "}
          <span className="text-[var(--diff-del-text)]">-{removedCount}</span>
        </span>
      ) : (
        <span className="shrink-0 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
          {t("ccs.mini.cleanBadge")}
        </span>
      );
    case "terminal": {
      const activeTab = terminalTabs.find((t) => t.id === activeTerminalTabId) ?? terminalTabs[0];
      const dotClass =
        activeTab?.status === "ready"
          ? "bg-[var(--status-ok)]"
          : activeTab?.status === "connecting"
            ? "bg-[var(--status-warn)]"
            : "bg-[var(--text-muted)]";
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
          <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
          <span>{activeTab ? activeTab.title : t("ccs.mini.terminalIdle")}</span>
        </span>
      );
    }
    case "preview": {
      const starting = previewState?.status === "starting";
      const devCount = pickPreviewDevScripts(previewState?.scripts ?? []).length;
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              previewRunning
                ? "bg-[var(--status-ok)]"
                : starting
                  ? "bg-[var(--status-warn)]"
                  : "bg-[var(--text-muted)]"
            }`}
          />
          <span>
            {previewRunning
              ? t("ccs.mini.previewLive")
              : starting
                ? t("ccs.mini.previewStarting")
                : devCount > 0
                  ? t("ccs.mini.previewReady")
                  : t("ccs.mini.previewIdle")}
          </span>
        </span>
      );
    }
    case "inspector":
      return branchName ? (
        <span className="max-w-[90px] truncate rounded bg-[var(--bg-hover)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
          {branchName}
        </span>
      ) : null;
    case "sidechat":
      return sideChatMessages.length > 0 ? (
        <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--accent-primary)]">
          {sideChatMessages.length}
        </span>
      ) : null;
    case "files": {
      const targetName = peekingFilePath
        ? splitPathDisplay(peekingFilePath).name
        : activeEditorPath
          ? splitPathDisplay(activeEditorPath).name
          : null;
      return targetName ? (
        <span className="max-w-[96px] truncate rounded bg-[var(--bg-hover)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
          {targetName}
        </span>
      ) : null;
    }
    case "swarm": {
      const swarm = (activeSwarmId ? swarmsById[activeSwarmId] : null) ?? Object.values(swarmsById)[0] ?? null;
      const working = swarm?.workers.filter((w) => w.state === "working").length ?? 0;
      const total = swarm?.workers.length ?? 0;
      return total > 0 ? (
        <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-1.5 py-0.2 font-mono text-[10px] font-medium text-[var(--accent-primary)]">
          {working}/{total}
        </span>
      ) : null;
    }
  }
};
