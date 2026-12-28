import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { IndexedSessionRecord } from "./session-index.js";
import {
  DEFAULT_MAX_FIRST_MESSAGE_LENGTH,
  DEFAULT_MAX_SEARCH_TEXT_LENGTH,
  clampText
} from "./session-index-fts.js";
import {
  deriveSessionTitleFromMessage,
  isPlaceholderSessionName,
  stripEquaxisControlBlocks
} from "../shared/session-naming.js";

export const FILE_READ_CHUNK_BYTES = 64 * 1024;
/** 单行 JSON.parse 字符上限（512 KB），超长单行（如 base64 图片块）走流式跳读+轻量头部元信息提取 */
const MAX_JSONL_LINE_PARSE_CHARS = 512 * 1024;
/** 超长单行保留的头部预览字符数，用于轻量提取 type/role/timestamp 与前缀正文 */
const OVERSIZED_LINE_HEAD_CHARS = 32 * 1024;
const MAX_DATE_EPOCH_MS = 8.64e15;

function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function safeIsoFromMs(ms: number, fallbackMs: number): string {
  const candidate =
    Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_EPOCH_MS
      ? ms
      : Number.isFinite(fallbackMs) && Math.abs(fallbackMs) <= MAX_DATE_EPOCH_MS
        ? fallbackMs
        : Date.now();
  return new Date(candidate).toISOString();
}

function toValidIsoTimestamp(raw: unknown, fallbackMs: number): string {
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed) && Math.abs(parsed) <= MAX_DATE_EPOCH_MS) {
      return new Date(parsed).toISOString();
    }
  }
  return safeIsoFromMs(fallbackMs, Date.now());
}

interface LineVisitInfo {
  line: string;
  lineIndex: number;
  truncated: boolean;
}

/**
 * 按行同步流式扫描文件，兼容任意大小 .jsonl 且无需一次性将整文件读入单个字符串：
 * - 支持 visitor 返回 `false` 立即早停（如第 0 行非法头直接中止）；
 * - 采用分片数组规避 O(N^2) 字符串拼接；
 * - 单行超过 `maxLineChars`（如 12 MiB base64 图片负载）时切换原始字节 `Buffer.indexOf(0x0a)` 跳读，零解码零堆峰值。
 */
function forEachLineSync(
  filePath: string,
  visitor: (info: LineVisitInfo) => boolean | void,
  options?: {
    readBuffer?: Buffer;
    maxLineChars?: number;
    truncatedHeadChars?: number;
  }
): void {
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = options?.readBuffer ?? Buffer.allocUnsafe(FILE_READ_CHUNK_BYTES);
    const maxLineChars = options?.maxLineChars ?? MAX_JSONL_LINE_PARSE_CHARS;
    const truncatedHeadChars = options?.truncatedHeadChars ?? OVERSIZED_LINE_HEAD_CHARS;
    let decoder = new StringDecoder("utf8");
    let carryParts: string[] = [];
    let carryLen = 0;
    let droppingOversizedLine = false;
    let oversizedHead = "";
    let lineIndex = 0;
    let stopped = false;

    const emitLine = (rawLine: string, truncated: boolean): boolean => {
      const clean = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const keepGoing = visitor({ line: clean, lineIndex, truncated });
      lineIndex += 1;
      if (keepGoing === false) {
        stopped = true;
        return false;
      }
      return true;
    };

    const buildHeadFromCarry = (parts: string[], tail: string): string => {
      const prefix = parts.length === 0 ? "" : parts.length === 1 ? parts[0] : parts.join("");
      if (prefix.length >= truncatedHeadChars) {
        return prefix.slice(0, truncatedHeadChars);
      }
      return prefix + tail.slice(0, Math.max(0, truncatedHeadChars - prefix.length));
    };

    while (!stopped) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;

      const sliceBuf = bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
      let byteOffset = 0;

      while (!stopped && byteOffset < bytesRead) {
        if (droppingOversizedLine) {
          const nlByte = sliceBuf.indexOf(0x0a, byteOffset);
          if (nlByte === -1) {
            byteOffset = bytesRead;
            break;
          }
          const head = oversizedHead;
          oversizedHead = "";
          droppingOversizedLine = false;
          decoder = new StringDecoder("utf8");
          byteOffset = nlByte + 1;
          if (!emitLine(head, true)) break;
          continue;
        }

        const chunk = decoder.write(
          byteOffset === 0 ? sliceBuf : sliceBuf.subarray(byteOffset, bytesRead)
        );
        byteOffset = bytesRead;
        if (!chunk) break;

        let start = 0;
        while (!stopped && start < chunk.length) {
          const nlIdx = chunk.indexOf("\n", start);
          if (nlIdx === -1) {
            const tail = start === 0 ? chunk : chunk.slice(start);
            if (carryLen + tail.length > maxLineChars) {
              oversizedHead = buildHeadFromCarry(carryParts, tail);
              carryParts = [];
              carryLen = 0;
              droppingOversizedLine = true;
            } else {
              carryParts.push(tail);
              carryLen += tail.length;
            }
            break;
          }

          const segment = chunk.slice(start, nlIdx);
          start = nlIdx + 1;
          if (carryLen === 0) {
            if (segment.length > maxLineChars) {
              if (!emitLine(segment.slice(0, truncatedHeadChars), true)) break;
            } else if (!emitLine(segment, false)) {
              break;
            }
          } else {
            const totalLen = carryLen + segment.length;
            const parts = carryParts;
            carryParts = [];
            carryLen = 0;
            if (totalLen > maxLineChars) {
              if (!emitLine(buildHeadFromCarry(parts, segment), true)) break;
            } else {
              parts.push(segment);
              if (!emitLine(parts.join(""), false)) break;
            }
          }
        }
      }
    }

    if (!stopped) {
      if (droppingOversizedLine) {
        emitLine(oversizedHead, true);
      } else {
        const rest = decoder.end();
        if (rest) {
          if (carryLen + rest.length > maxLineChars) {
            emitLine(buildHeadFromCarry(carryParts, rest), true);
            carryParts = [];
            carryLen = 0;
          } else {
            carryParts.push(rest);
            carryLen += rest.length;
          }
        }
        if (carryLen > 0) {
          emitLine(carryParts.length === 1 ? carryParts[0] : carryParts.join(""), false);
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

function extractOversizedLineText(head: string): string {
  const textMatch = head.match(/"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  const contentMatch = textMatch ?? head.match(/"content"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (!contentMatch?.[1]) return "";
  try {
    const decoded = JSON.parse(`"${contentMatch[1]}"`);
    return typeof decoded === "string" ? decoded : "";
  } catch {
    // catch-ok: 超长行截断在转义序列中间时安全放弃文本提取，仍保留计数与时间戳
    return "";
  }
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      const text = (block as { text: string }).text;
      if (text) parts.push(text);
    }
  }
  return parts.join(" ");
}

/**
 * 解析单个 Pi `.jsonl` 会话文件并提取轻量索引记录；对空行、损坏 JSON 行及非法文件保持容错。
 */
export function parsePiSessionFile(
  filePath: string,
  options?: {
    maxFirstMessageLength?: number;
    maxSearchTextLength?: number;
    stats?: fs.Stats;
    trustedStat?: boolean;
    readBuffer?: Buffer;
  }
): IndexedSessionRecord | null {
  const resolvedPath = path.resolve(filePath);
  const maxFirstMessageLength =
    options?.maxFirstMessageLength ?? DEFAULT_MAX_FIRST_MESSAGE_LENGTH;
  const maxSearchTextLength =
    options?.maxSearchTextLength ?? DEFAULT_MAX_SEARCH_TEXT_LENGTH;

  let stats: fs.Stats;
  try {
    if (options?.trustedStat && options.stats) {
      stats = options.stats;
    } else {
      const lstat = fs.lstatSync(resolvedPath);
      if (lstat.isSymbolicLink()) return null;
      stats = options?.stats ?? lstat;
    }
    if (!stats.isFile() || stats.size === 0) return null;
  } catch {
    // catch-ok: 文件不存在或无权限 stat 时按无效会话安全跳过
    return null;
  }

  const state: {
    header: { id: string; cwd: string; timestamp: string } | null;
    invalidHeader: boolean;
    sessionInfoName: string | undefined;
    messageCount: number;
    firstMessage: string;
    lastActivityMs: number | undefined;
    searchChunks: string[];
    searchChunkChars: number;
  } = {
    header: null,
    invalidHeader: false,
    sessionInfoName: undefined,
    messageCount: 0,
    firstMessage: "",
    lastActivityMs: undefined,
    searchChunks: [],
    searchChunkChars: 0
  };

  const appendSearchChunk = (raw: string) => {
    if (state.searchChunkChars >= maxSearchTextLength) return;
    const cleaned = collapseWhitespace(raw);
    if (!cleaned) return;
    const remaining = maxSearchTextLength - state.searchChunkChars;
    const piece = cleaned.length > remaining ? cleaned.slice(0, remaining) : cleaned;
    state.searchChunks.push(piece);
    state.searchChunkChars += piece.length + 1;
  };

  try {
    forEachLineSync(
      resolvedPath,
      ({ line: rawLine, lineIndex: idx, truncated }) => {
        if (state.invalidHeader) return false;
        const line = idx === 0 && rawLine.charCodeAt(0) === 0xfeff ? rawLine.slice(1) : rawLine;
        const trimmed = line.trim();
        if (!trimmed) return;

        if (truncated) {
          if (!state.header) {
            state.invalidHeader = true;
            return false;
          }
          if (!/"type"\s*:\s*"message"/.test(trimmed)) return;
          state.messageCount += 1;
          const roleMatch = trimmed.match(/"role"\s*:\s*"(user|assistant)"/);
          if (!roleMatch) return;
          const role = roleMatch[1];
          const numTsMatch = trimmed.match(/"timestamp"\s*:\s*(\d{10,16})/);
          if (numTsMatch) {
            const parsedNum = Number(numTsMatch[1]);
            if (Number.isFinite(parsedNum) && parsedNum > 0) {
              state.lastActivityMs = Math.max(state.lastActivityMs ?? 0, parsedNum);
            }
          } else {
            const isoTsMatch = trimmed.match(/"timestamp"\s*:\s*"([^"]{8,40})"/);
            if (isoTsMatch) {
              const parsedTs = Date.parse(isoTsMatch[1]);
              if (!Number.isNaN(parsedTs) && parsedTs > 0) {
                state.lastActivityMs = Math.max(state.lastActivityMs ?? 0, parsedTs);
              }
            }
          }
          const needsFirst = !state.firstMessage && role === "user";
          if (needsFirst || state.searchChunkChars < maxSearchTextLength) {
            const extracted = stripEquaxisControlBlocks(extractOversizedLineText(trimmed));
            if (extracted) {
              if (needsFirst) {
                state.firstMessage = clampText(extracted, maxFirstMessageLength);
              }
              appendSearchChunk(extracted);
            }
          }
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          // catch-ok: 损坏或半截写入的 JSON 行直接跳过，保障索引构建不崩
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        const entry = parsed as Record<string, unknown>;

        if (!state.header) {
          if (
            entry.type !== "session" ||
            typeof entry.id !== "string" ||
            !entry.id.trim()
          ) {
            state.invalidHeader = true;
            return false;
          }
          state.header = {
            id: entry.id.trim(),
            cwd: typeof entry.cwd === "string" ? entry.cwd : "",
            timestamp: typeof entry.timestamp === "string" ? entry.timestamp : ""
          };
          return;
        }

        if (entry.type === "session_info") {
          const nextName = typeof entry.name === "string" ? entry.name.trim() : "";
          state.sessionInfoName = nextName || undefined;
          return;
        }

        if (entry.type === "compaction" || entry.type === "branch_summary") {
          if (state.searchChunkChars < maxSearchTextLength && typeof entry.summary === "string") {
            appendSearchChunk(entry.summary);
          }
          return;
        }

        if (entry.type === "custom_message" && entry.display !== false) {
          if (state.searchChunkChars < maxSearchTextLength) {
            const text = extractMessageText(entry.content);
            if (text) appendSearchChunk(text);
          }
          return;
        }

        if (entry.type !== "message") return;
        state.messageCount += 1;

        const message = entry.message;
        if (!message || typeof message !== "object" || Array.isArray(message)) return;
        const msgRec = message as Record<string, unknown>;
        const role = typeof msgRec.role === "string" ? msgRec.role : "";
        if (role !== "user" && role !== "assistant") return;

        const msgTs = msgRec.timestamp;
        if (typeof msgTs === "number" && Number.isFinite(msgTs) && msgTs > 0) {
          state.lastActivityMs = Math.max(state.lastActivityMs ?? 0, msgTs);
        } else if (typeof entry.timestamp === "string") {
          const parsedTs = Date.parse(entry.timestamp);
          if (!Number.isNaN(parsedTs) && parsedTs > 0) {
            state.lastActivityMs = Math.max(state.lastActivityMs ?? 0, parsedTs);
          }
        }

        const needsFirstMessage = !state.firstMessage && role === "user";
        if (!needsFirstMessage && state.searchChunkChars >= maxSearchTextLength) {
          return;
        }

        const normalized = stripEquaxisControlBlocks(extractMessageText(msgRec.content));
        if (!normalized) return;

        if (needsFirstMessage) {
          state.firstMessage = clampText(normalized, maxFirstMessageLength);
        }
        appendSearchChunk(normalized);
      },
      { readBuffer: options?.readBuffer }
    );
  } catch {
    // catch-ok: 流式读取会话文件出现 I/O 错误时按不可解析条目安全跳过
    return null;
  }

  if (state.invalidHeader || !state.header) return null;

  const createdAt = toValidIsoTimestamp(
    state.header.timestamp,
    stats.birthtimeMs > 0 ? stats.birthtimeMs : stats.mtimeMs
  );
  const headerMs = Date.parse(state.header.timestamp);
  const modifiedFallbackMs =
    typeof state.lastActivityMs === "number" && state.lastActivityMs > 0
      ? state.lastActivityMs
      : !Number.isNaN(headerMs)
        ? headerMs
        : stats.mtimeMs;
  const modifiedAt = safeIsoFromMs(modifiedFallbackMs, stats.mtimeMs);

  const explicitName = !isPlaceholderSessionName(state.sessionInfoName, state.header.id)
    ? state.sessionInfoName
    : "";
  const derivedName =
    explicitName ||
    deriveSessionTitleFromMessage(state.firstMessage) ||
    `Session ${state.header.id.slice(0, 8)}`;

  const searchHeadParts = [derivedName, state.header.cwd, state.header.id].filter(Boolean);
  const combinedSearch = collapseWhitespace(
    [...searchHeadParts, ...state.searchChunks].join(" ")
  );
  const searchText = clampText(combinedSearch, maxSearchTextLength);

  return {
    id: state.header.id,
    path: resolvedPath,
    cwd: state.header.cwd,
    name: derivedName,
    firstMessage: state.firstMessage,
    messageCount: state.messageCount,
    createdAt,
    modifiedAt,
    fileSizeBytes: stats.size,
    mtimeMs: stats.mtimeMs,
    searchText
  };
}
