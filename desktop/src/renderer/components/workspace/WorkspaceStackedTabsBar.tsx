import React from "react";
import { X } from "lucide-react";
import type { DesktopSessionInfo, SessionMetaOverride, WorkspacePaneId } from "@shared/protocol";
import type { TranslatorFn } from "../../lib/i18n";
import { getPaneMeta } from "./workspace-pane-helpers";

interface WorkspaceStackedTabsBarProps {
  stackedPanes: readonly WorkspacePaneId[];
  activePaneId: WorkspacePaneId;
  locale: "zh" | "en";
  sessions: readonly DesktopSessionInfo[];
  sessionMeta: Record<string, SessionMetaOverride>;
  activeSessionId: string | null;
  t: TranslatorFn;
  onSelectPane: (paneId: WorkspacePaneId) => void;
  onClosePane: (paneId: WorkspacePaneId) => void;
}

export const WorkspaceStackedTabsBar: React.FC<WorkspaceStackedTabsBarProps> = ({
  stackedPanes,
  activePaneId,
  locale,
  sessions,
  sessionMeta,
  activeSessionId,
  t,
  onSelectPane,
  onClosePane
}) => (
  <div
    role="tablist"
    aria-label={t("vm.workspace.resizePanels")}
    data-testid="workspace-stacked-tabs"
    className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-2 py-1"
  >
    {stackedPanes.map((sp) => {
      const isSelected = sp === activePaneId;
      const spMeta = getPaneMeta(sp, locale, sessions, sessionMeta, activeSessionId, isSelected);
      return (
        <div
          key={sp}
          className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
            isSelected
              ? "border-[var(--accent-primary)]/45 bg-[var(--bg-surface)] font-medium text-[var(--accent-primary)]"
              : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <button
            type="button"
            role="tab"
            aria-selected={isSelected}
            data-testid={`stacked-pane-tab-${sp}`}
            onClick={() => onSelectPane(sp)}
            className="inline-flex items-center gap-1 whitespace-nowrap"
          >
            {spMeta.icon}
            <span>{spMeta.title}</span>
          </button>
          <button
            type="button"
            aria-label={t("a11y.closePane")}
            title={t("a11y.closePane")}
            onClick={() => onClosePane(sp)}
            className="ml-0.5 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
          >
            <X className="h-2.5 w-2.5" />
          </button>
        </div>
      );
    })}
  </div>
);
