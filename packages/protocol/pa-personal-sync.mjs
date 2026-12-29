/**
 * PA Personal Sync 跨端隐私隔离与加密同步协议原语（Node Local Relay 与 Cloudflare Worker DO 单一事实源）。
 *
 * 严格零 Node.js 内置模块与外部依赖，纯标准 ES2022。
 * 核心红线：
 * 1) 任何个人快照与离线个人操作严禁混入 `fleet_state` 全局广播；
 * 2) Relay 仅接受并存储端到端加密信封（AES-256-GCM），拒绝明文个人数据字段；
 * 3) 离线个人队列仅放行低风险白名单操作，高危审批严禁离线积压后自动执行。
 */

export const PA_PERSONAL_SYNC_CAPABILITY = "pa_personal_sync_v1";
export const PA_PERSONAL_ENVELOPE_VERSION = 1;
export const PA_PERSONAL_ENVELOPE_ALG = "AES-256-GCM";
export const PA_MAX_PERSONAL_ENVELOPE_BYTES = 256 * 1024;
export const PA_MAX_PERSONAL_OUTBOX_OPS = 200;

export const PA_PERSONAL_ACCESS_LEVELS = Object.freeze(["none", "read_only", "full"]);

export const PA_PERSONAL_OFFLINE_ALLOWED_OPS = Object.freeze([
  "todo_create",
  "todo_update",
  "todo_delete",
  "reminder_create",
  "reminder_snooze",
  "reminder_ack",
  "inbox_mark_read",
  "personal_note"
]);

export const PA_PERSONAL_FORBIDDEN_OFFLINE_OPS = Object.freeze([
  "resolve_approval",
  "approve_action",
  "bash",
  "powershell",
  "exec",
  "shell",
  "send_mail",
  "delete_files",
  "grant_standing_authority"
]);

const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const B64_RE = /^[A-Za-z0-9+/_-]+=*$/;
const FORBIDDEN_PLAINTEXT_KEYS = new Set([
  "todos",
  "reminders",
  "inbox",
  "memory",
  "memories",
  "profile",
  "credentials",
  "secrets",
  "prompt"
]);

/** 规范化单设备的个人空间同步访问权限（默认 none，严格最小授权）。 */
export function normalizePersonalAccessLevel(raw, fallback = "none") {
  const clean = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return PA_PERSONAL_ACCESS_LEVELS.includes(clean) ? clean : fallback;
}

export function canReadPersonalSync(level) {
  return level === "read_only" || level === "full";
}

export function canWritePersonalOffline(level) {
  return level === "full";
}

function utf8ByteLength(str) {
  return new TextEncoder().encode(String(str ?? "")).byteLength;
}

/**
 * 校验客户端/主节点上传的端到端加密个人快照信封：
 * 强制要求 AES-256-GCM 密文结构、字节上界，并显式拒绝携带疑似明文个人字段。
 */
export function validateEncryptedPersonalEnvelope(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid_envelope" };
  }
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_PLAINTEXT_KEYS.has(key.toLowerCase())) {
      return { ok: false, error: "plaintext_personal_data_forbidden" };
    }
  }
  if (raw.version !== PA_PERSONAL_ENVELOPE_VERSION) {
    return { ok: false, error: "unsupported_envelope_version" };
  }
  if (raw.alg !== PA_PERSONAL_ENVELOPE_ALG) {
    return { ok: false, error: "unsupported_envelope_alg" };
  }
  const keyId = typeof raw.keyId === "string" ? raw.keyId.trim() : "";
  const ivB64 = typeof raw.ivB64 === "string" ? raw.ivB64.trim() : "";
  const tagB64 = typeof raw.tagB64 === "string" ? raw.tagB64.trim() : "";
  const ciphertextB64 = typeof raw.ciphertextB64 === "string" ? raw.ciphertextB64.trim() : "";
  if (!SAFE_ID_RE.test(keyId) || !ivB64 || !tagB64 || !ciphertextB64) {
    return { ok: false, error: "missing_envelope_fields" };
  }
  if (!B64_RE.test(ivB64) || !B64_RE.test(tagB64) || !B64_RE.test(ciphertextB64)) {
    return { ok: false, error: "invalid_envelope_encoding" };
  }
  const rev = Number(raw.rev);
  if (!Number.isSafeInteger(rev) || rev < 0) {
    return { ok: false, error: "invalid_envelope_rev" };
  }
  const updatedAtMs = typeof raw.updatedAt === "string" ? Date.parse(raw.updatedAt) : NaN;
  if (!Number.isFinite(updatedAtMs)) {
    return { ok: false, error: "invalid_envelope_timestamp" };
  }
  const normalized = {
    version: PA_PERSONAL_ENVELOPE_VERSION,
    alg: PA_PERSONAL_ENVELOPE_ALG,
    keyId,
    ivB64,
    tagB64,
    ciphertextB64,
    rev,
    updatedAt: new Date(updatedAtMs).toISOString()
  };
  if (utf8ByteLength(JSON.stringify(normalized)) > PA_MAX_PERSONAL_ENVELOPE_BYTES) {
    return { ok: false, error: "envelope_too_large" };
  }
  return { ok: true, value: normalized };
}

/**
 * 校验手机/PWA 提交到离线个人 Outbox 的单条低风险操作：
 * 仅允许白名单内的低风险操作，高危审批与执行指令一律硬拒绝。
 */
export function validatePersonalOfflineOp(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid_offline_op" };
  }
  const opId = typeof raw.opId === "string" ? raw.opId.trim() : "";
  if (!SAFE_ID_RE.test(opId)) {
    return { ok: false, error: "invalid_op_id" };
  }
  const opType = typeof raw.opType === "string" ? raw.opType.trim().toLowerCase() : "";
  if (PA_PERSONAL_FORBIDDEN_OFFLINE_OPS.includes(opType)) {
    return { ok: false, error: "forbidden_high_risk_offline_op" };
  }
  if (!PA_PERSONAL_OFFLINE_ALLOWED_OPS.includes(opType)) {
    return { ok: false, error: "unsupported_offline_op_type" };
  }
  const envCheck = validateEncryptedPersonalEnvelope(raw.envelope);
  if (!envCheck.ok) {
    return { ok: false, error: envCheck.error };
  }
  const createdAtMs = typeof raw.createdAt === "string" ? Date.parse(raw.createdAt) : Date.now();
  if (!Number.isFinite(createdAtMs)) {
    return { ok: false, error: "invalid_op_timestamp" };
  }
  return {
    ok: true,
    value: {
      opId,
      opType,
      envelope: envCheck.value,
      createdAt: new Date(createdAtMs).toISOString()
    }
  };
}
