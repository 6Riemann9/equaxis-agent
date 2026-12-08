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

export interface ToolExecutionCard {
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

export interface ChatMessage {
  id: string;
  /** Pi 会话日志原始条目 ID（供精准定位回滚或分叉节点） */
  entryId?: string;
  role: "user" | "assistant" | "system";
  text: string;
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
  timestamp: number;
  streaming?: boolean;
  modelLabel?: string;
}

export interface SideChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  quotedText?: string;
  timestamp: number;
}
