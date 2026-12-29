/**
 * PA Relay 跨端共享安全原语（云端 Cloudflare Workers 与本地 Node local-relay 单一事实源）。
 *
 * 严格零 Node.js 内置模块与外部依赖，纯标准 ES2022，可在 Node 与 Workers 运行时直接复用。
 */

export const PA_PAIR_TTL_MS = 5 * 60_000;
export const PA_MAX_PAIR_ATTEMPTS = 5;
export const PA_APPROVAL_TTL_MS = 10 * 60_000;
export const PA_MAX_JSON_BODY_BYTES = 64 * 1024;
export const PA_MAX_OFFLINE_QUEUE_PER_NODE = 50;
export const PA_MAX_OFFLINE_QUEUE_GLOBAL = 100;
export const PA_MAX_CMD_ID_LEN = 128;
export const PA_SAFE_NODE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
export const PA_DEVICE_ROLES = Object.freeze(["node", "client", "desktop"]);
const PA_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** 中继（Local Relay / Cloudflare Worker Relay）能力声明单一事实源 */
export const PA_RELAY_CAPABILITIES = Object.freeze([
  "dispatch_ack_v1",
  "turn_bound_v1",
  "offline_ack_delete_v1",
  "pair_code_v1",
  "device_token_v1",
  "device_revoke_v1",
  "rtc_signal_v1",
  "pa_personal_sync_v1"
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
  if (msg === "Invalid JSON body" || msg === "Payload too large" || msg === "payload_too_large") {
    return msg;
  }
  return fallback;
}

/**
 * 判定设备角色是否具备节点上行（`/ws/node`）身份：
 * - `node`: 纯被控上行节点（CLI uplink / 无头执行机），禁止连 `/ws/client` 或管理舰队；
 * - `desktop`: 桌面完整宿主端（双通道：既可作为本机 `/ws/node` 被控，也可作为 `/ws/client` 管理舰队）。
 */
export function canActAsPaNodeRole(role) {
  return role === "node" || role === "desktop";
}

/**
 * 判定鉴权结果是否具备车队管理权限（创建/审批/拒绝配对、吊销设备）：
 * 仅主令牌（master）或已批准的 client / desktop 角色设备拥有管理权，严禁 node 角色越权管理。
 */
export function canManagePaFleet(auth) {
  if (!auth || typeof auth !== "object") return false;
  if (auth.kind === "master") return true;
  if (
    auth.kind === "device" &&
    (auth.device?.role === "client" || auth.device?.role === "desktop")
  ) {
    return true;
  }
  return false;
}

/**
 * 校验 `/ws/client` 升级与控制指令权限：
 * - 允许 `master`、`client`、`desktop`（具备车队控制授权的角色）；
 * - 严格禁止 `node` 角色与任何未识别角色升级 `/ws/client`（返回 403 `forbidden_node_role`），
 *   彻底阻断被控节点订阅 `fleet_state`、横向发送 `client_cmd` 或诱骗中继代签 `approve_action`。
 */
export function validateClientWsAuthorization(auth) {
  if (!auth || typeof auth !== "object") {
    return { ok: false, statusCode: 401, error: "Unauthorized" };
  }
  if (auth.kind === "master") {
    return { ok: true, statusCode: 200, error: "" };
  }
  if (
    auth.kind === "device" &&
    (auth.device?.role === "client" || auth.device?.role === "desktop")
  ) {
    return { ok: true, statusCode: 200, error: "" };
  }
  return { ok: false, statusCode: 403, error: "forbidden_node_role" };
}

/**
 * 校验 `/ws/node` 升级请求的节点身份与归属：
 * 1) nodeId 必须符合安全字符集；
 * 2) 仅允许 `master` 或具备节点身份的单设备角色（`node` / `desktop`），禁止 `client` 或未知角色冒充节点；
 * 3) 已签发单设备凭据强制绑定 `auth.deviceId === nodeId`，严禁跨节点顶号。
 */
export function validateNodeWsAuthorization(auth, rawNodeId) {
  const nodeId = typeof rawNodeId === "string" ? rawNodeId.trim() : "";
  if (!PA_SAFE_NODE_ID_RE.test(nodeId)) {
    return { ok: false, statusCode: 400, error: "Invalid nodeId", nodeId: "" };
  }
  if (!auth || typeof auth !== "object") {
    return { ok: false, statusCode: 401, error: "Unauthorized", nodeId };
  }
  if (auth.kind === "master") {
    return { ok: true, statusCode: 200, error: "", nodeId };
  }
  if (auth.kind === "device") {
    if (!canActAsPaNodeRole(auth.device?.role)) {
      return { ok: false, statusCode: 403, error: "Forbidden", nodeId };
    }
    if (!auth.deviceId || auth.deviceId !== nodeId) {
      return { ok: false, statusCode: 403, error: "Node identity mismatch", nodeId };
    }
    return { ok: true, statusCode: 200, error: "", nodeId };
  }
  return { ok: false, statusCode: 403, error: "Forbidden", nodeId };
}

/**
 * 校验并归一化客户端透传的 `cmdId`（用于 `approve_action` / `client_cmd` 精确回执匹配）：
 * 合法非空且无控制字符、长度 <= 128 时原样透传；否则生成带随机后缀的防碰撞 ID。
 */
export function normalizePaCmdId(rawCmdId, { prefix = "app", randomSuffix = "" } = {}) {
  if (typeof rawCmdId === "string") {
    const trimmed = rawCmdId.trim();
    if (
      trimmed.length > 0 &&
      trimmed.length <= PA_MAX_CMD_ID_LEN &&
      !PA_CONTROL_CHAR_RE.test(trimmed)
    ) {
      return trimmed;
    }
  }
  const cleanPrefix =
    typeof prefix === "string" && /^[a-zA-Z0-9_-]{1,16}$/.test(prefix) ? prefix : "app";
  const suffix =
    typeof randomSuffix === "string" && /^[a-zA-Z0-9_-]{1,32}$/.test(randomSuffix.trim())
      ? randomSuffix.trim()
      : Math.random().toString(36).slice(2, 10);
  return `${cleanPrefix}_${Date.now().toString(36)}_${suffix}`;
}

/**
 * 显式白名单清洗节点上报的 projects 列表（云端 DO 与本地中继统一标准）。
 */
export function normalizePaProjects(rawProjects) {
  if (!Array.isArray(rawProjects)) return [];
  const out = [];
  const seenPaths = new Set();
  for (const p of rawProjects) {
    if (out.length >= 64) break;
    if (!p || typeof p !== "object" || Array.isArray(p)) continue;
    const rawPath = typeof p.path === "string" ? p.path.trim() : "";
    if (!rawPath) continue;
    const safePath = rawPath.slice(0, 512);
    if (seenPaths.has(safePath)) continue;
    seenPaths.add(safePath);
    const fallbackName = safePath.split(/[\\/]/).filter(Boolean).pop() ?? safePath;
    const rawName = typeof p.name === "string" && p.name.trim() ? p.name.trim() : fallbackName;
    out.push({
      name: String(rawName).slice(0, 80),
      path: safePath
    });
  }
  return out;
}

/**
 * 显式白名单清洗并有界裁剪 `node_snapshot`（云端 DO SQLite 与本地中继共享单一事实源）。
 */
export function normalizePaNodeSnapshot(raw = {}, fallbackNodeId = "") {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const nodeId = String(src.nodeId ?? fallbackNodeId ?? "").trim().slice(0, 64);

  const sessions = [];
  if (Array.isArray(src.sessions)) {
    for (const s of src.sessions) {
      if (sessions.length >= 50) break;
      if (!s || typeof s !== "object" || Array.isArray(s)) continue;
      const elapsedRaw = Number(s.elapsedMs ?? 0);
      const pendingRaw = Number(s.pendingApprovalCount ?? 0);
      const entry = {
        sessionId: String(s.sessionId ?? "").slice(0, 128),
        cwd: String(s.cwd ?? "").slice(0, 512),
        status: String(s.status ?? "idle").slice(0, 32),
        isRunning: Boolean(s.isRunning),
        elapsedMs: Number.isFinite(elapsedRaw) && elapsedRaw >= 0 ? Math.trunc(elapsedRaw) : 0,
        pendingApprovalCount:
          Number.isFinite(pendingRaw) && pendingRaw >= 0 ? Math.trunc(pendingRaw) : 0
      };
      if (typeof s.sessionFile === "string" && s.sessionFile.trim()) {
        entry.sessionFile = s.sessionFile.trim().slice(0, 512);
      }
      if (typeof s.permissionMode === "string" && s.permissionMode.trim()) {
        entry.permissionMode = s.permissionMode.trim().slice(0, 32);
      }
      if (typeof s.modelLabel === "string" && s.modelLabel.trim()) {
        entry.modelLabel = s.modelLabel.trim().slice(0, 128);
      }
      if (typeof s.thinkingLevel === "string" && s.thinkingLevel.trim()) {
        entry.thinkingLevel = s.thinkingLevel.trim().slice(0, 32);
      }
      if (typeof s.startedAt === "string" && s.startedAt.trim()) {
        entry.startedAt = s.startedAt.trim().slice(0, 64);
      } else if (typeof s.startedAt === "number" && Number.isFinite(s.startedAt)) {
        entry.startedAt = String(s.startedAt).slice(0, 64);
      }
      sessions.push(entry);
    }
  }

  const pendingApprovals = [];
  if (Array.isArray(src.pendingApprovals)) {
    for (const a of src.pendingApprovals) {
      if (pendingApprovals.length >= 50) break;
      if (!a || typeof a !== "object" || Array.isArray(a)) continue;
      const entry = {
        id: String(a.id ?? a.approvalId ?? "").slice(0, 128),
        sessionId: String(a.sessionId ?? "").slice(0, 128),
        cwd: String(a.cwd ?? "").slice(0, 512),
        toolName: String(a.toolName ?? "tool").slice(0, 64),
        risk: String(a.risk ?? "medium").slice(0, 32),
        summary: String(a.summary ?? "").slice(0, 320),
        createdAt: String(a.createdAt ?? new Date().toISOString()).slice(0, 64)
      };
      if (typeof a.interactionKind === "string" && a.interactionKind.trim()) {
        entry.interactionKind = a.interactionKind.trim().slice(0, 32);
      }
      if (typeof a.dialogMethod === "string" && a.dialogMethod.trim()) {
        entry.dialogMethod = a.dialogMethod.trim().slice(0, 32);
      }
      if (Array.isArray(a.options)) {
        entry.options = a.options.slice(0, 20).map((opt) => String(opt ?? "").slice(0, 200));
      }
      if (typeof a.placeholder === "string" && a.placeholder.trim()) {
        entry.placeholder = a.placeholder.trim().slice(0, 200);
      }
      if (typeof a.reason === "string" && a.reason.trim()) {
        entry.reason = a.reason.trim().slice(0, 320);
      }
      if (typeof a.timeoutMs === "number" && Number.isFinite(a.timeoutMs) && a.timeoutMs >= 0) {
        entry.timeoutMs = Math.trunc(a.timeoutMs);
      }
      pendingApprovals.push(entry);
    }
  }

  const rawWp =
    src.warmPool && typeof src.warmPool === "object" && !Array.isArray(src.warmPool)
      ? src.warmPool
      : null;
  const wpHits = rawWp ? Number(rawWp.hits ?? 0) : 0;
  const wpMisses = rawWp ? Number(rawWp.misses ?? 0) : 0;
  const wpDuration =
    rawWp && rawWp.warmDurationMs !== null && rawWp.warmDurationMs !== undefined
      ? Number(rawWp.warmDurationMs)
      : null;
  const warmPool = rawWp
    ? {
        ready: Boolean(rawWp.ready),
        warming: Boolean(rawWp.warming),
        hits: Number.isFinite(wpHits) && wpHits >= 0 ? Math.trunc(wpHits) : 0,
        misses: Number.isFinite(wpMisses) && wpMisses >= 0 ? Math.trunc(wpMisses) : 0,
        cwd: typeof rawWp.cwd === "string" && rawWp.cwd.trim() ? rawWp.cwd.trim().slice(0, 512) : null,
        warmDurationMs:
          wpDuration !== null && Number.isFinite(wpDuration) && wpDuration >= 0
            ? Math.trunc(wpDuration)
            : null
      }
    : { ready: false, warming: false, hits: 0, misses: 0, cwd: null, warmDurationMs: null };

  return {
    type: "node_snapshot",
    nodeId,
    runningCount: sessions.filter((s) => s.isRunning).length,
    pendingApprovalCount: pendingApprovals.length,
    warmPool,
    sessions,
    pendingApprovals,
    updatedAt: new Date().toISOString()
  };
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
  const role =
    body.role === "node"
      ? "node"
      : body.role === "client"
        ? "client"
        : body.role === "desktop"
          ? "desktop"
          : "";
  if (!role) {
    return { ok: false, statusCode: 400, error: "role must be node, client or desktop" };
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
