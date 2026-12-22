import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NON_SECRET_TOKEN_COUNT_KEY_RE, SENSITIVE_KEY_RE } from "#protocol/secrets";
import { redactWithStats } from "./redact.mjs";

const DEFAULT_MAX_DIR_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_READ_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_FILES = 200;
const PRUNE_WRITE_INTERVAL = 16;
const DEFAULT_MAX_MESSAGE_CHARS = 48_000;
const DEFAULT_MAX_SYSTEM_PROMPT_CHARS = 512_000;
const MAX_CACHED_TRACES = 256;
const MAX_CACHED_TURN_SPANS = 256;
const TRUNCATION_SUFFIX = "... [TRUNCATED]";

const REQUEST_PARAM_KEYS = [
  "temperature", "max_tokens", "max_completion_tokens", "max_output_tokens", "maxOutputTokens",
  "top_p", "topP", "top_k", "topK", "thinking", "thinkingConfig", "thinking_config",
  "reasoning", "reasoning_effort", "stream", "seed", "stop", "stop_sequences", "stopSequences",
  "tool_choice", "parallel_tool_calls", "frequency_penalty", "presence_penalty",
  "response_format", "responseMimeType", "service_tier", "store", "truncation", "candidateCount"
];

/** 归一化本机模型输入输出采集模式，仅允许 "off" | "redacted" | "raw"，其余回落为默认 "off"。 */
export function normalizeLocalLlmIoMode(raw) {
  const candidate = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return candidate === "off" || candidate === "redacted" || candidate === "raw" ? candidate : "off";
}

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const cleanStr = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const cleanIdentity = (v) => {
  const s = cleanStr(v);
  return s && s !== "unknown" ? s : undefined;
};
const sha256Hex = (text) => crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
const generateRecordId = () => `llm_${crypto.randomBytes(8).toString("hex")}`;
const normFsPath = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));

function safeTraceId(traceId) {
  const raw = String(traceId ?? "").trim();
  if (!raw) return "";
  return raw.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 128);
}

function safeJsonStringify(value) {
  if (typeof value === "string") return value;
  const seen = new WeakSet();
  try {
    return (
      JSON.stringify(value, (_k, val) => {
        if (typeof val === "bigint") return val.toString();
        if (val && typeof val === "object") {
          if (seen.has(val)) return "[CIRCULAR]";
          seen.add(val);
        }
        return val;
      }) ?? ""
    );
  } catch {
    return String(value ?? "");
  }
}

function truncateText(text, maxChars = DEFAULT_MAX_MESSAGE_CHARS) {
  const str = typeof text === "string" ? text : String(text ?? "");
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_MESSAGE_CHARS;
  if (str.length <= limit) return str;
  if (limit <= TRUNCATION_SUFFIX.length + 4) return str.slice(0, limit);
  let cut = limit - TRUNCATION_SUFFIX.length;
  // 避免在 UTF-16 代理对中间切断导致乱码
  const lastCode = str.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut -= 1;
  return `${str.slice(0, Math.max(0, cut))}${TRUNCATION_SUFFIX}`;
}

function sanitizeJsonValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return undefined;
  const t = typeof value;
  if (t === "string" || t === "boolean") return value;
  if (t === "number") return Number.isFinite(value) ? value : undefined;
  if (t === "bigint") return value.toString();
  if (t !== "object") return undefined;
  if (depth >= 6) return "[MAX_DEPTH]";
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.slice(0, 64).map((x) => sanitizeJsonValue(x, depth + 1, seen)).filter((x) => x !== undefined);
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "abortSignal" || k === "signal") continue;
      const cleaned = sanitizeJsonValue(v, depth + 1, seen);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function formatArgsText(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return "";
  return typeof rawArgs === "string" ? rawArgs : safeJsonStringify(rawArgs);
}

function extractTextFromBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return isPlainObject(content) && typeof content.text === "string" ? content.text : "";
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") {
      if (block) parts.push(block);
      continue;
    }
    if (!isPlainObject(block)) continue;
    const type = String(block.type ?? "").toLowerCase();
    if (
      type === "text" ||
      type === "input_text" ||
      type === "output_text" ||
      type === "summary_text" ||
      type === "reasoning_text" ||
      (!type && typeof block.text === "string")
    ) {
      if (typeof block.text === "string" && block.text) parts.push(block.text);
    } else if (type === "refusal" && typeof block.refusal === "string") {
      parts.push(block.refusal);
    } else if (type === "image" || type === "image_url" || type === "input_image") {
      parts.push("[image]");
    }
  }
  return parts.join("\n");
}

function extractGeminiSystemText(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(extractGeminiSystemText).filter(Boolean).join("\n\n");
  if (isPlainObject(node)) {
    if (Array.isArray(node.parts)) {
      return node.parts.map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : "")).filter(Boolean).join("\n\n");
    }
    if (typeof node.text === "string") return node.text;
  }
  return "";
}

function extractToolNames(rawPayload) {
  const candidates = [
    ...(Array.isArray(rawPayload.tools) ? rawPayload.tools : []),
    ...(Array.isArray(rawPayload.config?.tools) ? rawPayload.config.tools : [])
  ];
  const seen = new Set();
  const names = [];
  const push = (rawName) => {
    const clean = cleanStr(rawName);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      names.push(clean);
    }
  };
  for (const tool of candidates) {
    if (typeof tool === "string") { push(tool); continue; }
    if (!isPlainObject(tool)) continue;
    const decls = Array.isArray(tool.functionDeclarations) ? tool.functionDeclarations : Array.isArray(tool.function_declarations) ? tool.function_declarations : null;
    if (decls) { decls.forEach((d) => push(d?.name)); continue; }
    if (typeof tool.function?.name === "string") { push(tool.function.name); continue; }
    if (typeof tool.name === "string") { push(tool.name); continue; }
    if (typeof tool.type === "string" && tool.type !== "function") { push(tool.type); continue; }
    const keys = Object.keys(tool);
    if (keys.length === 1) push(keys[0]);
  }
  return names;
}

function extractRequestParams(rawPayload) {
  const params = {};
  for (const src of [rawPayload.generationConfig, rawPayload.generation_config, rawPayload.config, rawPayload]) {
    if (!isPlainObject(src)) continue;
    for (const key of REQUEST_PARAM_KEYS) {
      if (src[key] === undefined) continue;
      const sanitized = sanitizeJsonValue(src[key]);
      if (sanitized !== undefined) params[key] = sanitized;
    }
  }
  return params;
}

function detectProtocol(rawPayload) {
  if (
    Array.isArray(rawPayload.contents) ||
    rawPayload.systemInstruction !== undefined ||
    rawPayload.system_instruction !== undefined ||
    rawPayload.config?.systemInstruction !== undefined ||
    rawPayload.generationConfig !== undefined ||
    rawPayload.generation_config !== undefined
  ) {
    return "gemini";
  }
  if (rawPayload.input !== undefined || (rawPayload.instructions !== undefined && !Array.isArray(rawPayload.messages))) {
    return "openai-responses";
  }
  if (rawPayload.system !== undefined) return "anthropic";
  if (Array.isArray(rawPayload.messages)) {
    const isAnthropic = rawPayload.messages.some(
      (m) => Array.isArray(m?.content) && m.content.some((b) => b && (b.type === "tool_use" || b.type === "tool_result" || b.type === "redacted_thinking"))
    );
    return isAnthropic ? "anthropic" : "openai-chat";
  }
  return "unknown";
}

function extractMessageParts(msg, toolNameByCallId) {
  const textParts = [];
  const thinkingParts = [];
  const rawToolCalls = [];
  const inlineToolResults = [];

  if (typeof msg.reasoning_content === "string" && msg.reasoning_content) thinkingParts.push(msg.reasoning_content);
  else if (typeof msg.reasoning === "string" && msg.reasoning) thinkingParts.push(msg.reasoning);

  if (typeof msg.content === "string") {
    if (msg.content) textParts.push(msg.content);
  } else if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (typeof block === "string") { if (block) textParts.push(block); continue; }
      if (!isPlainObject(block)) continue;
      const type = String(block.type ?? "").toLowerCase();
      if (
      type === "text" ||
      type === "input_text" ||
      type === "output_text" ||
      type === "summary_text" ||
      type === "reasoning_text" ||
      (!type && typeof block.text === "string")
    ) {
        if (typeof block.text === "string" && block.text) textParts.push(block.text);
      } else if (type === "refusal" && typeof block.refusal === "string") {
        textParts.push(block.refusal);
      } else if (type === "thinking") {
        const t = typeof block.thinking === "string" ? block.thinking : typeof block.text === "string" ? block.text : "";
        if (t) thinkingParts.push(t);
      } else if (type === "redacted_thinking") {
        thinkingParts.push("[redacted_thinking]");
      } else if (type === "reasoning") {
        const t = typeof block.thinking === "string" ? block.thinking : typeof block.text === "string" ? block.text : extractTextFromBlocks(block.summary ?? block.content);
        if (t) thinkingParts.push(t);
      } else if (type === "tool_use" || type === "toolcall") {
        const id = cleanStr(block.id);
        const name = String(block.name ?? "");
        if (id && name && toolNameByCallId) toolNameByCallId.set(id, name);
        rawToolCalls.push({ id, name, argumentsText: formatArgsText(block.input ?? block.arguments ?? {}) });
      } else if (type === "tool_result") {
        const callId = cleanStr(block.tool_use_id ?? block.toolCallId ?? block.id);
        const tName = cleanStr(block.name ?? block.toolName ?? (callId ? toolNameByCallId?.get(callId) : undefined));
        const resText = typeof block.content === "string" ? block.content : Array.isArray(block.content) ? extractTextFromBlocks(block.content) : block.content !== undefined ? safeJsonStringify(block.content) : "";
        inlineToolResults.push({ toolCallId: callId, toolName: tName, rawText: resText });
      } else if (type === "image" || type === "image_url" || type === "input_image") {
        textParts.push("[image]");
      }
    }
  }

  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!isPlainObject(tc)) continue;
      const id = cleanStr(tc.id);
      const name = String(tc.function?.name ?? tc.name ?? "");
      if (id && name && toolNameByCallId) toolNameByCallId.set(id, name);
      rawToolCalls.push({ id, name, argumentsText: formatArgsText(tc.function?.arguments ?? tc.arguments ?? "") });
    }
  } else if (isPlainObject(msg.function_call)) {
    rawToolCalls.push({ name: String(msg.function_call.name ?? ""), argumentsText: formatArgsText(msg.function_call.arguments ?? "") });
  }

  return { textParts, thinkingParts, rawToolCalls, inlineToolResults };
}

function makeNormalizedMessage({ role, rawText = "", rawThinking = "", rawToolCalls = [], toolCallId, toolName, maxMessageChars }) {
  const cleanRole = role === "toolResult" ? "tool" : String(role || "user");
  let toolCallsChars = 0;
  const toolCalls = rawToolCalls.map((tc) => {
    const rawArgs = formatArgsText(tc?.argumentsText ?? tc?.arguments ?? tc?.input ?? "");
    toolCallsChars += rawArgs.length;
    const id = cleanStr(tc?.id);
    return {
      ...(id ? { id } : {}),
      name: cleanStr(tc?.name) ?? "unknown",
      argumentsText: truncateText(rawArgs, maxMessageChars)
    };
  });
  const rawChars = rawText.length + rawThinking.length + toolCallsChars;
  const cleanCallId = cleanStr(toolCallId);
  const cleanToolName = cleanStr(toolName);
  return {
    role: cleanRole,
    ...(rawText ? { text: truncateText(rawText, maxMessageChars) } : {}),
    ...(rawThinking ? { thinking: truncateText(rawThinking, maxMessageChars) } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(cleanCallId ? { toolCallId: cleanCallId } : {}),
    ...(cleanToolName ? { toolName: cleanToolName } : {}),
    rawChars
  };
}

function normalizeChatOrAnthropicMessages(rawMessages, { extractLeadingSystem, maxMessageChars }) {
  const systemParts = [];
  const normalized = [];
  const toolNameByCallId = new Map();
  let consumingLeadingSystem = Boolean(extractLeadingSystem);

  for (const msg of rawMessages) {
    if (!isPlainObject(msg)) continue;
    const role = String(msg.role ?? "user").trim() || "user";
    if (consumingLeadingSystem && (role === "system" || role === "developer")) {
      const sysText = extractTextFromBlocks(msg.content);
      if (sysText) systemParts.push(sysText);
      continue;
    }
    consumingLeadingSystem = false;

    const { textParts, thinkingParts, rawToolCalls, inlineToolResults } = extractMessageParts(msg, toolNameByCallId);
    for (const tr of inlineToolResults) {
      normalized.push(makeNormalizedMessage({ role: "tool", rawText: tr.rawText, toolCallId: tr.toolCallId, toolName: tr.toolName, maxMessageChars }));
    }

    const isTool = role === "tool" || role === "toolResult";
    const callId = isTool ? cleanStr(msg.tool_call_id ?? msg.toolCallId ?? msg.call_id) : undefined;
    const tName = isTool ? cleanStr(msg.name ?? msg.toolName ?? (callId ? toolNameByCallId.get(callId) : undefined)) : undefined;

    if (inlineToolResults.length === 0 || textParts.length > 0 || thinkingParts.length > 0 || rawToolCalls.length > 0) {
      normalized.push(
        makeNormalizedMessage({
          role,
          rawText: textParts.join("\n"),
          rawThinking: thinkingParts.join("\n\n"),
          rawToolCalls,
          toolCallId: callId,
          toolName: tName,
          maxMessageChars
        })
      );
    }
  }
  return { systemParts, messages: normalized };
}

function normalizeOpenAiResponsesInput(rawInput, { extractLeadingSystem, maxMessageChars }) {
  if (typeof rawInput === "string") {
    return { systemParts: [], messages: rawInput ? [makeNormalizedMessage({ role: "user", rawText: rawInput, maxMessageChars })] : [] };
  }
  if (!Array.isArray(rawInput)) return { systemParts: [], messages: [] };

  const systemParts = [];
  const normalized = [];
  const toolNameByCallId = new Map();
  let consumingLeadingSystem = Boolean(extractLeadingSystem);

  for (const item of rawInput) {
    if (typeof item === "string") {
      consumingLeadingSystem = false;
      normalized.push(makeNormalizedMessage({ role: "user", rawText: item, maxMessageChars }));
      continue;
    }
    if (!isPlainObject(item)) continue;
    const type = String(item.type ?? "").toLowerCase();

    if (type === "function_call") {
      consumingLeadingSystem = false;
      const id = cleanStr(item.call_id ?? item.id);
      const name = String(item.name ?? "");
      if (id && name) toolNameByCallId.set(id, name);
      normalized.push(makeNormalizedMessage({ role: "assistant", rawToolCalls: [{ id, name, argumentsText: formatArgsText(item.arguments ?? "") }], maxMessageChars }));
      continue;
    }
    if (type === "function_call_output") {
      consumingLeadingSystem = false;
      const callId = cleanStr(item.call_id ?? item.id);
      const tName = cleanStr(item.name ?? (callId ? toolNameByCallId.get(callId) : undefined));
      const rawText = typeof item.output === "string" ? item.output : Array.isArray(item.output) ? extractTextFromBlocks(item.output) : item.output !== undefined ? safeJsonStringify(item.output) : "";
      normalized.push(makeNormalizedMessage({ role: "tool", rawText, toolCallId: callId, toolName: tName, maxMessageChars }));
      continue;
    }
    if (type === "reasoning") {
      consumingLeadingSystem = false;
      const rawThinking = [extractTextFromBlocks(item.summary), extractTextFromBlocks(item.content), typeof item.text === "string" ? item.text : ""].filter(Boolean).join("\n\n");
      if (rawThinking) normalized.push(makeNormalizedMessage({ role: "assistant", rawThinking, maxMessageChars }));
      continue;
    }

    const role = String(item.role ?? "user").trim() || "user";
    if (consumingLeadingSystem && (role === "system" || role === "developer")) {
      const sysText = extractTextFromBlocks(item.content);
      if (sysText) systemParts.push(sysText);
      continue;
    }
    consumingLeadingSystem = false;
    normalized.push(makeNormalizedMessage({ role, rawText: extractTextFromBlocks(item.content), maxMessageChars }));
  }
  return { systemParts, messages: normalized };
}

function normalizeGeminiContents(rawContents, { maxMessageChars }) {
  if (typeof rawContents === "string") {
    return rawContents ? [makeNormalizedMessage({ role: "user", rawText: rawContents, maxMessageChars })] : [];
  }
  const entries = Array.isArray(rawContents) ? rawContents : isPlainObject(rawContents) ? [rawContents] : [];
  const normalized = [];
  const toolNameByCallId = new Map();

  for (const entry of entries) {
    if (typeof entry === "string") {
      if (entry) normalized.push(makeNormalizedMessage({ role: "user", rawText: entry, maxMessageChars }));
      continue;
    }
    if (!isPlainObject(entry)) continue;
    const rawRole = String(entry.role ?? "user").trim().toLowerCase();
    const role = rawRole === "model" ? "assistant" : rawRole === "function" || rawRole === "tool" ? "tool" : rawRole || "user";
    const textParts = [];
    const thinkingParts = [];
    const rawToolCalls = [];
    const toolResponses = [];

    for (const part of Array.isArray(entry.parts) ? entry.parts : []) {
      if (typeof part === "string") { if (part) textParts.push(part); continue; }
      if (!isPlainObject(part)) continue;
      const fnCall = part.functionCall ?? part.function_call;
      const fnResp = part.functionResponse ?? part.function_response;
      if (isPlainObject(fnCall)) {
        const id = cleanStr(fnCall.id);
        const name = String(fnCall.name ?? "");
        if (id && name) toolNameByCallId.set(id, name);
        rawToolCalls.push({ id, name, argumentsText: formatArgsText(fnCall.args ?? {}) });
      } else if (isPlainObject(fnResp)) {
        const callId = cleanStr(fnResp.id);
        const tName = cleanStr(fnResp.name ?? (callId ? toolNameByCallId.get(callId) : undefined));
        const body = fnResp.response;
        const rawText = typeof body === "string"
          ? body
          : isPlainObject(body) && typeof body.output === "string" && Object.keys(body).length === 1
            ? body.output
            : isPlainObject(body) && typeof body.result === "string" && Object.keys(body).length === 1
              ? body.result
              : body !== undefined ? safeJsonStringify(body) : "";
        toolResponses.push({ toolCallId: callId, toolName: tName, rawText });
      } else if (typeof part.text === "string" && part.text) {
        (part.thought === true ? thinkingParts : textParts).push(part.text);
      } else if (part.inlineData || part.inline_data || part.fileData || part.file_data) {
        textParts.push("[media]");
      }
    }

    for (const tr of toolResponses) {
      normalized.push(makeNormalizedMessage({ role: "tool", rawText: tr.rawText, toolCallId: tr.toolCallId, toolName: tr.toolName, maxMessageChars }));
    }
    if (toolResponses.length === 0 || textParts.length > 0 || thinkingParts.length > 0 || rawToolCalls.length > 0) {
      normalized.push(makeNormalizedMessage({ role, rawText: textParts.join("\n"), rawThinking: thinkingParts.join("\n\n"), rawToolCalls, maxMessageChars }));
    }
  }
  return normalized;
}

/**
 * 将 OpenAI Chat / DeepSeek、OpenAI Responses、Anthropic Messages、Google Gemini 四类请求体
 * 统一归一化为可去重存储的结构（独立 systemPrompt、标准 messages、仅工具名 toolNames 与推理 params）。
 */
export function normalizeProviderRequestPayload(
  rawPayload,
  { maxMessageChars = DEFAULT_MAX_MESSAGE_CHARS, maxSystemPromptChars = DEFAULT_MAX_SYSTEM_PROMPT_CHARS } = {}
) {
  const msgCap = Number.isInteger(maxMessageChars) && maxMessageChars > 0 ? maxMessageChars : DEFAULT_MAX_MESSAGE_CHARS;
  const sysCap = Number.isInteger(maxSystemPromptChars) && maxSystemPromptChars > 0 ? maxSystemPromptChars : DEFAULT_MAX_SYSTEM_PROMPT_CHARS;
  if (!isPlainObject(rawPayload)) {
    return { protocol: "unknown", model: undefined, systemPrompt: "", systemPromptChars: 0, messages: [], messageCount: 0, totalChars: 0, toolNames: [], toolCount: 0, params: {} };
  }

  const protocol = detectProtocol(rawPayload);
  const model = cleanStr(rawPayload.model);
  const toolNames = extractToolNames(rawPayload);
  const params = extractRequestParams(rawPayload);

  let rawSystemPrompt = "";
  let messages = [];

  if (protocol === "gemini") {
    rawSystemPrompt = extractGeminiSystemText(rawPayload.systemInstruction ?? rawPayload.system_instruction ?? rawPayload.config?.systemInstruction);
    messages = normalizeGeminiContents(rawPayload.contents, { maxMessageChars: msgCap });
  } else if (protocol === "openai-responses") {
    rawSystemPrompt = extractTextFromBlocks(rawPayload.instructions);
    const parsed = normalizeOpenAiResponsesInput(rawPayload.input, { extractLeadingSystem: !rawSystemPrompt, maxMessageChars: msgCap });
    if (!rawSystemPrompt && parsed.systemParts.length > 0) rawSystemPrompt = parsed.systemParts.join("\n\n");
    messages = parsed.messages;
  } else if (protocol === "anthropic") {
    rawSystemPrompt = typeof rawPayload.system === "string"
      ? rawPayload.system
      : Array.isArray(rawPayload.system)
        ? rawPayload.system.map((b) => (typeof b === "string" ? b : typeof b?.text === "string" ? b.text : "")).filter(Boolean).join("\n\n")
        : "";
    const parsed = normalizeChatOrAnthropicMessages(Array.isArray(rawPayload.messages) ? rawPayload.messages : [], { extractLeadingSystem: !rawSystemPrompt, maxMessageChars: msgCap });
    if (!rawSystemPrompt && parsed.systemParts.length > 0) rawSystemPrompt = parsed.systemParts.join("\n\n");
    messages = parsed.messages;
  } else {
    const parsed = normalizeChatOrAnthropicMessages(Array.isArray(rawPayload.messages) ? rawPayload.messages : [], { extractLeadingSystem: true, maxMessageChars: msgCap });
    rawSystemPrompt = parsed.systemParts.join("\n\n");
    messages = parsed.messages;
  }

  const indexedMessages = messages.map((m, idx) => ({ index: idx, ...m }));
  const systemPrompt = rawSystemPrompt ? truncateText(rawSystemPrompt, sysCap) : "";
  const systemPromptChars = rawSystemPrompt.length;
  const messagesChars = indexedMessages.reduce((acc, m) => acc + (m.rawChars ?? 0), 0);

  return {
    protocol,
    model,
    systemPrompt,
    systemPromptChars,
    messages: indexedMessages,
    messageCount: indexedMessages.length,
    totalChars: systemPromptChars + messagesChars,
    toolNames,
    toolCount: toolNames.length,
    params
  };
}

function redactText(text, mode) {
  if (mode !== "redacted" || typeof text !== "string" || !text) return { text, count: 0 };
  const { value, stats } = redactWithStats(text, { mode: "full" });
  return { text: String(value), count: stats.total };
}

function redactParams(value, mode, depth = 0, seen = new WeakSet()) {
  if (mode !== "redacted" || value === null || value === undefined) return { value, count: 0 };
  if (typeof value === "string") {
    const r = redactText(value, mode);
    return { value: r.text, count: r.count };
  }
  if (typeof value !== "object") return { value, count: 0 }; // 保留数值与布尔推理参数（如 budget_tokens）
  if (depth >= 6) return { value: "[MAX_DEPTH]", count: 0 };
  if (seen.has(value)) return { value: "[CIRCULAR]", count: 0 };
  seen.add(value);
  let total = 0;
  try {
    if (Array.isArray(value)) {
      const out = value.map((item) => {
        const r = redactParams(item, mode, depth + 1, seen);
        total += r.count;
        return r.value;
      });
      return { value: out, count: total };
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string" && SENSITIVE_KEY_RE.test(key) && !NON_SECRET_TOKEN_COUNT_KEY_RE.test(key)) {
        out[key] = "[REDACTED]";
        total += 1;
      } else {
        const r = redactParams(item, mode, depth + 1, seen);
        total += r.count;
        out[key] = r.value;
      }
    }
    return { value: out, count: total };
  } finally {
    seen.delete(value);
  }
}

function extractResponseContent(message, maxMessageChars) {
  if (!isPlainObject(message)) return { text: undefined, thinking: undefined, toolCalls: [] };
  const { textParts, thinkingParts, rawToolCalls } = extractMessageParts(message, null);
  const rawText = textParts.join("\n");
  const rawThinking = thinkingParts.join("\n\n");
  const toolCalls = rawToolCalls.map((tc) => ({
    ...(tc.id ? { id: tc.id } : {}),
    name: cleanStr(tc.name) ?? "unknown",
    argumentsText: truncateText(tc.argumentsText, maxMessageChars)
  }));
  return {
    text: rawText ? truncateText(rawText, maxMessageChars) : undefined,
    thinking: rawThinking ? truncateText(rawThinking, maxMessageChars) : undefined,
    toolCalls
  };
}

function extractToolResults(toolResults, maxMessageChars) {
  if (!Array.isArray(toolResults) || toolResults.length === 0) return [];
  const out = [];
  for (const item of toolResults) {
    if (!isPlainObject(item)) continue;
    const toolCallId = cleanStr(item.toolCallId ?? item.tool_call_id);
    const toolName = cleanStr(item.toolName ?? item.name);
    const rawText = typeof item.text === "string"
      ? item.text
      : typeof item.content === "string"
        ? item.content
        : Array.isArray(item.content)
          ? extractTextFromBlocks(item.content)
          : item.content !== undefined ? safeJsonStringify(item.content) : "";
    out.push({
      ...(toolCallId ? { toolCallId } : {}),
      ...(toolName ? { toolName } : {}),
      text: truncateText(rawText, maxMessageChars),
      isError: Boolean(item.isError ?? item.is_error)
    });
  }
  return out;
}

function readExistingSystemPromptShas(filePath) {
  const shas = new Set();
  if (!fs.existsSync(filePath)) return shas;
  try {
    for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.includes('"system_prompt"')) continue;
      try {
        const entry = JSON.parse(trimmed);
        if (entry?.kind === "system_prompt" && typeof entry.sha256 === "string" && entry.sha256) shas.add(entry.sha256);
      } catch {
        // catch-ok: 跳过损坏的预热行
      }
    }
  } catch {
    // catch-ok: 预热失败不阻断写入
  }
  return shas;
}

function setBoundedMap(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function fingerprintNormalizedMessage(msg) {
  if (!isPlainObject(msg)) return "";
  const toolCallsKey = Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0
    ? msg.toolCalls.map((tc) => [tc.id ?? "", tc.name ?? "", tc.argumentsText ?? ""])
    : null;
  return sha256Hex(
    safeJsonStringify([
      msg.role ?? "",
      msg.toolCallId ?? "",
      msg.toolName ?? "",
      msg.rawChars ?? 0,
      msg.text ?? "",
      msg.thinking ?? "",
      toolCallsKey
    ])
  );
}

function redactNormalizedMessage(msg, mode) {
  let count = 0;
  const copy = { ...msg };
  if (copy.text) { const r = redactText(copy.text, mode); copy.text = r.text; count += r.count; }
  if (copy.thinking) { const r = redactText(copy.thinking, mode); copy.thinking = r.text; count += r.count; }
  if (Array.isArray(copy.toolCalls) && copy.toolCalls.length > 0) {
    copy.toolCalls = copy.toolCalls.map((tc) => {
      const r = redactText(tc.argumentsText, mode);
      count += r.count;
      return { ...tc, argumentsText: r.text };
    });
  }
  return { message: copy, count };
}

/**
 * 创建独立的本机模型输入输出 Sidecar 存储（落盘于 `<dir>/payloads/<safeTraceId>.jsonl`）。
 * 支持按 mode 脱敏密钥/原样保留/关闭零写盘、System Prompt 按 SHA-256 去重、长会话消息前缀增量存储与容量滚动淘汰。
 */
export function createLlmPayloadStore({
  dir,
  mode = "off",
  maxDirBytes = DEFAULT_MAX_DIR_BYTES,
  maxFileBytes,
  maxFiles = DEFAULT_MAX_FILES,
  maxMessageChars = DEFAULT_MAX_MESSAGE_CHARS
} = {}) {
  const payloadsDir = path.join(path.resolve(String(dir ?? process.cwd())), "payloads");
  const effectiveMode = normalizeLocalLlmIoMode(mode);
  const byteLimit = Number.isInteger(maxDirBytes) && maxDirBytes > 0 ? maxDirBytes : DEFAULT_MAX_DIR_BYTES;
  const singleFileLimit =
    Number.isInteger(maxFileBytes) && maxFileBytes > 0
      ? Math.min(maxFileBytes, byteLimit)
      : Math.min(DEFAULT_MAX_FILE_BYTES, byteLimit);
  const fileLimit = Number.isInteger(maxFiles) && maxFiles > 0 ? maxFiles : DEFAULT_MAX_FILES;
  const msgCap = Number.isInteger(maxMessageChars) && maxMessageChars > 0 ? maxMessageChars : DEFAULT_MAX_MESSAGE_CHARS;
  const pruneByteThreshold = Math.min(256 * 1024, Math.max(256, Math.floor(byteLimit / 4)));

  const writtenSystemPromptsByTrace = new Map();
  const lastRequestByTraceSession = new Map();
  const createdOrderByFile = new Map();
  const recordIdByTurnSpan = new Map();
  let createSeq = 0;
  let bytesSincePrune = 0;
  let writesSincePrune = 0;

  function resolveTraceFile(traceId) {
    const safe = safeTraceId(traceId);
    if (!safe) return null;
    const filePath = path.resolve(payloadsDir, `${safe}.jsonl`);
    const rel = path.relative(payloadsDir, filePath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return { safe, filePath };
  }

  function prunePayloadsDir(protectedFilePath) {
    if (!fs.existsSync(payloadsDir)) return;
    let entries;
    try { entries = fs.readdirSync(payloadsDir, { withFileTypes: true }); } catch { return; }

    const files = [];
    let totalBytes = 0;
    const protectedNorm = normFsPath(protectedFilePath);

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const fullPath = path.join(payloadsDir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        const norm = normFsPath(fullPath);
        totalBytes += stat.size;
        files.push({
          name: entry.name,
          fullPath,
          norm,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          birthtimeMs: stat.birthtimeMs,
          seq: createdOrderByFile.get(norm) ?? 0
        });
      } catch {
        // catch-ok: 忽略并发删除的文件
      }
    }

    if (files.length <= fileLimit && totalBytes <= byteLimit) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.seq - b.seq || a.birthtimeMs - b.birthtimeMs || a.name.localeCompare(b.name));

    let remaining = files.length;
    for (const file of files) {
      if (remaining <= fileLimit && totalBytes <= byteLimit) break;
      if (file.norm === protectedNorm) continue;
      try {
        fs.rmSync(file.fullPath, { force: true });
        remaining -= 1;
        totalBytes = Math.max(0, totalBytes - file.size);
        createdOrderByFile.delete(file.norm);
        const evictedSafe = file.name.slice(0, -6);
        writtenSystemPromptsByTrace.delete(evictedSafe);
        const evictedPrefix = `${evictedSafe}::`;
        for (const key of [...lastRequestByTraceSession.keys()]) {
          if (key.startsWith(evictedPrefix)) lastRequestByTraceSession.delete(key);
        }
      } catch {
        // catch-ok: 忽略 Windows 瞬时锁占用
      }
    }
  }

  function getFileSizeSafe(filePath) {
    try {
      return fs.statSync(filePath).size;
    } catch {
      return 0;
    }
  }

  function appendLines(filePath, lines, isNewFile) {
    fs.mkdirSync(payloadsDir, { recursive: true, mode: 0o700 });
    const chunk = lines.map((obj) => `${JSON.stringify(obj)}\n`).join("");
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    const currentSize = isNewFile ? 0 : getFileSizeSafe(filePath);
    // 单 Trace 文件上限保护：已有内容且追加将越过 singleFileLimit 时停止继续膨胀，同时触发目录裁剪回收旧文件
    if (currentSize > 0 && currentSize + chunkBytes > singleFileLimit) {
      bytesSincePrune = 0;
      writesSincePrune = 0;
      prunePayloadsDir(filePath);
      return { bytes: 0, truncated: true };
    }
    fs.appendFileSync(filePath, chunk, { encoding: "utf8", mode: 0o600 });
    bytesSincePrune += chunkBytes;
    writesSincePrune += 1;
    if (isNewFile) {
      createdOrderByFile.set(normFsPath(filePath), ++createSeq);
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {
        // catch-ok: Windows 忽略 POSIX chmod
      }
    }
    if (isNewFile || bytesSincePrune >= pruneByteThreshold || writesSincePrune >= PRUNE_WRITE_INTERVAL) {
      bytesSincePrune = 0;
      writesSincePrune = 0;
      prunePayloadsDir(filePath);
    }
    return { bytes: chunkBytes, truncated: false };
  }

  function recordRequest({ recordId, traceId, sessionId, spanId, parentSpanId, turnIndex, provider, model, payload, timestamp } = {}) {
    if (effectiveMode === "off") return { ok: true, skipped: true, recordId: undefined, systemPromptSha: undefined };
    const resolved = resolveTraceFile(traceId);
    if (!resolved) return { ok: false, error: "invalid traceId", recordId: undefined, systemPromptSha: undefined };

    const finalRecordId = cleanStr(recordId) ?? generateRecordId();
    const ts = cleanStr(timestamp) ?? new Date().toISOString();

    try {
      const normalized = normalizeProviderRequestPayload(payload, { maxMessageChars: msgCap });
      const existedBefore = fs.existsSync(resolved.filePath);
      let knownShas = existedBefore ? writtenSystemPromptsByTrace.get(resolved.safe) : undefined;
      if (!knownShas) {
        knownShas = existedBefore ? readExistingSystemPromptShas(resolved.filePath) : new Set();
        setBoundedMap(writtenSystemPromptsByTrace, resolved.safe, knownShas, MAX_CACHED_TRACES);
      }

      const lines = [];
      let systemPromptSha;
      let systemPromptChars = normalized.systemPromptChars;
      let wroteNewSystemPrompt = false;
      if (normalized.systemPrompt) {
        const sysR = redactText(normalized.systemPrompt, effectiveMode);
        systemPromptSha = sha256Hex(sysR.text);
        systemPromptChars = sysR.text.length;
        if (!knownShas.has(systemPromptSha)) {
          lines.push({
            v: 1,
            kind: "system_prompt",
            sha256: systemPromptSha,
            timestamp: ts,
            mode: effectiveMode,
            chars: sysR.text.length,
            redactedCount: sysR.count,
            text: sysR.text
          });
          wroteNewSystemPrompt = true;
        }
      }

      const cleanSession = cleanStr(sessionId);
      const cleanSpan = cleanStr(spanId);
      const cleanTurn = typeof turnIndex === "number" && Number.isFinite(turnIndex) ? turnIndex : undefined;
      const resolvedProvider = cleanIdentity(provider);
      const resolvedModel = cleanIdentity(model) ?? normalized.model;

      // 长会话按 trace+session 对比前序规范化消息指纹，仅对新增后缀做脱敏与增量落盘，消除 O(N^2) 写盘膨胀与同步 CPU 尖峰
      const traceSessionKey = `${resolved.safe}::${cleanSession ?? ""}`;
      const fingerprints = normalized.messages.map(fingerprintNormalizedMessage);
      const prevReq = existedBefore ? lastRequestByTraceSession.get(traceSessionKey) : undefined;
      let prefixLen = 0;
      if (prevReq && prevReq.mode === effectiveMode && prevReq.fingerprints.length > 0) {
        const limit = Math.min(prevReq.fingerprints.length, fingerprints.length);
        while (prefixLen < limit && prevReq.fingerprints[prefixLen] === fingerprints[prefixLen]) {
          prefixLen += 1;
        }
      }

      let suffixRedactedCount = 0;
      const suffixRedactedCounts = [];
      const deltaMessages = [];
      for (let i = prefixLen; i < normalized.messages.length; i += 1) {
        const { message: redactedMsg, count } = redactNormalizedMessage(normalized.messages[i], effectiveMode);
        deltaMessages.push(redactedMsg);
        suffixRedactedCounts.push(count);
        suffixRedactedCount += count;
      }

      let prefixRedactedCount = 0;
      const allRedactedCounts = [];
      if (prefixLen > 0) {
        for (let i = 0; i < prefixLen; i += 1) {
          const c = prevReq.redactedCounts[i] ?? 0;
          allRedactedCounts.push(c);
          prefixRedactedCount += c;
        }
      }
      for (const c of suffixRedactedCounts) allRedactedCounts.push(c);

      const paramsR = redactParams(normalized.params, effectiveMode);
      const redactedCount = prefixRedactedCount + suffixRedactedCount + paramsR.count;

      lines.push({
        v: 1,
        kind: "llm_request",
        recordId: finalRecordId,
        traceId: String(traceId).trim(),
        ...(cleanSession ? { sessionId: cleanSession } : {}),
        ...(cleanSpan ? { spanId: cleanSpan } : {}),
        ...(cleanTurn !== undefined ? { turnIndex: cleanTurn } : {}),
        timestamp: ts,
        mode: effectiveMode,
        ...(resolvedProvider ? { provider: resolvedProvider } : {}),
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(systemPromptSha ? { systemPromptSha } : {}),
        systemPromptChars,
        messageCount: normalized.messages.length,
        totalChars: normalized.totalChars,
        toolCount: normalized.toolCount,
        toolNames: normalized.toolNames,
        params: paramsR.value ?? {},
        ...(prefixLen > 0 ? { prefixFromRecordId: prevReq.recordId, prefixCount: prefixLen } : {}),
        messages: deltaMessages,
        redactedCount
      });

      const writeRes = appendLines(resolved.filePath, lines, !existedBefore);
      if (writeRes.truncated) {
        return { ok: true, skipped: true, truncated: true, recordId: undefined, systemPromptSha: undefined, bytes: 0 };
      }
      if (wroteNewSystemPrompt && systemPromptSha) {
        knownShas.add(systemPromptSha);
      }
      setBoundedMap(
        lastRequestByTraceSession,
        traceSessionKey,
        { recordId: finalRecordId, mode: effectiveMode, fingerprints, redactedCounts: allRedactedCounts },
        MAX_CACHED_TRACES
      );
      const cleanParentSpan = cleanStr(parentSpanId);
      if (cleanParentSpan) setBoundedMap(recordIdByTurnSpan, cleanParentSpan, finalRecordId, MAX_CACHED_TURN_SPANS);

      return { ok: true, recordId: finalRecordId, systemPromptSha, bytes: writeRes.bytes };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), recordId: finalRecordId, systemPromptSha: undefined };
    }
  }

  function recordResponse({ recordId, traceId, sessionId, spanId, turnIndex, timestamp, provider, model, httpStatus, durationMs, stopReason, usage, message, toolResults, error } = {}) {
    if (effectiveMode === "off") return { ok: true, skipped: true, recordId };
    const resolved = resolveTraceFile(traceId);
    if (!resolved) return { ok: false, error: "invalid traceId", recordId };

    const finalRecordId = cleanStr(recordId) ?? generateRecordId();
    const ts = cleanStr(timestamp) ?? new Date().toISOString();

    try {
      const existedBefore = fs.existsSync(resolved.filePath);
      const extracted = extractResponseContent(message, msgCap);
      const extractedResults = extractToolResults(toolResults, msgCap);
      let redactedCount = 0;

      const thinkR = extracted.thinking ? redactText(extracted.thinking, effectiveMode) : { text: undefined, count: 0 };
      const textR = extracted.text ? redactText(extracted.text, effectiveMode) : { text: undefined, count: 0 };
      redactedCount += thinkR.count + textR.count;

      const toolCalls = extracted.toolCalls.map((tc) => {
        const r = redactText(tc.argumentsText, effectiveMode);
        redactedCount += r.count;
        return { ...tc, argumentsText: r.text };
      });
      const finalToolResults = extractedResults.map((tr) => {
        const r = redactText(tr.text, effectiveMode);
        redactedCount += r.count;
        return { ...tr, text: r.text };
      });

      const rawError = error !== undefined && error !== null && String(error).trim() ? String(error) : cleanStr(message?.errorMessage);
      const errR = rawError ? redactText(truncateText(rawError, msgCap), effectiveMode) : { text: undefined, count: 0 };
      redactedCount += errR.count;

      const resolvedProvider = cleanIdentity(provider) ?? cleanIdentity(message?.provider);
      const resolvedModel = cleanIdentity(model) ?? cleanIdentity(message?.model);
      const resolvedStop = cleanStr(stopReason) ?? cleanStr(message?.stopReason);
      const rawDur = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
        ? durationMs
        : typeof message?.durationMs === "number" && Number.isFinite(message.durationMs) && message.durationMs >= 0
          ? message.durationMs
          : undefined;
      const resolvedDur = rawDur !== undefined ? Math.round(rawDur) : undefined;
      const resolvedStatus = typeof httpStatus === "number" && Number.isFinite(httpStatus) ? Math.trunc(httpStatus) : undefined;
      const rawUsage = usage ?? message?.usage;
      const cleanUsage = isPlainObject(rawUsage) ? sanitizeJsonValue(rawUsage) : undefined;
      const resolvedUsage = isPlainObject(cleanUsage) && Object.keys(cleanUsage).length > 0 ? cleanUsage : undefined;

      const cleanSession = cleanStr(sessionId);
      const cleanSpan = cleanStr(spanId);
      const cleanTurn = typeof turnIndex === "number" && Number.isFinite(turnIndex) ? turnIndex : undefined;

      const entry = {
        v: 1,
        kind: "llm_response",
        recordId: finalRecordId,
        traceId: String(traceId).trim(),
        ...(cleanSession ? { sessionId: cleanSession } : {}),
        ...(cleanSpan ? { spanId: cleanSpan } : {}),
        ...(cleanTurn !== undefined ? { turnIndex: cleanTurn } : {}),
        timestamp: ts,
        mode: effectiveMode,
        ...(resolvedProvider ? { provider: resolvedProvider } : {}),
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(resolvedStatus !== undefined ? { httpStatus: resolvedStatus } : {}),
        ...(resolvedDur !== undefined ? { durationMs: resolvedDur } : {}),
        ...(resolvedStop ? { stopReason: resolvedStop } : {}),
        ...(resolvedUsage ? { usage: resolvedUsage } : {}),
        ...(thinkR.text ? { thinking: thinkR.text } : {}),
        ...(textR.text ? { text: textR.text } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(finalToolResults.length > 0 ? { toolResults: finalToolResults } : {}),
        ...(errR.text ? { error: errR.text } : {}),
        redactedCount
      };

      const writeRes = appendLines(resolved.filePath, [entry], !existedBefore);
      if (writeRes.truncated) {
        return { ok: true, skipped: true, truncated: true, recordId: finalRecordId, bytes: 0 };
      }
      return { ok: true, recordId: finalRecordId, bytes: writeRes.bytes };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), recordId: finalRecordId };
    }
  }

  return {
    dir: payloadsDir,
    mode: effectiveMode,
    maxDirBytes: byteLimit,
    maxFileBytes: singleFileLimit,
    maxFiles: fileLimit,
    maxMessageChars: msgCap,
    recordRequest,
    recordResponse,
    getRecordIdForTurnSpan(turnSpanId) {
      const clean = cleanStr(turnSpanId);
      return clean ? recordIdByTurnSpan.get(clean) : undefined;
    }
  };
}

function messagesMatchPrefix(a, b) {
  if (!a || !b || a.role !== b.role || (a.rawChars ?? 0) !== (b.rawChars ?? 0)) return false;
  if ((a.toolCallId ?? "") !== (b.toolCallId ?? "")) return false;
  if ((a.text ?? "").slice(0, 120) !== (b.text ?? "").slice(0, 120)) return false;
  if ((a.thinking ?? "").slice(0, 120) !== (b.thinking ?? "").slice(0, 120)) return false;
  return (Array.isArray(a.toolCalls) ? a.toolCalls.length : 0) === (Array.isArray(b.toolCalls) ? b.toolCalls.length : 0);
}

function computeNewMessageStartIndex(prevMessages, currMessages) {
  if (!Array.isArray(prevMessages) || !Array.isArray(currMessages) || prevMessages.length === 0) return 0;
  const limit = Math.min(prevMessages.length, currMessages.length);
  let idx = 0;
  while (idx < limit && messagesMatchPrefix(prevMessages[idx], currMessages[idx])) idx += 1;
  return idx;
}

function mergeResponseIntoExchange(exchange, res) {
  if (res.httpStatus !== undefined) exchange.httpStatus = res.httpStatus;
  if (res.durationMs !== undefined) exchange.durationMs = res.durationMs;
  if (res.stopReason) exchange.stopReason = res.stopReason;
  if (!exchange.provider && res.provider) exchange.provider = res.provider;
  if (!exchange.model && res.model) exchange.model = res.model;
  if (exchange.turnIndex === undefined && res.turnIndex !== undefined) exchange.turnIndex = res.turnIndex;
  if (!exchange.spanId && res.spanId) exchange.spanId = res.spanId;
  if (!exchange.sessionId && res.sessionId) exchange.sessionId = res.sessionId;

  const nextOut = {
    ...(exchange.output ?? {}),
    ...(res.thinking ? { thinking: res.thinking } : {}),
    ...(res.text ? { text: res.text } : {}),
    ...(Array.isArray(res.toolCalls) && res.toolCalls.length > 0 ? { toolCalls: res.toolCalls } : {}),
    ...(Array.isArray(res.toolResults) && res.toolResults.length > 0 ? { toolResults: res.toolResults } : {}),
    ...(res.usage ? { usage: res.usage } : {}),
    ...(res.error ? { error: res.error } : {})
  };
  if (!res.error && ((res.httpStatus !== undefined && res.httpStatus < 400) || (res.stopReason && res.stopReason !== "error"))) {
    delete nextOut.error;
  }
  if (Object.keys(nextOut).length > 0) exchange.output = nextOut;
  exchange._responseRedactedCount = (exchange._responseRedactedCount ?? 0) + (Number(res.redactedCount) || 0);
  exchange._hasResponse = true;
}

/**
 * 纯只读读取 `<dir>/payloads/<safeTraceId>.jsonl`，汇总去重后的 `systemPrompts`
 * 并按 `recordId`（回落 `spanId`/`turnIndex`）将请求与响应配对为有序 `exchanges` 列表。
 */
export function readTraceLlmPayloads({ dir, traceId, sessionId } = {}) {
  const cleanTraceId = String(traceId ?? "").trim();
  const empty = { found: false, traceId: cleanTraceId, systemPrompts: {}, exchanges: [] };
  const safe = safeTraceId(cleanTraceId);
  if (!dir || !safe) return empty;

  const payloadsDir = path.join(path.resolve(String(dir)), "payloads");
  const filePath = path.resolve(payloadsDir, `${safe}.jsonl`);
  const rel = path.relative(payloadsDir, filePath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(filePath)) return empty;

  let raw = "";
  try {
    const stat = fs.statSync(filePath);
    if (stat.size <= DEFAULT_MAX_READ_BYTES) {
      raw = fs.readFileSync(filePath, "utf8");
    } else {
      // 超大历史文件保护：仅读取头部（保留 system_prompt）与尾部安全窗口，防止主进程 OOM
      const headBudget = Math.min(4 * 1024 * 1024, Math.floor(DEFAULT_MAX_READ_BYTES / 4));
      const tailBudget = DEFAULT_MAX_READ_BYTES - headBudget;
      const fd = fs.openSync(filePath, "r");
      try {
        const headBuf = Buffer.alloc(headBudget);
        const headRead = fs.readSync(fd, headBuf, 0, headBudget, 0);
        const tailStart = Math.max(headRead, stat.size - tailBudget);
        const tailLen = stat.size - tailStart;
        const tailBuf = Buffer.alloc(tailLen);
        const tailRead = fs.readSync(fd, tailBuf, 0, tailLen, tailStart);
        const headText = headBuf.subarray(0, headRead).toString("utf8");
        const tailText = tailBuf.subarray(0, tailRead).toString("utf8");
        const headSafe = headText.slice(0, Math.max(0, headText.lastIndexOf("\n")));
        const firstNl = tailText.indexOf("\n");
        const tailSafe = firstNl >= 0 ? tailText.slice(firstNl + 1) : "";
        raw = `${headSafe}\n${tailSafe}`;
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    return empty;
  }

  const allSystemPrompts = {};
  let requests = [];
  let responses = [];
  let detectedMode;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try { entry = JSON.parse(trimmed); } catch { continue; }
    if (!isPlainObject(entry)) continue;
    if (typeof entry.mode === "string" && entry.mode) detectedMode = entry.mode;
    if (entry.kind === "system_prompt" && typeof entry.sha256 === "string" && entry.sha256) {
      allSystemPrompts[entry.sha256] = {
        sha256: entry.sha256,
        chars: Number(entry.chars ?? String(entry.text ?? "").length) || 0,
        text: String(entry.text ?? ""),
        redactedCount: Number(entry.redactedCount ?? 0) || 0
      };
    } else if (entry.kind === "llm_request") {
      requests.push(entry);
    } else if (entry.kind === "llm_response") {
      responses.push(entry);
    }
  }

  const cleanSession = cleanStr(sessionId);
  let filteredBySession = false;
  if (cleanSession) {
    const hasTagged = requests.some((r) => cleanStr(r.sessionId)) || responses.some((r) => cleanStr(r.sessionId));
    if (hasTagged) {
      filteredBySession = true;
      requests = requests.filter((r) => !r.sessionId || r.sessionId === cleanSession);
      responses = responses.filter((r) => !r.sessionId || r.sessionId === cleanSession);
    }
  }

  const exchanges = [];
  const byRecordId = new Map();
  const bySpanId = new Map();
  const byTurnIndex = new Map();

  for (const req of requests) {
    const recId = cleanStr(req.recordId) ?? generateRecordId();
    const rawMessages = Array.isArray(req.messages) ? req.messages : [];
    let inputMessages = rawMessages;
    const prefixFromId = cleanStr(req.prefixFromRecordId);
    const prefixCount = Number.isInteger(req.prefixCount) && req.prefixCount > 0 ? req.prefixCount : 0;
    if (prefixFromId && prefixCount > 0) {
      const baseExchange = byRecordId.get(prefixFromId);
      if (baseExchange && Array.isArray(baseExchange.inputMessages) && baseExchange.inputMessages.length >= prefixCount) {
        inputMessages = [...baseExchange.inputMessages.slice(0, prefixCount), ...rawMessages];
      }
    }
    const exchange = {
      recordId: recId,
      traceId: String(req.traceId ?? cleanTraceId),
      ...(req.sessionId ? { sessionId: req.sessionId } : {}),
      ...(req.spanId ? { spanId: req.spanId } : {}),
      ...(typeof req.turnIndex === "number" ? { turnIndex: req.turnIndex } : {}),
      timestamp: String(req.timestamp ?? ""),
      ...(req.provider ? { provider: req.provider } : {}),
      ...(req.model ? { model: req.model } : {}),
      mode: normalizeLocalLlmIoMode(req.mode ?? detectedMode),
      ...(req.systemPromptSha ? { systemPromptSha: req.systemPromptSha } : {}),
      systemPromptChars: Number(req.systemPromptChars ?? 0) || 0,
      messageCount: Number(req.messageCount ?? inputMessages.length) || 0,
      newMessageStartIndex: 0,
      totalChars: Number(req.totalChars ?? 0) || 0,
      toolCount: Number(req.toolCount ?? (Array.isArray(req.toolNames) ? req.toolNames.length : 0)) || 0,
      toolNames: Array.isArray(req.toolNames) ? req.toolNames : [],
      ...(isPlainObject(req.params) && Object.keys(req.params).length > 0 ? { params: req.params } : {}),
      inputMessages,
      _requestRedactedCount: Number(req.redactedCount ?? 0) || 0,
      _responseRedactedCount: 0,
      _hasResponse: false
    };
    exchanges.push(exchange);
    byRecordId.set(recId, exchange);
    if (req.spanId) {
      if (!bySpanId.has(req.spanId)) bySpanId.set(req.spanId, []);
      bySpanId.get(req.spanId).push(exchange);
    }
    if (typeof req.turnIndex === "number") {
      if (!byTurnIndex.has(req.turnIndex)) byTurnIndex.set(req.turnIndex, []);
      byTurnIndex.get(req.turnIndex).push(exchange);
    }
  }

  for (const res of responses) {
    let target = res.recordId ? byRecordId.get(res.recordId) : undefined;
    if (!target && res.spanId && bySpanId.has(res.spanId)) {
      const list = bySpanId.get(res.spanId);
      target = list.find((c) => !c._hasResponse) ?? list[list.length - 1];
    }
    if (!target && typeof res.turnIndex === "number" && byTurnIndex.has(res.turnIndex)) {
      const list = byTurnIndex.get(res.turnIndex);
      target = list.find((c) => !c._hasResponse) ?? list[list.length - 1];
    }
    if (target) {
      mergeResponseIntoExchange(target, res);
    } else {
      const orphanId = cleanStr(res.recordId) ?? generateRecordId();
      const orphan = {
        recordId: orphanId,
        traceId: String(res.traceId ?? cleanTraceId),
        ...(res.sessionId ? { sessionId: res.sessionId } : {}),
        ...(res.spanId ? { spanId: res.spanId } : {}),
        ...(typeof res.turnIndex === "number" ? { turnIndex: res.turnIndex } : {}),
        timestamp: String(res.timestamp ?? ""),
        ...(res.provider ? { provider: res.provider } : {}),
        ...(res.model ? { model: res.model } : {}),
        mode: normalizeLocalLlmIoMode(res.mode ?? detectedMode),
        systemPromptChars: 0,
        messageCount: 0,
        newMessageStartIndex: 0,
        totalChars: 0,
        toolCount: 0,
        toolNames: [],
        inputMessages: [],
        _requestRedactedCount: 0,
        _responseRedactedCount: 0,
        _hasResponse: false
      };
      mergeResponseIntoExchange(orphan, res);
      exchanges.push(orphan);
      byRecordId.set(orphanId, orphan);
    }
  }

  const finalExchanges = exchanges.map((ex, idx) => {
    const newMessageStartIndex = idx === 0 ? 0 : computeNewMessageStartIndex(exchanges[idx - 1].inputMessages, ex.inputMessages);
    // 仅统计本轮请求与响应脱敏次数，与 systemPrompts[sha].redactedCount 正交避免跨轮重复叠加
    const redactedCount = (ex._requestRedactedCount ?? 0) + (ex._responseRedactedCount ?? 0);
    const { _requestRedactedCount: _r1, _responseRedactedCount: _r2, _hasResponse: _r3, ...publicFields } = ex;
    return { ...publicFields, newMessageStartIndex, redactedCount };
  });

  const systemPrompts = filteredBySession
    ? Object.fromEntries(Object.entries(allSystemPrompts).filter(([sha]) => finalExchanges.some((ex) => ex.systemPromptSha === sha)))
    : allSystemPrompts;

  return {
    found: finalExchanges.length > 0 || Object.keys(systemPrompts).length > 0,
    traceId: cleanTraceId,
    filePath,
    ...(detectedMode ? { mode: detectedMode } : {}),
    systemPrompts,
    exchanges: finalExchanges
  };
}
