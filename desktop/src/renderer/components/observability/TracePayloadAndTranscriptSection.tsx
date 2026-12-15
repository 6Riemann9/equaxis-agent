import React from "react";
import { ChevronDown, ChevronRight, Cpu, FileText, Loader2, Lock, MessageSquare, ShieldAlert, ShieldCheck, Wrench, XCircle } from "lucide-react";
import type { TraceLlmPayloadsResult, TraceRunSummary, TraceTranscriptResult } from "@shared/protocol";
import {
  formatDuration,
  formatShortTime,
  formatSamplingParams,
  LlmPayloadMessageRow,
  LlmExchangeOutputView,
  type ObsTranslator,
  type AppTranslator,
  type PayloadSummaryData
} from "./trace-regression-helpers";

export interface TracePayloadAndTranscriptSectionProps {
  activeTrace: TraceRunSummary;
  transcript: TraceTranscriptResult | null;
  transcriptLoading: boolean;
  showFullTurns: boolean;
  setShowFullTurns: React.Dispatch<React.SetStateAction<boolean>>;
  payloads: TraceLlmPayloadsResult | null;
  payloadsLoading: boolean;
  payloadsOpen: boolean;
  setPayloadsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  payloadSummary: PayloadSummaryData;
  expandedExchangeIds: Record<string, boolean>;
  setExpandedExchangeIds: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  showFullContextByExchange: Record<string, boolean>;
  setShowFullContextByExchange: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  onOpenPrivacyTab: (projectCwd?: string) => void;
  ot: ObsTranslator;
  t: AppTranslator;
}

export const TracePayloadAndTranscriptSection: React.FC<TracePayloadAndTranscriptSectionProps> = ({
  activeTrace,
  transcript,
  transcriptLoading,
  showFullTurns,
  setShowFullTurns,
  payloads,
  payloadsLoading,
  payloadsOpen,
  setPayloadsOpen,
  payloadSummary,
  expandedExchangeIds,
  setExpandedExchangeIds,
  showFullContextByExchange,
  setShowFullContextByExchange,
  onOpenPrivacyTab,
  ot,
  t
}) => (
  <>
              {/* 对话输入与输出（按需关联本地会话原文，不污染 metadata-only 遥测） */}
              <div
                data-testid="obs-trace-transcript"
                className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <MessageSquare className="h-4 w-4 text-[var(--accent-primary)]" />
                    <h4 className="text-[13px] font-semibold text-[var(--text-primary)]">
                      {ot("obs.io.title")}
                    </h4>
                    {transcript?.found && (
                      <>
                        <span className="inline-flex items-center gap-1 rounded-full border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--status-ok)]">
                          <Lock className="h-2.5 w-2.5" />
                          <span>{ot("obs.io.localOnlyBadge")}</span>
                        </span>
                        <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px] text-[var(--accent-primary)]">
                          {transcript.source === "memory-transcript"
                            ? ot("obs.io.sourceMemory")
                            : ot("obs.io.sourceSession")}
                        </span>
                        {transcript.matchMode === "pointer" && (
                          <span
                            data-testid="obs-io-pointer-badge"
                            className="rounded-full border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--accent-primary)]"
                          >
                            {ot("obs.io.pointerBadge")}
                          </span>
                        )}
                      </>
                    )}
                  </div>
                  {transcript?.found && transcript.messages.length > 0 && (
                    <button
                      type="button"
                      data-testid="obs-io-toggle-turns"
                      onClick={() => setShowFullTurns((prev) => !prev)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    >
                      {showFullTurns ? (
                        <>
                          <ChevronDown className="h-3 w-3" />
                          <span>{ot("obs.io.hideTurns")}</span>
                        </>
                      ) : (
                        <>
                          <ChevronRight className="h-3 w-3" />
                          <span>{ot("obs.io.showTurns", { count: transcript.messages.length })}</span>
                        </>
                      )}
                    </button>
                  )}
                </div>

                {transcriptLoading ? (
                  <div className="flex items-center gap-2 py-3 text-[12px] text-[var(--text-muted)]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>{t("common.loading")}</span>
                  </div>
                ) : transcript?.disabledByPolicy ? (
                  <div
                    data-testid="obs-io-disabled-banner"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3.5 py-3"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      <Lock className="mt-0.5 h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                      <div className="space-y-0.5">
                        <div className="text-[12.5px] font-medium text-[var(--text-primary)]">
                          {ot("obs.io.disabledTitle")}
                        </div>
                        <p className="text-[11.5px] text-[var(--text-muted)]">
                          {ot("obs.io.disabledDesc")}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      data-testid="obs-io-open-privacy-btn"
                      onClick={() => onOpenPrivacyTab(activeTrace.projectCwd)}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                    >
                      <ShieldCheck className="h-3.5 w-3.5" />
                      <span>{ot("obs.io.openPrivacyBtn")}</span>
                    </button>
                  </div>
                ) : !transcript?.found ? (
                  <div className="space-y-1.5 text-[11.5px] text-[var(--text-muted)]">
                    <p>{ot("obs.io.notFound")}</p>
                    {activeTrace.objective && (
                      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[12px] text-[var(--text-primary)]">
                        <span className="mr-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                          {ot("obs.io.userInput")}:
                        </span>
                        <span className="whitespace-pre-wrap break-words">{activeTrace.objective}</span>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                      <div className="flex flex-col rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                        <div className="mb-1.5 flex items-center justify-between text-[10.5px] font-medium text-[var(--text-muted)]">
                          <span>{ot("obs.io.userInput")}</span>
                          {transcript.userPrompt && (
                            <span className="tabular-nums font-mono text-[10px]">
                              {transcript.userPrompt.length} chars
                            </span>
                          )}
                        </div>
                        <div className="max-h-44 overflow-y-auto whitespace-pre-wrap break-words text-[12px] leading-relaxed text-[var(--text-primary)]">
                          {transcript.userPrompt || activeTrace.objective}
                        </div>
                      </div>

                      <div className="flex flex-col rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                        <div className="mb-1.5 flex items-center justify-between text-[10.5px] font-medium text-[var(--text-muted)]">
                          <span>{ot("obs.io.modelOutput")}</span>
                          {transcript.finalReply && (
                            <span className="tabular-nums font-mono text-[10px]">
                              {transcript.finalReply.length} chars
                            </span>
                          )}
                        </div>
                        <div className="max-h-44 overflow-y-auto whitespace-pre-wrap break-words text-[12px] leading-relaxed text-[var(--text-primary)]">
                          {transcript.finalReply || (
                            <span className="text-[var(--text-muted)]">{ot("obs.io.noReply")}</span>
                          )}
                        </div>
                      </div>
                    </div>

                    {showFullTurns && (
                      <div className="max-h-[420px] space-y-2 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 p-3">
                        {transcript.messages.map((msg) => (
                          <div
                            key={msg.id}
                            className={`rounded-lg border p-2.5 text-[11.5px] ${
                              msg.role === "user"
                                ? "border-[var(--accent-primary)]/35 bg-[var(--accent-soft)]/30"
                                : msg.role === "toolResult"
                                  ? msg.isError
                                    ? "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)]/50"
                                    : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]/80"
                                  : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
                            }`}
                          >
                            <div className="mb-1 flex flex-wrap items-center justify-between gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                              <span className="font-semibold text-[var(--text-primary)]">
                                {msg.role === "user"
                                  ? ot("obs.io.roleUser")
                                  : msg.role === "assistant"
                                    ? `${ot("obs.io.roleAssistant")}${msg.model ? ` · ${msg.model}` : ""}`
                                    : `${ot("obs.io.roleTool")}${msg.toolName ? ` · ${msg.toolName}` : ""}`}
                              </span>
                              {msg.timestamp && <span>{formatShortTime(msg.timestamp)}</span>}
                            </div>

                            {msg.thinking && (
                              <details className="mb-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-2 py-1">
                                <summary className="cursor-pointer font-mono text-[10.5px] text-[var(--text-muted)]">
                                  {ot("obs.io.thinkingLabel")} ({msg.thinking.length} chars)
                                </summary>
                                <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[10.5px] text-[var(--text-secondary)]">
                                  {msg.thinking}
                                </pre>
                              </details>
                            )}

                            {msg.text && (
                              <div className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words leading-relaxed text-[var(--text-primary)]">
                                {msg.text}
                              </div>
                            )}

                            {msg.toolCalls && msg.toolCalls.length > 0 && (
                              <div className="mt-1.5 space-y-1.5">
                                {msg.toolCalls.map((tc) => (
                                  <div
                                    key={tc.id}
                                    className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono text-[10.5px]"
                                  >
                                    <div className="font-semibold text-[var(--accent-primary)]">
                                      {tc.name} <span className="text-[var(--text-muted)]">({tc.id.slice(0, 12)})</span>
                                    </div>
                                    {tc.argumentsText && (
                                      <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-[var(--bg-canvas)] p-1.5 text-[10px] text-[var(--text-secondary)]">
                                        {tc.argumentsText}
                                      </pre>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* 每次模型调用报文 (LLM I/O)：按需只读本机 telemetry/payloads/<traceId>.jsonl */}
              <div
                data-testid="obs-trace-llm-payloads"
                className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3.5"
              >
                {payloadsLoading ? (
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Cpu className="h-4 w-4 text-[var(--accent-primary)]" />
                      <h4 className="text-[13px] font-semibold text-[var(--text-primary)]">
                        {ot("obs.payload.title")}
                      </h4>
                    </div>
                    <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>{t("common.loading")}</span>
                    </div>
                  </div>
                ) : payloads?.disabledByPolicy ? (
                  <div className="space-y-2.5">
                    <div className="flex items-center gap-2">
                      <Cpu className="h-4 w-4 text-[var(--accent-primary)]" />
                      <h4 className="text-[13px] font-semibold text-[var(--text-primary)]">
                        {ot("obs.payload.title")}
                      </h4>
                    </div>
                    <div
                      data-testid="obs-llm-payloads-disabled-banner"
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3.5 py-3"
                    >
                      <div className="flex min-w-0 flex-1 items-start gap-2.5">
                        <Lock className="mt-0.5 h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                        <div className="space-y-0.5">
                          <div className="text-[12.5px] font-medium text-[var(--text-primary)]">
                            {ot("obs.payload.disabledTitle")}
                          </div>
                          <p className="text-[11.5px] text-[var(--text-muted)]">
                            {ot("obs.payload.disabledDesc")}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        data-testid="obs-llm-payloads-open-privacy-btn"
                        onClick={() => onOpenPrivacyTab(activeTrace.projectCwd)}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                      >
                        <ShieldCheck className="h-3.5 w-3.5" />
                        <span>{ot("obs.io.openPrivacyBtn")}</span>
                      </button>
                    </div>
                  </div>
                ) : !payloads?.found || payloadSummary.exchanges.length === 0 ? (
                  <div
                    data-testid="obs-llm-payloads-legacy-hint"
                    className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2">
                      <Cpu className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      <span className="leading-relaxed">{ot("obs.payload.legacyHint")}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => onOpenPrivacyTab(activeTrace.projectCwd)}
                      className="shrink-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    >
                      {ot("obs.payload.privacyLinkBtn")}
                    </button>
                  </div>
                ) : (
                  <>
                    {/* 顶栏：调用次数、采集模式、脱敏统计与折叠按钮 */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Cpu className="h-4 w-4 text-[var(--accent-primary)]" />
                        <h4 className="text-[13px] font-semibold text-[var(--text-primary)]">
                          {ot("obs.payload.title")}
                        </h4>
                        <span className="tabular-nums rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--accent-primary)]">
                          {ot("obs.payload.callsCount", { count: payloadSummary.exchanges.length })}
                        </span>
                        {payloadSummary.effectiveMode === "raw" ? (
                          <span className="inline-flex items-center gap-1 rounded-full border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--status-warn)]">
                            <ShieldAlert className="h-2.5 w-2.5" />
                            <span>{ot("obs.payload.modeRaw")}</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--status-ok)]">
                            <ShieldCheck className="h-2.5 w-2.5" />
                            <span>{ot("obs.payload.modeRedacted")}</span>
                          </span>
                        )}
                        <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] text-[var(--text-muted)]">
                          <Lock className="h-2.5 w-2.5" />
                          <span>{ot("obs.io.localOnlyBadge")}</span>
                        </span>
                        {payloadSummary.totalRedacted > 0 && (
                          <span className="tabular-nums rounded-full bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                            {ot("obs.payload.redactedTotal", { count: payloadSummary.totalRedacted })}
                          </span>
                        )}
                      </div>

                      <button
                        type="button"
                        data-testid="obs-llm-payloads-toggle"
                        onClick={() => setPayloadsOpen((prev) => !prev)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                      >
                        {payloadsOpen ? (
                          <>
                            <ChevronDown className="h-3 w-3" />
                            <span>{ot("obs.payload.collapseBtn")}</span>
                          </>
                        ) : (
                          <>
                            <ChevronRight className="h-3 w-3" />
                            <span>{ot("obs.payload.expandBtn")}</span>
                          </>
                        )}
                      </button>
                    </div>

                    {payloadsOpen && (
                      <div className="space-y-3">
                        {/* 去重后的 System Prompt 折叠查看区 */}
                        {payloadSummary.systemPromptEntries.length > 0 && (
                          <div className="space-y-1.5">
                            {payloadSummary.systemPromptEntries.map(({ ref, usageCount }) => (
                              <details
                                key={ref.sha256}
                                data-testid={`obs-llm-system-prompt-${ref.sha256.slice(0, 8)}`}
                                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2"
                              >
                                <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2 text-[11.5px]">
                                  <span className="inline-flex flex-wrap items-center gap-1.5 font-medium text-[var(--text-primary)]">
                                    <FileText className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                                    <span>{ot("obs.payload.systemPromptLabel")}</span>
                                    <span className="rounded bg-[var(--bg-canvas)] px-1.5 py-0.25 font-mono text-[10px] text-[var(--text-secondary)]">
                                      SHA {ref.sha256.slice(0, 8)}
                                    </span>
                                  </span>
                                  <span className="tabular-nums flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                                    <span>{ot("obs.io.charsCount", { count: ref.chars })}</span>
                                    {usageCount > 0 && (
                                      <span>{ot("obs.payload.systemPromptSharedBy", { count: usageCount })}</span>
                                    )}
                                    {ref.redactedCount > 0 && (
                                      <span className="rounded bg-[var(--status-ok-soft)] px-1.5 py-0.25 text-[var(--status-ok)]">
                                        {ot("obs.cases.redactedCount", { count: ref.redactedCount })}
                                      </span>
                                    )}
                                  </span>
                                </summary>
                                <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 font-mono text-[10.5px] leading-relaxed text-[var(--text-secondary)]">
                                  {ref.text}
                                </pre>
                              </details>
                            ))}
                          </div>
                        )}

                        {/* 逐轮模型调用卡片（默认展开最新一轮，其余可点击展开） */}
                        <div className="space-y-2.5">
                          {payloadSummary.exchanges.map((exchange, idx) => {
                            const isDefaultOpen = idx === payloadSummary.exchanges.length - 1;
                            const isOpen = Object.prototype.hasOwnProperty.call(
                              expandedExchangeIds,
                              exchange.recordId
                            )
                              ? Boolean(expandedExchangeIds[exchange.recordId])
                              : isDefaultOpen;
                            const totalMsgs = exchange.inputMessages.length;
                            const startIdx = Math.max(
                              0,
                              Math.min(totalMsgs, exchange.newMessageStartIndex ?? 0)
                            );
                            const hasHistoryPrefix = startIdx > 0;
                            const newMsgCount = Math.max(0, totalMsgs - startIdx);
                            const showFullCtx = Boolean(showFullContextByExchange[exchange.recordId]);
                            const visibleInputMsgs =
                              !hasHistoryPrefix || showFullCtx
                                ? exchange.inputMessages
                                : exchange.inputMessages.slice(startIdx);
                            const samplingParams = formatSamplingParams(exchange.params);
                            const modelLabel = [exchange.provider, exchange.model]
                              .filter(Boolean)
                              .join(" / ");

                            return (
                              <div
                                key={`${exchange.recordId}-${idx}`}
                                data-testid={`obs-llm-exchange-${idx}`}
                                className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                              >
                                <button
                                  type="button"
                                  data-testid={`obs-llm-exchange-toggle-${idx}`}
                                  aria-expanded={isOpen}
                                  onClick={() =>
                                    setExpandedExchangeIds((prev) => ({
                                      ...prev,
                                      [exchange.recordId]: !isOpen
                                    }))
                                  }
                                  className="flex w-full flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)]/60"
                                >
                                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                                    {isOpen ? (
                                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                                    ) : (
                                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                                    )}
                                    <span className="rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--accent-primary)]">
                                      #{idx + 1}
                                    </span>
                                    {modelLabel && (
                                      <span className="truncate font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
                                        {modelLabel}
                                      </span>
                                    )}
                                    {exchange.durationMs !== undefined && (
                                      <span className="tabular-nums font-mono text-[10.5px] text-[var(--text-secondary)]">
                                        {formatDuration(exchange.durationMs)}
                                      </span>
                                    )}
                                    {exchange.httpStatus !== undefined && (
                                      <span
                                        className={`tabular-nums rounded px-1.5 py-0.25 font-mono text-[10px] ${
                                          exchange.httpStatus >= 400
                                            ? "bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                                            : "bg-[var(--bg-canvas)] text-[var(--text-muted)]"
                                        }`}
                                      >
                                        HTTP {exchange.httpStatus}
                                      </span>
                                    )}
                                    {exchange.stopReason && (
                                      <span className="rounded bg-[var(--bg-canvas)] px-1.5 py-0.25 font-mono text-[10px] text-[var(--text-secondary)]">
                                        {exchange.stopReason}
                                      </span>
                                    )}
                                    {exchange.toolCount > 0 && (
                                      <span className="tabular-nums inline-flex items-center gap-1 rounded bg-[var(--bg-canvas)] px-1.5 py-0.25 font-mono text-[10px] text-[var(--text-muted)]">
                                        <Wrench className="h-2.5 w-2.5" />
                                        <span>{ot("obs.payload.toolsCount", { count: exchange.toolCount })}</span>
                                      </span>
                                    )}
                                    {samplingParams.slice(0, 2).map((p) => (
                                      <span
                                        key={p.key}
                                        className="hidden rounded bg-[var(--bg-canvas)] px-1.5 py-0.25 font-mono text-[10px] text-[var(--text-muted)] sm:inline"
                                      >
                                        {p.key}={p.value}
                                      </span>
                                    ))}
                                  </div>

                                  <div className="tabular-nums flex shrink-0 items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                                    {exchange.redactedCount > 0 && (
                                      <span className="rounded bg-[var(--status-ok-soft)] px-1.5 py-0.25 text-[10px] text-[var(--status-ok)]">
                                        {ot("obs.cases.redactedCount", { count: exchange.redactedCount })}
                                      </span>
                                    )}
                                    {exchange.output?.error && (
                                      <XCircle className="h-3.5 w-3.5 text-[var(--status-danger)]" />
                                    )}
                                    <span>{formatShortTime(exchange.timestamp).slice(6)}</span>
                                  </div>
                                </button>

                                {isOpen && (
                                  <div className="space-y-3 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)]/45 p-3">
                                    {/* 工具清单（可展开）与采样参数完整摘要 */}
                                    {(exchange.toolNames.length > 0 ||
                                      samplingParams.length > 0 ||
                                      exchange.systemPromptSha) && (
                                      <div className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[11px]">
                                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10.5px] text-[var(--text-muted)]">
                                          {exchange.systemPromptSha && (
                                            <span>
                                              {ot("obs.payload.systemPromptRef", {
                                                sha: exchange.systemPromptSha.slice(0, 8)
                                              })}{" "}
                                              ({ot("obs.io.charsCount", { count: exchange.systemPromptChars })})
                                            </span>
                                          )}
                                          {samplingParams.length > 0 && (
                                            <span className="flex flex-wrap items-center gap-1.5">
                                              <span className="font-sans font-medium text-[var(--text-secondary)]">
                                                {ot("obs.payload.paramsLabel")}:
                                              </span>
                                              {samplingParams.map((p) => (
                                                <span
                                                  key={p.key}
                                                  className="rounded bg-[var(--bg-canvas)] px-1.5 py-0.25 text-[10px] text-[var(--text-secondary)]"
                                                >
                                                  {p.key}={p.value}
                                                </span>
                                              ))}
                                            </span>
                                          )}
                                        </div>

                                        {exchange.toolNames.length > 0 && (
                                          <details>
                                            <summary className="cursor-pointer font-mono text-[10.5px] text-[var(--text-secondary)]">
                                              {ot("obs.payload.toolsListTitle", {
                                                count: exchange.toolNames.length
                                              })}
                                            </summary>
                                            <div className="mt-1.5 flex flex-wrap gap-1">
                                              {exchange.toolNames.map((toolName) => (
                                                <span
                                                  key={toolName}
                                                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.25 font-mono text-[10px] text-[var(--text-primary)]"
                                                >
                                                  {toolName}
                                                </span>
                                              ))}
                                            </div>
                                          </details>
                                        )}
                                      </div>
                                    )}

                                    {/* 左/上：发给模型的输入  |  右/下：模型本次输出 */}
                                    <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
                                      {/* 发给模型的输入 (LLM Request Input) */}
                                      <div className="flex flex-col space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                          <div>
                                            <div className="text-[11px] font-semibold text-[var(--text-primary)]">
                                              {ot("obs.payload.requestInput")}
                                            </div>
                                            <div className="tabular-nums font-mono text-[10px] text-[var(--text-muted)]">
                                              {ot("obs.payload.contextSummary", {
                                                count: exchange.messageCount || totalMsgs,
                                                chars: exchange.totalChars
                                              })}
                                            </div>
                                          </div>

                                          {hasHistoryPrefix && (
                                            <div
                                              data-testid={`obs-llm-exchange-ctx-toggle-${idx}`}
                                              className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[10.5px]"
                                            >
                                              <button
                                                type="button"
                                                onClick={() =>
                                                  setShowFullContextByExchange((prev) => ({
                                                    ...prev,
                                                    [exchange.recordId]: false
                                                  }))
                                                }
                                                className={`rounded-md px-2 py-0.5 transition-colors ${
                                                  !showFullCtx
                                                    ? "bg-[var(--bg-active)] font-medium text-[var(--accent-primary)]"
                                                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                                                }`}
                                              >
                                                {ot("obs.payload.onlyNewToggle", { count: newMsgCount })}
                                              </button>
                                              <button
                                                type="button"
                                                onClick={() =>
                                                  setShowFullContextByExchange((prev) => ({
                                                    ...prev,
                                                    [exchange.recordId]: true
                                                  }))
                                                }
                                                className={`rounded-md px-2 py-0.5 transition-colors ${
                                                  showFullCtx
                                                    ? "bg-[var(--bg-active)] font-medium text-[var(--accent-primary)]"
                                                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                                                }`}
                                              >
                                                {ot("obs.payload.fullContextToggle", { count: totalMsgs })}
                                              </button>
                                            </div>
                                          )}
                                        </div>

                                        {!showFullCtx && hasHistoryPrefix && newMsgCount === 0 ? (
                                          <div className="rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-2.5 text-[11px] text-[var(--text-muted)]">
                                            {ot("obs.payload.noNewMessagesHint", { count: totalMsgs })}
                                          </div>
                                        ) : (
                                          <div className="max-h-[420px] space-y-2 overflow-y-auto pr-0.5">
                                            {visibleInputMsgs.map((msg) => (
                                              <LlmPayloadMessageRow
                                                key={`${exchange.recordId}-in-${msg.index}`}
                                                msg={msg}
                                                isNewBadge={
                                                  showFullCtx && hasHistoryPrefix && msg.index >= startIdx
                                                }
                                                ot={ot}
                                              />
                                            ))}
                                          </div>
                                        )}
                                      </div>

                                      {/* 模型本次输出 (LLM Response Output) */}
                                      <div className="flex flex-col space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                                        <div className="text-[11px] font-semibold text-[var(--text-primary)]">
                                          {ot("obs.payload.responseOutput")}
                                        </div>
                                        <div className="max-h-[420px] overflow-y-auto pr-0.5">
                                          <LlmExchangeOutputView output={exchange.output} ot={ot} />
                                        </div>
                                      </div>
                                    </div>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
  </>
);
