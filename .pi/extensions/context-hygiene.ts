import { Type } from "typebox";
import {
  buildWorkingStateCapsule,
  changeHygieneState,
  compactionDirectives,
  computeBranchTurnOffset,
  foldDiscarded,
  protectedCalls,
  restoreHygieneState,
  stateType
} from "../../src/context-hygiene-state.mjs";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { beforeAgentStartUserText } from "../../src/pi-event-utils.mjs";
import { isDoubleBlindRequest, isRepairTask, projectRepairContext, repairBrief, testResult } from "../../src/repair-context.mjs";
import { BLIND_REVIEW, blindBrief, freezeTools } from "../../src/double-blind.mjs";
import { reviewRepair, skipHistory } from "../../src/repair-review.mjs";
import { listProjectRuntimeCandidateDirs, resolveProjectRuntimeDir } from "#protocol/equaxis-paths";

export const SPILL_BYTE_LIMIT = 32 * 1024;
export const SPILL_LINE_LIMIT = 300;
export const HEAD_LINES = 60;
export const TAIL_LINES = 40;
export const COMPACT_KEEP_RECENT_TURNS = 6;

const INSPECTION_TOOLS = new Set(["settings_panel", "web_crawl", "web_search"]);
const INSPECTION_BYTE_MULTIPLIER = 2;
const INSPECTION_LINE_MULTIPLIER = 3;
// 上游 Pi 内置的 bash/powershell/read 始终携带 structuredContent，不能因此跳过溢写保护
const TEXT_PRIMARY_TOOLS = new Set(["bash", "powershell", "read", "grep", "find", "ls"]);

const MAX_PREVIEW_LINE_CHARS = 512;
const COMPACT_PRUNED_HEAD_LINES = 20;
const COMPACT_PRUNED_TAIL_LINES = 10;
const COMPACT_REPRUNE_CHAR_THRESHOLD = 1600;
const HYGIENE_MARKER = "[context-hygiene]";
const ANSI_ESCAPE_RE = /\u001B\[[0-9;?]*[ -/]*[@-~]/g;
const SHELL_ERROR_LINE_RE =
  /(?:\b(?:FAIL(?:ED)?|AssertionError|TypeError|SyntaxError|ReferenceError|RangeError|ERR!|Traceback|panic:)\b|\bError:|error\[E\d+\]|\bTS\d{4}:|Command exited with code [1-9]|^✖\s|^--- FAIL:|^E\s{3,}|^test\s+\S+\s+\.\.\.\s+FAILED\b|^thread\s+'.*'\s+panicked|^\s*\d+:\d+\s+error\b|^[#ℹ]\s*(?:fail|cancelled)\s+[1-9]|\b(?:Expected|Received):)/i;
const MAX_ERROR_HIGHLIGHT_HEAD = 24;
const MAX_ERROR_HIGHLIGHT_TAIL = 24;
const MAX_ERROR_HIGHLIGHT_LINES = MAX_ERROR_HIGHLIGHT_HEAD + MAX_ERROR_HIGHLIGHT_TAIL;
const TOOL_OUTPUT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TOOL_OUTPUT_MAX_FILES = 200;

/** 剥离 ANSI 颜色码与回车进度条刷新碎片，用于生成高信噪比模型预览（不篡改转储原文）。 */
export function stripAnsiAndProgress(text: string): string {
  return text
    .replace(ANSI_ESCAPE_RE, "")
    .split(/\r?\n/)
    .map((line) => {
      if (!line.includes("\r")) return line;
      const segments = line.split("\r").filter((s) => s.length > 0);
      return segments.length > 0 ? segments[segments.length - 1] : "";
    })
    .join("\n");
}

/** 折叠连续 4 行及以上完全相同的重复日志行，防止构建进度/轮询输出撑爆预览。 */
function collapseRepeatedLines(lines: string[], originalLines: number[]): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j += 1;
    const runLen = j - i;
    if (runLen >= 4) {
      originalLines.push(i, i + 1);
      out.push(lines[i], `... [重复 ${runLen - 1} 行已折叠]`);
    } else {
      for (let k = i; k < j; k += 1) {
        originalLines.push(k);
        out.push(lines[k]);
      }
    }
    i = j;
  }
  return out;
}

/** 从被省略的中间输出采用头尾分桶提取关键报错窗口（前 24 + 后 24 行，去重），防止开头编译噪声吃光配额丢掉尾部测试汇总。 */
function extractShellErrorHighlights(lines: string[], originalLines: number[], startIdx: number, endIdxExclusive: number): string[] {
  if (endIdxExclusive <= startIdx) return [];
  const headPicked = new Set<number>();
  for (let i = startIdx; i < endIdxExclusive && headPicked.size < MAX_ERROR_HIGHLIGHT_HEAD; i += 1) {
    if (!SHELL_ERROR_LINE_RE.test(lines[i])) continue;
    const winStart = Math.max(startIdx, i - 1);
    const winEnd = Math.min(endIdxExclusive - 1, i + 2);
    for (let k = winStart; k <= winEnd && headPicked.size < MAX_ERROR_HIGHLIGHT_HEAD; k += 1) {
      headPicked.add(k);
    }
  }
  const tailPicked = new Set<number>();
  for (let i = endIdxExclusive - 1; i >= startIdx && tailPicked.size < MAX_ERROR_HIGHLIGHT_TAIL; i -= 1) {
    if (!SHELL_ERROR_LINE_RE.test(lines[i])) continue;
    const winStart = Math.max(startIdx, i - 1);
    const winEnd = Math.min(endIdxExclusive - 1, i + 2);
    for (let k = winEnd; k >= winStart && tailPicked.size < MAX_ERROR_HIGHLIGHT_TAIL; k -= 1) {
      if (!headPicked.has(k)) tailPicked.add(k);
    }
  }
  const merged = new Set<number>([...headPicked, ...tailPicked]);
  if (merged.size === 0) return [];
  const sorted = [...merged].sort((a, b) => a - b).slice(0, MAX_ERROR_HIGHLIGHT_LINES);
  return clipLongLines(sorted.map((idx) => `L${originalLines[idx] + 1}: ${lines[idx]}`));
}

/** 对 grep/find 长结果按文件或顶层目录聚簇 Top-8 计数，方便模型快速定位热点。 */
function summarizeSearchDistribution(lines: string[], toolName?: string): string[] {
  if (toolName !== "grep" && toolName !== "find") return [];
  const counts = new Map<string, number>();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let bucket = "";
    if (toolName === "grep") {
      const m = line.match(/^([^:\s][^:]*?):\d+:/);
      bucket = m ? m[1] : "";
    } else {
      const normalized = line.replaceAll("\\", "/").replace(/^\.\//, "");
      const parts = normalized.split("/").filter(Boolean);
      bucket = parts.length > 1 ? `${parts[0]}/${parts[1]}` : parts[0] ?? "";
    }
    if (!bucket) continue;
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  if (counts.size < 2) return [];
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([key, count]) => `  - ${key}: ${count} 条`);
}

/** 轻量异步清理当前项目 tool-outputs 目录中超 7 天或超数量上限的历史转储日志。 */
function cleanupStaleToolOutputs(outDir: string): void {
  try {
    if (!fs.existsSync(outDir)) return;
    const now = Date.now();
    const entries = fs
      .readdirSync(outDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".log"))
      .map((e) => {
        const full = path.join(outDir, e.name);
        try {
          const st = fs.statSync(full);
          return { full, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((x): x is { full: string; mtimeMs: number } => x !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (let i = 0; i < entries.length; i += 1) {
      const expired = now - entries[i].mtimeMs > TOOL_OUTPUT_TTL_MS;
      const overCap = i >= TOOL_OUTPUT_MAX_FILES;
      if (expired || overCap) {
        try {
          fs.rmSync(entries[i].full, { force: true });
        } catch {
          // catch-ok: 清理陈旧转储日志尽力而为，不阻断会话初始化
        }
      }
    }
  } catch {
    // catch-ok: 目录尚未创建或受限时静默跳过
  }
}

/** 将 toolCallId 规范化为安全的单层日志文件名，防止 Windows 非法字符或路径穿越。 */
export function sanitizeToolCallId(toolCallId: string | undefined): string {
  const raw = String(toolCallId ?? "").trim();
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+|\.+$/g, "");
  if (cleaned && cleaned !== "." && cleaned !== "..") {
    return cleaned.slice(0, 96);
  }
  const digest = createHash("sha256").update(raw || "unknown").digest("hex").slice(0, 12);
  return `call_${digest}`;
}

function clipLongLines(lines: string[], maxLineChars = MAX_PREVIEW_LINE_CHARS): string[] {
  return lines.map((line) =>
    line.length > maxLineChars
      ? `${line.slice(0, maxLineChars)} ...[单行共 ${line.length} 字符，已截取]`
      : line
  );
}

function extractTextFromContent(content: unknown): { text: string; nonTextBlocks: any[] } | null {
  if (!Array.isArray(content)) return null;
  const textParts: string[] = [];
  const nonTextBlocks: any[] = [];
  for (const part of content) {
    if (part && part.type === "text" && typeof part.text === "string") {
      textParts.push(part.text);
    } else if (part) {
      nonTextBlocks.push(part);
    }
  }
  if (textParts.length === 0) return null;
  return { text: textParts.join("\n"), nonTextBlocks };
}

function buildSpilledPreview(
  text: string,
  absPath: string,
  relPath: string,
  headCount: number,
  tailCount: number,
  toolName?: string
): { preview: string; totalBytes: number; totalLines: number } {
  const totalBytes = Buffer.byteLength(text, "utf8");
  const rawLines = text.split(/\r?\n/);
  const totalLines = rawLines.length;
  const originalLines: number[] = [];
  const cleanedLines = collapseRepeatedLines(stripAnsiAndProgress(text).split(/\r?\n/), originalLines);
  const cleanTotalLines = cleanedLines.length;

  let headLines: string[];
  let tailLines: string[];
  let omittedLines = 0;
  let middleStart = 0;
  let middleEnd = 0;

  if (cleanTotalLines > headCount + tailCount) {
    headLines = clipLongLines(cleanedLines.slice(0, headCount));
    tailLines = clipLongLines(cleanedLines.slice(-tailCount));
    omittedLines = cleanTotalLines - headCount - tailCount;
    middleStart = headCount;
    middleEnd = cleanTotalLines - tailCount;
  } else {
    const splitHead = Math.min(headCount, Math.ceil(cleanTotalLines / 2));
    const splitTail = Math.max(0, Math.min(tailCount, cleanTotalLines - splitHead));
    headLines = clipLongLines(cleanedLines.slice(0, splitHead));
    tailLines = splitTail > 0 ? clipLongLines(cleanedLines.slice(cleanTotalLines - splitTail)) : [];
    omittedLines = Math.max(0, cleanTotalLines - splitHead - splitTail);
  }

  const isMinifiedSingleLine = totalLines <= 3 && totalBytes > 4096;
  const nextOffset = omittedLines > 0 ? originalLines[headLines.length] + 1 : 1;
  const readContinuationHint = isMinifiedSingleLine
    ? `[提示：检测到超长单行文本（共 ${totalLines} 行 / ${totalBytes} 字节），请使用 bash 配合 node/jq/rg 对完整转储文件 "${absPath}" 按字段或字节切片检索，避免直接 read 单行截断。]`
    : `[提示：如需查阅省略的中间内容，请使用 read({ path: "${absPath}", offset: ${nextOffset}, limit: 200 }) 分段读取。]` +
      (toolName === "read"
        ? " 若目标为工作区源码文件，建议直接对原文件传入 offset 与 limit 参数分段读取。"
        : "");

  const isShellTool = toolName === "bash" || toolName === "powershell";
  const errorHighlights = isShellTool ? extractShellErrorHighlights(cleanedLines, originalLines, middleStart, middleEnd) : [];
  const searchSummary = summarizeSearchDistribution(cleanedLines, toolName);

  const notice =
    `${HYGIENE_MARKER} 工具输出超限（共 ${totalLines} 行 / ${totalBytes} 字节，已省略中间 ${omittedLines} 行），完整原文已转储至:\n` +
    `完整路径: ${absPath}\n相对路径: ${relPath}\n${readContinuationHint}`;

  const sections = [headLines.join("\n")];
  if (errorHighlights.length > 0) {
    sections.push(`--- [关键报错/异常摘录（取自省略段，共 ${errorHighlights.length} 行）] ---\n${errorHighlights.join("\n")}`);
  }
  if (searchSummary.length > 0) {
    sections.push(`--- [命中分布 Top-${searchSummary.length}] ---\n${searchSummary.join("\n")}`);
  }
  sections.push(notice);
  if (tailLines.length > 0) {
    sections.push(tailLines.join("\n"));
  }
  return {
    preview: sections.join("\n\n"),
    totalBytes,
    totalLines
  };
}

/** 统计会话尾部未被压缩保留的消息轮次数，以便在压缩前精确识别 6 轮前的历史消息。 */
function countKeptTailTurns(branchEntries: any[] | undefined, firstKeptEntryId: string | undefined): number {
  if (!Array.isArray(branchEntries) || branchEntries.length === 0) return 0;
  let startIdx = 0;
  if (firstKeptEntryId) {
    const idx = branchEntries.findIndex((entry) => entry?.id === firstKeptEntryId);
    if (idx !== -1) startIdx = idx;
    else return 0;
  } else {
    return 0;
  }
  let userTurns = 0;
  for (let i = startIdx; i < branchEntries.length; i += 1) {
    const msg = branchEntries[i]?.message;
    if (msg?.role === "user") userTurns += 1;
  }
  return userTurns;
}

/**
 * 在 session_before_compact 阶段就地裁剪 CompactionPreparation 中 6 轮之前的巨型工具输出，
 * 创建浅拷贝替换 preparation 数组元素而不破坏持久化历史记录。
 */
export function pruneOldCompactionOutputs(
  preparation: {
    firstKeptEntryId?: string;
    messagesToSummarize?: any[];
    turnPrefixMessages?: any[];
  } | undefined,
  branchEntries?: any[],
  options: { protectedCalls?: Set<string>; keepRecentTurns?: number; cwd?: string; spillByteLimit?: number; spillLineLimit?: number } = {}
): { prunedCount: number } {
  if (!preparation || !Array.isArray(preparation.messagesToSummarize)) {
    return { prunedCount: 0 };
  }

  const keepRecentTurns = Math.max(1, Number(options.keepRecentTurns ?? COMPACT_KEEP_RECENT_TURNS));
  const effectiveByteLimit =
    typeof options.spillByteLimit === "number" && options.spillByteLimit > 0
      ? options.spillByteLimit
      : SPILL_BYTE_LIMIT;
  const effectiveLineLimit =
    typeof options.spillLineLimit === "number" && options.spillLineLimit > 0
      ? options.spillLineLimit
      : SPILL_LINE_LIMIT;
  const summaryMsgs = preparation.messagesToSummarize;
  const prefixMsgs = Array.isArray(preparation.turnPrefixMessages) ? preparation.turnPrefixMessages : [];
  const allPrep = [...summaryMsgs, ...prefixMsgs];
  if (allPrep.length === 0) return { prunedCount: 0 };

  const computeBoundary = (role: "user" | "assistant") => {
    const indices: number[] = [];
    let cur = -1;
    for (const msg of allPrep) {
      if (msg?.role === role || cur === -1) cur += 1;
      indices.push(cur);
    }
    let keptTail = 0;
    if (role === "user") {
      keptTail = countKeptTailTurns(branchEntries, preparation.firstKeptEntryId);
    } else if (Array.isArray(branchEntries) && preparation.firstKeptEntryId) {
      const startIdx = branchEntries.findIndex((entry) => entry?.id === preparation.firstKeptEntryId);
      if (startIdx !== -1) {
        for (let i = startIdx; i < branchEntries.length; i += 1) {
          if (branchEntries[i]?.message?.role === "assistant") keptTail += 1;
        }
      }
    }
    const total = cur + 1 + keptTail;
    return { indices, cutoff: total - keepRecentTurns };
  };

  // 先按 user 轮次判断；若单 prompt 自主长任务只有 1 个 user 消息导致 cutoff <= 0，自动回退按 assistant 步数裁剪
  const hasUser = allPrep.some((msg) => msg?.role === "user");
  let chosen = hasUser ? computeBoundary("user") : computeBoundary("assistant");
  if (chosen.cutoff <= 0 && hasUser && allPrep.some((msg) => msg?.role === "assistant")) {
    const byStep = computeBoundary("assistant");
    if (byStep.cutoff > 0) chosen = byStep;
  }
  const msgTurnIndex = chosen.indices;
  const cutoffTurnExclusive = chosen.cutoff;
  if (cutoffTurnExclusive <= 0) return { prunedCount: 0 };

  let prunedCount = 0;
  const pruneTargetArray = (arr: any[], offset: number) => {
    for (let i = 0; i < arr.length; i += 1) {
      const turnIdx = msgTurnIndex[offset + i];
      if (turnIdx >= cutoffTurnExclusive) continue;

      const msg = arr[i];
      if (!msg || msg.role !== "toolResult" || options.protectedCalls?.has(msg.toolCallId)) continue;
      const extracted = extractTextFromContent(msg.content);
      if (!extracted) continue;
      if (extracted.text.includes(`${HYGIENE_MARKER} 已裁剪`)) {
        continue;
      }

      const alreadySpilled = extracted.text.includes(`${HYGIENE_MARKER} 工具输出超限`);
      const totalBytes = Buffer.byteLength(extracted.text, "utf8");
      const lines = extracted.text.split(/\r?\n/);
      if (alreadySpilled) {
        if (extracted.text.length <= COMPACT_REPRUNE_CHAR_THRESHOLD) continue;
        const pathMatch = extracted.text.match(/完整路径:\s*(.+)/);
        const spilledRef = pathMatch ? `\n完整原文转储: ${pathMatch[1].trim()}` : "";
        const compactHead = clipLongLines(lines.slice(0, 8)).join("\n");
        const compactTail = lines.length > 14 ? `\n\n${clipLongLines(lines.slice(-5)).join("\n")}` : "";
        arr[i] = {
          ...msg,
          content: [
            {
              type: "text",
              text: `${compactHead}\n\n${HYGIENE_MARKER} 已裁剪 6 轮前已溢写预览（tool=${String(msg.toolName ?? "unknown")}），降低摘要上下文开销。${spilledRef}${compactTail}`
            },
            ...extracted.nonTextBlocks
          ]
        };
        prunedCount += 1;
        continue;
      }
      if (totalBytes <= effectiveByteLimit && lines.length <= effectiveLineLimit) continue;

      const safeId = sanitizeToolCallId(msg.toolCallId);
      let existingAbs = "";
      if (options.cwd) {
        const cwdResolved = path.resolve(options.cwd);
        for (const dir of listProjectRuntimeCandidateDirs(cwdResolved, { defaultSubdir: "tool-outputs" })) {
          const cand = path.join(dir, `${safeId}.log`);
          if (fs.existsSync(cand)) {
            existingAbs = cand;
            break;
          }
        }
      }
      const existingNote = existingAbs ? `\n历史转储文件: ${existingAbs}` : "";
      const head = clipLongLines(lines.slice(0, COMPACT_PRUNED_HEAD_LINES)).join("\n");
      const tail =
        lines.length > COMPACT_PRUNED_HEAD_LINES + COMPACT_PRUNED_TAIL_LINES
          ? `\n\n${clipLongLines(lines.slice(-COMPACT_PRUNED_TAIL_LINES)).join("\n")}`
          : "";
      const notice =
        `\n\n${HYGIENE_MARKER} 已裁剪 6 轮前巨型工具输出（tool=${String(msg.toolName ?? "unknown")}，原始 ${lines.length} 行 / ${totalBytes} 字节），防止摘要上下文溢出。${existingNote}`;

      arr[i] = {
        ...msg,
        content: [{ type: "text", text: `${head}${notice}${tail}` }, ...extracted.nonTextBlocks]
      };
      prunedCount += 1;
    }
  };

  pruneTargetArray(summaryMsgs, 0);
  pruneTargetArray(prefixMsgs, summaryMsgs.length);
  return { prunedCount };
}

export default function contextHygieneExtension(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({
    cwd: process.cwd(),
    extensionId: "context-hygiene",
    pi
  });
  let context: ExtensionContext | undefined;

  function resolveCwd(ctx?: Pick<ExtensionContext, "cwd">): string {
    const next = ctx?.cwd ?? context?.cwd;
    if (next && path.resolve(next) !== services.cwd) {
      services.configure(next);
    }
    return next ?? services.cwd;
  }

  function resolveHygieneLimits(cwd: string, toolName?: string) {
    if (cwd && path.resolve(cwd) !== services.cwd) {
      services.configure(cwd);
    }
    const ch = (services.config as { compaction?: { contextHygiene?: Record<string, unknown> } })?.compaction?.contextHygiene;
    const baseByteLimit =
      typeof ch?.spillByteLimit === "number" && Number.isInteger(ch.spillByteLimit)
        ? ch.spillByteLimit
        : SPILL_BYTE_LIMIT;
    const baseLineLimit =
      typeof ch?.spillLineLimit === "number" && Number.isInteger(ch.spillLineLimit)
        ? ch.spillLineLimit
        : SPILL_LINE_LIMIT;
    const headLines =
      typeof ch?.headLines === "number" && Number.isInteger(ch.headLines) ? ch.headLines : HEAD_LINES;
    const tailLines =
      typeof ch?.tailLines === "number" && Number.isInteger(ch.tailLines) ? ch.tailLines : TAIL_LINES;
    const isInspectionTool = typeof toolName === "string" && INSPECTION_TOOLS.has(toolName);
    return {
      effectiveByteLimit: isInspectionTool ? baseByteLimit * INSPECTION_BYTE_MULTIPLIER : baseByteLimit,
      effectiveLineLimit: isInspectionTool ? baseLineLimit * INSPECTION_LINE_MULTIPLIER : baseLineLimit,
      headLines,
      tailLines
    };
  }

  let frozen: ReturnType<typeof freezeTools> | undefined;
  pi.on("tool_result", async (event, ctx) => {
    frozen?.result(event);
    const toolName = typeof event.toolName === "string" ? event.toolName : "";
    if (event.structuredContent !== undefined && !TEXT_PRIMARY_TOOLS.has(toolName)) return;
    if ((event.details as any)?.contextHygieneSpilled) return;

    const extracted = extractTextFromContent(event.content);
    if (!extracted) return;
    if (extracted.text.includes(`${HYGIENE_MARKER} 工具输出超限`)) return;

    const cwd = resolveCwd(ctx);
    const { effectiveByteLimit, effectiveLineLimit, headLines, tailLines } = resolveHygieneLimits(
      cwd,
      toolName
    );
    const totalBytes = Buffer.byteLength(extracted.text, "utf8");
    const lines = extracted.text.split(/\r?\n/);
    const overflow = totalBytes > effectiveByteLimit || lines.length > effectiveLineLimit;
    const details = (event.details ?? {}) as Record<string, any>;
    const source = /\.[cm]?[jt]sx?$/i;
    let hint = "";
    if (!event.isError && !details.codeGraphHintAttached && (overflow || details.truncation?.truncated)) {
      const file = String((event.input as { path?: string })?.path ?? "");
      if (toolName === "read" && source.test(file) && !(lines.length < 3 && /^\s*[{[]/.test(extracted.text))) {
        const active = pi.getActiveTools?.() ?? [];
        hint = active.includes("code_graph_query") && active.includes("ast_inspect")
          ? "Use code_graph_query and ast_inspect to locate references."
          : 'Locate references via tool_search("code_graph_query ast_inspect").';
      }
      if (toolName === "grep" && overflow) {
        const files = new Set(lines.map(line => line.match(/^(.+?\.[cm]?[jt]sx?)(?=[:\-]\d+)/i)?.[1]).filter(Boolean));
        if (files.size >= 3) hint = 'Try code_graph_query(kind="impact") or preview ast_rename(scope="workspace").';
      }
    }
    if (!overflow) return hint ? {
      content: [...event.content, { type: "text" as const, text: hint }], details: { ...details, codeGraphHintAttached: true }
    } : undefined;

    const safeId = sanitizeToolCallId(event.toolCallId);
    const outDir = resolveProjectRuntimeDir(cwd, { defaultSubdir: "tool-outputs" });
    fs.mkdirSync(outDir, { recursive: true });
    const absPath = path.join(outDir, `${safeId}.log`);
    const relPath = path.relative(path.resolve(cwd), absPath).startsWith("..")
      ? absPath.replaceAll("\\", "/")
      : `.equaxis/runtime/tool-outputs/${safeId}.log`;
    fs.writeFileSync(absPath, extracted.text, "utf8");

    // 在溢写裁断之前先基于完整未截断原文计算测试裁决，解除大测试输出导致 task-acceptance 一刀切判 inconclusive 的死锁
    let equaxisTestVerdict: Record<string, unknown> | undefined;
    if ((toolName === "bash" || toolName === "powershell") && typeof (event.input as any)?.command === "string") {
      const cmd = String((event.input as any).command).trim();
      const receipt = (event.details as any)?.equaxisExecution;
      const errFlag = Boolean(
        event.isError || receipt?.blockedBySandbox || (Number.isSafeInteger(receipt?.exitCode) && receipt.exitCode !== 0)
      );
      const parsedTest = testResult(cmd, extracted.text, errFlag, toolName);
      if (parsedTest) {
        const cleanLines = stripAnsiAndProgress(extracted.text).split(/\r?\n/);
        const origIdx = cleanLines.map((_, idx) => idx);
        const failureDigest = parsedTest.failed
          ? extractShellErrorHighlights(cleanLines, origIdx, 0, cleanLines.length).slice(0, 12).join("\n")
          : "";
        equaxisTestVerdict = {
          cmd,
          keys: parsedTest.keys,
          failed: parsedTest.failed,
          incomplete: parsedTest.incomplete,
          names: parsedTest.names.slice(0, 20),
          summary: parsedTest.summary,
          exitCode: Number.isSafeInteger(receipt?.exitCode) ? receipt.exitCode : errFlag ? 1 : 0,
          ...(failureDigest ? { failureDigest } : {}),
          logPath: absPath
        };
      }
    }

    const { preview } = buildSpilledPreview(extracted.text, absPath, relPath, headLines, tailLines, toolName);
    const traceCtx = ctx ?? context;
    if (traceCtx) {
      services.trace.record(traceCtx, "tool_output_spilled", {
        toolName,
        toolCallId: event.toolCallId,
        bytes: totalBytes,
        lines: lines.length,
        relPath
      });
    }

    return {
      content: [{ type: "text" as const, text: hint ? preview + "\n" + hint : preview }, ...extracted.nonTextBlocks],
      details: {
        ...(event.details && typeof event.details === "object" ? event.details : {}),
        contextHygieneSpilled: true,
        ...(hint ? { codeGraphHintAttached: true } : {}),
        ...(equaxisTestVerdict ? { equaxisTestVerdict } : {}),
        spilledOutputPath: absPath,
        spilledRelPath: relPath,
        originalBytes: totalBytes,
        originalLines: lines.length
      },
      isError: event.isError
    };
  });

  const limitsForPins = () => services.config?.compaction?.contextHygiene ?? {};
  let state = restoreHygieneState([]);
  let recite = false;
  let lastCapsuleContent = "";
  function restore(ctx: ExtensionContext) {
    resolveCwd(ctx);
    state = restoreHygieneState(ctx.sessionManager?.getBranch?.() ?? [], limitsForPins());
    recite = false;
    lastCapsuleContent = "";
  }
  function change(input: { action: string; [key: string]: unknown }) {
    if (input.action !== "list") {
      const next = changeHygieneState(state, input, limitsForPins());
      pi.appendEntry(stateType, next);
      state = next;
    }
    return state;
  }
  pi.registerTool({
    name: "context_pin", label: "Context pins", defaultActive: false,
    description: "Preserve concise facts across compaction, or mark exploratory branches disposable. turnRange is inclusive, starting at 1.",
    parameters: Type.Object({
      action: Type.Union(["add","remove","list","discard"].map(a => Type.Literal(a))),
      id: Type.Optional(Type.String({maxLength:100})), text: Type.Optional(Type.String({maxLength:8192})),
      priority: Type.Optional(Type.Union([Type.Literal("normal"),Type.Literal("critical")])),
      label: Type.Optional(Type.String()), conclusion: Type.Optional(Type.String()),
      keywords: Type.Optional(Type.Array(Type.String())), toolCallIds: Type.Optional(Type.Array(Type.String())),
      turnRange: Type.Optional(Type.Array(Type.Integer({minimum:1}),{minItems:2,maxItems:2}))
    }, { additionalProperties: false }),
    async execute(_id, input) {
      const details = change(input);
      return { content: [{type:"text" as const, text:JSON.stringify(details)}], details };
    }
  });
  if (typeof pi.registerCommand === "function") pi.registerCommand("context-pin", {
    description: "Keep notes through compaction [critical <text> | list | remove <id> | <text>]",
    async handler(raw, ctx) {
      const arg = raw.trim();
      const result = change(!arg || arg === "list" ? {action:"list"} : arg.startsWith("remove ")
        ? {action:"remove",id:arg.slice(7).trim()}
        : {action:"add",text:arg.replace(/^critical +/,""),priority:arg.startsWith("critical ")?"critical":"normal"});
      ctx.ui.notify(JSON.stringify(result),"info");
    }
  });
  if (typeof pi.registerCommand === "function") pi.registerCommand("context-discard", {
    description: "Fold an exploration during compaction <keyword> | <conclusion>",
    async handler(raw, ctx) {
      const [label,...rest] = raw.split("|");
      const result = change({action:"discard",label,conclusion:rest.join("|")});
      ctx.ui.notify(JSON.stringify(result.discardedBranches),"info");
    }
  });
  let activeReview: AbortController | undefined;
  let exploration: {historyCount?:number; recentQueries?:string[]; explorations?:number} | undefined;
  function cancelReview() {
    frozen = undefined;
    activeReview?.abort();
    activeReview = undefined;
    exploration = undefined;
  }
  pi.on("input", () => { cancelReview(); });
  pi.on("session_tree", (_event,ctx) => { cancelReview(); restore(ctx); });
  pi.on("session_compact", () => { recite = true; });
  function buildPostCompactReciteText(): string {
    const dir = compactionDirectives(state, true);
    return [lastCapsuleContent, dir?.content ?? ""].filter(Boolean).join("\n\n");
  }

  pi.on("before_agent_start", (event) => {
    cancelReview();
    const prompt = beforeAgentStartUserText(event);
    const repair = isRepairTask(prompt);
    const brief = isDoubleBlindRequest(prompt) ? blindBrief : repairBrief;
    const reciteText = recite ? buildPostCompactReciteText() : "";
    recite = false;
    if (!reciteText && !repair) return;
    return {
      message: {
        customType: reciteText ? "equaxis-compaction-directives" : "equaxis-repair-brief",
        display: false,
        content: [repair ? brief : "", reciteText].filter(Boolean).join("\n\n")
      }
    };
  });

  pi.on("context", (event, ctx) => {
    const view = projectRepairContext(event.messages, protectedCalls(state));
    const { historyCount, recentQueries, explorations } = view;
    exploration = { historyCount, recentQueries, explorations };
    let nextMessages = view.messages;
    if (view.messages !== event.messages) {
      services.trace.record(ctx, "repair_context_projected", {
        removedChars: view.removedChars,
        hints: view.hints
      });
    }
    // 根治 mid-turn 自动压缩不触发 before_agent_start 的盲区：下一次 LLM 请求前通过 context 钩子即时复诵工作态胶囊与 Pins
    if (recite) {
      const reciteText = buildPostCompactReciteText();
      recite = false;
      if (reciteText) {
        nextMessages = [
          ...nextMessages,
          {
            role: "custom" as const,
            customType: "equaxis-compaction-directives",
            display: false,
            timestamp: Date.now(),
            content: reciteText
          }
        ];
      }
    }
    if (nextMessages === event.messages) return;
    return { messages: nextMessages };
  });

  pi.on("tool_call", (event,ctx) => {
    if (frozen && !frozen.allow(event)) {
      return {block:true,reason:"Double-blind candidate frozen. Verification incomplete. Stop tool calls and report the discrepancy."};
    }
    if (!("command" in event.input) || !skipHistory(exploration, event.toolName, event.input.command)) return;
    services.trace.record(ctx,"repair_exploration_pivot",{toolName:event.toolName});
    return {block:true,reason:"Repeated exploration paused. Use current sources and tests. State the two likeliest causes, then run one distinguishing check instead of mining history."};
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (activeReview || ctx.signal?.aborted || ctx.hasPendingMessages?.()) return;
    const controller = new AbortController();
    activeReview = controller;
    const signal = ctx.signal;
    const abort = () => controller.abort();
    signal?.addEventListener("abort",abort,{once:true});
    try {
      const recordDiscarded = (reviews: unknown) => services.trace.record(ctx, "repair_review_requested", {
        phase: "equaxis-review-incomplete", reviews
      });
      const review = await reviewRepair(event,ctx,controller.signal,recordDiscarded);
      if (!review) return;
      if (controller.signal.aborted || ctx.hasPendingMessages?.()) {
        if (review.details?.reviews) recordDiscarded(review.details.reviews);
        return;
      }
      frozen = review.customType === BLIND_REVIEW ? freezeTools(review.details.check) : undefined;
      services.trace.record(ctx, "repair_review_requested", {
        phase:review.customType, reviews:review.details?.reviews
      });
      return { entries: [...(event.entries ?? []), { ...review, type: "custom_message" as const }], continue: !review.display };
    } finally {
      signal?.removeEventListener("abort",abort);
      if (activeReview === controller) activeReview = undefined;
    }
  });

  pi.on("session_before_compact", async (event, ctx) => {
    const cwd = resolveCwd(ctx);
    const limits = resolveHygieneLimits(cwd);
    const turnOffset = computeBranchTurnOffset(event.branchEntries, event.preparation?.messagesToSummarize);
    const discardedMessages = foldDiscarded(event.preparation, state, { turnOffset });
    const protectedIds = protectedCalls(state) as Set<string>;
    const { prunedCount } = pruneOldCompactionOutputs(event.preparation, event.branchEntries, {
      protectedCalls: protectedIds,
      keepRecentTurns: COMPACT_KEEP_RECENT_TURNS,
      cwd,
      spillByteLimit: limits.effectiveByteLimit,
      spillLineLimit: limits.effectiveLineLimit
    });
    const sessionId = ctx?.sessionManager?.getSessionId?.() ?? "";
    const capsule = buildWorkingStateCapsule({
      cwd,
      sessionId,
      preparation: event.preparation,
      traceDir: services.config?.reliability?.traceDir,
      protectPaths: services.config?.reliability?.protectPaths
    });
    lastCapsuleContent = capsule?.content ?? "";
    const directive = compactionDirectives(state);
    const additions = [capsule, directive].filter((m): m is NonNullable<typeof m> => Boolean(m)).map((m) => ({ ...m, role: "custom" as const }));
    if (additions.length > 0) {
      event.preparation.messagesToSummarize = [...event.preparation.messagesToSummarize, ...additions];
    }
    const traceCtx = ctx ?? context;
    if (traceCtx) {
      services.trace.record(traceCtx, "compact_hygiene_applied", {
        prunedToolOutputs: prunedCount,
        discardedMessages,
        pinnedCount: state.pins.length,
        pinnedBytes: state.pinnedBytes,
        droppedPins: state.dropped,
        protectedToolCalls: protectedIds.size,
        capsuleIncluded: Boolean(capsule)
      });
    }
    if (prunedCount > 0 && traceCtx) {
      services.trace.record(traceCtx, "compact_pruned_tool_outputs", { prunedCount });
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    cancelReview();
    context = ctx;
    services.configure(ctx.cwd);
    restore(ctx);
    cleanupStaleToolOutputs(resolveProjectRuntimeDir(ctx.cwd, { defaultSubdir: "tool-outputs" }));
    services.status.set(ctx, "equaxis-hygiene", "Hygiene active");
  });

  pi.on("session_shutdown", async () => {
    cancelReview();
    context = undefined;
  });
}
