import crypto from "node:crypto";
import http from "node:http";
import {
  MAX_CONTROL_BODY_BYTES,
  normalizeHostname,
  nowIso,
  sanitizeDiagnosticSummary,
  sanitizeIdentifier,
  scrubValueSecrets
} from "./security-utils.mjs";

export function normalizeClientInfo(raw = {}, activeToken = "") {
  const now = nowIso();
  const clientId = sanitizeIdentifier(
    raw?.clientId ?? raw?.id,
    `client-${crypto.randomUUID().slice(0, 8)}`
  );
  const clientType = sanitizeIdentifier(raw?.clientType ?? raw?.kind ?? "cli", "cli");
  const label = sanitizeIdentifier(raw?.label ?? raw?.name ?? clientType, clientType);
  const pid = Number.isInteger(raw?.pid) && raw.pid > 0 ? raw.pid : null;
  const metadata =
    raw?.metadata && typeof raw.metadata === "object" && !Array.isArray(raw.metadata)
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

export function normalizeDetachedSession(entry, clientId, activeToken = "") {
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
    detachedAt:
      typeof cleaned.detachedAt === "string" && cleaned.detachedAt ? cleaned.detachedAt : now,
    updatedAt: now
  };
}

export function formatHostForUrl(host) {
  const norm = normalizeHostname(host);
  if (norm === "::1" || norm.includes(":")) return `[${norm}]`;
  return norm || "127.0.0.1";
}

export function buildHubUrl(host, port) {
  const connectHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `http://${formatHostForUrl(connectHost)}:${port}`;
}

export function sendJsonResponse(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

const HUB_HTTP_ERROR_MESSAGES = {
  ESESSIONNOTFOUND: "Managed session not found",
  ESESSIONDEAD: "Managed session is not alive",
  WRITE_LOCK_HELD: "Session write lock is held by another subscriber",
  LOCK_EPOCH_CONFLICT: "Session write lock epoch conflict",
  CLIENT_ID_MISMATCH: "X-Equaxis-Client-Id header does not match body clientId",
  INVALID_SYNC_BUNDLE: "Invalid encrypted sync bundle",
  PAYLOAD_TOO_LARGE: "Request body exceeds maximum allowed size",
  EINVAL: "Invalid request parameters",
  EBADREQUEST: "Invalid request parameters",
  ENOTFOUND: "Requested resource not found",
  EFORBIDDEN: "Forbidden request",
  EFORBIDDENMODE: "Bypass permission mode is only permitted inside an isolated sandbox",
  ENOTSUP: "Managed session backend operation not supported",
  EDIRTYWORKTREE: "Swarm worktree has uncommitted changes",
  ESWARMSPAWN: "Swarm worker spawn failed",
  ESWARMWORKTREE: "Swarm worktree operation failed",
  ERPCREADY: "Agent RPC process failed readiness check",
  ERPCEXIT: "Agent RPC process exited unexpectedly",
  ETIMEOUT: "Operation timed out",
  EAUTHREQUIRED: "Model provider authentication required",
  ERATELIMIT: "Model provider rate limit or quota exceeded",
  ECONTEXTLENGTH: "Request exceeded the model context length limit",
  EFSERROR: "Workspace filesystem access failed",
  EBUSY: "Managed session is busy processing another turn",
  EUPSTREAMUNREACHABLE: "Model provider endpoint is unreachable",
  EPROMPTFAILED: "Managed session prompt failed",
  EBACKENDSTART: "Failed to start managed session backend",
  EMODELFAILED: "Failed to switch managed session model",
  ETHINKINGFAILED: "Failed to update managed session thinking level",
  ECOMPACTFAILED: "Failed to compact managed session",
  EABORTFAILED: "Failed to abort managed session",
  EMODEFAILED: "Failed to switch managed session permission mode",
  EAPPROVALFAILED: "Failed to process managed session approval"
};

/**
 * 按状态码、已知错误码与经过脱敏裁剪的可控诊断信息映射安全 HTTP 错误文案；
 * 非可控内部异常栈始终收敛为静态消息，`/swarms/*` 与托管会话操作等显式 vetted 的 `publicMessage` 会保留摘要上下文。
 */
export function safeHubHttpErrorMessage(statusCode, errCode, error = null, activeToken = "") {
  const publicMsg =
    typeof error?.publicMessage === "string"
      ? sanitizeDiagnosticSummary(error.publicMessage, { maxLength: 400, activeToken })
      : "";
  if (publicMsg) {
    return publicMsg;
  }
  if (errCode && Object.hasOwn(HUB_HTTP_ERROR_MESSAGES, errCode)) {
    return HUB_HTTP_ERROR_MESSAGES[errCode];
  }
  if (statusCode === 400) return "Bad request";
  if (statusCode === 403) return "Forbidden request";
  if (statusCode === 404) return "Not found";
  if (statusCode === 409) return "Resource conflict";
  if (statusCode === 413) return "Payload too large";
  if (statusCode === 415) return "Unsupported media type";
  if (statusCode === 429) return "Too many requests";
  if (statusCode === 502) return "Upstream service unreachable";
  if (statusCode === 504) return "Operation timed out";
  return "Internal server error";
}

export async function readJsonBody(req, maxBytes = MAX_CONTROL_BODY_BYTES) {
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

export function parseUrlSafe(rawUrl) {
  try {
    return new URL(rawUrl || "/", "http://127.0.0.1");
  } catch {
    return null;
  }
}

export function requestJson({
  host,
  port,
  method = "GET",
  reqPath = "/",
  token = null,
  headers: extraHeaders = undefined,
  body = undefined,
  timeoutMs = 3000,
  signal = undefined
}) {
  return new Promise((resolve, reject) => {
    const createAbortError = () =>
      Object.assign(new Error("Request aborted"), { name: "AbortError", code: "ABORT_ERR" });
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const connectHost =
      host === "0.0.0.0" || host === "::" ? "127.0.0.1" : normalizeHostname(host);
    const hostHeader = `${formatHostForUrl(connectHost)}:${port}`;
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = {
      Host: hostHeader,
      Accept: "application/json",
      ...(extraHeaders && typeof extraHeaders === "object" ? extraHeaders : {})
    };
    if (token) {
      headers["X-Equaxis-Token"] = token;
    }
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload));
    }

    let settled = false;
    let onAbort = null;
    const cleanup = () => {
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    };
    const safeResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const safeReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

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
          safeResolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json
          });
        });
        res.on("error", safeReject);
      }
    );

    onAbort = () => {
      const err = createAbortError();
      req.destroy(err);
      safeReject(err);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    req.on("timeout", () => {
      req.destroy(new Error(`Request timeout after ${timeoutMs}ms (${method} ${reqPath})`));
    });
    req.on("error", safeReject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}
