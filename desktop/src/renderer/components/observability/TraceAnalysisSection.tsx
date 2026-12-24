import React from "react";
import { AlertCircle, AlertTriangle, CheckCircle2, GitCompare, Info, Loader2, ShieldCheck, Sparkles, XCircle } from "lucide-react";
import type { TraceAnalysisFinding, TraceAnalysisResult, TraceDiffSummary } from "@shared/protocol";
import {
  formatDuration,
  formatCost,
  formatTokens,
  analysisGradeTone,
  analysisScoreTone,
  findingCardTone,
  findingBadgeTone,
  DeltaPill,
  type ObsTranslator,
  type AppTranslator
} from "./trace-regression-helpers";

export interface TraceAnalysisSectionProps {
  activeDiff: TraceDiffSummary | null;
  analysis: TraceAnalysisResult | null;
  analysisLoading: boolean;
  analysisError: string | null;
  deepAiLoading: boolean;
  deepAiError: string | null;
  onRunDeepAiAnalysis: () => void;
  onExpandFindingSteps: (stepIds: string[]) => void;
  onCreateProposalFromFinding?: (finding: TraceAnalysisFinding) => void;
  proposingFindingId?: string | null;
  proposedFindingIds?: Record<string, boolean>;
  proposeError?: string | null;
  ot: ObsTranslator;
  t: AppTranslator;
}

export const TraceAnalysisSection: React.FC<TraceAnalysisSectionProps> = ({
  activeDiff,
  analysis,
  analysisLoading,
  analysisError,
  deepAiLoading,
  deepAiError,
  onRunDeepAiAnalysis,
  onExpandFindingSteps,
  onCreateProposalFromFinding,
  proposingFindingId,
  proposedFindingIds,
  proposeError,
  ot,
  t
}) => (
  <>
              {/* A/B Trace 差异对比卡片 */}
              {activeDiff && (
                <div
                  data-testid="obs-trace-diff-card"
                  className="space-y-3 rounded-xl border border-[var(--accent-primary)]/35 bg-[var(--bg-canvas)]/90 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
                      <GitCompare className="h-4 w-4 text-[var(--accent-primary)]" />
                      <span>{ot("obs.diff.title")}</span>
                    </div>
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">
                      {activeDiff.baselineModel || activeDiff.baselineTraceId.slice(0, 8)} →{" "}
                      {activeDiff.candidateModel || activeDiff.candidateTraceId.slice(0, 8)}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                    <DeltaPill
                      label={ot("obs.diff.successDelta")}
                      value={
                        activeDiff.successRateDelta !== null
                          ? Math.round(activeDiff.successRateDelta * 100)
                          : null
                      }
                    />
                    <DeltaPill label={ot("obs.diff.errorsDelta")} value={activeDiff.toolErrorsDelta} betterWhenLower />
                    <DeltaPill
                      label={ot("obs.diff.durationDelta")}
                      value={activeDiff.durationMsDelta}
                      betterWhenLower
                    />
                    <DeltaPill
                      label={ot("obs.diff.tokensDelta")}
                      value={activeDiff.totalTokensDelta}
                      betterWhenLower
                    />
                    <DeltaPill
                      label={ot("obs.diff.costDelta")}
                      value={
                        activeDiff.costUsdDelta !== 0 ? Number(activeDiff.costUsdDelta.toFixed(4)) : 0
                      }
                      betterWhenLower
                    />
                  </div>

                  {activeDiff.pathSteps.length > 0 && (
                    <div>
                      <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                        <span>{ot("obs.diff.pathTitle")}</span>
                        <span
                          className={`rounded-full px-2 py-0.5 font-mono text-[10px] ${
                            activeDiff.pathIdentical
                              ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                              : "bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
                          }`}
                        >
                          {activeDiff.pathIdentical ? ot("obs.diff.pathSame") : ot("obs.diff.pathDiverged")}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {activeDiff.pathSteps.map((step) => (
                          <span
                            key={step.index}
                            className={`rounded-md border px-2 py-0.5 font-mono text-[10.5px] ${
                              step.changed
                                ? "border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
                                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                            }`}
                          >
                            #{step.index} {step.baselineTool ?? "∅"} → {step.candidateTool ?? "∅"}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Trace 智能诊断分析卡片（零成本本地秒出 + 按需脱敏 AI 深度归因） */}
              <div
                data-testid="obs-trace-analysis"
                className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/75 p-3.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Sparkles className="h-4 w-4 text-[var(--accent-primary)]" />
                      <h4 className="text-[13px] font-semibold text-[var(--text-primary)]">
                        {ot("obs.analysis.title")}
                      </h4>
                      {analysis && (
                        <>
                          <span
                            className={`tabular-nums font-mono text-[14px] font-bold ${analysisScoreTone(analysis.grade)}`}
                          >
                            {analysis.healthScore}{" "}
                            <span className="text-[11px] font-normal text-[var(--text-muted)]">
                              {ot("obs.analysis.scoreSuffix")}
                            </span>
                          </span>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10.5px] font-semibold ${analysisGradeTone(analysis.grade)}`}
                          >
                            {ot(`obs.analysis.grade.${analysis.grade}`)}
                          </span>
                        </>
                      )}
                    </div>
                    {analysis && (
                      <p className="text-[12px] leading-relaxed text-[var(--text-secondary)]">
                        {analysis.summary}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <button
                      type="button"
                      data-testid="obs-analysis-deep-ai-btn"
                      disabled={deepAiLoading || analysisLoading}
                      onClick={() => void onRunDeepAiAnalysis()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)] hover:text-[var(--accent-ink)] disabled:opacity-50"
                    >
                      {deepAiLoading ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5" />
                      )}
                      <span>
                        {deepAiLoading ? ot("obs.analysis.deepAiRunning") : ot("obs.analysis.deepAiBtn")}
                      </span>
                    </button>
                    <span className="text-[10px] text-[var(--text-muted)]">
                      {ot("obs.analysis.deepAiHint")}
                    </span>
                  </div>
                </div>

                {analysisLoading ? (
                  <div className="flex items-center gap-2 py-2 text-[12px] text-[var(--text-muted)]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>{t("common.loading")}</span>
                  </div>
                ) : analysisError ? (
                  <div className="flex items-center gap-2 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--status-danger)]">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    <span>{ot("obs.analysis.loadFailed", { error: analysisError })}</span>
                  </div>
                ) : analysis ? (
                  <div className="space-y-3">
                    {/* 三色耗时构成条 + 缓存命中率 + Token/成本 */}
                    {(() => {
                      const bd = analysis.breakdown;
                      const sumMs = bd.llmDurationMs + bd.toolDurationMs + bd.overheadDurationMs;
                      const llmPct = sumMs > 0 ? Math.round((bd.llmDurationMs / sumMs) * 100) : 0;
                      const toolPct = sumMs > 0 ? Math.round((bd.toolDurationMs / sumMs) * 100) : 0;
                      const overheadPct = sumMs > 0 ? Math.max(0, 100 - llmPct - toolPct) : 0;
                      return (
                        <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                            <span className="font-medium text-[var(--text-secondary)]">
                              {ot("obs.analysis.breakdownTitle")} · {formatDuration(bd.totalDurationMs)}
                            </span>
                            <div className="tabular-nums flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                              <span>
                                {ot("obs.analysis.cacheHitLabel")}:{" "}
                                <strong className="text-[var(--text-primary)]">
                                  {bd.cacheHitRate !== null
                                    ? `${Math.round(bd.cacheHitRate * 100)}%`
                                    : "N/A"}
                                </strong>
                              </span>
                              <span>
                                {ot("obs.analysis.tokensLabel")}:{" "}
                                <strong className="text-[var(--text-primary)]">
                                  {formatTokens(bd.totalTokens)}
                                </strong>
                              </span>
                              <span>
                                {ot("obs.analysis.costLabel")}:{" "}
                                <strong className="text-[var(--text-primary)]">
                                  {formatCost(bd.costUsd)}
                                </strong>
                              </span>
                            </div>
                          </div>

                          <div className="flex h-2 w-full overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                            {sumMs > 0 && (
                              <>
                                {llmPct > 0 && (
                                  <div
                                    className="h-full bg-[var(--accent-primary)] transition-all"
                                    style={{ width: `${llmPct}%` }}
                                    title={`${ot("obs.analysis.breakdownLlm")}: ${formatDuration(bd.llmDurationMs)} (${llmPct}%)`}
                                  />
                                )}
                                {toolPct > 0 && (
                                  <div
                                    className="h-full bg-[var(--status-ok)] transition-all"
                                    style={{ width: `${toolPct}%` }}
                                    title={`${ot("obs.analysis.breakdownTool")}: ${formatDuration(bd.toolDurationMs)} (${toolPct}%)`}
                                  />
                                )}
                                {overheadPct > 0 && (
                                  <div
                                    className="h-full bg-[var(--status-warn)] transition-all"
                                    style={{ width: `${overheadPct}%` }}
                                    title={`${ot("obs.analysis.breakdownOverhead")}: ${formatDuration(bd.overheadDurationMs)} (${overheadPct}%)`}
                                  />
                                )}
                              </>
                            )}
                          </div>

                          <div className="tabular-nums flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[10.5px] text-[var(--text-secondary)]">
                            <span className="inline-flex items-center gap-1.5">
                              <span className="h-2 w-2 rounded-full bg-[var(--accent-primary)]" />
                              <span>
                                {ot("obs.analysis.breakdownLlm")} {formatDuration(bd.llmDurationMs)}
                                {sumMs > 0 ? ` (${llmPct}%)` : ""}
                              </span>
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                              <span className="h-2 w-2 rounded-full bg-[var(--status-ok)]" />
                              <span>
                                {ot("obs.analysis.breakdownTool")} {formatDuration(bd.toolDurationMs)}
                                {sumMs > 0 ? ` (${toolPct}%)` : ""}
                              </span>
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                              <span className="h-2 w-2 rounded-full bg-[var(--status-warn)]" />
                              <span>
                                {ot("obs.analysis.breakdownOverhead")}{" "}
                                {formatDuration(bd.overheadDurationMs)}
                                {sumMs > 0 ? ` (${overheadPct}%)` : ""}
                              </span>
                            </span>
                          </div>
                        </div>
                      );
                    })()}

                    {/* 结构化诊断发现 */}
                    {analysis.findings.length === 0 ? (
                      <div className="flex items-center gap-2 rounded-lg border border-[var(--status-ok)]/30 bg-[var(--status-ok-soft)]/50 px-3 py-2 text-[11.5px] text-[var(--status-ok)]">
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                        <span>{ot("obs.analysis.noFindings")}</span>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {analysis.findings.map((finding) => (
                          <div
                            key={finding.id}
                            className={`rounded-lg border p-2.5 text-[11.5px] ${findingCardTone(finding.severity)}`}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                                {finding.severity === "critical" ? (
                                  <XCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-danger)]" />
                                ) : finding.severity === "warn" ? (
                                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--status-warn)]" />
                                ) : (
                                  <Info className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                                )}
                                <span
                                  className={`shrink-0 rounded-full px-1.5 py-0.25 text-[10px] font-semibold ${findingBadgeTone(finding.severity)}`}
                                >
                                  {ot(`obs.analysis.sev.${finding.severity}`)}
                                </span>
                                <span className="shrink-0 rounded bg-[var(--bg-canvas)] px-1.5 py-0.25 font-mono text-[10px] text-[var(--text-muted)]">
                                  {ot(`obs.analysis.cat.${finding.category}`)}
                                </span>
                                <span className="font-semibold text-[var(--text-primary)]">
                                  {finding.title}
                                </span>
                              </div>
                              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                {finding.stepIds && finding.stepIds.length > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => onExpandFindingSteps(finding.stepIds!)}
                                    className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                                  >
                                    {ot("obs.analysis.expandSteps", { count: finding.stepIds.length })}
                                  </button>
                                )}
                                {onCreateProposalFromFinding && (
                                  <button
                                    type="button"
                                    disabled={proposingFindingId === finding.id || Boolean(proposedFindingIds?.[finding.id])}
                                    onClick={() => onCreateProposalFromFinding(finding)}
                                    className={`shrink-0 rounded-md border px-2 py-0.5 text-[10.5px] font-medium transition-colors disabled:opacity-60 ${
                                      proposedFindingIds?.[finding.id]
                                        ? "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                                        : "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)] hover:bg-[var(--accent-primary)] hover:text-[var(--accent-ink)]"
                                    }`}
                                  >
                                    {proposedFindingIds?.[finding.id]
                                      ? ot("obs.analysis.proposeCreated")
                                      : ot("obs.analysis.proposeBtn")}
                                  </button>
                                )}
                              </div>
                            </div>
                            <p className="mt-1 leading-relaxed text-[var(--text-secondary)]">
                              {finding.detail}
                            </p>
                            {finding.suggestion && (
                              <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                                <span className="font-medium text-[var(--text-primary)]">
                                  {ot("obs.analysis.suggestionLabel")}：
                                </span>
                                {finding.suggestion}
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {proposeError && (
                      <div className="flex items-center gap-2 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--status-danger)]">
                        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                        <span>{ot("obs.analysis.proposeFailed", { error: proposeError })}</span>
                      </div>
                    )}

                    {deepAiError && (
                      <div className="flex items-center gap-2 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--status-danger)]">
                        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                        <span>{ot("obs.analysis.deepAiError", { error: deepAiError })}</span>
                      </div>
                    )}

                    {/* 按需模型深度归因结果 */}
                    {analysis.aiDiagnosis && (
                      <div
                        data-testid="obs-analysis-deep-ai-result"
                        className={`space-y-2 rounded-lg border p-3 ${
                          analysis.aiDiagnosis.ok
                            ? "border-[var(--accent-primary)]/40 bg-[var(--bg-surface)]"
                            : "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)]/50"
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <Sparkles className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                            <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                              {ot("obs.analysis.deepAiTitle")}
                            </span>
                            {analysis.aiDiagnosis.model && (
                              <span className="rounded bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                                {analysis.aiDiagnosis.model}
                              </span>
                            )}
                          </div>
                          <div className="tabular-nums flex flex-wrap items-center gap-2 font-mono text-[10.5px]">
                            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-2 py-0.5 text-[var(--status-ok)]">
                              <ShieldCheck className="h-3 w-3" />
                              <span>
                                {ot("obs.analysis.deepAiRedacted", {
                                  count: analysis.aiDiagnosis.redactedCount
                                })}
                              </span>
                            </span>
                            <span className="text-[var(--text-muted)]">
                              {formatDuration(analysis.aiDiagnosis.durationMs)}
                            </span>
                          </div>
                        </div>
                        {analysis.aiDiagnosis.ok && analysis.aiDiagnosis.content ? (
                          <div className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-[12px] leading-relaxed text-[var(--text-primary)]">
                            {analysis.aiDiagnosis.content}
                          </div>
                        ) : null}
                        {analysis.aiDiagnosis.error && (
                          <p className="text-[11.5px] text-[var(--status-danger)]">
                            {ot("obs.analysis.deepAiError", { error: analysis.aiDiagnosis.error })}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
  </>
);
