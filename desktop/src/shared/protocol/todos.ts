/**
 * Equaxis 会话结构化任务图（Todos / Task Graph）跨进程协议类型定义。
 * 与 `src/task-store.mjs` 及 `packages/protocol` 事件契约保持一致。
 */

/** 单个任务节点的状态枚举 */
export type EquaxisTaskStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "blocked"
  | "cancelled";

/** 单个任务节点数据结构 */
export interface EquaxisTaskItem {
  id: string;
  title: string;
  status: EquaxisTaskStatus;
  owner?: string;
  blockedBy: string[];
  evidence?: string;
  updatedAt: string;
}

/** 会话级结构化任务图快照 */
export interface SessionTaskGraph {
  schemaVersion: 1;
  sessionId: string;
  objective?: string;
  focus?: string;
  items: EquaxisTaskItem[];
  revision: number;
  updatedAt: string;
}

/** 任务图查询 / 更新 / 清空 RPC 统一快照结果 */
export interface TaskGraphSnapshotResult {
  ok: boolean;
  graph: SessionTaskGraph | null;
  error?: string;
}

/** 任务节点增量补丁输入 */
export interface TaskItemUpdatePatch {
  title?: string;
  status?: EquaxisTaskStatus;
  owner?: string;
  blockedBy?: string[];
  evidence?: string;
}
