import {
  PERMISSION_MODES,
  type AgentStreamEvent,
  type BackgroundTasksSnapshot,
  type ChatMessage,
  type InlineReviewComment,
  type PermissionMode,
  type SideChatMessage,
  type ToolExecutionCard
} from "@shared/protocol";
import { shouldAutoPreviewWrittenHtml } from "../../lib/chat-file-links";
import { getDesktopClient } from "../../lib/client";
import { translate } from "../../lib/i18n";
import { resolveEffectiveProjectDefault, resolveSyncedActiveModel } from "../../lib/model-identity";
import {
  resolveEffectiveDefaultPermissionMode,
  resolveSessionTargetPermissionMode
} from "../../lib/permission-defaults";
import { clearSessionQueueFromMap } from "../../lib/prompt-queue";
import { playNotificationSound } from "../../lib/sound";
import { collectPanes, insertPane } from "../../lib/split-layout";
import {
  pruneSessionCaches,
  removeSessionAccess,
  touchSessionAccess,
  trimSessionMessages,
  trimSessionToolCards
} from "../session-retention";
import { persistPaneLayout } from "./layout-slice";
import {
  applyDeltaOpToMessages,
  commitSessionCacheUpdate,
  type BufferedDeltaOp
} from "./session-cache-helpers";
import { createPromptQueueActions } from "./session-queue-actions";
import {
  makeLocalId,
  normalizeClientPath,
  storeEpochs,
  type DesktopSliceCreator,
  type SessionSlice
} from "./types";

const STREAM_THROTTLE_MS = 24;
const GIT_REFRESH_DEBOUNCE_MS = 280;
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

// 流式增量合并与会话缓存提交辅助函数已抽离至 ./session-cache-helpers.ts

function addStreamingId(list: readonly string[], sessionId: string): string[] {
  if (!sessionId || list.includes(sessionId)) return list as string[];
  return [...list, sessionId];
}

function removeStreamingId(list: readonly string[], sessionId: string): string[] {
  if (!sessionId || !list.includes(sessionId)) return list as string[];
  return list.filter((id) => id !== sessionId);
}

/** 创建会话管理、有界缓存淘汰、Agent 流式事件节流与 SideChat Slice */
export const createSessionSlice: DesktopSliceCreator<SessionSlice> = (set, get) => {
  const pendingDeltaMap = new Map<string, BufferedDeltaOp>();
  let deltaFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let lastDeltaCommitAt = 0;

  let refreshGitDebounce: ReturnType<typeof setTimeout> | null = null;
  let pendingAgentEndRefresh = false;
  let backgroundSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let backgroundDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  const lastEventAtBySession = new Map<string, number>();
  const approvalSessionById = new Map<string, string>();
  const explicitSessionPermissionModes = new Map<string, PermissionMode>();
  const manuallyAbortedSessions = new Set<string>();
  const flushingQueueSessions = new Set<string>();
  const promptQueueActions = createPromptQueueActions(set, get, manuallyAbortedSessions, flushingQueueSessions, approvalSessionById);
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
    if (get().streamingSessionIds.length === 0) return;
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
    const streamingIds = get().streamingSessionIds;
    if (streamingIds.length === 0) {
      clearStreamingWatchdog();
      lastEventAtBySession.clear();
      return;
    }
    const now = Date.now();
    for (const sid of streamingIds) {
      if (!lastEventAtBySession.has(sid)) {
        lastEventAtBySession.set(sid, now);
      }
    }
    for (const sid of [...lastEventAtBySession.keys()]) {
      if (!streamingIds.includes(sid)) {
        lastEventAtBySession.delete(sid);
      }
    }
    scheduleStreamingWatchdog();
  };

  const runStreamingWatchdogCheck = async () => {
    const state = get();
    if (state.streamingSessionIds.length === 0) {
      clearStreamingWatchdog();
      lastEventAtBySession.clear();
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
          approvalSessionById.get(a.id) ??
          state.activeSessionId ??
          undefined
      }))
    ];

    const staleIds = findStaleStreamingSessionIds(
      state.streamingSessionIds,
      lastEventAtBySession,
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
          const latestEventAt = lastEventAtBySession.get(sid);
          if (latestEventAt !== undefined && latestEventAt > checkStartedAt) {
            continue;
          }
          if (serverRunningById.get(sid) === true) {
            lastEventAtBySession.set(sid, Date.now());
          } else {
            toStopIds.push(sid);
            lastEventAtBySession.delete(sid);
            clearSessionPendingDeltas(sid);
          }
        }

        if (toStopIds.length > 0) {
          const toStopSet = new Set(toStopIds);
          set((cur) => {
            const nextStreamingIds = cur.streamingSessionIds.filter((id) => !toStopSet.has(id));
            const nextSessions = cur.sessions.map((s) =>
              toStopSet.has(s.id) ? { ...s, isRunning: false } : s
            );
            let nextMessagesBySession = cur.messagesBySession;
            for (const sid of toStopIds) {
              const msgs = nextMessagesBySession[sid];
              if (msgs && msgs.some((m) => m.streaming)) {
                if (nextMessagesBySession === cur.messagesBySession) {
                  nextMessagesBySession = { ...cur.messagesBySession };
                }
                nextMessagesBySession[sid] = msgs.map((m) =>
                  m.streaming ? { ...m, streaming: false } : m
                );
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
        }
      }
    } catch {
      // 校验请求异常时等待下一轮扫描重试
    } finally {
      streamingWatchdogInFlight = false;
      syncStreamingWatchdog();
    }
  };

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

    set((state) => {
      let nextMessagesBySession = { ...state.messagesBySession };
      let nextAccessOrder = state.sessionAccessOrder;
      let nextStreamingIds = state.streamingSessionIds;

      for (const [sid, sessionOps] of opsBySession.entries()) {
        let msgs: ChatMessage[] = nextMessagesBySession[sid] ?? [];
        for (const op of sessionOps) {
          msgs = applyDeltaOpToMessages(msgs, op);
        }
        nextMessagesBySession[sid] = trimSessionToolCards(trimSessionMessages(msgs));
        nextStreamingIds = addStreamingId(nextStreamingIds, sid);
        nextAccessOrder = touchSessionAccess(nextAccessOrder, sid);
      }

      const pruned = pruneSessionCaches({
        messagesBySession: nextMessagesBySession,
        accessOrder: nextAccessOrder,
        activeSessionId: state.activeSessionId,
        splitSessionId: state.splitSessionId,
        streamingSessionIds: nextStreamingIds,
        sessions: state.sessions
      });

      return {
        messagesBySession: pruned.messagesBySession,
        sessionAccessOrder: pruned.accessOrder,
        streamingSessionIds: nextStreamingIds
      };
    });
  };

  /**
   * 跨项目切换或跨项目新建会话后同步拉取目标项目的配置、模型、命令、预览与治理快照，
   * 通过工作区世代与活跃会话校验防止并发切换时的过期响应污染状态（且不调用 refreshWorkspace）。
   */
  const syncTargetWorkspaceContext = async (params: {
    targetCwd: string;
    swEpoch: number;
    sEpoch?: number;
    sessionId?: string;
    overrideActiveModel?: boolean;
  }): Promise<{ aborted: boolean; appliedPermissionMode: boolean }> => {
    const { targetCwd, swEpoch, sEpoch, sessionId, overrideActiveModel } = params;
    const api = getDesktopClient();
    const isStale = () =>
      storeEpochs.workspace !== swEpoch ||
      (sEpoch !== undefined && storeEpochs.sessionSelect !== sEpoch) ||
      (sessionId !== undefined && get().activeSessionId !== sessionId) ||
      normalizeClientPath(get().cwd) !== normalizeClientPath(targetCwd);

    const [projCfg] = await Promise.all([
      typeof api.projectConfigGet === "function"
        ? api.projectConfigGet({ projectPath: targetCwd }).catch(() => null)
        : Promise.resolve(null),
      get().refreshModels()
    ]);
    if (isStale()) {
      return { aborted: true, appliedPermissionMode: false };
    }

    const nextDefault = resolveEffectiveProjectDefault(projCfg);
    const nextPermDefault: PermissionMode | null = projCfg?.defaultPermissionMode || null;
    set({
      projectDefaultModel: nextDefault,
      projectDefaultPermissionMode: nextPermDefault,
      ...(nextDefault && overrideActiveModel ? { activeModel: nextDefault } : {})
    });

    const curState = get();
    const targetPermMode = resolveEffectiveDefaultPermissionMode({
      projectDefaultPermissionMode: nextPermDefault,
      globalDefaultPermissionMode: curState.settings?.code?.defaultPermissionMode,
      sandboxed: Boolean(curState.bootstrap?.sandboxed),
      allowBypassInSandbox: curState.settings?.code?.allowBypassInSandbox
    });
    let appliedPermissionMode = false;
    if (projCfg?.defaultPermissionMode || targetPermMode !== curState.permissionMode) {
      await curState.setPermissionMode(targetPermMode, { markExplicit: false });
      appliedPermissionMode = true;
      if (isStale()) {
        return { aborted: true, appliedPermissionMode };
      }
    }

    void get().refreshGit(targetCwd);
    void get().refreshFileTree(targetCwd);
    void get().refreshScheduled(targetCwd);
    void get().refreshGovernance(targetCwd);
    void get().refreshProjects();
    if (typeof api.commandsList === "function") {
      void api
        .commandsList({ cwd: targetCwd })
        .then((slashCommands) => {
          if (!isStale()) {
            set({ slashCommands });
          }
        })
        .catch(() => undefined);
    }
    if (typeof api.previewState === "function") {
      void api
        .previewState({ cwd: targetCwd })
        .then((previewState) => {
          if (!isStale()) {
            set({ previewState });
          }
        })
        .catch(() => undefined);
    }
    return { aborted: false, appliedPermissionMode };
  };

  const enqueueDeltaEvent = (
    event: Extract<AgentStreamEvent, { type: "text_delta" | "thinking_delta" | "tool_update" }>
  ) => {
    lastEventAtBySession.set(event.sessionId, Date.now());
    scheduleStreamingWatchdog();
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
    sessions: [],
    activeSessionId: null,
    activeSessionPath: null,
    activeSessionCwd: "",
    splitSessionId: null,
    sessionMeta: {},
    messagesBySession: {},
    sessionAccessOrder: [],
    streamingSessionIds: [],
    queuedPromptsBySession: {},
    backgroundTasks: null,

    activeModel: null,
    thinkingLevel: "medium",
    slashCommands: [],
    permissionMode: "default",
    permissionNotice: null,
    reviewComments: [],
    composerDraft: "",
    composerAttachments: [],

    executionEnv: "local",
    sshHosts: [],
    selectedSshHost: null,

    sideChatMessages: [],
    sideChatLoading: false,

    setExecutionEnv: (executionEnv) => {
      set((state) => {
        const sid = state.activeSessionId;
        return {
          executionEnv,
          ...(sid
            ? {
                sessionMeta: {
                  ...state.sessionMeta,
                  [sid]: {
                    ...state.sessionMeta[sid],
                    env: executionEnv
                  }
                }
              }
            : {})
        };
      });
      const sid = get().activeSessionId;
      if (sid) {
        void getDesktopClient()
          .sessionMetaUpdate({ sessionId: sid, patch: { env: executionEnv } })
          .then((sessionMeta) => set({ sessionMeta }))
          .catch(() => undefined);
      }
    },

    setSelectedSshHost: (selectedSshHost) => {
      set((state) => {
        const sid = state.activeSessionId;
        return {
          selectedSshHost,
          ...(sid
            ? {
                sessionMeta: {
                  ...state.sessionMeta,
                  [sid]: {
                    ...state.sessionMeta[sid],
                    sshHost: selectedSshHost ?? undefined
                  }
                }
              }
            : {})
        };
      });
      const sid = get().activeSessionId;
      if (sid) {
        void getDesktopClient()
          .sessionMetaUpdate({
            sessionId: sid,
            patch: { sshHost: selectedSshHost ?? "" }
          })
          .then((sessionMeta) => set({ sessionMeta }))
          .catch(() => undefined);
      }
    },

    refreshSshHosts: async () => {
      const sshHosts = await getDesktopClient()
        .sshHostsList()
        .catch(() => []);
      set((state) => ({
        sshHosts,
        selectedSshHost:
          state.selectedSshHost && sshHosts.some((h) => h.alias === state.selectedSshHost)
            ? state.selectedSshHost
            : sshHosts[0]?.alias ?? null
      }));
    },

    /** 全量拉取跨项目会话与未归属会话列表 */
    refreshSessions: async () => {
      try {
        const sessions = await getDesktopClient().sessionsList();
        if (Array.isArray(sessions)) {
          set({ sessions });
        }
      } catch {
        // 后台刷新失败时保留已有会话缓存
      }
    },

    /** 将指定会话重绑迁移到目标项目目录并即时同步本地 Store 与项目统计 */
    reassignSession: async (sessionId, targetCwd) => {
      const trimmedId = sessionId.trim();
      const trimmedCwd = targetCwd.trim();
      if (!trimmedId || !trimmedCwd) return;
      const res = await getDesktopClient().sessionsReassign({
        sessionId: trimmedId,
        targetCwd: trimmedCwd
      });
      if (res?.session) {
        set((state) => {
          const exists = state.sessions.some((s) => s.id === trimmedId);
          const nextSessions = exists
            ? state.sessions.map((s) =>
                s.id === trimmedId
                  ? {
                      ...s,
                      cwd: res.session.cwd,
                      path: res.session.path,
                      name: res.session.name || s.name,
                      branch: res.session.branch ?? s.branch,
                      updatedAt: res.session.updatedAt || s.updatedAt
                    }
                  : s
              )
            : [res.session, ...state.sessions];
          const isActive = state.activeSessionId === trimmedId;
          return {
            sessions: nextSessions,
            ...(isActive
              ? {
                  activeSessionPath: res.session.path,
                  activeSessionCwd: res.session.cwd
                }
              : {})
          };
        });
      }
      void get().refreshSessions();
      void get().refreshProjects();
    },

    selectSession: async (session, opts) => {
      flushPendingDeltas();
      const api = getDesktopClient();

      if (opts?.split) {
        if (session.id === get().activeSessionId) return;
        set((state) => {
          const nextLayout = insertPane(state.paneLayout, "chat");
          if (nextLayout !== state.paneLayout) {
            persistPaneLayout(nextLayout);
          }
          const cache = commitSessionCacheUpdate({
            state,
            sessionId: session.id,
            touch: true,
            prune: true,
            splitSessionId: session.id
          });
          return {
            splitSessionId: session.id,
            topMode: "code",
            sidebarView: "sessions",
            paneLayout: nextLayout,
            openPanes: collectPanes(nextLayout),
            messagesBySession: cache.messagesBySession,
            sessionAccessOrder: cache.sessionAccessOrder
          };
        });

        try {
          const detail = await api.sessionsRead({
            sessionPath: session.path,
            permissionMode: session.permissionMode
          });
          if (get().splitSessionId !== detail.session.id) return;
          set((state) => {
            const cache = commitSessionCacheUpdate({
              state,
              sessionId: detail.session.id,
              messages: detail.messages,
              preserveNonEmptyMemory: true,
              touch: true,
              prune: true
            });
            return {
              messagesBySession: cache.messagesBySession,
              sessionAccessOrder: cache.sessionAccessOrder
            };
          });
        } catch {
          // 对比分屏读取失败时静默忽略
        }
        return;
      }

      const wEpoch = storeEpochs.workspace;
      const sEpoch = ++storeEpochs.sessionSelect;
      const shouldSwitchWorkspace = Boolean(
        !opts?.keepWorkspace &&
          session.cwd &&
          normalizeClientPath(session.cwd) !== normalizeClientPath(get().cwd)
      );
      let expectedWorkspaceEpoch = wEpoch;
      let appliedWorkspacePermissionMode = false;

      set((state) => {
        const meta = state.sessionMeta[session.id];
        const nextSplit = state.splitSessionId === session.id ? null : state.splitSessionId;
        const effectiveDefault = resolveEffectiveDefaultPermissionMode({
          projectDefaultPermissionMode: shouldSwitchWorkspace ? null : state.projectDefaultPermissionMode,
          globalDefaultPermissionMode: state.settings?.code?.defaultPermissionMode,
          sandboxed: Boolean(state.bootstrap?.sandboxed),
          allowBypassInSandbox: state.settings?.code?.allowBypassInSandbox
        });
        const liveSessionMode = state.sessions.find((s) => s.id === session.id)?.permissionMode;
        const optimisticPermissionMode = resolveSessionTargetPermissionMode({
          sessionId: session.id,
          sessionPermissionMode: liveSessionMode ?? session.permissionMode,
          explicitSessionModes: explicitSessionPermissionModes,
          effectiveDefault
        });
        const cache = commitSessionCacheUpdate({
          state,
          sessionId: session.id,
          touch: true,
          prune: true,
          activeSessionId: session.id,
          splitSessionId: nextSplit
        });
        return {
          activeSessionId: session.id,
          activeSessionPath: session.path,
          activeSessionCwd: session.cwd || state.cwd,
          splitSessionId: nextSplit,
          sidebarView: "sessions",
          permissionMode: optimisticPermissionMode,
          executionEnv: meta?.env ?? state.executionEnv,
          selectedSshHost: meta?.sshHost ?? state.selectedSshHost,
          messagesBySession: cache.messagesBySession,
          sessionAccessOrder: cache.sessionAccessOrder
        };
      });

      if (shouldSwitchWorkspace && session.cwd) {
        const targetCwd = session.cwd;
        const swEpoch = ++storeEpochs.workspace;
        expectedWorkspaceEpoch = swEpoch;
        storeEpochs.gitRefresh += 1;
        storeEpochs.fileTreeRefresh += 1;
        storeEpochs.governanceRefresh += 1;
        set((state) => ({
          cwd: targetCwd,
          recentWorkspaces: [
            targetCwd,
            ...state.recentWorkspaces.filter(
              (p) => normalizeClientPath(p) !== normalizeClientPath(targetCwd)
            )
          ].slice(0, 8),
          previewFile: null,
          activeEditorPath: null
        }));

        if (typeof api.switchWorkspace === "function") {
          await api.switchWorkspace({ cwd: targetCwd }).catch(() => undefined);
        }
        if (
          storeEpochs.workspace !== swEpoch ||
          storeEpochs.sessionSelect !== sEpoch ||
          get().activeSessionId !== session.id
        ) {
          return;
        }

        const syncRes = await syncTargetWorkspaceContext({
          targetCwd,
          swEpoch,
          sEpoch,
          sessionId: session.id,
          overrideActiveModel: true
        });
        if (syncRes.aborted) {
          return;
        }
        appliedWorkspacePermissionMode = syncRes.appliedPermissionMode;
      }

      try {
        const curState = get();
        const latestDefault = resolveEffectiveDefaultPermissionMode({
          projectDefaultPermissionMode: curState.projectDefaultPermissionMode,
          globalDefaultPermissionMode: curState.settings?.code?.defaultPermissionMode,
          sandboxed: Boolean(curState.bootstrap?.sandboxed),
          allowBypassInSandbox: curState.settings?.code?.allowBypassInSandbox
        });
        const liveSessionMode = curState.sessions.find((s) => s.id === session.id)?.permissionMode;
        const readPermissionMode = appliedWorkspacePermissionMode
          ? curState.permissionMode
          : resolveSessionTargetPermissionMode({
              sessionId: session.id,
              sessionPermissionMode: liveSessionMode ?? session.permissionMode,
              explicitSessionModes: explicitSessionPermissionModes,
              effectiveDefault: latestDefault
            });
        const detail = await api.sessionsRead({
          sessionPath: session.path,
          permissionMode: readPermissionMode
        });
        if (
          storeEpochs.workspace !== expectedWorkspaceEpoch ||
          storeEpochs.sessionSelect !== sEpoch ||
          get().activeSessionId !== session.id
        ) {
          return;
        }
        set((state) => {
          const cache = commitSessionCacheUpdate({
            state,
            sessionId: detail.session.id,
            messages: detail.messages,
            preserveNonEmptyMemory: true,
            touch: true,
            prune: true
          });
          return {
            messagesBySession: cache.messagesBySession,
            sessionAccessOrder: cache.sessionAccessOrder,
            activeModel: detail.model ?? state.projectDefaultModel ?? state.activeModel,
            thinkingLevel: detail.thinkingLevel ?? state.thinkingLevel,
            permissionMode: detail.session.permissionMode ?? state.permissionMode
          };
        });
      } catch {
        // 读取失败时保留已有乐观消息
      }
      if (typeof get().loadSessionTasks === "function") {
        void get().loadSessionTasks(session.id, session.cwd);
      }
    },

    setSplitSessionId: (splitSessionId) => {
      if (!splitSessionId) {
        set({ splitSessionId: null });
        return;
      }
      set((state) => ({
        splitSessionId,
        sessionAccessOrder: touchSessionAccess(state.sessionAccessOrder, splitSessionId)
      }));
      const existing = get().messagesBySession[splitSessionId];
      if (existing) return;
      const target = get().sessions.find((s) => s.id === splitSessionId);
      if (!target) return;
      void getDesktopClient()
        .sessionsRead({
          sessionPath: target.path,
          permissionMode: target.permissionMode
        })
        .then((detail) => {
          if (get().splitSessionId !== detail.session.id) return;
          set((state) => {
            const cache = commitSessionCacheUpdate({
              state,
              sessionId: detail.session.id,
              messages: detail.messages,
              preserveNonEmptyMemory: true,
              touch: true,
              prune: true
            });
            return {
              messagesBySession: cache.messagesBySession,
              sessionAccessOrder: cache.sessionAccessOrder
            };
          });
        })
        .catch(() => undefined);
    },

    pinSession: async (sessionId, pinned) => {
      const current = Boolean(get().sessionMeta[sessionId]?.pinned);
      const nextPinned = typeof pinned === "boolean" ? pinned : !current;
      set((state) => ({
        sessionMeta: {
          ...state.sessionMeta,
          [sessionId]: {
            ...state.sessionMeta[sessionId],
            pinned: nextPinned
          }
        }
      }));
      try {
        const updated = await getDesktopClient().sessionMetaUpdate({
          sessionId,
          patch: { pinned: nextPinned }
        });
        set({ sessionMeta: updated });
      } catch {
        // 保留乐观更新
      }
    },

    archiveSession: async (sessionId, archived) => {
      const current = Boolean(get().sessionMeta[sessionId]?.archived);
      const nextArchived = typeof archived === "boolean" ? archived : !current;
      set((state) => ({
        splitSessionId: nextArchived && state.splitSessionId === sessionId ? null : state.splitSessionId,
        sessionMeta: {
          ...state.sessionMeta,
          [sessionId]: {
            ...state.sessionMeta[sessionId],
            archived: nextArchived
          }
        }
      }));
      try {
        const updated = await getDesktopClient().sessionMetaUpdate({
          sessionId,
          patch: { archived: nextArchived }
        });
        set({ sessionMeta: updated });
      } catch {
        // 保留乐观更新
      }
    },

    renameSession: async (sessionId, customName) => {
      const trimmed = customName.trim();
      set((state) => ({
        sessionMeta: {
          ...state.sessionMeta,
          [sessionId]: {
            ...state.sessionMeta[sessionId],
            customName: trimmed || undefined
          }
        }
      }));
      try {
        const updated = await getDesktopClient().sessionMetaUpdate({
          sessionId,
          patch: { customName: trimmed }
        });
        set({ sessionMeta: updated });
      } catch {
        // 保留乐观更新
      }
    },

    createSession: async (opts) => {
      flushPendingDeltas();
      const cwd = opts?.cwd?.trim() || get().cwd;
      if (!cwd) return null;
      const api = getDesktopClient();
      const isCrossProject = normalizeClientPath(cwd) !== normalizeClientPath(get().cwd);

      // 跨项目新建会话前先更新最近工作区并在后端授权切换到目标项目
      if (isCrossProject) {
        set((state) => ({
          recentWorkspaces: [
            cwd,
            ...state.recentWorkspaces.filter(
              (p) => normalizeClientPath(p) !== normalizeClientPath(cwd)
            )
          ].slice(0, 8)
        }));
        if (typeof api.switchWorkspace === "function") {
          await api.switchWorkspace({ cwd }).catch(() => undefined);
        }
      }

      const { executionEnv, selectedSshHost, permissionMode } = get();
      const detail = await api.sessionsCreate({
        cwd,
        isolatedWorktree: opts?.isolatedWorktree,
        branchName: opts?.branchName,
        permissionMode,
        executionEnv,
        ...(executionEnv === "ssh" && selectedSshHost ? { sshHost: selectedSshHost } : {})
      });

      const targetCwd = detail.session.cwd || cwd;
      const swEpoch = isCrossProject ? ++storeEpochs.workspace : storeEpochs.workspace;
      if (isCrossProject) {
        storeEpochs.gitRefresh += 1;
        storeEpochs.fileTreeRefresh += 1;
        storeEpochs.governanceRefresh += 1;
        storeEpochs.sessionSelect += 1;
      }

      set((state) => {
        const nextSessions = [
          detail.session,
          ...state.sessions.filter((s) => s.id !== detail.session.id)
        ];
        const cache = commitSessionCacheUpdate({
          state,
          sessionId: detail.session.id,
          messages: detail.messages,
          touch: true,
          prune: true,
          activeSessionId: detail.session.id,
          sessions: nextSessions
        });
        return {
          sessions: nextSessions,
          activeSessionId: detail.session.id,
          activeSessionPath: detail.session.path,
          activeSessionCwd: targetCwd || state.cwd,
          sidebarView: "sessions",
          messagesBySession: cache.messagesBySession,
          sessionAccessOrder: cache.sessionAccessOrder,
          activeModel: detail.model ?? state.projectDefaultModel ?? state.activeModel,
          thinkingLevel: detail.thinkingLevel ?? state.thinkingLevel,
          cwd: targetCwd || state.cwd,
          ...(isCrossProject
            ? {
                previewFile: null,
                activeEditorPath: null
              }
            : {})
        };
      });

      if (isCrossProject && targetCwd) {
        await syncTargetWorkspaceContext({
          targetCwd,
          swEpoch,
          sessionId: detail.session.id,
          overrideActiveModel: !detail.model
        });
      } else {
        void get().refreshProjects();
      }

      if (opts?.isolatedWorktree) {
        await get().refreshWorkspace(targetCwd);
      }

      return detail.session;
    },

    deleteSession: async (sessionId) => {
      clearSessionPendingDeltas(sessionId);
      lastEventAtBySession.delete(sessionId);
      explicitSessionPermissionModes.delete(sessionId);
      manuallyAbortedSessions.delete(sessionId);
      flushingQueueSessions.delete(sessionId);
      const res = await getDesktopClient().sessionsDelete({ sessionIds: [sessionId] });
      if (!res.deletedIds.includes(sessionId)) {
        const reason = res.errors[0]?.error || "Failed to delete session";
        throw new Error(reason);
      }
      set((state) => {
        const nextMeta = { ...state.sessionMeta };
        delete nextMeta[sessionId];
        const nextMessages = { ...state.messagesBySession };
        delete nextMessages[sessionId];
        const isRemovingActive = state.activeSessionId === sessionId;
        return {
          sessions: state.sessions.filter((s) => s.id !== sessionId),
          sessionMeta: nextMeta,
          messagesBySession: nextMessages,
          queuedPromptsBySession: clearSessionQueueFromMap(state.queuedPromptsBySession, sessionId),
          sessionAccessOrder: removeSessionAccess(state.sessionAccessOrder, sessionId),
          streamingSessionIds: removeStreamingId(state.streamingSessionIds, sessionId),
          activeSessionId: isRemovingActive ? null : state.activeSessionId,
          activeSessionPath: isRemovingActive ? null : state.activeSessionPath,
          activeSessionCwd: isRemovingActive ? state.cwd : state.activeSessionCwd,
          activeModel: isRemovingActive
            ? state.projectDefaultModel ?? state.activeModel
            : state.activeModel,
          splitSessionId: state.splitSessionId === sessionId ? null : state.splitSessionId
        };
      });
      syncStreamingWatchdog();
      void get().refreshProjects();
    },

    createUnassignedSession: async () => {
      flushPendingDeltas();
      const api = getDesktopClient();
      const { permissionMode, executionEnv, selectedSshHost } = get();
      const detail = await api.sessionsCreateUnassigned({
        permissionMode,
        executionEnv,
        ...(executionEnv === "ssh" && selectedSshHost ? { sshHost: selectedSshHost } : {})
      });
      set((state) => {
        const nextSessions = [
          detail.session,
          ...state.sessions.filter((s) => s.id !== detail.session.id)
        ];
        const cache = commitSessionCacheUpdate({
          state,
          sessionId: detail.session.id,
          messages: detail.messages,
          touch: true,
          prune: true,
          activeSessionId: detail.session.id,
          sessions: nextSessions
        });
        return {
          sessions: nextSessions,
          activeSessionId: detail.session.id,
          activeSessionPath: detail.session.path,
          activeSessionCwd: detail.session.cwd || state.cwd,
          sidebarView: "sessions",
          settingsOpen: false,
          messagesBySession: cache.messagesBySession,
          sessionAccessOrder: cache.sessionAccessOrder,
          activeModel: detail.model ?? state.projectDefaultModel ?? state.activeModel,
          thinkingLevel: detail.thinkingLevel ?? state.thinkingLevel
        };
      });
      return detail.session;
    },

    setPermissionMode: async (mode, opts) => {
      const { bootstrap, cwd, activeSessionId, locale } = get();
      const sandboxed = Boolean(bootstrap?.sandboxed);
      if (mode === "bypass" && !sandboxed) {
        set({ permissionNotice: translate(locale, "sandboxOnlyBypass") });
        return;
      }

      const api = getDesktopClient();
      try {
        const check = await api.setPermissionMode({
          sessionId: activeSessionId ?? "preview",
          cwd,
          mode
        });
        if (!check.ok) {
          set({ permissionNotice: check.reason || translate(locale, "sandboxOnlyBypass") });
          return;
        }
        if (activeSessionId) {
          if (opts?.markExplicit !== false) explicitSessionPermissionModes.set(activeSessionId, check.mode);
          else explicitSessionPermissionModes.delete(activeSessionId);
        }
        set((state) => ({
          permissionMode: check.mode,
          permissionNotice: null,
          sessions: state.sessions.map((s) =>
            s.id === state.activeSessionId ? { ...s, permissionMode: check.mode } : s
          )
        }));
      } catch (err) {
        set({ permissionNotice: err instanceof Error ? err.message : String(err) });
      }
    },

    cyclePermissionMode: async () => {
      const { permissionMode, bootstrap } = get();
      const sandboxed = Boolean(bootstrap?.sandboxed);
      const available = PERMISSION_MODES.filter((m) => !m.requiresSandbox || sandboxed).map(
        (m) => m.id
      );
      const idx = available.indexOf(permissionMode);
      const next = available[(idx + 1) % available.length] ?? "default";
      await get().setPermissionMode(next);
    },

    clearPermissionNotice: () => set({ permissionNotice: null }),

    setComposerDraft: (composerDraft) => set({ composerDraft }),

    setComposerAttachments: (updater) => {
      set((state) => ({
        composerAttachments:
          typeof updater === "function" ? updater(state.composerAttachments) : updater
      }));
    },

    appendToComposer: (snippet) => {
      set((state) => {
        const cur = state.composerDraft;
        const sep = cur && !cur.endsWith("\n") && !cur.endsWith(" ") ? "\n" : "";
        return { composerDraft: `${cur}${sep}${snippet}` };
      });
    },

    sendPrompt: (async (
      text: string,
      overrideComments?: InlineReviewComment[],
      opts?: {
        images?: Parameters<SessionSlice["sendPrompt"]>[2] extends infer O
          ? O extends { images?: infer I }
            ? I
            : never
          : never;
        displayAttachments?: Parameters<SessionSlice["sendPrompt"]>[2] extends infer O
          ? O extends { displayAttachments?: infer D }
            ? D
            : never
          : never;
        promptPrefix?: string;
        streamingBehavior?: "steer" | "followUp";
        targetSessionId?: string;
      }
    ): Promise<boolean> => {
      flushPendingDeltas();
      const trimmed = text.trim();
      const commentsToSend = overrideComments ?? get().reviewComments;
      const promptImages = opts?.images?.length ? opts.images : undefined;
      const displayAttachments = opts?.displayAttachments?.length
        ? opts.displayAttachments
        : undefined;
      const hasAttachments = Boolean(
        promptImages?.length || displayAttachments?.length || opts?.promptPrefix
      );
      if (!trimmed && commentsToSend.length === 0 && !hasAttachments) return false;

      const api = getDesktopClient();
      let sessionId = opts?.targetSessionId ?? get().activeSessionId;
      let sessionPath = opts?.targetSessionId
        ? (get().sessions.find((s) => s.id === opts.targetSessionId)?.path ?? null)
        : get().activeSessionPath;

      if (!sessionId) {
        try {
          const created = await get().createSession();
          if (!created) return false;
          sessionId = created.id;
          sessionPath = created.path;
        } catch (err) {
          set({ permissionNotice: err instanceof Error ? err.message : String(err) });
          return false;
        }
      }
      manuallyAbortedSessions.delete(sessionId);

      const activeSessionRecord = get().sessions.find((s) => s.id === sessionId);
      const wasRunning = Boolean(
        activeSessionRecord?.isRunning || get().streamingSessionIds.includes(sessionId!)
      );
      const streamingBehavior = opts?.streamingBehavior ?? (wasRunning ? "steer" : undefined);
      const cwd = activeSessionRecord?.cwd || get().activeSessionCwd || get().cwd;
      const permissionMode = get().permissionMode;
      const displayText =
        trimmed ||
        (hasAttachments
          ? get().locale === "zh"
            ? "请查看附加内容。"
            : "Please review the attached items."
          : get().locale === "zh"
            ? "请处理以下行内代码评审意见："
            : "Please address the following inline review comments:");
      const userMessage: ChatMessage = {
        id: makeLocalId("user"),
        role: "user",
        text: displayText,
        reviewComments: commentsToSend.length > 0 ? commentsToSend : undefined,
        attachments: displayAttachments,
        timestamp: Date.now()
      };

      lastEventAtBySession.set(sessionId, Date.now());
      set((state) => {
        const nextSessions = state.sessions.map((s) =>
          s.id === sessionId
            ? {
                ...s,
                isRunning: true,
                messageCount: s.messageCount + 1,
                firstMessage: s.firstMessage || userMessage.text,
                updatedAt: new Date().toISOString()
              }
            : s
        );
        const nextStreamingIds = addStreamingId(state.streamingSessionIds, sessionId!);
        const cache = commitSessionCacheUpdate({
          state,
          sessionId: sessionId!,
          messages: [...(state.messagesBySession[sessionId!] ?? []), userMessage],
          touch: true,
          prune: true,
          streamingSessionIds: nextStreamingIds,
          sessions: nextSessions
        });
        return {
          messagesBySession: cache.messagesBySession,
          sessionAccessOrder: cache.sessionAccessOrder,
          streamingSessionIds: nextStreamingIds,
          sessions: nextSessions,
          reviewComments: overrideComments ? state.reviewComments : []
        };
      });
      syncStreamingWatchdog();

      try {
        const { activeModel, thinkingLevel, executionEnv, selectedSshHost, sessionMeta } = get();
        const meta = sessionId ? sessionMeta[sessionId] : undefined;
        const effectiveEnv = meta?.env ?? executionEnv;
        const effectiveSshHost =
          effectiveEnv === "ssh" ? meta?.sshHost || selectedSshHost || undefined : undefined;
        const outgoingMessage = opts?.promptPrefix
          ? `${opts.promptPrefix}\n\n${displayText}`
          : displayText;
        const result = await api.agentSend({
          sessionId,
          cwd,
          sessionFile: sessionPath ?? undefined,
          message: outgoingMessage,
          permissionMode,
          reviewComments: commentsToSend.length > 0 ? commentsToSend : undefined,
          ...(promptImages ? { images: promptImages } : {}),
          ...(streamingBehavior ? { streamingBehavior } : {}),
          ...(activeModel
            ? { model: { provider: activeModel.provider, modelId: activeModel.id } }
            : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
          executionEnv: effectiveEnv,
          ...(effectiveSshHost ? { sshHost: effectiveSshHost } : {})
        });

        if (!result.accepted) {
          const reasonText = result.disposition || "Request was rejected by policy.";
          const noticeMsg: ChatMessage = {
            id: makeLocalId("sys"),
            role: "system",
            text: reasonText,
            timestamp: Date.now()
          };
          if (!wasRunning) lastEventAtBySession.delete(sessionId!);
          set((state) => {
            const nextSessions = wasRunning
              ? state.sessions
              : state.sessions.map((s) => (s.id === sessionId ? { ...s, isRunning: false } : s));
            const nextStreamingIds = wasRunning
              ? state.streamingSessionIds
              : removeStreamingId(state.streamingSessionIds, sessionId!);
            const cache = commitSessionCacheUpdate({
              state,
              sessionId: sessionId!,
              messages: [...(state.messagesBySession[sessionId!] ?? []), noticeMsg],
              touch: true,
              prune: true,
              streamingSessionIds: nextStreamingIds,
              sessions: nextSessions
            });
            return {
              messagesBySession: cache.messagesBySession,
              sessionAccessOrder: cache.sessionAccessOrder,
              streamingSessionIds: nextStreamingIds,
              sessions: nextSessions,
              permissionNotice: reasonText
            };
          });
          syncStreamingWatchdog();
          return false;
        }
        return true;
      } catch (err) {
        const reasonText = err instanceof Error ? err.message : String(err);
        const errMsg: ChatMessage = {
          id: makeLocalId("err"),
          role: "system",
          text: reasonText,
          timestamp: Date.now()
        };
        if (!wasRunning) lastEventAtBySession.delete(sessionId!);
        set((state) => {
          const nextSessions = wasRunning
            ? state.sessions
            : state.sessions.map((s) => (s.id === sessionId ? { ...s, isRunning: false } : s));
          const nextStreamingIds = wasRunning
            ? state.streamingSessionIds
            : removeStreamingId(state.streamingSessionIds, sessionId!);
          const cache = commitSessionCacheUpdate({
            state,
            sessionId: sessionId!,
            messages: [...(state.messagesBySession[sessionId!] ?? []), errMsg],
            touch: true,
            prune: true,
            streamingSessionIds: nextStreamingIds,
            sessions: nextSessions
          });
          return {
            messagesBySession: cache.messagesBySession,
            sessionAccessOrder: cache.sessionAccessOrder,
            streamingSessionIds: nextStreamingIds,
            sessions: nextSessions,
            permissionNotice: reasonText
          };
        });
        syncStreamingWatchdog();
        return false;
      }
    }) as unknown as SessionSlice["sendPrompt"],

    abortAgent: async () => {
      flushPendingDeltas();
      const sessionId = get().activeSessionId;
      if (!sessionId) return;
      manuallyAbortedSessions.add(sessionId);
      try {
        await getDesktopClient().agentAbort({ sessionId });
      } catch (err) {
        set({ permissionNotice: err instanceof Error ? err.message : String(err) });
      } finally {
        clearSessionPendingDeltas(sessionId);
        lastEventAtBySession.delete(sessionId);
        set((state) => {
          const nextSessions = state.sessions.map((s) =>
            s.id === sessionId ? { ...s, isRunning: false } : s
          );
          const nextStreamingIds = removeStreamingId(state.streamingSessionIds, sessionId);
          const cache = commitSessionCacheUpdate({
            state,
            sessionId,
            touch: true,
            prune: true,
            streamingSessionIds: nextStreamingIds,
            sessions: nextSessions
          });
          return {
            sessions: nextSessions,
            streamingSessionIds: nextStreamingIds,
            messagesBySession: cache.messagesBySession,
            sessionAccessOrder: cache.sessionAccessOrder
          };
        });
        syncStreamingWatchdog();
      }
    },

    ...promptQueueActions,

    compactSession: (async (): Promise<boolean> => {
      const { activeSessionId, locale } = get();
      if (!activeSessionId) {
        set({
          permissionNotice:
            locale === "zh"
              ? "当前没有活跃会话，无法执行上下文压缩（/compact）。"
              : "No active session to compact."
        });
        return false;
      }
      try {
        await getDesktopClient().agentCompact({ sessionId: activeSessionId });
        return true;
      } catch (err) {
        set({ permissionNotice: err instanceof Error ? err.message : String(err) });
        return false;
      }
    }) as unknown as SessionSlice["compactSession"],

    setModel: async (provider, modelId) => {
      const prevModel = get().activeModel;
      set({ activeModel: { provider, id: modelId } });
      const sessionId = get().activeSessionId;
      if (sessionId) {
        try {
          await getDesktopClient().agentSetModel({ sessionId, provider, modelId });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          const fallbackLabel = prevModel ? `${prevModel.provider}/${prevModel.id}` : "previous model";
          set({
            activeModel: prevModel,
            permissionNotice: `Failed to switch model to ${provider}/${modelId}: ${reason} (reverted to ${fallbackLabel})`
          });
        }
      }
    },

    setThinkingLevel: async (level) => {
      const prevThinkingLevel = get().thinkingLevel;
      set({ thinkingLevel: level });
      const sessionId = get().activeSessionId;
      if (sessionId) {
        try {
          await getDesktopClient().agentSetThinkingLevel({ sessionId, level });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          set({
            thinkingLevel: prevThinkingLevel,
            permissionNotice: `Failed to set thinking level to ${level}: ${reason} (reverted to ${prevThinkingLevel})`
          });
        }
      }
    },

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
        void api
          .approvalsList({ cwd: targetCwd })
          .then((approvals) => {
            if (get().cwd === targetCwd) {
              set({ approvals });
            }
          })
          .catch(() => undefined);
      }
      return res;
    },

    handleAgentEvent: (event) => {
      // 高频文本/思考/工具增量走节流批处理，降低 Store 与 React 重渲染频率
      if (
        event.type === "text_delta" ||
        event.type === "thinking_delta" ||
        event.type === "tool_update"
      ) {
        enqueueDeltaEvent(event);
        return;
      }

      // 遇到结构化事件或状态收尾前先同步冲刷缓冲增量，严格保证事件时序
      flushPendingDeltas();
      const { sessionId } = event;
      if (
        (event.type === "status" && !event.isRunning) ||
        event.type === "error" ||
        event.type === "agent_end"
      ) {
        lastEventAtBySession.delete(sessionId);
      } else {
        lastEventAtBySession.set(sessionId, Date.now());
      }
      if (event.type === "approval_requested") {
        approvalSessionById.set(event.approval.id, sessionId);
      } else if (event.type === "approval_resolved") {
        approvalSessionById.delete(event.id);
      } else if (event.type === "todo_updated") {
        if (typeof get().applyTodoGraph === "function") {
          get().applyTodoGraph(sessionId, event.graph);
        } else {
          set((state) => ({
            taskGraphsBySession: { ...state.taskGraphsBySession, [sessionId]: event.graph }
          }));
        }
        syncStreamingWatchdog();
        return;
      } else if (event.type === "swarm_updated") {
        get().applySwarmUpdate?.(event.overview);
        syncStreamingWatchdog();
        return;
      } else if (event.type === "swarm_board_message") {
        get().appendSwarmBoardMessage?.(event.swarmId, event.message);
        syncStreamingWatchdog();
        return;
      }

      const stateBefore = get();
      const wasRunningBefore = Boolean(
        stateBefore.sessions.find((s) => s.id === sessionId)?.isRunning ||
        stateBefore.streamingSessionIds.includes(sessionId)
      );
      if (event.type === "status" && event.isRunning) {
        manuallyAbortedSessions.delete(sessionId);
      }
      set((state) => {
        const prevMessages = state.messagesBySession[sessionId] ?? [];
        let nextMessages = prevMessages;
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
            nextActiveModel = resolveSyncedActiveModel(state.activeModel, sessionId === state.activeSessionId, event.modelLabel);
            const exists = prevMessages.some((m) => m.id === event.messageId);
            if (!exists) {
              const settled = prevMessages.map((m) =>
                m.streaming ? { ...m, streaming: false } : m
              );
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
            nextMessages = [
              ...prevMessages.map((m) => (m.streaming ? { ...m, streaming: false } : m)),
              {
                id: makeLocalId("err"),
                role: "system",
                text: event.message,
                timestamp: Date.now()
              }
            ];
            nextSessions = state.sessions.map((s) =>
              s.id === sessionId ? { ...s, isRunning: false } : s
            );
            break;
          }
          case "system_notice": {
            nextMessages = [
              ...prevMessages,
              {
                id: makeLocalId("notice"),
                role: "system",
                text: event.message,
                timestamp: Date.now()
              }
            ];
            break;
          }
          case "approval_requested": {
            const exists = state.approvals.some((a) => a.id === event.approval.id);
            nextApprovals = exists
              ? state.approvals.map((a) => (a.id === event.approval.id ? event.approval : a))
              : [event.approval, ...state.approvals];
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
          touch: shouldTouch,
          prune: true,
          streamingSessionIds: nextStreamingIds,
          sessions: nextSessions
        });

        return {
          messagesBySession: cache.messagesBySession,
          sessionAccessOrder: cache.sessionAccessOrder,
          streamingSessionIds: nextStreamingIds,
          sessions: nextSessions,
          ...(nextApprovals !== state.approvals ? { approvals: nextApprovals } : {}),
          ...(nextActiveModel !== state.activeModel ? { activeModel: nextActiveModel } : {})
        };
      });
      syncStreamingWatchdog();
      if (
        ((event.type === "status" && !event.isRunning && wasRunningBefore) || event.type === "agent_end") &&
        !manuallyAbortedSessions.has(sessionId) &&
        (get().queuedPromptsBySession[sessionId]?.length ?? 0) > 0
      ) {
        queueMicrotask(() => {
          void get().flushNextQueuedPrompt(sessionId);
        });
      }

      const currentSettings = get().settings;
      const isUnfocused =
        typeof document !== "undefined" &&
        (!document.hasFocus() || document.visibilityState === "hidden");

      if (
        currentSettings.notifications.enabled &&
        (event.type === "agent_end" ||
          event.type === "approval_requested" ||
          event.type === "error")
      ) {
        const eventKey =
          event.type === "agent_end"
            ? "agentCompleted"
            : event.type === "approval_requested"
              ? "approvalRequested"
              : "agentError";
        const eventEnabled = currentSettings.notifications.events[eventKey];
        if (eventEnabled && (!currentSettings.notifications.onlyWhenUnfocused || isUnfocused)) {
          if (
            currentSettings.notifications.soundEnabled &&
            currentSettings.notifications.soundPreset !== "none"
          ) {
            playNotificationSound(currentSettings.notifications.soundPreset);
          }
          const hasElectronBridge =
            typeof window !== "undefined" &&
            Boolean((window as unknown as { equaxisDesktop?: unknown }).equaxisDesktop);
          if (
            !hasElectronBridge &&
            currentSettings.notifications.nativeBanner &&
            typeof window !== "undefined" &&
            typeof window.Notification === "function" &&
            window.Notification.permission === "granted"
          ) {
            const title =
              event.type === "agent_end"
                ? "Equaxis · 任务已完成"
                : event.type === "approval_requested"
                  ? "Equaxis · 等待审批"
                  : "Equaxis · 执行失败";
            const body =
              event.type === "approval_requested"
                ? event.approval?.summary || "请确认工具审批请求"
                : event.type === "error"
                  ? event.message || "执行出现异常"
                  : "当前会话已完成回复";
            try {
              new window.Notification(title, { body });
            } catch {
              // 忽略浏览器原生通知异常
            }
          }
        }
      }

      if (
        (event.type === "agent_end" || event.type === "approval_requested") &&
        (currentSettings.notifications.flashTaskbar || currentSettings.code.notifyAttention) &&
        typeof document !== "undefined" &&
        !document.hasFocus()
      ) {
        void getDesktopClient().systemFlashAttention?.().catch(() => undefined);
      }

      if (
        event.type === "approval_requested" ||
        event.type === "approval_resolved"
      ) {
        scheduleBackgroundRefresh(0);
      } else if (
        event.type === "status" ||
        event.type === "agent_end" ||
        event.type === "error"
      ) {
        scheduleBackgroundRefresh(120);
      }

      if (
        event.type === "approval_requested" ||
        event.type === "approval_resolved" ||
        (event.type === "system_notice" && /approval|审批/i.test(event.message))
      ) {
        const currentCwd = get().cwd;
        if (currentCwd) {
          const client = getDesktopClient();
          void client
            .approvalsList({ cwd: currentCwd })
            .then((approvals) => {
              if (get().cwd === currentCwd) {
                set({ approvals });
              }
            })
            .catch(() => undefined);
          if (
            event.type === "approval_resolved" &&
            typeof client.sessionApprovalRulesList === "function"
          ) {
            void client
              .sessionApprovalRulesList({ cwd: currentCwd, sessionId })
              .then((sessionApprovalRules) => {
                if (get().cwd === currentCwd) {
                  set({ sessionApprovalRules });
                }
              })
              .catch(() => undefined);
          }
        }
      }

      if (event.type === "tool_end" || event.type === "agent_end") {
        if (event.type === "tool_end" && event.status === "done") {
          const stateAfter = get();
          const sessionMsgs = stateAfter.messagesBySession[sessionId] ?? [];
          const ownerMsg = sessionMsgs.find((m) => m.id === event.messageId);
          const finishedTool = ownerMsg?.tools?.find((t) => t.id === event.toolId);
          if (finishedTool) {
            if (
              /^(?:write|write_file|create_file|edit)$/i.test(finishedTool.name) &&
              stateAfter.cwd
            ) {
              void get().refreshFileTree(stateAfter.cwd);
            }
            const autoPreviewRelPath = shouldAutoPreviewWrittenHtml({
              toolName: finishedTool.name,
              argsSummary: finishedTool.argsSummary,
              status: event.status,
              cwd: stateAfter.cwd,
              isActiveSession: sessionId === stateAfter.activeSessionId,
              topMode: stateAfter.topMode,
              sidebarView: stateAfter.sidebarView,
              previewState: stateAfter.previewState
            });
            if (autoPreviewRelPath) {
              void get().openPreviewTarget(autoPreviewRelPath).catch(() => undefined);
            }
          }
        }

        if (event.type === "agent_end") {
          pendingAgentEndRefresh = true;
        }
        if (refreshGitDebounce !== null) {
          clearTimeout(refreshGitDebounce);
        }
        refreshGitDebounce = setTimeout(() => {
          const shouldRefreshAll = pendingAgentEndRefresh;
          pendingAgentEndRefresh = false;
          refreshGitDebounce = null;
          void get().refreshGit();
          if (shouldRefreshAll) {
            void get().refreshFileTree();
            void get().refreshGovernance();
          }
        }, GIT_REFRESH_DEBOUNCE_MS);
      }
    },

    askSideChat: async (question) => {
      const trimmed = question.trim();
      if (!trimmed || get().sideChatLoading) return;
      const { cwd, activeSessionId, messagesBySession, gitStatus } = get();
      const userMsg: SideChatMessage = {
        id: makeLocalId("sc-u"),
        role: "user",
        text: trimmed,
        timestamp: Date.now()
      };

      const mainMessages = activeSessionId ? messagesBySession[activeSessionId] ?? [] : [];
      const recentSnippets = mainMessages
        .slice(-5)
        .map((m) => `${m.role}: ${m.text.slice(0, 220)}`)
        .join("\n");
      const mainContextSummary = [
        `cwd=${cwd || "(none)"}`,
        gitStatus?.isRepo ? `branch=${gitStatus.branch}` : "non-git",
        recentSnippets ? `recent:\n${recentSnippets}` : ""
      ]
        .filter(Boolean)
        .join(" | ");

      set((state) => ({
        sideChatMessages: [...state.sideChatMessages, userMsg],
        sideChatLoading: true
      }));

      try {
        const res = await getDesktopClient().sideChatAsk({
          cwd,
          question: trimmed,
          mainContextSummary
        });
        const fallbackTag = get().locale === "zh" ? "只读降级提示" : "Read-only fallback";
        const replyText =
          res.degraded && res.reason
            ? `${res.reply}\n\n---\n> [${fallbackTag}] ${res.reason}`
            : res.reply;
        const replyMsg: SideChatMessage = {
          id: makeLocalId("sc-a"),
          role: "assistant",
          text: replyText,
          timestamp: Date.now()
        };
        set((state) => ({
          sideChatMessages: [...state.sideChatMessages, replyMsg],
          sideChatLoading: false
        }));
      } catch (err) {
        const errMsg: SideChatMessage = {
          id: makeLocalId("sc-e"),
          role: "assistant",
          text: err instanceof Error ? err.message : String(err),
          timestamp: Date.now()
        };
        set((state) => ({
          sideChatMessages: [...state.sideChatMessages, errMsg],
          sideChatLoading: false
        }));
      }
    },

    clearSideChat: () => set({ sideChatMessages: [] }),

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
};
