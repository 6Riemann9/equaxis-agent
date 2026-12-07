import { computeMetricsSnapshot } from "#observability";
import { createPrefixTracker, hashPrompt, stablePrefixStats } from "../../src/prefix-stability.mjs";
import { computeBinaryStats, makeCheck } from "./common.mjs";

/**
 * Suite 4: 模拟 5 轮含动态记忆/技能上下文的对话，验证固定系统提示词前缀稳定率 >= 0.99。
 */
export async function evaluatePrefixStability() {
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

  // 先建立第 0 轮基线，随后模拟 5 个增量轮次（windowSize=5 确保窗口刚好覆盖 5 个暖轮次）
  const tracker = createPrefixTracker({ windowSize: 5 });
  tracker.snapshot(buildPrompt(0));

  let latestStats = null;
  const turnRatios = [];
  const telemetryEvents = [];

  for (let turn = 1; turn <= 5; turn += 1) {
    const prompt = buildPrompt(turn);
    latestStats = tracker.snapshot(prompt);
    turnRatios.push(latestStats.stableRatio);
    telemetryEvents.push({
      event: "prefix_stability",
      kind: "prefix",
      source: "prefix-stability",
      data: { stableRatio: latestStats.stableRatio }
    });
  }

  const minRatio = latestStats?.minStableRatio ?? 0;
  const avgRatio = latestStats?.avgStableRatio ?? 0;
  const aggMetrics = computeMetricsSnapshot(telemetryEvents);

  // 反例对照：若把动态块错误置于固定前缀之前，前缀稳定率必须跌落（证明监测有效）
  const brokenPrefixStats = stablePrefixStats(
    `[dynamic-turn-1]\n${fixedPrefix}`,
    `[dynamic-turn-2]\n${fixedPrefix}`
  );

  const checks = [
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
        aggMetrics.prefixStability?.avgRatio >= 0.99,
      `minRatio=${minRatio}, avgRatio=${avgRatio.toFixed(4)}, aggAvg=${aggMetrics.prefixStability?.avgRatio}`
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
