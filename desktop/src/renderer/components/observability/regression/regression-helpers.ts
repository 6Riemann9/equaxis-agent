import type {
  ObservabilityTracesResult,
  TraceDiffSummary,
  TraceReplayResult,
  TraceRunSummary,
  TraceTranscriptResult
} from "@shared/protocol";

type TraceStepItem = TraceRunSummary["steps"][number];
import {
  computeClientDiff,
  isKeyStep,
  traceKeyOf,
  type TraceFilterKind
} from "../trace-regression-helpers";

export interface SessionLabelSource {
  id: string;
  firstMessage?: string;
  name?: string;
}

export function enrichTracesWithSessions(
  rawTraces: readonly TraceRunSummary[],
  sessionById: ReadonlyMap<string, SessionLabelSource>
): TraceRunSummary[] {
  return rawTraces.map((trace) => {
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
}

export function filterTracesList(
  traces: readonly TraceRunSummary[],
  filterKind: TraceFilterKind,
  searchQuery: string
): TraceRunSummary[] {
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
}

export function countTraceCategories(traces: readonly TraceRunSummary[]): {
  issueCount: number;
  slowCount: number;
} {
  let issueCount = 0;
  let slowCount = 0;
  for (const item of traces) {
    if (item.status !== "ok") issueCount += 1;
    if (item.slowToolCalls > 0 || item.durationMs >= 1000) slowCount += 1;
  }
  return { issueCount, slowCount };
}

export function computeCacheRatePct(
  metrics: ObservabilityTracesResult["metrics"] | undefined
): number | null {
  if (!metrics) return null;
  const total = metrics.usage.inputTokens + metrics.usage.cacheReadTokens;
  if (total <= 0) return null;
  return Math.round((metrics.usage.cacheReadTokens / total) * 100);
}

export function isCrossProjectPath(targetCwd: string, currentCwd: string): boolean {
  if (!currentCwd || !targetCwd) return false;
  return targetCwd.replace(/\\/g, "/").toLowerCase() !== currentCwd.replace(/\\/g, "/").toLowerCase();
}

export function resolveFullTracePrompt(
  trace: TraceRunSummary,
  activeTrace: TraceRunSummary | null,
  transcript: TraceTranscriptResult | null
): string {
  if (
    activeTrace &&
    traceKeyOf(trace) === traceKeyOf(activeTrace) &&
    transcript?.userPrompt?.trim()
  ) {
    return transcript.userPrompt;
  }
  return trace.objective;
}

export function resolveVisibleTraceSteps(
  activeTrace: TraceRunSummary | null,
  showAllSteps: boolean
): TraceStepItem[] {
  if (!activeTrace) return [];
  const list = showAllSteps ? activeTrace.steps : activeTrace.steps.filter(isKeyStep);
  return list.length > 0 ? list : activeTrace.steps;
}

export function computeMaxStepDurationMs(steps: readonly TraceStepItem[]): number {
  let max = 0;
  for (const s of steps) {
    if (typeof s.durationMs === "number" && s.durationMs > max) max = s.durationMs;
  }
  return max;
}

export function resolveActiveTraceDiff(
  activeTrace: TraceRunSummary | null,
  compareTrace: TraceRunSummary | null,
  replayResult: TraceReplayResult | null
): TraceDiffSummary | null {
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
}
