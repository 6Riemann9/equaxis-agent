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

function enqueueSyncCommand(pendingCommands: string[], command: string): void {
  const clean = command.trim();
  if (!clean) return;
  if (clean === "/approval-rules clear") {
    pendingCommands.length = 0;
    pendingCommands.push(clean);
    return;
  }
  if (!pendingCommands.includes("/approval-rules clear") && !pendingCommands.includes(clean)) {
    pendingCommands.push(clean);
  }
}

export async function flushPendingApprovalRuleSyncs(params: {
  pendingCommands: string[];
  rpc: PiRpcClientInstance | null;
  isAlive: boolean;
  isRunning?: boolean;
}): Promise<number> {
  if (params.pendingCommands.length === 0 || !params.rpc || !params.isAlive) {
    return 0;
  }
  let hasCmd = false;
  try {
    const commands =
      typeof params.rpc.getCommands === "function" ? await params.rpc.getCommands() : [];
    hasCmd = Array.isArray(commands)
      ? commands.some((cmd) => String(cmd?.name ?? "").replace(/^\//, "") === "approval-rules")
      : false;
  } catch (err) {
    console.warn(
      `[pi-rpc-adapter] failed to query commands for approval-rules sync: ${fallbackRedactText(
        err instanceof Error ? err.message : String(err),
        240,
        true
      )}`
    );
    return 0;
  }
  if (!hasCmd) {
    return 0;
  }

  let flushed = 0;
  while (params.pendingCommands.length > 0) {
    const cmd = params.pendingCommands.shift()!;
    try {
      await params.rpc.prompt(cmd);
      flushed += 1;
    } catch (err) {
      params.pendingCommands.unshift(cmd);
      const rawMsg = err instanceof Error ? err.message : String(err);
      const alreadyBusy = /already processing|specify streamingBehavior/i.test(rawMsg);
      if (!alreadyBusy || !params.isRunning) {
        console.warn(
          `[pi-rpc-adapter] failed to sync approval-rules revoke via RPC: ${fallbackRedactText(
            rawMsg,
            240,
            true
          )}`
        );
      }
      break;
    }
  }
  return flushed;
}

export async function revokeSessionApprovalRuleWithSync(params: {
  rules: SessionApprovalRuleItem[];
  idOrSignature?: string;
  rpc: PiRpcClientInstance | null;
  isAlive: boolean;
  isRunning: boolean;
  pendingCommands?: string[];
}): Promise<number> {
  const target = typeof params.idOrSignature === "string" ? params.idOrSignature.trim() : "";
  const queue = params.pendingCommands ?? [];
  let removed = 0;

  if (!target || target === "*") {
    removed = params.rules.length;
    params.rules.length = 0;
    enqueueSyncCommand(queue, "/approval-rules clear");
  } else {
    const matchedSignatures: string[] = [];
    for (let i = params.rules.length - 1; i >= 0; i -= 1) {
      const rule = params.rules[i];
      if (rule.id === target || rule.signature === target) {
        const sig = String(rule.signature ?? "").trim();
        if (sig && !matchedSignatures.includes(sig)) {
          matchedSignatures.push(sig);
        }
        params.rules.splice(i, 1);
        removed += 1;
      }
    }
    if (matchedSignatures.length > 0) {
      for (const sig of matchedSignatures) {
        enqueueSyncCommand(queue, `/approval-rules revoke ${sig}`);
      }
    } else if (!target.startsWith("sar_")) {
      // Desktop 未命中本地规则表时（如直传签名或 Harness 侧 sar- ID），透传 target
      enqueueSyncCommand(queue, `/approval-rules revoke ${target}`);
    }
  }

  await flushPendingApprovalRuleSyncs({
    pendingCommands: queue,
    rpc: params.rpc,
    isAlive: params.isAlive,
    isRunning: params.isRunning
  });
  return removed;
}
