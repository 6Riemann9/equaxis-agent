import type {
  RefineProposal,
  RefineProposalDetail,
  RefineAction,
  RefineCreateInput,
  RefineEditInput,
  RefineResult,
  RefineVerifyResult,
  RsiScanReport,
  SkillsCandidatesResult,
  SkillCandidateReviewInput,
  MemoryDreamStatusResult,
  MemoryDreamRollbackResult,
  GoalStateSnapshot,
  GoalUpdateInput,
  ApprovalDecision,
  ApprovalItem,
  CompanionOverviewData,
  CompanionTaskSummary,
  CompanionWorkerStatus,
  ConnectorPolicyMap,
  HarnessSnapshotData,
  HookRuleRecord,
  HookRuleScope,
  HooksConfigData,
  MemoryEntityDetail,
  MemoryGraphData,
  MemorySearchItem,
  MemoryStatsData,
  ObservabilityTracesResult,
  OtlpConfigSaveInput,
  OtlpConfigSnapshot,
  OtlpExportActionInput,
  OtlpExportActionResult,
  PermissionCheckResult,
  PermissionMode,
  ScheduledRunHistoryResult,
  ScheduledTaskItem,
  SessionApprovalRuleItem,
  TraceAnalysisInput,
  TraceAnalysisResult,
  TraceLlmPayloadsInput,
  TraceLlmPayloadsResult,
  TraceRegressionCase,
  TraceRegressionSaveInput,
  TraceRegressionSnapshot,
  TraceReplayInput,
  TraceReplayResult,
  TraceTranscriptInput,
  TraceTranscriptResult
} from "../../protocol.js";

/** 安全治理、权限模式、Memory Atlas、定时任务与 Companion 团队领域 RPC 方法列表 */
export const GOVERNANCE_RPC_METHODS = [
  "setPermissionMode",
  "harnessSnapshot",
  "observabilityTracesList",
  "observabilityTraceTranscript",
  "observabilityTracePayloads",
  "observabilityTraceAnalyze",
  "observabilityTraceReplay",
  "observabilityRegressionSave",
  "observabilityRegressionDelete",
  "observabilityRegressionSnapshotGet",
  "observabilityOtlpConfigGet",
  "observabilityOtlpConfigSave",
  "observabilityOtlpExport",
  "refineList",
  "refineGet",
  "refineCreate",
  "refineEdit",
  "refineVerify",
  "refineScan",
  "refineApprove",
  "refineReject",
  "refineRollback",
  "skillsCandidatesList",
  "skillsCandidateReview",
  "skillsRetire",
  "memoryDreamStatus",
  "memoryDreamRollback",
  "goalGet",
  "goalUpdate",
  "memoryStats",
  "memorySearch",
  "memoryGraph",
  "memoryEntity",
  "approvalsList",
  "approvalsResolve",
  "sessionApprovalRulesList",
  "sessionApprovalRulesRevoke",
  "scheduledList",
  "scheduledUpsert",
  "scheduledDelete",
  "schedulesRunNow",
  "scheduledRunHistory",
  "companionOverview",
  "companionSubmitTask",
  "companionWorkerStart",
  "companionWorkerStop",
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
  observabilityTracesList: {
    params: { cwd: string; limit?: number; includeArchives?: boolean; allProjects?: boolean };
    result: ObservabilityTracesResult;
  };
  observabilityTraceTranscript: {
    params: TraceTranscriptInput;
    result: TraceTranscriptResult;
  };
  observabilityTracePayloads: {
    params: TraceLlmPayloadsInput;
    result: TraceLlmPayloadsResult;
  };
  observabilityTraceAnalyze: {
    params: TraceAnalysisInput;
    result: TraceAnalysisResult;
  };
  observabilityTraceReplay: {
    params: TraceReplayInput;
    result: TraceReplayResult;
  };
  observabilityRegressionSave: {
    params: TraceRegressionSaveInput;
    result: TraceRegressionCase[];
  };
  observabilityRegressionDelete: {
    params: { cwd: string; id: string };
    result: TraceRegressionCase[];
  };
  observabilityRegressionSnapshotGet: {
    params: { cwd: string; caseId: string };
    result: TraceRegressionSnapshot | null;
  };
  observabilityOtlpConfigGet: {
    params: { cwd: string };
    result: OtlpConfigSnapshot;
  };
  observabilityOtlpConfigSave: {
    params: OtlpConfigSaveInput;
    result: OtlpConfigSnapshot;
  };
  observabilityOtlpExport: {
    params: OtlpExportActionInput;
    result: OtlpExportActionResult;
  };
  refineList: { params: { cwd: string }; result: RefineProposal[] };
  refineGet: { params: { cwd: string; id: string }; result: RefineProposalDetail };
  refineCreate: { params: RefineCreateInput; result: { proposal: RefineProposal; proposals: RefineProposal[] } };
  refineEdit: { params: RefineEditInput; result: { proposal: RefineProposal; proposals: RefineProposal[] } };
  refineVerify: { params: { cwd: string; id: string }; result: RefineVerifyResult };
  refineScan: { params: { cwd: string; includeArchives?: boolean; persistOutcomes?: boolean }; result: RsiScanReport };
  refineApprove: { params: RefineAction; result: RefineResult };
  refineReject: { params: RefineAction; result: RefineResult };
  refineRollback: { params: RefineAction; result: RefineResult };
  skillsCandidatesList: { params: { cwd: string }; result: SkillsCandidatesResult };
  skillsCandidateReview: { params: SkillCandidateReviewInput; result: SkillsCandidatesResult };
  skillsRetire: { params: { cwd: string; name: string; reason: string }; result: SkillsCandidatesResult };
  memoryDreamStatus: { params: { cwd: string }; result: MemoryDreamStatusResult };
  memoryDreamRollback: { params: { cwd: string; cycleId?: string }; result: MemoryDreamRollbackResult };
  goalGet: { params: { cwd: string }; result: GoalStateSnapshot };
  goalUpdate: { params: GoalUpdateInput; result: GoalStateSnapshot };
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
    params: { cwd: string; id: string; decision: ApprovalDecision; sessionId?: string; responseValue?: string };
    result: { ok: boolean; rememberedRule?: SessionApprovalRuleItem };
  };
  sessionApprovalRulesList: {
    params: { sessionId?: string; cwd?: string };
    result: SessionApprovalRuleItem[];
  };
  sessionApprovalRulesRevoke: {
    params: { sessionId?: string; cwd?: string; id?: string; signature?: string };
    result: { ok: boolean; removed: number; rules: SessionApprovalRuleItem[] };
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
  companionWorkerStart: {
    params: { cwd: string };
    result: { ok: boolean; worker: CompanionWorkerStatus; overview: CompanionOverviewData };
  };
  companionWorkerStop: {
    params: { cwd: string };
    result: { ok: boolean; worker: CompanionWorkerStatus; overview: CompanionOverviewData };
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
      clearLogs?: boolean;
    };
    result: HooksConfigData;
  };
}
