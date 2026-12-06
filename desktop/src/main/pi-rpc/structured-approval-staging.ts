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

export function consumeStructuredApprovalEvent(
  staged: StagedStructuredApprovalEntry[],
  raw: Record<string, any>,
  rawTitle: string,
  rawMessage: string,
  reqId: string
): StructuredApprovalEventPayload | null {
  pruneStagedStructuredEvents(staged);
  if (staged.length === 0) {
    return null;
  }

  const explicitApprovalId =
    typeof raw.approvalId === "string" && raw.approvalId.trim() ? raw.approvalId.trim() : "";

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

  const chosen = matchIndex !== -1 ? staged.splice(matchIndex, 1)[0] : staged.shift();
  return chosen?.event ?? null;
}
