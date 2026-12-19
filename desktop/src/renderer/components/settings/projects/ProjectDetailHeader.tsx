import React from "react";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  FolderOpen,
  FolderPlus,
  Loader2,
  Trash2
} from "lucide-react";
import type { ProjectConfigData, RegisteredProjectItem } from "@shared/protocol";
import { selectByLocale, type TranslatorFn } from "../../../lib/i18n";
import { isImeComposingKeyEvent } from "../../../lib/useImeSafeEnter";
import { EqIcon } from "../../EquaxisIcons";
import { ProjectCrossProjectMemoryRow } from "../ProjectCrossProjectMemoryRow";
import { isSameWorkspacePath } from "../project-config-helpers";
import { SettingSection } from "../SettingsPrimitives";

interface ProjectEmptyStateProps {
  t: TranslatorFn;
  addingProject: boolean;
  manualPathOpen: boolean;
  manualPathInput: string;
  error: string | null;
  onPickOrOpenManual: () => void;
  onToggleManualPath: () => void;
  onChangeManualPath: (value: string) => void;
  onSubmitManualPath: (e: React.FormEvent) => void;
}

export const ProjectEmptyState: React.FC<ProjectEmptyStateProps> = ({
  t,
  addingProject,
  manualPathOpen,
  manualPathInput,
  error,
  onPickOrOpenManual,
  onToggleManualPath,
  onChangeManualPath,
  onSubmitManualPath
}) => (
  <div className="space-y-5">
    <SettingSection
      id="projects-list"
      title={t("projects.emptyTitle")}
      description={t("projects.emptyDesc")}
      action={
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={addingProject}
            onClick={onPickOrOpenManual}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
          >
            <FolderPlus className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            {t("projects.addFolder")}
          </button>
          <button
            type="button"
            onClick={onToggleManualPath}
            className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            {t("projects.enterPath")}
          </button>
        </div>
      }
    >
      <div className="px-4 py-6 text-center text-[12.5px] text-[var(--text-muted)]">
        {t("projects.noProjects")}
      </div>
    </SettingSection>

    {manualPathOpen && (
      <form onSubmit={onSubmitManualPath} className="flex gap-2">
        <input
          value={manualPathInput}
          onChange={(e) => onChangeManualPath(e.target.value)}
          placeholder={t("projects.manualPathPlaceholder")}
          className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-3 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
        />
        <button
          type="submit"
          disabled={addingProject || !manualPathInput.trim()}
          className="shrink-0 rounded-lg bg-[var(--accent-primary)] px-3 text-[12px] font-medium text-[var(--accent-ink)] disabled:opacity-50"
        >
          {t("projects.addBtn")}
        </button>
      </form>
    )}

    {error && (
      <div className="flex items-center gap-2 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]">
        <AlertCircle className="h-4 w-4 shrink-0" />
        <span>{error}</span>
      </div>
    )}
  </div>
);

interface ProjectDetailHeaderProps {
  t: TranslatorFn;
  activeCwd: string;
  selectedProject: RegisteredProjectItem;
  missingProjects: RegisteredProjectItem[];
  missingProjectsCount: number;
  config: ProjectConfigData | null;
  nameInput: string;
  manualPathOpen: boolean;
  manualPathInput: string;
  addingProject: boolean;
  removing: boolean;
  pruningMissing: boolean;
  error: string | null;
  saveNotice: string | null;
  onChangeNameInput: (value: string) => void;
  onRenameProject: () => void;
  onPickOrOpenManual: () => void;
  onToggleManualPath: () => void;
  onChangeManualPath: (value: string) => void;
  onSubmitManualPath: (e: React.FormEvent) => void;
  onTogglePin: () => void;
  onOpenWorkspace: () => void;
  onRemoveProject: () => void;
  onPruneMissingProjects: () => void;
}

export const ProjectDetailHeader: React.FC<ProjectDetailHeaderProps> = ({
  t,
  activeCwd,
  selectedProject,
  missingProjects,
  missingProjectsCount,
  config,
  nameInput,
  manualPathOpen,
  manualPathInput,
  addingProject,
  removing,
  pruningMissing,
  error,
  saveNotice,
  onChangeNameInput,
  onRenameProject,
  onPickOrOpenManual,
  onToggleManualPath,
  onChangeManualPath,
  onSubmitManualPath,
  onTogglePin,
  onOpenWorkspace,
  onRemoveProject,
  onPruneMissingProjects
}) => (
  <>
    {/* 失效项目（如已删除的 worktree 或移动后的本地目录）醒目提示条与一键清理 */}
    {missingProjectsCount > 0 && (
      <div
        data-testid="project-missing-banner"
        className="flex flex-col gap-3 rounded-xl border border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warn)]" />
          <div className="min-w-0 space-y-0.5">
            <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
              {missingProjectsCount === 1
                ? t("projects.missingBannerTitleOne", { count: missingProjectsCount })
                : t("projects.missingBannerTitleMany", { count: missingProjectsCount })}
            </div>
            <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
              {t("projects.missingBannerDesc")}
            </p>
            <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
              {missingProjects
                .slice(0, 3)
                .map((p) => p.name || p.path)
                .join(" · ")}
              {missingProjectsCount > 3 ? t("projects.missingMoreSuffix", { count: missingProjectsCount - 3 }) : ""}
            </div>
          </div>
        </div>
        <button
          type="button"
          data-testid="project-prune-missing-btn"
          disabled={removing || pruningMissing}
          onClick={onPruneMissingProjects}
          className="inline-flex shrink-0 items-center justify-center gap-1.5 self-start rounded-lg bg-[var(--status-danger)] px-3 py-1.5 text-[12px] font-semibold text-[var(--status-danger-ink)] shadow-xs transition-colors hover:opacity-90 disabled:cursor-wait disabled:opacity-50 sm:self-center"
        >
          {pruningMissing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Trash2 className="h-3.5 w-3.5" />
          )}
          <span>
            {pruningMissing ? t("projects.cleaning") : t("projects.cleanUpMissing", { count: missingProjectsCount })}
          </span>
        </button>
      </div>
    )}

    {/* Header summary card */}
    <SettingSection
      id="projects-list"
      title={t("projects.headerTitle", { name: selectedProject.name })}
      description={selectedProject.path}
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid="project-add-btn"
            disabled={addingProject}
            onClick={onPickOrOpenManual}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-45"
          >
            <FolderPlus className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>{selectByLocale(t.locale, "添加项目", "Add Project")}</span>
          </button>
          <button
            type="button"
            data-testid="project-manual-path-toggle-btn"
            onClick={onToggleManualPath}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <span>{t("projects.enterPath")}</span>
          </button>
          <button
            type="button"
            onClick={onTogglePin}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--accent-primary)] hover:text-[var(--text-primary)]"
          >
            {selectedProject.pinned ? (
              <>
                <EqIcon name="pin-off" size={14} className="h-3.5 w-3.5" />
                <span>{t("projects.unpin")}</span>
              </>
            ) : (
              <>
                <EqIcon name="pin" size={14} className="h-3.5 w-3.5" />
                <span>{t("projects.pin")}</span>
              </>
            )}
          </button>
          <button
            type="button"
            disabled={!selectedProject.exists}
            onClick={onOpenWorkspace}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-45"
          >
            <FolderOpen className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>
              {isSameWorkspacePath(activeCwd, selectedProject.path)
                ? t("projects.activeWorkspace")
                : t("projects.openWorkspace")}
            </span>
          </button>
          <button
            type="button"
            data-testid="project-remove-btn"
            disabled={removing || pruningMissing}
            onClick={onRemoveProject}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:cursor-wait disabled:opacity-50"
          >
            {removing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <EqIcon name="folder-minus" size={14} className="h-3.5 w-3.5" />
            )}
            <span>{removing ? t("projects.removing") : t("projects.removeFromList")}</span>
          </button>
        </div>
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span
            className={`rounded-full px-2 py-0.5 font-medium ${
              selectedProject.exists
                ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                : "bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
            }`}
          >
            {selectedProject.exists ? t("projects.dirExists") : t("projects.dirMissing")}
          </span>
          <span className="rounded-full bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[var(--text-secondary)]">
            .equaxis/equaxis.json {selectedProject.hasEquaxisConfig ? "✓" : "–"}
          </span>
          <span className="rounded-full bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[var(--text-secondary)]">
            .equaxis/settings.json {selectedProject.hasPiSettings ? "✓" : "–"}
          </span>
          <span className="rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[var(--text-secondary)]">
            {selectedProject.sessionCount} {t("projects.sessionsSuffix")}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <input
            value={nameInput}
            onChange={(e) => onChangeNameInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isImeComposingKeyEvent(e)) {
                e.preventDefault();
                onRenameProject();
              }
            }}
            aria-label={t("projects.displayNameAria")}
            className="h-7 w-40 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          />
          <button
            type="button"
            disabled={!nameInput.trim() || nameInput.trim() === selectedProject.name}
            onClick={onRenameProject}
            className="h-7 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] disabled:opacity-40"
          >
            {t("projects.rename")}
          </button>
        </div>
      </div>
      <ProjectCrossProjectMemoryRow project={selectedProject.path} exists={selectedProject.exists} />
    </SettingSection>

    {manualPathOpen && (
      <form data-testid="project-manual-add-form" onSubmit={onSubmitManualPath} className="flex gap-2">
        <input
          value={manualPathInput}
          onChange={(e) => onChangeManualPath(e.target.value)}
          placeholder={t("projects.manualPathPlaceholder")}
          className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-3 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
        />
        <button
          type="submit"
          disabled={addingProject || !manualPathInput.trim()}
          className="shrink-0 rounded-lg bg-[var(--accent-primary)] px-3 text-[12px] font-medium text-[var(--accent-ink)] disabled:opacity-50"
        >
          {t("projects.addBtn")}
        </button>
      </form>
    )}

    {error && (
      <div
        data-testid="project-config-error"
        className="flex items-start gap-2 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3.5 py-2.5 text-[12px] text-[var(--status-danger)]"
      >
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
        <span className="flex-1 break-all">{error}</span>
      </div>
    )}

    {saveNotice && (
      <div
        data-testid="project-config-saved"
        className="flex items-center gap-2 rounded-xl border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-3.5 py-2 text-[12px] text-[var(--status-ok)]"
      >
        <Check className="h-4 w-4 shrink-0" />
        <span>{saveNotice}</span>
      </div>
    )}

    {config?.validationError && (
      <div className="flex items-start gap-2 rounded-xl border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-3.5 py-2.5 text-[12px] text-[var(--status-warn)]">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        <span className="flex-1 break-all">
          {t("projects.validationWarningPrefix")}
          {config.validationError}
        </span>
      </div>
    )}
  </>
);
