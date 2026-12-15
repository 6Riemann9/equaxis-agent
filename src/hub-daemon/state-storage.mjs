import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactSecretText } from "#protocol/secrets";
import {
  MAX_VALID_PID,
  atomicWriteText,
  chmodBestEffort,
  createHubError,
  ensurePrivateDir,
  isPidAlive,
  nowIso,
  pauseSyncMs,
  readHubLogTailSafe,
  readJsonSafe,
  readPidFile,
  removeFileBestEffort,
  runWithFsRetry,
  scrubValueSecrets,
  tightenWindowsFileAcl
} from "./security-utils.mjs";

function readTrimmedSafe(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
}

function statSizeSafe(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      return fs.statSync(filePath).size;
    }
  } catch {
    return 0;
  }
  return 0;
}

/**
 * 创建 Hub 状态目录持久化层：管理 Token、日志轮转、排他锁、PID 文件与状态快照。
 */
export function createHubStorage({
  stateDir,
  files,
  platform,
  effectiveHost,
  parsedPort,
  maxLogBytes,
  maxLogFiles
}) {
  function readTokenSafe() {
    try {
      const value = fs.readFileSync(files.tokenFile, "utf8").trim();
      return value || null;
    } catch {
      return null;
    }
  }

  function sanitizeLogText(text, activeToken = "") {
    let cleaned = redactSecretText(String(text ?? ""), { mode: "full" });
    const candidateToken = activeToken || readTokenSafe();
    if (candidateToken && candidateToken.length >= 8) {
      cleaned = cleaned.split(candidateToken).join("[REDACTED:hub_token]");
    }
    return cleaned.replace(/\r?\n/g, " ");
  }

  /**
   * 确保 `hub.token` 存在且在 POSIX 下具备 `0o600` 权限，返回 32 字节随机 hex 凭据。
   */
  function ensureToken({ rotate = false } = {}) {
    ensurePrivateDir(stateDir, { platform });
    if (!rotate && fs.existsSync(files.tokenFile)) {
      const existing = readTokenSafe();
      if (existing && existing.length >= 32) {
        if (platform !== "win32") {
          try {
            const mode = fs.statSync(files.tokenFile).mode & 0o777;
            if (mode !== 0o600) chmodBestEffort(files.tokenFile, 0o600);
          } catch (err) {
            console.warn(
              "[hub-daemon] token stat check skipped:",
              err instanceof Error ? err.message : String(err)
            );
          }
        } else {
          tightenWindowsFileAcl(files.tokenFile, { platform });
        }
        return existing;
      }
    }

    const token = crypto.randomBytes(32).toString("hex");
    if (!rotate && !fs.existsSync(files.tokenFile)) {
      try {
        const fd = fs.openSync(files.tokenFile, "wx", 0o600);
        try {
          fs.writeSync(fd, `${token}\n`, 0, "utf8");
        } finally {
          fs.closeSync(fd);
        }
        if (platform !== "win32") {
          chmodBestEffort(files.tokenFile, 0o600);
        } else {
          tightenWindowsFileAcl(files.tokenFile, { platform });
        }
        return token;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        const raced = readTokenSafe();
        if (raced && raced.length >= 32) return raced;
      }
    }

    atomicWriteText(files.tokenFile, `${token}\n`, { mode: 0o600, platform });
    if (platform === "win32") {
      tightenWindowsFileAcl(files.tokenFile, { platform });
    }
    return token;
  }

  function archiveLogPath(index) {
    return `${files.logFile}.${index}`;
  }

  /**
   * 按字节上限轮转或截断 `hub.log`。
   */
  function rotateLog(rotateOpts = {}) {
    const byteLimit =
      Number.isInteger(rotateOpts.maxBytes) && rotateOpts.maxBytes >= 32
        ? rotateOpts.maxBytes
        : maxLogBytes;
    const fileLimit =
      Number.isInteger(rotateOpts.maxFiles) && rotateOpts.maxFiles >= 0
        ? rotateOpts.maxFiles
        : maxLogFiles;
    const force = rotateOpts.force === true;

    if (!fs.existsSync(files.logFile)) {
      return {
        rotated: false,
        logFile: files.logFile,
        previousBytes: 0,
        currentBytes: 0,
        archivedFile: null,
        maxBytes: byteLimit
      };
    }

    let previousBytes = 0;
    try {
      previousBytes = fs.statSync(files.logFile).size;
    } catch (error) {
      if (error?.code === "ENOENT") {
        return {
          rotated: false,
          logFile: files.logFile,
          previousBytes: 0,
          currentBytes: 0,
          archivedFile: null,
          maxBytes: byteLimit
        };
      }
      throw error;
    }

    if (!force && previousBytes <= byteLimit) {
      return {
        rotated: false,
        logFile: files.logFile,
        previousBytes,
        currentBytes: previousBytes,
        archivedFile: null,
        maxBytes: byteLimit
      };
    }

    ensurePrivateDir(stateDir, { platform });

    if (fileLimit === 0) {
      const fd = fs.openSync(files.logFile, "r");
      let tailBuf;
      try {
        const readLen = Math.min(previousBytes, byteLimit);
        const start = Math.max(0, previousBytes - readLen);
        tailBuf = Buffer.allocUnsafe(readLen);
        const bytesRead = fs.readSync(fd, tailBuf, 0, readLen, start);
        tailBuf = tailBuf.subarray(0, bytesRead);
      } finally {
        fs.closeSync(fd);
      }
      if (previousBytes > byteLimit) {
        const firstNl = tailBuf.indexOf(0x0a);
        if (firstNl !== -1 && firstNl + 1 < tailBuf.length) {
          tailBuf = tailBuf.subarray(firstNl + 1);
        }
      }
      atomicWriteText(files.logFile, tailBuf.toString("utf8"), { mode: 0o600, platform });
      const currentBytes = fs.statSync(files.logFile).size;
      return {
        rotated: true,
        logFile: files.logFile,
        previousBytes,
        currentBytes,
        archivedFile: null,
        maxBytes: byteLimit
      };
    }

    let truncatedActiveInPlace = false;
    for (let idx = fileLimit; idx >= 1; idx -= 1) {
      const dst = archiveLogPath(idx);
      const src = idx === 1 ? files.logFile : archiveLogPath(idx - 1);
      if (fs.existsSync(dst)) {
        runWithFsRetry(() => fs.rmSync(dst, { force: true }));
      }
      if (fs.existsSync(src)) {
        try {
          runWithFsRetry(() => fs.renameSync(src, dst));
        } catch (err) {
          // Windows 下 detached daemon 长期持有 hub.log stderr 句柄时 rename 会报 EBUSY/EPERM，回退为复制归档 + 原地截断
          if (idx === 1 && ["EBUSY", "EPERM", "EACCES"].includes(err?.code)) {
            fs.copyFileSync(src, dst);
            fs.truncateSync(files.logFile, 0);
            truncatedActiveInPlace = true;
          } else {
            throw err;
          }
        }
      }
    }

    if (!truncatedActiveInPlace) {
      try {
        atomicWriteText(files.logFile, "", { mode: 0o600, platform });
      } catch (err) {
        if (["EBUSY", "EPERM", "EACCES"].includes(err?.code)) {
          fs.truncateSync(files.logFile, 0);
        } else {
          throw err;
        }
      }
    }
    return {
      rotated: true,
      logFile: files.logFile,
      previousBytes,
      currentBytes: 0,
      archivedFile: archiveLogPath(1),
      maxBytes: byteLimit
    };
  }

  function appendLog(level, event, details = {}, activeToken = "") {
    try {
      ensurePrivateDir(stateDir, { platform });
      const resolvedToken = activeToken || readTokenSafe() || "";
      const cleanDetails = scrubValueSecrets(details, resolvedToken);
      const safeEvent = sanitizeLogText(event, resolvedToken);
      const suffix =
        cleanDetails && Object.keys(cleanDetails).length > 0
          ? ` ${JSON.stringify(cleanDetails)}`
          : "";
      let line = `[${nowIso()}] [${String(level || "INFO").toUpperCase()}] ${safeEvent}${suffix}\n`;
      if (Buffer.byteLength(line, "utf8") > maxLogBytes) {
        const ellipsis = "...[truncated]\n";
        const budget = Math.max(16, maxLogBytes - Buffer.byteLength(ellipsis, "utf8"));
        line = `${Buffer.from(line, "utf8").subarray(0, budget).toString("utf8")}${ellipsis}`;
      }
      const lineBytes = Buffer.byteLength(line, "utf8");
      const currentBytes = statSizeSafe(files.logFile);
      if (currentBytes > 0 && currentBytes + lineBytes > maxLogBytes) {
        rotateLog({ force: true, maxBytes: maxLogBytes, maxFiles: maxLogFiles });
      }
      fs.appendFileSync(files.logFile, line, { encoding: "utf8", mode: 0o600 });
      if (platform !== "win32") {
        chmodBestEffort(files.logFile, 0o600);
      }
      return true;
    } catch {
      // catch-ok: 日志追加受控返回 false，防止遥测写入或轮转失败中断守护进程控制面
      return false;
    }
  }

  function inspectParsedLock(trimmed) {
    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const numericPid = Number.parseInt(trimmed, 10);
      if (/^\d+$/.test(trimmed) && Number.isInteger(numericPid) && numericPid > 0) {
        parsed = { pid: numericPid };
      }
    }

    if (!parsed || typeof parsed !== "object") {
      return { exists: true, locked: false, stale: true, holder: null, reason: "corrupt_lock" };
    }

    const pid = Number(parsed.pid ?? 0);
    if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_VALID_PID) {
      return { exists: true, locked: false, stale: true, holder: parsed, reason: "invalid_pid" };
    }

    if (!isPidAlive(pid)) {
      return { exists: true, locked: false, stale: true, holder: parsed, reason: "dead_pid" };
    }

    return { exists: true, locked: true, stale: false, holder: parsed, reason: null };
  }

  function inspectLock() {
    if (!fs.existsSync(files.lockFile)) {
      return { exists: false, locked: false, stale: false, holder: null, reason: null };
    }
    let raw = "";
    let stat = null;
    try {
      raw = fs.readFileSync(files.lockFile, "utf8");
      stat = fs.statSync(files.lockFile);
    } catch (error) {
      if (error?.code === "ENOENT") {
        return { exists: false, locked: false, stale: false, holder: null, reason: null };
      }
      return { exists: true, locked: false, stale: true, holder: null, reason: "unreadable_lock" };
    }

    const trimmed = raw.trim();
    if (!trimmed) {
      const ageMs = stat ? Math.max(0, Date.now() - stat.mtimeMs) : 0;
      if (ageMs < 250) {
        pauseSyncMs(30);
        const retryRaw = readTrimmedSafe(files.lockFile);
        if (retryRaw) return inspectParsedLock(retryRaw);
      }
      return { exists: true, locked: false, stale: true, holder: null, reason: "empty_lock" };
    }

    return inspectParsedLock(trimmed);
  }

  function cleanupStalePidFile(expectedStalePid = null) {
    const pid = readPidFile(files.pidFile);
    if (!pid) return;
    if (!isPidAlive(pid) || (expectedStalePid && pid === expectedStalePid)) {
      removeFileBestEffort(files.pidFile);
    }
  }

  function acquireLock({
    mode = "running",
    lockToken = crypto.randomUUID(),
    port = parsedPort
  } = {}) {
    ensurePrivateDir(stateDir, { platform });

    const writeFreshLock = () => {
      const fd = fs.openSync(files.lockFile, "wx", 0o600);
      try {
        const payload = JSON.stringify({
          pid: process.pid,
          lockToken,
          mode,
          host: effectiveHost,
          port,
          startedAt: nowIso(),
          startedMs: Date.now()
        });
        fs.writeSync(fd, `${payload}\n`, 0, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      if (platform !== "win32") {
        chmodBestEffort(files.lockFile, 0o600);
      }
    };

    try {
      writeFreshLock();
      return { acquired: true, reclaimedStale: false, lockToken };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;

      const info = inspectLock();
      if (info.locked) {
        throw createHubError(
          `Hub daemon lock is already held by active PID ${info.holder?.pid}`,
          "EALREADYRUNNING",
          { pid: info.holder?.pid }
        );
      }

      if (!info.stale) {
        throw createHubError("Hub daemon lock is currently busy", "EALREADYRUNNING");
      }

      const staleClaimPath = path.join(
        stateDir,
        `hub.lock.stale-${process.pid}-${crypto.randomUUID().slice(0, 8)}`
      );
      let reclaimedStale = false;
      try {
        runWithFsRetry(() => fs.renameSync(files.lockFile, staleClaimPath));
        const claimedRaw = fs.readFileSync(staleClaimPath, "utf8").trim();
        const claimedCheck = claimedRaw
          ? inspectParsedLock(claimedRaw)
          : { stale: true, holder: null };
        if (!claimedCheck.stale) {
          try {
            if (!fs.existsSync(files.lockFile)) {
              runWithFsRetry(() => fs.renameSync(staleClaimPath, files.lockFile));
            }
          } catch (restoreErr) {
            appendLog("warn", "stale_lock_restore_skipped", {
              error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr)
            });
          }
          throw createHubError(
            `Hub daemon lock was claimed concurrently by PID ${claimedCheck.holder?.pid ?? "unknown"}`,
            "EALREADYRUNNING",
            { pid: claimedCheck.holder?.pid ?? null }
          );
        }
        reclaimedStale = true;
        const stalePid = claimedCheck.holder?.pid ?? info.holder?.pid ?? null;
        removeFileBestEffort(staleClaimPath);
        cleanupStalePidFile(stalePid);
        appendLog("warn", "stale_lock_reclaimed", {
          reason: info.reason,
          stalePid
        });
        writeFreshLock();
        return { acquired: true, reclaimedStale, lockToken };
      } catch (err) {
        if (err?.code === "EALREADYRUNNING") throw err;
        if (err?.code === "ENOENT" || err?.code === "EEXIST") {
          const raceInfo = inspectLock();
          if (raceInfo.locked) {
            throw createHubError(
              `Hub daemon lock is already held by active PID ${raceInfo.holder?.pid}`,
              "EALREADYRUNNING",
              { pid: raceInfo.holder?.pid }
            );
          }
        }
        throw err;
      } finally {
        if (fs.existsSync(staleClaimPath)) {
          removeFileBestEffort(staleClaimPath);
        }
      }
    }
  }

  function releaseLock(expectedLockToken) {
    try {
      const current = readJsonSafe(files.lockFile);
      if (current && current.lockToken === expectedLockToken) {
        runWithFsRetry(() => fs.rmSync(files.lockFile, { force: true }));
      }
      return true;
    } catch (err) {
      appendLog("warn", "release_lock_failed", {
        error: err instanceof Error ? err.message : String(err)
      });
      return false;
    }
  }

  function handoffLockToCurrentProcess(launchToken, daemonLockToken, port) {
    if (!fs.existsSync(files.lockFile)) {
      acquireLock({ mode: "running", lockToken: daemonLockToken, port });
      return;
    }
    // 对瞬态读空做短暂重试；若仍无法解析归属则 fail-closed 拒绝覆写，严禁绕过归属校验
    let current = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (!fs.existsSync(files.lockFile)) {
        acquireLock({ mode: "running", lockToken: daemonLockToken, port });
        return;
      }
      current = readJsonSafe(files.lockFile);
      if (current && typeof current === "object") break;
      if (attempt < 4) pauseSyncMs(20);
    }
    if (launchToken) {
      if (!current || typeof current.lockToken !== "string" || current.lockToken !== launchToken) {
        throw createHubError("Hub launch lock ownership mismatch", "EALREADYRUNNING");
      }
    } else {
      if (!current) {
        throw createHubError("Hub launch lock unreadable during handoff", "EALREADYRUNNING");
      }
      const holderPid = Number(current.pid ?? 0);
      if (
        Number.isInteger(holderPid) &&
        holderPid > 0 &&
        holderPid !== process.pid &&
        isPidAlive(holderPid)
      ) {
        throw createHubError(
          `Hub daemon lock is already held by active PID ${holderPid}`,
          "EALREADYRUNNING",
          { pid: holderPid }
        );
      }
    }
    const payload = JSON.stringify({
      pid: process.pid,
      lockToken: daemonLockToken,
      mode: "running",
      host: effectiveHost,
      port,
      startedAt: nowIso(),
      startedMs: Date.now()
    });
    atomicWriteText(files.lockFile, `${payload}\n`, { mode: 0o600, platform });
  }

  function writeStateFile(state) {
    const safeState = scrubValueSecrets(state, readTokenSafe() || "");
    atomicWriteText(files.stateFile, `${JSON.stringify(safeState, null, 2)}\n`, {
      mode: 0o600,
      platform
    });
  }

  function readStateSafe() {
    return readJsonSafe(files.stateFile);
  }

  function resolveLivePidFromDisk(diskState, lockInfo) {
    const pidFromFile = readPidFile(files.pidFile);
    if (pidFromFile && isPidAlive(pidFromFile)) return pidFromFile;
    const pidFromState = Number(diskState?.pid ?? 0);
    if (Number.isInteger(pidFromState) && pidFromState > 0 && isPidAlive(pidFromState)) {
      return pidFromState;
    }
    const pidFromLock = Number(lockInfo?.holder?.pid ?? 0);
    if (lockInfo?.locked && Number.isInteger(pidFromLock) && pidFromLock > 0 && isPidAlive(pidFromLock)) {
      return pidFromLock;
    }
    return null;
  }

  function resolveConnectionFromState(diskState) {
    const stateHost =
      typeof diskState?.host === "string" && diskState.host.trim()
        ? diskState.host.trim()
        : effectiveHost;
    const statePort = Number(diskState?.port ?? 0);
    const port = Number.isInteger(statePort) && statePort > 0 ? statePort : parsedPort;
    return {
      host: stateHost === "0.0.0.0" || stateHost === "::" ? "127.0.0.1" : stateHost,
      port
    };
  }

  function readSanitizedHubLogTail(maxLines = 20) {
    let tail = readHubLogTailSafe(files.logFile, maxLines);
    if (!tail) return "";
    const activeToken = readTokenSafe();
    if (activeToken && activeToken.length >= 8) {
      tail = tail.split(activeToken).join("[REDACTED:hub_token]");
    }
    return tail;
  }

  function isAddrInUseFailure(error, logTail = "") {
    const combined = [
      error?.code,
      error instanceof Error ? error.message : String(error ?? ""),
      logTail
    ]
      .filter(Boolean)
      .join("\n");
    return /\bEADDRINUSE\b|address already in use/i.test(combined);
  }

  return {
    sanitizeLogText,
    readTokenSafe,
    ensureToken,
    rotateLog,
    appendLog,
    inspectLock,
    inspectParsedLock,
    acquireLock,
    cleanupStalePidFile,
    releaseLock,
    handoffLockToCurrentProcess,
    writeStateFile,
    readStateSafe,
    resolveLivePidFromDisk,
    resolveConnectionFromState,
    readSanitizedHubLogTail,
    isAddrInUseFailure
  };
}
