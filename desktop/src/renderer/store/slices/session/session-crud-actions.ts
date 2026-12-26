import type {
  PermissionMode,
  SessionDetailPayload,
  SessionMetaOverride,
  TopNavMode
} from "@shared/protocol";
import { clearSessionTransientActivity } from "../../../lib/agent-activity";
import { clearComposerUiState } from "../../../lib/composer-ui-state";
import { getDesktopClient, syncDesktopWindowScope } from "../../../lib/client";
import { resolveEffectiveProjectDefault } from "../../../lib/model-identity";
import {
  resolveEffectiveDefaultPermissionMode,
  resolveSessionTargetPermissionMode
} from "../../../lib/permission-defaults";
import { clearQueueHold, clearSessionQueueFromMap } from "../../../lib/prompt-queue";
import {
  mergeServerAndLocalSessionMeta,
  removeLocalSessionMode,
  resolveSessionMode,
  writeLocalSessionMode
} from "../../../lib/session-order";
import {
  collectPanes,
  containsPane,
  insertPane,
  insertPaneAtZone,
  makeSessionPaneId,
  removePane as removeSplitLayoutPane,
  swapSessionLeafWithPrimary
} from "../../../lib/split-layout";
import { isSwarmWorkerSession, parseSwarmWorkerSession } from "../../../lib/swarm-sessions";
import { createSidebarWorkspaceFilter, isInternalCompanionWorkspacePath } from "../../../lib/sidebar-projects";
import { removeSessionAccess, touchSessionAccess } from "../../session-retention";
import { persistLastSessionState } from "../last-session-state";
import { persistPaneLayout } from "../layout-slice";
import {
  commitSessionCacheUpdate,
  commitSessionSwitchWithComposerCaches,
  pickPrunedExtraCaches,
  removeStreamingId
} from "../session-cache-helpers";
import { syncSessionReviewComments } from "./review-comments-actions";
import {
  collectOpenVisibleSessionIds,
  emptyWorkspaceScopedCaches,
  fetchVisibleApprovals,
  filterApprovalsForSession,
  mergeServerSessionsWithLocal
} from "../session-helpers";
import {
  normalizeClientPath,
  storeEpochs,
  type DesktopSliceCreator,
  type DesktopStoreState,
  type SessionSlice
} from "../types";
import { clearSessionTaskLoadEpochForStore } from "../todos-slice";
import { mergeDiskHistoryWithStreamingTail, resolveSplitCompareTarget } from "./session-event-reducer";
import { createSessionHistoryActions, warnSessionFallback } from "./session-history-actions";
import type { SessionStreamBuffer } from "./session-stream-buffer";
import type { SessionWatchdog } from "./session-watchdog";

export { mergeDiskHistoryWithStreamingTail, syncDesktopWindowScope };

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
  | "openSessionInSplit"
  | "setSplitSessionId"
  | "pinSession"
  | "archiveSession"
  | "renameSession"
  | "createSession"
  | "deleteSession"
  | "createUnassignedSession"
  | "forkSessionAtMessage"
  | "rewindAndResendMessage"
  | "togglePinMessage"
>;

function prependRecentWorkspace(state: DesktopStoreState, cwd: string): string[] {
  return [
    cwd,
    ...state.recentWorkspaces.filter((p) => normalizeClientPath(p) !== normalizeClientPath(cwd))
  ].filter(createSidebarWorkspaceFilter(state.registeredProjects, state.worktrees)).slice(0, 8);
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

function resolveSessionPermMode(
  state: DesktopStoreState,
  explicitSessionModes: ReadonlyMap<string, PermissionMode>,
  sessionId: string,
  sessionPermissionMode: PermissionMode | undefined,
  effectiveDefault: PermissionMode
): PermissionMode {
  return resolveSessionTargetPermissionMode({
    sessionId,
    sessionPermissionMode,
    explicitSessionModes,
    effectiveDefault,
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
  approvalSessionById: Map<string, string>;
  explicitSessionPermissionModes: Map<string, PermissionMode>;
  manuallyAbortedSessions: Set<string>;
  flushingQueueSessions: Set<string>;
  cleanupAgentSession?: (sessionId: string) => void;
}): SessionCrudActions {
  const {
    set,
    get,
    streamBuffer,
    watchdog,
    lastEventAtBySession,
    approvalSessionById,
    explicitSessionPermissionModes,
    manuallyAbortedSessions,
    flushingQueueSessions,
    cleanupAgentSession
  } = deps;

  const metaMutationSeqBySession = new Map<string, number>();
  const inFlightMetaSessions = new Set<string>();

  const patchSessionMetaOptimistic = async (
    sessionId: string,
    optimisticPatch: Partial<SessionMetaOverride>,
    persistPatch: SessionMetaOverride,
    extraState?: (state: DesktopStoreState) => Partial<DesktopStoreState>
  ) => {
    const seq = (metaMutationSeqBySession.get(sessionId) ?? 0) + 1;
    metaMutationSeqBySession.set(sessionId, seq);
    inFlightMetaSessions.add(sessionId);
    const prevMetaEntry = get().sessionMeta[sessionId];
    if (persistPatch.mode) {
      writeLocalSessionMode(sessionId, persistPatch.mode);
    }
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
      const serverMerged = mergeServerAndLocalSessionMeta(updated);
      set((state) => {
        const nextMeta: Record<string, SessionMetaOverride> = { ...state.sessionMeta };
        for (const [sid, meta] of Object.entries(serverMerged)) {
          if (sid === sessionId) {
            if (metaMutationSeqBySession.get(sid) === seq) {
              nextMeta[sid] = { ...nextMeta[sid], ...meta };
            }
          } else if (!inFlightMetaSessions.has(sid)) {
            nextMeta[sid] = meta;
          }
        }
        return { sessionMeta: nextMeta };
      });
    } catch (err) {
      if (metaMutationSeqBySession.get(sessionId) === seq) {
        if (persistPatch.mode) {
          if (prevMetaEntry?.mode) writeLocalSessionMode(sessionId, prevMetaEntry.mode);
          else removeLocalSessionMode(sessionId);
        }
        set((state) => {
          const nextMeta = { ...state.sessionMeta };
          if (prevMetaEntry === undefined) {
            delete nextMeta[sessionId];
          } else {
            nextMeta[sessionId] = prevMetaEntry;
          }
          return {
            sessionMeta: nextMeta,
            permissionNotice:
              err instanceof Error ? err.message : "Failed to update session metadata"
          };
        });
      }
    } finally {
      if (metaMutationSeqBySession.get(sessionId) === seq) {
        inFlightMetaSessions.delete(sessionId);
      }
    }
  };

  const commitSplitSessionMessages = (detail: SessionDetailPayload) => {
    const state = get();
    const paneId = makeSessionPaneId(detail.session.id);
    const isOpen =
      state.splitSessionId === detail.session.id ||
      (state.paneLayout && containsPane(state.paneLayout, paneId)) ||
      (state.chatPaneLayout && containsPane(state.chatPaneLayout, paneId));
    if (!isOpen) return;
    set((s) => {
      const cache = commitSessionCacheUpdate({
        state: s,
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
        ...(detail.model
          ? { modelBySession: { ...(s.modelBySession ?? {}), [detail.session.id]: detail.model } }
          : {}),
        ...(detail.thinkingLevel
          ? {
              thinkingLevelBySession: {
                ...(s.thinkingLevelBySession ?? {}),
                [detail.session.id]: detail.thinkingLevel
              }
            }
          : {}),
        ...pickPrunedExtraCaches(cache)
      };
    });
  };

  const applyCreatedSessionState = (
    detail: SessionDetailPayload,
    extra?: (state: DesktopStoreState) => Partial<DesktopStoreState>,
    sessionMode?: TopNavMode
  ) => {
    storeEpochs.sessionSelect += 1;
    // 递增 sessionsRefresh 与 sessionsRefreshApplied，使新建 IPC 之前或期间发出的旧 sessionsList 响应失效，防止抹除刚创建的会话
    storeEpochs.sessionsRefresh += 1;
    storeEpochs.sessionsRefreshApplied = Math.max(
      storeEpochs.sessionsRefreshApplied,
      storeEpochs.sessionsRefresh
    );
    if (sessionMode) {
      writeLocalSessionMode(detail.session.id, sessionMode);
    }
    set((state) => {
      const resolvedMode = sessionMode ?? state.topMode;
      const nextSessions = [
        detail.session,
        ...state.sessions.filter((s) => s.id !== detail.session.id)
      ];
      const switched = commitSessionSwitchWithComposerCaches({
        state,
        targetSessionId: detail.session.id,
        messages: detail.messages,
        windowMode: "replace",
        sessions: nextSessions
      });
      const resolvedModel = detail.model ?? state.projectDefaultModel ?? state.activeModel;
      const resolvedThinking = detail.thinkingLevel ?? state.thinkingLevel;
      return {
        sessions: nextSessions,
        activeSessionId: detail.session.id,
        activeSessionPath: detail.session.path,
        activeSessionCwd: detail.session.cwd || state.cwd,
        ...switched,
        activeSwarmId: null,
        selectedWorkerDiff: null,
        permissionNotice: null,
        sidebarView: "sessions",
        topMode: resolvedMode,
        lastActiveSessionByMode: {
          ...state.lastActiveSessionByMode,
          [resolvedMode]: detail.session.id
        },
        sessionMeta: {
          ...state.sessionMeta,
          [detail.session.id]: {
            ...state.sessionMeta[detail.session.id],
            mode: resolvedMode
          }
        },
        activeModel: resolvedModel,
        thinkingLevel: resolvedThinking,
        ...(resolvedModel
          ? { modelBySession: { ...(state.modelBySession ?? {}), [detail.session.id]: resolvedModel } }
          : {}),
        thinkingLevelBySession: {
          ...(state.thinkingLevelBySession ?? {}),
          [detail.session.id]: resolvedThinking
        },
        permissionMode: detail.session.permissionMode ?? state.permissionMode,
        ...(extra ? extra(state) : {})
      };
    });
    const resolvedMode = sessionMode ?? get().topMode;
    syncDesktopWindowScope(getDesktopClient(), {
      sessionId: detail.session.id,
      projectRoot: detail.session.cwd || get().cwd
    });
    persistLastSessionState({
      cwd: resolvedMode === "code" ? detail.session.cwd || get().cwd : get().cwd,
      topMode: resolvedMode,
      activeSessionId: detail.session.id,
      lastActiveSessionByMode: { [resolvedMode]: detail.session.id }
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
    preserveSessionPermissionMode?: boolean;
    sessionPermissionMode?: PermissionMode;
  }): Promise<{ aborted: boolean; appliedPermissionMode: boolean }> => {
    const {
      targetCwd,
      swEpoch,
      sEpoch,
      sessionId,
      overrideActiveModel,
      preserveSessionPermissionMode = false,
      sessionPermissionMode
    } = params;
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
    const effectiveDefault = resolveDefaultPermMode(curState, nextPermDefault);
    const targetPermMode =
      preserveSessionPermissionMode && sessionId
        ? resolveSessionPermMode(
            curState,
            explicitSessionPermissionModes,
            sessionId,
            sessionPermissionMode ?? curState.sessions.find((s) => s.id === sessionId)?.permissionMode,
            effectiveDefault
          )
        : effectiveDefault;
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
      const epoch = ++storeEpochs.sessionsRefresh;
      try {
        const sessions = await getDesktopClient().sessionsList();
        if (storeEpochs.sessionsRefresh !== epoch || !Array.isArray(sessions)) return;
        storeEpochs.sessionsRefreshApplied = Math.max(
          storeEpochs.sessionsRefreshApplied,
          epoch
        );
        set((state) => ({
          sessions: mergeServerSessionsWithLocal(sessions, state)
        }));
      } catch (err) {
        // 后台会话列表刷新失败时保留已有会话缓存，并输出脱敏诊断告警
        warnSessionFallback("refreshSessions.sessionsList", err);
      }
    },

    reassignSession: async (sessionId, targetCwd) => {
      const trimmedId = sessionId.trim();
      const trimmedCwd = targetCwd.trim();
      if (!trimmedId || !trimmedCwd) return;
      if (get().queuedPromptsBySession[trimmedId]?.length || flushingQueueSessions.has(trimmedId)) {
        throw new Error(get().locale === "zh"
          ? "请先发完或取消此会话的排队消息，再移动到其他项目。"
          : "Send or cancel queued messages before moving this session to another project.");
      }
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
        const splitTarget = resolveSplitCompareTarget(get(), session);
        const targetMode = resolveSessionMode(splitTarget.id, get().sessionMeta);
        const side = opts.splitSide ?? "right";
        const splitPaneId = makeSessionPaneId(splitTarget.id);
        set((state) => {
          const isChatMode = targetMode === "chat";
          if (isChatMode) {
            const baseChat = state.chatPaneLayout;
            const nextChatLayout =
              splitTarget.id === state.activeSessionId
                ? baseChat
                : insertPaneAtZone(baseChat, splitPaneId, "chat", side);
            const cache = commitSessionCacheUpdate({
              state,
              sessionId: splitTarget.id,
              touch: true,
              prune: true,
              splitSessionId: splitTarget.id
            });
            return {
              splitSessionId: splitTarget.id,
              splitCompareSide: side,
              topMode: targetMode,
              sidebarView: "sessions",
              chatPaneLayout: nextChatLayout,
              chatMaximizedPane: null,
              messagesBySession: cache.messagesBySession,
              sessionAccessOrder: cache.sessionAccessOrder,
              messageWindowBySession: cache.messageWindowBySession,
              ...pickPrunedExtraCaches(cache)
            };
          }

          let nextLayout = insertPane(state.paneLayout, "chat");
          if (splitTarget.id !== state.activeSessionId) {
            nextLayout = insertPaneAtZone(nextLayout, splitPaneId, "chat", side);
          }
          if (nextLayout !== state.paneLayout) {
            persistPaneLayout(nextLayout);
          }
          const cache = commitSessionCacheUpdate({
            state,
            sessionId: splitTarget.id,
            touch: true,
            prune: true,
            splitSessionId: splitTarget.id
          });
          return {
            splitSessionId: splitTarget.id,
            splitCompareSide: side,
            topMode: targetMode,
            sidebarView: "sessions",
            paneLayout: nextLayout,
            openPanes: collectPanes(nextLayout),
            maximizedPane: null,
            messagesBySession: cache.messagesBySession,
            sessionAccessOrder: cache.sessionAccessOrder,
            messageWindowBySession: cache.messageWindowBySession,
            ...pickPrunedExtraCaches(cache)
          };
        });

        syncDesktopWindowScope(api, {
          clearSession: true,
          projectRoot: splitTarget.cwd || get().cwd
        });
        try {
          const detail = await api.sessionsRead({
            sessionPath: splitTarget.path,
            permissionMode: splitTarget.permissionMode
          });
          commitSplitSessionMessages(detail);
        } catch (err) {
          // 对比分屏会话读取失败时保留空窗口，不影响主面板，并输出脱敏诊断告警
          warnSessionFallback("selectSession.splitSessionsRead", err);
        }
        return;
      }

      const wEpoch = storeEpochs.workspace;
      const sEpoch = ++storeEpochs.sessionSelect;
      const targetMode = resolveSessionMode(session.id, get().sessionMeta);
      const shouldSwitchWorkspace = Boolean(
        targetMode !== "chat" &&
          !opts?.keepWorkspace &&
          !isSwarmWorkerSession(session) &&
          !isInternalCompanionWorkspacePath(session.cwd) &&
          session.cwd &&
          normalizeClientPath(session.cwd) !== normalizeClientPath(get().cwd)
      );
      let expectedWorkspaceEpoch = wEpoch;
      let appliedWorkspacePermissionMode = false;

      const workerMeta = parseSwarmWorkerSession(session);
      set((state) => {
        const meta = state.sessionMeta[session.id];
        const incomingLeaf = makeSessionPaneId(session.id);
        let nextPaneLayout = state.paneLayout;
        let nextChatPaneLayout = state.chatPaneLayout;
        if (targetMode !== "chat" && state.paneLayout && containsPane(state.paneLayout, incomingLeaf)) {
          nextPaneLayout = swapSessionLeafWithPrimary(
            state.paneLayout,
            session.id,
            state.activeSessionId
          );
          persistPaneLayout(nextPaneLayout);
        } else if (
          targetMode === "chat" &&
          state.chatPaneLayout &&
          containsPane(state.chatPaneLayout, incomingLeaf)
        ) {
          nextChatPaneLayout = swapSessionLeafWithPrimary(
            state.chatPaneLayout,
            session.id,
            state.activeSessionId
          );
        }
        const nextSplit = state.splitSessionId === session.id ? null : state.splitSessionId;
        const effectiveDefault = resolveDefaultPermMode(state, shouldSwitchWorkspace ? null : undefined);
        const liveSessionMode = state.sessions.find((s) => s.id === session.id)?.permissionMode;
        const optimisticPermissionMode = resolveSessionPermMode(
          state,
          explicitSessionPermissionModes,
          session.id,
          liveSessionMode ?? session.permissionMode,
          effectiveDefault
        );
        const switched = commitSessionSwitchWithComposerCaches({
          state,
          targetSessionId: session.id,
          splitSessionId: nextSplit
        });
        const visibleIdsAfter = collectOpenVisibleSessionIds({
          activeSessionId: session.id,
          splitSessionId: nextSplit,
          paneLayout: nextPaneLayout,
          chatPaneLayout: nextChatPaneLayout
        });
        return {
          topMode: targetMode,
          activeSessionId: session.id,
          activeSessionPath: session.path,
          activeSessionCwd: session.cwd || state.cwd,
          ...switched,
          activeSwarmId: workerMeta ? workerMeta.swarmId : null,
          selectedWorkerDiff: null,
          permissionNotice: null,
          splitSessionId: nextSplit,
          approvals: shouldSwitchWorkspace
            ? []
            : filterApprovalsForSession(state.approvals, visibleIdsAfter, undefined, session.id),
          ...(nextPaneLayout !== state.paneLayout
            ? { paneLayout: nextPaneLayout, openPanes: collectPanes(nextPaneLayout) }
            : {}),
          ...(nextChatPaneLayout !== state.chatPaneLayout
            ? { chatPaneLayout: nextChatPaneLayout }
            : {}),
          sidebarView: "sessions",
          lastActiveSessionByMode: {
            ...state.lastActiveSessionByMode,
            [targetMode]: session.id
          },
          permissionMode: optimisticPermissionMode,
          executionEnv: meta?.env ?? "local",
          selectedSshHost: meta?.sshHost ?? null
        };
      });
      syncDesktopWindowScope(api, { sessionId: session.id, projectRoot: session.cwd || get().cwd });
      persistLastSessionState({
        cwd:
          targetMode === "code" && shouldSwitchWorkspace && session.cwd
            ? session.cwd
            : get().cwd,
        topMode: targetMode,
        activeSessionId: session.id,
        lastActiveSessionByMode: { [targetMode]: session.id }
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
          reviewComments: state.reviewCommentsBySession?.[session.id] ?? [],
          recentWorkspaces: prependRecentWorkspace(state, targetCwd)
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

        const rememberedBeforeSwitch =
          get().sessions.find((s) => s.id === session.id)?.permissionMode ?? session.permissionMode;
        const syncRes = await syncTargetWorkspaceContext({
          targetCwd, swEpoch, sEpoch, sessionId: session.id, overrideActiveModel: true,
          preserveSessionPermissionMode: true, sessionPermissionMode: rememberedBeforeSwitch
        });
        if (syncRes.aborted) return;
        appliedWorkspacePermissionMode = syncRes.appliedPermissionMode;
      }

      try {
        const curState = get();
        const liveSessionMode = curState.sessions.find((s) => s.id === session.id)?.permissionMode;
        const readPermissionMode = appliedWorkspacePermissionMode
          ? curState.permissionMode
          : resolveSessionPermMode(curState, explicitSessionPermissionModes, session.id, liveSessionMode ?? session.permissionMode, resolveDefaultPermMode(curState));
        const detail = await api.sessionsRead({ sessionPath: session.path, permissionMode: readPermissionMode });
        if (storeEpochs.workspace !== expectedWorkspaceEpoch || storeEpochs.sessionSelect !== sEpoch || get().activeSessionId !== session.id) {
          return;
        }
        set((state) => {
          const existingMessages = state.messagesBySession[detail.session.id] ?? [];
          const isStreamingMem =
            state.streamingSessionIds.includes(detail.session.id) ||
            existingMessages.some((m) => m.streaming || Boolean(m.tools?.some((t) => t.status === "running")));
          const shouldMergeStreaming = isStreamingMem && existingMessages.length > 0 && detail.messages.length > 0;
          const cache = commitSessionCacheUpdate({
            state,
            sessionId: detail.session.id,
            messages: shouldMergeStreaming ? mergeDiskHistoryWithStreamingTail(detail.messages, existingMessages) : detail.messages,
            preserveNonEmptyMemory: !shouldMergeStreaming,
            windowMode: "replace",
            touch: true,
            prune: true
          });
          const resolvedDetailPermMode = resolveSessionPermMode(
            state, explicitSessionPermissionModes, detail.session.id,
            detail.session.permissionMode ?? readPermissionMode, resolveDefaultPermMode(state)
          );
          const nextSessions = detail.session.permissionMode
            ? state.sessions.map((s) => (s.id === detail.session.id ? { ...s, permissionMode: resolvedDetailPermMode } : s))
            : state.sessions;
          const resolvedModel = detail.model ?? state.projectDefaultModel ?? state.activeModel;
          const resolvedThinking = detail.thinkingLevel ?? state.thinkingLevel;
          return {
            ...(nextSessions !== state.sessions ? { sessions: nextSessions } : {}),
            messagesBySession: cache.messagesBySession,
            sessionAccessOrder: cache.sessionAccessOrder,
            messageWindowBySession: cache.messageWindowBySession,
            ...pickPrunedExtraCaches(cache),
            activeModel: resolvedModel,
            thinkingLevel: resolvedThinking,
            ...(resolvedModel
              ? { modelBySession: { ...(state.modelBySession ?? {}), [detail.session.id]: resolvedModel } }
              : {}),
            thinkingLevelBySession: {
              ...(state.thinkingLevelBySession ?? {}),
              [detail.session.id]: resolvedThinking
            },
            permissionMode: resolvedDetailPermMode
          };
        });
      } catch (err) {
        // 切换会话读取历史失败时保留乐观状态与缓存消息，并输出脱敏诊断告警
        warnSessionFallback("selectSession.sessionsRead", err);
      }
      if (!shouldSwitchWorkspace && typeof api.approvalsList === "function") {
        void fetchVisibleApprovals(api, get(), { primaryCwd: get().cwd })
          .then((approvals) => {
            if (storeEpochs.workspace === expectedWorkspaceEpoch && storeEpochs.sessionSelect === sEpoch && get().activeSessionId === session.id) {
              set({ approvals });
            }
          })
          .catch(() => undefined);
      }
      if (typeof get().loadSessionTasks === "function") {
        void get().loadSessionTasks(session.id, session.cwd);
      }
    },

    openSessionInSplit: async (session, opts) => {
      streamBuffer.flushPendingDeltas();
      const api = getDesktopClient();
      const zone = opts?.zone ?? "right";
      const targetPane = opts?.targetPane ?? null;
      const curState = get();
      const targetMode = opts?.mode ?? resolveSessionMode(session.id, curState.sessionMeta);

      if (zone === "center" && (!targetPane || targetPane === "chat")) {
        await get().selectSession(session);
        return;
      }

      const splitTarget =
        session.id === curState.activeSessionId && (!targetPane || targetPane === "chat")
          ? resolveSplitCompareTarget(curState, session)
          : session;
      const incomingPane =
        splitTarget.id === curState.activeSessionId ? "chat" : makeSessionPaneId(splitTarget.id);

      set((state) => {
        const isChatMode = targetMode === "chat";
        if (isChatMode) {
          const nextChatLayout =
            incomingPane === "chat" && (!targetPane || targetPane === "chat")
              ? state.chatPaneLayout
              : insertPaneAtZone(state.chatPaneLayout, incomingPane, targetPane, zone);
          const cache = commitSessionCacheUpdate({
            state,
            sessionId: splitTarget.id,
            touch: true,
            prune: true,
            splitSessionId: splitTarget.id
          });
          return {
            splitSessionId: splitTarget.id,
            topMode: "chat",
            sidebarView: "sessions",
            chatPaneLayout: nextChatLayout,
            chatMaximizedPane: null,
            messagesBySession: cache.messagesBySession,
            sessionAccessOrder: cache.sessionAccessOrder,
            messageWindowBySession: cache.messageWindowBySession,
            ...pickPrunedExtraCaches(cache)
          };
        }

        let nextLayout = insertPane(state.paneLayout, "chat");
        if (incomingPane !== "chat" || (targetPane && targetPane !== "chat")) {
          nextLayout = insertPaneAtZone(nextLayout, incomingPane, targetPane, zone);
        }
        if (nextLayout !== state.paneLayout) {
          persistPaneLayout(nextLayout);
        }
        const cache2 = commitSessionCacheUpdate({
          state,
          sessionId: splitTarget.id,
          touch: true,
          prune: true,
          splitSessionId: splitTarget.id
        });
        return {
          splitSessionId: splitTarget.id,
          topMode: "code",
          sidebarView: "sessions",
          paneLayout: nextLayout,
          openPanes: collectPanes(nextLayout),
          maximizedPane: null,
          messagesBySession: cache2.messagesBySession,
          sessionAccessOrder: cache2.sessionAccessOrder,
          messageWindowBySession: cache2.messageWindowBySession,
          ...pickPrunedExtraCaches(cache2)
        };
      });

      syncDesktopWindowScope(api, { clearSession: true, projectRoot: splitTarget.cwd || get().cwd });
      if (typeof api.approvalsList === "function") {
        void fetchVisibleApprovals(api, get(), { primaryCwd: splitTarget.cwd || get().cwd })
          .then((approvals) => {
            if (collectOpenVisibleSessionIds(get()).includes(splitTarget.id)) {
              set({ approvals });
            }
          })
          .catch(() => undefined);
      }
      try {
        const detail = await api.sessionsRead({
          sessionPath: splitTarget.path,
          permissionMode: splitTarget.permissionMode
        });
        commitSplitSessionMessages(detail);
      } catch (err) {
        // 多窗格会话读取失败时保留空窗口，不影响主面板，并输出脱敏诊断告警
        warnSessionFallback("openSessionInSplit.sessionsRead", err);
      }
    },

    setSplitSessionId: (splitSessionId) => {
      if (!splitSessionId) {
        set((state) => {
          const targetLeaf = state.splitSessionId ? makeSessionPaneId(state.splitSessionId) : null;
          let nextPaneLayout = state.paneLayout;
          let nextChatLayout = state.chatPaneLayout;
          if (targetLeaf && state.paneLayout && containsPane(state.paneLayout, targetLeaf)) {
            nextPaneLayout = removeSplitLayoutPane(state.paneLayout, targetLeaf);
            persistPaneLayout(nextPaneLayout);
          }
          if (targetLeaf && state.chatPaneLayout && containsPane(state.chatPaneLayout, targetLeaf)) {
            nextChatLayout = removeSplitLayoutPane(state.chatPaneLayout, targetLeaf);
          }
          const remainingVisible = collectOpenVisibleSessionIds({
            activeSessionId: state.activeSessionId,
            splitSessionId: null,
            paneLayout: nextPaneLayout,
            chatPaneLayout: nextChatLayout
          });
          return {
            splitSessionId: null,
            approvals: filterApprovalsForSession(
              state.approvals,
              remainingVisible,
              undefined,
              state.activeSessionId
            ),
            ...(nextPaneLayout !== state.paneLayout
              ? { paneLayout: nextPaneLayout, openPanes: collectPanes(nextPaneLayout) }
              : {}),
            ...(nextChatLayout !== state.chatPaneLayout
              ? { chatPaneLayout: nextChatLayout }
              : {})
          };
        });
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
      const wasActive = get().activeSessionId === sessionId;
      const archivedMode = resolveSessionMode(sessionId, get().sessionMeta);
      const wasLastInMode = get().lastActiveSessionByMode[archivedMode] === sessionId;
      await patchSessionMetaOptimistic(
        sessionId,
        { archived: nextArchived },
        { archived: nextArchived },
        (state) => {
          const leafPane = makeSessionPaneId(sessionId);
          const isArchivingActive = state.activeSessionId === sessionId;
          let nextPaneLayout = state.paneLayout;
          let nextChatLayout = state.chatPaneLayout;
          if (nextArchived && state.paneLayout && containsPane(state.paneLayout, leafPane)) {
            nextPaneLayout = removeSplitLayoutPane(state.paneLayout, leafPane);
            persistPaneLayout(nextPaneLayout);
          }
          if (nextArchived && state.chatPaneLayout && containsPane(state.chatPaneLayout, leafPane)) {
            nextChatLayout = removeSplitLayoutPane(state.chatPaneLayout, leafPane);
          }
          const shouldClearMax =
            nextArchived && (state.maximizedPane === leafPane || (isArchivingActive && state.maximizedPane === "chat"));
          const shouldClearChatMax =
            nextArchived && (state.chatMaximizedPane === leafPane || (isArchivingActive && state.chatMaximizedPane === "chat"));
          return {
            ...(nextArchived && isArchivingActive ? { activeSessionId: null, activeSessionPath: null } : {}),
            ...(nextArchived && state.lastActiveSessionByMode[archivedMode] === sessionId
              ? { lastActiveSessionByMode: { ...state.lastActiveSessionByMode, [archivedMode]: null } }
              : {}),
            splitSessionId:
              nextArchived && state.splitSessionId === sessionId ? null : state.splitSessionId,
            ...(shouldClearMax ? { maximizedPane: null } : {}),
            ...(shouldClearChatMax ? { chatMaximizedPane: null } : {}),
            ...(nextPaneLayout !== state.paneLayout
              ? { paneLayout: nextPaneLayout, openPanes: collectPanes(nextPaneLayout) }
              : {}),
            ...(nextChatLayout !== state.chatPaneLayout
              ? { chatPaneLayout: nextChatLayout }
              : {})
          };
        }
      );
      if (nextArchived && (wasActive || wasLastInMode)) {
        persistLastSessionState({
          ...(wasActive ? { activeSessionId: null } : {}),
          ...(wasLastInMode ? { lastActiveSessionByMode: { [archivedMode]: null } } : {})
        });
      }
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
      const targetMode: TopNavMode = opts?.mode ?? (opts?.cwd ? "code" : get().topMode);
      const cwd = opts?.cwd?.trim() || get().cwd;
      // A closed project's directory can still be open in an editor or a history view.
      // Ask before creating a new session that would be invisible in the sidebar.
      if (
        targetMode === "code" &&
        (!cwd || !createSidebarWorkspaceFilter(get().registeredProjects, get().worktrees)(cwd))
      ) {
        get().setProjectModalOpen(true);
        return null;
      }
      const api = getDesktopClient();

      // A first send materializes an existing draft. A separate New Session
      // action, in contrast, starts with the effective workspace defaults.
      const draft = opts?.fromComposer && !opts.cwd && !get().activeSessionId
        ? { activeModel: get().activeModel, thinkingLevel: get().thinkingLevel }
        : null;
      const draftSelection = draft?.activeModel ? draft : undefined;
      if (targetMode === "chat" && !opts?.cwd) {
        const { executionEnv, selectedSshHost } = get();
        const resolvedChatPermMode = draft ? get().permissionMode : resolveDefaultPermMode(get());
        storeEpochs.sessionsRefresh += 1;
        const detail =
          typeof api.sessionsCreateUnassigned === "function"
            ? await api.sessionsCreateUnassigned({
                permissionMode: resolvedChatPermMode,
                executionEnv,
                ...(executionEnv === "ssh" && selectedSshHost ? { sshHost: selectedSshHost } : {})
              })
            : await api.sessionsCreate({
                cwd: cwd || "",
                permissionMode: resolvedChatPermMode,
                executionEnv,
                ...(executionEnv === "ssh" && selectedSshHost ? { sshHost: selectedSshHost } : {})
              });
        applyCreatedSessionState(detail, draftSelection ? () => draftSelection : undefined, "chat");
        const createdMeta = { mode: "chat" as const, env: executionEnv,
          ...(executionEnv === "ssh" && selectedSshHost ? { sshHost: selectedSshHost } : {}) };
        void patchSessionMetaOptimistic(detail.session.id, createdMeta, createdMeta);
        return detail.session;
      }

      const isCrossProject = normalizeClientPath(cwd) !== normalizeClientPath(get().cwd);
      const swEpoch = isCrossProject ? ++storeEpochs.workspace : storeEpochs.workspace;
      if (isCrossProject) {
        storeEpochs.gitRefresh += 1;
        storeEpochs.fileTreeRefresh += 1;
        storeEpochs.governanceRefresh += 1;
        storeEpochs.sessionSelect += 1;
        storeEpochs.sessionsRefresh += 1;
        // 跨项目新建会话前先清空旧工作区瞬态缓存并预加载目标项目权限配置，防止旧项目状态/权限串入新项目
        set((state) => ({
          cwd,
          ...emptyWorkspaceScopedCaches(),
          ...(state.activeSessionId
            ? {
                reviewCommentsBySession: syncSessionReviewComments(
                  state.reviewCommentsBySession,
                  state.activeSessionId,
                  state.reviewComments
                )
              }
            : {}),
          recentWorkspaces: prependRecentWorkspace(state, cwd)
        }));
        if (typeof api.switchWorkspace === "function") {
          await api.switchWorkspace({ cwd }).catch(() => undefined);
        }
        if (storeEpochs.workspace !== swEpoch) return null;
      } else {
        storeEpochs.sessionsRefresh += 1;
      }

      let resolvedCreatePermMode = draft ? get().permissionMode : resolveDefaultPermMode(get());
      if (isCrossProject) {
        const projCfg =
          typeof api.projectConfigGet === "function"
            ? await api.projectConfigGet({ projectPath: cwd }).catch(() => null)
            : null;
        if (storeEpochs.workspace !== swEpoch) return null;
        const nextDefault = resolveEffectiveProjectDefault(projCfg);
        const nextPermDefault: PermissionMode | null = projCfg?.defaultPermissionMode || null;
        resolvedCreatePermMode = resolveDefaultPermMode(get(), nextPermDefault);
        set((state) => ({
          projectDefaultModel: nextDefault,
          projectDefaultPermissionMode: nextPermDefault,
          permissionMode: resolvedCreatePermMode,
          ...(nextDefault ? { activeModel: nextDefault } : { activeModel: state.activeModel })
        }));
      }

      const { executionEnv, selectedSshHost } = get();
      const detail = await api.sessionsCreate({
        cwd,
        isolatedWorktree: opts?.isolatedWorktree,
        branchName: opts?.branchName,
        permissionMode: resolvedCreatePermMode,
        executionEnv,
        ...(executionEnv === "ssh" && selectedSshHost ? { sshHost: selectedSshHost } : {})
      });
      if (isCrossProject && storeEpochs.workspace !== swEpoch) {
        return detail.session;
      }

      const targetCwd = detail.session.cwd || cwd;
      applyCreatedSessionState(
        detail,
        (state) => ({
          ...draftSelection,
          activeSessionCwd: targetCwd || state.cwd,
          cwd: targetCwd || state.cwd,
          ...(isCrossProject ? emptyWorkspaceScopedCaches() : {})
        }),
        targetMode
      );
      const createdMeta = { mode: targetMode, env: executionEnv,
        ...(executionEnv === "ssh" && selectedSshHost ? { sshHost: selectedSshHost } : {}) };
      void patchSessionMetaOptimistic(detail.session.id, createdMeta, createdMeta);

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
      storeEpochs.sessionsRefresh += 1;
      const res = await getDesktopClient().sessionsDelete({ sessionIds: [sessionId] });
      if (!res.deletedIds.includes(sessionId)) {
        const reason = res.errors[0]?.error || "Failed to delete session";
        throw new Error(reason);
      }
      // Invalidate list reads started while the deletion was waiting for IPC.
      storeEpochs.sessionsRefresh += 1;
      storeEpochs.sessionsRefreshApplied = Math.max(
        storeEpochs.sessionsRefreshApplied,
        storeEpochs.sessionsRefresh
      );
      streamBuffer.clearSessionPendingDeltas(sessionId);
      clearSessionTransientActivity(sessionId);
      clearComposerUiState(sessionId);
      lastEventAtBySession.delete(sessionId);
      explicitSessionPermissionModes.delete(sessionId);
      manuallyAbortedSessions.delete(sessionId);
      flushingQueueSessions.delete(sessionId);
      metaMutationSeqBySession.delete(sessionId);
      inFlightMetaSessions.delete(sessionId);
      const removedApprovalIds = new Set<string>();
      for (const [appId, sid] of approvalSessionById.entries()) {
        if (sid === sessionId) {
          removedApprovalIds.add(appId);
          approvalSessionById.delete(appId);
        }
      }
      cleanupAgentSession?.(sessionId);
      clearSessionTaskLoadEpochForStore(get().applyTodoGraph, sessionId);
      removeLocalSessionMode(sessionId);
      const wasActiveBeforeDelete = get().activeSessionId === sessionId;
      set((state) => {
        const omit = <T,>(rec: Record<string, T> | undefined) => {
          const next = { ...(rec ?? {}) };
          delete next[sessionId];
          return next;
        };
        const isRemovingActive = state.activeSessionId === sessionId;
        const leafPane = makeSessionPaneId(sessionId);
        let nextPaneLayout = state.paneLayout;
        let nextChatLayout = state.chatPaneLayout;
        if (state.paneLayout && containsPane(state.paneLayout, leafPane)) {
          nextPaneLayout = removeSplitLayoutPane(state.paneLayout, leafPane);
          persistPaneLayout(nextPaneLayout);
        }
        if (state.chatPaneLayout && containsPane(state.chatPaneLayout, leafPane)) {
          nextChatLayout = removeSplitLayoutPane(state.chatPaneLayout, leafPane);
        }
        return {
          sessions: state.sessions.filter((s) => s.id !== sessionId),
          approvals: state.approvals.filter(
            (a) => a.sessionId !== sessionId && !removedApprovalIds.has(a.id)
          ),
          sessionMeta: omit(state.sessionMeta),
          messagesBySession: omit(state.messagesBySession),
          messageWindowBySession: omit(state.messageWindowBySession),
          composerDraftsBySession: omit(state.composerDraftsBySession),
          composerAttachmentsBySession: omit(state.composerAttachmentsBySession),
          reviewCommentsBySession: omit(state.reviewCommentsBySession),
          queueEditDraftsBySession: omit(state.queueEditDraftsBySession),
          queueRecoveryStatus: omit(state.queueRecoveryStatus),
          taskGraphsBySession: omit(state.taskGraphsBySession),
          modelBySession: omit(state.modelBySession),
          thinkingLevelBySession: omit(state.thinkingLevelBySession),
          queuedPromptsBySession: clearSessionQueueFromMap(state.queuedPromptsBySession, sessionId),
          queueHolds: clearQueueHold(state.queueHolds, sessionId),
          sessionAccessOrder: removeSessionAccess(state.sessionAccessOrder, sessionId),
          streamingSessionIds: removeStreamingId(state.streamingSessionIds, sessionId),
          activeSessionId: isRemovingActive ? null : state.activeSessionId,
          activeSessionPath: isRemovingActive ? null : state.activeSessionPath,
          activeSessionCwd: isRemovingActive ? state.cwd : state.activeSessionCwd,
          ...(isRemovingActive
            ? {
                composerDraft: "",
                composerAttachments: [],
                reviewComments: [],
                sessionApprovalRules: [],
                activeSwarmId: null,
                selectedWorkerDiff: null
              }
            : {}),
          lastActiveSessionByMode: {
            chat: state.lastActiveSessionByMode.chat === sessionId ? null : state.lastActiveSessionByMode.chat,
            code: state.lastActiveSessionByMode.code === sessionId ? null : state.lastActiveSessionByMode.code
          },
          activeModel: isRemovingActive
            ? state.projectDefaultModel ?? state.activeModel
            : state.activeModel,
          splitSessionId: state.splitSessionId === sessionId ? null : state.splitSessionId,
          ...(state.maximizedPane === leafPane || (isRemovingActive && state.maximizedPane === "chat")
            ? { maximizedPane: null }
            : {}),
          ...(state.chatMaximizedPane === leafPane || (isRemovingActive && state.chatMaximizedPane === "chat")
            ? { chatMaximizedPane: null }
            : {}),
          ...(nextPaneLayout !== state.paneLayout
            ? { paneLayout: nextPaneLayout, openPanes: collectPanes(nextPaneLayout) }
            : {}),
          ...(nextChatLayout !== state.chatPaneLayout
            ? { chatPaneLayout: nextChatLayout }
            : {})
        };
      });
      watchdog.syncStreamingWatchdog();
      void get().refreshProjects();
      const postDelete = get();
      if (wasActiveBeforeDelete) {
        syncDesktopWindowScope(getDesktopClient(), { clearSession: true, projectRoot: postDelete.cwd });
      }
      persistLastSessionState({
        activeSessionId: postDelete.activeSessionId,
        lastActiveSessionByMode: postDelete.lastActiveSessionByMode
      });
    },

    createUnassignedSession: async () => {
      streamBuffer.flushPendingDeltas();
      const api = getDesktopClient();
      const targetMode = get().topMode;
      const { executionEnv, selectedSshHost } = get();
      const permissionMode = resolveDefaultPermMode(get());
      const detail = await api.sessionsCreateUnassigned({
        permissionMode,
        executionEnv,
        ...(executionEnv === "ssh" && selectedSshHost ? { sshHost: selectedSshHost } : {})
      });
      applyCreatedSessionState(detail, () => ({ settingsOpen: false }), targetMode);
      const createdMeta = { mode: targetMode, env: executionEnv,
        ...(executionEnv === "ssh" && selectedSshHost ? { sshHost: selectedSshHost } : {}) };
      void patchSessionMetaOptimistic(detail.session.id, createdMeta, createdMeta);
      return detail.session;
    },

    ...createSessionHistoryActions({
      set,
      get,
      streamBuffer,
      applyCreatedSessionState,
      patchSessionMetaOptimistic
    }),

    togglePinMessage: async (sessionId, messageId) => {
      const cleanMsgId = messageId.trim();
      if (!sessionId || !cleanMsgId) return;
      const existing = Array.from(new Set(get().sessionMeta[sessionId]?.pinnedMessageIds ?? []));
      const nextPinned = existing.includes(cleanMsgId)
        ? existing.filter((id) => id !== cleanMsgId)
        : [...existing, cleanMsgId];
      await patchSessionMetaOptimistic(
        sessionId,
        { pinnedMessageIds: nextPinned },
        { pinnedMessageIds: nextPinned }
      );
    }
  };
}
