import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 跨端会话接力（Teleport）锁与 seq 乐观并发协议单一事实源。
 * 零内部依赖（仅使用 node:* 内建模块），同时服务 CLI 与 Desktop 主进程。
 */

export const TELEPORT_PROTOCOL_VERSION = 1;

/** 支持接力的目标端枚举 */
export const TELEPORT_TARGETS = Object.freeze(["cli", "companion", "pwa", "desktop"]);
const TELEPORT_TARGET_SET = new Set(TELEPORT_TARGETS);

/** Teleport 协议标准化错误码 */
export const TELEPORT_ERROR_CODES = Object.freeze({
  INVALID_INPUT: "TELEPORT_INVALID_INPUT",
  SEQ_CONFLICT: "TELEPORT_SEQ_CONFLICT",
  LOCK_HELD: "TELEPORT_LOCK_HELD",
  LOCK_BUSY: "TELEPORT_LOCK_BUSY"
});

/** 默认租约时长（5 分钟） */
export const DEFAULT_TELEPORT_LEASE_MS = 5 * 60 * 1000;
/** 最大允许租约时长（7 天） */
export const MAX_TELEPORT_LEASE_MS = 7 * 24 * 60 * 60 * 1000;
/** 最大合法 PID 上界 */
const MAX_VALID_PID = 2_147_483_647;
/** 事务锁过期自动回收阈值（5 秒） */
const TX_LOCK_STALE_MS = 5_000;
const TX_LOCK_WAIT_TIMEOUT_MS = 2_000;
const WINDOWS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const SAFE_CLI_ARG_RE = /^[A-Za-z0-9_./\\:-]+$/;
const EQ_TOKEN_RE = /\beqc1_[A-Za-z0-9_-]{8,}\b/g;

// 自包含高置信凭据与 key=value 密钥脱敏规则（保持 packages/protocol 零内部依赖边界）
const SECRET_RULES = Object.freeze([
  Object.freeze({
    kind: "private_key",
    pattern:
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
    replace: () => "[REDACTED]"
  }),
  Object.freeze({
    kind: "credential_uri",
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)@/gi,
    replace: (_match, prefix, secret) =>
      String(secret).includes("[REDACTED") ? null : `${prefix}[REDACTED]@`
  }),
  Object.freeze({
    kind: "aws_access_key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => "[REDACTED]"
  }),
  Object.freeze({
    kind: "provider_api_key",
    pattern:
      /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g,
    replace: () => "[REDACTED]"
  }),
  Object.freeze({
    kind: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => "[REDACTED]"
  }),
  Object.freeze({
    kind: "bearer",
    pattern: /\b(Bearer\s+)([A-Za-z0-9._~+/-]{8,}=*)\b/gi,
    replace: (_match, prefix, token) =>
      String(token).includes("[REDACTED") ? null : `${prefix}[REDACTED]`
  }),
  Object.freeze({
    kind: "key_value_secret",
    pattern:
      /\b([A-Za-z0-9_]*(?:api[-_]?key|secret|token|password|passwd|private[-_]?key))(['"]?\s*[:=]\s*)(['"]?)([^\s'",;}]{4,})\3/gi,
    replace: (_match, keyName, sep, quote, val) =>
      String(val).includes("[REDACTED") ? null : `${keyName}${sep}${quote}[REDACTED]${quote}`
  })
]);

const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));
const inProcessQueues = new Map();

/** 会话接力领域统一异常类型（携带结构化错误码与 seq 现场信息） */
export class TeleportError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = "TeleportError";
    this.code = code;
    if (details.expectedSeq !== undefined) this.expectedSeq = details.expectedSeq;
    if (details.actualSeq !== undefined) this.actualSeq = details.actualSeq;
    if (details.state !== undefined) this.state = details.state;
    if (details.lock !== undefined) this.lock = details.lock;
  }
}

function pauseSyncMs(ms) {
  try {
    Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
  } catch {
    // catch-ok: 环境禁用 SharedArrayBuffer 时跳过阻塞等待
  }
}

function pauseAsyncMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withInProcessMutex(key, fn) {
  const prev = inProcessQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  inProcessQueues.set(key, next);
  const cleanup = () => {
    if (inProcessQueues.get(key) === next) {
      inProcessQueues.delete(key);
    }
  };
  next.then(cleanup, cleanup);
  return next;
}

function runWithFsRetry(fn, { maxAttempts = 5, delayMs = 8, ignoreEnoent = false } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      if (error?.code === "ENOENT") {
        if (ignoreEnoent) return null;
        lastError = error;
        break;
      }
      if (!WINDOWS_RETRY_CODES.has(error?.code) || attempt === maxAttempts) {
        lastError = error;
        break;
      }
      pauseSyncMs(delayMs * attempt);
    }
  }
  throw lastError;
}

function stripWinExtendedPrefix(p) {
  const str = String(p ?? "");
  if (str.startsWith("\\\\?\\UNC\\") || str.startsWith("\\\\?\\unc\\")) {
    return `\\\\${str.slice(8)}`;
  }
  if (str.startsWith("\\\\?\\")) {
    return str.slice(4);
  }
  return str;
}

function normalizePathForPlatform(target) {
  const resolved = path.resolve(stripWinExtendedPrefix(target));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSameOrInsideDir(rootDir, targetPath) {
  if (typeof rootDir !== "string" || typeof targetPath !== "string") return false;
  if (!rootDir.trim() || !targetPath.trim()) return false;
  const rel = path.relative(normalizePathForPlatform(rootDir), normalizePathForPlatform(targetPath));
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${path.sep}`) &&
      !rel.startsWith("../") &&
      !rel.startsWith("..\\") &&
      !path.isAbsolute(rel))
  );
}

function resolveTeleportUserHomeDir(homeDir, env = process.env, platform = process.platform) {
  const raw = typeof homeDir === "string" ? homeDir.trim() : "";
  if (raw) {
    return path.resolve(raw);
  }
  const eqHome =
    (typeof env?.EQUAXIS_HOME === "string" && env.EQUAXIS_HOME.trim()) ||
    (typeof env?.EQUAXIS_E2E_HOME === "string" && env.EQUAXIS_E2E_HOME.trim()) ||
    "";
  if (eqHome) {
    return path.resolve(eqHome);
  }
  const home = typeof env?.HOME === "string" ? env.HOME.trim() : "";
  const userProfile = typeof env?.USERPROFILE === "string" ? env.USERPROFILE.trim() : "";
  if (platform === "win32") {
    if (home && !home.startsWith("/")) return path.resolve(home);
    if (userProfile) return path.resolve(userProfile);
    return os.homedir();
  }
  if (home) return path.resolve(home);
  if (userProfile) return path.resolve(userProfile);
  return os.homedir();
}

/**
 * 解析会话接力锁与状态文件的默认存放目录（`~/.equaxis/teleport`）。
 */
export function resolveDefaultTeleportStateDir(homeDir, env = process.env) {
  const override = typeof env?.EQUAXIS_TELEPORT_DIR === "string" ? env.EQUAXIS_TELEPORT_DIR.trim() : "";
  if (override) {
    return path.resolve(override);
  }
  return path.join(resolveTeleportUserHomeDir(homeDir, env), ".equaxis", "teleport");
}

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // catch-ok: 受限父目录或文件系统不支持 chmod 时忽略权限同步失败
    }
  }
}

/**
 * 强校验 sessionId 合法性，严格阻断路径穿越、空字节、参数注入与 Windows 保留设备名。
 */
export function validateSessionId(rawSessionId) {
  if (typeof rawSessionId !== "string") {
    throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, "sessionId 必须是非空字符串");
  }
  if (!rawSessionId || rawSessionId !== rawSessionId.trim()) {
    throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, "sessionId 不能为空或包含首尾空白字符");
  }
  if (
    rawSessionId.includes("\0") ||
    rawSessionId.includes("..") ||
    rawSessionId.includes("/") ||
    rawSessionId.includes("\\") ||
    rawSessionId.startsWith("-") ||
    rawSessionId.startsWith(".") ||
    rawSessionId.endsWith(".") ||
    /[\s\u0000-\u001f\u007f:*?"<>|$`;&#]/.test(rawSessionId) ||
    WINDOWS_RESERVED_DEVICE_RE.test(rawSessionId) ||
    !SAFE_SESSION_ID_RE.test(rawSessionId)
  ) {
    throw new TeleportError(
      TELEPORT_ERROR_CODES.INVALID_INPUT,
      `非法的 sessionId 格式（仅允许字母/数字/._-，禁止路径穿越或控制字符）: ${JSON.stringify(rawSessionId)}`
    );
  }
  return rawSessionId;
}

/**
 * 校验目标端标识是否合法（cli | companion | pwa | desktop）。
 */
export function validateTeleportTarget(rawTarget, label = "target") {
  if (typeof rawTarget !== "string" || !TELEPORT_TARGET_SET.has(rawTarget)) {
    throw new TeleportError(
      TELEPORT_ERROR_CODES.INVALID_INPUT,
      `非法的 ${label} "${String(rawTarget)}"（仅支持 ${TELEPORT_TARGETS.join(" | ")}）`
    );
  }
  return rawTarget;
}

/**
 * 校验乐观并发期望序列号 expectedSeq（省略返回 undefined，否则必须为非负整数）。
 */
export function validateExpectedSeq(rawExpectedSeq) {
  if (rawExpectedSeq === undefined || rawExpectedSeq === null) {
    return undefined;
  }
  if (typeof rawExpectedSeq !== "number" || !Number.isInteger(rawExpectedSeq) || rawExpectedSeq < 0) {
    throw new TeleportError(
      TELEPORT_ERROR_CODES.INVALID_INPUT,
      `非法的 expectedSeq "${String(rawExpectedSeq)}"（必须为非负整数）`
    );
  }
  return rawExpectedSeq;
}

/**
 * 规范化租约时长，允许自定义默认租约基准值。
 */
export function normalizeLeaseMs(rawLeaseMs, defaultLeaseMs = DEFAULT_TELEPORT_LEASE_MS) {
  if (rawLeaseMs === undefined || rawLeaseMs === null) {
    return defaultLeaseMs;
  }
  if (
    typeof rawLeaseMs !== "number" ||
    !Number.isFinite(rawLeaseMs) ||
    rawLeaseMs < 1 ||
    rawLeaseMs > MAX_TELEPORT_LEASE_MS
  ) {
    throw new TeleportError(
      TELEPORT_ERROR_CODES.INVALID_INPUT,
      `非法的 leaseMs "${String(rawLeaseMs)}"（必须在 1ms 至 ${MAX_TELEPORT_LEASE_MS}ms 之间）`
    );
  }
  return Math.floor(rawLeaseMs);
}

/**
 * 脱敏文本中的潜在明文凭据（API Key、Bearer、JWT、Companion eqc1_ 等），确保绝不落盘或进命令。
 */
export function scrubTeleportText(rawText) {
  if (typeof rawText !== "string") return "";
  let out = rawText.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!out) return "";
  for (const rule of SECRET_RULES) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    out = out.replace(re, (match, ...args) => {
      const captures = typeof args[args.length - 1] === "string" ? args.slice(0, -2) : args.slice(0, -3);
      const replaced = rule.replace(match, ...captures);
      return replaced === null || replaced === undefined ? match : replaced;
    });
  }
  return out.replace(EQ_TOKEN_RE, "[REDACTED]");
}

/**
 * 校验并清洗可选路径字段，拒绝控制字符与疑似明文凭据。
 */
export function sanitizeOptionalPathField(rawValue, label) {
  if (rawValue === undefined || rawValue === null) return undefined;
  if (typeof rawValue !== "string") {
    throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, `${label} 必须是字符串`);
  }
  if (rawValue.includes("\0") || rawValue.includes("\r") || rawValue.includes("\n")) {
    throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, `${label} 包含非法控制字符`);
  }
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;
  const scrubbed = scrubTeleportText(trimmed);
  if (scrubbed !== trimmed) {
    throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, `${label} 疑似包含明文凭据，已拒绝写入`);
  }
  return trimmed.slice(0, 1024);
}

/**
 * 清洗可选标识符或备注字段，并对潜在凭据脱敏。
 */
export function sanitizeOptionalIdentifier(rawValue, maxLen = 128) {
  if (typeof rawValue !== "string") return undefined;
  const scrubbed = scrubTeleportText(rawValue);
  return scrubbed ? scrubbed.slice(0, maxLen) : undefined;
}

/**
 * 校验 PID 是否合法且对应本地进程仍存活。
 */
export function isPidAlive(pid, { processKillImpl = process.kill } = {}) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > MAX_VALID_PID) {
    return false;
  }
  try {
    processKillImpl(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function resolveSessionArtifactPaths(stateDir, sessionId) {
  const safeStateDir = path.resolve(stateDir || resolveDefaultTeleportStateDir());
  const safeId = validateSessionId(sessionId);
  const lockFile = path.resolve(safeStateDir, `${safeId}.lock`);
  const stateFile = path.resolve(safeStateDir, `${safeId}.state.json`);
  const txLockFile = path.resolve(safeStateDir, `${safeId}.tx.lock`);
  if (
    !isSameOrInsideDir(safeStateDir, lockFile) ||
    !isSameOrInsideDir(safeStateDir, stateFile) ||
    !isSameOrInsideDir(safeStateDir, txLockFile)
  ) {
    throw new TeleportError(TELEPORT_ERROR_CODES.INVALID_INPUT, `sessionId "${safeId}" 路径越界`);
  }
  return { stateDir: safeStateDir, sessionId: safeId, lockFile, stateFile, txLockFile };
}

function assertNotSymlink(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new TeleportError(
        TELEPORT_ERROR_CODES.INVALID_INPUT,
        `拒绝操作符号链接锁/状态文件: ${filePath}`
      );
    }
  } catch (error) {
    if (error?.code === "ENOENT") return;
    if (error instanceof TeleportError) throw error;
    throw error;
  }
}

function readJsonRecordSafe(filePath) {
  assertNotSymlink(filePath);
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { exists: true, corrupt: true, data: null };
    }
    return { exists: true, corrupt: false, data: parsed };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { exists: false, corrupt: false, data: null };
    }
    if (error instanceof TeleportError) throw error;
    return { exists: true, corrupt: true, data: null };
  }
}

function safeSeq(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function normalizePidValue(rawPid) {
  if (rawPid === null || rawPid === undefined) return null;
  if (typeof rawPid === "number" && Number.isInteger(rawPid) && rawPid > 0 && rawPid <= MAX_VALID_PID) {
    return rawPid;
  }
  return null;
}

function inspectLockLiveness(lockRead, { nowMs, isPidAliveImpl, currentHostname }) {
  if (!lockRead.exists) {
    return { active: false, stale: false, staleReason: null };
  }
  if (lockRead.corrupt || !lockRead.data) {
    return { active: false, stale: true, staleReason: "corrupt" };
  }
  const rec = lockRead.data;
  if (typeof rec.holder !== "string" || !TELEPORT_TARGET_SET.has(rec.holder)) {
    return { active: false, stale: true, staleReason: "corrupt" };
  }
  const expiresMs = typeof rec.expiresAt === "string" ? Date.parse(rec.expiresAt) : Number.NaN;
  if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
    return { active: false, stale: true, staleReason: "expired" };
  }
  const pid = normalizePidValue(rec.pid);
  if (pid !== null) {
    const sameHost = !rec.hostname || rec.hostname === currentHostname;
    if (sameHost && !isPidAliveImpl(pid)) {
      return { active: false, stale: true, staleReason: "dead_pid" };
    }
  }
  return { active: true, stale: false, staleReason: null };
}

function atomicWriteJson(filePath, data) {
  ensurePrivateDir(path.dirname(filePath));
  assertNotSymlink(filePath);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // catch-ok: 临时文件权限同步尽力而为，不阻断原子替换流程
      }
    }
    runWithFsRetry(() => fs.renameSync(tmpPath, filePath));
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {
        // catch-ok: 目标文件权限同步尽力而为，文件已完成原子写入
      }
    }
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // catch-ok: 写入失败回滚时尽力清理临时文件，保留原始错误上抛
    }
    throw error;
  }
}

function writeExclusiveLockFile(lockFile, lockPayload) {
  ensurePrivateDir(path.dirname(lockFile));
  assertNotSymlink(lockFile);
  const content = `${JSON.stringify(lockPayload, null, 2)}\n`;
  const fd = fs.openSync(lockFile, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(lockFile, 0o600);
    } catch {
      // catch-ok: 锁文件权限收紧尽力而为，不影响排他锁语义
    }
  }
}

function removeFileIfExists(filePath) {
  assertNotSymlink(filePath);
  return (
    runWithFsRetry(
      () => {
        fs.unlinkSync(filePath);
        return true;
      },
      { ignoreEnoent: true }
    ) === true
  );
}

async function acquireTxLock(txLockFile, { nowImpl, isPidAliveImpl }) {
  ensurePrivateDir(path.dirname(txLockFile));
  const deadline = nowImpl() + TX_LOCK_WAIT_TIMEOUT_MS;
  while (true) {
    assertNotSymlink(txLockFile);
    try {
      const fd = fs.openSync(txLockFile, "wx", 0o600);
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, createdAt: nowImpl() }),
          "utf8"
        );
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          fs.unlinkSync(txLockFile);
        } catch {
          // catch-ok: 释放短事务锁尽力而为，并发或已清理场景可安全忽略
        }
      };
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
      // 检测并清理僵死事务锁
      let stale = false;
      try {
        const raw = fs.readFileSync(txLockFile, "utf8");
        const parsed = JSON.parse(raw);
        const ageMs = nowImpl() - Number(parsed?.createdAt ?? 0);
        const pid = normalizePidValue(parsed?.pid);
        if ((pid !== null && !isPidAliveImpl(pid)) || !Number.isFinite(ageMs) || ageMs > TX_LOCK_STALE_MS) {
          stale = true;
        }
      } catch {
        try {
          const st = fs.statSync(txLockFile);
          if (nowImpl() - st.mtimeMs > TX_LOCK_STALE_MS) stale = true;
        } catch {
          stale = false;
        }
      }
      if (stale) {
        try {
          fs.unlinkSync(txLockFile);
          continue;
        } catch {
          // catch-ok: 其他并发方可能已先清理过期事务锁
        }
      }
      if (nowImpl() >= deadline) {
        throw new TeleportError(TELEPORT_ERROR_CODES.LOCK_BUSY, `等待接力事务锁超时: ${txLockFile}`);
      }
      await pauseAsyncMs(12);
    }
  }
}

async function withSessionTransaction(paths, { nowImpl, isPidAliveImpl }, fn) {
  return await withInProcessMutex(paths.lockFile, async () => {
    const releaseTx = await acquireTxLock(paths.txLockFile, { nowImpl, isPidAliveImpl });
    try {
      return await fn();
    } finally {
      releaseTx();
    }
  });
}

function buildPublicLockState({
  paths,
  lockRead,
  stateRead,
  liveness,
  staleRecovered = false,
  defaultLeaseMs = DEFAULT_TELEPORT_LEASE_MS
}) {
  const lockData = lockRead.data && !lockRead.corrupt ? lockRead.data : null;
  const stateData = stateRead.data && !stateRead.corrupt ? stateRead.data : null;
  const seq = Math.max(0, safeSeq(stateData?.seq), safeSeq(lockData?.seq));

  if (liveness.active && lockData) {
    return {
      sessionId: paths.sessionId,
      locked: true,
      holder: lockData.holder,
      ...(typeof lockData.holderId === "string" && lockData.holderId
        ? { holderId: lockData.holderId }
        : {}),
      pid: normalizePidValue(lockData.pid),
      ...(typeof lockData.hostname === "string" && lockData.hostname
        ? { hostname: lockData.hostname }
        : {}),
      ...(typeof lockData.cwd === "string" && lockData.cwd ? { cwd: lockData.cwd } : {}),
      ...(typeof lockData.sessionFile === "string" && lockData.sessionFile
        ? { sessionFile: lockData.sessionFile }
        : {}),
      seq,
      leaseMs:
        typeof lockData.leaseMs === "number" && Number.isFinite(lockData.leaseMs)
          ? lockData.leaseMs
          : defaultLeaseMs,
      acquiredAt: typeof lockData.acquiredAt === "string" ? lockData.acquiredAt : null,
      updatedAt: typeof lockData.updatedAt === "string" ? lockData.updatedAt : null,
      expiresAt: typeof lockData.expiresAt === "string" ? lockData.expiresAt : null,
      stale: false,
      staleReason: null,
      staleRecovered,
      lockFile: paths.lockFile
    };
  }

  return {
    sessionId: paths.sessionId,
    locked: false,
    holder: null,
    ...(liveness.stale && lockData && typeof lockData.holder === "string"
      ? { previousHolder: lockData.holder }
      : {}),
    ...(stateData && typeof stateData.lastTarget === "string"
      ? { lastTarget: stateData.lastTarget }
      : {}),
    pid: null,
    ...(typeof stateData?.cwd === "string" && stateData.cwd
      ? { cwd: stateData.cwd }
      : typeof lockData?.cwd === "string" && lockData.cwd
        ? { cwd: lockData.cwd }
        : {}),
    ...(typeof stateData?.sessionFile === "string" && stateData.sessionFile
      ? { sessionFile: stateData.sessionFile }
      : typeof lockData?.sessionFile === "string" && lockData.sessionFile
        ? { sessionFile: lockData.sessionFile }
        : {}),
    seq,
    leaseMs: defaultLeaseMs,
    acquiredAt: null,
    updatedAt:
      typeof stateData?.updatedAt === "string"
        ? stateData.updatedAt
        : typeof lockData?.updatedAt === "string"
          ? lockData.updatedAt
          : null,
    expiresAt: null,
    stale: liveness.stale,
    staleReason: liveness.staleReason,
    staleRecovered,
    lockFile: paths.lockFile
  };
}

function quoteCliArg(value) {
  if (SAFE_CLI_ARG_RE.test(value)) {
    return value;
  }
  const escaped = value.replace(/(["$`\\])/g, "\\$1");
  return `"${escaped}"`;
}

/**
 * 构造跨端无缝接力 CLI 命令文本（严格剔除任何凭据参数，防止 shell 注入）。
 */
export function buildTeleportCommand(inputOrSessionId, maybeOptions = {}) {
  const opts =
    typeof inputOrSessionId === "string"
      ? { ...maybeOptions, sessionId: inputOrSessionId }
      : { ...(inputOrSessionId ?? {}) };

  const sessionId = validateSessionId(opts.sessionId);
  const target = validateTeleportTarget(opts.to ?? opts.target ?? "cli", "to");
  const expectedSeq = validateExpectedSeq(opts.expectedSeq);
  const cwd = sanitizeOptionalPathField(opts.cwd, "cwd");

  const parts = ["equaxis", "teleport", sessionId, "--to", target];
  if (expectedSeq !== undefined) {
    parts.push("--expected-seq", String(expectedSeq));
  }
  if (cwd) {
    parts.push("--cwd", quoteCliArg(cwd));
  }
  return parts.join(" ");
}

/**
 * 为全部受支持的目标端生成带 expectedSeq 的接力命令映射表。
 */
export function buildCommandsForAllTargets({ sessionId, expectedSeq, cwd }) {
  const commands = {};
  for (const target of TELEPORT_TARGETS) {
    commands[target] = buildTeleportCommand({ sessionId, to: target, expectedSeq, cwd });
  }
  return commands;
}

/**
 * 查询指定会话的接力锁持有状态与单调 seq（只读探测，不破坏过期锁以便接管时准确报告 staleRecovered）。
 */
export async function getSessionTeleportStatus(inputOrSessionId, maybeOptions = {}) {
  const opts =
    typeof inputOrSessionId === "string"
      ? { ...maybeOptions, sessionId: inputOrSessionId }
      : { ...(inputOrSessionId ?? {}) };

  const paths = resolveSessionArtifactPaths(opts.stateDir, opts.sessionId);
  const defaultLeaseMs = normalizeLeaseMs(opts.defaultLeaseMs, DEFAULT_TELEPORT_LEASE_MS);
  const nowImpl = opts.now ?? Date.now;
  const isPidAliveImpl = opts.isPidAliveImpl ?? isPidAlive;
  const currentHostname = os.hostname();

  const stateRead = readJsonRecordSafe(paths.stateFile);
  const lockRead = readJsonRecordSafe(paths.lockFile);
  const liveness = inspectLockLiveness(lockRead, {
    nowMs: nowImpl(),
    isPidAliveImpl,
    currentHostname
  });

  return buildPublicLockState({
    paths,
    lockRead,
    stateRead,
    liveness,
    staleRecovered: false,
    defaultLeaseMs
  });
}

/**
 * 独占获取指定会话的接力写锁（支持租约 TTL、僵死 PID 自动回收与 expectedSeq 乐观并发拦截）。
 */
export async function acquireSessionTeleportLock(options = {}) {
  const paths = resolveSessionArtifactPaths(options.stateDir, options.sessionId);
  const holder = validateTeleportTarget(options.holder ?? options.target ?? "cli", "holder");
  const expectedSeq = validateExpectedSeq(options.expectedSeq);
  const defaultLeaseMs = normalizeLeaseMs(options.defaultLeaseMs, DEFAULT_TELEPORT_LEASE_MS);
  const leaseMs = normalizeLeaseMs(options.leaseMs, defaultLeaseMs);
  const cwd = sanitizeOptionalPathField(options.cwd, "cwd");
  const sessionFile = sanitizeOptionalPathField(options.sessionFile, "sessionFile");
  const note = sanitizeOptionalIdentifier(options.note, 256);
  const renew = options.renew === true;
  const pid =
    options.pid !== undefined
      ? normalizePidValue(options.pid)
      : holder === "cli" || holder === "desktop"
        ? process.pid
        : null;
  const holderId =
    sanitizeOptionalIdentifier(options.holderId, 128) ??
    `${holder}-${pid ?? "remote"}-${crypto.randomUUID().slice(0, 8)}`;
  const nowImpl = options.now ?? Date.now;
  const isPidAliveImpl = options.isPidAliveImpl ?? isPidAlive;
  const currentHostname = os.hostname();

  return await withSessionTransaction(paths, { nowImpl, isPidAliveImpl }, async () => {
    const nowMs = nowImpl();
    const nowIso = new Date(nowMs).toISOString();
    const stateRead = readJsonRecordSafe(paths.stateFile);
    const lockRead = readJsonRecordSafe(paths.lockFile);
    const liveness = inspectLockLiveness(lockRead, {
      nowMs,
      isPidAliveImpl,
      currentHostname
    });
    const currentSeq = Math.max(0, safeSeq(stateRead.data?.seq), safeSeq(lockRead.data?.seq));
    const currentStatus = buildPublicLockState({
      paths,
      lockRead,
      stateRead,
      liveness,
      defaultLeaseMs
    });

    if (expectedSeq !== undefined && expectedSeq !== currentSeq) {
      throw new TeleportError(
        TELEPORT_ERROR_CODES.SEQ_CONFLICT,
        `TELEPORT_SEQ_CONFLICT: 期望 seq=${expectedSeq}，但当前会话 seq=${currentSeq}`,
        { expectedSeq, actualSeq: currentSeq, state: currentStatus, lock: currentStatus }
      );
    }

    let staleRecovered = false;
    if (liveness.active && lockRead.data) {
      const canRenew =
        renew &&
        typeof options.holderId === "string" &&
        lockRead.data.holderId === holderId &&
        lockRead.data.holder === holder;
      if (!canRenew) {
        throw new TeleportError(
          TELEPORT_ERROR_CODES.LOCK_HELD,
          `TELEPORT_LOCK_HELD: 会话 "${paths.sessionId}" 锁正被 "${lockRead.data.holder}" 持有 (seq=${currentSeq})`,
          { expectedSeq, actualSeq: currentSeq, state: currentStatus, lock: currentStatus }
        );
      }

      const effectiveCwd = cwd ?? lockRead.data.cwd;
      const effectiveSessionFile = sessionFile ?? lockRead.data.sessionFile;
      const renewedLock = {
        version: TELEPORT_PROTOCOL_VERSION,
        sessionId: paths.sessionId,
        holder,
        holderId,
        pid,
        hostname: currentHostname,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
        ...(note ? { note } : {}),
        seq: currentSeq,
        leaseMs,
        acquiredAt: lockRead.data.acquiredAt ?? nowIso,
        updatedAt: nowIso,
        expiresAt: new Date(nowMs + leaseMs).toISOString()
      };
      removeFileIfExists(paths.lockFile);
      writeExclusiveLockFile(paths.lockFile, renewedLock);
      const nextState = {
        version: TELEPORT_PROTOCOL_VERSION,
        sessionId: paths.sessionId,
        seq: currentSeq,
        lastTarget: holder,
        lastHolderId: holderId,
        ...(renewedLock.cwd ? { cwd: renewedLock.cwd } : {}),
        ...(renewedLock.sessionFile ? { sessionFile: renewedLock.sessionFile } : {}),
        updatedAt: nowIso,
        releasedAt: null
      };
      atomicWriteJson(paths.stateFile, nextState);
      const publicLock = buildPublicLockState({
        paths,
        lockRead: { exists: true, corrupt: false, data: renewedLock },
        stateRead: { exists: true, corrupt: false, data: nextState },
        liveness: { active: true, stale: false, staleReason: null },
        staleRecovered: false,
        defaultLeaseMs
      });
      return {
        ok: true,
        acquired: true,
        renewed: true,
        staleRecovered: false,
        seq: currentSeq,
        lock: publicLock
      };
    }

    if (liveness.stale && lockRead.exists) {
      staleRecovered = true;
      removeFileIfExists(paths.lockFile);
    }

    const nextSeq = currentSeq + 1;
    const effectiveCwd = cwd ?? sanitizeOptionalPathField(stateRead.data?.cwd, "cwd");
    const effectiveSessionFile =
      sessionFile ?? sanitizeOptionalPathField(stateRead.data?.sessionFile, "sessionFile");

    const newLock = {
      version: TELEPORT_PROTOCOL_VERSION,
      sessionId: paths.sessionId,
      holder,
      holderId,
      pid,
      hostname: currentHostname,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
      ...(note ? { note } : {}),
      seq: nextSeq,
      leaseMs,
      acquiredAt: nowIso,
      updatedAt: nowIso,
      expiresAt: new Date(nowMs + leaseMs).toISOString()
    };

    writeExclusiveLockFile(paths.lockFile, newLock);
    const nextState = {
      version: TELEPORT_PROTOCOL_VERSION,
      sessionId: paths.sessionId,
      seq: nextSeq,
      lastTarget: holder,
      lastHolderId: holderId,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
      updatedAt: nowIso,
      releasedAt: null
    };
    atomicWriteJson(paths.stateFile, nextState);

    const publicLock = buildPublicLockState({
      paths,
      lockRead: { exists: true, corrupt: false, data: newLock },
      stateRead: { exists: true, corrupt: false, data: nextState },
      liveness: { active: true, stale: false, staleReason: null },
      staleRecovered,
      defaultLeaseMs
    });

    return {
      ok: true,
      acquired: true,
      renewed: false,
      staleRecovered,
      seq: nextSeq,
      lock: publicLock
    };
  });
}

/**
 * 在不同运行端（cli | companion | pwa | desktop）之间接力移交会话锁，
 * 单调递增 seq 并强制校对 expectedSeq 防止并发双写。
 */
export async function transferSessionTeleport(options = {}) {
  const paths = resolveSessionArtifactPaths(options.stateDir, options.sessionId);
  const target = validateTeleportTarget(options.to ?? options.target, "to");
  const from = options.from !== undefined ? validateTeleportTarget(options.from, "from") : undefined;
  const expectedSeq = validateExpectedSeq(options.expectedSeq);
  const defaultLeaseMs = normalizeLeaseMs(options.defaultLeaseMs, DEFAULT_TELEPORT_LEASE_MS);
  const leaseMs = normalizeLeaseMs(options.leaseMs, defaultLeaseMs);
  const cwd = sanitizeOptionalPathField(options.cwd, "cwd");
  const sessionFile = sanitizeOptionalPathField(options.sessionFile, "sessionFile");
  const note = sanitizeOptionalIdentifier(options.note, 256);
  const pid = options.pid !== undefined ? normalizePidValue(options.pid) : null;
  const holderId =
    sanitizeOptionalIdentifier(options.holderId, 128) ??
    `${target}-${pid ?? "handoff"}-${crypto.randomUUID().slice(0, 8)}`;
  const nowImpl = options.now ?? Date.now;
  const isPidAliveImpl = options.isPidAliveImpl ?? isPidAlive;
  const currentHostname = os.hostname();

  return await withSessionTransaction(paths, { nowImpl, isPidAliveImpl }, async () => {
    const nowMs = nowImpl();
    const nowIso = new Date(nowMs).toISOString();
    const stateRead = readJsonRecordSafe(paths.stateFile);
    const lockRead = readJsonRecordSafe(paths.lockFile);
    const liveness = inspectLockLiveness(lockRead, {
      nowMs,
      isPidAliveImpl,
      currentHostname
    });
    const currentSeq = Math.max(0, safeSeq(stateRead.data?.seq), safeSeq(lockRead.data?.seq));
    const currentStatus = buildPublicLockState({
      paths,
      lockRead,
      stateRead,
      liveness,
      defaultLeaseMs
    });

    if (expectedSeq !== undefined && expectedSeq !== currentSeq) {
      throw new TeleportError(
        TELEPORT_ERROR_CODES.SEQ_CONFLICT,
        `TELEPORT_SEQ_CONFLICT: 期望 seq=${expectedSeq}，但当前会话 seq=${currentSeq}`,
        { expectedSeq, actualSeq: currentSeq, state: currentStatus, lock: currentStatus }
      );
    }

    if (from !== undefined && liveness.active && lockRead.data?.holder !== from) {
      throw new TeleportError(
        TELEPORT_ERROR_CODES.LOCK_HELD,
        `TELEPORT_LOCK_HELD: 会话 "${paths.sessionId}" 当前由 "${lockRead.data?.holder}" 持有，与期望来源 "${from}" 不符`,
        { expectedSeq, actualSeq: currentSeq, state: currentStatus, lock: currentStatus }
      );
    }

    const staleRecovered = Boolean(liveness.stale && lockRead.exists);
    if (lockRead.exists) {
      removeFileIfExists(paths.lockFile);
    }

    const nextSeq = currentSeq + 1;
    const effectiveCwd =
      cwd ??
      sanitizeOptionalPathField(lockRead.data?.cwd, "cwd") ??
      sanitizeOptionalPathField(stateRead.data?.cwd, "cwd");
    const effectiveSessionFile =
      sessionFile ??
      sanitizeOptionalPathField(lockRead.data?.sessionFile, "sessionFile") ??
      sanitizeOptionalPathField(stateRead.data?.sessionFile, "sessionFile");

    const newLock = {
      version: TELEPORT_PROTOCOL_VERSION,
      sessionId: paths.sessionId,
      holder: target,
      holderId,
      pid,
      hostname: currentHostname,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
      ...(note ? { note } : {}),
      seq: nextSeq,
      leaseMs,
      acquiredAt: nowIso,
      updatedAt: nowIso,
      expiresAt: new Date(nowMs + leaseMs).toISOString()
    };

    writeExclusiveLockFile(paths.lockFile, newLock);
    const nextState = {
      version: TELEPORT_PROTOCOL_VERSION,
      sessionId: paths.sessionId,
      seq: nextSeq,
      lastTarget: target,
      lastHolderId: holderId,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
      updatedAt: nowIso,
      releasedAt: null
    };
    atomicWriteJson(paths.stateFile, nextState);

    const publicLock = buildPublicLockState({
      paths,
      lockRead: { exists: true, corrupt: false, data: newLock },
      stateRead: { exists: true, corrupt: false, data: nextState },
      liveness: { active: true, stale: false, staleReason: null },
      staleRecovered,
      defaultLeaseMs
    });

    const command = buildTeleportCommand({
      sessionId: paths.sessionId,
      to: target,
      expectedSeq: nextSeq,
      cwd: effectiveCwd
    });
    const commands = buildCommandsForAllTargets({
      sessionId: paths.sessionId,
      expectedSeq: nextSeq,
      cwd: effectiveCwd
    });

    return {
      ok: true,
      sessionId: paths.sessionId,
      from: liveness.active && lockRead.data ? lockRead.data.holder : (stateRead.data?.lastTarget ?? null),
      to: target,
      target,
      seq: nextSeq,
      previousSeq: currentSeq,
      staleRecovered,
      command,
      commands,
      lock: publicLock
    };
  });
}

/**
 * 释放指定会话的接力锁，并在状态文件中保留单调递增后的 seq 基准值。
 */
export async function releaseSessionTeleportLock(inputOrSessionId, maybeOptions = {}) {
  const opts =
    typeof inputOrSessionId === "string"
      ? { ...maybeOptions, sessionId: inputOrSessionId }
      : { ...(inputOrSessionId ?? {}) };

  const paths = resolveSessionArtifactPaths(opts.stateDir, opts.sessionId);
  const expectedSeq = validateExpectedSeq(opts.expectedSeq);
  const holder = opts.holder !== undefined ? validateTeleportTarget(opts.holder, "holder") : undefined;
  const holderId = sanitizeOptionalIdentifier(opts.holderId, 128);
  const force = opts.force === true;
  const defaultLeaseMs = normalizeLeaseMs(opts.defaultLeaseMs, DEFAULT_TELEPORT_LEASE_MS);
  const nowImpl = opts.now ?? Date.now;
  const isPidAliveImpl = opts.isPidAliveImpl ?? isPidAlive;
  const currentHostname = os.hostname();

  return await withSessionTransaction(paths, { nowImpl, isPidAliveImpl }, async () => {
    const nowIso = new Date(nowImpl()).toISOString();
    const stateRead = readJsonRecordSafe(paths.stateFile);
    const lockRead = readJsonRecordSafe(paths.lockFile);
    const liveness = inspectLockLiveness(lockRead, {
      nowMs: nowImpl(),
      isPidAliveImpl,
      currentHostname
    });
    const currentSeq = Math.max(0, safeSeq(stateRead.data?.seq), safeSeq(lockRead.data?.seq));
    const currentStatus = buildPublicLockState({
      paths,
      lockRead,
      stateRead,
      liveness,
      defaultLeaseMs
    });

    if (expectedSeq !== undefined && expectedSeq !== currentSeq) {
      throw new TeleportError(
        TELEPORT_ERROR_CODES.SEQ_CONFLICT,
        `TELEPORT_SEQ_CONFLICT: 期望 seq=${expectedSeq}，但当前会话 seq=${currentSeq}`,
        { expectedSeq, actualSeq: currentSeq, state: currentStatus, lock: currentStatus }
      );
    }

    if (liveness.active && lockRead.data && !force) {
      if (holder && lockRead.data.holder !== holder) {
        throw new TeleportError(
          TELEPORT_ERROR_CODES.LOCK_HELD,
          `TELEPORT_LOCK_HELD: 会话 "${paths.sessionId}" 锁正被 "${lockRead.data.holder}" 持有，无法由 "${holder}" 释放`,
          { expectedSeq, actualSeq: currentSeq, state: currentStatus, lock: currentStatus }
        );
      }
      if (holderId && lockRead.data.holderId && lockRead.data.holderId !== holderId) {
        throw new TeleportError(
          TELEPORT_ERROR_CODES.LOCK_HELD,
          `TELEPORT_LOCK_HELD: 会话 "${paths.sessionId}" 锁 holderId 不匹配，拒绝越权释放`,
          { expectedSeq, actualSeq: currentSeq, state: currentStatus, lock: currentStatus }
        );
      }
    }

    const staleRecovered = Boolean(liveness.stale && lockRead.exists);
    const removed = removeFileIfExists(paths.lockFile);
    const released = Boolean(removed || liveness.active || staleRecovered);

    const effectiveCwd =
      sanitizeOptionalPathField(lockRead.data?.cwd, "cwd") ??
      sanitizeOptionalPathField(stateRead.data?.cwd, "cwd");
    const effectiveSessionFile =
      sanitizeOptionalPathField(lockRead.data?.sessionFile, "sessionFile") ??
      sanitizeOptionalPathField(stateRead.data?.sessionFile, "sessionFile");
    const lastTarget = lockRead.data?.holder ?? stateRead.data?.lastTarget ?? null;

    if (released || stateRead.exists || currentSeq > 0) {
      const nextState = {
        version: TELEPORT_PROTOCOL_VERSION,
        sessionId: paths.sessionId,
        seq: currentSeq,
        lastTarget,
        lastHolderId: lockRead.data?.holderId ?? stateRead.data?.lastHolderId ?? null,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
        updatedAt: nowIso,
        releasedAt: nowIso
      };
      atomicWriteJson(paths.stateFile, nextState);
    }

    const nextPublicLock = buildPublicLockState({
      paths,
      lockRead: { exists: false, corrupt: false, data: null },
      stateRead: {
        exists: currentSeq > 0 || stateRead.exists || released,
        corrupt: false,
        data: {
          version: TELEPORT_PROTOCOL_VERSION,
          sessionId: paths.sessionId,
          seq: currentSeq,
          lastTarget,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
          updatedAt: nowIso,
          releasedAt: nowIso
        }
      },
      liveness: { active: false, stale: false, staleReason: null },
      staleRecovered,
      defaultLeaseMs
    });

    return {
      ok: true,
      released,
      staleRecovered,
      seq: currentSeq,
      lock: nextPublicLock
    };
  });
}
