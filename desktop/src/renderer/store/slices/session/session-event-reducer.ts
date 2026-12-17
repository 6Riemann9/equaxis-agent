import {
  attachApprovalToTools,
  isSameCommandOrSummary,
  mergeToolApprovalRecord,
  parseApprovalNoticeText
} from "@shared/approval-notice";
import type {
  AgentStreamEvent,
  ApprovalDecision,
  ChatMessage,
  SwarmBoardMessage,
  SwarmOverviewSnapshot,
  ToolApprovalRecord,
  ToolExecutionCard
} from "@shared/protocol";
import { resolveSyncedActiveModel } from "../../../lib/model-identity";
import { isAskUserApprovalItem } from "../../../lib/approval-display";
import { resolveSessionMode } from "../../../lib/session-order";
import { isSwarmWorkerSession } from "../../../lib/swarm-sessions";
import {
  addStreamingId,
  commitBufferedDeltaBatch,
  commitSessionCacheUpdate,
  pickPrunedExtraCaches,
  removeStreamingId,
  type BufferedDeltaOp
} from "../session-cache-helpers";
import { appendDeduplicatedSystemMessage, collectOpenVisibleSessionIds } from "../session-helpers";
import { makeLocalId, normalizeClientPath, type DesktopStoreState } from "../types";

export interface ReduceAgentEventOptions {
  inFlightAborts?: { has(sessionId: string): boolean };
  manuallyAbortedSessions?: ReadonlySet<string>;
}

const ABORT_ERROR_MESSAGE_RE =
  /\b(?:abort|aborted|cancel|cancelled|interrupt|interrupted|137|terminated)\b|已中止|被终止/i;

function isAbortLikeErrorMessage(msg: string): boolean {
  return ABORT_ERROR_MESSAGE_RE.test(String(msg ?? ""));
}

/** 收尾结束流式中的助手消息，并将残留的运行中工具卡标记为已中止 */
export function settleStreamingMessages(
  messages: readonly ChatMessage[],
  markAborted = false
): ChatMessage[] {
  let changed = false;
  const next = messages.map((m) => {
    const hasRunningTool = Boolean(m.tools?.some((t) => t.status === "running"));
    if (!m.streaming && !hasRunningTool) return m;
    changed = true;
    const nextTools = hasRunningTool
      ? m.tools!.map((t) => (t.status === "running" ? { ...t, status: "aborted" as const } : t))
      : m.tools;
    return {
      ...m,
      streaming: false,
      ...(markAborted && m.role === "assistant" ? { aborted: true } : {}),
      ...(nextTools ? { tools: nextTools } : {})
    };
  });
  return changed ? next : (messages as ChatMessage[]);
}

function attachApprovalToTurnMessages(
  messages: readonly ChatMessage[],
  candidate: {
    id?: string;
    toolName?: string;
    summary?: string;
    approval: ToolApprovalRecord;
  }
): { messages: ChatMessage[]; attached: boolean } {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role === "user") break;
    if (msg.role !== "assistant" || !msg.tools || msg.tools.length === 0) continue;
    const res = attachApprovalToTools(msg.tools, candidate);
    if (res.attached) {
      const next = messages.map((m, idx) => (idx === i ? { ...m, tools: res.tools } : m));
      return { messages: next, attached: true };
    }
  }
  return { messages: messages as ChatMessage[], attached: false };
}

function removeRedundantTurnApprovalNotices(
  messages: readonly ChatMessage[],
  summary?: string
): ChatMessage[] {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  let changed = false;
  const next = messages.filter((m, idx) => {
    if (idx <= lastUserIdx || m.role !== "system") return true;
    const parsed = parseApprovalNoticeText(m.text);
    if (!parsed) return true;
    if (!summary || !parsed.summary || isSameCommandOrSummary(summary, parsed.summary)) {
      changed = true;
      return false;
    }
    return true;
  });
  return changed ? next : (messages as ChatMessage[]);
}

function updateToolApprovalOutcomeInMessages(
  messages: readonly ChatMessage[],
  approvalId: string,
  outcome: ToolApprovalRecord["status"],
  decision: ApprovalDecision
): ChatMessage[] {
  let matchedById = false;
  for (const m of messages) {
    if (m.tools?.some((t) => t.approval?.id === approvalId)) {
      matchedById = true;
      break;
    }
  }

  let updated = false;
  const mapped = [...messages];
  for (let i = mapped.length - 1; i >= 0; i -= 1) {
    const m = mapped[i];
    if (!m.tools || m.tools.length === 0) continue;
    let toolsChanged = false;
    const nextTools = m.tools.map((t) => {
      if (!t.approval) return t;
      const isMatch = matchedById
        ? t.approval.id === approvalId
        : !updated && t.approval.status === "pending";
      if (!isMatch) return t;
      toolsChanged = true;
      updated = true;
      return {
        ...t,
        approval: mergeToolApprovalRecord(t.approval, {
          id: t.approval.id ?? approvalId,
          status: outcome,
          decision
        })
      };
    });
    if (toolsChanged) {
      mapped[i] = { ...m, tools: nextTools };
    }
  }
  return updated ? mapped : (messages as ChatMessage[]);
}

function mergeSwarmBoardMessages(
  prevList: readonly SwarmBoardMessage[] | undefined,
  nextList: readonly SwarmBoardMessage[] | undefined
): SwarmBoardMessage[] {
  const bySeq = new Map<number, SwarmBoardMessage>();
  for (const msg of prevList ?? []) bySeq.set(msg.seq, msg);
  for (const msg of nextList ?? []) bySeq.set(msg.seq, msg);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-200);
}

/**
 * 纯函数归约单条 `AgentStreamEvent` 到桌面端 Store 状态补丁，支持全量事件分支及单测直测。
 */
export function reduceAgentEvent(
  state: DesktopStoreState,
  event: AgentStreamEvent,
  options?: ReduceAgentEventOptions
): Partial<DesktopStoreState> {
  const { sessionId } = event;
  const isInFlightAbort = Boolean(options?.inFlightAborts?.has(sessionId));
  const isAbortedWindow = Boolean(
    isInFlightAbort || options?.manuallyAbortedSessions?.has(sessionId)
  );

  if (
    event.type === "text_delta" ||
    event.type === "thinking_delta" ||
    event.type === "tool_update"
  ) {
    if (isAbortedWindow) {
      return {};
    }
    if (event.type === "tool_update" && !event.output) {
      return {};
    }
    const op: BufferedDeltaOp = {
      sessionId,
      messageId: event.messageId,
      textDelta: event.type === "text_delta" ? event.delta : "",
      thinkingDelta: event.type === "thinking_delta" ? event.delta : "",
      toolUpdates:
        event.type === "tool_update"
          ? new Map([[event.toolId, event.output]])
          : new Map<string, string>()
    };
    return commitBufferedDeltaBatch(state, new Map([[sessionId, [op]]]));
  }

  if (event.type === "todo_updated") {
    return {
      taskGraphsBySession: {
        ...(state.taskGraphsBySession ?? {}),
        [sessionId]: event.graph
      }
    };
  }

  if (event.type === "swarm_updated") {
    const overview = event.overview;
    const swarmId = typeof overview?.swarmId === "string" ? overview.swarmId.trim() : "";
    if (!swarmId) return {};
    const prev = state.swarmsById?.[swarmId];
    const mergedBoard = mergeSwarmBoardMessages(prev?.board, overview.board);
    const lastSeq = mergedBoard.length > 0 ? mergedBoard[mergedBoard.length - 1].seq : 0;
    const resolvedSessionId = overview.sessionId ?? prev?.sessionId ?? event.sessionId;
    const nextOverview: SwarmOverviewSnapshot = {
      ...prev,
      ...overview,
      swarmId,
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      plan: overview.plan ?? prev?.plan ?? null,
      workers: Array.isArray(overview.workers) ? overview.workers : prev?.workers ?? [],
      board: mergedBoard,
      headSeq: Math.max(prev?.headSeq ?? 0, overview.headSeq ?? 0, lastSeq),
      updatedAt: overview.updatedAt || new Date().toISOString()
    };
    const belongsToActive =
      !state.activeSessionId ||
      event.sessionId === state.activeSessionId ||
      nextOverview.sessionId === state.activeSessionId;
    return {
      swarmsById: {
        ...(state.swarmsById ?? {}),
        [swarmId]: nextOverview
      },
      activeSwarmId: state.activeSwarmId ?? (belongsToActive ? swarmId : null)
    };
  }

  if (event.type === "swarm_board_message") {
    const swarmId =
      (typeof event.swarmId === "string" ? event.swarmId.trim() : "") ||
      event.message?.swarmId?.trim();
    if (!swarmId || !event.message) return {};
    const nowIso = new Date().toISOString();
    const prev = state.swarmsById?.[swarmId] ?? {
      swarmId,
      workers: [],
      board: [],
      headSeq: 0,
      updatedAt: nowIso
    };
    const resolvedSessionId = prev.sessionId ?? event.sessionId;
    const belongsToActive =
      !state.activeSessionId ||
      event.sessionId === state.activeSessionId ||
      resolvedSessionId === state.activeSessionId;
    return {
      swarmsById: {
        ...(state.swarmsById ?? {}),
        [swarmId]: {
          ...prev,
          ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
          board: mergeSwarmBoardMessages(prev.board, [{ ...event.message, swarmId }]),
          headSeq: Math.max(prev.headSeq ?? 0, event.message.seq),
          updatedAt: event.message.createdAt || nowIso
        }
      },
      activeSwarmId: state.activeSwarmId ?? (belongsToActive ? swarmId : null)
    };
  }

  const prevMessages: ChatMessage[] = state.messagesBySession?.[sessionId] ?? [];
  let nextMessages: ChatMessage[] = prevMessages;
  let nextSessions = state.sessions;
  let nextApprovals = state.approvals;
  let nextStreamingIds = state.streamingSessionIds;
  let nextActiveModel = state.activeModel;
  let shouldTouch = false;

  switch (event.type) {
    case "verification": {
      if (prevMessages.some(m => m.entryId === event.entryId)) return {};
      // History can load the pending proposal while the real check is still running.
      const previous = event.proposalEntryId
        ? prevMessages.filter(m => !m.verification || m.entryId !== event.proposalEntryId)
        : prevMessages;
      nextMessages = [...previous, {
        id: `hist_${event.entryId}`,
        entryId: event.entryId,
        role: "system",
        text: event.text,
        timestamp: event.at,
        verification: event.verification
      }];
      shouldTouch = true;
      break;
    }
    case "status": {
      if (event.isRunning) {
        if (isAbortedWindow) return {};
        nextSessions = state.sessions.map((s) =>
          s.id === sessionId ? { ...s, isRunning: true } : s
        );
        nextStreamingIds = addStreamingId(nextStreamingIds, sessionId);
      } else {
        nextSessions = state.sessions.map((s) =>
          s.id === sessionId ? { ...s, isRunning: false } : s
        );
        nextStreamingIds = removeStreamingId(nextStreamingIds, sessionId);
        nextMessages = settleStreamingMessages(prevMessages, isAbortedWindow);
        shouldTouch = true;
      }
      break;
    }
    case "message_start": {
      if (isAbortedWindow) return {};
      nextStreamingIds = addStreamingId(nextStreamingIds, sessionId);
      shouldTouch = true;
      nextActiveModel = resolveSyncedActiveModel(
        state.activeModel,
        sessionId === state.activeSessionId,
        event.modelLabel
      );
      const exists = prevMessages.some((m) => m.id === event.messageId);
      if (!exists) {
        const settled = prevMessages.map((m) => (m.streaming ? { ...m, streaming: false } : m));
        nextMessages = [
          ...settled,
          {
            id: event.messageId,
            role: "assistant",
            text: "",
            thinking: "",
            tools: [],
            timestamp: Date.now(),
            streaming: true,
            modelLabel: event.modelLabel
          }
        ];
      }
      break;
    }
    case "tool_start": {
      if (isAbortedWindow) return {};
      nextStreamingIds = addStreamingId(nextStreamingIds, sessionId);
      const toolWithStart: ToolExecutionCard = {
        ...event.tool,
        startedAt: event.tool.startedAt ?? Date.now()
      };
      const idx = prevMessages.findIndex((m) => m.id === event.messageId);
      if (idx === -1) {
        nextMessages = [
          ...prevMessages,
          {
            id: event.messageId,
            role: "assistant",
            text: "",
            tools: [toolWithStart],
            timestamp: Date.now(),
            streaming: true
          }
        ];
      } else {
        nextMessages = prevMessages.map((m, i) => {
          if (i !== idx) return m;
          const tools = m.tools ?? [];
          const existing = tools.some((t) => t.id === toolWithStart.id);
          return {
            ...m,
            streaming: true,
            tools: existing
              ? tools.map((t) => (t.id === toolWithStart.id ? toolWithStart : t))
              : [...tools, toolWithStart]
          };
        });
      }
      break;
    }
    case "tool_end": {
      nextMessages = prevMessages.map((m) => {
        if (m.id !== event.messageId || !m.tools) return m;
        return {
          ...m,
          tools: m.tools.map((t) => {
            if (t.id !== event.toolId) return t;
            const resolvedStatus =
              event.status === "aborted" ||
              t.status === "aborted" ||
              (isAbortedWindow && event.status === "error")
                ? "aborted"
                : event.status;
            const nextApproval =
              resolvedStatus === "done" && t.approval?.status === "pending"
                ? mergeToolApprovalRecord(t.approval, { status: "approved" })
                : t.approval;
            return {
              ...t,
              status: resolvedStatus,
              output: event.output && event.output.length > 0 ? event.output : t.output,
              durationMs: event.durationMs ?? t.durationMs,
              ...(event.diffAdded !== undefined ? { diffAdded: event.diffAdded } : {}),
              ...(event.diffRemoved !== undefined ? { diffRemoved: event.diffRemoved } : {}),
              ...(event.askUser ? { askUser: event.askUser } : {}),
              ...(event.execution ? { execution: event.execution } : {}),
              ...(nextApproval ? { approval: nextApproval } : {})
            };
          })
        };
      });
      break;
    }
    case "message_end": {
      shouldTouch = true;
      const msgAborted = Boolean(event.aborted || isAbortedWindow);
      {
        const target = prevMessages.find((m) => m.id === event.messageId);
        const isBlankAssistant = Boolean(
          target &&
            target.role === "assistant" &&
            !target.text.trim() &&
            !(target.thinking ?? "").trim() &&
            !(target.tools?.length) && !target.planPending && !target.attachments?.length && !event.usage?.totalTokens
        );
        if (isBlankAssistant) {
          nextMessages = prevMessages.filter((m) => m.id !== event.messageId);
          break;
        }
      }
      if (!isAbortedWindow && event.modelLabel) {
        nextActiveModel = resolveSyncedActiveModel(
          state.activeModel,
          sessionId === state.activeSessionId,
          event.modelLabel
        );
      }
      nextMessages = prevMessages.map((m) => {
        if (m.id !== event.messageId) return m;
        const settledTools =
          msgAborted && m.tools?.some((t) => t.status === "running")
            ? m.tools.map((t) => (t.status === "running" ? { ...t, status: "aborted" as const } : t))
            : undefined;
        const normalizedUsage = event.usage
          ? {
              inputTokens: Math.max(0, Number(event.usage.inputTokens) || 0),
              outputTokens: Math.max(0, Number(event.usage.outputTokens) || 0),
              cacheReadTokens: Math.max(0, Number(event.usage.cacheReadTokens) || 0),
              cacheWriteTokens: Math.max(0, Number(event.usage.cacheWriteTokens) || 0),
              totalTokens: Math.max(0, Number(event.usage.totalTokens) || 0),
              ...(typeof event.usage.costUsd === "number" && Number.isFinite(event.usage.costUsd) && event.usage.costUsd > 0
                ? { costUsd: event.usage.costUsd }
                : {})
            }
          : undefined;
        return {
          ...m,
          ...(event.modelLabel ? { modelLabel: event.modelLabel } : {}),
          streaming: msgAborted ? false : Boolean(event.expectingTools),
          ...(settledTools ? { tools: settledTools } : {}),
          planPending: msgAborted ? false : (event.planPending ?? m.planPending),
          ...(msgAborted || m.aborted ? { aborted: true } : {}),
          ...(normalizedUsage && normalizedUsage.totalTokens > 0 ? { usage: normalizedUsage } : {})
        };
      });
      break;
    }
    case "error": {
      shouldTouch = true;
      nextStreamingIds = removeStreamingId(nextStreamingIds, sessionId);
      const settled = settleStreamingMessages(prevMessages, isAbortedWindow);
      const suppressAbortNoise =
        isInFlightAbort || (isAbortedWindow && isAbortLikeErrorMessage(event.message));
      nextMessages = suppressAbortNoise
        ? settled
        : appendDeduplicatedSystemMessage(settled, {
            id: makeLocalId("err"),
            role: "system",
            text: event.message,
            timestamp: Date.now()
          });
      nextSessions = state.sessions.map((s) =>
        s.id === sessionId ? { ...s, isRunning: false } : s
      );
      break;
    }
    case "system_notice": {
      const parsedApproval = parseApprovalNoticeText(event.message);
      if (parsedApproval) {
        const approvalStatus: ToolApprovalRecord["status"] =
          parsedApproval.kind === "harness_blocked" ||
          parsedApproval.kind === "blocked_mode" ||
          parsedApproval.kind === "blocked_acp_mode"
            ? "denied"
            : "pending";
        const attached = attachApprovalToTurnMessages(prevMessages, {
          toolName: parsedApproval.toolName,
          summary: parsedApproval.summary,
          approval: {
            risk: parsedApproval.risk,
            reason: parsedApproval.reason,
            summary: parsedApproval.summary,
            isEscalation: parsedApproval.isEscalation,
            status: approvalStatus
          }
        });
        if (attached.attached) {
          nextMessages = attached.messages;
          break;
        }
        // 未匹配到运行中工具时保留在时间线中，但与同回合上一条审批消息合并去重
        const prevTail = prevMessages.at(-1);
        const prevParsed = prevTail?.role === "system" ? parseApprovalNoticeText(prevTail.text) : null;
        if (
          prevParsed &&
          parsedApproval.summary &&
          prevParsed.summary &&
          isSameCommandOrSummary(prevParsed.summary, parsedApproval.summary)
        ) {
          if (prevParsed.kind === "approval_requested" && parsedApproval.kind === "risk_notice") {
            nextMessages = [
              ...prevMessages.slice(0, -1),
              {
                id: prevTail!.id,
                role: "system",
                text: event.message,
                timestamp: Date.now()
              }
            ];
          }
          break;
        }
      }
      nextMessages = appendDeduplicatedSystemMessage(prevMessages, {
        id: makeLocalId("notice"),
        role: "system",
        text: event.message,
        timestamp: Date.now()
      });
      break;
    }
    case "approval_requested": {
      if (isAbortedWindow) return {};
      const isAskUser = isAskUserApprovalItem(event.approval);
      if (!isAskUser) {
        const attached = attachApprovalToTurnMessages(prevMessages, {
          id: event.approval.toolCallId ?? event.approval.id,
          toolName: event.approval.toolName,
          summary: event.approval.summary,
          approval: {
            id: event.approval.id,
            risk: event.approval.risk,
            reason: event.approval.reason,
            summary: event.approval.summary,
            isEscalation: event.approval.isEscalation,
            status: "pending"
          }
        });
        if (attached.attached) {
          nextMessages = removeRedundantTurnApprovalNotices(
            attached.messages,
            event.approval.summary
          );
        }
      }
      const openVisibleIds = collectOpenVisibleSessionIds(state);
      if (sessionId && openVisibleIds.length > 0 && !openVisibleIds.includes(sessionId)) {
        break;
      }
      const taggedApproval = {
        ...event.approval,
        sessionId: event.approval.sessionId ?? sessionId
      };
      const exists = state.approvals.some((a) => a.id === taggedApproval.id);
      nextApprovals = exists
        ? state.approvals.map((a) => (a.id === taggedApproval.id ? taggedApproval : a))
        : [taggedApproval, ...state.approvals];
      break;
    }
    case "approval_resolved": {
      const removed = state.approvals.find((a) => a.id === event.id);
      nextApprovals = state.approvals.filter((a) => a.id !== event.id);
      if (!isAskUserApprovalItem(removed)) {
        const nextApprovalStatus: ToolApprovalRecord["status"] =
          event.outcome ?? (event.decision === "deny" ? "denied" : "approved");
        nextMessages = updateToolApprovalOutcomeInMessages(
          prevMessages,
          event.id,
          nextApprovalStatus,
          event.decision
        );
        if (event.outcome === "timeout") {
          const targetName = removed?.toolName ? ` (${removed.toolName})` : "";
          const reasonText = event.reason ? `：${event.reason}` : "";
          nextMessages = appendDeduplicatedSystemMessage(nextMessages, {
            id: makeLocalId("approval-timeout"),
            role: "system",
            text: `审批已超时${targetName}${reasonText}`,
            timestamp: Date.now()
          });
        }
      }
      break;
    }
    case "agent_end": {
      shouldTouch = true;
      if (event.willRetry) {
        if (isAbortedWindow) return {};
        nextSessions = state.sessions.map((s) =>
          s.id === sessionId ? { ...s, isRunning: true } : s
        );
        nextStreamingIds = addStreamingId(nextStreamingIds, sessionId);
        break;
      }
      nextSessions = state.sessions.map((s) =>
        s.id === sessionId ? { ...s, isRunning: false } : s
      );
      nextStreamingIds = removeStreamingId(nextStreamingIds, sessionId);
      nextMessages = settleStreamingMessages(prevMessages, isAbortedWindow);
      break;
    }
    case "compaction_start": {
      if (isAbortedWindow) return {};
      shouldTouch = true;
      nextSessions = state.sessions.map((s) =>
        s.id === sessionId ? { ...s, isRunning: true } : s
      );
      nextStreamingIds = addStreamingId(nextStreamingIds, sessionId);
      break;
    }
    case "compaction_end": {
      shouldTouch = true;
      if (event.errorMessage && !event.aborted && !isAbortedWindow) {
        nextMessages = appendDeduplicatedSystemMessage(prevMessages, {
          id: makeLocalId("compact-err"),
          role: "system",
          text: event.errorMessage,
          timestamp: Date.now()
        });
      }
      const hasActiveTurnInMessages = prevMessages.some(
        (m) => m.streaming || Boolean(m.tools?.some((t) => t.status === "running"))
      );
      if (event.reason === "manual" && !event.willRetry && !hasActiveTurnInMessages) {
        nextSessions = state.sessions.map((s) =>
          s.id === sessionId ? { ...s, isRunning: false } : s
        );
        nextStreamingIds = removeStreamingId(nextStreamingIds, sessionId);
      }
      break;
    }
    case "auto_retry_start": {
      if (isAbortedWindow) return {};
      shouldTouch = true;
      nextSessions = state.sessions.map((s) =>
        s.id === sessionId ? { ...s, isRunning: true } : s
      );
      nextStreamingIds = addStreamingId(nextStreamingIds, sessionId);
      break;
    }
    case "auto_retry_end": {
      shouldTouch = true;
      if (
        !event.success &&
        event.errorMessage &&
        !isAbortedWindow &&
        !/^retry cancelled$/i.test(event.errorMessage.trim())
      ) {
        nextMessages = appendDeduplicatedSystemMessage(prevMessages, {
          id: makeLocalId("retry-err"),
          role: "system",
          text: event.errorMessage,
          timestamp: Date.now()
        });
      }
      break;
    }
  }

  const isMessageUpdate = nextMessages !== prevMessages;
  const cache = commitSessionCacheUpdate({
    state,
    sessionId,
    messages: isMessageUpdate ? nextMessages : undefined,
    windowMode: "append",
    touch: shouldTouch,
    prune: true,
    streamingSessionIds: nextStreamingIds,
    sessions: nextSessions
  });

  return {
    messagesBySession: cache.messagesBySession,
    sessionAccessOrder: cache.sessionAccessOrder,
    messageWindowBySession: cache.messageWindowBySession,
    ...pickPrunedExtraCaches(cache),
    streamingSessionIds: nextStreamingIds,
    sessions: nextSessions,
    ...(nextApprovals !== state.approvals ? { approvals: nextApprovals } : {}),
    ...(nextActiveModel !== state.activeModel ? { activeModel: nextActiveModel } : {})
  };
}

function isLikelySameChatMessage(diskMsg: ChatMessage, memMsg: ChatMessage): boolean {
  if (diskMsg.entryId && memMsg.entryId && diskMsg.entryId === memMsg.entryId) return true;
  if (diskMsg.id && memMsg.id && diskMsg.id === memMsg.id) return true;
  if (diskMsg.role !== memMsg.role) return false;
  const dText = diskMsg.text.trim();
  const mText = memMsg.text.trim();
  if (diskMsg.role === "user" || diskMsg.role === "system") {
    return Boolean(dText && mText && dText === mText);
  }
  const diskToolIds = new Set((diskMsg.tools ?? []).map((t) => t.id).filter(Boolean));
  if (diskToolIds.size > 0 && (memMsg.tools ?? []).some((t) => diskToolIds.has(t.id))) {
    return true;
  }
  return Boolean(dText && mText && (mText.startsWith(dText) || dText.startsWith(mText)));
}

function mergeOverlappingChatMessage(diskMsg: ChatMessage, memMsg: ChatMessage): ChatMessage {
  const memIsLive = Boolean(
    memMsg.streaming || memMsg.tools?.some((t) => t.status === "running")
  );
  if (memIsLive || memMsg.text.length >= diskMsg.text.length) {
    return diskMsg.entryId && !memMsg.entryId ? { ...memMsg, entryId: diskMsg.entryId } : memMsg;
  }
  return diskMsg;
}

/**
 * 合并磁盘完整历史与内存流式尾部：既保留实时流式气泡，又防止 LRU 驱逐或 WS 断线后丢历史。
 */
export function mergeDiskHistoryWithStreamingTail(
  diskMessages: readonly ChatMessage[],
  memoryMessages: readonly ChatMessage[]
): ChatMessage[] {
  if (diskMessages.length === 0) return [...memoryMessages];
  if (memoryMessages.length === 0) return [...diskMessages];

  if (isLikelySameChatMessage(diskMessages[0], memoryMessages[0])) {
    if (memoryMessages.length >= diskMessages.length) {
      return [...memoryMessages];
    }
    let matchedPrefix = 0;
    while (
      matchedPrefix < memoryMessages.length &&
      matchedPrefix < diskMessages.length &&
      isLikelySameChatMessage(diskMessages[matchedPrefix], memoryMessages[matchedPrefix])
    ) {
      matchedPrefix += 1;
    }
    if (matchedPrefix === memoryMessages.length) {
      return [...diskMessages];
    }
    const merged: ChatMessage[] = [...diskMessages];
    for (const tailMsg of memoryMessages.slice(matchedPrefix)) {
      if (!merged.some((d) => isLikelySameChatMessage(d, tailMsg))) {
        merged.push(tailMsg);
      }
    }
    return merged;
  }

  const maxOverlap = Math.min(diskMessages.length, memoryMessages.length);
  for (let overlap = maxOverlap; overlap >= 1; overlap -= 1) {
    let allMatch = true;
    for (let j = 0; j < overlap; j += 1) {
      if (!isLikelySameChatMessage(diskMessages[diskMessages.length - overlap + j], memoryMessages[j])) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      const prefix = diskMessages.slice(0, diskMessages.length - overlap);
      const mergedOverlap: ChatMessage[] = [];
      for (let j = 0; j < overlap; j += 1) {
        mergedOverlap.push(
          mergeOverlappingChatMessage(
            diskMessages[diskMessages.length - overlap + j],
            memoryMessages[j]
          )
        );
      }
      return [...prefix, ...mergedOverlap, ...memoryMessages.slice(overlap)];
    }
  }

  const diskKeys = new Set<string>();
  for (const d of diskMessages) {
    if (d.entryId) diskKeys.add(`e:${d.entryId}`);
    if (d.id) diskKeys.add(`i:${d.id}`);
  }
  return [
    ...diskMessages,
    ...memoryMessages.filter(
      (m) => !(m.entryId && diskKeys.has(`e:${m.entryId}`)) && !(m.id && diskKeys.has(`i:${m.id}`))
    )
  ];
}

export function resolveSplitCompareTarget(
  state: DesktopStoreState,
  requested: DesktopStoreState["sessions"][number]
): DesktopStoreState["sessions"][number] {
  if (requested.id !== state.activeSessionId) return requested;
  const targetMode = resolveSessionMode(requested.id, state.sessionMeta);
  const eligible = (s: DesktopStoreState["sessions"][number]) =>
    s.id !== requested.id &&
    !isSwarmWorkerSession(s) &&
    !state.sessionMeta[s.id]?.archived &&
    resolveSessionMode(s.id, state.sessionMeta) === targetMode;
  const existingSplit = state.splitSessionId
    ? state.sessions.find((s) => s.id === state.splitSessionId && eligible(s))
    : undefined;
  if (existingSplit) return existingSplit;
  const reqCwd = requested.cwd ? normalizeClientPath(requested.cwd) : "";
  const companions = state.sessions.filter(eligible);
  if (companions.length === 0) return requested;
  companions.sort((a, b) => {
    if (targetMode !== "chat" && reqCwd) {
      const aSame = normalizeClientPath(a.cwd || "") === reqCwd ? 1 : 0;
      const bSame = normalizeClientPath(b.cwd || "") === reqCwd ? 1 : 0;
      if (aSame !== bSame) return bSame - aSame;
    }
    return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
  });
  return companions[0];
}
