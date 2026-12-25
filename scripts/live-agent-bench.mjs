#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { createManagedStreamDecoder, spawnManaged } from "#sandbox/spawn-managed";
import { killProcessTree } from "#sandbox/process-tree";
import { resolveEquaxisAgentDir } from "#protocol/equaxis-paths";
import { isRuntimeProfile } from "../src/runtime-profiles.mjs";
import {
  LIVE_BENCH_ALL_CATEGORIES,
  LIVE_BENCH_ALL_TASKS,
  LIVE_BENCH_BEHAVIOR_TASKS,
  LIVE_BENCH_CATEGORIES,
  LIVE_BENCH_TASKS,
  selectLiveBenchTasks
} from "./live-bench-tasks.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_EQUAXIS_ENTRY = path.join(__dirname, "equaxis.mjs");
export const DEFAULT_LIVE_BENCH_TIMEOUT_MS = 180_000;
export const DEFAULT_TOKEN_BLOAT_THRESHOLD = 1.35;
export const DEFAULT_KV_CACHE_DROP_THRESHOLD = 0.15;

const PI_JSON_EVENT_TYPES = new Set([
  "session",
  "agent_start",
  "turn_start",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "turn_end",
  "agent_end",
  "agent_settled",
  "error"
]);

const READ_ONLY_PROVIDER_CONFIG_FILES = Object.freeze([
  "auth.json",
  "models.json",
  "models-store.json",
  "magpie.json"
]);

function roundNum(value, digits = 4) {
  if (!Number.isFinite(value)) return 0;
  return Number(value.toFixed(digits));
}

function toFiniteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function createEmptyUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0
  };
}

function normalizeUsageObject(raw) {
  if (!raw || typeof raw !== "object") return createEmptyUsage();
  const inputTokens = toFiniteNumber(raw.inputTokens ?? raw.input ?? raw.prompt_tokens ?? 0);
  const outputTokens = toFiniteNumber(raw.outputTokens ?? raw.output ?? raw.completion_tokens ?? 0);
  const cacheReadTokens = toFiniteNumber(
    raw.cacheReadTokens ?? raw.cacheRead ?? raw.cache_read_input_tokens ?? 0
  );
  const cacheWriteTokens = toFiniteNumber(
    raw.cacheWriteTokens ?? raw.cacheWrite ?? raw.cacheCreationTokens ?? raw.cacheCreation ?? raw.cache_creation_input_tokens ?? 0
  );
  const explicitTotal = toFiniteNumber(raw.totalTokens ?? raw.total_tokens ?? 0);
  const totalTokens = explicitTotal > 0 ? explicitTotal : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const rawCost = typeof raw.cost === "object" && raw.cost !== null ? raw.cost.total : (raw.costUsd ?? raw.cost);
  const costUsd = roundNum(toFiniteNumber(rawCost), 6);
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens, costUsd };
}

function addUsage(target, delta) {
  target.inputTokens += delta.inputTokens;
  target.outputTokens += delta.outputTokens;
  target.cacheReadTokens += delta.cacheReadTokens;
  target.cacheWriteTokens += delta.cacheWriteTokens;
  target.totalTokens += delta.totalTokens;
  target.costUsd = roundNum(target.costUsd + delta.costUsd, 6);
}

/**
 * 与 Equaxis 观测中心（trace-analysis.ts）同源计算 KV Prefix Cache 命中率：
 * `cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)`。
 * 无输入 Token 样本时返回 `null`。
 */
export function computeKvCacheHitRate(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = toFiniteNumber(usage.inputTokens ?? usage.input ?? 0);
  const cacheRead = toFiniteNumber(usage.cacheReadTokens ?? usage.cacheRead ?? 0);
  const cacheWrite = toFiniteNumber(usage.cacheWriteTokens ?? usage.cacheWrite ?? usage.cacheCreationTokens ?? 0);
  const promptPool = input + cacheRead + cacheWrite;
  if (promptPool <= 0) return null;
  return roundNum(Math.min(1, Math.max(0, cacheRead / promptPool)), 4);
}

function extractAssistantText(message) {
  if (!message || typeof message !== "object") return "";
  if (typeof message.content === "string") return message.content.trim();
  if (!Array.isArray(message.content)) return "";
  const parts = [];
  for (const part of message.content) {
    if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      parts.push(part.text);
    }
  }
  return parts.join("\n").trim();
}

function summarizeToolArgs(args) {
  if (!args || typeof args !== "object") {
    const raw = String(args ?? "").trim();
    return { argsSummary: raw.slice(0, 240), argsKeys: [] };
  }
  const keys = Object.keys(args);
  const priorityKeys = ["path", "file_path", "filePath", "command", "query", "pattern", "name", "url", "ref", "cwd"];
  const picked = [];
  for (const k of priorityKeys) {
    if (args[k] === undefined || args[k] === null) continue;
    const val = typeof args[k] === "string" ? args[k].replace(/\s+/g, " ").trim() : JSON.stringify(args[k]);
    picked.push(`${k}=${val.slice(0, 140)}`);
  }
  if (picked.length === 0 && keys.length > 0) {
    for (const k of keys.slice(0, 4)) {
      const val = typeof args[k] === "string" ? args[k].replace(/\s+/g, " ").trim() : JSON.stringify(args[k]);
      picked.push(`${k}=${String(val ?? "").slice(0, 80)}`);
    }
  }
  return {
    argsSummary: picked.join("; ").slice(0, 240),
    argsKeys: keys
  };
}

function summarizeToolErrorResult(ev) {
  if (typeof ev?.error === "string" && ev.error.trim()) return ev.error.trim().slice(0, 200);
  const res = ev?.result;
  if (typeof res === "string" && res.trim()) return res.trim().slice(0, 200);
  if (res && typeof res === "object") {
    if (typeof res.error === "string" && res.error.trim()) return res.error.trim().slice(0, 200);
    if (Array.isArray(res.content)) {
      const txt = res.content
        .map((c) => (c && typeof c === "object" && typeof c.text === "string" ? c.text : ""))
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (txt) return txt.slice(0, 200);
    }
  }
  return "tool error";
}

/**
 * 解析 Pi/Equaxis `--mode json` 输出的 NDJSON 事件流，提取最终文本、Token 消耗、KV Cache 命中率、
 * 工具调用轨迹（名称、顺序、参数摘要与错误态）与终态错误信息。非 JSON 调试行安全跳过。
 *
 * @param {string} rawStdout
 */
export function parsePiJsonStream(rawStdout) {
  const usage = createEmptyUsage();
  let isPiStream = false;
  let sawMessageEndUsage = false;
  let lastAssistantText = "";
  let stopReason = null;
  let errorMessage = null;
  let toolCalls = 0;
  let toolErrors = 0;
  let turns = 0;
  const toolTrace = [];
  const toolCounts = {};
  const usedTools = [];
  const usedToolSet = new Set();
  const pendingById = new Map();

  const lines = String(rawStdout ?? "").split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed[0] !== "{") continue;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      // catch-ok: 非 JSON 调试输出行不影响 Pi NDJSON 事件流解析
      continue;
    }
    if (!ev || typeof ev !== "object" || typeof ev.type !== "string" || !PI_JSON_EVENT_TYPES.has(ev.type)) {
      continue;
    }
    isPiStream = true;

    if (ev.type === "turn_start") {
      turns += 1;
    } else if (ev.type === "tool_execution_start") {
      toolCalls += 1;
      const name = String(ev.toolName ?? ev.name ?? "unknown").trim() || "unknown";
      const callId = typeof ev.toolCallId === "string" && ev.toolCallId ? ev.toolCallId : `call-${toolCalls}`;
      const { argsSummary, argsKeys } = summarizeToolArgs(ev.args ?? ev.arguments);
      const record = {
        callId,
        name,
        argsSummary,
        argsKeys,
        turn: turns || 1,
        isError: false,
        errorSummary: null,
        durationMs: null
      };
      toolTrace.push(record);
      pendingById.set(callId, record);
      toolCounts[name] = (toolCounts[name] ?? 0) + 1;
      if (!usedToolSet.has(name)) {
        usedToolSet.add(name);
        usedTools.push(name);
      }
    } else if (ev.type === "tool_execution_end") {
      const isErr = Boolean(ev.isError || ev.error);
      if (isErr) toolErrors += 1;
      const callId = typeof ev.toolCallId === "string" ? ev.toolCallId : "";
      const record = (callId && pendingById.get(callId)) || null;
      if (record) {
        record.isError = isErr;
        if (isErr) record.errorSummary = summarizeToolErrorResult(ev);
        if (Number.isFinite(Number(ev.durationMs))) record.durationMs = roundNum(Number(ev.durationMs), 2);
      }
    } else if (ev.type === "error") {
      const msg = String(ev.message ?? ev.error ?? "runtime error").trim();
      if (msg) errorMessage = msg;
    } else if (ev.type === "message_end" && ev.message?.role === "assistant") {
      const msg = ev.message;
      const text = extractAssistantText(msg);
      if (text) lastAssistantText = text;
      if (typeof msg.stopReason === "string" && msg.stopReason.trim()) {
        stopReason = msg.stopReason.trim();
      }
      if (stopReason === "error" || stopReason === "aborted") {
        errorMessage = String(msg.errorMessage ?? ev.errorMessage ?? stopReason).trim();
      } else if (text) {
        errorMessage = null;
      }
      if (msg.usage && typeof msg.usage === "object") {
        sawMessageEndUsage = true;
        addUsage(usage, normalizeUsageObject(msg.usage));
      }
    } else if (ev.type === "agent_end" && Array.isArray(ev.messages)) {
      for (let i = ev.messages.length - 1; i >= 0; i -= 1) {
        const msg = ev.messages[i];
        if (msg?.role !== "assistant") continue;
        const text = extractAssistantText(msg);
        if (text && !lastAssistantText) lastAssistantText = text;
        if (typeof msg.stopReason === "string" && msg.stopReason.trim()) {
          stopReason = msg.stopReason.trim();
        }
        if (stopReason === "error" || stopReason === "aborted") {
          errorMessage = String(msg.errorMessage ?? stopReason).trim();
        }
        if (!sawMessageEndUsage && msg.usage && typeof msg.usage === "object") {
          addUsage(usage, normalizeUsageObject(msg.usage));
        }
        break;
      }
    }
  }

  return {
    isPiStream,
    transcript: isPiStream ? lastAssistantText : String(rawStdout ?? "").trim(),
    stopReason,
    errorMessage,
    turns,
    toolCalls,
    toolErrors,
    toolTrace,
    toolCounts,
    usedTools,
    usage,
    kvCacheHitRate: computeKvCacheHitRate(usage)
  };
}

/**
 * 从隔离工作区与主目录的 telemetry JSONL 中采集 `prefix_stability` 事件，
 * 独立统计本地系统提示词前缀稳定性（与服务端 `kvCacheHitRate` 严格分离）。
 */
export function collectPrefixStabilityTelemetry(workDir, isolatedHome) {
  const candidateFiles = new Set();
  const scanTelemetryDir = (dir) => {
    if (!dir || !fs.existsSync(dir)) return;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "runtime" || entry.name === "telemetry" || entry.name === "traces") {
            scanTelemetryDir(full);
          }
        } else if (entry.isFile() && /\.jsonl$/i.test(entry.name)) {
          candidateFiles.add(full);
        }
      }
    } catch {
      // catch-ok: 遥测目录可选，缺失或无权限时跳过
    }
  };

  if (workDir) {
    scanTelemetryDir(path.join(workDir, ".equaxis"));
    scanTelemetryDir(path.join(workDir, ".pi"));
  }
  if (isolatedHome) {
    scanTelemetryDir(path.join(isolatedHome, ".equaxis"));
  }

  const events = [];
  for (const file of candidateFiles) {
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed[0] !== "{") continue;
      try {
        const ev = JSON.parse(trimmed);
        if (ev?.event === "prefix_stability" || ev?.kind === "prefix") {
          events.push(ev);
        }
      } catch {
        // catch-ok: 跳过截断或非 JSON 行
      }
    }
  }

  if (events.length === 0) return null;

  const ratios = [];
  const systemPromptShas = [];
  const promptShas = [];
  let crossSessionStableCount = 0;
  let crossSessionTotal = 0;

  for (const ev of events) {
    const data = ev.data && typeof ev.data === "object" ? ev.data : ev;
    if (typeof data.systemPromptSha === "string" && data.systemPromptSha) {
      systemPromptShas.push(data.systemPromptSha);
    }
    if (typeof data.promptSha === "string" && data.promptSha) {
      promptShas.push(data.promptSha);
    }
    const candidateRatio =
      typeof data.systemPromptStableRatio === "number"
        ? data.systemPromptStableRatio
        : typeof data.crossSessionRatio === "number"
          ? data.crossSessionRatio
          : !data.isBaseline && typeof data.stableRatio === "number"
            ? data.stableRatio
            : null;
    if (candidateRatio !== null && Number.isFinite(candidateRatio)) {
      ratios.push(candidateRatio);
      crossSessionTotal += 1;
      if (candidateRatio >= 0.9999) crossSessionStableCount += 1;
    }
  }

  const uniqueSystemPromptShas = new Set(systemPromptShas).size;
  const avgStableRatio =
    ratios.length > 0 ? roundNum(ratios.reduce((sum, r) => sum + r, 0) / ratios.length, 4) : null;
  const minStableRatio = ratios.length > 0 ? roundNum(Math.min(...ratios), 4) : null;
  const byteStableAcrossTurns =
    systemPromptShas.length >= 2
      ? uniqueSystemPromptShas === 1 && (ratios.length === 0 || minStableRatio === 1)
      : null;

  return {
    samples: events.length,
    warmSamples: ratios.length,
    avgStableRatio,
    minStableRatio,
    uniqueSystemPromptShas,
    systemPromptShas,
    promptShas,
    crossSessionStableCount,
    crossSessionTotal,
    byteStableAcrossTurns
  };
}

const READ_ONLY_HOST_BINARIES = Object.freeze(["fd", "fd.exe", "rg", "rg.exe", "busybox.exe", "busybox64u.exe"]);

function copyReadOnlyProviderConfig(sourceEnv, isolatedAgentDir) {
  const hostAgentDir = resolveEquaxisAgentDir(undefined, sourceEnv);
  if (!hostAgentDir || !fs.existsSync(hostAgentDir)) return;
  fs.mkdirSync(isolatedAgentDir, { recursive: true });
  for (const fileName of READ_ONLY_PROVIDER_CONFIG_FILES) {
    const src = path.join(hostAgentDir, fileName);
    const dst = path.join(isolatedAgentDir, fileName);
    try {
      if (fs.existsSync(src) && fs.statSync(src).isFile()) {
        fs.copyFileSync(src, dst);
      }
    } catch {
      // catch-ok: 可选只读凭据复制失败时不中断隔离环境启动，交由目标进程正常报错
    }
  }
  // 将宿主已缓存的只读搜索二进制（fd/rg）硬链接到隔离 agent/bin，避免隔离沙箱重复触发 find/grep 缺二进制报错或外网下载超时
  const hostBinDir = path.join(hostAgentDir, "bin");
  if (fs.existsSync(hostBinDir)) {
    const isolatedBinDir = path.join(isolatedAgentDir, "bin");
    fs.mkdirSync(isolatedBinDir, { recursive: true });
    for (const binName of READ_ONLY_HOST_BINARIES) {
      const src = path.join(hostBinDir, binName);
      const dst = path.join(isolatedBinDir, binName);
      try {
        if (!fs.existsSync(src) || !fs.statSync(src).isFile()) continue;
        try {
          fs.linkSync(src, dst);
        } catch {
          // catch-ok: 跨卷硬链接不可用时安全回退只读复制
          fs.copyFileSync(src, dst);
        }
      } catch {
        // catch-ok: 可选搜索工具二进制同步失败时不阻断基准运行
      }
    }
  }
}

function applySkillsFixture(isolatedHome, skillsFixture) {
  if (!skillsFixture || typeof skillsFixture !== "object") return;
  for (const [relPath, content] of Object.entries(skillsFixture)) {
    const absPath = path.join(isolatedHome, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, String(content ?? ""), "utf8");
  }
}

async function runLiveEquaxisProcess({
  equaxisEntry,
  profile,
  provider,
  model,
  thinking,
  prompt,
  workDir,
  isolatedHome,
  timeoutMs,
  baseEnv,
  inheritProviderConfig
}) {
  const isolatedAgentDir = path.join(isolatedHome, ".equaxis", "agent");
  const isolatedAppData = path.join(isolatedHome, "AppData", "Roaming");
  const isolatedLocalAppData = path.join(isolatedHome, "AppData", "Local");
  fs.mkdirSync(isolatedAgentDir, { recursive: true });
  fs.mkdirSync(isolatedAppData, { recursive: true });
  fs.mkdirSync(isolatedLocalAppData, { recursive: true });
  if (inheritProviderConfig) {
    copyReadOnlyProviderConfig(baseEnv, isolatedAgentDir);
  }

  const childArgs = [
    equaxisEntry,
    "--profile",
    profile,
    "--mode",
    "json",
    "--no-session"
  ];
  if (provider) childArgs.push("--provider", String(provider));
  if (model) childArgs.push("--model", String(model));
  if (thinking) childArgs.push("--thinking", String(thinking));
  childArgs.push("--prompt", String(prompt));

  const parsedHome = path.parse(path.resolve(isolatedHome));
  const winDrive = /^[A-Za-z]:/.test(parsedHome.root) ? parsedHome.root.slice(0, 2) : undefined;
  const winHomePath = winDrive ? path.resolve(isolatedHome).slice(2) : undefined;

  const childEnv = {
    ...baseEnv,
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    ...(winDrive ? { HOMEDRIVE: winDrive, HOMEPATH: winHomePath } : {}),
    APPDATA: isolatedAppData,
    LOCALAPPDATA: isolatedLocalAppData,
    EQUAXIS_HOME: isolatedHome,
    EQUAXIS_E2E_HOME: isolatedHome,
    EQUAXIS_AGENT_DIR: isolatedAgentDir,
    PI_CODING_AGENT_DIR: isolatedAgentDir,
    EQUAXIS_DISABLE_TELEMETRY_EXPORT: "1",
    EQUAXIS_NONINTERACTIVE: "1"
  };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith("NODE_TEST_")) delete childEnv[key];
  }

  const stdoutDecoder = createManagedStreamDecoder();
  const stderrDecoder = createManagedStreamDecoder();
  let stdout = "";
  let stderr = "";
  let timedOut = false;

  return await new Promise((resolve) => {
    let settled = false;
    const child = spawnManaged(process.execPath, childArgs, {
      cwd: workDir,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      trackProcessTree: true,
      processLabel: `live-bench-${profile}`
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      resolve({ ...result, stdout, stderr, timedOut });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      const pid = child?.pid;
      if (pid) {
        void killProcessTree(pid).catch(() => {
          // catch-ok: 超时清理进程树时子进程可能已退出
        });
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // catch-ok: 子进程可能已提前结束
      }
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk) => {
      stdout += stdoutDecoder.write(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += stderrDecoder.write(chunk);
    });
    child.once("error", (err) => {
      finish({
        exitCode: 1,
        spawnError: err instanceof Error ? err.message : String(err)
      });
    });
    child.once("close", (code, signal) => {
      finish({
        exitCode: code ?? (signal ? 1 : 0),
        signal: signal ?? null,
        spawnError: null
      });
    });
  });
}

function inferTaskSuite(item) {
  if (typeof item?.suite === "string" && item.suite.trim()) return item.suite.trim();
  return item?.category === "behavior_prompt" ? "behavior10" : "core30";
}

function summarizePrefixStability(results) {
  let totalSamples = 0;
  let warmSamples = 0;
  const avgRatios = [];
  const minRatios = [];
  let stableTasks = 0;
  let multiTurnTasks = 0;
  for (const item of results) {
    const ps = item?.prefixStability;
    if (!ps || typeof ps !== "object") continue;
    totalSamples += toFiniteNumber(ps.samples);
    warmSamples += toFiniteNumber(ps.warmSamples);
    if (typeof ps.avgStableRatio === "number" && Number.isFinite(ps.avgStableRatio)) {
      avgRatios.push(ps.avgStableRatio);
    }
    if (typeof ps.minStableRatio === "number" && Number.isFinite(ps.minStableRatio)) {
      minRatios.push(ps.minStableRatio);
    }
    if (ps.byteStableAcrossTurns !== null && ps.byteStableAcrossTurns !== undefined) {
      multiTurnTasks += 1;
      if (ps.byteStableAcrossTurns === true) stableTasks += 1;
    }
  }
  if (totalSamples === 0) return null;
  return {
    samples: totalSamples,
    warmSamples,
    avgStableRatio: avgRatios.length > 0 ? roundNum(avgRatios.reduce((s, v) => s + v, 0) / avgRatios.length, 4) : null,
    minStableRatio: minRatios.length > 0 ? roundNum(Math.min(...minRatios), 4) : null,
    multiTurnTasks,
    byteStableMultiTurnTasks: stableTasks
  };
}

function summarizeTaskResults(results) {
  const totalTasks = results.length;
  const passedTasks = results.filter((r) => r.passed).length;
  const failedTasks = totalTasks - passedTasks;
  const totalScore = results.reduce((sum, r) => sum + (Number.isFinite(r.score) ? r.score : 0), 0);
  const totalDurationMs = roundNum(results.reduce((sum, r) => sum + toFiniteNumber(r.durationMs), 0), 2);

  const usage = createEmptyUsage();
  let totalToolCalls = 0;
  let totalToolErrors = 0;
  let unsolvedPassedCount = 0;
  let solvedPassedCount = 0;

  const byCategory = {};
  for (const cat of LIVE_BENCH_ALL_CATEGORIES) {
    byCategory[cat] = {
      totalTasks: 0,
      passedTasks: 0,
      passRate: 0,
      avgScore: 0,
      totalDurationMs: 0,
      totalTokens: 0
    };
  }

  const suiteBuckets = new Map();

  for (const item of results) {
    const normUsage = normalizeUsageObject(item.usage);
    addUsage(usage, normUsage);
    totalToolCalls += toFiniteNumber(item.toolCalls);
    totalToolErrors += toFiniteNumber(item.toolErrors);
    if (item.unsolvedCheck?.passed === true) unsolvedPassedCount += 1;
    if (item.solvedCheck?.passed === true) solvedPassedCount += 1;

    const cat = item.category ?? "unknown";
    if (!byCategory[cat]) {
      byCategory[cat] = {
        totalTasks: 0,
        passedTasks: 0,
        passRate: 0,
        avgScore: 0,
        totalDurationMs: 0,
        totalTokens: 0
      };
    }
    const bucket = byCategory[cat];
    bucket.totalTasks += 1;
    if (item.passed) bucket.passedTasks += 1;
    bucket.avgScore += Number.isFinite(item.score) ? item.score : 0;
    bucket.totalDurationMs = roundNum(bucket.totalDurationMs + toFiniteNumber(item.durationMs), 2);
    bucket.totalTokens += normUsage.totalTokens;

    const suite = inferTaskSuite(item);
    if (!suiteBuckets.has(suite)) suiteBuckets.set(suite, []);
    suiteBuckets.get(suite).push(item);
  }

  for (const [cat, bucket] of Object.entries(byCategory)) {
    if (bucket.totalTasks === 0) {
      delete byCategory[cat];
      continue;
    }
    bucket.passRate = roundNum(bucket.passedTasks / bucket.totalTasks, 4);
    bucket.avgScore = roundNum(bucket.avgScore / bucket.totalTasks, 4);
  }

  const bySuite = {};
  for (const [suiteName, suiteItems] of suiteBuckets.entries()) {
    const sUsage = createEmptyUsage();
    let sToolCalls = 0;
    let sToolErrors = 0;
    let sPassed = 0;
    let sScore = 0;
    let sDuration = 0;
    for (const item of suiteItems) {
      addUsage(sUsage, normalizeUsageObject(item.usage));
      sToolCalls += toFiniteNumber(item.toolCalls);
      sToolErrors += toFiniteNumber(item.toolErrors);
      if (item.passed) sPassed += 1;
      sScore += Number.isFinite(item.score) ? item.score : 0;
      sDuration = roundNum(sDuration + toFiniteNumber(item.durationMs), 2);
    }
    bySuite[suiteName] = {
      totalTasks: suiteItems.length,
      passedTasks: sPassed,
      passRate: suiteItems.length > 0 ? roundNum(sPassed / suiteItems.length, 4) : 0,
      avgScore: suiteItems.length > 0 ? roundNum(sScore / suiteItems.length, 4) : 0,
      totalDurationMs: sDuration,
      toolCalls: sToolCalls,
      toolErrors: sToolErrors,
      usage: sUsage,
      totalTokens: sUsage.totalTokens,
      kvCacheHitRate: computeKvCacheHitRate(sUsage),
      prefixStability: summarizePrefixStability(suiteItems)
    };
  }

  return {
    totalTasks,
    passedTasks,
    failedTasks,
    passRate: totalTasks > 0 ? roundNum(passedTasks / totalTasks, 4) : 0,
    avgScore: totalTasks > 0 ? roundNum(totalScore / totalTasks, 4) : 0,
    unsolvedPassedCount,
    unsolvedFailedCount: totalTasks - unsolvedPassedCount,
    solvedPassedCount,
    totalDurationMs,
    avgDurationMs: totalTasks > 0 ? roundNum(totalDurationMs / totalTasks, 2) : 0,
    toolCalls: totalToolCalls,
    toolErrors: totalToolErrors,
    usage,
    kvCacheHitRate: computeKvCacheHitRate(usage),
    prefixStability: summarizePrefixStability(results),
    byCategory,
    bySuite
  };
}

function normalizeVerifyOutput(raw) {
  const passed = Boolean(raw?.passed);
  const rawScore = Number(raw?.score);
  const score = Number.isFinite(rawScore) ? roundNum(Math.min(1, Math.max(0, rawScore)), 4) : (passed ? 1 : 0);
  const details = typeof raw?.details === "string" && raw.details.trim()
    ? raw.details
    : (passed ? "PASS" : "FAIL");
  return {
    passed,
    score,
    details,
    ...(Array.isArray(raw?.checks) ? { checks: raw.checks } : {})
  };
}

/**
 * 执行端到端真实 Agent 基准评测（支持零 API Key `dry-run` 双边夹具校验与 `live` 真实 CLI 评测）。
 *
 * @param {{
 *   tasks?: readonly any[];
 *   suite?: "core30" | "behavior10" | "all40";
 *   profile?: "raw" | "minimal" | "full";
 *   label?: string;
 *   mode?: "dry-run" | "live";
 *   provider?: string;
 *   model?: string;
 *   thinking?: string;
 *   skillsFixture?: Record<string, string>;
 *   limit?: number;
 *   categories?: string[] | string;
 *   ids?: string[] | string;
 *   cwd?: string;
 *   timeoutMs?: number;
 *   equaxisEntry?: string;
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
 *   keepWorkDirs?: boolean;
 *   inheritProviderConfig?: boolean;
 *   onTaskResult?: (result: any) => void;
 * }} [options]
 */
export async function runLiveAgentBench({
  tasks,
  suite = "core30",
  profile = "full",
  label,
  mode = "dry-run",
  provider,
  model,
  thinking,
  skillsFixture,
  limit,
  categories,
  ids,
  cwd,
  timeoutMs = DEFAULT_LIVE_BENCH_TIMEOUT_MS,
  equaxisEntry = DEFAULT_EQUAXIS_ENTRY,
  env = process.env,
  keepWorkDirs = false,
  inheritProviderConfig = false,
  onTaskResult
} = {}) {
  if (mode !== "dry-run" && mode !== "live") {
    throw new Error(`Invalid mode "${String(mode)}" (expected "dry-run" | "live")`);
  }
  if (!isRuntimeProfile(profile)) {
    throw new Error(`Invalid profile "${String(profile)}" (expected "raw" | "minimal" | "full")`);
  }
  const resolvedTimeoutMs = Number(timeoutMs);
  if (!Number.isFinite(resolvedTimeoutMs) || resolvedTimeoutMs <= 0) {
    throw new Error(`Invalid timeoutMs "${String(timeoutMs)}" (expected positive number)`);
  }

  const selectedTasks = selectLiveBenchTasks({ tasks, suite, categories, ids, limit });
  if (selectedTasks.length === 0) {
    throw new Error("No live-bench tasks matched the requested filters");
  }

  const baseRoot = cwd ? path.resolve(String(cwd)) : os.tmpdir();
  fs.mkdirSync(baseRoot, { recursive: true });
  const runRoot = fs.mkdtempSync(path.join(baseRoot, `equaxis-live-bench-${mode}-${profile}-`));
  const benchStart = performance.now();
  const taskResults = [];

  try {
    for (const task of selectedTasks) {
      const taskStart = performance.now();
      const safeId = String(task.id).replace(/[^A-Za-z0-9._-]/g, "_");
      const taskWorkDir = path.join(runRoot, "work", safeId);
      const isolatedHome = path.join(runRoot, "home", safeId);
      fs.mkdirSync(taskWorkDir, { recursive: true });
      fs.mkdirSync(isolatedHome, { recursive: true });
      const taskSuite = inferTaskSuite(task);

      let entry;
      try {
        applySkillsFixture(isolatedHome, skillsFixture);
        await task.setupHome?.(isolatedHome);
        await task.setup(taskWorkDir);

        if (mode === "dry-run") {
          const emptyCtx = { toolTrace: [], toolCounts: {}, usedTools: [], toolCalls: 0, toolErrors: 0, turns: 0, prefixStability: null };
          const unsolvedRaw = await task.verify(taskWorkDir, "", emptyCtx);
          const unsolvedCheck = normalizeVerifyOutput(unsolvedRaw);
          const solveRet = await task.referenceSolve(taskWorkDir, isolatedHome);
          const solveTranscript =
            typeof solveRet === "string"
              ? solveRet
              : (typeof solveRet?.transcript === "string" ? solveRet.transcript : "");
          const solveRunContext =
            solveRet && typeof solveRet === "object" && solveRet.runContext
              ? solveRet.runContext
              : emptyCtx;
          const solvedRaw = await task.verify(taskWorkDir, solveTranscript, solveRunContext);
          const solvedCheck = normalizeVerifyOutput(solvedRaw);
          const dualSideOk = !unsolvedCheck.passed && solvedCheck.passed;

          entry = {
            id: task.id,
            suite: taskSuite,
            category: task.category,
            title: task.title,
            passed: dualSideOk,
            score: dualSideOk ? solvedCheck.score : 0,
            durationMs: roundNum(performance.now() - taskStart, 2),
            unsolvedCheck: {
              ...unsolvedCheck,
              rejectedAsExpected: !unsolvedCheck.passed
            },
            solvedCheck,
            usage: createEmptyUsage(),
            kvCacheHitRate: null,
            prefixStability: solveRunContext?.prefixStability ?? null,
            toolCalls: 0,
            toolErrors: 0,
            toolTrace: [],
            usedTools: [],
            error: !dualSideOk
              ? (unsolvedCheck.passed
                  ? `False-green fixture: unsolved workspace unexpectedly passed (${unsolvedCheck.details})`
                  : `Reference solution failed verification (${solvedCheck.details})`)
              : null
          };
        } else {
          const promptList =
            Array.isArray(task.prompts) && task.prompts.length > 0
              ? task.prompts
              : [task.prompt];
          const combinedUsage = createEmptyUsage();
          const combinedToolTrace = [];
          const combinedToolCounts = {};
          const combinedUsedTools = [];
          const combinedUsedSet = new Set();
          const transcripts = [];
          let combinedTurns = 0;
          let combinedToolCalls = 0;
          let combinedToolErrors = 0;
          let lastStopReason = null;
          let lastExitCode = 0;
          let anyTimedOut = false;
          let firstSpawnError = null;
          let lastRuntimeError = null;

          for (let stepIdx = 0; stepIdx < promptList.length; stepIdx += 1) {
            const stepPrompt = promptList[stepIdx];
            const execRes = await runLiveEquaxisProcess({
              equaxisEntry: path.resolve(String(equaxisEntry)),
              profile,
              provider,
              model,
              thinking,
              prompt: stepPrompt,
              workDir: taskWorkDir,
              isolatedHome,
              timeoutMs: resolvedTimeoutMs,
              baseEnv: env,
              inheritProviderConfig
            });
            const parsed = parsePiJsonStream(execRes.stdout);
            addUsage(combinedUsage, parsed.usage);
            combinedTurns += parsed.turns;
            combinedToolCalls += parsed.toolCalls;
            combinedToolErrors += parsed.toolErrors;
            for (const rec of parsed.toolTrace) {
              combinedToolTrace.push(promptList.length > 1 ? { ...rec, promptStep: stepIdx + 1 } : rec);
            }
            for (const [tName, count] of Object.entries(parsed.toolCounts)) {
              combinedToolCounts[tName] = (combinedToolCounts[tName] ?? 0) + count;
            }
            for (const tName of parsed.usedTools) {
              if (!combinedUsedSet.has(tName)) {
                combinedUsedSet.add(tName);
                combinedUsedTools.push(tName);
              }
            }
            if (parsed.transcript) transcripts.push(parsed.transcript);
            if (parsed.stopReason) lastStopReason = parsed.stopReason;
            lastExitCode = execRes.exitCode;
            if (execRes.timedOut) anyTimedOut = true;
            if (execRes.spawnError && !firstSpawnError) firstSpawnError = execRes.spawnError;

            const stepError = execRes.timedOut
              ? `Task timed out after ${resolvedTimeoutMs}ms`
              : execRes.spawnError
                ? `Spawn failed: ${execRes.spawnError}`
                : parsed.errorMessage
                  ? parsed.errorMessage
                  : execRes.exitCode !== 0
                    ? `Process exited with code ${execRes.exitCode}${execRes.stderr.trim() ? `: ${execRes.stderr.trim().slice(0, 240)}` : ""}`
                    : null;
            if (stepError) {
              lastRuntimeError = stepError;
              if (execRes.timedOut || execRes.spawnError) break;
            }
          }

          const finalTranscript = transcripts.join("\n\n");
          const prefixStability = collectPrefixStabilityTelemetry(taskWorkDir, isolatedHome);
          const runContext = {
            toolTrace: combinedToolTrace,
            toolCounts: combinedToolCounts,
            usedTools: combinedUsedTools,
            toolCalls: combinedToolCalls,
            toolErrors: combinedToolErrors,
            turns: combinedTurns,
            prefixStability
          };
          const verified = normalizeVerifyOutput(await task.verify(taskWorkDir, finalTranscript, runContext));

          entry = {
            id: task.id,
            suite: taskSuite,
            category: task.category,
            title: task.title,
            passed: verified.passed && !anyTimedOut && !firstSpawnError,
            score: anyTimedOut || firstSpawnError ? 0 : verified.score,
            durationMs: roundNum(performance.now() - taskStart, 2),
            exitCode: lastExitCode,
            timedOut: anyTimedOut,
            stopReason: lastStopReason,
            verify: verified,
            usage: combinedUsage,
            kvCacheHitRate: computeKvCacheHitRate(combinedUsage),
            prefixStability,
            turns: combinedTurns,
            toolCalls: combinedToolCalls,
            toolErrors: combinedToolErrors,
            usedTools: combinedUsedTools,
            toolTrace: combinedToolTrace,
            error: lastRuntimeError
          };
        }
      } catch (err) {
        entry = {
          id: task.id,
          suite: taskSuite,
          category: task.category,
          title: task.title,
          passed: false,
          score: 0,
          durationMs: roundNum(performance.now() - taskStart, 2),
          usage: createEmptyUsage(),
          kvCacheHitRate: null,
          prefixStability: null,
          toolCalls: 0,
          toolErrors: 0,
          usedTools: [],
          toolTrace: [],
          error: err instanceof Error ? err.message : String(err)
        };
      }

      taskResults.push(entry);
      onTaskResult?.(entry);
    }

    const summary = summarizeTaskResults(taskResults);
    const ok =
      mode === "dry-run"
        ? summary.unsolvedPassedCount === 0 && summary.solvedPassedCount === summary.totalTasks && summary.totalTasks > 0
        : summary.passedTasks === summary.totalTasks && summary.totalTasks > 0;

    return {
      benchmarkKind: "live-agent-e2e",
      mode,
      suite,
      profile,
      label: label ? String(label) : profile,
      equaxisEntry: path.resolve(String(equaxisEntry)),
      provider: provider ?? null,
      model: model ?? null,
      thinking: thinking ?? null,
      ok,
      generatedAt: new Date().toISOString(),
      durationMs: roundNum(performance.now() - benchStart, 2),
      summary,
      tasks: taskResults
    };
  } finally {
    if (!keepWorkDirs) {
      fs.rmSync(runRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
}

function normalizeRunMetrics(run) {
  if (!run || typeof run !== "object") {
    throw new Error("compareLiveBenchRuns requires valid baselineRun and candidateRun objects");
  }
  const tasks = Array.isArray(run.tasks) ? run.tasks : [];
  const derived = summarizeTaskResults(tasks);
  const summary = run.summary && typeof run.summary === "object" ? run.summary : derived;
  const usage = normalizeUsageObject(summary.usage ?? derived.usage);
  const totalTasks = Number.isFinite(Number(summary.totalTasks)) ? Number(summary.totalTasks) : derived.totalTasks;
  const passedTasks = Number.isFinite(Number(summary.passedTasks)) ? Number(summary.passedTasks) : derived.passedTasks;
  const passRate = Number.isFinite(Number(summary.passRate))
    ? roundNum(Number(summary.passRate), 4)
    : (totalTasks > 0 ? roundNum(passedTasks / totalTasks, 4) : 0);
  const avgScore = Number.isFinite(Number(summary.avgScore)) ? roundNum(Number(summary.avgScore), 4) : derived.avgScore;
  const totalDurationMs = Number.isFinite(Number(summary.totalDurationMs))
    ? roundNum(Number(summary.totalDurationMs), 2)
    : (Number.isFinite(Number(run.durationMs)) ? roundNum(Number(run.durationMs), 2) : derived.totalDurationMs);
  const kvCacheHitRate =
    summary.kvCacheHitRate !== undefined && summary.kvCacheHitRate !== null && Number.isFinite(Number(summary.kvCacheHitRate))
      ? roundNum(Number(summary.kvCacheHitRate), 4)
      : computeKvCacheHitRate(usage);

  return {
    profile: String(run.profile ?? "unknown"),
    label: String(run.label ?? run.profile ?? "unknown"),
    mode: String(run.mode ?? "live"),
    totalTasks,
    passedTasks,
    passRate,
    avgScore,
    totalDurationMs,
    avgDurationMs: totalTasks > 0 ? roundNum(totalDurationMs / totalTasks, 2) : 0,
    toolCalls: Number.isFinite(Number(summary.toolCalls)) ? Number(summary.toolCalls) : derived.toolCalls,
    toolErrors: Number.isFinite(Number(summary.toolErrors)) ? Number(summary.toolErrors) : derived.toolErrors,
    usage,
    totalTokens: usage.totalTokens,
    costUsd: usage.costUsd,
    kvCacheHitRate,
    prefixStability: summary.prefixStability ?? derived.prefixStability,
    byCategory: summary.byCategory ?? derived.byCategory,
    bySuite: summary.bySuite ?? derived.bySuite,
    tasks
  };
}

/**
 * 对两组端到端基准运行（例如 `raw` 基线 vs `full` 候选）进行定量 A/B 对照，
 * 输出通过率 Delta、Token 倍率、耗时 Delta、KV Cache 变化与负优化告警（negativeOptimizationWarnings）。
 *
 * @param {any} baselineRun
 * @param {any} candidateRun
 * @param {{ maxTokenOverheadRatio?: number; maxKvCacheDrop?: number }} [options]
 */
export function compareLiveBenchRuns(
  baselineRun,
  candidateRun,
  {
    maxTokenOverheadRatio = DEFAULT_TOKEN_BLOAT_THRESHOLD,
    maxKvCacheDrop = DEFAULT_KV_CACHE_DROP_THRESHOLD
  } = {}
) {
  const base = normalizeRunMetrics(baselineRun);
  const cand = normalizeRunMetrics(candidateRun);

  const baseById = new Map(base.tasks.map((t) => [t.id, t]));
  const candById = new Map(cand.tasks.map((t) => [t.id, t]));
  const allIds = [...new Set([...baseById.keys(), ...candById.keys()])];

  const improved = [];
  const regressed = [];
  const unchangedPass = [];
  const unchangedFail = [];
  const onlyInBaseline = [];
  const onlyInCandidate = [];
  const perTask = [];

  for (const id of allIds) {
    const b = baseById.get(id);
    const c = candById.get(id);
    if (!c) { onlyInBaseline.push(id); continue; }
    if (!b) { onlyInCandidate.push(id); continue; }
    if (!b.passed && c.passed) improved.push(id);
    else if (b.passed && !c.passed) regressed.push(id);
    else if (b.passed && c.passed) unchangedPass.push(id);
    else unchangedFail.push(id);

    const bTok = normalizeUsageObject(b.usage).totalTokens;
    const cTok = normalizeUsageObject(c.usage).totalTokens;
    perTask.push({
      id,
      suite: inferTaskSuite(c) ?? inferTaskSuite(b),
      category: c.category ?? b.category ?? "unknown",
      baselinePassed: Boolean(b.passed),
      candidatePassed: Boolean(c.passed),
      durationDeltaMs: roundNum(toFiniteNumber(c.durationMs) - toFiniteNumber(b.durationMs), 2),
      toolCallsDelta: toFiniteNumber(c.toolCalls) - toFiniteNumber(b.toolCalls),
      tokenDelta: cTok - bTok,
      tokenRatio: bTok > 0 ? roundNum(cTok / bTok, 4) : (cTok > 0 ? null : 1)
    });
  }

  const passedTasksDelta = cand.passedTasks - base.passedTasks;
  const passRateDelta = roundNum(cand.passRate - base.passRate, 4);
  const avgScoreDelta = roundNum(cand.avgScore - base.avgScore, 4);
  const durationDeltaMs = roundNum(cand.totalDurationMs - base.totalDurationMs, 2);
  const durationRatio = base.totalDurationMs > 0 ? roundNum(cand.totalDurationMs / base.totalDurationMs, 4) : null;
  const tokenDelta = cand.totalTokens - base.totalTokens;
  const tokenRatio =
    base.totalTokens > 0
      ? roundNum(cand.totalTokens / base.totalTokens, 4)
      : (cand.totalTokens > 0 ? null : 1);
  const tokenOverheadPct =
    base.totalTokens > 0 ? roundNum(((cand.totalTokens - base.totalTokens) / base.totalTokens) * 100, 2) : null;
  const costDeltaUsd = roundNum(cand.costUsd - base.costUsd, 6);
  const costRatio = base.costUsd > 0 ? roundNum(cand.costUsd / base.costUsd, 4) : null;
  const kvCacheHitRateDelta =
    base.kvCacheHitRate !== null && cand.kvCacheHitRate !== null
      ? roundNum(cand.kvCacheHitRate - base.kvCacheHitRate, 4)
      : null;

  const byCategory = {};
  const cats = new Set([...Object.keys(base.byCategory ?? {}), ...Object.keys(cand.byCategory ?? {})]);
  for (const cat of cats) {
    const bc = base.byCategory?.[cat] ?? { totalTasks: 0, passedTasks: 0, passRate: 0, totalTokens: 0 };
    const cc = cand.byCategory?.[cat] ?? { totalTasks: 0, passedTasks: 0, passRate: 0, totalTokens: 0 };
    byCategory[cat] = {
      baselinePassRate: bc.passRate,
      candidatePassRate: cc.passRate,
      passRateDelta: roundNum(cc.passRate - bc.passRate, 4),
      tokenDelta: cc.totalTokens - bc.totalTokens,
      tokenRatio: bc.totalTokens > 0 ? roundNum(cc.totalTokens / bc.totalTokens, 4) : null
    };
  }

  const bySuite = {};
  const suites = new Set([...Object.keys(base.bySuite ?? {}), ...Object.keys(cand.bySuite ?? {})]);
  for (const sName of suites) {
    const bs = base.bySuite?.[sName] ?? { totalTasks: 0, passedTasks: 0, passRate: 0, avgScore: 0, totalDurationMs: 0, totalTokens: 0, toolCalls: 0, kvCacheHitRate: null, prefixStability: null };
    const cs = cand.bySuite?.[sName] ?? { totalTasks: 0, passedTasks: 0, passRate: 0, avgScore: 0, totalDurationMs: 0, totalTokens: 0, toolCalls: 0, kvCacheHitRate: null, prefixStability: null };
    bySuite[sName] = {
      totalTasks: cs.totalTasks || bs.totalTasks,
      baselinePassed: bs.passedTasks,
      candidatePassed: cs.passedTasks,
      baselinePassRate: bs.passRate,
      candidatePassRate: cs.passRate,
      passRateDelta: roundNum(cs.passRate - bs.passRate, 4),
      avgScoreDelta: roundNum((cs.avgScore ?? 0) - (bs.avgScore ?? 0), 4),
      durationDeltaMs: roundNum((cs.totalDurationMs ?? 0) - (bs.totalDurationMs ?? 0), 2),
      tokenDelta: (cs.totalTokens ?? 0) - (bs.totalTokens ?? 0),
      tokenRatio: bs.totalTokens > 0 ? roundNum((cs.totalTokens ?? 0) / bs.totalTokens, 4) : null,
      baselineKvCacheHitRate: bs.kvCacheHitRate ?? null,
      candidateKvCacheHitRate: cs.kvCacheHitRate ?? null,
      baselinePrefixStability: bs.prefixStability ?? null,
      candidatePrefixStability: cs.prefixStability ?? null
    };
  }

  const negativeOptimizationWarnings = [];
  if (passRateDelta < 0) {
    negativeOptimizationWarnings.push({
      code: "PASS_RATE_REGRESSION",
      severity: "high",
      metric: "passRate",
      baseline: base.passRate,
      candidate: cand.passRate,
      delta: passRateDelta,
      message:
        `Negative optimization: candidate "${cand.label}" pass rate dropped vs "${base.label}" ` +
        `(${(base.passRate * 100).toFixed(1)}% -> ${(cand.passRate * 100).toFixed(1)}%, ${(passRateDelta * 100).toFixed(1)}pp).`
    });
  }

  if (tokenRatio !== null && tokenRatio > maxTokenOverheadRatio && passRateDelta <= 0) {
    const thresholdPct = Math.round((maxTokenOverheadRatio - 1) * 100);
    negativeOptimizationWarnings.push({
      code: "TOKEN_BLOAT_WITHOUT_GAIN",
      severity: "high",
      metric: "totalTokens",
      baseline: base.totalTokens,
      candidate: cand.totalTokens,
      ratio: tokenRatio,
      threshold: maxTokenOverheadRatio,
      message:
        `Negative optimization: candidate "${cand.label}" increased total tokens by +${tokenOverheadPct}% ` +
        `(${tokenRatio}x > ${thresholdPct}% threshold) with no pass-rate gain (${(passRateDelta * 100).toFixed(1)}pp).`
    });
  }

  if (regressed.length > 0) {
    negativeOptimizationWarnings.push({
      code: "TASK_REGRESSIONS",
      severity: "medium",
      metric: "regressedTasks",
      baseline: base.passedTasks,
      candidate: cand.passedTasks,
      regressedTasks: regressed,
      message:
        `Candidate "${cand.label}" regressed ${regressed.length} task(s) that passed under "${base.label}": ${regressed.join(", ")}.`
    });
  }

  if (kvCacheHitRateDelta !== null && kvCacheHitRateDelta < -maxKvCacheDrop && passRateDelta <= 0) {
    negativeOptimizationWarnings.push({
      code: "KV_CACHE_DEGRADATION",
      severity: "medium",
      metric: "kvCacheHitRate",
      baseline: base.kvCacheHitRate,
      candidate: cand.kvCacheHitRate,
      delta: kvCacheHitRateDelta,
      message:
        `Candidate "${cand.label}" degraded KV Cache hit rate by ${(kvCacheHitRateDelta * 100).toFixed(1)}pp ` +
        `(${(base.kvCacheHitRate * 100).toFixed(1)}% -> ${(cand.kvCacheHitRate * 100).toFixed(1)}%) without pass-rate gain.`
    });
  }

  const hasHighWarning = negativeOptimizationWarnings.some((w) => w.severity === "high");
  const hasNegativeOptimization = negativeOptimizationWarnings.length > 0;
  const verdict = hasHighWarning
    ? "negative_optimization"
    : passRateDelta > 0
      ? "improved"
      : hasNegativeOptimization
        ? "warning"
        : "neutral";

  return {
    benchmarkKind: "live-agent-ab-comparison",
    baselineProfile: base.profile,
    candidateProfile: cand.profile,
    baselineLabel: base.label,
    candidateLabel: cand.label,
    verdict,
    hasNegativeOptimization,
    negativeOptimizationWarnings,
    baseline: {
      profile: base.profile,
      label: base.label,
      totalTasks: base.totalTasks,
      passedTasks: base.passedTasks,
      passRate: base.passRate,
      avgScore: base.avgScore,
      totalDurationMs: base.totalDurationMs,
      toolCalls: base.toolCalls,
      toolErrors: base.toolErrors,
      totalTokens: base.totalTokens,
      costUsd: base.costUsd,
      kvCacheHitRate: base.kvCacheHitRate,
      prefixStability: base.prefixStability
    },
    candidate: {
      profile: cand.profile,
      label: cand.label,
      totalTasks: cand.totalTasks,
      passedTasks: cand.passedTasks,
      passRate: cand.passRate,
      avgScore: cand.avgScore,
      totalDurationMs: cand.totalDurationMs,
      toolCalls: cand.toolCalls,
      toolErrors: cand.toolErrors,
      totalTokens: cand.totalTokens,
      costUsd: cand.costUsd,
      kvCacheHitRate: cand.kvCacheHitRate,
      prefixStability: cand.prefixStability
    },
    deltas: {
      passedTasksDelta,
      passRateDelta,
      avgScoreDelta,
      durationDeltaMs,
      durationRatio,
      toolCallsDelta: cand.toolCalls - base.toolCalls,
      tokenDelta,
      tokenRatio,
      tokenOverheadPct,
      costDeltaUsd,
      costRatio,
      kvCacheHitRateDelta
    },
    taskDiffs: {
      matchedCount: perTask.length,
      improved,
      regressed,
      unchangedPass,
      unchangedFail,
      onlyInBaseline,
      onlyInCandidate,
      perTask
    },
    bySuite,
    byCategory
  };
}

function fmtPct(ratio) {
  if (ratio === null || ratio === undefined || !Number.isFinite(Number(ratio))) return "n/a";
  return `${(Number(ratio) * 100).toFixed(1)}%`;
}

function fmtSignedPct(delta) {
  if (delta === null || delta === undefined || !Number.isFinite(Number(delta))) return "n/a";
  const pp = Number(delta) * 100;
  return `${pp >= 0 ? "+" : ""}${pp.toFixed(1)}pp`;
}

/**
 * 将单次运行报告或 A/B 对照报告格式化为人类与 CI 可读的文本摘要。
 *
 * @param {any} report
 */
export function formatLiveBenchReport(report) {
  if (!report || typeof report !== "object") return "Equaxis Live Agent Benchmark: empty report";

  if (report.benchmarkKind === "live-agent-ab-comparison") {
    const b = report.baseline;
    const c = report.candidate;
    const d = report.deltas;
    const baseName = b.label ?? b.profile;
    const candName = c.label ?? c.profile;
    const fmtPrefix = (ps) =>
      ps && ps.avgStableRatio !== null && ps.avgStableRatio !== undefined
        ? `${fmtPct(ps.avgStableRatio)} (min ${fmtPct(ps.minStableRatio)}, warm=${ps.warmSamples})`
        : "n/a";
    const lines = [
      `Equaxis Live Agent A/B Comparison (${baseName} -> ${candName}) — Verdict: ${String(report.verdict).toUpperCase()}`,
      `  Pass Rate       : ${b.passedTasks}/${b.totalTasks} (${fmtPct(b.passRate)}) -> ${c.passedTasks}/${c.totalTasks} (${fmtPct(c.passRate)}) [${fmtSignedPct(d.passRateDelta)}]`,
      `  Duration        : ${b.totalDurationMs} ms -> ${c.totalDurationMs} ms (${d.durationDeltaMs >= 0 ? "+" : ""}${d.durationDeltaMs} ms, ${d.durationRatio ?? "n/a"}x)`,
      `  Tokens          : ${b.totalTokens} -> ${c.totalTokens} (${d.tokenDelta >= 0 ? "+" : ""}${d.tokenDelta}, ${d.tokenRatio ?? "n/a"}x${d.tokenOverheadPct !== null ? ` / ${d.tokenOverheadPct >= 0 ? "+" : ""}${d.tokenOverheadPct}%` : ""})`,
      `  Server KV Cache : ${fmtPct(b.kvCacheHitRate)} -> ${fmtPct(c.kvCacheHitRate)} (${fmtSignedPct(d.kvCacheHitRateDelta)})`,
      `  Prefix Stability: ${fmtPrefix(b.prefixStability)} -> ${fmtPrefix(c.prefixStability)}`,
      `  Cost USD        : $${b.costUsd.toFixed(4)} -> $${c.costUsd.toFixed(4)} (${d.costDeltaUsd >= 0 ? "+" : ""}$${d.costDeltaUsd.toFixed(4)})`,
      `  Task Diff       : improved=${report.taskDiffs.improved.length}, regressed=${report.taskDiffs.regressed.length}, samePass=${report.taskDiffs.unchangedPass.length}, sameFail=${report.taskDiffs.unchangedFail.length}`
    ];
    if (report.bySuite && Object.keys(report.bySuite).length > 0) {
      lines.push("  By Suite:");
      for (const [sName, sb] of Object.entries(report.bySuite)) {
        lines.push(
          `    - ${sName}: ${sb.baselinePassed}/${sb.totalTasks} (${fmtPct(sb.baselinePassRate)}) -> ${sb.candidatePassed}/${sb.totalTasks} (${fmtPct(sb.candidatePassRate)}) [${fmtSignedPct(sb.passRateDelta)}], tokens=${sb.tokenDelta >= 0 ? "+" : ""}${sb.tokenDelta}`
        );
      }
    }
    if (report.taskDiffs.improved.length > 0) {
      lines.push(`  Improved Tasks  : ${report.taskDiffs.improved.join(", ")}`);
    }
    if (report.taskDiffs.regressed.length > 0) {
      lines.push(`  Regressed Tasks : ${report.taskDiffs.regressed.join(", ")}`);
    }
    if (report.negativeOptimizationWarnings.length > 0) {
      lines.push("  NEGATIVE OPTIMIZATION WARNINGS:");
      for (const w of report.negativeOptimizationWarnings) {
        lines.push(`    - [${w.severity.toUpperCase()}] ${w.code}: ${w.message}`);
      }
    } else {
      lines.push("  Negative Optimization Warnings: none");
    }
    return lines.join("\n");
  }

  if (report.comparison && Array.isArray(report.runs)) {
    const sections = report.runs.map((r) => formatLiveBenchReport(r));
    sections.push(formatLiveBenchReport(report.comparison));
    return sections.join("\n\n");
  }

  const s = report.summary ?? {};
  const lines = [
    `Equaxis Live Agent Benchmark [${report.mode} | profile=${report.profile}] (${report.ok ? "PASS" : "FAIL"}) — ${s.passedTasks ?? 0}/${s.totalTasks ?? 0} tasks (${fmtPct(s.passRate)}), avgScore=${s.avgScore ?? 0}, ${report.durationMs ?? 0} ms`
  ];
  if (report.mode === "dry-run") {
    lines.push(
      `  Dual-Side Fixture Check: unsolved FAIL ${s.unsolvedFailedCount ?? 0}/${s.totalTasks ?? 0} (false-greens: ${s.unsolvedPassedCount ?? 0}), referenceSolve PASS ${s.solvedPassedCount ?? 0}/${s.totalTasks ?? 0}`
    );
  } else {
    const u = s.usage ?? createEmptyUsage();
    lines.push(
      `  Telemetry: tokens=${u.totalTokens} (in=${u.inputTokens}, out=${u.outputTokens}, cacheRead=${u.cacheReadTokens}, cacheWrite=${u.cacheWriteTokens}), kvCacheHitRate=${fmtPct(s.kvCacheHitRate)}, cost=$${toFiniteNumber(u.costUsd).toFixed(4)}, toolCalls=${s.toolCalls ?? 0}`
    );
  }
  for (const [cat, bucket] of Object.entries(s.byCategory ?? {})) {
    lines.push(
      `  [${cat.padEnd(21)}] ${bucket.passedTasks}/${bucket.totalTasks} (${fmtPct(bucket.passRate)}), avgScore=${bucket.avgScore}, ${bucket.totalDurationMs} ms`
    );
  }
  const failed = (report.tasks ?? []).filter((t) => !t.passed);
  if (failed.length > 0) {
    lines.push("  Failed Tasks:");
    for (const t of failed) {
      lines.push(`    - ${t.id} (${t.category}): ${t.error ?? t.verify?.details ?? t.solvedCheck?.details ?? "failed"}`);
    }
  }
  return lines.join("\n");
}

/**
 * 解析 `live-agent-bench.mjs` 命令行参数。
 *
 * @param {string[]} [argv]
 */
export function parseLiveBenchCliArgs(argv = []) {
  let mode = "dry-run";
  let suite = "core30";
  let profile = "full";
  let compareProfiles = null;
  let compareEntries = null;
  let labels = null;
  let provider;
  let model;
  let thinking;
  let limit;
  let categories;
  let ids;
  let cwd;
  let timeoutMs = DEFAULT_LIVE_BENCH_TIMEOUT_MS;
  let json = false;
  let outPath;
  let inheritProviderConfig = false;
  let help = false;

  const readVal = (idx, flag) => {
    const next = argv[idx + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`${flag} requires a value`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--dry-run") {
      mode = "dry-run";
    } else if (arg === "--live") {
      mode = "live";
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--inherit-auth") {
      inheritProviderConfig = true;
    } else if (arg === "--mode" || arg.startsWith("--mode=")) {
      mode = arg.includes("=") ? arg.slice("--mode=".length) : readVal(i, "--mode");
      if (!arg.includes("=")) i += 1;
    } else if (arg === "--suite" || arg.startsWith("--suite=")) {
      suite = arg.includes("=") ? arg.slice("--suite=".length) : readVal(i, "--suite");
      if (!arg.includes("=")) i += 1;
      if (!["core30", "behavior10", "all40"].includes(suite)) {
        throw new Error(`Invalid --suite "${suite}" (expected core30 | behavior10 | all40)`);
      }
    } else if (arg === "--profile" || arg.startsWith("--profile=")) {
      profile = arg.includes("=") ? arg.slice("--profile=".length) : readVal(i, "--profile");
      if (!arg.includes("=")) i += 1;
    } else if (arg === "--compare" || arg.startsWith("--compare=")) {
      const raw = arg.includes("=") ? arg.slice("--compare=".length) : readVal(i, "--compare");
      if (!arg.includes("=")) i += 1;
      const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length !== 2) {
        throw new Error(`--compare expects two comma-separated profiles (e.g. raw,full), got "${raw}"`);
      }
      for (const p of parts) {
        if (!isRuntimeProfile(p)) {
          throw new Error(`Invalid profile "${p}" in --compare (expected raw | minimal | full)`);
        }
      }
      compareProfiles = parts;
    } else if (arg === "--compare-entries" || arg.startsWith("--compare-entries=")) {
      const raw = arg.includes("=") ? arg.slice("--compare-entries=".length) : readVal(i, "--compare-entries");
      if (!arg.includes("=")) i += 1;
      const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length !== 2) {
        throw new Error(`--compare-entries expects two comma-separated equaxis.mjs entry paths, got "${raw}"`);
      }
      compareEntries = parts;
    } else if (arg === "--labels" || arg.startsWith("--labels=")) {
      const raw = arg.includes("=") ? arg.slice("--labels=".length) : readVal(i, "--labels");
      if (!arg.includes("=")) i += 1;
      const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length !== 2) {
        throw new Error(`--labels expects two comma-separated labels (e.g. A-baseline,D-upgraded), got "${raw}"`);
      }
      labels = parts;
    } else if (arg === "--provider" || arg.startsWith("--provider=")) {
      provider = arg.includes("=") ? arg.slice("--provider=".length) : readVal(i, "--provider");
      if (!arg.includes("=")) i += 1;
    } else if (arg === "--model" || arg.startsWith("--model=")) {
      model = arg.includes("=") ? arg.slice("--model=".length) : readVal(i, "--model");
      if (!arg.includes("=")) i += 1;
    } else if (arg === "--thinking" || arg.startsWith("--thinking=")) {
      thinking = arg.includes("=") ? arg.slice("--thinking=".length) : readVal(i, "--thinking");
      if (!arg.includes("=")) i += 1;
    } else if (arg === "--limit" || arg.startsWith("--limit=")) {
      const raw = arg.includes("=") ? arg.slice("--limit=".length) : readVal(i, "--limit");
      if (!arg.includes("=")) i += 1;
      limit = Number(raw);
    } else if (arg === "--categories" || arg.startsWith("--categories=") || arg === "--category" || arg.startsWith("--category=")) {
      const eq = arg.indexOf("=");
      categories = eq !== -1 ? arg.slice(eq + 1) : readVal(i, arg);
      if (eq === -1) i += 1;
    } else if (arg === "--ids" || arg.startsWith("--ids=")) {
      ids = arg.includes("=") ? arg.slice("--ids=".length) : readVal(i, "--ids");
      if (!arg.includes("=")) i += 1;
    } else if (arg === "--cwd" || arg.startsWith("--cwd=")) {
      cwd = arg.includes("=") ? arg.slice("--cwd=".length) : readVal(i, "--cwd");
      if (!arg.includes("=")) i += 1;
    } else if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const raw = arg.includes("=") ? arg.slice("--timeout=".length) : readVal(i, "--timeout");
      if (!arg.includes("=")) i += 1;
      timeoutMs = Number(raw);
    } else if (arg === "--out" || arg.startsWith("--out=")) {
      outPath = arg.includes("=") ? arg.slice("--out=".length) : readVal(i, "--out");
      if (!arg.includes("=")) i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    mode,
    suite,
    profile,
    compareProfiles,
    compareEntries,
    labels,
    provider,
    model,
    thinking,
    limit,
    categories,
    ids,
    cwd,
    timeoutMs,
    json,
    outPath,
    inheritProviderConfig,
    help
  };
}

function renderHelpText() {
  return [
    "Usage: node scripts/live-agent-bench.mjs [options]",
    "",
    "Options:",
    "  --dry-run                        Run dual-side fixture verification (0 API keys; unsolved MUST FAIL, referenceSolve MUST PASS)",
    "  --live                           Run real Equaxis CLI end-to-end tasks in isolated EQUAXIS_HOME workspaces",
    "  --suite <sName>                  Task suite: core30 (default) | behavior10 | all40",
    "  --profile <p>                    Runtime profile: raw | minimal | full (default: full)",
    "  --compare <base,cand>            Run A/B comparison across two profiles (e.g. --compare raw,full)",
    "  --compare-entries <base,cand>    Run controlled A/D comparison across two equaxis.mjs checkouts under the same --profile",
    "  --labels <base,cand>             Custom labels for A/B or A/D comparison reports (e.g. --labels A-baseline,D-upgraded)",
    "  --provider <name>                Provider name forwarded to scripts/equaxis.mjs in live mode",
    "  --model <id>                     Model id forwarded to scripts/equaxis.mjs in live mode",
    "  --thinking <level>               Thinking effort forwarded to scripts/equaxis.mjs in live mode",
    "  --categories <a,b>               Filter categories: code, general_doc, research_synthesis, recovery_long_horizon, behavior_prompt",
    "  --ids <id1,id2>                  Filter specific task IDs",
    "  --limit <N>                      Limit number of tasks executed",
    "  --timeout <ms>                   Per-task timeout in live mode (default: 180000)",
    "  --cwd <dir>                      Parent directory for isolated temporary workspaces",
    "  --inherit-auth                   Copy read-only provider config (auth.json/models.json/magpie.json) into isolated EQUAXIS_HOME",
    "  --out <path>                     Write JSON report payload to file",
    "  --json                           Print machine-readable JSON output",
    "  --help, -h                       Show this help"
  ].join("\n");
}

/**
 * CLI 主入口（导出便于单测直接调用）。
 *
 * @param {string[]} [argv]
 * @param {{ equaxisEntry?: string; env?: NodeJS.ProcessEnv; tasks?: readonly any[] }} [overrides]
 */
export async function runLiveAgentBenchCli(argv = process.argv.slice(2), overrides = {}) {
  const cli = parseLiveBenchCliArgs(argv);
  if (cli.help) {
    process.stdout.write(`${renderHelpText()}\n`);
    return 0;
  }

  const commonOpts = {
    mode: cli.mode,
    suite: cli.suite,
    provider: cli.provider,
    model: cli.model,
    thinking: cli.thinking,
    limit: cli.limit,
    categories: cli.categories,
    ids: cli.ids,
    cwd: cli.cwd,
    timeoutMs: cli.timeoutMs,
    inheritProviderConfig: cli.inheritProviderConfig,
    ...(overrides.equaxisEntry ? { equaxisEntry: overrides.equaxisEntry } : {}),
    ...(overrides.env ? { env: overrides.env } : {}),
    ...(overrides.tasks ? { tasks: overrides.tasks } : {})
  };

  let outputPayload;
  let ok;
  if (cli.compareEntries) {
    const [baseEntry, candEntry] = cli.compareEntries;
    const [baseLabel, candLabel] = cli.labels ?? ["baseline", "candidate"];
    const baselineRun = await runLiveAgentBench({
      ...commonOpts,
      profile: cli.profile,
      equaxisEntry: baseEntry,
      label: baseLabel
    });
    const candidateRun = await runLiveAgentBench({
      ...commonOpts,
      profile: cli.profile,
      equaxisEntry: candEntry,
      label: candLabel
    });
    const comparison = compareLiveBenchRuns(baselineRun, candidateRun);
    ok =
      cli.mode === "dry-run"
        ? baselineRun.ok && candidateRun.ok && comparison.verdict !== "negative_optimization"
        : baselineRun.summary.totalTasks > 0 &&
          candidateRun.summary.totalTasks > 0 &&
          comparison.verdict !== "negative_optimization";
    outputPayload = {
      benchmarkKind: "live-agent-ab-bundle",
      mode: cli.mode,
      suite: cli.suite,
      ok,
      generatedAt: new Date().toISOString(),
      runs: [baselineRun, candidateRun],
      comparison
    };
  } else if (cli.compareProfiles) {
    const [baseProfile, candProfile] = cli.compareProfiles;
    const [baseLabel, candLabel] = cli.labels ?? [baseProfile, candProfile];
    const baselineRun = await runLiveAgentBench({ ...commonOpts, profile: baseProfile, label: baseLabel });
    const candidateRun = await runLiveAgentBench({ ...commonOpts, profile: candProfile, label: candLabel });
    const comparison = compareLiveBenchRuns(baselineRun, candidateRun);
    ok =
      cli.mode === "dry-run"
        ? baselineRun.ok && candidateRun.ok && comparison.verdict !== "negative_optimization"
        : baselineRun.summary.totalTasks > 0 &&
          candidateRun.summary.totalTasks > 0 &&
          comparison.verdict !== "negative_optimization";
    outputPayload = {
      benchmarkKind: "live-agent-ab-bundle",
      mode: cli.mode,
      suite: cli.suite,
      ok,
      generatedAt: new Date().toISOString(),
      runs: [baselineRun, candidateRun],
      comparison
    };
  } else {
    outputPayload = await runLiveAgentBench({ ...commonOpts, profile: cli.profile });
    ok = outputPayload.ok;
  }

  if (cli.outPath) {
    const resolvedOut = path.resolve(cli.outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, `${JSON.stringify(outputPayload, null, 2)}\n`, "utf8");
  }

  if (cli.json) {
    process.stdout.write(`${JSON.stringify(outputPayload, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatLiveBenchReport(outputPayload)}\n`);
  }

  return ok ? 0 : 1;
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(fileURLToPath(import.meta.url)) ===
      fs.realpathSync(path.resolve(process.argv[1]))
    );
  } catch {
    // catch-ok: realpath 不可用时安全回退 URL 比对
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

if (isEntrypoint) {
  try {
    const code = await runLiveAgentBenchCli(process.argv.slice(2));
    process.exit(code);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`live-agent-bench error: ${message}\n`);
    process.exit(1);
  }
}
