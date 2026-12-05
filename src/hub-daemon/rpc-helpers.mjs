export function summarizeToolArgs(args) {
  if (!args || typeof args !== "object") return "";
  if (typeof args.path === "string") return args.path;
  if (typeof args.command === "string") return args.command.slice(0, 120);
  if (typeof args.query === "string") return args.query.slice(0, 100);
  if (typeof args.url === "string") return args.url.slice(0, 120);
  try {
    return JSON.stringify(args).slice(0, 140);
  } catch {
    return "";
  }
}

export function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object" && block.type === "text" ? String(block.text ?? "") : ""
    )
    .filter(Boolean)
    .join("\n");
}

export function formatToolOutput(result) {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  if (Array.isArray(result.content)) {
    const txt = extractTextFromContent(result.content);
    if (txt) return txt;
    return typeof result.output === "string" ? result.output : "";
  }
  if (typeof result.output === "string") return result.output;
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

export function parseApprovalMetaFallback(titleRaw, messageRaw, fallbackId) {
  const combined = `${titleRaw}\n${messageRaw}`;
  const isEscalation = /\[sandbox-escalation\]|sandbox escalation/i.test(combined);
  const tagMatch =
    /\[approval:([^\]]+)\]/.exec(titleRaw) ?? /\[approval:([^\]]+)\]/.exec(messageRaw);
  const approvalId = tagMatch?.[1]?.trim() || fallbackId;
  const cleanedTitle = titleRaw
    .replace(/\[approval:[^\]]+\]/g, "")
    .replace(/\[sandbox-escalation\]/gi, "")
    .trim();
  const cleanedMessage = messageRaw
    .replace(/\[approval:[^\]]+\]/g, "")
    .replace(/\[sandbox-escalation\]/gi, "")
    .trim();
  const toolMatch = /High-risk\s+([A-Za-z0-9_:-]+)\s+action/i.exec(cleanedTitle);
  const toolName = isEscalation
    ? "sandbox_escalation"
    : toolMatch?.[1] ?? (cleanedTitle ? cleanedTitle.slice(0, 48) : "tool");
  const summary = cleanedMessage || cleanedTitle || "Requires explicit confirmation";
  return { approvalId, isEscalation, toolName, summary };
}

export function parseStructuredStatusApproval(statusText) {
  if (typeof statusText !== "string" || !statusText.trim()) return null;
  const trimmed = statusText.trim();
  const jsonPart = trimmed.startsWith("equaxis.event:")
    ? trimmed.slice("equaxis.event:".length).trim()
    : trimmed;
  if (!jsonPart.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(jsonPart);
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.kind !== "approval.request" && parsed.kind !== "sandbox.escalation") return null;
    return {
      approvalId:
        typeof parsed.approvalId === "string" && parsed.approvalId ? parsed.approvalId : undefined,
      isEscalation: parsed.kind === "sandbox.escalation" || parsed.isEscalation === true,
      toolName: typeof parsed.toolName === "string" && parsed.toolName ? parsed.toolName : undefined,
      summary: typeof parsed.summary === "string" && parsed.summary ? parsed.summary : undefined
    };
  } catch {
    return null;
  }
}

export function pickSelectOptionForDecision(options, decision) {
  const list = Array.isArray(options) ? options.map(String).filter(Boolean) : [];
  if (list.length === 0) {
    return decision === "approve" ? { value: "Approve this call" } : { cancelled: true };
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
