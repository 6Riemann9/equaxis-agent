import type {
  EquaxisTaskStatus,
  TaskGraphSnapshotResult,
  TaskItemUpdatePatch
} from "../../protocol.js";

/** 会话任务图（Todos / Task Graph）领域 RPC 方法列表 */
export const TASKS_RPC_METHODS = [
  "tasksGet",
  "tasksUpdate",
  "tasksClear"
] as const;

/** 单个任务更新请求参数（支持按 ID 原子补丁或整表同步） */
export interface TasksUpdateInput {
  sessionId: string;
  cwd?: string;
  objective?: string;
  focus?: string;
  taskId?: string;
  patch?: TaskItemUpdatePatch;
  items?: Array<{
    id: string;
    title: string;
    status?: EquaxisTaskStatus;
    owner?: string;
    blockedBy?: string[];
    evidence?: string;
  }>;
}

/** 会话任务图领域 RPC 参数与返回类型契约 */
export interface TasksRpcSchema {
  tasksGet: {
    params: {
      sessionId: string;
      cwd?: string;
      status?: EquaxisTaskStatus;
      owner?: string;
      readyOnly?: boolean;
    };
    result: TaskGraphSnapshotResult;
  };
  tasksUpdate: {
    params: TasksUpdateInput;
    result: TaskGraphSnapshotResult;
  };
  tasksClear: {
    params: {
      sessionId: string;
      cwd?: string;
    };
    result: TaskGraphSnapshotResult;
  };
}
