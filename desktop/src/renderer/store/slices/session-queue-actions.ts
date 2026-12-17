import {
  appendQueuedPrompt,
  clearQueueEditDraftInMap,
  clearQueueHold,
  clearSessionQueueFromMap,
  createQueuedPromptItem,
  hasActiveQueueEdit,
  hasQueuedPromptExtras,
  isWorkspaceKnownUnavailable,
  isWorkspaceUnavailableMessage,
  moveQueuedPrompt,
  queueMatchesProject,
  prependQueuedPrompt,
  rebuildQueuedPromptPrefix,
  removeQueuedPromptFromMap,
  setQueueEditDraftInMap,
  takeQueuedPromptFromMap,
  updateQueuedPromptInMap,
  type QueuedPromptItem
} from "../../lib/prompt-queue";
import { syncSessionReviewComments } from "./session/review-comments-actions";
import { isSessionAborting } from "../../lib/abort-state";
import { getDesktopClient } from "../../lib/client";
import { queueWriteBarrier } from "../window-queue-recovery";
import type { DesktopSliceCreator, SessionSlice } from "./types";

type SliceSet = Parameters<DesktopSliceCreator<SessionSlice>>[0];
type SliceGet = Parameters<DesktopSliceCreator<SessionSlice>>[1];

export type PromptQueueActions = Pick<
  SessionSlice,
  | "enqueuePrompt"
  | "updateQueuedPrompt"
  | "setQueueEditDraft"
  | "clearQueueEditDraft"
  | "setQueueHold"
  | "moveQueuedPrompt"
  | "removeQueuedPrompt"
  | "discardQueuedPrompts"
  | "rebindQueuedPromptsToCwd"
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
      if (!taken) return state;
      const nextDrafts = clearQueueEditDraftInMap(state.queueEditDraftsBySession, sessionId, taken.id);
      return {
        queuedPromptsBySession: res.nextMap,
        queueHolds: res.nextMap[sessionId] ? state.queueHolds : clearQueueHold(state.queueHolds, sessionId),
        ...(nextDrafts !== state.queueEditDraftsBySession ? { queueEditDraftsBySession: nextDrafts } : {})
      };
    });
    return taken;
  };

  const dispatchQueuedItem = async (
    sessionId: string,
    item: QueuedPromptItem,
    explicit: boolean
  ): Promise<boolean> => {
    let ok = false;
    let unavailableWorkspace = isWorkspaceKnownUnavailable(
      get().registeredProjects,
      item.ownerCwd ?? get().sessions.find(s => s.id === sessionId)?.cwd
    );
    try {
      const barrier = queueWriteBarrier(get, sessionId);
      if (barrier && !await barrier) throw new Error("Queue removal could not be confirmed");
      // The active workspace, agent and approval state can change during a disk write.
      const current = get();
      const owner = current.sessions.find(s => s.id === sessionId);
      const remote = current.backgroundTasks?.sessions?.find(s => s.sessionId === sessionId);
      const busy = isSessionBusy(sessionId);
      if (isWorkspaceKnownUnavailable(current.registeredProjects, owner?.cwd ?? item.ownerCwd)) {
        unavailableWorkspace = true;
        throw new Error("workspace_unavailable");
      }
      if (!owner || owner.cwd !== item.ownerCwd || (remote?.cwd && remote.cwd !== owner.cwd) ||
          hasPendingApproval(sessionId) || remote?.pendingApprovalCount || isSessionAborting(sessionId) ||
          (!explicit && (busy || remote?.isRunning || current.backgroundTasksStale ||
            manuallyAbortedSessions.has(sessionId) || current.queueHolds[sessionId] ||
            hasActiveQueueEdit(current.queuedPromptsBySession, current.queueEditDraftsBySession, sessionId)))) {
        throw new Error("Queue dispatch was interrupted");
      }
      const effectivePrefix = rebuildQueuedPromptPrefix(
        item.text,
        item.promptPrefix,
        current.locale ?? "zh"
      );
      ok = Boolean(
        await get().sendPrompt(item.text, item.reviewComments ?? [], {
          targetSessionId: sessionId,
          expectedCwd: item.ownerCwd,
          images: item.images,
          displayAttachments: item.displayAttachments,
          promptPrefix: effectivePrefix,
          ...(busy ? { streamingBehavior: "steer" as const } : {})
        })
      );
    } catch (err) {
      if (err instanceof Error && isWorkspaceUnavailableMessage(err.message)) {
        unavailableWorkspace = true;
      }
      ok = false;
    }
    if (!ok) {
      set((state) => state.sessions.some(s => s.id === sessionId) ? {
        queuedPromptsBySession: prependQueuedPrompt(state.queuedPromptsBySession, sessionId, item),
        queueHolds: {
          ...state.queueHolds,
          [sessionId]: isSessionAborting(sessionId)
            ? "stopped"
            : unavailableWorkspace
              ? "unavailable"
              : state.queueHolds[sessionId] ?? "failed"
        }
      } : state);
    }
    return ok;
  };

  const canDispatch = (sid: string) => Boolean(sid && !isSessionAborting(sid) &&
    get().sessions.some(s => s.id === sid) && !flushingQueueSessions.has(sid) && !hasPendingApproval(sid));

  // Automatic and explicit sends share one lock. A rejected dispatch must
  // return to the queue paused, even if a background refresh races the send.
  const deliver = async (sessionId: string, itemId?: string) => {
    if (!canDispatch(sessionId)) return false;
    const busy = isSessionBusy(sessionId);
    const state = get();
    const remote = state.backgroundTasks?.sessions?.find(s => s.sessionId === sessionId);
    const cwd = state.sessions.find(s => s.id === sessionId)?.cwd;
    const items = state.queuedPromptsBySession[sessionId] ?? [];
    if (isWorkspaceKnownUnavailable(state.registeredProjects, cwd) || state.queueHolds[sessionId] === "unavailable") {
      if (state.queueHolds[sessionId] !== "unavailable") state.setQueueHold(sessionId, "unavailable");
      return false;
    }
    if (state.queueHolds[sessionId] === "moved" || !queueMatchesProject(items, cwd) || (remote?.cwd && remote.cwd !== cwd)) {
      if (state.queueHolds[sessionId] !== "moved") state.setQueueHold(sessionId, "moved");
      return false;
    }
    if (!itemId && (busy || remote?.isRunning || remote?.pendingApprovalCount || state.backgroundTasksStale ||
        manuallyAbortedSessions.has(sessionId) || state.queueHolds?.[sessionId] ||
        hasActiveQueueEdit(state.queuedPromptsBySession, state.queueEditDraftsBySession, sessionId))) return false;
    flushingQueueSessions.add(sessionId);
    try {
      const item = popQueuedItem(sessionId, itemId);
      if (!item) return false;
      return await dispatchQueuedItem(sessionId, item, Boolean(itemId));
    } finally {
      flushingQueueSessions.delete(sessionId);
    }
  };

  return {
    setQueueHold: (sessionId, reason) => {
      if (!get().queuedPromptsBySession[sessionId]?.length) return;
      const currentHold = get().queueHolds[sessionId];
      if (reason !== "unavailable" && (currentHold === "moved" || currentHold === "unavailable")) {
        if (currentHold === "unavailable" && reason === null) {
          const ownerCwd = get().sessions.find(s => s.id === sessionId)?.cwd;
          if (!ownerCwd || isWorkspaceKnownUnavailable(get().registeredProjects, ownerCwd)) return;
        } else {
          return;
        }
      }
      if (
        !reason &&
        (isSessionAborting(sessionId) ||
          hasActiveQueueEdit(get().queuedPromptsBySession, get().queueEditDraftsBySession, sessionId))
      ) {
        return;
      }
      set(state => ({ queueHolds: reason ? { ...state.queueHolds, [sessionId]: reason }
        : clearQueueHold(state.queueHolds, sessionId) }));
      if (!reason) {
        manuallyAbortedSessions.delete(sessionId);
        queueMicrotask(() => void get().flushNextQueuedPrompt(sessionId));
      }
    },
    moveQueuedPrompt: (sessionId, itemId, direction) => {
      set(state => ({ queuedPromptsBySession: moveQueuedPrompt(state.queuedPromptsBySession, sessionId, itemId, direction) }));
    },
    enqueuePrompt: (params) => {
      const sid = params.sessionId ?? get().activeSessionId;
      if (!sid) return null;
      const ownerCwd = get().sessions.find(s => s.id === sid)?.cwd;
      if (!ownerCwd || !queueMatchesProject(get().queuedPromptsBySession[sid] ?? [], ownerCwd)) return null;
      const item = createQueuedPromptItem({ ...params, sessionId: sid, ownerCwd });
      set((state) => {
        const shouldClearComments = Boolean(params.reviewComments?.length);
        const nextCommentsBySession = shouldClearComments
          ? syncSessionReviewComments(state.reviewCommentsBySession, sid, [])
          : state.reviewCommentsBySession;
        return {
          queuedPromptsBySession: appendQueuedPrompt(state.queuedPromptsBySession, sid, item),
          ...(manuallyAbortedSessions.has(sid) ? { queueHolds: { ...state.queueHolds, [sid]: "stopped" as const } } : {}),
          ...(shouldClearComments
            ? {
                ...(state.activeSessionId === sid ? { reviewComments: [] } : {}),
                ...(nextCommentsBySession !== state.reviewCommentsBySession
                  ? { reviewCommentsBySession: nextCommentsBySession }
                  : {})
              }
            : {})
        };
      });
      // 若恰好在回合收尾临界帧入队导致会话已空闲且无挂起审批，微任务兜底立即出队防永久滞留
      if (!isSessionBusy(sid) && !hasPendingApproval(sid) && !manuallyAbortedSessions.has(sid)) {
        queueMicrotask(() => {
          void get().flushNextQueuedPrompt(sid);
        });
      }
      return item;
    },

    updateQueuedPrompt: (sessionId, itemId, text) => {
      set((state) => {
        const nextQueueMap = updateQueuedPromptInMap(
          state.queuedPromptsBySession,
          sessionId,
          itemId,
          text,
          state.locale ?? "zh"
        );
        const existingItem = state.queuedPromptsBySession[sessionId]?.find((it) => it.id === itemId);
        const canClearDraft =
          nextQueueMap !== state.queuedPromptsBySession ||
          Boolean(text.trim() || (existingItem && hasQueuedPromptExtras(existingItem)));
        const nextDrafts = canClearDraft
          ? clearQueueEditDraftInMap(state.queueEditDraftsBySession, sessionId, itemId)
          : state.queueEditDraftsBySession;
        return {
          queuedPromptsBySession: nextQueueMap,
          ...(nextDrafts !== state.queueEditDraftsBySession
            ? { queueEditDraftsBySession: nextDrafts }
            : {})
        };
      });
    },

    setQueueEditDraft: (sessionId, itemId, draft) => {
      if (!sessionId || !itemId) return;
      set((state) => {
        const nextDrafts = setQueueEditDraftInMap(
          state.queueEditDraftsBySession,
          sessionId,
          itemId,
          draft
        );
        const hasItem = Boolean(
          state.queuedPromptsBySession[sessionId]?.some((it) => it.id === itemId)
        );
        const shouldHold = hasItem && !state.queueHolds[sessionId];
        if (nextDrafts === state.queueEditDraftsBySession && !shouldHold) {
          return state;
        }
        return {
          queueEditDraftsBySession: nextDrafts,
          ...(shouldHold ? { queueHolds: { ...state.queueHolds, [sessionId]: "editing" as const } } : {})
        };
      });
    },

    clearQueueEditDraft: (sessionId, itemId) => {
      if (!sessionId) return;
      set((state) => {
        const nextDrafts = clearQueueEditDraftInMap(state.queueEditDraftsBySession, sessionId, itemId);
        return nextDrafts === state.queueEditDraftsBySession
          ? state
          : { queueEditDraftsBySession: nextDrafts };
      });
    },

    removeQueuedPrompt: (sessionId, itemId) => {
      set(state => {
        const next = removeQueuedPromptFromMap(state.queuedPromptsBySession, sessionId, itemId);
        const nextDrafts = clearQueueEditDraftInMap(state.queueEditDraftsBySession, sessionId, itemId);
        return {
          queuedPromptsBySession: next,
          queueHolds: next[sessionId] ? state.queueHolds : clearQueueHold(state.queueHolds, sessionId),
          ...(nextDrafts !== state.queueEditDraftsBySession
            ? { queueEditDraftsBySession: nextDrafts }
            : {})
        };
      });
    },

    discardQueuedPrompts: (sessionId) => {
      set(state => {
        const nextDrafts = clearQueueEditDraftInMap(state.queueEditDraftsBySession, sessionId);
        return {
          queuedPromptsBySession: clearSessionQueueFromMap(state.queuedPromptsBySession, sessionId),
          queueHolds: clearQueueHold(state.queueHolds, sessionId),
          ...(nextDrafts !== state.queueEditDraftsBySession
            ? { queueEditDraftsBySession: nextDrafts }
            : {})
        };
      });
    },

    rebindQueuedPromptsToCwd: async (sessionId, nextCwd) => {
      const owner = get().sessions.find(s => s.id === sessionId);
      const items = get().queuedPromptsBySession[sessionId];
      if (
        !owner ||
        !nextCwd ||
        owner.cwd !== nextCwd ||
        !items?.length ||
        !canDispatch(sessionId) ||
        isWorkspaceKnownUnavailable(get().registeredProjects, nextCwd)
      ) {
        return false;
      }
      try {
        if (!await getDesktopClient().sessionPendingQueueCanRebind({ id: sessionId, cwd: nextCwd, path: owner.path })) return false;
      } catch {
        return false;
      }
      const current = get();
      const latest = current.sessions.find(s => s.id === sessionId);
      const remote = current.backgroundTasks?.sessions?.find(s => s.sessionId === sessionId);
      if (current.queuedPromptsBySession[sessionId] !== items || latest?.cwd !== nextCwd ||
          latest.path !== owner.path || !canDispatch(sessionId) || (remote?.cwd && remote.cwd !== nextCwd)) return false;
      set({
        queuedPromptsBySession: { ...current.queuedPromptsBySession,
          [sessionId]: items.map(item => ({ ...item, ownerCwd: nextCwd })) },
        queueHolds: { ...current.queueHolds, [sessionId]: "manual" }
      });
      return true;
    },

    steerQueuedPrompt: (sessionId, itemId) => deliver(sessionId, itemId),
    flushNextQueuedPrompt: sessionId => deliver(sessionId)
  };
}
