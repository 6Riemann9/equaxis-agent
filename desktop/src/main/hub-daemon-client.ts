/**
 * Hub Daemon 客户端统一门面（瘦重导出入口，零 `importRepoModule` 依赖）。
 * 具体客户端逻辑拆至 `hub-daemon-core.ts`，托管 `AgentBackend` 拆至 `hub-daemon-backend.ts`。
 */

export { HubDaemonClient } from "./hub-daemon-core.js";
export { HubDaemonBackend, type HubDaemonBackendOptions } from "./hub-daemon-backend.js";
export {
  AdaptivePollBackoff,
  DEFAULT_ENSURE_SESSION_TIMEOUT_MS,
  DEFAULT_HUB_PORT,
  EventCursorRingBuffer,
  HubDaemonClientError,
  resolveEnsureSessionTimeoutMs,
  type AdaptivePollBackoffOptions,
  type CursoredAgentEvent,
  type EventCursorQueryResult,
  type HubDaemonClientOptions,
  type HubDaemonStatus,
  type HubEnsureSessionParams,
  type HubEnsureSessionResult,
  type HubEventsPage,
  type HubSessionApprovalItem,
  type HubSessionSummary,
  type HubTraceContext
} from "./hub-daemon-types.js";
