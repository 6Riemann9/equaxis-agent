import { createEmptyMetricsSnapshot } from "#protocol/telemetry";

const BLOCKED_EVENTS = new Set([
  "tool_blocked",
  "loop_stop_triggered",
  "approval_denied",
  "approval_denied_rephrase",
  "approval_timeout",
  "approval_cancelled",
  "tool_validation_failed",
  "fork_blocked"
]);

function addUsage(target, src) {
  if (!src || typeof src !== "object") return;
  const input = Number(src.inputTokens ?? src.input ?? 0);
  const output = Number(src.outputTokens ?? src.output ?? 0);
  const cacheRead = Number(src.cacheReadTokens ?? src.cacheRead ?? 0);
  const cacheCreation = Number(src.cacheCreationTokens ?? src.cacheCreation ?? src.cacheWrite ?? 0);
  const total = Number(src.totalTokens ?? input + output + cacheRead + cacheCreation);

  if (Number.isFinite(input) && input > 0) target.inputTokens += input;
  if (Number.isFinite(output) && output > 0) target.outputTokens += output;
  if (Number.isFinite(cacheRead) && cacheRead > 0) target.cacheReadTokens += cacheRead;
  if (Number.isFinite(cacheCreation) && cacheCreation > 0) target.cacheCreationTokens += cacheCreation;
  if (Number.isFinite(total) && total > 0) target.totalTokens += total;
}

function maxUsage(target, src) {
  if (!src || typeof src !== "object") return;
  const input = Number(src.inputTokens ?? src.input ?? 0);
  const output = Number(src.outputTokens ?? src.output ?? 0);
  const cacheRead = Number(src.cacheReadTokens ?? src.cacheRead ?? 0);
  const cacheCreation = Number(src.cacheCreationTokens ?? src.cacheCreation ?? src.cacheWrite ?? 0);
  const total = Number(src.totalTokens ?? input + output + cacheRead + cacheCreation);

  if (Number.isFinite(input) && input > target.inputTokens) target.inputTokens = input;
  if (Number.isFinite(output) && output > target.outputTokens) target.outputTokens = output;
  if (Number.isFinite(cacheRead) && cacheRead > target.cacheReadTokens) target.cacheReadTokens = cacheRead;
  if (Number.isFinite(cacheCreation) && cacheCreation > target.cacheCreationTokens) target.cacheCreationTokens = cacheCreation;
  if (Number.isFinite(total) && total > target.totalTokens) target.totalTokens = total;
}

/**
 * 纯函数聚合事件流，生成统一 MetricsSnapshot（成功率、P95 延迟、Token/Cache/Cost、Prefix 稳定度）。
 */
export function computeMetricsSnapshot(events = [], { diagnostics = {}, redactions = null } = {}) {
  const snap = createEmptyMetricsSnapshot();
  const latencies = [];
  const toolOutcomesByCallId = new Map();
  const blockedToolCallIds = new Set();
  const abortedToolCallIds = new Set();
  const anonymousToolOutcomes = [];
  const sessionCumulative = new Map();
  const incrementalUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0
  };
  let incrementalCostUsd = 0;
  let providerLlmResponses = 0;
  let turnEndWithUsage = 0;

  let prefixSum = 0;
  let prefixCount = 0;
  let prefixMin = null;
  let prefixLast = null;

  for (const item of events) {
    if (!item || typeof item !== "object") continue;
    snap.totalEvents += 1;

    const lvl = item.level ?? "info";
    if (Object.hasOwn(snap.byLevel, lvl)) {
      snap.byLevel[lvl] += 1;
    }
    const src = String(item.source ?? "unknown");
    snap.bySource[src] = (snap.bySource[src] ?? 0) + 1;

    const data = item.data && typeof item.data === "object" ? item.data : {};
    const callId = typeof data.toolCallId === "string" && data.toolCallId.trim() ? data.toolCallId.trim() : null;

    if (lvl === "error") snap.errorCount += 1;
    if (item.status === "blocked" || BLOCKED_EVENTS.has(item.event)) {
      snap.blockedCount += 1;
      if (callId) {
        blockedToolCallIds.add(callId);
      }
    }

    // 工具结果聚合（按 toolCallId 去重；被策略/审批拦截的 toolCallId 仅计入 blockedCount，合法中止不计入 toolErrors）
    if (
      item.event === "tool_result" ||
      (item.kind === "tool" && (item.event === "tool_execution_end" || item.event === "tool_exec_end"))
    ) {
      const toolName = String(data.toolName ?? item.target ?? "unknown");
      const isAborted = Boolean(data.aborted) || Boolean(callId && abortedToolCallIds.has(callId));
      if (data.aborted && callId) {
        abortedToolCallIds.add(callId);
      }
      const isError = isAborted ? false : Boolean(data.isError ?? item.status === "error");
      const rawLat = item.durationMs ?? data.durationMs;
      const durationMs = typeof rawLat === "number" && Number.isFinite(rawLat) && rawLat >= 0 ? rawLat : null;
      const priority = item.event === "tool_result" ? 2 : 1;

      if (callId) {
        const prev = toolOutcomesByCallId.get(callId);
        if (!prev || priority >= prev.priority) {
          toolOutcomesByCallId.set(callId, {
            toolName,
            isError,
            durationMs: durationMs ?? prev?.durationMs ?? null,
            priority
          });
        }
      } else {
        anonymousToolOutcomes.push({ toolName, isError, durationMs });
      }
    }

    // LLM 调用计数
    if (
      item.event === "provider_response" ||
      item.event === "after_provider_response" ||
      item.event === "llm_response"
    ) {
      providerLlmResponses += 1;
    }

    // 用量与成本聚合：区分按会话累计值与增量值，杜绝跨轮重复累加
    const sessionKey = String(item.sessionId ?? "__default__");
    if (item.event === "turn_end" || data.sessionUsage || (typeof data.costUsd === "number" && data.incremental !== true)) {
      if (item.event === "turn_end") turnEndWithUsage += 1;
      const entry = sessionCumulative.get(sessionKey) ?? {
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 0
      };
      if (typeof data.costUsd === "number" && Number.isFinite(data.costUsd) && data.costUsd > entry.costUsd) {
        entry.costUsd = data.costUsd;
      }
      if (data.sessionUsage && typeof data.sessionUsage === "object") {
        maxUsage(entry, data.sessionUsage);
      } else if (data.usage && typeof data.usage === "object") {
        maxUsage(entry, data.usage);
      }
      sessionCumulative.set(sessionKey, entry);
    } else if (data.usage && typeof data.usage === "object") {
      addUsage(incrementalUsage, data.usage);
      if (typeof data.costUsd === "number" && Number.isFinite(data.costUsd)) {
        incrementalCostUsd += data.costUsd;
      }
    }

    // Prefix 稳定度聚合（排除第 0 轮冷启动基线与 null 值，避免 Number(null)===0 虚低均值与最小值）
    if (item.event === "prefix_stability" || item.kind === "prefix") {
      const isColdBaseline =
        data.isBaseline === true ||
        data.stableRatio === null ||
        data.stableRatio === undefined ||
        (data.prevLength === 0 && Number(data.commonPrefixLength ?? 0) === 0 && Number(data.stableRatio) === 0);
      if (!isColdBaseline && typeof data.stableRatio === "number" && Number.isFinite(data.stableRatio)) {
        const ratio = data.stableRatio;
        if (ratio >= 0 && ratio <= 1) {
          prefixCount += 1;
          prefixSum += ratio;
          prefixMin = prefixMin === null ? ratio : Math.min(prefixMin, ratio);
          prefixLast = ratio;
        }
      }
    }
  }

  // 已被拒批/策略拦截的 toolCallId 排除出 toolCalls / toolErrors / toolSuccessRate，避免后续 tool_exec_end 重复污损指标
  for (const blockedCallId of blockedToolCallIds) {
    toolOutcomesByCallId.delete(blockedCallId);
  }
  for (const [callId, outcome] of toolOutcomesByCallId.entries()) {
    if (abortedToolCallIds.has(callId)) {
      outcome.isError = false;
    }
  }

  for (const outcome of [...toolOutcomesByCallId.values(), ...anonymousToolOutcomes]) {
    snap.toolCalls += 1;
    if (outcome.isError) snap.toolErrors += 1;
    const toolBucket = snap.byTool[outcome.toolName] ?? { calls: 0, errors: 0, avgLatencyMs: 0, _latSum: 0, _latCount: 0 };
    toolBucket.calls += 1;
    if (outcome.isError) toolBucket.errors += 1;
    if (outcome.durationMs !== null) {
      latencies.push(outcome.durationMs);
      toolBucket._latSum += outcome.durationMs;
      toolBucket._latCount += 1;
    }
    snap.byTool[outcome.toolName] = toolBucket;
  }

  for (const [name, bucket] of Object.entries(snap.byTool)) {
    snap.byTool[name] = {
      calls: bucket.calls,
      errors: bucket.errors,
      avgLatencyMs: bucket._latCount > 0 ? Math.round(bucket._latSum / bucket._latCount) : 0
    };
  }

  if (snap.toolCalls > 0) {
    snap.toolSuccessRate = Number(((snap.toolCalls - snap.toolErrors) / snap.toolCalls).toFixed(4));
  }
  if (latencies.length > 0) {
    latencies.sort((a, b) => a - b);
    const totalLat = latencies.reduce((a, b) => a + b, 0);
    snap.avgToolLatencyMs = Math.round(totalLat / latencies.length);
    const p95Idx = Math.min(latencies.length - 1, Math.max(0, Math.ceil(latencies.length * 0.95) - 1));
    snap.p95ToolLatencyMs = Math.round(latencies[p95Idx]);
  }

  snap.llmCalls = providerLlmResponses > 0 ? providerLlmResponses : turnEndWithUsage;

  for (const entry of sessionCumulative.values()) {
    snap.costUsd += entry.costUsd;
    snap.usage.inputTokens += entry.inputTokens;
    snap.usage.outputTokens += entry.outputTokens;
    snap.usage.cacheReadTokens += entry.cacheReadTokens;
    snap.usage.cacheCreationTokens += entry.cacheCreationTokens;
    snap.usage.totalTokens += entry.totalTokens;
  }
  addUsage(snap.usage, incrementalUsage);
  snap.costUsd = Number((snap.costUsd + incrementalCostUsd).toFixed(6));

  if (prefixCount > 0) {
    snap.prefixStability = {
      samples: prefixCount,
      avgRatio: Number((prefixSum / prefixCount).toFixed(4)),
      minRatio: Number((prefixMin ?? 0).toFixed(4)),
      lastRatio: Number((prefixLast ?? 0).toFixed(4))
    };
  }

  if (redactions && typeof redactions === "object") {
    snap.redactions = {
      total: Number(redactions.total ?? 0),
      byRule: { ...(redactions.byRule ?? {}) }
    };
  }

  snap.diagnostics = {
    droppedEvents: Number(diagnostics.droppedEvents ?? 0),
    subscriberErrors: Number(diagnostics.subscriberErrors ?? 0),
    writeErrors: Number(diagnostics.writeErrors ?? 0),
    otlpExported: Number(diagnostics.otlpExported ?? 0),
    otlpDropped: Number(diagnostics.otlpDropped ?? 0),
    otlpErrors: Number(diagnostics.otlpErrors ?? 0)
  };

  return snap;
}
