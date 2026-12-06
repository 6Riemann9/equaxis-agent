import { createMemoryTelemetrySink, createTelemetryHub } from "./bus.mjs";
import { createDiagnosticBundle } from "./diagnostics.mjs";
import { createBasicRuntimeChecks, createDoctorRegistry, formatDoctorReport } from "./doctor.mjs";
import { computeMetricsSnapshot } from "./metrics.mjs";
import {
  buildOtlpTracesPayload,
  createOtlpHttpExporter,
  resolveOtlpConfig,
  spanToOtlpJson,
  stripSourceBodyAndRedact,
  toOtlpAttributes
} from "./otlp.mjs";
import {
  buildOtlpAuditLogsPayload,
  buildOtlpMetricsPayload,
  createOtlpTelemetryExporter,
  resolveExtendedOtlpConfig
} from "./otlp-extended.mjs";
import { projectSlugForRoot, resolveGitCommonRoot, resolveTelemetryRoot } from "./paths.mjs";
import { STRUCTURAL_METADATA_KEYS, redactSensitiveValue, redactWithStats } from "./redact.mjs";
import { createSpanTracker, extractTraceEnv, generateSpanId, generateTraceId, injectTraceEnv, isValidSpanId, isValidTraceId } from "./span.mjs";
import { createRotatingJsonlStore } from "./store.mjs";

export {
  STRUCTURAL_METADATA_KEYS,
  buildOtlpAuditLogsPayload,
  buildOtlpMetricsPayload,
  buildOtlpTracesPayload,
  computeMetricsSnapshot,
  createBasicRuntimeChecks,
  createDiagnosticBundle,
  createDoctorRegistry,
  createMemoryTelemetrySink,
  createOtlpHttpExporter,
  createOtlpTelemetryExporter,
  createRotatingJsonlStore,
  createSpanTracker,
  createTelemetryHub,
  extractTraceEnv,
  formatDoctorReport,
  generateSpanId,
  generateTraceId,
  injectTraceEnv,
  isValidSpanId,
  isValidTraceId,
  projectSlugForRoot,
  redactSensitiveValue,
  redactWithStats,
  resolveExtendedOtlpConfig,
  resolveGitCommonRoot,
  resolveOtlpConfig,
  resolveTelemetryRoot,
  spanToOtlpJson,
  stripSourceBodyAndRedact,
  toOtlpAttributes
};

/**
 * 纯只读打开项目遥测存储并返回汇总指标与最近事件（目录不存在时零磁盘副作用）。
 */
export function openProjectTelemetryReadOnly({
  cwd = process.cwd(),
  storage = "project-global",
  rootDir = "",
  homeDir,
  env = process.env,
  limit = 2000,
  includeArchives = false,
  fileName = "events.jsonl"
} = {}) {
  const dir = resolveTelemetryRoot({ cwd, storage, rootDir, homeDir, env });
  const store = createRotatingJsonlStore({ dir, fileName });
  const storeStats = store.stats();
  const events = storeStats.exists || includeArchives
    ? store.readEvents({ limit, includeArchives })
    : [];
  const metrics = computeMetricsSnapshot(events);
  return {
    dir,
    filePath: store.filePath,
    exists: storeStats.exists,
    sizeBytes: storeStats.sizeBytes,
    events,
    metrics,
    storeStats
  };
}
