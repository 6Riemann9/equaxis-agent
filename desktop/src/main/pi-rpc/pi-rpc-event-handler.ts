import { shouldRequestPlanConfirmation } from "#protocol/plan-mode";
import { summarizeShellExecution } from "#protocol/sandbox-spec";
import { createVerificationProjection } from "#protocol/verification";
import type { ToolExecutionCard } from "../../shared/protocol.js";
import {
  extractTextFromContent,
  extractThinkingFromContent,
  formatCredentialHint,
  formatToolOutput,
  generateBackendMessageId,
  isCredentialErrorText,
  summarizeToolArgs
} from "../agent-backend.js";
import {
  countDiffLines,
  extractAskUserSkeleton,
  extractAskUserToolData,
  extractToolFilePath,
  extractWriteAddedLines
} from "../agent-bridge/tool-card-meta.js";
import { routeEquaxisStatusEvent } from "../equaxis-event-router.js";
import {
  handleExtensionUiDialogRequest,
  handleStructuredApprovalResolved,
  type ApprovalDialogHost
} from "./approval-dialog.js";
import { resolveApprovalProtocol } from "./approval-protocol-loader.js";
import { stageStructuredApprovalEvent } from "./structured-approval-staging.js";

export interface PiRpcStreamState {
  isRunning: boolean;
  currentMessageId: string | null;
  lastAssistantMessageId: string | null;
  currentModelLabel?: string;
  thinkingLevel?: string;
  agentStartCounter: number;
  agentEndCounter?: number;
  settledCounter: number;
  awaitingNextTurnStart?: boolean;
  turnInProgress?: boolean;
  interruptingForSteer?: boolean;
  lastUserPrompt?: string;
  turnAssistantText?: string;
  currentAssistantMessageText?: string;
  turnHasTodoPlan?: boolean;
  review?: ReturnType<typeof createVerificationProjection>;
  reviewToolIds?: Set<string>;
}

export interface PiRpcEventHandlerContext extends ApprovalDialogHost {
  readonly streamState: PiRpcStreamState;
  readonly activeTools: Map<string, ToolExecutionCard>;
  readonly toolMessageByCallId: Map<string, string>;
}

/**
 * 将 Pi RPC 输出行事件映射为桌面端统一的 `AgentStreamEvent` 并推进运行状态。
 */
export function handlePiRpcEvent(ctx: PiRpcEventHandlerContext, raw: Record<string, any>): void {
  const { streamState } = ctx;
  const sessionId = ctx.sessionId;
  const type = String(raw?.type ?? "");

  // Pi appends review messages after agent_end, before the actual agent_settled.
  if (type === "entry_appended" && raw.entry?.type === "custom_message") {
    const entry = raw.entry;
    if (typeof entry.id !== "string" || !entry.id) return;
    const projection = streamState.review ??= createVerificationProjection();
    const notice = projection.accept(entry, entry.id, Date.parse(entry.timestamp) || Date.now());
    if (notice) ctx.emit({ sessionId, type: "verification", ...notice });
    return;
  }
  if (type === "agent_settled" || (type === "message_start" && raw.message?.role === "user")) {
    const notice = streamState.review?.flush();
    if (notice) ctx.emit({ sessionId, type: "verification", ...notice });
    if (type === "agent_settled") streamState.reviewToolIds?.clear();
  }

  if (type === "extension_ui_request") {
    const reqId = String(raw.id ?? "");
    const method = String(raw.method ?? "");
    if (method === "setStatus") {
      const protocol = resolveApprovalProtocol(ctx.explicitRepoRoot);
      const routed = routeEquaxisStatusEvent({
        statusKey: raw.statusKey,
        statusText: raw.statusText,
        sessionId,
        approvalDecoder: protocol
      });
      if (routed.route === "clear_approvals") {
        ctx.stagedStructuredEvents.length = 0;
      } else if (routed.route === "approval_resolved") {
        handleStructuredApprovalResolved(ctx, routed.payload);
      } else if (routed.route === "approval_staged") {
        stageStructuredApprovalEvent(ctx.stagedStructuredEvents, routed.payload);
      } else if (routed.route === "agent_event") {
        if (
          routed.event.type === "todo_updated" &&
          (streamState.isRunning || streamState.turnInProgress)
        ) {
          streamState.turnHasTodoPlan = true;
        }
        ctx.emit(routed.event);
      }
      return;
    }

    if (method === "notify") {
      const level =
        raw.notifyType === "error"
          ? "error"
          : raw.notifyType === "warning"
            ? "warn"
            : "info";
      ctx.emit({
        sessionId,
        type: "system_notice",
        level,
        message: String(raw.message ?? "")
      });
      return;
    }

    if (method === "confirm" || method === "select" || method === "input" || method === "editor") {
      const dialogHost: ApprovalDialogHost = ctx.hasRunningAskUser
        ? ctx
        : {
            ...ctx,
            hasRunningAskUser: () =>
              [...ctx.activeTools.values()].some((tool) => tool?.name === "ask_user")
          };
      handleExtensionUiDialogRequest(dialogHost, raw, reqId, method);
    }
    return;
  }

  if (type === "extension_error") {
    ctx.emit({
      sessionId,
      type: "system_notice",
      level: "error",
      message: `Extension error (${String(raw.extensionPath ?? "unknown")}): ${String(raw.error ?? "")}`
    });
    return;
  }

  if (type === "agent_start") {
    streamState.agentStartCounter += 1;
    streamState.awaitingNextTurnStart = false;
    streamState.isRunning = true;
    streamState.turnAssistantText = "";
    streamState.currentAssistantMessageText = "";
    streamState.turnHasTodoPlan = false;
    ctx.emit({ sessionId, type: "status", isRunning: true });
    return;
  }

  if (type === "compaction_start" || type === "auto_compaction_start") {
    const reason =
      typeof raw.reason === "string" && raw.reason.trim()
        ? raw.reason.trim()
        : type === "auto_compaction_start"
          ? "threshold"
          : undefined;
    ctx.emit({
      sessionId,
      type: "compaction_start",
      ...(reason ? { reason } : {})
    });
    return;
  }

  if (type === "compaction_end" || type === "auto_compaction_end") {
    const reason =
      typeof raw.reason === "string" && raw.reason.trim()
        ? raw.reason.trim()
        : type === "auto_compaction_end"
          ? "threshold"
          : undefined;
    const errorMessage =
      typeof raw.errorMessage === "string" && raw.errorMessage.trim()
        ? raw.errorMessage.trim()
        : undefined;
    ctx.emit({
      sessionId,
      type: "compaction_end",
      ...(reason ? { reason } : {}),
      ...(typeof raw.aborted === "boolean" ? { aborted: raw.aborted } : {}),
      ...(typeof raw.willRetry === "boolean" ? { willRetry: raw.willRetry } : {}),
      ...(errorMessage ? { errorMessage } : {})
    });
    return;
  }

  if (type === "auto_retry_start") {
    const attempt = Math.max(1, Number(raw.attempt) || 1);
    const maxAttempts = Math.max(attempt, Number(raw.maxAttempts) || attempt);
    const delayMs = Math.max(0, Number(raw.delayMs) || 0);
    const errorMessage =
      typeof raw.errorMessage === "string" && raw.errorMessage.trim()
        ? raw.errorMessage.trim()
        : undefined;
    ctx.emit({
      sessionId,
      type: "auto_retry_start",
      attempt,
      maxAttempts,
      delayMs,
      ...(errorMessage ? { errorMessage } : {})
    });
    return;
  }

  if (type === "auto_retry_end") {
    const attempt = Math.max(0, Number(raw.attempt) || 0);
    const success = Boolean(raw.success);
    const rawErr =
      typeof raw.errorMessage === "string" && raw.errorMessage.trim()
        ? raw.errorMessage.trim()
        : typeof raw.finalError === "string" && raw.finalError.trim()
          ? raw.finalError.trim()
          : undefined;
    ctx.emit({
      sessionId,
      type: "auto_retry_end",
      success,
      attempt,
      ...(rawErr ? { errorMessage: rawErr, finalError: rawErr } : {})
    });
    return;
  }

  if (type === "turn_start") {
    streamState.turnInProgress = true;
    return;
  }

  if (type === "turn_end") {
    streamState.turnInProgress = false;
    return;
  }

  if (type === "thinking_level_changed") {
    const level = typeof raw.level === "string" ? raw.level.trim() : "";
    if (level) {
      streamState.thinkingLevel = level;
      ctx.emit({ sessionId, type: "thinking_level_changed", level });
    }
    return;
  }

  if (type === "message_start") {
    const msg = raw.message as Record<string, any> | undefined;
    if (msg?.role === "user") {
      const userText = extractTextFromContent(msg.content);
      if (userText) streamState.lastUserPrompt = userText;
      streamState.turnAssistantText = "";
      streamState.currentAssistantMessageText = "";
      streamState.turnHasTodoPlan = false;
      return;
    }
    if (msg?.role === "assistant") {
      streamState.turnInProgress = true;
      streamState.currentAssistantMessageText = "";
      const messageId = generateBackendMessageId();
      streamState.currentMessageId = messageId;
      streamState.lastAssistantMessageId = messageId;
      const modelLabel =
        msg.provider && msg.model ? `${msg.provider}/${msg.model}` : streamState.currentModelLabel;
      streamState.currentModelLabel = modelLabel;
      ctx.emit({
        sessionId,
        type: "message_start",
        messageId,
        ...(modelLabel ? { modelLabel } : {})
      });
    }
    return;
  }

  if (type === "message_update") {
    // Deltas can split a staged path across arbitrary chunks. Project the complete
    // assistant message at message_end only during the frozen test.
    if (streamState.review?.isChecking()) return;
    const messageId = streamState.currentMessageId ?? generateBackendMessageId();
    streamState.currentMessageId = messageId;
    streamState.lastAssistantMessageId = messageId;
    const ev = raw.assistantMessageEvent as Record<string, any> | undefined;
    if (!ev) return;

    if (ev.type === "text_delta" && typeof ev.delta === "string") {
      streamState.currentAssistantMessageText =
        (streamState.currentAssistantMessageText ?? "") + ev.delta;
      ctx.emit({ sessionId, type: "text_delta", messageId, delta: ev.delta });
    } else if (ev.type === "thinking_delta" && typeof ev.delta === "string") {
      ctx.emit({ sessionId, type: "thinking_delta", messageId, delta: ev.delta });
    }
    return;
  }

  if (type === "tool_execution_start") {
    streamState.turnInProgress = true;
    const messageId =
      streamState.currentMessageId ??
      streamState.lastAssistantMessageId ??
      generateBackendMessageId();
    if (!streamState.currentMessageId && !streamState.lastAssistantMessageId) {
      streamState.currentMessageId = messageId;
    }
    streamState.lastAssistantMessageId = messageId;
    const toolName = String(raw.toolName ?? "tool");
    const isCheck = streamState.review?.isCheckTool(toolName, raw.args);
    const filePath = isCheck ? undefined : extractToolFilePath(raw.args);
    const writeAdded = isCheck ? undefined : extractWriteAddedLines(toolName, raw.args);
    const askUserSkeleton = toolName === "ask_user" ? extractAskUserSkeleton(raw.args) : undefined;
    const tool: ToolExecutionCard = {
      id: String(raw.toolCallId ?? `tool_${Date.now()}`),
      name: toolName,
      argsSummary: isCheck ? "test-catalog" : summarizeToolArgs(raw.args),
      status: "running",
      startedAt: Date.now(),
      ...(filePath ? { filePath } : {}),
      ...(writeAdded !== undefined ? { diffAdded: writeAdded } : {}),
      ...(askUserSkeleton ? { askUser: askUserSkeleton } : {})
    };
    if (isCheck) (streamState.reviewToolIds ??= new Set()).add(tool.id);
    ctx.activeTools.set(tool.id, tool);
    ctx.toolMessageByCallId.set(tool.id, messageId);
    ctx.emit({ sessionId, type: "tool_start", messageId, tool });
    return;
  }

  if (type === "tool_execution_update") {
    const toolId = String(raw.toolCallId ?? "");
    if (streamState.reviewToolIds?.has(toolId)) return;
    const messageId =
      ctx.toolMessageByCallId.get(toolId) ??
      streamState.currentMessageId ??
      streamState.lastAssistantMessageId;
    if (!messageId) return;
    const output = formatToolOutput(raw.partialResult);
    ctx.emit({ sessionId, type: "tool_update", messageId, toolId, output });
    return;
  }

  if (type === "tool_execution_end") {
    const toolId = String(raw.toolCallId ?? "");
    const isCheck = streamState.reviewToolIds?.delete(toolId);
    const activeTool = ctx.activeTools.get(toolId);
    const messageId =
      ctx.toolMessageByCallId.get(toolId) ??
      streamState.currentMessageId ??
      streamState.lastAssistantMessageId;
    ctx.activeTools.delete(toolId);
    ctx.toolMessageByCallId.delete(toolId);
    if (!messageId) return;
    const output = formatToolOutput(raw.result);
    const resultDetails =
      raw.result && typeof raw.result === "object" ? (raw.result as Record<string, any>).details : undefined;
    const isAborted =
      raw.aborted === true ||
      raw.stopReason === "aborted" ||
      resultDetails?.aborted === true ||
      (Boolean(raw.isError) &&
        /^(?:aborted|command aborted|tool execution was aborted|execution aborted|aborted by user)$/im.test(
          output.trim()
        )) ||
      (Boolean(raw.isError) && /\b(?:command aborted|tool execution was aborted)\b/i.test(output));
    const status = isAborted ? "aborted" : raw.isError ? "error" : "done";
    const endedToolName = activeTool?.name ?? (typeof raw.toolName === "string" ? raw.toolName : "");
    if (endedToolName === "todo_write" && status === "done") {
      streamState.turnHasTodoPlan = true;
    }
    const durationMs = typeof raw.durationMs === "number" ? raw.durationMs : undefined;
    let diffAdded = activeTool?.diffAdded;
    let diffRemoved = activeTool?.diffRemoved;
    if (!isCheck && typeof resultDetails?.diff === "string" && resultDetails.diff.length > 0) {
      const counted = countDiffLines(resultDetails.diff);
      diffAdded = counted.added;
      diffRemoved = counted.removed;
    }
    const execution = !isCheck && (activeTool?.name === "bash" || activeTool?.name === "powershell")
      ? summarizeShellExecution(resultDetails?.equaxisExecution)
      : undefined;
    const askUser =
      activeTool?.name === "ask_user"
        ? extractAskUserToolData(activeTool.askUser, resultDetails, output)
        : undefined;
    ctx.emit({
      sessionId,
      type: "tool_end",
      messageId,
      toolId,
      status,
      output: isCheck ? "" : output,
      durationMs,
      ...(diffAdded !== undefined ? { diffAdded } : {}),
      ...(diffRemoved !== undefined ? { diffRemoved } : {}),
      ...(execution ? { execution } : {}),
      ...(askUser ? { askUser } : {})
    });
    return;
  }

  if (type === "message_end") {
    const msg = raw.message as Record<string, any> | undefined;
    if (msg?.role === "user") {
      const userText = extractTextFromContent(msg.content);
      if (userText) streamState.lastUserPrompt = userText;
      return;
    }
    if (msg?.role === "assistant") {
      const messageId =
        streamState.currentMessageId ?? streamState.lastAssistantMessageId ?? `msg_${Date.now()}`;
      const stopReason = String(msg.stopReason ?? "");
      const isAborted = stopReason === "aborted";
      const provider = typeof msg.provider === "string" ? msg.provider.trim() : "";
      const model = typeof msg.model === "string" ? msg.model.trim() : "";
      const modelLabel = provider && model ? `${provider}/${model}` : undefined;
      if (modelLabel) {
        streamState.currentModelLabel = modelLabel;
      }
      const review = streamState.review;
      if (review?.isChecking()) {
        const thinking = review.redactCheckText(extractThinkingFromContent(msg.content));
        const text = review.redactCheckText(extractTextFromContent(msg.content));
        if (thinking) ctx.emit({ sessionId, type: "thinking_delta", messageId, delta: thinking });
        if (text) ctx.emit({ sessionId, type: "text_delta", messageId, delta: text });
      }
      if (stopReason === "error") {
        const rawError = String(msg.errorMessage || "Model response failed");
        const errMsg = review?.redactCheckText(rawError) ?? rawError;
        let formattedMessage = errMsg;
        if (isCredentialErrorText(errMsg)) {
          formattedMessage = formatCredentialHint(errMsg);
        } else if (!/^retry cancelled$/i.test(errMsg.trim())) {
          formattedMessage = `${errMsg} — 请先核对上下文与模型输出状态，再通过消息气泡操作条点击「重试」或「编辑后重发」。`;
        }
        ctx.emit({
          sessionId,
          type: "error",
          message: formattedMessage
        });
      }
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
      const msgText = (
        extractTextFromContent(msg.content) ||
        streamState.currentAssistantMessageText ||
        ""
      ).trim();
      if (msgText) {
        streamState.turnAssistantText = streamState.turnAssistantText
          ? `${streamState.turnAssistantText}\n\n${msgText}`
          : msgText;
      }
      streamState.currentAssistantMessageText = "";
      const assistantText = streamState.turnAssistantText ?? "";
      const planPending =
        ctx.permissionMode === "plan" &&
        stopReason !== "toolUse" &&
        stopReason !== "error" &&
        !isAborted &&
        shouldRequestPlanConfirmation({
          userPrompt: streamState.lastUserPrompt ?? "",
          assistantText,
          hasTodoPlan: Boolean(streamState.turnHasTodoPlan),
          aborted: isAborted
        });
      ctx.emit({
        sessionId,
        type: "message_end",
        messageId,
        ...(modelLabel ? { modelLabel } : {}),
        ...(stopReason === "toolUse" ? { expectingTools: true } : {}),
        ...(planPending ? { planPending: true } : {}),
        ...(isAborted ? { aborted: true } : {}),
        ...(usage ? { usage } : {})
      });
      streamState.currentMessageId = null;
    }
    return;
  }

  if (type === "agent_end") {
    const willRetry = Boolean(raw.willRetry);
    if (!willRetry) {
      streamState.agentEndCounter = (streamState.agentEndCounter ?? 0) + 1;
    }
    streamState.turnInProgress = false;
    if (!streamState.interruptingForSteer) {
      ctx.emit({ sessionId, type: "agent_end", willRetry });
    }
    return;
  }

  if (type === "agent_settled") {
    streamState.settledCounter += 1;
    if (streamState.awaitingNextTurnStart) {
      streamState.awaitingNextTurnStart = false;
      return;
    }
    streamState.isRunning = false;
    streamState.turnInProgress = false;
    streamState.currentMessageId = null;
    streamState.lastUserPrompt = "";
    streamState.turnAssistantText = "";
    streamState.currentAssistantMessageText = "";
    streamState.turnHasTodoPlan = false;
    ctx.activeTools.clear();
    ctx.toolMessageByCallId.clear();
    ctx.stagedStructuredEvents.length = 0;
    if (!streamState.interruptingForSteer) {
      ctx.emit({ sessionId, type: "status", isRunning: false });
    }
  }
}
