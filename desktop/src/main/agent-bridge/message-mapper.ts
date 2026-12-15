import { createVerificationProjection, isReviewMessage, type VerificationNotice } from "#protocol/verification";
import { summarizeShellExecution } from "#protocol/sandbox-spec";
import {
  attachApprovalToTools,
  isSameCommandOrSummary,
  parseApprovalNoticeText
} from "../../shared/approval-notice.js";
import type {
  ChatMessage,
  ChatMessageAttachment,
  PromptImageAttachment,
  ToolExecutionCard
} from "../../shared/protocol.js";
import {
  extractTextFromContent,
  extractThinkingFromContent,
  summarizeToolArgs
} from "../agent-backend.js";
import {
  countDiffLines,
  extractAskUserSkeleton,
  extractAskUserToolData,
  extractToolFilePath,
  extractWriteAddedLines
} from "./tool-card-meta.js";
import {
  extractReplayPromptPrefix,
  parsePersistedUserMessage
} from "../../shared/prompt-instruction.js";

export interface SessionProjectionWithEntries {
  entries?: Array<{
    sourceEntry?: { id?: string };
    messages?: Array<Record<string, any>>;
  }>;
  messages: Array<Record<string, any>>;
  thinkingLevel?: string;
  model?: { provider: string; modelId: string } | null;
}

/**
 * 从 `SessionManager.buildSessionProjection()` 提取消息并注入对应的 `sourceEntry.id` 作为 `entryId`。
 */
export function extractProjectionMessagesWithEntryId(
  projection: SessionProjectionWithEntries
): Array<Record<string, any>> {
  if (Array.isArray(projection?.entries) && projection.entries.length > 0) {
    const result: Array<Record<string, any>> = [];
    for (const projected of projection.entries) {
      const entryId =
        typeof projected?.sourceEntry?.id === "string" && projected.sourceEntry.id
          ? projected.sourceEntry.id
          : undefined;
      const msgs = Array.isArray(projected?.messages) ? projected.messages : [];
      for (const msg of msgs) {
        if (entryId && msg && typeof msg === "object") {
          result.push({ ...msg, entryId });
        } else if (msg) {
          result.push(msg);
        }
      }
    }
    return result;
  }
  return Array.isArray(projection?.messages) ? projection.messages : [];
}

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

function isAbortedToolOutputText(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return (
    /^(?:aborted|command aborted|tool execution was aborted|execution aborted|aborted by user)$/im.test(
      trimmed
    ) || /\b(?:command aborted|tool execution was aborted)\b/i.test(trimmed)
  );
}

function attachHistoricalApprovalNotice(
  result: ChatMessage[],
  rawText: string
): boolean {
  const parsed = parseApprovalNoticeText(rawText);
  if (!parsed) return false;
  for (let i = result.length - 1; i >= 0; i -= 1) {
    const candidate = result[i];
    if (candidate.role === "user") break;
    if (candidate.role !== "assistant" || !candidate.tools || candidate.tools.length === 0) {
      continue;
    }
    const { tools, attached } = attachApprovalToTools(candidate.tools, {
      toolName: parsed.toolName,
      summary: parsed.summary,
      approval: {
        risk: parsed.risk,
        reason: parsed.reason,
        summary: parsed.summary,
        isEscalation: parsed.isEscalation,
        status:
          parsed.kind === "harness_blocked" ||
          parsed.kind === "blocked_mode" ||
          parsed.kind === "blocked_acp_mode"
            ? "denied"
            : "approved"
      }
    });
    if (attached) {
      result[i] = { ...candidate, tools };
      return true;
    }
  }
  return false;
}

/**
 * 将 Pi SessionManager 的原始会话记录映射为桌面端 ChatMessage[]。
 */
export function mapSessionMessagesToChat(rawMessages: Array<Record<string, any>>): ChatMessage[] {
  const result: ChatMessage[] = [];
  const reviews = createVerificationProjection();
  const checkTools = new Set<string>();
  const addVerification = (item?: VerificationNotice) => {
    if (!item) return;
    result.push({
      id: "hist_" + item.entryId, entryId: item.entryId, timestamp: item.at,
      role: "system", text: item.text, verification: item.verification
    });
  };
  const toolIndexByCallId = new Map<string, ToolExecutionCard>();
  const toolOwnerAbortedByCallId = new Map<string, boolean>();

  rawMessages.forEach((msg, idx) => {
    const role = String(msg?.role ?? "");
    const timestamp =
      typeof msg?.timestamp === "number" && Number.isFinite(msg.timestamp)
        ? msg.timestamp
        : typeof msg?.timestamp === "string" && Number.isFinite(Date.parse(msg.timestamp))
          ? Date.parse(msg.timestamp)
          : 0;
    const entryId = typeof msg?.entryId === "string" && msg.entryId ? msg.entryId : undefined;
    const id = entryId ? `hist_${entryId}` : `hist_${idx}_${timestamp}`;

    if (role === "user") {
      addVerification(reviews.flush());
      const rawText = extractTextFromContent(msg.content);
      const parsed = parsePersistedUserMessage(rawText);
      const replayPrefix = extractReplayPromptPrefix(rawText);
      const contentArr = Array.isArray(msg.content) ? msg.content : [];
      const images: PromptImageAttachment[] = [];
      const mergedAttachments: ChatMessageAttachment[] = [...parsed.attachments];
      contentArr.forEach((block: unknown) => {
        if (!block || typeof block !== "object") return;
        const rec = block as Record<string, any>;
        if (rec.type === "image" && typeof rec.data === "string" && rec.data) {
          const mimeType = typeof rec.mimeType === "string" && rec.mimeType ? rec.mimeType : "image/png";
          const ext = mimeType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
          const imgName = `image-${images.length + 1}.${ext}`;
          images.push({ type: "image", data: rec.data, mimeType, name: imgName });
          mergedAttachments.push({
            kind: "image",
            name: imgName,
            mimeType,
            previewUrl: `data:${mimeType};base64,${rec.data}`,
            ...(typeof rec.path === "string" ? { path: rec.path } : {})
          });
        }
      });
      result.push({
        id,
        ...(entryId ? { entryId } : {}),
        role: "user",
        text: parsed.text,
        ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
        ...(images.length > 0 ? { images } : {}),
        ...(replayPrefix ? { promptPrefix: replayPrefix } : {}),
        timestamp
      });
      return;
    }

    if (role === "assistant") {
      const contentArr = Array.isArray(msg.content) ? msg.content : [];
      const text = reviews.redactCheckText(extractTextFromContent(contentArr));
      const thinking = reviews.redactCheckText(extractThinkingFromContent(contentArr));
      const stopReason = String(msg.stopReason ?? "");
      const isAborted = stopReason === "aborted";
      const tools: ToolExecutionCard[] = [];

      for (const block of contentArr) {
        if (block && typeof block === "object" && block.type === "toolCall") {
          const toolName = String(block.name ?? "tool");
          const isCheck = reviews.isCheckTool(toolName, block.arguments);
          const filePath = extractToolFilePath(block.arguments);
          const writeAdded = extractWriteAddedLines(toolName, block.arguments);
          const askUser = toolName === "ask_user" ? extractAskUserSkeleton(block.arguments) : undefined;
          const card: ToolExecutionCard = {
            id: String(block.id ?? `tool_${idx}_${tools.length}`),
            name: toolName,
            argsSummary: isCheck ? "test-catalog" : summarizeToolArgs(block.arguments),
            status: isAborted ? "aborted" : "done",
            ...(filePath && !isCheck ? { filePath } : {}),
            ...(writeAdded !== undefined && !isCheck ? { diffAdded: writeAdded } : {}),
            ...(askUser ? { askUser } : {})
          };
          tools.push(card);
          if (isCheck) checkTools.add(card.id);
          toolIndexByCallId.set(card.id, card);
          toolOwnerAbortedByCallId.set(card.id, isAborted);
        }
      }

      if (isAborted && !text && !thinking && tools.length === 0) {
        return;
      }

      const modelLabel =
        msg.provider && msg.model ? `${msg.provider}/${msg.model}` : undefined;
      const isError = stopReason === "error";
      const rawErrorText = msg.errorMessage ? reviews.redactCheckText(String(msg.errorMessage)) : "";
      const resolvedErrorText =
        rawErrorText && !(isAborted && /\babort/i.test(rawErrorText))
          ? rawErrorText
          : isError
            ? "Model response failed"
            : "";
      const fallbackErrorText = !text && resolvedErrorText ? `Error: ${resolvedErrorText}` : "";

      const rawUsage = msg.usage as Record<string, any> | undefined;
      const inputTokens = Number(rawUsage?.input ?? rawUsage?.inputTokens ?? 0) || 0;
      const outputTokens = Number(rawUsage?.output ?? rawUsage?.outputTokens ?? 0) || 0;
      const cacheReadTokens = Number(rawUsage?.cacheRead ?? rawUsage?.cacheReadTokens ?? 0) || 0;
      const cacheWriteTokens =
        Number(rawUsage?.cacheWrite ?? rawUsage?.cacheWriteTokens ?? rawUsage?.cacheCreationTokens ?? 0) || 0;
      const totalTokens =
        Number(rawUsage?.totalTokens ?? rawUsage?.total ?? 0) ||
        inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
      const rawCostTotal = Number(rawUsage?.cost?.total ?? rawUsage?.costUsd);
      const usage =
        totalTokens > 0
          ? {
              inputTokens,
              outputTokens,
              cacheReadTokens,
              cacheWriteTokens,
              totalTokens,
              ...(Number.isFinite(rawCostTotal) && rawCostTotal > 0 ? { costUsd: rawCostTotal } : {})
            }
          : undefined;

      result.push({
        id,
        ...(entryId ? { entryId } : {}),
        role: "assistant",
        text: text || fallbackErrorText,
        ...(thinking ? { thinking } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        ...(isAborted ? { aborted: true } : {}),
        ...(isError && resolvedErrorText ? { errorMessage: resolvedErrorText } : {}),
        timestamp,
        ...(modelLabel ? { modelLabel } : {}),
        ...(usage ? { usage } : {})
      });
      if (isError && text && resolvedErrorText && !text.includes(resolvedErrorText)) {
        result.push({
          id: `${id}_err`,
          role: "system",
          text: `Error: ${resolvedErrorText}`,
          timestamp
        });
      }
      return;
    }

    if (role === "toolResult") {
      const callId = String(msg.toolCallId ?? "");
      const card = toolIndexByCallId.get(callId);
      if (card) {
        const output = extractTextFromContent(msg.content);
        const resultAborted =
          msg.details?.aborted === true ||
          msg.stopReason === "aborted" ||
          (Boolean(msg.isError) &&
            (Boolean(toolOwnerAbortedByCallId.get(callId)) || isAbortedToolOutputText(output)));
        card.status = resultAborted ? "aborted" : msg.isError ? "error" : "done";
        if (checkTools.delete(callId)) return;
        card.output = output;
        const execution = summarizeShellExecution(msg.details?.equaxisExecution);
        if (execution && (card.name === "bash" || card.name === "powershell")) card.execution = execution;
        if (typeof msg.details?.diff === "string" && msg.details.diff.length > 0) {
          const counted = countDiffLines(msg.details.diff);
          card.diffAdded = counted.added;
          card.diffRemoved = counted.removed;
        }
        if (card.name === "ask_user") {
          const askData = extractAskUserToolData(card.askUser, msg.details, output);
          if (askData) {
            card.askUser = askData;
          }
        }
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

    if (role === "custom" && isReviewMessage(msg)) {
      addVerification(reviews.accept(msg, entryId ?? id, timestamp));
      return;
    }
    if (role === "custom" && msg.display !== false) {
      const customText = extractTextFromContent(msg.content);
      if (attachHistoricalApprovalNotice(result, customText)) {
        return;
      }
      const parsed = parseApprovalNoticeText(customText);
      const prev = result.at(-1);
      if (parsed && prev?.role === "system") {
        const prevParsed = parseApprovalNoticeText(prev.text);
        if (
          prevParsed?.summary &&
          parsed.summary &&
          isSameCommandOrSummary(prevParsed.summary, parsed.summary)
        ) {
          return;
        }
      }
      result.push({
        id,
        ...(entryId ? { entryId } : {}),
        role: "system",
        text: customText,
        timestamp
      });
    }
  });

  addVerification(reviews.flush());
  return result;
}
