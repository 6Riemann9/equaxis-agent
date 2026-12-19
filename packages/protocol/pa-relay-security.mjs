/**
 * PA Relay 跨端共享安全原语（云端 Cloudflare Workers 与本地 Node local-relay 单一事实源）。
 *
 * 严格零 Node.js 内置模块与外部依赖，纯标准 ES2022，可在 Node 与 Workers 运行时直接复用。
 */

export const PA_PAIR_TTL_MS = 5 * 60_000;
export const PA_MAX_PAIR_ATTEMPTS = 5;
export const PA_APPROVAL_TTL_MS = 10 * 60_000;
export const PA_SAFE_NODE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

/** 中继（Local Relay / Cloudflare Worker Relay）能力声明单一事实源 */
export const PA_RELAY_CAPABILITIES = Object.freeze([
  "dispatch_ack_v1",
  "turn_bound_v1",
  "offline_ack_delete_v1",
  "pair_code_v1",
  "device_token_v1",
  "device_revoke_v1",
  "rtc_signal_v1"
]);

/** 中继 HTTP 响应统一安全头 */
export const PA_SECURITY_HEADERS = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer"
});

/** 校验 PA 节点 / 设备 ID 格式 */
export function isSafePaNodeId(value) {
  return typeof value === "string" && PA_SAFE_NODE_ID_RE.test(value);
}

/**
 * 仅向客户端返回安全可控的短错误提示，绝不透出堆栈或内部路径（消除 CodeQL stack-trace-exposure）。
 */
export function toPublicPaRelayError(err, fallback = "Invalid request") {
  if (err instanceof SyntaxError) return "Invalid JSON body";
  const msg = err instanceof Error ? err.message : "";
  if (msg === "Invalid JSON body" || msg === "Payload too large") return msg;
  return fallback;
}

/**
 * 判定鉴权结果是否具备车队管理权限（创建/审批/拒绝配对、吊销设备）：
 * 仅主令牌（master）或已批准的 client 角色设备拥有管理权，严禁 node 角色越权管理。
 */
export function canManagePaFleet(auth) {
  if (!auth || typeof auth !== "object") return false;
  if (auth.kind === "master") return true;
  if (auth.kind === "device" && auth.device?.role === "client") return true;
  return false;
}

/**
 * 校验 `/ws/node` 升级请求的节点身份与归属：
 * 1) nodeId 必须符合安全字符集；
 * 2) 禁止 client 角色设备冒充节点接入；
 * 3) 已签发单设备节点凭据强制绑定 `auth.deviceId === nodeId`，严禁跨节点顶号。
 */
export function validateNodeWsAuthorization(auth, rawNodeId) {
  const nodeId = typeof rawNodeId === "string" ? rawNodeId.trim() : "";
  if (!PA_SAFE_NODE_ID_RE.test(nodeId)) {
    return { ok: false, statusCode: 400, error: "Invalid nodeId", nodeId: "" };
  }
  if (!auth || typeof auth !== "object") {
    return { ok: false, statusCode: 401, error: "Unauthorized", nodeId };
  }
  if (auth.kind === "device" && auth.device?.role === "client") {
    return { ok: false, statusCode: 403, error: "Forbidden", nodeId };
  }
  if (auth.kind === "device" && auth.deviceId && auth.deviceId !== nodeId) {
    return { ok: false, statusCode: 403, error: "Node identity mismatch", nodeId };
  }
  return { ok: true, statusCode: 200, error: "", nodeId };
}

/**
 * 显式白名单校验并归一化 `/api/pair/claim` 入参，避免云端与本地双边校验漂移。
 */
export function normalizePairClaimInput(raw) {
  const body = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
  if (!PA_SAFE_NODE_ID_RE.test(deviceId)) {
    return { ok: false, statusCode: 400, error: "Invalid deviceId" };
  }
  const role = body.role === "node" ? "node" : body.role === "client" ? "client" : "";
  if (!role) {
    return { ok: false, statusCode: 400, error: "role must be node or client" };
  }
  const rawName = typeof body.deviceName === "string" ? body.deviceName.trim() : "";
  const deviceName = (rawName || deviceId).slice(0, 64);
  const rawPlatform = typeof body.platform === "string" ? body.platform.trim() : "";
  const platform = (rawPlatform || "unknown").slice(0, 32);
  const publicKey =
    typeof body.publicKey === "string" && body.publicKey.trim()
      ? body.publicKey.trim().slice(0, 512)
      : null;
  const pairId = typeof body.pairId === "string" ? body.pairId.trim() : "";
  const pairCode = typeof body.pairCode === "string" ? body.pairCode.trim() : "";
  if (!pairId && !pairCode) {
    return { ok: false, statusCode: 400, error: "pairId or pairCode is required" };
  }
  return {
    ok: true,
    value: {
      deviceId,
      deviceName,
      role,
      platform,
      publicKey,
      pairId,
      pairCode
    }
  };
}

/**
 * 按发起 `deviceId` 限流的配对猜码防护器（多张并发 open 票据并存时防连坐 DoS，
 * 同时通过有界容量 + 过期清理防止海量伪造 deviceId 耗尽内存）。
 */
export function createPairClaimRateLimiter({
  maxAttempts = PA_MAX_PAIR_ATTEMPTS,
  windowMs = PA_PAIR_TTL_MS,
  maxEntries = 2048
} = {}) {
  /** @type {Map<string, { attempts: number; resetAt: number; lockedUntil: number }>} */
  const entries = new Map();

  const prune = (nowMs = Date.now()) => {
    for (const [key, state] of entries) {
      if (state.resetAt <= nowMs && state.lockedUntil <= nowMs) {
        entries.delete(key);
      }
    }
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
  };

  const isLocked = (deviceId, nowMs = Date.now()) => {
    const state = entries.get(deviceId);
    if (!state) return false;
    if (state.lockedUntil > nowMs) return true;
    if (state.resetAt <= nowMs) entries.delete(deviceId);
    return false;
  };

  const recordFailure = (deviceId, nowMs = Date.now()) => {
    const prev = entries.get(deviceId);
    const attempts = (prev && prev.resetAt > nowMs ? prev.attempts : 0) + 1;
    const locked = attempts >= maxAttempts;
    entries.delete(deviceId);
    entries.set(deviceId, {
      attempts,
      resetAt: nowMs + windowMs,
      lockedUntil: locked ? nowMs + windowMs : 0
    });
    if (entries.size > maxEntries) prune(nowMs);
    return {
      locked,
      attempts,
      statusCode: locked ? 429 : 401,
      error: locked ? "pair_locked" : "invalid_pair_code"
    };
  };

  const reset = (deviceId) => {
    entries.delete(deviceId);
  };

  return {
    isLocked,
    recordFailure,
    reset,
    prune,
    size: () => entries.size
  };
}
