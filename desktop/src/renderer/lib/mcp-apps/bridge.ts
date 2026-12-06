/**
 * MCP Apps 沙箱 iframe postMessage 桥接载荷校验、JSON 净化与高度夹紧模块。
 */

import { CONTROL_CHAR_RE, isPlainObject } from "./validate";

/** 沙箱 iframe 自适应高度夹紧区间（像素） */
export const MCP_APP_MIN_HEIGHT = 80;
export const MCP_APP_MAX_HEIGHT = 2400;
export const MCP_APP_DEFAULT_HEIGHT = 360;

/** 允许跨越 iframe postMessage 边界的消息类型白名单 */
export const MCP_APP_BRIDGE_MESSAGE_TYPES = [
  "mcp:ready",
  "mcp:resize",
  "mcp:action",
  "mcp:notify"
] as const;

export type McpAppBridgeMessageType = (typeof MCP_APP_BRIDGE_MESSAGE_TYPES)[number];

export type McpAppNotifyLevel = "info" | "success" | "warn" | "error";

export type McpAppBridgeMessage =
  | {
      type: "mcp:ready";
      title?: string;
    }
  | {
      type: "mcp:resize";
      height: number;
    }
  | {
      type: "mcp:action";
      action: string;
      params?: Record<string, unknown>;
    }
  | {
      type: "mcp:notify";
      level: McpAppNotifyLevel;
      message: string;
    };

const ALLOWED_MESSAGE_TYPE_SET = new Set<string>(MCP_APP_BRIDGE_MESSAGE_TYPES);
const ALLOWED_NOTIFY_LEVELS = new Set<McpAppNotifyLevel>(["info", "success", "warn", "error"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** 深度克隆并净化来自沙箱 iframe 的参数对象，阻断原型污染与超大载荷 */
function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 6) {
    throw new Error("载荷嵌套深度超过限制");
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    if (typeof value === "string" && value.length > 8192) {
      return `${value.slice(0, 8192)}...`;
    }
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((item) => sanitizeJsonValue(item, depth + 1));
  }
  if (isPlainObject(value)) {
    const clean: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k) || v === undefined) continue;
      if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") {
        throw new Error("载荷包含不可序列化字段");
      }
      if (count >= 64) break;
      clean[k] = sanitizeJsonValue(v, depth + 1);
      count += 1;
    }
    return clean;
  }
  throw new Error("载荷包含非 JSON 安全对象");
}

/** 将 resize 高度严格夹紧在 [80, 2400] 区间内 */
export function clampMcpAppHeight(height: number): number {
  return Math.round(Math.min(MCP_APP_MAX_HEIGHT, Math.max(MCP_APP_MIN_HEIGHT, height)));
}

/**
 * 校验并解析来自沙箱 iframe 的 postMessage 桥接载荷：
 * - 校验 expectedNonce 与消息内 nonce 严格相等；
 * - 仅允许 mcp:ready / mcp:resize / mcp:action / mcp:notify 四类消息；
 * - 对 mcp:resize 高度做 80..2400 夹紧；
 * - 拒绝任何未知消息或非法载荷，返回 null。
 */
export function parseMcpAppBridgeMessage(
  raw: unknown,
  expectedNonce: string
): McpAppBridgeMessage | null {
  if (typeof expectedNonce !== "string" || expectedNonce.length === 0) {
    return null;
  }
  if (!isPlainObject(raw)) {
    return null;
  }

  const nonce = raw.nonce;
  if (typeof nonce !== "string" || nonce !== expectedNonce) {
    return null;
  }

  const msgType = raw.type;
  if (typeof msgType !== "string" || !ALLOWED_MESSAGE_TYPE_SET.has(msgType)) {
    return null;
  }

  let payloadObj: Record<string, unknown> | undefined;
  if (raw.payload !== undefined) {
    if (!isPlainObject(raw.payload)) {
      return null;
    }
    payloadObj = raw.payload;
  }

  switch (msgType as McpAppBridgeMessageType) {
    case "mcp:ready": {
      const rawTitle = payloadObj?.title ?? raw.title;
      if (rawTitle !== undefined && typeof rawTitle !== "string") {
        return null;
      }
      const title =
        typeof rawTitle === "string"
          ? rawTitle.replace(CONTROL_CHAR_RE, "").trim().slice(0, 200)
          : undefined;
      return title ? { type: "mcp:ready", title } : { type: "mcp:ready" };
    }

    case "mcp:resize": {
      const rawHeight = payloadObj?.height ?? raw.height;
      if (typeof rawHeight !== "number" || !Number.isFinite(rawHeight)) {
        return null;
      }
      return {
        type: "mcp:resize",
        height: clampMcpAppHeight(rawHeight)
      };
    }

    case "mcp:action": {
      const rawAction = payloadObj?.action ?? raw.action ?? payloadObj?.name ?? raw.name;
      if (typeof rawAction !== "string") {
        return null;
      }
      const action = rawAction.trim();
      if (action.length === 0 || action.length > 128 || CONTROL_CHAR_RE.test(action)) {
        return null;
      }
      const rawParams = payloadObj?.params ?? raw.params;
      if (rawParams === undefined) {
        return { type: "mcp:action", action };
      }
      if (!isPlainObject(rawParams)) {
        return null;
      }
      try {
        const sanitizedParams = sanitizeJsonValue(rawParams) as Record<string, unknown>;
        return {
          type: "mcp:action",
          action,
          params: sanitizedParams
        };
      } catch {
        return null;
      }
    }

    case "mcp:notify": {
      const rawMessage = payloadObj?.message ?? raw.message;
      if (typeof rawMessage !== "string") {
        return null;
      }
      const message = rawMessage.replace(CONTROL_CHAR_RE, " ").trim().slice(0, 1000);
      if (!message) {
        return null;
      }
      const rawLevel = payloadObj?.level ?? raw.level;
      if (rawLevel !== undefined) {
        if (typeof rawLevel !== "string" || !ALLOWED_NOTIFY_LEVELS.has(rawLevel as McpAppNotifyLevel)) {
          return null;
        }
      }
      return {
        type: "mcp:notify",
        level: (rawLevel as McpAppNotifyLevel | undefined) ?? "info",
        message
      };
    }
  }
}
