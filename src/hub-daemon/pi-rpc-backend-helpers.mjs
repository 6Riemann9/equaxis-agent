/**
 * Hub Pi RPC 会话后端的无状态纯辅助函数模块（零循环依赖）。
 * 负责结构化审批匹配/策略判定、工具结束载荷、压缩/重试与助手轮次用量事件组装。
 */

import { shouldRequestPlanConfirmation } from "#protocol/plan-mode";
import { summarizeShellExecution } from "#protocol/sandbox-spec";
import {
  countDiffLines,
  extractAskUserToolData,
  extractTextFromContent,
  formatToolOutput,
  parseApprovalMetaFallback
} from "./rpc-helpers.mjs";

/** 从暂存队列匹配并消费对应工具调用的结构化审批元数据 */
export function matchStagedStructuredApproval(
  stagedStructuredApprovals,
  raw,
  reqId,
  rawTitle,
  rawMessage
) {
  if (!Array.isArray(stagedStructuredApprovals) || stagedStructuredApprovals.length === 0) {
    return null;
  }
  const explicitId =
    typeof raw.approvalId === "string" && raw.approvalId.trim() ? raw.approvalId.trim() : "";
  const tagMatch =
    /\[approval:([^\]]+)\]/.exec(rawTitle) ?? /\[approval:([^\]]+)\]/.exec(rawMessage);
  const taggedId = tagMatch?.[1]?.trim() || "";
  let matchIndex = -1;
  if (explicitId) {
    matchIndex = stagedStructuredApprovals.findIndex(
      (entry) => entry.approvalId === explicitId || entry.toolCallId === explicitId
    );
  }
  if (matchIndex === -1 && reqId) {
    matchIndex = stagedStructuredApprovals.findIndex(
      (entry) => entry.approvalId === reqId || entry.toolCallId === reqId
    );
  }
  if (matchIndex === -1) {
    matchIndex = stagedStructuredApprovals.findIndex((entry) => {
      const id = entry.approvalId;
      const tcId = entry.toolCallId;
      return (
        (id && (rawTitle.includes(`[approval:${id}]`) || rawMessage.includes(`[approval:${id}]`))) ||
        (tcId && (rawTitle.includes(`[approval:${tcId}]`) || rawMessage.includes(`[approval:${tcId}]`)))
      );
    });
  }
  if (matchIndex !== -1) {
    return stagedStructuredApprovals.splice(matchIndex, 1)[0];
  }
  if (!explicitId && !taggedId) {
    return stagedStructuredApprovals.shift();
  }
  return null;
}

/** 融合结构化暂存条目与扩展文本回退解析审批元数据 */
export function resolveExtensionApprovalMeta(staged, rawTitle, rawMessage, reqId) {
  const fallback = parseApprovalMetaFallback(rawTitle, rawMessage, reqId);
  return {
    approvalId: staged?.approvalId ?? fallback.approvalId,
    toolCallId: staged?.toolCallId ?? fallback.toolCallId,
    isEscalation: staged?.isEscalation ?? fallback.isEscalation,
    toolName: staged?.toolName ?? fallback.toolName,
    summary: staged?.summary ?? fallback.summary,
    risk: staged?.risk ?? fallback.risk ?? "high",
    sessionSignature: staged?.sessionSignature,
    ruleId: staged?.ruleId,
    allowHint: staged?.allowHint,
    rememberForSession: staged?.rememberForSession
  };
}

/** 判断当前权限模式与风险级别是否允许自动放行审批弹窗 */
export function isAutoApproveAllowed(meta, permissionMode, isSandboxed) {
  return (
    (!meta.isEscalation &&
      meta.risk !== "high" &&
      meta.risk !== "blocked" &&
      permissionMode === "auto") ||
    (permissionMode === "bypass" && isSandboxed()) ||
    permissionMode === "zen"
  );
}

/** 构建待决审批记录、入站审批事件与提醒通知载荷 */
export function buildApprovalRequestArtifacts({
  sessionId,
  reqId,
  method,
  options,
  meta,
  signature,
  timeoutMs,
  createdAt,
  timer
}) {
  const pendingRecord = {
    id: reqId,
    approvalId: meta.approvalId,
    toolCallId: meta.toolCallId,
    method,
    options,
    toolName: meta.toolName,
    summary: meta.summary,
    risk: meta.risk,
    createdAt,
    isEscalation: meta.isEscalation,
    isApproval: true,
    ...(signature ? { signature } : {}),
    ...(meta.ruleId ? { ruleId: meta.ruleId } : {}),
    ...(meta.allowHint ? { allowHint: meta.allowHint } : {}),
    ...(meta.rememberForSession !== undefined
      ? { rememberForSession: meta.rememberForSession }
      : {}),
    timeoutMs,
    timer
  };
  const requestedEvent = {
    sessionId,
    type: "approval_requested",
    approval: {
      id: meta.approvalId,
      ...(meta.toolCallId ? { toolCallId: meta.toolCallId } : {}),
      toolName: meta.toolName,
      summary: meta.summary,
      risk: meta.risk,
      createdAt,
      status: "pending",
      interactionKind: "approval",
      dialogMethod: method,
      ...(options ? { options } : {}),
      ...(signature ? { signature } : {}),
      ...(meta.ruleId ? { ruleId: meta.ruleId } : {}),
      ...(meta.allowHint ? { allowHint: meta.allowHint } : {}),
      ...(meta.rememberForSession !== undefined
        ? { rememberForSession: meta.rememberForSession }
        : {}),
      isEscalation: meta.isEscalation,
      timeoutMs
    }
  };
  const noticeEvent = {
    sessionId,
    type: "system_notice",
    level: "warn",
    message: meta.isEscalation
      ? `Sandbox escalation requested: ${meta.summary} — please approve or deny.`
      : `Approval requested (${meta.toolName}): ${meta.summary}`
  };
  return { pendingRecord, requestedEvent, noticeEvent };
}

/** 构造上下文压缩开始/结束事件载荷 */
export function buildCompactionEventPayload(sessionId, type, raw) {
  const isStart = type === "compaction_start" || type === "auto_compaction_start";
  const isAuto = type === "auto_compaction_start" || type === "auto_compaction_end";
  const reason =
    typeof raw.reason === "string" && raw.reason.trim()
      ? raw.reason.trim()
      : isAuto
        ? "threshold"
        : undefined;
  if (isStart) {
    return { sessionId, type: "compaction_start", ...(reason ? { reason } : {}) };
  }
  const errorMessage =
    typeof raw.errorMessage === "string" && raw.errorMessage.trim()
      ? raw.errorMessage.trim()
      : undefined;
  return {
    sessionId,
    type: "compaction_end",
    ...(reason ? { reason } : {}),
    ...(typeof raw.aborted === "boolean" ? { aborted: raw.aborted } : {}),
    ...(typeof raw.willRetry === "boolean" ? { willRetry: raw.willRetry } : {}),
    ...(errorMessage ? { errorMessage } : {})
  };
}

/** 构造自动重试开始/结束事件载荷 */
export function buildAutoRetryEventPayload(sessionId, type, raw) {
  if (type === "auto_retry_start") {
    const attempt = Math.max(1, Number(raw.attempt) || 1);
    const maxAttempts = Math.max(attempt, Number(raw.maxAttempts) || attempt);
    const delayMs = Math.max(0, Number(raw.delayMs) || 0);
    const errorMessage =
      typeof raw.errorMessage === "string" && raw.errorMessage.trim()
        ? raw.errorMessage.trim()
        : undefined;
    return {
      sessionId,
      type: "auto_retry_start",
      attempt,
      maxAttempts,
      delayMs,
      ...(errorMessage ? { errorMessage } : {})
    };
  }
  const attempt = Math.max(0, Number(raw.attempt) || 0);
  const success = Boolean(raw.success);
  const rawErr =
    (typeof raw.errorMessage === "string" && raw.errorMessage.trim()) ||
    (typeof raw.finalError === "string" && raw.finalError.trim()) ||
    undefined;
  return {
    sessionId,
    type: "auto_retry_end",
    success,
    attempt,
    ...(rawErr ? { errorMessage: rawErr, finalError: rawErr } : {})
  };
}

/** 构造 `tool_end` 流式事件对象（含 Diff 统计、Shell 摘要与 ask_user 数据提取） */
export function buildToolEndEventPayload({
  sessionId,
  messageId,
  toolId,
  raw,
  activeTool,
  isCheck,
  abortRequested
}) {
  const output = formatToolOutput(raw.result);
  const resultDetails =
    !isCheck && raw.result && typeof raw.result === "object" ? raw.result.details : undefined;
  let diffAdded = activeTool?.diffAdded;
  let diffRemoved = activeTool?.diffRemoved;
  if (typeof resultDetails?.diff === "string" && resultDetails.diff.length > 0) {
    const counted = countDiffLines(resultDetails.diff);
    diffAdded = counted.added;
    diffRemoved = counted.removed;
  }
  const execution =
    activeTool?.name === "bash" || activeTool?.name === "powershell"
      ? summarizeShellExecution(resultDetails?.equaxisExecution)
      : undefined;
  const askUser =
    activeTool?.name === "ask_user"
      ? extractAskUserToolData(activeTool.askUser, resultDetails, output)
      : undefined;
  const toolAborted =
    Boolean(raw.aborted) ||
    (Boolean(raw.isError) &&
      (abortRequested || /^\s*(?:Operation|Tool execution|Request)\s+aborted\b/i.test(output)));
  return {
    sessionId,
    type: "tool_end",
    messageId,
    toolId,
    status: toolAborted ? "aborted" : raw.isError ? "error" : "done",
    ...(toolAborted ? { aborted: true } : {}),
    output: isCheck ? "" : output,
    ...(typeof raw.durationMs === "number" ? { durationMs: raw.durationMs } : {}),
    ...(diffAdded !== undefined ? { diffAdded } : {}),
    ...(diffRemoved !== undefined ? { diffRemoved } : {}),
    ...(execution ? { execution } : {}),
    ...(askUser ? { askUser } : {})
  };
}

/** 提取助手消息用量统计并构建 `message_end` 事件对象 */
export function buildMessageEndEventPayload({
  sessionId,
  messageId,
  msg,
  permissionMode,
  userPrompt = "",
  assistantText = "",
  hasTodoPlan = false
}) {
  const stopReason = String(msg.stopReason ?? "");
  const isAborted = stopReason === "aborted";
  const rawUsage = msg.usage;
  const inputTokens = Number(rawUsage?.input ?? rawUsage?.inputTokens ?? 0) || 0;
  const outputTokens = Number(rawUsage?.output ?? rawUsage?.outputTokens ?? 0) || 0;
  const cacheReadTokens = Number(rawUsage?.cacheRead ?? rawUsage?.cacheReadTokens ?? 0) || 0;
  const cacheWriteTokens =
    Number(rawUsage?.cacheWrite ?? rawUsage?.cacheWriteTokens ?? rawUsage?.cacheCreationTokens ?? 0) ||
    0;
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
  const provider = typeof msg.provider === "string" ? msg.provider.trim() : "";
  const model = typeof msg.model === "string" ? msg.model.trim() : "";
  const modelLabel = provider && model ? `${provider}/${model}` : undefined;
  const msgText = extractTextFromContent(msg?.content).trim();
  const accText = typeof assistantText === "string" ? assistantText.trim() : "";
  const finalAssistantText = accText
    ? msgText && !accText.includes(msgText)
      ? `${accText}\n\n${msgText}`
      : accText
    : msgText;
  const planPending =
    permissionMode === "plan" &&
    stopReason !== "toolUse" &&
    stopReason !== "error" &&
    !isAborted &&
    shouldRequestPlanConfirmation({
      userPrompt,
      assistantText: finalAssistantText,
      hasTodoPlan: Boolean(hasTodoPlan),
      aborted: isAborted
    });
  return {
    modelLabel,
    event: {
      sessionId,
      type: "message_end",
      messageId,
      ...(modelLabel ? { modelLabel } : {}),
      ...(stopReason === "toolUse" ? { expectingTools: true } : {}),
      ...(isAborted ? { aborted: true } : {}),
      ...(planPending ? { planPending: true } : {}),
      ...(usage ? { usage } : {})
    }
  };
}

/** 解析并构建非审批类 ask_user 对话框的本地挂起记录与出站事件载荷 */
export function buildAskUserRequestArtifacts({
  sessionId,
  reqId,
  approvalId,
  method,
  raw,
  rawTitle,
  rawMessage,
  createdAt,
  rawTimeout,
  timer
}) {
  const summary = rawMessage.trim() || rawTitle.trim() || `${method} requested`;
  const options = Array.isArray(raw.options) ? raw.options.map(String) : undefined;
  const placeholder =
    typeof raw.placeholder === "string" && raw.placeholder.trim()
      ? raw.placeholder.trim()
      : undefined;
  const pendingRecord = {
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
  };
  const requestedEvent = {
    sessionId,
    type: "approval_requested",
    approval: {
      id: approvalId,
      toolName: "ask_user",
      summary,
      risk: "low",
      createdAt,
      status: "pending",
      interactionKind: "ask_user",
      dialogMethod: method,
      ...(options ? { options } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(rawTitle.trim() ? { reason: rawTitle.trim() } : {}),
      timeoutMs: rawTimeout,
      isEscalation: false,
      rememberForSession: false
    }
  };
  return { pendingRecord, requestedEvent };
}
