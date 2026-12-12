import fs from "node:fs";
import path from "node:path";
import { computeMetricsSnapshot, createRotatingJsonlStore, openProjectTelemetryReadOnly, resolveGitCommonRoot, resolveTelemetryRoot } from "#observability";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { computeBinaryStats, makeCheck } from "./common.mjs";

/**
 * Suite 5: 写入 tool_result / turn_end / prefix_stability 事件流并验证只读聚合精确度与无目录零副作用。
 */
export async function evaluateObservabilityMetrics(workDir) {
  const telemetryProjectDir = path.join(workDir, "obs-project");
  const telemetryDir = resolveTelemetryRoot({ cwd: telemetryProjectDir, storage: "workspace" });
  fs.mkdirSync(telemetryProjectDir, { recursive: true });

  const store = createRotatingJsonlStore({
    dir: telemetryDir,
    fileName: "events.jsonl"
  });

  // 写入 20 次唯一 tool_result（18 成功 + 2 失败，延迟 10..200 ms 步长 10 => P95=190ms）并插入重复 callId 验证去重
  for (let i = 1; i <= 20; i += 1) {
    const callId = `eval-call-${i}`;
    const isError = i === 10 || i === 20;
    const durationMs = i * 10;
    store.append({
      ts: new Date(Date.UTC(2026, 5, 1, 12, 0, i)).toISOString(),
      source: "eval-bench",
      sessionId: "obs-session-1",
      kind: "tool",
      event: "tool_result",
      status: isError ? "error" : "ok",
      durationMs,
      data: {
        toolCallId: callId,
        toolName: i % 2 === 0 ? "bash" : "read",
        isError,
        durationMs
      }
    });
    if (i === 1) {
      store.append({
        ts: new Date(Date.UTC(2026, 5, 1, 12, 0, i)).toISOString(),
        source: "eval-bench",
        sessionId: "obs-session-1",
        kind: "tool",
        event: "tool_execution_end",
        status: "ok",
        durationMs: 999,
        data: { toolCallId: callId, toolName: "read", isError: false }
      });
    }
  }

  // 按会话累计语义写入 2 轮 turn_end，验证聚合取会话峰值而非跨轮错误累加
  store.append({
    ts: "2026-06-01T12:01:00.000Z",
    source: "eval-bench",
    sessionId: "obs-session-1",
    kind: "llm",
    event: "turn_end",
    data: {
      costUsd: 0.0012,
      sessionUsage: {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 20,
        cacheCreationTokens: 0,
        totalTokens: 170
      }
    }
  });
  store.append({
    ts: "2026-06-01T12:02:00.000Z",
    source: "eval-bench",
    sessionId: "obs-session-1",
    kind: "llm",
    event: "turn_end",
    data: {
      costUsd: 0.0035,
      sessionUsage: {
        inputTokens: 250,
        outputTokens: 120,
        cacheReadTokens: 80,
        cacheCreationTokens: 0,
        totalTokens: 450
      }
    }
  });

  store.append({
    ts: "2026-06-01T12:02:10.000Z",
    source: "prefix-stability",
    sessionId: "obs-session-1",
    kind: "prefix",
    event: "prefix_stability",
    data: { stableRatio: 0.995 }
  });
  store.append({
    ts: "2026-06-01T12:02:20.000Z",
    source: "prefix-stability",
    sessionId: "obs-session-1",
    kind: "prefix",
    event: "prefix_stability",
    data: { stableRatio: 0.999 }
  });

  const readBack = openProjectTelemetryReadOnly({
    cwd: telemetryProjectDir,
    storage: "workspace",
    fileName: "events.jsonl"
  });
  const m = readBack.metrics;

  // 验证对不存在目录执行 openProjectTelemetryReadOnly 绝对不创建目录/文件
  const missingHomeDir = path.join(workDir, "nonexistent-home");
  const missingProjectDir = path.join(workDir, "nonexistent-project");
  const missingGlobalRead = openProjectTelemetryReadOnly({
    cwd: missingProjectDir,
    storage: "project-global",
    homeDir: missingHomeDir
  });
  const zeroDiskSideEffects =
    missingGlobalRead.exists === false &&
    missingGlobalRead.events.length === 0 &&
    !fs.existsSync(missingHomeDir) &&
    !fs.existsSync(missingProjectDir) &&
    !fs.existsSync(missingGlobalRead.dir);

  // 6. Trace Hygiene 回归校验：真实 ExtensionRuntimeServices 下的 DAG 共享引用、顶层键去重与 debug 降噪
  const hygieneWs = path.join(workDir, "hygiene-ws");
  const hygieneHome = path.join(workDir, "hygiene-home");
  fs.mkdirSync(hygieneWs, { recursive: true });
  const hygieneSvc = createExtensionRuntimeServices({
    cwd: hygieneWs,
    extensionId: "reliability",
    homeDir: hygieneHome
  });
  let traceHygieneOk = false;
  let hygieneDetail = "";
  try {
    const hygCtx = { cwd: hygieneWs, sessionManager: { getSessionId: () => "eval-hygiene-sess" } };
    const sharedMeta = { path: "src/shared.mjs", apiKey: ["sk", "eval_hyg_secret_987654"].join("-") };
    hygieneSvc.trace.record(hygCtx, "session_start", {
      kind: "lifecycle",
      spanId: "a".repeat(16),
      cwd: hygieneWs,
      gitRoot: resolveGitCommonRoot(hygieneWs)
    });
    hygieneSvc.trace.record(hygCtx, "debug_noise", { level: "debug", kind: "tool", step: 1 });
    hygieneSvc.trace.record(hygCtx, "tool_result", {
      level: "info",
      kind: "tool",
      status: "ok",
      durationMs: 18,
      target: "read",
      traceId: "b".repeat(32),
      spanId: "c".repeat(16),
      parentSpanId: "a".repeat(16),
      sessionId: "eval-hygiene-sess",
      toolCallId: "hyg-call-1",
      toolName: "read",
      branchA: sharedMeta,
      branchB: sharedMeta
    });

    const inMemCount = hygieneSvc.telemetry.query().length;
    const diskText = fs.readFileSync(hygieneSvc.paths.telemetryFile, "utf8");
    const diskRo = openProjectTelemetryReadOnly({ cwd: hygieneWs, storage: "project-global", homeDir: hygieneHome });
    const startEvt = diskRo.events.find((e) => e.event === "session_start");
    const resultEvt = diskRo.events.find((e) => e.event === "tool_result");
    const liftedKeys = ["level", "kind", "status", "durationMs", "target", "traceId", "spanId", "parentSpanId", "sessionId"];
    const noDupKeys = Boolean(resultEvt) && liftedKeys.every((k) => !Object.hasOwn(resultEvt.data ?? {}, k));
    const noFalseCircular =
      !diskText.includes("[CIRCULAR]") &&
      !diskText.includes("eval_hyg_secret_987654") &&
      resultEvt?.data?.branchA?.path === "src/shared.mjs" &&
      resultEvt?.data?.branchB?.path === "src/shared.mjs" &&
      resultEvt?.data?.branchA?.apiKey === "[REDACTED]";
    const persistFiltered = inMemCount === 3 && diskRo.events.length === 2 && !diskRo.events.some((e) => e.event === "debug_noise");
    const startHasRoots = startEvt?.data?.cwd === hygieneWs && typeof startEvt?.data?.gitRoot === "string" && startEvt.data.gitRoot.length > 0;
    traceHygieneOk = noDupKeys && noFalseCircular && persistFiltered && startHasRoots;
    hygieneDetail = `inMem=${inMemCount}, disk=${diskRo.events.length}, noDup=${noDupKeys}, noCirc=${noFalseCircular}, roots=${startHasRoots}`;
  } finally {
    await hygieneSvc.dispose();
  }

  // 7. 拒批事件（approval_denied + tool_exec_end）与合法中止调用（aborted: true）均不污染 toolErrors 与 toolSuccessRate
  const attributionMetrics = computeMetricsSnapshot([
    { event: "tool_result", kind: "tool", status: "ok", durationMs: 22, data: { toolCallId: "attr-ok", toolName: "read", isError: false } },
    { event: "approval_denied", kind: "approval", level: "warn", status: "blocked", data: { toolCallId: "attr-denied", toolName: "bash" } },
    { event: "tool_exec_end", kind: "tool", level: "error", status: "error", data: { toolCallId: "attr-denied", toolName: "bash", isError: true } },
    { event: "tool_result", kind: "tool", level: "warn", status: "ok", durationMs: 35, data: { toolCallId: "attr-aborted", toolName: "bash", isError: true, aborted: true } },
    { event: "tool_exec_end", kind: "tool", level: "error", status: "error", data: { toolCallId: "attr-aborted", toolName: "bash", isError: true } }
  ]);
  const attributionClean =
    attributionMetrics.blockedCount === 1 &&
    attributionMetrics.toolCalls === 2 &&
    attributionMetrics.toolErrors === 0 &&
    attributionMetrics.toolSuccessRate === 1;

  const checks = [
    makeCheck(
      "tool-success-rate-and-dedup",
      m.toolCalls === 20 && m.toolErrors === 2 && m.toolSuccessRate === 0.9,
      `toolCalls=${m.toolCalls}, toolErrors=${m.toolErrors}, toolSuccessRate=${m.toolSuccessRate}`
    ),
    makeCheck("p95-tool-latency", m.p95ToolLatencyMs === 190, `p95ToolLatencyMs=${m.p95ToolLatencyMs}`),
    makeCheck(
      "cumulative-cost-and-tokens",
      m.costUsd === 0.0035 && m.usage.totalTokens === 450,
      `costUsd=${m.costUsd}, totalTokens=${m.usage.totalTokens}`
    ),
    makeCheck(
      "prefix-avg-ratio",
      m.prefixStability?.samples === 2 && m.prefixStability?.avgRatio === 0.997,
      `prefixSamples=${m.prefixStability?.samples}, prefixAvgRatio=${m.prefixStability?.avgRatio}`
    ),
    makeCheck("readonly-nonexistent-zero-side-effects", zeroDiskSideEffects, `exists=${missingGlobalRead.exists}, dir=${missingGlobalRead.dir}`),
    makeCheck("trace-hygiene-dag-dedup-and-persist-min-level", traceHygieneOk, hygieneDetail),
    makeCheck(
      "denied-and-aborted-tools-excluded-from-errors",
      attributionClean,
      `blocked=${attributionMetrics.blockedCount}, calls=${attributionMetrics.toolCalls}, errors=${attributionMetrics.toolErrors}, rate=${attributionMetrics.toolSuccessRate}`
    )
  ];

  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  return {
    stats: computeBinaryStats({ tp: passed, fp: 0, fn: failed, tn: 0, caseCount: checks.length, passed, failed }),
    metrics: {
      toolSuccessRate: m.toolSuccessRate,
      p95ToolLatencyMs: m.p95ToolLatencyMs,
      costUsd: m.costUsd,
      totalTokens: m.usage.totalTokens,
      prefixAvgRatio: m.prefixStability?.avgRatio ?? null
    },
    checks
  };
}
