/**
 * Equaxis PA 多机远控与手机协同协议类型定义。
 * 供桌面主进程 PaFleetManager、IPC/WS Bridge、Preload 与渲染层共用。
 */

import type { AgentStreamEvent } from "./agent-events.js";
import type { ApprovalDecision } from "./approvals-background.js";
import type { ChatMessage } from "./chat.js";
import type { FileReadResult, FileTreeNode } from "./fs-git.js";
import type { PermissionMode } from "./governance.js";

/** PA 节点上暴露的项目摘要 */
export interface PaNodeProject {
  name: string;
  path: string;
}

/** PA 节点预热池状态 */
export interface PaWarmPoolStatus {
  ready: boolean;
  warming: boolean;
  hits: number;
  misses: number;
  cwd?: string | null;
  warmDurationMs?: number | null;
}

/** PA 节点实时影子会话快照条目 */
export interface PaNodeSessionSnapshot {
  sessionId: string;
  cwd: string;
  status: string;
  isRunning: boolean;
  elapsedMs: number;
  pendingApprovalCount: number;
  sessionFile?: string;
  permissionMode?: PermissionMode | string;
  modelLabel?: string;
  thinkingLevel?: string;
  startedAt?: string;
}

/** PA 节点待决审批或 Ask-User 交互快照条目 */
export interface PaNodeApprovalSnapshot {
  id: string;
  sessionId: string;
  cwd: string;
  toolName: string;
  risk: string;
  summary: string;
  createdAt: string;
  interactionKind?: "approval" | "ask_user";
  dialogMethod?: "select" | "confirm" | "input" | "editor";
  options?: string[];
  placeholder?: string;
  reason?: string;
  timeoutMs?: number;
}

/** PA 设备角色 */
export type PaDeviceRole = "node" | "client";

/** 一次配对生成的短期票据（不含长期全局密钥） */
export interface PaPairingTicket {
  pairId: string;
  pairCode: string;
  pairUrl: string;
  expiresAt: string;
  maxAttempts: number;
}

/** 等待受信任端批准的设备认领请求 */
export interface PaPendingPairRequest {
  pairId: string;
  deviceId: string;
  deviceName: string;
  role: PaDeviceRole;
  verifyCode: string;
  platform?: string;
  publicKey?: string;
  createdAt: string;
  expiresAt: string;
}

/** 已授权设备摘要（不含明文凭证或哈希） */
export interface PaAuthorizedDevice {
  deviceId: string;
  name: string;
  role: PaDeviceRole;
  platform?: string;
  createdAt: string;
  lastSeenAt?: string;
  revokedAt?: string | null;
  online?: boolean;
}

/** 派单确认阶段 */
export type PaDispatchAckStage = "queued" | "received" | "preparing_runtime";

/** 中继或电脑端发送的派单阶段确认事件 */
export interface PaDispatchAckEvent {
  type: "dispatch_ack";
  cmdId: string;
  nodeId: string;
  stage: PaDispatchAckStage;
  timestamp?: string;
}

/** 电脑端在启动模型前发回的会话绑定事件 */
export interface PaTurnBoundEvent {
  type: "turn_bound";
  cmdId: string;
  nodeId: string;
  sessionId: string;
  turnId: string;
  sessionFile?: string;
  cwd?: string;
}

/** 派单幂等去重查询状态 */
export type PaDispatchStatusState =
  | "queued"
  | "received"
  | "preparing_runtime"
  | "running"
  | "completed"
  | "failed"
  | "unknown";

/** 客户端查询原 cmdId 执行状态的结果 */
export interface PaDispatchStatusResult {
  ok: boolean;
  cmdId: string;
  status: PaDispatchStatusState;
  sessionId?: string;
  turnId?: string;
  result?: PaRemoteDispatchResult;
  error?: string;
  updatedAt?: string;
}

/** 重连后按流代号与序号补齐缺失事件的结果 */
export interface PaResumeSessionResult {
  ok: boolean;
  sessionId: string;
  streamId: string;
  events: PaStreamEvent[];
  snapshotRequired?: boolean;
  lastSeq?: number;
}

/** 已配对设备间的定向 WebRTC 信令帧 */
export interface PaRtcSignalFrame {
  type: "rtc_signal";
  connGen: string;
  fromDeviceId?: string;
  targetDeviceId: string;
  targetNodeId?: string;
  signalType: "offer" | "answer" | "candidate" | "bye";
  payload: unknown;
  expiresAt: number;
}

/** PA 舰队中单台机器节点状态摘要 */
export interface PaNodeSummary {
  nodeId: string;
  name: string;
  platform: string;
  online: boolean;
  capabilities?: string[];
  deviceId?: string;
  connectedAt?: string;
  lastSeenAt?: string;
  projects: PaNodeProject[];
  runningCount: number;
  pendingApprovalCount: number;
  warmPool: PaWarmPoolStatus;
  sessions: PaNodeSessionSnapshot[];
  pendingApprovals: PaNodeApprovalSnapshot[];
}

/** 离线排队待执行任务条目 */
export interface PaOfflineQueueItem {
  id: string;
  nodeId: string;
  action: string;
  payload: Record<string, unknown>;
  status?: "queued" | "delivering";
  requestClientId?: string;
  queuedAt: string;
}

/** PA 舰队总览与客户端连接状态 */
export interface PaFleetState {
  connected: boolean;
  connecting?: boolean;
  relayUrl?: string;
  lastError?: string | null;
  relayCapabilities?: string[];
  pendingPairs?: PaPendingPairRequest[];
  devices?: PaAuthorizedDevice[];
  nodes: PaNodeSummary[];
  offlineQueue: PaOfflineQueueItem[];
  updatedAt?: string;
}

/** 桌面端 PA 持久化配置（整合 pa-node.json 与 pa-desktop.json） */
export interface PaDesktopConfig {
  configured: boolean;
  nodeId: string;
  nodeName: string;
  relayUrl: string;
  hasToken: boolean;
  tokenMask: string | null;
  deviceId?: string;
  defaultRelayUrl?: string;
  projects: PaNodeProject[];
  autoConnectNode: boolean;
  autoConnectClient: boolean;
  rtcDirectEnabled?: boolean;
  updatedAt?: string;
}

/** 桌面端 PA 配置更新参数 */
export interface PaDesktopConfigUpdateInput {
  relayUrl?: string;
  token?: string;
  nodeId?: string;
  nodeName?: string;
  deviceId?: string;
  projects?: PaNodeProject[];
  autoConnectNode?: boolean;
  autoConnectClient?: boolean;
  rtcDirectEnabled?: boolean;
  reconnect?: boolean;
}

/** 本机 PA 双向连接运行态 */
export interface PaLocalStatus {
  nodeConnected: boolean;
  nodeConnecting: boolean;
  nodeLastError: string | null;
  clientConnected: boolean;
  clientConnecting: boolean;
  clientLastError: string | null;
  nodeId: string;
  nodeName: string;
  relayUrl: string;
  configured: boolean;
  runningSessionsCount: number;
  pendingApprovalCount: number;
  registeredProjectsCount: number;
  lastSnapshotAt?: string | null;
}

/** `paGetState` 返回的完整 PA 桌面快照 */
export interface PaStateSnapshot {
  config: PaDesktopConfig;
  localStatus: PaLocalStatus;
  fleet: PaFleetState;
  mobileUrl: string | null;
  joinCommand: string | null;
}

/** 远端节点会话列表精简摘要 */
export interface PaRemoteSessionSummary {
  sessionId: string;
  sessionFile: string;
  cwd: string;
  title: string;
  preview: string;
  messageCount: number;
  updatedAt: string;
  isRunning: boolean;
  status: string;
  permissionMode?: PermissionMode | string;
  modelLabel?: string;
}

/** 远端历史对话消息（超出单条预算时标记 truncated） */
export interface PaRemoteChatMessage extends ChatMessage {
  truncated?: boolean;
}

/** 远端节点会话历史分页读取结果 */
export interface PaRemoteHistoryResult {
  sessionId: string;
  sessionFile: string;
  cwd: string;
  messages: PaRemoteChatMessage[];
  total: number;
  hasMore: boolean;
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  permissionMode?: PermissionMode | string;
}

/** 远端节点可用模型描述 */
export interface PaRemoteModelDescriptor {
  provider: string;
  id: string;
  name: string;
  reasoning?: boolean;
  thinkingLevels?: string[];
  contextWindow?: number;
  configured?: boolean;
}

/** 远端节点模型列表响应 */
export interface PaRemoteModelsResult {
  models: PaRemoteModelDescriptor[];
  defaultProvider?: string;
  defaultModel?: string;
}

/** 远端节点变更文件统计条目 */
export interface PaRemoteDiffFileEntry {
  path: string;
  status: string;
  added: number;
  removed: number;
}

/** 远端节点工作区 Git 变更概览 */
export interface PaRemoteDiffOverview {
  ok: boolean;
  branch?: string;
  status: string;
  diffStat: string;
  files: PaRemoteDiffFileEntry[];
  error?: string;
}

/** 远端节点单文件 Unified Diff 详情 */
export interface PaRemoteDiffFileResult {
  ok: boolean;
  filePath: string;
  patch: string;
  truncated: boolean;
  totalBytes: number;
  error?: string;
}

/** 远端节点工作区文件树读取结果 */
export interface PaRemoteFilesListResult {
  ok: boolean;
  root?: string;
  dirPath: string;
  nodes: FileTreeNode[];
  truncated?: boolean;
  error?: string;
}

/** 远端节点单文件内容/富媒体读取结果 */
export interface PaRemoteReadFileResult {
  ok: boolean;
  file?: FileReadResult;
  error?: string;
}

/** 远端派单与续聊结果 */
export interface PaRemoteDispatchResult {
  ok: boolean;
  sessionId?: string;
  sessionFile?: string;
  cwd?: string;
  warmHit?: boolean;
  reused?: boolean;
  queuedOffline?: boolean;
  error?: string;
}

/** 远端会话控制指令（模式 / 模型 / 思考强度）参数 */
export interface PaRemoteControlInput {
  nodeId: string;
  sessionId: string;
  action: "set_mode" | "set_model" | "set_thinking";
  permissionMode?: PermissionMode | string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
}

/** 远端会话控制指令结果 */
export interface PaRemoteControlResult {
  ok: boolean;
  permissionMode?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
}

/** 远端审批 / Ask-User 裁决请求 */
export interface PaRemoteResolveApprovalInput {
  nodeId: string;
  sessionId: string;
  approvalId: string;
  decision: ApprovalDecision;
  responseValue?: string;
}

/** Relay 转发的流式事件（兼容桌面标准 AgentStreamEvent 与 CLI/Hub 原始工具事件） */
export type PaStreamEvent = (
  | AgentStreamEvent
  | {
      type: "tool_execution_start" | "tool_execution_end";
      sessionId?: string;
      toolCallId?: string;
      toolName?: string;
      args?: unknown;
      isError?: boolean;
      result?: unknown;
      cursor?: number;
    }
) & {
  streamId?: string;
  seq?: number;
  turnId?: string;
  messageId?: string;
  cmdId?: string;
};

/** PA 主进程向渲染层推送的实时事件载荷 */
export type PaEventPayload =
  | {
      type: "fleet_state";
      fleet: PaFleetState;
      localStatus: PaLocalStatus;
    }
  | {
      type: "node_events";
      nodeId: string;
      events: PaStreamEvent[];
    }
  | {
      type: "dispatch_ack";
      ack: PaDispatchAckEvent;
    }
  | {
      type: "turn_bound";
      bound: PaTurnBoundEvent;
    }
  | {
      type: "pair_pending";
      request: PaPendingPairRequest;
    }
  | {
      type: "rtc_signal";
      signal: PaRtcSignalFrame;
    }
  | {
      type: "rtc_outbound_frame";
      connGen: string;
      peerDeviceId: string;
      frame: Record<string, unknown>;
    }
  | {
      type: "rtc_close";
      connGen?: string;
      peerDeviceId?: string;
      reason?: string;
    }
  | {
      type: "local_sessions_changed";
      reason: "pa_dispatch" | "agent_lifecycle" | "session_index_synced";
      sessionId?: string;
      cwd?: string;
      timestamp: string;
    }
  | {
      type: "state_changed";
      state: PaStateSnapshot;
    };

/** Personal Home 个人身份档案与主节点角色配置（M30） */
export interface PaPersonalProfile {
  schemaVersion: number;
  displayName: string;
  preferredAddress: string;
  locale: string;
  timezone: string;
  nodeRole: "primary" | "executor";
  primaryNodeId: string;
  memoryVisibility: "none" | "preferences_only" | "full";
  quietHours: {
    enabled: boolean;
    start: string;
    end: string;
  };
  digestSchedule: {
    morning: string;
    evening: string;
  };
  preferredChannels: {
    im: string;
    mail: string;
  };
  updatedAt: string | null;
}

/** 跨会话稳定个人待办与持续跟进项 */
export interface PaPersonalTodoItem {
  id: string;
  title: string;
  note: string;
  priority: "low" | "normal" | "high" | "urgent";
  lifecycle: "open" | "waiting_for_user" | "waiting_for_condition" | "done" | "cancelled";
  dueAt: string | null;
  followUpAt: string | null;
  waitCondition: string;
  tags: string[];
  sourceRef: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

/** 独立零 LLM 提醒项 */
export interface PaPersonalReminderItem {
  id: string;
  title: string;
  note: string;
  schedule: string;
  oneShot: boolean;
  dueAt: string;
  status: "pending" | "fired" | "snoozed" | "acked" | "cancelled";
  deliveryMode: "interrupt_now" | "digest_later" | "silent_log";
  fireCount: number;
  snoozeCount: number;
  lastFiredAt: string | null;
  ackedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** PA 统一收件箱条目 */
export interface PaPersonalInboxItem {
  id: string;
  kind: "reminder" | "digest" | "approval" | "watcher" | "capture" | "system";
  title: string;
  body: string;
  deliveryMode: "interrupt_now" | "digest_later" | "silent_log";
  read: boolean;
  readAt: string | null;
  relatedId?: string;
  sourceRef?: string;
  createdAt: string;
}

/** 作用域化常驻授权记录 */
export interface PaStandingGrantItem {
  id: string;
  taskId: string;
  scope: "scheduled_task" | "watcher";
  allowedTools: string[];
  dataSources: string[];
  maxRunBudgetUsd: number;
  maxTotalBudgetUsd: number;
  expiresAt: string;
  fingerprint: string;
  approvedBy: string;
  grantedAt: string;
  revokedAt: string | null;
  revokeReason: string | null;
}

/** `paPersonalSnapshot` 返回的个人管家全量快照 */
export interface PaPersonalSnapshot {
  profile: PaPersonalProfile;
  layout: {
    personalHome: string;
    workspaceDir: string;
    memoryDir: string;
  };
  todos: PaPersonalTodoItem[];
  reminders: PaPersonalReminderItem[];
  inbox: PaPersonalInboxItem[];
  standingGrants: PaStandingGrantItem[];
}
