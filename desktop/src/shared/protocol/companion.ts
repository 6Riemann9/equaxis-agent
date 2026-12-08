/**
 * Companion 多智能体值守与协作总览协议类型定义。
 * 由 `desktop/src/shared/protocol.ts` 统一 re-export，保持向后兼容。
 */

export interface CompanionTeammateSummary {
  id: string;
  name: string;
  persona: string;
  workspace: string;
  model: string | null;
  budgetUsd: number | null;
  hiredBy: string | null;
  sessionId: string | null;
  createdAt: string;
  updatedAt: string;
  stats: {
    completed: number;
    failed: number;
    totalTokens: number;
    totalCostUsd: number;
  };
}

export interface CompanionTaskSummary {
  id: string;
  teammateId: string;
  teammateName?: string;
  instruction: string;
  status: "pending" | "running" | "cancelling" | "done" | "failed" | "cancelled";
  priority: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  result: string | null;
  error: string | null;
  attempts: number;
  runSource: string;
}

export interface CompanionFeedEntry {
  kind?: string;
  from?: string;
  to?: string;
  teammate?: string;
  message?: string;
  text?: string;
  at?: string;
  timestamp?: string;
  [key: string]: unknown;
}

export interface CompanionRoutineSummary {
  id: string;
  teammate: string;
  instruction: string;
  everyMs: number;
  enabled: boolean;
  lastRunAt: string | null;
  lastTaskId: string | null;
  createdAt: string;
}

export interface CompanionBudgetSummary {
  teamBudgetUsd: number | null;
  teamSpendUsd: number;
  teamRemainingUsd: number | null;
  teamExceeded: boolean;
  updatedAt: string | null;
  teammates: Array<{
    name: string;
    budgetUsd: number | null;
    spendUsd: number;
    remainingUsd: number | null;
    exceeded: boolean;
  }>;
}

export interface CompanionWorkerStatus {
  running: boolean;
  managed: boolean;
  pid: number | null;
  startedAt: string | null;
  lastError: string | null;
  logTail?: string;
}

export interface CompanionOverviewData {
  available: boolean;
  dir: string;
  teammates: CompanionTeammateSummary[];
  tasks: CompanionTaskSummary[];
  feed: CompanionFeedEntry[];
  routines: CompanionRoutineSummary[];
  budget: CompanionBudgetSummary;
  worker?: CompanionWorkerStatus;
}
