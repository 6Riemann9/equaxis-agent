import type {
  StartupTraceSnapshot,
  StartupTraceStageName,
  StartupTraceStageRecord
} from "../shared/protocol/diagnostics.js";

/** 主进程冷启动按时序排列的固定阶段列表 */
export const STARTUP_TRACE_STAGES = [
  "processStart",
  "readSettings",
  "whenReady",
  "runtimeInit",
  "windowReady",
  "rendererFirstPaint"
] as const satisfies readonly StartupTraceStageName[];

export interface StartupTracerOptions {
  /** 单调毫秒时钟（默认优先使用 performance.now） */
  nowMs?: () => number;
  /** 墙上时钟毫秒时间戳（用于生成可读 ISO 时间戳） */
  wallClockMs?: () => number;
}

export interface StartupTracer {
  mark: (stage: StartupTraceStageName, options?: { force?: boolean }) => boolean;
  hasStage: (stage: StartupTraceStageName) => boolean;
  incrementSuppressedWarnings: (delta?: number) => number;
  getSuppressedWarnings: () => number;
  snapshot: () => StartupTraceSnapshot;
  reset: () => void;
}

interface RecordedStagePoint {
  offsetMs: number;
  timestamp: string;
}

function defaultMonotonicNowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function roundMs(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 100) / 100;
}

/**
 * 创建冷启动分段耗时追踪器：
 * - 基于单调时钟记录各阶段偏移毫秒数与阶段间 delta；
 * - 对外仅暴露深度冻结的只读快照，防止外部篡改性能遥测数据。
 */
export function createStartupTracer(options: StartupTracerOptions = {}): StartupTracer {
  const nowMs = options.nowMs ?? defaultMonotonicNowMs;
  const wallClockMs = options.wallClockMs ?? Date.now;

  let baseMonotonicMs = nowMs();
  let baseWallMs = wallClockMs();
  let processStartedAt = new Date(baseWallMs).toISOString();
  let suppressedWarnings = 0;
  const recorded = new Map<StartupTraceStageName, RecordedStagePoint>();

  const recordPoint = (stage: StartupTraceStageName, force = false): boolean => {
    if (!force && recorded.has(stage)) return false;
    const offsetMs = roundMs(Math.max(0, nowMs() - baseMonotonicMs));
    const timestamp = new Date(baseWallMs + offsetMs).toISOString();
    recorded.set(stage, { offsetMs, timestamp });
    return true;
  };

  recordPoint("processStart", true);

  return {
    mark: (stage, markOpts) => recordPoint(stage, Boolean(markOpts?.force)),
    hasStage: (stage) => recorded.has(stage),
    incrementSuppressedWarnings: (delta = 1) => {
      const step = Number.isFinite(delta) && delta > 0 ? Math.floor(delta) : 0;
      suppressedWarnings += step;
      return suppressedWarnings;
    },
    getSuppressedWarnings: () => suppressedWarnings,
    snapshot: () => {
      const stages: StartupTraceStageRecord[] = [];
      let prevOffset = 0;
      for (const stage of STARTUP_TRACE_STAGES) {
        const point = recorded.get(stage);
        if (!point) continue;
        const deltaMs = stages.length === 0 ? 0 : roundMs(Math.max(0, point.offsetMs - prevOffset));
        prevOffset = point.offsetMs;
        stages.push(
          Object.freeze({
            stage,
            offsetMs: point.offsetMs,
            deltaMs,
            timestamp: point.timestamp
          })
        );
      }
      const totalElapsedMs = stages.length > 0 ? stages[stages.length - 1].offsetMs : 0;
      return Object.freeze({
        processStartedAt,
        totalElapsedMs,
        suppressedWarnings,
        stages: Object.freeze(stages)
      });
    },
    reset: () => {
      baseMonotonicMs = nowMs();
      baseWallMs = wallClockMs();
      processStartedAt = new Date(baseWallMs).toISOString();
      suppressedWarnings = 0;
      recorded.clear();
      recordPoint("processStart", true);
    }
  };
}

export interface WarningProcessLike {
  emitWarning: (...args: any[]) => void;
}

export interface StartupWarningFilterOptions {
  proc?: WarningProcessLike;
  tracer?: StartupTracer;
  onSuppressed?: (message: string) => void;
}

export interface StartupWarningFilterHandle {
  installed: boolean;
  alreadyInstalled: boolean;
  dispose: () => void;
}

const installedWarningFilters = new WeakMap<object, StartupWarningFilterHandle>();

function extractWarningInfo(
  warning: unknown,
  typeOrOptions?: unknown
): { type: string; message: string } {
  const message =
    warning instanceof Error
      ? warning.message || warning.name || ""
      : typeof warning === "string"
        ? warning
        : "";
  let type = "";
  if (typeof typeOrOptions === "string") {
    type = typeOrOptions;
  } else if (typeOrOptions && typeof typeOrOptions === "object") {
    const rec = typeOrOptions as { type?: unknown };
    if (typeof rec.type === "string") type = rec.type;
  }
  if (!type && warning instanceof Error) {
    type = warning.name || "";
  }
  return { type: type.trim(), message };
}

/** 判断告警是否为 Node `node:sqlite` 触发的 `ExperimentalWarning` 启动噪声 */
export function isSuppressedSqliteExperimentalWarning(
  warning: unknown,
  typeOrOptions?: unknown
): boolean {
  const { type, message } = extractWarningInfo(warning, typeOrOptions);
  const isExperimental =
    type === "ExperimentalWarning" ||
    (!type && /\bExperimentalWarning\b/i.test(message));
  return isExperimental && /\bsqlite\b/i.test(message);
}

/**
 * 幂等拦截主进程中 `node:sqlite` 产生的 `ExperimentalWarning: SQLite` 启动噪声，
 * 其余告警（如 DeprecationWarning 或非 SQLite 告警）原样透传。
 */
export function installStartupWarningFilter(
  options: StartupWarningFilterOptions = {}
): StartupWarningFilterHandle {
  const proc = options.proc ?? process;
  const existing = installedWarningFilters.get(proc);
  if (existing) {
    return {
      installed: true,
      alreadyInstalled: true,
      dispose: existing.dispose
    };
  }

  const origEmitWarning = proc.emitWarning as (...args: unknown[]) => void;
  if (typeof origEmitWarning !== "function") {
    return {
      installed: false,
      alreadyInstalled: false,
      dispose: () => {}
    };
  }

  let disposed = false;
  const wrappedEmitWarning = function (
    this: unknown,
    warning: unknown,
    typeOrOptions?: unknown,
    ...rest: unknown[]
  ): void {
    if (!disposed && isSuppressedSqliteExperimentalWarning(warning, typeOrOptions)) {
      options.tracer?.incrementSuppressedWarnings(1);
      const { message } = extractWarningInfo(warning, typeOrOptions);
      options.onSuppressed?.(message);
      return;
    }
    origEmitWarning.apply(proc, [warning, typeOrOptions, ...rest]);
  };

  proc.emitWarning = wrappedEmitWarning;

  const handle: StartupWarningFilterHandle = {
    installed: true,
    alreadyInstalled: false,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (proc.emitWarning === wrappedEmitWarning) {
        proc.emitWarning = origEmitWarning;
      }
      installedWarningFilters.delete(proc);
    }
  };
  installedWarningFilters.set(proc, handle);
  return handle;
}

export const defaultStartupTracer: StartupTracer = createStartupTracer();

export function markStartupStage(
  stage: StartupTraceStageName,
  options?: { force?: boolean }
): boolean {
  return defaultStartupTracer.mark(stage, options);
}

export function getStartupTraceSnapshot(): StartupTraceSnapshot {
  return defaultStartupTracer.snapshot();
}

export function resetStartupTraceForTests(): void {
  defaultStartupTracer.reset();
}
