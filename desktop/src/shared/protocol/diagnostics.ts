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

/** `diagnosticsExportBundle` RPC 入参 */
export interface DiagnosticBundleExportInput {
  cwd?: string;
  outputDir?: string;
}

/** 一键脱敏诊断包 ZIP 导出结果 */
export interface DiagnosticBundleExportResult {
  ok: boolean;
  filePath: string;
  fileName: string;
  byteLength: number;
  entryCount: number;
  entries: string[];
  redactedCount: number;
  generatedAt: string;
  error?: string;
}

/** 多窗口工作台受管窗口摘要 */
export interface ManagedWindowSummary {
  windowId: string;
  isPrimary: boolean;
  sessionId?: string;
  projectRoot?: string;
  compact?: boolean;
  focused: boolean;
  visible: boolean;
}

export interface WindowOpenSessionInput {
  sessionId: string;
  projectRoot?: string;
  compact?: boolean;
}

export interface WindowOpenSessionResult {
  windowId: string;
  reused: boolean;
}

export interface WindowSetScopeInput {
  sessionId?: string;
  projectRoot?: string;
  compact?: boolean;
}

/** `equaxis://` 白名单深度链接解析结果 */
export type DeepLinkActionPayload =
  | {
      kind: "open";
      rawUrl: string;
      sessionId: string;
      projectRoot?: string;
      compact: boolean;
    }
  | {
      kind: "project";
      rawUrl: string;
      projectRoot: string;
    }
  | {
      kind: "teleport";
      rawUrl: string;
      sessionId: string;
      code?: string;
    };
