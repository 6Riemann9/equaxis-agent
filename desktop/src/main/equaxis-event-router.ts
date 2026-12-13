import type {
  AgentStreamEvent,
  ApprovalOutcome,
  EquaxisTaskItem,
  EquaxisTaskStatus,
  SessionTaskGraph
} from "../shared/protocol.js";
import {
  normalizeSwarmBoardMessage,
  normalizeSwarmOverviewSnapshot
} from "./swarm-event-normalizer.js";

export { normalizeSwarmBoardMessage, normalizeSwarmOverviewSnapshot };

/** Pi `extension_ui_request(method="setStatus")` 传输 Equaxis 结构化事件的约定键名 */
export const EQUAXIS_EVENT_STATUS_KEY = "equaxis.event";
/** Equaxis 结构化事件协议 v1 载荷前缀 */
export const EQUAXIS_EVENT_STATUS_PREFIX = "equaxis.event:v1:";
const MAX_WORKSPACE_EVENT_TEXT_LEN = 64 * 1024;
const MAX_TASK_ITEMS = 64;
const VALID_TASK_STATUSES = new Set<EquaxisTaskStatus>([
  "pending",
  "in_progress",
  "completed",
  "blocked",
  "cancelled"
]);

export interface StructuredApprovalEventPayload {
  version: number;
  kind: "approval.request" | "sandbox.escalation";
  approvalId: string;
  toolCallId?: string;
  toolName: string;
  risk: "low" | "medium" | "high" | "blocked";
  reason: string;
  summary: string;
  isEscalation: boolean;
  escalationKind?: string;
  blockedTarget?: string;
  currentTier?: string;
  requestedTier?: string;
  ruleId?: string;
  allowHint?: string;
  timeoutMs?: number;
  sessionSignature?: string;
  rememberForSession: boolean;
  createdAt: string;
}

export interface StructuredApprovalResolvedPayload {
  version: number;
  kind: "approval.resolved";
  approvalId: string;
  toolCallId?: string;
  toolName?: string;
  outcome: ApprovalOutcome;
  reason: string;
  rememberForSession?: boolean;
  resolvedAt: string;
}

export type ParsedStructuredApprovalPayload =
  | StructuredApprovalEventPayload
  | StructuredApprovalResolvedPayload;

export interface ApprovalStatusDecoder {
  EQUAXIS_PROTOCOL_EVENT_STATUS_KEY: string;
  parseStructuredApprovalStatus: (
    statusKey: unknown,
    statusText: unknown
  ) => ParsedStructuredApprovalPayload | null;
}

export type EquaxisRoutedStatusEvent =
  | { route: "ignored" }
  | { route: "clear_approvals" }
  | { route: "approval_resolved"; payload: StructuredApprovalResolvedPayload }
  | { route: "approval_staged"; payload: StructuredApprovalEventPayload }
  | { route: "agent_event"; event: AgentStreamEvent }
  | { route: "reserved"; channel: "swarm" | "checkpoint"; kind: string; payload: Record<string, unknown> }
  | { route: "invalid" };
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function sanitizeEventText(raw: unknown, maxLen: number, singleLine = false): string {
  if (typeof raw !== "string") return "";
  let text = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  text = singleLine ? text.replace(/[\r\n\t]+/g, " ") : text.replace(/\r\n?/g, "\n");
  const trimmed = text.trim();
  if (!trimmed || trimmed.length <= maxLen) return trimmed;
  return maxLen <= 1 ? trimmed.slice(0, maxLen) : `${trimmed.slice(0, maxLen - 1)}…`;
}
function normalizeIsoTimestamp(raw: unknown, fallbackIso: string): string {
  if (typeof raw !== "string") return fallbackIso;
  const clean = sanitizeEventText(raw, 64, true);
  return clean && Number.isFinite(Date.parse(clean)) ? clean : fallbackIso;
}
function normalizeTaskItem(raw: unknown, fallbackIso: string): EquaxisTaskItem | null {
  if (!isPlainObject(raw)) return null;
  const id = sanitizeEventText(raw.id, 128, true);
  const title = sanitizeEventText(raw.title, 512, true);
  if (!id || !title) return null;

  const rawStatus = typeof raw.status === "string" ? raw.status.trim().toLowerCase() : "pending";
  const status: EquaxisTaskStatus = VALID_TASK_STATUSES.has(rawStatus as EquaxisTaskStatus)
    ? (rawStatus as EquaxisTaskStatus)
    : "pending";
  const owner = sanitizeEventText(raw.owner, 64, true) || undefined;
  const evidence = sanitizeEventText(raw.evidence, 2048, false) || undefined;
  const blockedBy: string[] = [];
  if (Array.isArray(raw.blockedBy)) {
    const seen = new Set<string>();
    for (const dep of raw.blockedBy) {
      const cleanDep = sanitizeEventText(dep, 128, true);
      if (cleanDep && cleanDep !== id && !seen.has(cleanDep)) {
        seen.add(cleanDep);
        blockedBy.push(cleanDep);
      }
    }
  }
  return {
    id,
    title,
    status,
    ...(owner ? { owner } : {}),
    blockedBy,
    ...(evidence ? { evidence } : {}),
    updatedAt: normalizeIsoTimestamp(raw.updatedAt, fallbackIso)
  };
}

/**
 * 校验并规范化来自 Pi 扩展的 `SessionTaskGraph` 快照载荷
 */
export function normalizeTodoSnapshotGraph(
  rawGraph: unknown,
  fallbackSessionId: string
): SessionTaskGraph | null {
  if (!isPlainObject(rawGraph) || !Array.isArray(rawGraph.items)) return null;
  const nowIso = new Date().toISOString();
  const sessionId = sanitizeEventText(rawGraph.sessionId, 128, true) || fallbackSessionId;
  if (!sessionId) return null;

  const items: EquaxisTaskItem[] = [];
  const seenIds = new Set<string>();
  for (const rawItem of rawGraph.items) {
    if (items.length >= MAX_TASK_ITEMS) break;
    const item = normalizeTaskItem(rawItem, nowIso);
    if (!item || seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    items.push(item);
  }

  const objective = sanitizeEventText(rawGraph.objective, 512, true) || undefined;
  const focus = sanitizeEventText(rawGraph.focus, 512, true) || undefined;
  const revision =
    typeof rawGraph.revision === "number" &&
    Number.isFinite(rawGraph.revision) &&
    rawGraph.revision >= 0
      ? Math.trunc(rawGraph.revision)
      : 0;

  return {
    schemaVersion: 1,
    sessionId,
    ...(objective ? { objective } : {}),
    ...(focus ? { focus } : {}),
    items,
    revision,
    updatedAt: normalizeIsoTimestamp(rawGraph.updatedAt, nowIso)
  };
}

/** 自包含解码 `equaxis.event:v1:` 工作区结构化事件 JSON（在未合并 `workspace-events.mjs` 前确保零未批准依赖） */
export function decodeEquaxisEventPayload(
  statusKey: unknown,
  statusText: unknown
): Record<string, unknown> | null {
  if (statusKey !== EQUAXIS_EVENT_STATUS_KEY || typeof statusText !== "string") return null;
  const trimmed = statusText.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_WORKSPACE_EVENT_TEXT_LEN ||
    !trimmed.startsWith(EQUAXIS_EVENT_STATUS_PREFIX)
  ) {
    return null;
  }
  const jsonPart = trimmed.slice(EQUAXIS_EVENT_STATUS_PREFIX.length).trim();
  if (!jsonPart) return null;
  try {
    const parsed: unknown = JSON.parse(jsonPart);
    if (!isPlainObject(parsed)) return null;
    if (parsed.version !== undefined && parsed.version !== 1) return null;
    return parsed;
  } catch {
    // catch-ok: malformed equaxis.event JSON payloads are ignored safely without disrupting session stream
    return null;
  }
}

/**
 * 统一路由 `extension_ui_request(method="setStatus")` 中的 `equaxis.event` 载荷：
 * 支持既有审批事件、`todo.snapshot` -> `todo_updated`、`swarm.update` -> `swarm_updated`、
 * `swarm.board_message` -> `swarm_board_message` 转换以及预留 `checkpoint.*` 信道。
 */
export function routeEquaxisStatusEvent(params: {
  statusKey: unknown;
  statusText: unknown;
  sessionId: string;
  approvalDecoder: ApprovalStatusDecoder;
}): EquaxisRoutedStatusEvent {
  const { statusKey, statusText, sessionId, approvalDecoder } = params;
  const expectedKey = approvalDecoder.EQUAXIS_PROTOCOL_EVENT_STATUS_KEY || EQUAXIS_EVENT_STATUS_KEY;
  if (statusKey !== expectedKey) return { route: "ignored" };
  if (typeof statusText !== "string" || !statusText.trim()) return { route: "clear_approvals" };

  const approvalParsed = approvalDecoder.parseStructuredApprovalStatus(statusKey, statusText);
  if (approvalParsed) {
    return approvalParsed.kind === "approval.resolved"
      ? { route: "approval_resolved", payload: approvalParsed }
      : { route: "approval_staged", payload: approvalParsed };
  }

  const rawPayload = decodeEquaxisEventPayload(statusKey, statusText);
  if (!rawPayload) return { route: "invalid" };

  const kind = typeof rawPayload.kind === "string" ? rawPayload.kind.trim() : "";
  if (kind === "notification.dispatch") {
    const title = sanitizeEventText(rawPayload.title,150,true);
    const body = sanitizeEventText(rawPayload.body,1800);
    return title && body ? {route:"agent_event",event:{sessionId,type:"notification_dispatch",title,body}} : {route:"invalid"};
  }
  if (kind === "todo.snapshot") {
    const graphSource = isPlainObject(rawPayload.graph) ? rawPayload.graph : rawPayload;
    const graph = normalizeTodoSnapshotGraph(graphSource, sessionId);
    return graph
      ? { route: "agent_event", event: { sessionId, type: "todo_updated", graph } }
      : { route: "invalid" };
  }
  if (kind === "swarm.update") {
    const overview = normalizeSwarmOverviewSnapshot(rawPayload, sessionId);
    return overview
      ? { route: "agent_event", event: { sessionId, type: "swarm_updated", overview } }
      : { route: "invalid" };
  }
  if (kind === "swarm.board_message") {
    const normalized = normalizeSwarmBoardMessage(rawPayload, sessionId);
    return normalized
      ? { route: "agent_event", event: { sessionId, type: "swarm_board_message", swarmId: normalized.swarmId, message: normalized.message } }
      : { route: "invalid" };
  }
  if (kind.startsWith("swarm.")) return { route: "reserved", channel: "swarm", kind, payload: rawPayload };
  if (kind.startsWith("checkpoint.")) return { route: "reserved", channel: "checkpoint", kind, payload: rawPayload };
  return { route: "invalid" };
}
