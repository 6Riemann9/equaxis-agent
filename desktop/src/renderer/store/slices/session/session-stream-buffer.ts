import type { AgentStreamEvent } from "@shared/protocol";
import { commitBufferedDeltaBatch, type BufferedDeltaOp } from "../session-cache-helpers";
import type { DesktopSliceCreator, SessionSlice } from "../types";

type SliceSet = Parameters<DesktopSliceCreator<SessionSlice>>[0];

export const STREAM_THROTTLE_MS = 24;

export interface SessionStreamBuffer {
  enqueueDeltaEvent: (
    event: Extract<AgentStreamEvent, { type: "text_delta" | "thinking_delta" | "tool_update" }>
  ) => void;
  flushPendingDeltas: () => void;
  clearSessionPendingDeltas: (sessionId: string) => void;
}

/**
 * 创建高频流式增量（text/thinking/tool_update）的节流批处理缓冲器，降低 Store 与 React 重渲染频率。
 */
export function createSessionStreamBuffer(opts: {
  set: SliceSet;
  onDeltaEnqueued?: (sessionId: string) => void;
}): SessionStreamBuffer {
  const pendingDeltaMap = new Map<string, BufferedDeltaOp>();
  let deltaFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let lastDeltaCommitAt = 0;

  const clearSessionPendingDeltas = (sessionId: string) => {
    for (const [key, op] of pendingDeltaMap.entries()) {
      if (op.sessionId === sessionId) {
        pendingDeltaMap.delete(key);
      }
    }
    if (pendingDeltaMap.size === 0 && deltaFlushTimer !== null) {
      clearTimeout(deltaFlushTimer);
      deltaFlushTimer = null;
    }
  };

  const flushPendingDeltas = () => {
    if (deltaFlushTimer !== null) {
      clearTimeout(deltaFlushTimer);
      deltaFlushTimer = null;
    }
    if (pendingDeltaMap.size === 0) return;

    const ops = Array.from(pendingDeltaMap.values());
    pendingDeltaMap.clear();
    lastDeltaCommitAt = Date.now();

    const opsBySession = new Map<string, BufferedDeltaOp[]>();
    for (const op of ops) {
      const list = opsBySession.get(op.sessionId);
      if (list) {
        list.push(op);
      } else {
        opsBySession.set(op.sessionId, [op]);
      }
    }

    opts.set((state) => commitBufferedDeltaBatch(state, opsBySession));
  };

  const enqueueDeltaEvent = (
    event: Extract<AgentStreamEvent, { type: "text_delta" | "thinking_delta" | "tool_update" }>
  ) => {
    opts.onDeltaEnqueued?.(event.sessionId);
    if (event.type === "tool_update" && !event.output) return;

    const key = `${event.sessionId}\0${event.messageId}`;
    let op = pendingDeltaMap.get(key);
    if (!op) {
      op = {
        sessionId: event.sessionId,
        messageId: event.messageId,
        textDelta: "",
        thinkingDelta: "",
        toolUpdates: new Map<string, string>()
      };
      pendingDeltaMap.set(key, op);
    }

    if (event.type === "text_delta") {
      op.textDelta += event.delta;
    } else if (event.type === "thinking_delta") {
      op.thinkingDelta += event.delta;
    } else {
      op.toolUpdates.set(event.toolId, event.output);
    }

    const now = Date.now();
    if (deltaFlushTimer === null && now - lastDeltaCommitAt >= STREAM_THROTTLE_MS) {
      flushPendingDeltas();
      return;
    }

    if (deltaFlushTimer === null) {
      const delay = Math.max(1, STREAM_THROTTLE_MS - (now - lastDeltaCommitAt));
      deltaFlushTimer = setTimeout(() => {
        deltaFlushTimer = null;
        flushPendingDeltas();
      }, delay);
    }
  };

  return {
    enqueueDeltaEvent,
    flushPendingDeltas,
    clearSessionPendingDeltas
  };
}
