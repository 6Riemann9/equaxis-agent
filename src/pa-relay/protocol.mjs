import crypto from "node:crypto";

export const PA_PROTOCOL_VERSION = 2;
export const DEFAULT_COALESCE_MS = 80;
export const DEFAULT_APPROVAL_TTL_MS = 10 * 60_000;
export const MAX_PA_FRAME_BYTES = 512 * 1024;
export const SAFE_NODE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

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
  return {
    type: "node_hello",
    protocolVersion: PA_PROTOCOL_VERSION,
    nodeId,
    name,
    platform: String(raw.platform ?? process.platform),
    arch: String(raw.arch ?? process.arch),
    hostname: String(raw.hostname ?? ""),
    hubVersion: String(raw.hubVersion ?? "1.5.0"),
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
 * 80ms 流式事件批合并器：
 * 将相邻同会话的 text_delta / thinking_delta 合并为单条事件，
 * 既保持手机端 60fps 丝滑流式观感，又将 WebSocket 帧数压低约 90%。
 */
export function createEventCoalescer({ flushMs = DEFAULT_COALESCE_MS, onFlush }) {
  let queue = [];
  let timer = null;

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
    const prev = queue[queue.length - 1];
    if (
      prev &&
      prev.sessionId === event.sessionId &&
      (event.type === "text_delta" || event.type === "thinking_delta") &&
      prev.type === event.type &&
      typeof prev.delta === "string" &&
      typeof event.delta === "string"
    ) {
      prev.delta += event.delta;
      if (event.cursor !== undefined) prev.cursor = event.cursor;
    } else {
      queue.push({ ...event });
    }

    if (
      event.type === "approval_requested" ||
      event.type === "approval_resolved" ||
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
