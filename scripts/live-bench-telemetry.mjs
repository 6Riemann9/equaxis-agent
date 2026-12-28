import fs from "node:fs";
import path from "node:path";
import { resolveTelemetryRoot } from "#observability";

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

export function roundNum(value, digits = 4) {
  if (!Number.isFinite(value)) return 0;
  return Number(value.toFixed(digits));
}

export function toFiniteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function createEmptyUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0
  };
}

export function normalizeUsageObject(raw) {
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

export function addUsage(target, delta) {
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
  const scanTelemetryDir = (dir, depth = 0) => {
    if (!dir || depth > 5 || !fs.existsSync(dir)) return;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "sessions" || entry.name === "node_modules" || entry.name === ".git") continue;
          if (
            depth === 0 ||
            entry.name === "runtime" ||
            entry.name === "telemetry" ||
            entry.name === "traces" ||
            entry.name === "projects" ||
            dir.endsWith(`${path.sep}projects`)
          ) {
            scanTelemetryDir(full, depth + 1);
          }
        } else if (entry.isFile() && /\.jsonl$/i.test(entry.name)) {
          candidateFiles.add(full);
        }
      }
    } catch {
      // catch-ok: 遥测目录可选，缺失或无权限时跳过
    }
  };

  if (workDir && isolatedHome) {
    try {
      const resolved = resolveTelemetryRoot({
        cwd: workDir,
        storage: "project-global",
        homeDir: isolatedHome,
        env: { ...process.env, EQUAXIS_HOME: isolatedHome, HOME: isolatedHome, USERPROFILE: isolatedHome }
      });
      scanTelemetryDir(resolved, 0);
    } catch {
      // catch-ok: resolveTelemetryRoot 失败时回退常规目录扫描
    }
  }
  if (workDir) {
    scanTelemetryDir(path.join(workDir, ".equaxis"), 0);
    scanTelemetryDir(path.join(workDir, ".pi"), 0);
  }
  if (isolatedHome) {
    scanTelemetryDir(path.join(isolatedHome, ".equaxis"), 0);
  }

  const events = [];
  for (const file of candidateFiles) {
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      // catch-ok: 遥测文件不可读时跳过，避免影响基准汇总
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
