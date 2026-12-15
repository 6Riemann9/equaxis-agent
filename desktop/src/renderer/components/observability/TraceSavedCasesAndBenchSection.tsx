import React from "react";
import { Activity, AlertCircle, Eye, Loader2, Lock, Play, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import type { EvalBenchSnapshotResult, TraceRegressionCase, TraceRegressionSnapshot, TraceRunSummary } from "@shared/protocol";
import {
  traceKeyOf,
  statusTone,
  formatDuration,
  formatCost,
  formatShortTime,
  type ObsTranslator,
  type AppTranslator
} from "./trace-regression-helpers";

export interface TraceSavedCasesAndBenchSectionProps {
  regressions: TraceRegressionCase[];
  traces: TraceRunSummary[];
  expandedSnapshots: Record<string, boolean>;
  snapshotDataByCaseId: Record<string, TraceRegressionSnapshot | null | undefined>;
  snapshotLoadingByCaseId: Record<string, boolean>;
  snapshotErrorByCaseId: Record<string, string | null>;
  onToggleCaseSnapshot: (item: TraceRegressionCase) => void;
  onDeleteCase: (id: string, projectCwd?: string) => void;
  onOpenReplayFor: (trace: TraceRunSummary, customPrompt?: string) => void;
  onReplayCasePrompt: (prompt: string) => void;
  benchSnapshot: EvalBenchSnapshotResult | null;
  benchLoading: boolean;
  benchError: string | null;
  onLoadBench: (runLive: boolean) => void;
  ot: ObsTranslator;
  t: AppTranslator;
}

export const TraceSavedCasesAndBenchSection: React.FC<TraceSavedCasesAndBenchSectionProps> = ({
  regressions,
  traces,
  expandedSnapshots,
  snapshotDataByCaseId,
  snapshotLoadingByCaseId,
  snapshotErrorByCaseId,
  onToggleCaseSnapshot,
  onDeleteCase,
  onOpenReplayFor,
  onReplayCasePrompt,
  benchSnapshot,
  benchLoading,
  benchError,
  onLoadBench,
  ot,
  t
}) => (
  <>
      {/* 已保存的 Trace 回归用例 */}
      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
              {ot("obs.cases.sectionTitle")}
            </h3>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">{ot("obs.cases.sectionDesc")}</p>
          </div>
          <span className="tabular-nums rounded-full bg-[var(--bg-canvas)] px-2.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
            {regressions.length}
          </span>
        </div>

        {regressions.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-7 text-center text-[12px] text-[var(--text-muted)]">
            {ot("obs.cases.empty")}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {regressions.map((item) => {
              const snapshotOpen = Boolean(expandedSnapshots[item.id]);
              const snapshotLoading = Boolean(snapshotLoadingByCaseId[item.id]);
              const snapshotError = snapshotErrorByCaseId[item.id];
              const snapshotData = snapshotDataByCaseId[item.id];
              const toolNameByCallId = new Map<string, string>();
              if (snapshotData?.messages) {
                for (const msg of snapshotData.messages) {
                  if (msg.role === "assistant" && msg.toolCalls) {
                    for (const tc of msg.toolCalls) {
                      if (tc.id && tc.name) toolNameByCallId.set(tc.id, tc.name);
                    }
                  } else if (msg.role === "toolResult" && msg.toolCallId && msg.toolName) {
                    toolNameByCallId.set(msg.toolCallId, msg.toolName);
                  }
                }
              }
              const snapshotToolEntries = snapshotData
                ? Object.entries(snapshotData.toolIoByCallId ?? {})
                : [];

              return (
                <div
                  key={item.id}
                  data-testid={`obs-case-${item.id}`}
                  className="flex flex-col justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3.5"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-[13px] font-semibold text-[var(--text-primary)]">{item.name}</span>
                      <span
                        className={`shrink-0 rounded-full border px-2 py-0.5 font-mono text-[10px] ${statusTone(item.baselineStatus)}`}
                      >
                        {ot(`obs.status.${item.baselineStatus}`)}
                      </span>
                    </div>
                    <p className="mt-1 line-clamp-2 text-[12px] text-[var(--text-secondary)]">{item.prompt}</p>
                    <div className="tabular-nums mt-2 flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                      {item.baselineModel && <span>{item.baselineModel}</span>}
                      <span>{ot("obs.traces.toolsShort", { count: item.baselineToolCalls })}</span>
                      <span>{formatDuration(item.baselineDurationMs)}</span>
                      {item.baselineCostUsd > 0 && <span>{formatCost(item.baselineCostUsd)}</span>}
                    </div>

                    {item.hasSnapshot && (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <span className="inline-flex items-center gap-1 rounded-full border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--status-ok)]">
                          <ShieldCheck className="h-3 w-3" />
                          <span>{ot("obs.cases.frozenBadge")}</span>
                        </span>
                        {(item.snapshotRedactedCount ?? 0) > 0 && (
                          <span className="tabular-nums rounded-full bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                            {ot("obs.cases.redactedCount", { count: item.snapshotRedactedCount! })}
                          </span>
                        )}
                      </div>
                    )}

                    {snapshotOpen && item.hasSnapshot && (
                      <div
                        data-testid={`obs-case-snapshot-panel-${item.id}`}
                        className="mt-3 space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-[11.5px]"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
                          <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                            <Lock className="h-3.5 w-3.5 text-[var(--status-ok)]" />
                            <span>{ot("obs.cases.snapshotTitle")}</span>
                          </span>
                          {snapshotData?.capturedAt && (
                            <span className="tabular-nums font-mono text-[10px] text-[var(--text-muted)]">
                              {ot("obs.cases.snapshotCapturedAt", {
                                time: formatShortTime(snapshotData.capturedAt)
                              })}
                            </span>
                          )}
                        </div>

                        {snapshotLoading ? (
                          <div className="flex items-center gap-2 py-2 text-[var(--text-muted)]">
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            <span>{t("common.loading")}</span>
                          </div>
                        ) : snapshotError ? (
                          <div className="rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2.5 py-1.5 text-[var(--status-danger)]">
                            {ot("obs.cases.snapshotLoadFailed", { error: snapshotError })}
                          </div>
                        ) : snapshotData === null ? (
                          <p className="text-[var(--text-muted)]">{ot("obs.cases.snapshotNotFound")}</p>
                        ) : snapshotData ? (
                          <div className="space-y-2.5">
                            <div>
                              <div className="mb-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                                {ot("obs.io.userInput")}
                              </div>
                              <div className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 text-[11.5px] leading-relaxed text-[var(--text-primary)]">
                                {snapshotData.userPrompt || item.baselineUserPrompt || item.prompt}
                              </div>
                            </div>

                            <div>
                              <div className="mb-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                                {ot("obs.io.modelOutput")}
                              </div>
                              <div className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 text-[11.5px] leading-relaxed text-[var(--text-primary)]">
                                {snapshotData.finalReply || item.baselineFinalReply || (
                                  <span className="text-[var(--text-muted)]">{ot("obs.io.noReply")}</span>
                                )}
                              </div>
                            </div>

                            {snapshotToolEntries.length > 0 && (
                              <details className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-2">
                                <summary className="cursor-pointer text-[11px] font-medium text-[var(--text-secondary)]">
                                  {ot("obs.cases.snapshotToolIoTitle", {
                                    count: snapshotToolEntries.length
                                  })}
                                </summary>
                                <div className="mt-2 max-h-52 space-y-2 overflow-y-auto">
                                  {snapshotToolEntries.map(([callId, io]) => (
                                    <div
                                      key={callId}
                                      className="space-y-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono text-[10.5px]"
                                    >
                                      <div className="flex items-center justify-between gap-2 text-[10px]">
                                        <span className="font-semibold text-[var(--accent-primary)]">
                                          {toolNameByCallId.get(callId) ?? callId}
                                        </span>
                                        <span className="text-[var(--text-muted)]">{callId.slice(0, 14)}</span>
                                      </div>
                                      {io.argumentsText && (
                                        <div>
                                          <div className="text-[9.5px] text-[var(--text-muted)]">
                                            {ot("obs.io.toolCallArgs")}
                                          </div>
                                          <pre className="mt-0.5 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded bg-[var(--bg-canvas)] p-1.5 text-[10px] text-[var(--text-primary)]">
                                            {io.argumentsText}
                                          </pre>
                                        </div>
                                      )}
                                      {io.resultText !== undefined && (
                                        <div>
                                          <div
                                            className={`text-[9.5px] ${
                                              io.isError
                                                ? "text-[var(--status-danger)]"
                                                : "text-[var(--status-ok)]"
                                            }`}
                                          >
                                            {ot("obs.io.toolCallOutput")}
                                          </div>
                                          <pre className="mt-0.5 max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--bg-canvas)] p-1.5 text-[10px] text-[var(--text-primary)]">
                                            {io.resultText}
                                          </pre>
                                        </div>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              </details>
                            )}
                          </div>
                        ) : null}
                      </div>
                    )}
                  </div>
                  <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--border-subtle)] pt-2.5">
                    {item.hasSnapshot && (
                      <button
                        type="button"
                        data-testid={`obs-case-snapshot-btn-${item.id}`}
                        onClick={() => void onToggleCaseSnapshot(item)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                      >
                        <Eye className="h-3 w-3" />
                        <span>
                          {snapshotOpen
                            ? ot("obs.cases.hideSnapshotBtn")
                            : ot("obs.cases.viewSnapshotBtn")}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        const matched = traces.find(
                          (tr) => traceKeyOf(tr) === item.sourceTraceId || tr.traceId === item.sourceTraceId
                        );
                        if (matched) {
                          onOpenReplayFor(matched, item.prompt);
                        } else {
                          onReplayCasePrompt(item.prompt);
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-soft)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)] hover:text-[var(--accent-ink)]"
                    >
                      <Play className="h-3 w-3" />
                      <span>{ot("obs.cases.replayBtn")}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={t("common.delete")}
                      onClick={() => void onDeleteCase(item.id, item.projectCwd)}
                      className="inline-flex items-center rounded-lg border border-[var(--border-subtle)] p-1 text-[var(--text-muted)] hover:border-[var(--status-danger)]/40 hover:text-[var(--status-danger)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 内置离线安全与可观测性基线回归（自包含渲染，直接调用 evalBenchSnapshot） */}
      <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-1.5 text-[14.5px] font-semibold text-[var(--text-primary)]">
              <ShieldCheck className="h-4 w-4 text-[var(--accent-primary)]" />
              <span>{t("evalBench.benchTitle")}</span>
            </h3>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">{t("evalBench.benchDesc")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={benchLoading}
              onClick={() => void onLoadBench(false)}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-45"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${benchLoading ? "animate-spin" : ""}`} />
              <span>{t("evalBench.refreshBaselineBtn")}</span>
            </button>
            <button
              type="button"
              disabled={benchLoading}
              onClick={() => void onLoadBench(true)}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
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

        {(() => {
          const activeSuites = benchSnapshot?.liveReport?.suites?.length
            ? benchSnapshot.liveReport.suites
            : benchSnapshot?.suites ?? [];
          const activeSummary = benchSnapshot?.liveReport?.summary ?? benchSnapshot?.summary;
          if (!activeSummary || activeSuites.length === 0) {
            return (
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-4 text-center text-[11.5px] text-[var(--text-muted)]">
                {t("evalBench.noBaselineData")}
              </div>
            );
          }
          return (
            <>
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[11px] text-[var(--text-secondary)]">
                {t("evalBench.baselineSummary", {
                  passed: activeSummary.passedSuites,
                  total: activeSummary.totalSuites,
                  score: Math.round(activeSummary.score * 100),
                  time: benchSnapshot?.generatedAt ?? "-"
                })}
              </div>
              {benchSnapshot?.liveReport && (
                <div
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
                <table className="w-full border-collapse text-left text-[11.5px]">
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
                      <tr key={s.suite} className="bg-[var(--bg-surface)]/55">
                        <td className="px-3 py-2 font-medium text-[var(--text-primary)]">{s.suite}</td>
                        <td className="px-2.5 py-2 text-right text-[var(--text-secondary)]">
                          {s.passed}/{s.caseCount}
                        </td>
                        <td className="px-2.5 py-2 text-right">
                          <span className={s.failed === 0 ? "text-[var(--status-ok)]" : "text-[var(--status-danger)]"}>
                            {s.passRatePct}%
                          </span>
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
          );
        })()}
      </section>
  </>
);
