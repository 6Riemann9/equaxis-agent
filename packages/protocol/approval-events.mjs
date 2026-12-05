import crypto from "node:crypto";

/**
 * 结构化审批请求与沙箱提权事件协议单一事实源。
 * 零内部依赖（仅使用 node:* 内建模块），供 Pi 扩展、Harness 与 Desktop 主进程共用。
 */

export const APPROVAL_PROTOCOL_VERSION = 1;
export const EQUAXIS_PROTOCOL_EVENT_STATUS_KEY = "equaxis.event";
export const STRUCTURED_APPROVAL_STATUS_PREFIX = "equaxis.event:v1:";
export const STRUCTURED_APPROVAL_KINDS = Object.freeze([
  "approval.request",
  "sandbox.escalation"
]);
export const APPROVAL_RESOLVED_KIND = "approval.resolved";
export const APPROVAL_RESOLVED_OUTCOMES = Object.freeze([
  "approved",
  "denied",
  "timeout",
  "cancelled"
]);

const VALID_KINDS = new Set(STRUCTURED_APPROVAL_KINDS);
const VALID_RISKS = new Set(["low", "medium", "high", "blocked"]);
const VALID_OUTCOMES = new Set(APPROVAL_RESOLVED_OUTCOMES);

const MAX_ID_LEN = 128;
const MAX_TOOL_NAME_LEN = 64;
const MAX_LABEL_LEN = 64;
const MAX_REASON_LEN = 512;
const MAX_SUMMARY_LEN = 1024;
const MAX_TARGET_LEN = 512;
const MAX_REDACT_INPUT_LEN = 8192;
const MAX_STATUS_TEXT_LEN = 16 * 1024;

// 自包含高置信凭据与 key=value 密钥脱敏规则（严格保持 packages/protocol 零内部依赖边界）
const SECRET_RULES = Object.freeze([
  Object.freeze({
    pattern:
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
    replace: () => "[REDACTED]"
  }),
  Object.freeze({
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)@/gi,
    replace: (_match, prefix, secret) =>
      String(secret).includes("[REDACTED") ? null : `${prefix}[REDACTED]@`
  }),
  Object.freeze({
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => "[REDACTED]"
  }),
  Object.freeze({
    pattern:
      /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|eqc1_[A-Za-z0-9_-]{8,})\b/g,
    replace: () => "[REDACTED]"
  }),
  Object.freeze({
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => "[REDACTED]"
  }),
  Object.freeze({
    pattern: /\b(Bearer\s+)([A-Za-z0-9._~+/-]{8,}=*)\b/gi,
    replace: (_match, prefix, token) =>
      String(token).includes("[REDACTED") ? null : `${prefix}[REDACTED]`
  }),
  Object.freeze({
    pattern:
      /\b([A-Za-z0-9_]*(?:api[-_]?key|secret|token|password|passwd|private[-_]?key))(['"]?\s*[:=]\s*)(['"]?)([^\s'",;}]{4,})\3/gi,
    replace: (_match, keyName, sep, quote, val) =>
      String(val).includes("[REDACTED") ? null : `${keyName}${sep}${quote}[REDACTED]${quote}`
  })
]);

/**
 * @typedef {"approval.request" | "sandbox.escalation"} StructuredApprovalKind
 * @typedef {"low" | "medium" | "high" | "blocked"} StructuredApprovalRisk
 * @typedef {"approved" | "denied" | "timeout" | "cancelled"} ApprovalResolvedOutcome
 *
 * @typedef {Object} StructuredApprovalEvent
 * @property {number} version
 * @property {StructuredApprovalKind} kind
 * @property {string} approvalId
 * @property {string} [toolCallId]
 * @property {string} toolName
 * @property {StructuredApprovalRisk} risk
 * @property {string} reason
 * @property {string} summary
 * @property {boolean} isEscalation
 * @property {string} [escalationKind]
 * @property {string} [blockedTarget]
 * @property {string} [currentTier]
 * @property {string} [requestedTier]
 * @property {string} [ruleId]
 * @property {string} [allowHint]
 * @property {number} [timeoutMs]
 * @property {string} [sessionSignature]
 * @property {boolean} rememberForSession
 * @property {string} createdAt
 *
 * @typedef {Object} StructuredApprovalResolvedEvent
 * @property {number} version
 * @property {"approval.resolved"} kind
 * @property {string} approvalId
 * @property {string} [toolCallId]
 * @property {string} [toolName]
 * @property {ApprovalResolvedOutcome} outcome
 * @property {string} reason
 * @property {boolean} [rememberForSession]
 * @property {string} resolvedAt
 */

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function truncateBounded(text, maxLen) {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  let cut = text.slice(0, maxLen - 1);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return `${cut}…`;
}

/**
 * 对文本执行常见 API Key / Bearer / 私钥 / 连接串凭据正则脱敏与有界截断。
 * @param {unknown} rawText
 * @param {number} [maxLen]
 * @param {{ singleLine?: boolean }} [options]
 * @returns {string}
 */
export function redactApprovalText(rawText, maxLen = MAX_SUMMARY_LEN, options = {}) {
  if (rawText === undefined || rawText === null) return "";
  let text = String(rawText);
  if (text.length > MAX_REDACT_INPUT_LEN) {
    text = text.slice(0, MAX_REDACT_INPUT_LEN);
  }
  // 保留换行以完整识别多行 PEM 私钥，同时剔除 NUL 与其余危险控制符
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  for (const rule of SECRET_RULES) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    text = text.replace(re, (match, ...args) => {
      const captures = typeof args[args.length - 1] === "string" ? args.slice(0, -2) : args.slice(0, -3);
      const replaced = rule.replace(match, ...captures);
      return replaced === null || replaced === undefined ? match : replaced;
    });
  }
  if (options.singleLine) {
    text = text.replace(/[\r\n\t]+/g, " ");
  } else {
    text = text.replace(/\r\n?/g, "\n");
  }
  const trimmed = text.trim();
  if (!trimmed) return "";
  return truncateBounded(trimmed, maxLen);
}

function sanitizeOptionalSingleLine(value, maxLen = MAX_ID_LEN) {
  if (typeof value !== "string") return undefined;
  const cleaned = redactApprovalText(value, maxLen, { singleLine: true });
  return cleaned || undefined;
}

function normalizeRisk(value, fallback = "high") {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  return VALID_RISKS.has(normalized) ? /** @type {StructuredApprovalRisk} */ (normalized) : fallback;
}

function normalizeCreatedAt(value) {
  if (typeof value === "string") {
    const trimmed = redactApprovalText(value, MAX_LABEL_LEN, { singleLine: true });
    if (trimmed && Number.isFinite(Date.parse(trimmed))) {
      return trimmed;
    }
  }
  return new Date().toISOString();
}

/**
 * 内部共享事件构造器：统一脱敏、长度有界截断与不可变结构生成。
 * @param {StructuredApprovalKind} kind
 * @param {{ idPrefix: string; defaultToolName: string; defaultReason: string; forceEscalation: boolean }} defaults
 * @param {Record<string, unknown>} input
 * @returns {StructuredApprovalEvent}
 */
function buildStructuredApprovalEvent(kind, defaults, input) {
  const src = isPlainObject(input) ? input : {};
  const toolCallId = sanitizeOptionalSingleLine(src.toolCallId, MAX_ID_LEN);
  const approvalId =
    sanitizeOptionalSingleLine(
      src.approvalId ?? src.id ?? (kind === "sandbox.escalation" ? src.escalationId : undefined) ?? toolCallId,
      MAX_ID_LEN
    ) || `${defaults.idPrefix}-${crypto.randomUUID().slice(0, 12)}`;
  const toolName =
    sanitizeOptionalSingleLine(src.toolName, MAX_TOOL_NAME_LEN) || defaults.defaultToolName;
  const risk = normalizeRisk(src.risk, "high");
  const rawEscalationKind =
    kind === "sandbox.escalation"
      ? src.escalationKind ??
        (typeof src.kind === "string" && !VALID_KINDS.has(src.kind.trim()) ? src.kind : undefined)
      : src.escalationKind;
  const escalationKind = sanitizeOptionalSingleLine(rawEscalationKind, MAX_LABEL_LEN);
  const reason = redactApprovalText(src.reason, MAX_REASON_LEN) || defaults.defaultReason;
  const summary =
    redactApprovalText(src.summary, MAX_SUMMARY_LEN) ||
    truncateBounded(reason, MAX_SUMMARY_LEN);
  const blockedTarget = sanitizeOptionalSingleLine(src.blockedTarget, MAX_TARGET_LEN);
  const currentTier = sanitizeOptionalSingleLine(src.currentTier, MAX_LABEL_LEN);
  const requestedTier = sanitizeOptionalSingleLine(src.requestedTier, MAX_LABEL_LEN);
  const ruleId = sanitizeOptionalSingleLine(src.ruleId, MAX_ID_LEN);
  const allowHint =
    typeof src.allowHint === "string"
      ? redactApprovalText(src.allowHint, MAX_REASON_LEN) || undefined
      : undefined;
  const sessionSignature = sanitizeOptionalSingleLine(src.sessionSignature, MAX_TARGET_LEN);
  const timeoutMs =
    typeof src.timeoutMs === "number" && Number.isFinite(src.timeoutMs) && src.timeoutMs >= 0
      ? Math.trunc(src.timeoutMs)
      : undefined;

  return {
    version: APPROVAL_PROTOCOL_VERSION,
    kind,
    approvalId,
    ...(toolCallId ? { toolCallId } : {}),
    toolName,
    risk,
    reason,
    summary,
    isEscalation: defaults.forceEscalation ? true : src.isEscalation === true,
    ...(escalationKind ? { escalationKind } : {}),
    ...(blockedTarget ? { blockedTarget } : {}),
    ...(currentTier ? { currentTier } : {}),
    ...(requestedTier ? { requestedTier } : {}),
    ...(ruleId ? { ruleId } : {}),
    ...(allowHint ? { allowHint } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(sessionSignature ? { sessionSignature } : {}),
    rememberForSession: src.rememberForSession === true,
    createdAt: normalizeCreatedAt(src.createdAt)
  };
}

function defaultReasonForOutcome(outcome) {
  switch (outcome) {
    case "approved":
      return "Approved by user";
    case "denied":
      return "Denied by user";
    case "timeout":
      return "Approval timed out";
    case "cancelled":
    default:
      return "Approval cancelled";
  }
}

/**
 * 构造并规范化结构化审批结束事件（`approval.resolved`）。
 * @param {Record<string, unknown>} [input]
 * @returns {StructuredApprovalResolvedEvent}
 */
export function createApprovalResolvedEvent(input = {}) {
  const src = isPlainObject(input) ? input : {};
  const toolCallId = sanitizeOptionalSingleLine(src.toolCallId, MAX_ID_LEN);
  const approvalId =
    sanitizeOptionalSingleLine(src.approvalId ?? src.id ?? toolCallId, MAX_ID_LEN) ||
    `apr-${crypto.randomUUID().slice(0, 12)}`;
  const toolName = sanitizeOptionalSingleLine(src.toolName, MAX_TOOL_NAME_LEN);
  const rawOutcome = typeof src.outcome === "string" ? src.outcome.trim().toLowerCase() : "";
  const outcome = VALID_OUTCOMES.has(rawOutcome)
    ? /** @type {ApprovalResolvedOutcome} */ (rawOutcome)
    : "cancelled";
  const reason = redactApprovalText(src.reason, MAX_REASON_LEN) || defaultReasonForOutcome(outcome);
  const resolvedAt = normalizeCreatedAt(src.resolvedAt ?? src.createdAt);

  return {
    version: APPROVAL_PROTOCOL_VERSION,
    kind: APPROVAL_RESOLVED_KIND,
    approvalId,
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolName ? { toolName } : {}),
    outcome,
    reason,
    ...(src.rememberForSession === true ? { rememberForSession: true } : {}),
    resolvedAt
  };
}

/**
 * 构造并规范化标准工具审批请求事件（`approval.request`）。
 * @param {Record<string, unknown>} [input]
 * @returns {StructuredApprovalEvent}
 */
export function createApprovalRequestEvent(input = {}) {
  return buildStructuredApprovalEvent(
    "approval.request",
    {
      idPrefix: "apr",
      defaultToolName: "tool",
      defaultReason: "Approval required",
      forceEscalation: false
    },
    input
  );
}

/**
 * 构造并规范化沙箱提权审批事件（`sandbox.escalation`，强制 `isEscalation: true`）。
 * @param {Record<string, unknown>} [input]
 * @returns {StructuredApprovalEvent}
 */
export function createSandboxEscalationEvent(input = {}) {
  return buildStructuredApprovalEvent(
    "sandbox.escalation",
    {
      idPrefix: "esc",
      defaultToolName: "sandbox_escalation",
      defaultReason: "Blocked by sandbox policy",
      forceEscalation: true
    },
    input
  );
}

function readOptionalSingleLine(raw, key, maxLen, errors) {
  const val = raw[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") {
    errors.push(`${key} must be a string`);
    return undefined;
  }
  return sanitizeOptionalSingleLine(val, maxLen);
}

/**
 * 校验并规范化结构化审批/沙箱提权事件，执行凭据脱敏、类型校验与长度有界截断。
 * @param {unknown} raw
 * @param {{ throwOnError?: boolean }} [options]
 * @returns {{ ok: boolean; valid: boolean; errors: string[]; event: StructuredApprovalEvent | null }}
 */
export function validateStructuredApprovalEvent(raw, options = {}) {
  const errors = [];
  if (!isPlainObject(raw)) {
    const msg = "Structured approval event must be a plain object";
    if (options?.throwOnError) throw new Error(msg);
    return { ok: false, valid: false, errors: [msg], event: null };
  }

  if (raw.version !== undefined && raw.version !== APPROVAL_PROTOCOL_VERSION) {
    errors.push(`version must be ${APPROVAL_PROTOCOL_VERSION}`);
  }

  const kind = typeof raw.kind === "string" ? raw.kind.trim() : "";
  const isResolved = kind === APPROVAL_RESOLVED_KIND;
  if (!VALID_KINDS.has(kind) && !isResolved) {
    errors.push(`kind must be one of: ${[...STRUCTURED_APPROVAL_KINDS, APPROVAL_RESOLVED_KIND].join(", ")}`);
  }

  let approvalId;
  if (typeof raw.approvalId !== "string") {
    errors.push("approvalId must be a non-empty string");
  } else {
    approvalId = sanitizeOptionalSingleLine(raw.approvalId, MAX_ID_LEN);
    if (!approvalId) {
      errors.push("approvalId must be a non-empty string");
    }
  }

  const toolCallId = readOptionalSingleLine(raw, "toolCallId", MAX_ID_LEN, errors);

  if (isResolved) {
    const toolName = readOptionalSingleLine(raw, "toolName", MAX_TOOL_NAME_LEN, errors);
    let outcome = /** @type {ApprovalResolvedOutcome} */ ("cancelled");
    if (typeof raw.outcome !== "string" || !VALID_OUTCOMES.has(raw.outcome.trim().toLowerCase())) {
      errors.push(`outcome must be one of: ${APPROVAL_RESOLVED_OUTCOMES.join(", ")}`);
    } else {
      outcome = /** @type {ApprovalResolvedOutcome} */ (raw.outcome.trim().toLowerCase());
    }
    let reason = "";
    if (raw.reason !== undefined && raw.reason !== null) {
      if (typeof raw.reason !== "string") {
        errors.push("reason must be a string");
      } else {
        reason = redactApprovalText(raw.reason, MAX_REASON_LEN);
      }
    }
    if (!reason) {
      reason = defaultReasonForOutcome(outcome);
    }
    if (raw.rememberForSession !== undefined && typeof raw.rememberForSession !== "boolean") {
      errors.push("rememberForSession must be a boolean");
    }
    let resolvedAt;
    const rawTs = raw.resolvedAt ?? raw.createdAt;
    if (rawTs !== undefined && rawTs !== null) {
      if (typeof rawTs !== "string") {
        errors.push("resolvedAt must be an ISO timestamp string");
      } else {
        const cleaned = redactApprovalText(rawTs, MAX_LABEL_LEN, { singleLine: true });
        if (!cleaned || !Number.isFinite(Date.parse(cleaned))) {
          errors.push("resolvedAt must be a valid ISO timestamp string");
        } else {
          resolvedAt = cleaned;
        }
      }
    } else {
      resolvedAt = new Date().toISOString();
    }

    if (errors.length > 0) {
      if (options?.throwOnError) {
        throw new Error(`Invalid structured approval event: ${errors.join("; ")}`);
      }
      return { ok: false, valid: false, errors, event: null };
    }

    const normalizedResolved = /** @type {StructuredApprovalResolvedEvent} */ ({
      version: APPROVAL_PROTOCOL_VERSION,
      kind: APPROVAL_RESOLVED_KIND,
      approvalId: /** @type {string} */ (approvalId),
      ...(toolCallId ? { toolCallId } : {}),
      ...(toolName ? { toolName } : {}),
      outcome,
      reason,
      ...(raw.rememberForSession === true ? { rememberForSession: true } : {}),
      resolvedAt: /** @type {string} */ (resolvedAt)
    });
    return { ok: true, valid: true, errors: [], event: normalizedResolved };
  }

  let toolName = readOptionalSingleLine(raw, "toolName", MAX_TOOL_NAME_LEN, errors) ?? "";
  if (!toolName) {
    if (kind === "sandbox.escalation") {
      toolName = "sandbox_escalation";
    } else if (kind === "approval.request") {
      errors.push("toolName must be a non-empty string");
    }
  }

  let risk = /** @type {StructuredApprovalRisk} */ ("high");
  if (raw.risk !== undefined && raw.risk !== null) {
    if (typeof raw.risk !== "string" || !VALID_RISKS.has(raw.risk.trim().toLowerCase())) {
      errors.push("risk must be one of: low, medium, high, blocked");
    } else {
      risk = normalizeRisk(raw.risk, "high");
    }
  }

  let reason = "";
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== "string") {
      errors.push("reason must be a string");
    } else {
      reason = redactApprovalText(raw.reason, MAX_REASON_LEN);
    }
  }
  if (!reason) {
    reason = kind === "sandbox.escalation" ? "Blocked by sandbox policy" : "Approval required";
  }

  let summary = "";
  if (raw.summary !== undefined && raw.summary !== null) {
    if (typeof raw.summary !== "string") {
      errors.push("summary must be a string");
    } else {
      summary = redactApprovalText(raw.summary, MAX_SUMMARY_LEN);
    }
  }
  if (!summary) {
    summary = truncateBounded(reason, MAX_SUMMARY_LEN);
  }

  if (raw.isEscalation !== undefined && typeof raw.isEscalation !== "boolean") {
    errors.push("isEscalation must be a boolean");
  }
  if (kind === "sandbox.escalation" && raw.isEscalation === false) {
    errors.push("isEscalation must be true for sandbox.escalation");
  }
  const isEscalation = kind === "sandbox.escalation" ? true : raw.isEscalation === true;

  const escalationKind = readOptionalSingleLine(raw, "escalationKind", MAX_LABEL_LEN, errors);
  const blockedTarget = readOptionalSingleLine(raw, "blockedTarget", MAX_TARGET_LEN, errors);
  const currentTier = readOptionalSingleLine(raw, "currentTier", MAX_LABEL_LEN, errors);
  const requestedTier = readOptionalSingleLine(raw, "requestedTier", MAX_LABEL_LEN, errors);
  const ruleId = readOptionalSingleLine(raw, "ruleId", MAX_ID_LEN, errors);
  const sessionSignature = readOptionalSingleLine(raw, "sessionSignature", MAX_TARGET_LEN, errors);

  let allowHint;
  if (raw.allowHint !== undefined && raw.allowHint !== null) {
    if (typeof raw.allowHint !== "string") {
      errors.push("allowHint must be a string");
    } else {
      allowHint = redactApprovalText(raw.allowHint, MAX_REASON_LEN) || undefined;
    }
  }

  let timeoutMs;
  if (raw.timeoutMs !== undefined && raw.timeoutMs !== null) {
    if (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs < 0) {
      errors.push("timeoutMs must be a non-negative finite number");
    } else {
      timeoutMs = Math.trunc(raw.timeoutMs);
    }
  }

  if (raw.rememberForSession !== undefined && typeof raw.rememberForSession !== "boolean") {
    errors.push("rememberForSession must be a boolean");
  }
  const rememberForSession = raw.rememberForSession === true;

  let createdAt;
  if (raw.createdAt !== undefined && raw.createdAt !== null) {
    if (typeof raw.createdAt !== "string") {
      errors.push("createdAt must be an ISO timestamp string");
    } else {
      const cleaned = redactApprovalText(raw.createdAt, MAX_LABEL_LEN, { singleLine: true });
      if (!cleaned || !Number.isFinite(Date.parse(cleaned))) {
        errors.push("createdAt must be a valid ISO timestamp string");
      } else {
        createdAt = cleaned;
      }
    }
  } else {
    createdAt = new Date().toISOString();
  }

  if (errors.length > 0) {
    if (options?.throwOnError) {
      throw new Error(`Invalid structured approval event: ${errors.join("; ")}`);
    }
    return { ok: false, valid: false, errors, event: null };
  }

  const normalized = /** @type {StructuredApprovalEvent} */ ({
    version: APPROVAL_PROTOCOL_VERSION,
    kind: /** @type {StructuredApprovalKind} */ (kind),
    approvalId: /** @type {string} */ (approvalId),
    ...(toolCallId ? { toolCallId } : {}),
    toolName,
    risk,
    reason,
    summary,
    isEscalation,
    ...(escalationKind ? { escalationKind } : {}),
    ...(blockedTarget ? { blockedTarget } : {}),
    ...(currentTier ? { currentTier } : {}),
    ...(requestedTier ? { requestedTier } : {}),
    ...(ruleId ? { ruleId } : {}),
    ...(allowHint ? { allowHint } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(sessionSignature ? { sessionSignature } : {}),
    rememberForSession,
    createdAt: /** @type {string} */ (createdAt)
  });

  return { ok: true, valid: true, errors: [], event: normalized };
}

/**
 * 将结构化审批/沙箱提权事件编码为可通过 Pi `ctx.ui.setStatus(key, text)` 传输的带前缀 JSON 字符串。
 * @param {unknown} event
 * @returns {string}
 */
export function encodeStructuredApprovalStatus(event) {
  const checked = validateStructuredApprovalEvent(event);
  if (!checked.ok || !checked.event) {
    throw new Error(`Invalid structured approval event: ${checked.errors.join("; ")}`);
  }
  return `${STRUCTURED_APPROVAL_STATUS_PREFIX}${JSON.stringify(checked.event)}`;
}

/**
 * 解析并校验通过 Pi `extension_ui_request` (`method: "setStatus"`) 收到的结构化事件载荷。
 * 当 `statusKey !== EQUAXIS_PROTOCOL_EVENT_STATUS_KEY`、载荷为空或校验失败时返回 `null`。
 * @param {unknown} statusKey
 * @param {unknown} statusText
 * @returns {StructuredApprovalEvent | null}
 */
export function parseStructuredApprovalStatus(statusKey, statusText) {
  if (statusKey !== EQUAXIS_PROTOCOL_EVENT_STATUS_KEY) {
    return null;
  }
  if (typeof statusText !== "string") {
    return null;
  }
  const trimmed = statusText.trim();
  if (!trimmed || trimmed.length > MAX_STATUS_TEXT_LEN) {
    return null;
  }
  if (!trimmed.startsWith(STRUCTURED_APPROVAL_STATUS_PREFIX)) {
    return null;
  }
  const jsonPart = trimmed.slice(STRUCTURED_APPROVAL_STATUS_PREFIX.length).trim();
  if (!jsonPart) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(jsonPart);
  } catch {
    return null;
  }
  const checked = validateStructuredApprovalEvent(parsed);
  return checked.ok ? checked.event : null;
}

/**
 * 单版本兼容回退：当旧版扩展未发送 `equaxis.event` 结构化状态时，从标题与消息解析并规范化审批元数据。
 * @param {unknown} titleRaw
 * @param {unknown} messageRaw
 * @param {unknown} fallbackId
 * @returns {StructuredApprovalEvent}
 */
export function parseLegacyApprovalMeta(titleRaw = "", messageRaw = "", fallbackId = "") {
  const title = typeof titleRaw === "string" ? titleRaw : String(titleRaw ?? "");
  const message = typeof messageRaw === "string" ? messageRaw : String(messageRaw ?? "");
  const combined = `${title}\n${message}`;
  const isEscalation = /\[sandbox-escalation\]|sandbox escalation/i.test(combined);
  const tagMatch =
    /\[approval:([^\]]+)\]/.exec(title) ?? /\[approval:([^\]]+)\]/.exec(message);
  const taggedId = tagMatch?.[1] ? sanitizeOptionalSingleLine(tagMatch[1], MAX_ID_LEN) : undefined;
  const fallbackClean = sanitizeOptionalSingleLine(
    typeof fallbackId === "string" ? fallbackId : String(fallbackId ?? ""),
    MAX_ID_LEN
  );
  const approvalId = taggedId || fallbackClean || `apr-${crypto.randomUUID().slice(0, 12)}`;

  const cleanedTitle = title
    .replace(/\[approval:[^\]]+\]/g, "")
    .replace(/\[sandbox-escalation\]/gi, "")
    .trim();
  const cleanedMessage = message
    .replace(/\[approval:[^\]]+\]/g, "")
    .replace(/\[sandbox-escalation\]/gi, "")
    .trim();

  const riskToolMatch = /\b(Low|Medium|High)-risk\s+([A-Za-z0-9_:-]+)\s+action/i.exec(cleanedTitle);
  const blockedToolMatch = !riskToolMatch
    ? /\bBlocked\s+([A-Za-z0-9_:-]+)\s+action/i.exec(cleanedTitle)
    : null;
  const legacyRisk = riskToolMatch?.[1]
    ? normalizeRisk(riskToolMatch[1], "high")
    : blockedToolMatch
      ? "blocked"
      : "high";
  const matchedTool = riskToolMatch?.[2] ?? blockedToolMatch?.[1];
  const toolName = isEscalation
    ? "sandbox_escalation"
    : sanitizeOptionalSingleLine(
        matchedTool ?? (cleanedTitle ? cleanedTitle.slice(0, 48) : "tool"),
        MAX_TOOL_NAME_LEN
      ) || "tool";

  const summary =
    redactApprovalText(
      cleanedMessage || cleanedTitle || "Requires explicit confirmation",
      MAX_SUMMARY_LEN
    ) || "Requires explicit confirmation";
  const reason = redactApprovalText(cleanedTitle || summary, MAX_REASON_LEN) || summary;

  if (isEscalation) {
    const escKindMatch = /Sandbox Escalation\s*\(([^)]+)\)/i.exec(cleanedTitle);
    const escalationKind = escKindMatch?.[1]
      ? sanitizeOptionalSingleLine(escKindMatch[1].toLowerCase(), MAX_LABEL_LEN)
      : undefined;
    return createSandboxEscalationEvent({
      approvalId,
      ...(taggedId ? { toolCallId: taggedId } : {}),
      toolName,
      risk: "high",
      reason,
      summary,
      ...(escalationKind ? { escalationKind } : {})
    });
  }

  return createApprovalRequestEvent({
    approvalId,
    ...(taggedId ? { toolCallId: taggedId } : {}),
    toolName,
    risk: legacyRisk,
    reason,
    summary
  });
}
