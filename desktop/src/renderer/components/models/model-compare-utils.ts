import type { MultiModelCompareResult } from "@shared/protocol";

export interface CompareWinners {
  ttft: string | null;
  speed: string | null;
  cost: string | null;
}

export const COMPARE_PRESETS = [
  ["evalBench.presetCodeReview", "evalBench.presetCodeReviewPrompt"],
  ["evalBench.presetAlgorithm", "evalBench.presetAlgorithmPrompt"],
  ["evalBench.presetExplain", "evalBench.presetExplainPrompt"]
] as const;

export function toTargetKey(t: { provider: string; model: string }): string {
  return `${t.provider}/${t.model}`;
}

export function dedupeTargets<T extends { provider: string; model: string }>(list: T[]): T[] {
  const seen = new Set<string>();
  return list.filter((item) => {
    const k = toTargetKey(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** 计算多模型胜出指标（仅在至少 2 个成功结果时标出最快首字、最高吞吐与最低费用） */
export function computeCompareWinners(compareResult: MultiModelCompareResult | null): CompareWinners {
  const okList = compareResult?.results.filter((r) => r.ok) ?? [];
  if (okList.length < 2) return { ttft: null, speed: null, cost: null };
  let ttft: string | null = null;
  let bestTtft = Infinity;
  let speed: string | null = null;
  let bestSpeed = -Infinity;
  let cost: string | null = null;
  let bestCost = Infinity;
  for (const r of okList) {
    if (typeof r.ttftMs === "number" && Number.isFinite(r.ttftMs) && r.ttftMs < bestTtft) {
      bestTtft = r.ttftMs;
      ttft = r.targetKey;
    }
    if (typeof r.tokensPerSec === "number" && Number.isFinite(r.tokensPerSec) && r.tokensPerSec > 0 && r.tokensPerSec > bestSpeed) {
      bestSpeed = r.tokensPerSec;
      speed = r.targetKey;
    }
    if (typeof r.estimatedUsd === "number" && Number.isFinite(r.estimatedUsd) && r.estimatedUsd < bestCost) {
      bestCost = r.estimatedUsd;
      cost = r.targetKey;
    }
  }
  return { ttft, speed, cost };
}

/** 将并发对比结果格式化为可直接粘贴进文档或 PR 的 Markdown 表格 */
export function buildCompareMarkdown(prompt: string, result: MultiModelCompareResult): string {
  const header = [
    `## Multi-Model Comparison`,
    ``,
    `> Prompt: ${prompt.trim().replace(/\r?\n+/g, " ").slice(0, 200)}`,
    ``,
    `| Model | Status | TTFT | Total | Speed | Output Tokens | Est. USD |`,
    `| --- | --- | ---: | ---: | ---: | ---: | ---: |`
  ];
  const rows = result.results.map((r) => {
    const ttft = typeof r.ttftMs === "number" && Number.isFinite(r.ttftMs) ? `${r.ttftMs}ms` : "-";
    const total = typeof r.totalMs === "number" && Number.isFinite(r.totalMs) ? `${r.totalMs}ms` : "-";
    const speed = typeof r.tokensPerSec === "number" && Number.isFinite(r.tokensPerSec) ? `${r.tokensPerSec} tok/s` : "-";
    const tokens = typeof r.outputTokens === "number" ? String(r.outputTokens) : "0";
    const usd = typeof r.estimatedUsd === "number" && Number.isFinite(r.estimatedUsd) ? `$${r.estimatedUsd.toFixed(5)}` : "-";
    return `| \`${r.targetKey}\` | ${r.ok ? "OK" : "FAIL"} | ${ttft} | ${total} | ${speed} | ${tokens} | ${usd} |`;
  });
  return [...header, ...rows].join("\n");
}
