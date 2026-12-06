import React from "react";
import { Activity, AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Trash2 } from "lucide-react";
import type { HookExecutionLogEntry, HookRuleStatus } from "../../../lib/hooks-model";
import { useT } from "../../../lib/i18n";
import { SelectControl } from "../SettingsPrimitives";
import { formatLogTime, logStatusBadgeClass, logStatusLabel } from "./hooks-panel-helpers";

export const HooksLogTimeline: React.FC<{
  localeOverride?: "zh" | "en";
  logsCount: number;
  filteredLogs: HookExecutionLogEntry[];
  logSummary: { total: number; ok: number; blocked: number; warn: number; timeout: number };
  logStatusFilter: HookRuleStatus | "all";
  expandedLogIds: Record<string, boolean>;
  onChangeStatusFilter: (status: HookRuleStatus | "all") => void;
  onToggleExpandLog: (runId: string) => void;
  onClearLogs: () => void;
}> = ({
  localeOverride,
  logsCount,
  filteredLogs,
  logSummary,
  logStatusFilter,
  expandedLogIds,
  onChangeStatusFilter,
  onToggleExpandLog,
  onClearLogs
}) => {
  const t = useT(localeOverride);

  return (
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-secondary)]">
            <Activity className="h-3 w-3 text-[var(--accent-primary)]" />
            {t("hooks.totalLogs", { count: logSummary.total })}
          </span>
          <span className="rounded-md border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-2 py-1 font-mono text-[var(--status-ok)]">
            ok: {logSummary.ok}
          </span>
          <span className="rounded-md border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2 py-1 font-mono text-[var(--status-danger)]">
            blocked: {logSummary.blocked}
          </span>
          <span className="rounded-md border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-2 py-1 font-mono text-[var(--status-warn)]">
            warn: {logSummary.warn}
          </span>
          <span className="rounded-md border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2 py-1 font-mono text-[var(--status-danger)]">
            timeout: {logSummary.timeout}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <SelectControl<HookRuleStatus | "all">
            value={logStatusFilter}
            onChange={onChangeStatusFilter}
            className="min-w-[138px]"
            options={[
              { value: "all", label: t("hooks.filterAllStatuses") },
              { value: "ok", label: t("hooks.filterOk") },
              { value: "blocked", label: t("hooks.filterBlocked") },
              { value: "warn", label: t("hooks.filterWarn") },
              { value: "timeout", label: t("hooks.filterTimeout") },
              { value: "error", label: t("hooks.filterError") }
            ]}
          />
          {logsCount > 0 && (
            <button
              type="button"
              onClick={onClearLogs}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--status-danger)]"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{t("hooks.clearLogs")}</span>
            </button>
          )}
        </div>
      </div>

      {filteredLogs.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center text-[12px] text-[var(--text-muted)]">
          {t("hooks.emptyLogs")}
        </div>
      ) : (
        <div className="relative space-y-2.5 pl-4 before:absolute before:top-2 before:bottom-2 before:left-1.5 before:w-px before:bg-[var(--border-subtle)]">
          {filteredLogs.map((entry) => {
            const expanded = Boolean(expandedLogIds[entry.runId]);
            const hasOutput = Boolean(entry.stdout || entry.stderr || entry.reason || entry.error);
            return (
              <div
                key={entry.runId}
                className="relative rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 p-3"
              >
                <span
                  aria-hidden="true"
                  className={`absolute top-4 -left-[14px] h-2.5 w-2.5 rounded-full border-2 border-[var(--bg-surface)] ${
                    entry.status === "ok"
                      ? "bg-[var(--status-ok)]"
                      : entry.status === "warn"
                        ? "bg-[var(--status-warn)]"
                        : "bg-[var(--status-danger)]"
                  }`}
                />

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {entry.status === "ok" ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]" />
                    ) : (
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--status-danger)]" />
                    )}
                    <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                      {formatLogTime(entry.timestamp)}
                    </span>
                    <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                      {entry.ruleName}
                    </span>
                    <span className="rounded border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent-primary)]">
                      {entry.event}
                    </span>
                    {entry.target && (
                      <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {entry.target}
                      </span>
                    )}
                    <span
                      className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${logStatusBadgeClass(entry.status)}`}
                    >
                      {logStatusLabel(entry.status, t)}
                    </span>
                  </div>

                  <div className="flex items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                    <span>{entry.durationMs}ms</span>
                    <span>exit={entry.exitCode ?? "—"}</span>
                    {hasOutput && (
                      <button
                        type="button"
                        onClick={() => onToggleExpandLog(entry.runId)}
                        className="inline-flex items-center gap-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        {expanded ? (
                          <ChevronDown className="h-3 w-3" />
                        ) : (
                          <ChevronRight className="h-3 w-3" />
                        )}
                        <span>{t("hooks.details")}</span>
                      </button>
                    )}
                  </div>
                </div>

                {entry.reason && !expanded && (
                  <p className="mt-1 truncate text-[11.5px] text-[var(--status-danger)]">
                    {entry.reason}
                  </p>
                )}

                {expanded && (
                  <div className="mt-2.5 space-y-2 border-t border-[var(--border-subtle)] pt-2 text-[11px]">
                    {(entry.reason || entry.error) && (
                      <div className="rounded-md border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2.5 py-1.5 font-mono text-[var(--status-danger)]">
                        {entry.reason || entry.error}
                      </div>
                    )}
                    {entry.stdout && (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                          <span>stdout</span>
                          {entry.stdoutTruncated && (
                            <span className="text-[var(--status-warn)]">
                              {t("hooks.truncated")}
                            </span>
                          )}
                        </div>
                        <pre className="max-h-36 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 font-mono text-[11px] text-[var(--text-secondary)]">
                          {entry.stdout}
                        </pre>
                      </div>
                    )}
                    {entry.stderr && (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                          <span>stderr</span>
                          {entry.stderrTruncated && (
                            <span className="text-[var(--status-warn)]">
                              {t("hooks.truncated")}
                            </span>
                          )}
                        </div>
                        <pre className="max-h-36 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 font-mono text-[11px] text-[var(--status-danger)]">
                          {entry.stderr}
                        </pre>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
