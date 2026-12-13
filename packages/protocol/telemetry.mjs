export const TELEMETRY_VERSION = 1;
export const TELEMETRY_LEVELS = Object.freeze(["debug", "info", "warn", "error"]);
export const TELEMETRY_KINDS = Object.freeze([
  "lifecycle",
  "llm",
  "tool",
  "policy",
  "approval",
  "memory",
  "sandbox",
  "subagent",
  "prefix",
  "diagnostic",
  "custom"
]);
export const TELEMETRY_STATUSES = Object.freeze(["ok", "error", "blocked"]);
export const REDACTION_MODES = Object.freeze(["full", "preview", "disabled"]);
export const SPAN_KINDS = Object.freeze(["INTERNAL", "SERVER", "CLIENT"]);
export const TRACE_ENV_KEYS = Object.freeze({
  TRACE_ID: "EQUAXIS_TRACE_ID",
  PARENT_SPAN_ID: "EQUAXIS_PARENT_SPAN_ID",
  SESSION_ID: "EQUAXIS_SESSION_ID"
});

const LEVEL_SET = new Set(TELEMETRY_LEVELS);
const KIND_SET = new Set(TELEMETRY_KINDS);
const STATUS_SET = new Set(TELEMETRY_STATUSES);
const SPAN_KIND_SET = new Set(SPAN_KINDS);
const TRACE_ID_RE = /^[0-9a-f]{32}$/i;
const SPAN_ID_RE = /^[0-9a-f]{16}$/i;

function normalizeOptionalString(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeSpanEvent(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const name = normalizeOptionalString(String(item.name ?? ""));
  if (!name) return null;
  const ts = Number(item.timestampMs);
  return {
    name,
    timestampMs: Number.isFinite(ts) && ts >= 0 ? Math.floor(ts) : Date.now(),
    attributes:
      item.attributes && typeof item.attributes === "object" && !Array.isArray(item.attributes)
        ? { ...item.attributes }
        : {}
  };
}

/**
 * 构造统一遥测事件封套（EventEnvelope）。
 */
export function createEventEnvelope(input = {}) {
  const event = String(input.event ?? "").trim();
  if (!event) {
    throw new Error("EventEnvelope.event is required");
  }
  const rawLevel = String(input.level ?? "info").trim().toLowerCase();
  const level = LEVEL_SET.has(rawLevel) ? rawLevel : "info";
  const rawKind = String(input.kind ?? "custom").trim().toLowerCase();
  const kind = KIND_SET.has(rawKind) ? rawKind : "custom";
  const rawStatus = input.status !== undefined ? String(input.status).trim().toLowerCase() : "";
  const status = STATUS_SET.has(rawStatus) ? rawStatus : undefined;
  const durationMsRaw = input.durationMs;
  const durationMs =
    typeof durationMsRaw === "number" && Number.isFinite(durationMsRaw) && durationMsRaw >= 0
      ? Math.round(durationMsRaw)
      : undefined;
  const pid = Number.isInteger(input.pid) && input.pid > 0 ? input.pid : process.pid;

  const sessionId = normalizeOptionalString(
    input.sessionId !== undefined ? String(input.sessionId) : undefined
  );
  const traceId = normalizeOptionalString(
    input.traceId !== undefined ? String(input.traceId) : undefined
  );
  const spanId = normalizeOptionalString(
    input.spanId !== undefined ? String(input.spanId) : undefined
  );
  const parentSpanId = normalizeOptionalString(
    input.parentSpanId !== undefined ? String(input.parentSpanId) : undefined
  );
  const target = normalizeOptionalString(
    input.target !== undefined ? String(input.target) : undefined
  );

  return {
    version: TELEMETRY_VERSION,
    timestamp: input.timestamp ? String(input.timestamp) : new Date().toISOString(),
    source: String(input.source ?? "unknown").trim() || "unknown",
    event,
    level,
    kind,
    ...(status ? { status } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(target ? { target } : {}),
    pid,
    ...(sessionId ? { sessionId } : {}),
    ...(traceId ? { traceId } : {}),
    ...(spanId ? { spanId } : {}),
    ...(parentSpanId ? { parentSpanId } : {}),
    data:
      input.data && typeof input.data === "object" && !Array.isArray(input.data)
        ? { ...input.data }
        : {}
  };
}

/**
 * 校验并规范化 W3C 风格分布式追踪 Span 记录（SpanRecord）。
 */
export function createSpanRecord(input = {}) {
  const name = String(input.name ?? "").trim();
  if (!name) {
    throw new Error("SpanRecord.name is required");
  }
  const traceId = String(input.traceId ?? "").trim().toLowerCase();
  if (!TRACE_ID_RE.test(traceId)) {
    throw new Error("SpanRecord.traceId must be a 32-char hex string");
  }
  const spanId = String(input.spanId ?? "").trim().toLowerCase();
  if (!SPAN_ID_RE.test(spanId)) {
    throw new Error("SpanRecord.spanId must be a 16-char hex string");
  }
  const rawParent = input.parentSpanId !== undefined ? String(input.parentSpanId).trim().toLowerCase() : "";
  if (rawParent && !SPAN_ID_RE.test(rawParent)) {
    throw new Error("SpanRecord.parentSpanId must be a 16-char hex string when provided");
  }

  const rawKind = String(input.kind ?? "INTERNAL").trim().toUpperCase();
  const kind = SPAN_KIND_SET.has(rawKind) ? rawKind : "INTERNAL";
  const rawStatus = String(input.status ?? "ok").trim().toLowerCase();
  const status = STATUS_SET.has(rawStatus) ? rawStatus : "ok";

  const startedAtMs = Number.isFinite(Number(input.startedAtMs))
    ? Math.max(0, Math.floor(Number(input.startedAtMs)))
    : Date.now();
  const endedAtMs = Number.isFinite(Number(input.endedAtMs))
    ? Math.max(startedAtMs, Math.floor(Number(input.endedAtMs)))
    : startedAtMs;
  const durationMs =
    typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs >= 0
      ? Math.round(input.durationMs)
      : Math.max(0, endedAtMs - startedAtMs);

  const sessionId = normalizeOptionalString(
    input.sessionId !== undefined ? String(input.sessionId) : undefined
  );
  const statusMessage = normalizeOptionalString(
    input.statusMessage !== undefined ? String(input.statusMessage) : undefined
  );

  const events = Array.isArray(input.events)
    ? input.events.map(normalizeSpanEvent).filter(Boolean)
    : [];

  return {
    version: TELEMETRY_VERSION,
    traceId,
    spanId,
    ...(rawParent ? { parentSpanId: rawParent } : {}),
    name,
    kind,
    source: String(input.source ?? "unknown").trim() || "unknown",
    ...(sessionId ? { sessionId } : {}),
    startedAtMs,
    endedAtMs,
    durationMs,
    status,
    ...(statusMessage ? { statusMessage } : {}),
    pid: Number.isInteger(input.pid) && input.pid > 0 ? input.pid : process.pid,
    attributes:
      input.attributes && typeof input.attributes === "object" && !Array.isArray(input.attributes)
        ? { ...input.attributes }
        : {},
    events
  };
}

/**
 * 构造空运行时指标汇总快照（MetricsSnapshot）。
 */
export function createEmptyMetricsSnapshot() {
  return {
    version: TELEMETRY_VERSION,
    totalEvents: 0,
    byLevel: { debug: 0, info: 0, warn: 0, error: 0 },
    bySource: {},
    errorCount: 0,
    blockedCount: 0,
    toolCalls: 0,
    toolErrors: 0,
    toolSuccessRate: 1,
    avgToolLatencyMs: 0,
    p95ToolLatencyMs: 0,
    byTool: {},
    llmCalls: 0,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 0
    },
    costUsd: 0,
    prefixStability: {
      samples: 0,
      avgRatio: 0,
      minRatio: 0,
      lastRatio: null
    },
    redactions: {
      total: 0,
      byRule: {}
    },
    diagnostics: {
      droppedEvents: 0,
      subscriberErrors: 0,
      writeErrors: 0,
      otlpExported: 0,
      otlpDropped: 0,
      otlpErrors: 0
    }
  };
}

/**
 * 校验对象是否实现 TelemetrySink 接口（emit / query / subscribe）。
 */
export function assertTelemetrySink(sink) {
  if (!sink || typeof sink !== "object") {
    throw new Error("TelemetrySink must be an object");
  }
  if (typeof sink.emit !== "function") {
    throw new Error("TelemetrySink missing required method: emit()");
  }
  if (typeof sink.query !== "function") {
    throw new Error("TelemetrySink missing required method: query()");
  }
  if (typeof sink.subscribe !== "function") {
    throw new Error("TelemetrySink missing required method: subscribe()");
  }
  return sink;
}

/**
 * 构造统一 Doctor 健康探针结果对象。
 */
export function createHealthCheckResult(input = {}) {
  const id = String(input.id ?? "").trim();
  const name = String(input.name ?? id).trim();
  if (!name) {
    throw new Error("HealthCheckResult.name is required");
  }
  const ok = Boolean(input.ok);
  return {
    id: id || name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
    name,
    status: ok,
    ok,
    ...(ok && input.warning === true ? { warning: true } : {}),
    detail: String(input.detail ?? (ok ? "ok" : "failed")),
    category: String(input.category ?? "runtime")
  };
}
