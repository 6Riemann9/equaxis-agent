/**
 * Equaxis 会话检索、持久化回滚、分叉与分段读取协议类型定义。
 */
import type {
  ChatMessage,
  DesktopSessionInfo,
  GlobalSessionEntry,
  SessionDetailPayload
} from "../protocol.js";

/** 会话全文检索命中字段分类 */
export type SessionSearchMatchedField = "name" | "firstMessage" | "searchText" | "cwd" | "id";

/** 全局历史会话全文检索请求参数 */
export interface SessionSearchParams {
  query: string;
  projectPath?: string;
  cwd?: string;
  filter?: "all" | "unassigned" | "archived";
  fromMs?: number;
  toMs?: number;
  limit?: number;
  sync?: boolean;
}

/** 单条历史会话全文检索命中结果 */
export interface SessionSearchHit {
  session: GlobalSessionEntry;
  snippet: string;
  matchedField: SessionSearchMatchedField;
  score: number;
}

/** 全局历史会话全文检索返回载荷 */
export interface SessionSearchResult {
  hits: SessionSearchHit[];
  total: number;
  elapsedMs: number;
  backend: "sqlite" | "json";
  ftsEnabled: boolean;
}

/** 回滚指定会话历史至检查点之前的请求参数 */
export interface SessionRewindParams {
  sessionId?: string;
  sessionPath?: string;
  cwd?: string;
  targetMessageId?: string;
  beforeTimestampMs?: number;
  checkpointId?: string;
}

/** 会话持久化回滚执行结果 */
export interface SessionRewindResult {
  ok: boolean;
  sessionId: string;
  sessionPath: string;
  backupPath: string | null;
  keptMessages: number;
  removedMessages: number;
  removedTurns: number;
  detail: SessionDetailPayload;
}

/** 从指定会话节点分叉创建独立新会话的请求参数 */
export interface SessionForkParams {
  sessionId?: string;
  sessionPath?: string;
  cwd?: string;
  upToMessageId?: string;
  upToTimestampMs?: number;
  name?: string;
}

/** 会话分叉结果（包含全新独立会话信息与消息详情） */
export interface SessionForkResult {
  ok: boolean;
  parentSessionId: string;
  parentSessionPath: string;
  session: DesktopSessionInfo;
  detail: SessionDetailPayload;
}

/** 按索引分页读取历史会话消息的请求参数 */
export interface SessionReadRangeParams {
  sessionId?: string;
  sessionPath?: string;
  offset?: number;
  beforeIndex?: number;
  limit?: number;
}

/** 会话历史按需分页读取结果 */
export interface SessionReadRangeResult {
  sessionId: string;
  sessionPath: string;
  messages: ChatMessage[];
  offset: number;
  limit: number;
  totalMessages: number;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
}
