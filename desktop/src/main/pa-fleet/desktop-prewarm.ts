import path from "node:path";
import { normalizeFsPath } from "../../shared/path-utils.js";
import type { PaWarmPoolStatus, PermissionMode } from "../../shared/protocol.js";
import type { PaFleetRuntimeHost } from "./shared.js";

const DEFAULT_PREWARM_TTL_MS = 10 * 60_000;
const DEFAULT_REFILL_DELAY_MS = 20;
const MAX_TRACKED_UNCLAIMED_IDS = 32;

export interface DesktopPrewarmTarget {
  cwd: string;
  permissionMode?: PermissionMode;
  executionEnv?: string;
  modelKey?: string;
}

export interface DesktopPrewarmResult {
  ok: boolean;
  warmPool: PaWarmPoolStatus;
  cwd: string;
  reusedWarm: boolean;
  error?: string;
}

export interface DesktopPrewarmClaimResult {
  sessionId: string;
  sessionFile: string;
  cwd: string;
  permissionMode: PermissionMode;
  warmHit: true;
}

export interface DesktopPrewarmOptions {
  host: PaFleetRuntimeHost;
  ttlMs?: number;
  refillDelayMs?: number;
  onStatusChange?: () => void;
}

interface WarmCandidate {
  key: string;
  sessionId: string;
  sessionFile: string;
  cwd: string;
  permissionMode: PermissionMode;
  createdAt: number;
}

/**
 * 桌面端候选新会话预热池。
 * 严格遵循单机单槽位、同上下文（工作区、权限模式、执行环境、模型）匹配、
 * 原子认领与跨工作区隔离约束；未认领的空会话不暴露给远端历史列表。
 */
export class DesktopPrewarmManager {
  private readonly host: PaFleetRuntimeHost;
  private readonly ttlMs: number;
  private readonly refillDelayMs: number;
  private readonly onStatusChange?: () => void;
  private readonly unclaimedSessionIds = new Set<string>();

  private currentEntry: WarmCandidate | null = null;
  private inFlight: { key: string; cwd: string; promise: Promise<DesktopPrewarmResult> } | null = null;
  private refillTimer: ReturnType<typeof setTimeout> | null = null;
  private hits = 0;
  private misses = 0;
  private warmDurationMs: number | null = null;
  private epoch = 0;
  private disposed = false;

  constructor(options: DesktopPrewarmOptions) {
    this.host = options.host;
    this.ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_PREWARM_TTL_MS);
    this.refillDelayMs = Math.max(0, options.refillDelayMs ?? DEFAULT_REFILL_DELAY_MS);
    this.onStatusChange = options.onStatusChange;
  }

  private buildKey(target: DesktopPrewarmTarget): {
    key: string;
    resolvedCwd: string;
    permissionMode: PermissionMode;
  } {
    const resolvedCwd = path.resolve(target.cwd);
    const normalizedCwd = normalizeFsPath(resolvedCwd);
    const permissionMode: PermissionMode = target.permissionMode ?? "default";
    const executionEnv = (target.executionEnv ?? "").trim();
    const modelKey = (target.modelKey ?? "").trim();
    return {
      key: `${normalizedCwd}\u0000${permissionMode}\u0000${executionEnv}\u0000${modelKey}`,
      resolvedCwd,
      permissionMode
    };
  }

  private trackUnclaimed(sessionId: string): void {
    if (!sessionId) return;
    if (this.unclaimedSessionIds.size >= MAX_TRACKED_UNCLAIMED_IDS) {
      const oldest = this.unclaimedSessionIds.values().next().value;
      if (oldest) this.unclaimedSessionIds.delete(oldest);
    }
    this.unclaimedSessionIds.add(sessionId);
  }

  private evictExpired(): void {
    if (!this.currentEntry) return;
    if (Date.now() - this.currentEntry.createdAt > this.ttlMs) {
      this.currentEntry = null;
    }
  }

  private clearRefillTimer(): void {
    if (this.refillTimer) {
      clearTimeout(this.refillTimer);
      this.refillTimer = null;
    }
  }

  private scheduleRefill(target: DesktopPrewarmTarget): void {
    this.clearRefillTimer();
    if (this.disposed) return;
    this.refillTimer = setTimeout(() => {
      this.refillTimer = null;
      if (this.disposed) return;
      void this.prewarm(target).catch(() => {
        // catch-ok: 后台补温失败不得影响主派单链路
      });
    }, this.refillDelayMs);
    this.refillTimer.unref?.();
  }

  async prewarm(target: DesktopPrewarmTarget): Promise<DesktopPrewarmResult> {
    if (this.disposed) {
      return {
        ok: false,
        warmPool: this.getStatus(),
        cwd: path.resolve(target.cwd),
        reusedWarm: false,
        error: "prewarm manager disposed"
      };
    }

    this.evictExpired();
    this.clearRefillTimer();

    const { key, resolvedCwd, permissionMode } = this.buildKey(target);
    if (this.currentEntry && this.currentEntry.key === key) {
      return {
        ok: true,
        warmPool: this.getStatus(),
        cwd: this.currentEntry.cwd,
        reusedWarm: true
      };
    }

    if (this.inFlight && this.inFlight.key === key) {
      return await this.inFlight.promise;
    }

    // 仅允许保留一个候选空会话，切换上下文时立即置换旧槽位
    if (this.currentEntry && this.currentEntry.key !== key) {
      this.currentEntry = null;
    }

    this.epoch += 1;
    const myEpoch = this.epoch;
    const startedAt = Date.now();

    const task = (async (): Promise<DesktopPrewarmResult> => {
      try {
        const created = await this.host.sessionsCreate({
          cwd: resolvedCwd,
          permissionMode
        });
        const durationMs = Math.max(0, Date.now() - startedAt);
        this.trackUnclaimed(created.session.id);

        if (this.disposed || this.epoch !== myEpoch) {
          return {
            ok: false,
            warmPool: this.getStatus(),
            cwd: resolvedCwd,
            reusedWarm: false,
            error: "prewarm superseded"
          };
        }

        const effectiveMode = created.session.permissionMode ?? permissionMode;
        this.currentEntry = {
          key,
          sessionId: created.session.id,
          sessionFile: created.session.path,
          cwd: created.session.cwd || resolvedCwd,
          permissionMode: effectiveMode,
          createdAt: Date.now()
        };
        this.warmDurationMs = durationMs;
        this.inFlight = null;
        this.onStatusChange?.();
        return {
          ok: true,
          warmPool: this.getStatus(),
          cwd: this.currentEntry.cwd,
          reusedWarm: false
        };
      } catch (err) {
        if (this.epoch === myEpoch) {
          this.inFlight = null;
          this.onStatusChange?.();
        }
        return {
          ok: false,
          warmPool: this.getStatus(),
          cwd: resolvedCwd,
          reusedWarm: false,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    })();

    this.inFlight = { key, cwd: resolvedCwd, promise: task };
    this.onStatusChange?.();
    return await task;
  }

  claim(target: DesktopPrewarmTarget): DesktopPrewarmClaimResult | null {
    this.evictExpired();
    const { key } = this.buildKey(target);
    if (!this.currentEntry || this.currentEntry.key !== key) {
      this.misses += 1;
      this.onStatusChange?.();
      return null;
    }

    const entry = this.currentEntry;
    this.currentEntry = null;
    this.unclaimedSessionIds.delete(entry.sessionId);
    this.hits += 1;
    this.onStatusChange?.();
    this.scheduleRefill(target);

    return {
      sessionId: entry.sessionId,
      sessionFile: entry.sessionFile,
      cwd: entry.cwd,
      permissionMode: entry.permissionMode,
      warmHit: true
    };
  }

  isReserved(sessionId: string): boolean {
    return this.unclaimedSessionIds.has(sessionId);
  }

  getStatus(): PaWarmPoolStatus {
    this.evictExpired();
    return {
      ready: Boolean(this.currentEntry),
      warming: Boolean(this.inFlight),
      hits: this.hits,
      misses: this.misses,
      cwd: this.currentEntry?.cwd ?? this.inFlight?.cwd ?? null,
      warmDurationMs: this.warmDurationMs
    };
  }

  clear(): void {
    this.epoch += 1;
    this.clearRefillTimer();
    const hadState = Boolean(this.currentEntry || this.inFlight);
    this.currentEntry = null;
    this.inFlight = null;
    if (hadState) {
      this.onStatusChange?.();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }
}
