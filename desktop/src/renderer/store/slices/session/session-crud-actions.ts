import type {
  PermissionMode,
  SessionDetailPayload,
  SessionMetaOverride
} from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { resolveEffectiveProjectDefault } from "../../../lib/model-identity";
import {
  resolveEffectiveDefaultPermissionMode,
  resolveSessionTargetPermissionMode
} from "../../../lib/permission-defaults";
import { clearSessionQueueFromMap } from "../../../lib/prompt-queue";
import { collectPanes, insertPane } from "../../../lib/split-layout";
import { isSwarmWorkerSession } from "../../../lib/swarm-sessions";
import { removeSessionAccess, touchSessionAccess } from "../../session-retention";
import { persistPaneLayout } from "../layout-slice";
import { commitSessionCacheUpdate, removeStreamingId } from "../session-cache-helpers";
import { emptyWorkspaceScopedCaches } from "../session-helpers";
import {
  normalizeClientPath,
  storeEpochs,
  type DesktopSliceCreator,
  type DesktopStoreState,
  type SessionSlice
} from "../types";
import type { SessionStreamBuffer } from "./session-stream-buffer";
import type { SessionWatchdog } from "./session-watchdog";

type SliceSet = Parameters<DesktopSliceCreator<SessionSlice>>[0];
type SliceGet = Parameters<DesktopSliceCreator<SessionSlice>>[1];

export type SessionCrudActions = Pick<
  SessionSlice,
  | "setExecutionEnv"
  | "setSelectedSshHost"
  | "refreshSshHosts"
  | "refreshSessions"
  | "reassignSession"
  | "selectSession"
  | "setSplitSessionId"
  | "pinSession"
  | "archiveSession"
  | "renameSession"
  | "createSession"
  | "deleteSession"
  | "createUnassignedSession"
>;

function prependRecentWorkspace(list: readonly string[], cwd: string): string[] {
  return [
    cwd,
    ...list.filter((p) => normalizeClientPath(p) !== normalizeClientPath(cwd))
  ].slice(0, 8);
}

function resolveDefaultPermMode(
  state: DesktopStoreState,
  projectDefaultOverride?: PermissionMode | null
): PermissionMode {
  return resolveEffectiveDefaultPermissionMode({
    projectDefaultPermissionMode:
      projectDefaultOverride !== undefined ? projectDefaultOverride : state.projectDefaultPermissionMode,
    globalDefaultPermissionMode: state.settings?.code?.defaultPermissionMode,
    sandboxed: Boolean(state.bootstrap?.sandboxed),
    allowBypassInSandbox: state.settings?.code?.allowBypassInSandbox
  });
}

/**
 * 构造会话 CRUD、跨项目切换同步、SSH/执行环境 Actions。
 */
export function createSessionCrudActions(deps: {
  set: SliceSet;
  get: SliceGet;
  streamBuffer: SessionStreamBuffer;
  watchdog: SessionWatchdog;
  lastEventAtBySession: Map<string, number>;
  explicitSessionPermissionModes: Map<string, PermissionMode>;
  manuallyAbortedSessions: Set<string>;
  flushingQueueSessions: Set<string>;
}): SessionCrudActions {
  const {
    set,
    get,
    streamBuffer,
    watchdog,
    lastEventAtBySession,
    explicitSessionPermissionModes,
    manuallyAbortedSessions,
    flushingQueueSessions
  } = deps;

  const patchSessionMetaOptimistic = async (
    sessionId: string,
    optimisticPatch: Partial<SessionMetaOverride>,
    persistPatch: SessionMetaOverride,
    extraState?: (state: DesktopStoreState) => Partial<DesktopStoreState>
  ) => {
    set((state) => ({
      ...(extraState ? extraState(state) : {}),
      sessionMeta: {
        ...state.sessionMeta,
        [sessionId]: {
          ...state.sessionMeta[sessionId],
          ...optimisticPatch
        }
      }
    }));
    try {
      const updated = await getDesktopClient().sessionMetaUpdate({
        sessionId,
        patch: persistPatch
      });
      set({ sessionMeta: updated });
    } catch {
      // catch-ok: 会话元数据持久化失败时保留前端乐观更新
    }
  };

  const commitSplitSessionMessages = (detail: SessionDetailPayload) => {
    if (get().splitSessionId !== detail.session.id) return;
    set((state) => {
      const cache = commitSessionCacheUpdate({
        state,
        sessionId: detail.session.id,
        messages: detail.messages,
        preserveNonEmptyMemory: true,
        windowMode: "replace",
        touch: true,
        prune: true
      });
      return {
        messagesBySession: cache.messagesBySession,
        sessionAccessOrder: cache.sessionAccessOrder,
        messageWindowBySession: cache.messageWindowBySession
      };
    });
  };

  const applyCreatedSessionState = (
    detail: SessionDetailPayload,
    extra?: (state: DesktopStoreState) => Partial<DesktopStoreState>
  ) => {
    set((state) => {
      const nextSessions = [
        detail.session,
        ...state.sessions.filter((s) => s.id !== detail.session.id)
      ];
      const cache = commitSessionCacheUpdate({
        state,
        sessionId: detail.session.id,
        messages: detail.messages,
        windowMode: "replace",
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
        messagesBySession: cache.messagesBySession,
        sessionAccessOrder: cache.sessionAccessOrder,
        messageWindowBySession: cache.messageWindowBySession,
        activeModel: detail.model ?? state.projectDefaultModel ?? state.activeModel,
        thinkingLevel: detail.thinkingLevel ?? state.thinkingLevel,
        ...(extra ? extra(state) : {})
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
    const targetPermMode = resolveDefaultPermMode(curState, nextPermDefault);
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
          if (!isStale()) set({ slashCommands });
        })
        .catch(() => undefined);
    }
    if (typeof api.previewState === "function") {
      void api
        .previewState({ cwd: targetCwd })
        .then((previewState) => {
          if (!isStale()) set({ previewState });
        })
        .catch(() => undefined);
    }
    return { aborted: false, appliedPermissionMode };
  };

  return {
    setExecutionEnv: (executionEnv) => {
      const sid = get().activeSessionId;
      if (!sid) {
        set({ executionEnv });
        return;
      }
      void patchSessionMetaOptimistic(sid, { env: executionEnv }, { env: executionEnv }, () => ({
        executionEnv
      }));
    },

    setSelectedSshHost: (selectedSshHost) => {
      const sid = get().activeSessionId;
      if (!sid) {
        set({ selectedSshHost });
        return;
      }
      void patchSessionMetaOptimistic(
        sid,
        { sshHost: selectedSshHost ?? undefined },
        { sshHost: selectedSshHost ?? "" },
        () => ({ selectedSshHost })
      );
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

    refreshSessions: async () => {
      try {
        const sessions = await getDesktopClient().sessionsList();
        if (Array.isArray(sessions)) {
          set({ sessions });
        }
      } catch {
        // catch-ok: 后台会话列表刷新失败时保留已有会话缓存
      }
    },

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
      streamBuffer.flushPendingDeltas();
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
            sessionAccessOrder: cache.sessionAccessOrder,
            messageWindowBySession: cache.messageWindowBySession
          };
        });

        try {
          const detail = await api.sessionsRead({
            sessionPath: session.path,
            permissionMode: session.permissionMode
          });
          commitSplitSessionMessages(detail);
        } catch {
          // catch-ok: 对比分屏会话读取失败时保留空窗口，不影响主面板
        }
        return;
      }

      const wEpoch = storeEpochs.workspace;
      const sEpoch = ++storeEpochs.sessionSelect;
      const shouldSwitchWorkspace = Boolean(
        !opts?.keepWorkspace &&
          !isSwarmWorkerSession(session) &&
          session.cwd &&
          normalizeClientPath(session.cwd) !== normalizeClientPath(get().cwd)
      );
      let expectedWorkspaceEpoch = wEpoch;
      let appliedWorkspacePermissionMode = false;

      set((state) => {
        const meta = state.sessionMeta[session.id];
        const nextSplit = state.splitSessionId === session.id ? null : state.splitSessionId;
        const effectiveDefault = resolveDefaultPermMode(
          state,
          shouldSwitchWorkspace ? null : undefined
        );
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
          sessionAccessOrder: cache.sessionAccessOrder,
          messageWindowBySession: cache.messageWindowBySession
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
          ...emptyWorkspaceScopedCaches(),
          recentWorkspaces: prependRecentWorkspace(state.recentWorkspaces, targetCwd)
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
        const latestDefault = resolveDefaultPermMode(curState);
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
            windowMode: "replace",
            touch: true,
            prune: true
          });
          return {
            messagesBySession: cache.messagesBySession,
            sessionAccessOrder: cache.sessionAccessOrder,
            messageWindowBySession: cache.messageWindowBySession,
            activeModel: detail.model ?? state.projectDefaultModel ?? state.activeModel,
            thinkingLevel: detail.thinkingLevel ?? state.thinkingLevel,
            permissionMode: detail.session.permissionMode ?? state.permissionMode
          };
        });
      } catch {
        // catch-ok: 切换会话读取历史失败时保留乐观状态与缓存消息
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
        .then(commitSplitSessionMessages)
        .catch(() => undefined);
    },

    pinSession: async (sessionId, pinned) => {
      const current = Boolean(get().sessionMeta[sessionId]?.pinned);
      const nextPinned = typeof pinned === "boolean" ? pinned : !current;
      await patchSessionMetaOptimistic(sessionId, { pinned: nextPinned }, { pinned: nextPinned });
    },

    archiveSession: async (sessionId, archived) => {
      const current = Boolean(get().sessionMeta[sessionId]?.archived);
      const nextArchived = typeof archived === "boolean" ? archived : !current;
      await patchSessionMetaOptimistic(
        sessionId,
        { archived: nextArchived },
        { archived: nextArchived },
        (state) => ({
          splitSessionId:
            nextArchived && state.splitSessionId === sessionId ? null : state.splitSessionId
        })
      );
    },

    renameSession: async (sessionId, customName) => {
      const trimmed = customName.trim();
      await patchSessionMetaOptimistic(
        sessionId,
        { customName: trimmed || undefined },
        { customName: trimmed }
      );
    },

    createSession: async (opts) => {
      streamBuffer.flushPendingDeltas();
      const cwd = opts?.cwd?.trim() || get().cwd;
      if (!cwd) return null;
      const api = getDesktopClient();
      const isCrossProject = normalizeClientPath(cwd) !== normalizeClientPath(get().cwd);

      // 跨项目新建会话前先更新最近工作区并在后端授权切换到目标项目
      if (isCrossProject) {
        set((state) => ({
          recentWorkspaces: prependRecentWorkspace(state.recentWorkspaces, cwd)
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

      applyCreatedSessionState(detail, (state) => ({
        activeSessionCwd: targetCwd || state.cwd,
        cwd: targetCwd || state.cwd,
        ...(isCrossProject ? { previewFile: null, activeEditorPath: null } : {})
      }));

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
      streamBuffer.clearSessionPendingDeltas(sessionId);
      lastEventAtBySession.delete(sessionId);
      explicitSessionPermissionModes.delete(sessionId);
      manuallyAbortedSessions.delete(sessionId);
      if (get().messageWindowBySession?.[sessionId]?.hasMoreAfter) {
        await get().loadLatestMessagesWindow(sessionId);
      }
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
        const nextWindow = { ...(state.messageWindowBySession ?? {}) };
        delete nextWindow[sessionId];
        const isRemovingActive = state.activeSessionId === sessionId;
        return {
          sessions: state.sessions.filter((s) => s.id !== sessionId),
          sessionMeta: nextMeta,
          messagesBySession: nextMessages,
          messageWindowBySession: nextWindow,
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
      watchdog.syncStreamingWatchdog();
      void get().refreshProjects();
    },

    createUnassignedSession: async () => {
      streamBuffer.flushPendingDeltas();
      const api = getDesktopClient();
      const { permissionMode, executionEnv, selectedSshHost } = get();
      const detail = await api.sessionsCreateUnassigned({
        permissionMode,
        executionEnv,
        ...(executionEnv === "ssh" && selectedSshHost ? { sshHost: selectedSshHost } : {})
      });
      applyCreatedSessionState(detail, () => ({ settingsOpen: false }));
      return detail.session;
    }
  };
}
