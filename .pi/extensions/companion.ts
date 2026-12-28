import path from "node:path";
import fs from "node:fs";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CompanionStore } from "../../src/companion-store.mjs";
import { parseDurationMs } from "../../src/duration.mjs";
import { probeSandboxEnvironments } from "#sandbox/probe";
import { applyTemplate, buildTemplate, formatTemplateReport, parseTemplate } from "../../src/companion-templates.mjs";
import { listPendingApprovals, readApprovalDecision, writeApprovalDecision } from "../../src/approval-queue.mjs";
import { artifactDiff, buildTaskPatch, readManifest, revertTask } from "../../src/companion-artifacts.mjs";
import { loadEquaxisConfigLayers } from "../../src/equaxis-config.mjs";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import {
  findEquaxisProjectRoot,
  listProjectCompanionCandidateDirs,
  resolveProjectCompanionDir
} from "#protocol/equaxis-paths";

const BACKEND_TIERS = [
  { id: "directory", tier: "host" },
  { id: "bwrap", tier: "os-sandbox" },
  { id: "container", tier: "container" },
  { id: "ssh", tier: "ssh" }
] as const;

async function listBackends() {
  const probe = await probeSandboxEnvironments();
  return BACKEND_TIERS.map(({ id, tier }) => {
    const info = probe.byTier?.[tier];
    return {
      id,
      available: Boolean(info?.available),
      isolation: info?.kernelIsolated ? "kernel" : (id === "directory" ? "none" : "process"),
      detail: String(info?.detail ?? "unavailable")
    };
  });
}

/**
 * Companion extension — persistent AI teammates inside an Equaxis session.
 *
 * M0 scope: the session is a *client* of the companion data plane. Tools
 * create teammates, submit tasks and inspect status; the actual teammate
 * turns run in the headless worker (`node scripts/companion.mjs worker`),
 * each as an isolated Pi subprocess in the teammate's own workspace.
 */

function findProjectRoot(start: string): string {
  return findEquaxisProjectRoot(start, { fallbackRoot: start });
}

function openStore(cwd: string): CompanionStore {
  const projectRoot = findProjectRoot(cwd);
  const primary = resolveProjectCompanionDir(projectRoot);
  if (fs.existsSync(primary)) return CompanionStore.open(primary, { recoverRunning: false });
  for (const cand of listProjectCompanionCandidateDirs(projectRoot)) {
    if (fs.existsSync(path.join(cand, "teammates.json"))) {
      return CompanionStore.open(cand, { recoverRunning: false });
    }
  }
  return CompanionStore.open(primary, { recoverRunning: false });
}

function findTaskByIdOrPrefix(store: CompanionStore, rawId: string | undefined): { task: TaskRecord | null; error?: string } {
  const needle = String(rawId ?? "").trim();
  if (!needle) return { task: null, error: "Task id or prefix is required." };
  const exact = store.getTask(needle) as TaskRecord | null;
  if (exact) return { task: exact };
  const tasks = store.listTasks({}) as TaskRecord[];
  const matches = tasks.filter((entry: TaskRecord) => entry.id.startsWith(needle));
  if (matches.length === 0) return { task: null, error: `No task matches "${needle}".` };
  if (matches.length > 1) return { task: null, error: `Ambiguous task prefix "${needle}" (${matches.length} matches).` };
  return { task: matches[0] };
}

interface TeammateRecord {
  id: string;
  name: string;
  persona: string;
  workspace: string;
  model: string | null;
  budgetUsd?: number | null;
  hiredBy?: string | null;
  stats: { completed: number; failed: number };
}

interface TaskRecord {
  id: string;
  teammateId: string;
  instruction: string;
  status: string;
  result?: string | null;
  error?: string | null;
}

interface RoutineRecord {
  id: string;
  teammate: string;
  instruction: string;
  everyMs: number;
  lastRunAt?: string | null;
}

interface CredentialRecord {
  id: string;
  teammate: string;
  label?: string;
  revokedAt?: string | null;
  expiresAt?: string | null;
}

interface ApprovalRequestRecord {
  requestId: string;
  toolName: string;
  reason: string;
  summary?: string;
  ageMs?: number;
}

interface ArtifactHunk {
  type: string;
  text: string;
}

interface ArtifactEntry {
  path: string;
  size: number;
}

interface TopologyNode {
  name: string;
  hiredBy?: string | null;
  spendUsd?: number;
  budgetUsd?: number | null;
  activeTasks?: number;
  pendingTasks?: number;
}

interface TopologyEdge {
  from: string;
  to: string;
  kind: string;
  count: number;
}

interface FeedEntry {
  at?: string;
  kind?: string;
  teammate?: string;
}

interface TeammateSummary {
  name: string;
  persona: string;
  workspace: string;
  model: string | null;
  budgetUsd: number | null;
  hiredBy: string | null;
  stats: { completed: number; failed: number };
}

type ToolReturn = Promise<AgentToolResult<Record<string, unknown>>>;

function summarize(teammate: {
  name: string;
  persona: string;
  workspace: string;
  model: string | null;
  budgetUsd?: number | null;
  hiredBy?: string | null;
  stats: { completed: number; failed: number };
}): TeammateSummary {
  return {
    name: teammate.name,
    persona: teammate.persona,
    workspace: teammate.workspace,
    model: teammate.model,
    budgetUsd: teammate.budgetUsd ?? null,
    hiredBy: teammate.hiredBy ?? null,
    stats: teammate.stats
  };
}

/** Stable detail shapes: the tool contract requires one shape per tool. */
function credDetails(patch: Partial<{ ok: boolean; credentialId: string | null; expiresAt: string | null; credentials: number; expiring: number }>) {
  return { ok: false, credentialId: null, expiresAt: null, credentials: 0, expiring: 0, ...patch };
}

function approvalDetails(patch: Partial<{ ok: boolean; requestId: string | null; pending: number; blocked: boolean; cancelled: boolean; reason: string }>) {
  return { ok: false, requestId: null, pending: 0, ...patch };
}

function patchDetails(patch: Partial<{ ok: boolean; taskId: string | null; skipped: number; patchChars: number }>) {
  return { ok: false, taskId: null as string | null, skipped: 0, patchChars: 0, ...patch };
}

function revertDetails(patch: Partial<{ ok: boolean; conflict: boolean; taskId: string | null; restored: number; removed: number; skipped: number }>) {
  return { ok: false, conflict: false, taskId: null as string | null, restored: 0, removed: 0, skipped: 0, ...patch };
}

function topologyDetails(patch: Partial<{ ok: boolean; nodes: number; edges: number; delegations: number; hires: number }>) {
  return { ok: false, nodes: 0, edges: 0, delegations: 0, hires: 0, ...patch };
}

function parseBudgetInput(raw: string): number | null {
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized === "off" || normalized === "none" || normalized === "null" || normalized === "clear") {
    return null;
  }
  const value = Number(normalized);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`invalid budget "${raw}" (use a non-negative USD number or "off")`);
  }
  return value;
}

export default function companionExtension(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({ cwd: process.cwd(), extensionId: "companion", pi });

  function resolveCwd(ctx?: Pick<ExtensionContext, "cwd">): string {
    if (ctx?.cwd && path.resolve(ctx.cwd) !== services.cwd) {
      services.configure(ctx.cwd);
    }
    return ctx?.cwd || services.cwd;
  }

  pi.on("session_start", (_event, ctx) => {
    resolveCwd(ctx);
  });

  function notify(ctx: ExtensionContext, text: string): void {
    ctx.ui.notify(text, "info");
  }

  pi.registerTool({
    name: "companion_create_teammate",
    label: "Create Teammate", defaultActive: false,
    description: "Create or update a persistent named AI teammate (kebab-case) with its own persona, workspace and optional model. Teammates execute asynchronously through the companion worker and outlive this session.",
    parameters: Type.Object({
      name: Type.String({ minLength: 1, description: "Kebab-case teammate name" }),
      persona: Type.Optional(Type.String({ description: "Who this teammate is and how it should work" })),
      workspace: Type.Optional(Type.String({ description: "Workspace directory name (project-relative, default: the teammate name)" })),
      model: Type.Optional(Type.String({ description: "Optional model id the worker should use" })),
      budgetUsd: Type.Optional(Type.Number({ minimum: 0, description: "Optional USD spend budget cap for this teammate" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): ToolReturn {
      const store = openStore(resolveCwd(ctx));
      const existing = store.getTeammate(params.name);
      const teammate = existing
        ? store.updateTeammate(params.name, params)
        : store.createTeammate(params);
      return {
        content: [{ type: "text", text: existing ? `Updated teammate @${teammate.name}.` : `Created teammate @${teammate.name} with workspace "${teammate.workspace}".` }],
        details: { created: !existing, teammate: summarize(teammate) }
      };
    }
  });

  pi.registerTool({
    name: "companion_list_teammates",
    label: "List Teammates", defaultActive: false,
    description: "List the persistent AI teammates with their task stats.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx): ToolReturn {
      const store = openStore(resolveCwd(ctx));
      const teammates = store.listTeammates() as TeammateRecord[];
      if (!teammates.length) {
        return { content: [{ type: "text", text: "No teammates yet. Create one with companion_create_teammate." }], details: { teammates: [] } };
      }
      const lines = teammates.map((t: TeammateRecord) => `@${t.name}${t.model ? ` (${t.model})` : ""} — ${t.stats.completed} done, ${t.stats.failed} failed${t.persona ? ` — ${t.persona.slice(0, 100)}` : ""}`);
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { teammates: teammates.map(summarize) }
      };
    }
  });

  pi.registerTool({
    name: "companion_submit_task",
    label: "Submit Teammate Task", defaultActive: false,
    description: "Queue a task for a teammate. The companion worker picks it up FIFO and runs it in the teammate's workspace; the result lands in the notification feed.",
    parameters: Type.Object({
      teammate: Type.String({ minLength: 1, description: "Teammate name" }),
      instruction: Type.String({ minLength: 1, description: "What the teammate should do (one task)" })
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): ToolReturn {
      const store = openStore(resolveCwd(ctx));
      let task: TaskRecord;
      try {
        task = store.enqueue(params.teammate, params.instruction) as TaskRecord;
      } catch (error) {
        return { content: [{ type: "text", text: String((error as Error).message) }], details: { queued: false, taskId: null, teammate: params.teammate } };
      }
      return {
        content: [{ type: "text", text: `Queued task ${task.id.slice(0, 8)} for @${params.teammate}. It runs when the companion worker is active (node scripts/companion.mjs worker).` }],
        details: { queued: true, taskId: task.id, teammate: params.teammate }
      };
    }
  });

  pi.registerTool({
    name: "companion_send_message",
    label: "Send Teammate Message", defaultActive: false,
    description: "Leave a message in a teammate's inbox. The teammate reads unread messages at the start of their next task.",
    parameters: Type.Object({
      teammate: Type.String({ minLength: 1, description: "Teammate name" }),
      text: Type.String({ minLength: 1, description: "Message body" })
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): ToolReturn {
      const store = openStore(resolveCwd(ctx));
      try {
        store.sendMessage({ from: "human", to: params.teammate, text: params.text });
      } catch (error) {
        return { content: [{ type: "text", text: String((error as Error).message) }], details: { delivered: false, teammate: params.teammate } };
      }
      return {
        content: [{ type: "text", text: `Message delivered to @${params.teammate}; it will be read on their next task.` }],
        details: { delivered: true, teammate: params.teammate }
      };
    }
  });

  pi.registerTool({
    name: "companion_task_status",
    label: "Companion Task Status", defaultActive: false,
    description: "Show the companion task queue: pending, running, and recent finished tasks with results.",
    parameters: Type.Object({
      teammate: Type.Optional(Type.String({ description: "Filter by teammate name" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): ToolReturn {
      const store = openStore(resolveCwd(ctx));
      const teammate = params.teammate ? store.getTeammate(params.teammate) : null;
      if (params.teammate && !teammate) {
        return { content: [{ type: "text", text: `Teammate "${params.teammate}" not found.` }], details: { found: false, active: [], recent: [] } };
      }
      const tasks = store.listTasks(teammate ? { teammateId: teammate.id } : {}) as TaskRecord[];
      const active = tasks.filter((t: TaskRecord) => t.status === "pending" || t.status === "running");
      const recent = tasks.filter((t: TaskRecord) => t.status === "done" || t.status === "failed").slice(-5);
      const lines: string[] = [];
      if (active.length) {
        lines.push(`Active (${active.length}):`);
        for (const task of active) lines.push(`  [${task.status}] ${task.id.slice(0, 8)} — ${task.instruction.slice(0, 80)}`);
      } else {
        lines.push("Queue is empty.");
      }
      if (recent.length) {
        lines.push("Recent:");
        for (const task of recent) lines.push(`  [${task.status}] ${task.id.slice(0, 8)} — ${String(task.result ?? task.error ?? "").slice(0, 120)}`);
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          found: true,
          active: active.map((t: TaskRecord) => ({ id: t.id, status: t.status })),
          recent: recent.map((t: TaskRecord) => ({ id: t.id, status: t.status }))
        }
      };
    }
  });

  pi.registerTool({
    name: "companion_logs",
    label: "Teammate Task Log", defaultActive: false,
    description: "Tail the live JSON-mode subprocess stream log of a companion task (useful when a queued task looks stuck or failed).",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Task id or unambiguous prefix" }),
      lines: Type.Optional(Type.Number({ description: "How many trailing lines (default 80)" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): ToolReturn {
      const store = openStore(resolveCwd(ctx));
      const { task, error } = findTaskByIdOrPrefix(store, params.taskId);
      if (!task) return { content: [{ type: "text", text: error ?? `No task matches "${params.taskId}".` }], details: { found: false } };
      const tail = store.readTaskLog(task.id, { lines: params.lines ?? 80 });
      if (!tail.exists) return { content: [{ type: "text", text: `No log for ${task.id.slice(0, 8)} (status: ${task.status}).` }], details: { found: false, taskId: task.id } };
      return {
        content: [{ type: "text", text: `${task.id.slice(0, 8)} (${task.status})\n${tail.lines.join("\n")}` }],
        details: { found: true, taskId: task.id, truncated: tail.truncated }
      };
    }
  });

  pi.registerTool({
    name: "companion_artifacts",
    label: "Task Artifacts", defaultActive: false,
    description: "List the actual files a companion task changed in its workspace (verify deliverables rather than trusting summaries) and optionally show per-file diff.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Task id or prefix" }),
      path: Type.Optional(Type.String({ description: "Show the diff for this changed file" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): ToolReturn {
      const cwd = resolveCwd(ctx);
      const root = findProjectRoot(cwd);
      const store = openStore(cwd);
      const { task, error } = findTaskByIdOrPrefix(store, params.taskId);
      if (!task) return { content: [{ type: "text", text: error ?? `No task matches "${params.taskId}".` }], details: { found: false } };
      const manifest = readManifest(store.rootDir, task.id);
      if (!manifest) return { content: [{ type: "text", text: `Task ${task.id.slice(0, 8)} has no artifact manifest (it may predate artifact capture).` }], details: { found: false, taskId: task.id } };

      if (params.path) {
        const teammate = (store.teammates as TeammateRecord[]).find((entry: TeammateRecord) => entry.id === task.teammateId);
        const workspace = teammate ? store.teammateDirectory(teammate, root) : manifest.workspace;
        const diff = artifactDiff({ rootDir: store.rootDir, taskId: task.id, workspace, relPath: params.path });
        if (!diff.ok) return { content: [{ type: "text", text: `Cannot diff ${params.path}: ${diff.error}` }], details: { found: false, taskId: task.id } };
        const text = ((diff.hunks ?? []) as ArtifactHunk[]).map((hunk: ArtifactHunk) => `${hunk.type === "added" ? "+" : hunk.type === "removed" ? "-" : " "} ${hunk.text}`).join("\n");
        return { content: [{ type: "text", text: `${diff.mode}: ${params.path}\n${text}` }], details: { found: true, taskId: task.id, mode: diff.mode } };
      }

      const line = (kind: string, entry: ArtifactEntry) => `  ${kind.padEnd(8)} ${entry.path} (${entry.size}B)`;
      const body = [
        `${manifest.counts.added} added, ${manifest.counts.modified} modified, ${manifest.counts.deleted} deleted`,
        ...(manifest.added as ArtifactEntry[]).map((entry: ArtifactEntry) => line("added", entry)),
        ...(manifest.modified as ArtifactEntry[]).map((entry: ArtifactEntry) => line("modified", entry)),
        ...(manifest.deleted as ArtifactEntry[]).map((entry: ArtifactEntry) => line("deleted", entry))
      ].join("\n");
      return { content: [{ type: "text", text: body }], details: { found: true, taskId: task.id, counts: manifest.counts } };
    }
  });

  pi.registerTool({
    name: "companion_routines",
    label: "Teammate Routines", defaultActive: false,
    description: "Manage scheduled teammate tasks: action=list, add (teammate + every + instruction), remove (routine id).",
    parameters: Type.Object({
      action: Type.String({ description: "list | add | remove" }),
      teammate: Type.Optional(Type.String({ description: "Teammate name (for add)" })),
      every: Type.Optional(Type.String({ description: "Interval such as 30m, 2h, 1d (for add)" })),
      instruction: Type.Optional(Type.String({ description: "What to run each time (for add)" })),
      routineId: Type.Optional(Type.String({ description: "Routine id or prefix (for remove)" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): ToolReturn {
      const store = openStore(resolveCwd(ctx));
      const action = String(params.action ?? "list").toLowerCase();
      try {
        if (action === "add") {
          if (!params.teammate || !params.instruction || !params.every) {
            return { content: [{ type: "text", text: "add requires teammate, every and instruction." }], details: { ok: false } };
          }
          const everyMs = parseDurationMs(String(params.every));
          if (!Number.isFinite(everyMs)) return { content: [{ type: "text", text: `Cannot parse interval "${params.every}" (use 30m, 2h, 1d).` }], details: { ok: false } };
          const routine = store.addRoutine({ teammate: params.teammate, instruction: params.instruction, everyMs }) as RoutineRecord;
          return { content: [{ type: "text", text: `Routine ${routine.id.slice(0, 8)} for @${routine.teammate} every ${params.every}.` }], details: { ok: true, routineId: routine.id } };
        }
        if (action === "remove") {
          const removed = store.removeRoutine(String(params.routineId ?? "")) as RoutineRecord;
          return { content: [{ type: "text", text: `Removed routine ${removed.id.slice(0, 8)}.` }], details: { ok: true, routineId: removed.id } };
        }
        const routines = store.listRoutines() as RoutineRecord[];
        if (!routines.length) return { content: [{ type: "text", text: "No routines." }], details: { ok: true, routines: [] } };
        const text = routines
          .map((routine: RoutineRecord) => {
            const next = routine.lastRunAt ? new Date(Date.parse(routine.lastRunAt) + routine.everyMs).toISOString() : "due now";
            return `${routine.id.slice(0, 8)} @${routine.teammate} every ${Math.round(routine.everyMs / 60000)}m next: ${next} — ${routine.instruction.slice(0, 60)}`;
          })
          .join("\n");
        return { content: [{ type: "text", text }], details: { ok: true, routines: routines.length } };
      } catch (error) {
        return { content: [{ type: "text", text: `companion_routines: ${(error as Error).message}` }], details: { ok: false } };
      }
    }
  });

  pi.registerTool({
    name: "companion_credentials",
    label: "Teammate Credentials", defaultActive: false,
    description: "Manage scoped teammate credentials (may only queue tasks for its own teammate; secret shown once): action=list, issue (teammate, optional ttl/label), rotate (id, optional ttl), revoke (id).",
    parameters: Type.Object({
      action: Type.String({ description: "list | issue | rotate | revoke" }),
      teammate: Type.Optional(Type.String({ description: "Teammate name (for issue)" })),
      credentialId: Type.Optional(Type.String({ description: "Credential id or prefix (rotate/revoke)" })),
      ttl: Type.Optional(Type.String({ description: "Optional lifetime such as 30d (issue/rotate)" })),
      label: Type.Optional(Type.String({ description: "Optional label (issue)" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): ToolReturn {
      const store = openStore(resolveCwd(ctx));
      const action = String(params.action ?? "list").toLowerCase();
      const ttlMs: number | null = params.ttl ? parseDurationMs(String(params.ttl)) : null;
      if (params.ttl && (ttlMs === null || !Number.isFinite(ttlMs))) return { content: [{ type: "text", text: `Cannot parse ttl "${params.ttl}".` }], details: credDetails({ ok: false }) };
      try {
        if (action === "issue") {
          if (!params.teammate) return { content: [{ type: "text", text: "issue requires a teammate." }], details: credDetails({ ok: false }) };
          const issueFn = store.issueTeammateCredential.bind(store) as unknown as (
            name: string,
            opts: { label?: string; ttlMs?: number | null }
          ) => { credential: CredentialRecord; mint: string };
          const { credential, mint } = issueFn(params.teammate, { label: params.label ?? "", ttlMs });
          return {
            content: [{ type: "text", text: `Credential ${credential.id.slice(0, 8)} for @${credential.teammate}.\nThis value is shown once:\n${mint}` }],
            details: credDetails({ ok: true, credentialId: credential.id, expiresAt: credential.expiresAt ?? null })
          };
        }
        if (action === "rotate") {
          const rotateFn = store.rotateCredential.bind(store) as unknown as (
            id: string,
            opts: { ttlMs?: number | null }
          ) => { previous: CredentialRecord; credential: CredentialRecord; mint: string };
          const result = rotateFn(String(params.credentialId ?? ""), { ttlMs });
          return {
            content: [{ type: "text", text: `Rotated ${result.previous.id.slice(0, 8)} → ${result.credential.id.slice(0, 8)} (@${result.credential.teammate}).\nNew value (shown once):\n${result.mint}` }],
            details: credDetails({ ok: true, credentialId: result.credential.id })
          };
        }
        if (action === "revoke") {
          const record = store.revokeCredential(String(params.credentialId ?? "")) as CredentialRecord;
          return { content: [{ type: "text", text: `Revoked ${record.id.slice(0, 8)} (@${record.teammate}).` }], details: credDetails({ ok: true, credentialId: record.id }) };
        }
        const credentials = store.listCredentials() as CredentialRecord[];
        if (!credentials.length) return { content: [{ type: "text", text: "No scoped credentials." }], details: credDetails({ ok: true }) };
        const text = credentials
          .map((entry: CredentialRecord) => `${entry.id.slice(0, 8)} @${entry.teammate}${entry.label ? ` (${entry.label})` : ""} ${entry.revokedAt ? `revoked ${entry.revokedAt.slice(0, 10)}` : entry.expiresAt ? `expires ${entry.expiresAt.slice(0, 10)}` : "no expiry"}`)
          .join("\n");
        const expiring = store.expiringCredentials() as CredentialRecord[];
        return {
          content: [{ type: "text", text: expiring.length ? `${text}\n\n${expiring.length} expired or expiring within 7 days.` : text }],
          details: credDetails({ ok: true, credentials: credentials.length, expiring: expiring.length })
        };
      } catch (error) {
        return { content: [{ type: "text", text: `companion_credentials: ${(error as Error).message}` }], details: credDetails({ ok: false }) };
      }
    }
  });

  pi.registerTool({
    name: "companion_approvals",
    label: "Teammate Approvals", defaultActive: false,
    description: "Inspect or decide high-risk actions a headless teammate is waiting on (parked until human decides or expires; review reason and summary carefully): action=list | approve | deny.",
    parameters: Type.Object({
      action: Type.String({ description: "list | approve | deny" }),
      requestId: Type.Optional(Type.String({ description: "Approval request id (approve/deny)" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): ToolReturn {
      const root = findProjectRoot(resolveCwd(ctx));
      let traceDir = ".equaxis/runtime";
      try {
        traceDir = loadEquaxisConfigLayers(root).effective?.reliability?.traceDir ?? traceDir;
      } catch {
        // catch-ok: 项目配置不可读时保持默认 .equaxis/runtime 路径
      }
      const action = String(params.action ?? "list").toLowerCase();
      if (action === "approve" || action === "deny") {
        if (!params.requestId) return { content: [{ type: "text", text: `${action} requires requestId.` }], details: approvalDetails({ ok: false }) };
        // 人类交互审批强校验：严禁无头子代理或自动上下文通过工具调用静默篡改审批决策队列
        if (!ctx?.hasUI || typeof ctx?.ui?.confirm !== "function") {
          return {
            content: [{ type: "text", text: `Refused to ${action} ${params.requestId}: interactive human UI confirmation is required.` }],
            details: approvalDetails({ ok: false, blocked: true, reason: "human_confirmation_required", requestId: String(params.requestId) })
          };
        }
        const humanConfirmed = await ctx.ui.confirm(
          `Companion approval: ${action}`,
          `Confirm human decision "${action}" for request ${String(params.requestId)}?`
        );
        if (!humanConfirmed) {
          return {
            content: [{ type: "text", text: `Cancelled ${action} for ${params.requestId}.` }],
            details: approvalDetails({ ok: false, cancelled: true, requestId: String(params.requestId) })
          };
        }
        writeApprovalDecision(root, traceDir, String(params.requestId), action === "approve" ? "approve" : "deny");
        return { content: [{ type: "text", text: `${action}d ${params.requestId}.` }], details: approvalDetails({ ok: true, requestId: String(params.requestId) }) };
      }
      const pending = listPendingApprovals(root, traceDir) as ApprovalRequestRecord[];
      if (!pending.length) return { content: [{ type: "text", text: "Nothing waiting for approval." }], details: approvalDetails({ ok: true }) };
      const text = pending
        .map((request: ApprovalRequestRecord) => `${request.requestId} ${request.toolName} — ${request.reason} (${Math.round((request.ageMs ?? 0) / 1000)}s ago)\n  ${String(request.summary ?? "").slice(0, 300)}`)
        .join("\n");
      return { content: [{ type: "text", text }], details: approvalDetails({ ok: true, pending: pending.length }) };
    }
  });

  pi.registerTool({
    name: "companion_backends",
    label: "Companion Backends", defaultActive: false,
    description: "Show which execution backends this host supports (directory/bwrap/container/ssh) and what auto would pick.",
    parameters: Type.Object({}),
    async execute(): ToolReturn {
      const backends = await listBackends();
      const text = backends
        .map((entry) => `${entry.available ? "\u2713" : "\u2717"} ${entry.id.padEnd(10)} ${entry.isolation.padEnd(28)} ${entry.detail}`)
        .join("\n");
      return { content: [{ type: "text", text }], details: { backends: backends.map((entry) => ({ id: entry.id, available: entry.available })) } };
    }
  });

  pi.registerTool({
    name: "companion_template",
    label: "Teammate Templates", defaultActive: false,
    description: "Export or import portable teammate templates: action=export (names) | import (json, optional rename).",
    parameters: Type.Object({
      action: Type.String({ description: "export | import" }),
      names: Type.Optional(Type.Array(Type.String(), { description: "Teammate names to export (default: all)" })),
      json: Type.Optional(Type.String({ description: "Template JSON to import" })),
      rename: Type.Optional(Type.String({ description: "Import under a new name" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): ToolReturn {
      const store = openStore(resolveCwd(ctx));
      try {
        if (String(params.action).toLowerCase() === "import") {
          if (!params.json) return { content: [{ type: "text", text: "import requires the template json." }], details: { ok: false } };
          const parsed = parseTemplate(String(params.json));
          const applyFn = applyTemplate as unknown as (
            store: CompanionStore,
            tpl: ReturnType<typeof parseTemplate>,
            opts: { rename?: string | null }
          ) => Record<string, unknown>;
          const report = applyFn(store, parsed, { rename: params.rename ?? null });
          return { content: [{ type: "text", text: formatTemplateReport(report) }], details: { ok: true, ...report } };
        }
        const buildFn = buildTemplate as unknown as (
          teammates: unknown[],
          opts: { names?: string[] | null }
        ) => { teammates: unknown[] };
        const template = buildFn(store.listTeammates(), { names: params.names ?? null });
        return { content: [{ type: "text", text: JSON.stringify(template, null, 2) }], details: { ok: true, teammates: template.teammates.length } };
      } catch (error) {
        return { content: [{ type: "text", text: `companion_template: ${(error as Error).message}` }], details: { ok: false } };
      }
    }
  });

  pi.registerTool({
    name: "companion_patch",
    label: "Task Patch", defaultActive: false,
    description: "Build a unified git-apply-able patch of the changes a companion task made in its workspace.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Task id or unambiguous prefix" })
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): ToolReturn {
      const cwd = resolveCwd(ctx);
      const store = openStore(cwd);
      const { task, error } = findTaskByIdOrPrefix(store, params.taskId);
      if (!task) {
        return { content: [{ type: "text", text: error ?? `No task matches "${params.taskId}".` }], details: patchDetails({ ok: false }) };
      }
      const root = findProjectRoot(cwd);
      const teammate = (store.teammates as TeammateRecord[]).find((entry: TeammateRecord) => entry.id === task.teammateId);
      const workspace = teammate ? store.teammateDirectory(teammate, root) : root;
      const result = buildTaskPatch({ rootDir: store.rootDir, taskId: task.id, workspace });
      if (!result.ok) {
        return {
          content: [{ type: "text", text: `Cannot build patch for ${task.id.slice(0, 8)}: ${result.error}` }],
          details: patchDetails({ ok: false, taskId: task.id })
        };
      }
      const skipped = (result.skipped ?? []) as Array<{ path: string; reason: string }>;
      const patchText = result.patch ?? "";
      const skippedNote = skipped.length
        ? `\n\nSkipped (${skipped.length}):\n${skipped.map((entry) => `- ${entry.path}: ${entry.reason}`).join("\n")}`
        : "";
      const body = patchText || "No applicable text changes.";
      return {
        content: [{ type: "text", text: `${body}${skippedNote}` }],
        details: patchDetails({
          ok: true,
          taskId: task.id,
          skipped: skipped.length,
          patchChars: patchText.length
        })
      };
    }
  });

  pi.registerTool({
    name: "companion_revert",
    label: "Revert Task Changes", defaultActive: false,
    description: "Undo a companion task's workspace edits (restores modified/deleted files and removes added files). Refuses when a later task touched the same paths unless force=true.",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Task id or unambiguous prefix" }),
      force: Type.Optional(Type.Boolean({ description: "Force revert even when later tasks touched the same files" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): ToolReturn {
      const cwd = resolveCwd(ctx);
      const store = openStore(cwd);
      const tasks = store.listTasks({}) as TaskRecord[];
      const { task, error } = findTaskByIdOrPrefix(store, params.taskId);
      if (!task) {
        return { content: [{ type: "text", text: error ?? `No task matches "${params.taskId}".` }], details: revertDetails({ ok: false }) };
      }
      const root = findProjectRoot(cwd);
      const teammate = (store.teammates as TeammateRecord[]).find((entry: TeammateRecord) => entry.id === task.teammateId);
      const workspace = teammate ? store.teammateDirectory(teammate, root) : root;
      const revertFn = revertTask as unknown as (opts: {
        rootDir: string;
        taskId: string;
        workspace: string;
        tasks?: TaskRecord[];
        force?: boolean;
      }) => ReturnType<typeof revertTask>;
      const result = revertFn({
        rootDir: store.rootDir,
        taskId: task.id,
        workspace,
        tasks,
        force: params.force === true
      });
      if (!result.ok) {
        return {
          content: [{ type: "text", text: `Revert refused for ${task.id.slice(0, 8)}: ${result.error}` }],
          details: revertDetails({ ok: false, conflict: Boolean(result.conflict), taskId: task.id })
        };
      }
      const restored = (result.restored ?? []) as unknown[];
      const removed = (result.removed ?? []) as unknown[];
      const skipped = (result.skipped ?? []) as Array<{ path: string; reason: string }>;
      const text = `Reverted ${task.id.slice(0, 8)}: restored ${restored.length}, removed ${removed.length}${result.forced ? " (forced)" : ""}${skipped.length ? `\nSkipped: ${skipped.map((entry) => `${entry.path} (${entry.reason})`).join(", ")}` : ""}`;
      return {
        content: [{ type: "text", text }],
        details: revertDetails({
          ok: true,
          conflict: false,
          taskId: task.id,
          restored: restored.length,
          removed: removed.length,
          skipped: skipped.length
        })
      };
    }
  });

  pi.registerTool({
    name: "companion_topology",
    label: "Collaboration Topology", defaultActive: false,
    description: "Inspect the persistent teammate collaboration topology (nodes, hire/delegation/message edges, and budget totals).",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx): ToolReturn {
      const store = openStore(resolveCwd(ctx));
      const topo = store.buildCollaborationTopology() as {
        nodes: TopologyNode[];
        edges: TopologyEdge[];
        summary: { delegations: number; hires: number; messages: number };
        budget: { teamBudgetUsd: number | null; teamSpendUsd: number; teamExceeded: boolean };
      };
      const lines: string[] = [
        `Topology: ${topo.nodes.length} teammate(s), ${topo.edges.length} edge(s) (delegations: ${topo.summary.delegations}, hires: ${topo.summary.hires}, messages: ${topo.summary.messages})`
      ];
      if (topo.budget.teamBudgetUsd !== null) {
        const spend = Number(topo.budget.teamSpendUsd ?? 0);
        const cap = Number(topo.budget.teamBudgetUsd ?? 0);
        lines.push(`Team budget: $${spend.toFixed(4)} / $${cap.toFixed(4)}${topo.budget.teamExceeded ? " [EXCEEDED]" : ""}`);
      }
      for (const node of topo.nodes) {
        const cap = node.budgetUsd !== null && node.budgetUsd !== undefined ? ` / cap $${Number(node.budgetUsd).toFixed(4)}` : "";
        const origin = node.hiredBy ? ` (hired by @${node.hiredBy})` : "";
        lines.push(`  @${node.name}${origin} — $${Number(node.spendUsd ?? 0).toFixed(4)}${cap}, active ${node.activeTasks ?? 0}, pending ${node.pendingTasks ?? 0}`);
      }
      for (const edge of topo.edges) {
        lines.push(`  @${edge.from} -> @${edge.to} [${edge.kind} x${edge.count}]`);
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: topologyDetails({
          ok: true,
          nodes: topo.nodes.length,
          edges: topo.edges.length,
          delegations: topo.summary.delegations,
          hires: topo.summary.hires
        })
      };
    }
  });

  pi.registerCommand("companion", {
    description: "Persistent AI teammates: list | show <name> | status | feed [n] | logs <task> | files <task> [path] | patch <task> | revert <task> [--force] | topology | budget [team <usd|off> | <name> <usd|off>] | routines [add <name> <every> <instr> | remove <id>] | creds [issue <name> [ttl] | rotate <id> [ttl] | revoke <id>] | approvals [approve|deny <id>] | backends | export [names] | reset <name>.",
    handler: async (args, ctx) => {
      const [subcommand, ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const cwd = resolveCwd(ctx);
      const store = openStore(cwd);
      try {
        switch (subcommand ?? "list") {
          case "list": {
            const teammates = store.listTeammates() as TeammateRecord[];
            notify(ctx, teammates.length
              ? teammates.map((t: TeammateRecord) => `@${t.name} — ${t.stats.completed} done, ${t.stats.failed} failed`).join("\n")
              : "No teammates. companion_create_teammate creates one.");
            return;
          }
          case "show": {
            const teammate = store.getTeammate(rest[0] ?? "") as TeammateRecord | null;
            notify(ctx, teammate
              ? `@${teammate.name}\npersona: ${teammate.persona || "(none)"}\nworkspace: ${teammate.workspace}\nmodel: ${teammate.model ?? "(default)"}\nstats: ${teammate.stats.completed} done, ${teammate.stats.failed} failed`
              : `Teammate "${rest[0] ?? ""}" not found.`);
            return;
          }
          case "status": {
            const tasks = store.listTasks({}) as TaskRecord[];
            const counts: Record<string, number> = {};
            for (const task of tasks) counts[task.status] = (counts[task.status] ?? 0) + 1;
            notify(ctx, `Queue: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ") || "empty"}`);
            return;
          }
          case "logs": {
            const { task, error } = findTaskByIdOrPrefix(store, rest[0]);
            if (!task) { notify(ctx, error ?? `No task matches "${rest[0] ?? ""}".`); return; }
            const tail = store.readTaskLog(task.id, { lines: Number(rest[1] ?? 40) });
            notify(ctx, tail.exists ? tail.lines.join("\n") : `No log for ${task.id.slice(0, 8)} (${task.status}).`);
            return;
          }
          case "files": {
            const { task, error } = findTaskByIdOrPrefix(store, rest[0]);
            if (!task) { notify(ctx, error ?? `No task matches "${rest[0] ?? ""}".`); return; }
            const manifest = readManifest(store.rootDir, task.id);
            if (!manifest) { notify(ctx, `No artifact manifest for ${task.id.slice(0, 8)}.`); return; }
            if (rest[1]) {
              const root = findProjectRoot(cwd);
              const teammate = (store.teammates as TeammateRecord[]).find((entry: TeammateRecord) => entry.id === task.teammateId);
              const workspace = teammate ? store.teammateDirectory(teammate, root) : manifest.workspace;
              const diff = artifactDiff({ rootDir: store.rootDir, taskId: task.id, workspace, relPath: rest[1] });
              notify(ctx, diff.ok
                ? `${diff.mode}: ${rest[1]}\n${((diff.hunks ?? []) as ArtifactHunk[]).map((h: ArtifactHunk) => `${h.type === "added" ? "+" : h.type === "removed" ? "-" : " "} ${h.text}`).join("\n")}`
                : `Cannot diff ${rest[1]}: ${diff.error}`);
              return;
            }
            const line = (kind: string, entry: ArtifactEntry) => `  ${kind} ${entry.path} (${entry.size}B)`;
            notify(ctx, [`${manifest.counts.added} added, ${manifest.counts.modified} modified, ${manifest.counts.deleted} deleted`,
              ...(manifest.added as ArtifactEntry[]).map((entry: ArtifactEntry) => line("added", entry)),
              ...(manifest.modified as ArtifactEntry[]).map((entry: ArtifactEntry) => line("modified", entry)),
              ...(manifest.deleted as ArtifactEntry[]).map((entry: ArtifactEntry) => line("deleted", entry))].join("\n"));
            return;
          }
          case "routines": {
            const action = rest[0] ?? "list";
            if (action === "add") {
              const everyMs = parseDurationMs(String(rest[2] ?? ""));
              if (!Number.isFinite(everyMs)) { notify(ctx, "Usage: routines add <name> <every 30m|2h|1d> <instruction>"); return; }
              const routine = store.addRoutine({ teammate: rest[1], instruction: rest.slice(3).join(" "), everyMs }) as RoutineRecord;
              notify(ctx, `Routine ${routine.id.slice(0, 8)} for @${routine.teammate} every ${rest[2]}.`);
              return;
            }
            if (action === "remove") {
              const removed = store.removeRoutine(rest[1] ?? "") as RoutineRecord;
              notify(ctx, `Removed routine ${removed.id.slice(0, 8)}.`);
              return;
            }
            const routines = store.listRoutines() as RoutineRecord[];
            notify(ctx, routines.length
              ? routines.map((r: RoutineRecord) => `${r.id.slice(0, 8)} @${r.teammate} every ${Math.round(r.everyMs / 60000)}m — ${r.instruction.slice(0, 50)}`).join("\n")
              : "No routines.");
            return;
          }
          case "creds": {
            const action = rest[0] ?? "list";
            if (action === "issue") {
              const ttlMs: number | null = rest[2] ? parseDurationMs(rest[2]) : null;
              const issueFn = store.issueTeammateCredential.bind(store) as unknown as (
                name: string,
                opts: { ttlMs?: number | null }
              ) => { credential: CredentialRecord; mint: string };
              const { credential, mint } = issueFn(rest[1] ?? "", { ttlMs });
              notify(ctx, `Credential ${credential.id.slice(0, 8)} for @${credential.teammate} (shown once):\n${mint}`);
              return;
            }
            if (action === "rotate") {
              const ttlMs: number | null = rest[2] ? parseDurationMs(rest[2]) : null;
              const rotateFn = store.rotateCredential.bind(store) as unknown as (
                id: string,
                opts: { ttlMs?: number | null }
              ) => { previous: CredentialRecord; credential: CredentialRecord; mint: string };
              const result = rotateFn(rest[1] ?? "", { ttlMs });
              notify(ctx, `Rotated ${result.previous.id.slice(0, 8)} → ${result.credential.id.slice(0, 8)}. New value:\n${result.mint}`);
              return;
            }
            if (action === "revoke") {
              const record = store.revokeCredential(rest[1] ?? "") as CredentialRecord;
              notify(ctx, `Revoked ${record.id.slice(0, 8)} (@${record.teammate}).`);
              return;
            }
            const credentials = store.listCredentials() as CredentialRecord[];
            notify(ctx, credentials.length
              ? credentials.map((entry: CredentialRecord) => `${entry.id.slice(0, 8)} @${entry.teammate}${entry.revokedAt ? " revoked" : entry.expiresAt ? ` expires ${entry.expiresAt.slice(0, 10)}` : " no expiry"}`).join("\n")
              : "No scoped credentials.");
            return;
          }
          case "approvals": {
            const root = findProjectRoot(cwd);
            let traceDir = ".equaxis/runtime";
            try {
              traceDir = loadEquaxisConfigLayers(root).effective?.reliability?.traceDir ?? traceDir;
            } catch {
              // catch-ok: 项目配置不可读时保持默认 .equaxis/runtime 路径
            }
            const action = rest[0] ?? "list";
            if (action === "approve" || action === "deny") {
              const reqId = String(rest[1] ?? "").trim();
              if (!reqId) {
                notify(ctx, `Usage: /companion approvals ${action} <requestId>`);
                return;
              }
              const existing = readApprovalDecision(root, traceDir, reqId) as { decision?: string } | null;
              if (existing) {
                notify(ctx, `Approval ${reqId} already decided (${existing.decision ?? "unknown"}).`);
                return;
              }
              const isPending = (listPendingApprovals(root, traceDir) as ApprovalRequestRecord[]).some((r) => r.requestId === reqId);
              if (!isPending) {
                notify(ctx, `Approval request "${reqId}" not found or expired.`);
                return;
              }
              const writeDecisionFn = writeApprovalDecision as unknown as (
                projectRoot: string,
                traceDir: string,
                requestId: string,
                decision: "approve" | "deny",
                meta?: { exclusive?: boolean } | null
              ) => string;
              try {
                writeDecisionFn(root, traceDir, reqId, action === "approve" ? "approve" : "deny", { exclusive: true });
              } catch (err) {
                if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
                  const winner = readApprovalDecision(root, traceDir, reqId) as { decision?: string } | null;
                  notify(ctx, `Approval ${reqId} already decided (${winner?.decision ?? "unknown"}).`);
                  return;
                }
                throw err;
              }
              notify(ctx, `${action}d ${reqId}.`);
              return;
            }
            const pending = listPendingApprovals(root, traceDir) as ApprovalRequestRecord[];
            notify(ctx, pending.length
              ? pending.map((r: ApprovalRequestRecord) => `${r.requestId} ${r.toolName} — ${r.reason}`).join("\n")
              : "Nothing waiting for approval.");
            return;
          }
          case "backends": {
            const backends = await listBackends();
            notify(ctx, backends.map((entry) => `${entry.available ? "\u2713" : "\u2717"} ${entry.id.padEnd(10)} ${entry.detail}`).join("\n"));
            return;
          }
          case "export": {
            const buildFn = buildTemplate as unknown as (
              teammates: unknown[],
              opts: { names?: string[] | null }
            ) => Record<string, unknown>;
            const template = buildFn(store.listTeammates(), { names: rest.length ? rest : null });
            notify(ctx, JSON.stringify(template, null, 2));
            return;
          }
          case "reset": {
            const previous = store.resetTeammateSession(rest[0] ?? "");
            notify(ctx, previous ? `@${rest[0]} conversation cleared.` : `@${rest[0]} had no conversation.`);
            return;
          }
          case "patch": {
            const { task, error } = findTaskByIdOrPrefix(store, rest[0]);
            if (!task) { notify(ctx, error ?? `No task matches "${rest[0] ?? ""}".`); return; }
            const root = findProjectRoot(cwd);
            const teammate = (store.teammates as TeammateRecord[]).find((entry: TeammateRecord) => entry.id === task.teammateId);
            const workspace = teammate ? store.teammateDirectory(teammate, root) : root;
            const result = buildTaskPatch({ rootDir: store.rootDir, taskId: task.id, workspace });
            if (!result.ok) { notify(ctx, `Cannot build patch: ${result.error}`); return; }
            notify(ctx, result.patch || "No applicable text changes.");
            return;
          }
          case "revert": {
            const taskId = rest.find((arg) => !arg.startsWith("--")) ?? "";
            const force = rest.includes("--force");
            const tasks = store.listTasks({}) as TaskRecord[];
            const { task, error } = findTaskByIdOrPrefix(store, taskId);
            if (!task) { notify(ctx, error ?? `No task matches "${taskId}".`); return; }
            const root = findProjectRoot(cwd);
            const teammate = (store.teammates as TeammateRecord[]).find((entry: TeammateRecord) => entry.id === task.teammateId);
            const workspace = teammate ? store.teammateDirectory(teammate, root) : root;
            const revertFn = revertTask as unknown as (opts: {
              rootDir: string;
              taskId: string;
              workspace: string;
              tasks?: TaskRecord[];
              force?: boolean;
            }) => ReturnType<typeof revertTask>;
            const result = revertFn({
              rootDir: store.rootDir,
              taskId: task.id,
              workspace,
              tasks,
              force
            });
            if (!result.ok) { notify(ctx, `Revert refused: ${result.error}`); return; }
            const restored = (result.restored ?? []) as unknown[];
            const removed = (result.removed ?? []) as unknown[];
            notify(ctx, `Reverted ${task.id.slice(0, 8)}: restored ${restored.length}, removed ${removed.length}${result.forced ? " (forced)" : ""}`);
            return;
          }
          case "topology": {
            const topo = store.buildCollaborationTopology() as {
              nodes: TopologyNode[];
              edges: TopologyEdge[];
            };
            const lines = [
              `Topology: ${topo.nodes.length} teammate(s), ${topo.edges.length} edge(s)`,
              ...topo.nodes.map((n: TopologyNode) => `  @${n.name}${n.hiredBy ? ` (hired by @${n.hiredBy})` : ""} $${Number(n.spendUsd ?? 0).toFixed(4)}`),
              ...topo.edges.map((e: TopologyEdge) => `  @${e.from} -> @${e.to} [${e.kind} x${e.count}]`)
            ];
            notify(ctx, lines.join("\n"));
            return;
          }
          case "budget": {
            if (!rest.length || rest[0] === "show") {
              const cfg = store.getBudgetConfig() as {
                teamSpendUsd: number;
                teamBudgetUsd: number | null;
                teamExceeded: boolean;
                teammates: Array<{ name: string; spendUsd: number; budgetUsd: number | null; exceeded: boolean }>;
              };
              const teamSpend = Number(cfg.teamSpendUsd ?? 0);
              const teamCap = cfg.teamBudgetUsd !== null ? `$${Number(cfg.teamBudgetUsd).toFixed(4)}` : "unlimited";
              const teamLine = `Team: $${teamSpend.toFixed(4)} / ${teamCap}${cfg.teamExceeded ? " [EXCEEDED]" : ""}`;
              const lines = [
                teamLine,
                ...cfg.teammates.map((t) => `  @${t.name}: $${Number(t.spendUsd ?? 0).toFixed(4)} / ${t.budgetUsd !== null ? `$${Number(t.budgetUsd).toFixed(4)}` : "unlimited"}${t.exceeded ? " [EXCEEDED]" : ""}`)
              ];
              notify(ctx, lines.join("\n"));
              return;
            }
            if (rest[0] === "team" && rest[1] !== undefined) {
              const cfg = store.setBudgetConfig({ teamBudgetUsd: parseBudgetInput(rest[1]) }) as { teamBudgetUsd: number | null };
              notify(ctx, `Team budget: ${cfg.teamBudgetUsd !== null ? `$${Number(cfg.teamBudgetUsd).toFixed(4)}` : "unlimited"}`);
              return;
            }
            if (rest[0] && rest[1] !== undefined) {
              const limit = parseBudgetInput(rest[1]);
              store.setBudgetConfig({ teammate: rest[0], budgetUsd: limit });
              notify(ctx, `@${rest[0]} budget: ${limit !== null ? `$${limit.toFixed(4)}` : "unlimited"}`);
              return;
            }
            notify(ctx, "Usage: /companion budget [team <usd|off> | <name> <usd|off>]");
            return;
          }
          case "feed": {
            const entries = store.readFeed(Number(rest[0] ?? 10)) as FeedEntry[];
            notify(ctx, entries.length
              ? entries.slice().reverse().map((e: FeedEntry) => `${e.at} ${e.kind} ${e.teammate ? `@${e.teammate}` : ""}`).join("\n")
              : "Feed is empty.");
            return;
          }
          default:
            notify(ctx, "Usage: /companion list | show <name> | status | feed [n] | patch <task> | revert <task> | topology | budget");
        }
      } catch (error) {
        notify(ctx, `companion: ${(error as Error).message}`);
      }
    }
  });
}
