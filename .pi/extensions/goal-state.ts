import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { createGoalStore } from "../../src/goal-state.mjs";
import {
  appendProjectedCustomMessage,
  buildBeforeAgentStartMessageResult,
  extractTurnEndAnchors
} from "../../src/pi-kernel-adapter.mjs";
import { buildWakePlan, scheduledTaskCommand } from "../../src/wake-scheduler.mjs";

interface GoalStateConfig {
  enabled: boolean;
  rootDir: string;
  defaultQuota: { tokenBudget: number; windowHours: number };
  autoWake: { enabled: boolean; intervalMinutes: number; provider: string; model: string };
}

interface GoalStatus {
  activeGoalId: string | null;
  goalCount: number;
  active: {
    id: string;
    objective: string;
    openGates: Array<{ name: string; kind: string; question: string }>;
    todos: { open: number; claimed: number; done: number };
    evidenceCount: number;
    quota: { spent: number; budget: number; windowHours: number };
    completedAt: string | null;
  } | null;
  file: string;
}

interface GoalStore {
  load(): { schemaVersion: number; activeGoalId: string | null; goals: Record<string, unknown> };
  activateGoal(input: { id?: string; objective: string; quota?: { tokenBudget: number; windowHours: number } }): { id: string; objective: string };
  activeGoal(): { id: string; objective: string } | null;
  updateGoal(id: string, patch: { objective?: string; nextAction?: string }): unknown;
  setGate(id: string, name: string, input: { status?: string; resolution?: string; question?: string; kind?: string }): unknown;
  addTodo(id: string, input: { text: string }): { id: string; text: string };
  claimTodo(id: string, todoId: string, input: { owner?: string }): { ok: boolean; reason?: string; owner?: string };
  completeTodo(id: string, todoId: string, input?: { evidence?: string }): { ok: boolean; reason?: string };
  appendEvidence(id: string, input: { kind: string; detail: string; artifactPath?: string }): { id: string };
  spendTokens(id: string, tokens: number): { spent: number; budget: number; remaining: number };
  shouldRun(id: string): { eligible: boolean; reason: string; gate?: string; nextEligibleAt?: string | null; spent?: number; budget?: number };
  handoff(id: string, input: { to: string; note?: string }): { ok: boolean };
  recordFallback(id: string, input: { gate: string; note?: string }): { ok: boolean };
  completeGoal(id: string, input: { summary?: string }): { ok: boolean; openGates?: string[] };
  status(): GoalStatus;
}

function parseQuota(config: GoalStateConfig): { tokenBudget: number; windowHours: number } {
  const quota = config.defaultQuota ?? {};
  return {
    tokenBudget: Number(quota.tokenBudget) || 200000,
    windowHours: Number(quota.windowHours) || 24
  };
}

function activeOrThrow(store: GoalStore): { id: string; objective: string } {
  const active = store.activeGoal();
  if (!active) throw new Error("no active goal; activate one first (/equaxis-goal activate <id> <objective>)");
  return active;
}

/**
 * GoalState (huangruiteng/loopx minimal slice): durable goal registry +
 * active-goal state file reloaded at session start. The objective, gates,
 * todos with leases, evidence, quota and handoffs survive restarts as one
 * authoritative JSON packet; open gates block completion but non-dependent
 * lanes may continue with an audited fallback record.
 */
export default function equaxisGoalState(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({ cwd: process.cwd(), extensionId: "goal-state", pi });
  const ACTIVE_GOAL_CUSTOM_TYPE = "equaxis-active-goal";
  let config = services.config.goalState as GoalStateConfig;
  let store: GoalStore | null = null;
  let stopSettledListener: (() => void) | null = null;
  let needsGoalInject = true;

  function trace(ctx: ExtensionContext, event: string, data: Record<string, unknown> = {}): void {
    services.trace.record(ctx, event, data);
  }

  function ensureStore(): GoalStore {
    if (store) return store;
    store = createGoalStore({
      projectRoot: services.paths.workspace,
      rootDir: config.rootDir
    }) as GoalStore;
    return store;
  }

  let lastRecordedSessionTokens = 0;

  function buildActiveGoalText(): string | null {
    if (!config.enabled) return null;
    const current = ensureStore();
    const status = current.status();
    const active = status.active;
    if (!active || active.completedAt) return null;
    const full = current.activeGoal() as {
      nextAction?: string;
      priorityStack?: string[];
      nonGoals?: string[];
    } | null;
    const gates = active.openGates.length
      ? `Open gates: ${active.openGates.map((g) => `${g.name} (${g.kind})${g.question ? ` — ${g.question}` : ""}`).join(" | ")}`
      : "Open gates: none";
    const lines = [
      "<equaxis_active_goal>",
      `Goal [${active.id}]: ${active.objective}`,
      ...(full?.nextAction?.trim() ? [`Next action: ${full.nextAction.trim()}`] : []),
      ...(Array.isArray(full?.priorityStack) && full.priorityStack.length
        ? [`Priorities: ${full.priorityStack.slice(0, 3).join(" > ")}`]
        : []),
      ...(Array.isArray(full?.nonGoals) && full.nonGoals.length
        ? [`Non-goals: ${full.nonGoals.slice(0, 3).join("; ")}`]
        : []),
      gates,
      `Todos: ${active.todos.open} open / ${active.todos.claimed} claimed / ${active.todos.done} done · Evidence: ${active.evidenceCount} · Quota: ${active.quota.spent}/${active.quota.budget} tokens`,
      "</equaxis_active_goal>"
    ];
    return lines.join("\n");
  }

  pi.on("session_start", async (_event, ctx) => {
    // 切换工作区或禁用目标状态早退前先解绑旧监听器与 store，避免跨工作区串写证据
    stopSettledListener?.();
    stopSettledListener = null;
    store = null;
    lastRecordedSessionTokens = 0;
    services.configure(ctx.cwd);
    config = services.config.goalState as GoalStateConfig;
    if (!config.enabled) {
      needsGoalInject = false;
      return;
    }
    needsGoalInject = true;
    const current = ensureStore();
    const status = current.status();
    trace(ctx, "goal_state_loaded", {
      level: "debug",
      enabled: true,
      activeGoalId: status.activeGoalId,
      objective: status.active?.objective ?? null,
      openGates: status.active?.openGates.map((gate) => gate.name) ?? [],
      file: status.file
    });

    stopSettledListener = pi.events.on("subagent:settled", (data: unknown) => {
      try {
        const event = data as { id?: string; label?: string; status?: string; error?: string | null; evidence?: unknown } | null;
        if (!event?.id || !event?.label || !event?.status) return;
        const s = store ?? current;
        const active = s.activeGoal();
        if (!active) return;
        s.appendEvidence(active.id, {
          kind: "subagent",
          detail: `${event.label}: ${event.status}${event.status === "failed" && event.error ? ` (${event.error})` : ""}`,
          artifactPath: undefined
        });
        trace(ctx, "goal_subagent_evidence", { taskId: event.id, label: event.label, status: event.status });
      } catch {
        // catch-ok: 目标证据记录为尽力而为，失败绝不中断子代理执行流
      }
    });
  });

  pi.on("session_compact", () => {
    needsGoalInject = true;
  });

  // mid-turn 压缩后在本轮剩余步骤持续通过 context 投影补注 <equaxis_active_goal>，直到下次 before_agent_start 接棒清零
  pi.on("context", (event) => {
    if (!config.enabled || !needsGoalInject) return;
    const text = buildActiveGoalText();
    if (!text) return;
    const nextMessages = appendProjectedCustomMessage(event.messages, ACTIVE_GOAL_CUSTOM_TYPE, text);
    if (!nextMessages || nextMessages === event.messages) return;
    return { messages: nextMessages };
  });

  pi.on("before_agent_start", () => {
    if (!config.enabled || !needsGoalInject) return;
    needsGoalInject = false;
    const text = buildActiveGoalText();
    if (!text) return;
    // 通过 Pi 防腐适配层构造隐式动态消息，避免误用旧版 { systemPrompt } 击穿 KV Cache
    return buildBeforeAgentStartMessageResult(ACTIVE_GOAL_CUSTOM_TYPE, text);
  });

  pi.on("turn_end", async (event, ctx) => {
    if (!config.enabled) return;
    try {
      const current = ensureStore();
      const active = current.activeGoal();
      if (!active) return;
      // 经防腐层归一化 turn_end 锚点与用量，屏蔽上游字段变动与非数值脏数据
      const anchors = extractTurnEndAnchors(event);
      if (anchors.usage.turnTokens > 0) {
        current.spendTokens(active.id, anchors.usage.turnTokens);
        return;
      }
      const usageSummary = (ctx as { getSessionUsage?: () => { totalTokens?: number } } | undefined)?.getSessionUsage?.();
      const total = Number(usageSummary?.totalTokens ?? 0);
      if (Number.isFinite(total) && total > lastRecordedSessionTokens) {
        const delta = Math.round(total - lastRecordedSessionTokens);
        lastRecordedSessionTokens = total;
        if (delta > 0) current.spendTokens(active.id, delta);
      }
    } catch {
      // catch-ok: 自动记账目标配额属于尽力而为，不阻断主会话结算
    }
  });

  pi.on("session_shutdown", () => {
    stopSettledListener?.();
    stopSettledListener = null;
    store = null;
    lastRecordedSessionTokens = 0;
    needsGoalInject = true;
  });

  pi.registerTool({
    name: "goal_status",
    label: "Goal Status",
    defaultActive: false,
    description:
      "Show and resume the durable active goal at the start of a long task: objective, open gates (blocked until satisfied; record evidence with /equaxis-goal evidence), todo counts, quota spent, evidence count, and completion state.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params): Promise<AgentToolResult<{ enabled: boolean; status: GoalStatus | null }>> {
      if (!config.enabled) {
        return { content: [{ type: "text", text: "Goal state is disabled (.equaxis/equaxis.json goalState.enabled)." }], details: { enabled: false, status: null } };
      }
      const status = ensureStore().status();
      const active = status.active;
      const text = active
        ? `Active goal: ${active.objective}\nGates: ${active.openGates.length ? active.openGates.map((gate) => `${gate.name} (${gate.kind}): ${gate.question}`).join(" | ") : "none open"}\nTodos: ${active.todos.open} open / ${active.todos.claimed} claimed / ${active.todos.done} done\nQuota: ${active.quota.spent}/${active.quota.budget} tokens (${active.quota.windowHours}h window)\nEvidence: ${active.evidenceCount}\nCompleted: ${active.completedAt ?? "no"}`
        : "No active goal. Create one with /equaxis-goal activate <id> <objective>.";
      return {
        content: [{ type: "text", text }],
        details: { enabled: true, status }
      };
    }
  });

  // 惰性 goal_manage 工具（严格 defaultActive: false 且无 promptSnippet/promptGuidelines，保护 KV Prefix Cache）
  pi.registerTool({
    name: "goal_manage",
    label: "Goal Manage",
    defaultActive: false,
    description:
      "Create, update, record evidence, manage todos/gates/handoff, or complete the durable project goal in goal-state.json.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("activate"),
        Type.Literal("update"),
        Type.Literal("gate"),
        Type.Literal("add_todo"),
        Type.Literal("claim_todo"),
        Type.Literal("complete_todo"),
        Type.Literal("evidence"),
        Type.Literal("handoff"),
        Type.Literal("complete")
      ]),
      id: Type.Optional(Type.String({ description: "Goal ID (optional; defaults to active goal or auto-generated on activate)" })),
      objective: Type.Optional(Type.String({ description: "Goal objective text" })),
      nextAction: Type.Optional(Type.String({ description: "Next actionable step for resume/handoff" })),
      gateName: Type.Optional(Type.String({ description: "Gate name (for action=gate)" })),
      gateStatus: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("satisfied"), Type.Literal("blocked")])),
      question: Type.Optional(Type.String({ description: "Gate question or resolution detail" })),
      todoId: Type.Optional(Type.String({ description: "Todo ID (for claim_todo / complete_todo)" })),
      text: Type.Optional(Type.String({ description: "Todo text / evidence detail / completion summary / handoff note" })),
      kind: Type.Optional(Type.String({ description: "Evidence kind (e.g. test, review, benchmark) or gate kind" })),
      owner: Type.Optional(Type.String({ description: "Owner / handoff recipient" })),
      artifactPath: Type.Optional(Type.String({ description: "Optional artifact path for evidence" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
      if (!config.enabled) {
        return {
          content: [{ type: "text", text: "Goal state is disabled (.equaxis/equaxis.json goalState.enabled)." }],
          details: { enabled: false, ok: false }
        };
      }
      const current = ensureStore();
      const targetId = () => {
        if (typeof params.id === "string" && params.id.trim()) return params.id.trim();
        return activeOrThrow(current).id;
      };
      let out: unknown;
      switch (params.action) {
        case "activate": {
          const obj = String(params.objective ?? params.text ?? "").trim();
          if (!obj) throw new Error("activate requires objective");
          out = current.activateGoal({ id: params.id, objective: obj, quota: parseQuota(config) });
          break;
        }
        case "update": {
          out = current.updateGoal(targetId(), {
            ...(params.objective ? { objective: params.objective } : {}),
            ...(params.nextAction !== undefined ? { nextAction: params.nextAction } : {})
          });
          break;
        }
        case "gate": {
          const name = String(params.gateName ?? "").trim();
          if (!name) throw new Error("gate requires gateName");
          const status = params.gateStatus ?? "open";
          out = current.setGate(targetId(), name, {
            status,
            question: status === "open" ? (params.question ?? params.text ?? "") : "",
            resolution: status !== "open" ? (params.question ?? params.text ?? "") : "",
            ...(params.kind ? { kind: params.kind } : {})
          });
          break;
        }
        case "add_todo": {
          out = current.addTodo(targetId(), { text: String(params.text ?? "").trim() });
          break;
        }
        case "claim_todo": {
          if (!params.todoId) throw new Error("claim_todo requires todoId");
          out = current.claimTodo(targetId(), params.todoId, { owner: params.owner || "agent" });
          break;
        }
        case "complete_todo": {
          if (!params.todoId) throw new Error("complete_todo requires todoId");
          out = current.completeTodo(targetId(), params.todoId, { evidence: params.text ?? "" });
          break;
        }
        case "evidence": {
          out = current.appendEvidence(targetId(), {
            kind: String(params.kind ?? "progress").trim() || "progress",
            detail: String(params.text ?? "").trim(),
            ...(params.artifactPath ? { artifactPath: params.artifactPath } : {})
          });
          break;
        }
        case "handoff": {
          out = current.handoff(targetId(), { to: String(params.owner ?? "next-session").trim(), note: params.text ?? "" });
          break;
        }
        case "complete": {
          out = current.completeGoal(targetId(), { summary: params.text ?? "" });
          break;
        }
      }
      if (ctx) trace(ctx, "goal_managed", { action: params.action });
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: true, action: params.action, result: out }, null, 2) }],
        details: { ok: true, action: params.action, result: out }
      };
    }
  });

  pi.registerCommand("equaxis-goal", {
    description:
      "Durable goal state: status | activate <id> <objective> | update <objective> | gate <name> <satisfy|block|open> [detail] | todo <text> | claim <todoId> | done <todoId> | evidence <kind> <detail> | spend <tokens> | should-run | wake | schedule | handoff <to> [note] | complete [summary]",
    handler: async (args, ctx) => {
      if (!config.enabled) {
        ctx.ui.notify("Goal state is disabled (.equaxis/equaxis.json goalState.enabled)", "info");
        return;
      }
      const current = ensureStore();
      const [subcommand, ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const active = (): { id: string; objective: string } => activeOrThrow(current);

      try {
        switch (subcommand ?? "status") {
          case "status": {
            const status = current.status();
            const goal = status.active;
            ctx.ui.notify(
              goal
                ? `Active goal: ${goal.objective}\nGates: ${goal.openGates.length ? goal.openGates.map((g) => `${g.name} (${g.kind})`).join(", ") : "none open"}\nTodos: ${goal.todos.open} open / ${goal.todos.claimed} claimed / ${goal.todos.done} done\nQuota: ${goal.quota.spent}/${goal.quota.budget}\nEvidence: ${goal.evidenceCount}`
                : "No active goal. /equaxis-goal activate <id> <objective>",
              "info"
            );
            return;
          }
          case "activate": {
            const id = rest[0] ?? "";
            const objective = rest.slice(1).join(" ") || id;
            if (!id) throw new Error("activate requires <id>");
            const goal = current.activateGoal({ id, objective, quota: parseQuota(config) });
            trace(ctx, "goal_activated", { goalId: goal.id, objective: goal.objective });
            ctx.ui.notify(`Goal activated: ${goal.id} — ${goal.objective}`, "info");
            return;
          }
          case "update": {
            const objective = rest.join(" ");
            if (!objective) throw new Error("update requires an objective");
            const goal = active();
            current.updateGoal(goal.id, { objective });
            trace(ctx, "goal_updated", { goalId: goal.id, objective });
            ctx.ui.notify(`Goal updated: ${objective}`, "info");
            return;
          }
          case "gate": {
            const [name, status, ...detail] = rest;
            if (!name || !status) throw new Error("gate requires <name> <satisfy|block|open> [detail]");
            if (!["satisfy", "block", "open"].includes(status)) throw new Error("gate status must be satisfy, block, or open");
            const goal = active();
            const gate = current.setGate(goal.id, name, {
              status: status === "open" ? "open" : status === "satisfy" ? "satisfied" : "blocked",
              resolution: status === "open" ? "" : detail.join(" "),
              question: status === "open" ? detail.join(" ") : ""
            }) as { name: string; kind: string; status: string };
            trace(ctx, "goal_gate_resolved", { goalId: goal.id, gate: gate.name, status: gate.status });
            ctx.ui.notify(`Gate ${gate.name} (${gate.kind}) → ${gate.status}`, "info");
            return;
          }
          case "todo": {
            const text = rest.join(" ");
            if (!text) throw new Error("todo requires text");
            const goal = active();
            const todo = current.addTodo(goal.id, { text });
            ctx.ui.notify(`Todo added: ${todo.id} — ${text}`, "info");
            return;
          }
          case "claim": {
            const todoId = rest[0] ?? "";
            if (!todoId) throw new Error("claim requires <todoId>");
            const goal = active();
            const result = current.claimTodo(goal.id, todoId, { owner: "agent" });
            if (!result.ok) throw new Error(`cannot claim ${todoId}: ${result.reason}${result.owner ? ` (leased by ${result.owner})` : ""}`);
            ctx.ui.notify(`Claimed ${todoId}`, "info");
            return;
          }
          case "done": {
            const todoId = rest[0] ?? "";
            if (!todoId) throw new Error("done requires <todoId>");
            const goal = active();
            const result = current.completeTodo(goal.id, todoId);
            if (!result.ok) throw new Error(`cannot complete ${todoId}: ${result.reason}`);
            ctx.ui.notify(`Todo completed: ${todoId}`, "info");
            return;
          }
          case "evidence": {
            const [kind, ...detail] = rest;
            if (!kind || !detail.length) throw new Error("evidence requires <kind> <detail>");
            const goal = active();
            const record = current.appendEvidence(goal.id, { kind, detail: detail.join(" ") });
            trace(ctx, "goal_evidence", { goalId: goal.id, kind, evidenceId: record.id });
            ctx.ui.notify(`Evidence recorded: ${record.id} (${kind})`, "info");
            return;
          }
          case "spend": {
            const tokens = Number(rest[0]);
            if (!Number.isFinite(tokens) || tokens < 0) throw new Error("spend requires a non-negative token count");
            const goal = active();
            const accounting = current.spendTokens(goal.id, tokens);
            ctx.ui.notify(`Quota spent: ${accounting.spent}/${accounting.budget} (${accounting.remaining} left)`, "info");
            return;
          }
          case "should-run": {
            const goal = active();
            const decision = current.shouldRun(goal.id);
            const detail = decision.reason === "gate_open"
              ? `blocked by gate ${decision.gate} (non-dependent lanes may continue)`
              : decision.reason === "quota_exhausted"
                ? `quota exhausted (${decision.spent}/${decision.budget}); next eligible ${decision.nextEligibleAt ?? "unknown"}`
                : `eligible (${decision.spent}/${decision.budget} spent)`;
            ctx.ui.notify(decision.eligible ? `Should run: yes — ${detail}` : `Should run: no — ${detail}`, decision.eligible ? "info" : "warning");
            return;
          }
          case "handoff": {
            const to = rest[0] ?? "";
            const note = rest.slice(1).join(" ");
            if (!to) throw new Error("handoff requires <to> [note]");
            const goal = active();
            current.handoff(goal.id, { to, note });
            trace(ctx, "goal_handoff", { goalId: goal.id, to });
            ctx.ui.notify(`Handoff recorded → ${to}`, "info");
            return;
          }
          case "complete": {
            const summary = rest.join(" ");
            const goal = active();
            const result = current.completeGoal(goal.id, { summary });
            if (!result.ok) throw new Error(`cannot complete: open gates ${(result.openGates ?? []).join(", ")}`);
            trace(ctx, "goal_completed", { goalId: goal.id, summary });
            ctx.ui.notify("Goal completed", "info");
            return;
          }
          case "wake": {
            const goal = current.activeGoal();
            const plan = buildWakePlan({ goal, config });
            const detail = plan.eligible
              ? `eligible (${plan.spent}/${plan.budget} spent)${plan.nextAction ? `\nNext action: ${plan.nextAction}` : ""}${plan.wouldRun ? "\nAuto-wake: ENABLED — scheduled probe will launch a session" : "\nAuto-wake: disabled (goalState.autoWake.enabled=false) or no nextAction"}`
              : plan.reason === "gate_open"
                ? `blocked by gate ${plan.gate} (non-dependent lanes may continue)`
                : plan.reason === "quota_exhausted"
                  ? `quota exhausted (${plan.spent}/${plan.budget}); next eligible ${plan.nextEligibleAt ?? "unknown"}`
                  : plan.reason;
            ctx.ui.notify(plan.eligible ? `Wake: should run — ${detail}` : `Wake: should not run — ${detail}`, plan.eligible ? "info" : "warning");
            return;
          }
          case "schedule": {
            const command = scheduledTaskCommand({ projectRoot: services.paths.workspace, intervalMinutes: config.autoWake?.intervalMinutes ?? 30 });
            const removeHint = process.platform === "win32"
              ? 'schtasks /Delete /TN "EquaxisWake" /F'
              : "systemctl --user disable --now equaxiswake.timer";
            ctx.ui.notify(`Register the wake cadence${process.platform === "win32" ? " in an admin shell" : " (systemd user timer)"}:\n\n${command}\n\nRemove with:\n${removeHint}`, "info");
            return;
          }
          default:
            throw new Error(`unknown subcommand: ${subcommand}`);
        }
      } catch (error) {
        ctx.ui.notify(`equaxis-goal: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    }
  });
}
