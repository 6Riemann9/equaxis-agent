import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { listProjectRuntimeCandidateDirs, resolveProjectRuntimeDir } from "#protocol/equaxis-paths";

export const SPILL_BYTE_LIMIT = 32 * 1024;
export const SPILL_LINE_LIMIT = 300;
export const HEAD_LINES = 60;
export const TAIL_LINES = 40;
export const COMPACT_KEEP_RECENT_TURNS = 6;

const INSPECTION_TOOLS = new Set(["settings_panel", "web_crawl", "web_search"]);
const INSPECTION_BYTE_MULTIPLIER = 2;
const INSPECTION_LINE_MULTIPLIER = 3;

const MAX_PREVIEW_LINE_CHARS = 512;
const COMPACT_PRUNED_HEAD_LINES = 20;
const COMPACT_PRUNED_TAIL_LINES = 10;
const HYGIENE_MARKER = "[context-hygiene]";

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
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;

  let headLines: string[];
  let tailLines: string[];
  let omittedLines = 0;

  if (totalLines > headCount + tailCount) {
    headLines = clipLongLines(lines.slice(0, headCount));
    tailLines = clipLongLines(lines.slice(-tailCount));
    omittedLines = totalLines - headCount - tailCount;
  } else {
    const splitHead = Math.min(headCount, Math.ceil(totalLines / 2));
    const splitTail = Math.max(0, Math.min(tailCount, totalLines - splitHead));
    headLines = clipLongLines(lines.slice(0, splitHead));
    tailLines = splitTail > 0 ? clipLongLines(lines.slice(totalLines - splitTail)) : [];
    omittedLines = Math.max(0, totalLines - splitHead - splitTail);
  }

  const nextOffset = omittedLines > 0 ? headLines.length + 1 : 1;
  const readContinuationHint =
    `[提示：如需查阅省略的中间内容，请使用 read({ path: "${absPath}", offset: ${nextOffset}, limit: 200 }) 分段读取。]` +
    (toolName === "read"
      ? " 若目标为工作区源码文件，建议直接对原文件传入 offset 与 limit 参数分段读取。"
      : "");
  const notice =
    `${HYGIENE_MARKER} 工具输出超限（共 ${totalLines} 行 / ${totalBytes} 字节，已省略中间 ${omittedLines} 行），完整原文已转储至:\n` +
    `完整路径: ${absPath}\n相对路径: ${relPath}\n${readContinuationHint}`;

  const sections = [headLines.join("\n"), notice];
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
  options: { keepRecentTurns?: number; cwd?: string } = {}
): { prunedCount: number } {
  if (!preparation || !Array.isArray(preparation.messagesToSummarize)) {
    return { prunedCount: 0 };
  }

  const keepRecentTurns = Math.max(1, Number(options.keepRecentTurns ?? COMPACT_KEEP_RECENT_TURNS));
  const summaryMsgs = preparation.messagesToSummarize;
  const prefixMsgs = Array.isArray(preparation.turnPrefixMessages) ? preparation.turnPrefixMessages : [];
  const allPrep = [...summaryMsgs, ...prefixMsgs];
  if (allPrep.length === 0) return { prunedCount: 0 };

  const useUserBoundary = allPrep.some((msg) => msg?.role === "user");
  const boundaryRole = useUserBoundary ? "user" : "assistant";

  const msgTurnIndex: number[] = [];
  let currentTurn = -1;
  for (const msg of allPrep) {
    if (msg?.role === boundaryRole || currentTurn === -1) {
      currentTurn += 1;
    }
    msgTurnIndex.push(currentTurn);
  }

  const keptTailTurns = countKeptTailTurns(branchEntries, preparation.firstKeptEntryId);
  const totalTurns = currentTurn + 1 + keptTailTurns;
  const cutoffTurnExclusive = totalTurns - keepRecentTurns;
  if (cutoffTurnExclusive <= 0) return { prunedCount: 0 };

  let prunedCount = 0;
  const pruneTargetArray = (arr: any[], offset: number) => {
    for (let i = 0; i < arr.length; i += 1) {
      const turnIdx = msgTurnIndex[offset + i];
      if (turnIdx >= cutoffTurnExclusive) continue;

      const msg = arr[i];
      if (!msg || msg.role !== "toolResult") continue;
      const extracted = extractTextFromContent(msg.content);
      if (!extracted) continue;
      if (extracted.text.includes(`${HYGIENE_MARKER} 已裁剪`) || extracted.text.includes(`${HYGIENE_MARKER} 工具输出超限`)) {
        continue;
      }

      const totalBytes = Buffer.byteLength(extracted.text, "utf8");
      const lines = extracted.text.split(/\r?\n/);
      if (totalBytes <= SPILL_BYTE_LIMIT && lines.length <= SPILL_LINE_LIMIT) continue;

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

  pi.on("tool_result", async (event, ctx) => {
    if (event.structuredContent !== undefined) return;
    if ((event.details as any)?.contextHygieneSpilled) return;

    const extracted = extractTextFromContent(event.content);
    if (!extracted) return;
    if (extracted.text.includes(`${HYGIENE_MARKER} 工具输出超限`)) return;

    const cwd = resolveCwd(ctx);
    const { effectiveByteLimit, effectiveLineLimit, headLines, tailLines } = resolveHygieneLimits(
      cwd,
      event.toolName
    );
    const totalBytes = Buffer.byteLength(extracted.text, "utf8");
    const lines = extracted.text.split(/\r?\n/);
    if (totalBytes <= effectiveByteLimit && lines.length <= effectiveLineLimit) return;

    const safeId = sanitizeToolCallId(event.toolCallId);
    const outDir = resolveProjectRuntimeDir(cwd, { defaultSubdir: "tool-outputs" });
    fs.mkdirSync(outDir, { recursive: true });
    const absPath = path.join(outDir, `${safeId}.log`);
    const relPath = path.relative(path.resolve(cwd), absPath).startsWith("..")
      ? absPath.replaceAll("\\", "/")
      : `.equaxis/runtime/tool-outputs/${safeId}.log`;
    fs.writeFileSync(absPath, extracted.text, "utf8");

    const { preview } = buildSpilledPreview(extracted.text, absPath, relPath, headLines, tailLines, event.toolName);
    if (context) {
      services.trace.record(context, "tool_output_spilled", {
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        bytes: totalBytes,
        lines: lines.length,
        relPath
      });
    }

    return {
      content: [{ type: "text" as const, text: preview }, ...extracted.nonTextBlocks],
      details: {
        ...(event.details && typeof event.details === "object" ? event.details : {}),
        contextHygieneSpilled: true,
        spilledOutputPath: absPath,
        spilledRelPath: relPath,
        originalBytes: totalBytes,
        originalLines: lines.length
      },
      isError: event.isError
    };
  });

  pi.on("session_before_compact", async (event, ctx) => {
    const cwd = resolveCwd(ctx);
    const { prunedCount } = pruneOldCompactionOutputs(event.preparation, event.branchEntries, {
      keepRecentTurns: COMPACT_KEEP_RECENT_TURNS,
      cwd
    });
    if (prunedCount > 0 && context) {
      services.trace.record(context, "compact_pruned_tool_outputs", { prunedCount });
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    context = ctx;
    services.configure(ctx.cwd);
    services.status.set(ctx, "equaxis-hygiene", "Hygiene active");
  });

  pi.on("session_shutdown", async () => {
    context = undefined;
  });
}
