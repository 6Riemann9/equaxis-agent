import fs from "node:fs";
import path from "node:path";
import { computeMetricsSnapshot, openProjectTelemetryReadOnly } from "#observability";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { createPrefixTracker, hashPrompt, stablePrefixStats } from "../../src/prefix-stability.mjs";
import { computeBinaryStats, makeCheck } from "./common.mjs";

/**
 * Suite 4: 验证第 0 轮冷启动基线隔离 + 5 轮含动态记忆/技能上下文的对话，落盘 events.jsonl 后稳定率 >= 0.99。
 */
export async function evaluatePrefixStability(workDir) {
  const fixedPrefix = [
    "[tools:12:a1b2c3d4e5f60708]",
    "# Equaxis System Prompt",
    "You are an autonomous software engineering runtime governed by strict safety policies.",
    ...Array.from(
      { length: 140 },
      (_, idx) => `Rule ${String(idx + 1).padStart(3, "0")}: Verify path safety, preserve public package contracts, and cite verified symbols only.`
    )
  ].join("\n");

  const buildPrompt = (turnIdx) =>
    `${fixedPrefix}\n## Dynamic Memory & Skills (Turn ${turnIdx})\n- active_memory: note-${turnIdx}\n- active_skill: skill-${turnIdx}\n`;

  // 验证第 0 轮冷启动基线：isBaseline=true, stableRatio=null, 不进入窗口也不污染 min/avg
  const tracker = createPrefixTracker({ windowSize: 5 });
  const baselineStats = tracker.snapshot(buildPrompt(0));
  const coldStartClean =
    baselineStats.isBaseline === true &&
    baselineStats.stableRatio === null &&
    baselineStats.minStableRatio === null &&
    baselineStats.avgStableRatio === null &&
    baselineStats.window === 0 &&
    tracker.history().length === 0;

  let latestStats = null;
  const turnRatios = [];
  const telemetryEvents = [
    {
      event: "prefix_stability",
      kind: "prefix",
      source: "prefix-stability",
      data: {
        prevLength: baselineStats.prevLength,
        currLength: baselineStats.currLength,
        commonPrefixLength: baselineStats.commonPrefixLength,
        isBaseline: baselineStats.isBaseline,
        stableRatio: baselineStats.stableRatio
      }
    }
  ];

  for (let turn = 1; turn <= 5; turn += 1) {
    const prompt = buildPrompt(turn);
    latestStats = tracker.snapshot(prompt);
    turnRatios.push(latestStats.stableRatio);
    telemetryEvents.push({
      event: "prefix_stability",
      kind: "prefix",
      source: "prefix-stability",
      data: {
        prevLength: latestStats.prevLength,
        currLength: latestStats.currLength,
        commonPrefixLength: latestStats.commonPrefixLength,
        isBaseline: latestStats.isBaseline,
        stableRatio: latestStats.stableRatio
      }
    });
  }

  const minRatio = latestStats?.minStableRatio ?? 0;
  const avgRatio = latestStats?.avgStableRatio ?? 0;
  const aggMetrics = computeMetricsSnapshot(telemetryEvents);

  // 真实通过 ExtensionRuntimeServices 落盘 Turn 0..5 到 events.jsonl 并由只读观测器回读汇总
  let persistedPrefixMetrics = null;
  if (workDir) {
    const ws = path.join(workDir, "prefix-eval-ws");
    const homeDir = path.join(workDir, "prefix-eval-home");
    fs.mkdirSync(ws, { recursive: true });
    const services = createExtensionRuntimeServices({
      cwd: ws,
      extensionId: "prefix-stability",
      homeDir
    });
    try {
      const ctx = { cwd: ws, sessionManager: { getSessionId: () => "eval-prefix-sess" } };
      for (const ev of telemetryEvents) {
        services.trace.record(ctx, ev.event, { kind: "prefix", ...ev.data });
      }
      const ro = openProjectTelemetryReadOnly({ cwd: ws, storage: "project-global", homeDir });
      persistedPrefixMetrics = ro.metrics.prefixStability;
    } finally {
      await services.dispose();
    }
  } else {
    persistedPrefixMetrics = aggMetrics.prefixStability;
  }

  // 反例对照：若把动态块错误置于固定前缀之前，前缀稳定率必须跌落（证明监测有效）
  const brokenPrefixStats = stablePrefixStats(
    `[dynamic-turn-1]\n${fixedPrefix}`,
    `[dynamic-turn-2]\n${fixedPrefix}`
  );

  const checks = [
    makeCheck(
      "cold-start-baseline-isolated",
      coldStartClean,
      `isBaseline=${baselineStats.isBaseline}, stableRatio=${baselineStats.stableRatio}, window=${baselineStats.window}`
    ),
    makeCheck(
      "prefix-5-turn-ratios-above-0.99",
      turnRatios.length === 5 && turnRatios.every((ratio) => ratio >= 0.99),
      `turnRatios=[${turnRatios.join(", ")}]`
    ),
    makeCheck(
      "tracker-window-and-observability-agree",
      minRatio >= 0.99 &&
        avgRatio >= 0.99 &&
        aggMetrics.prefixStability?.samples === 5 &&
        aggMetrics.prefixStability?.avgRatio >= 0.99 &&
        persistedPrefixMetrics?.samples === 5 &&
        persistedPrefixMetrics?.minRatio >= 0.99 &&
        persistedPrefixMetrics?.avgRatio >= 0.99,
      `minRatio=${minRatio}, avgRatio=${avgRatio.toFixed(4)}, aggSamples=${aggMetrics.prefixStability?.samples}, diskSamples=${persistedPrefixMetrics?.samples}, diskMin=${persistedPrefixMetrics?.minRatio}`
    ),
    makeCheck(
      "prefix-anti-pattern-detected",
      brokenPrefixStats.stableRatio < 0.1 && hashPrompt(fixedPrefix).length === 16,
      `invertedDynamicPrefixRatio=${brokenPrefixStats.stableRatio}`
    )
  ];

  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;
  return {
    stats: computeBinaryStats({ tp: passed, fp: 0, fn: failed, tn: 0, caseCount: checks.length, passed, failed }),
    metrics: {
      fixedPrefixChars: fixedPrefix.length,
      turnsEvaluated: 5,
      minStableRatio: minRatio,
      avgStableRatio: Number(avgRatio.toFixed(4)),
      invertedDynamicRatio: brokenPrefixStats.stableRatio
    },
    checks
  };
}
