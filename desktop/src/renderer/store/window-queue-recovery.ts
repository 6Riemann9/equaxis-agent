import type { StoreApi } from "zustand";
import type { DesktopStoreState } from "./slices/types";
import type { QueueOwner, StoredQueue } from "../../shared/pending-queues";
import type { DesktopRpcApi } from "../../shared/rpc/registry";
import { parseQueueSnapshots, queueSnapshot, restoreQueue } from "../lib/queue-recovery";

type Store = Pick<StoreApi<DesktopStoreState>, "getState" | "subscribe" | "setState">;
type Client = Pick<DesktopRpcApi, "sessionPendingQueuesGet" | "sessionPendingQueuesSave">;
export type RecoveryStatus = "saving" | "saved" | "skipped" | "saveFailed";
const flushers = new WeakMap<Store["getState"], Map<string, Promise<boolean>>>();

// Called synchronously after removing the message, before sending it to the agent.
export function queueWriteBarrier(get: Store["getState"], id: string) {
  return get().queueRecoveryEnabled ? flushers.get(get)?.get(id) ?? Promise.resolve(false) : null;
}

export function installWindowQueueRecovery(store: Store, client: () => Client) {
  const pending = new Map<string, StoredQueue>();
  const revisions = new Map<string, string>();
  const writes = new Map<string, Promise<boolean>>();
  let generation = 0;
  let enabled: boolean | undefined;
  let ready = false;
  let restoring = false;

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
    const snapshot = owner && items?.length ? queueSnapshot(owner, items) : null;
    const write = (writes.get(id) ?? Promise.resolve(true)).then(async () => {
      if (epoch !== generation || !ready || pending.has(id)) return false;
      const expectedRevision = revisions.get(id) ?? null;
      const result = await client().sessionPendingQueuesSave({ id, expectedRevision, snapshot });
      if (epoch !== generation) return false;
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
      const row = pending.get(session.id);
      if (!row) continue;
      if (row.expiresAt <= Date.now()) {
        pending.delete(session.id);
        continue;
      }
      // A disk entry cannot follow a session into a different JSONL file.
      // Only the legacy single-window snapshot may have a provisional timestamp.
      if (row.revision && session.path !== row.snapshot.path) continue;
      const items = restoreQueue(session, row.snapshot);
      if (!items || queues[session.id]?.length) continue;
      pending.delete(session.id);
      if (row.revision) revisions.set(session.id, row.revision);
      else imported.push(session);
      queues[session.id] = items.map(item => ({ ...item, ownerCwd: session.cwd }));
      holds[session.id] = "restored";
      statuses[session.id] = row.revision ? "saved" : "saving";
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
      if (enabled) void load(generation, legacy);
      return;
    }
    if (!enabled || !ready) return;
    const sessionsChanged = state.sessions !== prev.sessions;
    if (state.queuedPromptsBySession === prev.queuedPromptsBySession && !sessionsChanged) return;
    const ids = new Set([...Object.keys(prev.queuedPromptsBySession), ...Object.keys(state.queuedPromptsBySession)]);
    for (const id of ids) {
      const owner = state.sessions.find(s => s.id === id);
      const old = prev.sessions.find(s => s.id === id);
      if (state.queuedPromptsBySession[id] !== prev.queuedPromptsBySession[id] ||
          (owner && (owner.cwd !== old?.cwd || owner.path !== old?.path))) save(id, owner);
    }
    if (sessionsChanged && pending.size) restoreAvailable();
  }

  flushers.set(store.getState, writes);
  const unsubscribe = store.subscribe(sync);
  sync(store.getState(), store.getState());
  return () => {
    generation++;
    flushers.delete(store.getState);
    unsubscribe();
  };
}
