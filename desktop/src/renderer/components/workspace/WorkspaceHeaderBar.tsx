import React from "react";
import { Columns2, ShieldAlert, X } from "lucide-react";
import type { WorkspacePaneId } from "@shared/protocol";
import type { TranslatorFn } from "../../lib/i18n";
import type { SecondaryPaneId } from "../../store/useDesktopStore";
import { WorkspaceRightMenu } from "./WorkspaceRightMenu";

interface WorkspaceHeaderBarProps {
  sessionTitle: string;
  projectName: string;
  branchName: string;
  splitSessionId: string | null;
  splitTitle: string;
  securityApprovalsCount: number;
  cwd: string;
  locale: "zh" | "en";
  openPanes: WorkspacePaneId[];
  minimizedPanes: SecondaryPaneId[];
  hasSecondaryOpen: boolean;
  isMultiPane: boolean;
  hasDiffChanges: boolean;
  addedCount: number;
  removedCount: number;
  previewRunning: boolean;
  swarmWorkingCount: number;
  swarmTotalCount: number;
  t: TranslatorFn;
  swarmToggleSlot: React.ReactNode;
  onCloseSplit: () => void;
  onFocusOrOpenChatPane: () => void;
  onTogglePane: (pane: WorkspacePaneId) => void;
  onResetPaneLayout: () => void;
}

export const WorkspaceHeaderBar: React.FC<WorkspaceHeaderBarProps> = ({
  sessionTitle,
  projectName,
  branchName,
  splitSessionId,
  splitTitle,
  securityApprovalsCount,
  cwd,
  locale,
  openPanes,
  minimizedPanes,
  hasSecondaryOpen,
  isMultiPane,
  hasDiffChanges,
  addedCount,
  removedCount,
  previewRunning,
  swarmWorkingCount,
  swarmTotalCount,
  t,
  swarmToggleSlot,
  onCloseSplit,
  onFocusOrOpenChatPane,
  onTogglePane,
  onResetPaneLayout
}) => (
  <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 select-none">
    <div className="flex min-w-0 items-center gap-2 overflow-hidden">
      <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">{sessionTitle}</span>
      <span className="hidden truncate font-mono text-[11px] text-[var(--text-muted)] xl:inline">
        {projectName}
        {branchName ? ` · ${branchName}` : ""}
      </span>

      {splitSessionId && (
        <div className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] text-[var(--text-primary)]">
          <Columns2 className="h-3 w-3 text-[var(--accent-primary)]" />
          <span className="max-w-[120px] truncate">{splitTitle}</span>
          <button
            type="button"
            onClick={onCloseSplit}
            aria-label={t("a11y.closeSplitComparison")}
            title={t("a11y.closeSplitComparison")}
            className="ml-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>

    <div className="relative flex shrink-0 items-center gap-1">
      {securityApprovalsCount > 0 && (
        <button
          type="button"
          data-testid="workspace-pending-approvals-badge"
          onClick={onFocusOrOpenChatPane}
          title={t("vm.workspace.pendingApprovalsTitle", { count: securityApprovalsCount })}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] px-2 text-[11px] font-medium text-[var(--status-warn)] hover:bg-[var(--status-warn)]/15"
        >
          <ShieldAlert className="h-3.5 w-3.5" />
          <span className="tabular-nums">
            {t("vm.workspace.pendingApprovalsBadge", { count: securityApprovalsCount })}
          </span>
        </button>
      )}

      {swarmToggleSlot}

      <WorkspaceRightMenu
        cwd={cwd}
        projectName={projectName}
        locale={locale}
        openPanes={openPanes}
        minimizedPanes={minimizedPanes}
        hasSecondaryOpen={hasSecondaryOpen}
        isMultiPane={isMultiPane}
        hasDiffChanges={hasDiffChanges}
        addedCount={addedCount}
        removedCount={removedCount}
        previewRunning={previewRunning}
        swarmWorkingCount={swarmWorkingCount}
        swarmTotalCount={swarmTotalCount}
        togglePane={onTogglePane}
        resetPaneLayout={onResetPaneLayout}
      />
    </div>
  </header>
);
