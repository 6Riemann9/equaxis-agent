import fs from "node:fs";
import path from "node:path";
import { MEMORY_LIMITS } from "#protocol/memory-port";
import { redactSecretText } from "./secrets.mjs";
import { atomicWriteFile, withMemoryWriteLock } from "./store.mjs";

const DEFAULT_MAX_TRANSCRIPT_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_ARCHIVE_FILES = 3;
const DEFAULT_MAX_TAIL_READ_BYTES = 512 * 1024;
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const WINDOWS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function pauseSyncMs(ms) {
  try {
    Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
  } catch {
    // catch-ok: 禁用 SharedArrayBuffer 时降级跳过同步休眠，不阻断重试流程
  }
}

function retryWindowsFsOp(op) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      return op();
    } catch (err) {
      lastErr = err;
      if (process.platform !== "win32" || !WINDOWS_RETRY_CODES.has(err?.code) || attempt === 4) {
        throw err;
      }
      pauseSyncMs(8 * attempt);
    }
  }
  throw lastErr;
}

export function sanitizeSessionId(sessionId) {
  const cleaned = String(sessionId ?? "default")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 80);
  if (!cleaned) return "default";
  return WINDOWS_RESERVED_NAME_RE.test(cleaned) ? `s_${cleaned}`.slice(0, 80) : cleaned;
}

function archivePathForSession(filePath, index) {
  // 使用 `.jsonl.<n>` 归档命名（不以 `.jsonl` 结尾），防止 listTranscriptSessions 将归档重复计为新会话
  return `${filePath}.${index}`;
}

function rotateTranscriptIfNeeded(filePath, incomingBytes, maxFileBytes, maxArchives) {
  const activeStat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!activeStat || activeStat.isSymbolicLink() || !activeStat.isFile()) return;
  const currentBytes = activeStat.size;
  if (currentBytes === 0 || currentBytes + incomingBytes <= maxFileBytes) return;

  for (let idx = maxArchives; idx >= 1; idx -= 1) {
    const dst = archivePathForSession(filePath, idx);
    const src = idx === 1 ? filePath : archivePathForSession(filePath, idx - 1);
    try {
      const dstStat = fs.lstatSync(dst, { throwIfNoEntry: false });
      if (dstStat) {
        if (dstStat.isSymbolicLink()) retryWindowsFsOp(() => fs.unlinkSync(dst));
        else retryWindowsFsOp(() => fs.rmSync(dst, { force: true }));
      }
      const srcStat = fs.lstatSync(src, { throwIfNoEntry: false });
      if (srcStat && !srcStat.isSymbolicLink() && srcStat.isFile()) {
        retryWindowsFsOp(() => fs.renameSync(src, dst));
      }
    } catch {
      // catch-ok: 锁内轮转归档遇瞬时平台冲突时不阻断新轮次追加写入
    }
  }
}

/**
 * Layer 1（Ground Truth）：将每轮交互脱敏截断后加锁轮转并追加写入 `transcripts/<sessionId>.jsonl`，
 * 拒绝跟随符号链接/junction，防止多进程并发轮转毁档或越界写入。
 */
export function appendTranscriptTurn(
  memoryRoot,
  {
    sessionId = "default",
    userPrompt = "",
    assistantSummary = "",
    toolsUsed = [],
    timestamp = new Date().toISOString(),
    entryId = "",
    parentSessionId = "",
    maxChars = MEMORY_LIMITS.MAX_TRANSCRIPT_CHARS,
    maxFileBytes = DEFAULT_MAX_TRANSCRIPT_FILE_BYTES,
    maxArchives = DEFAULT_MAX_ARCHIVE_FILES
  } = {}
) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  const transcriptsDir = path.join(resolvedRoot, "transcripts");
  const preDirStat = fs.lstatSync(transcriptsDir, { throwIfNoEntry: false });
  if (preDirStat && (preDirStat.isSymbolicLink() || !preDirStat.isDirectory())) {
    throw new Error(`Refusing to write transcripts through symlink or non-directory: ${transcriptsDir}`);
  }

  const safeId = sanitizeSessionId(sessionId);
  const filePath = path.join(transcriptsDir, `${safeId}.jsonl`);
  const preFileStat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (preFileStat && (preFileStat.isSymbolicLink() || !preFileStat.isFile())) {
    throw new Error(`Refusing to append transcript through symlink or non-file: ${filePath}`);
  }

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
  const cleanEntryId = String(entryId ?? "").trim();
  const cleanParentSessionId = String(parentSessionId ?? "").trim();

  const entry = {
    timestamp: String(timestamp || new Date().toISOString()),
    sessionId: safeId,
    ...(cleanEntryId ? { entryId: cleanEntryId } : {}),
    ...(cleanParentSessionId ? { parentSessionId: sanitizeSessionId(cleanParentSessionId) } : {}),
    userPrompt: cleanUser,
    assistantSummary: cleanAssistant,
    toolsUsed: cleanTools
  };

  const line = `${JSON.stringify(entry)}\n`;
  const incomingBytes = Buffer.byteLength(line, "utf8");

  return withMemoryWriteLock(resolvedRoot, () => {
    const dirStat = fs.lstatSync(transcriptsDir, { throwIfNoEntry: false });
    if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
      throw new Error(`Refusing to write transcripts through symlink or non-directory: ${transcriptsDir}`);
    }
    fs.mkdirSync(transcriptsDir, { recursive: true });

    const fileStat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
      throw new Error(`Refusing to append transcript through symlink or non-file: ${filePath}`);
    }

    rotateTranscriptIfNeeded(filePath, incomingBytes, byteLimit, archiveCount);
    retryWindowsFsOp(() => fs.appendFileSync(filePath, line, "utf8"));
    return { ok: true, sessionId: safeId, filePath };
  });
}

function filterTranscriptContent(raw, { afterTimestampMs, removedSet }) {
  const hasCutoff = typeof afterTimestampMs === "number" && Number.isFinite(afterTimestampMs);
  const keptLines = [];
  let kept = 0;
  let pruned = 0;

  for (const line of String(raw ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // catch-ok: JSONL 容错解析单行，保留无法解析的原始行避免静默误删
      keptLines.push(trimmed);
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      keptLines.push(trimmed);
      continue;
    }
    const entryId = typeof parsed.entryId === "string" ? parsed.entryId : "";
    const entryTs = typeof parsed.timestamp === "string" ? Date.parse(parsed.timestamp) : NaN;
    const dropByEntry = Boolean(entryId && removedSet.has(entryId));
    const dropByTime = hasCutoff && Number.isFinite(entryTs) && entryTs > afterTimestampMs;
    if (dropByEntry || dropByTime) {
      pruned += 1;
      continue;
    }
    keptLines.push(trimmed);
    kept += 1;
  }

  return { keptLines, kept, pruned };
}

/**
 * 原子回滚指定会话转录 JSONL 中命中被移除 `entryId` 或晚于 `afterTimestampMs` 的记录。
 * 文件不存在时严格零磁盘副作用跳过；仅在 `pruned > 0` 时持锁原子覆写。
 */
export function rewindTranscriptTurns(
  memoryRoot,
  sessionId,
  { afterTimestampMs = null, removedEntryIds = [] } = {}
) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  const safeId = sanitizeSessionId(sessionId);
  const filePath = path.join(resolvedRoot, "transcripts", `${safeId}.jsonl`);
  const preStat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!preStat || preStat.isSymbolicLink() || !preStat.isFile()) {
    return { ok: true, sessionId: safeId, pruned: 0, kept: 0, skipped: true };
  }

  const removedSet = new Set(
    Array.isArray(removedEntryIds)
      ? removedEntryIds.map((id) => String(id ?? "").trim()).filter(Boolean)
      : []
  );

  // 先只读预检，无裁剪条目时避免创建 .memory-write.lock 写锁副作用
  const preRaw = fs.readFileSync(filePath, "utf8");
  const preCheck = filterTranscriptContent(preRaw, { afterTimestampMs, removedSet });
  if (preCheck.pruned === 0) {
    return { ok: true, sessionId: safeId, pruned: 0, kept: preCheck.kept, filePath };
  }

  return withMemoryWriteLock(resolvedRoot, () => {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      return { ok: true, sessionId: safeId, pruned: 0, kept: 0, skipped: true };
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const result = filterTranscriptContent(raw, { afterTimestampMs, removedSet });
    if (result.pruned > 0) {
      const nextContent = result.keptLines.length ? `${result.keptLines.join("\n")}\n` : "";
      atomicWriteFile(filePath, nextContent);
    }
    return {
      ok: true,
      sessionId: safeId,
      pruned: result.pruned,
      kept: result.kept,
      filePath
    };
  });
}

/**
 * 将源会话分叉点之前的转录记录原子复制到新会话，重写 `sessionId` 并标注 `parentSessionId`。
 * 源不存在、目标已存在或起止同会话时严格零磁盘副作用跳过。
 */
export function forkTranscriptTurns(
  memoryRoot,
  fromSessionId,
  toSessionId,
  { upToTimestampMs = null } = {}
) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  const safeFrom = sanitizeSessionId(fromSessionId);
  const safeTo = sanitizeSessionId(toSessionId);
  const transcriptsDir = path.join(resolvedRoot, "transcripts");
  const srcPath = path.join(transcriptsDir, `${safeFrom}.jsonl`);
  const dstPath = path.join(transcriptsDir, `${safeTo}.jsonl`);

  const srcStat = fs.lstatSync(srcPath, { throwIfNoEntry: false });
  const dstStat = fs.lstatSync(dstPath, { throwIfNoEntry: false });
  if (safeFrom === safeTo || !srcStat || srcStat.isSymbolicLink() || !srcStat.isFile() || dstStat) {
    return { ok: true, copied: 0, skipped: true };
  }

  const hasCutoff = typeof upToTimestampMs === "number" && Number.isFinite(upToTimestampMs);

  return withMemoryWriteLock(resolvedRoot, () => {
    const lockedSrcStat = fs.lstatSync(srcPath, { throwIfNoEntry: false });
    const lockedDstStat = fs.lstatSync(dstPath, { throwIfNoEntry: false });
    if (
      !lockedSrcStat ||
      lockedSrcStat.isSymbolicLink() ||
      !lockedSrcStat.isFile() ||
      lockedDstStat
    ) {
      return { ok: true, copied: 0, skipped: true };
    }

    const turns = parseTurnLines(fs.readFileSync(srcPath, "utf8"));
    const copiedLines = [];
    for (const turn of turns) {
      if (hasCutoff) {
        const ts = typeof turn.timestamp === "string" ? Date.parse(turn.timestamp) : NaN;
        if (Number.isFinite(ts) && ts > upToTimestampMs) continue;
      }
      copiedLines.push(
        JSON.stringify({
          ...turn,
          sessionId: safeTo,
          parentSessionId: safeFrom
        })
      );
    }

    if (copiedLines.length > 0) {
      atomicWriteFile(dstPath, `${copiedLines.join("\n")}\n`);
    }

    return {
      ok: true,
      fromSessionId: safeFrom,
      toSessionId: safeTo,
      copied: copiedLines.length,
      filePath: dstPath
    };
  });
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

    // 刚发生单文件轮转时若当前活跃文件不足预算，可补读一份最新归档尾部防止上下文断崖（绝不跟随符号链接）
    const archive1 = archivePathForSession(session.filePath, 1);
    const archStat = fs.lstatSync(archive1, { throwIfNoEntry: false });
    if (turns.length < 2 && archStat && !archStat.isSymbolicLink() && archStat.isFile()) {
      try {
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
