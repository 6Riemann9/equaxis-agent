import fs from "node:fs";
import path from "node:path";
import { withFileLeaseSync } from "#protocol/file-lease";

const TAIL_CHUNK_BYTES = 64 * 1024;
const WINDOWS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EEXIST"]);
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function pauseSyncMs(ms) {
  try {
    Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
  } catch {
    // catch-ok: 环境禁用 SharedArrayBuffer 时静默跳过等待
  }
}

function runWithFsRetry(fn, { maxAttempts = 4, delayMs = 6, ignoreEnoent = true } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      if (ignoreEnoent && err?.code === "ENOENT") return null;
      if (!WINDOWS_RETRY_CODES.has(err?.code) || attempt === maxAttempts) {
        lastErr = err;
        break;
      }
      pauseSyncMs(delayMs * attempt);
    }
  }
  throw lastErr;
}

/**
 * 创建按体积轮转的 JSONL 遥测持久化存储（仅写入时创建目录，只读查询零磁盘副作用）。
 */
export function createRotatingJsonlStore({
  dir,
  fileName = "events.jsonl",
  maxFileBytes = 5 * 1024 * 1024,
  maxFiles = 5
} = {}) {
  const resolvedDir = path.resolve(String(dir ?? process.cwd()));
  const safeFileName = path.basename(String(fileName || "events.jsonl")) || "events.jsonl";
  const activeFile = path.join(resolvedDir, safeFileName);
  const rotateLockFile = path.join(resolvedDir, `.${safeFileName}.rotate.lock`);
  const byteLimit = Number.isInteger(maxFileBytes) && maxFileBytes >= 4096 ? maxFileBytes : 5 * 1024 * 1024;
  const fileLimit = Number.isInteger(maxFiles) && maxFiles >= 1 ? maxFiles : 5;

  let writeErrors = 0;
  let corruptLines = 0;

  function archivePath(index) {
    const ext = path.extname(activeFile);
    const stem = ext ? activeFile.slice(0, -ext.length) : activeFile;
    return `${stem}.${index}${ext}`;
  }

  function currentActiveSize() {
    if (!fs.existsSync(activeFile)) return 0;
    try {
      return fs.statSync(activeFile).size;
    } catch (err) {
      if (err?.code === "ENOENT") return 0;
      throw err;
    }
  }

  function rotateIfNeeded(nextBytes) {
    const fastBytes = currentActiveSize();
    if (fastBytes === 0 || fastBytes + nextBytes <= byteLimit) return;

    try {
      // 跨进程文件锁 + 锁内双重校验，彻底杜绝多进程并发轮转误删刚归档的 events.1.jsonl
      withFileLeaseSync(
        rotateLockFile,
        () => {
          const lockedBytes = currentActiveSize();
          if (lockedBytes === 0 || lockedBytes + nextBytes <= byteLimit) return;
          for (let idx = fileLimit - 1; idx >= 1; idx -= 1) {
            const dst = archivePath(idx);
            const src = idx === 1 ? activeFile : archivePath(idx - 1);
            if (fs.existsSync(dst)) {
              runWithFsRetry(() => fs.rmSync(dst, { force: true }));
            }
            if (fs.existsSync(src)) {
              runWithFsRetry(() => fs.renameSync(src, dst));
            }
          }
          if (fileLimit === 1 && fs.existsSync(activeFile)) {
            runWithFsRetry(() => fs.rmSync(activeFile, { force: true }));
          }
        },
        { timeoutMs: 2000, staleTtlMs: 15_000 }
      );
    } catch (err) {
      // 跨进程并发轮转锁超时或 Windows 瞬时文件锁争用时跳过本次轮转，让后续 append 继续落盘避免丢事件
      if (WINDOWS_RETRY_CODES.has(err?.code) || /Timed out waiting for file lease/i.test(String(err?.message ?? ""))) {
        return;
      }
      throw err;
    }
  }

  function append(record) {
    try {
      const line = `${JSON.stringify(record)}\n`;
      const bytes = Buffer.byteLength(line, "utf8");
      fs.mkdirSync(resolvedDir, { recursive: true });
      rotateIfNeeded(bytes);
      runWithFsRetry(() => fs.appendFileSync(activeFile, line, "utf8"), {
        maxAttempts: 5,
        delayMs: 8,
        ignoreEnoent: false
      });
      return { ok: true, bytes };
    } catch (error) {
      writeErrors += 1;
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  function parseJsonlFile(filePath) {
    if (!fs.existsSync(filePath)) return [];
    const parsed = [];
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed);
        if (entry && typeof entry === "object") parsed.push(entry);
      } catch {
        corruptLines += 1;
      }
    }
    return parsed;
  }

  function matchesFilter(item, filter) {
    if (filter.event && item.event !== filter.event) return false;
    if (filter.source && item.source !== filter.source) return false;
    if (filter.level && item.level !== filter.level) return false;
    if (filter.kind && item.kind !== filter.kind) return false;
    if (filter.sessionId && item.sessionId !== filter.sessionId) return false;
    if (filter.traceId && item.traceId !== filter.traceId) return false;
    if (filter.since && String(item.timestamp ?? "") < String(filter.since)) return false;
    return true;
  }

  function readTailEventsReverse(filePath, filter, maxOut) {
    if (!fs.existsSync(filePath)) return [];
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return [];

    const fd = fs.openSync(filePath, "r");
    const matchedDesc = [];
    let pos = stat.size;
    let carry = Buffer.alloc(0);

    const processLinesBottomToTop = (buf) => {
      let end = buf.length;
      while (end > 0 && matchedDesc.length < maxOut) {
        const nl = buf.lastIndexOf(0x0a, end - 1);
        const start = nl === -1 ? 0 : nl + 1;
        let lineBuf = buf.subarray(start, end);
        if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
          lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
        }
        const trimmed = lineBuf.toString("utf8").trim();
        if (trimmed) {
          try {
            const entry = JSON.parse(trimmed);
            if (entry && typeof entry === "object" && matchesFilter(entry, filter)) {
              matchedDesc.push(entry);
            }
          } catch {
            corruptLines += 1;
          }
        }
        end = nl;
        if (nl === -1) break;
      }
    };

    try {
      while (pos > 0 && matchedDesc.length < maxOut) {
        const readLen = Math.min(TAIL_CHUNK_BYTES, pos);
        pos -= readLen;
        const buf = Buffer.allocUnsafe(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, readLen, pos);
        const slice = bytesRead === readLen ? buf : buf.subarray(0, bytesRead);
        const windowBuf = carry.length ? Buffer.concat([slice, carry]) : slice;

        if (pos > 0) {
          const firstNl = windowBuf.indexOf(0x0a);
          if (firstNl === -1) {
            carry = windowBuf;
            continue;
          }
          // 保留首个换行符之前可能跨块截断的行字节，仅解析其后完整行（按 0x0a 切割天然对齐 UTF-8）
          carry = windowBuf.subarray(0, firstNl);
          processLinesBottomToTop(windowBuf.subarray(firstNl + 1));
        } else {
          carry = Buffer.alloc(0);
          processLinesBottomToTop(windowBuf);
        }
      }
    } finally {
      fs.closeSync(fd);
    }

    matchedDesc.reverse();
    return matchedDesc;
  }

  function readEvents(filter = {}) {
    try {
      const hasLimit = Number.isInteger(filter.limit) && filter.limit > 0;
      if (!filter.includeArchives && hasLimit) {
        return readTailEventsReverse(activeFile, filter, filter.limit);
      }

      const files = [];
      if (filter.includeArchives) {
        for (let idx = fileLimit - 1; idx >= 1; idx -= 1) {
          const arc = archivePath(idx);
          if (fs.existsSync(arc)) files.push(arc);
        }
      }
      if (fs.existsSync(activeFile)) files.push(activeFile);
      if (files.length === 0) return [];

      const items = [];
      for (const file of files) {
        for (const entry of parseJsonlFile(file)) {
          if (matchesFilter(entry, filter)) items.push(entry);
        }
      }
      const maxOut = hasLimit ? filter.limit : items.length;
      return items.slice(-maxOut);
    } catch {
      return [];
    }
  }

  function stats() {
    let exists = false;
    let sizeBytes = 0;
    try {
      if (fs.existsSync(activeFile)) {
        exists = true;
        sizeBytes = fs.statSync(activeFile).size;
      }
    } catch {
      exists = false;
      sizeBytes = 0;
    }
    return {
      dir: resolvedDir,
      filePath: activeFile,
      exists,
      sizeBytes,
      writeErrors,
      corruptLines
    };
  }

  return {
    dir: resolvedDir,
    filePath: activeFile,
    append,
    readEvents,
    stats
  };
}
