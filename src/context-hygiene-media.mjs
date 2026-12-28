import { createHash } from "node:crypto";
import path from "node:path";

export const HYGIENE_MARKER = "[context-hygiene]";
export const DEFAULT_IMAGE_KEEP_RECENT_TURNS = 2;
export const DEFAULT_IMAGE_TOTAL_BASE64_BYTES = Math.floor(2.2 * 1024 * 1024);
export const DEFAULT_SAFE_PAYLOAD_BYTES = Math.floor(3.2 * 1024 * 1024);
export const DEFAULT_TOOL_CALL_ARGS_MAX_CHARS = 4000;

export const MAX_PREVIEW_LINE_CHARS = 512;
const ANSI_ESCAPE_RE = /\u001B\[[0-9;?]*[ -/]*[@-~]/g;
const SHELL_ERROR_LINE_RE =
  /(?:\b(?:FAIL(?:ED)?|AssertionError|TypeError|SyntaxError|ReferenceError|RangeError|ERR!|Traceback|panic:)\b|\bError:|error\[E\d+\]|\bTS\d{4}:|Command exited with code [1-9]|^✖\s|^--- FAIL:|^E\s{3,}|^test\s+\S+\s+\.\.\.\s+FAILED\b|^thread\s+'.*'\s+panicked|^\s*\d+:\d+\s+error\b|^[#ℹ]\s*(?:fail|cancelled)\s+[1-9]|\b(?:Expected|Received):)/i;
const SHELL_INDEX_EXTRA_RE =
  /(?:\b(?:exit(?:ed)?(?:\s+with)?\s+code|Process completed with exit code)\s+\d+\b|\b(?:ERROR|FATAL|not ok\s+\d+)\b|error\s+TS\d+|^(?:===\s+.+\s+===|#{1,3}\s+\S.*))/i;
const GREP_LINE_RE = /^([A-Za-z]:[^:]+|[^:\s][^:]*?):(\d+):/;
const MAX_SECTION_INDEX_ITEMS = 12;
const MAX_ERROR_HIGHLIGHT_HEAD = 24;
const MAX_ERROR_HIGHLIGHT_TAIL = 24;
const MAX_ERROR_HIGHLIGHT_LINES = MAX_ERROR_HIGHLIGHT_HEAD + MAX_ERROR_HIGHLIGHT_TAIL;

const PRESERVED_ARG_KEYS = new Set([
  "path",
  "filePath",
  "file",
  "targetPath",
  "old_path",
  "new_path",
  "cwd",
  "mode",
  "action",
  "commandName",
  "apply",
  "offset",
  "limit",
  "id",
  "name",
  "scope",
  "kind",
  "toolName"
]);

function safeJsonStringify(value) {
  try {
    const out = JSON.stringify(value);
    if (typeof out === "string") return out;
  } catch {
    // catch-ok: 含 BigInt 或循环引用时改用安全 replacer 序列化，避免体积低估或空原型抛错
    try {
      const seen = new WeakSet();
      const out = JSON.stringify(value, (_key, val) => {
        if (typeof val === "bigint") return `${val.toString()}n`;
        if (val && typeof val === "object") {
          if (seen.has(val)) return "[Circular]";
          seen.add(val);
        }
        return val;
      });
      if (typeof out === "string") return out;
    } catch {
      // catch-ok: 自定义 toJSON 或 getter 抛错时回退安全字符串化
    }
  }
  try {
    return String(value ?? "");
  } catch {
    // catch-ok: Object.create(null) 或自定义 toString/toPrimitive 抛错时回退原型标识
    try {
      return Object.prototype.toString.call(value);
    } catch {
      // catch-ok: Symbol.toStringTag getter 抛错时回退空串，绝不中断裁剪与预算估算
      return "";
    }
  }
}

export function safeSliceHead(text, maxChars) {
  if (typeof text !== "string" || maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

export function safeSliceTail(text, maxChars) {
  if (typeof text !== "string" || maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  if (start < text.length && text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) {
    start += 1;
  }
  return text.slice(start);
}

function truncateHeadTailText(text, headChars, tailChars) {
  if (typeof text !== "string" || text.length <= headChars + tailChars + 64) return text;
  const head = safeSliceHead(text, headChars);
  const tail = safeSliceTail(text, tailChars);
  const omitted = Math.max(0, text.length - head.length - tail.length);
  return `${head}\n...[context-hygiene: truncated ${omitted} of ${text.length} chars]...\n${tail}`;
}

// ---------------------------------------------------------------------------
// 1. 溢写文本清洗、预览与路径命名辅助函数
// ---------------------------------------------------------------------------

/** 剥离 ANSI 颜色码与回车进度条刷新碎片，用于生成高信噪比模型预览（不篡改转储原文）。 */
export function stripAnsiAndProgress(text) {
  return String(text ?? "")
    .replace(ANSI_ESCAPE_RE, "")
    .split(/\r?\n/)
    .map((line) => {
      if (!line.includes("\r")) return line;
      const segments = line.split("\r").filter((s) => s.length > 0);
      return segments.length > 0 ? segments[segments.length - 1] : "";
    })
    .join("\n");
}

/** 将 toolCallId 规范化为安全的单层日志文件名，防止 Windows 非法字符或路径穿越。 */
export function sanitizeToolCallId(toolCallId) {
  const raw = String(toolCallId ?? "").trim();
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+|\.+$/g, "");
  if (cleaned && cleaned !== "." && cleaned !== "..") {
    return cleaned.slice(0, 96);
  }
  const digest = createHash("sha256").update(raw || "unknown").digest("hex").slice(0, 12);
  return `call_${digest}`;
}

/** 为多会话溢写日志生成确定性短 sessionId 前缀，防止不同会话的 call_1 互相覆盖。 */
export function spillSessionPrefix(sessionId) {
  const raw = String(sessionId ?? "").trim();
  if (!raw) return "";
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  return `s_${digest}`;
}

/** 计算溢写日志相对路径；跨盘符或位于工作区外部时安全回退为正斜杠绝对路径。 */
export function resolveSpillRelPath(cwd, absPath, fileName) {
  const resolvedCwd = path.resolve(cwd);
  const rel = path.relative(resolvedCwd, absPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return absPath.replaceAll("\\", "/");
  }
  const norm = rel.replaceAll("\\", "/");
  return norm || `.equaxis/runtime/tool-outputs/${fileName}`;
}

export function clipLongLines(lines, maxLineChars = MAX_PREVIEW_LINE_CHARS) {
  return lines.map((line) =>
    line.length > maxLineChars
      ? `${safeSliceHead(line, maxLineChars)} ...[单行共 ${line.length} 字符，已截取]`
      : line
  );
}

function collapseRepeatedLines(lines, originalLines) {
  const out = [];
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

/** 从被省略的中间输出采用头尾分桶提取关键报错窗口（前 24 + 后 24 行，去重）。 */
export function extractShellErrorHighlights(lines, originalLines, startIdx, endIdxExclusive) {
  if (endIdxExclusive <= startIdx) return [];
  const headPicked = new Set();
  for (let i = startIdx; i < endIdxExclusive && headPicked.size < MAX_ERROR_HIGHLIGHT_HEAD; i += 1) {
    if (!SHELL_ERROR_LINE_RE.test(lines[i])) continue;
    const winStart = Math.max(startIdx, i - 1);
    const winEnd = Math.min(endIdxExclusive - 1, i + 2);
    for (let k = winStart; k <= winEnd && headPicked.size < MAX_ERROR_HIGHLIGHT_HEAD; k += 1) {
      headPicked.add(k);
    }
  }
  const tailPicked = new Set();
  for (let i = endIdxExclusive - 1; i >= startIdx && tailPicked.size < MAX_ERROR_HIGHLIGHT_TAIL; i -= 1) {
    if (!SHELL_ERROR_LINE_RE.test(lines[i])) continue;
    const winStart = Math.max(startIdx, i - 1);
    const winEnd = Math.min(endIdxExclusive - 1, i + 2);
    for (let k = winEnd; k >= winStart && tailPicked.size < MAX_ERROR_HIGHLIGHT_TAIL; k -= 1) {
      if (!headPicked.has(k)) tailPicked.add(k);
    }
  }
  const merged = new Set([...headPicked, ...tailPicked]);
  if (merged.size === 0) return [];
  const sorted = [...merged].sort((a, b) => a - b).slice(0, MAX_ERROR_HIGHLIGHT_LINES);
  return clipLongLines(sorted.map((idx) => `L${originalLines[idx] + 1}: ${lines[idx]}`));
}

function clipIndexSnippet(line, maxChars = 110) {
  const clean = stripAnsiAndProgress(line).replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${safeSliceHead(clean, Math.max(1, maxChars - 3))}...`;
}

function capIndexEntries(entries, maxItems = MAX_SECTION_INDEX_ITEMS) {
  if (entries.length <= maxItems) return entries;
  const headCount = Math.max(1, maxItems - 4);
  const tailCount = maxItems - headCount;
  return [...entries.slice(0, headCount), ...entries.slice(-tailCount)];
}

/** 汇总 grep / grep_batch / find 的命中文件或目录分布，并附带 1-based 原文首尾行号范围。 */
export function summarizeSearchDistribution(lines, originalLines, toolName) {
  if (toolName !== "grep" && toolName !== "grep_batch" && toolName !== "find") return [];
  const stats = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let bucket = "";
    if (toolName === "grep" || toolName === "grep_batch") {
      if ((line.startsWith("=== [") && line.endsWith("===")) || line.startsWith("[grep_batch ") || line === "No matches found") {
        continue;
      }
      const m = line.match(GREP_LINE_RE);
      bucket = m ? m[1] : "";
    } else {
      const normalized = line.replaceAll("\\", "/").replace(/^\.\//, "");
      const parts = normalized.split("/").filter(Boolean);
      bucket = parts.length > 1 ? `${parts[0]}/${parts[1]}` : parts[0] ?? "";
    }
    if (!bucket) continue;
    const origLine = (Array.isArray(originalLines) ? originalLines[i] ?? i : i) + 1;
    const prev = stats.get(bucket);
    if (!prev) {
      stats.set(bucket, { count: 1, minLine: origLine, maxLine: origLine });
    } else {
      prev.count += 1;
      if (origLine < prev.minLine) prev.minLine = origLine;
      if (origLine > prev.maxLine) prev.maxLine = origLine;
    }
  }
  if (stats.size < 2) return [];
  return [...stats.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[1].minLine - b[1].minLine)
    .slice(0, 8)
    .map(([key, stat]) => {
      const range = stat.minLine === stat.maxLine ? `L${stat.minLine}` : `L${stat.minLine}–L${stat.maxLine}`;
      return `  - ${key}: ${stat.count} 条 (${range})`;
    });
}

/**
 * 为被截断的长输出生成基于原文 1-based 行号的节区与错误可定位索引（最多 12 条）。
 */
export function buildSpilledSectionIndex(rawLines, toolName, omitStartLine = 1, omitEndLine = 0) {
  if (!Array.isArray(rawLines) || rawLines.length === 0) return [];
  const anchors = [];

  if (toolName === "grep_batch") {
    const headerIndices = [];
    for (let i = 0; i < rawLines.length; i += 1) {
      if (/^===\s+\[[^\]]+\]\s+.+?\s+===$/.test(rawLines[i].trim())) {
        headerIndices.push(i);
      }
    }
    for (let k = 0; k < headerIndices.length; k += 1) {
      const start0 = headerIndices[k];
      let end0 = k + 1 < headerIndices.length ? headerIndices[k + 1] - 1 : rawLines.length - 1;
      while (end0 > start0 && (!rawLines[end0].trim() || rawLines[end0].trim().startsWith("[grep_batch "))) {
        end0 -= 1;
      }
      const start1 = start0 + 1;
      const end1 = end0 + 1;
      const label = start1 === end1 ? `L${start1}` : `L${start1}–L${end1}`;
      anchors.push(`  - ${label}: ${clipIndexSnippet(rawLines[start0])}`);
    }
    return capIndexEntries(anchors);
  }

  const seenLines = new Set();
  const pushAnchor = (lineNum1, rawLine) => {
    if (seenLines.has(lineNum1)) return;
    const snippet = clipIndexSnippet(rawLine);
    if (!snippet) return;
    seenLines.add(lineNum1);
    anchors.push({ line: lineNum1, formatted: `  - L${lineNum1}: ${snippet}` });
  };

  const scanStart0 = Math.max(0, omitStartLine - 1);
  const scanEnd0 = omitEndLine >= omitStartLine ? Math.min(rawLines.length - 1, omitEndLine - 1) : -1;

  if (toolName === "bash" || toolName === "powershell") {
    for (let i = scanStart0; i <= scanEnd0; i += 1) {
      const clean = stripAnsiAndProgress(rawLines[i]);
      if (SHELL_ERROR_LINE_RE.test(clean) || SHELL_INDEX_EXTRA_RE.test(clean)) {
        pushAnchor(i + 1, clean);
      }
    }
    const tailExitStart0 = Math.max(0, rawLines.length - 20);
    for (let i = tailExitStart0; i < rawLines.length; i += 1) {
      const clean = stripAnsiAndProgress(rawLines[i]);
      if (/\b(?:exit(?:ed)?(?:\s+with)?\s+code|Process completed with exit code)\s+\d+\b/i.test(clean)) {
        pushAnchor(i + 1, clean);
      }
    }
  } else {
    for (let i = scanStart0; i <= scanEnd0; i += 1) {
      const clean = stripAnsiAndProgress(rawLines[i]).trim();
      if (/^(?:#{1,3}\s+\S.*|===\s+.+\s+===)$/.test(clean)) {
        pushAnchor(i + 1, clean);
      }
    }
  }

  anchors.sort((a, b) => a.line - b.line);
  return capIndexEntries(anchors).map((entry) => entry.formatted);
}

export function buildSpilledPreview(text, absPath, relPath, headCount, tailCount, toolName, spillWriteError = "") {
  const startedAt = performance.now();
  const totalBytes = Buffer.byteLength(text, "utf8");
  const rawLines = text.split(/\r?\n/);
  const totalLines = rawLines.length;
  const originalLines = [];
  const cleanedLines = collapseRepeatedLines(stripAnsiAndProgress(text).split(/\r?\n/), originalLines);
  const cleanTotalLines = cleanedLines.length;

  let headLines;
  let tailLines;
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
    middleStart = splitHead;
    middleEnd = cleanTotalLines - splitTail;
  }

  const hintPath = absPath.replaceAll("\\", "/");
  const isMinifiedSingleLine = totalLines <= 3 && totalBytes > 4096;
  const useByteSliceHint = isMinifiedSingleLine || omittedLines === 0;
  const nextOffset = omittedLines > 0 ? originalLines[headLines.length] + 1 : 1;
  const readContinuationHint = useByteSliceHint
    ? `[提示：检测到${isMinifiedSingleLine ? "超长单行文本" : "单行超长被截断（无中间省略行）"}（共 ${totalLines} 行 / ${totalBytes} 字节），请使用 bash 配合 node/jq/rg 对完整转储文件 "${hintPath}" 按字段或字节切片检索，避免直接 read 触发重复截断与溢写循环。]`
    : `[提示：如需查阅省略的中间内容，请使用 read({ path: "${hintPath}", offset: ${nextOffset}, limit: 200 }) 分段读取。]` +
      (toolName === "read"
        ? " 若目标为工作区源码文件，建议直接对原文件传入 offset 与 limit 参数分段读取。"
        : "");

  const isShellTool = toolName === "bash" || toolName === "powershell";
  const errorHighlights = isShellTool ? extractShellErrorHighlights(cleanedLines, originalLines, middleStart, middleEnd) : [];
  const searchSummary = summarizeSearchDistribution(cleanedLines, originalLines, toolName);
  const omitStartLine = omittedLines > 0 && middleStart < originalLines.length ? originalLines[middleStart] + 1 : 1;
  const omitEndLine = omittedLines > 0 && middleEnd > middleStart && middleEnd - 1 < originalLines.length ? originalLines[middleEnd - 1] + 1 : 0;
  const sectionIndex = buildSpilledSectionIndex(rawLines, toolName, omitStartLine, omitEndLine);

  const notice = spillWriteError
    ? `${HYGIENE_MARKER} 工具输出超限（共 ${totalLines} 行 / ${totalBytes} 字节，已省略中间 ${omittedLines} 行），完整原文转储失败（${spillWriteError}），已回退为受限头尾预览以保护上下文预算。`
    : `${HYGIENE_MARKER} 工具输出超限（共 ${totalLines} 行 / ${totalBytes} 字节，已省略中间 ${omittedLines} 行），完整原文已转储至:\n` +
      `完整路径: ${absPath}\n相对路径: ${relPath}\n${readContinuationHint}`;

  const sections = [headLines.join("\n")];
  if (errorHighlights.length > 0) {
    sections.push(`--- [关键报错/异常摘录（取自省略段，共 ${errorHighlights.length} 行）] ---\n${errorHighlights.join("\n")}`);
  }
  if (searchSummary.length > 0) {
    sections.push(`--- [命中分布 Top-${searchSummary.length}] ---\n${searchSummary.join("\n")}`);
  }
  if (sectionIndex.length > 0) {
    sections.push(`--- [可定位索引（用于按行回读原文，共 ${sectionIndex.length} 项）] ---\n${sectionIndex.join("\n")}`);
  }
  sections.push(notice);
  if (tailLines.length > 0) {
    sections.push(tailLines.join("\n"));
  }
  const preview = sections.join("\n\n");
  return {
    preview,
    totalBytes,
    totalLines,
    previewBytes: Buffer.byteLength(preview, "utf8"),
    indexEntries: sectionIndex.length,
    errorHighlightCount: errorHighlights.length,
    elapsedMs: Number((performance.now() - startedAt).toFixed(2))
  };
}

// ---------------------------------------------------------------------------
// 2. 多模态图片识别、旧图投影淘汰与压缩摘要防爆
// ---------------------------------------------------------------------------

export function isImageBlock(block) {
  if (!block || typeof block !== "object") return false;
  return block.type === "image" || block.type === "image_url";
}

export function inspectImageBlock(block) {
  if (!isImageBlock(block)) return null;
  let data = "";
  let mimeType = "";
  if (typeof block.data === "string") {
    data = block.data;
    mimeType =
      typeof block.mimeType === "string"
        ? block.mimeType
        : typeof block.mediaType === "string"
          ? block.mediaType
          : "";
  } else if (block.source && typeof block.source === "object" && typeof block.source.data === "string") {
    data = block.source.data;
    mimeType =
      typeof block.source.media_type === "string"
        ? block.source.media_type
        : typeof block.source.mimeType === "string"
          ? block.source.mimeType
          : "";
  } else {
    const url =
      typeof block.url === "string"
        ? block.url
        : typeof block.image_url === "string"
          ? block.image_url
          : typeof block.image_url?.url === "string"
            ? block.image_url.url
            : "";
    const match = url.match(/^data:([^;,]+)?;base64,(.*)$/is);
    if (match) {
      mimeType = match[1] || "";
      data = match[2] || "";
    } else {
      data = url;
    }
  }
  return {
    mimeType: mimeType || "image/unknown",
    base64Bytes: Buffer.byteLength(data, "utf8")
  };
}

export function collectToolCallMetadata(messages) {
  const meta = new Map();
  if (!Array.isArray(messages)) return meta;
  for (const msg of messages) {
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!block || (block.type !== "toolCall" && block.type !== "tool_use")) continue;
      const id = typeof block.id === "string" ? block.id : "";
      if (!id) continue;
      const args = block.arguments ?? block.input;
      const rawPath =
        typeof args?.path === "string"
          ? args.path
          : typeof args?.filePath === "string"
            ? args.filePath
            : typeof args?.file === "string"
              ? args.file
              : typeof args?.targetPath === "string"
                ? args.targetPath
                : "";
      meta.set(id, {
        toolName: typeof block.name === "string" ? block.name : "unknown",
        filePath: rawPath.trim()
      });
    }
  }
  return meta;
}

export function resolveToolResultFilePath(msg, toolCallMeta) {
  const fromCall = toolCallMeta?.get(msg?.toolCallId)?.filePath;
  if (fromCall) return fromCall;
  const details = msg?.details;
  if (typeof details?.path === "string" && details.path.trim()) return details.path.trim();
  if (typeof details?.filePath === "string" && details.filePath.trim()) return details.filePath.trim();
  if (typeof msg?.input?.path === "string" && msg.input.path.trim()) return msg.input.path.trim();
  return "";
}

export function formatEvictedImagePlaceholder({
  role = "toolResult",
  toolName = "unknown",
  filePath = "",
  mimeType = "image/unknown",
  base64Bytes = 0,
  reason = "stale_turn",
  forCompaction = false
} = {}) {
  const normPath = typeof filePath === "string" && filePath.trim() ? filePath.trim().replaceAll("\\", "/") : "";
  const approxKiB = (base64Bytes / 1024).toFixed(1);
  if (role !== "toolResult") {
    const parts = [
      `role=${role}`,
      `mime=${mimeType || "image/unknown"}`,
      `bytes=${base64Bytes} (~${approxKiB} KiB)`,
      ...(reason ? [`reason=${reason}`] : [])
    ];
    const prefix = forCompaction
      ? `${HYGIENE_MARKER} 已裁剪压缩摘要中的历史消息图片占位`
      : `${HYGIENE_MARKER} 已淘汰历史消息图片占位`;
    return `${prefix} (${parts.join(", ")})。`;
  }
  const parts = [
    `tool=${toolName || "unknown"}`,
    ...(normPath ? [`path=${normPath}`] : []),
    `mime=${mimeType || "image/unknown"}`,
    `bytes=${base64Bytes} (~${approxKiB} KiB)`,
    ...(reason ? [`reason=${reason}`] : [])
  ];
  const hint = normPath
    ? `如需复查图像细节，请重新调用 read({ path: "${normPath}" }) 读取。`
    : "如需复查图像细节，请重新调用 read 或对应工具获取。";
  const prefix = forCompaction
    ? `${HYGIENE_MARKER} 已裁剪压缩摘要中的历史工具图片占位`
    : `${HYGIENE_MARKER} 已淘汰历史工具图片占位`;
  return `${prefix} (${parts.join(", ")})。${hint}`;
}

export function sanitizeNonTextBlocksForCompaction(nonTextBlocks, { toolName = "unknown", filePath = "" } = {}) {
  if (!Array.isArray(nonTextBlocks) || nonTextBlocks.length === 0) return { blocks: [], replacedImages: 0 };
  let replacedImages = 0;
  const blocks = nonTextBlocks.map((block) => {
    const info = inspectImageBlock(block);
    if (!info) return block;
    replacedImages += 1;
    return {
      type: "text",
      text: formatEvictedImagePlaceholder({
        toolName,
        filePath,
        mimeType: info.mimeType,
        base64Bytes: info.base64Bytes,
        reason: "compaction",
        forCompaction: true
      })
    };
  });
  return { blocks, replacedImages };
}

function assistantHasToolCall(msg) {
  return Array.isArray(msg?.content) && msg.content.some((b) => b && (b.type === "toolCall" || b.type === "tool_use"));
}

/**
 * 在 context 钩子发给模型前，按轮次 + 总 base64 字节预算淘汰历史 toolResult 图片块。
 * 绝不改写原消息对象或磁盘会话历史；无淘汰时原样返回输入数组引用。
 */
export function projectMultimodalContext(
  messages,
  {
    keepRecentTurns = DEFAULT_IMAGE_KEEP_RECENT_TURNS,
    maxImageBase64Bytes = DEFAULT_IMAGE_TOTAL_BASE64_BYTES
  } = {}
) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { messages, evictedCount: 0, evictedBytes: 0, keptImageCount: 0, keptImageBytes: 0 };
  }

  let hasAnyToolImage = false;
  for (const msg of messages) {
    if (msg?.role === "toolResult" && Array.isArray(msg.content) && msg.content.some(isImageBlock)) {
      hasAnyToolImage = true;
      break;
    }
  }
  if (!hasAnyToolImage) {
    return { messages, evictedCount: 0, evictedBytes: 0, keptImageCount: 0, keptImageBytes: 0 };
  }

  const effectiveKeepTurns = Math.max(1, Number(keepRecentTurns) || DEFAULT_IMAGE_KEEP_RECENT_TURNS);
  const effectiveBudgetBytes = Math.max(0, Number.isFinite(maxImageBase64Bytes) ? maxImageBase64Bytes : DEFAULT_IMAGE_TOTAL_BASE64_BYTES);

  // 统计非 toolResult（如用户上传）保留图片占用的字节数，纳入剩余工具图片预算，防止 user+tool 叠加冲穿 4 MB 网关上限
  let preservedNonToolImageBytes = 0;
  for (const msg of messages) {
    if (!msg || msg.role === "toolResult" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      const info = inspectImageBlock(block);
      if (info) preservedNonToolImageBytes += info.base64Bytes;
    }
  }
  const toolImageBudgetBytes = Math.max(0, effectiveBudgetBytes - preservedNonToolImageBytes);

  // 划分用户/工具回合：每次 user 发言开启新回合；同一 user 轮内已出现 toolResult 后，下一条发起 toolCall 的 assistant 开启新工具回合
  const rounds = new Array(messages.length);
  let round = -1;
  let hasToolResultInRound = false;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg?.role === "user") {
      round += 1;
      hasToolResultInRound = false;
    } else if (msg?.role === "assistant") {
      if (round === -1) round = 0;
      else if (hasToolResultInRound && assistantHasToolCall(msg)) {
        round += 1;
        hasToolResultInRound = false;
      }
    } else if (msg?.role === "toolResult") {
      if (round === -1) round = 0;
      hasToolResultInRound = true;
    }
    rounds[i] = Math.max(0, round);
  }
  const maxRound = rounds[rounds.length - 1] ?? 0;
  const minKeepRound = Math.max(0, maxRound - effectiveKeepTurns + 1);

  const toolCallMeta = collectToolCallMetadata(messages);
  const replacements = new Map();
  let evictedCount = 0;
  let evictedBytes = 0;
  let keptImageCount = 0;
  let keptImageBytes = 0;

  // 从最新到最旧扫描：优先保留最近回合内且在总 base64 预算内的图片
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== "toolResult" || !Array.isArray(msg.content)) continue;
    let msgChanged = false;
    const nextContent = msg.content.slice();
    const filePath = resolveToolResultFilePath(msg, toolCallMeta);
    const toolName = String(msg.toolName ?? toolCallMeta.get(msg.toolCallId)?.toolName ?? "unknown");

    for (let j = nextContent.length - 1; j >= 0; j -= 1) {
      const info = inspectImageBlock(nextContent[j]);
      if (!info) continue;
      let evictReason = "";
      if (rounds[i] < minKeepRound) {
        evictReason = "stale_turn";
      } else if (keptImageBytes + info.base64Bytes > toolImageBudgetBytes) {
        evictReason = "budget_exceeded";
      }

      if (evictReason) {
        nextContent[j] = {
          type: "text",
          text: formatEvictedImagePlaceholder({
            toolName,
            filePath,
            mimeType: info.mimeType,
            base64Bytes: info.base64Bytes,
            reason: evictReason,
            forCompaction: false
          })
        };
        msgChanged = true;
        evictedCount += 1;
        evictedBytes += info.base64Bytes;
      } else {
        keptImageCount += 1;
        keptImageBytes += info.base64Bytes;
      }
    }

    if (msgChanged) {
      replacements.set(i, { ...msg, content: nextContent });
    }
  }

  if (evictedCount === 0) {
    return { messages, evictedCount: 0, evictedBytes: 0, keptImageCount, keptImageBytes };
  }

  const nextMessages = messages.map((msg, idx) => replacements.get(idx) ?? msg);
  return { messages: nextMessages, evictedCount, evictedBytes, keptImageCount, keptImageBytes };
}

const MAX_PATH_ITEM_CHARS = 256;

function capPathString(value, maxChars = MAX_PATH_ITEM_CHARS) {
  if (typeof value !== "string" || value.length <= maxChars) return value;
  const keep = Math.max(16, maxChars - 16);
  return `${safeSliceHead(value, keep)}...[truncated]`;
}

function capStringArray(arr, maxItems, maxItemChars = MAX_PATH_ITEM_CHARS) {
  const capped = arr.slice(0, maxItems).map((item) =>
    typeof item === "string" ? capPathString(item, maxItemChars) : shrinkArgValue(item, 120, 80, 2)
  );
  if (arr.length > maxItems) {
    capped.push(`...[context-hygiene: ${arr.length - maxItems} more items omitted]`);
  }
  return capped;
}

function capExpectedHashes(obj, maxEntries) {
  const entries = Object.entries(obj);
  const out = {};
  for (const [k, v] of entries.slice(0, maxEntries)) {
    out[capPathString(k, MAX_PATH_ITEM_CHARS)] = typeof v === "string" ? safeSliceHead(v, 128) : v;
  }
  if (entries.length > maxEntries) {
    out._omittedEntries = entries.length - maxEntries;
  }
  return out;
}

function shrinkArgValue(value, headChars, tailChars, depth = 0) {
  if (typeof value === "string") {
    return truncateHeadTailText(value, headChars, tailChars);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= 4) {
    return "[context-hygiene: nested value omitted]";
  }
  if (Array.isArray(value)) {
    const maxItems = depth === 0 ? 8 : 4;
    const shrunk = value
      .slice(0, maxItems)
      .map((item) => shrinkArgValue(item, Math.max(120, Math.floor(headChars / 2)), Math.max(80, Math.floor(tailChars / 2)), depth + 1));
    if (value.length > maxItems) {
      shrunk.push(`...[context-hygiene: ${value.length - maxItems} more items omitted]`);
    }
    return shrunk;
  }
  const out = {};
  const entries = Object.entries(value);
  const maxKeys = depth === 0 ? 32 : 16;
  for (const [k, v] of entries.slice(0, maxKeys)) {
    const safeKey = capPathString(k, 128);
    if (PRESERVED_ARG_KEYS.has(k) && (typeof v === "string" ? v.length <= MAX_PATH_ITEM_CHARS : typeof v !== "object")) {
      out[safeKey] = v;
    } else if (k === "paths" && Array.isArray(v)) {
      out[safeKey] = capStringArray(v, 24);
    } else if (k === "expectedHashes" && v && typeof v === "object" && !Array.isArray(v)) {
      out[safeKey] = capExpectedHashes(v, 24);
    } else {
      out[safeKey] = shrinkArgValue(v, headChars, tailChars, depth + 1);
    }
  }
  if (entries.length > maxKeys) {
    out._omittedKeys = entries.length - maxKeys;
  }
  return out;
}

function shrinkMultiEditFiles(files, editHead, editTail, maxDetailedFiles = 12, maxTotalFiles = 24) {
  const capped = files.slice(0, maxTotalFiles).map((entry, idx) => {
    if (!entry || typeof entry !== "object") return entry;
    const filePath = typeof entry.path === "string" ? capPathString(entry.path) : undefined;
    const edits = Array.isArray(entry.edits) ? entry.edits : [];
    if (idx >= maxDetailedFiles) {
      return {
        ...(filePath ? { path: filePath } : {}),
        editCount: edits.length,
        _truncated: true
      };
    }
    const shrunkEdits = edits.slice(0, 3).map((ed) => {
      if (!ed || typeof ed !== "object") return ed;
      const copy = {};
      for (const [k, v] of Object.entries(ed)) {
        copy[k] = typeof v === "string" ? truncateHeadTailText(v, editHead, editTail) : v;
      }
      return copy;
    });
    if (edits.length > 3) {
      shrunkEdits.push({ _omittedEdits: edits.length - 3 });
    }
    return {
      ...(filePath ? { path: filePath } : {}),
      edits: shrunkEdits,
      ...(edits.length > 3 ? { totalEdits: edits.length } : {})
    };
  });
  if (files.length > maxTotalFiles) {
    capped.push({ _omittedFiles: files.length - maxTotalFiles });
  }
  return capped;
}

function fitPreviewWithinBudget(baseObj, serialized, maxChars) {
  const baseLen = safeJsonStringify(baseObj).length;
  const remaining = maxChars - baseLen - 24;
  if (remaining < 48) return baseObj;
  const markerReserve = 76;
  const headChars = Math.max(16, Math.floor((remaining - markerReserve) * 0.55));
  const tailChars = Math.max(8, Math.floor((remaining - markerReserve) * 0.3));
  let preview =
    remaining > markerReserve + 32
      ? truncateHeadTailText(serialized, headChars, tailChars)
      : safeSliceHead(serialized, Math.max(16, remaining - 16));
  let candidate = { ...baseObj, _preview: preview };
  while (safeJsonStringify(candidate).length > maxChars && preview.length > 16) {
    preview = safeSliceHead(preview, Math.floor(preview.length * 0.65));
    candidate = { ...baseObj, _preview: preview };
  }
  return safeJsonStringify(candidate).length <= maxChars ? candidate : baseObj;
}

/**
 * 对压缩摘要源中巨型 assistant toolCall.arguments 在副本上做头尾截断，保留 path 等关键元信息，并严格受 maxChars 封顶。
 * 绝不修改原 args 对象。
 */
export function truncateToolCallArguments(toolName, args, maxChars = DEFAULT_TOOL_CALL_ARGS_MAX_CHARS) {
  if (args === null || args === undefined) return null;
  const effectiveMax = Math.max(64, Math.floor(Number(maxChars) || DEFAULT_TOOL_CALL_ARGS_MAX_CHARS));
  const serialized = safeJsonStringify(args);
  if (serialized.length <= effectiveMax) return null;

  if (typeof args === "string") {
    const markerReserve = 80;
    const avail = Math.max(16, effectiveMax - markerReserve);
    let next =
      effectiveMax > markerReserve + 32
        ? truncateHeadTailText(args, Math.floor(avail * 0.6), Math.floor(avail * 0.35))
        : safeSliceHead(args, effectiveMax);
    while (safeJsonStringify(next).length > effectiveMax && next.length > 0) {
      const nextLen = Math.max(0, Math.floor(next.length * 0.65));
      next = nextLen === next.length ? safeSliceHead(next, next.length - 1) : safeSliceHead(args, nextLen);
    }
    return { truncated: true, arguments: next, originalChars: serialized.length, finalChars: safeJsonStringify(next).length };
  }
  if (typeof args !== "object" || Array.isArray(args)) {
    let shrunk = shrinkArgValue(args, 400, 240, 0);
    let len = safeJsonStringify(shrunk).length;
    if (len > effectiveMax) {
      shrunk = fitPreviewWithinBudget({ _truncated: true, _originalChars: serialized.length }, serialized, effectiveMax);
      len = safeJsonStringify(shrunk).length;
    }
    return { truncated: true, arguments: shrunk, originalChars: serialized.length, finalChars: len };
  }

  const buildPass = (headChars, tailChars, maxFiles, maxTotalFiles) => {
    const out = {};
    const entries = Object.entries(args);
    const maxKeys = 32;
    for (const [k, v] of entries.slice(0, maxKeys)) {
      const safeKey = capPathString(k, 128);
      if (PRESERVED_ARG_KEYS.has(k) && (typeof v === "string" ? v.length <= MAX_PATH_ITEM_CHARS : typeof v !== "object")) {
        out[safeKey] = v;
      } else if (k === "files" && Array.isArray(v)) {
        out[safeKey] = shrinkMultiEditFiles(
          v,
          Math.max(80, Math.floor(headChars / 2)),
          Math.max(60, Math.floor(tailChars / 2)),
          maxFiles,
          maxTotalFiles
        );
      } else if (k === "paths" && Array.isArray(v)) {
        out[safeKey] = capStringArray(v, maxTotalFiles);
      } else if (k === "expectedHashes" && v && typeof v === "object" && !Array.isArray(v)) {
        out[safeKey] = capExpectedHashes(v, maxTotalFiles);
      } else {
        out[safeKey] = shrinkArgValue(v, headChars, tailChars, 1);
      }
    }
    if (entries.length > maxKeys) {
      out._omittedKeys = entries.length - maxKeys;
    }
    return out;
  };

  let candidate = buildPass(600, 400, 12, 24);
  let candidateLen = safeJsonStringify(candidate).length;
  if (candidateLen > effectiveMax) {
    candidate = buildPass(200, 120, 6, 12);
    candidateLen = safeJsonStringify(candidate).length;
  }
  if (candidateLen > effectiveMax) {
    const fallback = { _truncated: true, _originalChars: serialized.length };
    for (const key of ["path", "filePath", "cwd", "mode", "action", "apply"]) {
      if (args[key] !== undefined && typeof args[key] !== "object") {
        const val = typeof args[key] === "string" ? capPathString(args[key]) : args[key];
        const next = { ...fallback, [key]: val };
        if (safeJsonStringify(next).length <= effectiveMax - 48) {
          fallback[key] = val;
        }
      }
    }
    if (Array.isArray(args.paths)) {
      const cappedPaths = capStringArray(args.paths, 12, 160);
      if (safeJsonStringify({ ...fallback, paths: cappedPaths }).length <= effectiveMax - 48) {
        fallback.paths = cappedPaths;
      }
    }
    if (Array.isArray(args.files)) {
      const cappedFiles = args.files
        .slice(0, 12)
        .map((f) => (f && typeof f === "object" && typeof f.path === "string" ? { path: capPathString(f.path, 160) } : null))
        .filter(Boolean);
      if (cappedFiles.length > 0 && safeJsonStringify({ ...fallback, files: cappedFiles }).length <= effectiveMax - 48) {
        fallback.files = cappedFiles;
      }
    }
    candidate = fitPreviewWithinBudget(fallback, serialized, effectiveMax);
    candidateLen = safeJsonStringify(candidate).length;
    if (candidateLen > effectiveMax) {
      candidate = { _truncated: true, _originalChars: serialized.length };
      candidateLen = safeJsonStringify(candidate).length;
    }
  }

  return {
    truncated: true,
    arguments: candidate,
    originalChars: serialized.length,
    finalChars: candidateLen
  };
}

/**
 * 清理压缩准备数组（messagesToSummarize / turnPrefixMessages）中的：
 * 1) 所有 toolResult / user / custom / assistant 图片块 -> 替换为轻量文本占位（防 4 MB 网关爆包）；
 * 2) 所有超过 maxToolCallArgChars 的 assistant toolCall 参数 -> 副本头尾截断（保留 path 等元信息）。
 * 绝不原地修改原消息对象。
 */
export function sanitizeCompactionArray(
  arr,
  toolCallMeta,
  { maxToolCallArgChars = DEFAULT_TOOL_CALL_ARGS_MAX_CHARS } = {}
) {
  let prunedImages = 0;
  let prunedToolCalls = 0;
  if (!Array.isArray(arr) || arr.length === 0) return { prunedImages, prunedToolCalls };

  for (let i = 0; i < arr.length; i += 1) {
    const msg = arr[i];
    if (!msg || !Array.isArray(msg.content)) continue;

    if (msg.role === "toolResult" && msg.content.some(isImageBlock)) {
      const filePath = resolveToolResultFilePath(msg, toolCallMeta);
      const toolName = String(msg.toolName ?? toolCallMeta?.get(msg.toolCallId)?.toolName ?? "unknown");
      let replacedHere = 0;
      const nextContent = msg.content.map((block) => {
        const info = inspectImageBlock(block);
        if (!info) return block;
        replacedHere += 1;
        return {
          type: "text",
          text: formatEvictedImagePlaceholder({
            role: "toolResult",
            toolName,
            filePath,
            mimeType: info.mimeType,
            base64Bytes: info.base64Bytes,
            reason: "compaction",
            forCompaction: true
          })
        };
      });
      if (replacedHere > 0) {
        arr[i] = { ...msg, content: nextContent };
        prunedImages += replacedHere;
      }
      continue;
    }

    if ((msg.role === "user" || msg.role === "custom") && msg.content.some(isImageBlock)) {
      let replacedHere = 0;
      const nextContent = msg.content.map((block) => {
        const info = inspectImageBlock(block);
        if (!info) return block;
        replacedHere += 1;
        return {
          type: "text",
          text: formatEvictedImagePlaceholder({
            role: msg.role,
            mimeType: info.mimeType,
            base64Bytes: info.base64Bytes,
            reason: "compaction",
            forCompaction: true
          })
        };
      });
      if (replacedHere > 0) {
        arr[i] = { ...msg, content: nextContent };
        prunedImages += replacedHere;
      }
      continue;
    }

    if (msg.role === "assistant") {
      let msgMutated = false;
      const nextContent = msg.content.map((block) => {
        if (!block) return block;
        const imgInfo = inspectImageBlock(block);
        if (imgInfo) {
          msgMutated = true;
          prunedImages += 1;
          return {
            type: "text",
            text: formatEvictedImagePlaceholder({
              role: "assistant",
              mimeType: imgInfo.mimeType,
              base64Bytes: imgInfo.base64Bytes,
              reason: "compaction",
              forCompaction: true
            })
          };
        }
        if (block.type !== "toolCall" && block.type !== "tool_use") return block;
        const field = block.type === "toolCall" ? "arguments" : "input";
        const shrunk = truncateToolCallArguments(String(block.name ?? "unknown"), block[field], maxToolCallArgChars);
        if (!shrunk) return block;
        msgMutated = true;
        prunedToolCalls += 1;
        return { ...block, [field]: shrunk.arguments };
      });
      if (msgMutated) {
        arr[i] = { ...msg, content: nextContent };
      }
    }
  }

  return { prunedImages, prunedToolCalls };
}

/**
 * 估算待发送给模型的投影消息总字节数（包含文本、base64 图片、工具调用参数与摘要）。
 */
export function estimateMessagesPayloadBytes(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  let total = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    total += 64;
    if (typeof msg.content === "string") {
      total += Buffer.byteLength(msg.content, "utf8");
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string") {
          total += Buffer.byteLength(block.text, "utf8");
        } else if (block.type === "thinking" && typeof block.thinking === "string") {
          total += Buffer.byteLength(block.thinking, "utf8");
        } else if (isImageBlock(block)) {
          total += inspectImageBlock(block)?.base64Bytes ?? 0;
        } else if (block.type === "toolCall" || block.type === "tool_use") {
          total += Buffer.byteLength(String(block.name ?? ""), "utf8");
          total += Buffer.byteLength(safeJsonStringify(block.arguments ?? block.input ?? {}), "utf8");
        } else {
          total += Buffer.byteLength(safeJsonStringify(block), "utf8");
        }
      }
    }
    if (typeof msg.summary === "string") {
      total += Buffer.byteLength(msg.summary, "utf8");
    }
    if (typeof msg.command === "string") {
      total += Buffer.byteLength(msg.command, "utf8");
    }
    if (typeof msg.output === "string") {
      total += Buffer.byteLength(msg.output, "utf8");
    }
  }
  return total;
}
