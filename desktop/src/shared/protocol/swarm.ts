/**
 * Equaxis Swarm 多智能体协同跨进程协议类型定义。
 * 供主进程事件路由、RPC 契约、Zustand Store 与 SwarmOverviewPane 四联看板共用。
 */

/** Swarm Worker 生命周期四态枚举 */
export type SwarmWorkerState = "working" | "waiting" | "stopped" | "killed";

/** Worker 工作区隔离模式 */
export type SwarmWorkspaceMode = "inherit" | "worktree" | "share" | "branch";

/** 单个 Swarm Worker 卡片与实时状态快照 */
export interface SwarmWorkerCard {
  name: string;
  state: SwarmWorkerState;
  model?: string;
  workspaceMode?: SwarmWorkspaceMode;
  workspace?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  dirty?: boolean;
  changedFilesCount?: number;
  addedLines?: number;
  removedLines?: number;
  parent?: string;
  depth?: number;
  taskSummary?: string;
  sessionId?: string;
  sessionFile?: string;
  waitingOn?: string[];
  totalCostUsd?: number;
  turns?: number;
  lastSeq?: number;
  updatedAt?: string;
}

/** Swarm 共享消息板单条消息 */
export interface SwarmBoardMessage {
  seq: number;
  swarmId?: string;
  agent: string;
  text: string;
  time?: string;
  createdAt?: string;
  mentions?: string[];
  msgKind?: string;
}

/** Swarm 计划线程（子任务分组）状态枚举 */
export type SwarmPlanThreadStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "blocked"
  | "cancelled";

/** Swarm 计划中的单个任务线程 */
export interface SwarmPlanThread {
  id: string;
  title: string;
  status?: SwarmPlanThreadStatus;
  owner?: string;
  summary?: string;
  updatedAt?: string;
}

/** Swarm 驱动计划文档（对应 plan.json） */
export interface SwarmPlanDoc {
  title?: string;
  objective?: string;
  threads: SwarmPlanThread[];
  updatedAt?: string;
}

/** Swarm 总览实时快照 */
export interface SwarmOverviewSnapshot {
  swarmId: string;
  cwd?: string;
  title?: string;
  status?: "active" | "paused" | "completed" | "stopped" | string;
  sessionId?: string;
  plan?: SwarmPlanDoc | null;
  workers: SwarmWorkerCard[];
  board?: SwarmBoardMessage[];
  headSeq: number;
  totalCostUsd?: number;
  budgetUsd?: number;
  costBrakeTriggered?: boolean;
  createdAt?: string;
  updatedAt: string;
}

/** Worktree 文本差异行 */
export interface SwarmWorktreeDiffLine {
  type: "context" | "add" | "del";
  oldLine: number | null;
  newLine: number | null;
  content: string;
}

/** Worktree 差异区块 */
export interface SwarmWorktreeDiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: SwarmWorktreeDiffLine[];
}

/** Worktree 单文件差异摘要与区块列表（与 GitDiffFile 结构同构） */
export interface SwarmWorktreeDiffFile {
  path: string;
  oldPath?: string;
  status: "modified" | "added" | "deleted" | "renamed";
  added: number;
  removed: number;
  binary: boolean;
  hunks: SwarmWorktreeDiffHunk[];
  patch?: string;
}

/** Worker 隔离 Worktree 差异审查与冲突预检结果 */
export interface SwarmWorktreeDiffResult {
  ok: boolean;
  swarmId: string;
  workerName: string;
  worktreePath?: string;
  worktreeBranch?: string;
  baseBranch?: string;
  dirty: boolean;
  hasConflicts?: boolean;
  conflictFiles?: string[];
  files: SwarmWorktreeDiffFile[];
  added: number;
  removed: number;
  statText?: string;
  patch?: string;
  error?: string;
}

/** Worker 隔离 Worktree 安全合入结果 */
export interface SwarmWorktreeMergeResult {
  ok: boolean;
  merged: boolean;
  swarmId: string;
  workerName: string;
  worktreeBranch?: string;
  targetBranch?: string;
  hasConflicts?: boolean;
  conflictFiles?: string[];
  commitSha?: string;
  message?: string;
  error?: string;
}
