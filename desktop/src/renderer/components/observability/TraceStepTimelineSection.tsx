import React from "react";
import { CheckCircle2, ChevronDown, ChevronRight, Clock, Cpu, ShieldAlert, XCircle } from "lucide-react";
import type { TraceRunSummary, TraceStepItem, TraceTranscriptResult } from "@shared/protocol";
import {
  formatDuration,
  formatShortTime,
  isUserInputStep,
  isModelTurnStep,
  LlmPayloadMessageRow,
  LlmExchangeOutputView,
  type ObsTranslator,
  type ExchangeByStepMap,
  type TurnOutputByStepMap
} from "./trace-regression-helpers";

export interface TraceStepTimelineSectionProps {
  activeTrace: TraceRunSummary;
  visibleSteps: TraceStepItem[];
  showAllSteps: boolean;
  setShowAllSteps: React.Dispatch<React.SetStateAction<boolean>>;
  maxStepDurationMs: number;
  expandedStepIds: Record<string, boolean>;
  setExpandedStepIds: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  showFullContextByStep: Record<string, boolean>;
  setShowFullContextByStep: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  exchangeByStepId: ExchangeByStepMap;
  turnOutputByStepId: TurnOutputByStepMap;
  transcript: TraceTranscriptResult | null;
  ot: ObsTranslator;
}

export const TraceStepTimelineSection: React.FC<TraceStepTimelineSectionProps> = ({
  activeTrace,
  visibleSteps,
  showAllSteps,
  setShowAllSteps,
  maxStepDurationMs,
  expandedStepIds,
  setExpandedStepIds,
  showFullContextByStep,
  setShowFullContextByStep,
  exchangeByStepId,
  turnOutputByStepId,
  transcript,
  ot
}) => (
  <>
              {/* 逐步 Span 时间线 */}
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Clock className="h-4 w-4 text-[var(--accent-primary)]" />
                    <h4 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                      {ot("obs.timeline.title")}
                    </h4>
                    <span className="tabular-nums font-mono text-[11px] text-[var(--text-muted)]">
                      ({visibleSteps.length}/{activeTrace.steps.length})
                    </span>
                  </div>
                  <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setShowAllSteps(false)}
                      className={`rounded-md px-2 py-0.5 ${
                        !showAllSteps
                          ? "bg-[var(--bg-active)] font-medium text-[var(--accent-primary)]"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {ot("obs.timeline.keySteps")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowAllSteps(true)}
                      className={`rounded-md px-2 py-0.5 ${
                        showAllSteps
                          ? "bg-[var(--bg-active)] font-medium text-[var(--accent-primary)]"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {ot("obs.timeline.allEvents")}
                    </button>
                  </div>
                </div>

                <div className="max-h-[380px] divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/55">
                  {visibleSteps.map((step) => {
                    const expanded = Boolean(expandedStepIds[step.id]);
                    const barPct =
                      maxStepDurationMs > 0 && typeof step.durationMs === "number"
                        ? Math.max(4, Math.min(100, Math.round((step.durationMs / maxStepDurationMs) * 100)))
                        : 0;
                    const indentPx = Math.min(4, step.depth) * 16;
                    const matchedExchangeEntry = isModelTurnStep(step)
                      ? exchangeByStepId.get(step.id)
                      : undefined;
                    const matchedTurnOutput = isModelTurnStep(step)
                      ? turnOutputByStepId.get(step.id)
                      : undefined;
                    const inlineUserPrompt =
                      isUserInputStep(step) && !transcript?.disabledByPolicy
                        ? transcript?.found && transcript.userPrompt
                          ? transcript.userPrompt
                          : activeTrace.objective || undefined
                        : undefined;
                    const hasInlineIo = Boolean(
                      inlineUserPrompt ||
                        matchedExchangeEntry ||
                        (matchedTurnOutput && (matchedTurnOutput.thinking || matchedTurnOutput.text)) ||
                        (step.toolCallId && transcript?.toolIoByCallId?.[step.toolCallId])
                    );

                    return (
                      <div key={step.id} className="px-3 py-2 text-[12px]">
                        <div
                          role="button"
                          tabIndex={0}
                          onClick={() =>
                            setExpandedStepIds((prev) => ({ ...prev, [step.id]: !prev[step.id] }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setExpandedStepIds((prev) => ({ ...prev, [step.id]: !prev[step.id] }));
                            }
                          }}
                          style={{ paddingLeft: `${indentPx}px` }}
                          className="flex cursor-pointer flex-wrap items-center justify-between gap-2"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            {expanded ? (
                              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                            )}
                            {step.isError ? (
                              <XCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-danger)]" />
                            ) : step.isBlocked ? (
                              <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-[var(--status-warn)]" />
                            ) : (
                              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]" />
                            )}
                            <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                              {step.kind}
                            </span>
                            <span className="truncate font-mono text-[12px] font-medium text-[var(--text-primary)]">
                              {step.toolName ? `${step.toolName} · ${step.event}` : step.event}
                            </span>
                            {hasInlineIo && (
                              <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.25 text-[10px] text-[var(--accent-primary)]">
                                {ot("obs.timeline.inlineIoTag")}
                              </span>
                            )}
                            {step.httpStatus !== undefined && (
                              <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                                HTTP {step.httpStatus}
                              </span>
                            )}
                            {step.risk && (
                              <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                                {step.risk}
                              </span>
                            )}
                          </div>

                          <div className="tabular-nums flex shrink-0 items-center gap-2 font-mono text-[11px] text-[var(--text-secondary)]">
                            {barPct > 0 && (
                              <span className="hidden h-1.5 w-16 overflow-hidden rounded-full bg-[var(--bg-elevated)] sm:inline-block">
                                <span
                                  className={`block h-full rounded-full ${
                                    step.isError
                                      ? "bg-[var(--status-danger)]"
                                      : step.durationMs !== null && step.durationMs >= 1000
                                        ? "bg-[var(--status-warn)]"
                                        : "bg-[var(--accent-primary)]"
                                  }`}
                                  style={{ width: `${barPct}%` }}
                                />
                              </span>
                            )}
                            <span>{formatDuration(step.durationMs)}</span>
                            <span className="text-[10px] text-[var(--text-muted)]">
                              {formatShortTime(step.timestamp).slice(6)}
                            </span>
                          </div>
                        </div>

                        {step.reason && (
                          <div
                            style={{ paddingLeft: `${indentPx + 22}px` }}
                            className="mt-1 break-all font-mono text-[11px] text-[var(--status-danger)]"
                          >
                            {step.reason}
                          </div>
                        )}

                        {expanded && (
                          <div
                            style={{ marginLeft: `${indentPx + 20}px` }}
                            className="mt-2 space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 font-mono text-[11px] text-[var(--text-secondary)]"
                          >
                            <div className="flex flex-wrap gap-x-3 gap-y-1 text-[10.5px] text-[var(--text-muted)]">
                              <span>source={step.source}</span>
                              {step.spanId && <span>span={step.spanId}</span>}
                              {step.parentSpanId && <span>parent={step.parentSpanId}</span>}
                              {step.queueWaitMs !== null && <span>queue={step.queueWaitMs}ms</span>}
                              {step.execDurationMs !== null && <span>exec={step.execDurationMs}ms</span>}
                              {step.model && <span>model={step.model}</span>}
                              {step.llmPayloadRecordId && <span>record={step.llmPayloadRecordId}</span>}
                              {step.messageEntryId && <span>entry={step.messageEntryId}</span>}
                              {step.compactionEntryId && <span>compact={step.compactionEntryId}</span>}
                              {step.stableRatio !== undefined && step.stableRatio !== null && (
                                <span>prefix={Math.round(step.stableRatio * 100)}%</span>
                              )}
                            </div>

                            {inlineUserPrompt && (
                              <div className="space-y-1 font-sans">
                                <div className="flex items-center justify-between text-[10px] font-semibold text-[var(--accent-primary)]">
                                  <span>{ot("obs.io.userInput")}</span>
                                  <span className="tabular-nums font-mono font-normal text-[var(--text-muted)]">
                                    {ot("obs.io.charsCount", { count: inlineUserPrompt.length })}
                                  </span>
                                </div>
                                <div className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded bg-[var(--bg-canvas)] p-2 text-[11.5px] leading-relaxed text-[var(--text-primary)]">
                                  {inlineUserPrompt}
                                </div>
                              </div>
                            )}

                            {matchedExchangeEntry ? (
                              (() => {
                                const { exchange, callIndex } = matchedExchangeEntry;
                                const totalMsgs = exchange.inputMessages.length;
                                const startIdx = Math.max(
                                  0,
                                  Math.min(totalMsgs, exchange.newMessageStartIndex ?? 0)
                                );
                                const hasHistoryPrefix = startIdx > 0;
                                const newMsgCount = Math.max(0, totalMsgs - startIdx);
                                const stepShowFull = Boolean(showFullContextByStep[step.id]);
                                const stepInputMsgs =
                                  !hasHistoryPrefix || stepShowFull
                                    ? exchange.inputMessages
                                    : exchange.inputMessages.slice(startIdx);
                                const stepModel = [exchange.provider, exchange.model]
                                  .filter(Boolean)
                                  .join(" / ");

                                return (
                                  <div
                                    data-testid={`obs-timeline-llm-io-${step.id}`}
                                    className="space-y-2 rounded-lg border border-[var(--accent-primary)]/30 bg-[var(--bg-canvas)]/65 p-2.5 font-sans"
                                  >
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] font-semibold text-[var(--accent-primary)]">
                                        <Cpu className="h-3.5 w-3.5" />
                                        <span>
                                          {ot("obs.payload.inlineHeader", { index: callIndex + 1 })}
                                        </span>
                                        {stepModel && (
                                          <span className="font-mono font-normal text-[var(--text-secondary)]">
                                            · {stepModel}
                                          </span>
                                        )}
                                        {exchange.stopReason && (
                                          <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.25 font-mono text-[10px] font-normal text-[var(--text-muted)]">
                                            {exchange.stopReason}
                                          </span>
                                        )}
                                      </div>

                                      {hasHistoryPrefix && (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setShowFullContextByStep((prev) => ({
                                              ...prev,
                                              [step.id]: !stepShowFull
                                            }))
                                          }
                                          className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                                        >
                                          {stepShowFull
                                            ? ot("obs.payload.inlineShowNewOnly", { count: newMsgCount })
                                            : ot("obs.payload.inlineExpandFull", { count: totalMsgs })}
                                        </button>
                                      )}
                                    </div>

                                    {/* 本次发给模型的输入（默认本轮新增，可一键展开完整上下文） */}
                                    <div className="space-y-1.5">
                                      <div className="text-[10px] font-semibold text-[var(--text-secondary)]">
                                        {stepShowFull || !hasHistoryPrefix
                                          ? ot("obs.payload.inlineInputFull", { count: totalMsgs })
                                          : ot("obs.payload.inlineInputNew", { count: newMsgCount })}
                                      </div>
                                      {!stepShowFull && hasHistoryPrefix && newMsgCount === 0 ? (
                                        <div className="rounded border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-[10.5px] text-[var(--text-muted)]">
                                          {ot("obs.payload.noNewMessagesHint", { count: totalMsgs })}
                                        </div>
                                      ) : (
                                        <div className="max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
                                          {stepInputMsgs.map((msg) => (
                                            <LlmPayloadMessageRow
                                              key={`${step.id}-in-${msg.index}`}
                                              msg={msg}
                                              isNewBadge={
                                                stepShowFull && hasHistoryPrefix && msg.index >= startIdx
                                              }
                                              compact
                                              ot={ot}
                                            />
                                          ))}
                                        </div>
                                      )}
                                    </div>

                                    {/* 模型本次完整输出 */}
                                    <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
                                      <div className="text-[10px] font-semibold text-[var(--status-ok)]">
                                        {ot("obs.payload.inlineOutput")}
                                      </div>
                                      <LlmExchangeOutputView output={exchange.output} compact ot={ot} />
                                    </div>
                                  </div>
                                );
                              })()
                            ) : (
                              matchedTurnOutput &&
                              (matchedTurnOutput.thinking || matchedTurnOutput.text) && (
                                <div className="space-y-1.5 font-sans">
                                  <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-semibold text-[var(--accent-primary)]">
                                    <span>
                                      {ot("obs.timeline.turnOutputLabel", {
                                        turn: matchedTurnOutput.turnIndex + 1
                                      })}
                                      {matchedTurnOutput.model ? ` · ${matchedTurnOutput.model}` : ""}
                                    </span>
                                    {matchedTurnOutput.entryId && (
                                      <span className="font-mono font-normal text-[var(--text-muted)]">
                                        #{matchedTurnOutput.entryId}
                                      </span>
                                    )}
                                  </div>

                                  {matchedTurnOutput.thinking && (
                                    <details className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/80 px-2 py-1.5">
                                      <summary className="cursor-pointer font-mono text-[10.5px] text-[var(--text-muted)]">
                                        {ot("obs.io.thinkingLabel")} (
                                        {ot("obs.io.charsCount", { count: matchedTurnOutput.thinking.length })})
                                      </summary>
                                      <pre className="mt-1.5 max-h-44 overflow-auto whitespace-pre-wrap break-words font-mono text-[10.5px] leading-relaxed text-[var(--text-secondary)]">
                                        {matchedTurnOutput.thinking}
                                      </pre>
                                    </details>
                                  )}

                                  {matchedTurnOutput.text && (
                                    <div>
                                      <div className="mb-0.5 text-[10px] font-semibold text-[var(--status-ok)]">
                                        {ot("obs.io.turnReply")}
                                      </div>
                                      <div className="max-h-56 overflow-y-auto whitespace-pre-wrap break-words rounded bg-[var(--bg-canvas)] p-2 text-[11.5px] leading-relaxed text-[var(--text-primary)]">
                                        {matchedTurnOutput.text}
                                      </div>
                                    </div>
                                  )}
                                </div>
                              )
                            )}

                            {step.toolCallId && transcript?.toolIoByCallId?.[step.toolCallId] && (
                              <div className="space-y-1.5">
                                {transcript.toolIoByCallId[step.toolCallId]?.argumentsText && (
                                  <div>
                                    <div className="mb-0.5 text-[10px] font-semibold text-[var(--accent-primary)]">
                                      {ot("obs.io.toolCallArgs")}
                                    </div>
                                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-[var(--bg-canvas)] p-2 text-[10.5px] text-[var(--text-primary)]">
                                      {transcript.toolIoByCallId[step.toolCallId].argumentsText}
                                    </pre>
                                  </div>
                                )}
                                {transcript.toolIoByCallId[step.toolCallId]?.resultText !== undefined && (
                                  <div>
                                    <div
                                      className={`mb-0.5 text-[10px] font-semibold ${
                                        transcript.toolIoByCallId[step.toolCallId].isError
                                          ? "text-[var(--status-danger)]"
                                          : "text-[var(--status-ok)]"
                                      }`}
                                    >
                                      {ot("obs.io.toolCallOutput")}
                                    </div>
                                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--bg-canvas)] p-2 text-[10.5px] text-[var(--text-primary)]">
                                      {transcript.toolIoByCallId[step.toolCallId].resultText}
                                    </pre>
                                  </div>
                                )}
                              </div>
                            )}
                            {step.dataPreview && (
                              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-[var(--bg-canvas)] p-2 text-[10.5px]">
                                {step.dataPreview}
                              </pre>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
  </>
);
