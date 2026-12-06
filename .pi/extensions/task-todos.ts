import path from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { WORKSPACE_EVENT_STATUS_KEY, encodeWorkspaceEvent } from "#protocol/workspace-events";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { isBeforeAgentStartUserRun } from "../../src/pi-event-utils.mjs";
import { createTaskStore, formatTaskRecitation, summarizeTaskGraph } from "../../src/task-store.mjs";

type TaskStatus = "pending" | "in_progress" | "completed" | "blocked" | "cancelled";

interface TaskItemRecord {
  id: string;
  title: string;
  status: TaskStatus;
  owner?: string;
  blockedBy: string[];
  evidence?: string;
  updatedAt: string;
}

interface TaskGraphRecord {
  schemaVersion: 1;
  sessionId: string;
  objective?: string;
  focus?: string;
  items: TaskItemRecord[];
  revision: number;
  updatedAt: string;
}

interface TaskCounts {
  total: number;
  pending: number;
  in_progress: number;
  completed: number;
  blocked: number;
  cancelled: number;
  ready: number;
}

interface TaskMutationResult {
  graph: TaskGraphRecord;
  unlockedIds: string[];
  warnings: string[];
  task?: TaskItemRecord | null;
}

interface TaskStoreInstance {
  file: string;
  sessionId: string;
  load(): TaskGraphRecord;
  getGraph(): TaskGraphRecord;
  writeTodos(input: Record<string, unknown>): TaskMutationResult;
  updateTask(input: Record<string, unknown>): TaskMutationResult;
  listTasks(input?: Record<string, unknown>): {
    graph: TaskGraphRecord;
    items: TaskItemRecord[];
    counts: TaskCounts;
    readyItems: TaskItemRecord[];
  };
  restoreSnapshot(snapshot: unknown): TaskMutationResult;
  clear(): TaskMutationResult;
}

const TASK_GRAPH_ENTRY = "equaxis-task-graph";
const RECITATION_CUSTOM_TYPE = "equaxis-todo-recitation";
const REMINDER_CUSTOM_TYPE = "equaxis-todo-reminder";

const TaskStatusSchema = Type.Union([
  Type.Literal("pending"),
  Type.Literal("in_progress"),
  Type.Literal("completed"),
  Type.Literal("blocked"),
  Type.Literal("cancelled")
]);

function sanitizeSessionId(raw: unknown): string {
  const cleaned = String(raw ?? "default").trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "default";
}

function formatGraphOverview(graph: TaskGraphRecord, items: TaskItemRecord[] = graph.items): string {
  const { counts } = summarizeTaskGraph(graph) as { counts: TaskCounts };
  const header = [
    `Tasks (${counts.completed}/${counts.total} completed · rev ${graph.revision})`,
    graph.objective ? `Objective: ${graph.objective}` : "",
    graph.focus ? `Focus: ${graph.focus}` : ""
  ].filter(Boolean);
  if (items.length === 0) return `${header.join("\n")}\n(no tasks)`;
  const lines = items.map((item) => {
    const owner = item.owner && item.owner !== "main" ? ` @${item.owner}` : "";
    const deps = item.blockedBy?.length ? ` [blockedBy: ${item.blockedBy.join(", ")}]` : "";
    const ev = item.evidence ? ` — ${item.evidence}` : "";
    return `- [${item.status}] ${item.id}: ${item.title}${owner}${deps}${ev}`;
  });
  return `${header.join("\n")}\n${lines.join("\n")}`;
}

/**
 * Equaxis 原生 Todos / Task Graph 扩展：
 * - 提供 `todo_write`、`task_update`、`task_list` 三个克制原语；
 * - 持久化至 `.pi/runtime/tasks/<sessionId>.json` 并同步记录会话树 CustomEntry；
 * - 通过 `equaxis.event:v1:` 状态频道广播 `todo.snapshot` 给 Desktop；
 * - 在 `session_compact` 或会话恢复后通过 `before_agent_start` 尾部消息复诵（严禁改写 `systemPrompt`）；
 * - 在 `agent_before_settle` 时对未结束的 `in_progress` 任务至多轻提醒 1 次。
 */
export default function equaxisTaskTodos(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({ cwd: process.cwd(), extensionId: "task-todos", pi });
  let store: TaskStoreInstance | null = null;
  let activeStoreKey = "";
  let pendingRecitation = false;
  let remindedThisRun = false;

  function ensureStore(ctx?: Pick<ExtensionContext, "cwd" | "sessionManager">): TaskStoreInstance {
    const cwd = ctx?.cwd ? path.resolve(ctx.cwd) : services.paths.workspace;
    if (cwd !== services.cwd) services.configure(cwd);
    const sessionId = sanitizeSessionId(ctx?.sessionManager?.getSessionId?.() ?? "default");
    const nextKey = `${cwd}::${sessionId}`;
    if (!store || activeStoreKey !== nextKey) {
      store = createTaskStore({ projectRoot: cwd, sessionId }) as unknown as TaskStoreInstance;
      activeStoreKey = nextKey;
    }
    return store;
  }

  function latestBranchSnapshot(ctx?: Pick<ExtensionContext, "sessionManager">): TaskGraphRecord | null {
    const branch = ctx?.sessionManager?.getBranch?.();
    if (!Array.isArray(branch)) return null;
    for (let i = branch.length - 1; i >= 0; i -= 1) {
      const entry = branch[i] as { type?: string; customType?: string; data?: unknown };
      if (entry?.type === "custom" && entry.customType === TASK_GRAPH_ENTRY && entry.data) {
        return entry.data as TaskGraphRecord;
      }
    }
    return null;
  }

  function broadcastSnapshot(ctx: ExtensionContext | undefined, graph: TaskGraphRecord): void {
    const encoded = encodeWorkspaceEvent({ kind: "todo.snapshot", graph });
    if (services.config.runtime?.services?.status !== false && ctx?.ui?.setStatus) {
      ctx.ui.setStatus(WORKSPACE_EVENT_STATUS_KEY, encoded);
    }
  }

  function commitGraphSideEffects(
    ctx: ExtensionContext | undefined,
    graph: TaskGraphRecord,
    eventName: string,
    extraTrace: Record<string, unknown> = {}
  ): void {
    pi.appendEntry(TASK_GRAPH_ENTRY, graph);
    broadcastSnapshot(ctx, graph);
    if (ctx) {
      services.trace.record(ctx, eventName, { sessionId: graph.sessionId, revision: graph.revision, total: graph.items.length, ...extraTrace });
    }
  }

  pi.on("session_start", async (event, ctx) => {
    remindedThisRun = false;
    const current = ensureStore(ctx);
    const branchSnap = latestBranchSnapshot(ctx);
    let graph = current.load();
    if (
      graph.items.length === 0 &&
      branchSnap?.items?.length &&
      (event.reason === "fork" || event.reason === "resume" || event.reason === "startup")
    ) {
      graph = current.restoreSnapshot(branchSnap).graph;
    }
    const isResumeLike =
      event.reason === "resume" ||
      event.reason === "fork" ||
      event.reason === "reload" ||
      (event.reason === "startup" && graph.items.length > 0);
    pendingRecitation = isResumeLike && Boolean(formatTaskRecitation(graph));
    if (graph.items.length > 0) broadcastSnapshot(ctx, graph);
    services.trace.record(ctx, "task_store_loaded", {
      reason: event.reason,
      sessionId: graph.sessionId,
      revision: graph.revision,
      itemCount: graph.items.length,
      pendingRecitation
    });
  });

  pi.on("session_tree", async (_event, ctx) => {
    remindedThisRun = false;
    const current = ensureStore(ctx);
    const branchSnap = latestBranchSnapshot(ctx);
    const res = branchSnap ? current.restoreSnapshot(branchSnap) : current.clear();
    pendingRecitation = Boolean(formatTaskRecitation(res.graph));
    broadcastSnapshot(ctx, res.graph);
    services.trace.record(ctx, "task_graph_tree_restored", {
      sessionId: res.graph.sessionId,
      revision: res.graph.revision,
      itemCount: res.graph.items.length
    });
  });

  pi.on("session_compact", async (_event, ctx) => {
    const graph = ensureStore(ctx).getGraph();
    pendingRecitation = Boolean(formatTaskRecitation(graph));
    services.trace.record(ctx, "task_recitation_armed", {
      source: "session_compact",
      sessionId: graph.sessionId,
      revision: graph.revision,
      pendingRecitation
    });
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (isBeforeAgentStartUserRun(event)) remindedThisRun = false;
    if (!pendingRecitation) return;
    pendingRecitation = false;

    const graph = ensureStore(ctx).getGraph();
    const recitation = formatTaskRecitation(graph);
    if (!recitation) return;

    services.trace.record(ctx, "task_recitation_injected", {
      sessionId: graph.sessionId,
      revision: graph.revision,
      itemCount: graph.items.length
    });
    // 严格仅追加尾部复诵消息，绝不改写 systemPrompt 以保护 KV-Cache 前缀稳定性
    return {
      message: {
        customType: RECITATION_CUSTOM_TYPE,
        display: false,
        content: recitation,
        details: { sessionId: graph.sessionId, revision: graph.revision }
      }
    };
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (event.outcome !== "completed" || remindedThisRun) return;
    const graph = ensureStore(ctx).getGraph();
    const inProgress = graph.items.filter((item) => item.status === "in_progress");
    if (inProgress.length === 0) return;

    remindedThisRun = true;
    const listText = inProgress.map((item) => `- ${item.id}: ${item.title}`).join("\n");
    const reminderContent = [
      "<equaxis_todo_reminder>",
      "You still have task(s) marked `in_progress`:",
      listText,
      "If finished, call `task_update` with `status: \"completed\"` and brief `evidence`; if waiting on input or blocked, update status or note the pause clearly.",
      "</equaxis_todo_reminder>"
    ].join("\n");

    services.trace.record(ctx, "task_settle_reminder", {
      sessionId: graph.sessionId,
      inProgressIds: inProgress.map((item) => item.id)
    });
    return {
      entries: [
        ...(event.entries ?? []),
        {
          type: "custom_message" as const,
          customType: REMINDER_CUSTOM_TYPE,
          display: false,
          content: reminderContent,
          details: { sessionId: graph.sessionId, inProgressIds: inProgress.map((item) => item.id) }
        }
      ],
      continue: true
    };
  });

  pi.on("session_shutdown", () => {
    store = null;
    activeStoreKey = "";
    pendingRecitation = false;
    remindedThisRun = false;
  });

  pi.registerTool({
    name: "todo_write",
    label: "Todo Write",
    description:
      "Create or merge a concise 3-12 item task checklist (with optional blockedBy DAG). Skip for 1-2 step Q&A or trivial edits; invoke in parallel with business tools when tracking multi-step work.",
    promptSnippet: "Create or merge structured task checklist",
    promptGuidelines: [
      "Skip todo_write for trivial 1-2 step questions or single edits.",
      "For complex multi-step work, create 3-12 concise milestone items and call todo_write/task_update in parallel with other tools.",
      "Keep at most one in_progress task per owner; provide blockedBy IDs for sequential dependencies."
    ],
    executionMode: "sequential",
    annotations: { readOnlyHint: false, idempotentHint: true },
    parameters: Type.Object({
      objective: Type.Optional(Type.String({ description: "Overall task objective (optional)." })),
      focus: Type.Optional(Type.String({ description: "Current active step summary (optional)." })),
      mode: Type.Optional(
        Type.Union([Type.Literal("merge"), Type.Literal("replace")], {
          description: "merge (default, upsert by id) or replace (replace full checklist)."
        })
      ),
      items: Type.Array(
        Type.Object({
          id: Type.Optional(Type.String({ description: "Stable task ID (auto-assigned if omitted)." })),
          title: Type.String({ description: "Concise imperative task title." }),
          status: Type.Optional(TaskStatusSchema),
          owner: Type.Optional(Type.String({ description: "Task owner (default 'main')." })),
          blockedBy: Type.Optional(Type.Array(Type.String(), { description: "Prerequisite task IDs." })),
          evidence: Type.Optional(Type.String({ description: "Completion evidence summary." }))
        }),
        { description: "Checklist items (aim for 3-12 milestone steps)." }
      )
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<{ graph: TaskGraphRecord; unlockedIds: string[]; warning?: string }>> {
      const result = ensureStore(ctx).writeTodos(params as Record<string, unknown>);
      commitGraphSideEffects(ctx, result.graph, "todo_write", { unlockedIds: result.unlockedIds, warningCount: result.warnings.length });
      const warning = result.warnings[0];
      const parts = [formatGraphOverview(result.graph)];
      if (result.unlockedIds.length > 0) parts.push(`Unlocked: ${result.unlockedIds.join(", ")}`);
      if (warning) parts.push(`Warning: ${warning}`);
      return {
        content: [{ type: "text", text: parts.join("\n\n") }],
        details: { graph: result.graph, unlockedIds: result.unlockedIds, ...(warning ? { warning } : {}) }
      };
    }
  });

  pi.registerTool({
    name: "task_update",
    label: "Task Update",
    description:
      "Atomically patch a task by ID (status, title, owner, blockedBy, evidence, focus). Completing a blocker automatically unlocks blocked dependents to pending. Invoke in parallel with file/bash tools to save turns.",
    promptSnippet: "Incrementally update task status or evidence",
    executionMode: "sequential",
    annotations: { readOnlyHint: false, idempotentHint: true },
    parameters: Type.Object({
      id: Type.String({ description: "Target task ID to update." }),
      status: Type.Optional(TaskStatusSchema),
      title: Type.Optional(Type.String({ description: "Updated title." })),
      owner: Type.Optional(Type.String({ description: "Updated owner." })),
      blockedBy: Type.Optional(Type.Array(Type.String(), { description: "Updated prerequisite IDs." })),
      evidence: Type.Optional(Type.String({ description: "Verification evidence upon completion." })),
      focus: Type.Optional(Type.String({ description: "Updated current focus label." })),
      objective: Type.Optional(Type.String({ description: "Updated objective." }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<{ graph: TaskGraphRecord; task: TaskItemRecord | null; unlockedIds: string[] }>> {
      const result = ensureStore(ctx).updateTask(params as Record<string, unknown>);
      commitGraphSideEffects(ctx, result.graph, "task_update", {
        taskId: params.id,
        status: result.task?.status ?? null,
        unlockedIds: result.unlockedIds
      });
      const lines = [
        `Updated ${result.task?.id ?? params.id} -> ${result.task?.status ?? "ok"}`,
        ...(result.unlockedIds.length > 0 ? [`Unlocked dependents: ${result.unlockedIds.join(", ")}`] : []),
        "",
        formatGraphOverview(result.graph)
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { graph: result.graph, task: result.task ?? null, unlockedIds: result.unlockedIds }
      };
    }
  });

  pi.registerTool({
    name: "task_list",
    label: "Task List",
    description:
      "Read-only query of the current session Task Graph with optional status, owner, or readyOnly filter (pending tasks whose blockedBy prerequisites are all completed).",
    promptSnippet: "Inspect current task graph and ready tasks",
    executionMode: "parallel",
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: Type.Object({
      status: Type.Optional(TaskStatusSchema),
      owner: Type.Optional(Type.String({ description: "Filter by owner name." })),
      readyOnly: Type.Optional(Type.Boolean({ description: "Only return pending tasks with all prerequisites completed." }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<{ graph: TaskGraphRecord; items: TaskItemRecord[]; counts: TaskCounts }>> {
      const res = ensureStore(ctx).listTasks(params as Record<string, unknown>);
      return {
        content: [{ type: "text", text: formatGraphOverview(res.graph, res.items) }],
        details: { graph: res.graph, items: res.items, counts: res.counts }
      };
    }
  });

  pi.registerCommand("tasks", {
    description: "Inspect or clear session task graph: [status] | clear",
    handler: async (args, ctx) => {
      const sub = args.trim().toLowerCase();
      const current = ensureStore(ctx);
      if (sub === "clear") {
        const res = current.clear();
        pendingRecitation = false;
        commitGraphSideEffects(ctx, res.graph, "tasks_cleared");
        ctx.ui.notify("Session task graph cleared.", "info");
        return;
      }
      ctx.ui.notify(formatGraphOverview(current.getGraph()), "info");
    }
  });
}
