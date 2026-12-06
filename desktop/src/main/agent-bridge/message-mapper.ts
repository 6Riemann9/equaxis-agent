import type {
  ChatMessage,
  PromptImageAttachment,
  ToolExecutionCard
} from "../../shared/protocol.js";
import {
  extractTextFromContent,
  extractThinkingFromContent,
  summarizeToolArgs
} from "../agent-backend.js";

const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_PROMPT_IMAGES = 8;
const MAX_SINGLE_IMAGE_BASE64_LEN = 28_000_000;
const MAX_TOTAL_IMAGE_BASE64_LEN = 28_500_000;
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function sanitizePromptImages(
  raw?: PromptImageAttachment[]
): Array<{ type: "image"; data: string; mimeType: string }> {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const sanitized: Array<{ type: "image"; data: string; mimeType: string }> = [];
  let totalLen = 0;
  for (const item of raw) {
    if (
      !item ||
      item.type !== "image" ||
      typeof item.data !== "string" ||
      typeof item.mimeType !== "string"
    ) {
      continue;
    }
    const mimeType = item.mimeType.trim().toLowerCase();
    if (!ALLOWED_IMAGE_MIMES.has(mimeType)) continue;
    const data = item.data.trim().replace(/\s+/g, "");
    if (!data || data.length > MAX_SINGLE_IMAGE_BASE64_LEN || !BASE64_BODY_RE.test(data)) {
      continue;
    }
    if (totalLen + data.length > MAX_TOTAL_IMAGE_BASE64_LEN) break;
    totalLen += data.length;
    sanitized.push({ type: "image", data, mimeType });
    if (sanitized.length >= MAX_PROMPT_IMAGES) break;
  }
  return sanitized;
}

/**
 * 将 Pi SessionManager 的原始会话记录映射为桌面端 ChatMessage[]。
 */
export function mapSessionMessagesToChat(rawMessages: Array<Record<string, any>>): ChatMessage[] {
  const result: ChatMessage[] = [];
  const toolIndexByCallId = new Map<string, ToolExecutionCard>();

  rawMessages.forEach((msg, idx) => {
    const role = String(msg?.role ?? "");
    const timestamp = typeof msg?.timestamp === "number" ? msg.timestamp : Date.now();
    const id = `hist_${idx}_${timestamp}`;
    const entryId = typeof msg?.entryId === "string" && msg.entryId ? msg.entryId : undefined;

    if (role === "user") {
      result.push({
        id,
        ...(entryId ? { entryId } : {}),
        role: "user",
        text: extractTextFromContent(msg.content),
        timestamp
      });
      return;
    }

    if (role === "assistant") {
      const contentArr = Array.isArray(msg.content) ? msg.content : [];
      const text = extractTextFromContent(contentArr);
      const thinking = extractThinkingFromContent(contentArr);
      const tools: ToolExecutionCard[] = [];

      for (const block of contentArr) {
        if (block && typeof block === "object" && block.type === "toolCall") {
          const card: ToolExecutionCard = {
            id: String(block.id ?? `tool_${idx}_${tools.length}`),
            name: String(block.name ?? "tool"),
            argsSummary: summarizeToolArgs(block.arguments),
            status: "done"
          };
          tools.push(card);
          toolIndexByCallId.set(card.id, card);
        }
      }

      const modelLabel =
        msg.provider && msg.model ? `${msg.provider}/${msg.model}` : undefined;

      result.push({
        id,
        ...(entryId ? { entryId } : {}),
        role: "assistant",
        text: text || (msg.errorMessage ? `Error: ${msg.errorMessage}` : ""),
        ...(thinking ? { thinking } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        timestamp,
        ...(modelLabel ? { modelLabel } : {})
      });
      return;
    }

    if (role === "toolResult") {
      const callId = String(msg.toolCallId ?? "");
      const card = toolIndexByCallId.get(callId);
      if (card) {
        card.status = msg.isError ? "error" : "done";
        card.output = extractTextFromContent(msg.content);
      }
      return;
    }

    if (role === "bashExecution") {
      result.push({
        id,
        ...(entryId ? { entryId } : {}),
        role: "system",
        text: `\`$ ${String(msg.command ?? "")}\`\n${String(msg.output ?? "")}`.trim(),
        timestamp
      });
      return;
    }

    if (role === "compactionSummary") {
      result.push({
        id,
        ...(entryId ? { entryId } : {}),
        role: "system",
        text: `[Context Compacted (${Number(msg.tokensBefore ?? 0)} tokens)]\n${String(msg.summary ?? "")}`,
        timestamp
      });
      return;
    }

    if (role === "branchSummary") {
      result.push({
        id,
        ...(entryId ? { entryId } : {}),
        role: "system",
        text: `[Branch Summary]\n${String(msg.summary ?? "")}`,
        timestamp
      });
      return;
    }

    if (role === "custom" && msg.display !== false) {
      result.push({
        id,
        ...(entryId ? { entryId } : {}),
        role: "system",
        text: extractTextFromContent(msg.content),
        timestamp
      });
    }
  });

  return result;
}
