import { createSpanRecord } from "#protocol/telemetry";
import { redactWithStats } from "./redact.mjs";

const HTTP_URL_RE = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;
const SOURCE_BODY_KEY_RE =
  /^(?:source_?(?:code|body|text|file)|file_?(?:content|body|text|source)|raw_?(?:content|body|text|source|diff|output|input)|content|patch|diff|unified_?diff|hunks?|std(?:in|out|err)|output_?body|prompt_?(?:body|text)|(?:system|user)_?prompt|code_?snippet|snippet|code|code_?body|script|script_?body|old_?text|new_?text|old_?str|new_?str)$/i;
const STRUCTURAL_KEEP_RE =
  /^(?:file_?path|path|tool_?name|exit_?code|rule_?id|duration_?ms|timestamp(?:_?ms)?|trace_?id|span_?id|parent_?span_?id|session_?id|tool_?call_?id|request_?id|response_?id|model|provider|event|source|kind|phase|mode|profile|status|risk|action|decision|outcome|language|task_?kind|model_?slot|file_?name)$/i;
const RAW_DIFF_KEY_RE = /^(?:patch|diff|unified_?diff|hunks?)$/i;
const CODE_SYNTAX_RE =
  /\b(?:function\s+[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{|export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let)\b|import\s+(?:[\w*{}\s,]+\s+from\s+)?['"][^'"]+['"]|def\s+[A-Za-z_]\w*\s*\([^)]*\)\s*:|pub\s+fn\s+\w+|fn\s+[a-z_]\w*\s*\(|class\s+[A-Z]\w*\s*(?:extends|implements|\{))|diff --git\s+a\/|@@\s*-\d+,\d+\s+\+\d+,\d+\s*@@/;

function isSourceCodeBlock(text, key = "") {
  if (!text || STRUCTURAL_KEEP_RE.test(key)) return false;
  if (CODE_SYNTAX_RE.test(text)) return true;
  if (!/\r?\n/.test(text)) return false;
  const lines = text.split(/\r?\n/);
  if (lines.length >= 2 && /\b(?:const|let|var|return|class|interface|type)\b/.test(text) && /[=;{]/.test(text)) return true;
  return text.length >= 160 && (lines.length >= 4 || /[{};=>]/.test(text));
}

function stripSourceRecursive(value, depth, seen, state, inSourceKey = false) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    if (!inSourceKey && !isSourceCodeBlock(value)) return value;
    state.stripped += 1;
    return "[STRIPPED_SOURCE_BODY]";
  }
  if (typeof value !== "object") return value;
  if (depth >= 8) return "[MAX_DEPTH]";
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => stripSourceRecursive(item, depth + 1, seen, state, inSourceKey));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    const isBody = SOURCE_BODY_KEY_RE.test(key) || (/^body$/i.test(key) && (typeof item === "string" || Array.isArray(item)));
    if (isBody && item !== null && item !== undefined && item !== "") {
      if (typeof item === "string" || RAW_DIFF_KEY_RE.test(key)) {
        state.stripped += 1;
        out[key] = "[STRIPPED_SOURCE_BODY]";
      } else {
        out[key] = stripSourceRecursive(item, depth + 1, seen, state, true);
      }
    } else if (typeof item === "string" && isSourceCodeBlock(item, key)) {
      state.stripped += 1;
      out[key] = "[STRIPPED_SOURCE_BODY]";
    } else {
      out[key] = stripSourceRecursive(item, depth + 1, seen, state, false);
    }
  }
  return out;
}

/** 递归剥离源码正文/命令输入输出/Diff 等敏感负载并执行密钥脱敏。 */
export function stripSourceBodyAndRedact(value, { mode = "full" } = {}) {
  const state = { stripped: 0 };
  const stripped = stripSourceRecursive(value, 0, new WeakSet(), state, false);
  const { value: safeValue, stats } = redactWithStats(stripped, { mode });
  return { value: safeValue, stats: { total: stats.total, byRule: stats.byRule, stripped: state.stripped } };
}

export function parseOtlpHeadersString(raw) {
  const out = {};
  const text = String(raw ?? "").trim();
  if (!text) return out;
  for (const part of text.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

/**
 * 解析 OTLP/HTTP JSON 配置（支持 Equaxis 配置与标准 OTEL_EXPORTER_OTLP_* 环境变量）。
 */
export function resolveOtlpConfig(config = {}, env = process.env) {
  const cfg = config && typeof config === "object" ? config : {};
  const envTraces = String(env?.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? "").trim();
  const envEndpoint = String(env?.OTEL_EXPORTER_OTLP_ENDPOINT ?? "").trim();
  const cfgTraces = String(cfg.tracesEndpoint ?? "").trim();
  const cfgEndpoint = String(cfg.endpoint ?? "").trim();

  let tracesUrl = "";
  if (envTraces) {
    tracesUrl = envTraces;
  } else if (cfgTraces) {
    tracesUrl = cfgTraces;
  } else {
    const base = envEndpoint || cfgEndpoint;
    if (base) {
      const trimmed = base.replace(/\/+$/, "");
      tracesUrl = trimmed.endsWith("/v1/traces") ? trimmed : `${trimmed}/v1/traces`;
    }
  }

  const serviceName =
    String(env?.OTEL_SERVICE_NAME ?? "").trim() ||
    String(cfg.serviceName ?? "").trim() ||
    "equaxis-agent";

  const headers = {
    ...(cfg.headers && typeof cfg.headers === "object" && !Array.isArray(cfg.headers) ? cfg.headers : {}),
    ...parseOtlpHeadersString(env?.OTEL_EXPORTER_OTLP_HEADERS)
  };

  const validUrl = Boolean(tracesUrl && HTTP_URL_RE.test(tracesUrl) && !tracesUrl.includes("\0"));
  const explicitlyActivated = cfg.enabled === true || Boolean(envTraces || envEndpoint);
  const active = validUrl && explicitlyActivated;

  return {
    active,
    validUrl,
    tracesUrl,
    serviceName,
    headers,
    flushIntervalMs:
      Number.isInteger(cfg.flushIntervalMs) && cfg.flushIntervalMs >= 200 ? cfg.flushIntervalMs : 5000,
    maxBatchSize:
      Number.isInteger(cfg.maxBatchSize) && cfg.maxBatchSize >= 1 ? cfg.maxBatchSize : 32,
    timeoutMs: Number.isInteger(cfg.timeoutMs) && cfg.timeoutMs >= 200 ? cfg.timeoutMs : 5000
  };
}

function toAnyValue(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === "string") return { stringValue: val };
  if (typeof val === "boolean") return { boolValue: val };
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return null;
    return Number.isInteger(val) ? { intValue: String(val) } : { doubleValue: val };
  }
  if (Array.isArray(val)) {
    const values = val.map((item) => toAnyValue(item)).filter(Boolean);
    return { arrayValue: { values } };
  }
  try {
    return { stringValue: JSON.stringify(val) };
  } catch {
    return { stringValue: String(val) };
  }
}

/**
 * 将属性对象映射为 OTLP KeyValue 数组，并自动补全 OpenTelemetry GenAI Semantic Conventions 字段。
 */
export function toOtlpAttributes(obj = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  const mapped = new Map();
  const put = (key, value) => {
    if (value === undefined || value === null || value === "") return;
    const encoded = toAnyValue(value);
    if (encoded) mapped.set(key, encoded);
  };

  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    if (key === "provider") {
      put("gen_ai.system", String(value));
    } else if (key === "model") {
      put("gen_ai.request.model", String(value));
    } else if (key === "toolName") {
      put("gen_ai.tool.name", String(value));
    } else if (key === "toolCallId") {
      put("gen_ai.tool.call.id", String(value));
    } else if (key === "costUsd") {
      put("equaxis.cost.usd", Number(value));
    } else if (key === "risk") {
      put("equaxis.risk", String(value));
    } else if (key === "sessionId") {
      put("equaxis.session.id", String(value));
    } else if (key === "usage" && typeof value === "object" && !Array.isArray(value)) {
      if (Number.isFinite(Number(value.inputTokens))) put("gen_ai.usage.input_tokens", Math.floor(Number(value.inputTokens)));
      if (Number.isFinite(Number(value.outputTokens))) put("gen_ai.usage.output_tokens", Math.floor(Number(value.outputTokens)));
      if (Number.isFinite(Number(value.cacheReadTokens))) put("gen_ai.usage.cache_read_input_tokens", Math.floor(Number(value.cacheReadTokens)));
      if (Number.isFinite(Number(value.cacheCreationTokens))) put("gen_ai.usage.cache_creation_input_tokens", Math.floor(Number(value.cacheCreationTokens)));
    } else {
      put(key, value);
    }
  }

  return [...mapped.entries()].map(([key, value]) => ({ key, value }));
}

function spanKindNumber(kind) {
  if (kind === "SERVER") return 2;
  if (kind === "CLIENT") return 3;
  return 1; // INTERNAL
}

export function msToUnixNanoString(ms) {
  const safe = Number.isFinite(Number(ms)) && Number(ms) >= 0 ? Math.floor(Number(ms)) : 0;
  return (BigInt(safe) * 1_000_000n).toString();
}

/**
 * 将 SpanRecord 转换为符合 OTLP/HTTP JSON 协议的单个 Span 对象。
 */
export function spanToOtlpJson(rawSpan, { redactionMode = "full" } = {}) {
  const span = createSpanRecord(rawSpan);
  const { value: safeAttrs } = stripSourceBodyAndRedact(span.attributes ?? {}, { mode: redactionMode });
  const attrInput = {
    "equaxis.source": span.source,
    ...(span.sessionId ? { "equaxis.session.id": span.sessionId } : {}),
    ...(span.status === "blocked" ? { "equaxis.blocked": true } : {}),
    ...(safeAttrs && typeof safeAttrs === "object" ? safeAttrs : {})
  };

  const events = (span.events ?? []).map((ev) => {
    const { value: safeEvAttrs } = stripSourceBodyAndRedact(ev.attributes ?? {}, { mode: redactionMode });
    return {
      timeUnixNano: msToUnixNanoString(ev.timestampMs),
      name: ev.name,
      attributes: toOtlpAttributes(safeEvAttrs)
    };
  });

  const statusCode = span.status === "ok" ? 1 : 2;
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
    name: span.name,
    kind: spanKindNumber(span.kind),
    startTimeUnixNano: msToUnixNanoString(span.startedAtMs),
    endTimeUnixNano: msToUnixNanoString(span.endedAtMs),
    attributes: toOtlpAttributes(attrInput),
    events,
    status: {
      code: statusCode,
      ...(span.statusMessage ? { message: String(stripSourceBodyAndRedact(span.statusMessage, { mode: redactionMode }).value) } : {})
    }
  };
}

/**
 * 组装完整 OTLP/HTTP `ExportTraceServiceRequest` JSON 负载。
 */
export function buildOtlpTracesPayload(
  spans = [],
  { serviceName = "equaxis-agent", serviceVersion = "0.4.10", redactionMode = "full" } = {}
) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: toOtlpAttributes({
            "service.name": serviceName,
            "service.version": serviceVersion,
            "telemetry.sdk.name": "equaxis-observability",
            "telemetry.sdk.language": "nodejs"
          })
        },
        scopeSpans: [
          {
            scope: {
              name: "equaxis.observability",
              version: serviceVersion
            },
            spans: spans.map((span) => spanToOtlpJson(span, { redactionMode }))
          }
        ]
      }
    ]
  };
}

/**
 * 创建零第三方依赖、懒启动定时的 OTLP/HTTP JSON Traces Exporter。
 * 未配置激活时返回零定时器、零网络开销的 no-op 导出器。
 */
export function createOtlpHttpExporter(options = {}) {
  const resolved = resolveOtlpConfig(options.config, options.env);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const serviceVersion = String(options.serviceVersion ?? "0.4.10");
  const redactionMode = options.redactionMode ?? "full";
  const maxBatchSize = Number.isInteger(options.maxBatchSize) && options.maxBatchSize > 0
    ? options.maxBatchSize
    : resolved.maxBatchSize;
  const maxQueueSize = Number.isInteger(options.maxQueueSize) && options.maxQueueSize > 0
    ? options.maxQueueSize
    : 512;
  const maxRetries = Number.isInteger(options.maxRetries) && options.maxRetries >= 0
    ? options.maxRetries
    : 3;
  const flushIntervalMs = Number.isInteger(options.flushIntervalMs) && options.flushIntervalMs >= 50
    ? options.flushIntervalMs
    : resolved.flushIntervalMs;
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs >= 50
    ? options.timeoutMs
    : resolved.timeoutMs;

  if (!resolved.active || typeof fetchImpl !== "function") {
    return {
      active: false,
      enqueueSpan() {
        return false;
      },
      async flush() {
        return { ok: true, active: false, exported: 0 };
      },
      async shutdown() {
        return { ok: true, active: false, exported: 0 };
      },
      stats() {
        return {
          active: false,
          tracesUrl: resolved.tracesUrl,
          serviceName: resolved.serviceName,
          queued: 0,
          exported: 0,
          dropped: 0,
          errors: 0,
          lastError: null
        };
      }
    };
  }

  const queue = [];
  const retryCounts = new WeakMap();
  let timer = null;
  let flushing = null;
  let exported = 0;
  let dropped = 0;
  let errors = 0;
  let lastError = null;

  function ensureTimer() {
    if (timer) return;
    timer = setInterval(() => {
      void flush();
    }, flushIntervalMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  function clearTimer() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  function enqueueSpan(span) {
    try {
      const normalized = createSpanRecord(span);
      if (queue.length >= maxQueueSize) {
        queue.shift();
        dropped += 1;
      }
      queue.push(normalized);
      ensureTimer();
      if (queue.length >= maxBatchSize) {
        void flush();
      }
      return true;
    } catch (error) {
      errors += 1;
      lastError = error instanceof Error ? error.message : String(error);
      return false;
    }
  }

  async function drainOnce() {
    let sentTotal = 0;
    while (queue.length > 0) {
      const batch = queue.splice(0, maxBatchSize);
      const payload = buildOtlpTracesPayload(batch, {
        serviceName: resolved.serviceName,
        serviceVersion,
        redactionMode
      });
      try {
        const res = await fetchImpl(resolved.tracesUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...resolved.headers
          },
          body: JSON.stringify(payload),
          signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined
        });
        if (!res.ok) {
          throw new Error(`OTLP HTTP ${res.status}`);
        }
        exported += batch.length;
        sentTotal += batch.length;
      } catch (error) {
        errors += 1;
        lastError = error instanceof Error ? error.message : String(error);

        // 在有界重试次数与队列上限内将失败批次插回队头，防止瞬时抖动永久丢包
        const requeueable = [];
        for (const span of batch) {
          const nextAttempt = (retryCounts.get(span) ?? 0) + 1;
          if (nextAttempt <= maxRetries) {
            retryCounts.set(span, nextAttempt);
            requeueable.push(span);
          } else {
            dropped += 1;
          }
        }
        if (requeueable.length > 0) {
          const available = Math.max(0, maxQueueSize - queue.length);
          if (requeueable.length > available) {
            const overflow = requeueable.length - available;
            requeueable.splice(0, overflow);
            dropped += overflow;
          }
          if (requeueable.length > 0) {
            queue.unshift(...requeueable);
          }
        }

        return { ok: false, active: true, exported: sentTotal, error: lastError };
      }
    }
    return { ok: true, active: true, exported: sentTotal };
  }

  async function flush() {
    if (queue.length === 0) return { ok: true, active: true, exported: 0 };
    if (flushing) return flushing;
    flushing = drainOnce().finally(() => {
      flushing = null;
    });
    return flushing;
  }

  async function shutdown() {
    clearTimer();
    return await flush();
  }

  return {
    active: true,
    enqueueSpan,
    flush,
    shutdown,
    stats() {
      return {
        active: true,
        tracesUrl: resolved.tracesUrl,
        serviceName: resolved.serviceName,
        queued: queue.length,
        exported,
        dropped,
        errors,
        lastError
      };
    }
  };
}
