import type { StoreApi } from "zustand";
import type { DesktopStoreState } from "./slices/types";
import type { QueueOwner, StoredQueue } from "../../shared/pending-queues";
import type { DesktopRpcApi } from "../../shared/rpc/registry";
import { isWorkspaceKnownUnavailable, queueMatchesProject } from "../lib/prompt-queue";
import { parseQueueSnapshots, queueSnapshot, restoreQueueWithCwdMatch } from "../lib/queue-recovery";

type Store = Pick<StoreApi<DesktopStoreState>, "getState" | "subscribe" | "setState">;
type Client = Pick<DesktopRpcApi, "sessionPendingQueuesGet" | "sessionPendingQueuesSave">;
export type RecoveryStatus = "saving" | "saved" | "skipped" | "saveFailed";

type RecoveryController = {
  writes: Map<string, Promise<boolean>>;
  isReady: () => boolean;
  getLoadPromise: () => Promise<void> | null;
  hasPersistedRevision: (id: string) => boolean;
};

const controllers = new WeakMap<Store["getState"], RecoveryController>();

// Called synchronously after removing the message, before sending it to the agent.
export function queueWriteBarrier(get: Store["getState"], id: string) {
  const state = get();
  if (!state.queueRecoveryEnabled || state.queueRecoveryFailed) return null;
  const controller = controllers.get(get);
  if (!controller) return null;
  const activeWrite = controller.writes.get(id);
  if (activeWrite) return activeWrite;
  if (!controller.isReady()) {
    const loading = controller.getLoadPromise();
    if (!loading) return null;
    return loading.then(() => {
      const after = get();
      if (!after.queueRecoveryEnabled || after.queueRecoveryFailed) return true;
      return controller.writes.get(id) ?? true;
    });
  }
  return controller.hasPersistedRevision(id) ? Promise.resolve(false) : null;
}

export function installWindowQueueRecovery(store: Store, client: () => Client) {
  const pending = new Map<string, StoredQueue>();
  const revisions = new Map<string, string>();
  const writes = new Map<string, Promise<boolean>>();
  let generation = 0;
  let enabled: boolean | undefined;
  let ready = false;
  let restoring = false;
  let loadPromise: Promise<void> | null = null;

  function status(id: string, value?: RecoveryStatus) {
    const before = store.getState().queueRecoveryStatus;
    if (before?.[id] === value) return;
    const next = { ...before };
    if (value) next[id] = value;
    else delete next[id];
    store.setState({ queueRecoveryStatus: next });
  }

  function save(id: string, owner?: QueueOwner) {
    const epoch = generation;
    const items = store.getState().queuedPromptsBySession[id];
    if (items?.length && !owner) return;
    if (items?.length && owner && !queueMatchesProject(items, owner.cwd)) {
      // 目录发生变更且用户尚未重绑前保留原磁盘队列快照，防止误覆盖或清空待恢复队列
      return;
    }
    const snapshot = owner && items?.length ? queueSnapshot(owner, items) : null;
    const write = (writes.get(id) ?? Promise.resolve(true)).then(async () => {
      if (epoch !== generation) return !store.getState().queueRecoveryEnabled;
      if (!ready) return Boolean(store.getState().queueRecoveryFailed);
      const pendingRow = pending.get(id);
      if (pendingRow) {
        if (pendingRow.expiresAt <= Date.now()) {
          pending.delete(id);
        } else if (
          owner &&
          (!pendingRow.revision || owner.path === pendingRow.snapshot.path) &&
          owner.cwd === pendingRow.snapshot.cwd
        ) {
          pending.delete(id);
          if (pendingRow.revision && !revisions.has(id)) revisions.set(id, pendingRow.revision);
        } else {
          // 磁盘待恢复项属于其他路径/工作区且尚未匹配：不覆写异路径磁盘条目，跳过落盘避免锁死当前会话发送屏障
          return true;
        }
      }
      const expectedRevision = revisions.get(id) ?? null;
      const result = await client().sessionPendingQueuesSave({ id, expectedRevision, snapshot });
      if (epoch !== generation) return !store.getState().queueRecoveryEnabled;
      if (result.revision) revisions.set(id, result.revision);
      else revisions.delete(id);
      return true;
    }).catch(() => false);
    writes.set(id, write);
    if (items?.length) status(id, "saving");
    void write.then(ok => {
      if (writes.get(id) !== write) return;
      writes.delete(id);
      status(id, !ok ? "saveFailed" : !items?.length ? undefined : revisions.has(id) ? "saved" : "skipped");
    });
  }

  function restoreAvailable() {
    const state = store.getState();
    const queues = { ...state.queuedPromptsBySession };
    const holds = { ...state.queueHolds };
    const statuses = { ...state.queueRecoveryStatus };
    const imported: QueueOwner[] = [];
    let changed = false;
    for (const session of state.sessions) {
      const unavailableCwd = isWorkspaceKnownUnavailable(state.registeredProjects, session.cwd);
      const row = pending.get(session.id);
      if (!row) {
        if (queues[session.id]?.length) {
          if (unavailableCwd && holds[session.id] !== "unavailable") {
            holds[session.id] = "unavailable";
            changed = true;
          } else if (!unavailableCwd && holds[session.id] === "unavailable") {
            holds[session.id] = queueMatchesProject(queues[session.id], session.cwd) ? "restored" : "moved";
            changed = true;
          }
        }
        continue;
      }
      if (row.expiresAt <= Date.now()) {
        pending.delete(session.id);
        continue;
      }
      // 若当前会话已有活跃内存队列且归属一致，立即清理 pending 并接管磁盘 revision，防止后续 save() 被 pending.has(id) 永久死锁。
      if (queues[session.id]?.length) {
        if ((!row.revision || session.path === row.snapshot.path) && session.cwd === row.snapshot.cwd) {
          pending.delete(session.id);
          if (row.revision && !revisions.has(session.id)) revisions.set(session.id, row.revision);
        }
        continue;
      }
      // A disk entry cannot follow a session into a different JSONL file.
      // Only the legacy single-window snapshot may have a provisional timestamp.
      if (row.revision && session.path !== row.snapshot.path) continue;
      const restored = restoreQueueWithCwdMatch(session, row.snapshot);
      if (!restored) {
        continue;
      }
      pending.delete(session.id);
      if (row.revision) revisions.set(session.id, row.revision);
      else if (!restored.moved) imported.push(session);
      queues[session.id] = restored.items.map(item => ({
        ...item,
        ownerCwd: restored.moved ? row.snapshot.cwd : session.cwd
      }));
      holds[session.id] = unavailableCwd
        ? "unavailable"
        : restored.moved
          ? "moved"
          : "restored";
      statuses[session.id] = row.revision ? "saved" : restored.moved ? "skipped" : "saving";
      changed = true;
    }
    if (changed) {
      restoring = true;
      try {
        store.setState({ queuedPromptsBySession: queues, queueHolds: holds, queueRecoveryStatus: statuses });
      } finally {
        restoring = false;
      }
      for (const owner of imported) save(owner.id, owner);
    }
  }

  async function load(epoch: number, legacy: string | null) {
    try {
      const rows = await client().sessionPendingQueuesGet();
      if (epoch !== generation) return;
      for (const row of rows) pending.set(row.snapshot.id, row);
      for (const snapshot of parseQueueSnapshots(legacy)) {
        if (!pending.has(snapshot.id)) {
          pending.set(snapshot.id, { snapshot, revision: "", expiresAt: Date.now() + 86_400_000 });
        }
      }
      ready = true;
      const state = store.getState();
      restoreAvailable();
      for (const session of state.sessions) {
        if (state.queuedPromptsBySession[session.id]?.length) save(session.id, session);
      }
    } catch {
      if (epoch === generation) store.setState({ queueRecoveryFailed: true });
    }
  }

  function sync(state: DesktopStoreState, prev: DesktopStoreState) {
    if (restoring || state.bootstrapping || state.bootstrapError || !state.bootstrap || state.queueRecoveryEnabled == null) return;
    if (enabled !== state.queueRecoveryEnabled) {
      enabled = state.queueRecoveryEnabled;
      generation++;
      ready = false;
      pending.clear();
      revisions.clear();
      writes.clear();
      let legacy: string | null = null;
      try {
        if (enabled) legacy = window.sessionStorage.getItem("equaxis.text-queue.v1");
        window.sessionStorage.removeItem("equaxis.text-queue.v1");
      } catch {
        // catch-ok: Legacy sessionStorage may be blocked. The main process is authoritative.
      }
      store.setState({ queueRecoveryFailed: false, queueRecoveryStatus: {} });
      loadPromise = null;
      if (enabled) {
        const currentLoad = load(generation, legacy).finally(() => {
          if (loadPromise === currentLoad) loadPromise = null;
        });
        loadPromise = currentLoad;
      }
      return;
    }
    if (!enabled || !ready) return;
    const sessionsChanged = state.sessions !== prev.sessions;
    const projectsChanged = state.registeredProjects !== prev.registeredProjects;
    if (state.queuedPromptsBySession === prev.queuedPromptsBySession && !sessionsChanged && !projectsChanged) return;
    const ids = new Set([...Object.keys(prev.queuedPromptsBySession), ...Object.keys(state.queuedPromptsBySession)]);
    for (const id of ids) {
      const owner = state.sessions.find(s => s.id === id);
      const old = prev.sessions.find(s => s.id === id);
      if (state.queuedPromptsBySession[id] !== prev.queuedPromptsBySession[id] ||
          (owner && (owner.cwd !== old?.cwd || owner.path !== old?.path))) save(id, owner);
    }
    if ((sessionsChanged || projectsChanged) && (pending.size || Object.keys(state.queuedPromptsBySession).length)) {
      restoreAvailable();
    }
  }

  controllers.set(store.getState, {
    writes,
    isReady: () => ready,
    getLoadPromise: () => loadPromise,
    hasPersistedRevision: id => revisions.has(id)
  });
  const unsubscribe = store.subscribe(sync);
  sync(store.getState(), store.getState());
  return () => {
    generation++;
    loadPromise = null;
    controllers.delete(store.getState);
    unsubscribe();
  };
}
