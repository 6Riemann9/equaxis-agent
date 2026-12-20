import React from "react";
import {
  Check,
  DollarSign,
  FolderGit2,
  FolderOpen,
  GitFork,
  Loader2,
  ShieldCheck,
  X
} from "lucide-react";
import { isValidScheduleExpression } from "@shared/schedule-validation";
import { selectByLocale, type Locale, type TranslatorFn } from "../../lib/i18n";
import { isSameWorkspacePath } from "../settings/project-config-helpers";
import {
  CRON_PRESETS,
  PROMPT_TEMPLATES,
  type ScheduledTaskFormDraft
} from "./scheduled-tasks-helpers";

export interface ScheduledTaskFormModalProps {
  locale: Locale;
  t: TranslatorFn<Locale>;
  cwd: string;
  recentWorkspaces: string[];
  draft: ScheduledTaskFormDraft;
  saving: boolean;
  onUpdateDraft: (patch: Partial<ScheduledTaskFormDraft>) => void;
  onPickDirectory: () => void;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
}

/** 新建 / 编辑定时任务表单面板 */
export const ScheduledTaskFormModal: React.FC<ScheduledTaskFormModalProps> = ({
  locale,
  t,
  cwd,
  recentWorkspaces,
  draft,
  saving,
  onUpdateDraft,
  onPickDirectory,
  onClose,
  onSubmit
}) => {
  const scheduleInvalid = Boolean(draft.schedule.trim()) && !isValidScheduleExpression(draft.schedule);

  return (
    <form
      onSubmit={onSubmit}
      className="rounded-2xl border border-[var(--accent-primary)]/40 bg-[var(--bg-surface)] p-5"
    >
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
          {draft.editingId
            ? t("vm.scheduled.editTaskTitle")
            : t("vm.scheduled.createTaskTitle")}
        </h2>
        <button
          type="button"
          aria-label={t("a11y.closeForm")}
          onClick={onClose}
          className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {/* 名称 */}
        <div>
          <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
            {t("vm.scheduled.taskNameLabel")}
          </label>
          <input
            value={draft.name}
            onChange={(e) => onUpdateDraft({ name: e.target.value })}
            placeholder={t("vm.scheduled.taskNamePlaceholder")}
            className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 text-[13px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
          />
        </div>

        {/* Cron / 间隔 */}
        <div>
          <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
            {t("vm.scheduled.cronLabel")}
          </label>
          <input
            value={draft.schedule}
            onChange={(e) => onUpdateDraft({ schedule: e.target.value })}
            placeholder="0 9 * * 1-5"
            aria-invalid={scheduleInvalid}
            className={`h-9 w-full rounded-xl border bg-[var(--bg-input)] px-3 font-mono text-[13px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none ${
              scheduleInvalid
                ? "border-[var(--status-danger)] focus:border-[var(--status-danger)]"
                : "border-[var(--border-subtle)] focus:border-[var(--accent-primary)]"
            }`}
          />
          {scheduleInvalid && (
            <p className="mt-1 text-[11px] text-[var(--status-danger)]">
              {t("vm.scheduled.invalidSchedule")}
            </p>
          )}
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {CRON_PRESETS.map((preset) => (
              <button
                key={preset.expr}
                type="button"
                onClick={() => onUpdateDraft({ schedule: preset.expr })}
                className={`rounded-md border px-2 py-0.5 font-mono text-[10.5px] transition-colors ${
                  draft.schedule === preset.expr
                    ? "border-[var(--accent-primary)]/50 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {selectByLocale(locale, preset.labelZh, preset.labelEn)}
              </button>
            ))}
          </div>
        </div>

        {/* 目标仓库 */}
        <div className="md:col-span-2">
          <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
            {t("vm.scheduled.targetRepoLabel")}
          </label>
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <FolderGit2 className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-[var(--text-muted)]" />
              <input
                value={draft.targetCwd}
                onChange={(e) => onUpdateDraft({ targetCwd: e.target.value })}
                placeholder={cwd || "/path/to/repo"}
                className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-9 font-mono text-[12.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
              />
            </div>
            <button
              type="button"
              onClick={onPickDirectory}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-[12px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              <span>{t("vm.scheduled.browse")}</span>
            </button>
          </div>
          {recentWorkspaces.length > 1 && (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {recentWorkspaces.slice(0, 4).map((ws) => (
                <button
                  key={ws}
                  type="button"
                  onClick={() => onUpdateDraft({ targetCwd: ws })}
                  className={`max-w-[260px] truncate rounded-md border px-2 py-0.5 font-mono text-[10.5px] ${
                    isSameWorkspacePath(draft.targetCwd, ws)
                      ? "border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                      : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {ws}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Prompt */}
        <div className="md:col-span-2">
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
            <label className="text-[12px] font-medium text-[var(--text-secondary)]">
              {t("vm.scheduled.promptLabel")}
            </label>
            <div className="flex flex-wrap gap-1.5">
              {PROMPT_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.labelEn}
                  type="button"
                  onClick={() =>
                    onUpdateDraft({
                      prompt: selectByLocale(locale, tpl.promptZh, tpl.promptEn)
                    })
                  }
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  + {selectByLocale(locale, tpl.labelZh, tpl.labelEn)}
                </button>
              ))}
            </div>
          </div>
          <textarea
            rows={3}
            value={draft.prompt}
            onChange={(e) => onUpdateDraft({ prompt: e.target.value })}
            placeholder={t("vm.scheduled.promptPlaceholder")}
            className="w-full resize-y rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] p-3 text-[13px] leading-relaxed text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
          />
        </div>

        {/* 治理开关与单次预算上限 */}
        <div className="grid grid-cols-1 gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-4 md:col-span-2 md:grid-cols-2">
          <div className="space-y-3">
            <div className="flex items-center gap-3">
              <button
                type="button"
                role="switch"
                aria-checked={draft.isolatedWorktree}
                aria-label={t("a11y.runIsolatedWorktree")}
                onClick={() => {
                  const next = !draft.isolatedWorktree;
                  onUpdateDraft({
                    isolatedWorktree: next,
                    ...(next ? {} : { enforceIsolatedWorktree: false })
                  });
                }}
                className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                  draft.isolatedWorktree
                    ? "bg-[var(--accent-primary)]"
                    : "border border-[var(--border-strong)] bg-[var(--bg-elevated)]"
                }`}
              >
                <span
                  className={`absolute top-0.5 left-0.5 h-3.5 w-3.5 rounded-full transition-transform ${
                    draft.isolatedWorktree
                      ? "translate-x-4 bg-[var(--accent-ink)]"
                      : "translate-x-0 bg-[var(--bg-surface)]"
                  }`}
                />
              </button>
              <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-primary)]">
                <GitFork className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>{t("vm.scheduled.runIsolatedWorktree")}</span>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <button
                type="button"
                role="switch"
                aria-checked={draft.enforceIsolatedWorktree}
                aria-label={t("a11y.enforceIsolatedWorktree")}
                onClick={() => {
                  const next = !draft.enforceIsolatedWorktree;
                  onUpdateDraft({
                    enforceIsolatedWorktree: next,
                    ...(next ? { isolatedWorktree: true } : {})
                  });
                }}
                className={`mt-0.5 relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                  draft.enforceIsolatedWorktree
                    ? "bg-[var(--status-ok)]"
                    : "border border-[var(--border-strong)] bg-[var(--bg-elevated)]"
                }`}
              >
                <span
                  className={`absolute top-0.5 left-0.5 h-3.5 w-3.5 rounded-full transition-transform ${
                    draft.enforceIsolatedWorktree
                      ? "translate-x-4 bg-[var(--accent-ink)]"
                      : "translate-x-0 bg-[var(--bg-surface)]"
                  }`}
                />
              </button>
              <div>
                <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-primary)]">
                  <ShieldCheck className="h-3.5 w-3.5 text-[var(--status-ok)]" />
                  <span>{t("vm.scheduled.enforceIsolatedWorktree")}</span>
                </div>
                <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  {t("vm.scheduled.enforceFailClosedHint")}
                </p>
              </div>
            </div>
          </div>

          <div className="flex flex-col justify-between gap-3">
            <div>
              <label
                htmlFor="scheduled-max-budget-usd"
                className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-secondary)]"
              >
                <DollarSign className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>{t("vm.scheduled.budgetLimitLabel")}</span>
              </label>
              <input
                id="scheduled-max-budget-usd"
                type="number"
                min="0"
                step="0.0001"
                value={draft.maxBudgetUsdInput}
                onChange={(e) => onUpdateDraft({ maxBudgetUsdInput: e.target.value })}
                placeholder={t("vm.scheduled.budgetLimitPlaceholder")}
                className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 font-mono text-[12.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
              />
            </div>

            <label className="inline-flex cursor-pointer items-center gap-2 self-start text-[12px] text-[var(--text-secondary)] md:self-end">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(e) => onUpdateDraft({ enabled: e.target.checked })}
                className="h-3.5 w-3.5 accent-[var(--accent-primary)]"
              />
              <span>{t("vm.scheduled.enabledImmediately")}</span>
            </label>
          </div>
        </div>
      </div>

      <div className="mt-4 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg border border-[var(--border-subtle)] px-3.5 py-1.5 text-[12.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          {t("vm.scheduled.cancel")}
        </button>
        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-50"
        >
          {saving ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Check className="h-3.5 w-3.5" />
          )}
          <span>
            {draft.editingId
              ? t("vm.scheduled.saveChanges")
              : t("vm.scheduled.saveSchedule")}
          </span>
        </button>
      </div>
    </form>
  );
};
