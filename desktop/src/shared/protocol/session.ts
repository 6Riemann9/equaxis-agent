/**
 * 会话信息、详情载荷、元数据覆写、导出与 Teleport 跨端接力锁协议类型。
 */

import type { ChatMessage } from "./chat.js";
import type { ExecutionEnv, PermissionMode } from "./governance.js";

export interface DesktopSessionInfo {
  id: string;
  path: string;
  cwd: string;
  name: string;
  branch?: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  firstMessage: string;
  isRunning: boolean;
  permissionMode: PermissionMode;
}

export interface SessionDetailPayload {
  session: DesktopSessionInfo;
  messages: ChatMessage[];
  model?: { provider: string; id: string };
  thinkingLevel?: string;
}

export type TeleportTarget = "cli" | "companion" | "pwa" | "desktop";

export interface TeleportLockState {
  sessionId: string;
  locked: boolean;
  holder: TeleportTarget | null;
  holderId?: string;
  previousHolder?: TeleportTarget | null;
  lastTarget?: TeleportTarget | null;
  pid: number | null;
  hostname?: string;
  cwd?: string;
  sessionFile?: string;
  seq: number;
  leaseMs: number;
  acquiredAt: string | null;
  updatedAt: string | null;
  expiresAt: string | null;
  stale?: boolean;
  staleReason?: "expired" | "dead_pid" | "corrupt" | null;
  staleRecovered?: boolean;
  lockFile?: string;
}

export interface TeleportSessionInput {
  sessionId: string;
  target: TeleportTarget;
  cwd?: string;
  sessionFile?: string;
  expectedSeq?: number;
  holderId?: string;
  leaseMs?: number;
  note?: string;
}

export interface TeleportSessionResult {
  ok: boolean;
  code?: "OK" | "TELEPORT_SEQ_CONFLICT" | "TELEPORT_LOCK_HELD" | "TELEPORT_INVALID_INPUT";
  error?: string;
  sessionId: string;
  from: TeleportTarget | null;
  target: TeleportTarget;
  seq: number;
  expectedSeq?: number;
  actualSeq?: number;
  staleRecovered: boolean;
  command: string;
  commands: Record<TeleportTarget, string>;
  lock: TeleportLockState;
}

export interface TeleportReleaseResult {
  ok: boolean;
  released: boolean;
  code?: "OK" | "TELEPORT_SEQ_CONFLICT" | "TELEPORT_LOCK_HELD";
  error?: string;
  expectedSeq?: number;
  actualSeq?: number;
  staleRecovered: boolean;
  seq: number;
  lock: TeleportLockState;
}

export interface SessionMetaOverride {
  pinned?: boolean;
  archived?: boolean;
  customName?: string;
  env?: ExecutionEnv;
  sshHost?: string;
  mode?: "chat" | "code";
  pinnedMessageIds?: string[];
}

export interface GlobalSessionEntry extends DesktopSessionInfo {
  isUnassigned: boolean;
  isScratchSession: boolean;
  cwdExists: boolean;
  registeredProjectId?: string;
  registeredProjectName?: string;
  registeredProjectPath?: string;
  archived?: boolean;
  pinned?: boolean;
  customName?: string;
  fileSizeBytes: number;
}

export interface SessionExportResult {
  format: "json" | "markdown" | "html";
  fileName: string;
  content: string;
  savedPath?: string;
}
