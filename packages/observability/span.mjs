import crypto from "node:crypto";
import { TRACE_ENV_KEYS, createSpanRecord } from "#protocol/telemetry";

const TRACE_ID_RE = /^[0-9a-f]{32}$/i;
const SPAN_ID_RE = /^[0-9a-f]{16}$/i;

export function generateTraceId() {
  return crypto.randomBytes(16).toString("hex");
}

export function generateSpanId() {
  return crypto.randomBytes(8).toString("hex");
}

export function isValidTraceId(value) {
  return typeof value === "string" && TRACE_ID_RE.test(value.trim());
}

export function isValidSpanId(value) {
  return typeof value === "string" && SPAN_ID_RE.test(value.trim());
}

/**
 * 从环境变量提取上游透传的分布式追踪上下文。
 */
export function extractTraceEnv(env = process.env) {
  if (!env || typeof env !== "object") return {};
  const traceId = String(env[TRACE_ENV_KEYS.TRACE_ID] ?? "").trim().toLowerCase();
  const parentSpanId = String(env[TRACE_ENV_KEYS.PARENT_SPAN_ID] ?? "").trim().toLowerCase();
  const sessionId = String(env[TRACE_ENV_KEYS.SESSION_ID] ?? "").trim();
  return {
    ...(isValidTraceId(traceId) ? { traceId } : {}),
    ...(isValidSpanId(parentSpanId) ? { parentSpanId } : {}),
    ...(sessionId ? { sessionId } : {})
  };
}

/**
 * 将当前追踪上下文安全注入目标环境变量字典（供子进程透传）。
 */
export function injectTraceEnv(targetEnv, ctx = {}) {
  if (!targetEnv || typeof targetEnv !== "object") return targetEnv;
  if (isValidTraceId(ctx.traceId)) {
    targetEnv[TRACE_ENV_KEYS.TRACE_ID] = String(ctx.traceId).trim().toLowerCase();
  }
  if (isValidSpanId(ctx.spanId ?? ctx.parentSpanId)) {
    targetEnv[TRACE_ENV_KEYS.PARENT_SPAN_ID] = String(ctx.spanId ?? ctx.parentSpanId)
      .trim()
      .toLowerCase();
  }
  if (typeof ctx.sessionId === "string" && ctx.sessionId.trim()) {
    targetEnv[TRACE_ENV_KEYS.SESSION_ID] = ctx.sessionId.trim();
  }
  return targetEnv;
}

/**
 * 创建轻量级 Span 生命周期追踪器（支持父子嵌套、事件附加与有界防泄漏）。
 */
export function createSpanTracker({
  defaultTraceId = generateTraceId(),
  defaultParentSpanId = undefined,
  defaultSessionId = undefined,
  defaultSource = "equaxis",
  onSpanEnd = null,
  maxActiveSpans = 256
} = {}) {
  const activeByKey = new Map();
  const keyOrder = [];
  const cap = Number.isInteger(maxActiveSpans) && maxActiveSpans > 0 ? maxActiveSpans : 256;
  let fallbackTraceId = isValidTraceId(defaultTraceId) ? defaultTraceId.toLowerCase() : generateTraceId();
  let fallbackParentSpanId = isValidSpanId(defaultParentSpanId)
    ? defaultParentSpanId.toLowerCase()
    : undefined;
  let fallbackSessionId =
    typeof defaultSessionId === "string" && defaultSessionId.trim()
      ? defaultSessionId.trim()
      : undefined;

  function setTraceContext(next = {}) {
    if (!next || typeof next !== "object") {
      return {
        traceId: fallbackTraceId,
        parentSpanId: fallbackParentSpanId,
        sessionId: fallbackSessionId
      };
    }
    const wantsReset = next.reset === true;
    if (isValidTraceId(next.traceId)) {
      fallbackTraceId = next.traceId.trim().toLowerCase();
    } else if (wantsReset) {
      fallbackTraceId = generateTraceId();
    }
    if (Object.hasOwn(next, "parentSpanId")) {
      fallbackParentSpanId = isValidSpanId(next.parentSpanId)
        ? next.parentSpanId.trim().toLowerCase()
        : undefined;
    } else if (isValidSpanId(next.spanId)) {
      fallbackParentSpanId = next.spanId.trim().toLowerCase();
    } else if (wantsReset) {
      fallbackParentSpanId = undefined;
    }
    if (typeof next.sessionId === "string" && next.sessionId.trim()) {
      fallbackSessionId = next.sessionId.trim();
    }
    return {
      traceId: fallbackTraceId,
      parentSpanId: fallbackParentSpanId,
      sessionId: fallbackSessionId
    };
  }

  /**
   * 原地重绑未关闭活跃 Span 的追踪上下文（供 Pi 1.8.0 turn_start -> message_start(user) 阶段对齐队列 Trace）。
   */
  function rebindActiveSpanTrace(key, next = {}) {
    const entry = activeByKey.get(String(key ?? ""));
    if (!entry || entry.endedRecord) return null;
    const payload = next && typeof next === "object" ? next : {};
    if (isValidTraceId(payload.traceId)) {
      entry.traceId = payload.traceId.trim().toLowerCase();
    } else if (payload.reset === true) {
      entry.traceId = fallbackTraceId;
    }
    if (Object.hasOwn(payload, "parentSpanId")) {
      entry.parentSpanId = isValidSpanId(payload.parentSpanId)
        ? payload.parentSpanId.trim().toLowerCase()
        : undefined;
    } else if (isValidSpanId(payload.spanId)) {
      entry.parentSpanId = payload.spanId.trim().toLowerCase();
    } else if (payload.reset === true) {
      entry.parentSpanId = undefined;
    }
    if (typeof payload.sessionId === "string" && payload.sessionId.trim()) {
      entry.sessionId = payload.sessionId.trim();
    }
    return entry.handle;
  }

  function removeKey(key) {
    activeByKey.delete(key);
    const idx = keyOrder.indexOf(key);
    if (idx !== -1) keyOrder.splice(idx, 1);
  }

  function evictIfNeeded() {
    while (activeByKey.size >= cap && keyOrder.length > 0) {
      const oldestKey = keyOrder.shift();
      if (oldestKey !== undefined) activeByKey.delete(oldestKey);
    }
  }

  function emitClosed(record) {
    if (typeof onSpanEnd !== "function") return;
    try {
      onSpanEnd(record);
    } catch {
      // catch-ok: 回调隔离，绝不阻断业务路径
    }
  }

  function startSpan(opts = {}) {
    const traceId = isValidTraceId(opts.traceId) ? opts.traceId.trim().toLowerCase() : fallbackTraceId;
    const spanId = isValidSpanId(opts.spanId) ? opts.spanId.trim().toLowerCase() : generateSpanId();
    const parentSpanId = isValidSpanId(opts.parentSpanId)
      ? opts.parentSpanId.trim().toLowerCase()
      : fallbackParentSpanId;
    const key = opts.key !== undefined && opts.key !== null ? String(opts.key) : spanId;
    const startedAtMs = Number.isFinite(Number(opts.startedAtMs))
      ? Math.max(0, Math.floor(Number(opts.startedAtMs)))
      : Date.now();
    const startedPerf = performance.now();

    const state = {
      key,
      traceId,
      spanId,
      parentSpanId,
      name: String(opts.name ?? "span").trim() || "span",
      kind: opts.kind ?? "INTERNAL",
      source: String(opts.source ?? defaultSource).trim() || defaultSource,
      sessionId: opts.sessionId ?? fallbackSessionId,
      startedAtMs,
      attributes:
        opts.attributes && typeof opts.attributes === "object" && !Array.isArray(opts.attributes)
          ? { ...opts.attributes }
          : {},
      events: [],
      endedRecord: null
    };

    if (activeByKey.has(key)) removeKey(key);
    evictIfNeeded();
    activeByKey.set(key, state);
    keyOrder.push(key);

    const handle = {
      get traceId() {
        return state.traceId;
      },
      spanId,
      get parentSpanId() {
        return state.parentSpanId;
      },
      setAttribute(attrKey, value) {
        if (state.endedRecord) return handle;
        const cleanKey = String(attrKey ?? "").trim();
        if (cleanKey) state.attributes[cleanKey] = value;
        return handle;
      },
      addEvent(eventName, attributes = {}) {
        if (state.endedRecord) return handle;
        const clean = String(eventName ?? "").trim();
        if (!clean) return handle;
        state.events.push({
          name: clean,
          timestampMs: Date.now(),
          attributes:
            attributes && typeof attributes === "object" && !Array.isArray(attributes)
              ? { ...attributes }
              : {}
        });
        return handle;
      },
      end(endOpts = {}) {
        if (state.endedRecord) return state.endedRecord;
        removeKey(key);
        const durationMs =
          typeof endOpts.durationMs === "number" && Number.isFinite(endOpts.durationMs) && endOpts.durationMs >= 0
            ? Math.round(endOpts.durationMs)
            : Math.max(0, Math.round(performance.now() - startedPerf));
        const endedAtMs = Number.isFinite(Number(endOpts.endedAtMs))
          ? Math.max(state.startedAtMs, Math.floor(Number(endOpts.endedAtMs)))
          : state.startedAtMs + durationMs;
        const mergedAttrs =
          endOpts.attributes && typeof endOpts.attributes === "object" && !Array.isArray(endOpts.attributes)
            ? { ...state.attributes, ...endOpts.attributes }
            : state.attributes;

        const record = createSpanRecord({
          traceId: state.traceId,
          spanId: state.spanId,
          parentSpanId: state.parentSpanId,
          name: state.name,
          kind: state.kind,
          source: state.source,
          sessionId: state.sessionId,
          startedAtMs: state.startedAtMs,
          endedAtMs,
          durationMs,
          status: endOpts.status ?? "ok",
          statusMessage: endOpts.statusMessage,
          attributes: mergedAttrs,
          events: state.events
        });
        state.endedRecord = record;
        emitClosed(record);
        return record;
      }
    };

    state.handle = handle;
    return handle;
  }

  return {
    get defaultTraceId() {
      return fallbackTraceId;
    },
    get defaultParentSpanId() {
      return fallbackParentSpanId;
    },
    get defaultSessionId() {
      return fallbackSessionId;
    },
    setTraceContext,
    rebindActiveSpanTrace,
    startSpan,
    getActiveSpan(key) {
      return activeByKey.get(String(key ?? ""))?.handle ?? null;
    },
    endSpan(key, endOpts = {}) {
      const entry = activeByKey.get(String(key ?? ""));
      return entry ? entry.handle.end(endOpts) : null;
    },
    endAll(reason = "shutdown") {
      const handles = [...activeByKey.values()].map((item) => item.handle);
      return handles.map((h) => h.end({ status: "error", statusMessage: reason }));
    },
    activeCount() {
      return activeByKey.size;
    }
  };
}
