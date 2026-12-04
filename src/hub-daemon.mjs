import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { redactSecretText } from "#protocol/secrets";
import { killProcessTree } from "#sandbox/process-tree";

/** 默认严格绑定本地回环地址，禁止默认监听 0.0.0.0。 */
export const DEFAULT_HUB_HOST = "127.0.0.1";
/** 默认 Hub 控制面端口（与桌面端 Bridge 端口约定对齐）。 */
export const DEFAULT_HUB_PORT = 30142;
/** 默认单日志文件字节上限（1 MiB）。 */
export const DEFAULT_MAX_LOG_BYTES = 1024 * 1024;
/** 默认轮转归档文件保留数量。 */
export const DEFAULT_MAX_LOG_FILES = 3;
/** 控制面 JSON 请求体上限（64 KiB）。 */
const MAX_CONTROL_BODY_BYTES = 64 * 1024;
/** 最大合法 PID 上界（防 POSIX kill(-1) 或溢出）。 */
const MAX_VALID_PID = 2_147_483_647;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const WINDOWS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EEXIST"]);
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, "..");
const DEFAULT_CLI_ENTRY = path.join(REPO_ROOT, "scripts", "hub-daemon.mjs");

function readPackageVersion() {
  try {
    const raw = fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // 忽略读取异常并回退固定版本号
  }
  return "0.6.0";
}

export const HUB_DAEMON_VERSION = readPackageVersion();

/**
 * 解析默认 Hub 状态目录（`~/.equaxis/hub`）。
 */
export function resolveDefaultHubStateDir(homeDir = os.homedir()) {
  return path.join(path.resolve(String(homeDir || os.homedir())), ".equaxis", "hub");
}

function nowIso() {
  return new Date().toISOString();
}

function pauseSyncMs(ms) {
  try {
    Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
  } catch {
    // 环境禁用 SharedArrayBuffer 时跳过阻塞等待
  }
}

function pauseAsyncMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runWithFsRetry(fn, { maxAttempts = 5, delayMs = 8 } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      if (!WINDOWS_RETRY_CODES.has(error?.code) || attempt === maxAttempts) {
        lastError = error;
        break;
      }
      pauseSyncMs(delayMs * attempt);
    }
  }
  throw lastError;
}

function normalizeHostname(raw) {
  const value = String(raw ?? "").trim();
  const unbracketed = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  return unbracketed.toLowerCase().replace(/\.$/, "");
}

/**
 * 判断主机名或 IP 是否属于本地回环地址（127.0.0.1 / localhost / ::1）。
 */
export function isLoopbackHost(host) {
  if (typeof host !== "string") return false;
  const trimmed = host.trim();
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return false;
  return LOOPBACK_HOSTS.has(normalizeHostname(trimmed));
}

/**
 * 强校验 HTTP Host 请求头必须为合法 loopback 主机（防 DNS Rebinding）。
 */
export function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader || typeof hostHeader !== "string") return false;
  const trimmed = hostHeader.trim();
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return false;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      return false;
    }
    return LOOPBACK_HOSTS.has(normalizeHostname(parsed.hostname));
  } catch {
    return false;
  }
}

/**
 * 校验 Origin 与 Sec-Fetch-Site 头，阻断跨站请求与 null Origin CSRF。
 */
export function isLoopbackOriginAllowed(originHeader, secFetchSiteHeader) {
  if (secFetchSiteHeader === "cross-site") return false;
  if (!originHeader || String(originHeader).trim() === "") return true;
  const trimmed = String(originHeader).trim();
  if (trimmed.toLowerCase() === "null") return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "equaxis:") return true;
    if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) {
      return false;
    }
    return LOOPBACK_HOSTS.has(normalizeHostname(parsed.hostname));
  } catch {
    return false;
  }
}

/**
 * 综合校验 loopback 请求头的 Host / Origin 合法性。
 */
export function validateLoopbackRequestHeaders(headers = {}) {
  const host = typeof headers.host === "string" ? headers.host : undefined;
  if (!isLoopbackHostHeader(host)) {
    return { ok: false, reason: `Forbidden Host header: ${host ?? "<missing>"}` };
  }
  const origin = typeof headers.origin === "string" ? headers.origin : undefined;
  const fetchSite = typeof headers["sec-fetch-site"] === "string" ? headers["sec-fetch-site"] : undefined;
  if (!isLoopbackOriginAllowed(origin, fetchSite)) {
    return { ok: false, reason: `Forbidden Origin header: ${origin ?? "<cross-site>"}` };
  }
  return { ok: true };
}

/**
 * 检测当前是否运行在容器隔离环境内（依据容器标记文件，不轻信裸环境变量）。
 */
export function detectContainerEnvironment({ platform = process.platform, fileExists = fs.existsSync } = {}) {
  if (platform !== "linux") return false;
  try {
    return (
      fileExists("/.dockerenv") ||
      fileExists("/run/.containerenv") ||
      fileExists("/run/systemd/container")
    );
  } catch {
    return false;
  }
}

/**
 * 校验 PID 是否合法且对应进程仍存活。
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

function timingSafeTokenEqual(candidate, expected) {
  if (typeof candidate !== "string" || typeof expected !== "string") return false;
  const a = candidate.trim();
  const b = expected.trim();
  if (!a || !b) return false;
  const aDigest = crypto.createHash("sha256").update(a, "utf8").digest();
  const bDigest = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(aDigest, bDigest);
}

function ensurePrivateDir(dirPath, { platform = process.platform } = {}) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (platform !== "win32") {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // 忽略只读父目录等不可变更权限场景
    }
  }
}

function atomicWriteText(filePath, content, { mode = 0o600, platform = process.platform } = {}) {
  ensurePrivateDir(path.dirname(filePath), { platform });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    if (platform !== "win32") {
      fs.chmodSync(tmpPath, mode);
    }
    runWithFsRetry(() => fs.renameSync(tmpPath, filePath));
    if (platform !== "win32") {
      try {
        fs.chmodSync(filePath, mode);
      } catch {
        // 忽略权限同步兜底失败
      }
    }
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 尽力清理临时文件
    }
    throw error;
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readPidFile(pidFile) {
  try {
    const raw = fs.readFileSync(pidFile, "utf8").trim();
    const parsed = Number.parseInt(raw, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function sanitizeIdentifier(value, fallback = "") {
  const cleaned = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  return cleaned.slice(0, 128) || fallback;
}

function scrubValueSecrets(value, activeToken = "", depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    let out = redactSecretText(value, { mode: "full" });
    if (activeToken && activeToken.length >= 8) {
      out = out.split(activeToken).join("[REDACTED:hub_token]");
    }
    return out;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => scrubValueSecrets(item, activeToken, depth + 1));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(?:hubToken|authToken|apiKey|password|secret|token)$/i.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = scrubValueSecrets(v, activeToken, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function normalizeClientInfo(raw = {}, activeToken = "") {
  const now = nowIso();
  const clientId = sanitizeIdentifier(raw?.clientId ?? raw?.id, `client-${crypto.randomUUID().slice(0, 8)}`);
  const clientType = sanitizeIdentifier(raw?.clientType ?? raw?.kind ?? "cli", "cli");
  const label = sanitizeIdentifier(raw?.label ?? raw?.name ?? clientType, clientType);
  const pid = Number.isInteger(raw?.pid) && raw.pid > 0 ? raw.pid : null;
  const metadata = raw?.metadata && typeof raw.metadata === "object" && !Array.isArray(raw.metadata)
    ? scrubValueSecrets(raw.metadata, activeToken)
    : undefined;
  return {
    clientId,
    clientType,
    label,
    ...(pid ? { pid } : {}),
    attachedAt: typeof raw?.attachedAt === "string" && raw.attachedAt ? raw.attachedAt : now,
    lastSeenAt: now,
    ...(metadata ? { metadata } : {})
  };
}

function normalizeDetachedSession(entry, clientId, activeToken = "") {
  const now = nowIso();
  if (typeof entry === "string") {
    const sessionId = sanitizeIdentifier(entry);
    if (!sessionId) return null;
    return {
      sessionId,
      clientId,
      status: "detached",
      detachedAt: now,
      updatedAt: now
    };
  }
  if (!entry || typeof entry !== "object") return null;
  const sessionId = sanitizeIdentifier(entry.sessionId ?? entry.id);
  if (!sessionId) return null;
  const cleaned = scrubValueSecrets(entry, activeToken);
  return {
    ...cleaned,
    sessionId,
    clientId: sanitizeIdentifier(cleaned.clientId, clientId),
    status: sanitizeIdentifier(cleaned.status, "detached"),
    detachedAt: typeof cleaned.detachedAt === "string" && cleaned.detachedAt ? cleaned.detachedAt : now,
    updatedAt: now
  };
}

function formatHostForUrl(host) {
  const norm = normalizeHostname(host);
  if (norm === "::1" || norm.includes(":")) return `[${norm}]`;
  return norm || "127.0.0.1";
}

function buildHubUrl(host, port) {
  const connectHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `http://${formatHostForUrl(connectHost)}:${port}`;
}

function sendJsonResponse(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_CONTROL_BODY_BYTES) {
      const err = new Error("Request body too large");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const err = new Error("Invalid JSON request body");
    err.statusCode = 400;
    throw err;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const err = new Error("Request body must be a JSON object");
    err.statusCode = 400;
    throw err;
  }
  return parsed;
}

function parseUrlSafe(rawUrl) {
  try {
    return new URL(rawUrl || "/", "http://127.0.0.1");
  } catch {
    return null;
  }
}

function requestJson({ host, port, method = "GET", reqPath = "/", token = null, body = undefined, timeoutMs = 3000 }) {
  return new Promise((resolve, reject) => {
    const connectHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : normalizeHostname(host);
    const hostHeader = `${formatHostForUrl(connectHost)}:${port}`;
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = {
      Host: hostHeader,
      Accept: "application/json"
    };
    if (token) {
      headers["X-Equaxis-Token"] = token;
    }
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload));
    }

    const req = http.request(
      {
        host: connectHost,
        port,
        method,
        path: reqPath,
        headers,
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json
          });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Request timeout after ${timeoutMs}ms (${method} ${reqPath})`));
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function createHubError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/**
 * 创建可选 Detached 本地 Hub Daemon 生命周期管理器。
 *
 * 管理 `hub.pid`、`hub.lock`（排他锁与僵死 PID 回收）、`hub.state.json`、`hub.token`（0o600）
 * 与字节上限轮转 `hub.log`，并提供严格绑定 loopback 的轻量 HTTP 控制面探针。
 */
export function createHubDaemonManager(options = {}) {
  const platform = options.platform ?? process.platform;
  const stateDir = path.resolve(String(options.stateDir ?? resolveDefaultHubStateDir()));
  const rawHost = options.host === undefined || options.host === null || String(options.host).trim() === ""
    ? DEFAULT_HUB_HOST
    : String(options.host).trim();
  const allowNonLoopback = options.allowNonLoopback === true;
  const containerBridge = options.containerBridge === true;

  let effectiveHost = rawHost;
  if (containerBridge) {
    if (!detectContainerEnvironment({ platform }) && !allowNonLoopback) {
      throw createHubError(
        "containerBridge is only permitted inside a verified container environment unless allowNonLoopback is true",
        "EFORBIDDENHOST"
      );
    }
    if (rawHost === DEFAULT_HUB_HOST) {
      effectiveHost = "0.0.0.0";
    }
  } else if (!isLoopbackHost(rawHost) && !allowNonLoopback) {
    throw createHubError(
      `Refusing non-loopback hub bind host "${rawHost}" (default is ${DEFAULT_HUB_HOST}; pass allowNonLoopback: true to override)`,
      "EFORBIDDENHOST"
    );
  }

  const parsedPort = options.port === undefined ? DEFAULT_HUB_PORT : Number(options.port);
  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
    throw createHubError(`Invalid hub port: ${options.port}`, "EINVALPORT");
  }

  const maxLogBytes =
    Number.isInteger(options.maxLogBytes) && options.maxLogBytes >= 32
      ? options.maxLogBytes
      : DEFAULT_MAX_LOG_BYTES;
  const maxLogFiles =
    Number.isInteger(options.maxLogFiles) && options.maxLogFiles >= 0
      ? options.maxLogFiles
      : DEFAULT_MAX_LOG_FILES;
  const version = String(options.version ?? HUB_DAEMON_VERSION);
  const daemonEntry = path.resolve(String(options.daemonEntry ?? DEFAULT_CLI_ENTRY));
  const spawnImpl = options.spawnImpl ?? spawn;

  const files = Object.freeze({
    stateDir,
    pidFile: path.join(stateDir, "hub.pid"),
    lockFile: path.join(stateDir, "hub.lock"),
    stateFile: path.join(stateDir, "hub.state.json"),
    tokenFile: path.join(stateDir, "hub.token"),
    logFile: path.join(stateDir, "hub.log")
  });

  // 仅当此管理器实例以 in-process / 前台控制面模式托管服务端时非空
  let ownedServer = null;

  function sanitizeLogText(text, activeToken = "") {
    let cleaned = redactSecretText(String(text ?? ""), { mode: "full" });
    const candidateToken = activeToken || readTokenSafe();
    if (candidateToken && candidateToken.length >= 8) {
      cleaned = cleaned.split(candidateToken).join("[REDACTED:hub_token]");
    }
    return cleaned.replace(/\r?\n/g, " ");
  }

  function readTokenSafe() {
    try {
      const value = fs.readFileSync(files.tokenFile, "utf8").trim();
      return value || null;
    } catch {
      return null;
    }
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
            if (mode !== 0o600) fs.chmodSync(files.tokenFile, 0o600);
          } catch {
            // 忽略无法 chmod 的只读挂载场景
          }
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
          fs.chmodSync(files.tokenFile, 0o600);
        }
        return token;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        const raced = readTokenSafe();
        if (raced && raced.length >= 32) return raced;
      }
    }

    atomicWriteText(files.tokenFile, `${token}\n`, { mode: 0o600, platform });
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

    for (let idx = fileLimit; idx >= 1; idx -= 1) {
      const dst = archiveLogPath(idx);
      const src = idx === 1 ? files.logFile : archiveLogPath(idx - 1);
      if (fs.existsSync(dst)) {
        runWithFsRetry(() => fs.rmSync(dst, { force: true }));
      }
      if (fs.existsSync(src)) {
        runWithFsRetry(() => fs.renameSync(src, dst));
      }
    }

    atomicWriteText(files.logFile, "", { mode: 0o600, platform });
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
      const suffix = cleanDetails && Object.keys(cleanDetails).length > 0 ? ` ${JSON.stringify(cleanDetails)}` : "";
      let line = `[${nowIso()}] [${String(level || "INFO").toUpperCase()}] ${safeEvent}${suffix}\n`;
      if (Buffer.byteLength(line, "utf8") > maxLogBytes) {
        const ellipsis = "...[truncated]\n";
        const budget = Math.max(16, maxLogBytes - Buffer.byteLength(ellipsis, "utf8"));
        line = `${Buffer.from(line, "utf8").subarray(0, budget).toString("utf8")}${ellipsis}`;
      }
      const lineBytes = Buffer.byteLength(line, "utf8");
      let currentBytes = 0;
      try {
        if (fs.existsSync(files.logFile)) {
          currentBytes = fs.statSync(files.logFile).size;
        }
      } catch {
        currentBytes = 0;
      }
      if (currentBytes > 0 && currentBytes + lineBytes > maxLogBytes) {
        rotateLog({ force: true, maxBytes: maxLogBytes, maxFiles: maxLogFiles });
      }
      fs.appendFileSync(files.logFile, line, { encoding: "utf8", mode: 0o600 });
      if (platform !== "win32") {
        try {
          fs.chmodSync(files.logFile, 0o600);
        } catch {
          // 忽略权限调整错误
        }
      }
    } catch {
      // 日志落盘异常不得阻断控制面核心生命周期
    }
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
        try {
          const retryRaw = fs.readFileSync(files.lockFile, "utf8").trim();
          if (retryRaw) return inspectParsedLock(retryRaw);
        } catch {
          // 交由下方空锁判定处理
        }
      }
      return { exists: true, locked: false, stale: true, holder: null, reason: "empty_lock" };
    }

    return inspectParsedLock(trimmed);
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

  function acquireLock({ mode = "running", lockToken = crypto.randomUUID(), port = parsedPort } = {}) {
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
        try {
          fs.chmodSync(files.lockFile, 0o600);
        } catch {
          // 忽略只读权限误差
        }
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
        const claimedCheck = claimedRaw ? inspectParsedLock(claimedRaw) : { stale: true, holder: null };
        if (!claimedCheck.stale) {
          try {
            if (!fs.existsSync(files.lockFile)) {
              runWithFsRetry(() => fs.renameSync(staleClaimPath, files.lockFile));
            }
          } catch {
            // 归还失败不影响安全退让
          }
          throw createHubError(
            `Hub daemon lock was claimed concurrently by PID ${claimedCheck.holder?.pid ?? "unknown"}`,
            "EALREADYRUNNING",
            { pid: claimedCheck.holder?.pid ?? null }
          );
        }
        reclaimedStale = true;
        const stalePid = claimedCheck.holder?.pid ?? info.holder?.pid ?? null;
        try {
          fs.rmSync(staleClaimPath, { force: true });
        } catch {
          // 忽略临时文件清理失败
        }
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
          try {
            fs.rmSync(staleClaimPath, { force: true });
          } catch {
            // 忽略残留清理
          }
        }
      }
    }
  }

  function cleanupStalePidFile(expectedStalePid = null) {
    const pid = readPidFile(files.pidFile);
    if (!pid) return;
    if (!isPidAlive(pid) || (expectedStalePid && pid === expectedStalePid)) {
      try {
        fs.rmSync(files.pidFile, { force: true });
      } catch {
        // 忽略清理异常
      }
    }
  }

  function releaseLock(expectedLockToken) {
    try {
      const current = readJsonSafe(files.lockFile);
      if (current && current.lockToken === expectedLockToken) {
        runWithFsRetry(() => fs.rmSync(files.lockFile, { force: true }));
      }
    } catch {
      // 忽略锁释放异常
    }
  }

  function handoffLockToCurrentProcess(launchToken, daemonLockToken, port) {
    if (!fs.existsSync(files.lockFile)) {
      acquireLock({ mode: "running", lockToken: daemonLockToken, port });
      return;
    }
    const current = readJsonSafe(files.lockFile);
    if (launchToken && current?.lockToken && current.lockToken !== launchToken) {
      throw createHubError("Hub launch lock ownership mismatch", "EALREADYRUNNING");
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
    atomicWriteText(files.stateFile, `${JSON.stringify(safeState, null, 2)}\n`, { mode: 0o600, platform });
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
    const stateHost = typeof diskState?.host === "string" && diskState.host.trim()
      ? diskState.host.trim()
      : effectiveHost;
    const statePort = Number(diskState?.port ?? 0);
    const port = Number.isInteger(statePort) && statePort > 0 ? statePort : parsedPort;
    return {
      host: stateHost === "0.0.0.0" || stateHost === "::" ? "127.0.0.1" : stateHost,
      port
    };
  }

  /**
   * 在当前进程启动并运行 Hub HTTP 控制面（供 `inProcess: true`、`--foreground` 或 detached 子进程使用）。
   */
  async function startControlPlane({ launchToken = null, handleSignals = false } = {}) {
    if (ownedServer) {
      throw createHubError("This manager instance already owns a running Hub server", "EALREADYRUNNING", {
        pid: process.pid
      });
    }

    const daemonLockToken = crypto.randomUUID();
    if (launchToken) {
      handoffLockToCurrentProcess(launchToken, daemonLockToken, parsedPort);
    } else {
      acquireLock({ mode: "running", lockToken: daemonLockToken, port: parsedPort });
    }

    const token = ensureToken();
    const priorState = readStateSafe();
    const startedAt = nowIso();
    const startedMs = Date.now();

    const runtimeState = {
      pid: process.pid,
      host: effectiveHost,
      port: parsedPort,
      status: "running",
      startedAt,
      updatedAt: startedAt,
      activeClients: [],
      detachedSessions: Array.isArray(priorState?.detachedSessions)
        ? priorState.detachedSessions
            .map((s) => normalizeDetachedSession(s, s?.clientId ?? "restored", token))
            .filter(Boolean)
        : [],
      version
    };

    let boundPort = parsedPort;
    let stopping = false;
    let stopPromise = null;

    const persistState = () => {
      runtimeState.port = boundPort;
      runtimeState.updatedAt = nowIso();
      writeStateFile(runtimeState);
    };

    const buildPublicHealth = () => ({
      ok: true,
      status: runtimeState.status,
      service: "equaxis-hub",
      version: runtimeState.version,
      pid: runtimeState.pid,
      host: runtimeState.host,
      port: boundPort,
      startedAt: runtimeState.startedAt,
      uptimeMs: Math.max(0, Date.now() - startedMs),
      activeClientCount: runtimeState.activeClients.length,
      detachedSessionCount: runtimeState.detachedSessions.length
    });

    const buildFullStatus = () => ({
      ok: true,
      running: !stopping && runtimeState.status === "running",
      pid: runtimeState.pid,
      host: runtimeState.host,
      port: boundPort,
      url: buildHubUrl(runtimeState.host, boundPort),
      startedAt: runtimeState.startedAt,
      updatedAt: runtimeState.updatedAt,
      uptimeMs: Math.max(0, Date.now() - startedMs),
      activeClients: runtimeState.activeClients,
      detachedSessions: runtimeState.detachedSessions,
      version: runtimeState.version
    });

    const applyAttach = (rawClientInfo = {}) => {
      const client = normalizeClientInfo(rawClientInfo, token);
      const idx = runtimeState.activeClients.findIndex((c) => c.clientId === client.clientId);
      if (idx >= 0) {
        runtimeState.activeClients[idx] = {
          ...runtimeState.activeClients[idx],
          ...client,
          attachedAt: runtimeState.activeClients[idx].attachedAt
        };
      } else {
        runtimeState.activeClients.push(client);
      }

      const claimDetached = rawClientInfo?.claimDetached === true || rawClientInfo?.claimSessions === true;
      const restoredSessions = runtimeState.detachedSessions.map((item) => ({ ...item }));
      if (claimDetached && restoredSessions.length > 0) {
        runtimeState.detachedSessions = [];
      }
      persistState();
      appendLog("info", "client_attached", {
        clientId: client.clientId,
        clientType: client.clientType,
        activeClients: runtimeState.activeClients.length,
        restoredSessions: restoredSessions.length
      }, token);

      return {
        ok: true,
        client,
        activeClients: runtimeState.activeClients,
        detachedSessions: runtimeState.detachedSessions,
        restoredSessions,
        state: buildFullStatus()
      };
    };

    const applyDetach = (clientIdRaw, sessionsRaw = []) => {
      const clientId = sanitizeIdentifier(clientIdRaw);
      if (!clientId) {
        throw createHubError("detach requires a non-empty clientId", "EINVAL");
      }
      runtimeState.activeClients = runtimeState.activeClients.filter((c) => c.clientId !== clientId);

      const incoming = Array.isArray(sessionsRaw) ? sessionsRaw : [];
      const mergedMap = new Map();
      for (const existing of runtimeState.detachedSessions) {
        if (existing?.sessionId) mergedMap.set(existing.sessionId, existing);
      }
      for (const rawSess of incoming) {
        const normalized = normalizeDetachedSession(rawSess, clientId, token);
        if (!normalized) continue;
        const prev = mergedMap.get(normalized.sessionId);
        mergedMap.set(normalized.sessionId, prev
          ? { ...prev, ...normalized, detachedAt: prev.detachedAt ?? normalized.detachedAt }
          : normalized);
      }
      runtimeState.detachedSessions = [...mergedMap.values()];
      persistState();
      appendLog("info", "client_detached", {
        clientId,
        savedSessions: incoming.length,
        detachedSessions: runtimeState.detachedSessions.length,
        activeClients: runtimeState.activeClients.length
      }, token);

      return {
        ok: true,
        clientId,
        activeClients: runtimeState.activeClients,
        detachedSessions: runtimeState.detachedSessions,
        state: buildFullStatus()
      };
    };

    const shutdown = async ({ exitProcess = false } = {}) => {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        stopping = true;
        runtimeState.status = "stopped";
        runtimeState.pid = null;
        runtimeState.activeClients = [];
        runtimeState.stoppedAt = nowIso();
        runtimeState.updatedAt = runtimeState.stoppedAt;
        try {
          writeStateFile(runtimeState);
        } catch {
          // 忽略退出写入错误
        }
        try {
          const curPid = readPidFile(files.pidFile);
          if (!curPid || curPid === process.pid) {
            runWithFsRetry(() => fs.rmSync(files.pidFile, { force: true }));
          }
        } catch {
          // 忽略 PID 清理错误
        }
        releaseLock(daemonLockToken);
        appendLog("info", "daemon_stopped", { port: boundPort }, token);

        await new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          const timer = setTimeout(finish, 1500);
          timer.unref?.();
          try {
            server.closeAllConnections?.();
            server.close(() => {
              clearTimeout(timer);
              finish();
            });
          } catch {
            clearTimeout(timer);
            finish();
          }
        });

        if (ownedServer?.server === server) {
          ownedServer = null;
        }
        if (handleSignals) {
          process.off("SIGINT", onSignal);
          process.off("SIGTERM", onSignal);
        }
        if (exitProcess) {
          process.exit(0);
        }
      })();
      return stopPromise;
    };

    const onSignal = () => {
      void shutdown({ exitProcess: true });
    };

    const server = http.createServer(async (req, res) => {
      try {
        const headerCheck = validateLoopbackRequestHeaders(req.headers);
        if (!headerCheck.ok) {
          sendJsonResponse(res, 403, { ok: false, error: headerCheck.reason });
          return;
        }

        const parsedUrl = parseUrlSafe(req.url);
        if (!parsedUrl) {
          sendJsonResponse(res, 400, { ok: false, error: "Malformed request URL" });
          return;
        }

        // 严禁通过 URL query 传递 token
        if (parsedUrl.searchParams.has("token") || parsedUrl.searchParams.has("access_token")) {
          sendJsonResponse(res, 400, {
            ok: false,
            error: "Token must not be passed in URL query parameters; use X-Equaxis-Token header"
          });
          return;
        }

        const pathname = parsedUrl.pathname;
        const method = String(req.method || "GET").toUpperCase();

        // /healthz 公开只读探针：仅返回非敏感状态
        if (pathname === "/healthz") {
          if (method !== "GET" && method !== "HEAD") {
            sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
            return;
          }
          if (method === "HEAD") {
            res.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff"
            });
            res.end();
            return;
          }
          sendJsonResponse(res, 200, buildPublicHealth());
          return;
        }

        const isKnownRoute =
          pathname === "/status" ||
          pathname === "/attach" ||
          pathname === "/detach" ||
          pathname === "/stop";

        if (!isKnownRoute) {
          sendJsonResponse(res, 404, { ok: false, error: "Not Found" });
          return;
        }

        // 其余控制面端点全部强制校验 X-Equaxis-Token
        const rawHeaderToken = req.headers["x-equaxis-token"];
        const candidateToken = typeof rawHeaderToken === "string" ? rawHeaderToken : "";
        if (!timingSafeTokenEqual(candidateToken, token)) {
          sendJsonResponse(res, 401, { ok: false, error: "Unauthorized" });
          return;
        }

        if (pathname === "/status") {
          if (method !== "GET") {
            sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
            return;
          }
          sendJsonResponse(res, 200, buildFullStatus());
          return;
        }

        if (method !== "POST") {
          sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
          return;
        }

        const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
        const hasTransferEncoding = Boolean(req.headers["transfer-encoding"]);
        if (contentType && !contentType.includes("application/json")) {
          sendJsonResponse(res, 415, { ok: false, error: "Content-Type must be application/json" });
          return;
        }
        if (!contentType && (Number(req.headers["content-length"] ?? 0) > 0 || hasTransferEncoding)) {
          sendJsonResponse(res, 415, { ok: false, error: "Content-Type must be application/json" });
          return;
        }

        const body = await readJsonBody(req);

        if (pathname === "/attach") {
          sendJsonResponse(res, 200, applyAttach(body));
          return;
        }

        if (pathname === "/detach") {
          const clientId = body.clientId ?? body.id;
          const sessions = body.sessions ?? [];
          if (!sanitizeIdentifier(clientId)) {
            sendJsonResponse(res, 400, { ok: false, error: "clientId is required" });
            return;
          }
          sendJsonResponse(res, 200, applyDetach(clientId, sessions));
          return;
        }

        if (pathname === "/stop") {
          const exitOnStop = Boolean(launchToken || handleSignals);
          res.once("finish", () => {
            void shutdown({ exitProcess: exitOnStop });
          });
          sendJsonResponse(res, 200, { ok: true, stopping: true, pid: process.pid });
        }
      } catch (error) {
        const code = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
        sendJsonResponse(res, code, {
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    });

    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(parsedPort, effectiveHost, () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch (error) {
      releaseLock(daemonLockToken);
      throw error;
    }

    const address = server.address();
    boundPort = address && typeof address === "object" ? address.port : parsedPort;

    atomicWriteText(files.pidFile, `${process.pid}\n`, { mode: 0o600, platform });
    if (launchToken) {
      handoffLockToCurrentProcess(null, daemonLockToken, boundPort);
    } else {
      const lockPayload = JSON.stringify({
        pid: process.pid,
        lockToken: daemonLockToken,
        mode: "running",
        host: effectiveHost,
        port: boundPort,
        startedAt,
        startedMs
      });
      atomicWriteText(files.lockFile, `${lockPayload}\n`, { mode: 0o600, platform });
    }
    persistState();
    appendLog("info", "daemon_started", {
      pid: process.pid,
      host: effectiveHost,
      port: boundPort,
      mode: launchToken ? "detached" : handleSignals ? "foreground" : "in-process"
    }, token);

    if (handleSignals) {
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
    }

    ownedServer = {
      server,
      shutdown,
      applyAttach,
      applyDetach,
      buildFullStatus,
      getPort: () => boundPort
    };

    return buildFullStatus();
  }

  /**
   * 启动 Hub Daemon：默认拉起真正的 detached 后台子进程；传入 `{ inProcess: true }` 时启动同进程控制面。
   */
  async function startDetached(startOpts = {}) {
    if (startOpts.inProcess === true) {
      return await startControlPlane({ handleSignals: false });
    }

    if (ownedServer) {
      throw createHubError("Hub daemon is already running in this process", "EALREADYRUNNING", {
        pid: process.pid
      });
    }

    const launchToken = crypto.randomUUID();
    acquireLock({ mode: "starting", lockToken: launchToken, port: parsedPort });

    let child = null;
    let childExited = null;
    try {
      ensureToken();

      const args = [
        daemonEntry,
        "__daemon",
        "--state-dir",
        stateDir,
        "--host",
        effectiveHost,
        "--port",
        String(parsedPort),
        "--max-log-bytes",
        String(maxLogBytes),
        "--max-log-files",
        String(maxLogFiles)
      ];
      if (allowNonLoopback || containerBridge) {
        args.push("--allow-non-loopback");
      }

      const childEnv = {
        ...process.env,
        EQUAXIS_HUB_LAUNCH_TOKEN: launchToken
      };

      child = spawnImpl(process.execPath, args, {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env: childEnv
      });

      if (!child || !child.pid) {
        throw createHubError("Failed to spawn detached Hub daemon process", "ESPAWNFAILED");
      }

      child.once("exit", (code, signal) => {
        childExited = { code, signal };
      });
      child.once("error", (err) => {
        childExited = { code: 1, signal: null, error: err };
      });
      child.unref();

      const timeoutMs =
        Number.isFinite(startOpts.startTimeoutMs) && startOpts.startTimeoutMs > 0
          ? Number(startOpts.startTimeoutMs)
          : 10_000;
      const deadline = Date.now() + timeoutMs;

      while (Date.now() < deadline) {
        if (childExited) {
          const detail = childExited.error?.message ?? `code=${childExited.code} signal=${childExited.signal}`;
          throw createHubError(`Detached Hub daemon exited before becoming ready (${detail})`, "ESTARTFAILED");
        }

        const diskState = readStateSafe();
        if (diskState?.pid === child.pid && diskState?.status === "running" && Number(diskState?.port) > 0) {
          const { host: probeHost, port: probePort } = resolveConnectionFromState(diskState);
          try {
            const res = await requestJson({
              host: probeHost,
              port: probePort,
              method: "GET",
              reqPath: "/healthz",
              timeoutMs: 1000
            });
            if (res.status === 200 && res.json?.ok === true && res.json?.pid === child.pid) {
              return await status();
            }
          } catch {
            // 服务端口尚未就绪时继续短轮询等待
          }
        }
        await pauseAsyncMs(25);
      }

      throw createHubError(`Timed out waiting ${timeoutMs}ms for detached Hub daemon readiness`, "ESTARTTIMEOUT");
    } catch (error) {
      if (child?.pid && isPidAlive(child.pid) && !childExited) {
        await killProcessTree(child.pid, { platform, timeoutMs: 2000 }).catch(() => {});
      }
      releaseLock(launchToken);
      throw error;
    }
  }

  /**
   * 查询 Hub Daemon 运行态；若持有进程已退出则如实标记 stale 并报告 `running: false`。
   */
  async function status() {
    if (ownedServer) {
      return {
        ...ownedServer.buildFullStatus(),
        stateDir,
        logBytes: fs.existsSync(files.logFile) ? fs.statSync(files.logFile).size : 0,
        lock: inspectLock()
      };
    }

    const diskState = readStateSafe();
    const lockInfo = inspectLock();
    const livePid = resolveLivePidFromDisk(diskState, lockInfo);
    const logBytes = fs.existsSync(files.logFile) ? fs.statSync(files.logFile).size : 0;

    if (!livePid) {
      const stale = Boolean(
        readPidFile(files.pidFile) ||
        lockInfo.stale ||
        (diskState?.status === "running" && diskState?.pid)
      );
      return {
        ok: true,
        running: false,
        stale,
        pid: null,
        stalePid: readPidFile(files.pidFile) ?? diskState?.pid ?? null,
        host: diskState?.host ?? effectiveHost,
        port: diskState?.port ?? null,
        url: null,
        startedAt: diskState?.startedAt ?? null,
        updatedAt: diskState?.updatedAt ?? null,
        uptimeMs: 0,
        activeClients: [],
        detachedSessions: Array.isArray(diskState?.detachedSessions) ? diskState.detachedSessions : [],
        version: diskState?.version ?? version,
        stateDir,
        logBytes,
        lock: lockInfo
      };
    }

    const { host: connHost, port: connPort } = resolveConnectionFromState(diskState);
    const token = readTokenSafe();
    if (connPort > 0 && token) {
      try {
        const res = await requestJson({
          host: connHost,
          port: connPort,
          method: "GET",
          reqPath: "/status",
          token,
          timeoutMs: 2000
        });
        if (res.status === 200 && res.json?.ok) {
          return {
            ...res.json,
            reachable: true,
            stateDir,
            logBytes,
            lock: lockInfo
          };
        }
      } catch {
        // 控制面不可达时回退磁盘状态并显式标明 reachable: false
      }
    }

    return {
      ok: true,
      running: true,
      reachable: false,
      pid: livePid,
      host: diskState?.host ?? connHost,
      port: connPort || null,
      url: connPort ? buildHubUrl(connHost, connPort) : null,
      startedAt: diskState?.startedAt ?? null,
      updatedAt: diskState?.updatedAt ?? null,
      uptimeMs: diskState?.startedAt ? Math.max(0, Date.now() - Date.parse(diskState.startedAt)) : 0,
      activeClients: Array.isArray(diskState?.activeClients) ? diskState.activeClients : [],
      detachedSessions: Array.isArray(diskState?.detachedSessions) ? diskState.detachedSessions : [],
      version: diskState?.version ?? version,
      stateDir,
      logBytes,
      lock: lockInfo
    };
  }

  /**
   * 客户端接入/重连控制面，返回当前活跃客户端及已保留的 detached 后台会话状态。
   */
  async function attach(clientInfo = {}) {
    if (ownedServer) {
      return ownedServer.applyAttach(clientInfo);
    }

    const current = await status();
    if (!current.running || !current.port) {
      throw createHubError("Hub daemon is not running", "ENOTRUNNING");
    }
    const token = readTokenSafe();
    if (!token) {
      throw createHubError("Hub token file is missing", "EMISSINGTOKEN");
    }

    const { host: connHost, port: connPort } = resolveConnectionFromState(current);
    const res = await requestJson({
      host: connHost,
      port: connPort,
      method: "POST",
      reqPath: "/attach",
      token,
      body: clientInfo && typeof clientInfo === "object" ? clientInfo : {},
      timeoutMs: 3000
    });
    if (res.status !== 200 || !res.json?.ok) {
      throw createHubError(
        res.json?.error || `Failed to attach client (HTTP ${res.status})`,
        "ECONTROLFAILED",
        { status: res.status }
      );
    }
    return res.json;
  }

  /**
   * 客户端断开并保留后台会话与待处理状态，实现关窗不中断。
   */
  async function detach(clientId, sessions = []) {
    const cleanClientId = sanitizeIdentifier(clientId);
    if (!cleanClientId) {
      throw createHubError("detach requires a non-empty clientId", "EINVAL");
    }
    if (ownedServer) {
      return ownedServer.applyDetach(cleanClientId, sessions);
    }

    const current = await status();
    if (!current.running || !current.port) {
      throw createHubError("Hub daemon is not running", "ENOTRUNNING");
    }
    const token = readTokenSafe();
    if (!token) {
      throw createHubError("Hub token file is missing", "EMISSINGTOKEN");
    }

    const { host: connHost, port: connPort } = resolveConnectionFromState(current);
    const res = await requestJson({
      host: connHost,
      port: connPort,
      method: "POST",
      reqPath: "/detach",
      token,
      body: {
        clientId: cleanClientId,
        sessions: Array.isArray(sessions) ? sessions : []
      },
      timeoutMs: 3000
    });
    if (res.status !== 200 || !res.json?.ok) {
      throw createHubError(
        res.json?.error || `Failed to detach client (HTTP ${res.status})`,
        "ECONTROLFAILED",
        { status: res.status }
      );
    }
    return res.json;
  }

  /**
   * 优雅停止运行中的 Hub Daemon，并在退出后彻底清理 `hub.pid` 与 `hub.lock`。
   */
  async function stop(stopOpts = {}) {
    if (ownedServer) {
      const pid = process.pid;
      await ownedServer.shutdown({ exitProcess: false });
      return { ok: true, stopped: true, pid, stateDir };
    }

    const diskState = readStateSafe();
    const lockInfo = inspectLock();
    const livePid = resolveLivePidFromDisk(diskState, lockInfo);

    if (!livePid) {
      let cleanedStale = false;
      if (fs.existsSync(files.pidFile)) {
        runWithFsRetry(() => fs.rmSync(files.pidFile, { force: true }));
        cleanedStale = true;
      }
      if (lockInfo.stale && fs.existsSync(files.lockFile)) {
        runWithFsRetry(() => fs.rmSync(files.lockFile, { force: true }));
        cleanedStale = true;
      }
      if (diskState && diskState.status === "running") {
        writeStateFile({
          ...diskState,
          pid: null,
          status: "stopped",
          activeClients: [],
          stoppedAt: nowIso(),
          updatedAt: nowIso()
        });
        cleanedStale = true;
      }
      return { ok: true, stopped: false, alreadyStopped: true, cleanedStale, stateDir };
    }

    const { host: connHost, port: connPort } = resolveConnectionFromState(diskState);
    const token = readTokenSafe();
    const timeoutMs =
      Number.isFinite(stopOpts.timeoutMs) && stopOpts.timeoutMs > 0
        ? Number(stopOpts.timeoutMs)
        : 4000;

    if (connPort > 0 && token) {
      try {
        await requestJson({
          host: connHost,
          port: connPort,
          method: "POST",
          reqPath: "/stop",
          token,
          body: {},
          timeoutMs: Math.min(2000, timeoutMs)
        });
      } catch {
        // 进程快速退出可能引起连接关闭，继续轮询 PID 退出状态
      }
    }

    const gracefulDeadline = Date.now() + timeoutMs;
    while (Date.now() < gracefulDeadline && isPidAlive(livePid)) {
      await pauseAsyncMs(25);
    }

    if (isPidAlive(livePid)) {
      await killProcessTree(livePid, { platform, signal: "SIGTERM", timeoutMs: 2500 });
      const termDeadline = Date.now() + 1000;
      while (Date.now() < termDeadline && isPidAlive(livePid)) {
        await pauseAsyncMs(25);
      }
      if (isPidAlive(livePid)) {
        await killProcessTree(livePid, { platform, signal: "SIGKILL", timeoutMs: 2500 });
      }
    }

    // 兜底清理残留锁、PID 与停止状态（仅当 PID 已确认退出且归属一致）
    if (!isPidAlive(livePid)) {
      const pidOnDisk = readPidFile(files.pidFile);
      if (!pidOnDisk || pidOnDisk === livePid) {
        try {
          runWithFsRetry(() => fs.rmSync(files.pidFile, { force: true }));
        } catch {
          // ignore
        }
      }
      const lockOnDisk = readJsonSafe(files.lockFile);
      if (lockOnDisk?.pid === livePid || inspectLock().stale) {
        try {
          runWithFsRetry(() => fs.rmSync(files.lockFile, { force: true }));
        } catch {
          // ignore
        }
      }
      const latestState = readStateSafe();
      if (latestState && latestState.status === "running" && (!latestState.pid || latestState.pid === livePid)) {
        writeStateFile({
          ...latestState,
          pid: null,
          status: "stopped",
          activeClients: [],
          stoppedAt: nowIso(),
          updatedAt: nowIso()
        });
      }
    }

    return { ok: true, stopped: !isPidAlive(livePid), pid: livePid, stateDir };
  }

  return {
    stateDir,
    host: effectiveHost,
    port: parsedPort,
    version,
    files,
    startDetached,
    startForeground: (opts = {}) => startControlPlane({ ...opts, handleSignals: opts.handleSignals ?? true }),
    status,
    attach,
    detach,
    stop,
    rotateLog,
    appendLog,
    ensureToken,
    readToken: readTokenSafe
  };
}
