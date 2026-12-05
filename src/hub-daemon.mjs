import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  NON_SECRET_TOKEN_COUNT_KEY_RE,
  SENSITIVE_KEY_RE,
  STRUCTURAL_METADATA_KEYS,
  redactSecretText
} from "#protocol/secrets";
import { killProcessTree } from "#sandbox/process-tree";

/** 默认严格绑定本地回环地址，禁止默认监听 0.0.0.0。 */
export const DEFAULT_HUB_HOST = "127.0.0.1";
/** 默认 Hub 控制面端口（与桌面端 Bridge 默认端口 30142 错开）。 */
export const DEFAULT_HUB_PORT = 30143;
/** 默认单日志文件字节上限（1 MiB）。 */
export const DEFAULT_MAX_LOG_BYTES = 1024 * 1024;
/** 默认轮转归档文件保留数量。 */
export const DEFAULT_MAX_LOG_FILES = 3;
/** 默认托管事件环形缓冲区最大条目数。 */
export const DEFAULT_MAX_EVENT_BUFFER_SIZE = 2000;
/** 控制面 JSON 请求体上限（64 KiB）。 */
const MAX_CONTROL_BODY_BYTES = 64 * 1024;
/** 会话提示词 JSON 请求体上限（16 MiB，允许携带图片或长上下文）。 */
const MAX_PROMPT_BODY_BYTES = 16 * 1024 * 1024;
/** 最大合法 PID 上界（防 POSIX kill(-1) 或溢出）。 */
const MAX_VALID_PID = 2_147_483_647;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const VALID_PERMISSION_MODES = new Set(["default", "acceptEdits", "plan", "auto", "dontAsk", "bypass"]);
const VALID_EXECUTION_ENVS = new Set(["local", "cloud", "ssh"]);
const SAFE_SSH_HOST_RE = /^[A-Za-z0-9._@:\-\[\]]+$/;
const STRUCTURAL_EVENT_KEYS = new Set([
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
 * 解析默认 Hub 状态目录：未显式传入 `homeDir` 时优先尊重 `EQUAXIS_HUB_STATE_DIR`，否则回退 `~/.equaxis/hub`。
 */
export function resolveDefaultHubStateDir(homeDir) {
  if (homeDir === undefined) {
    const envStateDir = process.env.EQUAXIS_HUB_STATE_DIR?.trim();
    if (envStateDir) {
      return path.resolve(envStateDir);
    }
  }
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

function scrubValueSecrets(value, activeToken = "", depth = 0, structuralKey = false) {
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
    return value.slice(0, 100).map((item) => scrubValueSecrets(item, activeToken, depth + 1, false));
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

function summarizeToolArgs(args) {
  if (!args || typeof args !== "object") return "";
  if (typeof args.path === "string") return args.path;
  if (typeof args.command === "string") return args.command.slice(0, 120);
  if (typeof args.query === "string") return args.query.slice(0, 100);
  if (typeof args.url === "string") return args.url.slice(0, 120);
  try {
    return JSON.stringify(args).slice(0, 140);
  } catch {
    return "";
  }
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && block.type === "text" ? String(block.text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

function formatToolOutput(result) {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  if (Array.isArray(result.content)) {
    const txt = extractTextFromContent(result.content);
    if (txt) return txt;
    return typeof result.output === "string" ? result.output : "";
  }
  if (typeof result.output === "string") return result.output;
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

function parseApprovalMetaFallback(titleRaw, messageRaw, fallbackId) {
  const combined = `${titleRaw}\n${messageRaw}`;
  const isEscalation = /\[sandbox-escalation\]|sandbox escalation/i.test(combined);
  const tagMatch =
    /\[approval:([^\]]+)\]/.exec(titleRaw) ?? /\[approval:([^\]]+)\]/.exec(messageRaw);
  const approvalId = tagMatch?.[1]?.trim() || fallbackId;
  const cleanedTitle = titleRaw
    .replace(/\[approval:[^\]]+\]/g, "")
    .replace(/\[sandbox-escalation\]/gi, "")
    .trim();
  const cleanedMessage = messageRaw
    .replace(/\[approval:[^\]]+\]/g, "")
    .replace(/\[sandbox-escalation\]/gi, "")
    .trim();
  const toolMatch = /High-risk\s+([A-Za-z0-9_:-]+)\s+action/i.exec(cleanedTitle);
  const toolName = isEscalation
    ? "sandbox_escalation"
    : toolMatch?.[1] ?? (cleanedTitle ? cleanedTitle.slice(0, 48) : "tool");
  const summary = cleanedMessage || cleanedTitle || "Requires explicit confirmation";
  return { approvalId, isEscalation, toolName, summary };
}

function parseStructuredStatusApproval(statusText) {
  if (typeof statusText !== "string" || !statusText.trim()) return null;
  const trimmed = statusText.trim();
  const jsonPart = trimmed.startsWith("equaxis.event:")
    ? trimmed.slice("equaxis.event:".length).trim()
    : trimmed;
  if (!jsonPart.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(jsonPart);
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.kind !== "approval.request" && parsed.kind !== "sandbox.escalation") return null;
    return {
      approvalId: typeof parsed.approvalId === "string" && parsed.approvalId ? parsed.approvalId : undefined,
      isEscalation: parsed.kind === "sandbox.escalation" || parsed.isEscalation === true,
      toolName: typeof parsed.toolName === "string" && parsed.toolName ? parsed.toolName : undefined,
      summary: typeof parsed.summary === "string" && parsed.summary ? parsed.summary : undefined
    };
  } catch {
    return null;
  }
}

function pickSelectOptionForDecision(options, decision) {
  const list = Array.isArray(options) ? options.map(String).filter(Boolean) : [];
  if (list.length === 0) {
    return decision === "approve" ? { value: "Approve this call" } : { cancelled: true };
  }
  if (decision === "approve") {
    const chosen = list.find((o) => /^(approve|allow|yes|retry|once)/i.test(o.trim())) ?? list[0];
    return { value: chosen };
  }
  const denyOpt =
    list.find((o) => /^(deny|reject|block|cancel|no)/i.test(o.trim())) ??
    list.find((o) => !/^(approve|allow|yes|retry|once)/i.test(o.trim()));
  return denyOpt ? { value: denyOpt } : { cancelled: true };
}

/**
 * 创建带全局单调递增游标（1 起步）的有界环形事件缓冲。
 */
function createManagedEventBuffer(maxSize = DEFAULT_MAX_EVENT_BUFFER_SIZE, activeTokenResolver = () => "") {
  const capacity = Number.isInteger(maxSize) && maxSize >= 1 ? maxSize : DEFAULT_MAX_EVENT_BUFFER_SIZE;
  const entries = [];
  let nextCursor = 1;
  let latestCursor = 0;

  return {
    push(rawEvent) {
      const token = activeTokenResolver() || "";
      const cleaned = scrubValueSecrets(rawEvent && typeof rawEvent === "object" ? rawEvent : { data: rawEvent }, token);
      const cursor = nextCursor;
      nextCursor += 1;
      latestCursor = cursor;
      const record = {
        ...cleaned,
        cursor,
        sessionId: sanitizeIdentifier(cleaned?.sessionId, ""),
        timestamp: typeof cleaned?.timestamp === "string" && cleaned.timestamp ? cleaned.timestamp : nowIso()
      };
      entries.push(record);
      while (entries.length > capacity) {
        entries.shift();
      }
      return record;
    },
    query({ sessionId = "", since = 0, limit = 200 } = {}) {
      const cleanSince = Number.isInteger(since) && since >= 0 ? since : 0;
      const cleanLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, capacity) : Math.min(200, capacity);
      if (entries.length === 0) {
        return {
          ok: true,
          events: [],
          latestCursor,
          oldestCursor: 0,
          gap: false,
          hasMore: false
        };
      }
      const oldestCursor = entries[0].cursor;
      const gap = cleanSince > 0 && cleanSince < oldestCursor - 1;
      const matched = entries.filter(
        (ev) => ev.cursor > cleanSince && (!sessionId || ev.sessionId === sessionId)
      );
      const hasMore = matched.length > cleanLimit;
      const events = hasMore ? matched.slice(0, cleanLimit) : matched;
      return {
        ok: true,
        events,
        latestCursor,
        oldestCursor,
        gap,
        hasMore
      };
    },
    getLatestCursor() {
      return latestCursor;
    }
  };
}

/**
 * 创建 Hub 默认 Pi RPC 托管会话后端：直接驱动 `--mode rpc` 子进程并在 Hub 内管理审批与事件流。
 */
function createDefaultPiRpcSessionBackend({
  cliPath,
  platform = process.platform,
  spawnImpl = spawn,
  isSandboxed = () => false,
  onChildPid = () => {}
} = {}) {
  const eventListeners = new Set();
  const exitListeners = new Set();
  const pendingRequests = new Map();
  const pendingApprovalDialogs = new Map();
  const stagedStructuredApprovals = [];
  const activeTools = new Map();
  const toolMessageByCallId = new Map();

  let child = null;
  let stopping = false;
  let stdoutBuffer = "";
  let stderrBuffer = "";
  let reqSeq = 0;
  let sessionId = "";
  let sessionFile;
  let permissionMode = "default";
  let isRunning = false;
  let currentMessageId = null;
  let lastAssistantMessageId = null;
  let currentModelLabel;
  let thinkingLevel;

  const emit = (ev) => {
    for (const listener of [...eventListeners]) {
      try {
        listener(ev);
      } catch {
        // 单个订阅方异常不影响其他监听者
      }
    }
  };

  const emitExit = (info) => {
    for (const listener of [...exitListeners]) {
      try {
        listener(info);
      } catch {
        // 忽略退出监听器异常
      }
    }
  };

  const sendExtensionUiResponse = (id, payload) => {
    const stdin = child?.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed) return;
    try {
      stdin.write(`${JSON.stringify({ type: "extension_ui_response", id, ...payload })}\n`);
    } catch {
      // 忽略关闭过程中的写入竞态
    }
  };

  const clearPendingApprovals = () => {
    for (const [key, dialog] of pendingApprovalDialogs.entries()) {
      if (dialog.timer) clearTimeout(dialog.timer);
      pendingApprovalDialogs.delete(key);
      sendExtensionUiResponse(dialog.id, { cancelled: true });
      emit({
        sessionId,
        type: "approval_resolved",
        id: dialog.approvalId,
        decision: "deny"
      });
    }
  };

  const rejectAllRequests = (error) => {
    for (const [id, entry] of pendingRequests.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      pendingRequests.delete(id);
      entry.reject(error);
    }
  };

  const sendRpc = (command, timeoutMs = 30_000) => {
    const stdin = child?.stdin;
    if (!child || !stdin || child.exitCode !== null || child.signalCode !== null || !stdin.writable || stdin.destroyed) {
      return Promise.reject(new Error("Pi RPC session process is not alive"));
    }
    const id = `hub_rpc_${++reqSeq}`;
    const payload = { ...command, id };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRequests.delete(id);
        reject(new Error(`Timeout waiting for Pi RPC response to ${command.type}`));
      }, timeoutMs);
      timer.unref?.();
      pendingRequests.set(id, {
        resolve: (resp) => {
          clearTimeout(timer);
          resolve(resp);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
        timer
      });
      try {
        stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        pendingRequests.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const handleRpcEvent = (raw) => {
    const type = String(raw?.type ?? "");

    if (type === "extension_ui_request") {
      const reqId = String(raw.id ?? "");
      const method = String(raw.method ?? "");

      if (method === "setStatus" && raw.statusKey === "equaxis.event") {
        const structured = parseStructuredStatusApproval(raw.statusText);
        if (structured) {
          stagedStructuredApprovals.push(structured);
          if (stagedStructuredApprovals.length > 32) stagedStructuredApprovals.shift();
        }
        return;
      }

      if (method === "notify") {
        const level =
          raw.notifyType === "error"
            ? "error"
            : raw.notifyType === "warning"
              ? "warn"
              : "info";
        emit({
          sessionId,
          type: "system_notice",
          level,
          message: String(raw.message ?? "")
        });
        return;
      }

      if (method === "confirm" || method === "select") {
        const rawTitle = String(raw.title ?? "");
        const rawMessage = String(raw.message ?? "");
        const fallback = parseApprovalMetaFallback(rawTitle, rawMessage, reqId);
        const stagedIdx = stagedStructuredApprovals.findIndex(
          (item) => !item.approvalId || item.approvalId === fallback.approvalId
        );
        const staged = stagedIdx >= 0 ? stagedStructuredApprovals.splice(stagedIdx, 1)[0] : null;
        const meta = {
          approvalId: staged?.approvalId ?? fallback.approvalId,
          isEscalation: staged?.isEscalation ?? fallback.isEscalation,
          toolName: staged?.toolName ?? fallback.toolName,
          summary: staged?.summary ?? fallback.summary
        };

        if (permissionMode === "plan" || permissionMode === "dontAsk") {
          sendExtensionUiResponse(reqId, { cancelled: true });
          emit({
            sessionId,
            type: "system_notice",
            level: "warn",
            message: `Blocked interactive approval in ${permissionMode} mode: ${meta.summary}`
          });
          return;
        }

        const allowAutoApprove =
          (!meta.isEscalation && permissionMode === "auto") ||
          (permissionMode === "bypass" && isSandboxed());

        if (allowAutoApprove) {
          if (method === "confirm") {
            sendExtensionUiResponse(reqId, { confirmed: true });
          } else {
            const opts = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
            sendExtensionUiResponse(reqId, pickSelectOptionForDecision(opts, "approve"));
          }
          return;
        }

        const options = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
        const timeoutMs = typeof raw.timeout === "number" && raw.timeout > 0 ? raw.timeout : 120_000;
        const createdAt = nowIso();
        const existing = pendingApprovalDialogs.get(meta.approvalId);
        if (existing?.timer) clearTimeout(existing.timer);

        const timer = setTimeout(() => {
          const cur = pendingApprovalDialogs.get(meta.approvalId);
          if (!cur || cur.id !== reqId) return;
          pendingApprovalDialogs.delete(meta.approvalId);
          sendExtensionUiResponse(reqId, { cancelled: true });
          emit({
            sessionId,
            type: "approval_resolved",
            id: meta.approvalId,
            decision: "deny"
          });
        }, timeoutMs);
        timer.unref?.();

        pendingApprovalDialogs.set(meta.approvalId, {
          id: reqId,
          approvalId: meta.approvalId,
          method,
          options,
          toolName: meta.toolName,
          summary: meta.summary,
          createdAt,
          isEscalation: meta.isEscalation,
          timer
        });

        emit({
          sessionId,
          type: "approval_requested",
          approval: {
            id: meta.approvalId,
            toolName: meta.toolName,
            summary: meta.summary,
            risk: "high",
            createdAt,
            status: "pending"
          }
        });
        emit({
          sessionId,
          type: "system_notice",
          level: "warn",
          message: meta.isEscalation
            ? `Sandbox escalation requested: ${meta.summary} — please approve or deny.`
            : `Approval requested (${meta.toolName}): ${meta.summary}`
        });
        return;
      }

      if (method === "input" || method === "editor") {
        sendExtensionUiResponse(reqId, { cancelled: true });
      }
      return;
    }

    if (type === "extension_error") {
      emit({
        sessionId,
        type: "system_notice",
        level: "error",
        message: `Extension error (${String(raw.extensionPath ?? "unknown")}): ${String(raw.error ?? "")}`
      });
      return;
    }

    if (type === "agent_start") {
      isRunning = true;
      emit({ sessionId, type: "status", isRunning: true });
      return;
    }

    if (type === "message_start") {
      const msg = raw.message;
      if (msg?.role === "assistant") {
        const messageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        currentMessageId = messageId;
        lastAssistantMessageId = messageId;
        const modelLabel =
          msg.provider && msg.model ? `${msg.provider}/${msg.model}` : currentModelLabel;
        currentModelLabel = modelLabel;
        emit({
          sessionId,
          type: "message_start",
          messageId,
          ...(modelLabel ? { modelLabel } : {})
        });
      }
      return;
    }

    if (type === "message_update") {
      const messageId = currentMessageId ?? `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      currentMessageId = messageId;
      lastAssistantMessageId = messageId;
      const ev = raw.assistantMessageEvent;
      if (!ev) return;
      if (ev.type === "text_delta" && typeof ev.delta === "string") {
        emit({ sessionId, type: "text_delta", messageId, delta: ev.delta });
      } else if (ev.type === "thinking_delta" && typeof ev.delta === "string") {
        emit({ sessionId, type: "thinking_delta", messageId, delta: ev.delta });
      }
      return;
    }

    if (type === "tool_execution_start") {
      const messageId =
        currentMessageId ??
        lastAssistantMessageId ??
        `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      if (!currentMessageId && !lastAssistantMessageId) {
        currentMessageId = messageId;
      }
      lastAssistantMessageId = messageId;
      const tool = {
        id: String(raw.toolCallId ?? `tool_${Date.now()}`),
        name: String(raw.toolName ?? "tool"),
        argsSummary: summarizeToolArgs(raw.args),
        status: "running",
        startedAt: Date.now()
      };
      activeTools.set(tool.id, tool);
      toolMessageByCallId.set(tool.id, messageId);
      emit({ sessionId, type: "tool_start", messageId, tool });
      return;
    }

    if (type === "tool_execution_update") {
      const toolId = String(raw.toolCallId ?? "");
      const messageId = toolMessageByCallId.get(toolId) ?? currentMessageId ?? lastAssistantMessageId;
      if (!messageId) return;
      emit({
        sessionId,
        type: "tool_update",
        messageId,
        toolId,
        output: formatToolOutput(raw.partialResult)
      });
      return;
    }

    if (type === "tool_execution_end") {
      const toolId = String(raw.toolCallId ?? "");
      const messageId = toolMessageByCallId.get(toolId) ?? currentMessageId ?? lastAssistantMessageId;
      activeTools.delete(toolId);
      toolMessageByCallId.delete(toolId);
      if (!messageId) return;
      emit({
        sessionId,
        type: "tool_end",
        messageId,
        toolId,
        status: raw.isError ? "error" : "done",
        output: formatToolOutput(raw.result),
        ...(typeof raw.durationMs === "number" ? { durationMs: raw.durationMs } : {})
      });
      return;
    }

    if (type === "message_end") {
      const msg = raw.message;
      if (msg?.role === "assistant") {
        const messageId = currentMessageId ?? lastAssistantMessageId ?? `msg_${Date.now()}`;
        const stopReason = String(msg.stopReason ?? "");
        if (stopReason === "error" && msg.errorMessage) {
          emit({ sessionId, type: "error", message: String(msg.errorMessage) });
        }
        const planPending = permissionMode === "plan" && stopReason !== "toolUse" && stopReason !== "error";
        emit({
          sessionId,
          type: "message_end",
          messageId,
          ...(stopReason === "toolUse" ? { expectingTools: true } : {}),
          ...(planPending ? { planPending: true } : {})
        });
        currentMessageId = null;
      }
      return;
    }

    if (type === "agent_end") {
      emit({ sessionId, type: "agent_end" });
      return;
    }

    if (type === "agent_settled") {
      isRunning = false;
      activeTools.clear();
      toolMessageByCallId.clear();
      emit({ sessionId, type: "status", isRunning: false });
    }
  };

  const handleStdoutChunk = (chunk) => {
    stdoutBuffer += chunk;
    let nl = stdoutBuffer.indexOf("\n");
    while (nl !== -1) {
      const line = stdoutBuffer.slice(0, nl).replace(/\r$/, "").trim();
      stdoutBuffer = stdoutBuffer.slice(nl + 1);
      if (line) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.type === "response" && parsed.id && pendingRequests.has(parsed.id)) {
            const pending = pendingRequests.get(parsed.id);
            pendingRequests.delete(parsed.id);
            pending.resolve(parsed);
          } else {
            handleRpcEvent(parsed);
          }
        } catch {
          // 忽略非 JSON 标准输出行
        }
      }
      nl = stdoutBuffer.indexOf("\n");
    }
  };

  const api = {
    get pid() {
      return child?.pid ?? null;
    },
    isAlive() {
      return (
        !stopping &&
        Boolean(child && child.exitCode === null && child.signalCode === null && child.stdin?.writable && !child.stdin?.destroyed)
      );
    },
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    async start(startOpts) {
      if (child) {
        await api.stop();
      }
      stopping = false;
      sessionId = startOpts.sessionId;
      sessionFile = startOpts.sessionFile;
      permissionMode = startOpts.permissionMode ?? "default";
      isRunning = false;
      currentMessageId = null;
      lastAssistantMessageId = null;
      currentModelLabel = undefined;
      thinkingLevel = startOpts.thinkingLevel;
      stdoutBuffer = "";
      stderrBuffer = "";
      activeTools.clear();
      toolMessageByCallId.clear();
      stagedStructuredApprovals.length = 0;

      const resolvedCliPath = path.resolve(String(cliPath ?? path.join(REPO_ROOT, "scripts", "equaxis.mjs")));
      const resolvedCwd = path.resolve(String(startOpts.cwd || process.cwd()));
      const args = [resolvedCliPath, "--mode", "rpc", "--no-banner"];
      if (startOpts.sessionFile && fs.existsSync(startOpts.sessionFile)) {
        args.push("--session", startOpts.sessionFile);
      } else if (/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(sessionId)) {
        args.push("--session-id", sessionId);
      }
      if (Array.isArray(startOpts.args) && startOpts.args.length > 0) {
        args.push(...startOpts.args.map(String));
      }

      const childEnv = {
        ...process.env,
        ...(startOpts.env && typeof startOpts.env === "object" ? startOpts.env : {}),
        EQUAXIS_DESKTOP_PERMISSION_MODE: permissionMode,
        EQUAXIS_DESKTOP_EXECUTION_ENV: startOpts.executionEnv ?? "local"
      };
      if (startOpts.executionEnv === "ssh" && startOpts.sshHost) {
        childEnv.EQUAXIS_DESKTOP_SSH_HOST = startOpts.sshHost;
      }

      const spawned = spawnImpl(process.execPath, args, {
        cwd: resolvedCwd,
        env: childEnv,
        detached: platform !== "win32",
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
      child = spawned;
      if (spawned?.pid) {
        onChildPid(spawned.pid);
      }

      spawned.stdout?.setEncoding?.("utf8");
      spawned.stderr?.setEncoding?.("utf8");
      spawned.stdout?.on("data", (chunk) => {
        if (child !== spawned) return;
        handleStdoutChunk(String(chunk));
      });
      spawned.stderr?.on("data", (chunk) => {
        if (child !== spawned) return;
        stderrBuffer = `${stderrBuffer}${String(chunk)}`.slice(-16 * 1024);
      });
      spawned.stdin?.on("error", (err) => {
        if (child !== spawned) return;
        rejectAllRequests(new Error(`Pi RPC stdin error: ${err.message}`));
      });

      let earlyExitError = null;
      spawned.once("error", (err) => {
        if (child !== spawned) return;
        earlyExitError = new Error(`Failed to spawn Pi RPC process: ${err.message}`);
        rejectAllRequests(earlyExitError);
        clearPendingApprovals();
        child = null;
        if (isRunning) {
          isRunning = false;
          emit({ sessionId, type: "status", isRunning: false });
        }
        emitExit({ code: 1, signal: null });
      });

      spawned.once("exit", (code, signal) => {
        if (child !== spawned) return;
        earlyExitError = new Error(
          `Pi RPC process exited (code=${code ?? "null"}, signal=${signal ?? "null"})${stderrBuffer ? `: ${stderrBuffer.trim()}` : ""}`
        );
        rejectAllRequests(earlyExitError);
        clearPendingApprovals();
        activeTools.clear();
        toolMessageByCallId.clear();
        child = null;
        if (isRunning) {
          isRunning = false;
          emit({ sessionId, type: "status", isRunning: false });
        }
        emitExit({ code: typeof code === "number" ? code : null, signal: signal ?? null });
      });

      await pauseAsyncMs(100);
      if (earlyExitError) {
        throw earlyExitError;
      }

      if (startOpts.model?.provider && startOpts.model?.modelId) {
        try {
          await api.setModel(startOpts.model.provider, startOpts.model.modelId);
        } catch {
          // 首次设置模型失败时不阻塞会话启动
        }
      }
      if (startOpts.thinkingLevel) {
        try {
          await api.setThinkingLevel(startOpts.thinkingLevel);
        } catch {
          // 忽略不支持的思考等级
        }
      }
    },
    async stop() {
      stopping = true;
      const target = child;
      const targetPid = target?.pid;
      child = null;

      rejectAllRequests(new Error("Managed session stopped"));
      clearPendingApprovals();
      activeTools.clear();
      toolMessageByCallId.clear();
      isRunning = false;

      try {
        target?.stdin?.destroy?.();
        target?.stdout?.destroy?.();
        target?.stderr?.destroy?.();
      } catch {
        // ignore
      }
      if (targetPid && isPidAlive(targetPid)) {
        await killProcessTree(targetPid, { platform, signal: "SIGKILL", timeoutMs: 2500 }).catch(() => {});
      }
      stopping = false;
    },
    async prompt(params) {
      const resp = await sendRpc({
        type: "prompt",
        message: String(params?.message ?? ""),
        ...(Array.isArray(params?.images) && params.images.length > 0 ? { images: params.images } : {}),
        ...(params?.streamingBehavior ? { streamingBehavior: params.streamingBehavior } : {})
      });
      if (!resp.success) {
        throw new Error(resp.error || "Pi RPC prompt failed");
      }
      const disposition = resp.data?.disposition ?? "started";
      if (disposition === "started" && !isRunning) {
        isRunning = true;
        emit({ sessionId, type: "status", isRunning: true });
      }
      return { disposition };
    },
    async abort() {
      clearPendingApprovals();
      if (api.isAlive()) {
        const resp = await sendRpc({ type: "abort" }, 5000).catch(() => null);
        if (resp && resp.success === false) {
          throw new Error(resp.error || "Pi RPC abort failed");
        }
      }
      isRunning = false;
      activeTools.clear();
      toolMessageByCallId.clear();
      emit({ sessionId, type: "status", isRunning: false });
    },
    async setMode(mode) {
      permissionMode = mode;
    },
    async setModel(provider, modelId) {
      const resp = await sendRpc({ type: "set_model", provider, modelId });
      if (!resp.success) throw new Error(resp.error || "set_model failed");
      currentModelLabel = `${provider}/${modelId}`;
      return resp.data;
    },
    async setThinkingLevel(level) {
      const resp = await sendRpc({ type: "set_thinking_level", level });
      if (!resp.success) throw new Error(resp.error || "set_thinking_level failed");
      thinkingLevel = level;
    },
    async getState() {
      if (!api.isAlive()) {
        return { isRunning: false, sessionId, sessionFile, thinkingLevel, permissionMode };
      }
      const resp = await sendRpc({ type: "get_state" }, 5000);
      if (!resp.success) throw new Error(resp.error || "get_state failed");
      if (resp.data?.sessionFile) sessionFile = resp.data.sessionFile;
      return {
        isRunning: Boolean(resp.data?.isStreaming ?? isRunning),
        sessionId: resp.data?.sessionId ?? sessionId,
        sessionFile: resp.data?.sessionFile ?? sessionFile,
        model: resp.data?.model ? { provider: resp.data.model.provider, id: resp.data.model.id } : undefined,
        thinkingLevel: resp.data?.thinkingLevel ?? thinkingLevel,
        permissionMode,
        pid: child?.pid ?? undefined
      };
    },
    resolveApprovalDialog(approvalId, decision) {
      let dialog = pendingApprovalDialogs.get(approvalId);
      let dialogKey = approvalId;
      if (!dialog) {
        for (const [k, candidate] of pendingApprovalDialogs.entries()) {
          if (candidate.id === approvalId) {
            dialog = candidate;
            dialogKey = k;
            break;
          }
        }
      }
      if (!dialog) return false;
      if (dialog.timer) clearTimeout(dialog.timer);
      pendingApprovalDialogs.delete(dialogKey);
      sendExtensionUiResponse(
        dialog.id,
        dialog.method === "confirm"
          ? { confirmed: decision === "approve" }
          : pickSelectOptionForDecision(dialog.options, decision)
      );
      emit({
        sessionId,
        type: "approval_resolved",
        id: dialog.approvalId,
        decision
      });
      return true;
    },
    getPendingApprovals() {
      return [...pendingApprovalDialogs.values()].map((d) => ({
        id: d.approvalId,
        toolName: d.toolName,
        summary: d.summary,
        risk: "high",
        createdAt: d.createdAt,
        status: "pending"
      }));
    }
  };

  return api;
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

async function readJsonBody(req, maxBytes = MAX_CONTROL_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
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
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

/**
 * 创建可选 Detached 本地 Hub Daemon 生命周期管理器。
 *
 * 管理 `hub.pid`、`hub.lock`（排他锁与僵死 PID 回收）、`hub.state.json`、`hub.token`（0o600）
 * 与字节上限轮转 `hub.log`，并提供严格绑定 loopback 的轻量 HTTP 控制面探针。
 */
export function createHubDaemonManager(options = {}) {
  const platform = options.platform ?? process.platform;
  const stateDir = path.resolve(
    String(
      options.stateDir !== undefined && options.stateDir !== null && String(options.stateDir).trim() !== ""
        ? options.stateDir
        : resolveDefaultHubStateDir()
    )
  );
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

  // 端口优先级：显式 options.port > 合法环境变量 EQUAXIS_HUB_PORT（0..65535）> DEFAULT_HUB_PORT（30143）
  const rawEnvPort = process.env.EQUAXIS_HUB_PORT?.trim() ?? "";
  const envPortCandidate = rawEnvPort !== "" ? Number(rawEnvPort) : Number.NaN;
  const hasValidEnvPort =
    rawEnvPort !== "" &&
    Number.isInteger(envPortCandidate) &&
    envPortCandidate >= 0 &&
    envPortCandidate <= 65535;
  const hasExplicitPortOption = options.port !== undefined;
  const parsedPort = hasExplicitPortOption
    ? Number(options.port)
    : hasValidEnvPort
      ? envPortCandidate
      : DEFAULT_HUB_PORT;
  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
    throw createHubError(`Invalid hub port: ${options.port}`, "EINVALPORT");
  }

  // CLI 默认入口（未传 --port 且未设 EQUAXIS_HUB_PORT）也会将 DEFAULT_HUB_PORT 传入，需保持回退能力
  const resolvedArgv1 = process.argv[1] ? path.resolve(process.argv[1]) : "";
  const isDefaultCliEntry =
    Boolean(resolvedArgv1) &&
    (platform === "win32"
      ? resolvedArgv1.toLowerCase() === DEFAULT_CLI_ENTRY.toLowerCase()
      : resolvedArgv1 === DEFAULT_CLI_ENTRY);
  const cliPassedPort = process.argv
    .slice(2)
    .some((arg) => arg === "--port" || arg.startsWith("--port="));
  const allowPortFallback =
    options.portFallback !== undefined
      ? Boolean(options.portFallback)
      : (!hasExplicitPortOption && !hasValidEnvPort) ||
        (isDefaultCliEntry && !cliPassedPort && !hasValidEnvPort && parsedPort === DEFAULT_HUB_PORT);

  const maxLogBytes =
    Number.isInteger(options.maxLogBytes) && options.maxLogBytes >= 32
      ? options.maxLogBytes
      : DEFAULT_MAX_LOG_BYTES;
  const maxLogFiles =
    Number.isInteger(options.maxLogFiles) && options.maxLogFiles >= 0
      ? options.maxLogFiles
      : DEFAULT_MAX_LOG_FILES;
  const maxEventBufferSize =
    Number.isInteger(options.maxEventBufferSize) && options.maxEventBufferSize >= 1
      ? options.maxEventBufferSize
      : DEFAULT_MAX_EVENT_BUFFER_SIZE;
  const version = String(options.version ?? HUB_DAEMON_VERSION);
  const daemonEntry = path.resolve(String(options.daemonEntry ?? DEFAULT_CLI_ENTRY));
  const spawnImpl = options.spawnImpl ?? spawn;
  const sessionBackendFactory =
    typeof options.sessionBackendFactory === "function" ? options.sessionBackendFactory : null;
  const cliPathOverride = options.cliPath ? path.resolve(String(options.cliPath)) : undefined;
  const isSandboxed = () =>
    options.sandboxed === true || detectContainerEnvironment({ platform });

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

    const eventBuffer = createManagedEventBuffer(maxEventBufferSize, () => token);
    const managedSessions = new Map();
    const startingSessions = new Map();
    const trackedChildPids = new Set();

    const extractBackendPid = (backend) => {
      if (!backend) return null;
      const direct = Number(backend.pid ?? backend.process?.pid ?? backend.getPid?.() ?? 0);
      return Number.isInteger(direct) && direct > 1 && direct !== process.pid ? direct : null;
    };

    const isBackendAlive = (entry) => {
      if (!entry || entry.stopping) return false;
      if (typeof entry.backend?.isAlive === "function") {
        return Boolean(entry.backend.isAlive());
      }
      return entry.status !== "stopped" && entry.status !== "exited";
    };

    const normalizePermissionMode = (rawMode, fallback = "default") => {
      if (rawMode === undefined || rawMode === null || rawMode === "") return fallback;
      const mode = String(rawMode).trim();
      if (!VALID_PERMISSION_MODES.has(mode)) {
        throw createHubError(`Invalid permissionMode "${mode}"`, "EINVAL", { statusCode: 400 });
      }
      if (mode === "bypass" && !isSandboxed()) {
        throw createHubError(
          "Bypass permission mode is only permitted inside an isolated sandbox",
          "EFORBIDDENMODE",
          { statusCode: 403 }
        );
      }
      return mode;
    };

    const normalizeExecutionEnv = (rawEnv, fallback = "local") => {
      if (rawEnv === undefined || rawEnv === null || rawEnv === "") return fallback;
      const envKind = String(rawEnv).trim();
      if (!VALID_EXECUTION_ENVS.has(envKind)) {
        throw createHubError(`Invalid executionEnv "${envKind}"`, "EINVAL", { statusCode: 400 });
      }
      return envKind;
    };

    const normalizeSshHost = (rawHost) => {
      if (rawHost === undefined || rawHost === null) return undefined;
      if (typeof rawHost !== "string") {
        throw createHubError("sshHost must be a string", "EINVAL", { statusCode: 400 });
      }
      const trimmed = rawHost.trim();
      if (!trimmed) return undefined;
      if (trimmed.startsWith("-") || trimmed.length > 255 || !SAFE_SSH_HOST_RE.test(trimmed)) {
        throw createHubError(`Invalid sshHost "${trimmed}"`, "EINVAL", { statusCode: 400 });
      }
      return trimmed;
    };

    const syncSessionPendingApprovals = (entry) => {
      if (typeof entry.backend?.getPendingApprovals !== "function") return;
      try {
        const list = entry.backend.getPendingApprovals();
        if (!Array.isArray(list)) return;
        for (const item of list) {
          const aid = sanitizeIdentifier(item?.id ?? item?.approvalId);
          if (!aid || entry.pendingApprovals.has(aid)) continue;
          entry.pendingApprovals.set(aid, {
            id: aid,
            toolName: String(item?.toolName ?? "tool"),
            summary: String(item?.summary ?? ""),
            risk: String(item?.risk ?? "high"),
            createdAt: typeof item?.createdAt === "string" && item.createdAt ? item.createdAt : nowIso(),
            status: "pending"
          });
        }
      } catch {
        // 忽略后端查询异常
      }
    };

    const summarizeManagedSession = (entry) => {
      syncSessionPendingApprovals(entry);
      const pendingApprovals = [...entry.pendingApprovals.values()].map((item) => ({
        ...scrubValueSecrets(item, token),
        sessionId: entry.sessionId,
        cwd: entry.cwd
      }));
      const livePid = entry.pid ?? extractBackendPid(entry.backend);
      if (livePid && isPidAlive(livePid)) {
        entry.pid = livePid;
        trackedChildPids.add(livePid);
      } else if (entry.pid && !isPidAlive(entry.pid)) {
        trackedChildPids.delete(entry.pid);
        entry.pid = null;
      }
      const elapsedMs = entry.isRunning
        ? Math.max(0, Date.now() - (entry.runStartedAtMs ?? entry.startedAtMs))
        : entry.lastRunElapsedMs > 0
          ? entry.lastRunElapsedMs
          : Math.max(0, Date.now() - entry.startedAtMs);
      const statusLabel =
        entry.status === "stopped" || entry.status === "exited" || entry.status === "error"
          ? entry.status
          : pendingApprovals.length > 0
            ? "waiting_approval"
            : entry.isRunning
              ? "running"
              : "idle";
      return {
        sessionId: entry.sessionId,
        cwd: entry.cwd,
        ...(entry.sessionFile ? { sessionFile: entry.sessionFile } : {}),
        status: statusLabel,
        isRunning: Boolean(entry.isRunning),
        startedAt: entry.startedAt,
        elapsedMs,
        lastCursor: entry.lastCursor,
        pendingApprovals,
        pendingApprovalCount: pendingApprovals.length,
        detached: Boolean(entry.detached),
        permissionMode: entry.permissionMode,
        executionEnv: entry.executionEnv,
        ...(entry.sshHost ? { sshHost: entry.sshHost } : {}),
        ...(entry.model ? { model: entry.model } : {}),
        ...(entry.modelLabel ? { modelLabel: entry.modelLabel } : {}),
        ...(entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : {}),
        pid: entry.pid ?? null,
        ...(entry.error ? { error: scrubValueSecrets(entry.error, token) } : {})
      };
    };

    const handleSessionEvent = (entry, rawEvent) => {
      if (!rawEvent || typeof rawEvent !== "object") return;
      const ev = {
        ...rawEvent,
        sessionId: sanitizeIdentifier(rawEvent.sessionId, entry.sessionId) || entry.sessionId
      };

      if (ev.type === "status") {
        const nextRunning = Boolean(ev.isRunning);
        if (nextRunning && !entry.isRunning) {
          entry.runStartedAtMs = Date.now();
        } else if (!nextRunning) {
          if (entry.isRunning && entry.runStartedAtMs) {
            entry.lastRunElapsedMs = Math.max(0, Date.now() - entry.runStartedAtMs);
          }
          entry.runStartedAtMs = null;
          entry.sawTerminalInPrompt = true;
        }
        entry.isRunning = nextRunning;
      } else if (ev.type === "agent_end") {
        entry.sawAgentEndInPrompt = true;
      } else if (ev.type === "message_start" && ev.modelLabel) {
        entry.modelLabel = String(ev.modelLabel);
      } else if (ev.type === "error" && ev.message) {
        entry.error = String(ev.message);
      } else if (ev.type === "approval_requested" && ev.approval) {
        const aid = sanitizeIdentifier(ev.approval.id ?? ev.approval.approvalId);
        if (aid) {
          entry.pendingApprovals.set(aid, {
            ...ev.approval,
            id: aid,
            status: "pending",
            createdAt:
              typeof ev.approval.createdAt === "string" && ev.approval.createdAt
                ? ev.approval.createdAt
                : nowIso()
          });
        }
      } else if (ev.type === "approval_resolved" && ev.id) {
        entry.pendingApprovals.delete(sanitizeIdentifier(ev.id));
      }

      if (entry.status !== "stopped" && entry.status !== "exited" && entry.status !== "error") {
        entry.status =
          entry.pendingApprovals.size > 0
            ? "waiting_approval"
            : entry.isRunning
              ? "running"
              : "idle";
      }

      const recorded = eventBuffer.push(ev);
      entry.lastCursor = recorded.cursor;
    };

    const handleSessionExit = (entry, info = {}) => {
      const pid = entry.pid;
      if (pid) {
        trackedChildPids.delete(pid);
        entry.pid = null;
      }
      const wasRunning = entry.isRunning;
      entry.isRunning = false;
      if (entry.runStartedAtMs) {
        entry.lastRunElapsedMs = Math.max(0, Date.now() - entry.runStartedAtMs);
        entry.runStartedAtMs = null;
      }
      entry.status = entry.stopping
        ? "stopped"
        : info && typeof info.code === "number" && info.code !== 0
          ? "error"
          : "exited";

      for (const [aid] of entry.pendingApprovals.entries()) {
        entry.pendingApprovals.delete(aid);
        const resRec = eventBuffer.push({
          sessionId: entry.sessionId,
          type: "approval_resolved",
          id: aid,
          decision: "deny"
        });
        entry.lastCursor = resRec.cursor;
      }

      if (wasRunning) {
        const statusRec = eventBuffer.push({
          sessionId: entry.sessionId,
          type: "status",
          isRunning: false
        });
        entry.lastCursor = statusRec.cursor;
      }
    };

    const stopManagedSessionEntry = async (entry, { forget = true } = {}) => {
      if (!entry) return false;
      entry.stopping = true;
      entry.unsubscribeEvent?.();
      entry.unsubscribeExit?.();
      const candidatePid = entry.pid ?? extractBackendPid(entry.backend);

      try {
        await Promise.race([
          Promise.resolve(entry.backend?.stop?.()),
          pauseAsyncMs(2000)
        ]);
      } catch {
        // 忽略停止过程中后端清理异常
      }

      if (candidatePid && isPidAlive(candidatePid)) {
        await killProcessTree(candidatePid, { platform, signal: "SIGKILL", timeoutMs: 2500 }).catch(() => {});
      }
      if (candidatePid) {
        trackedChildPids.delete(candidatePid);
      }
      entry.pid = null;
      entry.isRunning = false;
      entry.status = "stopped";
      entry.pendingApprovals.clear();

      if (forget) {
        managedSessions.delete(entry.sessionId);
        runtimeState.detachedSessions = runtimeState.detachedSessions.filter(
          (item) => item?.sessionId !== entry.sessionId
        );
      }
      return true;
    };

    const stopAllManagedSessions = async () => {
      const inFlight = [...startingSessions.values()];
      startingSessions.clear();
      for (const promise of inFlight) {
        try {
          const res = await Promise.race([promise, pauseAsyncMs(1000).then(() => null)]);
          if (res?.session?.sessionId && managedSessions.has(res.session.sessionId)) {
            await stopManagedSessionEntry(managedSessions.get(res.session.sessionId), { forget: true });
          }
        } catch {
          // 忽略启动阶段清理异常
        }
      }

      const activeEntries = [...managedSessions.values()];
      await Promise.all(activeEntries.map((entry) => stopManagedSessionEntry(entry, { forget: true })));

      for (const pid of [...trackedChildPids]) {
        trackedChildPids.delete(pid);
        if (isPidAlive(pid)) {
          await killProcessTree(pid, { platform, signal: "SIGKILL", timeoutMs: 2500 }).catch(() => {});
        }
      }
    };

    const ensureManagedSession = async (rawParams = {}) => {
      const sessionId = sanitizeIdentifier(rawParams.sessionId);
      if (!sessionId) {
        throw createHubError("sessionId is required", "EINVAL", { statusCode: 400 });
      }

      while (startingSessions.has(sessionId)) {
        await startingSessions.get(sessionId).catch(() => {});
      }

      const runEnsure = async () => {
        const existing = managedSessions.get(sessionId);
        const requestedCwd =
          typeof rawParams.cwd === "string" && rawParams.cwd.trim()
            ? path.resolve(rawParams.cwd.trim())
            : existing?.cwd ?? process.cwd();
        const permissionMode = normalizePermissionMode(
          rawParams.permissionMode,
          existing?.permissionMode ?? "default"
        );
        const executionEnv = normalizeExecutionEnv(
          rawParams.executionEnv,
          existing?.executionEnv ?? "local"
        );
        const sshHost =
          rawParams.sshHost !== undefined
            ? normalizeSshHost(rawParams.sshHost)
            : existing?.sshHost;
        const effectiveSshHost = executionEnv === "ssh" ? sshHost : undefined;

        const canReuse =
          existing &&
          isBackendAlive(existing) &&
          existing.cwd === requestedCwd &&
          existing.executionEnv === executionEnv &&
          (existing.sshHost ?? undefined) === effectiveSshHost;

        if (canReuse) {
          existing.detached = false;
          if (rawParams.permissionMode && permissionMode !== existing.permissionMode) {
            await existing.backend.setMode?.(permissionMode);
            existing.permissionMode = permissionMode;
          }
          if (rawParams.model?.provider && rawParams.model?.modelId) {
            await existing.backend.setModel?.(rawParams.model.provider, rawParams.model.modelId).catch(() => {});
            existing.model = { provider: String(rawParams.model.provider), modelId: String(rawParams.model.modelId) };
            existing.modelLabel = `${rawParams.model.provider}/${rawParams.model.modelId}`;
          }
          if (typeof rawParams.thinkingLevel === "string" && rawParams.thinkingLevel.trim()) {
            await existing.backend.setThinkingLevel?.(rawParams.thinkingLevel.trim()).catch(() => {});
            existing.thinkingLevel = rawParams.thinkingLevel.trim();
          }
          return {
            ok: true,
            reused: true,
            created: false,
            session: summarizeManagedSession(existing),
            latestCursor: eventBuffer.getLatestCursor()
          };
        }

        if (existing) {
          await stopManagedSessionEntry(existing, { forget: true });
        }

        const sessionFile =
          typeof rawParams.sessionFile === "string" && rawParams.sessionFile.trim()
            ? path.resolve(rawParams.sessionFile.trim())
            : undefined;
        const model =
          rawParams.model?.provider && rawParams.model?.modelId
            ? { provider: String(rawParams.model.provider), modelId: String(rawParams.model.modelId) }
            : undefined;
        const thinkingLevel =
          typeof rawParams.thinkingLevel === "string" && rawParams.thinkingLevel.trim()
            ? rawParams.thinkingLevel.trim()
            : undefined;

        const entry = {
          sessionId,
          cwd: requestedCwd,
          sessionFile,
          permissionMode,
          executionEnv,
          sshHost: effectiveSshHost,
          model,
          modelLabel: model ? `${model.provider}/${model.modelId}` : undefined,
          thinkingLevel,
          startedAt: nowIso(),
          startedAtMs: Date.now(),
          runStartedAtMs: null,
          lastRunElapsedMs: 0,
          status: "idle",
          isRunning: false,
          detached: false,
          stopping: false,
          lastCursor: 0,
          pid: null,
          error: null,
          pendingApprovals: new Map(),
          backend: null,
          unsubscribeEvent: null,
          unsubscribeExit: null
        };

        const context = {
          sessionId,
          cwd: requestedCwd,
          sessionFile,
          permissionMode,
          model,
          thinkingLevel,
          executionEnv,
          sshHost: effectiveSshHost,
          cliPath: cliPathOverride,
          isSandboxed
        };

        const backend = sessionBackendFactory
          ? await sessionBackendFactory(context)
          : createDefaultPiRpcSessionBackend({
              cliPath: cliPathOverride,
              platform,
              spawnImpl,
              isSandboxed,
              onChildPid: (pid) => {
                entry.pid = pid;
                trackedChildPids.add(pid);
              }
            });

        entry.backend = backend;
        entry.unsubscribeEvent = backend.onEvent?.((ev) => handleSessionEvent(entry, ev)) ?? null;
        entry.unsubscribeExit = backend.onExit?.((info) => handleSessionExit(entry, info)) ?? null;

        try {
          await backend.start?.({
            sessionId,
            cwd: requestedCwd,
            sessionFile,
            permissionMode,
            model,
            thinkingLevel,
            executionEnv,
            sshHost: effectiveSshHost,
            env: rawParams.env && typeof rawParams.env === "object" ? rawParams.env : undefined,
            args: Array.isArray(rawParams.args) ? rawParams.args : undefined
          });
        } catch (err) {
          entry.unsubscribeEvent?.();
          entry.unsubscribeExit?.();
          const failedPid = entry.pid ?? extractBackendPid(backend);
          if (failedPid && isPidAlive(failedPid)) {
            await killProcessTree(failedPid, { platform, signal: "SIGKILL", timeoutMs: 2000 }).catch(() => {});
          }
          if (failedPid) trackedChildPids.delete(failedPid);
          throw err;
        }

        const pid = entry.pid ?? extractBackendPid(backend);
        if (pid) {
          entry.pid = pid;
          trackedChildPids.add(pid);
        }

        managedSessions.set(sessionId, entry);
        appendLog("info", "managed_session_started", {
          sessionId,
          cwd: requestedCwd,
          pid: entry.pid,
          permissionMode
        }, token);

        return {
          ok: true,
          reused: false,
          created: true,
          session: summarizeManagedSession(entry),
          latestCursor: eventBuffer.getLatestCursor()
        };
      };

      const ensurePromise = runEnsure();
      startingSessions.set(sessionId, ensurePromise);
      try {
        return await ensurePromise;
      } finally {
        if (startingSessions.get(sessionId) === ensurePromise) {
          startingSessions.delete(sessionId);
        }
      }
    };

    const listManagedSessions = ({ sessionId = "", cwd = "" } = {}) => {
      const resolvedCwd = cwd ? path.resolve(cwd) : "";
      const out = [];
      for (const entry of managedSessions.values()) {
        if (sessionId && entry.sessionId !== sessionId) continue;
        if (resolvedCwd && path.resolve(entry.cwd) !== resolvedCwd) continue;
        out.push(summarizeManagedSession(entry));
      }
      return out;
    };

    const promptManagedSession = async (rawParams = {}) => {
      const sessionId = sanitizeIdentifier(rawParams.sessionId);
      if (!sessionId) {
        throw createHubError("sessionId is required", "EINVAL", { statusCode: 400 });
      }
      if (typeof rawParams.message !== "string") {
        throw createHubError("message must be a string", "EINVAL", { statusCode: 400 });
      }
      let entry = managedSessions.get(sessionId);
      if (!entry && rawParams.autoEnsure === true) {
        await ensureManagedSession(rawParams);
        entry = managedSessions.get(sessionId);
      }
      if (!entry) {
        throw createHubError(`Managed session not found: ${sessionId}`, "ESESSIONNOTFOUND", { statusCode: 404 });
      }
      if (!isBackendAlive(entry)) {
        throw createHubError(`Managed session is not alive: ${sessionId}`, "ESESSIONDEAD", { statusCode: 409 });
      }

      entry.sawTerminalInPrompt = false;
      entry.sawAgentEndInPrompt = false;
      if (!entry.isRunning) {
        entry.runStartedAtMs = Date.now();
      }
      const promptResult = await entry.backend.prompt({
        message: rawParams.message,
        ...(Array.isArray(rawParams.images) && rawParams.images.length > 0 ? { images: rawParams.images } : {}),
        ...(rawParams.streamingBehavior ? { streamingBehavior: rawParams.streamingBehavior } : {})
      });
      const disposition =
        typeof promptResult === "string"
          ? promptResult
          : String(promptResult?.disposition ?? "started");
      if (!entry.sawTerminalInPrompt && disposition !== "handled" && !entry.isRunning) {
        entry.isRunning = true;
        if (entry.status !== "stopped" && entry.status !== "exited") {
          entry.status = entry.pendingApprovals.size > 0 ? "waiting_approval" : "running";
        }
      }
      return {
        ok: true,
        accepted: true,
        sessionId,
        disposition,
        ...(promptResult && typeof promptResult === "object" && promptResult.stopReason
          ? { stopReason: promptResult.stopReason }
          : {}),
        session: summarizeManagedSession(entry)
      };
    };

    const abortManagedSession = async (rawParams = {}) => {
      const sessionId = sanitizeIdentifier(rawParams.sessionId);
      if (!sessionId) {
        throw createHubError("sessionId is required", "EINVAL", { statusCode: 400 });
      }
      const entry = managedSessions.get(sessionId);
      if (!entry) {
        throw createHubError(`Managed session not found: ${sessionId}`, "ESESSIONNOTFOUND", { statusCode: 404 });
      }
      await entry.backend.abort?.();
      if (entry.isRunning) {
        handleSessionEvent(entry, { sessionId, type: "status", isRunning: false });
      }
      return {
        ok: true,
        sessionId,
        session: summarizeManagedSession(entry)
      };
    };

    const setManagedSessionMode = async (rawParams = {}) => {
      const sessionId = sanitizeIdentifier(rawParams.sessionId);
      if (!sessionId) {
        throw createHubError("sessionId is required", "EINVAL", { statusCode: 400 });
      }
      const mode = normalizePermissionMode(rawParams.mode ?? rawParams.permissionMode, "");
      if (!mode) {
        throw createHubError("mode is required", "EINVAL", { statusCode: 400 });
      }
      const entry = managedSessions.get(sessionId);
      if (!entry) {
        throw createHubError(`Managed session not found: ${sessionId}`, "ESESSIONNOTFOUND", { statusCode: 404 });
      }
      await entry.backend.setMode?.(mode);
      entry.permissionMode = mode;
      return {
        ok: true,
        sessionId,
        mode,
        session: summarizeManagedSession(entry)
      };
    };

    const stopManagedSession = async (rawParams = {}) => {
      const sessionId = sanitizeIdentifier(rawParams.sessionId);
      if (!sessionId) {
        throw createHubError("sessionId is required", "EINVAL", { statusCode: 400 });
      }
      const entry = managedSessions.get(sessionId);
      if (!entry) {
        return {
          ok: true,
          stopped: false,
          alreadyStopped: true,
          sessionId
        };
      }
      await stopManagedSessionEntry(entry, { forget: true });
      appendLog("info", "managed_session_stopped", { sessionId }, token);
      return {
        ok: true,
        stopped: true,
        sessionId
      };
    };

    const listManagedApprovals = ({ sessionId = "", cwd = "" } = {}) => {
      const resolvedCwd = cwd ? path.resolve(cwd) : "";
      const seen = new Set();
      const approvals = [];
      for (const entry of managedSessions.values()) {
        if (sessionId && entry.sessionId !== sessionId) continue;
        if (resolvedCwd && path.resolve(entry.cwd) !== resolvedCwd) continue;
        syncSessionPendingApprovals(entry);
        for (const item of entry.pendingApprovals.values()) {
          const dedupeKey = `${entry.sessionId}::${item.id}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          approvals.push({
            ...scrubValueSecrets(item, token),
            approvalId: item.id,
            sessionId: entry.sessionId,
            cwd: entry.cwd
          });
        }
      }
      return approvals;
    };

    const resolveManagedApproval = async (rawParams = {}) => {
      const approvalId = sanitizeIdentifier(rawParams.approvalId ?? rawParams.id);
      if (!approvalId) {
        throw createHubError("approvalId is required", "EINVAL", { statusCode: 400 });
      }
      const decision = rawParams.decision === "approve" ? "approve" : rawParams.decision === "deny" ? "deny" : "";
      if (!decision) {
        throw createHubError("decision must be 'approve' or 'deny'", "EINVAL", { statusCode: 400 });
      }
      const targetSessionId = sanitizeIdentifier(rawParams.sessionId);
      const candidates = targetSessionId
        ? [managedSessions.get(targetSessionId)].filter(Boolean)
        : [...managedSessions.values()];

      for (const entry of candidates) {
        syncSessionPendingApprovals(entry);
        const hadPending = entry.pendingApprovals.has(approvalId);
        let handled = false;
        if (typeof entry.backend?.resolveApprovalDialog === "function") {
          handled = Boolean(await entry.backend.resolveApprovalDialog(approvalId, decision));
        } else if (typeof entry.backend?.resolveApproval === "function") {
          handled = Boolean(await entry.backend.resolveApproval(approvalId, decision));
        }

        if (hadPending || handled) {
          const stillPending = entry.pendingApprovals.has(approvalId);
          entry.pendingApprovals.delete(approvalId);
          if (stillPending) {
            handleSessionEvent(entry, {
              sessionId: entry.sessionId,
              type: "approval_resolved",
              id: approvalId,
              decision
            });
          } else if (entry.status !== "stopped" && entry.status !== "exited") {
            entry.status =
              entry.pendingApprovals.size > 0
                ? "waiting_approval"
                : entry.isRunning
                  ? "running"
                  : "idle";
          }
          return {
            ok: true,
            resolved: true,
            approvalId,
            sessionId: entry.sessionId,
            decision
          };
        }
      }

      throw createHubError(`Pending approval not found: ${approvalId}`, "ENOTFOUND", { statusCode: 404 });
    };

    const persistState = () => {
      runtimeState.port = boundPort;
      runtimeState.updatedAt = nowIso();
      writeStateFile(runtimeState);
    };

    const buildPublicHealth = () => {
      const sessions = listManagedSessions();
      return {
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
        detachedSessionCount: runtimeState.detachedSessions.length,
        managedSessionCount: sessions.length,
        runningSessionCount: sessions.filter((s) => s.isRunning).length,
        pendingApprovalCount: sessions.reduce((sum, s) => sum + s.pendingApprovalCount, 0)
      };
    };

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
      managedSessions: listManagedSessions(),
      latestCursor: eventBuffer.getLatestCursor(),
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
      const targetIds = Array.isArray(rawClientInfo?.sessionIds)
        ? new Set(rawClientInfo.sessionIds.map((id) => sanitizeIdentifier(id)).filter(Boolean))
        : null;
      for (const entry of managedSessions.values()) {
        if (!targetIds || targetIds.has(entry.sessionId)) {
          entry.detached = false;
        }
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
        managedSessions: listManagedSessions(),
        latestCursor: eventBuffer.getLatestCursor(),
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
      const explicitlyDetachedIds = new Set();
      for (const rawSess of incoming) {
        const normalized = normalizeDetachedSession(rawSess, clientId, token);
        if (!normalized) continue;
        explicitlyDetachedIds.add(normalized.sessionId);
        const prev = mergedMap.get(normalized.sessionId);
        mergedMap.set(normalized.sessionId, prev
          ? { ...prev, ...normalized, detachedAt: prev.detachedAt ?? normalized.detachedAt }
          : normalized);
      }
      // 严禁终止任何托管会话子进程，仅将其标记为 detached 状态以供后续重连恢复
      for (const entry of managedSessions.values()) {
        if (explicitlyDetachedIds.has(entry.sessionId) || runtimeState.activeClients.length === 0) {
          entry.detached = true;
        }
      }
      runtimeState.detachedSessions = [...mergedMap.values()];
      persistState();
      appendLog("info", "client_detached", {
        clientId,
        savedSessions: incoming.length,
        detachedSessions: runtimeState.detachedSessions.length,
        activeClients: runtimeState.activeClients.length,
        managedSessions: managedSessions.size
      }, token);

      return {
        ok: true,
        clientId,
        activeClients: runtimeState.activeClients,
        detachedSessions: runtimeState.detachedSessions,
        managedSessions: listManagedSessions(),
        latestCursor: eventBuffer.getLatestCursor(),
        state: buildFullStatus()
      };
    };

    const shutdown = async ({ exitProcess = false } = {}) => {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        stopping = true;
        await stopAllManagedSessions();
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
          pathname === "/stop" ||
          pathname === "/sessions" ||
          pathname === "/sessions/ensure" ||
          pathname === "/sessions/prompt" ||
          pathname === "/sessions/abort" ||
          pathname === "/sessions/mode" ||
          pathname === "/sessions/stop" ||
          pathname === "/sessions/events" ||
          pathname === "/events" ||
          pathname === "/approvals" ||
          pathname === "/approvals/resolve";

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

        if (pathname === "/sessions") {
          if (method !== "GET") {
            sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
            return;
          }
          const sessionId = sanitizeIdentifier(parsedUrl.searchParams.get("sessionId") ?? "");
          const cwd = parsedUrl.searchParams.get("cwd") ?? "";
          sendJsonResponse(res, 200, {
            ok: true,
            sessions: listManagedSessions({ sessionId, cwd }),
            latestCursor: eventBuffer.getLatestCursor()
          });
          return;
        }

        if (pathname === "/sessions/events" || pathname === "/events") {
          if (method !== "GET") {
            sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
            return;
          }
          const rawSince = parsedUrl.searchParams.get("since");
          let since = 0;
          if (rawSince !== null && rawSince !== "") {
            if (!/^\d+$/.test(rawSince)) {
              sendJsonResponse(res, 400, { ok: false, error: "since must be a non-negative integer" });
              return;
            }
            since = Number.parseInt(rawSince, 10);
          }
          const rawLimit = parsedUrl.searchParams.get("limit");
          let limit = 200;
          if (rawLimit !== null && rawLimit !== "") {
            if (!/^[1-9]\d*$/.test(rawLimit)) {
              sendJsonResponse(res, 400, { ok: false, error: "limit must be a positive integer" });
              return;
            }
            limit = Number.parseInt(rawLimit, 10);
          }
          const sessionId = sanitizeIdentifier(parsedUrl.searchParams.get("sessionId") ?? "");
          sendJsonResponse(res, 200, eventBuffer.query({ sessionId, since, limit }));
          return;
        }

        if (pathname === "/approvals") {
          if (method !== "GET") {
            sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
            return;
          }
          const sessionId = sanitizeIdentifier(parsedUrl.searchParams.get("sessionId") ?? "");
          const cwd = parsedUrl.searchParams.get("cwd") ?? "";
          const approvals = listManagedApprovals({ sessionId, cwd });
          sendJsonResponse(res, 200, {
            ok: true,
            approvals,
            count: approvals.length,
            latestCursor: eventBuffer.getLatestCursor()
          });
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

        const body = await readJsonBody(
          req,
          pathname === "/sessions/prompt" ? MAX_PROMPT_BODY_BYTES : MAX_CONTROL_BODY_BYTES
        );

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

        if (pathname === "/sessions/ensure") {
          sendJsonResponse(res, 200, await ensureManagedSession(body));
          return;
        }

        if (pathname === "/sessions/prompt") {
          sendJsonResponse(res, 200, await promptManagedSession(body));
          return;
        }

        if (pathname === "/sessions/abort") {
          sendJsonResponse(res, 200, await abortManagedSession(body));
          return;
        }

        if (pathname === "/sessions/mode") {
          sendJsonResponse(res, 200, await setManagedSessionMode(body));
          return;
        }

        if (pathname === "/sessions/stop") {
          sendJsonResponse(res, 200, await stopManagedSession(body));
          return;
        }

        if (pathname === "/approvals/resolve") {
          sendJsonResponse(res, 200, await resolveManagedApproval(body));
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
      appendLog(
        "error",
        "daemon_listen_failed",
        {
          host: effectiveHost,
          port: parsedPort,
          code: error?.code ?? "ELISTENFAILED",
          message: error instanceof Error ? error.message : String(error)
        },
        token
      );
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
      ensureManagedSession,
      listManagedSessions,
      promptManagedSession,
      abortManagedSession,
      setManagedSessionMode,
      stopManagedSession,
      getEventsSince: (opts) => eventBuffer.query(opts),
      listManagedApprovals,
      resolveManagedApproval,
      getPort: () => boundPort
    };

    return buildFullStatus();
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

  async function launchAndAwaitDetached(targetPort, timeoutMs) {
    const launchToken = crypto.randomUUID();
    acquireLock({ mode: "starting", lockToken: launchToken, port: targetPort });

    let child = null;
    let childExited = null;
    try {
      ensureToken();
      ensurePrivateDir(stateDir, { platform });

      const args = [
        daemonEntry,
        "__daemon",
        "--state-dir",
        stateDir,
        "--host",
        effectiveHost,
        "--port",
        String(targetPort),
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

      // 打开 hub.log 追加描述符作为 detached 子进程 stderr，彻底替换 stdio: "ignore" 盲盒启动
      const logFd = fs.openSync(files.logFile, "a", 0o600);
      if (platform !== "win32") {
        try {
          fs.chmodSync(files.logFile, 0o600);
        } catch {
          // 忽略只读权限误差
        }
      }
      try {
        child = spawnImpl(process.execPath, args, {
          detached: true,
          windowsHide: true,
          stdio: ["ignore", "ignore", logFd],
          env: childEnv
        });
      } finally {
        // spawn 返回后立即释放父进程持有的 logFd，避免文件描述符与 Windows 句柄占用
        try {
          fs.closeSync(logFd);
        } catch {
          // 忽略关闭异常
        }
      }

      if (!child || !child.pid) {
        const logTail = readSanitizedHubLogTail(20);
        const logSuffix = logTail ? `\n--- hub.log (tail) ---\n${logTail}` : "";
        throw createHubError(
          `Failed to spawn detached Hub daemon process${logSuffix}`,
          "ESPAWNFAILED",
          { logTail }
        );
      }

      child.once("exit", (code, signal) => {
        childExited = { code, signal };
      });
      child.once("error", (err) => {
        childExited = { code: 1, signal: null, error: err };
      });
      if (child.exitCode !== null || child.signalCode !== null) {
        childExited = { code: child.exitCode, signal: child.signalCode ?? null };
      }
      child.unref?.();

      const deadline = Date.now() + timeoutMs;

      while (Date.now() < deadline) {
        if (childExited) {
          const detail = childExited.error?.message ?? `code=${childExited.code} signal=${childExited.signal}`;
          const logTail = readSanitizedHubLogTail(20);
          const logSuffix = logTail ? `\n--- hub.log (tail) ---\n${logTail}` : "";
          throw createHubError(
            `Detached Hub daemon exited before becoming ready (${detail})${logSuffix}`,
            "ESTARTFAILED",
            { logTail }
          );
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

      const logTail = readSanitizedHubLogTail(20);
      const logSuffix = logTail ? `\n--- hub.log (tail) ---\n${logTail}` : "";
      throw createHubError(
        `Timed out waiting ${timeoutMs}ms for detached Hub daemon readiness${logSuffix}`,
        "ESTARTTIMEOUT",
        { logTail }
      );
    } catch (error) {
      if (child?.pid && isPidAlive(child.pid) && !childExited) {
        await killProcessTree(child.pid, { platform, timeoutMs: 2000 }).catch(() => {});
      }
      releaseLock(launchToken);
      throw error;
    }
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

    const timeoutMs =
      Number.isFinite(startOpts.startTimeoutMs) && startOpts.startTimeoutMs > 0
        ? Number(startOpts.startTimeoutMs)
        : 10_000;
    const canFallbackToDynamicPort =
      allowPortFallback &&
      parsedPort !== 0 &&
      startOpts.portFallback !== false;

    try {
      return await launchAndAwaitDetached(parsedPort, timeoutMs);
    } catch (error) {
      // 默认端口回退模式：若默认端口绑定冲突（EADDRINUSE），自动以 --port 0 再启动一次并从 hub.state.json 发现动态端口
      if (
        canFallbackToDynamicPort &&
        error?.code === "ESTARTFAILED" &&
        isAddrInUseFailure(error, error?.logTail ?? readSanitizedHubLogTail(20))
      ) {
        appendLog("warn", "default_port_eaddrinuse_fallback", {
          occupiedPort: parsedPort,
          fallbackPort: 0
        });
        return await launchAndAwaitDetached(0, timeoutMs);
      }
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

  async function requestControl(method, reqPath, body = undefined, timeoutMs = 3000) {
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
      method,
      reqPath,
      token,
      body,
      timeoutMs
    });
    if (res.status < 200 || res.status >= 300 || !res.json?.ok) {
      throw createHubError(
        res.json?.error || `Hub control request failed (${method} ${reqPath}, HTTP ${res.status})`,
        "ECONTROLFAILED",
        { status: res.status }
      );
    }
    return res.json;
  }

  /**
   * 客户端接入/重连控制面，返回当前活跃客户端及已保留的 detached 后台会话状态。
   */
  async function attach(clientInfo = {}) {
    if (ownedServer) {
      return ownedServer.applyAttach(clientInfo);
    }
    return await requestControl(
      "POST",
      "/attach",
      clientInfo && typeof clientInfo === "object" ? clientInfo : {}
    );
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
    return await requestControl("POST", "/detach", {
      clientId: cleanClientId,
      sessions: Array.isArray(sessions) ? sessions : []
    });
  }

  async function ensureSession(params = {}) {
    if (ownedServer) return await ownedServer.ensureManagedSession(params);
    return await requestControl("POST", "/sessions/ensure", params, 10_000);
  }

  async function listSessions(filter = {}) {
    if (ownedServer) {
      return {
        ok: true,
        sessions: ownedServer.listManagedSessions(filter),
        latestCursor: ownedServer.getEventsSince({ since: 0, limit: 1 }).latestCursor
      };
    }
    const qs = new URLSearchParams();
    if (filter?.sessionId) qs.set("sessionId", String(filter.sessionId));
    if (filter?.cwd) qs.set("cwd", String(filter.cwd));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return await requestControl("GET", `/sessions${suffix}`);
  }

  async function promptSession(params = {}) {
    if (ownedServer) return await ownedServer.promptManagedSession(params);
    return await requestControl("POST", "/sessions/prompt", params, 30_000);
  }

  async function abortSession(sessionId) {
    if (ownedServer) return await ownedServer.abortManagedSession({ sessionId });
    return await requestControl("POST", "/sessions/abort", { sessionId });
  }

  async function setSessionMode(sessionId, mode) {
    if (ownedServer) return await ownedServer.setManagedSessionMode({ sessionId, mode });
    return await requestControl("POST", "/sessions/mode", { sessionId, mode });
  }

  async function stopSession(sessionId) {
    if (ownedServer) return await ownedServer.stopManagedSession({ sessionId });
    return await requestControl("POST", "/sessions/stop", { sessionId });
  }

  async function getEvents({ sessionId = "", since = 0, limit = 200 } = {}) {
    if (ownedServer) return ownedServer.getEventsSince({ sessionId, since, limit });
    const qs = new URLSearchParams();
    if (sessionId) qs.set("sessionId", String(sessionId));
    qs.set("since", String(since));
    if (limit !== undefined) qs.set("limit", String(limit));
    return await requestControl("GET", `/sessions/events?${qs.toString()}`);
  }

  async function listApprovals(filter = {}) {
    if (ownedServer) {
      const approvals = ownedServer.listManagedApprovals(filter);
      return { ok: true, approvals, count: approvals.length };
    }
    const qs = new URLSearchParams();
    if (filter?.sessionId) qs.set("sessionId", String(filter.sessionId));
    if (filter?.cwd) qs.set("cwd", String(filter.cwd));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return await requestControl("GET", `/approvals${suffix}`);
  }

  async function resolveApproval({ approvalId, decision, sessionId } = {}) {
    if (ownedServer) {
      return await ownedServer.resolveManagedApproval({ approvalId, decision, sessionId });
    }
    return await requestControl("POST", "/approvals/resolve", {
      approvalId,
      decision,
      ...(sessionId ? { sessionId } : {})
    });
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
    ensureSession,
    listSessions,
    promptSession,
    abortSession,
    setSessionMode,
    stopSession,
    getEvents,
    listApprovals,
    resolveApproval,
    rotateLog,
    appendLog,
    ensureToken,
    readToken: readTokenSafe
  };
}
