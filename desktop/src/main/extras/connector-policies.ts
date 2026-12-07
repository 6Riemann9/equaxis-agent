import os from "node:os";
import path from "node:path";
import type { ConnectorPolicyMap, ToolPolicyDecision } from "../../shared/protocol.js";
import { atomicWriteJsonFile, readJsonObjectSafe } from "./shared.js";

const VALID_TOOL_POLICY_DECISIONS = new Set<ToolPolicyDecision>(["allow", "ask", "block"]);
const MAX_CONNECTOR_POLICY_KEY_LENGTH = 140;
// 允许安全的一级键（如 web-crawler、github、mcp__github__create_issue）
// 以及安全两级键（如 github:create_issue、github/create_issue、github:*）
const SAFE_CONNECTOR_POLICY_KEY_RE =
  /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:[:/](?:\*|[A-Za-z0-9_][A-Za-z0-9._-]*))?$/;

export function defaultConnectorPoliciesPath(): string {
  return path.join(os.homedir(), ".equaxis", "desktop-connector-policies.json");
}

/**
 * 校验连接器 / MCP 权限策略键名是否安全合法：
 * - 允许安全一级键与两级键（`<server>:<tool>`、`<server>/<tool>`、`<server>:*`），长度 <= 140；
 * - 严格拒绝 `..`、任何空白字符、控制字符、空键、多级路径与通配符滥用。
 */
export function isValidConnectorPolicyKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_CONNECTOR_POLICY_KEY_LENGTH) {
    return false;
  }
  if (key.includes("..") || /[\s\u0000-\u001f\u007f]/.test(key)) {
    return false;
  }
  return SAFE_CONNECTOR_POLICY_KEY_RE.test(key);
}

/**
 * 读取全局服务端 Connector 治理策略配置（缺失或损坏时安全回退空对象，并过滤不安全键名）。
 */
export function readConnectorPolicies(
  filePath: string = defaultConnectorPoliciesPath()
): ConnectorPolicyMap {
  const parsed = readJsonObjectSafe(filePath);
  if (!parsed) return {};

  const source =
    parsed.policies && typeof parsed.policies === "object" && !Array.isArray(parsed.policies)
      ? (parsed.policies as Record<string, unknown>)
      : parsed;

  const result: ConnectorPolicyMap = {};
  for (const [rawKey, rawVal] of Object.entries(source)) {
    if (rawKey === "version") continue;
    if (!isValidConnectorPolicyKey(rawKey)) continue;
    if (typeof rawVal === "string" && VALID_TOOL_POLICY_DECISIONS.has(rawVal as ToolPolicyDecision)) {
      result[rawKey] = rawVal as ToolPolicyDecision;
    }
  }
  return result;
}

/**
 * 校验并原子持久化 Connector 治理策略至 `~/.equaxis/desktop-connector-policies.json`。
 */
export function writeConnectorPolicies(
  policies: unknown,
  filePath: string = defaultConnectorPoliciesPath()
): ConnectorPolicyMap {
  if (!policies || typeof policies !== "object" || Array.isArray(policies)) {
    throw new Error("Connector policies payload must be a JSON object");
  }

  const sanitized: ConnectorPolicyMap = {};
  for (const [rawKey, rawVal] of Object.entries(policies as Record<string, unknown>)) {
    if (!isValidConnectorPolicyKey(rawKey)) {
      throw new Error(`Invalid connector policy key: "${rawKey}"`);
    }
    if (
      typeof rawVal !== "string" ||
      !VALID_TOOL_POLICY_DECISIONS.has(rawVal as ToolPolicyDecision)
    ) {
      throw new Error(
        `Invalid connector policy decision for "${rawKey}": expected allow | ask | block`
      );
    }
    sanitized[rawKey] = rawVal as ToolPolicyDecision;
  }

  atomicWriteJsonFile(filePath, {
    version: 1,
    policies: sanitized
  });
  return sanitized;
}
