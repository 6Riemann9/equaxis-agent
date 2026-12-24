import { createHash } from "node:crypto";
import { computeMetricsSnapshot } from "./metrics.mjs";
import { redactSensitiveValue } from "./redact.mjs";

const HUMAN_OR_COORD_WAIT_TOOLS = new Set([
  "ask_user",
  "swarm_wait",
  "subagent_wait",
  "schedule_manage"
]);

const SEVERITY_RANK = Object.freeze({ high: 3, medium: 2, low: 1 });

function cleanShortText(value, maxLen = 160) {
  if (typeof value !== "string") return "";
  const redacted = redactSensitiveValue(value, { mode: "full" });
  return String(redacted ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function normalizeErrorKey(toolName, rawError) {
  const cleaned = cleanShortText(rawError, 140)
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    .replace(/:\d+:\d+\b/g, ":<line>:<col>")
    .replace(/\bline \d+\b/gi, "line <n>")
    .replace(/0x[0-9a-f]+/gi, "<hex>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, "<dur>");
  return `${toolName}:${cleaned || "error"}`;
}

function stableClusterId(category, groupKey) {
  const hash = createHash("sha256")
    .update(`${category}::${groupKey}`)
    .digest("hex")
    .slice(0, 12);
  return `fric_${hash}`;
}

function parseTimestampMs(ts) {
  const ms = Date.parse(String(ts ?? ""));
  return Number.isFinite(ms) ? ms : null;
}

function defaultSuggestedKind(category) {
  switch (category) {
    case "repeated_tool_error":
    case "loop_guard_intervention":
      return "skill";
    case "approval_friction":
    case "user_steer_correction":
    case "review_or_acceptance_failure":
    case "memory_drift_hotspot":
      return "prompt";
    case "prefix_cache_degradation":
    case "slow_or_costly_path":
      return "config";
    default:
      return "note";
  }
}

/**
 * 从控制面遥测事件流（Metadata-Only）提取结构化、已脱敏的 8 类运行摩擦信号。
 *
 * @param {Array<Record<string, any>>} events
 * @param {{ slowToolThresholdMs?: number; lowPrefixThreshold?: number }} [options]
 */
export function extractFrictionSignals(events = [], options = {}) {
  const slowToolThresholdMs =
    Number.isFinite(Number(options.slowToolThresholdMs)) && Number(options.slowToolThresholdMs) > 0
      ? Number(options.slowToolThresholdMs)
      : 15_000;
  const lowPrefixThreshold =
    Number.isFinite(Number(options.lowPrefixThreshold)) && Number(options.lowPrefixThreshold) > 0
      ? Number(options.lowPrefixThreshold)
      : 0.85;

  const list = Array.isArray(events) ? events : [];
  const signals = [];

  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const ev = String(item.event ?? "").trim();
    const data = item.data && typeof item.data === "object" ? item.data : {};
    const timestamp = typeof item.timestamp === "string" ? item.timestamp : "";
    const traceId = typeof item.traceId === "string" && item.traceId.trim() ? item.traceId.trim() : null;
    const sessionId = typeof item.sessionId === "string" && item.sessionId.trim() ? item.sessionId.trim() : null;
    const toolName = String(data.toolName ?? item.target ?? "").trim();

    // 1. 工具执行错误聚类信号
    if (
      (ev === "tool_result" || (item.kind === "tool" && (ev === "tool_execution_end" || ev === "tool_exec_end"))) &&
      !data.aborted &&
      (Boolean(data.isError) || item.status === "error")
    ) {
      const tool = toolName || "unknown";
      const rawErr =
        typeof data.errorSignature === "string" && data.errorSignature.trim()
          ? data.errorSignature
          : typeof data.error === "string" && data.error.trim()
            ? data.error
            : typeof data.reason === "string" && data.reason.trim()
              ? data.reason
              : typeof data.errorCode === "string" && data.errorCode.trim()
                ? data.errorCode
                : "tool_error";
      const groupKey = rawErr.startsWith(`${tool}:`) ? cleanShortText(rawErr, 150) : normalizeErrorKey(tool, rawErr);
      signals.push({
        id: `sig_${i}_tool_err`,
        category: "repeated_tool_error",
        severity: "medium",
        groupKey,
        toolName: tool,
        summary: `工具 ${tool} 失败：${groupKey.slice(tool.length + 1) || "执行异常"}`,
        timestamp,
        traceId,
        sessionId
      });
    }

    // 2. 慢工具瓶颈信号（剔除人工交互与协同等待工具）
    if (ev === "tool_result" && !data.aborted) {
      const tool = toolName || "unknown";
      const dur = Number(item.durationMs ?? data.durationMs ?? 0);
      if (Number.isFinite(dur) && dur >= slowToolThresholdMs && !HUMAN_OR_COORD_WAIT_TOOLS.has(tool)) {
        signals.push({
          id: `sig_${i}_slow_tool`,
          category: "slow_or_costly_path",
          severity: dur >= slowToolThresholdMs * 2 ? "high" : "low",
          groupKey: `slow_tool:${tool}`,
          toolName: tool,
          summary: `工具 ${tool} 单次执行耗时 ${Math.round(dur)}ms（阈值 ${slowToolThresholdMs}ms）`,
          durationMs: Math.round(dur),
          timestamp,
          traceId,
          sessionId
        });
      }
    }

    // 3. 循环刹车与四维纠偏 / 连续无进展信号
    if (ev === "loop_stop_triggered" || ev === "loop_guard_intervention" || ev === "turn_no_progress") {
      const interventionKind = String(data.interventionKind ?? ev).trim() || ev;
      const sig = cleanShortText(String(data.errorSignature ?? data.signature ?? data.reason ?? ""), 120);
      const groupKey = `${interventionKind}:${toolName || sig || "loop"}`;
      signals.push({
        id: `sig_${i}_loop`,
        category: "loop_guard_intervention",
        severity: ev === "loop_stop_triggered" || ev === "turn_no_progress" ? "high" : "medium",
        groupKey,
        toolName: toolName || null,
        summary:
          ev === "turn_no_progress"
            ? `连续 ${Number(data.consecutiveFailedTurns ?? 0) || 1} 轮失败且无进展`
            : `触发循环护栏 (${interventionKind})${toolName ? ` @ ${toolName}` : ""}${sig ? `: ${sig}` : ""}`,
        timestamp,
        traceId,
        sessionId
      });
    }

    // 4. 权限拦截、审批拒批与用户改写原因信号
    if (
      ev === "approval_denied" ||
      ev === "approval_denied_rephrase" ||
      ev === "approval_timeout" ||
      ev === "tool_blocked"
    ) {
      const tool = toolName || "unknown";
      const ruleId = String(data.ruleId ?? ev).trim();
      const userReason = cleanShortText(String(data.userReason ?? data.rephrase ?? data.reason ?? ""), 140);
      signals.push({
        id: `sig_${i}_approval`,
        category: "approval_friction",
        severity: ev === "approval_denied_rephrase" ? "high" : "medium",
        groupKey: `${ev}:${tool}:${ruleId}`,
        toolName: tool,
        ruleId,
        summary: `${ev} (${tool}${ruleId && ruleId !== ev ? ` / ${ruleId}` : ""})${userReason ? `: ${userReason}` : ""}`,
        timestamp,
        traceId,
        sessionId
      });
    }

    // 5. 运行中人类打断纠偏（steer）
    if (ev === "abort_requested" && (data.reason === "steer" || data.inputBehavior === "steer")) {
      signals.push({
        id: `sig_${i}_steer`,
        category: "user_steer_correction",
        severity: "medium",
        groupKey: "user_steer",
        toolName: null,
        summary: "用户在执行中途主动插话纠偏（steer）",
        timestamp,
        traceId,
        sessionId
      });
    }

    // 6. KV Prefix 缓存稳定度骤降信号（排除第 0 轮冷启动基线）
    if (ev === "prefix_stability" || item.kind === "prefix") {
      const isColdBaseline =
        data.isBaseline === true ||
        data.stableRatio === null ||
        data.stableRatio === undefined ||
        (data.prevLength === 0 && Number(data.commonPrefixLength ?? 0) === 0 && Number(data.stableRatio) === 0);
      const ratio = Number(data.stableRatio);
      if (!isColdBaseline && Number.isFinite(ratio) && ratio >= 0 && ratio < lowPrefixThreshold) {
        signals.push({
          id: `sig_${i}_prefix`,
          category: "prefix_cache_degradation",
          severity: ratio < 0.5 ? "high" : "medium",
          groupKey: "prefix_stability_drop",
          toolName: null,
          summary: `KV Prefix 稳定度降至 ${(ratio * 100).toFixed(1)}%（阈值 ${(lowPrefixThreshold * 100).toFixed(0)}%）`,
          stableRatio: Number(ratio.toFixed(4)),
          timestamp,
          traceId,
          sessionId
        });
      }
    }

    // 7. 独立审查打回 / 结果契约失败 / 验收失败 / 工具丢失
    if (
      ev === "repair_review_requested" ||
      ev === "tool_result_contract_failed" ||
      ev === "acceptance_failed" ||
      ev === "tool_dropped"
    ) {
      const reason = cleanShortText(String(data.reason ?? data.statusMessage ?? ev), 120);
      signals.push({
        id: `sig_${i}_review`,
        category: "review_or_acceptance_failure",
        severity: ev === "acceptance_failed" || ev === "tool_dropped" ? "high" : "medium",
        groupKey: `${ev}:${toolName || "turn"}`,
        toolName: toolName || null,
        summary: `质量门禁信号 ${ev}${toolName ? ` (${toolName})` : ""}${reason && reason !== ev ? `: ${reason}` : ""}`,
        timestamp,
        traceId,
        sessionId
      });
    }

    // 8. 记忆漂移热点信号
    const driftedCount = Number(data.driftedCount ?? 0);
    if (item.kind === "memory" && Number.isFinite(driftedCount) && driftedCount > 0) {
      signals.push({
        id: `sig_${i}_mem_drift`,
        category: "memory_drift_hotspot",
        severity: driftedCount >= 3 ? "high" : "low",
        groupKey: "memory_drift",
        toolName: "memory",
        summary: `记忆召回命中 ${driftedCount} 条已漂移（drifted/missing）笔记`,
        driftedCount,
        timestamp,
        traceId,
        sessionId
      });
    }
  }

  return signals;
}

/**
 * 将同源摩擦信号聚类为带频次、严重度、关联 Trace 血缘与改进建议目标的 FrictionCluster 列表。
 *
 * @param {Array<Record<string, any>>} signals
 * @param {{ minCount?: number; maxClusters?: number }} [options]
 */
export function clusterFrictionSignals(signals = [], options = {}) {
  const minCount = Number.isInteger(options.minCount) && options.minCount >= 1 ? options.minCount : 1;
  const maxClusters = Number.isInteger(options.maxClusters) && options.maxClusters >= 1 ? options.maxClusters : 24;
  const map = new Map();

  for (const sig of Array.isArray(signals) ? signals : []) {
    if (!sig || typeof sig !== "object") continue;
    const category = String(sig.category ?? "unknown");
    const groupKey = String(sig.groupKey ?? category);
    const mapKey = `${category}::${groupKey}`;
    let entry = map.get(mapKey);
    if (!entry) {
      entry = {
        clusterId: stableClusterId(category, groupKey),
        category,
        groupKey,
        severity: sig.severity ?? "low",
        count: 0,
        toolName: sig.toolName ?? null,
        traceIds: new Set(),
        sessionIds: new Set(),
        samples: [],
        firstSeenAt: sig.timestamp || null,
        lastSeenAt: sig.timestamp || null,
        suggestedKind: defaultSuggestedKind(category)
      };
      map.set(mapKey, entry);
    }
    entry.count += 1;
    if ((SEVERITY_RANK[sig.severity] ?? 0) > (SEVERITY_RANK[entry.severity] ?? 0)) {
      entry.severity = sig.severity;
    }
    if (sig.traceId && entry.traceIds.size < 12) entry.traceIds.add(sig.traceId);
    if (sig.sessionId && entry.sessionIds.size < 12) entry.sessionIds.add(sig.sessionId);
    if (sig.summary && entry.samples.length < 3 && !entry.samples.includes(sig.summary)) {
      entry.samples.push(sig.summary);
    }
    if (sig.timestamp) {
      if (!entry.firstSeenAt || sig.timestamp < entry.firstSeenAt) entry.firstSeenAt = sig.timestamp;
      if (!entry.lastSeenAt || sig.timestamp > entry.lastSeenAt) entry.lastSeenAt = sig.timestamp;
    }
  }

  const clusters = [];
  for (const entry of map.values()) {
    if (entry.count < minCount) continue;
    let severity = entry.severity;
    if (entry.count >= 5 && severity !== "high") severity = "high";
    else if (entry.count >= 3 && severity === "low") severity = "medium";
    const leadSample = entry.samples[0] ?? `${entry.category}: ${entry.groupKey}`;
    clusters.push({
      clusterId: entry.clusterId,
      category: entry.category,
      groupKey: entry.groupKey,
      severity,
      count: entry.count,
      toolName: entry.toolName,
      traceIds: [...entry.traceIds],
      sessionIds: [...entry.sessionIds],
      samples: entry.samples,
      summary: entry.count > 1 ? `${leadSample}（共 ${entry.count} 次）` : leadSample,
      firstSeenAt: entry.firstSeenAt,
      lastSeenAt: entry.lastSeenAt,
      suggestedKind: entry.suggestedKind
    });
  }

  clusters.sort(
    (a, b) =>
      (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0) ||
      b.count - a.count ||
      a.clusterId.localeCompare(b.clusterId)
  );
  return clusters.slice(0, maxClusters);
}

/**
 * 一站式运行项目遥测摩擦分析，返回信号、聚类与分类计数摘要。
 */
export function analyzeProjectFriction(events = [], options = {}) {
  const signals = extractFrictionSignals(events, options);
  const clusters = clusterFrictionSignals(signals, options);
  const byCategory = {};
  for (const sig of signals) {
    byCategory[sig.category] = (byCategory[sig.category] ?? 0) + 1;
  }
  return {
    totalEventsScanned: Array.isArray(events) ? events.length : 0,
    totalSignals: signals.length,
    clusterCount: clusters.length,
    highSeverityClusters: clusters.filter((c) => c.severity === "high").length,
    byCategory,
    signals,
    clusters
  };
}

function summarizeWindowSlice(sliceEvents, options) {
  const metrics = computeMetricsSnapshot(sliceEvents);
  const friction = extractFrictionSignals(sliceEvents, options);
  const eventCount = sliceEvents.length;
  const frictionRate = eventCount > 0 ? Number((friction.length / eventCount).toFixed(4)) : 0;
  return {
    eventCount,
    toolCalls: metrics.toolCalls,
    toolErrors: metrics.toolErrors,
    toolSuccessRate: metrics.toolSuccessRate,
    blockedCount: metrics.blockedCount,
    avgToolLatencyMs: metrics.avgToolLatencyMs,
    prefixAvgRatio: metrics.prefixStability.samples > 0 ? metrics.prefixStability.avgRatio : null,
    frictionSignals: friction.length,
    frictionRate
  };
}

/**
 * 对比某条 RSI 提案/改进生效前后的对照时间窗口指标，给出可解释的效果归因判定。
 * 严格要求前后窗口均达到最低样本量，否则返回 `insufficient_data` 避免虚假宣称提升。
 *
 * @param {Array<Record<string, any>>} events
 * @param {{ appliedAt: string; windowHours?: number; minWindowToolCalls?: number; slowToolThresholdMs?: number }} options
 */
export function compareRsiWindowMetrics(events = [], options = {}) {
  const pivotMs = parseTimestampMs(options.appliedAt);
  if (pivotMs === null) {
    throw new Error("compareRsiWindowMetrics requires a valid ISO appliedAt timestamp");
  }
  const windowHours =
    Number.isFinite(Number(options.windowHours)) && Number(options.windowHours) > 0
      ? Number(options.windowHours)
      : 72;
  const minWindowToolCalls =
    Number.isInteger(options.minWindowToolCalls) && options.minWindowToolCalls >= 1
      ? options.minWindowToolCalls
      : 3;
  const windowMs = windowHours * 3600_000;
  const beforeStart = pivotMs - windowMs;
  const afterEnd = pivotMs + windowMs;

  const beforeEvents = [];
  const afterEvents = [];
  for (const item of Array.isArray(events) ? events : []) {
    const tsMs = parseTimestampMs(item?.timestamp);
    if (tsMs === null) continue;
    if (tsMs >= beforeStart && tsMs < pivotMs) beforeEvents.push(item);
    else if (tsMs >= pivotMs && tsMs <= afterEnd) afterEvents.push(item);
  }

  const before = summarizeWindowSlice(beforeEvents, options);
  const after = summarizeWindowSlice(afterEvents, options);

  const deltas = {
    toolSuccessRateDelta: Number((after.toolSuccessRate - before.toolSuccessRate).toFixed(4)),
    frictionRateDelta: Number((after.frictionRate - before.frictionRate).toFixed(4)),
    avgToolLatencyDeltaMs: after.avgToolLatencyMs - before.avgToolLatencyMs,
    prefixAvgRatioDelta:
      before.prefixAvgRatio !== null && after.prefixAvgRatio !== null
        ? Number((after.prefixAvgRatio - before.prefixAvgRatio).toFixed(4))
        : null
  };

  let verdict = "insufficient_data";
  let summary = `对照样本不足（应用前 ${before.toolCalls} 次、应用后 ${after.toolCalls} 次工具调用，阈值 ${minWindowToolCalls} 次）`;

  if (before.toolCalls >= minWindowToolCalls && after.toolCalls >= minWindowToolCalls) {
    const degradedBySuccess = deltas.toolSuccessRateDelta <= -0.05;
    const degradedByFriction = deltas.frictionRateDelta >= 0.08;
    const improvedBySuccess = deltas.toolSuccessRateDelta >= 0.03;
    const improvedByFriction = deltas.frictionRateDelta <= -0.05;

    if (degradedBySuccess || degradedByFriction) {
      verdict = "degraded";
      summary = `检测到退化：工具成功率 ${(before.toolSuccessRate * 100).toFixed(1)}% → ${(after.toolSuccessRate * 100).toFixed(1)}%，摩擦率 ${(before.frictionRate * 100).toFixed(1)}% → ${(after.frictionRate * 100).toFixed(1)}%`;
    } else if (improvedBySuccess || improvedByFriction) {
      verdict = "improved";
      summary = `观测到正向改善：工具成功率 ${(before.toolSuccessRate * 100).toFixed(1)}% → ${(after.toolSuccessRate * 100).toFixed(1)}%，摩擦率 ${(before.frictionRate * 100).toFixed(1)}% → ${(after.frictionRate * 100).toFixed(1)}%`;
    } else {
      verdict = "neutral";
      summary = `指标基本持平：工具成功率 ${(before.toolSuccessRate * 100).toFixed(1)}% → ${(after.toolSuccessRate * 100).toFixed(1)}%，摩擦率 ${(before.frictionRate * 100).toFixed(1)}% → ${(after.frictionRate * 100).toFixed(1)}%`;
    }
  }

  return {
    appliedAt: options.appliedAt,
    windowHours,
    evaluatedAt: new Date().toISOString(),
    before,
    after,
    deltas,
    verdict,
    summary
  };
}
