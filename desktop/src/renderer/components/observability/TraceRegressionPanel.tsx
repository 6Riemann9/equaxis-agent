import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  BookmarkPlus,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Cpu,
  ExternalLink,
  Eye,
  FileText,
  GitCompare,
  Info,
  Loader2,
  Lock,
  MessageSquare,
  Play,
  Radio,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wrench,
  X,
  XCircle
} from "lucide-react";
import type {
  EvalBenchSnapshotResult,
  ObservabilityTracesResult,
  PermissionMode,
  TraceAnalysisResult,
  TraceAnalysisSeverity,
  TraceDiffSummary,
  TraceLlmExchange,
  TraceLlmExchangeOutput,
  TraceLlmPayloadMessage,
  TraceLlmPayloadsResult,
  TraceLlmSystemPromptRef,
  TraceRegressionCase,
  TraceRegressionSnapshot,
  TraceReplayResult,
  TraceRunStatus,
  TraceRunSummary,
  TraceStepItem,
  TraceTokenUsage,
  TraceTranscriptResult,
  TraceTranscriptTurnOutput
} from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import { type ObsCopyKey, useObsT } from "./obs-copy";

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

type TraceFilterKind = "all" | "issues" | "slow";

function traceKeyOf(item: Pick<TraceRunSummary, "runId" | "traceId">): string {
  return item.runId ?? item.traceId;
}

function statusTone(status: TraceRunStatus): string {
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

function formatDuration(ms: number | null | undefined): string {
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

function formatCost(usd: number | null | undefined): string {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return "$0.000";
  if (usd < 0.001) return `$${usd.toFixed(5)}`;
  return `$${usd.toFixed(4)}`;
}

function formatTokens(count: number | null | undefined): string {
  if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) return "0";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(Math.round(count));
}

function formatShortTime(iso: string): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function computeClientDiff(baseline: TraceRunSummary, candidate: TraceRunSummary): TraceDiffSummary {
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

function analysisGradeTone(grade: TraceAnalysisResult["grade"]): string {
  switch (grade) {
    case "failed":
      return "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
    case "degraded":
      return "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    default:
      return "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
  }
}

function analysisScoreTone(grade: TraceAnalysisResult["grade"]): string {
  switch (grade) {
    case "failed":
      return "text-[var(--status-danger)]";
    case "degraded":
      return "text-[var(--status-warn)]";
    default:
      return "text-[var(--status-ok)]";
  }
}

function findingCardTone(severity: TraceAnalysisSeverity): string {
  switch (severity) {
    case "critical":
      return "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)]/50";
    case "warn":
      return "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)]/50";
    default:
      return "border-[var(--border-subtle)] bg-[var(--bg-surface)]";
  }
}

function findingBadgeTone(severity: TraceAnalysisSeverity): string {
  switch (severity) {
    case "critical":
      return "bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
    case "warn":
      return "bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    default:
      return "bg-[var(--accent-soft)] text-[var(--accent-primary)]";
  }
}

function isUserInputStep(step: TraceStepItem): boolean {
  return step.event === "agent_requested" || step.event === "input";
}

function isModelTurnStep(step: TraceStepItem): boolean {
  return (
    step.event === "provider_response" ||
    step.event === "turn_end" ||
    step.event === "after_provider_response" ||
    step.event === "llm_response"
  );
}

function isKeyStep(step: TraceStepItem): boolean {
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

function DeltaPill({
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

type ObsTranslator = (key: ObsCopyKey, params?: Record<string, string | number>) => string;

function formatJsonPreview(raw: string | undefined): string {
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

function formatSamplingParams(params?: Record<string, unknown>): Array<{ key: string; value: string }> {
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

function extractExchangeUsage(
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

function payloadMessageRoleTone(role: string): string {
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

function formatPayloadRoleLabel(msg: TraceLlmPayloadMessage, ot: ObsTranslator): string {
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

function LlmPayloadMessageRow({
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

function LlmExchangeOutputView({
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
  const locale = useDesktopStore((s) => s.locale);
  const models = useDesktopStore((s) => s.models);
  const sessions = useDesktopStore((s) => s.sessions);
  const refreshModels = useDesktopStore((s) => s.refreshModels);
  const selectSession = useDesktopStore((s) => s.selectSession);
  const setSidebarView = useDesktopStore((s) => s.setSidebarView);
  const t = useT(locale);
  const ot = useObsT(locale);

  const [filterKind, setFilterKind] = useState<TraceFilterKind>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(60);
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);
  const [compareTraceId, setCompareTraceId] = useState<string | null>(null);
  const [showAllSteps, setShowAllSteps] = useState(false);
  const [expandedStepIds, setExpandedStepIds] = useState<Record<string, boolean>>({});
  const [copiedTraceId, setCopiedTraceId] = useState(false);

  // Replay workbench state
  const [replayOpen, setReplayOpen] = useState(false);
  const [replayModelKey, setReplayModelKey] = useState("");
  const [replayPermission, setReplayPermission] = useState<PermissionMode>("plan");
  const [replayPrompt, setReplayPrompt] = useState("");
  const [replaying, setReplaying] = useState(false);
  const [replayResult, setReplayResult] = useState<TraceReplayResult | null>(null);
  const [replayError, setReplayError] = useState<string | null>(null);

  // Save regression case form state
  const [saveCaseOpen, setSaveCaseOpen] = useState(false);
  const [caseName, setCaseName] = useState("");
  const [casePrompt, setCasePrompt] = useState("");
  const [caseNotes, setCaseNotes] = useState("");
  const [savingCase, setSavingCase] = useState(false);
  const [caseError, setCaseError] = useState<string | null>(null);
  const [casesOverride, setCasesOverride] = useState<TraceRegressionCase[] | null>(null);

  // Offline eval benchmark state
  const [benchSnapshot, setBenchSnapshot] = useState<EvalBenchSnapshotResult | null>(null);
  const [benchLoading, setBenchLoading] = useState(false);
  const [benchError, setBenchError] = useState<string | null>(null);

  // On-demand local session I/O transcript state
  const [transcript, setTranscript] = useState<TraceTranscriptResult | null>(null);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [showFullTurns, setShowFullTurns] = useState(false);
  const transcriptCacheRef = useRef<Map<string, TraceTranscriptResult>>(new Map());

  // On-demand per-call LLM I/O payloads state
  const [payloads, setPayloads] = useState<TraceLlmPayloadsResult | null>(initialPayloads ?? null);
  const [payloadsLoading, setPayloadsLoading] = useState(false);
  const [payloadsOpen, setPayloadsOpen] = useState(true);
  const [expandedExchangeIds, setExpandedExchangeIds] = useState<Record<string, boolean>>({});
  const [showFullContextByExchange, setShowFullContextByExchange] = useState<Record<string, boolean>>({});
  const [showFullContextByStep, setShowFullContextByStep] = useState<Record<string, boolean>>({});
  const payloadsCacheRef = useRef<Map<string, TraceLlmPayloadsResult>>(new Map());

  // Built-in smart Trace diagnosis state (zero-cost local + explicit Deep AI)
  const [analysis, setAnalysis] = useState<TraceAnalysisResult | null>(null);
  const [analysisLoading, setAnalysisLoading] = useState(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [deepAiLoading, setDeepAiLoading] = useState(false);
  const [deepAiError, setDeepAiError] = useState<string | null>(null);
  const analysisCacheRef = useRef<Map<string, TraceAnalysisResult>>(new Map());
  const activeAnalysisKeyRef = useRef<string>("");

  // Regression frozen snapshot viewer state
  const [expandedSnapshots, setExpandedSnapshots] = useState<Record<string, boolean>>({});
  const [snapshotDataByCaseId, setSnapshotDataByCaseId] = useState<
    Record<string, TraceRegressionSnapshot | null | undefined>
  >({});
  const [snapshotLoadingByCaseId, setSnapshotLoadingByCaseId] = useState<Record<string, boolean>>({});
  const [snapshotErrorByCaseId, setSnapshotErrorByCaseId] = useState<Record<string, string | null>>({});

  useEffect(() => {
    if (models.length === 0) void refreshModels();
  }, [models.length, refreshModels]);

  useEffect(() => {
    setCasesOverride(null);
    transcriptCacheRef.current.clear();
    payloadsCacheRef.current.clear();
    analysisCacheRef.current.clear();
  }, [data?.generatedAt, cwd]);

  useEffect(() => {
    setVisibleCount(60);
  }, [filterKind, searchQuery, cwd, data?.projectCount]);

  const loadBench = useCallback(
    async (runLive: boolean) => {
      if (!cwd) return;
      setBenchLoading(true);
      setBenchError(null);
      try {
        const res = await getDesktopClient().evalBenchSnapshot({ cwd, runLive });
        setBenchSnapshot(res);
        if (res.error) setBenchError(res.error);
      } catch (err) {
        setBenchError(err instanceof Error ? err.message : String(err));
      } finally {
        setBenchLoading(false);
      }
    },
    [cwd]
  );

  useEffect(() => {
    if (!cwd) return;
    void loadBench(false);
  }, [cwd, loadBench]);

  const sessionById = useMemo(() => {
    const map = new Map<string, (typeof sessions)[number]>();
    for (const s of sessions) map.set(s.id, s);
    return map;
  }, [sessions]);

  const traces = useMemo(() => {
    const raw = data?.traces ?? [];
    return raw.map((trace) => {
      const matched = trace.sessionId ? sessionById.get(trace.sessionId) : undefined;
      const isFallbackTitle =
        trace.objective.startsWith("Session ") || trace.objective.startsWith("Trace ");
      const enrichedObjective =
        isFallbackTitle && matched?.firstMessage?.trim()
          ? matched.firstMessage.trim()
          : isFallbackTitle && matched?.name?.trim()
            ? matched.name.trim()
            : trace.objective;
      return { ...trace, objective: enrichedObjective };
    });
  }, [data?.traces, sessionById]);

  const filteredTraces = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return traces.filter((item) => {
      if (filterKind === "issues" && item.status === "ok") return false;
      if (filterKind === "slow" && item.slowToolCalls === 0 && item.durationMs < 1000) return false;
      if (!q) return true;
      return [
        item.objective,
        item.projectName ?? "",
        item.traceId,
        item.sessionId ?? "",
        item.provider ?? "",
        item.model ?? "",
        item.failureSummary ?? "",
        ...item.toolSequence
      ]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [traces, filterKind, searchQuery]);

  const activeTrace = useMemo(() => {
    if (selectedTraceId) {
      const exact = traces.find((item) => traceKeyOf(item) === selectedTraceId || item.traceId === selectedTraceId);
      if (exact) return exact;
    }
    return filteredTraces[0] ?? traces[0] ?? null;
  }, [selectedTraceId, traces, filteredTraces]);

  useEffect(() => {
    setShowFullTurns(false);
    if (!activeTrace?.sessionId) {
      setTranscript(null);
      setTranscriptLoading(false);
      return;
    }
    const traceCwd = activeTrace.projectCwd || cwd;
    if (!traceCwd) {
      setTranscript(null);
      setTranscriptLoading(false);
      return;
    }
    const cacheKey = `${traceCwd}::${traceKeyOf(activeTrace)}::${activeTrace.sessionId}`;
    const cached = transcriptCacheRef.current.get(cacheKey);
    if (cached) {
      setTranscript(cached);
      setTranscriptLoading(false);
      return;
    }
    let cancelled = false;
    setTranscriptLoading(true);
    setTranscript(null);
    const api = getDesktopClient();
    if (typeof api.observabilityTraceTranscript !== "function") {
      setTranscriptLoading(false);
      return;
    }
    void api
      .observabilityTraceTranscript({
        cwd: traceCwd,
        sessionId: activeTrace.sessionId,
        startedAt: activeTrace.startedAt,
        endedAt: activeTrace.endedAt,
        objective: activeTrace.objective,
        ...(activeTrace.entryIds && activeTrace.entryIds.length > 0
          ? { entryIds: activeTrace.entryIds }
          : {})
      })
      .then((res) => {
        if (cancelled) return;
        transcriptCacheRef.current.set(cacheKey, res);
        setTranscript(res);
      })
      .catch(() => {
        if (!cancelled) {
          setTranscript({
            found: false,
            sessionId: activeTrace.sessionId!,
            messages: [],
            toolIoByCallId: {}
          });
        }
      })
      .finally(() => {
        if (!cancelled) setTranscriptLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTrace, cwd, data?.generatedAt]);

  useEffect(() => {
    setExpandedExchangeIds({});
    setShowFullContextByExchange({});
    setShowFullContextByStep({});
    if (!activeTrace?.traceId) {
      setPayloads(null);
      setPayloadsLoading(false);
      return;
    }
    const traceCwd = activeTrace.projectCwd || cwd;
    if (!traceCwd) {
      setPayloads(null);
      setPayloadsLoading(false);
      return;
    }
    const cacheKey = `${traceCwd}::${traceKeyOf(activeTrace)}::${activeTrace.sessionId ?? ""}::${activeTrace.startedAt}::${activeTrace.endedAt}`;
    const cached = payloadsCacheRef.current.get(cacheKey);
    if (cached) {
      setPayloads(cached);
      setPayloadsLoading(false);
      return;
    }
    const api = getDesktopClient();
    if (typeof api.observabilityTracePayloads !== "function") {
      setPayloadsLoading(false);
      return;
    }
    let cancelled = false;
    setPayloadsLoading(true);
    setPayloads(null);
    void api
      .observabilityTracePayloads({
        cwd: traceCwd,
        traceId: activeTrace.traceId,
        ...(activeTrace.sessionId ? { sessionId: activeTrace.sessionId } : {}),
        startedAt: activeTrace.startedAt,
        endedAt: activeTrace.endedAt
      })
      .then((res) => {
        if (cancelled) return;
        payloadsCacheRef.current.set(cacheKey, res);
        setPayloads(res);
      })
      .catch(() => {
        if (!cancelled) {
          setPayloads({
            found: false,
            traceId: activeTrace.traceId,
            systemPrompts: {},
            exchanges: []
          });
        }
      })
      .finally(() => {
        if (!cancelled) setPayloadsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTrace, cwd, data?.generatedAt]);

  useEffect(() => {
    setDeepAiLoading(false);
    setDeepAiError(null);
    if (!activeTrace) {
      activeAnalysisKeyRef.current = "";
      setAnalysis(null);
      setAnalysisLoading(false);
      setAnalysisError(null);
      return;
    }
    const traceCwd = activeTrace.projectCwd || cwd;
    if (!traceCwd) {
      activeAnalysisKeyRef.current = "";
      setAnalysis(null);
      setAnalysisLoading(false);
      setAnalysisError(null);
      return;
    }
    const traceId = traceKeyOf(activeTrace);
    const cacheKey = `${traceCwd}::${traceId}`;
    activeAnalysisKeyRef.current = cacheKey;
    const cached = analysisCacheRef.current.get(cacheKey);
    if (cached) {
      setAnalysis(cached);
      setAnalysisLoading(false);
      setAnalysisError(null);
      return;
    }
    const api = getDesktopClient();
    if (typeof api.observabilityTraceAnalyze !== "function") {
      setAnalysis(null);
      setAnalysisLoading(false);
      setAnalysisError(null);
      return;
    }
    let cancelled = false;
    setAnalysisLoading(true);
    setAnalysisError(null);
    setAnalysis(null);
    void api
      .observabilityTraceAnalyze({
        cwd: traceCwd,
        traceId,
        deepAi: false
      })
      .then((res) => {
        if (cancelled) return;
        analysisCacheRef.current.set(cacheKey, res);
        setAnalysis(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setAnalysisError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setAnalysisLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTrace, cwd, data?.generatedAt]);

  const compareTrace = useMemo(() => {
    if (!compareTraceId) return null;
    return traces.find((item) => traceKeyOf(item) === compareTraceId || item.traceId === compareTraceId) ?? null;
  }, [compareTraceId, traces]);

  const activeDiff: TraceDiffSummary | null = useMemo(() => {
    if (activeTrace && compareTrace && traceKeyOf(activeTrace) !== traceKeyOf(compareTrace)) {
      return computeClientDiff(activeTrace, compareTrace);
    }
    if (
      replayResult?.diff &&
      activeTrace &&
      (replayResult.baselineTraceId === traceKeyOf(activeTrace) ||
        replayResult.baselineTraceId === activeTrace.traceId)
    ) {
      return replayResult.diff;
    }
    return null;
  }, [activeTrace, compareTrace, replayResult]);

  const visibleSteps = useMemo(() => {
    if (!activeTrace) return [];
    const list = showAllSteps ? activeTrace.steps : activeTrace.steps.filter(isKeyStep);
    return list.length > 0 ? list : activeTrace.steps;
  }, [activeTrace, showAllSteps]);

  const maxStepDurationMs = useMemo(() => {
    let max = 0;
    for (const s of visibleSteps) {
      if (typeof s.durationMs === "number" && s.durationMs > max) max = s.durationMs;
    }
    return max;
  }, [visibleSteps]);

  const turnOutputByStepId = useMemo(() => {
    const map = new Map<string, TraceTranscriptTurnOutput>();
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
  }, [activeTrace, transcript]);

  const payloadSummary = useMemo(() => {
    const exchanges = payloads?.found ? payloads.exchanges : [];
    const effectiveMode =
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
  }, [payloads]);

  const exchangeByStepId = useMemo(() => {
    const map = new Map<string, { exchange: TraceLlmExchange; callIndex: number }>();
    if (!activeTrace || !payloads?.found || payloads.exchanges.length === 0) {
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
  }, [activeTrace, payloads]);

  const regressions = casesOverride ?? data?.regressions ?? [];

  const resolveFullPromptFor = (trace: TraceRunSummary): string => {
    if (
      activeTrace &&
      traceKeyOf(trace) === traceKeyOf(activeTrace) &&
      transcript?.userPrompt?.trim()
    ) {
      return transcript.userPrompt;
    }
    return trace.objective;
  };

  const openReplayFor = (trace: TraceRunSummary, customPrompt?: string) => {
    setSelectedTraceId(traceKeyOf(trace));
    setReplayPrompt(customPrompt ?? resolveFullPromptFor(trace));
    if (!replayModelKey && models[0]) {
      setReplayModelKey(`${models[0].provider}::${models[0].id}`);
    }
    setReplayError(null);
    setReplayOpen(true);
  };

  const openSaveCaseFor = (trace: TraceRunSummary) => {
    const fullPrompt = resolveFullPromptFor(trace);
    const titleBase = fullPrompt.replace(/\s+/g, " ").trim();
    setCaseName((titleBase || trace.objective).slice(0, 64));
    setCasePrompt(fullPrompt);
    setCaseNotes(trace.failureSummary ?? "");
    setCaseError(null);
    setSaveCaseOpen(true);
  };

  const handleRunDeepAiAnalysis = async () => {
    if (!activeTrace || deepAiLoading) return;
    const traceCwd = activeTrace.projectCwd || cwd;
    if (!traceCwd) return;
    const api = getDesktopClient();
    if (typeof api.observabilityTraceAnalyze !== "function") return;
    const traceId = traceKeyOf(activeTrace);
    const targetKey = `${traceCwd}::${traceId}`;
    setDeepAiLoading(true);
    setDeepAiError(null);
    try {
      const res = await api.observabilityTraceAnalyze({
        cwd: traceCwd,
        traceId,
        deepAi: true
      });
      analysisCacheRef.current.set(targetKey, res);
      if (activeAnalysisKeyRef.current === targetKey) {
        setAnalysis(res);
      }
    } catch (err) {
      if (activeAnalysisKeyRef.current === targetKey) {
        setDeepAiError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (activeAnalysisKeyRef.current === targetKey) {
        setDeepAiLoading(false);
      }
    }
  };

  const handleExpandFindingSteps = (stepIds: string[]) => {
    if (!activeTrace || stepIds.length === 0) return;
    const visibleIdSet = new Set(visibleSteps.map((s) => s.id));
    if (stepIds.some((id) => !visibleIdSet.has(id))) {
      setShowAllSteps(true);
    }
    setExpandedStepIds((prev) => {
      const next = { ...prev };
      for (const id of stepIds) next[id] = true;
      return next;
    });
  };

  const handleToggleCaseSnapshot = async (item: TraceRegressionCase) => {
    const currentlyOpen = Boolean(expandedSnapshots[item.id]);
    if (currentlyOpen) {
      setExpandedSnapshots((prev) => ({ ...prev, [item.id]: false }));
      return;
    }
    setExpandedSnapshots((prev) => ({ ...prev, [item.id]: true }));
    if (
      Object.prototype.hasOwnProperty.call(snapshotDataByCaseId, item.id) &&
      snapshotDataByCaseId[item.id] !== undefined
    ) {
      return;
    }
    const targetCaseCwd = item.projectCwd || cwd;
    if (!targetCaseCwd) return;
    const api = getDesktopClient();
    if (typeof api.observabilityRegressionSnapshotGet !== "function") return;
    setSnapshotLoadingByCaseId((prev) => ({ ...prev, [item.id]: true }));
    setSnapshotErrorByCaseId((prev) => ({ ...prev, [item.id]: null }));
    try {
      const snap = await api.observabilityRegressionSnapshotGet({
        cwd: targetCaseCwd,
        caseId: item.id
      });
      setSnapshotDataByCaseId((prev) => ({ ...prev, [item.id]: snap }));
    } catch (err) {
      setSnapshotErrorByCaseId((prev) => ({
        ...prev,
        [item.id]: err instanceof Error ? err.message : String(err)
      }));
    } finally {
      setSnapshotLoadingByCaseId((prev) => ({ ...prev, [item.id]: false }));
    }
  };

  const handleOpenPrivacyTab = (projectCwd?: string) => {
    if (onOpenPrivacySettings) {
      onOpenPrivacySettings(projectCwd);
    } else {
      onOpenOtlpForTrace("", projectCwd);
    }
  };

  const handleRunReplay = async (e: React.FormEvent) => {
    e.preventDefault();
    const prompt = replayPrompt.trim();
    if (!cwd || !prompt || replaying) return;
    setReplaying(true);
    setReplayError(null);
    try {
      const targetTraceCwd = activeTrace?.projectCwd || cwd;
      const [provider, model] = replayModelKey ? replayModelKey.split("::") : ["", ""];
      const res = await getDesktopClient().observabilityTraceReplay({
        cwd: targetTraceCwd,
        ...(activeTrace ? { baselineTraceId: traceKeyOf(activeTrace) } : {}),
        prompt,
        ...(provider && model ? { provider, model } : {}),
        permissionMode: replayPermission
      });
      setReplayResult(res);
      if (!res.ok && res.error) setReplayError(res.error);
      if (res.newTraceId && activeTrace && res.newTraceId !== activeTrace.traceId) {
        setCompareTraceId(res.newTraceId);
      }
      await onRefresh();
    } catch (err) {
      setReplayError(err instanceof Error ? err.message : String(err));
    } finally {
      setReplaying(false);
    }
  };

  const handleSaveCase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cwd || !activeTrace || savingCase) return;
    const trimmedName = caseName.trim();
    const trimmedPrompt = casePrompt.trim();
    if (!trimmedName || !trimmedPrompt) {
      setCaseError(ot("obs.cases.missingFields"));
      return;
    }
    setSavingCase(true);
    setCaseError(null);
    try {
      const targetTraceCwd = activeTrace.projectCwd || cwd;
      const updated = await getDesktopClient().observabilityRegressionSave({
        cwd: targetTraceCwd,
        traceId: traceKeyOf(activeTrace),
        name: trimmedName,
        prompt: trimmedPrompt,
        expectedMaxFailures: 0,
        ...(caseNotes.trim() ? { notes: caseNotes.trim() } : {})
      });
      if ((data?.projectCount ?? 1) > 1) {
        await onRefresh();
      } else {
        setCasesOverride(updated);
      }
      setSaveCaseOpen(false);
    } catch (err) {
      setCaseError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingCase(false);
    }
  };

  const handleDeleteCase = async (id: string, projectCwd?: string) => {
    const targetCaseCwd = projectCwd || cwd;
    if (!targetCaseCwd) return;
    try {
      const updated = await getDesktopClient().observabilityRegressionDelete({ cwd: targetCaseCwd, id });
      setExpandedSnapshots((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setSnapshotDataByCaseId((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      if ((data?.projectCount ?? 1) > 1) {
        await onRefresh();
      } else {
        setCasesOverride(updated);
      }
    } catch (err) {
      setCaseError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyTraceId = async (traceId: string) => {
    try {
      await navigator.clipboard.writeText(traceId);
      setCopiedTraceId(true);
      window.setTimeout(() => setCopiedTraceId(false), 1500);
    } catch {
      // catch-ok: 剪贴板 API 权限受限或不可用时静默忽略，不影响 Trace 查看
    }
  };

  const handleOpenSession = (sessionId: string) => {
    const matched = sessionById.get(sessionId);
    if (!matched) return;
    setSidebarView("sessions");
    void selectSession(matched);
  };

  const m = data?.metrics;
  const cacheRatePct =
    m && m.usage.inputTokens + m.usage.cacheReadTokens > 0
      ? Math.round((m.usage.cacheReadTokens / (m.usage.inputTokens + m.usage.cacheReadTokens)) * 100)
      : null;

  const issueCount = useMemo(() => traces.filter((item) => item.status !== "ok").length, [traces]);
  const slowCount = useMemo(
    () => traces.filter((item) => item.slowToolCalls > 0 || item.durationMs >= 1000).length,
    [traces]
  );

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
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
          <div className="text-[11px] text-[var(--text-muted)]">{ot("obs.kpi.toolSuccess")}</div>
          <div
            className={`tabular-nums mt-1 font-mono text-[18px] font-semibold ${
              m?.toolSuccessRate !== null && m?.toolSuccessRate !== undefined && m.toolSuccessRate < 1
                ? "text-[var(--status-warn)]"
                : "text-[var(--status-ok)]"
            }`}
          >
            {m?.toolSuccessRate !== null && m?.toolSuccessRate !== undefined
              ? `${Math.round(m.toolSuccessRate * 100)}%`
              : "N/A"}
          </div>
          <div className="tabular-nums mt-0.5 text-[11px] text-[var(--text-muted)]">
            {ot("obs.kpi.toolBreakdown", {
              calls: m?.toolCalls ?? 0,
              errors: m?.toolErrors ?? 0
            })}
          </div>
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
          <div className="text-[11px] text-[var(--text-muted)]">{ot("obs.kpi.latency")}</div>
          <div className="tabular-nums mt-1 font-mono text-[18px] font-semibold text-[var(--text-primary)]">
            {formatDuration(m?.p95ToolLatencyMs)}
          </div>
          <div className="tabular-nums mt-0.5 text-[11px] text-[var(--text-muted)]">
            {ot("obs.kpi.avgLatency", { avg: formatDuration(m?.avgToolLatencyMs) })}
          </div>
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
          <div className="text-[11px] text-[var(--text-muted)]">{ot("obs.kpi.tokens")}</div>
          <div className="tabular-nums mt-1 font-mono text-[18px] font-semibold text-[var(--text-primary)]">
            {formatTokens(m?.usage.totalTokens)}
          </div>
          <div className="tabular-nums mt-0.5 text-[11px] text-[var(--text-muted)]">
            {cacheRatePct !== null
              ? ot("obs.kpi.cacheHit", { pct: cacheRatePct })
              : ot("obs.kpi.llmCalls", { count: m?.llmCalls ?? 0 })}
          </div>
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
          <div className="text-[11px] text-[var(--text-muted)]">{ot("obs.kpi.cost")}</div>
          <div className="tabular-nums mt-1 font-mono text-[18px] font-semibold text-[var(--text-primary)]">
            {formatCost(m?.costUsd)}
          </div>
          <div className="tabular-nums mt-0.5 text-[11px] text-[var(--text-muted)]">
            {ot("obs.kpi.eventsCount", { count: m?.totalEvents ?? 0 })}
          </div>
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
          <div className="text-[11px] text-[var(--text-muted)]">{ot("obs.kpi.prefix")}</div>
          <div className="tabular-nums mt-1 font-mono text-[18px] font-semibold text-[var(--accent-primary)]">
            {m?.prefixStability.avgRatio !== null && m?.prefixStability.avgRatio !== undefined
              ? `${Math.round(m.prefixStability.avgRatio * 100)}%`
              : "N/A"}
          </div>
          <div className="tabular-nums mt-0.5 text-[11px] text-[var(--text-muted)]">
            {ot("obs.kpi.samplesCount", { count: m?.prefixStability.samples ?? 0 })}
          </div>
        </div>

        <button
          type="button"
          onClick={() => onOpenOtlpForTrace(activeTrace?.traceId ?? "")}
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 text-left transition-colors hover:border-[var(--accent-primary)]/50 hover:bg-[var(--bg-elevated)]"
        >
          <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
            <span>OTel / OTLP</span>
            <Radio
              className={`h-3.5 w-3.5 ${
                data?.otlp.active ? "text-[var(--status-ok)]" : "text-[var(--text-muted)]"
              }`}
            />
          </div>
          <div
            className={`mt-1 font-mono text-[15px] font-semibold ${
              data?.otlp.active ? "text-[var(--status-ok)]" : "text-[var(--text-secondary)]"
            }`}
          >
            {data?.otlp.active ? ot("obs.otlp.badgeActive") : ot("obs.otlp.badgeLocal")}
          </div>
          <div className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--text-muted)]">
            {data?.otlp.tracesOrigin || ot("obs.otlp.configureHint")}
          </div>
        </button>
      </div>

      {/* 主工作区：左历史 Trace 列表 + 右逐步时间线与重跑对比 */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* 左侧历史 Trace 列表 */}
        <section className="flex flex-col rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 lg:col-span-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
              {ot("obs.traces.listTitle")}
            </h2>
            <span className="tabular-nums font-mono text-[11px] text-[var(--text-muted)]">
              {filteredTraces.length}/{traces.length}
            </span>
          </div>

          <div className="relative mb-2.5">
            <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-[var(--text-muted)]" />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={ot("obs.traces.searchPlaceholder")}
              aria-label={ot("obs.traces.searchPlaceholder")}
              className="h-8.5 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-8.5 text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
            />
          </div>

          <div className="mb-3 flex flex-wrap gap-1">
            {(
              [
                { id: "all", label: ot("obs.traces.filterAll"), count: traces.length },
                { id: "issues", label: ot("obs.traces.filterIssues"), count: issueCount },
                { id: "slow", label: ot("obs.traces.filterSlow"), count: slowCount }
              ] as const
            ).map((pill) => (
              <button
                key={pill.id}
                type="button"
                data-testid={`obs-filter-${pill.id}`}
                onClick={() => setFilterKind(pill.id)}
                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  filterKind === pill.id
                    ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                    : "border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <span>{pill.label}</span>
                <span className="tabular-nums font-mono text-[10px] opacity-80">{pill.count}</span>
              </button>
            ))}
          </div>

          {loading && traces.length === 0 ? (
            <div className="flex flex-1 items-center justify-center py-14 text-[12px] text-[var(--text-muted)]">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              <span>{t("common.loading")}</span>
            </div>
          ) : filteredTraces.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-12 text-center text-[12px] text-[var(--text-muted)]">
              <Activity className="mb-2 h-6 w-6 opacity-60" />
              <span>{traces.length === 0 ? ot("obs.traces.emptyAll") : ot("obs.traces.emptyFiltered")}</span>
            </div>
          ) : (
            <div className="max-h-[540px] space-y-2 overflow-y-auto pr-0.5">
              {filteredTraces.slice(0, visibleCount).map((item) => {
                const itemKey = traceKeyOf(item);
                const selected = activeTrace ? traceKeyOf(activeTrace) === itemKey : false;
                const isCompareTarget = compareTraceId === itemKey;
                const showProjectTag = (data?.projectCount ?? 1) > 1 && Boolean(item.projectName);
                return (
                  <div
                    key={itemKey}
                    data-testid={`obs-trace-row-${itemKey}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedTraceId(itemKey)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedTraceId(itemKey);
                      }
                    }}
                    className={`cursor-pointer rounded-xl border p-3 transition-all ${
                      selected
                        ? "border-[var(--accent-primary)] bg-[var(--bg-active)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="line-clamp-2 text-[12.5px] font-medium text-[var(--text-primary)]">
                        {item.objective}
                      </span>
                      <span
                        className={`shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[10px] font-medium ${statusTone(item.status)}`}
                      >
                        {ot(`obs.status.${item.status}`)}
                      </span>
                    </div>

                    <div className="tabular-nums mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                      {showProjectTag && (
                        <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.25 text-[10px] text-[var(--accent-primary)]">
                          {item.projectName}
                        </span>
                      )}
                      <span>{formatShortTime(item.endedAt)}</span>
                      <span>·</span>
                      <span>{formatDuration(item.durationMs)}</span>
                      <span>·</span>
                      <span>{ot("obs.traces.toolsShort", { count: item.toolCalls })}</span>
                      {item.toolErrors > 0 && (
                        <span className="text-[var(--status-danger)]">
                          {ot("obs.traces.errorsShort", { count: item.toolErrors })}
                        </span>
                      )}
                      {item.costUsd > 0 && <span>· {formatCost(item.costUsd)}</span>}
                    </div>

                    <div className="mt-2 flex items-center justify-between gap-2">
                      <span className="max-w-[160px] truncate rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {item.model || item.provider || item.traceId.slice(0, 12)}
                      </span>
                      {activeTrace && traceKeyOf(activeTrace) !== itemKey && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCompareTraceId(isCompareTarget ? null : itemKey);
                          }}
                          className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] transition-colors ${
                            isCompareTarget
                              ? "bg-[var(--accent-soft)] font-medium text-[var(--accent-primary)]"
                              : "text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          <GitCompare className="h-3 w-3" />
                          <span>{isCompareTarget ? ot("obs.diff.comparing") : ot("obs.diff.compareBtn")}</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}

              {filteredTraces.length > visibleCount && (
                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    data-testid="obs-traces-show-more"
                    onClick={() => setVisibleCount((prev) => prev + 80)}
                    className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    {ot("obs.traces.showMore", { count: filteredTraces.length - visibleCount })}
                  </button>
                  <button
                    type="button"
                    data-testid="obs-traces-show-all"
                    onClick={() => setVisibleCount(filteredTraces.length)}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    {ot("obs.traces.showAll")}
                  </button>
                </div>
              )}
            </div>
          )}
        </section>

        {/* 右侧 Trace 详情、重跑回归、Diff 与 Span 时间线 */}
        <section className="space-y-4 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 lg:col-span-8">
          {!activeTrace ? (
            <div className="flex h-full min-h-[320px] flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] text-center text-[13px] text-[var(--text-muted)]">
              <Activity className="mb-2.5 h-8 w-8 opacity-50" />
              <p>{ot("obs.traces.selectHint")}</p>
            </div>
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
                        onClick={() => void handleCopyTraceId(activeTrace.traceId)}
                        className="inline-flex items-center gap-1 rounded bg-[var(--bg-canvas)] px-1.5 py-0.5 hover:text-[var(--text-primary)]"
                      >
                        <span>trace:{activeTrace.traceId.slice(0, 14)}</span>
                        {copiedTraceId ? (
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
                      onClick={() => openReplayFor(activeTrace)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                    >
                      <Play className="h-3.5 w-3.5" />
                      <span>{ot("obs.replay.openBtn")}</span>
                    </button>
                    <button
                      type="button"
                      data-testid="obs-save-case-open-btn"
                      onClick={() => openSaveCaseFor(activeTrace)}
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
                    {activeTrace.sessionId && sessionById.has(activeTrace.sessionId) && (
                      <button
                        type="button"
                        onClick={() => handleOpenSession(activeTrace.sessionId!)}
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
                {traces.length > 1 && (
                  <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                    <GitCompare className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <span className="text-[var(--text-muted)]">{ot("obs.diff.selectLabel")}</span>
                    <select
                      aria-label={ot("obs.diff.selectLabel")}
                      value={compareTraceId ?? ""}
                      onChange={(e) => setCompareTraceId(e.target.value || null)}
                      className="h-7 max-w-xs rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    >
                      <option value="">{ot("obs.diff.noneOption")}</option>
                      {traces
                        .filter((item) => traceKeyOf(item) !== traceKeyOf(activeTrace))
                        .map((item) => (
                          <option key={traceKeyOf(item)} value={traceKeyOf(item)}>
                            [{ot(`obs.status.${item.status}`)}] {item.objective.slice(0, 36)} (
                            {item.model || item.traceId.slice(0, 8)})
                          </option>
                        ))}
                    </select>
                    {compareTraceId && (
                      <button
                        type="button"
                        onClick={() => setCompareTraceId(null)}
                        className="rounded px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        {t("common.clear")}
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* 切换模型重跑表单 */}
              {replayOpen && (
                <form
                  onSubmit={(e) => void handleRunReplay(e)}
                  data-testid="obs-replay-form"
                  className="space-y-3 rounded-xl border border-[var(--accent-primary)]/40 bg-[var(--bg-canvas)] p-4"
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
                      <Play className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                      <span>{ot("obs.replay.panelTitle")}</span>
                    </div>
                    <button
                      type="button"
                      aria-label={t("common.close")}
                      onClick={() => setReplayOpen(false)}
                      className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                        {ot("obs.replay.targetModel")}
                      </label>
                      <select
                        value={replayModelKey}
                        onChange={(e) => setReplayModelKey(e.target.value)}
                        className="h-8.5 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                      >
                        <option value="">{ot("obs.replay.defaultModelOption")}</option>
                        {models.map((item) => {
                          const key = `${item.provider}::${item.id}`;
                          return (
                            <option key={key} value={key}>
                              {item.provider} / {item.id}
                            </option>
                          );
                        })}
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                        {ot("obs.replay.permissionMode")}
                      </label>
                      <select
                        value={replayPermission}
                        onChange={(e) => setReplayPermission(e.target.value as PermissionMode)}
                        className="h-8.5 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                      >
                        <option value="plan">plan ({ot("obs.replay.permPlanHint")})</option>
                        <option value="dontAsk">dontAsk ({ot("obs.replay.permDontAskHint")})</option>
                        <option value="default">default ({ot("obs.replay.permDefaultHint")})</option>
                      </select>
                    </div>
                  </div>

                  <div>
                    <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                      {ot("obs.replay.promptLabel")}
                    </label>
                    <textarea
                      rows={3}
                      value={replayPrompt}
                      onChange={(e) => setReplayPrompt(e.target.value)}
                      placeholder={ot("obs.replay.promptPlaceholder")}
                      className="w-full resize-y rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] p-2.5 text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                  </div>

                  {replayError && (
                    <div className="rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]">
                      {replayError}
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-[var(--text-muted)]">{ot("obs.replay.safetyHint")}</span>
                    <button
                      type="submit"
                      disabled={replaying || !replayPrompt.trim()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                    >
                      {replaying ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                      <span>{replaying ? ot("obs.replay.runningBtn") : ot("obs.replay.runBtn")}</span>
                    </button>
                  </div>
                </form>
              )}

              {/* 转为回归用例表单 */}
              {saveCaseOpen && (
                <form
                  onSubmit={(e) => void handleSaveCase(e)}
                  data-testid="obs-save-case-form"
                  className="space-y-3 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] p-4"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                      {ot("obs.cases.formTitle")}
                    </span>
                    <button
                      type="button"
                      aria-label={t("common.close")}
                      onClick={() => setSaveCaseOpen(false)}
                      className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <input
                      value={caseName}
                      onChange={(e) => setCaseName(e.target.value)}
                      placeholder={ot("obs.cases.namePlaceholder")}
                      className="h-8.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    <input
                      value={caseNotes}
                      onChange={(e) => setCaseNotes(e.target.value)}
                      placeholder={ot("obs.cases.notesPlaceholder")}
                      className="h-8.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                  </div>
                  <textarea
                    rows={2}
                    value={casePrompt}
                    onChange={(e) => setCasePrompt(e.target.value)}
                    placeholder={ot("obs.replay.promptPlaceholder")}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] p-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                  />
                  {caseError && <p className="text-[11.5px] text-[var(--status-danger)]">{caseError}</p>}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] text-[var(--text-muted)]">
                      {ot("obs.cases.saveSnapshotHint")}
                    </span>
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setSaveCaseOpen(false)}
                        className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[12px] text-[var(--text-secondary)]"
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="submit"
                        disabled={savingCase}
                        className="rounded-lg bg-[var(--accent-primary)] px-3.5 py-1 text-[12px] font-medium text-[var(--accent-ink)] disabled:opacity-50"
                      >
                        {savingCase ? t("common.loading") : t("common.save")}
                      </button>
                    </div>
                  </div>
                </form>
              )}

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
                      onClick={() => void handleRunDeepAiAnalysis()}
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
                              {finding.stepIds && finding.stepIds.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => handleExpandFindingSteps(finding.stepIds!)}
                                  className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                                >
                                  {ot("obs.analysis.expandSteps", { count: finding.stepIds.length })}
                                </button>
                              )}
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
                      onClick={() => handleOpenPrivacyTab(activeTrace.projectCwd)}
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
                        onClick={() => handleOpenPrivacyTab(activeTrace.projectCwd)}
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
                      onClick={() => handleOpenPrivacyTab(activeTrace.projectCwd)}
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
          )}
        </section>
      </div>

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
                        onClick={() => void handleToggleCaseSnapshot(item)}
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
                          openReplayFor(matched, item.prompt);
                        } else {
                          setReplayPrompt(item.prompt);
                          setReplayOpen(true);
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
                      onClick={() => void handleDeleteCase(item.id, item.projectCwd)}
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
              onClick={() => void loadBench(false)}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-45"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${benchLoading ? "animate-spin" : ""}`} />
              <span>{t("evalBench.refreshBaselineBtn")}</span>
            </button>
            <button
              type="button"
              disabled={benchLoading}
              onClick={() => void loadBench(true)}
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
    </div>
  );
};
