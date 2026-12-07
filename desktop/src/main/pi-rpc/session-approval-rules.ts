import crypto from "node:crypto";
import path from "node:path";
import type { SessionApprovalRuleItem } from "../../shared/protocol.js";
import { fallbackRedactText } from "./approval-protocol-fallback.js";
import type { PiRpcClientInstance } from "./types.js";

/**
 * 当协议事件未携带显式签名时，依据工具名与摘要推导出稳定的会话级规则签名。
 */
export function deriveFallbackSessionSignature(toolName: string, summary: string): string {
  const cleanTool = String(toolName ?? "tool").trim().toLowerCase() || "tool";
  const cleanSummary = String(summary ?? "").trim();
  if (!cleanSummary) return cleanTool;
  if (cleanTool === "bash" || cleanTool === "exec" || cleanTool === "shell") {
    const firstCmd = cleanSummary.split(/\r?\n|&&|\|\||;/)[0]?.trim() ?? "";
    const tokens = firstCmd.split(/\s+/).filter(Boolean);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx += 1;
    const head = (tokens[idx] ?? cleanTool).replace(/^["']|["']$/g, "");
    const base = path.basename(head).toLowerCase() || head.toLowerCase();
    const sub =
      tokens[idx + 1] && !tokens[idx + 1].startsWith("-")
        ? ` ${tokens[idx + 1].toLowerCase()}`
        : "";
    return `${cleanTool}:${base}${sub}`;
  }
  const normalizedTarget = cleanSummary.replace(/\\/g, "/").slice(0, 120);
  return `${cleanTool}:${normalizedTarget}`;
}

export function recordSessionApprovalRuleInList(
  rules: SessionApprovalRuleItem[],
  toolName: string,
  signature: string,
  sessionId?: string
): SessionApprovalRuleItem {
  const cleanSig = String(signature ?? "").trim();
  const existing = rules.find((r) => r.signature === cleanSig);
  if (existing) return existing;
  const rule: SessionApprovalRuleItem = {
    id: `sar_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`,
    signature: cleanSig,
    toolName: String(toolName ?? "tool").trim() || "tool",
    createdAt: new Date().toISOString(),
    matchCount: 0,
    ...(sessionId ? { sessionId } : {})
  };
  rules.push(rule);
  return rule;
}

export function findMatchingSessionApprovalRuleInList(
  rules: readonly SessionApprovalRuleItem[],
  signature: string
): SessionApprovalRuleItem | undefined {
  const cleanSig = String(signature ?? "").trim();
  if (!cleanSig) return undefined;
  return rules.find((rule) => rule.signature === cleanSig);
}

export async function revokeSessionApprovalRuleWithSync(params: {
  rules: SessionApprovalRuleItem[];
  idOrSignature?: string;
  rpc: PiRpcClientInstance | null;
  isAlive: boolean;
  isRunning: boolean;
}): Promise<number> {
  const target = typeof params.idOrSignature === "string" ? params.idOrSignature.trim() : "";
  let removed = 0;
  if (!target || target === "*") {
    removed = params.rules.length;
    params.rules.length = 0;
  } else {
    for (let i = params.rules.length - 1; i >= 0; i -= 1) {
      const rule = params.rules[i];
      if (rule.id === target || rule.signature === target) {
        params.rules.splice(i, 1);
        removed += 1;
      }
    }
  }
  if (params.rpc && params.isAlive && !params.isRunning) {
    try {
      const commands =
        typeof params.rpc.getCommands === "function" ? await params.rpc.getCommands() : [];
      const hasCmd = Array.isArray(commands)
        ? commands.some((cmd) => String(cmd?.name ?? "").replace(/^\//, "") === "approval-rules")
        : false;
      if (hasCmd) {
        await params.rpc.prompt(target ? `/approval-rules revoke ${target}` : "/approval-rules clear");
      }
    } catch (err) {
      console.warn(
        `[pi-rpc-adapter] failed to sync approval-rules revoke via RPC: ${fallbackRedactText(
          err instanceof Error ? err.message : String(err),
          240,
          true
        )}`
      );
    }
  }
  return removed;
}
