import React from "react";
import { CalendarClock, Clock, Plus, RefreshCw, X } from "lucide-react";
import { useDesktopStore } from "../store/useDesktopStore";
import { ScheduledTaskCard } from "./schedules/ScheduledTaskCard";
import { ScheduledTaskFormModal } from "./schedules/ScheduledTaskFormModal";
import { useScheduledTasksController } from "./schedules/useScheduledTasksController";
import { TaskCenterView } from "./tasks/TaskCenterView";

export const ScheduledTasksView: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  return (
    <TaskCenterView>
      <ScheduledEditor key={cwd} />
    </TaskCenterView>
  );
};

const ScheduledEditor: React.FC = () => {
  const ctrl = useScheduledTasksController();
  const { t } = ctrl;

  const filterTabs = [
    { id: "all" as const, labelKey: "vm.scheduled.filterAll" as const, count: ctrl.scheduledTasks.length },
    { id: "enabled" as const, labelKey: "vm.scheduled.filterEnabled" as const, count: ctrl.enabledCount },
    {
      id: "paused" as const,
      labelKey: "vm.scheduled.filterPaused" as const,
      count: ctrl.scheduledTasks.length - ctrl.enabledCount
    }
  ];

  return (
    <div className="w-full bg-[var(--bg-canvas)]">
      <div className="mx-auto max-w-5xl space-y-6">
        {/* 顶栏 */}
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent-primary)]">
                <CalendarClock className="h-4.5 w-4.5" />
              </span>
              <h2 className="text-base font-semibold text-[var(--text-primary)]">
                {t("vm.scheduled.title")}
              </h2>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void ctrl.handleRefresh()}
              disabled={ctrl.refreshing}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12.5px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${ctrl.refreshing ? "animate-spin" : ""}`} />
              <span>{t("vm.scheduled.refresh")}</span>
            </button>

            <button
              type="button"
              onClick={ctrl.handleToggleNewForm}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
            >
              <Plus className="h-4 w-4" />
              <span>{t("vm.scheduled.newTask")}</span>
            </button>
          </div>
        </div>

        {ctrl.errorMsg && (
          <div className="flex items-center justify-between rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-4 py-2.5 text-[12.5px] text-[var(--status-danger)]">
            <span>{ctrl.errorMsg}</span>
            <button
              type="button"
              aria-label={t("a11y.dismissError")}
              onClick={() => ctrl.setErrorMsg(null)}
              className="rounded p-1 hover:bg-[var(--status-danger)]/20"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* 顶栏新建 / 编辑定时任务表单 */}
        {ctrl.formOpen && (
          <ScheduledTaskFormModal
            locale={ctrl.locale}
            t={t}
            cwd={ctrl.cwd}
            recentWorkspaces={ctrl.recentWorkspaces}
            draft={ctrl.draft}
            saving={ctrl.saving}
            onUpdateDraft={ctrl.updateDraft}
            onPickDirectory={() => void ctrl.handlePickDirectory()}
            onClose={ctrl.closeForm}
            onSubmit={(e) => void ctrl.handleSave(e)}
          />
        )}

        {/* 过滤栏 */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
          <div className="flex items-center gap-1.5">
            {filterTabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => ctrl.setFilter(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-[12px] font-medium transition-colors ${
                  ctrl.filter === tab.id
                    ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <span>{t(tab.labelKey)}</span>
                <span className="tabular-nums font-mono text-[10.5px] opacity-80">
                  {tab.count}
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* 已有定时任务列表 */}
        {ctrl.filteredTasks.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 px-6 py-14 text-center">
            <Clock className="mb-3 h-9 w-9 text-[var(--text-muted)]" />
            <h3 className="text-[14.5px] font-medium text-[var(--text-primary)]">
              {ctrl.scheduledTasks.length === 0
                ? t("vm.scheduled.emptyTasks")
                : t("vm.scheduled.emptyFiltered")}
            </h3>
            {ctrl.scheduledTasks.length === 0 && !ctrl.formOpen && (
              <button
                type="button"
                onClick={ctrl.openNewForm}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
              >
                <Plus className="h-4 w-4" />
                <span>{t("vm.scheduled.newTask")}</span>
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {ctrl.filteredTasks.map((task) => (
              <ScheduledTaskCard
                key={task.id}
                t={t}
                task={task}
                isBusy={ctrl.busyId === task.id}
                confirmingDelete={ctrl.confirmDeleteId === task.id}
                historyOpen={Boolean(ctrl.expandedHistoryIds[task.id])}
                historyLoading={Boolean(ctrl.historyLoadingIds[task.id])}
                historyError={ctrl.historyErrors[task.id]}
                historyData={ctrl.historyByTaskId[task.id]}
                expandedPatchRunIds={ctrl.expandedPatchRunIds}
                onToggleEnabled={(item) => void ctrl.handleToggleEnabled(item)}
                onRunNow={(item) => void ctrl.handleRunNow(item)}
                onToggleHistory={ctrl.toggleHistoryPanel}
                onReloadHistory={(item) => void ctrl.loadTaskHistory(item)}
                onTogglePatch={ctrl.togglePatchRun}
                onEdit={ctrl.openEditForm}
                onRequestDelete={ctrl.setConfirmDeleteId}
                onCancelDelete={() => ctrl.setConfirmDeleteId(null)}
                onConfirmDelete={(id) => void ctrl.handleDelete(id)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default ScheduledTasksView;
