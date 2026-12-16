import crypto from "node:crypto";
import type {
  PaDispatchStatusResult,
  PaDispatchStatusState,
  PaRemoteDispatchResult,
  PaResumeSessionResult,
  PaStreamEvent
} from "../../shared/protocol.js";

const DEFAULT_DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_DEDUP_ENTRIES = 2_000;
const DEFAULT_MAX_EVENTS_PER_SESSION = 500;
const DEFAULT_MAX_STREAM_SESSIONS = 256;

/** 单条派单指令的幂等执行记录 */
export interface DispatchDedupRecord {
  cmdId: string;
  payloadHash: string;
  status: PaDispatchStatusState;
  sessionId?: string;
  turnId?: string;
  sessionFile?: string;
  cwd?: string;
  result?: PaRemoteDispatchResult;
  error?: string;
  createdAtMs: number;
  updatedAtMs: number;
  updatedAt: string;
}

export type DispatchBeginResult =
  | { kind: "new"; record: DispatchDedupRecord }
  | { kind: "duplicate"; record: DispatchDedupRecord }
  | { kind: "conflict"; expectedHash: string };

/**
 * 派单幂等去重台账：
 * 以 cmdId 为主键保存 24 小时执行状态与载荷摘要，防止断线重连或离线队列重投触发重复扣费与重复执行。
 */
export class DispatchDedupLedger {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, DispatchDedupRecord>();

  constructor(opts?: { ttlMs?: number; maxEntries?: number }) {
    this.ttlMs = Math.max(1_000, Number(opts?.ttlMs ?? DEFAULT_DEDUP_TTL_MS));
    this.maxEntries = Math.max(16, Number(opts?.maxEntries ?? DEFAULT_MAX_DEDUP_ENTRIES));
  }

  private prune(nowMs = Date.now()): void {
    for (const [id, rec] of this.entries.entries()) {
      if (nowMs - rec.updatedAtMs > this.ttlMs) {
        this.entries.delete(id);
      }
    }
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      this.entries.delete(oldestKey);
    }
  }

  /** 原子登记或校验一次派单请求，拒绝同 cmdId 不同载荷的重放攻击 */
  begin(cmdId: string, payloadHash: string): DispatchBeginResult {
    const cleanId = String(cmdId ?? "").trim();
    if (!cleanId) {
      throw new Error("cmdId is required for idempotent dispatch");
    }
    const nowMs = Date.now();
    this.prune(nowMs);
    const existing = this.entries.get(cleanId);
    if (existing) {
      if (payloadHash && existing.payloadHash && existing.payloadHash !== payloadHash) {
        return { kind: "conflict", expectedHash: existing.payloadHash };
      }
      return { kind: "duplicate", record: existing };
    }
    const rec: DispatchDedupRecord = {
      cmdId: cleanId,
      payloadHash,
      status: "received",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      updatedAt: new Date(nowMs).toISOString()
    };
    this.entries.set(cleanId, rec);
    this.prune(nowMs);
    return { kind: "new", record: rec };
  }

  /** 更新进行中的派单阶段与关联会话/轮次标识 */
  updateStage(
    cmdId: string,
    patch: Partial<
      Pick<DispatchDedupRecord, "status" | "sessionId" | "turnId" | "sessionFile" | "cwd" | "error">
    >
  ): DispatchDedupRecord | null {
    const rec = this.entries.get(cmdId);
    if (!rec) return null;
    const nowMs = Date.now();
    const next: DispatchDedupRecord = {
      ...rec,
      ...patch,
      updatedAtMs: nowMs,
      updatedAt: new Date(nowMs).toISOString()
    };
    this.entries.delete(cmdId);
    this.entries.set(cmdId, next);
    return next;
  }

  /** 标记派单成功并缓存幂等返回结果 */
  complete(cmdId: string, result: PaRemoteDispatchResult): DispatchDedupRecord | null {
    const rec = this.entries.get(cmdId);
    if (!rec) return null;
    const nowMs = Date.now();
    const next: DispatchDedupRecord = {
      ...rec,
      status: "completed",
      sessionId: result.sessionId ?? rec.sessionId,
      sessionFile: result.sessionFile ?? rec.sessionFile,
      cwd: result.cwd ?? rec.cwd,
      result,
      updatedAtMs: nowMs,
      updatedAt: new Date(nowMs).toISOString()
    };
    this.entries.delete(cmdId);
    this.entries.set(cmdId, next);
    return next;
  }

  /** 标记派单失败 */
  fail(cmdId: string, error: string): DispatchDedupRecord | null {
    const rec = this.entries.get(cmdId);
    if (!rec) return null;
    const nowMs = Date.now();
    const next: DispatchDedupRecord = {
      ...rec,
      status: "failed",
      error,
      updatedAtMs: nowMs,
      updatedAt: new Date(nowMs).toISOString()
    };
    this.entries.delete(cmdId);
    this.entries.set(cmdId, next);
    return next;
  }

  /** 查询派单执行状态，供客户端断线重连后补偿查询 */
  getStatus(cmdId: string): PaDispatchStatusResult {
    const cleanId = String(cmdId ?? "").trim();
    this.prune();
    const rec = cleanId ? this.entries.get(cleanId) : undefined;
    if (!rec) {
      return { ok: true, cmdId: cleanId, status: "unknown" };
    }
    return {
      ok: true,
      cmdId: rec.cmdId,
      status: rec.status,
      ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
      ...(rec.turnId ? { turnId: rec.turnId } : {}),
      ...(rec.result ? { result: rec.result } : {}),
      ...(rec.error ? { error: rec.error } : {}),
      updatedAt: rec.updatedAt
    };
  }
}

interface SessionRingEntry {
  streamId: string;
  lastSeq: number;
  events: PaStreamEvent[];
}

/**
 * 会话级流式事件环形缓冲：
 * 为每个 sessionId 分配进程期内唯一的 streamId 与单调递增 seq，支持断线重连通过 resume_session 增量补帧。
 */
export class SessionStreamRingBuffer {
  private readonly maxEventsPerSession: number;
  private readonly maxSessions: number;
  private readonly sessions = new Map<string, SessionRingEntry>();
  private identityKey = "";

  constructor(opts?: { maxEventsPerSession?: number; maxSessions?: number }) {
    this.maxEventsPerSession = Math.max(
      16,
      Number(opts?.maxEventsPerSession ?? DEFAULT_MAX_EVENTS_PER_SESSION)
    );
    this.maxSessions = Math.max(8, Number(opts?.maxSessions ?? DEFAULT_MAX_STREAM_SESSIONS));
  }

  /** 绑定当前连接身份键；当节点或中继身份变化时立即清空旧恢复缓存 */
  bindIdentity(key: string): void {
    const normalized = String(key ?? "");
    if (this.identityKey !== normalized) {
      this.identityKey = normalized;
      this.sessions.clear();
    }
  }

  /** 清空全部会话流式恢复缓存 */
  clear(): void {
    this.sessions.clear();
    this.identityKey = "";
  }

  private getOrCreateEntry(sessionId: string): SessionRingEntry {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, existing);
      return existing;
    }
    const created: SessionRingEntry = {
      streamId: `s_${crypto.randomBytes(6).toString("hex")}`,
      lastSeq: 0,
      events: []
    };
    this.sessions.set(sessionId, created);
    while (this.sessions.size > this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value;
      if (!oldestKey) break;
      this.sessions.delete(oldestKey);
    }
    return created;
  }

  /** 为出站事件注入 streamId 与严格单调 seq 并写入环形缓冲 */
  stampEvent<T extends Record<string, unknown>>(sessionId: string, event: T): T & { streamId?: string; seq?: number } {
    const cleanSid = String(sessionId ?? "").trim();
    if (!cleanSid || cleanSid === "__node__") {
      return event;
    }
    const entry = this.getOrCreateEntry(cleanSid);
    entry.lastSeq += 1;
    const stamped = {
      ...event,
      streamId: entry.streamId,
      seq: entry.lastSeq
    };
    entry.events.push(stamped as unknown as PaStreamEvent);
    if (entry.events.length > this.maxEventsPerSession) {
      entry.events.splice(0, entry.events.length - this.maxEventsPerSession);
    }
    return stamped;
  }

  /** 按 streamId 与 lastSeq 尝试增量恢复；流代号失配或窗口溢出时通知客户端全量拉历史 */
  resume(sessionId: string, streamId?: string, lastSeq = 0): PaResumeSessionResult {
    const cleanSid = String(sessionId ?? "").trim();
    const cleanStreamId = String(streamId ?? "").trim();
    const normalizedLastSeq = Number.isFinite(lastSeq) && lastSeq > 0 ? Math.floor(lastSeq) : 0;
    const entry = cleanSid ? this.sessions.get(cleanSid) : undefined;
    if (!entry) {
      return {
        ok: true,
        sessionId: cleanSid,
        streamId: "",
        events: [],
        snapshotRequired: true,
        lastSeq: 0
      };
    }
    if (!cleanStreamId || cleanStreamId !== entry.streamId) {
      return {
        ok: true,
        sessionId: cleanSid,
        streamId: entry.streamId,
        events: [],
        snapshotRequired: true,
        lastSeq: entry.lastSeq
      };
    }
    if (normalizedLastSeq >= entry.lastSeq) {
      return {
        ok: true,
        sessionId: cleanSid,
        streamId: entry.streamId,
        events: [],
        snapshotRequired: false,
        lastSeq: entry.lastSeq
      };
    }
    const minAvailableSeq = entry.events.length > 0 ? Number(entry.events[0].seq ?? 1) : entry.lastSeq + 1;
    if (normalizedLastSeq + 1 < minAvailableSeq) {
      return {
        ok: true,
        sessionId: cleanSid,
        streamId: entry.streamId,
        events: [],
        snapshotRequired: true,
        lastSeq: entry.lastSeq
      };
    }
    const delta = entry.events.filter((ev) => Number(ev.seq ?? 0) > normalizedLastSeq);
    return {
      ok: true,
      sessionId: cleanSid,
      streamId: entry.streamId,
      events: delta,
      snapshotRequired: false,
      lastSeq: entry.lastSeq
    };
  }
}
