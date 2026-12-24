import React from "react";
import { Columns2, FolderOpen, GitBranch, ShieldAlert, X } from "lucide-react";
import type { GitStatusResult, TopNavMode, WorkspacePaneId } from "@shared/protocol";
import type { TranslatorFn } from "../../lib/i18n";
import { resolveWorkspaceUiProfile } from "../../lib/workspace-profile";
import { useDesktopStore, type SecondaryPaneId } from "../../store/useDesktopStore";
import { WorkspacePaneIcon } from "../icons/WorkspacePaneIcon";
import { WorkspaceRightMenu } from "./WorkspaceRightMenu";

export interface WorkspaceHeaderBarProps {
  sessionTitle: string;
  projectName: string;
  branchName: string;
  gitStatus?: GitStatusResult | null;
  topMode?: TopNavMode;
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
  gitStatus: gitStatusProp,
  topMode: topModeProp,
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
}) => {
  const storeGitStatus = useDesktopStore((s) => s.gitStatus);
  const storeTopMode = useDesktopStore((s) => s.topMode);
  const effectiveGitStatus = gitStatusProp !== undefined ? gitStatusProp : storeGitStatus;
  const effectiveTopMode = topModeProp ?? storeTopMode;
  const isNonGitWorkspace = Boolean(effectiveGitStatus && !effectiveGitStatus.isRepo);
  const uiProfile = resolveWorkspaceUiProfile({
    isGitRepo: effectiveGitStatus ? effectiveGitStatus.isRepo : undefined,
    topMode: effectiveTopMode
  });

  const resolvedBranchName = uiProfile.showGitBranchControls
    ? (branchName || (effectiveGitStatus?.isRepo ? effectiveGitStatus.branch : "")).trim()
    : "";
  const inspectorLabel = t(uiProfile.preferredInspectorLabelKey);
  const filesOpen = openPanes.includes("files");
  const inspectorOpen = openPanes.includes("inspector");
  const previewOpen = openPanes.includes("preview");
  const diffOpen = openPanes.includes("diff");

  return (
    <header
      data-testid="workspace-header-bar"
      data-workspace-profile={uiProfile.kind}
      className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 select-none"
    >
      <div className="flex min-w-0 items-center gap-2 overflow-hidden">
        <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">{sessionTitle}</span>
        <span className="hidden truncate font-mono text-[11px] text-[var(--text-muted)] xl:inline">
          {projectName}
        </span>

        {uiProfile.showGitBranchControls && resolvedBranchName && (
          <span
            data-testid="workspace-git-branch-control"
            title={t("workspace.profile.branchTitle", { branch: resolvedBranchName })}
            className="hidden shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)] md:inline-flex"
          >
            <GitBranch className="h-3 w-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
            <span className="max-w-[140px] truncate">{resolvedBranchName}</span>
          </span>
        )}

        {isNonGitWorkspace && uiProfile.kind === "general_folder" && (
          <span
            data-testid="workspace-general-folder-badge"
            title={t("workspace.profile.generalFolderHint")}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]"
          >
            <FolderOpen className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" aria-hidden="true" />
            <span>{t("workspace.profile.generalFolderBadge")}</span>
          </span>
        )}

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
            aria-label={t("vm.workspace.pendingApprovalsTitle", { count: securityApprovalsCount })}
            title={t("vm.workspace.pendingApprovalsTitle", { count: securityApprovalsCount })}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] px-2 text-[11px] font-medium text-[var(--status-warn)] hover:bg-[var(--status-warn)]/15"
          >
            <ShieldAlert className="h-3.5 w-3.5" />
            <span className="tabular-nums">
              {t("vm.workspace.pendingApprovalsBadge", { count: securityApprovalsCount })}
            </span>
          </button>
        )}

        {uiProfile.showDiffShortcut && (
          <button
            type="button"
            data-testid="workspace-diff-shortcut-btn"
            onClick={() => onTogglePane("diff")}
            aria-pressed={diffOpen}
            aria-label={t("workspace.profile.openDiffTitle")}
            title={t("workspace.profile.openDiffTitle")}
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-all duration-150 active:scale-[0.96] ${
              diffOpen
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <WorkspacePaneIcon pane="diff" size={14} active={diffOpen} className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">{t("workspace.profile.openDiff")}</span>
            {hasDiffChanges && (
              <span className="font-mono text-[10.5px] tabular-nums">
                <span className="text-[var(--diff-add-text)]">+{addedCount}</span>{" "}
                <span className="text-[var(--diff-del-text)]">-{removedCount}</span>
              </span>
            )}
          </button>
        )}

        {uiProfile.kind === "general_folder" && (
          <div data-testid="workspace-general-folder-actions" className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              data-testid="workspace-files-shortcut-btn"
              onClick={() => onTogglePane("files")}
              aria-pressed={filesOpen}
              aria-label={t("workspace.profile.openFilesTitle")}
              title={t("workspace.profile.openFilesTitle")}
              className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-all duration-150 active:scale-[0.96] ${
                filesOpen
                  ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              <WorkspacePaneIcon pane="files" size={14} active={filesOpen} className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{t("workspace.profile.openFiles")}</span>
            </button>

            <button
              type="button"
              data-testid="workspace-inspector-shortcut-btn"
              onClick={() => onTogglePane("inspector")}
              aria-pressed={inspectorOpen}
              aria-label={t("workspace.profile.openInspectorTitle", { label: inspectorLabel })}
              title={t("workspace.profile.openInspectorTitle", { label: inspectorLabel })}
              className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-all duration-150 active:scale-[0.96] ${
                inspectorOpen
                  ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              <WorkspacePaneIcon pane="inspector" size={14} active={inspectorOpen} className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{inspectorLabel}</span>
            </button>

            <button
              type="button"
              data-testid="workspace-preview-shortcut-btn"
              onClick={() => onTogglePane("preview")}
              aria-pressed={previewOpen}
              aria-label={t("workspace.profile.openPreviewTitle")}
              title={t("workspace.profile.openPreviewTitle")}
              className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-all duration-150 active:scale-[0.96] ${
                previewOpen
                  ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              <WorkspacePaneIcon pane="preview" size={14} active={previewOpen} className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{t("workspace.profile.openPreview")}</span>
              {previewRunning && (
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" aria-hidden="true" />
              )}
            </button>
          </div>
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
          hasDiffChanges={uiProfile.showDiffShortcut && hasDiffChanges}
          addedCount={uiProfile.showDiffShortcut ? addedCount : 0}
          removedCount={uiProfile.showDiffShortcut ? removedCount : 0}
          previewRunning={previewRunning}
          swarmWorkingCount={swarmWorkingCount}
          swarmTotalCount={swarmTotalCount}
          togglePane={onTogglePane}
          resetPaneLayout={onResetPaneLayout}
        />
      </div>
    </header>
  );
};
