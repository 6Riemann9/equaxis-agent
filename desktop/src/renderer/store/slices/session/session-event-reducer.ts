import type {
  AgentStreamEvent,
  ChatMessage,
  SwarmBoardMessage,
  SwarmOverviewSnapshot,
  ToolExecutionCard
} from "@shared/protocol";
import { resolveSyncedActiveModel } from "../../../lib/model-identity";
import {
  addStreamingId,
  commitBufferedDeltaBatch,
  commitSessionCacheUpdate,
  removeStreamingId,
  type BufferedDeltaOp
} from "../session-cache-helpers";
import { appendDeduplicatedSystemMessage } from "../session-helpers";
import { makeLocalId, type DesktopStoreState } from "../types";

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
  event: AgentStreamEvent
): Partial<DesktopStoreState> {
  const { sessionId } = event;

  if (
    event.type === "text_delta" ||
    event.type === "thinking_delta" ||
    event.type === "tool_update"
  ) {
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
    const nextOverview: SwarmOverviewSnapshot = {
      ...prev,
      ...overview,
      swarmId,
      plan: overview.plan ?? prev?.plan ?? null,
      workers: Array.isArray(overview.workers) ? overview.workers : prev?.workers ?? [],
      board: mergedBoard,
      headSeq: Math.max(prev?.headSeq ?? 0, overview.headSeq ?? 0, lastSeq),
      updatedAt: overview.updatedAt || new Date().toISOString()
    };
    return {
      swarmsById: {
        ...(state.swarmsById ?? {}),
        [swarmId]: nextOverview
      },
      activeSwarmId: state.activeSwarmId ?? swarmId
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
    return {
      swarmsById: {
        ...(state.swarmsById ?? {}),
        [swarmId]: {
          ...prev,
          board: mergeSwarmBoardMessages(prev.board, [{ ...event.message, swarmId }]),
          headSeq: Math.max(prev.headSeq ?? 0, event.message.seq),
          updatedAt: event.message.createdAt || nowIso
        }
      },
      activeSwarmId: state.activeSwarmId ?? swarmId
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
    case "status": {
      nextSessions = state.sessions.map((s) =>
        s.id === sessionId ? { ...s, isRunning: event.isRunning } : s
      );
      if (event.isRunning) {
        nextStreamingIds = addStreamingId(nextStreamingIds, sessionId);
      } else {
        nextStreamingIds = removeStreamingId(nextStreamingIds, sessionId);
        nextMessages = prevMessages.map((m) => (m.streaming ? { ...m, streaming: false } : m));
        shouldTouch = true;
      }
      break;
    }
    case "message_start": {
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
          tools: m.tools.map((t) =>
            t.id === event.toolId
              ? {
                  ...t,
                  status: event.status,
                  output: event.output && event.output.length > 0 ? event.output : t.output,
                  durationMs: event.durationMs ?? t.durationMs
                }
              : t
          )
        };
      });
      break;
    }
    case "message_end": {
      shouldTouch = true;
      nextMessages = prevMessages.map((m) =>
        m.id === event.messageId
          ? {
              ...m,
              streaming: Boolean(event.expectingTools),
              planPending: event.planPending ?? m.planPending
            }
          : m
      );
      break;
    }
    case "error": {
      shouldTouch = true;
      nextStreamingIds = removeStreamingId(nextStreamingIds, sessionId);
      const settled = prevMessages.map((m) => (m.streaming ? { ...m, streaming: false } : m));
      nextMessages = appendDeduplicatedSystemMessage(settled, {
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
      nextMessages = appendDeduplicatedSystemMessage(prevMessages, {
        id: makeLocalId("notice"),
        role: "system",
        text: event.message,
        timestamp: Date.now()
      });
      break;
    }
    case "approval_requested": {
      if (sessionId && state.activeSessionId && sessionId !== state.activeSessionId) {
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
      if (event.outcome === "timeout") {
        const targetName = removed?.toolName ? ` (${removed.toolName})` : "";
        const reasonText = event.reason ? `：${event.reason}` : "";
        nextMessages = [
          ...prevMessages,
          {
            id: makeLocalId("approval-timeout"),
            role: "system",
            text: `审批已超时${targetName}${reasonText}`,
            timestamp: Date.now()
          }
        ];
      }
      break;
    }
    case "agent_end": {
      shouldTouch = true;
      nextStreamingIds = removeStreamingId(nextStreamingIds, sessionId);
      nextMessages = prevMessages.map((m) => (m.streaming ? { ...m, streaming: false } : m));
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
    streamingSessionIds: nextStreamingIds,
    sessions: nextSessions,
    ...(nextApprovals !== state.approvals ? { approvals: nextApprovals } : {}),
    ...(nextActiveModel !== state.activeModel ? { activeModel: nextActiveModel } : {})
  };
}
