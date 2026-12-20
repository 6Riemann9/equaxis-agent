import React, { useMemo } from "react";
import { FileCode2, GitFork, History, Loader2, RefreshCw } from "lucide-react";
import type { ScheduledRunHistoryResult } from "@shared/protocol";
import type { Locale, TranslatorFn } from "../../lib/i18n";
import {
  formatUsd,
  resolvePatchLineClass,
  runStatusBadgeStyle
} from "./scheduled-tasks-helpers";

export const PatchPreviewBlock: React.FC<{ patch: string }> = ({ patch }) => {
  const lines = useMemo(() => patch.split(/\r?\n/), [patch]);
  return (
    <pre className="max-h-64 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 font-mono text-[11px] leading-relaxed">
      {lines.map((line, idx) => (
        <div key={idx} className={`whitespace-pre-wrap break-all px-1 ${resolvePatchLineClass(line)}`}>
          {line || " "}
        </div>
      ))}
    </pre>
  );
};

export interface ScheduledRunHistoryPanelProps {
  t: TranslatorFn<Locale>;
  historyLoading: boolean;
  historyError?: string;
  historyData?: ScheduledRunHistoryResult;
  expandedPatchRunIds: Record<string, boolean>;
  onReload: () => void;
  onTogglePatch: (runId: string) => void;
}

/** 定时任务历史账单、执行明细与 Patch 审计展开区 */
export const ScheduledRunHistoryPanel: React.FC<ScheduledRunHistoryPanelProps> = ({
  t,
  historyLoading,
  historyError,
  historyData,
  expandedPatchRunIds,
  onReload,
  onTogglePatch
}) => {
  return (
    <div className="mt-4 space-y-3 border-t border-[var(--border-subtle)] pt-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[12px] font-medium text-[var(--text-primary)]">
          <History className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{t("vm.scheduled.runLedgerTitle")}</span>
          {historyData && (
            <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
              {t("vm.scheduled.historyTotals", {
                runs: historyData.totalRuns,
                cost: formatUsd(historyData.totalCostUsd)
              })}
            </span>
          )}
        </div>
        <button
          type="button"
          disabled={historyLoading}
          onClick={onReload}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          <RefreshCw className={`h-3 w-3 ${historyLoading ? "animate-spin" : ""}`} />
          <span>{t("vm.scheduled.reloadHistory")}</span>
        </button>
      </div>

      {historyError && (
        <div className="rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 font-mono text-[11px] text-[var(--status-danger)]">
          {historyError}
        </div>
      )}

      {historyLoading && !historyData ? (
        <div className="flex items-center gap-2 py-3 text-[12px] text-[var(--text-muted)]">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-primary)]" />
          <span>{t("vm.scheduled.loadingHistory")}</span>
        </div>
      ) : !historyData || historyData.runs.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 px-4 py-5 text-center text-[12px] text-[var(--text-muted)]">
          {t("vm.scheduled.noHistory")}
        </div>
      ) : (
        <div className="space-y-2.5">
          {historyData.runs.map((run) => {
            const patchOpen = Boolean(expandedPatchRunIds[run.runId]);
            return (
              <div
                key={run.runId}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/80 p-3 space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded-md border px-2 py-0.5 font-mono text-[10.5px] font-medium ${runStatusBadgeStyle(
                        run.status
                      )}`}
                    >
                      {run.status === "ok"
                        ? t("vm.scheduled.runStatusOk")
                        : run.status === "budget_exceeded"
                          ? t("vm.scheduled.runStatusBudgetExceeded")
                          : t("vm.scheduled.runStatusError")}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                      {new Date(run.startedAt).toLocaleString()}
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                      {run.durationMs}ms
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-[var(--text-primary)]">
                      {formatUsd(run.costUsd)}
                      {typeof run.budgetUsdLimit === "number"
                        ? ` / ${formatUsd(run.budgetUsdLimit)}`
                        : ""}
                    </span>
                    {(run.inputTokens !== undefined || run.outputTokens !== undefined) && (
                      <span className="font-mono text-[10.5px] tabular-nums text-[var(--text-muted)]">
                        {run.inputTokens ?? 0}↑ / {run.outputTokens ?? 0}↓ tok
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {run.worktreeBranch && (
                      <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                        <GitFork className="h-3 w-3 text-[var(--accent-primary)]" />
                        <span>{run.worktreeBranch}</span>
                      </span>
                    )}
                    {typeof run.changedFilesCount === "number" && (
                      <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                        <FileCode2 className="h-3 w-3 text-[var(--accent-primary)]" />
                        <span>
                          {t("vm.scheduled.changedFilesCount", {
                            count: run.changedFilesCount
                          })}
                        </span>
                      </span>
                    )}
                    {run.patchPreview && (
                      <button
                        type="button"
                        onClick={() => onTogglePatch(run.runId)}
                        className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--accent-primary)] hover:border-[var(--border-strong)]"
                      >
                        {patchOpen ? t("vm.scheduled.hidePatch") : t("vm.scheduled.viewPatch")}
                      </button>
                    )}
                  </div>
                </div>

                {run.error && (
                  <div className="rounded-lg border border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] px-2.5 py-1.5 font-mono text-[11px] break-all text-[var(--status-danger)]">
                    {run.error}
                  </div>
                )}

                {run.diffStat && (
                  <pre className="overflow-x-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 font-mono text-[11px] leading-snug text-[var(--text-secondary)]">
                    {run.diffStat}
                  </pre>
                )}

                {patchOpen && run.patchPreview && (
                  <PatchPreviewBlock patch={run.patchPreview} />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
