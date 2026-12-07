import type { ToolApprovalRecord, ToolExecutionCard } from "./protocol/chat.js";

export type ApprovalNoticeKind =
  | "risk_notice"
  | "approval_requested"
  | "escalation_requested"
  | "blocked_mode"
  | "blocked_acp_mode"
  | "harness_blocked";

export interface ParsedApprovalNotice {
  kind: ApprovalNoticeKind;
  risk?: "low" | "medium" | "high" | "blocked";
  toolName?: string;
  mode?: string;
  reason?: string;
  summary?: string;
  isEscalation?: boolean;
}

const RISK_NOTICE_RE =
  /^(Low-risk|Medium-risk|High-risk|Blocked):\s*([^\r\n]+?)(?:\r?\n\s*\r?\n([\s\S]+))?$/i;
const APPROVAL_REQUESTED_WITH_TOOL_RE = /^Approval requested\s*\(([^)]+)\):\s*([\s\S]+)$/i;
const APPROVAL_REQUESTED_RE = /^Approval requested:\s*([\s\S]+)$/i;
const ESCALATION_REQUESTED_RE =
  /^Sandbox escalation requested:\s*([\s\S]+?)(?:\s*[—–-]+\s*please approve or deny\.?)?$/i;
const BLOCKED_MODE_RE = /^Blocked interactive approval in (\S+) mode:\s*([\s\S]+)$/i;
const BLOCKED_ACP_MODE_RE = /^Blocked ACP permission request in (\S+) mode:\s*([\s\S]+)$/i;
const HARNESS_BLOCKED_RE = /^Harness blocked ([^:]+):\s*([\s\S]+)$/i;

function normalizeRiskToken(raw: string): "low" | "medium" | "high" | "blocked" {
  const lower = raw.trim().toLowerCase();
  if (lower.startsWith("low")) return "low";
  if (lower.startsWith("medium")) return "medium";
  if (lower.startsWith("blocked")) return "blocked";
  return "high";
}

function inferToolNameFromReason(reason: string): string | undefined {
  const nonAllowMatch = /\bnon-allowlisted\s+([a-z0-9_:-]+)\s+in\b/i.exec(reason);
  if (nonAllowMatch?.[1]) return nonAllowMatch[1];
  const quotedMatch = /"([a-z0-9_:-]+)"\s+write\/mutation is blocked/i.exec(reason);
  if (quotedMatch?.[1]) return quotedMatch[1];
  return undefined;
}

/**
 * 解析来自 `approval-flow.mjs`、`approval-dialog.ts`、`acp-adapter.ts` 等的英文审批系统提示。
 */
export function parseApprovalNoticeText(rawText: string): ParsedApprovalNotice | null {
  const text = String(rawText ?? "").trim();
  if (!text) return null;

  const riskMatch = RISK_NOTICE_RE.exec(text);
  if (riskMatch) {
    const risk = normalizeRiskToken(riskMatch[1]);
    const reason = riskMatch[2].trim();
    const summary = riskMatch[3]?.trim() || undefined;
    return {
      kind: "risk_notice",
      risk,
      toolName: inferToolNameFromReason(reason),
      reason,
      ...(summary ? { summary } : {})
    };
  }

  const reqToolMatch = APPROVAL_REQUESTED_WITH_TOOL_RE.exec(text);
  if (reqToolMatch) {
    return {
      kind: "approval_requested",
      toolName: reqToolMatch[1].trim(),
      summary: reqToolMatch[2].trim()
    };
  }

  const reqMatch = APPROVAL_REQUESTED_RE.exec(text);
  if (reqMatch) {
    return {
      kind: "approval_requested",
      summary: reqMatch[1].trim()
    };
  }

  const escMatch = ESCALATION_REQUESTED_RE.exec(text);
  if (escMatch) {
    return {
      kind: "escalation_requested",
      risk: "high",
      isEscalation: true,
      summary: escMatch[1].trim()
    };
  }

  const blockedModeMatch = BLOCKED_MODE_RE.exec(text);
  if (blockedModeMatch) {
    const mode = blockedModeMatch[1].trim();
    return {
      kind: "blocked_mode",
      risk: "blocked",
      mode,
      reason: `Blocked interactive approval in ${mode} mode`,
      summary: blockedModeMatch[2].trim()
    };
  }

  const blockedAcpMatch = BLOCKED_ACP_MODE_RE.exec(text);
  if (blockedAcpMatch) {
    const mode = blockedAcpMatch[1].trim();
    return {
      kind: "blocked_acp_mode",
      risk: "blocked",
      mode,
      reason: `Blocked ACP permission request in ${mode} mode`,
      summary: blockedAcpMatch[2].trim()
    };
  }

  const harnessBlockedMatch = HARNESS_BLOCKED_RE.exec(text);
  if (harnessBlockedMatch) {
    return {
      kind: "harness_blocked",
      risk: "blocked",
      toolName: harnessBlockedMatch[1].trim(),
      reason: harnessBlockedMatch[2].trim()
    };
  }

  return null;
}

/** 归一化文本中的空白，用于比对审批摘要与工具参数摘要是否指代同一命令 */
export function normalizeCommandText(raw?: string): string {
  return String(raw ?? "").trim().replace(/\s+/g, " ");
}

/** 判断审批摘要与工具参数摘要是否表示同一命令或路径（兼容 `summarizeToolArgs` 120 字符截断） */
export function isSameCommandOrSummary(a?: string, b?: string): boolean {
  const normA = normalizeCommandText(a);
  const normB = normalizeCommandText(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  // summarizeToolArgs 对长命令截断至 120 字符，允许前缀匹配
  const shorter = normA.length <= normB.length ? normA : normB;
  const longer = normA.length <= normB.length ? normB : normA;
  return shorter.length >= 16 && longer.startsWith(shorter);
}

/** 合并两条 `ToolApprovalRecord`，优先保留更完整字段 */
export function mergeToolApprovalRecord(
  prev: ToolApprovalRecord | undefined,
  next: ToolApprovalRecord
): ToolApprovalRecord {
  const pickText = (a?: string, b?: string) => (b && b.trim() ? b.trim() : a);
  return {
    ...(prev ?? {}),
    ...next,
    id: next.id ?? prev?.id,
    risk: next.risk ?? prev?.risk,
    reason: pickText(prev?.reason, next.reason),
    summary: pickText(prev?.summary, next.summary),
    isEscalation: next.isEscalation ?? prev?.isEscalation,
    status: next.status ?? prev?.status,
    decision: next.decision ?? prev?.decision
  };
}

/**
 * 在工具卡片列表中查找最匹配的卡片并挂靠审批记录（先按 approvalId/toolCallId，再按 toolName + summary 匹配）。
 */
export function attachApprovalToTools(
  tools: readonly ToolExecutionCard[],
  candidate: {
    id?: string;
    toolName?: string;
    summary?: string;
    approval: ToolApprovalRecord;
  }
): { tools: ToolExecutionCard[]; attached: boolean } {
  if (tools.length === 0) return { tools: tools as ToolExecutionCard[], attached: false };

  let targetIdx = -1;
  if (candidate.id) {
    targetIdx = tools.findIndex(
      (t) => t.id === candidate.id || t.approval?.id === candidate.id
    );
  }

  if (targetIdx === -1) {
    for (let i = tools.length - 1; i >= 0; i -= 1) {
      const t = tools[i];
      const nameMatches =
        !candidate.toolName ||
        t.name.toLowerCase() === candidate.toolName.toLowerCase() ||
        candidate.toolName === "sandbox_escalation";
      if (!nameMatches) continue;
      if (candidate.summary && t.argsSummary && isSameCommandOrSummary(candidate.summary, t.argsSummary)) {
        targetIdx = i;
        break;
      }
    }
  }

  if (targetIdx === -1) {
    for (let i = tools.length - 1; i >= 0; i -= 1) {
      const t = tools[i];
      const nameMatches =
        !candidate.toolName ||
        t.name.toLowerCase() === candidate.toolName.toLowerCase() ||
        candidate.toolName === "sandbox_escalation";
      if (nameMatches && (t.status === "running" || t.approval?.status === "pending")) {
        targetIdx = i;
        break;
      }
    }
  }

  if (targetIdx === -1) {
    return { tools: tools as ToolExecutionCard[], attached: false };
  }

  const nextTools = tools.map((t, idx) =>
    idx === targetIdx
      ? { ...t, approval: mergeToolApprovalRecord(t.approval, candidate.approval) }
      : t
  );
  return { tools: nextTools, attached: true };
}
