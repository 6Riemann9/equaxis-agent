import crypto from "node:crypto";
import type { ApprovalOutcome } from "../../shared/protocol.js";
import type { ApprovalEventsProtocolModule } from "./types.js";

export const APPROVAL_PROTOCOL_STATUS_KEY = "equaxis.event";
export const APPROVAL_PROTOCOL_STATUS_PREFIX = "equaxis.event:v1:";

const FALLBACK_VALID_RISKS = new Set(["low", "medium", "high", "blocked"]);
const FALLBACK_VALID_KINDS = new Set(["approval.request", "sandbox.escalation"]);
const FALLBACK_VALID_OUTCOMES = new Set<ApprovalOutcome>([
  "approved",
  "denied",
  "timeout",
  "cancelled"
]);

const FALLBACK_SECRET_RULES: ReadonlyArray<{
  pattern: RegExp;
  replace: (match: string, ...captures: string[]) => string | null;
}> = [
  {
    pattern:
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
    replace: () => "[REDACTED]"
  },
  {
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)@/gi,
    replace: (_match, prefix, secret) =>
      String(secret).includes("[REDACTED") ? null : `${prefix}[REDACTED]@`
  },
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => "[REDACTED]"
  },
  {
    pattern:
      /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|eqc1_[A-Za-z0-9_-]{8,})\b/g,
    replace: () => "[REDACTED]"
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => "[REDACTED]"
  },
  {
    pattern: /\b(Bearer\s+)([A-Za-z0-9._~+/-]{8,}=*)\b/gi,
    replace: (_match, prefix, token) =>
      String(token).includes("[REDACTED") ? null : `${prefix}[REDACTED]`
  },
  {
    pattern:
      /\b([A-Za-z0-9_]*(?:api[-_]?key|secret|token|password|passwd|private[-_]?key))(['"]?\s*[:=]\s*)(['"]?)([^\s'",;}]{4,})\3/gi,
    replace: (_match, keyName, sep, quote, val) =>
      String(val).includes("[REDACTED") ? null : `${keyName}${sep}${quote}[REDACTED]${quote}`
  }
];

/**
 * 脱敏日志文本中的常见凭据、私钥与令牌片段并按最大长度截断。
 */
export function fallbackRedactText(raw: unknown, maxLen: number, singleLine = false): string {
  if (raw === undefined || raw === null) return "";
  let text = String(raw);
  if (text.length > 8192) text = text.slice(0, 8192);
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  for (const rule of FALLBACK_SECRET_RULES) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    text = text.replace(re, (match, ...args) => {
      const captures =
        typeof args[args.length - 1] === "string" ? args.slice(0, -2) : args.slice(0, -3);
      const replaced = rule.replace(match, ...captures);
      return replaced === null || replaced === undefined ? match : replaced;
    });
  }
  text = singleLine ? text.replace(/[\r\n\t]+/g, " ") : text.replace(/\r\n?/g, "\n");
  const trimmed = text.trim();
  if (!trimmed || trimmed.length <= maxLen) return trimmed;
  if (maxLen <= 1) return trimmed.slice(0, maxLen);
  let cut = trimmed.slice(0, maxLen - 1);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/**
 * 格式化 Agent 子进程异常退出时的诊断摘要（包含脱敏后的尾部 stderr）。
 */
export function formatUnexpectedExitErrorMessage(
  code: number | null,
  signal: NodeJS.Signals | null,
  rawStderr: string
): string {
  const exitParts: string[] = [];
  if (code !== null) exitParts.push(`exit code ${code}`);
  if (signal) exitParts.push(`signal ${signal}`);
  const exitSummary = exitParts.length > 0 ? exitParts.join(", ") : "unknown status";

  const lines = String(rawStderr ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  const tailLines = lines.slice(-15);
  const tailJoined = tailLines.join("\n");
  const redactedTail = tailJoined ? fallbackRedactText(tailJoined.slice(-8192), 4096, false) : "";

  if (!redactedTail) {
    return `Agent process exited unexpectedly (${exitSummary}).`;
  }
  return `Agent process exited unexpectedly (${exitSummary}).\nStderr (last ${tailLines.length} line${tailLines.length === 1 ? "" : "s"}):\n${redactedTail}`;
}

// 打包态脱离根仓时的离线安全兜底实现（语义与 packages/protocol/approval-events.mjs 保持一致）
export const FALLBACK_APPROVAL_PROTOCOL: ApprovalEventsProtocolModule = {
  APPROVAL_PROTOCOL_VERSION: 1,
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY: APPROVAL_PROTOCOL_STATUS_KEY,
  STRUCTURED_APPROVAL_STATUS_PREFIX: APPROVAL_PROTOCOL_STATUS_PREFIX,
  STRUCTURED_APPROVAL_KINDS: ["approval.request", "sandbox.escalation"],
  parseStructuredApprovalStatus(statusKey: unknown, statusText: unknown) {
    if (statusKey !== APPROVAL_PROTOCOL_STATUS_KEY || typeof statusText !== "string") return null;
    const trimmed = statusText.trim();
    if (!trimmed || trimmed.length > 16 * 1024 || !trimmed.startsWith(APPROVAL_PROTOCOL_STATUS_PREFIX)) {
      return null;
    }
    const jsonPart = trimmed.slice(APPROVAL_PROTOCOL_STATUS_PREFIX.length).trim();
    if (!jsonPart) return null;
    let raw: Record<string, unknown>;
    try {
      const parsed = JSON.parse(jsonPart);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      raw = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
    if (raw.version !== undefined && raw.version !== 1) return null;
    const kind = typeof raw.kind === "string" ? raw.kind.trim() : "";
    const approvalId =
      typeof raw.approvalId === "string" ? fallbackRedactText(raw.approvalId, 128, true) : "";
    if (!approvalId) return null;

    if (kind === "approval.resolved") {
      const outcomeRaw =
        typeof raw.outcome === "string" ? raw.outcome.trim().toLowerCase() : "cancelled";
      if (!FALLBACK_VALID_OUTCOMES.has(outcomeRaw as ApprovalOutcome)) return null;
      const outcome = outcomeRaw as ApprovalOutcome;
      if (raw.rememberForSession !== undefined && typeof raw.rememberForSession !== "boolean") {
        return null;
      }
      const toolCallId =
        typeof raw.toolCallId === "string"
          ? fallbackRedactText(raw.toolCallId, 128, true) || undefined
          : undefined;
      const toolName =
        typeof raw.toolName === "string"
          ? fallbackRedactText(raw.toolName, 64, true) || undefined
          : undefined;
      const reason =
        (typeof raw.reason === "string" ? fallbackRedactText(raw.reason, 512) : "") ||
        (outcome === "timeout"
          ? "Approval timed out"
          : outcome === "approved"
            ? "Approved"
            : outcome === "denied"
              ? "Denied"
              : "Cancelled");
      const rawTs = raw.resolvedAt ?? raw.createdAt;
      const resolvedAt =
        typeof rawTs === "string" && Number.isFinite(Date.parse(rawTs))
          ? fallbackRedactText(rawTs, 64, true)
          : new Date().toISOString();
      return {
        version: 1,
        kind: "approval.resolved",
        approvalId,
        ...(toolCallId ? { toolCallId } : {}),
        ...(toolName ? { toolName } : {}),
        outcome,
        reason,
        ...(raw.rememberForSession === true ? { rememberForSession: true } : {}),
        resolvedAt
      };
    }

    if (!FALLBACK_VALID_KINDS.has(kind)) return null;
    if (raw.isEscalation !== undefined && typeof raw.isEscalation !== "boolean") return null;
    if (kind === "sandbox.escalation" && raw.isEscalation === false) return null;
    if (raw.rememberForSession !== undefined && typeof raw.rememberForSession !== "boolean") return null;
    let toolName =
      typeof raw.toolName === "string" ? fallbackRedactText(raw.toolName, 64, true) : "";
    if (!toolName) {
      if (kind === "sandbox.escalation") toolName = "sandbox_escalation";
      else return null;
    }
    const rawRisk = typeof raw.risk === "string" ? raw.risk.trim().toLowerCase() : "high";
    if (raw.risk !== undefined && raw.risk !== null && !FALLBACK_VALID_RISKS.has(rawRisk)) {
      return null;
    }
    const risk = (FALLBACK_VALID_RISKS.has(rawRisk) ? rawRisk : "high") as
      | "low"
      | "medium"
      | "high"
      | "blocked";
    const reason =
      (typeof raw.reason === "string" ? fallbackRedactText(raw.reason, 512) : "") ||
      (kind === "sandbox.escalation" ? "Blocked by sandbox policy" : "Approval required");
    const summary =
      (typeof raw.summary === "string" ? fallbackRedactText(raw.summary, 1024) : "") || reason;
    const createdAt =
      typeof raw.createdAt === "string" && Number.isFinite(Date.parse(raw.createdAt))
        ? fallbackRedactText(raw.createdAt, 64, true)
        : new Date().toISOString();
    const toolCallId =
      typeof raw.toolCallId === "string"
        ? fallbackRedactText(raw.toolCallId, 128, true) || undefined
        : undefined;
    const escalationKind =
      typeof raw.escalationKind === "string"
        ? fallbackRedactText(raw.escalationKind, 64, true) || undefined
        : undefined;
    const blockedTarget =
      typeof raw.blockedTarget === "string"
        ? fallbackRedactText(raw.blockedTarget, 512, true) || undefined
        : undefined;
    const currentTier =
      typeof raw.currentTier === "string"
        ? fallbackRedactText(raw.currentTier, 64, true) || undefined
        : undefined;
    const requestedTier =
      typeof raw.requestedTier === "string"
        ? fallbackRedactText(raw.requestedTier, 64, true) || undefined
        : undefined;
    const ruleId =
      typeof raw.ruleId === "string"
        ? fallbackRedactText(raw.ruleId, 128, true) || undefined
        : undefined;
    const sessionSignature =
      typeof raw.sessionSignature === "string"
        ? fallbackRedactText(raw.sessionSignature, 512, true) || undefined
        : undefined;
    const allowHint =
      typeof raw.allowHint === "string"
        ? fallbackRedactText(raw.allowHint, 512) || undefined
        : undefined;
    const timeoutMs =
      typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs >= 0
        ? Math.trunc(raw.timeoutMs)
        : undefined;

    return {
      version: 1,
      kind: kind as "approval.request" | "sandbox.escalation",
      approvalId,
      ...(toolCallId ? { toolCallId } : {}),
      toolName,
      risk,
      reason,
      summary,
      isEscalation: kind === "sandbox.escalation" ? true : raw.isEscalation === true,
      ...(escalationKind ? { escalationKind } : {}),
      ...(blockedTarget ? { blockedTarget } : {}),
      ...(currentTier ? { currentTier } : {}),
      ...(requestedTier ? { requestedTier } : {}),
      ...(ruleId ? { ruleId } : {}),
      ...(allowHint ? { allowHint } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(sessionSignature ? { sessionSignature } : {}),
      rememberForSession: raw.rememberForSession === true,
      createdAt
    };
  },
  parseLegacyApprovalMeta(titleRaw: unknown, messageRaw: unknown, fallbackId: unknown) {
    const title = typeof titleRaw === "string" ? titleRaw : String(titleRaw ?? "");
    const message = typeof messageRaw === "string" ? messageRaw : String(messageRaw ?? "");
    const combined = `${title}\n${message}`;
    const isEscalation = /\[sandbox-escalation\]|sandbox escalation/i.test(combined);
    const tagMatch =
      /\[approval:([^\]]+)\]/.exec(title) ?? /\[approval:([^\]]+)\]/.exec(message);
    const taggedId = tagMatch?.[1] ? fallbackRedactText(tagMatch[1], 128, true) : "";
    const fallbackClean = fallbackRedactText(fallbackId, 128, true);
    const approvalId = taggedId || fallbackClean || `apr-${crypto.randomUUID().slice(0, 12)}`;
    const cleanedTitle = title
      .replace(/\[approval:[^\]]+\]/g, "")
      .replace(/\[sandbox-escalation\]/gi, "")
      .trim();
    const cleanedMessage = message
      .replace(/\[approval:[^\]]+\]/g, "")
      .replace(/\[sandbox-escalation\]/gi, "")
      .trim();
    const riskLevelMatch = /\b(Low|Medium|High)-risk\s+([A-Za-z0-9_:-]+)\s+action/i.exec(cleanedTitle);
    const blockedMatch = !riskLevelMatch ? /\bBlocked\s+([A-Za-z0-9_:-]+)\s+action/i.exec(cleanedTitle) : null;
    const risk = (
      riskLevelMatch
        ? riskLevelMatch[1].toLowerCase()
        : blockedMatch
          ? "blocked"
          : "high"
    ) as "low" | "medium" | "high" | "blocked";
    const parsedTool = riskLevelMatch?.[2] ?? blockedMatch?.[1];
    const toolName = isEscalation
      ? "sandbox_escalation"
      : fallbackRedactText(parsedTool ?? (cleanedTitle ? cleanedTitle.slice(0, 48) : "tool"), 64, true) ||
        "tool";
    const summary =
      fallbackRedactText(cleanedMessage || cleanedTitle || "Requires explicit confirmation", 1024) ||
      "Requires explicit confirmation";
    const reason = fallbackRedactText(cleanedTitle || summary, 512) || summary;
    const escKindMatch = isEscalation ? /Sandbox Escalation\s*\(([^)]+)\)/i.exec(cleanedTitle) : null;
    const escalationKind = escKindMatch?.[1]
      ? fallbackRedactText(escKindMatch[1].toLowerCase(), 64, true)
      : undefined;

    return {
      version: 1,
      kind: isEscalation ? "sandbox.escalation" : "approval.request",
      approvalId,
      ...(taggedId ? { toolCallId: taggedId } : {}),
      toolName,
      risk,
      reason,
      summary,
      isEscalation,
      ...(escalationKind ? { escalationKind } : {}),
      rememberForSession: false,
      createdAt: new Date().toISOString()
    };
  }
};
