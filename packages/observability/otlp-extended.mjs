import {
  createOtlpHttpExporter,
  msToUnixNanoString,
  normalizeOtlpContentCapture,
  parseOtlpHeadersString,
  resolveOtlpConfig,
  resolveOtlpContentCapture,
  stripSourceBodyAndRedact,
  toOtlpAttributes
} from "./otlp.mjs";

const HTTP_URL_RE = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;
const TRACE_ID_RE = /^[0-9a-f]{32}$/i;
const SPAN_ID_RE = /^[0-9a-f]{16}$/i;

function resolveSignalEndpoint(explicitEnv, explicitCfg, baseEndpoint, suffix) {
  const url = String(explicitEnv ?? "").trim() || String(explicitCfg ?? "").trim();
  if (url) return url;
  const base = String(baseEndpoint ?? "").trim().replace(/\/+$/, "");
  return base ? (base.endsWith(suffix) ? base : `${base}${suffix}`) : "";
}

const isValidHttpUrl = (url) => Boolean(url && HTTP_URL_RE.test(url) && !url.includes("\0"));

function mergeRedactionStats(target, delta) {
  if (!target || !delta) return;
  target.total += Number(delta.total ?? 0);
  target.stripped += Number(delta.stripped ?? 0);
  for (const [rule, count] of Object.entries(delta.byRule ?? {})) {
    target.byRule[rule] = (target.byRule[rule] ?? 0) + count;
  }
}

/**
 * 解析扩展 OTLP/HTTP JSON 配置：同时支持 Traces (/v1/traces)、Metrics (/v1/metrics) 与 Audit Logs (/v1/logs)。
 */
export function resolveExtendedOtlpConfig(config = {}, env = process.env) {
  const cfg = config && typeof config === "object" ? config : {};
  const base = resolveOtlpConfig(cfg, env);
  const baseEndpoint = String(env?.OTEL_EXPORTER_OTLP_ENDPOINT ?? "").trim() || String(cfg.endpoint ?? "").trim();
  const tracesUrl = base.tracesUrl || resolveSignalEndpoint(env?.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, cfg.tracesEndpoint, baseEndpoint, "/v1/traces");
  const metricsUrl = resolveSignalEndpoint(env?.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, cfg.metricsEndpoint, baseEndpoint, "/v1/metrics");
  const logsUrl = resolveSignalEndpoint(env?.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, cfg.logsEndpoint, baseEndpoint, "/v1/logs");
  const urls = [tracesUrl, metricsUrl, logsUrl].filter(Boolean);
  const validUrl = urls.length > 0 && urls.every(isValidHttpUrl);
  const hasEnvSignal = Boolean(
    env?.OTEL_EXPORTER_OTLP_ENDPOINT || env?.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
    env?.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT || env?.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT
  );
  const active = validUrl && (cfg.enabled === true || hasEnvSignal);
  return {
    ...base, active, validUrl, tracesUrl, tracesEndpoint: tracesUrl,
    metricsUrl, metricsEndpoint: metricsUrl, logsUrl, logsEndpoint: logsUrl,
    tracesHeaders: { ...base.headers, ...parseOtlpHeadersString(env?.OTEL_EXPORTER_OTLP_TRACES_HEADERS) },
    metricsHeaders: { ...base.headers, ...parseOtlpHeadersString(env?.OTEL_EXPORTER_OTLP_METRICS_HEADERS) },
    logsHeaders: { ...base.headers, ...parseOtlpHeadersString(env?.OTEL_EXPORTER_OTLP_LOGS_HEADERS) },
    serviceVersion: String(env?.OTEL_SERVICE_VERSION ?? "").trim() || String(cfg.serviceVersion ?? "").trim() || "0.4.10",
    contentCapture: resolveOtlpContentCapture(cfg, env)
  };
}

function enforceExtendedRedactionMode(redactionMode) {
  const normalized = typeof redactionMode === "string" ? redactionMode.trim().toLowerCase() : "";
  return normalized === "preview" ? "preview" : "full";
}

function redactMetricTextField(value, mode, statsOut) {
  const raw = String(value ?? "");
  if (!raw) return "";
  const { value: cleaned, stats } = stripSourceBodyAndRedact(raw, { mode });
  mergeRedactionStats(statsOut, stats);
  return String(cleaned ?? "");
}

function redactServiceMetadata(serviceName, serviceVersion, mode = "full", statsOut = null) {
  return {
    serviceName: redactMetricTextField(serviceName, mode, statsOut).trim() || "equaxis-agent",
    serviceVersion: redactMetricTextField(serviceVersion, mode, statsOut).trim() || "0.4.10"
  };
}

function buildResourceBlock(safeServiceName, safeServiceVersion) {
  return {
    attributes: toOtlpAttributes({
      "service.name": safeServiceName,
      "service.version": safeServiceVersion,
      "telemetry.sdk.name": "equaxis-observability",
      "telemetry.sdk.language": "nodejs"
    })
  };
}

function snapshotToMetricRecords(snap, timestampMs) {
  const out = [];
  const push = (name, type, value, unit = "1", attributes = {}) => {
    if (typeof value === "number" && Number.isFinite(value)) {
      out.push({ name, type, value, unit, attributes, timeMs: timestampMs, startTimeMs: timestampMs });
    }
  };
  const scalars = [
    ["equaxis.events.total", "sum", snap.totalEvents, "1"], ["equaxis.events.errors", "sum", snap.errorCount, "1"],
    ["equaxis.events.blocked", "sum", snap.blockedCount, "1"], ["equaxis.tool.calls", "sum", snap.toolCalls, "1"],
    ["equaxis.tool.errors", "sum", snap.toolErrors, "1"], ["equaxis.tool.success_rate", "gauge", snap.toolSuccessRate, "1"],
    ["equaxis.tool.latency.avg", "gauge", snap.avgToolLatencyMs, "ms"], ["equaxis.tool.latency.p95", "gauge", snap.p95ToolLatencyMs, "ms"],
    ["equaxis.llm.calls", "sum", snap.llmCalls, "1"], ["equaxis.cost.usd", "sum", snap.costUsd, "USD"],
    ["equaxis.prefix.stability.avg", "gauge", snap.prefixStability?.avgRatio, "1"],
    ["equaxis.prefix.stability.min", "gauge", snap.prefixStability?.minRatio, "1"],
    ["equaxis.redactions.total", "sum", snap.redactions?.total, "1"]
  ];
  for (const [name, type, val, unit] of scalars) push(name, type, val, unit);
  if (snap.usage && typeof snap.usage === "object") {
    for (const [field, tokenType] of [
      ["inputTokens", "input"], ["outputTokens", "output"],
      ["cacheReadTokens", "cache_read"], ["cacheCreationTokens", "cache_creation"]
    ]) {
      push("gen_ai.client.token.usage", "sum", snap.usage[field], "{token}", { "gen_ai.token.type": tokenType });
    }
  }
  for (const [toolName, info] of Object.entries(snap.byTool ?? {})) {
    if (!info || typeof info !== "object") continue;
    push("equaxis.tool.calls.by_tool", "sum", info.calls, "1", { toolName });
    push("equaxis.tool.errors.by_tool", "sum", info.errors, "1", { toolName });
    push("equaxis.tool.latency.by_tool", "gauge", info.avgLatencyMs, "ms", { toolName });
  }
  return out;
}

function expandMetricsInput(input, timestampMs) {
  const initial = Array.isArray(input)
    ? input
    : Array.isArray(input?.metrics)
      ? input.metrics
      : Array.isArray(input?.series)
        ? input.series
        : input && typeof input === "object"
          ? snapshotToMetricRecords(input, timestampMs)
          : [];
  const flat = [];
  for (const item of initial) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.totalEvents === "number" && !item.name) {
      flat.push(...snapshotToMetricRecords(item, item.timestampMs ?? timestampMs));
    } else {
      flat.push(item);
    }
  }
  return flat;
}

/**
 * 组装 OTLP/HTTP `ExportMetricsServiceRequest` JSON 负载（支持 MetricsSnapshot 与自定义指标序列）。
 */
export function buildOtlpMetricsPayload(
  metricsSnapshotOrSeries = [],
  { serviceName = "equaxis-agent", serviceVersion = "0.4.10", redactionMode = "full", timestampMs = Date.now(), _statsOut = null } = {}
) {
  const mode = enforceExtendedRedactionMode(redactionMode);
  const grouped = new Map();
  for (const item of expandMetricsInput(metricsSnapshotOrSeries, timestampMs)) {
    const rawName = String(item.name ?? "").trim();
    const numeric = Number(item.value);
    if (!rawName || !Number.isFinite(numeric)) continue;
    const name = redactMetricTextField(rawName, mode, _statsOut).trim();
    if (!name) continue;
    const type = item.type === "gauge" ? "gauge" : "sum";
    const unit = redactMetricTextField(item.unit ?? "1", mode, _statsOut) || "1";
    const description = redactMetricTextField(item.description ?? "", mode, _statsOut);
    const timeMs = item.timeMs ?? item.timestampMs ?? timestampMs;
    const startTimeMs = item.startTimeMs ?? timeMs;
    const { value: safeAttrs, stats } = stripSourceBodyAndRedact(item.attributes ?? {}, { mode });
    mergeRedactionStats(_statsOut, stats);
    const dp = {
      attributes: toOtlpAttributes(safeAttrs && typeof safeAttrs === "object" ? safeAttrs : {}),
      timeUnixNano: msToUnixNanoString(timeMs),
      ...(Number.isFinite(Number(startTimeMs)) ? { startTimeUnixNano: msToUnixNanoString(startTimeMs) } : {}),
      ...(Number.isInteger(numeric) ? { asInt: String(numeric) } : { asDouble: numeric })
    };
    const key = `${type}:${name}:${unit}`;
    let entry = grouped.get(key);
    if (!entry) {
      entry = {
        name,
        ...(description ? { description } : {}),
        unit,
        type,
        isMonotonic: item.isMonotonic !== false,
        aggregationTemporality: Number.isInteger(item.aggregationTemporality) ? item.aggregationTemporality : 2,
        dataPoints: []
      };
      grouped.set(key, entry);
    }
    entry.dataPoints.push(dp);
  }
  const metrics = [...grouped.values()].map((e) =>
    e.type === "gauge"
      ? { name: e.name, ...(e.description ? { description: e.description } : {}), unit: e.unit, gauge: { dataPoints: e.dataPoints } }
      : {
          name: e.name,
          ...(e.description ? { description: e.description } : {}),
          unit: e.unit,
          sum: { aggregationTemporality: e.aggregationTemporality, isMonotonic: e.isMonotonic, dataPoints: e.dataPoints }
        }
  );
  const safeSvc = redactServiceMetadata(serviceName, serviceVersion, mode, _statsOut);
  return {
    resourceMetrics: [{
      resource: buildResourceBlock(safeSvc.serviceName, safeSvc.serviceVersion),
      scopeMetrics: [{ scope: { name: "equaxis.observability", version: safeSvc.serviceVersion }, metrics }]
    }]
  };
}

function resolveSeverity(level) {
  const norm = String(level ?? "info").trim().toLowerCase();
  if (norm === "debug" || norm === "trace") return { severityNumber: 5, severityText: "DEBUG" };
  if (norm === "warn" || norm === "warning") return { severityNumber: 13, severityText: "WARN" };
  if (["error", "blocked", "critical", "deny"].includes(norm)) return { severityNumber: 17, severityText: "ERROR" };
  return { severityNumber: 9, severityText: "INFO" };
}

/**
 * 组装 OTLP/HTTP `ExportLogsServiceRequest` JSON 负载，强制执行源码正文剥离与凭据脱敏。
 */
export function buildOtlpAuditLogsPayload(
  auditRecords = [],
  { serviceName = "equaxis-agent", serviceVersion = "0.4.10", redactionMode = "full", _statsOut = null } = {}
) {
  const effectiveMode = enforceExtendedRedactionMode(redactionMode);
  const logRecords = [];
  for (const raw of Array.isArray(auditRecords) ? auditRecords : []) {
    if (!raw || typeof raw !== "object") continue;
    const { value: safe, stats } = stripSourceBodyAndRedact(raw, { mode: effectiveMode });
    mergeRedactionStats(_statsOut, stats);
    const tsRaw = safe.timestampMs ?? (safe.timestamp ? Date.parse(safe.timestamp) : Date.now());
    const timeMs = Number.isFinite(Number(tsRaw)) && Number(tsRaw) >= 0 ? Math.floor(Number(tsRaw)) : Date.now();
    const { severityNumber, severityText } = resolveSeverity(safe.severity ?? safe.level ?? safe.outcome ?? safe.status);
    const bodyText =
      typeof safe.body === "string"
        ? safe.body
        : typeof safe.summary === "string"
          ? safe.summary
          : typeof safe.message === "string"
            ? safe.message
            : JSON.stringify(safe.body ?? { event: safe.event ?? safe.action ?? "audit", decision: safe.decision ?? safe.outcome ?? "recorded" });
    const { body: _b, attributes: nestedAttrs, data: nestedData, traceId: rawTraceId, spanId: rawSpanId, ...topFields } = safe;
    const attrInput = {
      ...topFields,
      ...(nestedData && typeof nestedData === "object" && !Array.isArray(nestedData) ? nestedData : {}),
      ...(nestedAttrs && typeof nestedAttrs === "object" && !Array.isArray(nestedAttrs) ? nestedAttrs : {})
    };
    const traceId = typeof rawTraceId === "string" && TRACE_ID_RE.test(rawTraceId.trim()) ? rawTraceId.trim().toLowerCase() : "";
    const spanId = typeof rawSpanId === "string" && SPAN_ID_RE.test(rawSpanId.trim()) ? rawSpanId.trim().toLowerCase() : "";
    logRecords.push({
      timeUnixNano: msToUnixNanoString(timeMs),
      observedTimeUnixNano: msToUnixNanoString(timeMs),
      severityNumber,
      severityText,
      body: { stringValue: bodyText },
      attributes: toOtlpAttributes(attrInput),
      ...(traceId ? { traceId } : {}),
      ...(spanId ? { spanId } : {})
    });
  }
  const safeSvc = redactServiceMetadata(serviceName, serviceVersion, effectiveMode, _statsOut);
  return {
    resourceLogs: [{
      resource: buildResourceBlock(safeSvc.serviceName, safeSvc.serviceVersion),
      scopeLogs: [{ scope: { name: "equaxis.observability", version: safeSvc.serviceVersion }, logRecords }]
    }]
  };
}

function requeueWithBackpressure(queue, batch, retryCounts, maxRetries, maxQueueSize, statBucket) {
  const requeueable = [];
  for (const item of batch) {
    const nextAttempt = (retryCounts.get(item) ?? 0) + 1;
    if (nextAttempt <= maxRetries) {
      retryCounts.set(item, nextAttempt);
      requeueable.push(item);
    } else {
      statBucket.dropped += 1;
    }
  }
  const avail = Math.max(0, maxQueueSize - queue.length);
  if (requeueable.length > avail) {
    const overflow = requeueable.length - avail;
    requeueable.splice(0, overflow);
    statBucket.dropped += overflow;
  }
  if (requeueable.length > 0) queue.unshift(...requeueable);
}

/**
 * 创建统一封装 Traces / Metrics / Audit Logs 一体化发送的 OTLP/HTTP JSON 导出器。
 */
export function createOtlpTelemetryExporter(options = {}) {
  const resolved = resolveExtendedOtlpConfig(options.config, options.env);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const serviceVersion = String(options.serviceVersion ?? resolved.serviceVersion ?? "0.4.10");
  const redactionMode =
    typeof options.redactionMode === "string" && options.redactionMode.trim().toLowerCase() === "preview"
      ? "preview"
      : "full";
  const contentCapture =
    options.contentCapture !== undefined
      ? normalizeOtlpContentCapture(options.contentCapture)
      : resolved.contentCapture;
  const posInt = (val, fallback, min = 1) => (Number.isInteger(val) && val >= min ? val : fallback);
  const maxBatchSize = posInt(options.maxBatchSize, resolved.maxBatchSize);
  const maxQueueSize = posInt(options.maxQueueSize, 512);
  const maxRetries = posInt(options.maxRetries, 3, 0);
  const flushIntervalMs = posInt(options.flushIntervalMs, resolved.flushIntervalMs, 50);
  const timeoutMs = posInt(options.timeoutMs, resolved.timeoutMs, 50);
  const traceExporter = createOtlpHttpExporter({
    ...options,
    config: { ...(options.config ?? {}), enabled: resolved.active && Boolean(resolved.tracesUrl), tracesEndpoint: resolved.tracesUrl, serviceName: resolved.serviceName, headers: resolved.tracesHeaders },
    env: {}, serviceVersion, redactionMode, contentCapture, maxBatchSize, maxQueueSize, maxRetries, flushIntervalMs, timeoutMs, fetchImpl
  });

  const active = resolved.active && typeof fetchImpl === "function";
  const metricsQueue = [];
  const logsQueue = [];
  const retryCounts = new WeakMap();
  const redactionStats = { total: 0, stripped: 0, byRule: {} };
  const channelStats = { metrics: { exported: 0, dropped: 0, errors: 0 }, logs: { exported: 0, dropped: 0, errors: 0 } };
  let timer = null;
  let flushing = null;
  let lastError = null;

  function ensureTimer() {
    if (timer || !active) return;
    timer = setInterval(() => {
      void flush();
    }, flushIntervalMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  function pushBounded(queue, item, statBucket) {
    if (queue.length >= maxQueueSize) {
      queue.shift();
      statBucket.dropped += 1;
    }
    queue.push(item);
    ensureTimer();
    if (queue.length >= maxBatchSize) void flush();
  }

  async function drainChannel(queue, url, headers, buildPayload, statBucket) {
    if (!url || queue.length === 0) return { ok: true, exported: 0 };
    let sent = 0;
    while (queue.length > 0) {
      const batch = queue.splice(0, maxBatchSize);
      try {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(buildPayload(batch)),
          signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined
        });
        if (!res.ok) throw new Error(`OTLP HTTP ${res.status}`);
        statBucket.exported += batch.length;
        sent += batch.length;
      } catch (error) {
        statBucket.errors += 1;
        lastError = error instanceof Error ? error.message : String(error);
        requeueWithBackpressure(queue, batch, retryCounts, maxRetries, maxQueueSize, statBucket);
        return { ok: false, exported: sent, error: lastError };
      }
    }
    return { ok: true, exported: sent };
  }

  async function flush() {
    if (!active) return { ok: true, active: false, exported: 0, channels: { traces: 0, metrics: 0, logs: 0 } };
    if (flushing) return flushing;
    flushing = (async () => {
      const baseOpts = { serviceName: resolved.serviceName, serviceVersion, redactionMode, _statsOut: redactionStats };
      const [traceRes, metricRes, logRes] = await Promise.all([
        traceExporter.active ? traceExporter.flush() : Promise.resolve({ ok: true, exported: 0 }),
        drainChannel(metricsQueue, resolved.metricsUrl, resolved.metricsHeaders, (b) => buildOtlpMetricsPayload(b, baseOpts), channelStats.metrics),
        drainChannel(logsQueue, resolved.logsUrl, resolved.logsHeaders, (b) => buildOtlpAuditLogsPayload(b, baseOpts), channelStats.logs)
      ]);
      const tracesCount = Number(traceRes.exported ?? 0);
      const metricsCount = Number(metricRes.exported ?? 0);
      const logsCount = Number(logRes.exported ?? 0);
      const err = traceRes.error ?? metricRes.error ?? logRes.error;
      return {
        ok: Boolean(traceRes.ok && metricRes.ok && logRes.ok),
        active: true,
        exported: tracesCount + metricsCount + logsCount,
        channels: { traces: tracesCount, metrics: metricsCount, logs: logsCount },
        ...(err ? { error: err } : {})
      };
    })().finally(() => {
      flushing = null;
    });
    return flushing;
  }

  return {
    active,
    enqueueSpan: (span) => (active && resolved.tracesUrl ? traceExporter.enqueueSpan(span) : false),
    recordMetric: (metricOrSnapshot) => {
      if (!active || !resolved.metricsUrl || !metricOrSnapshot || typeof metricOrSnapshot !== "object") return false;
      pushBounded(metricsQueue, metricOrSnapshot, channelStats.metrics);
      return true;
    },
    enqueueAuditLog: (record) => {
      if (!active || !resolved.logsUrl || !record || typeof record !== "object") return false;
      pushBounded(logsQueue, record, channelStats.logs);
      return true;
    },
    flush,
    async shutdown() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      const res = await flush();
      if (traceExporter.active) await traceExporter.shutdown();
      return res;
    },
    stats() {
      const tr = traceExporter.stats();
      return {
        active,
        serviceName: resolved.serviceName,
        tracesUrl: resolved.tracesUrl,
        metricsUrl: resolved.metricsUrl,
        logsUrl: resolved.logsUrl,
        queued: tr.queued + metricsQueue.length + logsQueue.length,
        exported: tr.exported + channelStats.metrics.exported + channelStats.logs.exported,
        dropped: tr.dropped + channelStats.metrics.dropped + channelStats.logs.dropped,
        errors: tr.errors + channelStats.metrics.errors + channelStats.logs.errors,
        lastError: lastError ?? tr.lastError,
        channels: {
          traces: { queued: tr.queued, exported: tr.exported, dropped: tr.dropped, errors: tr.errors },
          metrics: { queued: metricsQueue.length, ...channelStats.metrics },
          logs: { queued: logsQueue.length, ...channelStats.logs }
        },
        redactions: { total: redactionStats.total, stripped: redactionStats.stripped, byRule: { ...redactionStats.byRule } }
      };
    }
  };
}
