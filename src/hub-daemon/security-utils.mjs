import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEquaxisHomeDir } from "#protocol/equaxis-paths";
import {
  NON_SECRET_TOKEN_COUNT_KEY_RE,
  SENSITIVE_KEY_RE,
  STRUCTURAL_METADATA_KEYS,
  redactSecretText
} from "#protocol/secrets";

/** 默认严格绑定本地回环地址，禁止默认监听 0.0.0.0。 */
export const DEFAULT_HUB_HOST = "127.0.0.1";
/** 默认 Hub 控制面端口（与桌面端 Bridge 默认端口 30142 错开）。 */
export const DEFAULT_HUB_PORT = 30143;
/** 桌面端 Bridge Server 默认端口与 Vite 开发端口。 */
export const DESKTOP_BRIDGE_DEFAULT_PORT = 30142;
export const VITE_DEV_PORT = 5173;
/** 默认单日志文件字节上限（1 MiB）。 */
export const DEFAULT_MAX_LOG_BYTES = 1024 * 1024;
/** 默认轮转归档文件保留数量。 */
export const DEFAULT_MAX_LOG_FILES = 3;
/** 默认托管事件环形缓冲区最大条目数。 */
export const DEFAULT_MAX_EVENT_BUFFER_SIZE = 2000;
/** 控制面 JSON 请求体上限（64 KiB）。 */
export const MAX_CONTROL_BODY_BYTES = 64 * 1024;
/** 会话提示词 JSON 请求体上限（16 MiB，允许携带图片或长上下文）。 */
export const MAX_PROMPT_BODY_BYTES = 16 * 1024 * 1024;
/** 最大合法 PID 上界（防 POSIX kill(-1) 或溢出）。 */
export const MAX_VALID_PID = 2_147_483_647;

export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
export const VALID_PERMISSION_MODES = new Set([
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypass",
  "zen"
]);
export const VALID_EXECUTION_ENVS = new Set(["local", "cloud", "ssh"]);
export const SAFE_SSH_HOST_RE = /^[A-Za-z0-9._@:\-\[\]]+$/;
export const STRUCTURAL_EVENT_KEYS = new Set([
  ...STRUCTURAL_METADATA_KEYS,
  "messageId",
  "toolId",
  "approvalId",
  "id",
  "type",
  "modelLabel",
  "thinkingLevel",
  "executionEnv"
]);
const WINDOWS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EEXIST"]);
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(MODULE_DIR, "..", "..");
export const DEFAULT_CLI_ENTRY = path.join(REPO_ROOT, "scripts", "hub-daemon.mjs");

function readPackageVersion() {
  try {
    const raw = fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    return "0.6.0";
  }
  return "0.6.0";
}

export const HUB_DAEMON_VERSION = readPackageVersion();

/**
 * 解析默认 Hub 状态目录：未显式传入 `homeDir` 时优先尊重 `EQUAXIS_HUB_STATE_DIR`，否则回退 `~/.equaxis/hub`。
 */
export function resolveDefaultHubStateDir(homeDir) {
  if (homeDir === undefined) {
    const envStateDir = process.env.EQUAXIS_HUB_STATE_DIR?.trim();
    if (envStateDir) {
      return path.resolve(envStateDir);
    }
  }
  return path.join(resolveEquaxisHomeDir(homeDir), "hub");
}

export function nowIso() {
  return new Date().toISOString();
}

export function pauseSyncMs(ms) {
  try {
    Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
    return true;
  } catch {
    return false;
  }
}

export function pauseAsyncMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function runWithFsRetry(fn, { maxAttempts = 5, delayMs = 8 } = {}) {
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

export function normalizeHostname(raw) {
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

function getEffectiveUrlPort(parsed) {
  if (parsed.port) return Number(parsed.port);
  return parsed.protocol === "https:" || parsed.protocol === "wss:" ? 443 : 80;
}

function buildHubAllowedPortSet(ports, allowDevOrigin = false) {
  const set = new Set([DEFAULT_HUB_PORT, DESKTOP_BRIDGE_DEFAULT_PORT]);
  if (allowDevOrigin) {
    set.add(VITE_DEV_PORT);
  }
  if (ports) {
    for (const p of ports) {
      if (Number.isInteger(p) && p > 0 && p <= 65535) {
        set.add(p);
      }
    }
  }
  return set;
}

function normalizeOriginKey(rawOrigin) {
  const trimmed = String(rawOrigin ?? "").trim();
  if (!trimmed || trimmed.toLowerCase() === "null") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "equaxis:") {
      return parsed.hostname.toLowerCase() === "app" ? "equaxis://app" : null;
    }
    if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) {
      return null;
    }
    const host = normalizeHostname(parsed.hostname);
    if (!host) return null;
    const port = getEffectiveUrlPort(parsed);
    const schemeGroup = parsed.protocol === "https:" || parsed.protocol === "wss:" ? "https" : "http";
    return `${schemeGroup}://${host}:${port}`;
  } catch {
    return null;
  }
}

/**
 * 校验 Origin 与 Sec-Fetch-Site 头，阻断跨站请求、非受信任本地端口及 null Origin CSRF。
 */
export function isLoopbackOriginAllowed(originHeader, secFetchSiteHeader, options = {}) {
  const fetchSiteLower = String(secFetchSiteHeader ?? "").trim().toLowerCase();
  if (fetchSiteLower === "cross-site") return false;
  if (!originHeader || String(originHeader).trim() === "") {
    return fetchSiteLower !== "same-site";
  }
  const trimmed = String(originHeader).trim();
  if (trimmed.toLowerCase() === "null") return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "equaxis:") {
      return parsed.hostname.toLowerCase() === "app";
    }
    if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) {
      return false;
    }
    if (!LOOPBACK_HOSTS.has(normalizeHostname(parsed.hostname))) {
      return false;
    }
    const allowedPorts = buildHubAllowedPortSet(
      options?.allowedPorts,
      options?.allowDevOrigin === true
    );
    return allowedPorts.has(getEffectiveUrlPort(parsed));
  } catch {
    return false;
  }
}

/**
 * 综合校验 loopback 请求头的 Host / Origin 合法性。
 */
export function validateLoopbackRequestHeaders(headers = {}, options = {}) {
  const host = typeof headers.host === "string" ? headers.host : undefined;
  if (!isLoopbackHostHeader(host)) {
    return { ok: false, reason: `Forbidden Host header: ${host ?? "<missing>"}` };
  }
  const origin = typeof headers.origin === "string" ? headers.origin : undefined;
  const fetchSite =
    typeof headers["sec-fetch-site"] === "string" ? headers["sec-fetch-site"] : undefined;
  if (!isLoopbackOriginAllowed(origin, fetchSite, options)) {
    return { ok: false, reason: `Forbidden Origin header: ${origin ?? "<cross-site>"}` };
  }
  return { ok: true };
}

/**
 * 在显式启用 `--allow-non-loopback` 或容器桥接时，放行合法非回环 Host 并按同源与白名单校验 Origin 与跨站 CSRF 头部。
 */
export function validateNonLoopbackRequestHeaders(headers = {}, options = {}) {
  const host = typeof headers.host === "string" ? headers.host.trim() : "";
  if (!host || /[\s/@\\]/.test(host)) {
    return { ok: false, reason: `Invalid Host header: ${headers.host ?? "<missing>"}` };
  }
  let parsedHost;
  try {
    parsedHost = new URL(`http://${host}`);
    if (
      parsedHost.username ||
      parsedHost.password ||
      parsedHost.pathname !== "/" ||
      parsedHost.search ||
      parsedHost.hash
    ) {
      return { ok: false, reason: `Invalid Host header: ${host}` };
    }
  } catch {
    return { ok: false, reason: `Invalid Host header: ${host}` };
  }
  const fetchSite =
    typeof headers["sec-fetch-site"] === "string"
      ? headers["sec-fetch-site"].trim().toLowerCase()
      : "";
  if (fetchSite === "cross-site") {
    return { ok: false, reason: "Forbidden cross-site Origin header" };
  }
  const origin = typeof headers.origin === "string" ? headers.origin.trim() : "";
  if (!origin) {
    if (fetchSite === "same-site") {
      return { ok: false, reason: "Forbidden same-site request without Origin header" };
    }
    return { ok: true };
  }
  if (origin.toLowerCase() === "null") {
    return { ok: false, reason: "Forbidden null Origin header" };
  }

  const normalizedOrigin = normalizeOriginKey(origin);
  if (!normalizedOrigin) {
    return { ok: false, reason: `Forbidden Origin header: ${origin}` };
  }
  if (normalizedOrigin === "equaxis://app") {
    return { ok: true };
  }

  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return { ok: false, reason: `Forbidden Origin header: ${origin}` };
  }
  const originHost = normalizeHostname(parsedOrigin.hostname);
  const originPort = getEffectiveUrlPort(parsedOrigin);
  const requestHostname = normalizeHostname(parsedHost.hostname);
  const requestPort = parsedHost.port
    ? Number(parsedHost.port)
    : parsedOrigin.protocol === "https:" || parsedOrigin.protocol === "wss:"
      ? 443
      : 80;
  if (originHost === requestHostname && originPort === requestPort) {
    return { ok: true };
  }

  if (options?.allowedOrigins) {
    for (const allowed of options.allowedOrigins) {
      const normalizedAllowed = normalizeOriginKey(allowed);
      if (normalizedAllowed && normalizedAllowed === normalizedOrigin) {
        return { ok: true };
      }
    }
  }

  return { ok: false, reason: `Forbidden Origin header: ${origin}` };
}

/**
 * 规范化文件路径用于等值比对（优先解析 realpath，Windows 下统一转小写避免盘符与大小写错配）。
 */
export function normalizeFsPathForCompare(targetPath, platform = process.platform) {
  const raw = String(targetPath ?? "").trim();
  if (!raw) return "";
  let resolved = path.resolve(raw);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // catch-ok: 目标路径尚未落盘时沿用 path.resolve 结果
  }
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * 检测当前是否运行在容器隔离环境内（依据容器标记文件，不轻信裸环境变量）。
 */
export function detectContainerEnvironment({
  platform = process.platform,
  fileExists = fs.existsSync
} = {}) {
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

export function timingSafeTokenEqual(candidate, expected) {
  if (typeof candidate !== "string" || typeof expected !== "string") return false;
  const a = candidate.trim();
  const b = expected.trim();
  if (!a || !b) return false;
  const aDigest = crypto.createHash("sha256").update(a, "utf8").digest();
  const bDigest = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(aDigest, bDigest);
}

/** 尽力调整 POSIX 文件/目录权限，只读或不支持场景返回 false。 */
export function chmodBestEffort(targetPath, mode) {
  try {
    fs.chmodSync(targetPath, mode);
    return true;
  } catch {
    return false;
  }
}

/** 尽力删除临时或陈旧文件，忽略不存在与并发竞态错误。 */
export function removeFileBestEffort(targetPath) {
  try {
    fs.rmSync(targetPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** 尽力关闭文件描述符，避免异常路径句柄泄漏。 */
export function closeFdBestEffort(fd) {
  try {
    fs.closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

export function ensurePrivateDir(dirPath, { platform = process.platform } = {}) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (platform !== "win32") {
    chmodBestEffort(dirPath, 0o700);
  }
}

/**
 * Windows 下调用 `icacls` 移除父目录权限继承并将关键凭据文件收敛为当前用户完全控制权限。
 */
export function tightenWindowsFileAcl(
  targetPath,
  { platform = process.platform, spawnSyncImpl = spawnSync, username } = {}
) {
  if (platform !== "win32" || !targetPath) {
    return { ok: false, skipped: true };
  }
  let user = typeof username === "string" ? username.trim() : "";
  if (!user) {
    try {
      user = String(os.userInfo().username ?? "").trim();
    } catch {
      // catch-ok: 无操作系统用户信息上下文时跳过 ACL 收缩。
      return { ok: false, skipped: true };
    }
  }
  if (!user) {
    return { ok: false, skipped: true };
  }
  try {
    const res = spawnSyncImpl("icacls", [targetPath, "/inheritance:r", "/grant:r", `${user}:(F)`], {
      encoding: "utf8",
      windowsHide: true,
      shell: false
    });
    return { ok: res?.status === 0 };
  } catch {
    // catch-ok: 部分虚拟或非 NTFS 文件系统不支持 icacls 时静默保留既有写入结果。
    return { ok: false };
  }
}

export function atomicWriteText(
  filePath,
  content,
  { mode = 0o600, platform = process.platform } = {}
) {
  ensurePrivateDir(path.dirname(filePath), { platform });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    if (platform !== "win32") {
      fs.chmodSync(tmpPath, mode);
    }
    runWithFsRetry(() => fs.renameSync(tmpPath, filePath));
    if (platform !== "win32") {
      chmodBestEffort(filePath, mode);
    }
  } catch (error) {
    removeFileBestEffort(tmpPath);
    throw error;
  }
}

export function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function readPidFile(pidFile) {
  try {
    const raw = fs.readFileSync(pidFile, "utf8").trim();
    const parsed = Number.parseInt(raw, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

export function sanitizeIdentifier(value, fallback = "") {
  const cleaned = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  return cleaned.slice(0, 128) || fallback;
}

export function scrubValueSecrets(value, activeToken = "", depth = 0, structuralKey = false) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    let out = redactSecretText(value, { mode: "full", structuralKey });
    if (activeToken && activeToken.length >= 8) {
      out = out.split(activeToken).join("[REDACTED:hub_token]");
    }
    return out;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value
      .slice(0, 100)
      .map((item) => scrubValueSecrets(item, activeToken, depth + 1, false));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const isStructural = STRUCTURAL_EVENT_KEYS.has(k);
      if (
        !isStructural &&
        !NON_SECRET_TOKEN_COUNT_KEY_RE.test(k) &&
        SENSITIVE_KEY_RE.test(k)
      ) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = scrubValueSecrets(v, activeToken, depth + 1, isStructural);
      }
    }
    return out;
  }
  return String(value);
}

export function createHubError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

const BENIGN_STARTUP_WARNING_RE = /Warning:\s*No project session found with id\b[^\r\n]*/gi;

/**
 * 清理良性会话启动警告、栈帧尾部与控制字符并执行凭据脱敏，输出可控有界的单行诊断摘要。
 */
export function sanitizeDiagnosticSummary(raw, { maxLength = 320, activeToken = "" } = {}) {
  const withoutBenign = String(raw ?? "")
    .replace(BENIGN_STARTUP_WARNING_RE, " ")
    .replace(/\r?\n\s+at\s+[^\r\n]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!withoutBenign) return "";
  let redacted = redactSecretText(withoutBenign, { mode: "full" });
  if (activeToken && activeToken.length >= 8) {
    redacted = redacted.split(activeToken).join("[REDACTED:hub_token]");
  }
  const limit = Number.isInteger(maxLength) && maxLength > 16 ? maxLength : 320;
  return redacted.length <= limit ? redacted : `${redacted.slice(0, limit - 1)}…`;
}

/**
 * 安全读取 `hub.log` 末尾最多 `maxLines` 行，供守护进程启动失败或超时时附带排障上下文。
 */
export function readHubLogTailSafe(logPath, maxLines = 20) {
  if (!logPath) return "";
  const lineLimit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : 20;
  const maxTailBytes = 64 * 1024;
  let fd = null;
  try {
    const stat = fs.statSync(logPath);
    if (!stat.isFile() || stat.size <= 0) return "";
    const readLen = Math.min(stat.size, maxTailBytes);
    const start = Math.max(0, stat.size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    fd = fs.openSync(logPath, "r");
    const bytesRead = fs.readSync(fd, buf, 0, readLen, start);
    let chunk = buf.subarray(0, bytesRead);
    // 若从日志文件中间截取，丢弃首行可能被截断的残片
    if (start > 0) {
      const firstNl = chunk.indexOf(0x0a);
      if (firstNl !== -1 && firstNl + 1 < chunk.length) {
        chunk = chunk.subarray(firstNl + 1);
      }
    }
    const lines = chunk.toString("utf8").split(/\r?\n/);
    while (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    if (lines.length === 0) return "";
    return redactSecretText(lines.slice(-lineLimit).join("\n"), { mode: "full" });
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      closeFdBestEffort(fd);
    }
  }
}
