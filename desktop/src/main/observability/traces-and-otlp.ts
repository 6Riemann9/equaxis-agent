import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { withFileLease } from "#protocol/file-lease";
import type {
  ObservabilityTracesResult,
  OtlpConfigSaveInput,
  OtlpConfigSnapshot,
  OtlpExportActionInput,
  OtlpExportActionResult,
  PermissionMode,
  TraceRegressionCase,
  TraceReplayInput,
  TraceReplayResult,
  TraceRunSummary,
  TraceTranscriptResult
} from "../../shared/protocol.js";
import { publicEndpointOrigin } from "../../shared/privacy-endpoint.js";
import { atomicWriteJsonFile } from "../extras/shared.js";
import { importRepoModule } from "../paths.js";
import {
  resolveDesktopProjectConfigWritePath
} from "../settings/shared.js";
import {
  MAX_TRACES_RETURNED,
  MAX_EVENTS_SAFETY_CAP,
  DEFAULT_REPLAY_TIMEOUT_MS,
  MIN_REPLAY_TIMEOUT_MS,
  MAX_REPLAY_TIMEOUT_MS,
  REGRESSIONS_FILE_NAME,
  ALLOWED_REPLAY_MODES,
  ALLOWED_PERSIST_MIN_LEVELS,
  ALLOWED_LOCAL_LLM_IO_MODES,
  MIN_MAX_CONTENT_BYTES,
  MAX_MAX_CONTENT_BYTES,
  OTLP_CAPTURED_CONTENT_KEYS,
  type RawTelemetryEvent,
  type ObservabilityPkgModule,
  type EquaxisConfigPkgModule,
  type ObservabilityServiceContext,
  parseTimestampMs,
  readRegressionsFileSafe,
  toToolMetricsRows,
  globalConfigPathFromContext,
  readJsonObjectOrEmpty,
  normalizePersistMinLevel,
  normalizeLocalLlmIoMode,
  resolveEffectiveContentCapture,
  extractEditableOtlp,
  normalizeCompareCwd,
  normalizeDirCompareKey,
  resolveCaseOwnerCwd,
  detectSharedTelemetryDirectory,
  sanitizeRegressionCaseRecord,
  buildSpansFromTraceRun
} from "./shared.js";
import {
  buildAnonTraceOwnershipMap,
  buildSessionOwnershipMap,
  loadFullHistoryEventsForOwnership,
  resolveEventOwnership
} from "./ownership.js";
import { aggregateTracesFromEvents, computeTraceDiff, findTraceRunById } from "./trace-aggregation.js";
import { getTraceTranscript } from "./transcript.js";

/**
 * 读取项目（或全部已注册项目）真实遥测 JSONL，聚合历史 Trace 列表、指标、OTLP 状态及已保存回归用例（只读无磁盘副作用）。
 * 传入 `limit: 0`（默认）表示读取活跃文件及全部轮转归档的完整历史（带安全上限防极端超大文件 OOM）。
 */
export async function listObservabilityTraces(
  ctx: ObservabilityServiceContext,
  params: {
    cwd: string;
    limit?: number;
    includeArchives?: boolean;
    allProjects?: boolean;
    extraCwds?: Array<{ cwd: string; name?: string }>;
    maxTraces?: number;
  }
): Promise<ObservabilityTracesResult> {
  const resolvedCwd = path.resolve(params.cwd);
  const env = ctx.env ?? process.env;
  const requestedLimit =
    typeof params.limit === "number" && Number.isInteger(params.limit) && params.limit > 0
      ? Math.min(MAX_EVENTS_SAFETY_CAP, params.limit)
      : MAX_EVENTS_SAFETY_CAP;
  const maxTracesReturned =
    params.maxTraces === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : typeof params.maxTraces === "number" && Number.isInteger(params.maxTraces) && params.maxTraces > 0
        ? params.maxTraces
        : MAX_TRACES_RETURNED;
  const includeArchives = params.includeArchives !== false;

  const [configMod, obsMod] = await Promise.all([
    importRepoModule<EquaxisConfigPkgModule>("src/equaxis-config.mjs", ctx.repoRoot),
    importRepoModule<ObservabilityPkgModule>("packages/observability/index.mjs", ctx.repoRoot)
  ]);

  const globalConfigPath = globalConfigPathFromContext(ctx);
  const projectLabelOf = (p: string, explicit?: string): string => {
    const clean = explicit?.trim();
    if (clean) return clean;
    return path.basename(p) || p;
  };

  const readSingleProject = (projCwd: string, explicitName?: string) => {
    const absCwd = path.resolve(projCwd);
    const layers = configMod.loadEquaxisConfigLayers(absCwd, { globalConfigPath });
    const obsCfg = layers.effective?.observability ?? {};
    const telemetrySnap = obsMod.openProjectTelemetryReadOnly({
      cwd: absCwd,
      storage: obsCfg.storage,
      rootDir: obsCfg.rootDir,
      env,
      limit: requestedLimit,
      includeArchives
    });
    return {
      cwd: absCwd,
      name: projectLabelOf(absCwd, explicitName),
      obsCfg,
      telemetrySnap
    };
  };

  type ProjectSource = ReturnType<typeof readSingleProject> & {
    cwdNorm: string;
    dirKey: string;
    hasRegressionsFile: boolean;
    hasOwnData: boolean;
  };
  const enrichSource = (s: ReturnType<typeof readSingleProject>): ProjectSource => {
    const dirKey = normalizeDirCompareKey(s.telemetrySnap.dir);
    const hasRegressionsFile = fs.existsSync(path.join(s.telemetrySnap.dir, REGRESSIONS_FILE_NAME));
    const hasOwnData = s.telemetrySnap.events.length > 0 || s.telemetrySnap.exists || hasRegressionsFile;
    return { ...s, cwdNorm: normalizeCompareCwd(s.cwd), dirKey, hasRegressionsFile, hasOwnData };
  };

  const primary = enrichSource(readSingleProject(resolvedCwd));
  const otlpCfg = obsMod.resolveExtendedOtlpConfig(primary.obsCfg.otlp, env);
  const envOverrideActive = Boolean(
    env.OTEL_EXPORTER_OTLP_ENDPOINT ||
      env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
      env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ||
      env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT
  );

  const sources: ProjectSource[] = [primary];
  const seenTelemetryDirs = new Set<string>([primary.dirKey]);
  const dirToCwds = new Map<string, ProjectSource[]>([[primary.dirKey, [primary]]]);
  const registeredByCwdNorm = new Map<string, ProjectSource>([[primary.cwdNorm, primary]]);
  const activeProjectCwds = new Set<string>();
  if (primary.hasOwnData) activeProjectCwds.add(primary.cwdNorm);

  if (params.allProjects && Array.isArray(params.extraCwds)) {
    for (const item of params.extraCwds) {
      if (!item?.cwd) continue;
      try {
        const extra = enrichSource(readSingleProject(item.cwd, item.name));
        const existingReg = registeredByCwdNorm.get(extra.cwdNorm);
        if (!existingReg) {
          registeredByCwdNorm.set(extra.cwdNorm, extra);
        } else if (item.name?.trim()) {
          existingReg.name = item.name.trim();
          if (extra.cwdNorm === primary.cwdNorm) primary.name = item.name.trim();
        }
        const dirGroup = dirToCwds.get(extra.dirKey) ?? [];
        if (!dirGroup.some((entry) => entry.cwdNorm === extra.cwdNorm)) {
          dirGroup.push(extra);
          dirToCwds.set(extra.dirKey, dirGroup);
        }
        if (extra.hasOwnData) {
          activeProjectCwds.add(extra.cwdNorm);
        }
        if (!seenTelemetryDirs.has(extra.dirKey) && extra.hasOwnData) {
          seenTelemetryDirs.add(extra.dirKey);
          sources.push(extra);
        }
      } catch {
        // catch-ok: 单个项目配置或目录不可读时跳过，不阻塞其它项目
      }
    }
  }

  let allTraces: TraceRunSummary[] = [];
  const allEvents: RawTelemetryEvent[] = [];
  const regressions: TraceRegressionCase[] = [];
  const seenRegIds = new Set<string>();
  let totalSizeBytes = 0;
  let anyExists = false;
  let primaryFiltered = false;

  const redactIndexText = (rawText: string): string => {
    if (!rawText) return "";
    return String(obsMod.redactWithStats(rawText, { mode: "full" }).value);
  };
  const targetCwdNorm = normalizeCompareCwd(resolvedCwd);

  const registeredCwdNorms = new Set<string>(registeredByCwdNorm.keys());

  for (const src of sources) {
    if (src.telemetrySnap.exists || src.telemetrySnap.events.length > 0) anyExists = true;
    totalSizeBytes += src.telemetrySnap.sizeBytes;
    const regFile = path.join(src.telemetrySnap.dir, REGRESSIONS_FILE_NAME);
    const rawRegList = readRegressionsFileSafe(regFile);
    const linkedCwds = dirToCwds.get(src.dirKey) ?? [src];

    // 无论主活跃文件是否存在（包括仅余 .jsonl.1 归档的目录），在 limit 裁剪或禁用归档时均全量只读预扫描以还原完整归属映射
    const fullHistoryEvents = loadFullHistoryEventsForOwnership({
      cwd: src.cwd,
      obsCfg: src.obsCfg,
      obsMod,
      env,
      telemetrySnap: src.telemetrySnap,
      requestedLimit,
      includeArchives
    });

    const isSharedDir = detectSharedTelemetryDirectory({
      cwd: src.cwd,
      telemetryDir: src.telemetrySnap.dir,
      obsCfg: src.obsCfg,
      linkedCount: linkedCwds.length,
      events: fullHistoryEvents,
      regressions: rawRegList,
      obsMod
    });

    const sessionOwnershipMap = buildSessionOwnershipMap(fullHistoryEvents);
    const anonTraceOwnershipMap = buildAnonTraceOwnershipMap(fullHistoryEvents);

    const scopedEvents = params.allProjects
      ? src.telemetrySnap.events.filter((ev) => {
          const ownership = resolveEventOwnership(ev, sessionOwnershipMap, anonTraceOwnershipMap);
          if (ownership.status === "conflict") return false;
          if (ownership.status === "unique") return registeredCwdNorms.has(ownership.cwdNorm);
          // 共享目录严禁把未知来源事件混入跨项目汇总；非共享私有目录归属 src.cwdNorm
          return !isSharedDir && registeredCwdNorms.has(src.cwdNorm);
        })
      : src.telemetrySnap.events.filter((ev) => {
          const ownership = resolveEventOwnership(ev, sessionOwnershipMap, anonTraceOwnershipMap);
          if (ownership.status === "conflict") return false;
          if (isSharedDir) return ownership.status === "unique" && ownership.cwdNorm === targetCwdNorm;
          return ownership.status === "unknown" || ownership.cwdNorm === targetCwdNorm;
        });
    if (scopedEvents.length !== src.telemetrySnap.events.length) {
      primaryFiltered = true;
    }
    allEvents.push(...scopedEvents);

    // 跨源合并前传 Infinity 保留全部轮次，待全局统计 hasSiblingRuns 后再统一截断
    const projectTraces = aggregateTracesFromEvents(scopedEvents, {
      maxReturned: Number.POSITIVE_INFINITY
    }).flatMap((tr) => {
      const sessState = tr.sessionId ? sessionOwnershipMap.get(tr.sessionId) : undefined;
      if (sessState?.status === "conflict") return [];
      const resolvedProjectCwd =
        tr.projectCwd || (sessState?.status === "unique" ? sessState.cwd : undefined);
      if (resolvedProjectCwd) {
        const trOwnerNorm = normalizeCompareCwd(resolvedProjectCwd);
        if (!params.allProjects && trOwnerNorm !== targetCwdNorm) return [];
        if (params.allProjects && !registeredCwdNorms.has(trOwnerNorm)) return [];
        const matchedProj = registeredByCwdNorm.get(trOwnerNorm);
        return [
          {
            ...tr,
            projectCwd: resolvedProjectCwd,
            projectName: matchedProj?.name || path.basename(resolvedProjectCwd) || resolvedProjectCwd
          }
        ];
      }
      if (!isSharedDir) {
        return [{ ...tr, projectCwd: src.cwd, projectName: src.name }];
      }
      return [];
    });
    allTraces.push(...projectTraces);

    for (const reg of rawRegList) {
      const ownerCwd = resolveCaseOwnerCwd(reg, src.telemetrySnap.dir);
      const ownerNorm = ownerCwd ? normalizeCompareCwd(ownerCwd) : undefined;
      if (params.allProjects) {
        if (ownerNorm && !registeredCwdNorms.has(ownerNorm)) continue;
        if (!ownerNorm && isSharedDir) continue;
      } else {
        if (isSharedDir && ownerNorm !== targetCwdNorm) continue;
        if (!isSharedDir && ownerNorm && ownerNorm !== targetCwdNorm) continue;
      }
      if (seenRegIds.has(reg.id)) continue;
      seenRegIds.add(reg.id);
      const sanitized = sanitizeRegressionCaseRecord(reg, redactIndexText);
      regressions.push(ownerCwd && !sanitized.projectCwd ? { ...sanitized, projectCwd: ownerCwd } : sanitized);
    }
  }

  // 跨源合并后在截断 MAX_TRACES_RETURNED 前标记多轮歧义，防止 500 截断导致裸 traceId 误命中
  const countsByTraceId = new Map<string, number>();
  for (const tr of allTraces) {
    countsByTraceId.set(tr.traceId, (countsByTraceId.get(tr.traceId) ?? 0) + 1);
  }
  for (const tr of allTraces) {
    if ((countsByTraceId.get(tr.traceId) ?? 0) > 1) {
      tr.hasSiblingRuns = true;
    }
  }

  allTraces.sort((a, b) => parseTimestampMs(b.endedAt) - parseTimestampMs(a.endedAt));
  if (Number.isFinite(maxTracesReturned) && allTraces.length > maxTracesReturned) {
    allTraces = allTraces.slice(0, maxTracesReturned);
  }

  const m =
    sources.length === 1 && !primaryFiltered
      ? primary.telemetrySnap.metrics
      : obsMod.computeMetricsSnapshot(allEvents);

  return {
    cwd: resolvedCwd,
    telemetryFile: primary.telemetrySnap.filePath,
    exists: anyExists,
    sizeBytes: totalSizeBytes,
    totalEvents: m.totalEvents,
    projectCount: params.allProjects ? Math.max(1, activeProjectCwds.size) : 1,
    metrics: {
      totalEvents: m.totalEvents,
      errorCount: m.errorCount,
      blockedCount: m.blockedCount,
      toolCalls: m.toolCalls,
      toolErrors: m.toolErrors,
      toolSuccessRate: m.toolCalls > 0 ? m.toolSuccessRate : null,
      avgToolLatencyMs: m.toolCalls > 0 ? m.avgToolLatencyMs : null,
      p95ToolLatencyMs: m.toolCalls > 0 ? m.p95ToolLatencyMs : null,
      llmCalls: m.llmCalls,
      costUsd: m.costUsd,
      usage: { ...m.usage },
      prefixStability: {
        samples: m.prefixStability.samples,
        avgRatio: m.prefixStability.samples > 0 ? m.prefixStability.avgRatio : null,
        minRatio: m.prefixStability.samples > 0 ? m.prefixStability.minRatio : null,
        lastRatio: m.prefixStability.samples > 0 ? m.prefixStability.lastRatio : null
      },
      byTool: toToolMetricsRows(m.byTool)
    },
    otlp: {
      active: otlpCfg.active,
      serviceName: otlpCfg.serviceName,
      ...(otlpCfg.tracesUrl ? { tracesOrigin: publicEndpointOrigin(otlpCfg.tracesUrl) || otlpCfg.tracesUrl } : {}),
      ...(otlpCfg.metricsUrl ? { metricsOrigin: publicEndpointOrigin(otlpCfg.metricsUrl) || otlpCfg.metricsUrl } : {}),
      ...(otlpCfg.logsUrl ? { logsOrigin: publicEndpointOrigin(otlpCfg.logsUrl) || otlpCfg.logsUrl } : {}),
      redactionMode: String(primary.obsCfg.redactionMode ?? "full"),
      envOverrideActive
    },
    traces: allTraces,
    regressions,
    generatedAt: new Date().toISOString()
  };
}

/**
 * 读取当前生效与各层级的 OTel / OTLP 配置与用户隐私控制快照（Headers 仅返回键名，绝不回传凭据值）。
 */
export async function getOtlpConfigSnapshot(
  ctx: ObservabilityServiceContext,
  cwd: string
): Promise<OtlpConfigSnapshot> {
  const resolvedCwd = path.resolve(cwd);
  const env = ctx.env ?? process.env;
  const globalConfigPath = globalConfigPathFromContext(ctx);

  const [configMod, obsMod] = await Promise.all([
    importRepoModule<EquaxisConfigPkgModule>("src/equaxis-config.mjs", ctx.repoRoot),
    importRepoModule<ObservabilityPkgModule>("packages/observability/index.mjs", ctx.repoRoot)
  ]);

  const layers = configMod.loadEquaxisConfigLayers(resolvedCwd, { globalConfigPath });
  const obsCfg = layers.effective?.observability ?? {};
  const resolved = obsMod.resolveExtendedOtlpConfig(obsCfg.otlp, env);
  const contentCapture = resolveEffectiveContentCapture(obsCfg.otlp, resolved, env);
  const telemetrySnap = obsMod.openProjectTelemetryReadOnly({
    cwd: resolvedCwd,
    storage: obsCfg.storage,
    rootDir: obsCfg.rootDir,
    env,
    limit: 1
  });

  const envSignals: string[] = [];
  for (const key of [
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
    "OTEL_SERVICE_NAME",
    "OTEL_EXPORTER_OTLP_HEADERS",
    "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT",
    "EQUAXIS_OTLP_CAPTURE_PROMPTS",
    "EQUAXIS_OTLP_CAPTURE_RESPONSES",
    "EQUAXIS_OTLP_CAPTURE_TOOLS",
    "EQUAXIS_OTLP_CAPTURE_THINKING",
    "EQUAXIS_OTLP_CONTENT_MAX_BYTES"
  ]) {
    if (env[key]?.trim()) envSignals.push(key);
  }

  const envOverrideActive = envSignals.some((k) => k.startsWith("OTEL_EXPORTER_OTLP_"));
  const hasProjectOtlp = Boolean(
    (layers.project?.observability?.otlp && Object.keys(layers.project.observability.otlp).length > 0) ||
      layers.project?.observability?.localContentLink !== undefined ||
      layers.project?.observability?.persistMinLevel !== undefined ||
      layers.project?.observability?.captureLocalLlmIo !== undefined
  );
  const hasGlobalOtlp = Boolean(
    (layers.global?.observability?.otlp && Object.keys(layers.global.observability.otlp).length > 0) ||
      layers.global?.observability?.localContentLink !== undefined ||
      layers.global?.observability?.persistMinLevel !== undefined ||
      layers.global?.observability?.captureLocalLlmIo !== undefined
  );
  const configSource = envOverrideActive ? "env" : hasProjectOtlp ? "project" : hasGlobalOtlp ? "global" : "default";

  return {
    active: resolved.active,
    validUrl: resolved.validUrl,
    configSource,
    envOverrideActive,
    envSignals,
    serviceName: resolved.serviceName,
    serviceVersion: resolved.serviceVersion,
    redactionMode: String(obsCfg.redactionMode ?? "full"),
    storage: String(obsCfg.storage ?? "project-global"),
    telemetryFile: telemetrySnap.filePath,
    localContentLink: typeof obsCfg.localContentLink === "boolean" ? obsCfg.localContentLink : true,
    persistMinLevel: normalizePersistMinLevel(obsCfg.persistMinLevel, "info"),
    captureLocalLlmIo: normalizeLocalLlmIoMode(obsCfg.captureLocalLlmIo, "redacted"),
    capturePrompts: contentCapture.capturePrompts,
    captureResponses: contentCapture.captureResponses,
    captureTools: contentCapture.captureTools,
    captureThinking: contentCapture.captureThinking,
    maxContentBytes: contentCapture.maxContentBytes,
    traces: {
      enabled: resolved.active && Boolean(resolved.tracesUrl),
      ...(resolved.tracesUrl ? { endpointOrigin: publicEndpointOrigin(resolved.tracesUrl), configuredUrl: resolved.tracesUrl } : {})
    },
    metrics: {
      enabled: resolved.active && Boolean(resolved.metricsUrl),
      ...(resolved.metricsUrl ? { endpointOrigin: publicEndpointOrigin(resolved.metricsUrl), configuredUrl: resolved.metricsUrl } : {})
    },
    logs: {
      enabled: resolved.active && Boolean(resolved.logsUrl),
      ...(resolved.logsUrl ? { endpointOrigin: publicEndpointOrigin(resolved.logsUrl), configuredUrl: resolved.logsUrl } : {})
    },
    flushIntervalMs: resolved.flushIntervalMs,
    maxBatchSize: resolved.maxBatchSize,
    timeoutMs: resolved.timeoutMs,
    headerKeys: Object.keys(resolved.headers ?? {}).sort(),
    globalConfigPath: layers.globalPath,
    projectConfigPath: layers.projectPath,
    globalEditable: extractEditableOtlp(layers.global, layers.defaults),
    projectEditable: extractEditableOtlp(layers.project, layers.defaults)
  };
}

/**
 * 安全写入全局或项目层 `observability` 与 `observability.otlp` 配置，完整校验并保留其他所有配置项。
 */
export async function saveOtlpConfig(
  ctx: ObservabilityServiceContext,
  input: OtlpConfigSaveInput
): Promise<OtlpConfigSnapshot> {
  const resolvedCwd = path.resolve(input.cwd);
  const scope = input.scope === "project" ? "project" : "global";
  const targetFile =
    scope === "project"
      ? resolveDesktopProjectConfigWritePath(resolvedCwd, "equaxis.json")
      : globalConfigPathFromContext(ctx);

  if (input.persistMinLevel !== undefined && !ALLOWED_PERSIST_MIN_LEVELS.has(input.persistMinLevel)) {
    throw new Error(`Invalid observability.persistMinLevel "${String(input.persistMinLevel)}": must be debug, info, warn, or error`);
  }
  if (input.captureLocalLlmIo !== undefined && !ALLOWED_LOCAL_LLM_IO_MODES.has(input.captureLocalLlmIo)) {
    throw new Error(`Invalid observability.captureLocalLlmIo "${String(input.captureLocalLlmIo)}": must be off, redacted, or raw`);
  }
  if (input.maxContentBytes !== undefined) {
    const rounded = Number(input.maxContentBytes);
    if (!Number.isInteger(rounded) || rounded < MIN_MAX_CONTENT_BYTES || rounded > MAX_MAX_CONTENT_BYTES) {
      throw new Error(
        `Invalid observability.otlp.maxContentBytes: must be an integer between ${MIN_MAX_CONTENT_BYTES} and ${MAX_MAX_CONTENT_BYTES}`
      );
    }
  }

  const configMod = await importRepoModule<EquaxisConfigPkgModule>("src/equaxis-config.mjs", ctx.repoRoot);
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });

  await withFileLease(`${targetFile}.lock`, async () => {
    const raw = readJsonObjectOrEmpty(targetFile);
    const prevObs =
      raw.observability && typeof raw.observability === "object" && !Array.isArray(raw.observability)
        ? (raw.observability as Record<string, any>)
        : {};
    const prevOtlp =
      prevObs.otlp && typeof prevObs.otlp === "object" && !Array.isArray(prevObs.otlp)
        ? (prevObs.otlp as Record<string, any>)
        : {};
    const nextHeaders: Record<string, string> = {
      ...(prevOtlp.headers && typeof prevOtlp.headers === "object" && !Array.isArray(prevOtlp.headers)
        ? prevOtlp.headers
        : {})
    };
    for (const delKey of input.removeHeaderKeys ?? []) {
      delete nextHeaders[delKey];
    }
    for (const [k, v] of Object.entries(input.upsertHeaders ?? {})) {
      const cleanKey = k.trim();
      const cleanVal = String(v ?? "").trim();
      if (!cleanKey || !cleanVal) continue;
      nextHeaders[cleanKey] = cleanVal;
    }

    const endpoint = String(input.endpoint ?? "").trim();
    const tracesEndpoint = String(input.tracesEndpoint ?? "").trim();
    const serviceName = String(input.serviceName ?? "").trim() || "equaxis-agent";
    const flushIntervalMs =
      typeof input.flushIntervalMs === "number" && Number.isFinite(input.flushIntervalMs)
        ? Math.round(input.flushIntervalMs)
        : Number(prevOtlp.flushIntervalMs ?? 5000);
    const maxBatchSize =
      typeof input.maxBatchSize === "number" && Number.isFinite(input.maxBatchSize)
        ? Math.round(input.maxBatchSize)
        : Number(prevOtlp.maxBatchSize ?? 32);
    const timeoutMs =
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
        ? Math.round(input.timeoutMs)
        : Number(prevOtlp.timeoutMs ?? 5000);

    const nextOtlp: Record<string, any> = {
      ...prevOtlp,
      enabled: Boolean(input.enabled),
      endpoint,
      tracesEndpoint,
      serviceName,
      flushIntervalMs,
      maxBatchSize,
      timeoutMs,
      headers: nextHeaders,
      ...(input.capturePrompts !== undefined ? { capturePrompts: Boolean(input.capturePrompts) } : {}),
      ...(input.captureResponses !== undefined ? { captureResponses: Boolean(input.captureResponses) } : {}),
      ...(input.captureTools !== undefined ? { captureTools: Boolean(input.captureTools) } : {}),
      ...(input.captureThinking !== undefined ? { captureThinking: Boolean(input.captureThinking) } : {}),
      ...(input.maxContentBytes !== undefined ? { maxContentBytes: Math.round(input.maxContentBytes) } : {})
    };

    raw.observability = {
      ...prevObs,
      ...(input.localContentLink !== undefined ? { localContentLink: Boolean(input.localContentLink) } : {}),
      ...(input.persistMinLevel !== undefined ? { persistMinLevel: input.persistMinLevel } : {}),
      ...(input.captureLocalLlmIo !== undefined ? { captureLocalLlmIo: input.captureLocalLlmIo } : {}),
      otlp: nextOtlp
    };

    const migrated = configMod.migrateEquaxisConfig(structuredClone(raw), targetFile);
    configMod.validateEquaxisConfig(
      configMod.mergeConfig(configMod.DEFAULT_EQUAXIS_CONFIG, migrated),
      targetFile
    );

    atomicWriteJsonFile(targetFile, raw);
    ctx.services.clearHarnessCache(resolvedCwd);
    ctx.agentBridge.invalidateIdleRuntimes?.();
  });

  return await getOtlpConfigSnapshot(ctx, resolvedCwd);
}

/**
 * 执行 OTLP 负载预览（含 GenAI 语义字段、用户显式开启的内容采集预览与源码/密钥脱敏统计）、连通性探针测试或历史 Trace 补推。
 */
export async function exportOtlpTraces(
  ctx: ObservabilityServiceContext,
  input: OtlpExportActionInput
): Promise<OtlpExportActionResult> {
  const resolvedCwd = path.resolve(input.cwd);
  const mode = input.mode === "test" || input.mode === "push" ? input.mode : "preview";
  const env = ctx.env ?? process.env;
  const startedAt = performance.now();

  const [configMod, obsMod] = await Promise.all([
    importRepoModule<EquaxisConfigPkgModule>("src/equaxis-config.mjs", ctx.repoRoot),
    importRepoModule<ObservabilityPkgModule>("packages/observability/index.mjs", ctx.repoRoot)
  ]);

  const layers = configMod.loadEquaxisConfigLayers(resolvedCwd, {
    globalConfigPath: globalConfigPathFromContext(ctx)
  });
  const obsCfg = layers.effective?.observability ?? {};
  const otlpCfg = obsMod.resolveExtendedOtlpConfig(obsCfg.otlp, env);
  const contentCapture = resolveEffectiveContentCapture(obsCfg.otlp, otlpCfg, env);
  const anyContentCapture = Boolean(
    contentCapture.capturePrompts ||
      contentCapture.captureResponses ||
      contentCapture.captureTools ||
      contentCapture.captureThinking
  );
  const redactionMode =
    anyContentCapture || String(obsCfg.redactionMode ?? "full") === "disabled"
      ? "full"
      : String(obsCfg.redactionMode ?? "full");
  const versions = ctx.services.getVersions();

  let spans: Array<Record<string, unknown>> = [];
  if (mode === "test") {
    const now = Date.now();
    spans = [
      {
        traceId: obsMod.generateTraceId(),
        spanId: obsMod.generateSpanId(),
        name: "equaxis.otlp.connectivity_probe",
        kind: "INTERNAL",
        source: "observability-center",
        startedAtMs: now - 5,
        endedAtMs: now,
        status: "ok",
        attributes: {
          "equaxis.probe": true,
          "equaxis.workspace": path.basename(resolvedCwd)
        }
      }
    ];
  } else {
    const tracesData = await listObservabilityTraces(ctx, { cwd: resolvedCwd });
    const requestedTraceId = typeof input.traceId === "string" ? input.traceId.trim() : "";
    const targetTrace = requestedTraceId
      ? findTraceRunById(tracesData.traces, requestedTraceId)
      : tracesData.traces[0];
    if (requestedTraceId && !targetTrace) {
      return {
        ok: false,
        mode,
        active: otlpCfg.active,
        spanCount: 0,
        exported: 0,
        durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
        error: `Trace not found: ${requestedTraceId}`
      };
    }
    if (!targetTrace && mode === "push") {
      return {
        ok: false,
        mode,
        active: otlpCfg.active,
        spanCount: 0,
        exported: 0,
        durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
        error: "No trace available to export"
      };
    }
    if (targetTrace) {
      let transcript: TraceTranscriptResult | null = null;
      if (anyContentCapture && targetTrace.sessionId) {
        transcript = await getTraceTranscript(ctx, {
          cwd: resolvedCwd,
          sessionId: targetTrace.sessionId,
          startedAt: targetTrace.startedAt,
          endedAt: targetTrace.endedAt,
          objective: targetTrace.objective,
          entryIds: targetTrace.entryIds
        }).catch(() => null);
      }
      spans = buildSpansFromTraceRun(targetTrace, obsMod, {
        ...(transcript ? { transcript } : {}),
        ...(anyContentCapture ? { contentCapture } : {})
      });
    } else {
      const now = Date.now();
      spans = [
        {
          traceId: obsMod.generateTraceId(),
          spanId: obsMod.generateSpanId(),
          name: "equaxis.otlp.sample_span",
          kind: "INTERNAL",
          source: "observability-center",
          startedAtMs: now - 10,
          endedAtMs: now,
          status: "ok",
          attributes: {
            provider: "equaxis",
            model: "sample",
            toolName: "read",
            "equaxis.sample": true
          }
        }
      ];
    }
  }

  if (mode === "preview") {
    let totalRedacted = 0;
    let totalStripped = 0;
    for (const sp of spans) {
      for (const field of [sp.source, sp.sessionId]) {
        if (typeof field === "string" && field) {
          const { stats } = obsMod.stripSourceBodyAndRedact(field, { mode: redactionMode });
          totalRedacted += Number(stats?.total ?? 0);
          totalStripped += Number(stats?.stripped ?? 0);
        }
      }
      const attrs = (sp.attributes ?? {}) as Record<string, unknown>;
      if (anyContentCapture) {
        const contentAttrs: Record<string, unknown> = {};
        const metaAttrs: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(attrs)) {
          if (OTLP_CAPTURED_CONTENT_KEYS.has(k)) contentAttrs[k] = v;
          else metaAttrs[k] = v;
        }
        const { stats: metaStats } = obsMod.stripSourceBodyAndRedact(metaAttrs, { mode: redactionMode });
        const { stats: contentStats } = obsMod.redactWithStats(contentAttrs, { mode: "full" });
        totalRedacted += Number(metaStats?.total ?? 0) + Number(contentStats?.total ?? 0);
        totalStripped += Number(metaStats?.stripped ?? 0);
      } else {
        const { stats } = obsMod.stripSourceBodyAndRedact(attrs, { mode: redactionMode });
        totalRedacted += Number(stats?.total ?? 0);
        totalStripped += Number(stats?.stripped ?? 0);
      }
    }
    const payload = obsMod.buildOtlpTracesPayload(spans, {
      serviceName: otlpCfg.serviceName,
      serviceVersion: versions.equaxisVersion,
      redactionMode,
      ...(anyContentCapture ? { contentCapture } : {})
    });
    const serialized = JSON.stringify(payload, null, 2);
    const payloadPreview = serialized.length > 48_000 ? `${serialized.slice(0, 48_000)}\n... (truncated)` : serialized;
    return {
      ok: true,
      mode,
      active: otlpCfg.active,
      ...(otlpCfg.tracesUrl ? { tracesUrl: publicEndpointOrigin(otlpCfg.tracesUrl) || otlpCfg.tracesUrl } : {}),
      spanCount: spans.length,
      exported: 0,
      durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
      redactionStats: { total: totalRedacted, stripped: totalStripped },
      payloadPreview
    };
  }

  if (!otlpCfg.active || !otlpCfg.tracesUrl) {
    return {
      ok: false,
      mode,
      active: false,
      spanCount: spans.length,
      exported: 0,
      durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
      error: "OTLP exporter is not active. Enable OTLP and configure a valid HTTP(S) Collector endpoint first."
    };
  }

  const exporter = obsMod.createOtlpHttpExporter({
    config: {
      enabled: true,
      tracesEndpoint: otlpCfg.tracesUrl,
      serviceName: otlpCfg.serviceName,
      headers: otlpCfg.headers,
      timeoutMs: otlpCfg.timeoutMs,
      maxBatchSize: Math.max(2, spans.length + 1),
      ...(anyContentCapture ? contentCapture : {})
    },
    env: {},
    fetchImpl: ctx.fetchImpl ?? globalThis.fetch,
    serviceVersion: versions.equaxisVersion,
    redactionMode,
    ...(anyContentCapture ? { contentCapture } : {}),
    maxBatchSize: Math.max(2, spans.length + 1),
    maxRetries: 0,
    timeoutMs: otlpCfg.timeoutMs
  });

  for (const span of spans) {
    exporter.enqueueSpan(span);
  }
  const flushRes = await exporter.shutdown();
  const stats = exporter.stats();

  return {
    ok: Boolean(flushRes.ok),
    mode,
    active: true,
    tracesUrl: publicEndpointOrigin(otlpCfg.tracesUrl) || otlpCfg.tracesUrl,
    spanCount: spans.length,
    exported: Math.max(Number(flushRes.exported ?? 0), Number(stats.exported ?? 0)),
    durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
    ...(flushRes.error || stats.lastError ? { error: flushRes.error ?? stats.lastError ?? undefined } : {})
  };
}

/**
 * 基于真实 Equaxis Agent 会话重跑历史任务（可选切换模型与权限模式），并对比基线与新 Trace 差异。
 */
export async function replayTraceTask(
  ctx: ObservabilityServiceContext,
  input: TraceReplayInput
): Promise<TraceReplayResult> {
  const resolvedCwd = path.resolve(input.cwd);
  const prompt = String(input.prompt ?? "").trim();
  if (!prompt) throw new Error("Replay prompt must be a non-empty string");

  const requestedMode = input.permissionMode ?? "plan";
  const permissionMode: PermissionMode = ALLOWED_REPLAY_MODES.has(requestedMode) ? requestedMode : "plan";
  const timeoutRaw = Number(input.timeoutMs ?? DEFAULT_REPLAY_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(timeoutRaw)
    ? Math.min(MAX_REPLAY_TIMEOUT_MS, Math.max(MIN_REPLAY_TIMEOUT_MS, Math.round(timeoutRaw)))
    : DEFAULT_REPLAY_TIMEOUT_MS;

  const baselineSnap = input.baselineTraceId
    ? await listObservabilityTraces(ctx, { cwd: resolvedCwd }).catch(() => null)
    : null;
  const baselineTrace = input.baselineTraceId && baselineSnap
    ? findTraceRunById(baselineSnap.traces, input.baselineTraceId) ?? undefined
    : undefined;

  const startedAtPerf = performance.now();

  const { session } = await ctx.agentBridge.sessionsCreate({
    cwd: resolvedCwd,
    permissionMode
  });

  if (input.provider?.trim() && input.model?.trim()) {
    await ctx.agentBridge.agentSetModel({
      sessionId: session.id,
      provider: input.provider.trim(),
      modelId: input.model.trim()
    });
  }

  const RETRYABLE_TRANSIENT_RE =
    /\b(?:429|500|502|503|504|529)\b|rate[\s_-]?limit|too many requests|overloaded|temporarily unavailable|service unavailable|bad gateway|gateway timeout|econnreset|etimedout|epipe|socket hang up|fetch failed|network error|context[\s_-]?(?:length|window|overflow)|prompt is too long|maximum context/i;

  let settled = false;
  let settleResolve!: (err?: Error) => void;
  const finished = new Promise<Error | undefined>((resolve) => {
    settleResolve = resolve;
  });

  let sawRunning = false;
  let retryingOrCompacting = false;
  let pendingError: Error | null = null;
  let errorGraceTimer: ReturnType<typeof setTimeout> | null = null;
  const clearErrorGraceTimer = () => {
    if (errorGraceTimer) {
      clearTimeout(errorGraceTimer);
      errorGraceTimer = null;
    }
  };
  const settle = (err?: Error) => {
    if (settled) return;
    settled = true;
    clearErrorGraceTimer();
    settleResolve(err);
  };

  let costUsd = 0;
  let inputTokens = 0;
  let outputTokens = 0;

  const off = ctx.agentBridge.onAgentEvent((event) => {
    if (event.sessionId !== session.id) return;
    if (event.type === "status") {
      if (event.isRunning) {
        sawRunning = true;
        clearErrorGraceTimer();
      } else {
        settle(pendingError ?? undefined);
      }
      return;
    }
    if (event.type === "auto_retry_start" || event.type === "compaction_start") {
      retryingOrCompacting = true;
      clearErrorGraceTimer();
      pendingError = null;
      return;
    }
    if (event.type === "auto_retry_end") {
      retryingOrCompacting = false;
      if (!event.success) {
        pendingError = new Error(
          event.finalError || event.errorMessage || pendingError?.message || "Replay auto-retry failed"
        );
      } else {
        pendingError = null;
      }
      return;
    }
    if (event.type === "compaction_end") {
      retryingOrCompacting = Boolean(event.willRetry);
      if (event.willRetry) {
        pendingError = null;
      } else if (event.aborted) {
        pendingError = new Error(event.errorMessage || "Replay compaction aborted");
      }
      return;
    }
    if (event.type === "message_start") {
      clearErrorGraceTimer();
      pendingError = null;
      return;
    }
    if (event.type === "error") {
      const msg = event.message || "Replay run error";
      pendingError = new Error(msg);
      if (!sawRunning && !retryingOrCompacting && !RETRYABLE_TRANSIENT_RE.test(msg)) {
        clearErrorGraceTimer();
        errorGraceTimer = setTimeout(() => {
          errorGraceTimer = null;
          if (!retryingOrCompacting && pendingError) {
            settle(pendingError);
          }
        }, 50);
        errorGraceTimer.unref?.();
      }
      return;
    }
    if (event.type === "message_end") {
      if (event.aborted) {
        settle(new Error("Replay run aborted"));
        return;
      }
      costUsd += event.usage?.costUsd ?? 0;
      inputTokens += event.usage?.inputTokens ?? 0;
      outputTokens += event.usage?.outputTokens ?? 0;
      return;
    }
    if (event.type === "agent_end") {
      if (event.willRetry) {
        retryingOrCompacting = true;
        clearErrorGraceTimer();
        pendingError = null;
        return;
      }
      retryingOrCompacting = false;
      if (!sawRunning) {
        settle(pendingError ?? undefined);
      }
    }
  });

  const timer = setTimeout(() => {
    settle(new Error(`Replay timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();

  let runError: string | undefined;
  try {
    const sent = ctx.agentBridge
      .agentSend({
        sessionId: session.id,
        cwd: resolvedCwd,
        sessionFile: session.path,
        message: prompt,
        permissionMode
      })
      .then((res) => {
        if (!res.accepted) throw new Error("Replay prompt was not accepted");
      });

    const err = await Promise.race([finished, sent.then(() => finished)]);
    if (err) {
      runError = err.message;
      await ctx.agentBridge.agentAbort({ sessionId: session.id }).catch(() => undefined);
    }
  } catch (err) {
    runError = err instanceof Error ? err.message : String(err);
    await ctx.agentBridge.agentAbort({ sessionId: session.id }).catch(() => undefined);
  } finally {
    clearTimeout(timer);
    clearErrorGraceTimer();
    off();
  }

  const durationMs = Math.max(1, Math.round(performance.now() - startedAtPerf));
  ctx.services.clearHarnessCache(resolvedCwd);

  const afterSnap = await listObservabilityTraces(ctx, { cwd: resolvedCwd }).catch(() => null);
  // 严格按本次回放会话 sessionId 匹配，严禁兜底抓取同项目其他并发会话生成虚假 Diff
  const newTrace = afterSnap?.traces.find((item) => item.sessionId === session.id);

  const diff = baselineTrace && newTrace ? computeTraceDiff(baselineTrace, newTrace) : undefined;

  return {
    ok: !runError,
    sessionId: session.id,
    sessionPath: session.path,
    ...(input.baselineTraceId ? { baselineTraceId: input.baselineTraceId } : {}),
    ...(newTrace ? { newTraceId: newTrace.runId ?? newTrace.traceId } : {}),
    durationMs,
    costUsd: Number(Math.max(costUsd, newTrace?.costUsd ?? 0).toFixed(6)),
    usage: {
      inputTokens: Math.max(inputTokens, newTrace?.usage.inputTokens ?? 0),
      outputTokens: Math.max(outputTokens, newTrace?.usage.outputTokens ?? 0)
    },
    ...(newTrace ? { newTrace } : {}),
    ...(diff ? { diff } : {}),
    ...(runError ? { error: runError } : {})
  };
}

export {
  saveTraceRegressionCase,
  deleteTraceRegressionCase,
  getTraceRegressionSnapshot
} from "./regression-store.js";
