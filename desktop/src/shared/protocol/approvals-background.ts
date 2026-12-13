/**
 * 运行期审批项、会话免批规则与后台任务聚合审批协议类型。
 */

export type ApprovalDecision = "approve" | "deny" | "approve_session";
export type ApprovalOutcome = "approved" | "denied" | "timeout" | "cancelled";

export interface ApprovalItem {
  id: string;
  /** Correlates the UI tool card. Only id is valid for an approval decision. */
  toolCallId?: string;
  cwd?: string;
  toolName: string;
  summary: string;
  risk: string;
  createdAt: string;
  status: string;
  reason?: string;
  ruleId?: string;
  allowHint?: string;
  signature?: string;
  timeoutMs?: number;
  isEscalation?: boolean;
  rememberForSession?: boolean;
  sessionId?: string;
  interactionKind?: "approval" | "ask_user";
  dialogMethod?: "select" | "confirm" | "input" | "editor";
  options?: string[];
  placeholder?: string;
}

export interface SessionApprovalRuleItem {
  id: string;
  signature: string;
  toolName: string;
  createdAt: string;
  matchCount?: number;
  sessionId?: string;
}

/** 后台会话或队列中的待审批条目 */
export interface BackgroundApprovalItem extends ApprovalItem {
  sessionId: string;
  cwd: string;
  source?: "session" | "queue" | "companion";
}

/** 后台运行中或由 Hub Daemon 托管的会话摘要 */
export interface BackgroundSessionTaskItem {
  sessionId: string;
  cwd: string;
  name?: string;
  status: string;
  isRunning: boolean;
  startedAt: string;
  /** 仅本地可在中止操作时原子核对当前轮次。 */
  runStartedAtMs?: number;
  elapsedMs: number;
  lastCursor: number;
  managedByHub: boolean;
  detached: boolean;
  pendingApprovals: BackgroundApprovalItem[];
  pendingApprovalCount: number;
}

/** 桌面端与托盘共用的后台任务及待审批聚合快照 */
export interface BackgroundTasksSnapshot {
  managedByHub: boolean;
  sessions: BackgroundSessionTaskItem[];
  pendingApprovals: BackgroundApprovalItem[];
  pendingApprovalCount: number;
  totalRunning: number;
  totalPendingApprovals: number;
  latestCursor: number;
  updatedAt: string;
}

/** 免开窗后台审批决议参数 */
export interface BackgroundApprovalResolveInput {
  approvalId: string;
  decision: "approve" | "deny";
  sessionId?: string;
  cwd?: string;
}

/** 免开窗后台审批决议结果 */
export interface BackgroundApprovalResolveResult {
  ok: boolean;
  approvalId: string;
  decision: "approve" | "deny";
  sessionId?: string;
  source?: "bridge" | "queue" | "companion";
}
