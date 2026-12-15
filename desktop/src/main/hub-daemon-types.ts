import type { spawn } from "node:child_process";
import type {
  AgentStreamEvent,
  ApprovalItem,
  ExecutionEnv,
  PermissionMode,
  SessionApprovalRuleItem
} from "../shared/protocol.js";

/** 默认 Hub 控制面端口（与桌面 Bridge 默认端口 30142 错开）。 */
export const DEFAULT_HUB_PORT = 30143;
/** `/sessions/ensure` 默认 HTTP 超时（ms），须高于 Hub 服务端 45s Pi RPC 就绪超时避免客户端先断连。 */
export const DEFAULT_ENSURE_SESSION_TIMEOUT_MS = 60_000;
const DEFAULT_EVENT_BUFFER_SIZE = 2000;

export function resolveEnsureSessionTimeoutMs(
  baseTimeoutMs: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  const rawReadyMs = Number(env?.EQUAXIS_PI_RPC_READY_TIMEOUT_MS);
  const envFloorMs =
    Number.isFinite(rawReadyMs) && rawReadyMs > 0 ? Math.floor(rawReadyMs) + 15_000 : 0;
  return Math.max(baseTimeoutMs, DEFAULT_ENSURE_SESSION_TIMEOUT_MS, envFloorMs);
}

export function normalizeTraceContextInput(
  raw?: HubTraceContext
): { traceId?: string; parentSpanId?: string } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const traceId = typeof raw.traceId === "string" && raw.traceId.trim() ? raw.traceId.trim() : undefined;
  const parentRaw =
    typeof raw.parentSpanId === "string" && raw.parentSpanId.trim()
      ? raw.parentSpanId.trim()
      : typeof raw.spanId === "string" && raw.spanId.trim()
        ? raw.spanId.trim()
        : undefined;
  if (!traceId && !parentRaw) return undefined;
  return { ...(traceId ? { traceId } : {}), ...(parentRaw ? { parentSpanId: parentRaw } : {}) };
}

export function buildTraceHttpHeaders(
  traceContext?: { traceId?: string; parentSpanId?: string }
): Record<string, string> | undefined {
  if (!traceContext) return undefined;
  const out: Record<string, string> = {};
  if (traceContext.traceId) out["x-equaxis-trace-id"] = traceContext.traceId;
  if (traceContext.parentSpanId) out["x-equaxis-parent-span-id"] = traceContext.parentSpanId;
  return Object.keys(out).length > 0 ? out : undefined;
}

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
 * 固定容量 O(1) 环形数组实现，淘汰旧条目时零数组搬移开销。
 */
class CircularRingBuffer<T extends { cursor: number }> {
  private readonly slots: Array<T | undefined>;
  private head = 0;
  private count = 0;

  constructor(readonly capacity: number) {
    this.slots = new Array<T | undefined>(capacity);
  }

  get size(): number {
    return this.count;
  }

  peekOldest(): T | undefined {
    return this.count > 0 ? this.slots[this.head] : undefined;
  }

  private at(offset: number): T | undefined {
    if (offset < 0 || offset >= this.count) return undefined;
    return this.slots[(this.head + offset) % this.capacity];
  }

  push(item: T): T | undefined {
    let evicted: T | undefined;
    if (this.count < this.capacity) {
      this.slots[(this.head + this.count) % this.capacity] = item;
      this.count += 1;
    } else {
      evicted = this.slots[this.head];
      this.slots[this.head] = item;
      this.head = (this.head + 1) % this.capacity;
    }
    return evicted;
  }

  shiftOldest(): T | undefined {
    if (this.count === 0) return undefined;
    const item = this.slots[this.head];
    this.slots[this.head] = undefined;
    this.head = (this.head + 1) % this.capacity;
    this.count -= 1;
    return item;
  }

  collectAfter(sinceCursor: number, limit: number): { items: T[]; hasMore: boolean } {
    if (this.count === 0 || limit <= 0) return { items: [], hasMore: false };
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.at(mid)!.cursor <= sinceCursor) lo = mid + 1;
      else hi = mid;
    }
    const available = this.count - lo;
    if (available <= 0) return { items: [], hasMore: false };
    const take = Math.min(available, limit);
    const items: T[] = new Array<T>(take);
    for (let i = 0; i < take; i += 1) {
      items[i] = this.at(lo + i)!;
    }
    return { items, hasMore: available > take };
  }
}

interface SessionPartition {
  ring: CircularRingBuffer<CursoredAgentEvent>;
  evictedMaxCursor: number;
}

/**
 * 进程内按会话分区隔离、全局单调递增游标的有界 O(1) 环形事件缓冲区（零外部依赖）。
 * 每次 `push(event)` 分配严格递增的 `cursor`（从 1 起步），高并发会话不会挤掉低频会话的历史事件。
 */
export class EventCursorRingBuffer {
  private readonly partitionCapacity: number;
  private readonly maxTotalEntries: number;
  private readonly partitions = new Map<string, SessionPartition>();
  private nextCursor = 1;
  private latestCursor = 0;
  private totalEntries = 0;
  private globalEvictedMaxCursor = 0;

  constructor(maxSize: number = DEFAULT_EVENT_BUFFER_SIZE, maxTotalEntries?: number) {
    this.partitionCapacity =
      Number.isInteger(maxSize) && maxSize >= 1 ? maxSize : DEFAULT_EVENT_BUFFER_SIZE;
    this.maxTotalEntries =
      typeof maxTotalEntries === "number" &&
      Number.isInteger(maxTotalEntries) &&
      maxTotalEntries >= this.partitionCapacity
        ? maxTotalEntries
        : Math.max(this.partitionCapacity * 8, this.partitionCapacity);
  }

  private getOrCreatePartition(key: string): SessionPartition {
    let part = this.partitions.get(key);
    if (!part) {
      part = {
        ring: new CircularRingBuffer<CursoredAgentEvent>(this.partitionCapacity),
        evictedMaxCursor: 0
      };
      this.partitions.set(key, part);
    }
    return part;
  }

  private evictGlobalOverflowIfNeeded(): void {
    while (this.totalEntries > this.maxTotalEntries) {
      let victim: SessionPartition | null = null;
      for (const part of this.partitions.values()) {
        if (part.ring.size === 0) continue;
        if (
          !victim ||
          part.ring.size > victim.ring.size ||
          (part.ring.size === victim.ring.size &&
            (part.ring.peekOldest()?.cursor ?? Infinity) < (victim.ring.peekOldest()?.cursor ?? Infinity))
        ) {
          victim = part;
        }
      }
      if (!victim) break;
      const dropped = victim.ring.shiftOldest();
      if (!dropped) break;
      this.totalEntries -= 1;
      if (dropped.cursor > victim.evictedMaxCursor) victim.evictedMaxCursor = dropped.cursor;
      if (dropped.cursor > this.globalEvictedMaxCursor) this.globalEvictedMaxCursor = dropped.cursor;
    }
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

    const key = typeof event.sessionId === "string" && event.sessionId ? event.sessionId : "__global__";
    const part = this.getOrCreatePartition(key);
    const overwritten = part.ring.push(record);
    if (overwritten) {
      if (overwritten.cursor > part.evictedMaxCursor) part.evictedMaxCursor = overwritten.cursor;
      if (overwritten.cursor > this.globalEvictedMaxCursor) this.globalEvictedMaxCursor = overwritten.cursor;
    } else {
      this.totalEntries += 1;
      this.evictGlobalOverflowIfNeeded();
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
    const pageCap = sessionId ? this.partitionCapacity : this.maxTotalEntries;
    const cleanLimit =
      typeof limit === "number" && Number.isInteger(limit) && limit > 0
        ? Math.min(limit, pageCap)
        : pageCap;

    if (sessionId) {
      const part = this.partitions.get(sessionId);
      if (!part || part.ring.size === 0) {
        const evicted = part?.evictedMaxCursor ?? 0;
        return {
          events: [],
          latestCursor: this.latestCursor,
          oldestCursor: 0,
          gap: since > 0 && evicted > since,
          hasMore: false
        };
      }
      const oldestCursor = part.ring.peekOldest()?.cursor ?? 0;
      const gap = since > 0 && part.evictedMaxCursor > since;
      const { items, hasMore } = part.ring.collectAfter(since, cleanLimit);
      return { events: items, latestCursor: this.latestCursor, oldestCursor, gap, hasMore };
    }

    if (this.totalEntries === 0) {
      return {
        events: [],
        latestCursor: this.latestCursor,
        oldestCursor: 0,
        gap: since > 0 && this.globalEvictedMaxCursor > since,
        hasMore: false
      };
    }

    const oldestCursor = this.getOldestCursor();
    const gap = since > 0 && this.globalEvictedMaxCursor > since;
    const matched: CursoredAgentEvent[] = [];
    for (const part of this.partitions.values()) {
      if (part.ring.size === 0) continue;
      const { items } = part.ring.collectAfter(since, cleanLimit + 1);
      for (const ev of items) matched.push(ev);
    }
    matched.sort((a, b) => a.cursor - b.cursor);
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
    let min = 0;
    for (const part of this.partitions.values()) {
      const oldest = part.ring.peekOldest();
      if (oldest && (min === 0 || oldest.cursor < min)) {
        min = oldest.cursor;
      }
    }
    return min;
  }

  get size(): number {
    return this.totalEntries;
  }
}

export interface AdaptivePollBackoffOptions {
  minIntervalMs?: number;
  maxIntervalMs?: number;
  factor?: number;
}

/**
 * Hub 托管连接自适应退避轮询控制器：空闲期从 100ms 指数退避至 2,000ms，交互/有活动时瞬间复位。
 */
export class AdaptivePollBackoff {
  private readonly minIntervalMs: number;
  private readonly maxIntervalMs: number;
  private readonly factor: number;
  private delayMs: number;

  constructor(options: AdaptivePollBackoffOptions = {}) {
    this.minIntervalMs = Math.max(10, Math.floor(options.minIntervalMs ?? 100));
    this.maxIntervalMs = Math.max(this.minIntervalMs, Math.floor(options.maxIntervalMs ?? 2000));
    this.factor = typeof options.factor === "number" && options.factor > 1 ? options.factor : 2;
    this.delayMs = this.minIntervalMs;
  }

  onPollResult(state: { active: boolean }): number {
    if (state.active) {
      this.delayMs = this.minIntervalMs;
    } else {
      this.delayMs = Math.min(this.maxIntervalMs, Math.round(this.delayMs * this.factor));
    }
    return this.delayMs;
  }

  reset(): number {
    this.delayMs = this.minIntervalMs;
    return this.delayMs;
  }

  currentDelayMs(): number {
    return this.delayMs;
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
  sessionApprovalRules?: SessionApprovalRuleItem[];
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

export interface HubTraceContext {
  traceId?: string;
  parentSpanId?: string;
  spanId?: string;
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
  unsetEnv?: string[];
  args?: string[];
  traceContext?: HubTraceContext;
}

export interface HubEnsureSessionResult {
  ok: boolean;
  reused: boolean;
  created: boolean;
  session: HubSessionSummary;
  startCursor?: number;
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
