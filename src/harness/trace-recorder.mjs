import { createEvalEvent } from "../eval-loop.mjs";
import { createToolOutcome, riskMetadataFromPolicy } from "../tool-contract.mjs";
import { RotatingJsonlTrace, redactTraceValue } from "../trace-store.mjs";

const MUTATION_CONTENT_KEYS = new Set(["content", "oldText", "newText", "edits"]);

export function capabilityForTool(toolName) {
  if (toolName === "read") return "repo-inspect";
  if (toolName === "write" || toolName === "edit") return "code-edit";
  if (toolName === "bash") return "command-execution";
  if (toolName === "web_crawl" || toolName === "search" || toolName === "scrape" || toolName === "crawl") return "web-research";
  if (toolName === "tool_search" || toolName === "tool_schedule") return "tool-orchestration";
  if (toolName === "advisor_consult") return "advisor-review";
  if (toolName === "lsp_probe") return "language-protocol";
  if (toolName === "dap_probe") return "debug-protocol";
  if (toolName === "memory_search" || toolName === "recall" || toolName === "memory_query_entity") return "memory-recall";
  if (toolName === "memory_remember" || toolName === "retain" || toolName === "memory_add_fact" || toolName === "learn" || toolName === "memory_edit") return "memory-write";
  if (toolName === "acp_delegate" || toolName === "workflow") return "subagent-orchestration";
  return "unlabeled";
}

/**
 * 构造脱敏工具输入摘要：
 * - 绝不落盘 write / edit / read 正文（content / oldText / newText / edits）
 * - 命中 redact 时仅保留参数键名
 * - bash 命令截断至 800 字符并经过密钥脱敏
 */
export function compactToolInput(eventOrToolName, maybeInputOrRedact, maybeRedact) {
  const isEventObj = Boolean(eventOrToolName && typeof eventOrToolName === "object");
  const toolName = isEventObj ? String(eventOrToolName.toolName ?? "") : String(eventOrToolName ?? "");
  const rawInput = isEventObj ? eventOrToolName.input : maybeInputOrRedact;
  const redact = isEventObj ? Boolean(maybeInputOrRedact) : Boolean(maybeRedact);

  const input = rawInput && typeof rawInput === "object" ? rawInput : {};
  if (redact) return { redacted: true, keys: Object.keys(input) };
  if (toolName === "bash") {
    return { command: redactTraceValue(String(input.command ?? "").slice(0, 800)) };
  }
  if (toolName === "write" || toolName === "edit" || toolName === "read") {
    return { path: String(input.path ?? ""), keys: Object.keys(input) };
  }
  return { keys: Object.keys(input) };
}

function stripWriteEditBodies(value, toolName = "") {
  if (Array.isArray(value)) return value.map((item) => stripWriteEditBodies(item, toolName));
  if (!value || typeof value !== "object") return value;

  const currentTool = typeof value.toolName === "string" ? value.toolName : toolName;
  const isFileTool = currentTool === "write" || currentTool === "edit";
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (isFileTool && MUTATION_CONTENT_KEYS.has(key)) continue;
    if ((key === "input" || key === "arguments") && isFileTool && child && typeof child === "object") {
      result[key] = compactToolInput(currentTool, child, Boolean(child.redacted));
      continue;
    }
    result[key] = stripWriteEditBodies(child, currentTool);
  }
  return result;
}

export function sanitizeTracePayload(payload) {
  return redactTraceValue(stripWriteEditBodies(payload ?? {}));
}

export function buildEvalSnapshot(state) {
  const attempted = state.toolCalls + state.blockedCalls;
  return {
    attemptedCalls: attempted,
    executedCalls: state.toolCalls,
    blockedCalls: state.blockedCalls,
    approvedCalls: state.approvedCalls,
    failedCalls: state.failedCalls,
    failureRate: state.toolCalls === 0 ? 0 : Number((state.failedCalls / state.toolCalls).toFixed(4)),
    guardrailRate: attempted === 0 ? 0 : Number((state.blockedCalls / attempted).toFixed(4))
  };
}

export function redactConfigForDump(config) {
  const cloned = JSON.parse(JSON.stringify(config ?? {}));
  const visit = (obj) => {
    for (const key of Object.keys(obj)) {
      const value = obj[key];
      if (/key|secret|token|password|apiKey/i.test(key) && typeof value === "string") {
        obj[key] = value ? "***" : "";
      } else if (value && typeof value === "object") {
        visit(value);
      }
    }
  };
  visit(cloned);
  return cloned;
}

export function createHarnessTraceRecorder(options = {}) {
  const traceService = options.traceService;
  const standaloneStore = !traceService && options.traceFile
    ? new RotatingJsonlTrace(options.traceFile, {
        maxFileBytes: options.maxFileBytes,
        maxFiles: options.maxFiles
      })
    : null;

  function record(ctx, event, data = {}, state = undefined) {
    const payload = sanitizeTracePayload({
      ...(state ? { mode: state.mode, phase: state.phase } : {}),
      ...data
    });
    if (traceService) {
      return traceService.record(ctx, event, payload);
    }
    if (standaloneStore) {
      standaloneStore.append({
        timestamp: new Date().toISOString(),
        sessionId: ctx?.sessionManager?.getSessionId?.(),
        source: "reliability",
        event,
        ...payload
      });
      return true;
    }
    return false;
  }

  function recordToolResult({ ctx, state, call, event, evalCfg = {}, activeModel = { provider: "unknown", id: "unknown" } }) {
    const latencyMs = call ? Number((performance.now() - call.startedAt).toFixed(2)) : undefined;
    const capability = call?.capability ?? capabilityForTool(event.toolName);
    const evalEvent = createEvalEvent({
      provider: activeModel.provider,
      modelId: activeModel.id,
      toolName: event.toolName,
      capability,
      outcome: event.isError ? "failure" : "success",
      errorCode: event.isError ? "TOOL_ERROR" : null,
      latencyMs,
      traceId: event.toolCallId,
      cohort: evalCfg.cohort ?? undefined,
      version: evalCfg.versionId ? { kind: "policy", id: evalCfg.versionId } : undefined
    });
    record(ctx, "eval_outcome_recorded", evalEvent, state);
    record(ctx, "tool_result", {
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      risk: call?.risk ?? "unknown",
      capability,
      isError: event.isError,
      latencyMs,
      outcomeContract: createToolOutcome({
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        ok: !event.isError,
        error: event.isError ? "TOOL_ERROR" : null,
        retryable: false,
        evidence: call?.reason ? { risk: call.risk, reason: call.reason } : null
      }),
      riskMetadata: riskMetadataFromPolicy(call ? { risk: call.risk, reason: call.reason, approval: false } : undefined)
    }, state);
  }

  function recordPendingDropped({ ctx, state, pending }) {
    for (const [toolCallId, call] of pending) {
      record(ctx, "tool_pending_dropped", {
        toolCallId,
        toolName: call.toolName,
        risk: call.risk,
        reason: "no tool_result before turn end"
      }, state);
    }
    pending.clear();
  }

  return {
    record,
    recordToolResult,
    recordPendingDropped
  };
}
