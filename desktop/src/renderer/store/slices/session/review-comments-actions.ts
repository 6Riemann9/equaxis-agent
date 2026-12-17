import type { InlineReviewComment } from "@shared/protocol";
import { makeLocalId, type DesktopSliceCreator, type SessionSlice } from "../types";

type SliceSet = Parameters<DesktopSliceCreator<SessionSlice>>[0];

export type ReviewCommentsActions = Pick<
  SessionSlice,
  "addReviewComment" | "removeReviewComment" | "clearReviewComments"
>;

/**
 * 将指定会话的行内代码评审批注同步写入按 sessionId 隔离的映射中（空数组时移除键以防缓存膨胀）。
 */
export function syncSessionReviewComments(
  map: Record<string, InlineReviewComment[]> | undefined,
  sessionId: string | null | undefined,
  comments: InlineReviewComment[]
): Record<string, InlineReviewComment[]> {
  const base = map ?? {};
  if (!sessionId) return base;
  if (comments.length === 0) {
    if (!(sessionId in base)) return base;
    const next = { ...base };
    delete next[sessionId];
    return next;
  }
  return { ...base, [sessionId]: comments };
}

/**
 * 构造行内代码评审批注（Review Comments）的增删清空 Actions（严格按 sessionId 隔离）。
 */
export function createReviewCommentsActions(set: SliceSet): ReviewCommentsActions {
  return {
    addReviewComment: (comment, sessionId) => {
      const newItem: InlineReviewComment = {
        ...comment,
        id: makeLocalId("rc"),
        createdAt: Date.now()
      };
      set((state) => {
        const targetId = sessionId ?? state.activeSessionId;
        const isPrimary = !sessionId || sessionId === state.activeSessionId;
        const prevList = isPrimary
          ? state.reviewComments
          : state.reviewCommentsBySession?.[sessionId!] ?? [];
        const nextList = [...prevList, newItem];
        const nextBySession = syncSessionReviewComments(
          state.reviewCommentsBySession,
          targetId,
          nextList
        );
        return isPrimary
          ? { reviewComments: nextList, reviewCommentsBySession: nextBySession }
          : { reviewCommentsBySession: nextBySession };
      });
    },

    removeReviewComment: (id, sessionId) => {
      set((state) => {
        const targetId = sessionId ?? state.activeSessionId;
        const isPrimary = !sessionId || sessionId === state.activeSessionId;
        const prevList = isPrimary
          ? state.reviewComments
          : state.reviewCommentsBySession?.[sessionId!] ?? [];
        const nextList = prevList.filter((c) => c.id !== id);
        const nextBySession = syncSessionReviewComments(
          state.reviewCommentsBySession,
          targetId,
          nextList
        );
        return isPrimary
          ? { reviewComments: nextList, reviewCommentsBySession: nextBySession }
          : { reviewCommentsBySession: nextBySession };
      });
    },

    clearReviewComments: (sessionId) => {
      set((state) => {
        const targetId = sessionId ?? state.activeSessionId;
        const isPrimary = !sessionId || sessionId === state.activeSessionId;
        const nextBySession = syncSessionReviewComments(
          state.reviewCommentsBySession,
          targetId,
          []
        );
        return isPrimary
          ? { reviewComments: [], reviewCommentsBySession: nextBySession }
          : { reviewCommentsBySession: nextBySession };
      });
    }
  };
}
