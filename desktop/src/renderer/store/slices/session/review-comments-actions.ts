import type { InlineReviewComment } from "@shared/protocol";
import { makeLocalId, type DesktopSliceCreator, type SessionSlice } from "../types";

type SliceSet = Parameters<DesktopSliceCreator<SessionSlice>>[0];

export type ReviewCommentsActions = Pick<
  SessionSlice,
  "addReviewComment" | "removeReviewComment" | "clearReviewComments"
>;

/**
 * 构造行内代码评审批注（Review Comments）的增删清空 Actions。
 */
export function createReviewCommentsActions(set: SliceSet): ReviewCommentsActions {
  return {
    addReviewComment: (comment) => {
      const newItem: InlineReviewComment = {
        ...comment,
        id: makeLocalId("rc"),
        createdAt: Date.now()
      };
      set((state) => ({
        reviewComments: [...state.reviewComments, newItem]
      }));
    },

    removeReviewComment: (id) => {
      set((state) => ({
        reviewComments: state.reviewComments.filter((c) => c.id !== id)
      }));
    },

    clearReviewComments: () => set({ reviewComments: [] })
  };
}
