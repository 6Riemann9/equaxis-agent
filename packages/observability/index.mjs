import { createMemoryTelemetrySink, createTelemetryHub } from "./bus.mjs";
import { createDiagnosticBundle } from "./diagnostics.mjs";
import { createBasicRuntimeChecks, createDoctorRegistry, formatDoctorReport } from "./doctor.mjs";
import {
  createLlmPayloadStore,
  normalizeLocalLlmIoMode,
  normalizeProviderRequestPayload,
  readTraceLlmPayloads
} from "./llm-payload-store.mjs";
import {
  analyzeProjectFriction,
  clusterFrictionSignals,
  compareRsiWindowMetrics,
  extractFrictionSignals
} from "./friction.mjs";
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
import { listTelemetryCandidateDirs, projectSlugForRoot, resolveGitCommonRoot, resolveTelemetryRoot } from "./paths.mjs";
import { STRUCTURAL_METADATA_KEYS, redactSensitiveValue, redactWithStats } from "./redact.mjs";
import { createSpanTracker, extractTraceEnv, generateSpanId, generateTraceId, injectTraceEnv, isValidSpanId, isValidTraceId } from "./span.mjs";
import { createRotatingJsonlStore } from "./store.mjs";

export {
  STRUCTURAL_METADATA_KEYS,
  analyzeProjectFriction,
  buildOtlpAuditLogsPayload,
  buildOtlpMetricsPayload,
  buildOtlpTracesPayload,
  clusterFrictionSignals,
  compareRsiWindowMetrics,
  computeMetricsSnapshot,
  createBasicRuntimeChecks,
  createDiagnosticBundle,
  createDoctorRegistry,
  createLlmPayloadStore,
  createMemoryTelemetrySink,
  createOtlpHttpExporter,
  createOtlpTelemetryExporter,
  createRotatingJsonlStore,
  createSpanTracker,
  createTelemetryHub,
  extractFrictionSignals,
  extractTraceEnv,
  formatDoctorReport,
  generateSpanId,
  generateTraceId,
  injectTraceEnv,
  isValidSpanId,
  isValidTraceId,
  normalizeLocalLlmIoMode,
  normalizeProviderRequestPayload,
  projectSlugForRoot,
  readTraceLlmPayloads,
  redactSensitiveValue,
  redactWithStats,
  resolveExtendedOtlpConfig,
  resolveGitCommonRoot,
  resolveOtlpConfig,
  resolveTelemetryRoot,
  listTelemetryCandidateDirs,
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
  const candidates = listTelemetryCandidateDirs({ cwd, storage, rootDir, homeDir, env });
  let dir = candidates[0];
  let store = createRotatingJsonlStore({ dir, fileName });
  let storeStats = store.stats();
  if (!storeStats.exists) {
    for (let i = 1; i < candidates.length; i += 1) {
      const altStore = createRotatingJsonlStore({ dir: candidates[i], fileName });
      const altStats = altStore.stats();
      if (altStats.exists) {
        dir = candidates[i];
        store = altStore;
        storeStats = altStats;
        break;
      }
    }
  }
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
