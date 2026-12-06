import type { ChatMessage, DesktopSessionInfo } from "@shared/protocol";
import {
  pruneSessionCaches,
  touchSessionAccess,
  trimSessionMessages,
  trimSessionToolCards
} from "../session-retention";
import type { DesktopStoreState } from "./types";

/** 节流缓冲的流式增量合并操作 */
export interface BufferedDeltaOp {
  sessionId: string;
  messageId: string;
  textDelta: string;
  thinkingDelta: string;
  toolUpdates: Map<string, string>;
}

/** 将单个缓冲增量合并到消息数组副本中 */
export function applyDeltaOpToMessages(
  prevMessages: readonly ChatMessage[],
  op: BufferedDeltaOp
): ChatMessage[] {
  const nextMessages = [...prevMessages];
  const idx = nextMessages.findIndex((m) => m.id === op.messageId);

  if (idx === -1) {
    if (op.textDelta || op.thinkingDelta) {
      nextMessages.push({
        id: op.messageId,
        role: "assistant",
        text: op.textDelta,
        ...(op.thinkingDelta ? { thinking: op.thinkingDelta } : {}),
        timestamp: Date.now(),
        streaming: true
      });
    }
    return nextMessages;
  }

  const target = nextMessages[idx];
  let nextTools = target.tools;
  if (op.toolUpdates.size > 0 && target.tools && target.tools.length > 0) {
    let toolsChanged = false;
    const mappedTools = target.tools.map((tool) => {
      const updatedOutput = op.toolUpdates.get(tool.id);
      if (updatedOutput === undefined) return tool;
      toolsChanged = true;
      return { ...tool, output: updatedOutput };
    });
    if (toolsChanged) {
      nextTools = mappedTools;
    }
  }

  nextMessages[idx] = {
    ...target,
    ...(op.textDelta ? { text: `${target.text}${op.textDelta}` } : {}),
    ...(op.thinkingDelta ? { thinking: `${target.thinking ?? ""}${op.thinkingDelta}` } : {}),
    ...(nextTools !== target.tools ? { tools: nextTools } : {}),
    ...(op.textDelta || op.thinkingDelta ? { streaming: true } : {})
  };

  return nextMessages;
}

/** 提交会话消息更新并执行 LRU 访问更新与缓存裁剪 */
export function commitSessionCacheUpdate(params: {
  state: DesktopStoreState;
  sessionId: string;
  messages?: ChatMessage[];
  preserveNonEmptyMemory?: boolean;
  touch?: boolean;
  prune?: boolean;
  activeSessionId?: string | null;
  splitSessionId?: string | null;
  streamingSessionIds?: readonly string[];
  sessions?: DesktopSessionInfo[];
}): {
  messagesBySession: Record<string, ChatMessage[]>;
  sessionAccessOrder: string[];
} {
  let nextMessagesBySession = params.state.messagesBySession;
  if (params.messages !== undefined) {
    const existingMessages = params.state.messagesBySession[params.sessionId];
    const isSessionStreaming = params.state.streamingSessionIds.includes(params.sessionId);
    const shouldKeepExisting =
      params.preserveNonEmptyMemory === true &&
      Array.isArray(existingMessages) &&
      existingMessages.length > 0 &&
      (params.messages.length === 0 ||
        (isSessionStreaming && params.messages.length < existingMessages.length));
    const effectiveMessages = shouldKeepExisting ? existingMessages : params.messages;
    const bounded = trimSessionToolCards(trimSessionMessages(effectiveMessages));
    nextMessagesBySession = {
      ...params.state.messagesBySession,
      [params.sessionId]: bounded
    };
  }

  const nextAccessOrder =
    params.touch !== false
      ? touchSessionAccess(params.state.sessionAccessOrder, params.sessionId)
      : params.state.sessionAccessOrder;

  if (params.prune === false) {
    return {
      messagesBySession: nextMessagesBySession,
      sessionAccessOrder: nextAccessOrder
    };
  }

  const pruned = pruneSessionCaches({
    messagesBySession: nextMessagesBySession,
    accessOrder: nextAccessOrder,
    activeSessionId:
      params.activeSessionId !== undefined ? params.activeSessionId : params.state.activeSessionId,
    splitSessionId:
      params.splitSessionId !== undefined ? params.splitSessionId : params.state.splitSessionId,
    streamingSessionIds: params.streamingSessionIds ?? params.state.streamingSessionIds,
    sessions: params.sessions ?? params.state.sessions
  });

  return {
    messagesBySession: pruned.messagesBySession,
    sessionAccessOrder: pruned.accessOrder
  };
}
