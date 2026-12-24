import React from "react";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  BookmarkPlus,
  Check,
  Copy,
  ExternalLink,
  GitCompare,
  Play,
  Radio
} from "lucide-react";
import type { ObservabilityTracesResult, TraceLlmPayloadsResult } from "@shared/protocol";
import { EquaxisSelect } from "../ui/EquaxisSelect";
import {
  formatCost,
  formatDuration,
  formatShortTime,
  formatTokens,
  statusTone,
  traceKeyOf
} from "./trace-regression-helpers";
import { TraceAnalysisSection } from "./TraceAnalysisSection";
import { TracePayloadAndTranscriptSection } from "./TracePayloadAndTranscriptSection";
import { TraceReplayFormCard } from "./TraceReplayFormCard";
import { TraceSaveCaseForm } from "./TraceSaveCaseForm";
import { TraceSavedCasesAndBenchSection } from "./TraceSavedCasesAndBenchSection";
import { TraceStepTimelineSection } from "./TraceStepTimelineSection";
import { TraceKpiStrip } from "./regression/TraceKpiStrip";
import { TraceListSidebar } from "./regression/TraceListSidebar";
import { useTraceRegressionController } from "./regression/useTraceRegressionController";

export interface TraceRegressionPanelProps {
  cwd: string;
  data: ObservabilityTracesResult | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => Promise<void>;
  onOpenOtlpForTrace: (traceId: string, projectCwd?: string) => void;
  onOpenPrivacySettings?: (projectCwd?: string) => void;
  /** 可选初始模型报文快照（供 SSR 预渲染或测试注入，客户端运行时自动按需拉取刷新） */
  initialPayloads?: TraceLlmPayloadsResult | null;
}

export const TraceRegressionPanel: React.FC<TraceRegressionPanelProps> = ({
  cwd,
  data,
  loading,
  error,
  onRefresh,
  onOpenOtlpForTrace,
  onOpenPrivacySettings,
  initialPayloads
}) => {
  const ctrl = useTraceRegressionController({
    cwd,
    data,
    onRefresh,
    onOpenOtlpForTrace,
    onOpenPrivacySettings,
    initialPayloads
  });
  const { t, ot, activeTrace } = ctrl;

  return (
    <div data-testid="obs-traces-panel" className="space-y-5">
      {error && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-4 py-2.5 text-[12.5px] text-[var(--status-danger)]"
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      )}

      {/* 顶部实时遥测 KPI 卡片 */}
      <TraceKpiStrip
        data={data}
        activeTrace={activeTrace}
        cacheRatePct={ctrl.cacheRatePct}
        onOpenOtlpForTrace={onOpenOtlpForTrace}
        ot={ot}
      />

      {/* 主工作区：左历史 Trace 列表 + 右逐步时间线与重跑对比 */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <TraceListSidebar
          traces={ctrl.traces}
          filteredTraces={ctrl.filteredTraces}
          activeTrace={activeTrace}
          projectCount={data?.projectCount ?? 1}
          loading={loading}
          searchQuery={ctrl.searchQuery}
          onSearchQueryChange={ctrl.setSearchQuery}
          filterKind={ctrl.filterKind}
          onFilterKindChange={ctrl.setFilterKind}
          issueCount={ctrl.issueCount}
          slowCount={ctrl.slowCount}
          visibleCount={ctrl.visibleCount}
          onShowMore={() => ctrl.setVisibleCount((prev) => prev + 80)}
          onShowAll={() => ctrl.setVisibleCount(ctrl.filteredTraces.length)}
          compareTraceId={ctrl.compareTraceId}
          onSelectTrace={ctrl.setSelectedTraceId}
          onToggleCompareTrace={ctrl.setCompareTraceId}
          t={t}
          ot={ot}
        />

        {/* 右侧 Trace 详情、重跑回归、Diff 与 Span 时间线 */}
        <section className="space-y-4 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 lg:col-span-8">
          <TraceReplayFormCard
            replayOpen={ctrl.replayOpen}
            replayTarget={ctrl.replayTarget}
            replayModelKey={ctrl.replayModelKey}
            setReplayModelKey={ctrl.setReplayModelKey}
            replayPermission={ctrl.replayPermission}
            setReplayPermission={ctrl.setReplayPermission}
            replayPrompt={ctrl.replayPrompt}
            setReplayPrompt={ctrl.setReplayPrompt}
            replayError={ctrl.replayError}
            replaying={ctrl.replaying}
            replayResult={ctrl.replayResult}
            hasActiveTrace={Boolean(activeTrace)}
            models={ctrl.models}
            activeWorkspaceCwd={cwd}
            onClose={() => {
              ctrl.setReplayOpen(false);
              ctrl.setReplayTarget(null);
            }}
            onSubmit={(e) => void ctrl.handleRunReplay(e)}
            ot={ot}
            t={t}
          />
          {!activeTrace ? (
            !ctrl.replayOpen &&
            !ctrl.replayResult && (
              <div className="flex h-full min-h-[320px] flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] text-center text-[13px] text-[var(--text-muted)]">
                <Activity className="mb-2.5 h-8 w-8 opacity-50" />
                <p>{ot("obs.traces.selectHint")}</p>
              </div>
            )
          ) : (
            <>
              {/* 顶部摘要与操作按钮 */}
              <div className="space-y-3 border-b border-[var(--border-subtle)] pb-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-full border px-2 py-0.5 font-mono text-[10.5px] font-semibold ${statusTone(activeTrace.status)}`}
                      >
                        {ot(`obs.status.${activeTrace.status}`)}
                      </span>
                      <h3 className="min-w-0 truncate text-[15px] font-semibold text-[var(--text-primary)]">
                        {activeTrace.objective}
                      </h3>
                    </div>
                    <div className="tabular-nums mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-[11px] text-[var(--text-muted)]">
                      <button
                        type="button"
                        onClick={() => void ctrl.handleCopyTraceId(activeTrace.traceId)}
                        className="inline-flex items-center gap-1 rounded bg-[var(--bg-canvas)] px-1.5 py-0.5 hover:text-[var(--text-primary)]"
                      >
                        <span>trace:{activeTrace.traceId.slice(0, 14)}</span>
                        {ctrl.copiedTraceId ? (
                          <Check className="h-3 w-3 text-[var(--status-ok)]" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </button>
                      {(activeTrace.provider || activeTrace.model) && (
                        <span>
                          {[activeTrace.provider, activeTrace.model].filter(Boolean).join(" / ")}
                        </span>
                      )}
                      <span>{formatShortTime(activeTrace.startedAt)}</span>
                      <span>· {formatDuration(activeTrace.durationMs)}</span>
                      <span>· {formatTokens(activeTrace.usage.totalTokens)} tok</span>
                      <span>· {formatCost(activeTrace.costUsd)}</span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="obs-replay-open-btn"
                      onClick={() => ctrl.openReplayFor(activeTrace)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                    >
                      <Play className="h-3.5 w-3.5" />
                      <span>{ot("obs.replay.openBtn")}</span>
                    </button>
                    <button
                      type="button"
                      data-testid="obs-save-case-open-btn"
                      onClick={() => ctrl.openSaveCaseFor(activeTrace)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    >
                      <BookmarkPlus className="h-3.5 w-3.5" />
                      <span>{ot("obs.cases.saveBtn")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenOtlpForTrace(traceKeyOf(activeTrace), activeTrace.projectCwd)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    >
                      <Radio className="h-3.5 w-3.5" />
                      <span>{ot("obs.otlp.inspectBtn")}</span>
                    </button>
                    {activeTrace.sessionId && ctrl.sessionById.has(activeTrace.sessionId) && (
                      <button
                        type="button"
                        onClick={() => ctrl.handleOpenSession(activeTrace.sessionId!)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        <span>{ot("obs.traces.openSession")}</span>
                      </button>
                    )}
                  </div>
                </div>

                {activeTrace.failureSummary && (
                  <div className="flex items-start gap-2 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 break-all font-mono">{activeTrace.failureSummary}</span>
                  </div>
                )}

                {/* 快速选择对比目标 Trace */}
                {ctrl.traces.length > 1 && (
                  <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                    <GitCompare className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <span className="text-[var(--text-muted)]">{ot("obs.diff.selectLabel")}</span>
                    <EquaxisSelect
                      size="sm"
                      mono
                      ariaLabel={ot("obs.diff.selectLabel")}
                      value={ctrl.compareTraceId ?? ""}
                      onChange={(next) => ctrl.setCompareTraceId(next || null)}
                      className="max-w-xs"
                      options={[
                        { value: "", label: ot("obs.diff.noneOption") },
                        ...ctrl.traces
                          .filter((item) => traceKeyOf(item) !== traceKeyOf(activeTrace))
                          .map((item) => ({
                            value: traceKeyOf(item),
                            label: `[${ot(`obs.status.${item.status}`)}] ${item.objective.slice(0, 36)} (${item.model || item.traceId.slice(0, 8)})`
                          }))
                      ]}
                    />
                    {ctrl.compareTraceId && (
                      <button
                        type="button"
                        onClick={() => ctrl.setCompareTraceId(null)}
                        className="rounded px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        {t("common.clear")}
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* 转为回归用例表单 */}
              {ctrl.saveCaseOpen && (
                <TraceSaveCaseForm
                  saveCaseTarget={ctrl.saveCaseTarget}
                  caseName={ctrl.caseName}
                  setCaseName={ctrl.setCaseName}
                  caseNotes={ctrl.caseNotes}
                  setCaseNotes={ctrl.setCaseNotes}
                  casePrompt={ctrl.casePrompt}
                  setCasePrompt={ctrl.setCasePrompt}
                  caseError={ctrl.caseError}
                  savingCase={ctrl.savingCase}
                  onClose={() => {
                    ctrl.setSaveCaseOpen(false);
                    ctrl.setSaveCaseTarget(null);
                  }}
                  onSubmit={(e) => void ctrl.handleSaveCase(e)}
                  t={t}
                  ot={ot}
                />
              )}

              <TraceAnalysisSection
                activeDiff={ctrl.activeDiff}
                analysis={ctrl.analysis}
                analysisLoading={ctrl.analysisLoading}
                analysisError={ctrl.analysisError}
                deepAiLoading={ctrl.deepAiLoading}
                deepAiError={ctrl.deepAiError}
                onRunDeepAiAnalysis={() => void ctrl.handleRunDeepAiAnalysis()}
                onExpandFindingSteps={ctrl.handleExpandFindingSteps}
                onCreateProposalFromFinding={(finding) => void ctrl.handleCreateProposalFromFinding(finding)}
                proposingFindingId={ctrl.proposingFindingId}
                proposedFindingIds={ctrl.proposedFindingIds}
                proposeError={ctrl.proposeError}
                ot={ot}
                t={t}
              />

              <TracePayloadAndTranscriptSection
                activeTrace={activeTrace}
                transcript={ctrl.transcript}
                transcriptLoading={ctrl.transcriptLoading}
                showFullTurns={ctrl.showFullTurns}
                setShowFullTurns={ctrl.setShowFullTurns}
                payloads={ctrl.payloads}
                payloadsLoading={ctrl.payloadsLoading}
                payloadsOpen={ctrl.payloadsOpen}
                setPayloadsOpen={ctrl.setPayloadsOpen}
                payloadSummary={ctrl.payloadSummary}
                expandedExchangeIds={ctrl.expandedExchangeIds}
                setExpandedExchangeIds={ctrl.setExpandedExchangeIds}
                showFullContextByExchange={ctrl.showFullContextByExchange}
                setShowFullContextByExchange={ctrl.setShowFullContextByExchange}
                onOpenPrivacyTab={ctrl.handleOpenPrivacyTab}
                ot={ot}
                t={t}
              />

              <TraceStepTimelineSection
                activeTrace={activeTrace}
                visibleSteps={ctrl.visibleSteps}
                showAllSteps={ctrl.showAllSteps}
                setShowAllSteps={ctrl.setShowAllSteps}
                maxStepDurationMs={ctrl.maxStepDurationMs}
                expandedStepIds={ctrl.expandedStepIds}
                setExpandedStepIds={ctrl.setExpandedStepIds}
                showFullContextByStep={ctrl.showFullContextByStep}
                setShowFullContextByStep={ctrl.setShowFullContextByStep}
                exchangeByStepId={ctrl.exchangeByStepId}
                turnOutputByStepId={ctrl.turnOutputByStepId}
                transcript={ctrl.transcript}
                ot={ot}
              />
            </>
          )}
        </section>
      </div>

      <TraceSavedCasesAndBenchSection
        regressions={ctrl.regressions}
        expandedSnapshots={ctrl.expandedSnapshots}
        snapshotDataByCaseId={ctrl.snapshotDataByCaseId}
        snapshotLoadingByCaseId={ctrl.snapshotLoadingByCaseId}
        snapshotErrorByCaseId={ctrl.snapshotErrorByCaseId}
        onToggleCaseSnapshot={(item) => void ctrl.handleToggleCaseSnapshot(item)}
        onDeleteCase={(id, projectCwd) => void ctrl.handleDeleteCase(id, projectCwd)}
        onReplaySavedCase={ctrl.handleReplaySavedCase}
        benchSnapshot={ctrl.benchSnapshot}
        benchLoading={ctrl.benchLoading}
        benchError={ctrl.benchError}
        onLoadBench={(runLive) => void ctrl.loadBench(runLive)}
        ot={ot}
        t={t}
      />
    </div>
  );
};
