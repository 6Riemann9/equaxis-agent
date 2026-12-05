import type { spawn } from "node:child_process";
import type {
  AgentStreamEvent,
  ApprovalItem,
  ExecutionEnv,
  PermissionMode
} from "../shared/protocol.js";

/** 默认 Hub 控制面端口（与桌面 Bridge 默认端口 30142 错开）。 */
export const DEFAULT_HUB_PORT = 30143;
const DEFAULT_EVENT_BUFFER_SIZE = 2000;

export type CursoredAgentEvent = AgentStreamEvent & {
  cursor: number;
  timestamp?: string;
};

export interface EventCursorQueryResult {
  events: CursoredAgentEvent[];
  latestCursor: number;
  oldestCursor: number;
  gap: boolean;
  hasMore: boolean;
}

/**
 * 进程内单调递增游标有界环形事件缓冲区（零外部依赖）。
 * 每次 `push(event)` 都会覆盖/盖上严格递增的 `cursor`（从 1 起步），
 * 超出容量上限时淘汰最旧条目，并在重连游标断层时准确返回 `gap: true`。
 */
export class EventCursorRingBuffer {
  private readonly maxSize: number;
  private readonly entries: CursoredAgentEvent[] = [];
  private nextCursor = 1;
  private latestCursor = 0;

  constructor(maxSize: number = DEFAULT_EVENT_BUFFER_SIZE) {
    this.maxSize = Number.isInteger(maxSize) && maxSize >= 1 ? maxSize : DEFAULT_EVENT_BUFFER_SIZE;
  }

  push(event: AgentStreamEvent & { timestamp?: string }): CursoredAgentEvent {
    const cursor = this.nextCursor;
    this.nextCursor += 1;
    this.latestCursor = cursor;

    const record: CursoredAgentEvent = {
      ...event,
      cursor,
      timestamp:
        typeof event.timestamp === "string" && event.timestamp
          ? event.timestamp
          : new Date().toISOString()
    };

    this.entries.push(record);
    while (this.entries.length > this.maxSize) {
      this.entries.shift();
    }
    return record;
  }

  getSince(
    sinceCursor: number = 0,
    sessionId?: string,
    limit?: number
  ): EventCursorQueryResult {
    const since =
      typeof sinceCursor === "number" && Number.isFinite(sinceCursor) && sinceCursor >= 0
        ? Math.floor(sinceCursor)
        : 0;
    const cleanLimit =
      typeof limit === "number" && Number.isInteger(limit) && limit > 0
        ? Math.min(limit, this.maxSize)
        : this.maxSize;

    if (this.entries.length === 0) {
      return {
        events: [],
        latestCursor: this.latestCursor,
        oldestCursor: 0,
        gap: false,
        hasMore: false
      };
    }

    const oldestCursor = this.entries[0].cursor;
    const gap = since > 0 && since < oldestCursor - 1;
    const matched = this.entries.filter(
      (ev) => ev.cursor > since && (!sessionId || ev.sessionId === sessionId)
    );
    const hasMore = matched.length > cleanLimit;
    const events = hasMore ? matched.slice(0, cleanLimit) : matched;
    return {
      events,
      latestCursor: this.latestCursor,
      oldestCursor,
      gap,
      hasMore
    };
  }

  getLatestCursor(): number {
    return this.latestCursor;
  }

  getOldestCursor(): number {
    return this.entries.length > 0 ? this.entries[0].cursor : 0;
  }

  get size(): number {
    return this.entries.length;
  }
}

export interface HubSessionApprovalItem extends ApprovalItem {
  approvalId?: string;
  sessionId: string;
  cwd: string;
}

export interface HubSessionSummary {
  sessionId: string;
  cwd: string;
  sessionFile?: string;
  status: string;
  isRunning: boolean;
  startedAt: string;
  elapsedMs: number;
  lastCursor: number;
  pendingApprovals: HubSessionApprovalItem[];
  pendingApprovalCount: number;
  detached: boolean;
  permissionMode?: PermissionMode;
  executionEnv?: ExecutionEnv;
  sshHost?: string;
  model?: { provider: string; modelId: string };
  modelLabel?: string;
  thinkingLevel?: string;
  pid?: number | null;
  error?: string;
}

export interface HubEnsureSessionParams {
  sessionId: string;
  cwd: string;
  sessionFile?: string;
  permissionMode?: PermissionMode;
  model?: { provider: string; modelId: string };
  thinkingLevel?: string;
  executionEnv?: ExecutionEnv;
  sshHost?: string;
  env?: Record<string, string | undefined>;
  args?: string[];
}

export interface HubEnsureSessionResult {
  ok: boolean;
  reused: boolean;
  created: boolean;
  session: HubSessionSummary;
  latestCursor: number;
}

export interface HubEventsPage {
  ok: boolean;
  events: CursoredAgentEvent[];
  latestCursor: number;
  oldestCursor: number;
  gap: boolean;
  hasMore?: boolean;
}

export interface HubDaemonStatus {
  ok: boolean;
  running: boolean;
  pid: number | null;
  host: string;
  port: number | null;
  url?: string | null;
  startedAt?: string | null;
  updatedAt?: string | null;
  uptimeMs?: number;
  activeClients?: Array<Record<string, unknown>>;
  detachedSessions?: Array<Record<string, unknown>>;
  managedSessions?: HubSessionSummary[];
  latestCursor?: number;
  version?: string;
}

export interface HubDaemonClientOptions {
  stateDir?: string;
  repoRoot?: string;
  hubCliPath?: string;
  host?: string;
  port?: number;
  token?: string;
  clientId?: string;
  clientType?: string;
  label?: string;
  autoStart?: boolean;
  requestTimeoutMs?: number;
  spawnImpl?: typeof spawn;
}

export class HubDaemonClientError extends Error {
  readonly status?: number;
  readonly code: string;

  constructor(message: string, code: string = "EHUBCLIENT", status?: number) {
    super(message);
    this.name = "HubDaemonClientError";
    this.code = code;
    this.status = status;
  }
}
