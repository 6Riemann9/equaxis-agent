import type { BackgroundTasksSnapshot } from "@shared/protocol";
import { backgroundRetryDelayMs } from "../../../lib/background-tasks";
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
  let consecutiveFailures = 0;
  let refreshId = 0;

  const clearBackgroundSyncTimer = () => {
    if (backgroundSyncTimer !== null) {
      clearTimeout(backgroundSyncTimer);
      backgroundSyncTimer = null;
    }
  };

  const schedulePoll = (delayMs: number | null, targetCwd?: string) => {
    clearBackgroundSyncTimer();
    if (delayMs === null || typeof window === "undefined") return;
    backgroundSyncTimer = setTimeout(() => {
      backgroundSyncTimer = null;
      void get().refreshBackgroundTasks(targetCwd);
    }, delayMs);
  };

  const syncBackgroundPolling = (snapshot: BackgroundTasksSnapshot | null) => {
    const hasActive = Boolean(
      snapshot &&
        (snapshot.totalRunning > 0 ||
          snapshot.totalPendingApprovals > 0 ||
          snapshot.sessions.some((s) => s.isRunning || s.pendingApprovalCount > 0))
    );
    schedulePoll(hasActive ? 3000 : null);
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
      const requestId = ++refreshId;
      clearBackgroundSyncTimer();
      let snapshot: BackgroundTasksSnapshot;
      try {
        const api = getDesktopClient();
        if (typeof api.backgroundTasksSnapshot !== "function") return null;
        snapshot = await api.backgroundTasksSnapshot(
          targetCwd ? { cwd: targetCwd } : undefined
        );
        if (!snapshot) throw new Error("Missing background snapshot");
      } catch {
        if (requestId !== refreshId) return null;
        schedulePoll(backgroundRetryDelayMs(++consecutiveFailures), targetCwd);
        set({ backgroundTasksStale: true });
        return null;
      }
      // 焦点、重连和审批事件均可触发刷新，旧响应不能覆盖新的审批状态。
      if (requestId !== refreshId) return null;
      consecutiveFailures = 0;
      syncBackgroundPolling(snapshot);
      set({ backgroundTasks: snapshot, backgroundTasksStale: false });
      // 审批快照清空后若存在空闲且排队的会话，主动补刷下一条待发队列
      const queuedMap = get().queuedPromptsBySession;
      for (const [sid, list] of Object.entries(queuedMap)) {
        if (Array.isArray(list) && list.length > 0) {
          queueMicrotask(() => {
            void get().flushNextQueuedPrompt(sid);
          });
        }
      }
      return snapshot;
    },

    resolveBackgroundApproval: async (params) => {
      const api = getDesktopClient();
      if (typeof api.backgroundApprovalResolve !== "function") return null;
      if (params.decision === "deny" && params.sessionId) {
        // The daemon can publish an idle snapshot before the resolution event.
        get().setQueueHold(params.sessionId, "denied");
      }
      const res = await api.backgroundApprovalResolve(params).catch((error: unknown) => {
        scheduleBackgroundRefresh(0);
        throw error;
      });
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
