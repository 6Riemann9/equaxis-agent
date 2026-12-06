/** 主进程冷启动各阶段标识 */
export type StartupTraceStageName =
  | "processStart"
  | "readSettings"
  | "whenReady"
  | "runtimeInit"
  | "windowReady"
  | "rendererFirstPaint";

/** 单个冷启动阶段的耗时与时间戳记录 */
export interface StartupTraceStageRecord {
  stage: StartupTraceStageName;
  /** 自 processStart 起的单调偏移毫秒数 */
  offsetMs: number;
  /** 相对于上一已记录阶段的增量耗时（毫秒） */
  deltaMs: number;
  /** 记录该阶段时的 ISO-8601 时间戳 */
  timestamp: string;
}

/** 主进程冷启动分段性能只读快照 */
export interface StartupTraceSnapshot {
  readonly processStartedAt: string;
  readonly totalElapsedMs: number;
  readonly suppressedWarnings: number;
  readonly stages: readonly StartupTraceStageRecord[];
}

/** `systemDiagnostics` RPC 返回结构 */
export interface SystemDiagnosticsSnapshot {
  startupTrace: StartupTraceSnapshot;
  platform: string;
  nodeVersion: string;
  electronVersion: string | null;
  uptimeMs: number;
}
