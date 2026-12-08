import type { BackgroundTasksSnapshot } from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { fetchVisibleApprovals } from "../session-helpers";
import type { DesktopSliceCreator, SessionSlice } from "../types";

type SliceSet = Parameters<DesktopSliceCreator<SessionSlice>>[0];
type SliceGet = Parameters<DesktopSliceCreator<SessionSlice>>[1];

export type SessionBackgroundSyncActions = Pick<
  SessionSlice,
  "refreshBackgroundTasks" | "resolveBackgroundApproval"
> & {
  scheduleBackgroundRefresh: (delayMs?: number) => void;
};

/**
 * 构造后台运行任务轮询、防抖刷新与跨会话审批处置动作。
 */
export function createSessionBackgroundSync(
  set: SliceSet,
  get: SliceGet
): SessionBackgroundSyncActions {
  let backgroundSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let backgroundDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  const clearBackgroundSyncTimer = () => {
    if (backgroundSyncTimer !== null) {
      clearTimeout(backgroundSyncTimer);
      backgroundSyncTimer = null;
    }
  };

  const syncBackgroundPolling = (snapshot: BackgroundTasksSnapshot | null) => {
    clearBackgroundSyncTimer();
    const hasActive = Boolean(
      snapshot &&
        (snapshot.totalRunning > 0 ||
          snapshot.totalPendingApprovals > 0 ||
          snapshot.sessions.some((s) => s.isRunning || s.pendingApprovalCount > 0))
    );
    if (!hasActive || typeof window === "undefined") return;
    backgroundSyncTimer = setTimeout(() => {
      backgroundSyncTimer = null;
      void get().refreshBackgroundTasks();
    }, 3000);
  };

  const scheduleBackgroundRefresh = (delayMs = 150) => {
    if (delayMs <= 0) {
      if (backgroundDebounceTimer !== null) {
        clearTimeout(backgroundDebounceTimer);
        backgroundDebounceTimer = null;
      }
      void get().refreshBackgroundTasks();
      return;
    }
    if (backgroundDebounceTimer !== null) return;
    backgroundDebounceTimer = setTimeout(() => {
      backgroundDebounceTimer = null;
      void get().refreshBackgroundTasks();
    }, delayMs);
  };

  return {
    scheduleBackgroundRefresh,

    refreshBackgroundTasks: async (targetCwd) => {
      const api = getDesktopClient();
      if (typeof api.backgroundTasksSnapshot !== "function") return null;
      try {
        const snapshot = await api.backgroundTasksSnapshot(
          targetCwd ? { cwd: targetCwd } : undefined
        );
        set({ backgroundTasks: snapshot });
        syncBackgroundPolling(snapshot);
        return snapshot;
      } catch {
        clearBackgroundSyncTimer();
        return null;
      }
    },

    resolveBackgroundApproval: async (params) => {
      const api = getDesktopClient();
      if (typeof api.backgroundApprovalResolve !== "function") return null;
      const res = await api.backgroundApprovalResolve(params);
      await get().refreshBackgroundTasks();
      const targetCwd = params.cwd || get().cwd;
      if (targetCwd) {
        void fetchVisibleApprovals(api, get(), { primaryCwd: targetCwd })
          .then((approvals) => {
            if (get().cwd === targetCwd) {
              set({ approvals });
            }
          })
          .catch(() => undefined);
      }
      return res;
    }
  };
}
