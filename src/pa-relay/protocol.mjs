import crypto from "node:crypto";
import {
  PA_APPROVAL_TTL_MS,
  PA_MAX_PAIR_ATTEMPTS,
  PA_PAIR_TTL_MS,
  PA_RELAY_CAPABILITIES as SHARED_PA_RELAY_CAPABILITIES,
  PA_SAFE_NODE_ID_RE
} from "#protocol/pa-relay-security";

export const PA_PROTOCOL_VERSION = 2;
export const DEFAULT_COALESCE_MS = 35;
export const DEFAULT_APPROVAL_TTL_MS = PA_APPROVAL_TTL_MS;
export const MAX_PA_FRAME_BYTES = 512 * 1024;
export const PAIR_TTL_MS = PA_PAIR_TTL_MS;
export const MAX_PAIR_ATTEMPTS = PA_MAX_PAIR_ATTEMPTS;
export const SAFE_NODE_ID_RE = PA_SAFE_NODE_ID_RE;

/** 节点（桌面端 / CLI Uplink）能力声明列表 */
export const PA_NODE_CAPABILITIES = [
  "dispatch_ack_v1",
  "turn_bound_v1",
  "stream_seq_v1",
  "dispatch_dedup_v1",
  "desktop_prewarm_v1",
  "pair_v1",
  "rtc_signal_v1"
];

/** 中继（Local Relay / Cloudflare Worker Relay）能力声明列表（源于 #protocol/pa-relay-security 单一事实源） */
export const PA_RELAY_CAPABILITIES = [...SHARED_PA_RELAY_CAPABILITIES];

/**
 * 为高危审批按钮生成防伪造、带过期时间的确定性 HMAC-SHA256 签名。
 * 审批指令绝不经由 LLM，由手机按钮携带该签名直达目标节点校验后执行。
 * 当存在非空 `responseValue` 时，在签名原文末尾追加 `|${sha256(responseValue)}`；
 * 无 `responseValue` 时保持 5 段向后兼容。
 */
export function signApprovalAction(
  secret,
  { nodeId, sessionId, approvalId, decision, exp, responseValue }
) {
  const base = `${nodeId}|${sessionId}|${approvalId}|${decision}|${exp}`;
  const payload =
    typeof responseValue === "string" && responseValue.length > 0
      ? `${base}|${crypto.createHash("sha256").update(responseValue, "utf8").digest("hex")}`
      : base;
  return crypto.createHmac("sha256", String(secret)).update(payload).digest("hex");
}

/** 校验确定性审批操作签名与有效期（恒定时间比对防时序攻击） */
export function verifyApprovalAction(
  secret,
  { nodeId, sessionId, approvalId, decision, exp, responseValue, sig },
  nowMs = Date.now()
) {
  if (!secret || !nodeId || !sessionId || !approvalId) {
    return { ok: false, reason: "missing_fields" };
  }
  if (decision !== "approve" && decision !== "deny" && decision !== "approve_session") {
    return { ok: false, reason: "invalid_decision" };
  }
  if (responseValue !== undefined && responseValue !== null && typeof responseValue !== "string") {
    return { ok: false, reason: "invalid_response_value" };
  }
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum < nowMs) {
    return { ok: false, reason: "expired" };
  }
  if (typeof sig !== "string" || !/^[0-9a-f]{64}$/i.test(sig)) {
    return { ok: false, reason: "invalid_signature" };
  }
  const expected = signApprovalAction(secret, {
    nodeId,
    sessionId,
    approvalId,
    decision,
    exp: expNum,
    responseValue: typeof responseValue === "string" ? responseValue : undefined
  });
  const a = Buffer.from(sig.toLowerCase(), "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: "signature_mismatch" };
  }
  return { ok: true };
}

/** 按 UTF-8 字节预算安全截断文本（不破坏多字节字符与代理对） */
export function truncateUtf8ToByteLimit(text, maxBytes, suffix = "\n...[truncated]") {
  const str = String(text ?? "");
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { text: "", truncated: str.length > 0 };
  }
  if (Buffer.byteLength(str, "utf8") <= maxBytes) {
    return { text: str, truncated: false };
  }
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const targetBytes = maxBytes > suffixBytes ? maxBytes - suffixBytes : maxBytes;
  const effectiveSuffix = maxBytes > suffixBytes ? suffix : "";
  const buf = Buffer.from(str, "utf8");
  let end = Math.min(buf.length, targetBytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  let sliced = buf.subarray(0, end).toString("utf8");
  while (sliced.length > 0 && sliced.charCodeAt(sliced.length - 1) === 0xfffd) {
    sliced = sliced.slice(0, -1);
  }
  return { text: `${sliced}${effectiveSuffix}`, truncated: true };
}

/** 规范化节点上线握手信息 */
export function normalizeNodeHello(raw = {}) {
  const nodeId = String(raw.nodeId ?? "").trim().replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64);
  const name = String(raw.name ?? nodeId).trim().slice(0, 64) || nodeId;
  const projects = Array.isArray(raw.projects)
    ? raw.projects
        .filter((p) => p && typeof p.path === "string" && p.path.trim())
        .slice(0, 64)
        .map((p) => ({
          name: String(p.name ?? p.path.split(/[\\/]/).filter(Boolean).pop() ?? p.path).slice(0, 80),
          path: p.path.trim()
        }))
    : [];
  const capabilities = Array.isArray(raw.capabilities)
    ? [...new Set(raw.capabilities.map((c) => String(c ?? "").trim()).filter(Boolean))].slice(0, 32)
    : undefined;
  return {
    type: "node_hello",
    protocolVersion: PA_PROTOCOL_VERSION,
    nodeId,
    name,
    platform: String(raw.platform ?? process.platform),
    arch: String(raw.arch ?? process.arch),
    hostname: String(raw.hostname ?? ""),
    hubVersion: String(raw.hubVersion ?? "1.5.0"),
    ...(capabilities && capabilities.length > 0 ? { capabilities } : {}),
    projects,
    connectedAt: new Date().toISOString()
  };
}

/** 规范化节点影子状态快照（供 Relay 内存缓存，手机打开 <50ms 秒渲染） */
export function normalizeNodeSnapshot(raw = {}) {
  const sessions = Array.isArray(raw.sessions)
    ? raw.sessions.slice(0, 50).map((s) => ({
        sessionId: String(s.sessionId ?? ""),
        cwd: String(s.cwd ?? ""),
        status: String(s.status ?? "idle"),
        isRunning: Boolean(s.isRunning),
        elapsedMs: Number(s.elapsedMs ?? 0),
        pendingApprovalCount: Number(s.pendingApprovalCount ?? 0),
        ...(typeof s.sessionFile === "string" && s.sessionFile.trim()
          ? { sessionFile: s.sessionFile.trim() }
          : {}),
        ...(typeof s.permissionMode === "string" && s.permissionMode.trim()
          ? { permissionMode: s.permissionMode.trim() }
          : {}),
        ...(typeof s.modelLabel === "string" && s.modelLabel.trim()
          ? { modelLabel: s.modelLabel.trim() }
          : {}),
        ...(typeof s.thinkingLevel === "string" && s.thinkingLevel.trim()
          ? { thinkingLevel: s.thinkingLevel.trim() }
          : {}),
        ...(s.startedAt ? { startedAt: String(s.startedAt) } : {})
      }))
    : [];
  const pendingApprovals = Array.isArray(raw.pendingApprovals)
    ? raw.pendingApprovals.slice(0, 50).map((a) => ({
        id: String(a.id ?? a.approvalId ?? ""),
        sessionId: String(a.sessionId ?? ""),
        cwd: String(a.cwd ?? ""),
        toolName: String(a.toolName ?? "tool"),
        risk: String(a.risk ?? "medium"),
        summary: String(a.summary ?? "").slice(0, 320),
        createdAt: String(a.createdAt ?? new Date().toISOString()),
        ...(typeof a.interactionKind === "string" && a.interactionKind.trim()
          ? { interactionKind: a.interactionKind.trim() }
          : {}),
        ...(typeof a.dialogMethod === "string" && a.dialogMethod.trim()
          ? { dialogMethod: a.dialogMethod.trim() }
          : {}),
        ...(Array.isArray(a.options)
          ? { options: a.options.slice(0, 20).map((opt) => String(opt).slice(0, 200)) }
          : {}),
        ...(typeof a.placeholder === "string" && a.placeholder.trim()
          ? { placeholder: a.placeholder.trim().slice(0, 200) }
          : {}),
        ...(typeof a.reason === "string" && a.reason.trim()
          ? { reason: a.reason.trim().slice(0, 320) }
          : {}),
        ...(typeof a.timeoutMs === "number" && Number.isFinite(a.timeoutMs) && a.timeoutMs >= 0
          ? { timeoutMs: Math.trunc(a.timeoutMs) }
          : {})
      }))
    : [];
  return {
    type: "node_snapshot",
    nodeId: String(raw.nodeId ?? ""),
    runningCount: sessions.filter((s) => s.isRunning).length,
    pendingApprovalCount: pendingApprovals.length,
    warmPool: raw.warmPool
      ? {
          ready: Boolean(raw.warmPool.ready),
          warming: Boolean(raw.warmPool.warming),
          hits: Number(raw.warmPool.hits ?? 0),
          misses: Number(raw.warmPool.misses ?? 0),
          cwd: raw.warmPool.cwd ? String(raw.warmPool.cwd) : null,
          warmDurationMs: raw.warmPool.warmDurationMs ?? null
        }
      : { ready: false, warming: false, hits: 0, misses: 0, cwd: null, warmDurationMs: null },
    sessions,
    pendingApprovals,
    updatedAt: new Date().toISOString()
  };
}

/**
 * 流式事件批合并器：
 * - 支持首段非空 text_delta 立即按序 flush（思考片段 thinking_delta 不消耗首段机会）；
 * - 后续按 flushMs 窗口合并相邻同会话 text_delta / thinking_delta；
 * - 遇到审批、绑定、确认、结束或错误时立即刷新。
 */
export function createEventCoalescer({
  flushMs = DEFAULT_COALESCE_MS,
  immediateFirstText = false,
  onFlush
}) {
  let queue = [];
  let timer = null;
  const seenTextTurns = new Set();

  const resolveTurnKey = (event) => {
    const sid = String(event.sessionId || "__node__");
    const tid = String(event.turnId || event.messageId || "__default__");
    return `${sid}::${tid}`;
  };

  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (queue.length === 0) return;
    const batch = queue;
    queue = [];
    onFlush(batch);
  };

  const push = (event) => {
    if (!event || typeof event !== "object") return;
    const turnKey = resolveTurnKey(event);
    const isFirstText =
      immediateFirstText &&
      event.type === "text_delta" &&
      typeof event.delta === "string" &&
      event.delta.length > 0 &&
      !seenTextTurns.has(turnKey);
    if (isFirstText) {
      if (seenTextTurns.size > 500) seenTextTurns.clear();
      seenTextTurns.add(turnKey);
    }

    const prev = queue[queue.length - 1];
    if (
      prev &&
      prev.sessionId === event.sessionId &&
      prev.turnId === event.turnId &&
      prev.messageId === event.messageId &&
      (event.type === "text_delta" || event.type === "thinking_delta") &&
      prev.type === event.type &&
      typeof prev.delta === "string" &&
      typeof event.delta === "string"
    ) {
      prev.delta += event.delta;
      if (event.cursor !== undefined) prev.cursor = event.cursor;
      if (event.seq !== undefined) prev.seq = event.seq;
    } else {
      queue.push({ ...event });
    }

    if (event.type === "agent_end" || event.type === "error") {
      seenTextTurns.delete(turnKey);
      if (event.sessionId) {
        const prefix = `${String(event.sessionId)}::`;
        for (const k of [...seenTextTurns]) {
          if (k.startsWith(prefix)) seenTextTurns.delete(k);
        }
      }
    }

    if (
      isFirstText ||
      event.type === "approval_requested" ||
      event.type === "approval_resolved" ||
      event.type === "turn_bound" ||
      event.type === "dispatch_ack" ||
      event.type === "agent_end" ||
      event.type === "error" ||
      queue.length >= 24
    ) {
      flush();
      return;
    }
    if (!timer) {
      timer = setTimeout(flush, flushMs);
    }
  };

  const dispose = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    queue = [];
    seenTextTurns.clear();
  };

  return { push, flush, dispose };
}

/** 安全解析 JSON 帧，畸形帧返回 null 防止崩溃 */
export function safeParseJsonFrame(raw) {
  try {
    const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    // catch-ok: 对端发送非法 JSON 帧时安全丢弃而不中断传输连接
    return null;
  }
}

/** 生成 24 字节 URL 安全随机令牌 */
export function generateRelayToken() {
  return `eqpa_${crypto.randomBytes(24).toString("base64url")}`;
}

/** 生成绑定单台设备的 24 字节 URL 安全独立凭证 */
export function generateDeviceToken() {
  return `eqdv_${crypto.randomBytes(24).toString("base64url")}`;
}

/** 生成 6 位一次性配对数字码 */
export function generatePairCode() {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
}

/** 根据配对编号与设备 ID 生成双方一致的 4 位带外核对码 */
export function computePairVerifyCode(pairId, deviceId) {
  const digest = crypto
    .createHash("sha256")
    .update(`${String(pairId ?? "")}|${String(deviceId ?? "")}`, "utf8")
    .digest();
  const num = digest.readUInt32BE(0) % 10_000;
  return String(num).padStart(4, "0");
}

function stableSortJson(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stableSortJson);
  const out = {};
  for (const k of Object.keys(value).sort()) {
    const v = value[k];
    if (v !== undefined) out[k] = stableSortJson(v);
  }
  return out;
}

/** 计算派单与控制指令的内容摘要（用于幂等去重校验） */
export function computeDispatchPayloadHash(action, payload) {
  const normalized = stableSortJson({
    action: String(action ?? ""),
    payload: payload && typeof payload === "object" ? payload : {}
  });
  return crypto.createHash("sha256").update(JSON.stringify(normalized), "utf8").digest("hex");
}
