import {
  appendQueuedPrompt,
  createQueuedPromptItem,
  prependQueuedPrompt,
  removeQueuedPromptFromMap,
  takeQueuedPromptFromMap,
  updateQueuedPromptInMap,
  type QueuedPromptItem
} from "../../lib/prompt-queue";
import type { DesktopSliceCreator, SessionSlice } from "./types";

type SliceSet = Parameters<DesktopSliceCreator<SessionSlice>>[0];
type SliceGet = Parameters<DesktopSliceCreator<SessionSlice>>[1];

export type PromptQueueActions = Pick<
  SessionSlice,
  | "enqueuePrompt"
  | "updateQueuedPrompt"
  | "removeQueuedPrompt"
  | "steerQueuedPrompt"
  | "flushNextQueuedPrompt"
>;

/** 构造会话待发送队列的状态机动作（入队 / 行内编辑 / 取消 / 立即插队 / 回合结束后自动出队） */
export function createPromptQueueActions(
  set: SliceSet,
  get: SliceGet,
  manuallyAbortedSessions: Set<string>,
  flushingQueueSessions: Set<string>,
  approvalSessionById?: ReadonlyMap<string, string>
): PromptQueueActions {
  const isSessionBusy = (sessionId: string): boolean => {
    const st = get();
    return Boolean(
      st.sessions.find((s) => s.id === sessionId)?.isRunning ||
        st.streamingSessionIds.includes(sessionId)
    );
  };

  const hasPendingApproval = (sessionId: string): boolean => {
    const st = get();
    if (
      st.backgroundTasks?.pendingApprovals?.some(
        (a) => a.sessionId === sessionId && (!a.status || a.status === "pending")
      )
    ) {
      return true;
    }
    return st.approvals.some((a) => {
      if (a.status && a.status !== "pending") return false;
      const owner =
        (a as { sessionId?: string }).sessionId ??
        approvalSessionById?.get(a.id) ??
        st.activeSessionId;
      return owner === sessionId;
    });
  };

  const popQueuedItem = (sessionId: string, itemId?: string): QueuedPromptItem | null => {
    let taken: QueuedPromptItem | null = null;
    set((state) => {
      const res = takeQueuedPromptFromMap(state.queuedPromptsBySession, sessionId, itemId);
      taken = res.item;
      return taken ? { queuedPromptsBySession: res.nextMap } : state;
    });
    return taken;
  };

  const dispatchQueuedItem = async (
    sessionId: string,
    item: QueuedPromptItem,
    streamingBehavior?: "steer"
  ): Promise<boolean> => {
    let ok = false;
    try {
      ok = Boolean(
        await get().sendPrompt(item.text, item.reviewComments ?? [], {
          targetSessionId: sessionId,
          images: item.images,
          displayAttachments: item.displayAttachments,
          promptPrefix: item.promptPrefix,
          ...(streamingBehavior ? { streamingBehavior } : {})
        })
      );
    } catch {
      ok = false;
    }
    if (!ok) {
      set((state) => ({
        queuedPromptsBySession: prependQueuedPrompt(state.queuedPromptsBySession, sessionId, item)
      }));
    }
    return ok;
  };

  return {
    enqueuePrompt: (params) => {
      const sid = params.sessionId ?? get().activeSessionId;
      if (!sid) return null;
      const item = createQueuedPromptItem({ ...params, sessionId: sid });
      set((state) => ({
        queuedPromptsBySession: appendQueuedPrompt(state.queuedPromptsBySession, sid, item),
        ...(params.reviewComments?.length ? { reviewComments: [] } : {})
      }));
      return item;
    },

    updateQueuedPrompt: (sessionId, itemId, text) => {
      set((state) => ({
        queuedPromptsBySession: updateQueuedPromptInMap(
          state.queuedPromptsBySession,
          sessionId,
          itemId,
          text
        )
      }));
    },

    removeQueuedPrompt: (sessionId, itemId) => {
      set((state) => ({
        queuedPromptsBySession: removeQueuedPromptFromMap(
          state.queuedPromptsBySession,
          sessionId,
          itemId
        )
      }));
    },

    steerQueuedPrompt: async (sessionId, itemId) => {
      const item = popQueuedItem(sessionId, itemId);
      if (!item) return false;
      return dispatchQueuedItem(sessionId, item, isSessionBusy(sessionId) ? "steer" : undefined);
    },

    flushNextQueuedPrompt: async (sessionId) => {
      if (
        !sessionId ||
        flushingQueueSessions.has(sessionId) ||
        manuallyAbortedSessions.has(sessionId) ||
        isSessionBusy(sessionId) ||
        hasPendingApproval(sessionId)
      ) {
        return false;
      }
      const item = popQueuedItem(sessionId);
      if (!item) return false;
      flushingQueueSessions.add(sessionId);
      try {
        return await dispatchQueuedItem(sessionId, item);
      } finally {
        flushingQueueSessions.delete(sessionId);
      }
    }
  };
}
