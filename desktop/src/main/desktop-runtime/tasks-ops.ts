import type * as P from "../../shared/protocol.js";
import type { TasksUpdateInput } from "../../shared/rpc/domains/tasks.js";
import { importRepoModule } from "../paths.js";
import type { WorkspaceAuthManager } from "./workspace-auth.js";

interface TaskStoreInstance {
  getGraph: () => P.SessionTaskGraph;
  listTasks: (opts?: {
    status?: P.EquaxisTaskStatus;
    owner?: string;
    readyOnly?: boolean;
  }) => {
    graph: P.SessionTaskGraph;
    items: P.EquaxisTaskItem[];
  };
  writeTodos: (input: Record<string, unknown>) => {
    graph: P.SessionTaskGraph;
    unlockedIds?: string[];
    warnings?: string[];
  };
  updateTask: (input: Record<string, unknown>) => {
    graph: P.SessionTaskGraph;
    unlockedIds?: string[];
    warnings?: string[];
  };
  clear: () => {
    graph: P.SessionTaskGraph;
  };
}

interface TaskStoreModule {
  createTaskStore: (opts: { projectRoot: string; sessionId: string }) => TaskStoreInstance;
  projectTaskGraph: (graph: P.SessionTaskGraph) => P.SessionTaskGraph;
}

export interface TasksOpsContext {
  repoRoot: string;
  defaultCwd: string;
  workspaceAuth: WorkspaceAuthManager;
}

function resolveSessionProjectRoot(ctx: TasksOpsContext, rawCwd?: string): string {
  const candidate = typeof rawCwd === "string" && rawCwd.trim() ? rawCwd.trim() : ctx.defaultCwd;
  return ctx.workspaceAuth.assertAuthorizedWorkspace(candidate, "cwd");
}

function assertSessionId(rawSessionId: unknown): string {
  const clean = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
  if (!clean) {
    throw new Error("sessionId is required");
  }
  return clean;
}

/**
 * 读取指定会话的持久化 Task Graph（支持状态/Owner/readyOnly 过滤）。
 */
export async function tasksGetOperation(
  ctx: TasksOpsContext,
  params: {
    sessionId: string;
    cwd?: string;
    status?: P.EquaxisTaskStatus;
    owner?: string;
    readyOnly?: boolean;
  }
): Promise<P.TaskGraphSnapshotResult> {
  const sessionId = assertSessionId(params?.sessionId);
  const projectRoot = resolveSessionProjectRoot(ctx, params?.cwd);
  const mod = await importRepoModule<TaskStoreModule>("src/task-store.mjs", ctx.repoRoot);
  const store = mod.createTaskStore({ projectRoot, sessionId });
  const listed = store.listTasks({
    ...(params?.status ? { status: params.status } : {}),
    ...(params?.owner ? { owner: params.owner } : {}),
    ...(params?.readyOnly !== undefined ? { readyOnly: params.readyOnly } : {})
  });
  return {
    ok: true,
    graph: mod.projectTaskGraph(
      params?.status || params?.owner || params?.readyOnly
        ? { ...listed.graph, items: listed.items }
        : listed.graph
    )
  };
}

/**
 * 增量补丁或整体写入指定会话的 Task Graph。
 */
export async function tasksUpdateOperation(
  ctx: TasksOpsContext,
  params: TasksUpdateInput
): Promise<P.TaskGraphSnapshotResult> {
  const sessionId = assertSessionId(params?.sessionId);
  const projectRoot = resolveSessionProjectRoot(ctx, params?.cwd);
  const mod = await importRepoModule<TaskStoreModule>("src/task-store.mjs", ctx.repoRoot);
  const store = mod.createTaskStore({ projectRoot, sessionId });

  if (Array.isArray(params?.items)) {
    const res = store.writeTodos({
      ...(params.objective !== undefined ? { objective: params.objective } : {}),
      ...(params.focus !== undefined ? { focus: params.focus } : {}),
      items: params.items
    });
    return {
      ok: true,
      graph: mod.projectTaskGraph(res.graph),
      ...(res.unlockedIds ? { unlockedIds: res.unlockedIds } : {}),
      ...(res.warnings ? { warnings: res.warnings } : {})
    };
  }

  if (typeof params?.taskId === "string" && params.taskId.trim()) {
    const res = store.updateTask({
      id: params.taskId.trim(),
      ...(params.patch ?? {}),
      ...(params.focus !== undefined ? { focus: params.focus } : {}),
      ...(params.objective !== undefined ? { objective: params.objective } : {})
    });
    return {
      ok: true,
      graph: mod.projectTaskGraph(res.graph),
      ...(res.unlockedIds ? { unlockedIds: res.unlockedIds } : {}),
      ...(res.warnings ? { warnings: res.warnings } : {})
    };
  }

  return { ok: true, graph: mod.projectTaskGraph(store.getGraph()) };
}

/**
 * 清空指定会话的持久化 Task Graph。
 */
export async function tasksClearOperation(
  ctx: TasksOpsContext,
  params: { sessionId: string; cwd?: string }
): Promise<P.TaskGraphSnapshotResult> {
  const sessionId = assertSessionId(params?.sessionId);
  const projectRoot = resolveSessionProjectRoot(ctx, params?.cwd);
  const mod = await importRepoModule<TaskStoreModule>("src/task-store.mjs", ctx.repoRoot);
  const store = mod.createTaskStore({ projectRoot, sessionId });
  const res = store.clear();
  return { ok: true, graph: res.graph };
}
