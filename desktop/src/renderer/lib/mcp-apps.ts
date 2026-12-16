/**
 * MCP Apps（ui://）沙箱化交互式工具资源校验、严格 CSP 注入与 postMessage 桥接纯函数模块。
 *
 * 注意：本模块保持零 DOM / 零 Node 依赖，供 Renderer 组件与独立测试共用。
 */

export {
  MCP_APP_ALLOWED_MIME_TYPES,
  MCP_APP_MAX_HTML_BYTES,
  MCP_APP_MAX_URI_LENGTH,
  formatMcpAppBytes,
  measureUtf8ByteLength,
  normalizeMcpAppMimeType,
  normalizeMcpAppResource,
  validateMcpAppResource,
  type McpAppAllowedMimeType,
  type McpAppRawResourceLike,
  type McpAppResourceInput,
  type McpAppSampleResource,
  type McpAppValidationResult,
  type NormalizedMcpAppResource
} from "./mcp-apps/validate";

export {
  MCP_APP_IFRAME_SANDBOX,
  MCP_APP_STRICT_CSP,
  buildSandboxedMcpAppDocument,
  type BuildSandboxedMcpAppOptions
} from "./mcp-apps/html-sanitize";

export {
  MCP_APP_BRIDGE_MESSAGE_TYPES,
  MCP_APP_DEFAULT_HEIGHT,
  MCP_APP_MAX_HEIGHT,
  MCP_APP_MIN_HEIGHT,
  clampMcpAppHeight,
  parseMcpAppBridgeMessage,
  type McpAppBridgeMessage,
  type McpAppBridgeMessageType,
  type McpAppNotifyLevel
} from "./mcp-apps/bridge";

export {
  MCP_APP_MAX_INLINE_ITEMS,
  extractMcpAppResourcesFromToolOutput,
  normalizeMcpAppResourceCandidate
} from "./mcp-apps/extract";

export {
  buildMcpAppActionResponseEnvelope,
  createMcpAppActionBridge,
  createMcpAppDevStateStore,
  isAllowedBridgeOrigin,
  type McpAppActionBridgeCode,
  type McpAppActionBridgePolicy,
  type McpAppActionBridgeResult,
  type McpAppActionRequest,
  type McpAppActionResponseEnvelope,
  type McpAppActionTier,
  type McpAppConfirmRequest,
  type McpAppDevAppState,
  type McpAppDevLogEntry,
  type McpAppDevLogKind,
  type McpAppDevStateStore,
  type McpAppPolicyCheckResult,
  type PostMessageTarget
} from "./mcp-apps/action-bridge";

export { BUILTIN_MCP_APP_SAMPLES } from "./mcp-app-samples";
