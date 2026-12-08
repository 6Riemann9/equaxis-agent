import type { StagedStructuredApprovalEntry, StructuredApprovalEventPayload } from "./types.js";

const STRUCTURED_EVENT_TTL_MS = 60_000;
const MAX_STAGED_STRUCTURED_EVENTS = 32;

export function pruneStagedStructuredEvents(
  staged: StagedStructuredApprovalEntry[],
  now: number = Date.now()
): void {
  if (staged.length === 0) return;
  let writeIdx = 0;
  for (let i = 0; i < staged.length; i += 1) {
    const entry = staged[i];
    if (now - entry.receivedAt <= STRUCTURED_EVENT_TTL_MS) {
      staged[writeIdx] = entry;
      writeIdx += 1;
    }
  }
  staged.length = writeIdx;
  while (staged.length > MAX_STAGED_STRUCTURED_EVENTS) {
    staged.shift();
  }
}

export function stageStructuredApprovalEvent(
  staged: StagedStructuredApprovalEntry[],
  payload: StructuredApprovalEventPayload,
  now: number = Date.now()
): void {
  pruneStagedStructuredEvents(staged, now);
  const existingIdx = staged.findIndex(
    (entry) => entry.event.approvalId === payload.approvalId
  );
  if (existingIdx !== -1) {
    staged.splice(existingIdx, 1);
  }
  staged.push({ event: payload, receivedAt: now });
  pruneStagedStructuredEvents(staged, now);
}

export function removeStagedStructuredEvent(
  staged: StagedStructuredApprovalEntry[],
  approvalId: string,
  toolCallId?: string
): number {
  if (staged.length === 0) return 0;
  let removed = 0;
  for (let i = staged.length - 1; i >= 0; i -= 1) {
    const evt = staged[i].event;
    if (
      (approvalId && (evt.approvalId === approvalId || evt.toolCallId === approvalId)) ||
      (toolCallId && (evt.approvalId === toolCallId || evt.toolCallId === toolCallId))
    ) {
      staged.splice(i, 1);
      removed += 1;
    }
  }
  return removed;
}

export function hasApprovalSelectOptions(options: unknown): boolean {
  if (!Array.isArray(options) || options.length === 0) return false;
  return options.some((opt) => {
    const text = String(opt ?? "").trim();
    if (!text) return false;
    return (
      /^(?:approve|allow|deny|reject|block|once|retry|cancel|允许|拒绝|取消)\b/i.test(text) ||
      /(?:approve\s+for\s+this\s+session|allow\s+for\s+(?:this\s+)?session|deny\s+and\s+rephrase|this\s+call|允许本会话)/i.test(
        text
      )
    );
  });
}

function isExplicitNonApprovalRaw(raw: Record<string, any>): boolean {
  if (raw?.isApproval === false) return true;
  const interactionKind =
    typeof raw?.interactionKind === "string" ? raw.interactionKind.trim().toLowerCase() : "";
  const toolName = typeof raw?.toolName === "string" ? raw.toolName.trim().toLowerCase() : "";
  const rawKind = typeof raw?.kind === "string" ? raw.kind.trim().toLowerCase() : "";
  return (
    interactionKind === "ask_user" ||
    toolName === "ask_user" ||
    rawKind === "ask_user" ||
    rawKind === "question"
  );
}

function hasExplicitApprovalMarkers(
  raw: Record<string, any>,
  rawTitle: string,
  rawMessage: string
): boolean {
  if (isExplicitNonApprovalRaw(raw)) return false;
  if (raw?.isApproval === true) return true;
  const rawKind = typeof raw?.kind === "string" ? raw.kind.trim() : "";
  if (rawKind === "approval.request" || rawKind === "sandbox.escalation") return true;
  if (typeof raw?.approvalId === "string" && raw.approvalId.trim().length > 0) return true;
  const combined = `${rawTitle}\n${rawMessage}`;
  return (
    /\[approval:[^\]]+\]/i.test(combined) ||
    /\[sandbox-escalation\]/i.test(combined) ||
    /\b(?:low|medium|high)-risk\s+[a-z0-9_:-]+\s+action\b/i.test(combined) ||
    /\bblocked\s+[a-z0-9_:-]+\s+action\b/i.test(combined) ||
    /\bsandbox escalation\b/i.test(combined)
  );
}

export function consumeStructuredApprovalEvent(
  staged: StagedStructuredApprovalEntry[],
  raw: Record<string, any>,
  rawTitle: string,
  rawMessage: string,
  reqId: string,
  options?: {
    method?: string;
    hasRunningAskUser?: boolean;
    isExplicitApproval?: boolean;
  }
): StructuredApprovalEventPayload | null {
  pruneStagedStructuredEvents(staged);
  if (staged.length === 0) {
    return null;
  }
  if (isExplicitNonApprovalRaw(raw)) {
    return null;
  }

  const method = options?.method ?? (typeof raw?.method === "string" ? raw.method : "");
  const isExplicitApproval =
    options?.isExplicitApproval ?? hasExplicitApprovalMarkers(raw, rawTitle, rawMessage);
  if (!isExplicitApproval) {
    if (options?.hasRunningAskUser) {
      return null;
    }
    if (method === "select" && !hasApprovalSelectOptions(raw?.options)) {
      return null;
    }
    if (method === "input" || method === "editor") {
      return null;
    }
  }

  const explicitApprovalId =
    typeof raw.approvalId === "string" && raw.approvalId.trim() ? raw.approvalId.trim() : "";
  const tagMatch =
    /\[approval:([^\]]+)\]/.exec(rawTitle) ?? /\[approval:([^\]]+)\]/.exec(rawMessage);
  const taggedId = tagMatch?.[1]?.trim() || "";

  let matchIndex = -1;
  if (explicitApprovalId) {
    matchIndex = staged.findIndex(
      (entry) =>
        entry.event.approvalId === explicitApprovalId ||
        entry.event.toolCallId === explicitApprovalId
    );
  }

  if (matchIndex === -1 && reqId) {
    matchIndex = staged.findIndex(
      (entry) => entry.event.approvalId === reqId || entry.event.toolCallId === reqId
    );
  }

  if (matchIndex === -1) {
    matchIndex = staged.findIndex((entry) => {
      const id = entry.event.approvalId;
      const tcId = entry.event.toolCallId;
      return (
        rawTitle.includes(`[approval:${id}]`) ||
        rawMessage.includes(`[approval:${id}]`) ||
        (tcId
          ? rawTitle.includes(`[approval:${tcId}]`) || rawMessage.includes(`[approval:${tcId}]`)
          : false)
      );
    });
  }

  if (matchIndex !== -1) {
    return staged.splice(matchIndex, 1)[0]?.event ?? null;
  }
  if (explicitApprovalId || taggedId) {
    return null;
  }
  return staged.shift()?.event ?? null;
}
