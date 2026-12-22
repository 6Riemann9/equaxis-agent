import type {
  EquaxisDesktopApi,
  EquaxisTaskItem,
  EquaxisTaskStatus,
  SessionTaskGraph,
  TaskGraphSnapshotResult
} from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import type { DesktopSliceCreator, TodosSlice, UpdateSessionTaskInput } from "./types";

/**
 * 局部扩展桌面 API 类型：在 Coordinator 将 `tasksGet`/`tasksUpdate`/`tasksClear`
 * 正式注册进 `desktop/src/shared/rpc/registry.ts` 前，保持本独立分支 `npm run typecheck` 通过。
 */
type TasksCapableApi = EquaxisDesktopApi & {
  tasksGet?: (params: {
    sessionId: string;
    cwd?: string;
    status?: EquaxisTaskStatus;
    owner?: string;
    readyOnly?: boolean;
  }) => Promise<TaskGraphSnapshotResult>;
  tasksUpdate?: (params: UpdateSessionTaskInput) => Promise<TaskGraphSnapshotResult>;
  tasksClear?: (params: { sessionId: string; cwd?: string }) => Promise<TaskGraphSnapshotResult>;
};

function normalizeClientGraph(sessionId: string, graph: SessionTaskGraph): SessionTaskGraph {
  const items: EquaxisTaskItem[] = Array.isArray(graph.items)
    ? graph.items.map((item) => ({
        ...item,
        blockedBy: Array.isArray(item.blockedBy) ? [...item.blockedBy] : []
      }))
    : [];
  return {
    schemaVersion: 1,
    sessionId: graph.sessionId || sessionId,
    ...(graph.objective ? { objective: graph.objective } : {}),
    ...(graph.focus ? { focus: graph.focus } : {}),
    items,
    revision: typeof graph.revision === "number" && Number.isFinite(graph.revision) ? graph.revision : 0,
    updatedAt: graph.updatedAt || new Date().toISOString()
  };
}

function applyLocalTaskPatch(
  prev: SessionTaskGraph | undefined,
  input: UpdateSessionTaskInput
): SessionTaskGraph | null {
  const nowIso = new Date().toISOString();
  const objective = input.objective !== undefined ? input.objective || undefined : prev?.objective;
  const focus = input.focus !== undefined ? input.focus || undefined : prev?.focus;

  let items: EquaxisTaskItem[];
  if (Array.isArray(input.items)) {
    items = input.items.map((raw) => ({
      id: raw.id,
      title: raw.title,
      status: raw.status ?? "pending",
      ...(raw.owner ? { owner: raw.owner } : {}),
      blockedBy: Array.isArray(raw.blockedBy) ? [...raw.blockedBy] : [],
      ...(raw.evidence ? { evidence: raw.evidence } : {}),
      updatedAt: raw.updatedAt ?? nowIso
    }));
  } else if (prev) {
    items =
      input.taskId && input.patch
        ? prev.items.map((item) =>
            item.id !== input.taskId
              ? item
              : {
                  ...item,
                  ...input.patch,
                  ...(input.patch?.blockedBy !== undefined
                    ? { blockedBy: [...input.patch.blockedBy] }
                    : {}),
                  updatedAt: nowIso
                }
          )
        : prev.items;
  } else {
    return null;
  }

  return {
    schemaVersion: 1,
    sessionId: input.sessionId,
    ...(objective ? { objective } : {}),
    ...(focus ? { focus } : {}),
    items,
    revision: (prev?.revision ?? 0) + 1,
    updatedAt: nowIso
  };
}

const taskLoadEpochCleaners = new WeakMap<object, (sessionId: string) => void>();
export function clearSessionTaskLoadEpochForStore(applyTodoGraphFn: object | undefined, sessionId: string): void {
  if (applyTodoGraphFn && sessionId) taskLoadEpochCleaners.get(applyTodoGraphFn)?.(sessionId);
}

/** 创建会话任务图（Todos / Task Graph）状态切片 */
export const createTodosSlice: DesktopSliceCreator<TodosSlice> = (set, get) => {
  const taskLoadEpochBySession = new Map<string, number>();
  const applyTodoGraph: TodosSlice["applyTodoGraph"] = (sessionId, graph) => {
    const cleanId = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!cleanId) return;
    taskLoadEpochBySession.set(cleanId, (taskLoadEpochBySession.get(cleanId) ?? 0) + 1);
    set((state) => {
      if (!graph) {
        if (!(cleanId in state.taskGraphsBySession)) return state;
        const next = { ...state.taskGraphsBySession };
        delete next[cleanId];
        return { taskGraphsBySession: next };
      }
      return {
        taskGraphsBySession: { ...state.taskGraphsBySession, [cleanId]: normalizeClientGraph(cleanId, graph) }
      };
    });
  };
  taskLoadEpochCleaners.set(applyTodoGraph, (sid) => { taskLoadEpochBySession.delete(sid.trim()); });

  return {
  taskGraphsBySession: {},
  applyTodoGraph,

  loadSessionTasks: async (sessionId, cwdOverride, opts) => {
    const cleanId = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!cleanId) return null;
    const api = getDesktopClient() as TasksCapableApi;
    if (typeof api.tasksGet !== "function") return get().taskGraphsBySession[cleanId] ?? null;
    const reqEpoch = (taskLoadEpochBySession.get(cleanId) ?? 0) + 1;
    taskLoadEpochBySession.set(cleanId, reqEpoch);
    try {
      const res = await api.tasksGet({
        sessionId: cleanId, cwd: cwdOverride ?? get().cwd,
        ...(opts?.status ? { status: opts.status } : {}),
        ...(opts?.owner ? { owner: opts.owner } : {}),
        ...(opts?.readyOnly !== undefined ? { readyOnly: opts.readyOnly } : {})
      });
      if (res?.ok) {
        if (!get().sessions.some((s) => s.id === cleanId)) return null;
        const cur = get().taskGraphsBySession[cleanId];
        if (taskLoadEpochBySession.get(cleanId) !== reqEpoch) return cur ?? null;
        if (cur && res.graph && Number(res.graph.revision ?? 0) < Number(cur.revision ?? 0)) return cur;
        get().applyTodoGraph(cleanId, res.graph ?? null);
        return res.graph ?? null;
      }
    } catch (err) {
      console.warn("[todos-slice] loadSessionTasks failed:", err);
    }
    return get().taskGraphsBySession[cleanId] ?? null;
  },

  updateSessionTask: async (input) => {
    const cleanId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    if (!cleanId) return null;
    const api = getDesktopClient() as TasksCapableApi;
    if (typeof api.tasksUpdate === "function") {
      try {
        const res = await api.tasksUpdate({ ...input, sessionId: cleanId, cwd: input.cwd ?? get().cwd });
        if (res?.ok) {
          get().applyTodoGraph(cleanId, res.graph ?? null);
          return res.graph ?? null;
        }
      } catch (err) {
        console.warn("[todos-slice] updateSessionTask failed:", err);
      }
      return get().taskGraphsBySession[cleanId] ?? null;
    }
    const nextLocal = applyLocalTaskPatch(get().taskGraphsBySession[cleanId], { ...input, sessionId: cleanId });
    if (nextLocal) get().applyTodoGraph(cleanId, nextLocal);
    return nextLocal;
  },

  clearSessionTasks: async (sessionId, cwdOverride) => {
    const cleanId = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!cleanId) return false;
    const api = getDesktopClient() as TasksCapableApi;
    if (typeof api.tasksClear === "function") {
      try {
        const res = await api.tasksClear({ sessionId: cleanId, cwd: cwdOverride ?? get().cwd });
        if (!res?.ok) return false;
      } catch (err) {
        console.warn("[todos-slice] clearSessionTasks failed:", err);
        return false;
      }
    }
    get().applyTodoGraph(cleanId, null);
    return true;
  }
  };
};
