import { assertTelemetrySink, createEventEnvelope, createSpanRecord } from "#protocol/telemetry";
import { computeMetricsSnapshot } from "./metrics.mjs";
import { redactWithStats } from "./redact.mjs";
import { createSpanTracker, generateTraceId } from "./span.mjs";

function matchesQuery(item, filter = {}) {
  if (filter.event && item.event !== filter.event) return false;
  if (filter.source && item.source !== filter.source) return false;
  if (filter.level && item.level !== filter.level) return false;
  if (filter.kind && item.kind !== filter.kind) return false;
  if (filter.sessionId && item.sessionId !== filter.sessionId) return false;
  if (filter.traceId && item.traceId !== filter.traceId) return false;
  if (filter.since && String(item.timestamp ?? "") < String(filter.since)) return false;
  return true;
}

function mergeRedactionStats(target, delta) {
  if (!delta || !delta.total) return;
  target.total += delta.total;
  for (const [rule, count] of Object.entries(delta.byRule ?? {})) {
    target.byRule[rule] = (target.byRule[rule] ?? 0) + count;
  }
}

/**
 * 内存环形缓冲 TelemetrySink 实现（纯只读/仅追加内存流，绝不写入磁盘）。
 */
export function createMemoryTelemetrySink({ maxEvents = 500, redactionMode = "full" } = {}) {
  const hub = createTelemetryHub({ maxEvents, redactionMode });
  return assertTelemetrySink({
    version: 1,
    emit: (rawEnvelope) => hub.emit(rawEnvelope),
    query: (filter) => hub.query(filter),
    subscribe: (listener) => hub.subscribe(listener),
    stats: () => hub.stats(),
    metrics: (opts) => hub.metrics(opts),
    clear: () => hub.clear()
  });
}

/**
 * 进程内共享遥测总线（TelemetryHub）：
 * 统一汇集多扩展事件、自动脱敏、有界内存缓冲、可选持久化 JSONL、Span 追踪与 OTLP 导出。
 */
export function createTelemetryHub({
  maxEvents = 500,
  maxSpans = 200,
  redactionMode = "full",
  store = null,
  otlp = null,
  defaultTraceId = generateTraceId(),
  defaultParentSpanId = undefined,
  defaultSessionId = undefined
} = {}) {
  const limit = Number.isInteger(maxEvents) && maxEvents > 0 ? maxEvents : 500;
  const spanLimit = Number.isInteger(maxSpans) && maxSpans > 0 ? maxSpans : 200;
  const events = [];
  const recentSpans = [];
  const listeners = new Set();
  const byLevel = { debug: 0, info: 0, warn: 0, error: 0 };
  const byEvent = new Map();
  const redactionStats = { total: 0, byRule: {} };

  let totalEmitted = 0;
  let droppedEvents = 0;
  let subscriberErrors = 0;
  let writeErrors = 0;
  let disposePromise = null;

  function recordSpan(rawSpan) {
    const { value: safeAttrs, stats: attrStats } = redactWithStats(rawSpan.attributes ?? {}, { mode: redactionMode });
    mergeRedactionStats(redactionStats, attrStats);
    const safeEvents = Array.isArray(rawSpan.events)
      ? rawSpan.events.map((ev) => {
          const { value: evAttrs, stats: evStats } = redactWithStats(ev.attributes ?? {}, { mode: redactionMode });
          mergeRedactionStats(redactionStats, evStats);
          return { ...ev, attributes: evAttrs };
        })
      : [];

    const normalized = createSpanRecord({
      ...rawSpan,
      attributes: safeAttrs,
      events: safeEvents
    });

    recentSpans.push(normalized);
    if (recentSpans.length > spanLimit) {
      recentSpans.splice(0, recentSpans.length - spanLimit);
    }

    if (otlp && typeof otlp.enqueueSpan === "function") {
      otlp.enqueueSpan(normalized);
    }
    return normalized;
  }

  const spanTracker = createSpanTracker({
    defaultTraceId,
    defaultParentSpanId,
    defaultSessionId,
    onSpanEnd: (record) => {
      recordSpan(record);
    }
  });

  function emit(rawEnvelope) {
    const normalized = createEventEnvelope({
      traceId: rawEnvelope?.traceId ?? spanTracker.defaultTraceId,
      ...(rawEnvelope?.parentSpanId === undefined && spanTracker.defaultParentSpanId
        ? { parentSpanId: spanTracker.defaultParentSpanId }
        : {}),
      ...(rawEnvelope?.sessionId === undefined && spanTracker.defaultSessionId
        ? { sessionId: spanTracker.defaultSessionId }
        : {}),
      ...rawEnvelope
    });
    const { value: safeData, stats: dataStats } = redactWithStats(normalized.data, { mode: redactionMode });
    mergeRedactionStats(redactionStats, dataStats);
    const safeEnvelope = {
      ...normalized,
      data: safeData
    };

    totalEmitted += 1;
    byLevel[safeEnvelope.level] = (byLevel[safeEnvelope.level] ?? 0) + 1;
    byEvent.set(safeEnvelope.event, (byEvent.get(safeEnvelope.event) ?? 0) + 1);

    events.push(safeEnvelope);
    if (events.length > limit) {
      const overflow = events.length - limit;
      events.splice(0, overflow);
      droppedEvents += overflow;
    }

    if (store && typeof store.append === "function") {
      const outcome = store.append(safeEnvelope);
      if (outcome && outcome.ok === false) {
        writeErrors += 1;
      }
    }

    for (const listener of listeners) {
      try {
        listener(safeEnvelope);
      } catch {
        subscriberErrors += 1;
      }
    }
    return safeEnvelope;
  }

  function query(filter = {}) {
    const list = events.filter((item) => matchesQuery(item, filter));
    const maxOut = Number.isInteger(filter.limit) && filter.limit > 0 ? filter.limit : list.length;
    return list.slice(-maxOut);
  }

  function subscribe(listener) {
    if (typeof listener !== "function") {
      throw new Error("Telemetry listener must be a function");
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function otlpStats() {
    if (otlp && typeof otlp.stats === "function") return otlp.stats();
    return {
      active: false,
      tracesUrl: "",
      serviceName: "equaxis-agent",
      queued: 0,
      exported: 0,
      dropped: 0,
      errors: 0,
      lastError: null
    };
  }

  function stats() {
    const otlpSummary = otlpStats();
    return {
      totalEmitted,
      buffered: events.length,
      maxEvents: limit,
      byLevel: { ...byLevel },
      byEvent: Object.fromEntries(byEvent.entries()),
      errorCount: byLevel.error ?? 0,
      droppedEvents,
      subscriberErrors,
      writeErrors,
      redactions: {
        total: redactionStats.total,
        byRule: { ...redactionStats.byRule }
      },
      activeSpans: spanTracker.activeCount(),
      bufferedSpans: recentSpans.length,
      otlp: otlpSummary
    };
  }

  function metrics(options = {}) {
    let sourceEvents = events;
    if (options.includeDisk && store && typeof store.readEvents === "function") {
      const diskEvents = store.readEvents({
        limit: options.limit ?? 2000,
        includeArchives: Boolean(options.includeArchives)
      });
      if (diskEvents.length > 0 || events.length === 0) {
        sourceEvents = diskEvents;
      }
    }
    const otlpSummary = otlpStats();
    return computeMetricsSnapshot(sourceEvents, {
      redactions: redactionStats,
      diagnostics: {
        droppedEvents,
        subscriberErrors,
        writeErrors,
        otlpExported: otlpSummary.exported,
        otlpDropped: otlpSummary.dropped,
        otlpErrors: otlpSummary.errors
      }
    });
  }

  function scoped(source) {
    const cleanSource = String(source ?? "equaxis").trim() || "equaxis";
    return assertTelemetrySink({
      version: 1,
      source: cleanSource,
      get defaultTraceId() {
        return spanTracker.defaultTraceId;
      },
      get defaultParentSpanId() {
        return spanTracker.defaultParentSpanId;
      },
      setTraceContext: (ctx) => spanTracker.setTraceContext(ctx),
      rebindActiveSpanTrace: (key, next) => spanTracker.rebindActiveSpanTrace(key, next),
      emit(rawEnvelope = {}) {
        return emit({
          ...rawEnvelope,
          source: rawEnvelope?.source ?? cleanSource
        });
      },
      query,
      subscribe,
      stats,
      metrics,
      clear,
      startSpan(opts = {}) {
        return spanTracker.startSpan({
          ...opts,
          source: opts?.source ?? cleanSource
        });
      },
      getActiveSpan: (key) => spanTracker.getActiveSpan(key),
      endSpan: (key, opts) => spanTracker.endSpan(key, opts),
      recordSpan(rawSpan = {}) {
        return recordSpan({
          ...rawSpan,
          source: rawSpan?.source ?? cleanSource
        });
      },
      getRecentSpans: (limitSpans = 50) => recentSpans.slice(-Math.max(1, limitSpans)),
      otlpStats,
      flush
    });
  }

  function clear() {
    events.length = 0;
  }

  async function flush() {
    if (otlp && typeof otlp.flush === "function") {
      return await otlp.flush();
    }
    return { ok: true, active: false, exported: 0 };
  }

  async function dispose() {
    if (disposePromise) return disposePromise;
    disposePromise = (async () => {
      spanTracker.endAll("dispose");
      if (otlp && typeof otlp.shutdown === "function") {
        await otlp.shutdown();
      }
      listeners.clear();
    })();
    return disposePromise;
  }

  const hub = {
    version: 1,
    get defaultTraceId() {
      return spanTracker.defaultTraceId;
    },
    get defaultParentSpanId() {
      return spanTracker.defaultParentSpanId;
    },
    setTraceContext: (ctx) => spanTracker.setTraceContext(ctx),
    rebindActiveSpanTrace: (key, next) => spanTracker.rebindActiveSpanTrace(key, next),
    emit,
    query,
    subscribe,
    stats,
    metrics,
    clear,
    startSpan: (opts) => spanTracker.startSpan(opts),
    getActiveSpan: (key) => spanTracker.getActiveSpan(key),
    endSpan: (key, opts) => spanTracker.endSpan(key, opts),
    recordSpan,
    getRecentSpans: (limitSpans = 50) => recentSpans.slice(-Math.max(1, limitSpans)),
    otlpStats,
    scoped,
    flush,
    dispose
  };

  return assertTelemetrySink(hub);
}
