import React from "react";
import { AlertTriangle } from "lucide-react";
import type { TraceAnalysisResult, TraceAnalysisSeverity, TraceDiffSummary, TraceLlmExchange, TraceLlmExchangeOutput, TraceLlmPayloadMessage, TraceLlmSystemPromptRef, TraceRegressionCase, TraceRunStatus, TraceRunSummary, TraceStepItem, TraceTokenUsage, TraceTranscriptTurnOutput } from "@shared/protocol";
import { findTraceRunById, traceKeyOf } from "@shared/observability-id";
import type { I18nKey } from "../../lib/locales";
import type { ObsCopyKey } from "./obs-copy";

export { findTraceRunById, traceKeyOf };

export type TraceFilterKind = "all" | "issues" | "slow";

export function statusTone(status: TraceRunStatus): string {
  switch (status) {
    case "error":
      return "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
    case "blocked":
      return "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    case "aborted":
      return "border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]";
    default:
      return "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
  }
}

export function formatDuration(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const totalSec = Math.round(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m ${secs}s`;
}

export function formatCost(usd: number | null | undefined): string {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return "$0.000";
  if (usd < 0.001) return `$${usd.toFixed(5)}`;
  return `$${usd.toFixed(4)}`;
}

export function formatTokens(count: number | null | undefined): string {
  if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) return "0";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(Math.round(count));
}

export function formatShortTime(iso: string): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function computeClientDiff(baseline: TraceRunSummary, candidate: TraceRunSummary): TraceDiffSummary {
  const rateOf = (run: TraceRunSummary) =>
    run.toolCalls > 0 ? Number(((run.toolCalls - run.toolErrors) / run.toolCalls).toFixed(4)) : null;
  const successRateBaseline = rateOf(baseline);
  const successRateCandidate = rateOf(candidate);
  const successRateDelta =
    successRateBaseline !== null && successRateCandidate !== null
      ? Number((successRateCandidate - successRateBaseline).toFixed(4))
      : null;

  const maxLen = Math.max(baseline.toolSequence.length, candidate.toolSequence.length);
  const pathSteps = [];
  let pathIdentical = baseline.toolSequence.length === candidate.toolSequence.length;
  for (let i = 0; i < maxLen; i += 1) {
    const baselineTool = baseline.toolSequence[i] ?? null;
    const candidateTool = candidate.toolSequence[i] ?? null;
    const changed = baselineTool !== candidateTool;
    if (changed) pathIdentical = false;
    pathSteps.push({ index: i + 1, baselineTool, candidateTool, changed });
  }

  const fmtModel = (run: TraceRunSummary) =>
    run.provider && run.model ? `${run.provider}/${run.model}` : run.model || run.provider;

  return {
    baselineTraceId: baseline.traceId,
    candidateTraceId: candidate.traceId,
    baselineModel: fmtModel(baseline),
    candidateModel: fmtModel(candidate),
    baselineStatus: baseline.status,
    candidateStatus: candidate.status,
    successRateBaseline,
    successRateCandidate,
    successRateDelta,
    toolCallsDelta: candidate.toolCalls - baseline.toolCalls,
    toolErrorsDelta: candidate.toolErrors - baseline.toolErrors,
    blockedCallsDelta: candidate.blockedCalls - baseline.blockedCalls,
    durationMsDelta: candidate.durationMs - baseline.durationMs,
    costUsdDelta: Number((candidate.costUsd - baseline.costUsd).toFixed(6)),
    totalTokensDelta: candidate.usage.totalTokens - baseline.usage.totalTokens,
    cacheReadTokensDelta: candidate.usage.cacheReadTokens - baseline.usage.cacheReadTokens,
    prefixRatioDelta:
      baseline.prefixAvgRatio !== null && candidate.prefixAvgRatio !== null
        ? Number((candidate.prefixAvgRatio - baseline.prefixAvgRatio).toFixed(4))
        : null,
    pathIdentical,
    pathSteps
  };
}

export function analysisGradeTone(grade: TraceAnalysisResult["grade"]): string {
  switch (grade) {
    case "failed":
      return "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
    case "degraded":
      return "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    default:
      return "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
  }
}

export function analysisScoreTone(grade: TraceAnalysisResult["grade"]): string {
  switch (grade) {
    case "failed":
      return "text-[var(--status-danger)]";
    case "degraded":
      return "text-[var(--status-warn)]";
    default:
      return "text-[var(--status-ok)]";
  }
}

export function findingCardTone(severity: TraceAnalysisSeverity): string {
  switch (severity) {
    case "critical":
      return "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)]/50";
    case "warn":
      return "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)]/50";
    default:
      return "border-[var(--border-subtle)] bg-[var(--bg-surface)]";
  }
}

export function findingBadgeTone(severity: TraceAnalysisSeverity): string {
  switch (severity) {
    case "critical":
      return "bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
    case "warn":
      return "bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    default:
      return "bg-[var(--accent-soft)] text-[var(--accent-primary)]";
  }
}

export function isUserInputStep(step: TraceStepItem): boolean {
  return step.event === "agent_requested" || step.event === "input";
}

export function isModelTurnStep(step: TraceStepItem): boolean {
  return (
    step.event === "provider_response" ||
    step.event === "turn_end" ||
    step.event === "after_provider_response" ||
    step.event === "llm_response"
  );
}

export function isKeyStep(step: TraceStepItem): boolean {
  if (step.isError || step.isBlocked) return true;
  if (
    step.kind === "tool" ||
    step.kind === "llm" ||
    step.kind === "prefix" ||
    step.kind === "policy" ||
    step.kind === "approval" ||
    step.kind === "sandbox"
  ) {
    return true;
  }
  return (
    step.event === "input" ||
    step.event === "agent_requested" ||
    step.event === "agent_start" ||
    step.event === "turn_start" ||
    step.event === "turn_end" ||
    step.event === "provider_response" ||
    step.event === "after_provider_response" ||
    step.event === "llm_response" ||
    step.event === "agent_end" ||
    step.event === "agent_settled" ||
    step.event === "abort_requested" ||
    step.event === "memory_context_injected" ||
    step.event === "memory_mutated" ||
    step.event === "approval_requested" ||
    step.event === "approval_granted" ||
    step.event === "approval_denied" ||
    step.event === "sandbox_exec" ||
    step.event === "checkpoint_created" ||
    step.event === "session_compact" ||
    step.event === "tool_output_spilled"
  );
}

export function DeltaPill({
  label,
  value,
  betterWhenLower = false
}: {
  label: string;
  value: number | null;
  betterWhenLower?: boolean;
}) {
  if (value === null || value === 0) {
    return (
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5">
        <div className="text-[10.5px] text-[var(--text-muted)]">{label}</div>
        <div className="tabular-nums mt-0.5 font-mono text-[12px] text-[var(--text-secondary)]">0</div>
      </div>
    );
  }
  const improved = betterWhenLower ? value < 0 : value > 0;
  const sign = value > 0 ? "+" : "";
  return (
    <div
      className={`rounded-lg border px-2.5 py-1.5 ${
        improved
          ? "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)]/70 text-[var(--status-ok)]"
          : "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)]/70 text-[var(--status-danger)]"
      }`}
    >
      <div className="text-[10.5px] opacity-85">{label}</div>
      <div className="tabular-nums mt-0.5 font-mono text-[12px] font-semibold">
        {sign}
        {value}
      </div>
    </div>
  );
}

export type ObsTranslator = (key: ObsCopyKey, params?: Record<string, string | number>) => string;

export function formatJsonPreview(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return raw;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    // catch-ok: 非标准 JSON 入参（或截断片段）保持原文展示
    return raw;
  }
}

export function formatSamplingParams(params?: Record<string, unknown>): Array<{ key: string; value: string }> {
  if (!params || typeof params !== "object") return [];
  const entries: Array<{ key: string; value: string }> = [];
  for (const [key, rawVal] of Object.entries(params)) {
    if (rawVal === undefined || rawVal === null) continue;
    let value: string;
    if (typeof rawVal === "string" || typeof rawVal === "number" || typeof rawVal === "boolean") {
      value = String(rawVal);
    } else {
      try {
        const serialized = JSON.stringify(rawVal);
        value = serialized.length > 48 ? `${serialized.slice(0, 45)}...` : serialized;
      } catch {
        // catch-ok: 不可序列化对象回退字符串
        value = String(rawVal);
      }
    }
    entries.push({ key, value });
  }
  return entries;
}

export function extractExchangeUsage(
  usage?: Partial<TraceTokenUsage> & Record<string, unknown>
): { inputTokens: number; outputTokens: number; cacheReadTokens: number; totalTokens: number } | null {
  if (!usage || typeof usage !== "object") return null;
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const inputTokens = num(
    usage.inputTokens ?? usage.input ?? usage.input_tokens ?? usage.promptTokens ?? usage.prompt_tokens
  );
  const outputTokens = num(
    usage.outputTokens ?? usage.output ?? usage.output_tokens ?? usage.completionTokens ?? usage.completion_tokens
  );
  const cacheReadTokens = num(
    usage.cacheReadTokens ?? usage.cacheRead ?? usage.cache_read_tokens ?? usage.cache_read
  );
  const totalTokens =
    num(usage.totalTokens ?? usage.total_tokens ?? usage.total) || inputTokens + outputTokens;
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && totalTokens === 0) {
    return null;
  }
  return { inputTokens, outputTokens, cacheReadTokens, totalTokens };
}

export function payloadMessageRoleTone(role: string): string {
  switch (role) {
    case "user":
      return "border-[var(--accent-primary)]/35 bg-[var(--accent-soft)]/30";
    case "tool":
    case "toolResult":
    case "tool_result":
      return "border-[var(--status-ok)]/30 bg-[var(--bg-canvas)]/80";
    case "system":
    case "developer":
      return "border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)]/25";
    default:
      return "border-[var(--border-subtle)] bg-[var(--bg-canvas)]";
  }
}

export function formatPayloadRoleLabel(msg: TraceLlmPayloadMessage, ot: ObsTranslator): string {
  if (msg.role === "user") return ot("obs.io.roleUser");
  if (msg.role === "assistant") return ot("obs.io.roleAssistant");
  if (msg.role === "toolResult" || msg.role === "tool" || msg.role === "tool_result") {
    return `${ot("obs.io.roleTool")}${msg.toolName ? ` · ${msg.toolName}` : ""}`;
  }
  if (msg.role === "system" || msg.role === "developer") {
    return ot("obs.payload.roleSystem");
  }
  return msg.role;
}

export function LlmPayloadMessageRow({
  msg,
  isNewBadge,
  compact = false,
  ot
}: {
  msg: TraceLlmPayloadMessage;
  isNewBadge?: boolean;
  compact?: boolean;
  ot: ObsTranslator;
}) {
  const hasContent = Boolean(
    msg.thinking || msg.text || (msg.toolCalls && msg.toolCalls.length > 0)
  );
  return (
    <div
      className={`rounded-lg border ${compact ? "p-2 text-[11px]" : "p-2.5 text-[11.5px]"} ${payloadMessageRoleTone(msg.role)}`}
    >
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] text-[var(--text-muted)]">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded bg-[var(--bg-surface)] px-1 py-0.25 text-[9.5px] text-[var(--text-muted)]">
            #{msg.index + 1}
          </span>
          <span className="font-semibold text-[var(--text-primary)]">
            {formatPayloadRoleLabel(msg, ot)}
          </span>
          {isNewBadge && (
            <span className="rounded-full bg-[var(--accent-soft)] px-1.5 py-0.25 text-[9.5px] font-medium text-[var(--accent-primary)]">
              {ot("obs.payload.newBadge")}
            </span>
          )}
          {msg.toolCallId && (
            <span className="text-[9.5px] opacity-80">({msg.toolCallId.slice(0, 12)})</span>
          )}
        </div>
        <span className="tabular-nums">{ot("obs.io.charsCount", { count: msg.rawChars })}</span>
      </div>

      {msg.thinking && (
        <details className="mb-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 px-2 py-1">
          <summary className="cursor-pointer font-mono text-[10px] text-[var(--text-muted)]">
            {ot("obs.io.thinkingLabel")} ({ot("obs.io.charsCount", { count: msg.thinking.length })})
          </summary>
          <pre className="mt-1 max-h-36 overflow-auto whitespace-pre-wrap break-words font-mono text-[10px] leading-relaxed text-[var(--text-secondary)]">
            {msg.thinking}
          </pre>
        </details>
      )}

      {msg.text && (
        <div
          className={`${compact ? "max-h-36" : "max-h-48"} overflow-y-auto whitespace-pre-wrap break-words leading-relaxed text-[var(--text-primary)]`}
        >
          {msg.text}
        </div>
      )}

      {msg.toolCalls && msg.toolCalls.length > 0 && (
        <div className="mt-1.5 space-y-1.5">
          {msg.toolCalls.map((tc, tcIdx) => (
            <div
              key={`${tc.id ?? tc.name}-${tcIdx}`}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono text-[10px]"
            >
              <div className="font-semibold text-[var(--accent-primary)]">
                {tc.name}
                {tc.id ? (
                  <span className="ml-1 font-normal text-[var(--text-muted)]">
                    ({tc.id.slice(0, 12)})
                  </span>
                ) : null}
              </div>
              {tc.argumentsText && (
                <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-[var(--bg-canvas)] p-1.5 text-[10px] text-[var(--text-secondary)]">
                  {formatJsonPreview(tc.argumentsText)}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}

      {!hasContent && (
        <div className="text-[10.5px] italic text-[var(--text-muted)]">
          {ot("obs.payload.emptyMessage")}
        </div>
      )}
    </div>
  );
}

export function LlmExchangeOutputView({
  output,
  compact = false,
  ot
}: {
  output?: TraceLlmExchangeOutput;
  compact?: boolean;
  ot: ObsTranslator;
}) {
  if (!output) {
    return (
      <div className="rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-3 py-2.5 text-[11.5px] text-[var(--text-muted)]">
        {ot("obs.payload.noOutput")}
      </div>
    );
  }
  const usage = extractExchangeUsage(output.usage);
  const hasAnyBody = Boolean(
    output.error ||
      output.thinking ||
      output.text ||
      (output.toolCalls && output.toolCalls.length > 0) ||
      (output.toolResults && output.toolResults.length > 0)
  );

  return (
    <div className={compact ? "space-y-1.5" : "space-y-2"}>
      {usage && (
        <div className="tabular-nums flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[var(--text-muted)]">
          <span className="rounded bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[var(--text-secondary)]">
            {ot("obs.payload.usageSummary", {
              input: formatTokens(usage.inputTokens),
              output: formatTokens(usage.outputTokens)
            })}
          </span>
          {usage.cacheReadTokens > 0 && (
            <span className="rounded bg-[var(--status-ok-soft)] px-1.5 py-0.5 text-[var(--status-ok)]">
              {ot("obs.payload.usageCache", { cache: formatTokens(usage.cacheReadTokens) })}
            </span>
          )}
        </div>
      )}

      {output.error && (
        <div className="flex items-start gap-2 rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-2.5 py-2 text-[11px] text-[var(--status-danger)]">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="font-semibold">{ot("obs.payload.errorLabel")}</div>
            <pre className="mt-0.5 max-h-36 overflow-auto whitespace-pre-wrap break-words font-mono text-[10.5px]">
              {output.error}
            </pre>
          </div>
        </div>
      )}

      {output.thinking && (
        <details className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/80 px-2.5 py-1.5">
          <summary className="cursor-pointer font-mono text-[10.5px] text-[var(--text-muted)]">
            {ot("obs.io.thinkingLabel")} (
            {ot("obs.io.charsCount", { count: output.thinking.length })})
          </summary>
          <pre className="mt-1.5 max-h-44 overflow-auto whitespace-pre-wrap break-words font-mono text-[10.5px] leading-relaxed text-[var(--text-secondary)]">
            {output.thinking}
          </pre>
        </details>
      )}

      {output.text && (
        <div>
          <div className="mb-1 flex items-center justify-between text-[10px] font-semibold text-[var(--status-ok)]">
            <span>{ot("obs.payload.outputText")}</span>
            <span className="tabular-nums font-mono font-normal text-[var(--text-muted)]">
              {ot("obs.io.charsCount", { count: output.text.length })}
            </span>
          </div>
          <div
            className={`${compact ? "max-h-40 text-[11.5px]" : "max-h-56 text-[12px]"} overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 leading-relaxed text-[var(--text-primary)]`}
          >
            {output.text}
          </div>
        </div>
      )}

      {output.toolCalls && output.toolCalls.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[10px] font-semibold text-[var(--accent-primary)]">
            {ot("obs.payload.outputToolCalls", { count: output.toolCalls.length })}
          </div>
          {output.toolCalls.map((tc, tcIdx) => (
            <div
              key={`${tc.id ?? tc.name}-${tcIdx}`}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 font-mono text-[10.5px]"
            >
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-semibold text-[var(--accent-primary)]">{tc.name}</span>
                {tc.id && <span className="text-[10px] text-[var(--text-muted)]">{tc.id.slice(0, 14)}</span>}
              </div>
              {tc.argumentsText && (
                <pre className="mt-1 max-h-36 overflow-auto whitespace-pre-wrap break-all rounded bg-[var(--bg-surface)] p-1.5 text-[10px] text-[var(--text-secondary)]">
                  {formatJsonPreview(tc.argumentsText)}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}

      {output.toolResults && output.toolResults.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[10px] font-semibold text-[var(--text-secondary)]">
            {ot("obs.payload.outputToolResults", { count: output.toolResults.length })}
          </div>
          {output.toolResults.map((tr, trIdx) => (
            <div
              key={`${tr.toolCallId ?? tr.toolName ?? "tr"}-${trIdx}`}
              className={`rounded-lg border p-2 font-mono text-[10.5px] ${
                tr.isError
                  ? "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)]/50"
                  : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-1 text-[10px]">
                <span
                  className={`font-semibold ${
                    tr.isError ? "text-[var(--status-danger)]" : "text-[var(--status-ok)]"
                  }`}
                >
                  {tr.toolName || ot("obs.io.toolCallOutput")}
                </span>
                {tr.toolCallId && (
                  <span className="text-[var(--text-muted)]">{tr.toolCallId.slice(0, 14)}</span>
                )}
              </div>
              {tr.text !== undefined && (
                <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--bg-surface)] p-1.5 text-[10px] text-[var(--text-primary)]">
                  {tr.text}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}

      {!hasAnyBody && (
        <div className="text-[11.5px] text-[var(--text-muted)]">{ot("obs.io.noReply")}</div>
      )}
    </div>
  );
}


export type AppTranslator = (key: I18nKey, params?: Record<string, string | number>) => string;

export interface PayloadSummaryData {
  exchanges: TraceLlmExchange[];
  effectiveMode: "raw" | "redacted";
  totalRedacted: number;
  systemPromptEntries: Array<{ ref: TraceLlmSystemPromptRef; usageCount: number }>;
}

export interface LockedTraceFormTarget {
  cwd: string;
  traceId?: string;
  label: string;
  unscoped?: boolean;
}

export function projectDisplayLabel(projectCwd: string, explicitName?: string): string {
  const cleanName = explicitName?.trim();
  if (cleanName) return cleanName;
  const parts = projectCwd.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] || projectCwd;
}

export function lockTargetFromTrace(
  trace: { runId?: string; traceId: string; projectCwd?: string; projectName?: string },
  fallbackCwd: string
): LockedTraceFormTarget {
  const hasExplicitProject = Boolean(trace.projectCwd?.trim());
  const targetCwd = trace.projectCwd?.trim() || fallbackCwd;
  return {
    cwd: targetCwd,
    traceId: traceKeyOf(trace),
    label: projectDisplayLabel(targetCwd, trace.projectName),
    ...(hasExplicitProject ? {} : { unscoped: true })
  };
}

export function resolveSavedCaseReplayTarget(
  item: Pick<TraceRegressionCase, "sourceTraceId" | "prompt"> & { projectCwd?: string },
  traces: TraceRunSummary[],
  fallbackCwd: string
): { matchedTrace: TraceRunSummary | null; target: LockedTraceFormTarget; prompt: string } {
  const matchedTrace = findTraceRunById(traces, item.sourceTraceId, item.projectCwd);
  if (matchedTrace) {
    const resolvedCwd = matchedTrace.projectCwd?.trim() || item.projectCwd?.trim();
    const locked = lockTargetFromTrace(
      resolvedCwd ? { ...matchedTrace, projectCwd: resolvedCwd } : matchedTrace,
      resolvedCwd || fallbackCwd
    );
    return {
      matchedTrace,
      target: locked,
      prompt: item.prompt
    };
  }
  const hasExplicitProject = Boolean(item.projectCwd?.trim());
  const targetCwd = item.projectCwd?.trim() || fallbackCwd;
  return {
    matchedTrace: null,
    target: {
      cwd: targetCwd,
      ...(item.sourceTraceId ? { traceId: item.sourceTraceId } : {}),
      label: projectDisplayLabel(targetCwd),
      ...(hasExplicitProject ? {} : { unscoped: true })
    },
    prompt: item.prompt
  };
}

export type ExchangeByStepMap = Map<string, { exchange: TraceLlmExchange; callIndex: number }>;
export type TurnOutputByStepMap = Map<string, TraceTranscriptTurnOutput>;

/** 从转录 turnOutputs 构建按步骤 ID 索引的助手轮次输出映射 */
export function buildTurnOutputByStepId(
  activeTrace: TraceRunSummary | null,
  transcript: { found?: boolean; turnOutputs?: TraceTranscriptTurnOutput[] } | null
): TurnOutputByStepMap {
  const map: TurnOutputByStepMap = new Map();
  if (!activeTrace || !transcript?.found || !transcript.turnOutputs?.length) {
    return map;
  }
  const turnOutputs = transcript.turnOutputs;
  const byEntryId = new Map<string, TraceTranscriptTurnOutput>();
  const byIndex = new Map<number, TraceTranscriptTurnOutput>();
  for (const item of turnOutputs) {
    if (item.entryId) byEntryId.set(item.entryId, item);
    byIndex.set(item.turnIndex, item);
  }

  let turnEndSeq = 0;
  let providerRespSeq = 0;
  for (const step of activeTrace.steps) {
    if (step.event === "turn_end") {
      const matched =
        (step.messageEntryId ? byEntryId.get(step.messageEntryId) : undefined) ??
        (typeof step.turnIndex === "number" ? byIndex.get(step.turnIndex) : undefined) ??
        turnOutputs[turnEndSeq];
      if (matched) map.set(step.id, matched);
      turnEndSeq += 1;
    } else if (
      step.event === "provider_response" ||
      step.event === "after_provider_response" ||
      step.event === "llm_response"
    ) {
      const matched =
        (step.messageEntryId ? byEntryId.get(step.messageEntryId) : undefined) ??
        (typeof step.turnIndex === "number" ? byIndex.get(step.turnIndex) : undefined) ??
        turnOutputs[providerRespSeq];
      if (matched) map.set(step.id, matched);
      providerRespSeq += 1;
    }
  }
  return map;
}

/** 汇总当前轨迹的模型请求/系统提示/脱敏计数快照 */
export function buildPayloadSummary(payloads: {
  found?: boolean;
  mode?: string;
  exchanges?: TraceLlmExchange[];
  systemPrompts?: Record<string, TraceLlmSystemPromptRef>;
} | null): PayloadSummaryData {
  const exchanges = payloads?.found ? payloads.exchanges ?? [] : [];
  const effectiveMode: "raw" | "redacted" =
    payloads?.mode === "raw" || exchanges.some((ex) => ex.mode === "raw") ? "raw" : "redacted";
  let totalRedacted = 0;
  const usageCountBySha = new Map<string, number>();
  const orderedShas: string[] = [];
  for (const ex of exchanges) {
    if (typeof ex.redactedCount === "number" && ex.redactedCount > 0) {
      totalRedacted += ex.redactedCount;
    }
    if (ex.systemPromptSha) {
      if (!usageCountBySha.has(ex.systemPromptSha)) {
        orderedShas.push(ex.systemPromptSha);
      }
      usageCountBySha.set(ex.systemPromptSha, (usageCountBySha.get(ex.systemPromptSha) ?? 0) + 1);
    }
  }
  const sysMap = payloads?.systemPrompts ?? {};
  for (const key of Object.keys(sysMap)) {
    const ref = sysMap[key];
    if (ref && typeof ref.redactedCount === "number" && ref.redactedCount > 0) {
      totalRedacted += ref.redactedCount;
    }
    if (!usageCountBySha.has(key)) orderedShas.push(key);
  }
  const systemPromptEntries: Array<{ ref: TraceLlmSystemPromptRef; usageCount: number }> = [];
  for (const sha of orderedShas) {
    const ref = sysMap[sha];
    if (!ref) continue;
    systemPromptEntries.push({ ref, usageCount: usageCountBySha.get(sha) ?? 0 });
  }
  return { exchanges, effectiveMode, totalRedacted, systemPromptEntries };
}

/** 从 LLM 交互载荷列表构建按步骤 ID 索引的交互详情映射 */
export function buildExchangeByStepId(
  activeTrace: TraceRunSummary | null,
  payloads: { found?: boolean; exchanges?: TraceLlmExchange[] } | null
): ExchangeByStepMap {
  const map: ExchangeByStepMap = new Map();
  if (!activeTrace || !payloads?.found || !payloads.exchanges || payloads.exchanges.length === 0) {
    return map;
  }
  const byRecordId = new Map<string, { exchange: TraceLlmExchange; callIndex: number }>();
  const bySpanId = new Map<string, { exchange: TraceLlmExchange; callIndex: number }>();
  const byTurnIndex = new Map<number, { exchange: TraceLlmExchange; callIndex: number }>();
  payloads.exchanges.forEach((exchange, callIndex) => {
    const entry = { exchange, callIndex };
    if (exchange.recordId) byRecordId.set(exchange.recordId, entry);
    if (exchange.spanId && !bySpanId.has(exchange.spanId)) bySpanId.set(exchange.spanId, entry);
    if (typeof exchange.turnIndex === "number" && !byTurnIndex.has(exchange.turnIndex)) {
      byTurnIndex.set(exchange.turnIndex, entry);
    }
  });

  let turnEndSeq = 0;
  let providerRespSeq = 0;
  for (const step of activeTrace.steps) {
    if (step.event === "turn_end") {
      const matched =
        (step.llmPayloadRecordId ? byRecordId.get(step.llmPayloadRecordId) : undefined) ??
        (step.spanId ? bySpanId.get(step.spanId) : undefined) ??
        (typeof step.turnIndex === "number" ? byTurnIndex.get(step.turnIndex) : undefined) ??
        (payloads.exchanges[turnEndSeq]
          ? { exchange: payloads.exchanges[turnEndSeq], callIndex: turnEndSeq }
          : undefined);
      if (matched) map.set(step.id, matched);
      turnEndSeq += 1;
    } else if (
      step.event === "provider_response" ||
      step.event === "after_provider_response" ||
      step.event === "llm_response"
    ) {
      const matched =
        (step.llmPayloadRecordId ? byRecordId.get(step.llmPayloadRecordId) : undefined) ??
        (step.spanId ? bySpanId.get(step.spanId) : undefined) ??
        (typeof step.turnIndex === "number" ? byTurnIndex.get(step.turnIndex) : undefined) ??
        (payloads.exchanges[providerRespSeq]
          ? { exchange: payloads.exchanges[providerRespSeq], callIndex: providerRespSeq }
          : undefined);
      if (matched) map.set(step.id, matched);
      providerRespSeq += 1;
    }
  }
  return map;
}
