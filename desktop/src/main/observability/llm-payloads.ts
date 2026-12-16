import fs from "node:fs";
import path from "node:path";
import type {
  LocalLlmIoMode,
  TraceLlmExchange,
  TraceLlmExchangeOutput,
  TraceLlmPayloadMessage,
  TraceLlmPayloadsInput,
  TraceLlmPayloadsResult,
  TraceLlmPayloadToolCall,
  TraceLlmPayloadToolResult,
  TraceLlmSystemPromptRef,
  TraceTranscriptMessage,
  TraceTranscriptResult,
  TraceTranscriptToolCall,
  TraceTranscriptTurnOutput
} from "../../shared/protocol.js";
import { stripEquaxisControlBlocks } from "../../shared/session-naming.js";
import { importRepoModule } from "../paths.js";
import {
  resolveDesktopProjectConfigWritePath
} from "../settings/shared.js";
import {
  LLM_PAYLOAD_TIME_WINDOW_MS,
  type ObservabilityPkgModule,
  type EquaxisConfigPkgModule,
  type ObservabilityServiceContext,
  parseTimestampMs,
  globalConfigPathFromContext,
  readJsonObjectOrEmpty,
  normalizeLocalLlmIoMode,
  MAX_TRANSCRIPT_TEXT_CHARS,
  MAX_TRANSCRIPT_ARGS_CHARS,
  clipTranscriptText
} from "./shared.js";
import { verifyProjectTraceAuxiliaryAccess } from "./ownership.js";

function sanitizePayloadTraceId(rawTraceId: string): string {
  return String(rawTraceId ?? "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 128);
}

function normalizePayloadToolCalls(raw: unknown): TraceLlmPayloadToolCall[] {
  if (!Array.isArray(raw)) return [];
  const out: TraceLlmPayloadToolCall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, any>;
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "";
    if (!name) continue;
    let argumentsText = "";
    if (typeof rec.argumentsText === "string") {
      argumentsText = rec.argumentsText;
    } else if (typeof rec.arguments === "string") {
      argumentsText = rec.arguments;
    } else if (rec.arguments !== undefined) {
      try {
        argumentsText = JSON.stringify(rec.arguments);
      } catch {
        argumentsText = String(rec.arguments);
      }
    }
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : undefined;
    out.push({
      ...(id ? { id } : {}),
      name,
      argumentsText
    });
  }
  return out;
}

function normalizePayloadToolResults(raw: unknown): TraceLlmPayloadToolResult[] {
  if (!Array.isArray(raw)) return [];
  const out: TraceLlmPayloadToolResult[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, any>;
    const toolCallId =
      typeof rec.toolCallId === "string" && rec.toolCallId.trim() ? rec.toolCallId.trim() : undefined;
    const toolName =
      typeof rec.toolName === "string" && rec.toolName.trim() ? rec.toolName.trim() : undefined;
    const text = typeof rec.text === "string" ? rec.text : undefined;
    const isError = typeof rec.isError === "boolean" ? rec.isError : undefined;
    if (!toolCallId && !toolName && text === undefined && isError === undefined) continue;
    out.push({
      ...(toolCallId ? { toolCallId } : {}),
      ...(toolName ? { toolName } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(isError !== undefined ? { isError } : {})
    });
  }
  return out;
}

function normalizePayloadMessage(raw: Record<string, any>, fallbackIndex: number): TraceLlmPayloadMessage {
  const index =
    typeof raw.index === "number" && Number.isInteger(raw.index) && raw.index >= 0 ? raw.index : fallbackIndex;
  const role = typeof raw.role === "string" && raw.role.trim() ? raw.role.trim() : "unknown";
  const text = typeof raw.text === "string" && raw.text.length > 0 ? raw.text : undefined;
  const thinking = typeof raw.thinking === "string" && raw.thinking.length > 0 ? raw.thinking : undefined;
  const toolCalls = normalizePayloadToolCalls(raw.toolCalls);
  const toolCallId =
    typeof raw.toolCallId === "string" && raw.toolCallId.trim() ? raw.toolCallId.trim() : undefined;
  const toolName =
    typeof raw.toolName === "string" && raw.toolName.trim() ? raw.toolName.trim() : undefined;
  const computedChars =
    (text?.length ?? 0) +
    (thinking?.length ?? 0) +
    toolCalls.reduce((sum, tc) => sum + tc.name.length + tc.argumentsText.length, 0);
  const rawChars =
    typeof raw.rawChars === "number" && Number.isFinite(raw.rawChars) && raw.rawChars >= 0
      ? Math.round(raw.rawChars)
      : computedChars;

  return {
    index,
    role,
    ...(text !== undefined ? { text } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolName ? { toolName } : {}),
    rawChars
  };
}

function normalizePayloadOutput(raw: Record<string, any> | undefined): TraceLlmExchangeOutput | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const thinking = typeof raw.thinking === "string" && raw.thinking.length > 0 ? raw.thinking : undefined;
  const text = typeof raw.text === "string" && raw.text.length > 0 ? raw.text : undefined;
  const toolCalls = normalizePayloadToolCalls(raw.toolCalls);
  const toolResults = normalizePayloadToolResults(raw.toolResults);
  const usage =
    raw.usage && typeof raw.usage === "object" && !Array.isArray(raw.usage)
      ? ({ ...(raw.usage as Record<string, unknown>) } as TraceLlmExchangeOutput["usage"])
      : undefined;
  const error = typeof raw.error === "string" && raw.error.trim() ? raw.error.trim() : undefined;
  if (!thinking && !text && toolCalls.length === 0 && toolResults.length === 0 && !usage && !error) {
    return undefined;
  }
  return {
    ...(thinking !== undefined ? { thinking } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(toolResults.length > 0 ? { toolResults } : {}),
    ...(usage ? { usage } : {}),
    ...(error ? { error } : {})
  };
}

function mergePayloadOutputs(
  prev: TraceLlmExchangeOutput | undefined,
  next: TraceLlmExchangeOutput | undefined
): TraceLlmExchangeOutput | undefined {
  if (!prev) return next;
  if (!next) return prev;
  return {
    ...(next.thinking !== undefined ? { thinking: next.thinking } : prev.thinking !== undefined ? { thinking: prev.thinking } : {}),
    ...(next.text !== undefined ? { text: next.text } : prev.text !== undefined ? { text: prev.text } : {}),
    ...(next.toolCalls && next.toolCalls.length > 0
      ? { toolCalls: next.toolCalls }
      : prev.toolCalls && prev.toolCalls.length > 0
        ? { toolCalls: prev.toolCalls }
        : {}),
    ...(next.toolResults && next.toolResults.length > 0
      ? { toolResults: next.toolResults }
      : prev.toolResults && prev.toolResults.length > 0
        ? { toolResults: prev.toolResults }
        : {}),
    ...(next.usage ? { usage: next.usage } : prev.usage ? { usage: prev.usage } : {}),
    ...(next.error ? { error: next.error } : prev.error ? { error: prev.error } : {})
  };
}

function normalizeSystemPromptsMap(raw: unknown): Record<string, TraceLlmSystemPromptRef> {
  const out: Record<string, TraceLlmSystemPromptRef> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, val] of Object.entries(raw as Record<string, any>)) {
    if (!val || typeof val !== "object") continue;
    const sha256 =
      typeof val.sha256 === "string" && val.sha256.trim() ? val.sha256.trim() : key.trim();
    if (!sha256) continue;
    const text = typeof val.text === "string" ? val.text : "";
    const chars =
      typeof val.chars === "number" && Number.isFinite(val.chars) && val.chars >= 0
        ? Math.round(val.chars)
        : text.length;
    const redactedCount =
      typeof val.redactedCount === "number" && Number.isFinite(val.redactedCount) && val.redactedCount >= 0
        ? Math.round(val.redactedCount)
        : 0;
    const mode = typeof val.mode === "string" ? normalizeLocalLlmIoMode(val.mode, "redacted") : undefined;
    const timestamp = typeof val.timestamp === "string" && val.timestamp.trim() ? val.timestamp.trim() : undefined;
    out[sha256] = {
      sha256,
      chars,
      text,
      redactedCount,
      ...(mode ? { mode } : {}),
      ...(timestamp ? { timestamp } : {})
    };
  }
  return out;
}

function normalizeRawExchange(raw: Record<string, any>, fallbackIdx: number): TraceLlmExchange {
  const rawMsgs = Array.isArray(raw.inputMessages)
    ? raw.inputMessages
    : Array.isArray(raw.messages)
      ? raw.messages
      : [];
  const inputMessages: TraceLlmPayloadMessage[] = rawMsgs
    .filter((m): m is Record<string, any> => Boolean(m && typeof m === "object"))
    .map((m, idx) => normalizePayloadMessage(m, idx));

  const toolNames = Array.isArray(raw.toolNames)
    ? raw.toolNames.filter((n: unknown): n is string => typeof n === "string" && n.trim().length > 0).map((n: string) => n.trim())
    : [];
  const toolCount =
    typeof raw.toolCount === "number" && Number.isFinite(raw.toolCount) && raw.toolCount >= 0
      ? Math.round(raw.toolCount)
      : toolNames.length;
  const systemPromptSha =
    typeof raw.systemPromptSha === "string" && raw.systemPromptSha.trim() ? raw.systemPromptSha.trim() : undefined;
  const systemPromptChars =
    typeof raw.systemPromptChars === "number" && Number.isFinite(raw.systemPromptChars) && raw.systemPromptChars >= 0
      ? Math.round(raw.systemPromptChars)
      : 0;
  const messageCount =
    typeof raw.messageCount === "number" && Number.isFinite(raw.messageCount) && raw.messageCount >= 0
      ? Math.round(raw.messageCount)
      : inputMessages.length;
  const totalChars =
    typeof raw.totalChars === "number" && Number.isFinite(raw.totalChars) && raw.totalChars >= 0
      ? Math.round(raw.totalChars)
      : systemPromptChars + inputMessages.reduce((sum, m) => sum + m.rawChars, 0);
  const redactedCount =
    typeof raw.redactedCount === "number" && Number.isFinite(raw.redactedCount) && raw.redactedCount >= 0
      ? Math.round(raw.redactedCount)
      : 0;
  const outputSource =
    raw.output && typeof raw.output === "object" && !Array.isArray(raw.output)
      ? (raw.output as Record<string, any>)
      : raw.response && typeof raw.response === "object" && !Array.isArray(raw.response)
        ? (raw.response as Record<string, any>)
        : raw.kind !== "llm_request"
          ? raw
          : undefined;
  const output = normalizePayloadOutput(outputSource);
  const rawDurationMs = raw.durationMs ?? outputSource?.durationMs;
  const rawHttpStatus = raw.httpStatus ?? outputSource?.httpStatus;
  const rawStopReason = raw.stopReason ?? outputSource?.stopReason;
  const params =
    raw.params && typeof raw.params === "object" && !Array.isArray(raw.params)
      ? { ...(raw.params as Record<string, unknown>) }
      : undefined;

  return {
    recordId:
      typeof raw.recordId === "string" && raw.recordId.trim()
        ? raw.recordId.trim()
        : `llm-rec-${fallbackIdx + 1}`,
    ...(typeof raw.sessionId === "string" && raw.sessionId.trim() ? { sessionId: raw.sessionId.trim() } : {}),
    ...(typeof raw.spanId === "string" && raw.spanId.trim() ? { spanId: raw.spanId.trim() } : {}),
    ...(typeof raw.turnIndex === "number" && Number.isFinite(raw.turnIndex) ? { turnIndex: Math.round(raw.turnIndex) } : {}),
    timestamp: typeof raw.timestamp === "string" ? raw.timestamp : "",
    ...(typeof raw.provider === "string" && raw.provider.trim() ? { provider: raw.provider.trim() } : {}),
    ...(typeof raw.model === "string" && raw.model.trim() ? { model: raw.model.trim() } : {}),
    mode: normalizeLocalLlmIoMode(raw.mode, "redacted"),
    ...(typeof rawDurationMs === "number" && Number.isFinite(rawDurationMs) && rawDurationMs >= 0
      ? { durationMs: Math.round(rawDurationMs) }
      : {}),
    ...(typeof rawHttpStatus === "number" && Number.isFinite(rawHttpStatus) ? { httpStatus: Math.round(rawHttpStatus) } : {}),
    ...(typeof rawStopReason === "string" && rawStopReason.trim() ? { stopReason: rawStopReason.trim() } : {}),
    ...(systemPromptSha ? { systemPromptSha } : {}),
    systemPromptChars,
    messageCount,
    newMessageStartIndex: 0,
    totalChars,
    toolCount,
    toolNames,
    ...(params && Object.keys(params).length > 0 ? { params } : {}),
    inputMessages,
    ...(output ? { output } : {}),
    redactedCount
  };
}

function readTraceLlmPayloadsFallback(
  telemetryDir: string,
  traceId: string,
  sessionId?: string
): {
  found: boolean;
  traceId: string;
  mode?: LocalLlmIoMode;
  systemPrompts: Record<string, TraceLlmSystemPromptRef>;
  exchanges: TraceLlmExchange[];
} {
  const safeTraceId = sanitizePayloadTraceId(traceId);
  if (!safeTraceId) {
    return { found: false, traceId, systemPrompts: {}, exchanges: [] };
  }
  const payloadsDir = path.resolve(telemetryDir, "payloads");
  const filePath = path.resolve(payloadsDir, `${safeTraceId}.jsonl`);
  const rel = path.relative(payloadsDir, filePath);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { found: false, traceId, systemPrompts: {}, exchanges: [] };
  }
  if (!fs.existsSync(filePath)) {
    return { found: false, traceId, systemPrompts: {}, exchanges: [] };
  }

  let rawText = "";
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch {
    return { found: false, traceId, systemPrompts: {}, exchanges: [] };
  }

  const systemPrompts: Record<string, TraceLlmSystemPromptRef> = {};
  const exchanges: TraceLlmExchange[] = [];
  const byRecordId = new Map<string, TraceLlmExchange>();
  let detectedMode: LocalLlmIoMode | undefined;

  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row: Record<string, any>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      row = parsed as Record<string, any>;
    } catch {
      continue;
    }

    if (!detectedMode && typeof row.mode === "string") {
      detectedMode = normalizeLocalLlmIoMode(row.mode, "redacted");
    }

    if (row.kind === "system_prompt") {
      const sha256 = typeof row.sha256 === "string" && row.sha256.trim() ? row.sha256.trim() : "";
      if (!sha256) continue;
      const text = typeof row.text === "string" ? row.text : "";
      systemPrompts[sha256] = {
        sha256,
        chars:
          typeof row.chars === "number" && Number.isFinite(row.chars) && row.chars >= 0
            ? Math.round(row.chars)
            : text.length,
        text,
        redactedCount:
          typeof row.redactedCount === "number" && Number.isFinite(row.redactedCount) && row.redactedCount >= 0
            ? Math.round(row.redactedCount)
            : 0,
        ...(typeof row.mode === "string" ? { mode: normalizeLocalLlmIoMode(row.mode, "redacted") } : {}),
        ...(typeof row.timestamp === "string" && row.timestamp.trim() ? { timestamp: row.timestamp.trim() } : {})
      };
      continue;
    }

    if (row.kind === "llm_request") {
      const ex = normalizeRawExchange(row, exchanges.length);
      exchanges.push(ex);
      byRecordId.set(ex.recordId, ex);
      continue;
    }

    if (row.kind === "llm_response") {
      const recId = typeof row.recordId === "string" && row.recordId.trim() ? row.recordId.trim() : "";
      const spanId = typeof row.spanId === "string" && row.spanId.trim() ? row.spanId.trim() : "";
      const rowTurn = typeof row.turnIndex === "number" && Number.isFinite(row.turnIndex) ? Math.round(row.turnIndex) : undefined;
      const rowSession = typeof row.sessionId === "string" && row.sessionId.trim() ? row.sessionId.trim() : undefined;

      let target: TraceLlmExchange | undefined = recId ? byRecordId.get(recId) : undefined;
      if (!target && spanId) {
        for (let i = exchanges.length - 1; i >= 0; i -= 1) {
          if (exchanges[i].spanId === spanId) {
            target = exchanges[i];
            break;
          }
        }
      }
      if (!target && rowTurn !== undefined) {
        for (let i = exchanges.length - 1; i >= 0; i -= 1) {
          const cand = exchanges[i];
          if (cand.turnIndex === rowTurn && (!rowSession || !cand.sessionId || cand.sessionId === rowSession)) {
            target = cand;
            break;
          }
        }
      }
      if (!target) {
        for (let i = exchanges.length - 1; i >= 0; i -= 1) {
          const cand = exchanges[i];
          if (!cand.output && (!rowSession || !cand.sessionId || cand.sessionId === rowSession)) {
            target = cand;
            break;
          }
        }
      }

      const respOutput = normalizePayloadOutput(row);
      const respRedacted =
        typeof row.redactedCount === "number" && Number.isFinite(row.redactedCount) && row.redactedCount >= 0
          ? Math.round(row.redactedCount)
          : 0;

      if (target) {
        if (typeof row.httpStatus === "number" && Number.isFinite(row.httpStatus)) {
          target.httpStatus = Math.round(row.httpStatus);
        }
        if (typeof row.durationMs === "number" && Number.isFinite(row.durationMs) && row.durationMs >= 0) {
          target.durationMs = Math.round(row.durationMs);
        }
        if (typeof row.stopReason === "string" && row.stopReason.trim()) {
          target.stopReason = row.stopReason.trim();
        }
        if (!target.provider && typeof row.provider === "string" && row.provider.trim()) {
          target.provider = row.provider.trim();
        }
        if (!target.model && typeof row.model === "string" && row.model.trim()) {
          target.model = row.model.trim();
        }
        if (!target.sessionId && rowSession) {
          target.sessionId = rowSession;
        }
        const mergedOutput = mergePayloadOutputs(target.output, respOutput);
        if (mergedOutput) target.output = mergedOutput;
        target.redactedCount += respRedacted;
      } else {
        const orphan = normalizeRawExchange(
          {
            ...row,
            recordId: recId || `llm-resp-${exchanges.length + 1}`,
            inputMessages: [],
            output: respOutput
          },
          exchanges.length
        );
        exchanges.push(orphan);
        byRecordId.set(orphan.recordId, orphan);
      }
    }
  }

  let filtered = exchanges;
  const targetSession = typeof sessionId === "string" ? sessionId.trim() : "";
  if (targetSession) {
    const anyHasSession = exchanges.some((ex) => Boolean(ex.sessionId));
    if (anyHasSession) {
      filtered = exchanges.filter((ex) => ex.sessionId === targetSession);
    }
  }

  return {
    found: filtered.length > 0,
    traceId,
    ...(detectedMode ? { mode: detectedMode } : {}),
    systemPrompts,
    exchanges: filtered
  };
}

function payloadMessagesMatchPrefix(
  a: TraceLlmPayloadMessage,
  b: TraceLlmPayloadMessage
): boolean {
  if ((a.role ?? "") !== (b.role ?? "")) return false;
  if ((a.toolCallId ?? "") !== (b.toolCallId ?? "")) return false;
  if ((a.toolName ?? "") !== (b.toolName ?? "")) return false;

  const aText = a.text ?? "";
  const bText = b.text ?? "";
  if (aText.length !== bText.length || aText.slice(0, 120) !== bText.slice(0, 120)) {
    return false;
  }

  const aThink = a.thinking ?? "";
  const bThink = b.thinking ?? "";
  if (aThink.length !== bThink.length || aThink.slice(0, 120) !== bThink.slice(0, 120)) {
    return false;
  }

  const aCalls = a.toolCalls ?? [];
  const bCalls = b.toolCalls ?? [];
  if (aCalls.length !== bCalls.length) return false;
  for (let i = 0; i < aCalls.length; i += 1) {
    const ca = aCalls[i];
    const cb = bCalls[i];
    if ((ca.id ?? "") !== (cb.id ?? "")) return false;
    if ((ca.name ?? "") !== (cb.name ?? "")) return false;
    const argsA = ca.argumentsText ?? "";
    const argsB = cb.argumentsText ?? "";
    if (argsA.length !== argsB.length || argsA.slice(0, 120) !== argsB.slice(0, 120)) {
      return false;
    }
  }

  if (a.rawChars > 0 && b.rawChars > 0 && a.rawChars !== b.rawChars) {
    return false;
  }
  return true;
}

/**
 * 纯函数比较相邻两轮模型请求的输入消息前缀（角色、工具标识、内容长度与前 120 字符），返回本轮新增消息起始下标。
 */
export function computeNewMessageStartIndex(
  prevMessages: TraceLlmPayloadMessage[],
  currMessages: TraceLlmPayloadMessage[]
): number {
  const limit = Math.min(prevMessages.length, currMessages.length);
  let idx = 0;
  while (idx < limit && payloadMessagesMatchPrefix(prevMessages[idx], currMessages[idx])) {
    idx += 1;
  }
  return idx;
}

function filterExchangesByTimeWindow(
  exchanges: TraceLlmExchange[],
  startedAt?: string,
  endedAt?: string
): TraceLlmExchange[] {
  if (exchanges.length === 0) return exchanges;
  const startMs = parseTimestampMs(startedAt);
  const endMs = parseTimestampMs(endedAt);
  if (startMs <= 0 && endMs <= 0) return exchanges;
  const winStart = (startMs > 0 ? startMs : endMs) - LLM_PAYLOAD_TIME_WINDOW_MS;
  const winEnd = Math.max(endMs > 0 ? endMs : startMs, startMs > 0 ? startMs : endMs) + LLM_PAYLOAD_TIME_WINDOW_MS;
  return exchanges.filter((ex) => {
    const tsMs = parseTimestampMs(ex.timestamp);
    return tsMs > 0 && tsMs >= winStart && tsMs <= winEnd;
  });
}

export function buildTranscriptFromLlmPayloads(
  payloads: TraceLlmPayloadsResult,
  opts: { sessionId?: string; objective?: string }
): TraceTranscriptResult {
  const sessionId = String(opts.sessionId ?? "");
  if (!payloads.found || payloads.exchanges.length === 0) {
    return { found: false, sessionId, messages: [], toolIoByCallId: {} };
  }

  const targetObj = String(opts.objective ?? "").trim();
  const cleanUserText = (raw: string | undefined): string => {
    if (!raw) return "";
    const trimmed = raw.trim();
    if (!trimmed) return "";
    return trimmed.includes("<equaxis_") ? stripEquaxisControlBlocks(trimmed) || trimmed : trimmed;
  };

  let userPrompt = "";
  const firstUserMsgs = payloads.exchanges[0].inputMessages
    .filter((m) => m.role === "user" && Boolean(m.text?.trim()))
    .map((m) => cleanUserText(m.text))
    .filter(Boolean);
  if (targetObj) {
    for (let i = firstUserMsgs.length - 1; i >= 0; i -= 1) {
      const candidate = firstUserMsgs[i];
      if (
        candidate === targetObj ||
        candidate.startsWith(targetObj) ||
        targetObj.startsWith(candidate.slice(0, 60))
      ) {
        userPrompt = candidate;
        break;
      }
    }
  }
  if (!userPrompt && firstUserMsgs.length > 0) {
    userPrompt = firstUserMsgs[firstUserMsgs.length - 1];
  }
  if (!userPrompt) {
    for (const ex of payloads.exchanges) {
      const foundUser = ex.inputMessages.find((m) => m.role === "user" && Boolean(m.text?.trim()));
      if (foundUser?.text) {
        userPrompt = cleanUserText(foundUser.text);
        if (userPrompt) break;
      }
    }
  }

  const toolIoByCallId: TraceTranscriptResult["toolIoByCallId"] = {};
  for (let i = 0; i < payloads.exchanges.length; i += 1) {
    const ex = payloads.exchanges[i];
    for (const tc of ex.output?.toolCalls ?? []) {
      if (!tc.id) continue;
      toolIoByCallId[tc.id] = {
        ...(toolIoByCallId[tc.id] ?? {}),
        argumentsText: clipTranscriptText(tc.argumentsText, MAX_TRANSCRIPT_ARGS_CHARS)
      };
    }
    for (const tr of ex.output?.toolResults ?? []) {
      if (!tr.toolCallId) continue;
      toolIoByCallId[tr.toolCallId] = {
        ...(toolIoByCallId[tr.toolCallId] ?? {}),
        resultText: clipTranscriptText(tr.text ?? "", MAX_TRANSCRIPT_TEXT_CHARS),
        isError: Boolean(tr.isError)
      };
    }
    if (i > 0) {
      const deltaMsgs = ex.inputMessages.slice(ex.newMessageStartIndex);
      for (const msg of deltaMsgs) {
        if (msg.toolCalls) {
          for (const tc of msg.toolCalls) {
            if (!tc.id) continue;
            if (!toolIoByCallId[tc.id]?.argumentsText) {
              toolIoByCallId[tc.id] = {
                ...(toolIoByCallId[tc.id] ?? {}),
                argumentsText: clipTranscriptText(tc.argumentsText, MAX_TRANSCRIPT_ARGS_CHARS)
              };
            }
          }
        }
        if ((msg.role === "toolResult" || msg.role === "tool") && msg.toolCallId) {
          if (toolIoByCallId[msg.toolCallId]?.resultText === undefined) {
            toolIoByCallId[msg.toolCallId] = {
              ...(toolIoByCallId[msg.toolCallId] ?? {}),
              resultText: clipTranscriptText(msg.text ?? "", MAX_TRANSCRIPT_TEXT_CHARS)
            };
          }
        }
      }
    }
  }

  const messages: TraceTranscriptMessage[] = [];
  const turnOutputs: TraceTranscriptTurnOutput[] = [];
  if (userPrompt) {
    messages.push({
      id: "payload-user-0",
      role: "user",
      timestamp: payloads.exchanges[0].timestamp,
      text: clipTranscriptText(userPrompt, MAX_TRANSCRIPT_TEXT_CHARS)
    });
  }

  let finalReply: string | undefined;
  for (let i = 0; i < payloads.exchanges.length; i += 1) {
    const ex = payloads.exchanges[i];
    if (i > 0) {
      const deltaMsgs = ex.inputMessages.slice(ex.newMessageStartIndex);
      for (let j = 0; j < deltaMsgs.length; j += 1) {
        const dm = deltaMsgs[j];
        if (dm.role === "user" && dm.text?.trim()) {
          const cleaned = cleanUserText(dm.text);
          if (cleaned) {
            messages.push({
              id: `${ex.recordId}-u-${j}`,
              role: "user",
              timestamp: ex.timestamp,
              text: clipTranscriptText(cleaned, MAX_TRANSCRIPT_TEXT_CHARS)
            });
          }
        }
      }
    }

    const out = ex.output;
    if (out) {
      const modelLabel = ex.provider && ex.model ? `${ex.provider}/${ex.model}` : ex.model || ex.provider;
      const clippedText = out.text ? clipTranscriptText(out.text, MAX_TRANSCRIPT_TEXT_CHARS) : undefined;
      const clippedThinking = out.thinking ? clipTranscriptText(out.thinking, MAX_TRANSCRIPT_TEXT_CHARS) : undefined;
      if (clippedText) finalReply = clippedText;

      const mappedToolCalls: TraceTranscriptToolCall[] = (out.toolCalls ?? []).map((tc, tcIdx) => {
        const id = tc.id || `${ex.recordId}-tc-${tcIdx + 1}`;
        const io = toolIoByCallId[id];
        return {
          id,
          name: tc.name,
          argumentsText: clipTranscriptText(tc.argumentsText, MAX_TRANSCRIPT_ARGS_CHARS),
          ...(io?.resultText !== undefined ? { resultText: io.resultText } : {}),
          ...(io?.isError !== undefined ? { isError: io.isError } : {})
        };
      });

      if (clippedText || clippedThinking || mappedToolCalls.length > 0) {
        messages.push({
          id: ex.recordId || `payload-assistant-${i}`,
          role: "assistant",
          timestamp: ex.timestamp,
          ...(clippedText ? { text: clippedText } : {}),
          ...(clippedThinking ? { thinking: clippedThinking } : {}),
          ...(mappedToolCalls.length > 0 ? { toolCalls: mappedToolCalls } : {}),
          ...(modelLabel ? { model: modelLabel } : {})
        });
      }

      turnOutputs.push({
        turnIndex: typeof ex.turnIndex === "number" ? ex.turnIndex : i,
        timestamp: ex.timestamp,
        entryId: ex.recordId,
        ...(clippedThinking ? { thinking: clippedThinking } : {}),
        ...(clippedText ? { text: clippedText } : {}),
        ...(modelLabel ? { model: modelLabel } : {}),
        toolCallIds: mappedToolCalls.map((tc) => tc.id).filter(Boolean)
      });

      if (out.toolResults && out.toolResults.length > 0) {
        for (let rIdx = 0; rIdx < out.toolResults.length; rIdx += 1) {
          const tr = out.toolResults[rIdx];
          messages.push({
            id: `${ex.recordId}-tr-${rIdx}`,
            role: "toolResult",
            timestamp: ex.timestamp,
            ...(tr.text !== undefined ? { text: clipTranscriptText(tr.text, MAX_TRANSCRIPT_TEXT_CHARS) } : {}),
            ...(tr.toolCallId ? { toolCallId: tr.toolCallId } : {}),
            ...(tr.toolName ? { toolName: tr.toolName } : {}),
            isError: Boolean(tr.isError)
          });
        }
      } else if (i + 1 < payloads.exchanges.length) {
        const nextEx = payloads.exchanges[i + 1];
        const nextDelta = nextEx.inputMessages.slice(nextEx.newMessageStartIndex);
        let trIdx = 0;
        for (const dm of nextDelta) {
          if (dm.role !== "toolResult" && dm.role !== "tool") continue;
          messages.push({
            id: `${ex.recordId}-tr-next-${trIdx}`,
            role: "toolResult",
            timestamp: nextEx.timestamp,
            ...(dm.text !== undefined ? { text: clipTranscriptText(dm.text, MAX_TRANSCRIPT_TEXT_CHARS) } : {}),
            ...(dm.toolCallId ? { toolCallId: dm.toolCallId } : {}),
            ...(dm.toolName ? { toolName: dm.toolName } : {}),
            isError: false
          });
          trIdx += 1;
        }
      }
    }
  }

  return {
    found: true,
    sessionId,
    source: "llm-payload",
    matchMode: "llm-payload",
    ...(userPrompt ? { userPrompt: clipTranscriptText(userPrompt, MAX_TRANSCRIPT_TEXT_CHARS) } : {}),
    ...(finalReply ? { finalReply } : {}),
    messages,
    ...(turnOutputs.length > 0 ? { turnOutputs } : {}),
    toolIoByCallId
  };
}

/**
 * 按需只读加载指定 Trace 的本机每轮模型完整输入输出（`telemetry/payloads/<traceId>.jsonl`），
 * 尊重 `observability.localContentLink` 隐私策略，支持多轮时间窗切片与相邻轮次新增消息下标标注。
 */
export async function getTraceLlmPayloads(
  ctx: ObservabilityServiceContext,
  params: TraceLlmPayloadsInput
): Promise<TraceLlmPayloadsResult> {
  const resolvedCwd = path.resolve(params.cwd);
  const env = ctx.env ?? process.env;
  const rawTraceId = String(params.traceId ?? "").trim();
  if (
    !rawTraceId ||
    rawTraceId.includes("/") ||
    rawTraceId.includes("\\") ||
    rawTraceId.includes("..") ||
    rawTraceId.includes("\0")
  ) {
    return { found: false, traceId: rawTraceId, systemPrompts: {}, exchanges: [] };
  }
  const lookupTraceId = rawTraceId.replace(/#\d+$/, "");
  const sessionId = typeof params.sessionId === "string" && params.sessionId.trim() ? params.sessionId.trim() : undefined;

  let effectiveObsCfg: Record<string, any> = {};
  try {
    const configMod = await importRepoModule<EquaxisConfigPkgModule>("src/equaxis-config.mjs", ctx.repoRoot);
    const layers = configMod.loadEquaxisConfigLayers(resolvedCwd, {
      globalConfigPath: globalConfigPathFromContext(ctx)
    });
    effectiveObsCfg = layers.effective?.observability ?? {};
  } catch {
    try {
      const globalRaw = readJsonObjectOrEmpty(globalConfigPathFromContext(ctx));
      const projectRaw = readJsonObjectOrEmpty(resolveDesktopProjectConfigWritePath(resolvedCwd, "equaxis.json"));
      effectiveObsCfg = {
        ...(globalRaw.observability && typeof globalRaw.observability === "object" ? globalRaw.observability : {}),
        ...(projectRaw.observability && typeof projectRaw.observability === "object" ? projectRaw.observability : {})
      };
    } catch {
      // catch-ok: ignore fallback error
    }
  }

  if (effectiveObsCfg.localContentLink === false) {
    return {
      found: false,
      disabledByPolicy: true,
      traceId: rawTraceId,
      systemPrompts: {},
      exchanges: []
    };
  }

  const obsMod = await importRepoModule<ObservabilityPkgModule>("packages/observability/index.mjs", ctx.repoRoot);
  const access = verifyProjectTraceAuxiliaryAccess({
    cwd: resolvedCwd,
    obsCfg: effectiveObsCfg,
    obsMod,
    env,
    traceId: lookupTraceId,
    sessionId
  });
  if (!access.allowed) {
    return {
      found: false,
      traceId: rawTraceId,
      systemPrompts: {},
      exchanges: []
    };
  }

  const targetDir = access.telemetryDir;

  let allSystemPrompts: Record<string, TraceLlmSystemPromptRef> = {};
  let rawExchanges: TraceLlmExchange[] = [];
  let rawMode: LocalLlmIoMode | undefined;

  if (typeof obsMod.readTraceLlmPayloads === "function") {
    const coreResult = obsMod.readTraceLlmPayloads({
      dir: targetDir,
      traceId: lookupTraceId,
      ...(sessionId ? { sessionId } : {})
    });
    if (coreResult && typeof coreResult === "object") {
      if (typeof coreResult.mode === "string") {
        rawMode = normalizeLocalLlmIoMode(coreResult.mode, "redacted");
      }
      allSystemPrompts = normalizeSystemPromptsMap(coreResult.systemPrompts);
      if (Array.isArray(coreResult.exchanges)) {
        rawExchanges = coreResult.exchanges
          .filter((item): item is Record<string, any> => Boolean(item && typeof item === "object"))
          .map((item, idx) => normalizeRawExchange(item, idx));
      }
    }
  } else {
    const fallbackResult = readTraceLlmPayloadsFallback(targetDir, lookupTraceId, sessionId);
    rawMode = fallbackResult.mode;
    allSystemPrompts = fallbackResult.systemPrompts;
    rawExchanges = fallbackResult.exchanges;
  }

  if (access.isSharedDir && !sessionId && rawExchanges.length > 0) {
    rawExchanges = rawExchanges.filter((ex) => {
      if (!ex.sessionId) return true;
      const sessState = access.sessionMap.get(ex.sessionId);
      return Boolean(sessState && sessState.status === "unique" && sessState.cwdNorm === access.targetCwdNorm);
    });
  }

  if (rawExchanges.length === 0) {
    return {
      found: false,
      traceId: rawTraceId,
      ...(rawMode ? { mode: rawMode } : {}),
      systemPrompts: {},
      exchanges: []
    };
  }

  const slicedExchanges = filterExchangesByTimeWindow(rawExchanges, params.startedAt, params.endedAt);
  if (slicedExchanges.length === 0) {
    return {
      found: false,
      traceId: rawTraceId,
      ...(rawMode ? { mode: rawMode } : {}),
      systemPrompts: {},
      exchanges: []
    };
  }

  const referencedShas = new Set<string>();
  for (const ex of slicedExchanges) {
    if (ex.systemPromptSha) referencedShas.add(ex.systemPromptSha);
  }
  const systemPrompts: Record<string, TraceLlmSystemPromptRef> = {};
  if (referencedShas.size > 0) {
    for (const sha of referencedShas) {
      if (allSystemPrompts[sha]) {
        systemPrompts[sha] = allSystemPrompts[sha];
      }
    }
  } else {
    Object.assign(systemPrompts, allSystemPrompts);
  }

  const annotatedExchanges: TraceLlmExchange[] = slicedExchanges.map((ex, idx) => {
    const spChars =
      ex.systemPromptChars > 0
        ? ex.systemPromptChars
        : ex.systemPromptSha && systemPrompts[ex.systemPromptSha]
          ? systemPrompts[ex.systemPromptSha].chars
          : 0;
    return {
      ...ex,
      systemPromptChars: spChars,
      newMessageStartIndex:
        idx === 0
          ? 0
          : computeNewMessageStartIndex(
              slicedExchanges[idx - 1].inputMessages,
              ex.inputMessages
            )
    };
  });

  return {
    found: true,
    traceId: rawTraceId,
    mode: rawMode ?? annotatedExchanges[0]?.mode ?? "redacted",
    systemPrompts,
    exchanges: annotatedExchanges
  };
}
