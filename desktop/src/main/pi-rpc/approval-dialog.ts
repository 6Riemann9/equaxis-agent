import crypto from "node:crypto";
import type {
  AgentStreamEvent,
  ApprovalDecision,
  ApprovalItem,
  ApprovalOutcome,
  PermissionMode,
  SessionApprovalRuleItem
} from "../../shared/protocol.js";
import { resolveApprovalProtocol } from "./approval-protocol-loader.js";
import {
  deriveFallbackSessionSignature,
  findMatchingSessionApprovalRuleInList,
  recordSessionApprovalRuleInList
} from "./session-approval-rules.js";
import {
  consumeStructuredApprovalEvent,
  removeStagedStructuredEvent
} from "./structured-approval-staging.js";
import type {
  ExtensionUiResponsePayload,
  PendingApprovalDialogEntry,
  StagedStructuredApprovalEntry,
  StructuredApprovalEventPayload,
  StructuredApprovalResolvedPayload
} from "./types.js";

const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;

export function pickSelectOptionForDecision(
  options: string[] | undefined,
  decision: ApprovalDecision
): { value: string } | { cancelled: true } {
  const list = Array.isArray(options) ? options.map(String).filter(Boolean) : [];
  if (list.length === 0) {
    if (decision === "approve_session") return { value: "Approve for this session" };
    return decision === "approve" ? { value: "Approve this call" } : { cancelled: true };
  }
  if (decision === "approve_session") {
    const sessionOpt =
      list.find((o) => /(session|always|本会话|记住)/i.test(o.trim())) ??
      list.find((o) => /^(approve|allow|yes|retry|once)/i.test(o.trim())) ??
      list[0];
    return { value: sessionOpt };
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

export function isApprovalDialogRequest(
  raw: Record<string, any>,
  approvalEvent?: StructuredApprovalEventPayload | null
): boolean {
  if (raw?.isApproval === false) return false;
  const interactionKind =
    typeof raw?.interactionKind === "string" ? raw.interactionKind.trim().toLowerCase() : "";
  const toolName = typeof raw?.toolName === "string" ? raw.toolName.trim().toLowerCase() : "";
  const rawKind = typeof raw?.kind === "string" ? raw.kind.trim() : "";
  const rawKindLower = rawKind.toLowerCase();
  if (
    interactionKind === "ask_user" ||
    toolName === "ask_user" ||
    rawKindLower === "ask_user" ||
    rawKindLower === "question"
  ) {
    return false;
  }
  if (approvalEvent) return true;
  if (raw?.isApproval === true) return true;
  if (rawKind === "approval.request" || rawKind === "sandbox.escalation") return true;
  if (typeof raw?.approvalId === "string" && raw.approvalId.trim().length > 0) return true;
  const combined = `${String(raw?.title ?? "")}\n${String(raw?.message ?? "")}`;
  return (
    /\[approval:[^\]]+\]/i.test(combined) ||
    /\[sandbox-escalation\]/i.test(combined) ||
    /\b(?:low|medium|high)-risk\s+[a-z0-9_:-]+\s+action\b/i.test(combined) ||
    /\bblocked\s+[a-z0-9_:-]+\s+action\b/i.test(combined) ||
    /\bsandbox escalation\b/i.test(combined)
  );
}

export interface ApprovalDialogHost {
  sessionId: string;
  explicitRepoRoot?: string;
  permissionMode: PermissionMode;
  isSandboxed: () => boolean;
  hasRunningAskUser?: () => boolean;
  pendingApprovalDialogs: Map<string, PendingApprovalDialogEntry>;
  stagedStructuredEvents: StagedStructuredApprovalEntry[];
  sessionApprovalRules: SessionApprovalRuleItem[];
  sendExtensionUiResponse: (id: string, payload: ExtensionUiResponsePayload) => void;
  emit: (event: AgentStreamEvent) => void;
}

function sendImmediateApprovalResponse(
  host: ApprovalDialogHost,
  reqId: string,
  method: string,
  options: string[] | undefined
): void {
  if (method === "confirm") {
    host.sendExtensionUiResponse(reqId, { confirmed: true });
  } else if (method === "select") {
    host.sendExtensionUiResponse(reqId, pickSelectOptionForDecision(options, "approve"));
  } else {
    host.sendExtensionUiResponse(reqId, { value: "" });
  }
}

export function resolvePendingApprovalDialog(
  host: ApprovalDialogHost,
  approvalId: string,
  decision: ApprovalDecision,
  responseValue?: string
): boolean {
  let dialog = host.pendingApprovalDialogs.get(approvalId);
  let dialogKey = approvalId;
  if (!dialog) {
    for (const [k, candidate] of host.pendingApprovalDialogs.entries()) {
      if (candidate.id === approvalId) {
        dialog = candidate;
        dialogKey = k;
        break;
      }
    }
  }
  if (!dialog) return false;

  if (dialog.timer) clearTimeout(dialog.timer);
  host.pendingApprovalDialogs.delete(dialogKey);
  if (
    decision === "approve_session" &&
    dialog.isApproval &&
    !dialog.isEscalation &&
    dialog.risk !== "blocked"
  ) {
    const sig = dialog.signature || deriveFallbackSessionSignature(dialog.toolName, dialog.summary);
    recordSessionApprovalRuleInList(host.sessionApprovalRules, dialog.toolName, sig, host.sessionId);
  }

  const trimmedSteerNote =
    decision === "deny" && typeof responseValue === "string" ? responseValue.trim().slice(0, 400) : "";

  const responsePayload: ExtensionUiResponsePayload = !dialog.isApproval
    ? dialog.method === "confirm"
      ? { confirmed: decision === "approve" || decision === "approve_session" }
      : dialog.method === "select"
        ? decision === "deny"
          ? { cancelled: true }
          : typeof responseValue === "string" && responseValue.trim()
            ? { value: responseValue.trim() }
            : dialog.options?.[0]
              ? { value: dialog.options[0] }
              : { cancelled: true }
        : decision === "deny"
          ? { cancelled: true }
          : { value: responseValue ?? "" }
    : dialog.method === "confirm"
      ? { confirmed: decision === "approve" || decision === "approve_session" }
      : dialog.method === "select"
        ? trimmedSteerNote
          ? { value: `Deny and rephrase: ${trimmedSteerNote}` }
          : pickSelectOptionForDecision(dialog.options, decision)
        : decision === "deny"
          ? { cancelled: true }
          : { value: responseValue ?? "" };

  host.sendExtensionUiResponse(dialog.id, responsePayload);
  const outcome: ApprovalOutcome = decision === "deny" ? "denied" : "approved";
  host.emit({
    sessionId: host.sessionId,
    type: "approval_resolved",
    id: dialog.approvalId,
    decision,
    outcome,
    reason:
      decision === "deny"
        ? trimmedSteerNote
          ? `Denied with guidance: ${trimmedSteerNote}`
          : "Denied by user"
        : decision === "approve_session"
          ? "Approved for this session"
          : "Approved by user"
  });
  return true;
}

export function getPendingApprovalsList(
  pendingApprovalDialogs: ReadonlyMap<string, PendingApprovalDialogEntry>,
  sessionId?: string
): ApprovalItem[] {
  const items: ApprovalItem[] = [];
  for (const dialog of pendingApprovalDialogs.values()) {
    items.push({
      id: dialog.approvalId,
      ...(dialog.toolCallId ? { toolCallId: dialog.toolCallId } : {}),
      toolName: dialog.toolName,
      summary: dialog.summary,
      risk: dialog.risk || "high",
      createdAt: dialog.createdAt,
      status: "pending",
      ...(sessionId ? { sessionId } : {}),
      interactionKind: dialog.isApproval ? "approval" : "ask_user",
      dialogMethod: dialog.method,
      ...(dialog.options ? { options: dialog.options } : {}),
      ...(dialog.placeholder ? { placeholder: dialog.placeholder } : {}),
      ...(dialog.reason ? { reason: dialog.reason } : {}),
      ...(dialog.ruleId ? { ruleId: dialog.ruleId } : {}),
      ...(dialog.allowHint ? { allowHint: dialog.allowHint } : {}),
      ...(dialog.signature ? { signature: dialog.signature } : {}),
      ...(dialog.timeoutMs !== undefined ? { timeoutMs: dialog.timeoutMs } : {}),
      isEscalation: dialog.isEscalation,
      ...(dialog.rememberForSession !== undefined
        ? { rememberForSession: dialog.rememberForSession }
        : {})
    });
  }
  return items;
}

export function handleStructuredApprovalResolved(
  host: ApprovalDialogHost,
  payload: StructuredApprovalResolvedPayload
): void {
  removeStagedStructuredEvent(
    host.stagedStructuredEvents,
    payload.approvalId,
    payload.toolCallId
  );
  const dialogKey = payload.approvalId;
  const dialog = host.pendingApprovalDialogs.get(dialogKey);
  if (!dialog) return;

  if (dialog.timer) clearTimeout(dialog.timer);
  host.pendingApprovalDialogs.delete(dialogKey);

  if (payload.outcome === "approved" && payload.rememberForSession && dialog.signature) {
    recordSessionApprovalRuleInList(
      host.sessionApprovalRules,
      dialog.toolName,
      dialog.signature,
      host.sessionId
    );
  }

  const decision: ApprovalDecision =
    payload.outcome === "approved"
      ? payload.rememberForSession
        ? "approve_session"
        : "approve"
      : "deny";

  host.emit({
    sessionId: host.sessionId,
    type: "approval_resolved",
    id: dialog.approvalId,
    decision,
    outcome: payload.outcome,
    reason: payload.reason
  });

  if (payload.outcome === "timeout") {
    host.emit({
      sessionId: host.sessionId,
      type: "system_notice",
      level: "warn",
      message: `审批已超时 (${dialog.toolName}): ${payload.reason || dialog.summary}`
    });
  }
}

export function clearPendingApprovalDialogs(host: ApprovalDialogHost, reason?: string): void {
  for (const [key, dialog] of host.pendingApprovalDialogs.entries()) {
    if (dialog.timer) clearTimeout(dialog.timer);
    host.pendingApprovalDialogs.delete(key);
    host.sendExtensionUiResponse(dialog.id, { cancelled: true });
    host.emit({
      sessionId: host.sessionId,
      type: "approval_resolved",
      id: dialog.approvalId,
      decision: "deny",
      outcome: "cancelled",
      reason: reason || "Approval cancelled"
    });
  }
  if (reason && host.pendingApprovalDialogs.size > 0) {
    host.pendingApprovalDialogs.clear();
  }
}

function scheduleDialogTimeout(
  host: ApprovalDialogHost,
  approvalId: string,
  reqId: string,
  timeoutMs: number,
  noticeMessage?: string
): ReturnType<typeof setTimeout> | undefined {
  if (timeoutMs <= 0) return undefined;
  const timer = setTimeout(() => {
    const current = host.pendingApprovalDialogs.get(approvalId);
    if (!current || current.id !== reqId) return;
    host.pendingApprovalDialogs.delete(approvalId);
    host.sendExtensionUiResponse(reqId, { cancelled: true });
    host.emit({
      sessionId: host.sessionId,
      type: "approval_resolved",
      id: approvalId,
      decision: "deny",
      outcome: "timeout",
      reason: "审批已超时"
    });
    if (noticeMessage) {
      host.emit({
        sessionId: host.sessionId,
        type: "system_notice",
        level: "warn",
        message: noticeMessage
      });
    }
  }, timeoutMs);
  timer.unref?.();
  return timer;
}

export function handleExtensionUiDialogRequest(
  host: ApprovalDialogHost,
  raw: Record<string, any>,
  reqId: string,
  method: "select" | "confirm" | "input" | "editor"
): void {
  const mode = host.permissionMode;
  const rawTitle = String(raw.title ?? "");
  const rawMessage = String(raw.message ?? "");
  const protocol = resolveApprovalProtocol(host.explicitRepoRoot);
  const explicitApproval = isApprovalDialogRequest(raw, null);
  const hasRunningAskUser = host.hasRunningAskUser?.() ?? false;
  const stagedEvent =
    method === "confirm" || method === "select"
      ? consumeStructuredApprovalEvent(host.stagedStructuredEvents, raw, rawTitle, rawMessage, reqId, {
          method,
          hasRunningAskUser,
          isExplicitApproval: explicitApproval
        })
      : null;
  const isApproval = isApprovalDialogRequest(raw, stagedEvent);

  if (!isApproval) {
    // A12: 非审批类的 ask-user 提问（select / confirm / input / editor）在 plan / dontAsk 下不误杀为 cancelled:true，
    // 而是挂起为待用户交互条目，避免自动化提问流程被强制中止。
    const approvalId = reqId || `ask-${crypto.randomUUID().slice(0, 12)}`;
    const rawTimeout =
      typeof raw.timeout === "number" && Number.isFinite(raw.timeout) && raw.timeout > 0
        ? Math.trunc(raw.timeout)
        : 0;
    const summary = rawMessage.trim() || rawTitle.trim() || `${method} requested`;
    const createdAt = new Date().toISOString();
    const options = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
    const placeholder =
      typeof raw.placeholder === "string" && raw.placeholder.trim()
        ? raw.placeholder.trim()
        : undefined;
    const existing = host.pendingApprovalDialogs.get(approvalId);
    if (existing?.timer) clearTimeout(existing.timer);
    const timer = scheduleDialogTimeout(host, approvalId, reqId, rawTimeout);

    host.pendingApprovalDialogs.set(approvalId, {
      id: reqId,
      approvalId,
      method,
      options,
      ...(placeholder ? { placeholder } : {}),
      toolName: "ask_user",
      summary,
      risk: "low",
      createdAt,
      isEscalation: false,
      isApproval: false,
      reason: rawTitle.trim() || summary,
      timeoutMs: rawTimeout,
      timer
    });
    host.emit({
      sessionId: host.sessionId,
      type: "approval_requested",
      approval: {
        id: approvalId,
        toolName: "ask_user",
        summary,
        risk: "low",
        createdAt,
        status: "pending",
        sessionId: host.sessionId,
        interactionKind: "ask_user",
        dialogMethod: method,
        ...(options ? { options } : {}),
        ...(placeholder ? { placeholder } : {}),
        ...(rawTitle.trim() ? { reason: rawTitle.trim() } : {}),
        timeoutMs: rawTimeout,
        isEscalation: false,
        rememberForSession: false
      }
    });
    return;
  }

  const approvalEvent =
    stagedEvent ?? protocol.parseLegacyApprovalMeta(rawTitle, rawMessage, reqId);
  const isEscalation =
    approvalEvent.kind === "sandbox.escalation" || approvalEvent.isEscalation === true;
  const risk = approvalEvent.risk || "high";

  if (mode === "plan" || mode === "dontAsk") {
    host.sendExtensionUiResponse(reqId, { cancelled: true });
    host.emit({
      sessionId: host.sessionId,
      type: "system_notice",
      level: "warn",
      message: `Blocked interactive approval in ${mode} mode: ${approvalEvent.summary}`
    });
    return;
  }

  // A3: auto 模式下高风险 (risk === "high" / "blocked") 与提权请求 (isEscalation) 绝不自动批准，
  // 仅允许 auto 放行非提权的低/中风险请求，或真正隔离沙箱内的 bypass 模式放行。
  const allowAutoApprove =
    mode === "zen" ||
    (mode === "bypass" && host.isSandboxed()) ||
    (mode === "auto" && !isEscalation && risk !== "high" && risk !== "blocked");

  const options = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
  if (allowAutoApprove) {
    sendImmediateApprovalResponse(host, reqId, method, options);
    return;
  }

  const signature =
    approvalEvent.sessionSignature ||
    deriveFallbackSessionSignature(approvalEvent.toolName, approvalEvent.summary);
  if (!isEscalation && risk !== "blocked" && signature) {
    const matchedRule = findMatchingSessionApprovalRuleInList(
      host.sessionApprovalRules,
      signature
    );
    if (matchedRule) {
      matchedRule.matchCount = (matchedRule.matchCount ?? 0) + 1;
      sendImmediateApprovalResponse(host, reqId, method, options);
      return;
    }
  }

  const rawTimeout =
    typeof raw.timeout === "number" && Number.isFinite(raw.timeout) && raw.timeout >= 0
      ? Math.trunc(raw.timeout)
      : undefined;
  const structuredTimeout =
    typeof approvalEvent.timeoutMs === "number" &&
    Number.isFinite(approvalEvent.timeoutMs) &&
    approvalEvent.timeoutMs >= 0
      ? Math.trunc(approvalEvent.timeoutMs)
      : undefined;
  const effectiveTimeoutMs = rawTimeout ?? structuredTimeout ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  const createdAt = approvalEvent.createdAt || new Date().toISOString();

  const existing = host.pendingApprovalDialogs.get(approvalEvent.approvalId);
  if (existing?.timer) clearTimeout(existing.timer);

  const timer = scheduleDialogTimeout(
    host,
    approvalEvent.approvalId,
    reqId,
    effectiveTimeoutMs,
    `审批已超时 (${approvalEvent.toolName}): ${approvalEvent.summary}`
  );

  host.pendingApprovalDialogs.set(approvalEvent.approvalId, {
    id: reqId,
    approvalId: approvalEvent.approvalId,
    toolCallId: approvalEvent.toolCallId,
    method,
    options,
    toolName: approvalEvent.toolName,
    summary: approvalEvent.summary,
    risk,
    createdAt,
    isEscalation,
    isApproval: true,
    reason: approvalEvent.reason,
    ruleId: approvalEvent.ruleId,
    allowHint: approvalEvent.allowHint,
    signature,
    timeoutMs: effectiveTimeoutMs,
    rememberForSession: approvalEvent.rememberForSession,
    timer
  });

  host.emit({
    sessionId: host.sessionId,
    type: "approval_requested",
    approval: {
      id: approvalEvent.approvalId,
      ...(approvalEvent.toolCallId ? { toolCallId: approvalEvent.toolCallId } : {}),
      toolName: approvalEvent.toolName,
      summary: approvalEvent.summary,
      risk,
      createdAt,
      status: "pending",
      sessionId: host.sessionId,
      reason: approvalEvent.reason,
      ...(approvalEvent.ruleId ? { ruleId: approvalEvent.ruleId } : {}),
      ...(approvalEvent.allowHint ? { allowHint: approvalEvent.allowHint } : {}),
      ...(signature ? { signature } : {}),
      timeoutMs: effectiveTimeoutMs,
      isEscalation,
      rememberForSession: approvalEvent.rememberForSession
    }
  });
  host.emit({
    sessionId: host.sessionId,
    type: "system_notice",
    level: "warn",
    message: isEscalation
      ? `Sandbox escalation requested: ${approvalEvent.summary} — please approve or deny.`
      : `Approval requested (${approvalEvent.toolName}): ${approvalEvent.summary}`
  });
}
