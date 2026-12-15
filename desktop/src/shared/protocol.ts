/**
 * Shared typed protocol between Renderer (React), Electron Main / Bridge Server,
 * and Rust Native Engine (equaxis-native).
 *
 * Single source of truth across all desktop layers.
 */

import type { MascotAction, MascotRemark } from "./mascot.js";
import type { AgentStreamEvent as BaseAgentStreamEvent } from "./protocol/agent-events.js";
import type {
  DeepLinkActionPayload,
  ManagedWindowSummary,
  WindowOpenSessionInput,
  WindowOpenSessionResult,
  WindowSetScopeInput
} from "./protocol/diagnostics.js";
import type { PaEventPayload } from "./protocol/pa.js";
import type { PtyDataEvent, PtyExitEvent } from "./protocol/pty.js";
import type { DesktopAppAction, QuickEntryReport } from "./protocol/settings.js";
import type { PreviewServerState } from "./protocol/updates-browser.js";
import type { DesktopRpcApi, DesktopRpcMethod, DesktopRpcSchema } from "./rpc/registry.js";

export type { DesktopRpcApi, DesktopRpcMethod, DesktopRpcSchema };

export type AgentStreamEvent =
  | Exclude<BaseAgentStreamEvent, { type: "agent_end" }>
  | { sessionId: string; type: "agent_end"; willRetry?: boolean; cursor?: number }
  | {
      sessionId: string;
      type: "compaction_start";
      reason?: string;
      cursor?: number;
    }
  | {
      sessionId: string;
      type: "compaction_end";
      reason?: string;
      aborted?: boolean;
      willRetry?: boolean;
      errorMessage?: string;
      cursor?: number;
    }
  | {
      sessionId: string;
      type: "auto_retry_start";
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      errorMessage?: string;
      cursor?: number;
    }
  | {
      sessionId: string;
      type: "auto_retry_end";
      success: boolean;
      attempt: number;
      finalError?: string;
      errorMessage?: string;
      cursor?: number;
    };

export type CursoredAgentStreamEvent = AgentStreamEvent & {
  cursor: number;
  timestamp?: string;
};

export interface AgentEventsDeltaPayload {
  events: CursoredAgentStreamEvent[];
  latestCursor: number;
  oldestCursor: number;
  gap: boolean;
  hasMore: boolean;
}
export * from "./protocol/approvals-background.js";
export * from "./protocol/chat.js";
export * from "./protocol/companion.js";
export * from "./protocol/fs-git.js";
export * from "./protocol/governance.js";
export * from "./protocol/hooks.js";
export * from "./protocol/marketplace.js";
export * from "./protocol/memory.js";
export * from "./protocol/models.js";
export * from "./protocol/observability.js";
export * from "./protocol/pa.js";
export * from "./protocol/task-bench.js";
export * from "./protocol/pr.js";
export * from "./protocol/projects.js";
export * from "./protocol/pty.js";
export * from "./protocol/session.js";
export * from "./protocol/settings.js";
export * from "./protocol/ssh-workspace.js";
export * from "./protocol/swarm.js";
export * from "./protocol/todos.js";
export * from "./protocol/updates-browser.js";

export type { BrowserNavigateResult, BrowserScreenshotResult } from "./browser-protocol.js";
export type {
  DeepLinkActionPayload,
  DiagnosticBundleExportInput,
  DiagnosticBundleExportResult,
  ManagedWindowSummary,
  StartupTraceSnapshot,
  StartupTraceStageName,
  StartupTraceStageRecord,
  SystemDiagnosticsSnapshot,
  WindowOpenSessionInput,
  WindowOpenSessionResult,
  WindowSetScopeInput
} from "./protocol/diagnostics.js";
export type {
  SessionForkParams,
  SessionForkResult,
  SessionReadRangeParams,
  SessionReadRangeResult,
  SessionRewindParams,
  SessionRewindResult,
  SessionSearchHit,
  SessionSearchMatchedField,
  SessionSearchParams,
  SessionSearchResult
} from "./protocol/session-ops.js";

export type SystemReloadMode = "smart" | "renderer" | "relaunch";

export interface SystemReloadResult {
  action: "reloaded" | "relaunching";
}

/**
 * 桌面端统一 API 契约（Electron Preload 与 HTTP/WS Bridge 共用）。
 * RPC 方法签名由 `DesktopRpcApi` 从单源注册表自动派生，
 * 此处仅声明运行环境信息、流式事件监听与 Electron 本地扩展能力。
 */
export interface EquaxisDesktopApi extends DesktopRpcApi {
  readonly isElectron: boolean;
  readonly platform: string;

  onPtyData(listener: (event: PtyDataEvent) => void): () => void;
  onPtyExit(listener: (event: PtyExitEvent) => void): () => void;
  onAgentEvent(listener: (event: AgentStreamEvent) => void): () => void;
  onPreviewEvent(listener: (state: PreviewServerState) => void): () => void;
  onPaEvent(handler: (event: PaEventPayload) => void): () => void;
  onAppAction?(listener: (action: DesktopAppAction) => void): () => void;
  onDeepLink?(listener: (link: DeepLinkActionPayload) => void): () => void;

  windowAction?(action: "minimize" | "maximize" | "close"): Promise<void>;
  getZoomFactor?(): number;
  setZoomFactor?(factor: number): number;
  windowOpenSession?(params: WindowOpenSessionInput): Promise<WindowOpenSessionResult>;
  windowSetScope?(params: WindowSetScopeInput): Promise<ManagedWindowSummary | null>;
  windowList?(): Promise<ManagedWindowSummary[]>;
  mascotGesture?(action: MascotAction): Promise<void>;
  mascotRemark?(kind: MascotRemark | null): Promise<void>;
  resetMascotPosition?(): Promise<void>;
  quickEntryStatus?(rejected?: string): Promise<QuickEntryReport>;
  quickEntryDetect?(combo?: string): Promise<string | null>;
  openExternal?(url: string): Promise<void>;
  openPath?(targetPath: string, options?: { mode?: "reveal" | "open" }): Promise<void>;
  getPathForFile?(file: File): string | null;
  systemFlashAttention?(): Promise<void>;
  systemReload?(params?: { mode?: SystemReloadMode }): Promise<SystemReloadResult>;
  registerMcpSandboxDoc?(html: string): Promise<string>;
  clipboardReadText?(): Promise<string>;
  clipboardWriteText?(text: string): Promise<void>;
}
