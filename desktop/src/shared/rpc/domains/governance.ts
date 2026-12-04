import type {
  ApprovalItem,
  CompanionOverviewData,
  CompanionTaskSummary,
  ConnectorPolicyMap,
  HarnessSnapshotData,
  HookRuleRecord,
  HookRuleScope,
  HooksConfigData,
  MemoryEntityDetail,
  MemoryGraphData,
  MemorySearchItem,
  MemoryStatsData,
  PermissionCheckResult,
  PermissionMode,
  ScheduledRunHistoryResult,
  ScheduledTaskItem
} from "../../protocol.js";

/** 安全治理、权限模式、Memory Atlas、定时任务与 Companion 团队领域 RPC 方法列表 */
export const GOVERNANCE_RPC_METHODS = [
  "setPermissionMode",
  "harnessSnapshot",
  "memoryStats",
  "memorySearch",
  "memoryGraph",
  "memoryEntity",
  "approvalsList",
  "approvalsResolve",
  "scheduledList",
  "scheduledUpsert",
  "scheduledDelete",
  "schedulesRunNow",
  "scheduledRunHistory",
  "companionOverview",
  "companionSubmitTask",
  "connectorPoliciesGet",
  "connectorPoliciesSet",
  "hooksGet",
  "hooksSave"
] as const;

/** 治理与自治调度领域 RPC 参数与返回类型契约 */
export interface GovernanceRpcSchema {
  setPermissionMode: {
    params: {
      sessionId: string;
      cwd: string;
      mode: PermissionMode;
    };
    result: PermissionCheckResult;
  };
  harnessSnapshot: {
    params: { cwd: string };
    result: HarnessSnapshotData;
  };
  memoryStats: {
    params: { cwd: string };
    result: MemoryStatsData;
  };
  memorySearch: {
    params: { cwd: string; query: string; limit?: number };
    result: MemorySearchItem[];
  };
  memoryGraph: {
    params: { cwd: string; limit?: number };
    result: MemoryGraphData;
  };
  memoryEntity: {
    params: { cwd: string; entity: string };
    result: MemoryEntityDetail;
  };
  approvalsList: {
    params: { cwd: string };
    result: ApprovalItem[];
  };
  approvalsResolve: {
    params: { cwd: string; id: string; decision: "approve" | "deny" };
    result: { ok: boolean };
  };
  scheduledList: {
    params: { cwd: string };
    result: ScheduledTaskItem[];
  };
  scheduledUpsert: {
    params: {
      cwd: string;
      task: Omit<ScheduledTaskItem, "source">;
    };
    result: ScheduledTaskItem[];
  };
  scheduledDelete: {
    params: { cwd: string; id: string };
    result: ScheduledTaskItem[];
  };
  schedulesRunNow: {
    params: {
      cwd: string;
      id: string;
    };
    result: { ok: boolean; task: ScheduledTaskItem; tasks: ScheduledTaskItem[] };
  };
  scheduledRunHistory: {
    params: { cwd: string; taskId?: string; limit?: number };
    result: ScheduledRunHistoryResult;
  };
  companionOverview: {
    params: { cwd: string };
    result: CompanionOverviewData;
  };
  companionSubmitTask: {
    params: {
      cwd: string;
      teammate: string;
      instruction: string;
      priority?: number;
    };
    result: { ok: boolean; task: CompanionTaskSummary; overview: CompanionOverviewData };
  };
  connectorPoliciesGet: {
    params: void;
    result: ConnectorPolicyMap;
  };
  connectorPoliciesSet: {
    params: { policies: ConnectorPolicyMap };
    result: ConnectorPolicyMap;
  };
  hooksGet: {
    params: { cwd: string };
    result: HooksConfigData;
  };
  hooksSave: {
    params: {
      cwd: string;
      hooks: HookRuleRecord[];
      scope?: HookRuleScope;
    };
    result: HooksConfigData;
  };
}
