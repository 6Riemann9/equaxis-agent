import path from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { WORKSPACE_EVENT_STATUS_KEY, encodeWorkspaceEvent } from "#protocol/workspace-events";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { isBeforeAgentStartUserRun } from "../../src/pi-event-utils.mjs";
import { createTaskStore, formatTaskRecitation, projectTaskGraph, summarizeTaskGraph } from "../../src/task-store.mjs";
import { acceptanceLines, hasVerificationGate } from "../../src/task-acceptance.mjs";

type TaskStatus = "pending" | "in_progress" | "completed" | "blocked" | "cancelled";

interface TaskItemRecord {
  id: string;
  title: string;
  status: TaskStatus;
  owner?: string;
  blockedBy: string[];
  evidence?: string;
  acceptance?: { verify?: string; result: { status: string } };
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
  beginTest(event: unknown): unknown;
  finishTest(event?: unknown, ticket?: unknown): TaskMutationResult | undefined;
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

const AcceptanceFields = {
  criteria: Type.Optional(Type.String({ maxLength: 320, description: "Observable requirement." })),
  files: Type.Optional(Type.Array(Type.String({ maxLength: 320 }), { maxItems: 24, description: "Required project-relative files." })),
  verify: Type.Optional(Type.String({ maxLength: 512, description: "Optional single test command run via bash/powershell after registering (requires files; omit for non-testable tasks)." })),
  cwd: Type.Optional(Type.String({ maxLength: 240, description: "Relative subdir for verify." })),
  ruledOut: Type.Optional(Type.Array(Type.String({ maxLength: 160 }), { maxItems: 12, description: "Rejected hypotheses (appended; [] clears)." })),
  blocker: Type.Optional(Type.String({ maxLength: 240, description: "Obstacle, or empty to clear." }))
};

function sanitizeSessionId(raw: unknown): string {
  const cleaned = String(raw ?? "default").trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "default";
}

/**
 * 增量紧凑摘要（专用于 todo_write / task_update 返回值）：
 * 仅展示进度计数、本次变更项与当前活跃项（最多 6 条），避免每次更新倾倒全部历史完成项形成 Token 黑洞。
 */
function formatCompactMutationSummary(
  graph: TaskGraphRecord,
  focusIds: string[] = []
): string {
  const { counts, readyItems } = summarizeTaskGraph(graph) as { counts: TaskCounts; readyItems: TaskItemRecord[] };
  const header = [
    `Tasks (${counts.completed}/${counts.total} completed · ${counts.in_progress} in_progress · ${counts.ready} ready · rev ${graph.revision})`,
    graph.focus ? `Focus: ${graph.focus}` : ""
  ].filter(Boolean);

  const selected: TaskItemRecord[] = [];
  const seen = new Set<string>();
  const push = (item: TaskItemRecord | undefined) => {
    if (!item || seen.has(item.id)) return;
    seen.add(item.id);
    selected.push(item);
  };
  for (const id of focusIds) push(graph.items.find((it) => it.id === id));
  for (const it of graph.items) if (it.status === "in_progress") push(it);
  for (const it of readyItems.slice(0, 3)) push(it);
  for (const it of graph.items) {
    if (selected.length >= 6) break;
    if (it.status !== "completed" && it.status !== "cancelled") push(it);
  }
  if (selected.length === 0) return `${header.join("\n")}\n(all tasks settled)`;
  const lines = selected.map((item) => {
    const owner = item.owner && item.owner !== "main" ? ` @${item.owner}` : "";
    const deps = item.blockedBy?.length ? ` [blockedBy: ${item.blockedBy.join(", ")}]` : "";
    const accSt = hasVerificationGate(item.acceptance) && item.acceptance?.result?.status ? ` [verify=${item.acceptance.result.status}]` : "";
    return `- [${item.status}] ${item.id}: ${item.title}${owner}${deps}${accSt}`;
  });
  const remainingUnfinished = graph.items.filter(
    (it) => it.status !== "completed" && it.status !== "cancelled" && !seen.has(it.id)
  ).length;
  if (remainingUnfinished > 0) {
    lines.push(`... (+${remainingUnfinished} more active; call task_list for full view)`);
  }
  return `${header.join("\n")}\n${lines.join("\n")}`;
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
    return [`- [${item.status}] ${item.id}: ${item.title}${owner}${deps}${ev}`, ...acceptanceLines(item.acceptance)].join("\n  ");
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
  let recitationContextTraced = false;
  let remindedThisRun = false;
  const tests = new Map<string,unknown>();

  function ensureStore(ctx?: Pick<ExtensionContext, "cwd" | "sessionManager">): TaskStoreInstance {
    const cwd = ctx?.cwd ? path.resolve(ctx.cwd) : services.paths.workspace;
    if (cwd !== services.cwd) services.configure(cwd);
    const sessionId = sanitizeSessionId(ctx?.sessionManager?.getSessionId?.() ?? "default");
    const nextKey = `${cwd}::${sessionId}`;
    if (!store || activeStoreKey !== nextKey) {
      tests.clear();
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
    const encoded = encodeWorkspaceEvent({ kind: "todo.snapshot", graph:projectTaskGraph(graph) });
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
    tests.clear();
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
    recitationContextTraced = false;
    if (graph.items.length > 0) broadcastSnapshot(ctx, graph);
    services.trace.record(ctx, "task_store_loaded", {
      level: "debug",
      reason: event.reason,
      sessionId: graph.sessionId,
      revision: graph.revision,
      itemCount: graph.items.length,
      pendingRecitation
    });
  });

  pi.on("session_tree", async (_event, ctx) => {
    tests.clear();
    remindedThisRun = false;
    const current = ensureStore(ctx);
    const branchSnap = latestBranchSnapshot(ctx);
    const res = branchSnap ? current.restoreSnapshot(branchSnap) : current.clear();
    pendingRecitation = Boolean(formatTaskRecitation(res.graph));
    recitationContextTraced = false;
    broadcastSnapshot(ctx, res.graph);
    services.trace.record(ctx, "task_graph_tree_restored", {
      level: "debug",
      sessionId: res.graph.sessionId,
      revision: res.graph.revision,
      itemCount: res.graph.items.length
    });
  });

  pi.on("tool_call", (event,ctx) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") return;
    const ticket = ensureStore(ctx).beginTest(event);
    if (!ticket) return;
    if (tests.size >= 64) tests.delete(tests.keys().next().value!);
    tests.set(event.toolCallId,ticket);
  });

  function refreshChecks(ctx: ExtensionContext, event?: { toolCallId: string }) {
    const current = ensureStore(ctx);
    const ticket = event ? tests.get(event.toolCallId) : undefined;
    if (event) tests.delete(event.toolCallId);
    const changed = current.finishTest(event, ticket);
    if (!changed) return;
    // 不再每次验收刷新都武装 pendingRecitation（防止常规回合重复复诵膨胀上下文），仅落盘并广播给 UI
    commitGraphSideEffects(ctx, changed.graph, "task_acceptance_updated");
  }

  pi.on("tool_result", (event, ctx) => {
    if (["bash", "powershell", "write", "edit", "multi_edit", "apply_patch", "ast_rename", "checkpoint_undo"].includes(event.toolName)) {
      refreshChecks(ctx, event);
    }
  });

  pi.on("session_before_compact", (event, ctx) => {
    // 无论任务是否附带 acceptance，长任务压缩前一律把未完成任务注入摘要源
    const graph = ensureStore(ctx).getGraph();
    const content = formatTaskRecitation(graph);
    if (content) {
      event.preparation.messagesToSummarize = [
        ...event.preparation.messagesToSummarize,
        {
          role: "custom",
          customType: RECITATION_CUSTOM_TYPE,
          content,
          display: false,
          timestamp: Date.now()
        }
      ];
    }
  });

  pi.on("session_compact", async (_event, ctx) => {
    const graph = ensureStore(ctx).getGraph();
    pendingRecitation = Boolean(formatTaskRecitation(graph));
    recitationContextTraced = false;
    services.trace.record(ctx, "task_recitation_armed", {
      source: "session_compact",
      sessionId: graph.sessionId,
      revision: graph.revision,
      pendingRecitation
    });
  });

  // 支持 mid-turn 自动压缩后在本轮剩余步骤持续通过 context 钩子复诵任务图，直到下一次 before_agent_start 接棒清零
  pi.on("context", (event, ctx) => {
    if (!pendingRecitation) return;
    const msgs = Array.isArray(event.messages) ? event.messages : [];
    if (msgs.some((m: any) => m?.role === "custom" && m?.customType === RECITATION_CUSTOM_TYPE)) return;
    const graph = ensureStore(ctx).getGraph();
    const recitation = formatTaskRecitation(graph);
    if (!recitation) return;
    if (!recitationContextTraced) {
      recitationContextTraced = true;
      services.trace.record(ctx, "task_recitation_injected", {
        source: "context",
        sessionId: graph.sessionId,
        revision: graph.revision,
        itemCount: graph.items.length
      });
    }
    return {
      messages: [
        ...msgs,
        {
          role: "custom" as const,
          customType: RECITATION_CUSTOM_TYPE,
          display: false,
          timestamp: Date.now(),
          content: recitation,
          details: { sessionId: graph.sessionId, revision: graph.revision }
        }
      ]
    };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    refreshChecks(ctx);
    if (isBeforeAgentStartUserRun(event)) remindedThisRun = false;
    if (!pendingRecitation) return;
    pendingRecitation = false;
    recitationContextTraced = false;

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
    if (event.outcome === "aborted") pendingRecitation = true;
    if (event.outcome !== "completed" || event.continue || ctx.hasPendingMessages?.() || remindedThisRun) return;
    refreshChecks(ctx);
    const graph = ensureStore(ctx).getGraph();
    const inProgress = graph.items.filter((item) => item.status === "in_progress");
    if (inProgress.length === 0) return;

    remindedThisRun = true;
    const listText = inProgress.map((item) => [`- ${item.id}: ${item.title}`,...acceptanceLines(item.acceptance)].join("\n  ")).join("\n");
    const reminderContent = [
      "<equaxis_todo_reminder>",
      "You still have task(s) marked `in_progress`:",
      listText,
      ...(inProgress.some(item=>hasVerificationGate(item.acceptance)) ? ["Tracked items with a registered verify command require a current passing test. Do not claim completion based only on a note."] : []),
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
    tests.clear();
    store = null;
    activeStoreKey = "";
    pendingRecitation = false;
    recitationContextTraced = false;
    remindedThisRun = false;
  });

  pi.registerTool({
    name: "todo_write",
    label: "Todo Write",
    description:
      "Create or merge a 3-12 item task checklist (with optional owner and blockedBy).",
    promptSnippet: "Create or merge structured task checklist",
    promptGuidelines: [
      "Skip todo_write for trivial 1-2 step work. For complex work split requirements into 3-12 milestones (at most one in_progress per owner). For testable changes give each item criteria, files and verify before running its tests. Use task_list to inspect evidence after edits."
    ],
    executionMode: "sequential",
    annotations: { readOnlyHint: false, idempotentHint: true },
    parameters: Type.Object({
      objective: Type.Optional(Type.String({ description: "Overall objective." })),
      focus: Type.Optional(Type.String({ description: "Active step summary." })),
      mode: Type.Optional(
        Type.Union([Type.Literal("merge"), Type.Literal("replace")], {
          description: "merge (default) or replace."
        })
      ),
      items: Type.Array(
        Type.Object({
          ...AcceptanceFields,
          id: Type.Optional(Type.String({ description: "Task ID." })),
          title: Type.String({ description: "Task title." }),
          status: Type.Optional(TaskStatusSchema),
          owner: Type.Optional(Type.String({ description: "Owner." })),
          blockedBy: Type.Optional(Type.Array(Type.String(), { description: "Prerequisite IDs." })),
          evidence: Type.Optional(Type.String({ description: "Evidence." }))
        }),
        { description: "Checklist items." }
      )
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<{ graph: TaskGraphRecord; unlockedIds: string[]; warning?: string }>> {
      const result = ensureStore(ctx).writeTodos(params as Record<string, unknown>);
      commitGraphSideEffects(ctx, result.graph, "todo_write", { unlockedIds: result.unlockedIds, warningCount: result.warnings.length });
      const warning = result.warnings[0];
      const touchedIds = Array.isArray(params.items)
        ? params.items.map((it) => (typeof it?.id === "string" ? it.id : "")).filter(Boolean)
        : [];
      const parts = [formatCompactMutationSummary(result.graph, [...touchedIds, ...result.unlockedIds])];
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
      "Patch a task by ID. Items with a registered verify command require a passing bash/powershell run before completion.",
    promptSnippet: "Incrementally update task status or evidence",
    executionMode: "sequential",
    annotations: { readOnlyHint: false, idempotentHint: true },
    parameters: Type.Object({
      ...AcceptanceFields,
      id: Type.String({ description: "Task ID." }),
      status: Type.Optional(TaskStatusSchema),
      title: Type.Optional(Type.String({ description: "Title." })),
      owner: Type.Optional(Type.String({ description: "Owner." })),
      blockedBy: Type.Optional(Type.Array(Type.String(), { description: "Prerequisite IDs." })),
      evidence: Type.Optional(Type.String({ description: "Evidence." })),
      focus: Type.Optional(Type.String({ description: "Focus." })),
      objective: Type.Optional(Type.String({ description: "Objective." }))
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
        formatCompactMutationSummary(result.graph, [params.id, ...result.unlockedIds])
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
    description: "Inspect the session task graph with optional filters.",
    promptSnippet: "Inspect current task graph and ready tasks",
    executionMode: "parallel",
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: Type.Object({
      status: Type.Optional(TaskStatusSchema),
      owner: Type.Optional(Type.String({ description: "Owner filter." })),
      readyOnly: Type.Optional(Type.Boolean({ description: "Only unblocked pending tasks." }))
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
        recitationContextTraced = false;
        commitGraphSideEffects(ctx, res.graph, "tasks_cleared");
        ctx.ui.notify("Session task graph cleared.", "info");
        return;
      }

      if (!sub && (ctx as { mode?: string }).mode === "tui" && ctx.hasUI && typeof ctx.ui.custom === "function") {
        // 路由级懒加载任务进度看板浮层组件
        const [tuiMod, overlayMod, viewMod] = await Promise.all([
          import("@earendil-works/pi-tui"),
          import("../../src/tui/overlay-frame.mjs"),
          import("../../src/tui/equaxis-tui-view.mjs")
        ]);
        await ctx.ui.custom<void>(
          (tui, theme, _keybindings, done) =>
            createTasksOverlayViewer({
              getSnapshot: () => current.listTasks(),
              theme,
              done,
              requestRender: () => tui.requestRender(),
              matchesKey: tuiMod.matchesKey,
              overlay: overlayMod,
              view: viewMod
            }),
          { overlay: true, overlayOptions: { anchor: "center", width: "80%", minWidth: 56, maxHeight: "82%" } }
        );
        return;
      }

      ctx.ui.notify(formatGraphOverview(current.getGraph()), "info");
    }
  });
}

type TaskFilterTab = "all" | "active" | "in_progress" | "ready";

const TASK_STATUS_META: Record<TaskStatus, { icon: string; label: string; tone: string }> = {
  completed: { icon: "✓", label: "已完成", tone: "success" },
  in_progress: { icon: "●", label: "进行中", tone: "accent" },
  pending: { icon: "○", label: "待处理", tone: "muted" },
  blocked: { icon: "⊘", label: "已阻塞", tone: "warning" },
  cancelled: { icon: "✕", label: "已取消", tone: "dim" }
};

function createTasksOverlayViewer({
  getSnapshot,
  theme,
  done,
  requestRender,
  matchesKey,
  overlay,
  view
}: {
  getSnapshot: () => { graph: TaskGraphRecord; items: TaskItemRecord[]; counts: TaskCounts; readyItems: TaskItemRecord[] };
  theme: ExtensionContext["ui"]["theme"];
  done: () => void;
  requestRender: () => void;
  matchesKey: typeof import("@earendil-works/pi-tui").matchesKey;
  overlay: typeof import("../../src/tui/overlay-frame.mjs");
  view: typeof import("../../src/tui/equaxis-tui-view.mjs");
}) {
  let snapshot = getSnapshot();
  let activeTab: TaskFilterTab = "all";
  let selectedIndex = 0;
  let scrollOffset = 0;
  let tabRowY = -1;
  let tabHits: Array<{ id: TaskFilterTab; startX: number; endX: number }> = [];
  let rowHits: Array<{ index: number; y: number }> = [];

  const filteredItems = (): TaskItemRecord[] => {
    const items = snapshot.graph.items ?? [];
    if (activeTab === "active") return items.filter((it) => it.status !== "completed" && it.status !== "cancelled");
    if (activeTab === "in_progress") return items.filter((it) => it.status === "in_progress");
    if (activeTab === "ready") return snapshot.readyItems ?? [];
    return items;
  };

  return {
    invalidate() {},
    handleInput(data: string) {
      if (matchesKey(data, "escape") || data === "q" || data === "Q") {
        done();
        return;
      }
      const order: TaskFilterTab[] = ["all", "active", "in_progress", "ready"];
      const list = filteredItems();
      if (matchesKey(data, "tab") || matchesKey(data, "right") || data === "l") {
        activeTab = order[(order.indexOf(activeTab) + 1) % order.length];
        selectedIndex = 0;
        scrollOffset = 0;
      } else if (matchesKey(data, "shift+tab") || matchesKey(data, "left") || data === "h") {
        activeTab = order[(order.indexOf(activeTab) + order.length - 1) % order.length];
        selectedIndex = 0;
        scrollOffset = 0;
      } else if (matchesKey(data, "up") || data === "k") {
        selectedIndex = Math.max(0, selectedIndex - 1);
      } else if (matchesKey(data, "down") || data === "j") {
        selectedIndex = Math.min(Math.max(0, list.length - 1), selectedIndex + 1);
      } else if (data === "r" || data === "R") {
        snapshot = getSnapshot();
      } else {
        return;
      }
      requestRender();
    },
    handleMouse(event: { type?: string; button?: string; x?: number; y?: number; wheelDelta?: number }) {
      if (!event) return undefined;
      const list = filteredItems();
      if (event.type === "wheel") {
        const delta = Number(event.wheelDelta ?? 0);
        if (delta < 0) selectedIndex = Math.max(0, selectedIndex - 1);
        else if (delta > 0) selectedIndex = Math.min(Math.max(0, list.length - 1), selectedIndex + 1);
        requestRender();
        return { handled: true, render: true };
      }
      if ((event.type === "press" || event.type === "click") && event.button === "left") {
        if (event.y === tabRowY) {
          const hit = tabHits.find((tb) => Number(event.x) >= tb.startX && Number(event.x) <= tb.endX);
          if (hit) {
            activeTab = hit.id;
            selectedIndex = 0;
            scrollOffset = 0;
            requestRender();
            return { handled: true, render: true };
          }
        }
        const rowHit = rowHits.find((r) => r.y === event.y);
        if (rowHit) {
          selectedIndex = rowHit.index;
          requestRender();
          return { handled: true, render: true };
        }
        return { handled: true };
      }
      return undefined;
    },
    render(width: number): string[] {
      const safeWidth = Math.max(44, Math.floor(width));
      const innerWidth = safeWidth - 4;
      const t = view.defaultThemeAdapter(theme);
      const { graph, counts, readyItems } = snapshot;
      const percent = counts.total > 0 ? Math.round((counts.completed / counts.total) * 100) : 0;

      const tabs: Array<{ id: TaskFilterTab; label: string; count: number }> = [
        { id: "all", label: "全部", count: counts.total },
        { id: "active", label: "未完成", count: counts.pending + counts.in_progress + counts.blocked },
        { id: "in_progress", label: "进行中", count: counts.in_progress },
        { id: "ready", label: "可执行", count: readyItems.length }
      ];

      tabHits = [];
      let cursorX = 2;
      tabs.forEach((tb, idx) => {
        const w = view.visibleTuiWidth(`▸ ${tb.label}(${tb.count})`);
        tabHits.push({ id: tb.id, startX: cursorX, endX: cursorX + w });
        cursorX += w + (idx < tabs.length - 1 ? 3 : 0);
      });

      const bodyLines: string[] = [];
      tabRowY = 1;
      bodyLines.push(overlay.renderTabStrip({ tabs, activeId: activeTab, width: innerWidth, theme: t }));

      const bar = view.renderContextProgressBar({ percent, width: 18, theme: t });
      const statsLine = [
        bar,
        overlay.renderMetricBadge("进行中", counts.in_progress, counts.in_progress > 0 ? "accent" : "dim", t),
        overlay.renderMetricBadge("待办", counts.pending, "muted", t),
        overlay.renderMetricBadge("阻塞", counts.blocked, counts.blocked > 0 ? "warning" : "dim", t),
        overlay.renderMetricBadge("修订", `v${graph.revision}`, "dim", t)
      ].join(t.fg("dim", " · "));
      bodyLines.push(overlay.fitOverlayWidth(statsLine, innerWidth));

      if (graph.objective) {
        bodyLines.push(overlay.fitOverlayWidth(view.truncateAnsiWidth(`${t.fg("muted", "目标:")} ${graph.objective}`, innerWidth), innerWidth));
      }
      if (graph.focus) {
        bodyLines.push(overlay.fitOverlayWidth(view.truncateAnsiWidth(`${t.fg("accent", "聚焦:")} ${graph.focus}`, innerWidth), innerWidth));
      }
      bodyLines.push(overlay.fitOverlayWidth(t.fg("borderMuted", "─".repeat(innerWidth)), innerWidth));

      const list = filteredItems();
      rowHits = [];
      if (list.length === 0) {
        bodyLines.push(...overlay.renderEmptyState(
          counts.total === 0 ? "当前会话暂无任务记录" : "当前筛选分类下暂无任务",
          "Agent 在复杂步骤中会通过 todo_write 自动维护任务进度",
          innerWidth,
          t
        ));
      } else {
        const clampedIdx = Math.max(0, Math.min(selectedIndex, list.length - 1));
        selectedIndex = clampedIdx;
        const maxRows = 12;
        if (clampedIdx < scrollOffset) scrollOffset = clampedIdx;
        if (clampedIdx >= scrollOffset + maxRows) scrollOffset = clampedIdx - maxRows + 1;
        const page = list.slice(scrollOffset, scrollOffset + maxRows);

        page.forEach((item, localIdx) => {
          const idx = scrollOffset + localIdx;
          const meta = TASK_STATUS_META[item.status] ?? TASK_STATUS_META.pending;
          const ownerTag = item.owner && item.owner !== "main" ? t.fg("mdLink", ` @${item.owner}`) : "";
          const left = `${t.fg(meta.tone, meta.icon)} ${t.fg("dim", item.id)} ${item.title}${ownerTag}`;
          const deps = item.blockedBy?.length ? `${t.fg("warning", `前置:${item.blockedBy.join(",")}`)} ` : "";
          const right = `${deps}${t.fg(meta.tone, meta.label)}`;
          rowHits.push({ index: idx, y: 1 + bodyLines.length });
          bodyLines.push(overlay.renderActiveAnchorRow({
            text: left,
            rightText: right,
            selected: idx === clampedIdx,
            width: innerWidth,
            theme: t
          }));
        });

        const cur = list[clampedIdx];
        if (cur && (cur.acceptance || cur.evidence || cur.blockedBy?.length)) {
          bodyLines.push(overlay.fitOverlayWidth(t.fg("borderMuted", "─".repeat(innerWidth)), innerWidth));
          if (cur.blockedBy?.length) {
            bodyLines.push(overlay.fitOverlayWidth(t.fg("warning", `依赖前置: ${cur.blockedBy.join(", ")}`), innerWidth));
          }
          for (const line of acceptanceLines(cur.acceptance)) {
            bodyLines.push(overlay.fitOverlayWidth(view.truncateAnsiWidth(line,innerWidth),innerWidth));
          }
          if (cur.evidence) {
            bodyLines.push(overlay.fitOverlayWidth(view.truncateAnsiWidth(`${t.fg("muted", "备注")} ${cur.evidence}`, innerWidth), innerWidth));
          }
        }
      }

      return overlay.renderOverlayBox({
        width: safeWidth,
        title: "Equaxis 任务进度看板",
        subtitle: `会话 ${graph.sessionId}`,
        badge: `${counts.completed}/${counts.total} 已完成`,
        bodyLines,
        footerHint: "Tab/←→ 切分类 · ↑↓ 选任务 · R 刷新 · Q/Esc 关闭",
        theme: t
      });
    }
  };
}
