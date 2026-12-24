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

interface GoalStoreModule {
  createGoalStore(opts: { projectRoot: string; rootDir?: string }): {
    load(): { activeGoalId: string | null; goals: Record<string, Record<string, unknown>> };
    activeGoal(): Record<string, unknown> | null;
    activateGoal(input: Record<string, unknown>): Record<string, unknown>;
    updateGoal(id: string, patch: Record<string, unknown>): Record<string, unknown>;
    setGate(id: string, name: string, input: Record<string, unknown>): Record<string, unknown>;
    addTodo(id: string, input: { text: string }): Record<string, unknown>;
    completeTodo(id: string, todoId: string, input?: { evidence?: string }): Record<string, unknown>;
    completeGoal(id: string, input?: { summary?: string }): Record<string, unknown>;
  };
}

interface EquaxisConfigForGoal {
  loadEquaxisConfig(root: string): {
    goalState?: { enabled?: boolean; rootDir?: string; defaultQuota?: { tokenBudget?: number; windowHours?: number } };
  };
}

function projectGoalSnapshot(
  enabled: boolean,
  packet: { activeGoalId: string | null; goals: Record<string, Record<string, unknown>> }
): P.GoalStateSnapshot {
  const goals = packet?.goals && typeof packet.goals === "object" ? packet.goals : {};
  const activeRaw = packet?.activeGoalId ? goals[packet.activeGoalId] ?? null : null;
  if (!activeRaw) {
    return {
      enabled,
      activeGoalId: null,
      goalCount: Object.keys(goals).length,
      active: null
    };
  }
  const quotaRaw = (activeRaw.quota ?? {}) as { spentTokens?: number; tokenBudget?: number; windowHours?: number };
  return {
    enabled,
    activeGoalId: String(activeRaw.id ?? packet.activeGoalId),
    goalCount: Object.keys(goals).length,
    active: {
      id: String(activeRaw.id ?? ""),
      objective: String(activeRaw.objective ?? ""),
      nextAction: String(activeRaw.nextAction ?? ""),
      priorityStack: Array.isArray(activeRaw.priorityStack) ? activeRaw.priorityStack.map(String) : [],
      nonGoals: Array.isArray(activeRaw.nonGoals) ? activeRaw.nonGoals.map(String) : [],
      gates: Array.isArray(activeRaw.gates)
        ? (activeRaw.gates as P.GoalGateItem[]).map((g) => ({
            name: String(g.name ?? ""),
            kind: g.kind === "quality_gate" ? "quality_gate" : "user_gate",
            question: String(g.question ?? ""),
            status: g.status === "satisfied" || g.status === "blocked" ? g.status : "open",
            resolution: String(g.resolution ?? ""),
            resolvedAt: g.resolvedAt ? String(g.resolvedAt) : null
          }))
        : [],
      todos: Array.isArray(activeRaw.todos)
        ? (activeRaw.todos as P.GoalTodoItem[]).map((t) => ({
            id: String(t.id ?? ""),
            text: String(t.text ?? ""),
            status: t.status === "done" || t.status === "claimed" ? t.status : "open",
            owner: String(t.owner ?? ""),
            completedAt: t.completedAt ? String(t.completedAt) : null,
            evidence: Array.isArray(t.evidence) ? t.evidence.map(String) : []
          }))
        : [],
      evidenceCount: Array.isArray(activeRaw.evidence) ? activeRaw.evidence.length : 0,
      quota: {
        spent: Number(quotaRaw.spentTokens ?? 0) || 0,
        budget: Number(quotaRaw.tokenBudget ?? 200000) || 200000,
        windowHours: Number(quotaRaw.windowHours ?? 24) || 24
      },
      completedAt: activeRaw.completedAt ? String(activeRaw.completedAt) : null,
      updatedAt: String(activeRaw.updatedAt ?? "")
    }
  };
}

/**
 * 纯只读读取当前项目的持久化 GoalState 快照（零磁盘写副作用）。
 */
export async function goalGetOperation(
  ctx: TasksOpsContext,
  params: { cwd: string }
): Promise<P.GoalStateSnapshot> {
  const projectRoot = resolveSessionProjectRoot(ctx, params?.cwd);
  const [goalMod, cfgMod] = await Promise.all([
    importRepoModule<GoalStoreModule>("src/goal-state.mjs", ctx.repoRoot),
    importRepoModule<EquaxisConfigForGoal>("src/equaxis-config.mjs", ctx.repoRoot)
  ]);
  const goalCfg = cfgMod.loadEquaxisConfig(projectRoot).goalState ?? {};
  const enabled = goalCfg.enabled !== false;
  const store = goalMod.createGoalStore({
    projectRoot,
    rootDir: goalCfg.rootDir ?? ".equaxis/runtime/goals"
  });
  return projectGoalSnapshot(enabled, store.load());
}

/**
 * 在桌面端直接协同管理项目级长程目标（激活、更新下一步、人工解门、增删完成目标 Todo、完结目标）。
 */
export async function goalUpdateOperation(
  ctx: TasksOpsContext,
  params: P.GoalUpdateInput
): Promise<P.GoalStateSnapshot> {
  const projectRoot = resolveSessionProjectRoot(ctx, params?.cwd);
  const [goalMod, cfgMod] = await Promise.all([
    importRepoModule<GoalStoreModule>("src/goal-state.mjs", ctx.repoRoot),
    importRepoModule<EquaxisConfigForGoal>("src/equaxis-config.mjs", ctx.repoRoot)
  ]);
  const goalCfg = cfgMod.loadEquaxisConfig(projectRoot).goalState ?? {};
  const enabled = goalCfg.enabled !== false;
  if (!enabled) {
    return { enabled: false, activeGoalId: null, goalCount: 0, active: null };
  }
  const store = goalMod.createGoalStore({
    projectRoot,
    rootDir: goalCfg.rootDir ?? ".equaxis/runtime/goals"
  });
  const resolveTargetId = (): string => {
    if (typeof params.id === "string" && params.id.trim()) return params.id.trim();
    const active = store.activeGoal();
    if (!active?.id) throw new Error("No active goal");
    return String(active.id);
  };

  switch (params.action) {
    case "activate":
      store.activateGoal({
        ...(params.id ? { id: params.id } : {}),
        objective: String(params.objective ?? params.text ?? "").trim(),
        ...(params.nextAction !== undefined ? { nextAction: params.nextAction } : {}),
        quota: goalCfg.defaultQuota
      });
      break;
    case "update":
      store.updateGoal(resolveTargetId(), {
        ...(params.objective !== undefined ? { objective: params.objective } : {}),
        ...(params.nextAction !== undefined ? { nextAction: params.nextAction } : {})
      });
      break;
    case "gate": {
      const gateName = String(params.gateName ?? "").trim();
      if (!gateName) throw new Error("gateName is required");
      store.setGate(resolveTargetId(), gateName, {
        status: params.gateStatus ?? "satisfied",
        resolution: params.resolution ?? params.text ?? "",
        question: params.question ?? ""
      });
      break;
    }
    case "add_todo":
      store.addTodo(resolveTargetId(), { text: String(params.text ?? "").trim() });
      break;
    case "complete_todo":
      if (!params.todoId) throw new Error("todoId is required");
      store.completeTodo(resolveTargetId(), params.todoId, { evidence: params.text ?? "marked done by human in Desktop" });
      break;
    case "complete":
      store.completeGoal(resolveTargetId(), { summary: params.text ?? "" });
      break;
  }

  return projectGoalSnapshot(enabled, store.load());
}
