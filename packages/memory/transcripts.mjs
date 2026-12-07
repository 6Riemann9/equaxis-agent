import fs from "node:fs";
import path from "node:path";
import { MEMORY_LIMITS } from "#protocol/memory-port";
import { redactSecretText } from "./secrets.mjs";

const DEFAULT_MAX_TRANSCRIPT_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_ARCHIVE_FILES = 3;
const DEFAULT_MAX_TAIL_READ_BYTES = 512 * 1024;

function sanitizeSessionId(sessionId) {
  const cleaned = String(sessionId ?? "default")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return cleaned || "default";
}

function archivePathForSession(filePath, index) {
  // 使用 `.jsonl.<n>` 归档命名（不以 `.jsonl` 结尾），防止 listTranscriptSessions 将归档重复计为新会话
  return `${filePath}.${index}`;
}

function rotateTranscriptIfNeeded(filePath, incomingBytes, maxFileBytes, maxArchives) {
  if (!fs.existsSync(filePath)) return;
  let currentBytes = 0;
  try {
    currentBytes = fs.statSync(filePath).size;
  } catch {
    return;
  }
  if (currentBytes === 0 || currentBytes + incomingBytes <= maxFileBytes) return;

  for (let idx = maxArchives; idx >= 1; idx -= 1) {
    const dst = archivePathForSession(filePath, idx);
    const src = idx === 1 ? filePath : archivePathForSession(filePath, idx - 1);
    try {
      if (fs.existsSync(dst)) fs.rmSync(dst, { force: true });
      if (fs.existsSync(src)) fs.renameSync(src, dst);
    } catch {
      // catch-ok: 多进程并发轮转日志归档冲突时不阻塞新轮次追加写入
    }
  }
}

/**
 * Layer 1（Ground Truth）：将每轮交互脱敏截断后追加写入 `transcripts/<sessionId>.jsonl`，
 * 并对单会话日志文件实施体积上限轮转保护。
 */
export function appendTranscriptTurn(
  memoryRoot,
  {
    sessionId = "default",
    userPrompt = "",
    assistantSummary = "",
    toolsUsed = [],
    timestamp = new Date().toISOString(),
    maxChars = MEMORY_LIMITS.MAX_TRANSCRIPT_CHARS,
    maxFileBytes = DEFAULT_MAX_TRANSCRIPT_FILE_BYTES,
    maxArchives = DEFAULT_MAX_ARCHIVE_FILES
  } = {}
) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  const transcriptsDir = path.join(resolvedRoot, "transcripts");
  fs.mkdirSync(transcriptsDir, { recursive: true });

  const safeId = sanitizeSessionId(sessionId);
  const filePath = path.join(transcriptsDir, `${safeId}.jsonl`);
  const cap = Math.max(256, Number(maxChars) || MEMORY_LIMITS.MAX_TRANSCRIPT_CHARS);
  const byteLimit =
    Number.isInteger(maxFileBytes) && maxFileBytes >= 512
      ? maxFileBytes
      : DEFAULT_MAX_TRANSCRIPT_FILE_BYTES;
  const archiveCount =
    Number.isInteger(maxArchives) && maxArchives >= 1
      ? maxArchives
      : DEFAULT_MAX_ARCHIVE_FILES;

  const cleanUser = redactSecretText(String(userPrompt ?? "")).slice(0, cap);
  const cleanAssistant = redactSecretText(String(assistantSummary ?? "")).slice(0, cap);
  const cleanTools = Array.isArray(toolsUsed)
    ? [...new Set(toolsUsed.map((name) => String(name ?? "").trim()).filter(Boolean))].slice(0, 50)
    : [];

  const entry = {
    timestamp: String(timestamp || new Date().toISOString()),
    sessionId: safeId,
    userPrompt: cleanUser,
    assistantSummary: cleanAssistant,
    toolsUsed: cleanTools
  };

  const line = `${JSON.stringify(entry)}\n`;
  rotateTranscriptIfNeeded(filePath, Buffer.byteLength(line, "utf8"), byteLimit, archiveCount);
  fs.appendFileSync(filePath, line, "utf8");
  return { ok: true, sessionId: safeId, filePath };
}

/**
 * 纯只读列举 `transcripts/` 下的会话日志文件并统计超过 sinceMs 的新会话数。
 */
export function listTranscriptSessions(memoryRoot, { sinceMs = 0 } = {}) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  const transcriptsDir = path.join(resolvedRoot, "transcripts");
  if (!fs.existsSync(transcriptsDir)) {
    return { sessions: [], newSessionsCount: 0 };
  }

  let entries;
  try {
    entries = fs.readdirSync(transcriptsDir, { withFileTypes: true });
  } catch {
    return { sessions: [], newSessionsCount: 0 };
  }

  const sessions = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl") || entry.name.startsWith(".")) continue;
    const filePath = path.join(transcriptsDir, entry.name);
    try {
      const stat = fs.statSync(filePath);
      sessions.push({
        sessionId: entry.name.slice(0, -".jsonl".length),
        filePath,
        mtimeMs: stat.mtimeMs,
        sizeBytes: stat.size
      });
    } catch {
      // catch-ok: 扫描目录过程中个别日志文件被清理或无权限读取 stat 时跳过
    }
  }

  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs || a.sessionId.localeCompare(b.sessionId));
  const threshold = Number(sinceMs) || 0;
  const newSessionsCount = sessions.filter((s) => s.mtimeMs > threshold).length;
  return { sessions, newSessionsCount };
}

function readTailUtf8(filePath, sizeBytes, maxTailBytes) {
  if (sizeBytes <= maxTailBytes) {
    return { raw: fs.readFileSync(filePath, "utf8"), sliced: false };
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const start = Math.max(0, sizeBytes - maxTailBytes);
    const len = sizeBytes - start;
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    const chunk = buf.subarray(0, bytesRead);
    const firstNl = chunk.indexOf(0x0a);
    const cleanBuf = firstNl !== -1 ? chunk.subarray(firstNl + 1) : chunk;
    return { raw: cleanBuf.toString("utf8"), sliced: true };
  } finally {
    fs.closeSync(fd);
  }
}

function parseTurnLines(raw) {
  const turns = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") turns.push(parsed);
    } catch {
      // catch-ok: JSONL 容错解析单行，跳过半写入或损坏记录
    }
  }
  return turns;
}

/**
 * 纯只读读取近期会话交互记录摘要（从末尾切片保留最新对话），供 Dreaming Gather 阶段采集工程信号。
 */
export function readRecentTranscripts(
  memoryRoot,
  {
    maxSessions = 10,
    maxCharsPerSession = 4000,
    sinceMs = 0,
    maxTailBytes = DEFAULT_MAX_TAIL_READ_BYTES
  } = {}
) {
  const { sessions } = listTranscriptSessions(memoryRoot, { sinceMs });
  if (!sessions.length) return [];

  const threshold = Number(sinceMs) || 0;
  const candidates = threshold > 0 ? sessions.filter((s) => s.mtimeMs > threshold) : sessions;
  const selected = (candidates.length ? candidates : sessions).slice(0, Math.max(1, Number(maxSessions) || 10));
  const charCap = Math.max(128, Number(maxCharsPerSession) || 4000);
  const tailCap = Math.max(4096, Number(maxTailBytes) || DEFAULT_MAX_TAIL_READ_BYTES);

  const out = [];
  for (const session of selected) {
    let turns = [];
    try {
      const { raw } = readTailUtf8(session.filePath, session.sizeBytes, tailCap);
      turns = parseTurnLines(raw);
    } catch {
      continue;
    }

    // 刚发生单文件轮转时若当前活跃文件不足预算，可补读一份最新归档尾部防止上下文断崖
    const archive1 = archivePathForSession(session.filePath, 1);
    if (turns.length < 2 && fs.existsSync(archive1)) {
      try {
        const archStat = fs.statSync(archive1);
        const { raw: archRaw } = readTailUtf8(archive1, archStat.size, tailCap);
        turns = [...parseTurnLines(archRaw), ...turns];
      } catch {
        // catch-ok: 补读刚轮转的归档文件失败时不阻断当前活跃对话日志读取
      }
    }

    const summaryChunks = [];
    for (const turn of turns) {
      const parts = [];
      if (turn.userPrompt) parts.push(`User: ${turn.userPrompt}`);
      if (turn.assistantSummary) parts.push(`Assistant: ${turn.assistantSummary}`);
      if (Array.isArray(turn.toolsUsed) && turn.toolsUsed.length) {
        parts.push(`Tools: ${turn.toolsUsed.join(", ")}`);
      }
      if (parts.length) summaryChunks.push(parts.join("\n"));
    }

    // 从最新轮次倒序截取，确保优先保留最新对话内容而非最旧几轮
    const kept = [];
    let usedChars = 0;
    const sep = "\n---\n";
    for (let i = summaryChunks.length - 1; i >= 0; i -= 1) {
      const chunk = summaryChunks[i];
      const extra = kept.length > 0 ? sep.length : 0;
      if (usedChars + extra + chunk.length <= charCap) {
        kept.unshift(chunk);
        usedChars += extra + chunk.length;
      } else {
        if (kept.length === 0) {
          kept.push(chunk.slice(-charCap));
        }
        break;
      }
    }

    out.push({
      sessionId: session.sessionId,
      mtimeMs: session.mtimeMs,
      turnCount: turns.length,
      summary: kept.join(sep)
    });
  }

  return out;
}
