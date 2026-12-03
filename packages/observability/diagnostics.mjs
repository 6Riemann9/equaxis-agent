import path from "node:path";
import { computeMetricsSnapshot } from "./metrics.mjs";
import { redactWithStats } from "./redact.mjs";

function mergeStats(acc, next) {
  if (!next || !next.total) return;
  acc.total += next.total;
  for (const [rule, count] of Object.entries(next.byRule ?? {})) {
    acc.byRule[rule] = (acc.byRule[rule] ?? 0) + count;
  }
}

/**
 * 构建强制脱敏的 Equaxis 排障诊断包（Diagnostic Bundle），只读无副作用。
 */
export function createDiagnosticBundle({
  projectRoot = process.cwd(),
  cwd = projectRoot,
  config = null,
  doctorReport = null,
  events = [],
  spans = [],
  metrics = null,
  versions = {},
  redactionMode = "full",
  maxEvents = 200,
  maxSpans = 100
} = {}) {
  const mode = redactionMode === "disabled" ? "full" : redactionMode;
  const stats = { total: 0, byRule: {} };

  const safeConfig = redactWithStats(config, { mode });
  mergeStats(stats, safeConfig.stats);

  const boundedEvents = Array.isArray(events) ? events.slice(-Math.max(1, maxEvents)) : [];
  const safeEvents = redactWithStats(boundedEvents, { mode });
  mergeStats(stats, safeEvents.stats);

  const boundedSpans = Array.isArray(spans) ? spans.slice(-Math.max(1, maxSpans)) : [];
  const safeSpans = redactWithStats(boundedSpans, { mode });
  mergeStats(stats, safeSpans.stats);

  const safeDoctor = redactWithStats(doctorReport, { mode });
  mergeStats(stats, safeDoctor.stats);

  const computedMetrics = metrics ?? computeMetricsSnapshot(safeEvents.value ?? []);

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    projectRoot: path.resolve(projectRoot),
    cwd: path.resolve(cwd),
    runtime: {
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      pid: process.pid
    },
    versions: { ...versions },
    doctor: safeDoctor.value,
    metrics: computedMetrics,
    config: safeConfig.value,
    recentEvents: safeEvents.value,
    recentSpans: safeSpans.value,
    redactions: stats
  };
}
