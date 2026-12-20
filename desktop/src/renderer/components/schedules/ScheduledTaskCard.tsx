import React from "react";
import {
  CalendarClock,
  ChevronDown,
  ChevronUp,
  Clock,
  DollarSign,
  FolderGit2,
  GitFork,
  History,
  Loader2,
  Pencil,
  Play,
  ShieldCheck,
  Trash2
} from "lucide-react";
import type { ScheduledRunHistoryResult, ScheduledTaskItem } from "@shared/protocol";
import type { Locale, TranslatorFn } from "../../lib/i18n";
import { ScheduledRunHistoryPanel } from "./ScheduledRunHistoryPanel";
import {
  formatUsd,
  sourceBadgeStyle,
  taskLastStatusBadgeStyle
} from "./scheduled-tasks-helpers";

export interface ScheduledTaskCardProps {
  t: TranslatorFn<Locale>;
  task: ScheduledTaskItem;
  isBusy: boolean;
  confirmingDelete: boolean;
  historyOpen: boolean;
  historyLoading: boolean;
  historyError?: string;
  historyData?: ScheduledRunHistoryResult;
  expandedPatchRunIds: Record<string, boolean>;
  onToggleEnabled: (task: ScheduledTaskItem) => void;
  onRunNow: (task: ScheduledTaskItem) => void;
  onToggleHistory: (task: ScheduledTaskItem) => void;
  onReloadHistory: (task: ScheduledTaskItem) => void;
  onTogglePatch: (runId: string) => void;
  onEdit: (task: ScheduledTaskItem) => void;
  onRequestDelete: (taskId: string) => void;
  onCancelDelete: () => void;
  onConfirmDelete: (taskId: string) => void;
}

/** 单个定时任务卡片及其状态徽章、快捷操作与展开历史面板 */
export const ScheduledTaskCard: React.FC<ScheduledTaskCardProps> = ({
  t,
  task,
  isBusy,
  confirmingDelete,
  historyOpen,
  historyLoading,
  historyError,
  historyData,
  expandedPatchRunIds,
  onToggleEnabled,
  onRunNow,
  onToggleHistory,
  onReloadHistory,
  onTogglePatch,
  onEdit,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete
}) => {
  return (
    <div
      className={`rounded-2xl border bg-[var(--bg-surface)] p-4 transition-colors ${
        task.enabled
          ? "border-[var(--border-subtle)]"
          : "border-[var(--border-subtle)] opacity-75"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
              {task.name}
            </h3>
            <span
              className={`rounded-md border px-2 py-0.5 font-mono text-[10.5px] font-medium ${sourceBadgeStyle(
                task.source
              )}`}
            >
              {task.source}
            </span>
            <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 font-mono text-[11px] text-[var(--accent-primary)]">
              {task.schedule}
            </span>
            {task.enforceIsolatedWorktree ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--status-ok)]">
                <ShieldCheck className="h-3 w-3" />
                {t("vm.scheduled.badgeEnforcedWorktree")}
              </span>
            ) : task.isolatedWorktree ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                <GitFork className="h-3 w-3 text-[var(--accent-primary)]" />
                {t("vm.scheduled.badgeWorktree")}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                {t("vm.scheduled.badgeMainWorkspace")}
              </span>
            )}
            {typeof task.maxBudgetUsd === "number" && (
              <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                <DollarSign className="h-3 w-3 text-[var(--accent-primary)]" />
                {t("vm.scheduled.budgetCap", { amount: formatUsd(task.maxBudgetUsd) })}
              </span>
            )}
            {typeof task.maxTotalBudgetUsd === "number" && (
              <span className="rounded-md bg-[var(--bg-elevated)] px-2 py-1 text-[12px] text-[var(--text-primary)]">
                {t("sx.schedule.total", { amount: formatUsd(task.maxTotalBudgetUsd) })}
              </span>
            )}
            {task.pauseReason && (
              <span className="rounded-md bg-[var(--status-warn-soft)] px-2 py-1 text-[12px] text-[var(--status-warn)]">
                {t(`sx.schedule.${task.pauseReason}`)}
              </span>
            )}
            {task.lastStatus && (
              <span
                className={`rounded-md border px-2 py-0.5 font-mono text-[10.5px] font-medium ${taskLastStatusBadgeStyle(
                  task.lastStatus
                )}`}
              >
                {task.lastStatus === "ok"
                  ? t("vm.scheduled.statusOk")
                  : task.lastStatus === "error"
                    ? t("vm.scheduled.statusError")
                    : t("vm.scheduled.statusRunning")}
              </span>
            )}
          </div>

          <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-[var(--text-secondary)]">
            {task.prompt}
          </p>

          {task.lastError && (
            <div className="rounded-lg border border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] px-2.5 py-1.5 font-mono text-[11px] break-all text-[var(--status-danger)]">
              {task.lastError}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 font-mono text-[11px] text-[var(--text-muted)]">
            <span className="inline-flex items-center gap-1 truncate">
              <FolderGit2 className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{task.cwd}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3.5 w-3.5 shrink-0" />
              <span>
                {t("vm.scheduled.lastRunPrefix")}
                {task.lastRunAt
                  ? new Date(task.lastRunAt).toLocaleString()
                  : t("vm.scheduled.neverRun")}
              </span>
            </span>
            {task.nextRunAt && (
              <span className="inline-flex items-center gap-1">
                <CalendarClock className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {t("vm.scheduled.nextRunPrefix")}
                  {new Date(task.nextRunAt).toLocaleString()}
                </span>
              </span>
            )}
            <span className="inline-flex items-center gap-1 tabular-nums text-[var(--text-secondary)]">
              <History className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              <span>{t("vm.scheduled.runsCount", { count: task.runCount ?? 0 })}</span>
            </span>
            <span className="inline-flex items-center gap-1 tabular-nums text-[var(--text-secondary)]">
              <DollarSign className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              <span>{t("vm.scheduled.totalCost", { amount: formatUsd(task.totalCostUsd) })}</span>
            </span>
            {task.lastWorktreeBranch && (
              <span className="inline-flex items-center gap-1 truncate">
                <GitFork className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{task.lastWorktreeBranch}</span>
              </span>
            )}
          </div>
        </div>

        {/* 右侧启停、立即执行、历史与 Patch、编辑、删除 */}
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            disabled={isBusy}
            onClick={() => onToggleEnabled(task)}
            aria-label={task.enabled ? t("a11y.pauseTask") : t("a11y.enableTask")}
            title={task.enabled ? t("vm.scheduled.pauseTitle") : t("vm.scheduled.enableTitle")}
            role="switch"
            aria-checked={task.enabled}
            className={`relative h-5 w-9 rounded-full transition-colors ${
              task.enabled
                ? "bg-[var(--accent-primary)]"
                : "border border-[var(--border-strong)] bg-[var(--bg-elevated)]"
            }`}
          >
            <span
              className={`absolute top-0.5 left-0.5 h-3.5 w-3.5 rounded-full transition-transform ${
                task.enabled
                  ? "translate-x-4 bg-[var(--accent-ink)]"
                  : "translate-x-0 bg-[var(--bg-surface)]"
              }`}
            />
          </button>

          <button
            type="button"
            disabled={isBusy}
            onClick={() => onRunNow(task)}
            title={t("vm.scheduled.runNowTitle")}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11.5px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            {isBusy ? (
              <Loader2 className="h-3 w-3 animate-spin text-[var(--accent-primary)]" />
            ) : (
              <Play className="h-3 w-3 text-[var(--accent-primary)]" />
            )}
            <span>{t("vm.scheduled.runNow")}</span>
          </button>

          <button
            type="button"
            onClick={() => onToggleHistory(task)}
            aria-expanded={historyOpen}
            className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[11.5px] transition-colors ${
              historyOpen
                ? "border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            }`}
          >
            <History className="h-3 w-3" />
            <span>{t("vm.scheduled.historyAndPatch")}</span>
            {historyOpen ? (
              <ChevronUp className="h-3 w-3" />
            ) : (
              <ChevronDown className="h-3 w-3" />
            )}
          </button>

          <button
            type="button"
            onClick={() => onEdit(task)}
            aria-label={t("a11y.editTask")}
            title={t("vm.scheduled.editTitle")}
            className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>

          {confirmingDelete ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => onConfirmDelete(task.id)}
                className="rounded-lg border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2 py-1 text-[11px] font-medium text-[var(--status-danger)] transition-colors hover:bg-[var(--status-danger)]/20"
              >
                {t("vm.scheduled.confirmDelete")}
              </button>
              <button
                type="button"
                onClick={onCancelDelete}
                className="rounded-lg border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                {t("vm.scheduled.cancel")}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => onRequestDelete(task.id)}
              aria-label={t("a11y.deleteTask")}
              title={t("vm.scheduled.deleteTitle")}
              className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] text-[var(--text-muted)] transition-colors hover:border-[var(--status-danger)]/40 hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {historyOpen && (
        <ScheduledRunHistoryPanel
          t={t}
          historyLoading={historyLoading}
          historyError={historyError}
          historyData={historyData}
          expandedPatchRunIds={expandedPatchRunIds}
          onReload={() => onReloadHistory(task)}
          onTogglePatch={onTogglePatch}
        />
      )}
    </div>
  );
};
