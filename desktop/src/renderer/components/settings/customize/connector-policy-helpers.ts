import type { ConnectorPolicyMap, PermissionMode, ToolPolicyDecision } from "@shared/protocol";

const POLICY_KEY_RE =
  /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:[:/](?:\*|[A-Za-z0-9_][A-Za-z0-9._-]*))?$/;
export const SERVER_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

export function isSafePolicyKey(key: string): boolean {
  if (!key || key.length > 140) return false;
  if (key.includes("..") || /[\s\u0000-\u001f\u007f]/.test(key)) return false;
  return POLICY_KEY_RE.test(key);
}

export interface ParsedToolOverride {
  key: string;
  tool: string;
  separator: ":" | "/";
  decision: ToolPolicyDecision;
  isWildcard: boolean;
}

export interface ConnectorCardDescriptor {
  id: string;
  name: string;
  status: string;
  subtitle?: string;
  tools: string[];
  isMcp?: boolean;
  isCustomPolicyOnly?: boolean;
}

export function extractToolOverridesForServer(
  policies: ConnectorPolicyMap,
  serverId: string
): ParsedToolOverride[] {
  const out: ParsedToolOverride[] = [];
  for (const [key, decision] of Object.entries(policies)) {
    let sep: ":" | "/" | null = null;
    if (key.startsWith(`${serverId}:`)) sep = ":";
    else if (key.startsWith(`${serverId}/`)) sep = "/";
    if (!sep) continue;
    const tool = key.slice(serverId.length + 1);
    if (!tool) continue;
    out.push({
      key,
      tool,
      separator: sep,
      decision,
      isWildcard: tool === "*"
    });
  }
  return out.sort((a, b) => {
    if (a.isWildcard !== b.isWildcard) return a.isWildcard ? 1 : -1;
    return a.key.localeCompare(b.key);
  });
}

export function normalizeServerToolRuleInput(
  serverId: string,
  rawInput: string,
  isZh: boolean
): { ok: true; key: string } | { ok: false; error: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: isZh ? "请输入工具名或通配符 *" : "Please enter a tool name or *"
    };
  }
  let candidate = trimmed;
  if (trimmed === "*") {
    candidate = `${serverId}:*`;
  } else if (trimmed.includes(":") || trimmed.includes("/")) {
    const ownsRule =
      trimmed.startsWith(`${serverId}:`) || trimmed.startsWith(`${serverId}/`);
    if (!ownsRule) {
      return {
        ok: false,
        error: isZh
          ? `规则前缀必须归属当前 Server（${serverId}:tool 或 ${serverId}:*）`
          : `Rule must start with "${serverId}:" or "${serverId}/"`
      };
    }
  } else {
    candidate = `${serverId}:${trimmed}`;
  }

  if (!isSafePolicyKey(candidate)) {
    return {
      ok: false,
      error: isZh
        ? `规则键名非法（禁止 ..、空白与控制字符，且长度 <= 140）：${candidate}`
        : `Invalid policy key (no "..", whitespace or control chars, <= 140 chars): ${candidate}`
    };
  }
  return { ok: true, key: candidate };
}

export function defaultDecisionForConnector(
  id: string,
  permissionMode: PermissionMode
): ToolPolicyDecision {
  if (permissionMode === "plan") {
    if (id === "rust-native" || id === "web-crawler" || id === "memory-mcp") return "allow";
    return "block";
  }
  if (permissionMode === "dontAsk") {
    return id === "web-crawler" || id === "companion" ? "block" : "allow";
  }
  if (id === "web-crawler" || id === "browser" || id === "dap-adapter") return "ask";
  return "allow";
}
