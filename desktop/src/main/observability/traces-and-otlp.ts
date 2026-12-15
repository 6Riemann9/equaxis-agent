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
  TraceTranscriptResult,
  TraceTranscriptTurnOutput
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
  type OtlpContentCaptureConfig,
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
  extractEditableOtlp
} from "./shared.js";
import { aggregateTracesFromEvents, computeTraceDiff, findTraceRunById } from "./trace-aggregation.js";
import { getTraceTranscript } from "./transcript.js";
import { buildTranscriptFromLlmPayloads, getTraceLlmPayloads } from "./llm-payloads.js";

function normalizeCompareCwd(cwdPath: string): string {
  const resolved = path.resolve(cwdPath).replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function sanitizeRegressionCaseRecord(
  item: TraceRegressionCase,
  redactText: (raw: string) => string,
  fallbackProjectCwd?: string
): TraceRegressionCase {
  const {
    notes: rawNotes,
    failureSummary: rawFailure,
    baselineUserPrompt: rawBasePrompt,
    baselineFinalReply: rawBaseReply,
    projectCwd: rawCwd,
    ...rest
  } = item;
  const explicitCwd = typeof rawCwd === "string" && rawCwd.trim() ? rawCwd.trim() : undefined;
  const effectiveCwd = explicitCwd ?? fallbackProjectCwd;
  const safeName = redactText(item.name ?? "").trim().slice(0, 120) || "redacted-case";
  const safePrompt = redactText(item.prompt ?? "").slice(0, 8000);
  const safeNotes = rawNotes?.trim() ? redactText(rawNotes.trim()).slice(0, 1000) : undefined;
  const safeFailure = rawFailure ? redactText(rawFailure) : undefined;
  const safeBasePrompt = rawBasePrompt ? clipPreviewText(redactText(rawBasePrompt), 480) : undefined;
  const safeBaseReply = rawBaseReply ? clipPreviewText(redactText(rawBaseReply), 480) : undefined;
  return {
    ...rest,
    name: safeName,
    prompt: safePrompt,
    ...(effectiveCwd ? { projectCwd: effectiveCwd } : {}),
    ...(safeFailure ? { failureSummary: safeFailure } : {}),
    ...(safeNotes ? { notes: safeNotes } : {}),
    ...(safeBasePrompt ? { baselineUserPrompt: safeBasePrompt } : {}),
    ...(safeBaseReply ? { baselineFinalReply: safeBaseReply } : {})
  };
}

function buildSpansFromTraceRun(
  run: TraceRunSummary,
  obsMod: ObservabilityPkgModule,
  opts?: {
    transcript?: TraceTranscriptResult | null;
    contentCapture?: OtlpContentCaptureConfig;
  }
): Array<Record<string, unknown>> {
  const validTraceId = obsMod.isValidTraceId(run.traceId) ? run.traceId : obsMod.generateTraceId();
  const rootSpanId = obsMod.generateSpanId();
  const traceStartMs = parseTimestampMs(run.startedAt) || Date.now();
  const traceEndMs = Math.max(traceStartMs, parseTimestampMs(run.endedAt) || traceStartMs + run.durationMs);

  const capture = opts?.contentCapture;
  const transcript = opts?.transcript?.found ? opts.transcript : null;
  const anyCapture = Boolean(
    capture &&
      (capture.capturePrompts || capture.captureResponses || capture.captureTools || capture.captureThinking)
  );

  const rootContentAttrs: Record<string, unknown> = {};
  if (anyCapture && capture && transcript) {
    if (capture.capturePrompts && transcript.userPrompt) {
      rootContentAttrs["gen_ai.input.messages"] = JSON.stringify([
        { role: "user", content: transcript.userPrompt }
      ]);
    }
    if (capture.captureResponses && transcript.finalReply) {
      rootContentAttrs["gen_ai.output.messages"] = JSON.stringify([
        { role: "assistant", content: transcript.finalReply }
      ]);
    }
  }

  const spans: Array<Record<string, unknown>> = [
    {
      traceId: validTraceId,
      spanId: rootSpanId,
      name: "equaxis.task",
      kind: "SERVER",
      source: "observability-center",
      sessionId: run.sessionId ?? "",
      startedAtMs: traceStartMs,
      endedAtMs: traceEndMs,
      status: run.status === "ok" ? "ok" : run.status === "blocked" ? "blocked" : "error",
      statusMessage: run.failureSummary ?? "",
      attributes: {
        ...(run.provider ? { provider: run.provider } : {}),
        ...(run.model ? { model: run.model } : {}),
        costUsd: run.costUsd,
        usage: run.usage,
        "equaxis.trace.tool_calls": run.toolCalls,
        "equaxis.trace.tool_errors": run.toolErrors,
        ...rootContentAttrs
      }
    }
  ];

  const turnOutputs = transcript?.turnOutputs ?? [];
  const turnByEntryId = new Map<string, TraceTranscriptTurnOutput>();
  const turnByIndex = new Map<number, TraceTranscriptTurnOutput>();
  for (const item of turnOutputs) {
    if (item.entryId) turnByEntryId.set(item.entryId, item);
    turnByIndex.set(item.turnIndex, item);
  }
  const llmSeqByEvent = new Map<string, number>();

  for (const step of run.steps) {
    if (
      step.kind !== "tool" &&
      step.kind !== "llm" &&
      !step.isError &&
      !step.isBlocked &&
      step.event !== "prefix_stability"
    ) {
      continue;
    }
    const endMs = parseTimestampMs(step.timestamp) || traceEndMs;
    const durMs = step.durationMs ?? 0;
    const startMs = Math.max(0, endMs - durMs);
    const spanId = obsMod.isValidSpanId(step.spanId) ? step.spanId! : obsMod.generateSpanId();
    const parentSpanId = obsMod.isValidSpanId(step.parentSpanId) ? step.parentSpanId! : rootSpanId;

    const stepContentAttrs: Record<string, unknown> = {};
    if (anyCapture && capture && transcript) {
      if (step.kind === "llm") {
        // 按事件类型（provider_response / turn_end 等）分别计数，避免同一轮多条 LLM 事件共用序号导致跨轮错位
        const eventKey = step.event || "llm";
        const eventSeq = llmSeqByEvent.get(eventKey) ?? 0;
        const matchedTurn =
          (step.messageEntryId ? turnByEntryId.get(step.messageEntryId) : undefined) ??
          (typeof step.turnIndex === "number" ? turnByIndex.get(step.turnIndex) : undefined) ??
          turnOutputs[eventSeq];
        llmSeqByEvent.set(eventKey, eventSeq + 1);
        if (matchedTurn) {
          if (capture.capturePrompts && matchedTurn.turnIndex === 0 && transcript.userPrompt) {
            stepContentAttrs["gen_ai.input.messages"] = JSON.stringify([
              { role: "user", content: transcript.userPrompt }
            ]);
          }
          if (capture.captureResponses && matchedTurn.text) {
            stepContentAttrs["gen_ai.output.messages"] = JSON.stringify([
              { role: "assistant", content: matchedTurn.text }
            ]);
          }
          if (capture.captureThinking && matchedTurn.thinking) {
            stepContentAttrs["gen_ai.output.reasoning"] = matchedTurn.thinking;
          }
        }
      } else if (step.kind === "tool" && step.toolCallId && capture.captureTools) {
        const io = transcript.toolIoByCallId[step.toolCallId];
        if (io?.argumentsText) {
          stepContentAttrs["gen_ai.tool.call.arguments"] = io.argumentsText;
        }
        if (io?.resultText !== undefined) {
          stepContentAttrs["gen_ai.tool.call.result"] = io.resultText;
        }
      }
    }

    spans.push({
      traceId: validTraceId,
      spanId,
      parentSpanId,
      name: step.toolName ? `tool.${step.toolName}` : `${step.kind}.${step.event}`,
      kind: step.kind === "llm" ? "CLIENT" : "INTERNAL",
      source: step.source,
      sessionId: run.sessionId ?? "",
      startedAtMs: startMs,
      endedAtMs: endMs,
      status: step.isBlocked ? "blocked" : step.isError ? "error" : "ok",
      statusMessage: step.reason ?? "",
      attributes: {
        ...(step.provider ? { provider: step.provider } : {}),
        ...(step.model ? { model: step.model } : {}),
        ...(step.toolName ? { toolName: step.toolName } : {}),
        ...(step.toolCallId ? { toolCallId: step.toolCallId } : {}),
        ...(step.risk ? { risk: step.risk } : {}),
        ...(step.capability ? { capability: step.capability } : {}),
        ...(step.httpStatus !== undefined ? { "http.response.status_code": step.httpStatus } : {}),
        ...(step.queueWaitMs !== null ? { "equaxis.tool.queue_wait_ms": step.queueWaitMs } : {}),
        ...(step.execDurationMs !== null ? { "equaxis.tool.exec_duration_ms": step.execDurationMs } : {}),
        ...(step.costUsd !== undefined ? { costUsd: step.costUsd } : {}),
        ...(step.stableRatio !== undefined && step.stableRatio !== null
          ? { "equaxis.prefix.stable_ratio": step.stableRatio }
          : {}),
        event: step.event,
        ...stepContentAttrs
      }
    });
  }

  return spans;
}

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

  const primary = readSingleProject(resolvedCwd);
  const otlpCfg = obsMod.resolveExtendedOtlpConfig(primary.obsCfg.otlp, env);
  const envOverrideActive = Boolean(
    env.OTEL_EXPORTER_OTLP_ENDPOINT ||
      env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
      env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ||
      env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT
  );

  const sources = [primary];
  const seenTelemetryDirs = new Set<string>([primary.telemetrySnap.dir.replace(/\\/g, "/").toLowerCase()]);

  if (params.allProjects && Array.isArray(params.extraCwds)) {
    for (const item of params.extraCwds) {
      if (!item?.cwd) continue;
      try {
        const extra = readSingleProject(item.cwd, item.name);
        const dirKey = extra.telemetrySnap.dir.replace(/\\/g, "/").toLowerCase();
        if (seenTelemetryDirs.has(dirKey)) {
          // 若主工作区命中同一遥测目录，补充更友好的项目名
          if (dirKey === primary.telemetrySnap.dir.replace(/\\/g, "/").toLowerCase() && item.name?.trim()) {
            primary.name = item.name.trim();
          }
          continue;
        }
        seenTelemetryDirs.add(dirKey);
        if (extra.telemetrySnap.events.length > 0 || extra.telemetrySnap.exists) {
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

  const redactIndexText = (rawText: string): string => {
    if (!rawText) return "";
    return String(obsMod.redactWithStats(rawText, { mode: "full" }).value);
  };
  const targetCwdNorm = normalizeCompareCwd(resolvedCwd);

  for (const src of sources) {
    if (src.telemetrySnap.exists) anyExists = true;
    totalSizeBytes += src.telemetrySnap.sizeBytes;
    allEvents.push(...src.telemetrySnap.events);

    const projectTraces = aggregateTracesFromEvents(src.telemetrySnap.events).map((tr) => ({
      ...tr,
      projectCwd: src.cwd,
      projectName: src.name
    }));
    allTraces.push(...projectTraces);

    const regFile = path.join(src.telemetrySnap.dir, REGRESSIONS_FILE_NAME);
    for (const reg of readRegressionsFileSafe(regFile)) {
      const explicitCwd = typeof reg.projectCwd === "string" && reg.projectCwd.trim() ? reg.projectCwd.trim() : "";
      if (!params.allProjects && explicitCwd && normalizeCompareCwd(explicitCwd) !== targetCwdNorm) {
        continue;
      }
      if (seenRegIds.has(reg.id)) continue;
      seenRegIds.add(reg.id);
      regressions.push(sanitizeRegressionCaseRecord(reg, redactIndexText, src.cwd));
    }
  }

  allTraces.sort((a, b) => parseTimestampMs(b.endedAt) - parseTimestampMs(a.endedAt));
  if (allTraces.length > MAX_TRACES_RETURNED) {
    allTraces = allTraces.slice(0, MAX_TRACES_RETURNED);
  }

  const m =
    sources.length === 1 ? primary.telemetrySnap.metrics : obsMod.computeMetricsSnapshot(allEvents);

  return {
    cwd: resolvedCwd,
    telemetryFile: primary.telemetrySnap.filePath,
    exists: anyExists,
    sizeBytes: totalSizeBytes,
    totalEvents: m.totalEvents,
    projectCount: sources.length,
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
  const [snapshot, obsMod] = await Promise.all([
    listObservabilityTraces(ctx, { cwd: resolvedCwd }),
    importRepoModule<ObservabilityPkgModule>("packages/observability/index.mjs", ctx.repoRoot)
  ]);
  const sourceTrace = findTraceRunById(snapshot.traces, traceId);
  const regressionsDir = path.dirname(snapshot.telemetryFile);
  const regressionsFile = path.join(regressionsDir, REGRESSIONS_FILE_NAME);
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
    const updated = [nextCase, ...cleanedExisting].slice(0, MAX_REGRESSION_CASES);
    atomicWriteJsonFile(regressionsFile, { version: 1, updatedAt: now, cases: updated });
    const targetCwdNorm = normalizeCompareCwd(resolvedCwd);
    return updated.filter((item) => !item.projectCwd || normalizeCompareCwd(item.projectCwd) === targetCwdNorm);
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
  const [snapshot, obsMod] = await Promise.all([
    listObservabilityTraces(ctx, { cwd: resolvedCwd }),
    importRepoModule<ObservabilityPkgModule>("packages/observability/index.mjs", ctx.repoRoot)
  ]);
  const redactIndexText = (rawText: string): string => {
    if (!rawText) return "";
    return String(obsMod.redactWithStats(rawText, { mode: "full" }).value);
  };
  const regressionsDir = path.dirname(snapshot.telemetryFile);
  const regressionsFile = path.join(regressionsDir, REGRESSIONS_FILE_NAME);
  if (!fs.existsSync(regressionsFile)) return [];

  return await withFileLease(`${regressionsFile}.lock`, async () => {
    const existing = readRegressionsFileSafe(regressionsFile);
    const removedCases = existing.filter((item) => item.id === id);
    const updated = existing
      .filter((item) => item.id !== id)
      .map((item) => sanitizeRegressionCaseRecord(item, redactIndexText));
    atomicWriteJsonFile(regressionsFile, { version: 1, updatedAt: new Date().toISOString(), cases: updated });

    const snapshotsDir = path.join(regressionsDir, EVAL_SNAPSHOTS_DIR_NAME);
    const snapshotIds = new Set<string>([id]);
    for (const removed of removedCases) {
      if (removed.snapshotId) snapshotIds.add(removed.snapshotId);
    }
    for (const sid of snapshotIds) {
      if (!SAFE_CASE_ID_RE.test(sid) || sid.includes("..")) continue;
      try {
        fs.rmSync(path.join(snapshotsDir, `${sid}.json`), { force: true });
      } catch {
        // catch-ok: 清理失败不阻断删除流程
      }
    }
    return updated;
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
  const env = ctx.env ?? process.env;

  const [configMod, obsMod] = await Promise.all([
    importRepoModule<EquaxisConfigPkgModule>("src/equaxis-config.mjs", ctx.repoRoot),
    importRepoModule<ObservabilityPkgModule>("packages/observability/index.mjs", ctx.repoRoot)
  ]);

  const layers = configMod.loadEquaxisConfigLayers(resolvedCwd, {
    globalConfigPath: globalConfigPathFromContext(ctx)
  });
  const obsCfg = layers.effective?.observability ?? {};
  const telemetrySnap = obsMod.openProjectTelemetryReadOnly({
    cwd: resolvedCwd,
    storage: obsCfg.storage,
    rootDir: obsCfg.rootDir,
    env,
    limit: 1
  });

  const snapshotFile = path.join(telemetrySnap.dir, EVAL_SNAPSHOTS_DIR_NAME, `${caseId}.json`);
  if (!fs.existsSync(snapshotFile)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(snapshotFile, "utf8").replace(/^\uFEFF/, "")) as Record<string, any>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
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
  } catch {
    return null;
  }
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
    const targetTrace = input.traceId
      ? findTraceRunById(tracesData.traces, input.traceId)
      : tracesData.traces[0];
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
