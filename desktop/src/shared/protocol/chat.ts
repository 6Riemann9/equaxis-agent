/**
 * 对话消息、工具卡片、附件、行内审阅批注与 Side Chat 协议类型。
 */

export interface InlineReviewComment {
  id: string;
  filePath: string;
  side: "old" | "new";
  line: number;
  body: string;
  codeSnippet?: string;
  createdAt: number;
}

export interface ToolApprovalRecord {
  id?: string;
  risk?: string;
  reason?: string;
  summary?: string;
  isEscalation?: boolean;
  status?: "pending" | "approved" | "denied" | "timeout" | "cancelled";
  decision?: "approve" | "deny" | "approve_session";
}

/** Ask-User 主动询问工具问答记录 */
export interface AskUserToolData {
  question: string;
  options: string[];
  answer: string | null;
  wasCustom?: boolean;
  cancelled?: boolean;
}

export interface ShellExecution {
  effectiveTier: "host" | "worktree" | "os-sandbox" | "container" | "ssh";
  requestedTier?: ShellExecution["effectiveTier"];
  engine?: string;
  networkIsolationMode?: "kernel-none" | "kernel-allowlist" | "kernel-loopback" | "kernel-wfp" | "proxy-env" | "unrestricted";
  kernelIsolated?: boolean;
  networkEnforcedByKernel?: boolean;
  exitCode?: number;
  fallbackUsed?: boolean;
  escalated?: boolean;
  blockedBySandbox?: boolean;
  writeRootWarning?: boolean;
}

export interface ToolExecutionCard {
  execution?: ShellExecution;
  id: string;
  name: string;
  argsSummary: string;
  status: "running" | "done" | "error" | "aborted";
  output?: string;
  durationMs?: number;
  startedAt?: number;
  approval?: ToolApprovalRecord;
  diffAdded?: number;
  diffRemoved?: number;
  filePath?: string;
  askUser?: AskUserToolData;
}

export interface PromptImageAttachment {
  type: "image";
  data: string;
  mimeType: string;
  name?: string;
}

export interface ChatMessageAttachment {
  kind: "image" | "file" | "folder" | "quote";
  name: string;
  mimeType?: string;
  size?: number;
  previewUrl?: string;
  path?: string;
  referenceOnly?: boolean;
  /** 引用片段完整正文（`kind === "quote"` 时使用） */
  content?: string;
}

export interface ChatMessageUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd?: number;
}

/** Public review metadata only. Never forward review prompts, tests or staging paths. */
export interface ChatVerification {
  mode: "independent" | "double-blind";
  status: "passed" | "revise" | "pending" | "failed";
  sha256?: string;
  criticModel?: string;
  challengeModel?: string;
  criticRoute?: "user" | "session" | "dynamic";
  challengeRoute?: "user" | "session" | "dynamic";
  criticReason?: ReviewRouteReason;
  challengeReason?: ReviewRouteReason;
  checks?: Record<"project" | "review" | "oracle" | "execution", ChatVerification["status"]>;
}

export interface ReviewRouteReason { metric:"files" | "lines"; actual:number; threshold:number }

export interface ChatMessage {
  id: string;
  /** Pi 会话日志原始条目 ID（供精准定位回滚或分叉节点） */
  entryId?: string;
  role: "user" | "assistant" | "system";
  text: string;
  verification?: ChatVerification;
  thinking?: string;
  tools?: ToolExecutionCard[];
  reviewComments?: InlineReviewComment[];
  attachments?: ChatMessageAttachment[];
  /** 发送时附带的图片编码载荷（供重发或编辑回放保留原图） */
  images?: PromptImageAttachment[];
  /** 发送时前导控制/附件指令块（供重发或编辑回放保留斜杠命令与附件上下文） */
  promptPrefix?: string;
  planPending?: boolean;
  aborted?: boolean;
  /** 模型在部分输出或失败中断后携带的错误信息 */
  errorMessage?: string;
  timestamp: number;
  streaming?: boolean;
  modelLabel?: string;
  /** 模型服务端上报的单条助手消息真实 Token 用量与费用 */
  usage?: ChatMessageUsage;
}

export interface SideChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  quotedText?: string;
  timestamp: number;
}
