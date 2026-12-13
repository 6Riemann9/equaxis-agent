import type {
  BackgroundApprovalItem, BackgroundSessionTaskItem, ChatMessage, DesktopSessionInfo, SessionTaskGraph
} from "@shared/protocol";
import { redactSessionPreview, resolveSessionDisplayTitle } from "@shared/session-naming";
import type { DesktopState } from "../store/slices/types";
import { isAskUserApprovalItem } from "./approval-display";
import { approvalRemainingSeconds, canStopBackgroundRun } from "./background-tasks";
import { queueMatchesProject, type QueueHold } from "./prompt-queue";
import { normalizeProjectPathKey } from "./sidebar-projects";

export type TaskStatus = "waiting" | "running" | "paused" | "queued" | "recent";
export type TaskTarget = {
  id: string;
  cwd: string;
  path?: string;
};

export interface TaskRow extends TaskTarget {
  key: string;
  title: string;
  status: TaskStatus;
  updatedAt: string;
  approvals: BackgroundApprovalItem[];
  background?: BackgroundSessionTaskItem;
  session?: DesktopSessionInfo;
  held?: QueueHold;
  queueIds: string[];
  mismatched: boolean;
  running: boolean;
}

type Activity = Pick<DesktopState, "sessions" | "sessionMeta" | "backgroundTasks" | "streamingSessionIds" |
  "queuedPromptsBySession" | "queueHolds" | "approvals">;

const rank: Record<TaskStatus, number> = { waiting: 0, running: 1, paused: 2, queued: 3, recent: 4 };
const keyOf = (id: string, cwd: string) => JSON.stringify([id, cwd]);

/** Combine read-only projections. Detached tasks must not inherit a different workspace's queue. */
export function taskRows(state: Activity): TaskRow[] {
  const rows = new Map<string, TaskRow>();
  const owners = new Map<string, number>();
  const active = new Set(state.streamingSessionIds);
  function row(id: string, cwd: string) {
    const key = keyOf(id, cwd);
    let entry = rows.get(key);
    if (!entry) {
      entry = {
        key, id, cwd, title: id.slice(0, 8), updatedAt: "", status: "recent",
        approvals: [], running: false, queueIds: [], mismatched: false
      };
      rows.set(key, entry);
      owners.set(id, (owners.get(id) ?? 0) + 1);
    }
    return entry;
  }
  for (const session of state.sessions) {
    const item = row(session.id, session.cwd);
    if (item.session) item.mismatched = true;
    item.session = session;
    item.path = session.path;
    item.title = resolveSessionDisplayTitle(session, state.sessionMeta[session.id]?.customName);
    item.running = session.isRunning || active.has(session.id);
    item.updatedAt = session.updatedAt;
    const queue = state.queuedPromptsBySession[session.id] ?? [];
    item.queueIds = queue.map(q => q.id);
    item.held = queue.length ? state.queueHolds[session.id] : undefined;
  }
  for (const bg of state.backgroundTasks?.sessions ?? []) {
    if (!bg.isRunning && !bg.detached && !bg.pendingApprovalCount) continue;
    const item = row(bg.sessionId, bg.cwd);
    if (item.background) item.mismatched = true;
    item.background = bg;
    item.running ||= bg.isRunning;
    if (!item.session) {
      item.title = redactSessionPreview(bg.name) || item.title;
      item.updatedAt = bg.startedAt;
    }
  }
  for (const approval of state.backgroundTasks?.pendingApprovals ?? []) {
    if (approval.status && approval.status !== "pending") continue;
    row(approval.sessionId, approval.cwd).approvals.push(approval);
  }
  const pending = new Set(state.approvals.filter(a => a.sessionId && (!a.status || a.status === "pending"))
    .map(a => a.sessionId));
  for (const item of rows.values()) {
    item.mismatched ||= owners.get(item.id) !== 1 || !item.id;
    item.status = item.approvals.length || item.background?.pendingApprovalCount || pending.has(item.id)
      ? "waiting" : item.running ? "running" : item.held ? "paused" : item.queueIds.length ? "queued" : "recent";
  }
  return [...rows.values()].filter(item => item.status !== "recent" || !state.sessionMeta[item.id]?.archived)
    .sort((a, b) => rank[a.status] - rank[b.status] || b.updatedAt.localeCompare(a.updatedAt));
}

export function taskSummary(messages: readonly ChatMessage[], graph?: SessionTaskGraph) {
  const window = messages.slice(-80);
  let tokens: number | undefined;
  let cost: number | undefined;
  let allPriced = true;
  for (const {role, usage} of window) {
    if (role !== "assistant" || !usage || !Number.isFinite(usage.totalTokens)) continue;
    tokens = (tokens ?? 0) + usage.totalTokens;
    if (usage.costUsd !== undefined && Number.isFinite(usage.costUsd)) cost = (cost ?? 0) + usage.costUsd;
    else allPriced = false;
  }
  const last = window.findLast(m => m.role === "assistant" && m.text.trim());
  const lastUser = window.findLastIndex(m => m.role === "user");
  const verification = window.slice(Math.max(0, lastUser)).findLast(m => m.verification)?.verification;
  return {
    tokens, cost: allPriced ? cost : undefined, verification,
    last: redactSessionPreview(graph?.focus || last?.text || graph?.objective).slice(0, 180),
    completed: graph?.items.filter(task => task.status === "completed").length ?? 0,
    count: graph?.items.length ?? 0
  };
}

export function matchingSession(state: Pick<DesktopState, "sessions">, target: TaskTarget) {
  const matches = state.sessions.filter(session => session.id === target.id);
  const session = matches[0];
  if (matches.length !== 1 || session.cwd !== target.cwd ||
      (target.path !== undefined && target.path !== session.path)) return;
  return session;
}

export function hasLocalHistory(state: Pick<DesktopState, "sessions">, row: TaskRow) {
  // The message cache is keyed by ID only. A detached row does not prove ownership of that cache.
  return !row.mismatched && !!row.session && row.path !== undefined &&
    !!matchingSession(state, row);
}

type ActionState = Pick<DesktopState, "sessions" | "backgroundTasks" | "backgroundTasksStale" |
  "queuedPromptsBySession" | "queueHolds" | "setQueueHold" | "discardQueuedPrompts" |
  "abortAgent" | "resolveBackgroundApproval">;

export type CenterAction =
  | { type: "pause" | "resume" | "clear" | "stop" }
  | { type: "approve" | "deny"; approval: BackgroundApprovalItem };

export function canEditQueue(row: TaskRow, state: Pick<ActionState, "queuedPromptsBySession">) {
  const items = state.queuedPromptsBySession[row.id] ?? [];
  return !row.mismatched && !!row.session && !!items.length && row.held !== "moved" &&
    queueMatchesProject(items, row.cwd) && row.queueIds.length === items.length &&
    items.every((item, index) => item.id === row.queueIds[index] && item.sessionId === row.id);
}

// A confirmation remains valid only for the same project, turn, approval and queue.
export async function runCenterAction(state: ActionState, row: TaskRow, action: CenterAction) {
  if (row.mismatched || !row.cwd || !row.id) return false;
  const bg = state.backgroundTasks?.sessions.filter(s => s.sessionId === row.id) ?? [];
  if (bg.length > 1 || (bg[0] && bg[0].cwd !== row.cwd)) return false;
  const local = matchingSession(state, row);
  if (!local && (row.session || state.sessions.some(s => s.id === row.id))) return false;
  if (action.type === "stop") {
    if (state.backgroundTasksStale || !bg[0] || !canStopBackgroundRun(bg[0]) ||
        bg[0].runStartedAtMs !== row.background?.runStartedAtMs) return false;
    await state.abortAgent(row.id, bg[0].runStartedAtMs);
    return true;
  }
  if ("approval" in action) {
    const item = action.approval;
    const found = state.backgroundTasks?.pendingApprovals.filter(a => a.id === item.id) ?? [];
    const latest = found[0];
    if (state.backgroundTasksStale || found.length !== 1 || latest.sessionId !== row.id ||
        latest.cwd !== row.cwd || latest.createdAt !== item.createdAt || latest.summary !== item.summary ||
        latest.toolName !== item.toolName || latest.risk !== item.risk || latest.signature !== item.signature ||
        (latest.status && latest.status !== "pending") || isAskUserApprovalItem(latest) ||
        approvalRemainingSeconds(latest, Date.now()) === 0 ||
        (action.type === "approve" && latest.risk.trim().toLowerCase() === "blocked")) return false;
    const result = await state.resolveBackgroundApproval({
      approvalId: latest.id, sessionId: row.id, cwd: row.cwd, decision: action.type
    });
    return !!result?.ok && result.approvalId === latest.id && result.decision === action.type;
  }
  if (!local || !canEditQueue(row, state) || state.queueHolds[row.id] !== row.held) return false;
  if (action.type === "clear") state.discardQueuedPrompts(row.id);
  else {
    if ((action.type === "resume") !== Boolean(row.held) ||
        (action.type === "resume" && (state.backgroundTasksStale || row.held === "editing"))) return false;
    // The existing queue owner persists the transition and performs the single guarded flush.
    state.setQueueHold(row.id, action.type === "pause" ? "manual" : null);
  }
  return true;
}

export function matchesHistory(row: TaskTarget, result: {sessionId: string; sessionPath: string}) {
  return row.id === result.sessionId && !!row.path &&
    normalizeProjectPathKey(result.sessionPath) === normalizeProjectPathKey(row.path);
}

export function appendWorkflow(
  state: Pick<DesktopState, "sessions" | "activeSessionId" | "activeSessionCwd" | "cwd" |
    "appendToComposer" | "setSidebarView">,
  session: DesktopSessionInfo | undefined, cwd: string, text: string
) {
  if (!text.trim() || state.cwd !== cwd || (session?.id ?? null) !== state.activeSessionId) return false;
  if (session && (!matchingSession(state, session) ||
      (state.activeSessionCwd && state.activeSessionCwd !== session.cwd))) return false;
  state.appendToComposer(text, session?.id);
  state.setSidebarView("sessions");
  return true;
}
