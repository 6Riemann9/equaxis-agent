import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import type {
  EvalBenchLiveReport,
  EvalBenchSnapshotResult,
  EvalBenchSuiteMetrics,
  EvalBenchSummary,
  ModelCompareEntryResult,
  ModelComparePairDiff,
  MultiModelCompareDiffSummary,
  MultiModelCompareInput,
  MultiModelCompareResult,
  MultiModelCompareTarget
} from "../shared/protocol.js";
import { stripAnsiEscapes } from "../shared/session-naming.js";
import { killProcessTreeSafe, resolveRepoRoot } from "./paths.js";
import { resolvePiEphemeralCliConfig } from "./project-model-guard.js";

const DEFAULT_COMPARE_TIMEOUT_MS = 45_000;
const MIN_COMPARE_TIMEOUT_MS = 500;
const MAX_COMPARE_TIMEOUT_MS = 180_000;
const DEFAULT_BENCH_TIMEOUT_MS = 60_000;

export interface ModelCompareRunnerRequest { cwd: string; target: MultiModelCompareTarget; prompt: string; systemPrompt?: string; timeoutMs: number; repoRoot: string; piAgentHomeDir?: string; onChunk?: (text: string) => void; }
export interface ModelCompareRunnerOutput { ok?: boolean; output: string; ttftMs?: number | null; totalMs?: number; outputTokens?: number; estimatedUsd?: number; error?: string; }
export type ModelCompareRunner = (req: ModelCompareRunnerRequest) => Promise<ModelCompareRunnerOutput>;
export type EvalBenchLiveRunner = (opts: { repoRoot: string; cwd?: string; timeoutMs: number }) => Promise<EvalBenchLiveReport>;
export interface ModelEvalServiceOptions { repoRoot?: string; piAgentHomeDir?: string; modelRunner?: ModelCompareRunner; runLiveImpl?: EvalBenchLiveRunner; timeoutMs?: number; }

export function estimateTokensFromText(text: string): number {
  const trimmed = text.trim();
  return trimmed ? Math.max(1, Math.ceil(trimmed.length / 4)) : 0;
}

export function estimateModelCostUsd(modelId: string, promptText: string, outputTokens: number): number {
  const lower = modelId.toLowerCase();
  const inTokens = estimateTokensFromText(promptText);
  const [inRate, outRate] = /mini|flash|haiku|nano|8b|7b/.test(lower)
    ? [0.25, 1.0]
    : /opus|o1|o3|gpt-5|pro/.test(lower)
      ? [5.0, 18.0]
      : /deepseek/.test(lower)
        ? [0.27, 1.1]
        : [1.5, 6.0];
  return Number(((inTokens / 1_000_000) * inRate + (Math.max(0, outputTokens) / 1_000_000) * outRate).toFixed(6));
}

function jaccardOverlapPct(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 100;
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let hits = 0;
  for (const item of setA) if (setB.has(item)) hits += 1;
  const union = setA.size + setB.size - hits;
  return union > 0 ? Number(((hits / union) * 100).toFixed(1)) : 100;
}

function findFirstDiffSnippet(leftText: string, rightText: string): string | null {
  const leftLines = leftText.replace(/\r\n/g, "\n").trim().split("\n");
  const rightLines = rightText.replace(/\r\n/g, "\n").trim().split("\n");
  const maxLines = Math.max(leftLines.length, rightLines.length);
  for (let i = 0; i < maxLines; i += 1) {
    const l = (leftLines[i] ?? "").trim();
    const r = (rightLines[i] ?? "").trim();
    if (l !== r) {
      const clip = (s: string) => (s.length > 72 ? `${s.slice(0, 69)}...` : s || "<empty>");
      return `L${i + 1}: "${clip(l)}" vs "${clip(r)}"`;
    }
  }
  return null;
}

function computePairDiff(
  left: Pick<ModelCompareEntryResult, "targetKey" | "output" | "ok">,
  right: Pick<ModelCompareEntryResult, "targetKey" | "output" | "ok">
): ModelComparePairDiff {
  if (!left.ok || !right.ok) {
    return { leftKey: left.targetKey, rightKey: right.targetKey, wordOverlapPct: 0, lineOverlapPct: 0, identical: false, firstDiffSnippet: null };
  }
  const [normA, normB] = [left.output.replace(/\r\n/g, "\n").trim(), right.output.replace(/\r\n/g, "\n").trim()];
  const identical = normA === normB;
  const wordRe = /[a-z0-9_]+|[\u4e00-\u9fff]/g;
  return {
    leftKey: left.targetKey,
    rightKey: right.targetKey,
    wordOverlapPct: jaccardOverlapPct(normA.toLowerCase().match(wordRe) ?? [], normB.toLowerCase().match(wordRe) ?? []),
    lineOverlapPct: jaccardOverlapPct(normA.split("\n").map((s) => s.trim()).filter(Boolean), normB.split("\n").map((s) => s.trim()).filter(Boolean)),
    identical,
    firstDiffSnippet: identical ? null : findFirstDiffSnippet(normA, normB)
  };
}

/** 计算多模型输出之间的结构化差异摘要与两两比对矩阵 */
export function computeStructuredOutputDiff(entries: ModelCompareEntryResult[]): {
  diffSummary: MultiModelCompareDiffSummary;
  diffMatrix: ModelComparePairDiff[];
} {
  const baseline = entries.find((e) => e.ok) ?? null;
  const diffMatrix: ModelComparePairDiff[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      diffMatrix.push(computePairDiff(entries[i], entries[j]));
    }
  }
  if (!baseline) {
    return { diffSummary: { baselineKey: null, allIdentical: false, avgWordOverlapPct: 0, avgLineOverlapPct: 0, firstDiffSnippet: null, pairs: diffMatrix }, diffMatrix };
  }
  for (const entry of entries) {
    const pair = entry.targetKey === baseline.targetKey
      ? { wordOverlapPct: 100, lineOverlapPct: 100, identical: true, firstDiffSnippet: null }
      : computePairDiff(baseline, entry);
    entry.diffFromBaseline = { baselineKey: baseline.targetKey, ...pair };
  }
  const compared = entries.filter((e) => e.ok && e.targetKey !== baseline.targetKey);
  const allSucceeded = entries.length > 0 && entries.every((e) => e.ok);
  const avg = (pick: (e: ModelCompareEntryResult) => number) =>
    compared.length > 0 ? Number((compared.reduce((s, e) => s + pick(e), 0) / compared.length).toFixed(1)) : 0;
  return {
    diffSummary: {
      baselineKey: baseline.targetKey,
      allIdentical: allSucceeded && compared.length > 0 && compared.every((e) => Boolean(e.diffFromBaseline?.identical)),
      avgWordOverlapPct: avg((e) => e.diffFromBaseline?.wordOverlapPct ?? 0),
      avgLineOverlapPct: avg((e) => e.diffFromBaseline?.lineOverlapPct ?? 0),
      firstDiffSnippet: compared.map((e) => e.diffFromBaseline?.firstDiffSnippet ?? null).find(Boolean) ?? null,
      pairs: diffMatrix
    },
    diffMatrix
  };
}

async function killTimedOutChild(child: ChildProcess): Promise<void> {
  if (child.pid && child.exitCode === null && child.signalCode === null) await killProcessTreeSafe(child.pid, { signal: "SIGKILL", timeoutMs: 5000 }).catch(() => false);
  else try { child.kill("SIGKILL"); } catch { /* catch-ok: 超时终止时进程可能已退出 */ }
}

export async function runPiCliCompareTarget(req: ModelCompareRunnerRequest): Promise<ModelCompareRunnerOutput> {
  const piEntry = path.join(req.repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
  if (!fs.existsSync(piEntry)) throw new Error(`Agent CLI entry not found: ${piEntry}`);

  const cliCfg = await resolvePiEphemeralCliConfig({
    repoRoot: req.repoRoot, piAgentHomeDir: req.piAgentHomeDir, provider: req.target.provider, model: req.target.model, thinkingLevels: req.target.thinkingLevels
  });
  const args = [
    piEntry, "--no-session", "--no-extensions", ...cliCfg.providerExtensionArgs, "--no-mcp", "--no-tools", "--no-skills",
    "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve", "--thinking", cliCfg.thinkingLevel,
    "--mode", "json", "--provider", req.target.provider, "--model", req.target.model
  ];
  if (req.systemPrompt?.trim()) args.push("--system-prompt", req.systemPrompt.trim());
  args.push("-p", req.prompt);

  const startedAt = performance.now();
  return await new Promise<ModelCompareRunnerOutput>((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: req.cwd,
      env: { ...process.env, ...cliCfg.envOverrides },
      windowsHide: true,
      detached: process.platform !== "win32",
      shell: false,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const decoder = new StringDecoder("utf8");
    let lineBuf = "", deltaText = "", finalText = "", plainText = "", stderr = "";
    let ttftMs: number | null = null;
    let usageOutputTokens: number | undefined;
    let usageCostUsd: number | undefined;
    let assistantErr: string | undefined;
    let settled = false;
    let terminating = false;

    const markFirstChunk = (snippet?: string) => {
      if (ttftMs === null) ttftMs = Math.max(1, Math.round(performance.now() - startedAt));
      if (snippet) req.onChunk?.(snippet);
    };
    const handleJsonLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;
      try {
        const ev = JSON.parse(line) as Record<string, any>;
        if (ev.type === "session") return;
        if (ev.type === "message_update") {
          const ame = ev.assistantMessageEvent as Record<string, any> | undefined;
          const delta = typeof ame?.delta === "string" ? ame.delta : "";
          if (ame?.type === "text_delta" && delta) { markFirstChunk(delta); deltaText += delta; }
          else if (ame?.type === "thinking_delta" && delta) markFirstChunk();
          if (typeof ev.usage?.output === "number") usageOutputTokens = ev.usage.output;
          if (typeof ev.usage?.cost?.total === "number") usageCostUsd = ev.usage.cost.total;
          return;
        }
        if (ev.type === "message_end" && ev.message?.role === "assistant") {
          const msg = ev.message as Record<string, any>;
          if (typeof msg.usage?.output === "number") usageOutputTokens = msg.usage.output;
          if (typeof msg.usage?.cost?.total === "number") usageCostUsd = msg.usage.cost.total;
          if ((msg.stopReason === "error" || msg.stopReason === "aborted") && msg.errorMessage) assistantErr = String(msg.errorMessage);
          if (Array.isArray(msg.content)) {
            const joined = msg.content.filter((c: any) => c?.type === "text" && typeof c.text === "string").map((c: any) => c.text).join("");
            if (joined) { markFirstChunk(); finalText = joined; }
          }
        }
      } catch {
        // catch-ok: 非 JSONL 文本行回退为纯文本输出采集
        markFirstChunk(line);
        plainText = plainText ? `${plainText}\n${line}` : line;
      }
    };

    const fail = (error: string) =>
      resolve({ ok: false, output: "", ttftMs, totalMs: Math.max(1, Math.round(performance.now() - startedAt)), error: stripAnsiEscapes(error) });
    const timer = setTimeout(() => {
      if (settled || terminating) return;
      terminating = true;
      void killTimedOutChild(child).finally(() => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, output: (deltaText || finalText || plainText).trim(), ttftMs, totalMs: Math.max(1, Math.round(performance.now() - startedAt)), outputTokens: usageOutputTokens, estimatedUsd: usageCostUsd, error: `Timed out after ${req.timeoutMs}ms` });
      });
    }, req.timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      lineBuf += decoder.write(chunk);
      const parts = lineBuf.split(/\r?\n/);
      lineBuf = parts.pop() ?? "";
      parts.forEach(handleJsonLine);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { if (stderr.length < 16_000) stderr += chunk; });
    child.once("error", (err) => { if (!settled && !terminating) { settled = true; clearTimeout(timer); fail(err instanceof Error ? err.message : String(err)); } });
    child.once("close", (code) => {
      if (settled || terminating) return;
      settled = true;
      clearTimeout(timer);
      lineBuf += decoder.end();
      if (lineBuf.trim()) handleJsonLine(lineBuf);
      const output = (deltaText || finalText || plainText).trim();
      const ok = code === 0 && !assistantErr;
      const cleanErr = stripAnsiEscapes(assistantErr || stderr.trim() || `Exited with code ${code}`);
      resolve({
        ok, output, ttftMs, totalMs: Math.max(1, Math.round(performance.now() - startedAt)),
        outputTokens: usageOutputTokens, estimatedUsd: usageCostUsd,
        ...(ok ? {} : { error: cleanErr })
      });
    });
  });
}

/** 校验并并发执行 2–4 个模型的同题横向对比 */
export async function runMultiModelCompare(
  input: MultiModelCompareInput,
  options: ModelEvalServiceOptions = {}
): Promise<MultiModelCompareResult> {
  const prompt = typeof input?.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) throw new Error("Prompt must be a non-empty string");
  const rawTargets = Array.isArray(input?.targets) ? input.targets : [];
  if (rawTargets.length < 2 || rawTargets.length > 4) throw new Error("targets must contain between 2 and 4 valid models");

  const validTargets: MultiModelCompareTarget[] = [];
  const seenKeys = new Set<string>();
  for (const item of rawTargets) {
    const provider = typeof item?.provider === "string" ? item.provider.trim() : "";
    const model = typeof item?.model === "string" ? item.model.trim() : "";
    if (!provider || !model) throw new Error("Each target must specify non-empty provider and model");
    const key = `${provider}/${model}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      validTargets.push({
        provider, model, ...(item.label ? { label: item.label } : {}),
        ...(Array.isArray(item.thinkingLevels) ? { thinkingLevels: item.thinkingLevels } : {})
      });
    }
  }
  if (validTargets.length < 2) throw new Error("At least 2 distinct models are required for comparison");

  const timeoutRaw = Number(input?.timeoutMs ?? options.timeoutMs ?? DEFAULT_COMPARE_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(timeoutRaw) ? Math.min(MAX_COMPARE_TIMEOUT_MS, Math.max(MIN_COMPARE_TIMEOUT_MS, Math.round(timeoutRaw))) : DEFAULT_COMPARE_TIMEOUT_MS;
  const repoRoot = options.repoRoot ?? resolveRepoRoot();
  const cwd = typeof input?.cwd === "string" && input.cwd.trim() ? path.resolve(input.cwd) : repoRoot;
  const runner = options.modelRunner ?? runPiCliCompareTarget;
  const startedAtIso = new Date().toISOString();
  const batchStart = performance.now();

  const settled = await Promise.allSettled(
    validTargets.map(async (target) => {
      const targetKey = `${target.provider}/${target.model}`;
      const startMs = performance.now();
      let measuredTtft: number | null = null;
      const res = await runner({
        cwd, target, prompt, systemPrompt: input.systemPrompt, timeoutMs, repoRoot,
        ...(options.piAgentHomeDir ? { piAgentHomeDir: options.piAgentHomeDir } : {}),
        onChunk: () => { if (measuredTtft === null) measuredTtft = Math.max(1, Math.round(performance.now() - startMs)); }
      });
      const totalMs = Math.max(1, Math.round(res.totalMs ?? performance.now() - startMs));
      const ok = res.ok !== undefined ? Boolean(res.ok) : !res.error;
      const output = String(res.output ?? "");
      const ttftMs = res.ttftMs !== undefined ? res.ttftMs : measuredTtft ?? (ok ? totalMs : null);
      const outputTokens = typeof res.outputTokens === "number" && res.outputTokens >= 0 ? Math.round(res.outputTokens) : ok ? estimateTokensFromText(output) : 0;
      const tokensPerSec = totalMs > 0 && outputTokens > 0 ? Number(((outputTokens / totalMs) * 1000).toFixed(2)) : 0;
      const estimatedUsd = typeof res.estimatedUsd === "number" && res.estimatedUsd >= 0 ? Number(res.estimatedUsd.toFixed(6)) : ok ? estimateModelCostUsd(target.model, prompt, outputTokens) : 0;
      return { provider: target.provider, model: target.model, targetKey, ok, ttftMs, totalMs, outputTokens, tokensPerSec, estimatedUsd, output, ...(res.error ? { error: stripAnsiEscapes(res.error) } : {}) };
    })
  );

  const results: ModelCompareEntryResult[] = settled.map((outcome, idx) => {
    if (outcome.status === "fulfilled") return outcome.value;
    const t = validTargets[idx];
    return {
      provider: t.provider, model: t.model, targetKey: `${t.provider}/${t.model}`, ok: false, ttftMs: null,
      totalMs: Math.max(1, Math.round(performance.now() - batchStart)), outputTokens: 0, tokensPerSec: 0, estimatedUsd: 0, output: "",
      error: stripAnsiEscapes(outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason))
    };
  });
  const { diffSummary, diffMatrix } = computeStructuredOutputDiff(results);
  return { ok: results.some((r) => r.ok), prompt, startedAt: startedAtIso, totalDurationMs: Math.max(1, Math.round(performance.now() - batchStart)), results, diffSummary, diffMatrix };
}

function normalizeSuiteMetrics(name: string, raw: Record<string, any>, extra?: { durationMs?: number; ok?: boolean }): EvalBenchSuiteMetrics {
  const caseCount = Math.max(0, Number(raw.caseCount ?? raw.totalChecks ?? 0) || 0);
  const passed = Math.max(0, Number(raw.passed ?? raw.passedChecks ?? 0) || 0);
  const failed = Math.max(0, Number(raw.failed ?? Math.max(0, caseCount - passed)) || 0);
  return {
    suite: name, caseCount, passed, failed,
    FP: Math.max(0, Number(raw.FP ?? 0) || 0), FN: Math.max(0, Number(raw.FN ?? 0) || 0),
    precision: Number(raw.precision ?? 1), recall: Number(raw.recall ?? 1),
    passRatePct: caseCount > 0 ? Number(((passed / caseCount) * 100).toFixed(2)) : 0,
    ...(extra?.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
    ok: extra?.ok !== undefined ? extra.ok : failed === 0
  };
}

async function runLiveEvalBenchmarkSubprocess(opts: { repoRoot: string; cwd?: string; timeoutMs: number }): Promise<EvalBenchLiveReport> {
  const scriptPath = path.join(opts.repoRoot, "scripts", "eval-benchmark.mjs");
  if (!fs.existsSync(scriptPath)) throw new Error(`Eval benchmark script not found: ${scriptPath}`);
  const args = [scriptPath, "--json", ...(opts.cwd ? ["--cwd", opts.cwd] : [])];
  const startMs = performance.now();
  const emptySummary: EvalBenchSummary = { totalSuites: 0, passedSuites: 0, totalChecks: 0, passedChecks: 0, score: 0 };

  return await new Promise<EvalBenchLiveReport>((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: opts.repoRoot, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "", stderr = "", settled = false;
    const fail = (error: string) => resolve({ ok: false, generatedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - startMs), summary: emptySummary, suites: [], error });
    const timer = setTimeout(() => {
      killTimedOutChild(child);
      if (!settled) { settled = true; fail(`eval-benchmark timed out after ${opts.timeoutMs}ms`); }
    }, opts.timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c: string) => { if (stdout.length < 512_000) stdout += c; });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => { if (stderr.length < 32_000) stderr += c; });
    child.once("error", (err) => { if (!settled) { settled = true; clearTimeout(timer); fail(err instanceof Error ? err.message : String(err)); } });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(stdout) as Record<string, any>;
        const suites = Array.isArray(parsed.suites)
          ? parsed.suites.map((s: any) => normalizeSuiteMetrics(String(s.name ?? "unknown"), s.stats ?? s, { durationMs: s.durationMs, ok: s.ok }))
          : [];
        resolve({ ok: Boolean(parsed.ok), generatedAt: String(parsed.generatedAt ?? new Date().toISOString()), durationMs: Number(parsed.durationMs ?? Math.round(performance.now() - startMs)), summary: parsed.summary as EvalBenchSummary, suites });
      } catch (parseErr) {
        fail(stderr.trim() || `eval-benchmark failed (exit=${code}): ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`);
      }
    });
  });
}

/** 读取 scripts/eval-baseline.json 汇总并可选受控重跑 eval:bench 实时评测 */
export async function readEvalBenchSnapshot(
  options: { cwd?: string; repoRoot?: string; runLive?: boolean; timeoutMs?: number; runLiveImpl?: EvalBenchLiveRunner } = {}
): Promise<EvalBenchSnapshotResult> {
  const repoRoot = options.repoRoot ?? resolveRepoRoot();
  const baselinePath = path.join(repoRoot, "scripts", "eval-baseline.json");
  let summary: EvalBenchSummary = { totalSuites: 0, passedSuites: 0, totalChecks: 0, passedChecks: 0, score: 0 };
  let generatedAt: string | null = null;
  let suites: EvalBenchSuiteMetrics[] = [];
  let baselineOk = true;
  let baselineError: string | undefined;

  try {
    const raw = JSON.parse(fs.readFileSync(baselinePath, "utf8")) as Record<string, any>;
    generatedAt = typeof raw.generatedAt === "string" ? raw.generatedAt : null;
    if (raw.summary && typeof raw.summary === "object") {
      summary = {
        totalSuites: Number(raw.summary.totalSuites ?? 0), passedSuites: Number(raw.summary.passedSuites ?? 0),
        totalChecks: Number(raw.summary.totalChecks ?? 0), passedChecks: Number(raw.summary.passedChecks ?? 0),
        score: Number(raw.summary.score ?? 0)
      };
    }
    if (raw.suites && typeof raw.suites === "object") {
      suites = Object.entries(raw.suites as Record<string, Record<string, any>>).map(([name, m]) => normalizeSuiteMetrics(name, m));
    }
  } catch (err) {
    baselineOk = false;
    baselineError = err instanceof Error ? err.message : String(err);
  }

  const liveReport = options.runLive
    ? await (options.runLiveImpl ?? runLiveEvalBenchmarkSubprocess)({ repoRoot, cwd: options.cwd, timeoutMs: options.timeoutMs ?? DEFAULT_BENCH_TIMEOUT_MS })
    : null;

  return {
    ok: baselineOk && (!liveReport || liveReport.ok),
    baselinePath, generatedAt, summary, suites,
    ...(liveReport !== null ? { liveReport } : {}),
    ...(baselineError ? { error: baselineError } : liveReport?.error ? { error: liveReport.error } : {})
  };
}
