import crypto from "node:crypto";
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
  TraceRegressionSaveInput,
  TraceRegressionSnapshot,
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
  MAX_REGRESSION_CASES,
  DEFAULT_REPLAY_TIMEOUT_MS,
  MIN_REPLAY_TIMEOUT_MS,
  MAX_REPLAY_TIMEOUT_MS,
  REGRESSIONS_FILE_NAME,
  EVAL_SNAPSHOTS_DIR_NAME,
  ALLOWED_REPLAY_MODES,
  ALLOWED_PERSIST_MIN_LEVELS,
  ALLOWED_LOCAL_LLM_IO_MODES,
  MIN_MAX_CONTENT_BYTES,
  MAX_MAX_CONTENT_BYTES,
  SAFE_CASE_ID_RE,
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
  assertValidCaseId,
  clipPreviewText,
  extractEditableOtlp,
  normalizeCompareCwd,
  normalizeDirCompareKey,
  extractEventProjectCwd,
  resolveCaseOwnerCwd,
  readSnapshotProjectCwdSafe,
  detectSharedTelemetryDirectory,
  filterOwnedRegressionCases,
  sanitizeRegressionCaseRecord,
  buildSpansFromTraceRun
} from "./shared.js";
import { traceKeyOf } from "../../shared/observability-id.js";
import { aggregateTracesFromEvents, computeTraceDiff, findTraceRunById } from "./trace-aggregation.js";
import { getTraceTranscript } from "./transcript.js";
import { buildTranscriptFromLlmPayloads, getTraceLlmPayloads } from "./llm-payloads.js";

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
  }
): Promise<ObservabilityTracesResult> {
  const resolvedCwd = path.resolve(params.cwd);
  const env = ctx.env ?? process.env;
  const requestedLimit =
    typeof params.limit === "number" && Number.isInteger(params.limit) && params.limit > 0
      ? Math.min(MAX_EVENTS_SAFETY_CAP, params.limit)
      : MAX_EVENTS_SAFETY_CAP;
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
    if (src.telemetrySnap.exists) anyExists = true;
    totalSizeBytes += src.telemetrySnap.sizeBytes;
    const regFile = path.join(src.telemetrySnap.dir, REGRESSIONS_FILE_NAME);
    const rawRegList = readRegressionsFileSafe(regFile);
    const linkedCwds = dirToCwds.get(src.dirKey) ?? [src];

    // 当调用方传了较小的尾读 limit 或禁止归档时，额外仅在内部扫描一次全量事件以还原完整 sessionCwdMap 与多项目检测（绝不扩大返回窗口）
    const fullHistoryEvents =
      src.telemetrySnap.exists && (requestedLimit < MAX_EVENTS_SAFETY_CAP || !includeArchives)
        ? obsMod.openProjectTelemetryReadOnly({
            cwd: src.cwd,
            storage: src.obsCfg.storage,
            rootDir: src.obsCfg.rootDir,
            env,
            limit: MAX_EVENTS_SAFETY_CAP,
            includeArchives: true
          }).events
        : src.telemetrySnap.events;

    const isSharedDir = detectSharedTelemetryDirectory({
      cwd: src.cwd,
      telemetryDir: src.telemetrySnap.dir,
      obsCfg: src.obsCfg,
      linkedCount: linkedCwds.length,
      events: fullHistoryEvents,
      regressions: rawRegList,
      obsMod
    });

    const sessionCwdMap = new Map<string, string>();
    for (const ev of fullHistoryEvents) {
      const sid = typeof ev.sessionId === "string" ? ev.sessionId.trim() : "";
      const c = extractEventProjectCwd(ev);
      if (sid && c && !sessionCwdMap.has(sid)) sessionCwdMap.set(sid, c);
    }

    const resolveEventOwnerNorm = (ev: RawTelemetryEvent): string | undefined => {
      const explicitCwd = extractEventProjectCwd(ev);
      const sid = typeof ev.sessionId === "string" ? ev.sessionId.trim() : "";
      const evOwner = explicitCwd ?? (sid ? sessionCwdMap.get(sid) : undefined);
      return evOwner ? normalizeCompareCwd(evOwner) : undefined;
    };

    const scopedEvents = params.allProjects
      ? src.telemetrySnap.events.filter((ev) => {
          const ownerNorm = resolveEventOwnerNorm(ev);
          if (ownerNorm) return registeredCwdNorms.has(ownerNorm);
          // 共享目录严禁把未知来源事件混入跨项目汇总；非共享私有目录归属 src.cwdNorm
          return !isSharedDir && registeredCwdNorms.has(src.cwdNorm);
        })
      : src.telemetrySnap.events.filter((ev) => {
          const ownerNorm = resolveEventOwnerNorm(ev);
          if (isSharedDir) return ownerNorm === targetCwdNorm;
          return !ownerNorm || ownerNorm === targetCwdNorm;
        });
    if (scopedEvents.length !== src.telemetrySnap.events.length) {
      primaryFiltered = true;
    }
    allEvents.push(...scopedEvents);

    const projectTraces = aggregateTracesFromEvents(scopedEvents).flatMap((tr) => {
      const resolvedProjectCwd = tr.projectCwd || (tr.sessionId ? sessionCwdMap.get(tr.sessionId) : undefined);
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
  if (allTraces.length > MAX_TRACES_RETURNED) {
    allTraces = allTraces.slice(0, MAX_TRACES_RETURNED);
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

function loadProjectTelemetryMeta(
  ctx: ObservabilityServiceContext,
  resolvedCwd: string,
  configMod: EquaxisConfigPkgModule,
  obsMod: ObservabilityPkgModule
) {
  const env = ctx.env ?? process.env;
  const layers = configMod.loadEquaxisConfigLayers(resolvedCwd, {
    globalConfigPath: globalConfigPathFromContext(ctx)
  });
  const obsCfg = layers.effective?.observability ?? {};
  const rawTelemetrySnap = obsMod.openProjectTelemetryReadOnly({
    cwd: resolvedCwd,
    storage: obsCfg.storage,
    rootDir: obsCfg.rootDir,
    env,
    limit: MAX_EVENTS_SAFETY_CAP,
    includeArchives: true
  });
  return { obsCfg, rawTelemetrySnap };
}

/**
 * 将历史失败或关键 Trace 转为结构化回归用例，并执行 Copy-on-Save 写前强脱敏快照固化至 `<telemetryDir>/eval-snapshots/<caseId>.json`。
 */
export async function saveTraceRegressionCase(
  ctx: ObservabilityServiceContext,
  input: TraceRegressionSaveInput
): Promise<TraceRegressionCase[]> {
  const name = String(input.name ?? "").trim();
  const prompt = String(input.prompt ?? "").trim();
  const traceId = String(input.traceId ?? "").trim();
  if (!name) throw new Error("Regression case name is required");
  if (!prompt) throw new Error("Regression prompt is required");
  if (!traceId) throw new Error("Source traceId is required");

  const resolvedCwd = path.resolve(input.cwd);
  const [snapshot, configMod, obsMod] = await Promise.all([
    listObservabilityTraces(ctx, { cwd: resolvedCwd }),
    importRepoModule<EquaxisConfigPkgModule>("src/equaxis-config.mjs", ctx.repoRoot),
    importRepoModule<ObservabilityPkgModule>("packages/observability/index.mjs", ctx.repoRoot)
  ]);
  const targetCwdNorm = normalizeCompareCwd(resolvedCwd);
  const regressionsDir = path.dirname(snapshot.telemetryFile);
  const regressionsFile = path.join(regressionsDir, REGRESSIONS_FILE_NAME);
  const { obsCfg, rawTelemetrySnap } = loadProjectTelemetryMeta(ctx, resolvedCwd, configMod, obsMod);
  const isSharedDir = detectSharedTelemetryDirectory({
    cwd: resolvedCwd,
    telemetryDir: regressionsDir,
    obsCfg,
    events: rawTelemetrySnap.events,
    regressions: readRegressionsFileSafe(regressionsFile),
    obsMod
  });

  // 必须唯一命中属于当前项目的真实来源 Trace；严禁在过滤后 sourceTrace===null 时凭空写入虚假“ok”基线
  let sourceTrace = findTraceRunById(snapshot.traces, traceId, resolvedCwd);
  if (sourceTrace) {
    if (sourceTrace.projectCwd && normalizeCompareCwd(sourceTrace.projectCwd) !== targetCwdNorm) {
      throw new Error("Cross-project trace regression save is forbidden");
    }
    if (!sourceTrace.projectCwd && isSharedDir) {
      throw new Error("Source trace project ownership is unknown in shared telemetry directory");
    }
  } else {
    const unfilteredTraces = aggregateTracesFromEvents(rawTelemetrySnap.events);
    const matchingAny = unfilteredTraces.filter(
      (item) =>
        traceKeyOf(item) === traceId ||
        Boolean(item.legacyRunIds?.includes(traceId)) ||
        item.traceId === traceId
    );
    if (matchingAny.some((item) => item.projectCwd && normalizeCompareCwd(item.projectCwd) !== targetCwdNorm)) {
      throw new Error("Cross-project trace regression save is forbidden");
    }
    if (isSharedDir && matchingAny.some((item) => !item.projectCwd)) {
      throw new Error("Source trace project ownership is unknown in shared telemetry directory");
    }
    const exactOwn = findTraceRunById(unfilteredTraces, traceId, resolvedCwd);
    if (
      exactOwn &&
      ((exactOwn.projectCwd && normalizeCompareCwd(exactOwn.projectCwd) === targetCwdNorm) ||
        (!isSharedDir && !exactOwn.projectCwd))
    ) {
      sourceTrace = exactOwn;
    } else {
      throw new Error(`Source trace not found or ambiguous: ${traceId}`);
    }
  }
  fs.mkdirSync(regressionsDir, { recursive: true });

  // 在获取锁前只读加载对应 transcript，避免持锁期间做额外文件扫描；未命中时回落读取本地模型完整 Payload
  let sourceTranscript: TraceTranscriptResult | null = null;
  let transcriptDisabledByPolicy = false;
  if (sourceTrace?.sessionId) {
    try {
      const tr = await getTraceTranscript(ctx, {
        cwd: resolvedCwd,
        sessionId: sourceTrace.sessionId,
        startedAt: sourceTrace.startedAt,
        endedAt: sourceTrace.endedAt,
        objective: sourceTrace.objective,
        entryIds: sourceTrace.entryIds
      });
      if (tr.disabledByPolicy) transcriptDisabledByPolicy = true;
      if (tr.found) sourceTranscript = tr;
    } catch {
      // catch-ok: 快照读取失败不阻塞回归用例基础元数据保存
    }
  }
  if (!sourceTranscript?.found && !transcriptDisabledByPolicy && sourceTrace) {
    try {
      const payloads = await getTraceLlmPayloads(ctx, {
        cwd: resolvedCwd,
        traceId: sourceTrace.traceId,
        ...(sourceTrace.sessionId ? { sessionId: sourceTrace.sessionId } : {}),
        startedAt: sourceTrace.startedAt,
        endedAt: sourceTrace.endedAt
      });
      if (payloads.found && payloads.exchanges.length > 0) {
        sourceTranscript = buildTranscriptFromLlmPayloads(payloads, {
          sessionId: sourceTrace.sessionId ?? "",
          objective: sourceTrace.objective
        });
      }
    } catch {
      // catch-ok: 回落 Payload 失败不阻塞基础元数据保存
    }
  }

  return await withFileLease(`${regressionsFile}.lock`, async () => {
    const existing = readRegressionsFileSafe(regressionsFile);
    const now = new Date().toISOString();
    const caseId = `reg-${crypto.randomUUID().slice(0, 8)}`;
    const expectedMaxFailures =
      typeof input.expectedMaxFailures === "number" && Number.isFinite(input.expectedMaxFailures) && input.expectedMaxFailures >= 0
        ? Math.floor(input.expectedMaxFailures)
        : 0;
    const expectedMaxLatencyMs =
      typeof input.expectedMaxLatencyMs === "number" && Number.isFinite(input.expectedMaxLatencyMs) && input.expectedMaxLatencyMs > 0
        ? Math.round(input.expectedMaxLatencyMs)
        : undefined;

    const baselineModel = sourceTrace
      ? sourceTrace.provider && sourceTrace.model
        ? `${sourceTrace.provider}/${sourceTrace.model}`
        : sourceTrace.model || sourceTrace.provider
      : undefined;

    let snapshotMeta: Partial<TraceRegressionCase> = {};
    if (sourceTranscript?.found && sourceTrace) {
      let redactedCount = 0;
      const redactionByRule: Record<string, number> = {};
      const mergeStats = (st: { total?: number; byRule?: Record<string, number> } | undefined): void => {
        if (!st) return;
        redactedCount += Number(st.total ?? 0);
        for (const [rule, cnt] of Object.entries(st.byRule ?? {})) {
          redactionByRule[rule] = (redactionByRule[rule] ?? 0) + Number(cnt ?? 0);
        }
      };

      const promptRedacted = obsMod.redactWithStats(sourceTranscript.userPrompt ?? prompt, { mode: "full" });
      mergeStats(promptRedacted.stats);
      const replyRedacted = obsMod.redactWithStats(sourceTranscript.finalReply ?? "", { mode: "full" });
      mergeStats(replyRedacted.stats);
      const messagesRedacted = obsMod.redactWithStats(sourceTranscript.messages, { mode: "full" });
      mergeStats(messagesRedacted.stats);
      const turnOutputsRedacted = sourceTranscript.turnOutputs
        ? obsMod.redactWithStats(sourceTranscript.turnOutputs, { mode: "full" })
        : null;
      if (turnOutputsRedacted) mergeStats(turnOutputsRedacted.stats);

      // toolIoByCallId 的键是动态 toolCallId，逐条脱敏值字段避免 toolCallId 命名误触发 sensitive_key 破坏对象结构
      const redactedToolIoByCallId: TraceRegressionSnapshot["toolIoByCallId"] = {};
      for (const [callId, io] of Object.entries(sourceTranscript.toolIoByCallId ?? {})) {
        if (!io || typeof io !== "object") continue;
        let argumentsText: string | undefined;
        let resultText: string | undefined;
        if (typeof io.argumentsText === "string") {
          const r = obsMod.redactWithStats(io.argumentsText, { mode: "full" });
          mergeStats(r.stats);
          argumentsText = String(r.value);
        }
        if (typeof io.resultText === "string") {
          const r = obsMod.redactWithStats(io.resultText, { mode: "full" });
          mergeStats(r.stats);
          resultText = String(r.value);
        }
        redactedToolIoByCallId[callId] = {
          ...(argumentsText !== undefined ? { argumentsText } : {}),
          ...(resultText !== undefined ? { resultText } : {}),
          ...(io.isError !== undefined ? { isError: Boolean(io.isError) } : {})
        };
      }

      const redactedUserPrompt =
        typeof promptRedacted.value === "string" && promptRedacted.value.trim()
          ? promptRedacted.value
          : undefined;
      const redactedFinalReply =
        typeof replyRedacted.value === "string" && replyRedacted.value.trim()
          ? replyRedacted.value
          : undefined;

      const frozenSnapshot: TraceRegressionSnapshot = {
        version: 1,
        caseId,
        sourceTraceId: sourceTrace.traceId,
        ...(sourceTrace.runId ? { sourceRunId: sourceTrace.runId } : {}),
        ...(sourceTrace.sessionId ? { sourceSessionId: sourceTrace.sessionId } : {}),
        projectCwd: resolvedCwd,
        capturedAt: now,
        redactedCount,
        ...(Object.keys(redactionByRule).length > 0 ? { redactionByRule } : {}),
        ...(sourceTranscript.matchMode ? { matchMode: sourceTranscript.matchMode } : {}),
        ...(redactedUserPrompt ? { userPrompt: redactedUserPrompt } : {}),
        ...(redactedFinalReply ? { finalReply: redactedFinalReply } : {}),
        messages: Array.isArray(messagesRedacted.value) ? messagesRedacted.value : [],
        toolIoByCallId: redactedToolIoByCallId,
        ...(turnOutputsRedacted && Array.isArray(turnOutputsRedacted.value)
          ? { turnOutputs: turnOutputsRedacted.value }
          : {})
      };

      const snapshotsDir = path.join(regressionsDir, EVAL_SNAPSHOTS_DIR_NAME);
      fs.mkdirSync(snapshotsDir, { recursive: true });
      atomicWriteJsonFile(path.join(snapshotsDir, `${caseId}.json`), frozenSnapshot);

      const previewPrompt = clipPreviewText(redactedUserPrompt, 480);
      const previewReply = clipPreviewText(redactedFinalReply, 480);
      snapshotMeta = {
        snapshotId: caseId,
        hasSnapshot: true,
        snapshotRedactedCount: redactedCount,
        ...(previewPrompt ? { baselineUserPrompt: previewPrompt } : {}),
        ...(previewReply ? { baselineFinalReply: previewReply } : {})
      };
    }

    const redactIndexText = (rawText: string): string => {
      if (!rawText) return "";
      return String(obsMod.redactWithStats(rawText, { mode: "full" }).value);
    };
    const safeName = redactIndexText(name).trim().slice(0, 120) || "redacted-case";
    const safePrompt = redactIndexText(prompt).slice(0, 8000);
    const trimmedNotes = input.notes?.trim() ?? "";
    const safeNotes = trimmedNotes ? redactIndexText(trimmedNotes).slice(0, 1000) : undefined;
    const safeFailureSummary = sourceTrace?.failureSummary
      ? redactIndexText(sourceTrace.failureSummary)
      : undefined;

    const nextCase: TraceRegressionCase = {
      id: caseId,
      name: safeName,
      sourceTraceId: sourceTrace ? (sourceTrace.runId ?? sourceTrace.traceId) : traceId,
      ...(sourceTrace?.sessionId ? { sourceSessionId: sourceTrace.sessionId } : {}),
      projectCwd: resolvedCwd,
      prompt: safePrompt,
      ...(baselineModel ? { baselineModel } : {}),
      baselineStatus: sourceTrace?.status ?? "ok",
      baselineToolCalls: sourceTrace?.toolCalls ?? 0,
      baselineToolErrors: sourceTrace?.toolErrors ?? 0,
      baselineDurationMs: sourceTrace?.durationMs ?? 0,
      baselineCostUsd: sourceTrace?.costUsd ?? 0,
      baselineToolSequence: sourceTrace?.toolSequence ?? [],
      ...(safeFailureSummary ? { failureSummary: safeFailureSummary } : {}),
      expectedMaxFailures,
      ...(expectedMaxLatencyMs !== undefined ? { expectedMaxLatencyMs } : {}),
      ...(safeNotes ? { notes: safeNotes } : {}),
      ...snapshotMeta,
      createdAt: now,
      updatedAt: now
    };

    const cleanedExisting = existing
      .filter((item) => item.id !== nextCase.id)
      .map((item) => sanitizeRegressionCaseRecord(item, redactIndexText));
    // 按归一化归属项目独立限容（每项目最多保留 MAX_REGRESSION_CASES 条），防止共享索引一端新增挤占另一端历史用例
    const perOwnerCounts = new Map<string, number>();
    const updated: TraceRegressionCase[] = [];
    for (const item of [nextCase, ...cleanedExisting]) {
      const ow = resolveCaseOwnerCwd(item, regressionsDir);
      const bucketKey = ow ? normalizeCompareCwd(ow) : "__unscoped__";
      const count = perOwnerCounts.get(bucketKey) ?? 0;
      if (count >= MAX_REGRESSION_CASES) continue;
      perOwnerCounts.set(bucketKey, count + 1);
      updated.push(item);
    }
    atomicWriteJsonFile(regressionsFile, { version: 1, updatedAt: now, cases: updated });
    return filterOwnedRegressionCases(updated, regressionsDir, isSharedDir, targetCwdNorm);
  });
}

/**
 * 删除指定回归用例并同步清理对应冻结脱敏快照文件。
 */
export async function deleteTraceRegressionCase(
  ctx: ObservabilityServiceContext,
  params: { cwd: string; id: string }
): Promise<TraceRegressionCase[]> {
  const id = String(params.id ?? "").trim();
  if (!id) throw new Error("Regression case id is required");

  const resolvedCwd = path.resolve(params.cwd);
  const [snapshot, configMod, obsMod] = await Promise.all([
    listObservabilityTraces(ctx, { cwd: resolvedCwd }),
    importRepoModule<EquaxisConfigPkgModule>("src/equaxis-config.mjs", ctx.repoRoot),
    importRepoModule<ObservabilityPkgModule>("packages/observability/index.mjs", ctx.repoRoot)
  ]);
  const redactIndexText = (rawText: string): string =>
    rawText ? String(obsMod.redactWithStats(rawText, { mode: "full" }).value) : "";
  const regressionsDir = path.dirname(snapshot.telemetryFile);
  const regressionsFile = path.join(regressionsDir, REGRESSIONS_FILE_NAME);
  if (!fs.existsSync(regressionsFile)) return [];

  const { obsCfg, rawTelemetrySnap } = loadProjectTelemetryMeta(ctx, resolvedCwd, configMod, obsMod);
  const targetCwdNorm = normalizeCompareCwd(resolvedCwd);
  return await withFileLease(`${regressionsFile}.lock`, async () => {
    const existing = readRegressionsFileSafe(regressionsFile);
    const isSharedDir = detectSharedTelemetryDirectory({
      cwd: resolvedCwd,
      telemetryDir: regressionsDir,
      obsCfg,
      events: rawTelemetrySnap.events,
      regressions: existing,
      obsMod
    });
    const targetCase = existing.find((item) => item.id === id);
    if (targetCase) {
      const ownerCwd = resolveCaseOwnerCwd(targetCase, regressionsDir);
      if (ownerCwd && normalizeCompareCwd(ownerCwd) !== targetCwdNorm) {
        throw new Error("Cross-project regression deletion is forbidden");
      }
      if (!ownerCwd && isSharedDir) {
        throw new Error("Cross-project regression deletion is forbidden");
      }
    }

    const snapshotsDir = path.join(regressionsDir, EVAL_SNAPSHOTS_DIR_NAME);
    const snapshotIds = new Set<string>();
    const addValidSnapId = (cand: unknown): void => {
      if (typeof cand !== "string") return;
      const clean = cand.trim();
      if (!clean || !SAFE_CASE_ID_RE.test(clean) || clean.includes("..")) return;
      snapshotIds.add(clean);
    };
    if (targetCase) {
      addValidSnapId(id);
      addValidSnapId((targetCase as unknown as Record<string, unknown>).snapshotId);
    }

    // 写回索引与清理文件前独立核验每个物理快照的实际归属，严禁先改索引后越权抛出导致半完成脏状态
    for (const sid of snapshotIds) {
      const snapCheck = readSnapshotProjectCwdSafe(snapshotsDir, sid);
      if (snapCheck.exists) {
        if (snapCheck.projectCwd && normalizeCompareCwd(snapCheck.projectCwd) !== targetCwdNorm) {
          throw new Error("Cross-project regression snapshot deletion is forbidden");
        }
        if (!snapCheck.projectCwd && isSharedDir) {
          throw new Error("Cross-project regression snapshot deletion is forbidden");
        }
      }
    }

    const updated = existing
      .filter((item) => item.id !== id)
      .map((item) => sanitizeRegressionCaseRecord(item, redactIndexText));
    if (targetCase) {
      atomicWriteJsonFile(regressionsFile, { version: 1, updatedAt: new Date().toISOString(), cases: updated });
    }
    for (const sid of snapshotIds) {
      try {
        fs.rmSync(path.join(snapshotsDir, `${sid}.json`), { force: true });
      } catch {
        // catch-ok: 清理失败不阻断删除流程
      }
    }
    return filterOwnedRegressionCases(updated, regressionsDir, isSharedDir, targetCwdNorm);
  });
}

/**
 * 读取指定回归用例在保存时 Copy-on-Save 固化的脱敏快照（不存在返回 `null`）。
 */
export async function getTraceRegressionSnapshot(
  ctx: ObservabilityServiceContext,
  params: { cwd: string; caseId: string }
): Promise<TraceRegressionSnapshot | null> {
  const resolvedCwd = path.resolve(params.cwd);
  const caseId = assertValidCaseId(params.caseId);
  const [configMod, obsMod] = await Promise.all([
    importRepoModule<EquaxisConfigPkgModule>("src/equaxis-config.mjs", ctx.repoRoot),
    importRepoModule<ObservabilityPkgModule>("packages/observability/index.mjs", ctx.repoRoot)
  ]);

  const { obsCfg, rawTelemetrySnap: telemetrySnap } = loadProjectTelemetryMeta(ctx, resolvedCwd, configMod, obsMod);
  const existingRegs = readRegressionsFileSafe(path.join(telemetrySnap.dir, REGRESSIONS_FILE_NAME));
  const isSharedDir = detectSharedTelemetryDirectory({
    cwd: resolvedCwd,
    telemetryDir: telemetrySnap.dir,
    obsCfg,
    events: telemetrySnap.events,
    regressions: existingRegs,
    obsMod
  });

  const indexedCase = existingRegs.find(
    (item) => item.id === caseId || (typeof item.snapshotId === "string" && item.snapshotId === caseId)
  );
  if (indexedCase) {
    const indexedOwnerCwd = resolveCaseOwnerCwd(indexedCase, telemetrySnap.dir);
    if (indexedOwnerCwd && normalizeCompareCwd(indexedOwnerCwd) !== normalizeCompareCwd(resolvedCwd)) {
      throw new Error("Cross-project regression snapshot access is forbidden");
    }
    if (!indexedOwnerCwd && isSharedDir) {
      throw new Error("Cross-project regression snapshot access is forbidden");
    }
  }

  const snapshotFile = path.join(telemetrySnap.dir, EVAL_SNAPSHOTS_DIR_NAME, `${caseId}.json`);
  if (!fs.existsSync(snapshotFile)) return null;
  let raw: Record<string, any>;
  try {
    const parsed = JSON.parse(fs.readFileSync(snapshotFile, "utf8").replace(/^\uFEFF/, ""));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    raw = parsed as Record<string, any>;
  } catch {
    return null;
  }

  let ownerCwd = typeof raw.projectCwd === "string" && raw.projectCwd.trim() ? raw.projectCwd.trim() : undefined;
  if (!ownerCwd) {
    const regCase = existingRegs.find(
      (item) => item.id === caseId || (typeof item.snapshotId === "string" && item.snapshotId === caseId)
    );
    if (regCase && typeof regCase.projectCwd === "string" && regCase.projectCwd.trim()) {
      ownerCwd = regCase.projectCwd.trim();
    }
  }
  if (ownerCwd && normalizeCompareCwd(ownerCwd) !== normalizeCompareCwd(resolvedCwd)) {
    throw new Error("Cross-project regression snapshot access is forbidden");
  }
  if (!ownerCwd && isSharedDir) {
    throw new Error("Cross-project regression snapshot access is forbidden");
  }

  return {
      version: Number(raw.version ?? 1),
      caseId: typeof raw.caseId === "string" ? raw.caseId : caseId,
      sourceTraceId: typeof raw.sourceTraceId === "string" ? raw.sourceTraceId : "",
      ...(typeof raw.sourceRunId === "string" ? { sourceRunId: raw.sourceRunId } : {}),
      ...(typeof raw.sourceSessionId === "string" ? { sourceSessionId: raw.sourceSessionId } : {}),
      ...(typeof raw.projectCwd === "string" ? { projectCwd: raw.projectCwd } : {}),
      capturedAt: typeof raw.capturedAt === "string" ? raw.capturedAt : "",
      redactedCount: Number(raw.redactedCount ?? 0),
      ...(raw.redactionByRule && typeof raw.redactionByRule === "object"
        ? { redactionByRule: raw.redactionByRule as Record<string, number> }
        : {}),
      ...(raw.matchMode === "pointer" ||
      raw.matchMode === "tree-window" ||
      raw.matchMode === "memory-transcript" ||
      raw.matchMode === "llm-payload"
        ? { matchMode: raw.matchMode }
        : {}),
      ...(typeof raw.userPrompt === "string" ? { userPrompt: raw.userPrompt } : {}),
      ...(typeof raw.finalReply === "string" ? { finalReply: raw.finalReply } : {}),
      messages: Array.isArray(raw.messages) ? raw.messages : [],
      toolIoByCallId:
        raw.toolIoByCallId && typeof raw.toolIoByCallId === "object" && !Array.isArray(raw.toolIoByCallId)
          ? raw.toolIoByCallId
          : {},
      ...(Array.isArray(raw.turnOutputs) ? { turnOutputs: raw.turnOutputs } : {})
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
