import React from "react";
import { Activity, AlertCircle, Loader2, RefreshCw, ShieldCheck } from "lucide-react";
import type { EvalBenchSnapshotResult } from "@shared/protocol";
import type { TranslatorFn } from "../../lib/i18n";

export interface EvalBenchSuitesSectionProps {
  benchSnapshot: EvalBenchSnapshotResult | null;
  benchLoading: boolean;
  benchError: string | null;
  t: TranslatorFn;
  onLoadBench: (runLive: boolean) => void;
}

/** 安全策略基准评测面板（eval:bench）：展示各套件通过率、进度条与在线重跑结果 */
export const EvalBenchSuitesSection: React.FC<EvalBenchSuitesSectionProps> = ({
  benchSnapshot,
  benchLoading,
  benchError,
  t,
  onLoadBench
}) => {
  const activeSuites = benchSnapshot?.liveReport?.suites?.length
    ? benchSnapshot.liveReport.suites
    : benchSnapshot?.suites ?? [];
  const activeSummary = benchSnapshot?.liveReport?.summary ?? benchSnapshot?.summary;

  return (
    <section className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
            <ShieldCheck className="h-4 w-4 text-[var(--accent-primary)]" />
            <span>{t("evalBench.benchTitle")}</span>
          </h3>
          <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">{t("evalBench.benchDesc")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid="eval-bench-refresh-btn"
            disabled={benchLoading}
            onClick={() => onLoadBench(false)}
            className="inline-flex h-8 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-45"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${benchLoading ? "animate-spin" : ""}`} />
            <span>{t("evalBench.refreshBaselineBtn")}</span>
          </button>
          <button
            type="button"
            data-testid="eval-bench-run-live-btn"
            disabled={benchLoading}
            onClick={() => onLoadBench(true)}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--accent-primary)] px-3 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
          >
            {benchLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Activity className="h-3.5 w-3.5" />}
            <span>{benchLoading ? t("evalBench.runningLiveBenchBtn") : t("evalBench.runLiveBenchBtn")}</span>
          </button>
        </div>
      </div>

      {benchError && (
        <div className="flex items-center gap-2 rounded-lg border border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] px-3 py-2 text-[11.5px] text-[var(--status-warn)]">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>{benchError}</span>
        </div>
      )}

      {activeSummary && activeSuites.length > 0 ? (
        <>
          <div
            data-testid="eval-bench-summary"
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[11px] text-[var(--text-secondary)]"
          >
            {t("evalBench.baselineSummary", {
              passed: activeSummary.passedSuites,
              total: activeSummary.totalSuites,
              score: Math.round(activeSummary.score * 100),
              time: benchSnapshot?.generatedAt ?? "-"
            })}
          </div>

          {benchSnapshot?.liveReport && (
            <div
              data-testid="eval-bench-live-banner"
              className={`rounded-lg border px-3 py-2 font-mono text-[11px] ${
                benchSnapshot.liveReport.ok
                  ? "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                  : "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
              }`}
            >
              {t("evalBench.liveResultBanner", {
                status: benchSnapshot.liveReport.ok ? t("evalBench.benchPass") : t("evalBench.benchFail"),
                passed: benchSnapshot.liveReport.summary.passedSuites,
                total: benchSnapshot.liveReport.summary.totalSuites,
                checksPassed: benchSnapshot.liveReport.summary.passedChecks,
                checksTotal: benchSnapshot.liveReport.summary.totalChecks,
                durationMs: benchSnapshot.liveReport.durationMs
              })}
            </div>
          )}

          <div className="overflow-x-auto rounded-lg border border-[var(--border-subtle)]">
            <table data-testid="eval-bench-suites-table" className="w-full border-collapse text-left text-[11.5px]">
              <thead className="bg-[var(--bg-canvas)] text-[10.5px] text-[var(--text-muted)]">
                <tr>
                  <th className="px-3 py-2 font-medium">{t("evalBench.suiteCol")}</th>
                  <th className="px-2.5 py-2 text-right font-medium">{t("evalBench.casesCol")}</th>
                  <th className="px-2.5 py-2 text-right font-medium">{t("evalBench.passRateCol")}</th>
                  <th className="px-2.5 py-2 text-right font-medium">{t("evalBench.fpFnCol")}</th>
                  <th className="px-2.5 py-2 text-right font-medium">{t("evalBench.precRecCol")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]/70 font-mono text-[11px] tabular-nums">
                {activeSuites.map((s) => (
                  <tr key={s.suite} data-testid={`eval-bench-row-${s.suite}`} className="bg-[var(--bg-surface)]/55">
                    <td className="px-3 py-2 font-medium text-[var(--text-primary)]">{s.suite}</td>
                    <td className="px-2.5 py-2 text-right text-[var(--text-secondary)]">
                      {s.passed}/{s.caseCount}
                    </td>
                    <td className="px-2.5 py-2 text-right">
                      <div className="inline-flex items-center justify-end gap-2">
                        <span className="hidden h-1.5 w-12 overflow-hidden rounded-full bg-[var(--bg-elevated)] sm:inline-block">
                          <span
                            className={`block h-full rounded-full ${
                              s.failed === 0 ? "bg-[var(--status-ok)]" : "bg-[var(--status-danger)]"
                            }`}
                            style={{ width: `${Math.max(0, Math.min(100, s.passRatePct))}%` }}
                          />
                        </span>
                        <span className={s.failed === 0 ? "text-[var(--status-ok)]" : "text-[var(--status-danger)]"}>
                          {s.passRatePct}%
                        </span>
                      </div>
                    </td>
                    <td className="px-2.5 py-2 text-right text-[var(--text-secondary)]">
                      {s.FP} / {s.FN}
                    </td>
                    <td className="px-2.5 py-2 text-right text-[var(--text-secondary)]">
                      {s.precision.toFixed(2)} / {s.recall.toFixed(2)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <div className="rounded-lg border border-dashed border-[var(--border-subtle)] p-4 text-center text-[11.5px] text-[var(--text-muted)]">
          {t("evalBench.noBaselineData")}
        </div>
      )}
    </section>
  );
};
