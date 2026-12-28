import { redactWithStats, stripSourceBodyAndRedact } from "#observability";
import { RISK, classifyBash } from "./policy.mjs";
import { getSlot } from "./model-slots.mjs";

const EXT_TO_LANG = new Map([
  [".ts", "typescript"], [".tsx", "typescript"], [".mts", "typescript"], [".cts", "typescript"],
  [".js", "javascript"], [".mjs", "javascript"], [".cjs", "javascript"], [".jsx", "javascript"],
  [".py", "python"], [".rs", "rust"], [".go", "go"], [".java", "java"], [".c", "c"], [".cpp", "cpp"],
  [".h", "c"], [".cs", "csharp"], [".sh", "shell"], [".bash", "shell"], [".ps1", "powershell"], [".md", "markdown"], [".json", "json"]
]);

const BROAD_WILDCARD_RE = /^(?:\*|\*\*|\*\/\*|\.\*|https?:\/\/\*|mcp__\*|(?:bash|sh|zsh|pwsh|powershell|cmd)(?:\.exe)?\s*\*)$/i;
const UNSCOPED_RISKY_TOOLS = new Map([
  ["bash", "bash:read_only"], ["sh", "sh:read_only"], ["zsh", "zsh:read_only"], ["pwsh", "pwsh:read_only"],
  ["powershell", "powershell:read_only"], ["powershell.exe", "powershell.exe:read_only"], ["cmd", "cmd:read_only"], ["cmd.exe", "cmd.exe:read_only"],
  ["curl", "curl --proto =https --tlsv1.2 https://<allowed-host>/*"], ["wget", "wget --https-only https://<allowed-host>/*"],
  ["iwr", "iwr https://<allowed-host>/*"], ["irm", "irm https://<allowed-host>/*"],
  ["invoke-webrequest", "invoke-webrequest https://<allowed-host>/*"], ["invoke-restmethod", "invoke-restmethod https://<allowed-host>/*"],
  ["python", "python -m unittest <suite>"], ["python3", "python3 -m unittest <suite>"],
  ["node", "node --test tests/*.test.mjs"], ["sudo", "deny:privilege_escalation"], ["rm", "deny:destructive_delete"], ["eval", "deny:dynamic_eval"]
]);

const round = (val, digits = 4) => (Number.isFinite(val) ? Number(val.toFixed(digits)) : 0);

function percentile(sorted, ratio) {
  if (!sorted.length) return 0;
  return Math.round(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))]);
}

function inferLanguage(rawPath) {
  const str = String(rawPath ?? "").trim().toLowerCase();
  const dot = str.lastIndexOf(".");
  return dot >= 0 ? (EXT_TO_LANG.get(str.slice(dot)) ?? null) : null;
}

function normalizeModelRef(provider, model) {
  const m = String(model ?? "").trim();
  const p = String(provider ?? "").trim();
  if (!m) return p || "unknown";
  if (!p) return m;
  return m.startsWith(`${p}/`) ? m : `${p}/${m}`;
}

function normalizeSlotMap(slots = {}) {
  const out = {};
  for (const [slot, val] of Object.entries(slots ?? {})) {
    if (typeof val === "string" && val.trim()) {
      out[slot] = val.trim();
    } else if (val && typeof val === "object") {
      const modelValue = String(val.model ?? val.modelId ?? "").trim();
      if (modelValue) {
        out[slot] = normalizeModelRef(val.provider, modelValue);
      } else if (typeof val.resolved === "string" && val.resolved.trim()) {
        out[slot] = val.resolved.trim();
      } else if (val.provider) {
        out[slot] = normalizeModelRef(val.provider, "");
      }
    }
  }
  return out;
}

const createAcc = () => ({
  totalRuns: 0, successCount: 0, toolCalls: 0, toolErrors: 0,
  toolRateSum: 0, toolRateSamples: 0, retriedRuns: 0, latencies: [], costSum: 0, tokensSum: 0
});

function recordIntoAcc(acc, run) {
  acc.totalRuns += 1;
  if (run.success) acc.successCount += 1;
  if (run.toolCalls > 0) {
    acc.toolCalls += run.toolCalls;
    acc.toolErrors += run.toolErrors;
  } else if (run.toolSuccessRate !== null) {
    acc.toolRateSum += run.toolSuccessRate;
    acc.toolRateSamples += 1;
  }
  if (run.retried) acc.retriedRuns += 1;
  if (run.latencyMs !== null) acc.latencies.push(run.latencyMs);
  acc.costSum += run.costUsd;
  acc.tokensSum += run.tokens;
}

function finalizeAcc(acc) {
  const sortedLat = [...acc.latencies].sort((a, b) => a - b);
  const successRate = acc.totalRuns > 0 ? round(acc.successCount / acc.totalRuns) : 0;
  const toolSuccessRate = acc.toolCalls > 0
    ? round((acc.toolCalls - acc.toolErrors) / acc.toolCalls)
    : (acc.toolRateSamples > 0 ? round(acc.toolRateSum / acc.toolRateSamples) : successRate);
  return {
    totalRuns: acc.totalRuns, successCount: acc.successCount, successRate, toolSuccessRate,
    retryRate: acc.totalRuns > 0 ? round(acc.retriedRuns / acc.totalRuns) : 0,
    p50LatencyMs: percentile(sortedLat, 0.5), p95LatencyMs: percentile(sortedLat, 0.95),
    avgCostUsd: acc.totalRuns > 0 ? round(acc.costSum / acc.totalRuns, 6) : 0,
    avgTokens: acc.totalRuns > 0 ? Math.round(acc.tokensSum / acc.totalRuns) : 0
  };
}

function parseExecutionEvent(ev) {
  const data = ev.data && typeof ev.data === "object" ? ev.data : {};
  const rawSlot = String(ev.modelSlot ?? data.modelSlot ?? ev.slot ?? data.slot ?? "main").trim() || "main";
  const modelSlot = getSlot(rawSlot)?.id ?? rawSlot;
  const language = String(ev.language ?? data.language ?? inferLanguage(ev.filePath ?? data.filePath ?? ev.path ?? data.path) ?? "unknown").trim().toLowerCase() || "unknown";
  const taskKind = String(ev.taskKind ?? data.taskKind ?? (ev.kind && ev.kind !== "custom" ? ev.kind : "") ?? "general").trim().toLowerCase() || "general";
  const model = normalizeModelRef(ev.provider ?? data.provider, ev.model ?? data.model ?? ev.modelId ?? data.modelId);
  const status = String(ev.status ?? data.status ?? "").trim().toLowerCase();
  const success = typeof ev.success === "boolean" ? ev.success : (typeof data.success === "boolean" ? data.success : !["error", "blocked", "failed"].includes(status));
  const nonNeg = (v, fb = 0) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : fb);
  const toolCalls = nonNeg(ev.toolCalls ?? data.toolCalls);
  const toolErrors = nonNeg(ev.toolErrors ?? data.toolErrors);
  const rawToolRate = ev.toolSuccessRate ?? data.toolSuccessRate;
  const toolSuccessRate = typeof rawToolRate === "number" && Number.isFinite(rawToolRate) ? Math.min(1, Math.max(0, rawToolRate)) : null;
  const retried = Boolean(ev.retried ?? data.retried) || nonNeg(ev.retries ?? data.retries ?? ev.retryCount ?? data.retryCount) > 0;
  const rawLat = ev.latencyMs ?? ev.durationMs ?? data.latencyMs ?? data.durationMs;
  const latencyMs = typeof rawLat === "number" && Number.isFinite(rawLat) && rawLat >= 0 ? rawLat : null;
  const costUsd = nonNeg(ev.costUsd ?? data.costUsd);
  const usage = ev.usage ?? data.usage ?? {};
  const tokens = nonNeg(ev.tokens ?? ev.totalTokens ?? data.tokens ?? data.totalTokens ?? usage.totalTokens ?? (Number(usage.inputTokens ?? 0) + Number(usage.outputTokens ?? 0)));
  return { modelSlot, language, taskKind, model, success, toolCalls, toolErrors, toolSuccessRate, retried, latencyMs, costUsd, tokens };
}

function preserveNumericTokens(item) {
  if (!item || typeof item !== "object") return item;
  const copy = { ...item };
  if (typeof copy.tokens === "number" && Number.isFinite(copy.tokens)) {
    if (copy.totalTokens === undefined) copy.totalTokens = copy.tokens;
    delete copy.tokens;
  }
  if (copy.data && typeof copy.data === "object" && !Array.isArray(copy.data)) {
    copy.data = preserveNumericTokens(copy.data);
  }
  return copy;
}

/**
 * 清洗并按 (modelSlot, language, taskKind) 聚合执行遥测事件统计。
 */
export function aggregateExecutionStats(events = []) {
  const inputList = Array.isArray(events) ? events.map(preserveNumericTokens) : [];
  const redacted = redactWithStats(inputList, { mode: "full" });
  const stripped = stripSourceBodyAndRedact(redacted.value, { mode: "full" });
  const cleanEvents = Array.isArray(stripped.value) ? stripped.value : [];
  const buckets = new Map();

  for (const ev of cleanEvents) {
    if (!ev || typeof ev !== "object") continue;
    const parsed = parseExecutionEvent(ev);
    const key = `${parsed.modelSlot}::${parsed.language}::${parsed.taskKind}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { key, modelSlot: parsed.modelSlot, language: parsed.language, taskKind: parsed.taskKind, acc: createAcc(), models: new Map() };
      buckets.set(key, bucket);
    }
    recordIntoAcc(bucket.acc, parsed);
    if (!bucket.models.has(parsed.model)) bucket.models.set(parsed.model, createAcc());
    recordIntoAcc(bucket.models.get(parsed.model), parsed);
  }

  const bucketList = [];
  const byDimension = {};
  for (const entry of [...buckets.values()].sort((a, b) => a.key.localeCompare(b.key))) {
    const byModel = {};
    for (const [modelName, modelAcc] of [...entry.models.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      byModel[modelName] = { model: modelName, ...finalizeAcc(modelAcc) };
    }
    const finalized = { key: entry.key, modelSlot: entry.modelSlot, language: entry.language, taskKind: entry.taskKind, ...finalizeAcc(entry.acc), byModel };
    bucketList.push(finalized);
    byDimension[entry.key] = finalized;
  }

  return {
    totalEvents: cleanEvents.length,
    redactions: { total: redacted.stats.total + stripped.stats.total, stripped: stripped.stats.stripped, byRule: stripped.stats.byRule },
    buckets: bucketList,
    byDimension
  };
}

function extractBenchModelPriors(evalBenchSnapshot) {
  const priors = new Map();
  const globalScore = Number(evalBenchSnapshot?.summary?.score);
  if (evalBenchSnapshot?.models && typeof evalBenchSnapshot.models === "object" && !Array.isArray(evalBenchSnapshot.models)) {
    for (const [model, info] of Object.entries(evalBenchSnapshot.models)) {
      if (info && typeof info === "object") {
        const key = normalizeModelRef(info.provider, model);
        priors.set(key, info);
        if (key !== model) priors.set(model, info);
      }
    }
  }
  for (const item of Array.isArray(evalBenchSnapshot?.candidates) ? evalBenchSnapshot.candidates : []) {
    const rawModel = item?.model ?? item?.modelId;
    if (rawModel) {
      const key = normalizeModelRef(item.provider, rawModel);
      priors.set(key, item);
    }
  }
  return { globalScore: Number.isFinite(globalScore) ? globalScore : 1, priors };
}

function scoreModelCandidate(metrics, prior, maxCost, maxLatency, globalBenchScore) {
  const success = Number(metrics.successRate ?? prior?.passRate ?? globalBenchScore);
  const toolSuccess = Number(metrics.toolSuccessRate ?? success);
  const retry = Number(metrics.retryRate ?? prior?.retryRate ?? 0);
  const benchScore = Number(prior?.byTaskKind?.[metrics.taskKind]?.passRate ?? prior?.passRate ?? prior?.score ?? globalBenchScore);
  const costNorm = maxCost > 0 ? Math.min(1, Number(metrics.avgCostUsd ?? 0) / maxCost) : 0;
  const latNorm = maxLatency > 0 ? Math.min(1, Number(metrics.p95LatencyMs ?? 0) / maxLatency) : 0;
  return round(0.45 * success + 0.15 * toolSuccess + 0.15 * benchScore - 0.10 * retry - 0.10 * costNorm - 0.05 * latNorm);
}

/**
 * 结合本地执行统计与 eval:bench 快照生成可解释模型路由推荐（支持 suggest / auto 双模式）。
 */
export function recommendModelRouting({ stats, evalBenchSnapshot = null, currentSlots = {}, mode = "suggest", minSamples = 3, candidates = [] } = {}) {
  const resolvedMode = mode === "auto" ? "auto" : "suggest";
  const normalizedSlots = normalizeSlotMap(currentSlots);
  const buckets = Array.isArray(stats?.buckets) ? stats.buckets : Array.isArray(stats) ? stats : [];
  const { globalScore, priors } = extractBenchModelPriors(evalBenchSnapshot);
  const recommendations = [];

  for (const bucket of buckets) {
    if (!bucket || bucket.totalRuns < minSamples) continue;
    const pool = new Map();
    for (const [modelName, mStats] of Object.entries(bucket.byModel ?? {})) {
      if (mStats.totalRuns >= minSamples || modelName === normalizedSlots[bucket.modelSlot]) {
        pool.set(modelName, { ...mStats, taskKind: bucket.taskKind });
      }
    }
    for (const cand of Array.isArray(candidates) ? candidates : []) {
      const m = typeof cand === "string"
        ? cand.trim()
        : (cand && typeof cand === "object" && (cand.provider || cand.model || cand.modelId)
            ? normalizeModelRef(cand.provider, cand.model ?? cand.modelId)
            : "");
      if (m && !pool.has(m) && priors.has(m)) {
        const p = priors.get(m);
        pool.set(m, {
          model: m, totalRuns: p.sampleCount ?? minSamples, successRate: p.passRate ?? globalScore,
          toolSuccessRate: p.toolSuccessRate ?? p.passRate ?? globalScore, retryRate: p.retryRate ?? 0,
          p95LatencyMs: p.p95LatencyMs ?? bucket.p95LatencyMs, avgCostUsd: p.avgCostUsd ?? bucket.avgCostUsd, taskKind: bucket.taskKind
        });
      }
    }
    if (pool.size < 2) continue;

    const entries = [...pool.values()];
    const maxCost = Math.max(0.000001, ...entries.map((e) => Number(e.avgCostUsd ?? 0)));
    const maxLat = Math.max(1, ...entries.map((e) => Number(e.p95LatencyMs ?? 0)));
    const fallbackCurrent = [...entries].sort((a, b) => b.totalRuns - a.totalRuns)[0]?.model;
    const currentModel = normalizedSlots[bucket.modelSlot] && pool.has(normalizedSlots[bucket.modelSlot]) ? normalizedSlots[bucket.modelSlot] : fallbackCurrent;
    const currentMetrics = pool.get(currentModel);
    if (!currentMetrics) continue;

    const scored = entries.map((e) => ({ ...e, utility: scoreModelCandidate(e, priors.get(e.model), maxCost, maxLat, globalScore) }))
      .sort((a, b) => b.utility - a.utility || b.successRate - a.successRate || a.avgCostUsd - b.avgCostUsd);
    const best = scored[0];
    const currentUtility = scored.find((s) => s.model === currentModel)?.utility ?? 0;
    if (!best || best.model === currentModel || best.utility <= currentUtility + 0.02) continue;

    const curCost = Number(currentMetrics.avgCostUsd ?? 0);
    const expectedCostDeltaPct = curCost > 0 ? round(((best.avgCostUsd - curCost) / curCost) * 100, 2) : 0;
    const expectedSuccessDelta = round(best.successRate - currentMetrics.successRate, 4);
    recommendations.push({
      modelSlot: bucket.modelSlot,
      taskKind: bucket.taskKind,
      language: bucket.language,
      currentModel,
      recommendedModel: best.model,
      currentUtility,
      recommendedUtility: best.utility,
      sampleCount: best.totalRuns,
      expectedCostDeltaPct,
      expectedSuccessDelta,
      reason: `${bucket.taskKind}/${bucket.language}: ${best.model} utility ${best.utility} > ${currentModel} ${currentUtility} (success ${round(best.successRate * 100, 1)}% vs ${round(currentMetrics.successRate * 100, 1)}%, cost ${expectedCostDeltaPct >= 0 ? "+" : ""}${expectedCostDeltaPct}%, evalBench=${round(globalScore, 3)})`
    });
  }

  const resolvedSlots = { ...normalizedSlots };
  if (resolvedMode === "auto") {
    const bestBySlot = new Map();
    for (const rec of recommendations) {
      const gain = (rec.recommendedUtility - rec.currentUtility) * rec.sampleCount;
      const prev = bestBySlot.get(rec.modelSlot);
      if (!prev || gain > prev.gain) bestBySlot.set(rec.modelSlot, { model: rec.recommendedModel, gain });
    }
    for (const [slot, picked] of bestBySlot) resolvedSlots[slot] = picked.model;
  }

  return {
    mode: resolvedMode,
    applied: resolvedMode === "auto" && recommendations.length > 0,
    requiresConfirmation: resolvedMode === "suggest" && recommendations.length > 0,
    evalContext: { benchScore: round(globalScore, 4), benchPassed: evalBenchSnapshot?.ok ?? null, candidatePriors: priors.size },
    recommendations,
    resolvedSlots
  };
}

function summarizeRuns(runs = []) {
  const normalized = Array.isArray(runs) ? runs.map(preserveNumericTokens) : [];
  const { value: clean } = stripSourceBodyAndRedact(normalized, { mode: "full" });
  const list = Array.isArray(clean) ? clean.filter((r) => r && typeof r === "object") : [];
  const tokens = [];
  const latencies = [];
  const costs = [];
  let successCount = 0;

  for (const r of list) {
    if (r.success === true || (r.success === undefined && r.status === "ok")) successCount += 1;
    const tok = Number(r.tokens ?? r.totalTokens ?? r.usage?.totalTokens ?? ((r.usage?.inputTokens ?? 0) + (r.usage?.outputTokens ?? 0)));
    if (Number.isFinite(tok) && tok >= 0) tokens.push(tok);
    const lat = Number(r.latencyMs ?? r.durationMs);
    if (Number.isFinite(lat) && lat >= 0) latencies.push(lat);
    const cost = Number(r.costUsd ?? 0);
    if (Number.isFinite(cost) && cost >= 0) costs.push(cost);
  }
  const statsOf = (arr, decimals = 2) => {
    if (!arr.length) return { total: 0, avg: 0, p50: 0, p95: 0, min: 0, max: 0 };
    const sorted = [...arr].sort((a, b) => a - b);
    const total = arr.reduce((s, v) => s + v, 0);
    return {
      total: round(total, decimals), avg: round(total / arr.length, decimals),
      p50: round(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.5) - 1))], decimals),
      p95: round(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1))], decimals),
      min: round(sorted[0], decimals), max: round(sorted[sorted.length - 1], decimals)
    };
  };
  return {
    count: list.length,
    successCount,
    successRate: list.length > 0 ? round(successCount / list.length) : 0,
    tokens: statsOf(tokens, 2),
    latencyMs: statsOf(latencies, 2),
    costUsd: statsOf(costs, 6)
  };
}

/** 格式化可读对比报告（支持控制台与 Markdown 导出）。 */
export function formatBenchmarkComparisonReport(comparison) {
  const { baseline, adaptive, deltas } = comparison;
  return [
    "# Adaptive Routing Benchmark Comparison",
    `- Runs: baseline=${baseline.count}, adaptive=${adaptive.count}`,
    `- Success Rate: ${(baseline.successRate * 100).toFixed(2)}% -> ${(adaptive.successRate * 100).toFixed(2)}% (${deltas.successRateDelta >= 0 ? "+" : ""}${(deltas.successRateDelta * 100).toFixed(2)}pp)`,
    `- Tokens (Total / Avg): ${baseline.tokens.total} / ${baseline.tokens.avg} -> ${adaptive.tokens.total} / ${adaptive.tokens.avg} (${deltas.avgTokensDeltaPct}%)`,
    `- Latency p50 / p95 (ms): ${baseline.latencyMs.p50} / ${baseline.latencyMs.p95} -> ${adaptive.latencyMs.p50} / ${adaptive.latencyMs.p95} (p95 ${deltas.p95LatencyDeltaPct}%)`,
    `- Cost USD (Total / Avg): $${baseline.costUsd.total} / $${baseline.costUsd.avg} -> $${adaptive.costUsd.total} / $${adaptive.costUsd.avg} (${deltas.totalCostDeltaPct}%)`
  ].join("\n");
}

/**
 * 对比启用自适应路由前后的成功率、Token、延迟与费用分布并支持 JSON / 文本报告导出。
 */
export function compareBenchmarkDistributions({ baselineRuns = [], adaptiveRuns = [] } = {}) {
  const baseline = summarizeRuns(baselineRuns);
  const adaptive = summarizeRuns(adaptiveRuns);
  const pct = (base, next) => (base > 0 ? round(((next - base) / base) * 100, 2) : 0);
  const deltas = {
    successRateDelta: round(adaptive.successRate - baseline.successRate, 4),
    totalTokensDelta: round(adaptive.tokens.total - baseline.tokens.total, 2),
    totalTokensDeltaPct: pct(baseline.tokens.total, adaptive.tokens.total),
    avgTokensDelta: round(adaptive.tokens.avg - baseline.tokens.avg, 2),
    avgTokensDeltaPct: pct(baseline.tokens.avg, adaptive.tokens.avg),
    p50LatencyDeltaMs: round(adaptive.latencyMs.p50 - baseline.latencyMs.p50, 2),
    p95LatencyDeltaMs: round(adaptive.latencyMs.p95 - baseline.latencyMs.p95, 2),
    p95LatencyDeltaPct: pct(baseline.latencyMs.p95, adaptive.latencyMs.p95),
    totalCostDeltaUsd: round(adaptive.costUsd.total - baseline.costUsd.total, 6),
    totalCostDeltaPct: pct(baseline.costUsd.total, adaptive.costUsd.total),
    avgCostDeltaUsd: round(adaptive.costUsd.avg - baseline.costUsd.avg, 6),
    avgCostDeltaPct: pct(baseline.costUsd.avg, adaptive.costUsd.avg)
  };
  const payload = { schemaVersion: 1, baseline, adaptive, deltas };
  return { ...payload, textReport: formatBenchmarkComparisonReport(payload), jsonReport: JSON.stringify(payload, null, 2) };
}

/**
 * 分析 HITL 审批历史与 Allowlist 规则，识别高误报/高拒批热区与过宽放行规则并生成收紧补丁。
 */
export function auditPolicyHotspots({ approvalHistory = [], allowlistRules = [], minSamples = 3 } = {}) {
  const { value: cleanHistory, stats: histRedact } = stripSourceBodyAndRedact(Array.isArray(approvalHistory) ? approvalHistory : [], { mode: "full" });
  const rawRules = Array.isArray(allowlistRules)
    ? allowlistRules
    : (allowlistRules?.rules ?? allowlistRules?.extraCommands ?? []);
  const { value: cleanRules, stats: ruleRedact } = stripSourceBodyAndRedact(Array.isArray(rawRules) ? rawRules : [], { mode: "full" });

  const grouped = new Map();
  for (const item of Array.isArray(cleanHistory) ? cleanHistory : []) {
    if (!item || typeof item !== "object") continue;
    const ruleId = String(item.ruleId ?? item.matchedRule ?? item.rule ?? item.toolName ?? "unknown_rule").trim();
    const rawDecision = String(item.decision ?? item.outcome ?? item.action ?? "").trim().toLowerCase();
    const bucket = grouped.get(ruleId) ?? { ruleId, pattern: String(item.pattern ?? item.command ?? item.toolName ?? ruleId), total: 0, approve: 0, deny: 0, alwaysAllow: 0 };
    bucket.total += 1;
    if (["deny", "denied", "block"].includes(rawDecision)) bucket.deny += 1;
    else if (rawDecision === "alwaysallow" || rawDecision === "always_allow") bucket.alwaysAllow += 1;
    else if (["approve", "approved", "allow"].includes(rawDecision)) bucket.approve += 1;
    grouped.set(ruleId, bucket);
  }

  const hotspots = [];
  const tighteningPatches = [];
  for (const b of grouped.values()) {
    if (b.total < minSamples) continue;
    const denyRate = round(b.deny / b.total, 4);
    const alwaysRate = round(b.alwaysAllow / b.total, 4);
    if (denyRate >= 0.5 || alwaysRate >= 0.6) {
      const highDeny = denyRate >= 0.5;
      const patch = {
        ruleId: b.ruleId,
        issue: "high_false_positive",
        currentPattern: b.pattern,
        suggestedAction: highDeny ? "tighten_to_block" : "narrow_rule_scope",
        suggestedPattern: highDeny ? `block:${b.pattern}` : `${b.pattern}:read_only`,
        rationale: highDeny
          ? `${b.deny}/${b.total} (${round(denyRate * 100, 1)}%) human denials indicate high-friction false-positive escalation.`
          : `${b.alwaysAllow}/${b.total} (${round(alwaysRate * 100, 1)}%) alwaysAllow overrides indicate noisy false-positive trigger.`
      };
      hotspots.push({ ...b, denyRate, alwaysAllowRate: alwaysRate, issue: patch.issue });
      tighteningPatches.push(patch);
    }
  }

  (Array.isArray(cleanRules) ? cleanRules : []).forEach((rule, idx) => {
    const pattern = String(typeof rule === "string" ? rule : (rule?.pattern ?? rule?.command ?? rule?.matcher ?? rule?.tool ?? "")).trim();
    if (!pattern) return;
    const ruleId = String((typeof rule === "object" && (rule?.ruleId ?? rule?.id)) || `allowlist.rule_${idx + 1}`);
    const lower = pattern.toLowerCase();
    const firstToken = lower.split(/\s+/)[0];
    const hasScopedArgs = pattern.includes(" ") || pattern.includes(":");
    const isWildcard = BROAD_WILDCARD_RE.test(pattern);
    const unscopedReplacement = !hasScopedArgs ? UNSCOPED_RISKY_TOOLS.get(firstToken) : null;
    const isHighRiskCmd = !isWildcard && !unscopedReplacement && hasScopedArgs && classifyBash(pattern, { allowlist: true })?.risk === RISK.HIGH;
    if (isWildcard || unscopedReplacement || isHighRiskCmd) {
      const suggestedPattern = isWildcard
        ? (lower.startsWith("mcp__") ? "mcp__<server>__<read_tool>" : lower.startsWith("http") ? "https://<allowed-host>/*" : "git status")
        : (unscopedReplacement ?? `deny:${firstToken}`);
      const patch = {
        ruleId,
        issue: "overly_broad_allowlist",
        currentPattern: pattern,
        suggestedAction: isWildcard ? "remove_wildcard" : "restrict_scope",
        suggestedPattern,
        rationale: isWildcard
          ? `Wildcard allowlist "${pattern}" bypasses least-privilege command scoping.`
          : `Unscoped or high-risk allowlist "${pattern}" exposes unrestricted execution; restrict to explicit safe subcommands/hosts.`
      };
      hotspots.push({ ruleId, pattern, issue: "overly_broad_allowlist" });
      tighteningPatches.push(patch);
    }
  });

  return {
    totalApprovalsAnalyzed: Array.isArray(cleanHistory) ? cleanHistory.length : 0,
    totalRulesEvaluated: Array.isArray(cleanRules) ? cleanRules.length : 0,
    hotspotCount: hotspots.length,
    hotspots,
    tighteningPatches,
    redactions: { total: histRedact.total + ruleRedact.total, stripped: histRedact.stripped + ruleRedact.stripped }
  };
}
