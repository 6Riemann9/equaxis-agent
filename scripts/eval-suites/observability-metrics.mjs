import fs from "node:fs";
import path from "node:path";
import { createRotatingJsonlStore, openProjectTelemetryReadOnly } from "#observability";
import { computeBinaryStats, makeCheck } from "./common.mjs";

/**
 * Suite 5: 写入 tool_result / turn_end / prefix_stability 事件流并验证只读聚合精确度与无目录零副作用。
 */
export async function evaluateObservabilityMetrics(workDir) {
  const telemetryProjectDir = path.join(workDir, "obs-project");
  const telemetryDir = path.join(telemetryProjectDir, ".pi", "runtime", "telemetry");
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
    makeCheck("readonly-nonexistent-zero-side-effects", zeroDiskSideEffects, `exists=${missingGlobalRead.exists}, dir=${missingGlobalRead.dir}`)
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
