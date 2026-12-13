import { getDesktopClient } from "../../../lib/client";
import type { DesktopSliceCreator, SessionSlice } from "../types";
import { settleStreamingMessages } from "./session-event-reducer";

type SliceSet = Parameters<DesktopSliceCreator<SessionSlice>>[0];
type SliceGet = Parameters<DesktopSliceCreator<SessionSlice>>[1];

export const STREAMING_WATCHDOG_INTERVAL_MS = 20_000;
export const STREAMING_WATCHDOG_TIMEOUT_MS = 30_000;

export type WatchdogApprovalLike =
  | string
  | {
      id?: string;
      sessionId?: string;
      status?: string;
    };

/**
 * 筛选处于 `streamingSessionIds` 中、超过 `timeoutMs` 无任何流式事件且当前无待审批卡片的会话 ID。
 */
export function findStaleStreamingSessionIds(
  streamingIds: readonly string[],
  lastEventAtBySession: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  pendingApprovals:
    | ReadonlyArray<WatchdogApprovalLike>
    | ReadonlySet<string>
    | ReadonlyMap<string, unknown> = [],
  now: number = Date.now(),
  timeoutMs: number = STREAMING_WATCHDOG_TIMEOUT_MS
): string[] {
  if (!Array.isArray(streamingIds) || streamingIds.length === 0) return [];

  const sessionsWithApprovals = new Set<string>();
  if (pendingApprovals instanceof Set) {
    for (const sid of pendingApprovals) {
      if (typeof sid === "string" && sid) sessionsWithApprovals.add(sid);
    }
  } else if (pendingApprovals instanceof Map) {
    for (const [sid, active] of pendingApprovals.entries()) {
      if (typeof sid === "string" && sid && active) sessionsWithApprovals.add(sid);
    }
  } else if (Array.isArray(pendingApprovals)) {
    for (const item of pendingApprovals) {
      if (typeof item === "string") {
        if (item) sessionsWithApprovals.add(item);
      } else if (item && typeof item === "object") {
        if (item.status && item.status !== "pending") continue;
        if (typeof item.sessionId === "string" && item.sessionId) {
          sessionsWithApprovals.add(item.sessionId);
        }
      }
    }
  }

  const readLastEventAt = (sessionId: string): number | undefined => {
    if (lastEventAtBySession instanceof Map) {
      return lastEventAtBySession.get(sessionId);
    }
    if (lastEventAtBySession && typeof lastEventAtBySession === "object") {
      const value = (lastEventAtBySession as Record<string, number>)[sessionId];
      return typeof value === "number" ? value : undefined;
    }
    return undefined;
  };

  const stale: string[] = [];
  for (const sessionId of streamingIds) {
    if (!sessionId || sessionsWithApprovals.has(sessionId)) continue;
    const lastAt = readLastEventAt(sessionId);
    if (lastAt === undefined || !Number.isFinite(lastAt)) continue;
    if (now - lastAt >= timeoutMs) {
      stale.push(sessionId);
    }
  }
  return stale;
}

export interface SessionWatchdog {
  clearStreamingWatchdog: () => void;
  scheduleStreamingWatchdog: () => void;
  syncStreamingWatchdog: () => void;
  runStreamingWatchdogCheck: () => Promise<void>;
}

/**
 * 创建流式状态看门狗：定期核对超时的运行中会话并同步服务端真实状态，防止卡死残留。
 */
export function createSessionWatchdog(opts: {
  get: SliceGet;
  set: SliceSet;
  lastEventAtBySession: Map<string, number>;
  approvalSessionById: ReadonlyMap<string, string>;
  clearSessionPendingDeltas: (sessionId: string) => void;
  hasPendingStreamWork?: () => boolean;
}): SessionWatchdog {
  let streamingWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let streamingWatchdogInFlight = false;

  const clearStreamingWatchdog = () => {
    if (streamingWatchdogTimer !== null) {
      clearTimeout(streamingWatchdogTimer);
      streamingWatchdogTimer = null;
    }
  };

  const scheduleStreamingWatchdog = () => {
    if (streamingWatchdogTimer !== null) return;
    if (opts.get().streamingSessionIds.length === 0 && !opts.hasPendingStreamWork?.()) return;
    const timer = setTimeout(() => {
      streamingWatchdogTimer = null;
      void runStreamingWatchdogCheck();
    }, STREAMING_WATCHDOG_INTERVAL_MS);
    if (timer && typeof (timer as unknown as { unref?: () => void }).unref === "function") {
      (timer as unknown as { unref: () => void }).unref();
    }
    streamingWatchdogTimer = timer;
  };

  const syncStreamingWatchdog = () => {
    const streamingIds = opts.get().streamingSessionIds;
    if (streamingIds.length === 0 && !opts.hasPendingStreamWork?.()) {
      clearStreamingWatchdog();
      opts.lastEventAtBySession.clear();
      return;
    }
    const now = Date.now();
    for (const sid of streamingIds) {
      if (!opts.lastEventAtBySession.has(sid)) {
        opts.lastEventAtBySession.set(sid, now);
      }
    }
    for (const sid of [...opts.lastEventAtBySession.keys()]) {
      if (!streamingIds.includes(sid) && !opts.hasPendingStreamWork?.()) {
        opts.lastEventAtBySession.delete(sid);
      }
    }
    scheduleStreamingWatchdog();
  };

  const runStreamingWatchdogCheck = async () => {
    const state = opts.get();
    if (state.streamingSessionIds.length === 0) {
      clearStreamingWatchdog();
      opts.lastEventAtBySession.clear();
      return;
    }
    if (streamingWatchdogInFlight) {
      scheduleStreamingWatchdog();
      return;
    }

    const checkStartedAt = Date.now();
    const effectiveApprovals: WatchdogApprovalLike[] = [
      ...(state.backgroundTasks?.pendingApprovals ?? []),
      ...state.approvals.map((a) => ({
        id: a.id,
        status: a.status,
        sessionId:
          (a as { sessionId?: string }).sessionId ??
          opts.approvalSessionById.get(a.id) ??
          state.activeSessionId ??
          undefined
      }))
    ];

    const staleIds = findStaleStreamingSessionIds(
      state.streamingSessionIds,
      opts.lastEventAtBySession,
      effectiveApprovals,
      checkStartedAt,
      STREAMING_WATCHDOG_TIMEOUT_MS
    );

    if (staleIds.length === 0) {
      syncStreamingWatchdog();
      return;
    }

    const api = getDesktopClient();
    if (typeof api.sessionsList !== "function") {
      syncStreamingWatchdog();
      return;
    }

    streamingWatchdogInFlight = true;
    try {
      const serverSessions = await api.sessionsList();
      if (Array.isArray(serverSessions)) {
        const serverRunningById = new Map<string, boolean>();
        for (const s of serverSessions) {
          serverRunningById.set(s.id, Boolean(s.isRunning));
        }

        const toStopIds: string[] = [];
        for (const sid of staleIds) {
          const latestEventAt = opts.lastEventAtBySession.get(sid);
          if (latestEventAt !== undefined && latestEventAt > checkStartedAt) {
            continue;
          }
          if (serverRunningById.get(sid) === true) {
            opts.lastEventAtBySession.set(sid, Date.now());
          } else {
            toStopIds.push(sid);
            opts.lastEventAtBySession.delete(sid);
            opts.clearSessionPendingDeltas(sid);
          }
        }

        if (toStopIds.length > 0) {
          const toStopSet = new Set(toStopIds);
          opts.set((cur) => {
            const nextStreamingIds = cur.streamingSessionIds.filter((id) => !toStopSet.has(id));
            const nextSessions = cur.sessions.map((s) =>
              toStopSet.has(s.id) ? { ...s, isRunning: false } : s
            );
            let nextMessagesBySession = cur.messagesBySession;
            for (const sid of toStopIds) {
              const msgs = nextMessagesBySession[sid];
              if (!msgs) continue;
              // 超时收尾统一收敛流式消息并将残留 running 工具置为 aborted，解除 LRU 缓存驱逐阻塞
              const settled = settleStreamingMessages(msgs, false);
              if (settled !== msgs) {
                if (nextMessagesBySession === cur.messagesBySession) {
                  nextMessagesBySession = { ...cur.messagesBySession };
                }
                nextMessagesBySession[sid] = settled;
              }
            }
            return {
              sessions: nextSessions,
              streamingSessionIds: nextStreamingIds,
              ...(nextMessagesBySession !== cur.messagesBySession
                ? { messagesBySession: nextMessagesBySession }
                : {})
            };
          });
          // A missing completion event cannot establish whether the previous step succeeded.
          for (const sid of toStopIds) {
            if ((opts.get().queuedPromptsBySession[sid]?.length ?? 0) > 0) {
              opts.get().setQueueHold(sid, "interrupted");
            }
          }
        }
      }
    } catch {
      // catch-ok: 流式看门狗校验请求异常时等待下一轮扫描重试
    } finally {
      streamingWatchdogInFlight = false;
      syncStreamingWatchdog();
    }
  };

  return {
    clearStreamingWatchdog,
    scheduleStreamingWatchdog,
    syncStreamingWatchdog,
    runStreamingWatchdogCheck
  };
}
