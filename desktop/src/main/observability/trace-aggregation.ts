import crypto from "node:crypto";
import type {
  TraceDiffSummary,
  TracePathStepDiff,
  TraceRunStatus,
  TraceRunSummary,
  TraceStepItem,
  TraceTokenUsage
} from "../../shared/protocol.js";
import {
  BLOCKED_EVENTS,
  MAX_TRACES_RETURNED,
  MAX_STEPS_PER_TRACE,
  SLOW_TOOL_MS,
  type RawTelemetryEvent,
  emptyUsage,
  addUsage,
  maxUsage,
  parseTimestampMs,
  extractModelMeta,
  extractEventProjectCwd,
  buildCompactDataPreview,
  computeSpanDepthMap,
  normalizeCompareCwd
} from "./shared.js";
import { buildAnonTraceOwnershipMap, buildSessionOwnershipMap } from "./ownership.js";

import { findTraceRunById } from "../../shared/observability-id.js";
export { findTraceRunById };

// 仅真实的用户新输入 / 新请求视为新一轮对话开始；agent_start 在自动重试或可靠性续跑中会复发，不可作为切分点
const RUN_START_EVENTS = new Set(["input", "agent_requested"]);
// 仅 agent_settled 表示整轮对话彻底结束；agent_end 在自动重试（退避重连）或续跑中间也会触发，不可提前截断
const RUN_CLOSE_EVENTS = new Set(["agent_settled"]);
const TASK_LIFECYCLE_EVENTS = new Set(["agent_start", "agent_end", "abort_requested"]);
const RUN_EXECUTION_EVENTS = new Set([
  "turn_start",
  "turn_end",
  "provider_request",
  "provider_response",
  "after_provider_response",
  "llm_response",
  "tool_exec_start",
  "tool_exec_end",
  "tool_execution_end",
  "tool_result",
  "tool_allowed",
  "tool_blocked"
]);

function splitSessionStreamIntoRuns(
  items: Array<{ seq: number; ev: RawTelemetryEvent }>
): Array<Array<{ seq: number; ev: RawTelemetryEvent }>> {
  const runs: Array<Array<{ seq: number; ev: RawTelemetryEvent }>> = [];
  let current: Array<{ seq: number; ev: RawTelemetryEvent }> = [];
  let currentHasExecution = false;
  let currentClosed = false;
  let currentObjective = "";

  const startNewRun = () => {
    if (current.length > 0) runs.push(current);
    current = [];
    currentHasExecution = false;
    currentClosed = false;
    currentObjective = "";
  };

  for (const item of items) {
    const ev = item.ev;
    const evName = String(ev.event ?? "");
    const data = ev.data && typeof ev.data === "object" ? ev.data : {};
    const missionObj =
      typeof data.mission?.objective === "string" ? data.mission.objective.trim() : "";

    const isRunStartEvent = RUN_START_EVENTS.has(evName);
    const isRunCloseEvent = RUN_CLOSE_EVENTS.has(evName);
    const isTaskLifecycleEvent = TASK_LIFECYCLE_EVENTS.has(evName);
    const isExecutionEvent = RUN_EXECUTION_EVENTS.has(evName);
    const isErrorLike =
      ev.level === "error" || ev.status === "error" || ev.status === "blocked" || data.isError === true;

    if (isRunStartEvent && currentHasExecution) {
      startNewRun();
    } else if (currentClosed && (isExecutionEvent || evName === "agent_start")) {
      startNewRun();
    } else if (
      missionObj &&
      currentObjective &&
      missionObj !== currentObjective &&
      currentHasExecution
    ) {
      startNewRun();
    } else if (
      currentClosed &&
      !isRunStartEvent &&
      !isRunCloseEvent &&
      !isExecutionEvent &&
      !isTaskLifecycleEvent &&
      !isErrorLike
    ) {
      // 忽略任务已彻底结束（agent_settled）后的后台例行事件（如 session_shutdown / memory_dream_auto），避免拉长任务耗时
      continue;
    }

    current.push(item);

    if (missionObj) currentObjective = missionObj;
    if (isExecutionEvent || isErrorLike) {
      currentHasExecution = true;
    }
    if (isRunCloseEvent && currentHasExecution) {
      currentClosed = true;
    }
  }

  if (current.length > 0) runs.push(current);
  return runs;
}

function splitTraceIntoRuns(
  items: Array<{ seq: number; ev: RawTelemetryEvent }>
): Array<Array<{ seq: number; ev: RawTelemetryEvent }>> {
  // 先按 sessionId 分组，防止 Swarm 并发 Worker 与 Coordinator 交错把同一任务切碎
  let primarySessionId = "";
  for (const { ev } of items) {
    const sid = typeof ev.sessionId === "string" ? ev.sessionId.trim() : "";
    if (sid) {
      primarySessionId = sid;
      break;
    }
  }
  const bySession = new Map<string, Array<{ seq: number; ev: RawTelemetryEvent }>>();
  for (const item of items) {
    const rawSid = typeof item.ev.sessionId === "string" ? item.ev.sessionId.trim() : "";
    const key = rawSid || primarySessionId || "__default__";
    let list = bySession.get(key);
    if (!list) {
      list = [];
      bySession.set(key, list);
    }
    list.push(item);
  }

  const runs: Array<Array<{ seq: number; ev: RawTelemetryEvent }>> = [];
  for (const stream of bySession.values()) {
    runs.push(...splitSessionStreamIntoRuns(stream));
  }
  runs.sort((a, b) => (a[0]?.seq ?? 0) - (b[0]?.seq ?? 0));
  return runs;
}

function deriveStableRunAnchor(items: Array<{ seq: number; ev: RawTelemetryEvent }>): string {
  const first = items[0]?.ev;
  if (!first || typeof first !== "object") return "h:empty";
  const data = first.data && typeof first.data === "object" ? first.data : {};

  // 严格仅读取该轮次物理首事件的不变量确定主锚点，杜绝后续事件追加导致 e:/s: 升级漂移
  const firstSpanId =
    (typeof first.spanId === "string" && first.spanId.trim()) ||
    (typeof data.spanId === "string" && data.spanId.trim()) ||
    "";
  if (firstSpanId) return `s:${firstSpanId}`;

  const firstEntryId =
    (typeof data.messageEntryId === "string" && data.messageEntryId.trim()) ||
    (typeof data.compactionEntryId === "string" && data.compactionEntryId.trim()) ||
    "";
  if (firstEntryId) return `e:${firstEntryId}`;

  const firstSessionId = typeof first.sessionId === "string" ? first.sessionId.trim() : "";
  const firstTs = typeof first.timestamp === "string" ? first.timestamp.trim() : "";
  const firstEventName = String(first.event ?? "");
  const firstPromptHint =
    typeof data.text === "string"
      ? data.text.trim().slice(0, 64)
      : typeof data.prompt === "string"
        ? data.prompt.trim().slice(0, 64)
        : "";

  const digest = crypto
    .createHash("sha256")
    .update(`${firstSessionId}\n${firstTs}\n${firstEventName}\n${firstPromptHint}`)
    .digest("hex")
    .slice(0, 8);
  return `h:${digest}`;
}

function deriveRunCollisionHash(
  items: Array<{ seq: number; ev: RawTelemetryEvent }>,
  disambigSalt = 0
): string {
  const first = items[0]?.ev;
  const data = first?.data && typeof first.data === "object" ? first.data : {};
  const sig = [
    typeof first?.timestamp === "string" ? first.timestamp.trim() : "",
    String(first?.event ?? ""),
    typeof first?.sessionId === "string" ? first.sessionId.trim() : "",
    typeof data.messageEntryId === "string" ? data.messageEntryId.trim() : "",
    typeof data.text === "string" ? data.text.trim().slice(0, 64) : "",
    typeof data.prompt === "string" ? data.prompt.trim().slice(0, 64) : "",
    disambigSalt > 0 ? String(disambigSalt) : ""
  ].join("\n");
  return crypto.createHash("sha256").update(sig).digest("hex").slice(0, 6);
}

function deriveFullRunContentHash(
  items: Array<{ seq: number; ev: RawTelemetryEvent }>,
  disambigSalt = 0
): string {
  const parts: string[] = [];
  for (const { ev } of items) {
    const d = ev?.data && typeof ev.data === "object" ? ev.data : {};
    const mission = d.mission && typeof d.mission === "object" ? d.mission : {};
    const modelMeta = extractModelMeta(d);
    parts.push(
      [
        typeof ev?.timestamp === "string" ? ev.timestamp.trim() : "",
        String(ev?.event ?? ""),
        String(ev?.kind ?? ""),
        String(ev?.status ?? ""),
        typeof ev?.sessionId === "string" ? ev.sessionId.trim() : "",
        typeof ev?.spanId === "string" ? ev.spanId.trim() : "",
        typeof ev?.parentSpanId === "string" ? ev.parentSpanId.trim() : "",
        typeof d.messageEntryId === "string" ? d.messageEntryId.trim() : "",
        typeof d.compactionEntryId === "string" ? d.compactionEntryId.trim() : "",
        typeof d.text === "string" ? d.text.trim() : "",
        typeof d.prompt === "string" ? d.prompt.trim() : "",
        typeof d.objective === "string" ? d.objective.trim() : "",
        typeof mission.objective === "string" ? mission.objective.trim() : "",
        typeof mission.status === "string" ? mission.status.trim() : "",
        typeof d.toolName === "string" ? d.toolName.trim() : "",
        typeof d.toolCallId === "string" ? d.toolCallId.trim() : "",
        typeof d.reason === "string" ? d.reason.trim() : "",
        typeof d.error === "string" ? d.error.trim() : "",
        typeof d.message === "string" ? d.message.trim() : "",
        typeof d.turnIndex === "number" ? String(d.turnIndex) : "",
        modelMeta.provider ?? "",
        modelMeta.model ?? ""
      ].join("\u0000")
    );
  }
  if (disambigSalt > 0) parts.push(`salt:${disambigSalt}`);
  return crypto.createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 6);
}

/**
 * 纯函数将 JSONL 遥测事件聚合为按「单次任务执行」切分的历史摘要、逐步时间线与工具执行路径。
 */
export function aggregateTracesFromEvents(
  events: RawTelemetryEvent[] = [],
  opts?: { maxReturned?: number }
): TraceRunSummary[] {
  const buckets = new Map<string, Array<{ seq: number; ev: RawTelemetryEvent }>>();
  const sessionOwnershipMap = buildSessionOwnershipMap(events);
  const anonTraceOwnershipMap = buildAnonTraceOwnershipMap(events);
  let seq = 0;

  for (const raw of events) {
    seq += 1;
    if (!raw || typeof raw !== "object") continue;
    const traceId = typeof raw.traceId === "string" ? raw.traceId.trim() : "";
    const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
    const key = traceId || (sessionId ? `session:${sessionId}` : "");
    if (!key) continue;
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push({ seq, ev: raw });
  }

  const summaries: TraceRunSummary[] = [];
  const prevCumulativeBySession = new Map<string, { costUsd: number; usage: TraceTokenUsage }>();

  for (const [traceId, allItems] of buckets.entries()) {
    const runGroups = splitTraceIntoRuns(allItems);
    const groupMeta = runGroups.map((items) => {
      const baseAnchor = deriveStableRunAnchor(items);
      const baseRunId = `${traceId}@${baseAnchor}`;
      const firstFp = deriveRunCollisionHash(items, 0);
      return {
        items,
        baseAnchor,
        baseRunId,
        firstFp,
        firstKey: `${baseAnchor}\n${firstFp}`
      };
    });
    const firstKeyCounts = new Map<string, number>();
    const baseAnchorCounts = new Map<string, number>();
    for (const gm of groupMeta) {
      firstKeyCounts.set(gm.firstKey, (firstKeyCounts.get(gm.firstKey) ?? 0) + 1);
      baseAnchorCounts.set(gm.baseAnchor, (baseAnchorCounts.get(gm.baseAnchor) ?? 0) + 1);
    }

    const usedRunIds = new Set<string>();
    const traceSummaries: TraceRunSummary[] = [];
    const baseAnchorByRunId = new Map<string, string>();

    for (let runIdx = 0; runIdx < groupMeta.length; runIdx += 1) {
      const gm = groupMeta[runIdx];
      const { items, baseAnchor, baseRunId, firstFp, firstKey } = gm;
      const isFirstFpCollision = (firstKeyCounts.get(firstKey) ?? 0) > 1;
      const isBaseAnchorCollision = (baseAnchorCounts.get(baseAnchor) ?? 0) > 1;

      let runId: string;
      if (isFirstFpCollision) {
        // 首事件指纹发生碰撞的轮次组改用整轮内容摘要 ~c:<6hex>，且绝不输出共享兼容别名
        let salt = 0;
        runId = `${baseRunId}~c:${deriveFullRunContentHash(items, salt)}`;
        while (usedRunIds.has(runId)) {
          salt += 1;
          runId = `${baseRunId}~c:${deriveFullRunContentHash(items, salt)}`;
        }
      } else {
        // 非 h: 锚点统一绑定首事件 6 位内容指纹，杜绝碰撞前序轮次被日志轮转淘汰后后续轮次接管其主锚点
        runId = baseAnchor.startsWith("h:") ? baseRunId : `${baseRunId}~${firstFp}`;
        if (usedRunIds.has(runId)) {
          let salt = 0;
          let candidateId = `${baseRunId}~${deriveRunCollisionHash(items, salt)}`;
          while (usedRunIds.has(candidateId)) {
            salt += 1;
            candidateId = `${baseRunId}~${deriveRunCollisionHash(items, salt)}`;
          }
          runId = candidateId;
        }
      }
      usedRunIds.add(runId);
      baseAnchorByRunId.set(runId, baseAnchor);

      const rawEvents = items.map((entry) => entry.ev);
      const depthBySpan = computeSpanDepthMap(rawEvents);
      let firstAnySpanId = "";
      let firstExecutionSpanId = "";
      for (const rawEv of rawEvents) {
        const d = rawEv?.data && typeof rawEv.data === "object" ? rawEv.data : {};
        const evName = String(rawEv?.event ?? "");
        const sid =
          (typeof rawEv?.spanId === "string" && rawEv.spanId.trim()) ||
          (typeof d.spanId === "string" && d.spanId.trim()) ||
          "";
        if (!sid) continue;
        if (!firstAnySpanId) firstAnySpanId = sid;
        if (
          !firstExecutionSpanId &&
          (RUN_EXECUTION_EVENTS.has(evName) || evName === "agent_start" || evName === "agent_end")
        ) {
          firstExecutionSpanId = sid;
        }
        if (firstAnySpanId && firstExecutionSpanId) break;
      }
      const legacySet = new Set<string>();
      if (!isFirstFpCollision) {
        if (!baseAnchor.startsWith("h:") && !isBaseAnchorCollision && baseRunId !== runId) {
          legacySet.add(baseRunId);
        }
        const fullRunHashAlias = `${baseRunId}~c:${deriveFullRunContentHash(items, 0)}`;
        if (fullRunHashAlias !== runId) {
          legacySet.add(fullRunHashAlias);
        }
        if (baseAnchor.startsWith("h:")) {
          if (firstAnySpanId) {
            const anySpanAlias = `${traceId}@s:${firstAnySpanId}`;
            if (anySpanAlias !== runId) legacySet.add(anySpanAlias);
          }
          if (firstExecutionSpanId) {
            const execSpanAlias = `${traceId}@s:${firstExecutionSpanId}`;
            if (execSpanAlias !== runId) legacySet.add(execSpanAlias);
          }
        }
      }
      const legacyRunIds = legacySet.size > 0 ? [...legacySet] : undefined;

      let sessionId: string | undefined;
      let runProjectCwd: string | undefined;
      let hasConflictingSession = false;
      const distinctRunCwdNorms = new Set<string>();
      let objective = "";
      let provider: string | undefined;
      let model: string | undefined;
      let startedAt = "";
      let endedAt = "";
      let startedAtMs = Number.POSITIVE_INFINITY;
      let execStartedAt = "";
      let execStartedAtMs = Number.POSITIVE_INFINITY;
      let endedAtMs = 0;
      let turnCount = 0;
      let llmCalls = 0;
      let turnEndCalls = 0;
      let blockedCalls = 0;
      let sawAborted = false;
      let sawNonAbortedError = false;
      let failureSummary: string | undefined;

      const sessionCumulative = new Map<string, { costUsd: number; usage: TraceTokenUsage }>();
      const incrementalUsage = emptyUsage();
      let incrementalCostUsd = 0;

      const toolOutcomesByCallId = new Map<
        string,
        { order: number; toolName: string; isError: boolean; durationMs: number | null; priority: number }
      >();
      const blockedToolCallIds = new Set<string>();
      const abortedToolCallIds = new Set<string>();
      const anonymousToolOutcomes: Array<{
        order: number;
        toolName: string;
        isError: boolean;
        durationMs: number | null;
      }> = [];

      let prefixSum = 0;
      let prefixCount = 0;
      const steps: TraceStepItem[] = [];
      const runEntryIds: string[] = [];
      const seenRunEntryIds = new Set<string>();
      const recordRunEntryId = (rawId: unknown): void => {
        if (typeof rawId !== "string") return;
        const clean = rawId.trim();
        if (!clean || seenRunEntryIds.has(clean)) return;
        seenRunEntryIds.add(clean);
        runEntryIds.push(clean);
      };
      let toolOrder = 0;

      for (const { seq: itemSeq, ev } of items) {
        const data = ev.data && typeof ev.data === "object" ? ev.data : {};
        const evName = String(ev.event ?? "event");
        const kind = String(ev.kind ?? "custom");
        const level = String(ev.level ?? "info");
        const status = String(ev.status ?? "");
        const ts = typeof ev.timestamp === "string" ? ev.timestamp : "";
        const tsMs = parseTimestampMs(ts);
        if (tsMs > 0) {
          if (tsMs < startedAtMs) {
            startedAtMs = tsMs;
            startedAt = ts;
          }
          const isTaskTimestamp =
            RUN_START_EVENTS.has(evName) ||
            RUN_EXECUTION_EVENTS.has(evName) ||
            RUN_CLOSE_EVENTS.has(evName) ||
            TASK_LIFECYCLE_EVENTS.has(evName) ||
            level === "error" ||
            status === "error" ||
            status === "blocked" ||
            data.isError === true;
          if (isTaskTimestamp && tsMs < execStartedAtMs) {
            execStartedAtMs = tsMs;
            execStartedAt = ts;
          }
          if (tsMs >= endedAtMs) {
            endedAtMs = tsMs;
            endedAt = ts;
          }
        }
        const evSid = typeof ev.sessionId === "string" ? ev.sessionId.trim() : "";
        if (evSid) {
          if (!sessionId) sessionId = evSid;
          if (sessionOwnershipMap.get(evSid)?.status === "conflict") {
            hasConflictingSession = true;
          }
        }
        const evCwd = extractEventProjectCwd(ev);
        if (evCwd) {
          distinctRunCwdNorms.add(normalizeCompareCwd(evCwd));
          if (!runProjectCwd) runProjectCwd = evCwd;
        }
        const modelMeta = extractModelMeta(data);
        if (modelMeta.provider) provider = modelMeta.provider;
        if (modelMeta.model) model = modelMeta.model;

        const missionObjective =
          typeof data.mission?.objective === "string" ? data.mission.objective.trim() : "";
        const inputPrompt =
          ev.event === "input" && typeof data.text === "string"
            ? data.text.trim()
            : typeof data.prompt === "string"
              ? data.prompt.trim()
              : "";
        if (missionObjective) objective = missionObjective;
        else if (!objective && inputPrompt) objective = inputPrompt;
        const callId = typeof data.toolCallId === "string" && data.toolCallId.trim() ? data.toolCallId.trim() : undefined;
        const toolName =
          typeof data.toolName === "string" && data.toolName.trim()
            ? data.toolName.trim()
            : kind === "tool" && typeof ev.target === "string" && ev.target.trim()
              ? ev.target.trim()
              : undefined;

        const isBlocked = status === "blocked" || BLOCKED_EVENTS.has(evName);
        const isAborted =
          Boolean(data.aborted) ||
          (callId ? abortedToolCallIds.has(callId) : false) ||
          data.mission?.status === "aborted" ||
          data.mission?.lastOutcome === "aborted";
        if (data.aborted && callId) abortedToolCallIds.add(callId);
        if (isAborted && (evName === "agent_settled" || evName === "agent_end" || evName === "abort_requested")) {
          sawAborted = true;
        }

        const isError = !isAborted && (level === "error" || status === "error" || data.isError === true);
        if (isBlocked) {
          blockedCalls += 1;
          if (callId) blockedToolCallIds.add(callId);
        }
        if (isError && !isBlocked) {
          sawNonAbortedError = true;
        }

        const rawDur = ev.durationMs ?? data.durationMs ?? data.execDurationMs;
        const durationMs =
          typeof rawDur === "number" && Number.isFinite(rawDur) && rawDur >= 0 ? Math.round(rawDur) : null;
        const rawQueueWait = data.queueWaitMs;
        const queueWaitMs =
          typeof rawQueueWait === "number" && Number.isFinite(rawQueueWait) && rawQueueWait >= 0
            ? Math.round(rawQueueWait)
            : null;
        const rawExecDur = data.execDurationMs;
        const execDurationMs =
          typeof rawExecDur === "number" && Number.isFinite(rawExecDur) && rawExecDur >= 0
            ? Math.round(rawExecDur)
            : null;

        if (evName === "turn_start") turnCount += 1;
        if (evName === "provider_response" || evName === "after_provider_response" || evName === "llm_response") {
          llmCalls += 1;
        }
        if (
          evName === "tool_result" ||
          (kind === "tool" && (evName === "tool_execution_end" || evName === "tool_exec_end"))
        ) {
          const resolvedToolName = toolName ?? "unknown";
          const priority = evName === "tool_result" ? 2 : 1;
          toolOrder += 1;
          if (callId) {
            const prev = toolOutcomesByCallId.get(callId);
            if (!prev || priority >= prev.priority) {
              toolOutcomesByCallId.set(callId, {
                order: prev?.order ?? toolOrder,
                toolName: resolvedToolName,
                isError: isAborted ? false : Boolean(data.isError ?? status === "error"),
                durationMs: durationMs ?? prev?.durationMs ?? null,
                priority
              });
            }
          } else {
            anonymousToolOutcomes.push({
              order: toolOrder,
              toolName: resolvedToolName,
              isError: isAborted ? false : Boolean(data.isError ?? status === "error"),
              durationMs
            });
          }
        }

        const sessionKey = sessionId ?? "__default__";
        if (evName === "turn_end" || data.sessionUsage || (typeof data.costUsd === "number" && data.incremental !== true)) {
          if (evName === "turn_end") turnEndCalls += 1;
          const entry = sessionCumulative.get(sessionKey) ?? { costUsd: 0, usage: emptyUsage() };
          if (typeof data.costUsd === "number" && Number.isFinite(data.costUsd) && data.costUsd > entry.costUsd) {
            entry.costUsd = data.costUsd;
          }
          if (data.sessionUsage && typeof data.sessionUsage === "object") {
            maxUsage(entry.usage, data.sessionUsage);
          } else if (data.usage && typeof data.usage === "object") {
            maxUsage(entry.usage, data.usage);
          }
          sessionCumulative.set(sessionKey, entry);
        } else if (data.usage && typeof data.usage === "object") {
          addUsage(incrementalUsage, data.usage);
          if (typeof data.costUsd === "number" && Number.isFinite(data.costUsd)) {
            incrementalCostUsd += data.costUsd;
          }
        }

        let stableRatio: number | null | undefined;
        if (evName === "prefix_stability" || kind === "prefix") {
          const isCold =
            data.isBaseline === true ||
            data.stableRatio === null ||
            data.stableRatio === undefined ||
            (data.prevLength === 0 && Number(data.commonPrefixLength ?? 0) === 0 && Number(data.stableRatio) === 0);
          if (!isCold && typeof data.stableRatio === "number" && Number.isFinite(data.stableRatio)) {
            const ratio = data.stableRatio;
            if (ratio >= 0 && ratio <= 1) {
              prefixCount += 1;
              prefixSum += ratio;
              stableRatio = ratio;
            }
          } else {
            stableRatio = null;
          }
        }

        const reason =
          typeof data.reason === "string" && data.reason.trim()
            ? data.reason.trim()
            : typeof data.error === "string" && data.error.trim()
              ? data.error.trim()
              : typeof data.message === "string" && data.message.trim()
                ? data.message.trim()
                : undefined;

        if (!failureSummary && (isError || isBlocked)) {
          const subject = toolName ? `${toolName} (${evName})` : evName;
          failureSummary = reason
            ? `${subject}: ${reason}`
            : durationMs !== null
              ? `${subject} · ${durationMs}ms`
              : subject;
        }

        const spanId = typeof ev.spanId === "string" && ev.spanId.trim() ? ev.spanId.trim() : undefined;
        const parentSpanId =
          typeof ev.parentSpanId === "string" && ev.parentSpanId.trim() ? ev.parentSpanId.trim() : undefined;
        const depth = spanId
          ? depthBySpan.get(spanId) ?? (parentSpanId ? 1 : 0)
          : parentSpanId
            ? (depthBySpan.get(parentSpanId) ?? 0) + 1
            : 0;

        // Phase 1：从 turn_end / session_compact 等遥测事件提取精确会话指针与上下文哈希（保持 metadata-only）
        const messageEntryId =
          typeof data.messageEntryId === "string" && data.messageEntryId.trim()
            ? data.messageEntryId.trim()
            : typeof data.sessionEntryId === "string" && data.sessionEntryId.trim()
              ? data.sessionEntryId.trim()
              : undefined;
        const toolResultEntryIds = Array.isArray(data.toolResultEntryIds)
          ? data.toolResultEntryIds
              .filter((id: unknown): id is string => typeof id === "string" && id.trim().length > 0)
              .map((id: string) => id.trim())
          : undefined;
        const systemPromptSha =
          typeof data.systemPromptSha === "string" && data.systemPromptSha.trim()
            ? data.systemPromptSha.trim()
            : undefined;
        const llmPayloadRecordId =
          typeof data.llmPayloadRecordId === "string" && data.llmPayloadRecordId.trim()
            ? data.llmPayloadRecordId.trim()
            : undefined;
        const compactionEntryId =
          typeof data.compactionEntryId === "string" && data.compactionEntryId.trim()
            ? data.compactionEntryId.trim()
            : undefined;
        const firstKeptEntryId =
          typeof data.firstKeptEntryId === "string" && data.firstKeptEntryId.trim()
            ? data.firstKeptEntryId.trim()
            : undefined;

        if (messageEntryId) recordRunEntryId(messageEntryId);
        if (toolResultEntryIds) {
          for (const trId of toolResultEntryIds) recordRunEntryId(trId);
        }
        if (compactionEntryId) recordRunEntryId(compactionEntryId);

        steps.push({
          id: `${runId}-${itemSeq}`,
          seq: itemSeq,
          timestamp: ts,
          event: evName,
          source: String(ev.source ?? "unknown"),
          kind,
          level,
          status: status || (isError ? "error" : isBlocked ? "blocked" : "ok"),
          isError,
          isBlocked,
          ...(spanId ? { spanId } : {}),
          ...(parentSpanId ? { parentSpanId } : {}),
          depth: Math.min(6, depth),
          durationMs,
          queueWaitMs,
          execDurationMs,
          ...(toolName ? { toolName } : {}),
          ...(callId ? { toolCallId: callId } : {}),
          ...(modelMeta.provider ? { provider: modelMeta.provider } : {}),
          ...(modelMeta.model ? { model: modelMeta.model } : {}),
          ...(typeof data.httpStatus === "number" ? { httpStatus: data.httpStatus } : {}),
          ...(typeof data.risk === "string" && data.risk ? { risk: data.risk } : {}),
          ...(typeof data.capability === "string" && data.capability ? { capability: data.capability } : {}),
          ...(reason ? { reason } : {}),
          ...(typeof data.turnIndex === "number" ? { turnIndex: data.turnIndex } : {}),
          ...(typeof data.costUsd === "number" && Number.isFinite(data.costUsd) ? { costUsd: data.costUsd } : {}),
          ...(stableRatio !== undefined ? { stableRatio } : {}),
          ...(messageEntryId ? { messageEntryId } : {}),
          ...(toolResultEntryIds && toolResultEntryIds.length > 0 ? { toolResultEntryIds } : {}),
          ...(systemPromptSha ? { systemPromptSha } : {}),
          ...(llmPayloadRecordId ? { llmPayloadRecordId } : {}),
          ...(compactionEntryId ? { compactionEntryId } : {}),
          ...(firstKeptEntryId ? { firstKeptEntryId } : {}),
          dataPreview: buildCompactDataPreview(data)
        });
      }

      for (const blockedId of blockedToolCallIds) {
        toolOutcomesByCallId.delete(blockedId);
      }
      for (const [callId, outcome] of toolOutcomesByCallId.entries()) {
        if (abortedToolCallIds.has(callId)) outcome.isError = false;
      }

      const orderedTools = [...toolOutcomesByCallId.values(), ...anonymousToolOutcomes].sort(
        (a, b) => a.order - b.order
      );
      const toolCalls = orderedTools.length;
      let toolErrors = 0;
      let slowToolCalls = 0;
      const toolLatencies: number[] = [];
      const toolSequence: string[] = [];

      for (const item of orderedTools) {
        toolSequence.push(item.toolName);
        if (item.isError) toolErrors += 1;
        if (item.durationMs !== null) {
          toolLatencies.push(item.durationMs);
          if (item.durationMs >= SLOW_TOOL_MS) slowToolCalls += 1;
        }
      }

      let avgToolLatencyMs: number | null = null;
      let p95ToolLatencyMs: number | null = null;
      let maxToolLatencyMs: number | null = null;
      if (toolLatencies.length > 0) {
        const sorted = [...toolLatencies].sort((a, b) => a - b);
        avgToolLatencyMs = Math.round(sorted.reduce((sum, v) => sum + v, 0) / sorted.length);
        maxToolLatencyMs = sorted[sorted.length - 1];
        const p95Idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
        p95ToolLatencyMs = sorted[p95Idx];
      }

      const usage = emptyUsage();
      let costUsd = 0;
      for (const [sessKey, entry] of sessionCumulative.entries()) {
        const prev = prevCumulativeBySession.get(sessKey);
        const costRewound = Boolean(prev && entry.costUsd < prev.costUsd);
        const usageRewound = Boolean(prev && entry.usage.totalTokens < prev.usage.totalTokens);
        const deltaCost =
          prev && !costRewound ? entry.costUsd - prev.costUsd : entry.costUsd;
        costUsd += deltaCost;
        const deltaUsage: TraceTokenUsage =
          prev && !usageRewound
            ? {
                inputTokens: Math.max(0, entry.usage.inputTokens - prev.usage.inputTokens),
                outputTokens: Math.max(0, entry.usage.outputTokens - prev.usage.outputTokens),
                cacheReadTokens: Math.max(0, entry.usage.cacheReadTokens - prev.usage.cacheReadTokens),
                cacheCreationTokens: Math.max(0, entry.usage.cacheCreationTokens - prev.usage.cacheCreationTokens),
                totalTokens: Math.max(0, entry.usage.totalTokens - prev.usage.totalTokens)
              }
            : entry.usage;
        addUsage(usage, deltaUsage as unknown as Record<string, unknown>);
        // Rewind 分支导致累计值回落低于旧高水位时，重置基线为当前累计值，避免后续每轮重复累加全量历史成本
        prevCumulativeBySession.set(sessKey, {
          costUsd: costRewound ? entry.costUsd : Math.max(prev?.costUsd ?? 0, entry.costUsd),
          usage: usageRewound
            ? { ...entry.usage }
            : {
                inputTokens: Math.max(prev?.usage.inputTokens ?? 0, entry.usage.inputTokens),
                outputTokens: Math.max(prev?.usage.outputTokens ?? 0, entry.usage.outputTokens),
                cacheReadTokens: Math.max(prev?.usage.cacheReadTokens ?? 0, entry.usage.cacheReadTokens),
                cacheCreationTokens: Math.max(prev?.usage.cacheCreationTokens ?? 0, entry.usage.cacheCreationTokens),
                totalTokens: Math.max(prev?.usage.totalTokens ?? 0, entry.usage.totalTokens)
              }
        });
      }
      addUsage(usage, incrementalUsage as unknown as Record<string, unknown>);
      costUsd = Number((costUsd + incrementalCostUsd).toFixed(6));

      const effectiveLlmCalls = llmCalls > 0 ? llmCalls : turnEndCalls;
      const effectiveTurnCount = Math.max(turnCount, turnEndCalls);
      const effectiveStartMs = Number.isFinite(execStartedAtMs) ? execStartedAtMs : startedAtMs;
      const effectiveStart = execStartedAt || startedAt;
      const durationMs =
        Number.isFinite(effectiveStartMs) && endedAtMs >= effectiveStartMs
          ? Math.max(0, Math.round(endedAtMs - effectiveStartMs))
          : toolLatencies.reduce((sum, v) => sum + v, 0);

      let traceStatus: TraceRunStatus = "ok";
      if (toolErrors > 0 || sawNonAbortedError) traceStatus = "error";
      else if (blockedCalls > 0) traceStatus = "blocked";
      else if (sawAborted) traceStatus = "aborted";

      const hasMeaningfulActivity =
        effectiveTurnCount > 0 ||
        effectiveLlmCalls > 0 ||
        toolCalls > 0 ||
        toolErrors > 0 ||
        blockedCalls > 0 ||
        sawNonAbortedError ||
        sawAborted ||
        Boolean(objective);

      if (!hasMeaningfulActivity) continue;

      const sessState = sessionId ? sessionOwnershipMap.get(sessionId) : undefined;
      const anonState = !sessionId ? anonTraceOwnershipMap.get(traceId) : undefined;
      if (
        hasConflictingSession ||
        distinctRunCwdNorms.size > 1 ||
        sessState?.status === "conflict" ||
        anonState?.status === "conflict"
      ) {
        runProjectCwd = undefined;
      } else if (!runProjectCwd) {
        if (sessState?.status === "unique") runProjectCwd = sessState.cwd;
        else if (anonState?.status === "unique") runProjectCwd = anonState.cwd;
      }

      traceSummaries.push({
        runId,
        ...(legacyRunIds ? { legacyRunIds } : {}),
        traceId,
        ...(sessionId ? { sessionId } : {}),
        ...(runProjectCwd ? { projectCwd: runProjectCwd } : {}),
        objective: objective || (sessionId ? `Session ${sessionId.slice(0, 8)}` : `Trace ${traceId.slice(0, 8)}`),
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        startedAt: effectiveStart || endedAt || new Date(0).toISOString(),
        endedAt: endedAt || effectiveStart || new Date(0).toISOString(),
        durationMs,
        status: traceStatus,
        eventCount: items.length,
        turnCount: effectiveTurnCount,
        llmCalls: effectiveLlmCalls,
        toolCalls,
        toolErrors,
        blockedCalls,
        slowToolCalls,
        maxToolLatencyMs,
        avgToolLatencyMs,
        p95ToolLatencyMs,
        costUsd,
        usage,
        prefixAvgRatio: prefixCount > 0 ? Number((prefixSum / prefixCount).toFixed(4)) : null,
        toolSequence,
        ...(runEntryIds.length > 0 ? { entryIds: runEntryIds } : {}),
        ...(failureSummary ? { failureSummary } : {}),
        steps: steps.slice(-MAX_STEPS_PER_TRACE)
      });
    }
    // 清理同 traceId 内重复出现或与其他轮次主锚点冲突的模糊别名
    const primaryRunIds = new Set(
      traceSummaries.map((s) => s.runId).filter((id): id is string => Boolean(id))
    );
    const aliasCounts = new Map<string, number>();
    const spanIdClaimCount = new Map<string, number>();
    for (const s of traceSummaries) {
      const ba = s.runId ? baseAnchorByRunId.get(s.runId) : undefined;
      if (ba?.startsWith("s:")) {
        const baseAlias = `${traceId}@${ba}`;
        spanIdClaimCount.set(baseAlias, (spanIdClaimCount.get(baseAlias) ?? 0) + 1);
      }
      for (const alias of s.legacyRunIds ?? []) {
        aliasCounts.set(alias, (aliasCounts.get(alias) ?? 0) + 1);
        if (/@s:[^~]+$/.test(alias) && !ba?.startsWith("s:")) {
          spanIdClaimCount.set(alias, (spanIdClaimCount.get(alias) ?? 0) + 1);
        }
      }
    }
    for (const s of traceSummaries) {
      if (!s.legacyRunIds) continue;
      const filtered = s.legacyRunIds.filter((alias) => {
        if (primaryRunIds.has(alias)) return false;
        if ((aliasCounts.get(alias) ?? 0) > 1) return false;
        if (/@s:[^~]+$/.test(alias) && (spanIdClaimCount.get(alias) ?? 0) > 1) return false;
        return true;
      });
      if (filtered.length > 0) s.legacyRunIds = filtered;
      else delete s.legacyRunIds;
    }

    if (traceSummaries.length > 1) {
      for (let i = 0; i < traceSummaries.length; i += 1) {
        traceSummaries[i]!.runIndex = i + 1;
        traceSummaries[i]!.hasSiblingRuns = true;
      }
    }
    summaries.push(...traceSummaries);
  }

  summaries.sort((a, b) => parseTimestampMs(b.endedAt) - parseTimestampMs(a.endedAt));
  const limit =
    opts?.maxReturned === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : typeof opts?.maxReturned === "number" && opts.maxReturned >= 0
        ? Math.floor(opts.maxReturned)
        : MAX_TRACES_RETURNED;
  return Number.isFinite(limit) ? summaries.slice(0, limit) : summaries;
}

/**
 * 纯函数计算两条 Trace 之间的回归差异（成功率、失败数、耗时、成本、Token 与工具执行路径）。
 */
export function computeTraceDiff(baseline: TraceRunSummary, candidate: TraceRunSummary): TraceDiffSummary {
  const rateOf = (run: TraceRunSummary): number | null =>
    run.toolCalls > 0 ? Number(((run.toolCalls - run.toolErrors) / run.toolCalls).toFixed(4)) : null;

  const successRateBaseline = rateOf(baseline);
  const successRateCandidate = rateOf(candidate);
  const successRateDelta =
    successRateBaseline !== null && successRateCandidate !== null
      ? Number((successRateCandidate - successRateBaseline).toFixed(4))
      : null;

  const maxLen = Math.max(baseline.toolSequence.length, candidate.toolSequence.length);
  const pathSteps: TracePathStepDiff[] = [];
  let pathIdentical = baseline.toolSequence.length === candidate.toolSequence.length;
  for (let i = 0; i < maxLen; i += 1) {
    const baselineTool = baseline.toolSequence[i] ?? null;
    const candidateTool = candidate.toolSequence[i] ?? null;
    const changed = baselineTool !== candidateTool;
    if (changed) pathIdentical = false;
    pathSteps.push({
      index: i + 1,
      baselineTool,
      candidateTool,
      changed
    });
  }

  const prefixRatioDelta =
    baseline.prefixAvgRatio !== null && candidate.prefixAvgRatio !== null
      ? Number((candidate.prefixAvgRatio - baseline.prefixAvgRatio).toFixed(4))
      : null;

  const formatModel = (run: TraceRunSummary): string | undefined =>
    run.provider && run.model ? `${run.provider}/${run.model}` : run.model || run.provider;

  return {
    baselineTraceId: baseline.traceId,
    candidateTraceId: candidate.traceId,
    baselineModel: formatModel(baseline),
    candidateModel: formatModel(candidate),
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
    prefixRatioDelta,
    pathIdentical,
    pathSteps
  };
}
