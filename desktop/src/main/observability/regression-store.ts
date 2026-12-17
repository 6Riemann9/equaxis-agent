import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withFileLease } from "#protocol/file-lease";
import { redactSecretText } from "#protocol/secrets";
import type {
  TraceRegressionCase,
  TraceRegressionSaveInput,
  TraceRegressionSnapshot,
  TraceTranscriptResult
} from "../../shared/protocol.js";
import { traceKeyOf } from "../../shared/observability-id.js";
import { atomicWriteJsonFile } from "../extras/shared.js";
import { importRepoModule } from "../paths.js";
import {
  EVAL_SNAPSHOTS_DIR_NAME,
  MAX_REGRESSION_CASES,
  REGRESSIONS_FILE_NAME,
  SAFE_CASE_ID_RE,
  type EquaxisConfigPkgModule,
  type ObservabilityPkgModule,
  type ObservabilityServiceContext,
  assertValidCaseId,
  clipPreviewText,
  detectSharedTelemetryDirectory,
  filterOwnedRegressionCases,
  normalizeCompareCwd,
  readRegressionsFileSafe,
  readSnapshotProjectCwdSafe,
  resolveCaseOwnerCwd,
  sanitizeRegressionCaseRecord
} from "./shared.js";
import {
  buildAnonTraceOwnershipMap,
  buildSessionOwnershipMap,
  loadProjectTelemetryMeta
} from "./ownership.js";
import { buildTranscriptFromLlmPayloads, getTraceLlmPayloads } from "./llm-payloads.js";
import { aggregateTracesFromEvents, findTraceRunById } from "./trace-aggregation.js";
import { getTraceTranscript } from "./transcript.js";
import { listObservabilityTraces } from "./traces-and-otlp.js";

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
    // 与列表查询严格共用项目隔离管道，仅关闭展示 500 条截断，绝不再回落未过滤原始事件授权落盘
    listObservabilityTraces(ctx, { cwd: resolvedCwd, maxTraces: Number.POSITIVE_INFINITY }),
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

  // 必须唯一命中隔离后的当前项目真实来源 Trace；绝不回落未过滤原始事件替补生成虚假 "ok" 基线
  const sourceTrace = findTraceRunById(snapshot.traces, traceId, resolvedCwd);
  if (!sourceTrace) {
    const baseQueryTraceId = traceId.replace(/#\d+$/, "").replace(/@.*$/, "").trim();
    const sessionOwnershipMap = buildSessionOwnershipMap(rawTelemetrySnap.events);
    const anonTraceOwnershipMap = buildAnonTraceOwnershipMap(rawTelemetrySnap.events);
    const rawTraces = aggregateTracesFromEvents(rawTelemetrySnap.events, {
      maxReturned: Number.POSITIVE_INFINITY
    });
    const matchingAny = rawTraces.filter(
      (item) =>
        traceKeyOf(item) === traceId ||
        Boolean(item.legacyRunIds?.includes(traceId)) ||
        item.traceId === traceId ||
        (Boolean(baseQueryTraceId) && item.traceId === baseQueryTraceId)
    );
    const hasConflictingSessionOrTrace = rawTelemetrySnap.events.some((ev) => {
      const evTid = typeof ev.traceId === "string" ? ev.traceId.trim() : "";
      if (!evTid || (evTid !== traceId && evTid !== baseQueryTraceId)) return false;
      const evSid = typeof ev.sessionId === "string" ? ev.sessionId.trim() : "";
      if (evSid && sessionOwnershipMap.get(evSid)?.status === "conflict") return true;
      if (!evSid && anonTraceOwnershipMap.get(evTid)?.status === "conflict") return true;
      return false;
    });
    if (
      hasConflictingSessionOrTrace ||
      matchingAny.some((item) => item.projectCwd && normalizeCompareCwd(item.projectCwd) !== targetCwdNorm)
    ) {
      throw new Error("Cross-project trace regression save is forbidden");
    }
    if (isSharedDir && matchingAny.some((item) => !item.projectCwd)) {
      throw new Error("Source trace project ownership is unknown in shared telemetry directory");
    }
    throw new Error(`Source trace not found or ambiguous: ${traceId}`);
  }

  if (sourceTrace.projectCwd && normalizeCompareCwd(sourceTrace.projectCwd) !== targetCwdNorm) {
    throw new Error("Cross-project trace regression save is forbidden");
  }
  if (!sourceTrace.projectCwd && isSharedDir) {
    throw new Error("Source trace project ownership is unknown in shared telemetry directory");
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
    } catch (err) {
      // 快照读取失败不阻塞回归用例基础元数据保存，记录脱敏告警便于排查
      console.warn(
        `[Equaxis TraceRegression] failed to read source trace transcript (${sourceTrace.traceId}): ${redactSecretText(err instanceof Error ? err.message : String(err), { mode: "full" })}`
      );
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
    } catch (err) {
      // 回落 Payload 失败不阻塞基础元数据保存，记录脱敏告警便于排查
      console.warn(
        `[Equaxis TraceRegression] failed to build transcript from LLM payloads (${sourceTrace.traceId}): ${redactSecretText(err instanceof Error ? err.message : String(err), { mode: "full" })}`
      );
    }
  }

  return await withFileLease(`${regressionsFile}.lock`, async () => {
    const existing = readRegressionsFileSafe(regressionsFile);
    const now = new Date().toISOString();
    const caseId = `reg-${crypto.randomUUID().slice(0, 8)}`;
    const conflictingIds = existing.filter((item) => item.id === caseId);
    for (const conflictItem of conflictingIds) {
      const ownerCwd = resolveCaseOwnerCwd(conflictItem, regressionsDir);
      if ((ownerCwd && normalizeCompareCwd(ownerCwd) !== targetCwdNorm) || (!ownerCwd && isSharedDir)) {
        throw new Error("Cross-project regression update is forbidden");
      }
    }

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
 * 删除指定回归用例并同步清理对应冻结脱敏快照文件；先审查全部同名记录及全部物理快照归属，避免部分删改或跨项目误删。
 */
export async function deleteTraceRegressionCase(
  ctx: ObservabilityServiceContext,
  params: { cwd: string; id: string }
): Promise<TraceRegressionCase[]> {
  const id = String(params.id ?? "").trim();
  if (!id) throw new Error("Regression case id is required");

  const resolvedCwd = path.resolve(params.cwd);
  const [configMod, obsMod] = await Promise.all([
    importRepoModule<EquaxisConfigPkgModule>("src/equaxis-config.mjs", ctx.repoRoot),
    importRepoModule<ObservabilityPkgModule>("packages/observability/index.mjs", ctx.repoRoot)
  ]);
  const redactIndexText = (rawText: string): string =>
    rawText ? String(obsMod.redactWithStats(rawText, { mode: "full" }).value) : "";
  const { obsCfg, rawTelemetrySnap } = loadProjectTelemetryMeta(ctx, resolvedCwd, configMod, obsMod);
  const regressionsDir = rawTelemetrySnap.dir;
  const regressionsFile = path.join(regressionsDir, REGRESSIONS_FILE_NAME);
  if (!fs.existsSync(regressionsFile)) return [];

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
    const targetCases = existing.filter((item) => item.id === id);
    for (const targetCase of targetCases) {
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
    if (targetCases.length > 0) {
      addValidSnapId(id);
      for (const targetCase of targetCases) {
        addValidSnapId((targetCase as unknown as Record<string, unknown>).snapshotId);
      }
    }

    // 防止不同 id 的他项目记录共享引用同一 snapshotId 时被连带删除物理快照
    for (const other of existing) {
      if (other.id === id) continue;
      const otherSnap = typeof other.snapshotId === "string" ? other.snapshotId.trim() : "";
      if ((otherSnap && snapshotIds.has(otherSnap)) || snapshotIds.has(other.id)) {
        const otherOwner = resolveCaseOwnerCwd(other, regressionsDir);
        if ((otherOwner && normalizeCompareCwd(otherOwner) !== targetCwdNorm) || (!otherOwner && isSharedDir)) {
          throw new Error("Cross-project regression snapshot deletion is forbidden");
        }
      }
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
    if (targetCases.length > 0) {
      atomicWriteJsonFile(regressionsFile, { version: 1, updatedAt: new Date().toISOString(), cases: updated });
    }
    for (const sid of snapshotIds) {
      try {
        fs.rmSync(path.join(snapshotsDir, `${sid}.json`), { force: true });
      } catch (err) {
        // 清理失败不阻断删除流程，记录脱敏告警便于排查孤儿快照
        console.warn(
          `[Equaxis TraceRegression] failed to remove snapshot (${sid}): ${redactSecretText(err instanceof Error ? err.message : String(err), { mode: "full" })}`
        );
      }
    }
    return filterOwnedRegressionCases(updated, regressionsDir, isSharedDir, targetCwdNorm);
  });
}

/**
 * 读取指定回归用例在保存时 Copy-on-Save 固化的脱敏快照（不存在返回 `null`）。
 * 在共享目录下严禁回落借用索引条目的 `projectCwd` 替补来源证明。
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

  const targetCwdNorm = normalizeCompareCwd(resolvedCwd);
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

  const indexedMatches = existingRegs.filter(
    (item) => item.id === caseId || (typeof item.snapshotId === "string" && item.snapshotId === caseId)
  );
  for (const indexedCase of indexedMatches) {
    const indexedOwnerCwd = resolveCaseOwnerCwd(indexedCase, telemetrySnap.dir);
    if (indexedOwnerCwd && normalizeCompareCwd(indexedOwnerCwd) !== targetCwdNorm) {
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

  // 与删除路径保持严格一致：仅凭物理快照自身的 projectCwd 认证来源，共享目录缺失即拒绝读取
  const ownerCwd = typeof raw.projectCwd === "string" && raw.projectCwd.trim() ? raw.projectCwd.trim() : undefined;
  if (ownerCwd && normalizeCompareCwd(ownerCwd) !== targetCwdNorm) {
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
