import crypto from "node:crypto";
import { isValidSpanId, isValidTraceId } from "#observability";
import { TRACE_ENV_KEYS } from "#protocol/telemetry";

/**
 * 计算用户消息文本的稳定 12 位十六进制摘要（用于跨进程 RPC / 扩展路由精确配对）。
 * @param {unknown} text
 * @returns {string}
 */
export function computeTraceMsgHash(text) {
  return crypto
    .createHash("sha256")
    .update(String(text ?? "").trim(), "utf8")
    .digest("hex")
    .slice(0, 12);
}

/**
 * 从 Pi message_start(user) 消息对象提取纯文本正文（兼容字符串与多段 content 数组）。
 * @param {unknown} message
 * @returns {string}
 */
export function extractUserMessageText(message) {
  if (!message) return "";
  if (typeof message === "string") return message.trim();
  if (typeof message !== "object") return "";
  const content = message.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function applyEnvTraceContext(traceId, parentSpanId) {
  if (isValidTraceId(traceId)) {
    process.env[TRACE_ENV_KEYS.TRACE_ID] = String(traceId).trim().toLowerCase();
  }
  if (isValidSpanId(parentSpanId)) {
    process.env[TRACE_ENV_KEYS.PARENT_SPAN_ID] = String(parentSpanId).trim().toLowerCase();
  } else {
    delete process.env[TRACE_ENV_KEYS.PARENT_SPAN_ID];
  }
}

/**
 * 创建 Harness 侧回合 Trace 路由表：
 * 配合 Pi 1.8.0 `turn_start -> message_start(user)` 真实事件序与 steering > followUp 优先级，
 * 在用户消息真正进入本轮时原地重绑 active-turn Span 与追踪上下文，再补发暂存的 turn_start 事件。
 */
export function createTurnTraceRouter({ maxQueueSize = 64 } = {}) {
  const cap = Number.isInteger(maxQueueSize) && maxQueueSize > 0 ? maxQueueSize : 64;
  const steeringQueue = [];
  const followUpQueue = [];
  let pendingTurnStart = null;

  function pickQueue(behavior) {
    return behavior === "followUp" ? followUpQueue : steeringQueue;
  }

  function removeMatchingHash(queue, msgHash) {
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i]?.msgHash === msgHash) {
        queue.splice(i, 1);
        return true;
      }
    }
    return false;
  }

  function shiftByTextHash(queue, msgHash, allowFallbackEmpty) {
    if (queue.length === 0) return null;
    if (msgHash) {
      const idx = queue.findIndex((item) => item?.msgHash === msgHash);
      if (idx !== -1) return queue.splice(idx, 1)[0];
      return null;
    }
    if (allowFallbackEmpty && queue[0]?.msgHash === "") {
      return queue.shift();
    }
    return null;
  }

  function enqueue(behavior, entry = {}) {
    const queue = pickQueue(behavior);
    const rawTrace = typeof entry.traceId === "string" ? entry.traceId.trim().toLowerCase() : "";
    const rawParent = typeof entry.parentSpanId === "string" ? entry.parentSpanId.trim().toLowerCase() : "";
    const reset = Boolean(entry.reset) || !isValidTraceId(rawTrace);
    const normalized = {
      msgHash: String(entry.msgHash ?? "").trim(),
      traceId: reset ? null : rawTrace,
      parentSpanId: reset || !isValidSpanId(rawParent) ? undefined : rawParent,
      reset
    };
    if (queue.length >= cap) queue.shift();
    queue.push(normalized);
    return normalized;
  }

  function drop(behavior, msgHash) {
    const targetHash = String(msgHash ?? "").trim();
    if (!targetHash) return false;
    const primary = pickQueue(behavior);
    if (removeMatchingHash(primary, targetHash)) return true;
    const secondary = behavior === "followUp" ? steeringQueue : followUpQueue;
    return removeMatchingHash(secondary, targetHash);
  }

  function clear() {
    steeringQueue.length = 0;
    followUpQueue.length = 0;
    pendingTurnStart = null;
  }

  function hasPendingRoutes() {
    return steeringQueue.length > 0 || followUpQueue.length > 0;
  }

  function consumeForUserText(text) {
    const trimmed = String(text ?? "").trim();
    // 空文本（如纯图片输入）与 Coordinator 的 computeTraceMsgHash("") 统一使用 SHA-256 空串摘要，并保留空字符串兜底兼容
    const msgHash = computeTraceMsgHash(trimmed);
    const allowFallbackEmpty = !trimmed;
    return (
      shiftByTextHash(steeringQueue, msgHash, allowFallbackEmpty) ??
      shiftByTextHash(followUpQueue, msgHash, allowFallbackEmpty)
    );
  }

  function stageTurnStart(entry) {
    pendingTurnStart = entry ?? null;
  }

  function flushPendingTurnStart(traceFn, telemetry) {
    if (!pendingTurnStart) return false;
    const pending = pendingTurnStart;
    pendingTurnStart = null;
    const liveSpan = telemetry?.getActiveSpan?.("active-turn") ?? pending.turnSpan;
    traceFn(pending.ctx, "turn_start", {
      kind: "lifecycle",
      turnIndex: pending.turnIndex,
      ...(liveSpan?.traceId ? { traceId: liveSpan.traceId } : {}),
      ...(liveSpan?.spanId ? { spanId: liveSpan.spanId } : {})
    });
    return true;
  }

  function handleMessageStart({ message, telemetry, traceFn, ctx }) {
    if (!message || typeof message !== "object") return false;
    // declareToolChanges 会在 pendingMessages 中先插入 system 声明，不可提前冲刷 pendingTurnStart
    if (message.role === "system") return false;
    if (message.role !== "user") {
      flushPendingTurnStart(traceFn, telemetry);
      return false;
    }
    const userText = extractUserMessageText(message);
    const route = consumeForUserText(userText);
    if (route) {
      const sid = ctx?.sessionManager?.getSessionId?.();
      const sidPart = typeof sid === "string" && sid.trim() ? { sessionId: sid.trim() } : {};
      const nextCtx = route.reset
        ? { reset: true, ...sidPart }
        : {
            traceId: route.traceId,
            parentSpanId: route.parentSpanId,
            ...sidPart
          };
      const applied = telemetry?.setTraceContext?.(nextCtx);
      const boundTraceId = applied?.traceId ?? route.traceId;
      const boundParentSpanId = applied?.parentSpanId;
      telemetry?.rebindActiveSpanTrace?.("active-turn", {
        traceId: boundTraceId,
        parentSpanId: boundParentSpanId,
        ...sidPart
      });
      applyEnvTraceContext(boundTraceId, boundParentSpanId);
    }
    flushPendingTurnStart(traceFn, telemetry);
    return Boolean(route);
  }

  return {
    enqueue,
    drop,
    clear,
    hasPendingRoutes,
    consumeForUserText,
    stageTurnStart,
    flushPendingTurnStart,
    handleMessageStart
  };
}
