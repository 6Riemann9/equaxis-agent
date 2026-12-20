import type {
  PaDispatchAckEvent,
  PaEventPayload,
  PaNodeApprovalSnapshot,
  PaRemoteChatMessage,
  PaTurnBoundEvent,
  ToolApprovalRecord
} from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { sanitizeUserFacingError } from "../../lib/sanitize-notice";
import { commitSessionCacheUpdate, pickPrunedExtraCaches } from "./session-cache-helpers";
import { paLoadRemoteFilesOp, paOpenRemoteFileOp } from "./pa-remote-files-ops";
import {
  APPROVAL_RESOLUTION_TTL_MS,
  DEFAULT_HISTORY_PAGE_LIMIT,
  appendDeduplicatedRemoteSystemMessage,
  emptyDiffState,
  emptyModelsCache,
  emptySessionsCache,
  emptyThread,
  makePaDiffKey,
  makePaThreadKey,
  normalizeRemoteMessage,
  pruneResolvedApprovalsMap,
  reduceNodeEventsToState,
  settleThreadStreaming,
  updateRemoteToolApprovalOutcome
} from "./pa-slice-helpers";

export { makePaDiffKey, makePaThreadKey };
import {
  makeLocalId,
  type DesktopStoreState,
  type PaRemoteThreadState,
  type PaSlice
} from "./types";

export interface PaRuntimeContext {
  set: (
    partial:
      | Partial<DesktopStoreState>
      | ((state: DesktopStoreState) => Partial<DesktopStoreState>)
  ) => void;
  get: () => DesktopStoreState;
}

interface PaRuntimeScope {
  sessionsEpochByNode: Map<string, number>;
  modelsEpochByNode: Map<string, number>;
  historyEpochByKey: Map<string, number>;
  diffEpochByKey: Map<string, number>;
  diffFileEpochByKey: Map<string, number>;
  threadsAccessOrder: string[];
  diffAccessOrder: string[];
  filesAccessOrder: string[];
  syncedNodeOnConnect: Set<string>;
  localSessionsDebounceTimer: ReturnType<typeof setTimeout> | null;
  pendingNewDispatchByNode: Map<string, { userMsg: PaRemoteChatMessage; cwd: string }>;
}

const LOCAL_SESSION_REFRESH_DEBOUNCE_MS = 300;
export const MAX_PA_THREADS_CACHE_ENTRIES = 16;
export const MAX_PA_DIFF_CACHE_ENTRIES = 8;
export const MAX_PA_FILES_CACHE_ENTRIES = 8;
const scopeByStore = new WeakMap<() => DesktopStoreState, PaRuntimeScope>();

function getScope(get: () => DesktopStoreState): PaRuntimeScope {
  let scope = scopeByStore.get(get);
  if (!scope) {
    scope = {
      sessionsEpochByNode: new Map(),
      modelsEpochByNode: new Map(),
      historyEpochByKey: new Map(),
      diffEpochByKey: new Map(),
      diffFileEpochByKey: new Map(),
      threadsAccessOrder: [],
      diffAccessOrder: [],
      filesAccessOrder: [],
      syncedNodeOnConnect: new Set(),
      localSessionsDebounceTimer: null,
      pendingNewDispatchByNode: new Map()
    };
    scopeByStore.set(get, scope);
  }
  return scope;
}

function pruneBoundedRecord<T>(
  record: Record<string, T>,
  accessOrder: string[],
  touchedKeys: readonly string[],
  maxEntries: number,
  pinnedKeys: ReadonlySet<string>,
  onEvict?: (key: string) => void
): Record<string, T> {
  const presentKeys = Object.keys(record);
  const presentSet = new Set(presentKeys);
  for (let i = accessOrder.length - 1; i >= 0; i -= 1) {
    if (!presentSet.has(accessOrder[i])) accessOrder.splice(i, 1);
  }
  const tracked = new Set(accessOrder);
  for (const k of presentKeys) {
    if (!tracked.has(k)) {
      accessOrder.push(k);
      tracked.add(k);
    }
  }
  for (const k of touchedKeys) {
    if (!presentSet.has(k)) continue;
    const idx = accessOrder.indexOf(k);
    if (idx >= 0) accessOrder.splice(idx, 1);
    accessOrder.push(k);
  }
  if (presentKeys.length <= maxEntries) return record;
  let excess = presentKeys.length - maxEntries;
  const evicted = new Set<string>();
  for (let i = 0; i < accessOrder.length && excess > 0; i += 1) {
    const candidate = accessOrder[i];
    if (pinnedKeys.has(candidate)) continue;
    evicted.add(candidate);
    excess -= 1;
  }
  if (evicted.size === 0) return record;
  for (let i = accessOrder.length - 1; i >= 0; i -= 1) {
    if (evicted.has(accessOrder[i])) accessOrder.splice(i, 1);
  }
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(record)) {
    if (evicted.has(k)) onEvict?.(k);
    else next[k] = v;
  }
  return next;
}

function collectPinnedPaWorkspaceKeys(state: DesktopStoreState, touchedKeys: readonly string[]): Set<string> {
  const pinned = new Set<string>(touchedKeys);
  const activeNode = state.paActiveNodeId;
  if (activeNode && activeNode !== "local") {
    pinned.add(makePaDiffKey(activeNode, state.paSelectedProjectByNode[activeNode] ?? ""));
    const sessionCwd = state.paActiveSessionByNode[activeNode]?.cwd;
    if (sessionCwd) pinned.add(makePaDiffKey(activeNode, sessionCwd));
  }
  return pinned;
}

function boundPaThreads(
  scope: PaRuntimeScope,
  state: DesktopStoreState,
  threads: Record<string, PaRemoteThreadState>,
  touchedKeys: readonly string[]
): Record<string, PaRemoteThreadState> {
  const pinned = new Set<string>(touchedKeys);
  const activeNode = state.paActiveNodeId;
  if (activeNode && activeNode !== "local") {
    const activeSid = state.paActiveSessionByNode[activeNode]?.sessionId;
    if (activeSid) pinned.add(makePaThreadKey(activeNode, activeSid));
  }
  for (const [k, th] of Object.entries(threads)) {
    if (th.isRunning || th.streaming) pinned.add(k);
  }
  return pruneBoundedRecord(threads, scope.threadsAccessOrder, touchedKeys, MAX_PA_THREADS_CACHE_ENTRIES, pinned, (k) =>
    scope.historyEpochByKey.delete(k)
  );
}

const putPaThread = (scope: PaRuntimeScope, state: DesktopStoreState, key: string, value: PaRemoteThreadState) =>
  boundPaThreads(scope, state, { ...state.paThreadsByKey, [key]: value }, [key]);

function putPaDiff(
  scope: PaRuntimeScope,
  state: DesktopStoreState,
  key: string,
  value: DesktopStoreState["paDiffByKey"][string]
): DesktopStoreState["paDiffByKey"] {
  const diffs = { ...state.paDiffByKey, [key]: value };
  const pinned = collectPinnedPaWorkspaceKeys(state, [key]);
  for (const [k, d] of Object.entries(diffs)) {
    if (d.loading) pinned.add(k);
  }
  return pruneBoundedRecord(diffs, scope.diffAccessOrder, [key], MAX_PA_DIFF_CACHE_ENTRIES, pinned, (evictedKey) => {
    scope.diffEpochByKey.delete(evictedKey);
    const prefix = `${evictedKey}::`;
    for (const fk of scope.diffFileEpochByKey.keys()) {
      if (fk.startsWith(prefix)) scope.diffFileEpochByKey.delete(fk);
    }
  });
}

function withBoundedPaFilesCtx(ctx: PaRuntimeContext): PaRuntimeContext {
  const scope = getScope(ctx.get);
  return {
    get: ctx.get,
    set: (partial) => {
      ctx.set((state) => {
        const patch = typeof partial === "function" ? partial(state) : partial;
        if (!patch || !patch.paFilesByKey) return patch;
        const touchedKeys = Object.entries(patch.paFilesByKey)
          .filter(([k, v]) => state.paFilesByKey[k] !== v)
          .map(([k]) => k);
        const pinned = collectPinnedPaWorkspaceKeys({ ...state, ...patch }, touchedKeys);
        for (const [k, entry] of Object.entries(patch.paFilesByKey)) {
          if (entry.loading || entry.loadingFile) pinned.add(k);
        }
        const pruned = pruneBoundedRecord(patch.paFilesByKey, scope.filesAccessOrder, touchedKeys, MAX_PA_FILES_CACHE_ENTRIES, pinned);
        return pruned === patch.paFilesByKey ? patch : { ...patch, paFilesByKey: pruned };
      });
    }
  };
}

export function scheduleLocalSessionsRefresh(
  { set, get }: PaRuntimeContext,
  sessionId?: string,
  reason?: string
): void {
  const scope = getScope(get);
  if (scope.localSessionsDebounceTimer !== null) {
    clearTimeout(scope.localSessionsDebounceTimer);
  }
  scope.localSessionsDebounceTimer = setTimeout(() => {
    scope.localSessionsDebounceTimer = null;
    void get().refreshSessions();
    const cur = get();
    if (sessionId && cur.activeSessionId === sessionId && cur.activeSessionPath) {
      const api = getDesktopClient();
      if (typeof api.sessionsRead !== "function") return;
      void api
        .sessionsRead({
          sessionPath: cur.activeSessionPath,
          permissionMode: cur.permissionMode
        })
        .then((detail) => {
          const latest = get();
          if (latest.activeSessionId !== detail.session.id) return;
          const existing = latest.messagesBySession[detail.session.id] ?? [];
          const isStreaming =
            latest.streamingSessionIds.includes(detail.session.id) ||
            existing.some((m) => m.streaming);
          if (!isStreaming) {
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
                messageWindowBySession: cache.messageWindowBySession,
                ...pickPrunedExtraCaches(cache)
              };
            });
            return;
          }
          if (reason === "pa_dispatch") {
            const existingIds = new Set(existing.map((m) => m.id));
            const existingEntryIds = new Set(
              existing.map((m) => m.entryId).filter((id): id is string => Boolean(id))
            );
            const lastPersistedUser = [...detail.messages]
              .reverse()
              .find((m) => m.role === "user");
            if (
              lastPersistedUser &&
              !existingIds.has(lastPersistedUser.id) &&
              !(lastPersistedUser.entryId && existingEntryIds.has(lastPersistedUser.entryId))
            ) {
              const sameTail = existing
                .slice(-3)
                .some(
                  (m) =>
                    m.role === "user" &&
                    m.text.trim() === lastPersistedUser.text.trim()
                );
              if (!sameTail) {
                const nextMsgs = [...existing];
                const insertIdx = nextMsgs.findIndex(
                  (m) => m.role === "assistant" && m.streaming
                );
                if (insertIdx >= 0) nextMsgs.splice(insertIdx, 0, lastPersistedUser);
                else nextMsgs.push(lastPersistedUser);
                set((state) => {
                  const cache = commitSessionCacheUpdate({
                    state,
                    sessionId: detail.session.id,
                    messages: nextMsgs,
                    touch: true,
                    prune: true
                  });
                  return {
                    messagesBySession: cache.messagesBySession,
                    sessionAccessOrder: cache.sessionAccessOrder,
                    messageWindowBySession: cache.messageWindowBySession,
                    ...pickPrunedExtraCaches(cache)
                  };
                });
              }
            }
          }
        })
        .catch(() => {
          // catch-ok: 外部会话补读失败时保留内存流式缓存，不打断用户当前阅读
        });
    }
  }, LOCAL_SESSION_REFRESH_DEBOUNCE_MS);
}

export async function paUpdateConfig(
  { set }: PaRuntimeContext,
  patch: Parameters<PaSlice["paUpdateConfig"]>[0]
): Promise<ReturnType<PaSlice["paUpdateConfig"]>> {
  const api = getDesktopClient();
  if (typeof api.paUpdateConfig !== "function") return null;
  set({ paSaving: true, paError: null });
  try {
    const snapshot = await api.paUpdateConfig(patch);
    set({ paState: snapshot, paSaving: false, paError: null });
    return snapshot;
  } catch (err) {
    set({
      paSaving: false,
      paError: sanitizeUserFacingError(err)
    });
    return null;
  }
}

export async function paToggleNodeUplink(
  { set, get }: PaRuntimeContext,
  enable: boolean
): Promise<ReturnType<PaSlice["paToggleNodeUplink"]>> {
  const api = getDesktopClient();
  set({ paSaving: true, paError: null });
  try {
    const snapshot = enable
      ? await api.paConnectNode()
      : await api.paDisconnectNode({ disableAutoConnect: true });
    set({ paState: snapshot, paSaving: false, paError: null });
    return snapshot;
  } catch (err) {
    set({
      paSaving: false,
      paError: sanitizeUserFacingError(err)
    });
    void get().paRefreshState();
    return null;
  }
}

export async function paToggleFleetClient(
  { set, get }: PaRuntimeContext,
  enable: boolean
): Promise<ReturnType<PaSlice["paToggleFleetClient"]>> {
  const api = getDesktopClient();
  set({ paSaving: true, paError: null });
  try {
    const snapshot = enable
      ? await api.paConnectFleet()
      : await api.paDisconnectFleet({ disableAutoConnect: true });
    set({ paState: snapshot, paSaving: false, paError: null });
    return snapshot;
  } catch (err) {
    set({
      paSaving: false,
      paError: sanitizeUserFacingError(err)
    });
    void get().paRefreshState();
    return null;
  }
}

export async function paSelectNode(
  ctx: PaRuntimeContext,
  nodeId: Parameters<PaSlice["paSelectNode"]>[0]
): Promise<void> {
  const { set, get } = ctx;
  const cleanId = nodeId || "local";
  if (cleanId === "local") {
    set({ paActiveNodeId: "local", paDiffOpen: false, paFilesOpen: false, paError: null });
    return;
  }
  const state = get();
  const node = state.paState?.fleet.nodes.find((n) => n.nodeId === cleanId);
  const fallbackProject = node?.projects?.[0]?.path ?? "";
  const selectedCwd = state.paSelectedProjectByNode[cleanId] ?? fallbackProject;
  set((cur) => ({
    paActiveNodeId: cleanId,
    paError: null,
    paSelectedProjectByNode: {
      ...cur.paSelectedProjectByNode,
      [cleanId]: selectedCwd
    },
    paPermissionModeByNode: cur.paPermissionModeByNode[cleanId]
      ? cur.paPermissionModeByNode
      : { ...cur.paPermissionModeByNode, [cleanId]: "default" }
  }));

  if (node && !node.online) return;
  getScope(get).syncedNodeOnConnect.add(cleanId);
  await Promise.allSettled([
    paLoadRemoteSessions(ctx, cleanId, { cwd: selectedCwd || undefined }),
    paLoadRemoteModels(ctx, cleanId, selectedCwd || undefined)
  ]);
}

export async function paSelectRemoteProject(
  ctx: PaRuntimeContext,
  nodeId: string,
  cwd: string
): Promise<void> {
  const { set, get } = ctx;
  const scope = getScope(get);
  scope.sessionsEpochByNode.set(nodeId, (scope.sessionsEpochByNode.get(nodeId) ?? 0) + 1);
  scope.modelsEpochByNode.set(nodeId, (scope.modelsEpochByNode.get(nodeId) ?? 0) + 1);
  set((cur) => ({
    paSelectedProjectByNode: { ...cur.paSelectedProjectByNode, [nodeId]: cwd },
    paActiveSessionByNode: { ...cur.paActiveSessionByNode, [nodeId]: null },
    paError: null
  }));
  const node = get().paState?.fleet.nodes.find((n) => n.nodeId === nodeId);
  if (node && !node.online) return;
  await Promise.allSettled([
    paLoadRemoteSessions(ctx, nodeId, { cwd: cwd || undefined }),
    paLoadRemoteModels(ctx, nodeId, cwd || undefined)
  ]);
  if (get().paDiffOpen && get().paActiveNodeId === nodeId) {
    void paLoadRemoteDiff(ctx, nodeId, cwd || undefined);
  }
  if (get().paFilesOpen && get().paActiveNodeId === nodeId) {
    void paLoadRemoteFiles(ctx, nodeId, cwd || undefined);
  }
}

export async function paLoadRemoteFiles(
  ctx: PaRuntimeContext,
  nodeId: string,
  cwd?: string,
  dirPath?: string
): Promise<void> {
  await paLoadRemoteFilesOp(withBoundedPaFilesCtx(ctx), nodeId, cwd, dirPath);
}

export async function paOpenRemoteFile(
  ctx: PaRuntimeContext,
  nodeId: string,
  filePath: string,
  opts?: { cwd?: string; line?: number }
): Promise<void> {
  await paOpenRemoteFileOp(withBoundedPaFilesCtx(ctx), nodeId, filePath, opts);
}

export async function paLoadRemoteSessions(
  { set, get }: PaRuntimeContext,
  nodeId: string,
  opts?: Parameters<PaSlice["paLoadRemoteSessions"]>[1]
): Promise<void> {
  const api = getDesktopClient();
  if (typeof api.paRemoteListSessions !== "function") return;
  const scope = getScope(get);
  const curState = get();
  const effectiveCwd =
    opts?.cwd !== undefined ? opts.cwd : curState.paSelectedProjectByNode[nodeId] ?? "";
  const effectiveQuery =
    opts?.query !== undefined ? opts.query : curState.paSessionsByNode[nodeId]?.query ?? "";
  const epoch = (scope.sessionsEpochByNode.get(nodeId) ?? 0) + 1;
  scope.sessionsEpochByNode.set(nodeId, epoch);

  set((state) => {
    const prev = state.paSessionsByNode[nodeId] ?? emptySessionsCache();
    return {
      paSessionsByNode: {
        ...state.paSessionsByNode,
        [nodeId]: { ...prev, loading: true, error: null, query: effectiveQuery }
      }
    };
  });

  try {
    const res = await api.paRemoteListSessions({
      nodeId,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(effectiveQuery.trim() ? { query: effectiveQuery.trim() } : {}),
      limit: opts?.limit ?? 40,
      offset: opts?.offset ?? 0
    });
    if (scope.sessionsEpochByNode.get(nodeId) !== epoch) return;
    set((state) => ({
      paSessionsByNode: {
        ...state.paSessionsByNode,
        [nodeId]: {
          sessions: Array.isArray(res.sessions) ? res.sessions : [],
          total: typeof res.total === "number" ? res.total : res.sessions.length,
          loading: false,
          error: null,
          query: effectiveQuery
        }
      }
    }));
  } catch (err) {
    if (scope.sessionsEpochByNode.get(nodeId) !== epoch) return;
    const msg = sanitizeUserFacingError(err);
    set((state) => {
      const prev = state.paSessionsByNode[nodeId] ?? emptySessionsCache();
      return {
        paSessionsByNode: {
          ...state.paSessionsByNode,
          [nodeId]: { ...prev, loading: false, error: msg }
        }
      };
    });
  }
}

export async function paLoadRemoteModels(
  { set, get }: PaRuntimeContext,
  nodeId: string,
  cwd?: string
): Promise<void> {
  const api = getDesktopClient();
  if (typeof api.paRemoteGetModels !== "function") return;
  const scope = getScope(get);
  const effectiveCwd = cwd ?? get().paSelectedProjectByNode[nodeId] ?? "";
  const epoch = (scope.modelsEpochByNode.get(nodeId) ?? 0) + 1;
  scope.modelsEpochByNode.set(nodeId, epoch);
  set((state) => {
    const prev = state.paModelsByNode[nodeId] ?? emptyModelsCache();
    return {
      paModelsByNode: {
        ...state.paModelsByNode,
        [nodeId]: { ...prev, loading: true, error: null }
      }
    };
  });
  try {
    const res = await api.paRemoteGetModels({
      nodeId,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {})
    });
    if (scope.modelsEpochByNode.get(nodeId) !== epoch) return;
    set((state) => {
      const currentSelected = state.paSelectedModelByNode[nodeId];
      const nextDefault =
        !currentSelected && res.defaultProvider && res.defaultModel
          ? { provider: res.defaultProvider, modelId: res.defaultModel }
          : currentSelected ?? null;
      return {
        paModelsByNode: {
          ...state.paModelsByNode,
          [nodeId]: {
            models: Array.isArray(res.models) ? res.models : [],
            defaultProvider: res.defaultProvider,
            defaultModel: res.defaultModel,
            loading: false,
            error: null
          }
        },
        paSelectedModelByNode: {
          ...state.paSelectedModelByNode,
          [nodeId]: nextDefault
        }
      };
    });
  } catch (err) {
    if (scope.modelsEpochByNode.get(nodeId) !== epoch) return;
    const msg = sanitizeUserFacingError(err);
    set((state) => {
      const prev = state.paModelsByNode[nodeId] ?? emptyModelsCache();
      return {
        paModelsByNode: {
          ...state.paModelsByNode,
          [nodeId]: { ...prev, loading: false, error: msg }
        }
      };
    });
  }
}

export async function paSelectRemoteSession(
  ctx: PaRuntimeContext,
  nodeId: string,
  session: Parameters<PaSlice["paSelectRemoteSession"]>[1]
): Promise<void> {
  const { set, get } = ctx;
  const sessionId = session.sessionId;
  const sessionFile = session.sessionFile ?? "";
  const cwd = session.cwd || get().paSelectedProjectByNode[nodeId] || "";
  if (sessionId) {
    const scope = getScope(get);
    const key = makePaThreadKey(nodeId, sessionId);
    const idx = scope.threadsAccessOrder.indexOf(key);
    if (idx >= 0) scope.threadsAccessOrder.splice(idx, 1);
    scope.threadsAccessOrder.push(key);
  }
  set((state) => ({
    paActiveSessionByNode: {
      ...state.paActiveSessionByNode,
      [nodeId]: { sessionId, sessionFile, cwd }
    },
    ...(cwd
      ? {
          paSelectedProjectByNode: {
            ...state.paSelectedProjectByNode,
            [nodeId]: cwd
          }
        }
      : {})
  }));
  if (sessionFile) {
    await paLoadRemoteHistory(ctx, nodeId, { sessionId, sessionFile });
  }
}

export async function paLoadRemoteHistory(
  { set, get }: PaRuntimeContext,
  nodeId: string,
  params: Parameters<PaSlice["paLoadRemoteHistory"]>[1]
): Promise<void> {
  const api = getDesktopClient();
  if (typeof api.paRemoteReadHistory !== "function") return;
  const scope = getScope(get);
  const sessionId = params.sessionId || "";
  const key = makePaThreadKey(nodeId, sessionId || params.sessionFile);
  const older = Boolean(params.older);
  const existing = get().paThreadsByKey[key] ?? emptyThread(nodeId, sessionId, "", params.sessionFile);
  if (older && (!existing.hasMore || existing.loadingOlder || existing.loadedStart <= 0)) {
    return;
  }

  const epoch = (scope.historyEpochByKey.get(key) ?? 0) + 1;
  scope.historyEpochByKey.set(key, epoch);

  set((state) => {
    const cur = state.paThreadsByKey[key] ?? existing;
    return {
      paThreadsByKey: putPaThread(scope, state, key, { ...cur, loadingHistory: !older, loadingOlder: older, error: null })
    };
  });

  try {
    const res = await api.paRemoteReadHistory({
      nodeId,
      ...(sessionId ? { sessionId } : {}),
      sessionFile: params.sessionFile,
      limit: params.limit ?? DEFAULT_HISTORY_PAGE_LIMIT,
      ...(older ? { beforeIndex: existing.loadedStart } : {})
    });
    if (scope.historyEpochByKey.get(key) !== epoch) return;

    const incoming = (res.messages ?? []).map(normalizeRemoteMessage);
    const total = typeof res.total === "number" ? res.total : incoming.length;
    const resolvedSid = res.sessionId || sessionId;
    const resolvedKey = makePaThreadKey(nodeId, resolvedSid);

    set((state) => {
      const cur = state.paThreadsByKey[resolvedKey] ?? state.paThreadsByKey[key] ?? existing;
      const nodeSnap = state.paState?.fleet.nodes.find((n) => n.nodeId === nodeId);
      const sessionSnap = nodeSnap?.sessions.find((s) => s.sessionId === resolvedSid);
      const isRunning = Boolean(sessionSnap?.isRunning ?? cur.isRunning);

      let mergedMessages: PaRemoteChatMessage[];
      let loadedStart: number;
      if (older) {
        const existingIds = new Set(cur.messages.map((m) => m.id));
        const prepended = incoming.filter((m) => !existingIds.has(m.id));
        mergedMessages = [...prepended, ...cur.messages];
        loadedStart = Math.max(0, cur.loadedStart - incoming.length);
      } else {
        const incomingIds = new Set(incoming.map((m) => m.id));
        const streamingTail = isRunning
          ? cur.messages.filter((m) => m.streaming && !incomingIds.has(m.id))
          : [];
        mergedMessages = [...incoming, ...streamingTail];
        loadedStart = Math.max(0, total - incoming.length);
      }

      const nextThread: PaRemoteThreadState = {
        ...cur,
        nodeId,
        sessionId: resolvedSid,
        sessionFile: res.sessionFile || params.sessionFile,
        cwd: res.cwd || cur.cwd,
        messages: mergedMessages,
        total,
        loadedStart,
        hasMore: Boolean(res.hasMore) && loadedStart > 0,
        loadingHistory: false,
        loadingOlder: false,
        loadedOnce: true,
        isRunning,
        streaming: isRunning && mergedMessages.some((m) => m.streaming),
        permissionMode: res.permissionMode ?? cur.permissionMode,
        model: res.model ?? cur.model,
        thinkingLevel: res.thinkingLevel ?? cur.thinkingLevel,
        error: null
      };

      const isActiveThread =
        state.paActiveSessionByNode[nodeId]?.sessionId === resolvedSid;
      return {
        paThreadsByKey: putPaThread(scope, state, resolvedKey, nextThread),
        ...(isActiveThread && res.permissionMode
          ? {
              paPermissionModeByNode: {
                ...state.paPermissionModeByNode,
                [nodeId]: res.permissionMode
              }
            }
          : {}),
        ...(isActiveThread && res.model
          ? {
              paSelectedModelByNode: {
                ...state.paSelectedModelByNode,
                [nodeId]: { provider: res.model.provider, modelId: res.model.id }
              }
            }
          : {}),
        ...(isActiveThread && res.thinkingLevel
          ? {
              paThinkingLevelByNode: {
                ...state.paThinkingLevelByNode,
                [nodeId]: res.thinkingLevel
              }
            }
          : {})
      };
    });
  } catch (err) {
    if (scope.historyEpochByKey.get(key) !== epoch) return;
    const msg = sanitizeUserFacingError(err);
    set((state) => {
      const cur = state.paThreadsByKey[key] ?? existing;
      return {
        paThreadsByKey: putPaThread(scope, state, key, { ...cur, loadingHistory: false, loadingOlder: false, error: msg })
      };
    });
  }
}

export async function paDispatchRemotePrompt(
  ctx: PaRuntimeContext,
  {
    nodeId,
    prompt,
    cwd,
    sessionId,
    sessionFile,
    streamingBehavior
  }: Parameters<PaSlice["paDispatchRemotePrompt"]>[0]
): Promise<boolean> {
  const { set, get } = ctx;
  const cleanPrompt = prompt.trim();
  if (!cleanPrompt || !nodeId) return false;
  const api = getDesktopClient();
  if (typeof api.paRemoteDispatch !== "function") return false;

  const curState = get();
  const targetCwd = cwd ?? curState.paSelectedProjectByNode[nodeId] ?? "";
  const selectedModel = curState.paSelectedModelByNode[nodeId];
  const permissionMode = curState.paPermissionModeByNode[nodeId] ?? "default";
  const thinkingLevel = curState.paThinkingLevelByNode[nodeId];
  const userMsg: PaRemoteChatMessage = {
    id: makeLocalId("pa-u"),
    role: "user",
    text: cleanPrompt,
    timestamp: Date.now()
  };

  const draftKey = makePaThreadKey(nodeId, sessionId || "__new__");
  const scope = getScope(get);
  if (sessionId) {
    const key = makePaThreadKey(nodeId, sessionId);
    set((state) => {
      const prev =
        state.paThreadsByKey[key] ?? emptyThread(nodeId, sessionId, targetCwd, sessionFile ?? "");
      return {
        paThreadsByKey: putPaThread(scope, state, key, {
          ...prev,
          isRunning: true,
          streaming: true,
          error: null,
          messages: [...prev.messages, userMsg]
        }),
        paDraftByKey: { ...state.paDraftByKey, [draftKey]: "" }
      };
    });
  } else {
    scope.pendingNewDispatchByNode.set(nodeId, { userMsg, cwd: targetCwd });
    set((state) => ({
      paDraftByKey: { ...state.paDraftByKey, [draftKey]: "" }
    }));
  }

  try {
    const res = await api.paRemoteDispatch({
      nodeId,
      prompt: cleanPrompt,
      ...(targetCwd ? { cwd: targetCwd } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(sessionFile ? { sessionFile } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(streamingBehavior ? { streamingBehavior } : {})
    });

    if (res.queuedOffline) {
      scope.pendingNewDispatchByNode.delete(nodeId);
      if (sessionId) {
        const key = makePaThreadKey(nodeId, sessionId);
        set((state) => {
          const prev = state.paThreadsByKey[key];
          if (!prev) return {};
          return {
            paThreadsByKey: putPaThread(scope, state, key, { ...prev, isRunning: false, streaming: false })
          };
        });
      }
      return true;
    }

    if (!res.ok) {
      throw new Error(res.error || "Remote dispatch failed");
    }

    const resolvedSid = res.sessionId || sessionId || "";
    const resolvedFile = res.sessionFile || sessionFile || "";
    const resolvedCwd = res.cwd || targetCwd;
    if (resolvedSid) {
      scope.pendingNewDispatchByNode.delete(nodeId);
      const key = makePaThreadKey(nodeId, resolvedSid);
      set((state) => {
        const existing =
          state.paThreadsByKey[key] ?? emptyThread(nodeId, resolvedSid, resolvedCwd, resolvedFile);
        let nextMessages = existing.messages;
        if (!nextMessages.some((m) => m.id === userMsg.id)) {
          const insertIdx = nextMessages.findIndex(
            (m) => m.role === "assistant" && m.timestamp >= userMsg.timestamp - 2_000
          );
          nextMessages = [...nextMessages];
          if (insertIdx >= 0) nextMessages.splice(insertIdx, 0, userMsg);
          else nextMessages.push(userMsg);
        }
        const curActive = state.paActiveSessionByNode[nodeId];
        const shouldBindForeground =
          Boolean(sessionId) || !curActive || curActive.sessionId === resolvedSid;
        return {
          ...(shouldBindForeground
            ? {
                paActiveSessionByNode: {
                  ...state.paActiveSessionByNode,
                  [nodeId]: { sessionId: resolvedSid, sessionFile: resolvedFile, cwd: resolvedCwd }
                }
              }
            : {}),
          paThreadsByKey: putPaThread(scope, state, key, {
            ...existing,
            sessionFile: resolvedFile || existing.sessionFile,
            cwd: resolvedCwd || existing.cwd,
            isRunning: true,
            streaming: true,
            messages: nextMessages
          })
        };
      });
      void paLoadRemoteSessions(ctx, nodeId, { cwd: resolvedCwd || undefined });
    }
    return true;
  } catch (err) {
    scope.pendingNewDispatchByNode.delete(nodeId);
    const msg = sanitizeUserFacingError(err);
    if (sessionId) {
      const key = makePaThreadKey(nodeId, sessionId);
      set((state) => {
        const prev = state.paThreadsByKey[key];
        if (!prev) return { paError: msg };
        return {
          paError: msg,
          paThreadsByKey: putPaThread(scope, state, key, {
            ...prev,
            isRunning: false,
            streaming: false,
            messages: appendDeduplicatedRemoteSystemMessage(prev.messages, msg, "pa-disp-err")
          })
        };
      });
    } else {
      set({ paError: msg });
    }
    return false;
  }
}

export async function paAbortRemoteSession(
  { set, get }: PaRuntimeContext,
  nodeId: string,
  sessionId: string
): Promise<void> {
  const api = getDesktopClient();
  if (typeof api.paRemoteAbort !== "function" || !sessionId) return;
  const scope = getScope(get);
  try {
    await api.paRemoteAbort({ nodeId, sessionId });
    const key = makePaThreadKey(nodeId, sessionId);
    set((state) => {
      const prev = state.paThreadsByKey[key];
      if (!prev) return {};
      return {
        paThreadsByKey: putPaThread(scope, state, key, {
          ...prev,
          isRunning: false,
          streaming: false,
          messages: settleThreadStreaming(prev.messages, true)
        })
      };
    });
  } catch (err) {
    set({ paError: sanitizeUserFacingError(err) });
  }
}

export async function paSetRemoteControl(
  { set, get }: PaRuntimeContext,
  input: Parameters<PaSlice["paSetRemoteControl"]>[0]
): Promise<boolean> {
  const api = getDesktopClient();
  if (typeof api.paRemoteSetControl !== "function") return false;
  const scope = getScope(get);
  try {
    const res = await api.paRemoteSetControl(input);
    if (!res.ok) return false;
    const key = makePaThreadKey(input.nodeId, input.sessionId);
    set((state) => {
      const prevThread = state.paThreadsByKey[key];
      const nextMode = res.permissionMode ?? input.permissionMode;
      const nextModel =
        res.provider && res.modelId
          ? { provider: res.provider, modelId: res.modelId }
          : input.provider && input.modelId
            ? { provider: input.provider, modelId: input.modelId }
            : null;
      const nextThinking = res.thinkingLevel ?? input.thinkingLevel;
      return {
        ...(input.action === "set_mode" && nextMode
          ? { paPermissionModeByNode: { ...state.paPermissionModeByNode, [input.nodeId]: nextMode } }
          : {}),
        ...(input.action === "set_model" && nextModel
          ? { paSelectedModelByNode: { ...state.paSelectedModelByNode, [input.nodeId]: nextModel } }
          : {}),
        ...(input.action === "set_thinking" && nextThinking
          ? { paThinkingLevelByNode: { ...state.paThinkingLevelByNode, [input.nodeId]: nextThinking } }
          : {}),
        ...(prevThread
          ? {
              paThreadsByKey: putPaThread(scope, state, key, {
                ...prevThread,
                ...(input.action === "set_mode" && nextMode ? { permissionMode: nextMode } : {}),
                ...(input.action === "set_model" && nextModel
                  ? { model: { provider: nextModel.provider, id: nextModel.modelId } }
                  : {}),
                ...(input.action === "set_thinking" && nextThinking ? { thinkingLevel: nextThinking } : {})
              })
            }
          : {})
      };
    });
    return true;
  } catch (err) {
    set({ paError: sanitizeUserFacingError(err) });
    return false;
  }
}

export async function paResolveRemoteApproval(
  { set, get }: PaRuntimeContext,
  input: Parameters<PaSlice["paResolveRemoteApproval"]>[0]
): Promise<boolean> {
  const api = getDesktopClient();
  if (typeof api.paRemoteResolveApproval !== "function") return false;
  if (get().paResolvingApprovalIds[input.approvalId]) return false;

  set((state) => ({
    paResolvingApprovalIds: { ...state.paResolvingApprovalIds, [input.approvalId]: true }
  }));

  try {
    const res = await api.paRemoteResolveApproval(input);
    if (!res.ok) {
      throw new Error(res.error || "Failed to resolve remote approval");
    }
    set((state) => {
      const nextResolving = { ...state.paResolvingApprovalIds };
      delete nextResolving[input.approvalId];
      const nodeLive = state.paLiveApprovalsByNode[input.nodeId];
      const nextNodeLive = nodeLive ? { ...nodeLive } : undefined;
      if (nextNodeLive) delete nextNodeLive[input.approvalId];

      const key = makePaThreadKey(input.nodeId, input.sessionId);
      const thread = state.paThreadsByKey[key];
      const outcome: ToolApprovalRecord["status"] =
        input.decision === "deny" ? "denied" : "approved";
      const nextMsgs = thread
        ? updateRemoteToolApprovalOutcome(thread.messages, input.approvalId, outcome, input.decision)
        : undefined;

      return {
        paResolvingApprovalIds: nextResolving,
        paRecentlyResolvedApprovals: {
          ...pruneResolvedApprovalsMap(state.paRecentlyResolvedApprovals, Date.now()),
          [input.approvalId]: Date.now()
        },
        ...(nextNodeLive
          ? {
              paLiveApprovalsByNode: {
                ...state.paLiveApprovalsByNode,
                [input.nodeId]: nextNodeLive
              }
            }
          : {}),
        ...(thread && nextMsgs && nextMsgs !== thread.messages
          ? { paThreadsByKey: putPaThread(getScope(get), state, key, { ...thread, messages: nextMsgs }) }
          : {})
      };
    });
    return true;
  } catch (err) {
    set((state) => {
      const nextResolving = { ...state.paResolvingApprovalIds };
      delete nextResolving[input.approvalId];
      return {
        paResolvingApprovalIds: nextResolving,
        paError: sanitizeUserFacingError(err)
      };
    });
    return false;
  }
}

export async function paLoadRemoteDiff(
  ctx: PaRuntimeContext,
  nodeId: string,
  cwd?: string
): Promise<void> {
  const { set, get } = ctx;
  const api = getDesktopClient();
  if (typeof api.paRemoteGetDiff !== "function") return;
  const scope = getScope(get);
  const effectiveCwd = cwd ?? get().paSelectedProjectByNode[nodeId] ?? "";
  const key = makePaDiffKey(nodeId, effectiveCwd);
  const epoch = (scope.diffEpochByKey.get(key) ?? 0) + 1;
  scope.diffEpochByKey.set(key, epoch);

  set((state) => {
    const prev = state.paDiffByKey[key] ?? emptyDiffState();
    return { paDiffByKey: putPaDiff(scope, state, key, { ...prev, loading: true, error: null }) };
  });

  try {
    const overview = await api.paRemoteGetDiff({
      nodeId,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {})
    });
    if (scope.diffEpochByKey.get(key) !== epoch) return;
    const firstFile = overview.files?.[0]?.path ?? null;
    set((state) => ({
      paDiffByKey: putPaDiff(scope, state, key, {
        overview,
        loading: false,
        selectedFile: firstFile,
        patches: {},
        error: overview.ok ? null : overview.error ?? null
      })
    }));
    if (overview.ok && firstFile) {
      void paLoadRemoteDiffFile(ctx, nodeId, effectiveCwd, firstFile);
    }
  } catch (err) {
    if (scope.diffEpochByKey.get(key) !== epoch) return;
    const msg = sanitizeUserFacingError(err);
    set((state) => {
      const prev = state.paDiffByKey[key] ?? emptyDiffState();
      return { paDiffByKey: putPaDiff(scope, state, key, { ...prev, loading: false, error: msg }) };
    });
  }
}

export async function paLoadRemoteDiffFile(
  { set, get }: PaRuntimeContext,
  nodeId: string,
  cwd: string,
  filePath: string,
  staged?: boolean
): Promise<void> {
  const api = getDesktopClient();
  if (typeof api.paRemoteGetDiffFile !== "function" || !filePath) return;
  const scope = getScope(get);
  const key = makePaDiffKey(nodeId, cwd);
  const diffEpoch = scope.diffEpochByKey.get(key) ?? 0;
  const fileEpochKey = `${key}::${filePath}`;
  const fileEpoch = (scope.diffFileEpochByKey.get(fileEpochKey) ?? 0) + 1;
  scope.diffFileEpochByKey.set(fileEpochKey, fileEpoch);

  set((state) => {
    const prev = state.paDiffByKey[key] ?? emptyDiffState();
    return {
      paDiffByKey: putPaDiff(scope, state, key, {
        ...prev,
        selectedFile: filePath,
        patches: {
          ...prev.patches,
          [filePath]: { patch: prev.patches[filePath]?.patch ?? "", truncated: false, totalBytes: 0, loading: true }
        }
      })
    };
  });

  try {
    const res = await api.paRemoteGetDiffFile({
      nodeId,
      ...(cwd ? { cwd } : {}),
      filePath,
      ...(staged !== undefined ? { staged } : {})
    });
    if ((scope.diffEpochByKey.get(key) ?? 0) !== diffEpoch || scope.diffFileEpochByKey.get(fileEpochKey) !== fileEpoch) {
      return;
    }
    set((state) => {
      const prev = state.paDiffByKey[key] ?? emptyDiffState();
      return {
        paDiffByKey: putPaDiff(scope, state, key, {
          ...prev,
          patches: {
            ...prev.patches,
            [filePath]: {
              patch: res.patch ?? "",
              truncated: Boolean(res.truncated),
              totalBytes: Number(res.totalBytes ?? 0),
              loading: false,
              ...(res.ok ? {} : { error: res.error || "Failed to load diff file" })
            }
          }
        })
      };
    });
  } catch (err) {
    if ((scope.diffEpochByKey.get(key) ?? 0) !== diffEpoch || scope.diffFileEpochByKey.get(fileEpochKey) !== fileEpoch) {
      return;
    }
    const msg = sanitizeUserFacingError(err);
    set((state) => {
      const prev = state.paDiffByKey[key] ?? emptyDiffState();
      return {
        paDiffByKey: putPaDiff(scope, state, key, {
          ...prev,
          patches: {
            ...prev.patches,
            [filePath]: { patch: "", truncated: false, totalBytes: 0, loading: false, error: msg }
          }
        })
      };
    });
  }
}

export async function paOfflineAction(
  { set }: PaRuntimeContext,
  id: string,
  action: "flush" | "drop"
): Promise<void> {
  const api = getDesktopClient();
  if (typeof api.paRemoteOfflineAction !== "function") return;
  try {
    const res = await api.paRemoteOfflineAction({ id, action });
    set((state) => ({
      paState: state.paState
        ? { ...state.paState, fleet: res.fleet }
        : state.paState
    }));
  } catch (err) {
    set({ paError: sanitizeUserFacingError(err) });
  }
}

export function handleFleetStateEvent(
  ctx: PaRuntimeContext,
  event: Extract<PaEventPayload, { type: "fleet_state" }>
): void {
  const { set, get } = ctx;
  const scope = getScope(get);
  set((state) => {
    const nowMs = Date.now();
    let nextLive = state.paLiveApprovalsByNode;
    let nextThreads = state.paThreadsByKey;
    for (const node of event.fleet.nodes) {
      const snapAppIds = new Set((node.pendingApprovals ?? []).map((a) => a.id));
      const liveMap = nextLive[node.nodeId];
      if (liveMap) {
        let liveChanged = false;
        const prunedMap: Record<string, PaNodeApprovalSnapshot> = {};
        for (const [aid, item] of Object.entries(liveMap)) {
          const age = nowMs - (Date.parse(item.createdAt) || nowMs);
          if (!snapAppIds.has(aid) && age <= APPROVAL_RESOLUTION_TTL_MS) {
            prunedMap[aid] = item;
          } else {
            liveChanged = true;
          }
        }
        if (liveChanged) {
          nextLive = { ...nextLive, [node.nodeId]: prunedMap };
        }
      }
      for (const snap of node.sessions ?? []) {
        const key = makePaThreadKey(node.nodeId, snap.sessionId);
        const th = nextThreads[key];
        if (!th) continue;
        const running = Boolean(snap.isRunning);
        if (th.isRunning !== running) {
          if (nextThreads === state.paThreadsByKey) nextThreads = { ...state.paThreadsByKey };
          nextThreads[key] = {
            ...th,
            isRunning: running,
            streaming: running ? th.streaming : false,
            messages: running ? th.messages : settleThreadStreaming(th.messages, false)
          };
        }
      }
    }
    return {
      paState: state.paState
        ? {
            ...state.paState,
            fleet: event.fleet,
            localStatus: event.localStatus
          }
        : state.paState,
      ...(Array.isArray(event.fleet.pendingPairs) ? { paPendingPairs: event.fleet.pendingPairs } : {}),
      ...(Array.isArray(event.fleet.devices) ? { paAuthorizedDevices: event.fleet.devices } : {}),
      paLiveApprovalsByNode: nextLive,
      ...(nextThreads !== state.paThreadsByKey
        ? { paThreadsByKey: boundPaThreads(scope, state, nextThreads, []) }
        : {})
    };
  });

  const curState = get();
  const activeId = curState.paActiveNodeId;
  if (activeId !== "local") {
    const activeNode = event.fleet.nodes.find((n) => n.nodeId === activeId);
    if (activeNode?.online && !scope.syncedNodeOnConnect.has(activeId)) {
      scope.syncedNodeOnConnect.add(activeId);
      const proj = curState.paSelectedProjectByNode[activeId] || activeNode.projects?.[0]?.path;
      void paLoadRemoteSessions(ctx, activeId, { cwd: proj || undefined });
      void paLoadRemoteModels(ctx, activeId, proj || undefined);
    } else if (activeNode && !activeNode.online) {
      scope.syncedNodeOnConnect.delete(activeId);
    }
  }
}

export function handleNodeEvents(
  ctx: PaRuntimeContext,
  event: Extract<PaEventPayload, { type: "node_events" }>
): void {
  const { set, get } = ctx;
  const scope = getScope(get);
  let endedSessions: string[] = [];
  set((state) => {
    const reduced = reduceNodeEventsToState(state, event.nodeId, event.events);
    endedSessions = reduced.endedSessions;
    if (!reduced.patch.paThreadsByKey) return reduced.patch;
    const touched: string[] = [];
    for (const [k, v] of Object.entries(reduced.patch.paThreadsByKey)) {
      if (state.paThreadsByKey[k] !== v) touched.push(k);
    }
    const mergedState: DesktopStoreState = { ...state, ...reduced.patch };
    return {
      ...reduced.patch,
      paThreadsByKey: boundPaThreads(scope, mergedState, reduced.patch.paThreadsByKey, touched)
    };
  });
  if (endedSessions.length > 0 && event.nodeId === get().paActiveNodeId) {
    void paLoadRemoteSessions(ctx, event.nodeId);
  }
}

export function handleDispatchAckEvent(
  { set }: PaRuntimeContext,
  ack: PaDispatchAckEvent
): void {
  if (!ack || !ack.nodeId) return;
  const key = makePaThreadKey(ack.nodeId, "__dispatch__");
  set((state) => ({
    paDispatchStageByKey: {
      ...state.paDispatchStageByKey,
      [key]: { stage: ack.stage, cmdId: ack.cmdId, updatedAt: Date.now() }
    }
  }));
}

export function handleTurnBoundEvent(
  ctx: PaRuntimeContext,
  bound: PaTurnBoundEvent
): void {
  const { set, get } = ctx;
  if (!bound?.nodeId || !bound?.sessionId) return;
  const scope = getScope(get);
  const pending = scope.pendingNewDispatchByNode.get(bound.nodeId);
  const key = makePaThreadKey(bound.nodeId, bound.sessionId);
  set((state) => {
    const existing =
      state.paThreadsByKey[key] ??
      emptyThread(bound.nodeId, bound.sessionId, bound.cwd ?? pending?.cwd ?? "", bound.sessionFile ?? "");
    let nextMessages = existing.messages;
    if (pending && !nextMessages.some((m) => m.id === pending.userMsg.id)) {
      const insertIdx = nextMessages.findIndex(
        (m) => m.role === "assistant" && m.timestamp >= pending.userMsg.timestamp - 2_000
      );
      nextMessages = [...nextMessages];
      if (insertIdx >= 0) nextMessages.splice(insertIdx, 0, pending.userMsg);
      else nextMessages.push(pending.userMsg);
    }
    const curActive = state.paActiveSessionByNode[bound.nodeId];
    const shouldBindForeground = curActive === null || curActive === undefined;
    return {
      ...(shouldBindForeground
        ? {
            paActiveSessionByNode: {
              ...state.paActiveSessionByNode,
              [bound.nodeId]: {
                sessionId: bound.sessionId,
                sessionFile: bound.sessionFile ?? "",
                cwd: bound.cwd ?? pending?.cwd ?? ""
              }
            }
          }
        : {}),
      paThreadsByKey: putPaThread(scope, state, key, {
        ...existing,
        sessionFile: bound.sessionFile || existing.sessionFile,
        cwd: bound.cwd || existing.cwd,
        isRunning: true,
        streaming: true,
        messages: nextMessages
      })
    };
  });
  scope.pendingNewDispatchByNode.delete(bound.nodeId);
}

export async function paCreatePairTicket(
  { set }: PaRuntimeContext,
  opts?: { relayUrl?: string; ttlMs?: number }
) {
  const api = getDesktopClient();
  if (typeof api.paPairCreate !== "function") return null;
  set({ paError: null });
  try {
    const ticket = await api.paPairCreate(opts);
    set({ paActivePairTicket: ticket, paError: null });
    return ticket;
  } catch (err) {
    set({ paError: sanitizeUserFacingError(err) });
    return null;
  }
}

export async function paClaimPairCode(
  { set }: PaRuntimeContext,
  input: { pairCode: string; relayUrl?: string; deviceName?: string }
) {
  const api = getDesktopClient();
  if (typeof api.paPairClaim !== "function") {
    return { ok: false, error: "Pairing API unavailable" };
  }
  set({ paSaving: true, paError: null });
  try {
    const res = await api.paPairClaim(input);
    set({
      paSaving: false,
      paPendingClaim: res.ok && res.pairId
        ? { pairId: res.pairId, verifyCode: res.verifyCode, expiresAt: res.expiresAt, deviceId: res.deviceId }
        : null,
      paError: res.ok ? null : res.error || "Failed to claim pairing code"
    });
    return res;
  } catch (err) {
    const msg = sanitizeUserFacingError(err);
    set({ paSaving: false, paError: msg });
    return { ok: false, error: msg };
  }
}

export async function paApprovePair({ set }: PaRuntimeContext, pairId: string): Promise<boolean> {
  const api = getDesktopClient();
  if (typeof api.paPairApprove !== "function") return false;
  try {
    const res = await api.paPairApprove({ pairId });
    set((state) => ({
      paPendingPairs: state.paPendingPairs.filter((p) => p.pairId !== pairId)
    }));
    void paRefreshDevices({ set, get: () => ({}) as DesktopStoreState });
    return Boolean(res.ok);
  } catch (err) {
    set({ paError: sanitizeUserFacingError(err) });
    return false;
  }
}

export async function paRejectPair({ set }: PaRuntimeContext, pairId: string): Promise<boolean> {
  const api = getDesktopClient();
  if (typeof api.paPairReject !== "function") return false;
  try {
    const res = await api.paPairReject({ pairId });
    set((state) => ({
      paPendingPairs: state.paPendingPairs.filter((p) => p.pairId !== pairId)
    }));
    return Boolean(res.ok);
  } catch (err) {
    set({ paError: sanitizeUserFacingError(err) });
    return false;
  }
}

export async function paRefreshDevices({ set }: PaRuntimeContext): Promise<void> {
  const api = getDesktopClient();
  if (typeof api.paListDevices !== "function") return;
  try {
    const res = await api.paListDevices();
    set({
      paAuthorizedDevices: Array.isArray(res.devices) ? res.devices : [],
      paPendingPairs: Array.isArray(res.pendingPairs) ? res.pendingPairs : []
    });
  } catch (err) {
    set({ paError: sanitizeUserFacingError(err) });
  }
}

export async function paRevokeDevice({ set }: PaRuntimeContext, deviceId: string): Promise<boolean> {
  const api = getDesktopClient();
  if (typeof api.paRevokeDevice !== "function") return false;
  try {
    const res = await api.paRevokeDevice({ deviceId });
    if (res.ok) {
      set((state) => ({
        paAuthorizedDevices: state.paAuthorizedDevices.filter((d) => d.deviceId !== deviceId)
      }));
    }
    return Boolean(res.ok);
  } catch (err) {
    set({ paError: sanitizeUserFacingError(err) });
    return false;
  }
}
