/**
 * Pull Request 检查快照、自动修复与自动合并门禁协议类型。
 */

export interface PrCheckItem {
  name: string;
  status: "pass" | "fail" | "pending" | "skipped";
  conclusion?: string;
  workflowName?: string;
  detailsUrl?: string;
  runId?: string;
}

export interface PrStatusSnapshot {
  available: boolean;
  ghAvailable: boolean;
  hasPr: boolean;
  branch: string;
  number: number | null;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED" | "UNKNOWN";
  isDraft: boolean;
  baseRefName: string;
  headRefName: string;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeStateStatus?: string;
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | "NONE";
  ciStatus: "pass" | "fail" | "pending" | "none";
  checks: PrCheckItem[];
  checksSummary: {
    total: number;
    passed: number;
    failed: number;
    pending: number;
    skipped: number;
  };
  unresolvedCommentCount: number;
  reason?: string;
  fetchedAt: string;
}

export interface PrAutofixInput {
  cwd: string;
  prNumber?: number;
  branch?: string;
  maxRounds?: number;
  currentRound?: number;
  maxCostUsd?: number;
  spentUsd?: number;
  worktreePath?: string;
  worktreeBranch?: string;
  createWorktree?: boolean;
}

export interface PrAutofixStep {
  id: string;
  title: string;
  detail: string;
  kind: "worktree" | "diagnose" | "fix" | "verify" | "push";
}

export interface PrAutofixResult {
  ok: boolean;
  blocked: boolean;
  blockReason?: string;
  prNumber: number;
  branch: string;
  url: string;
  isolatedWorktree: true;
  worktreeBranch: string;
  worktreePath: string;
  maxRounds: number;
  currentRound: number;
  costBrake: {
    enabled: boolean;
    maxCostUsd: number;
    spentUsd: number;
    remainingUsd: number;
    triggered: boolean;
  };
  failedChecks: Array<{
    name: string;
    workflowName?: string;
    conclusion?: string;
    detailsUrl?: string;
    runId?: string;
    logExcerpt?: string;
  }>;
  unresolvedReviews: Array<{
    author: string;
    state: string;
    path?: string;
    line?: number;
    body: string;
  }>;
  steps: PrAutofixStep[];
  summary: string;
  prompt: string;
  generatedAt: string;
}

export interface PrAutoMergeInput {
  cwd: string;
  prNumber?: number;
  branch?: string;
  userAutoMergeEnabled: boolean;
  equaxisGatePassed?: boolean;
  mergeMethod?: "squash" | "merge" | "rebase";
  deleteBranch?: boolean;
  dryRun?: boolean;
}

export interface PrAutoMergeGateCheck {
  ciGreen: boolean;
  reviewApproved: boolean;
  equaxisGatePassed: boolean;
  userAutoMergeEnabled: boolean;
  mergeable: boolean;
  prOpenAndReady: boolean;
}

export interface PrAutoMergeResult {
  ok: boolean;
  merged: boolean;
  allowed: boolean;
  prNumber: number | null;
  mergeMethod: "squash" | "merge" | "rebase";
  reasons: string[];
  gate: PrAutoMergeGateCheck;
  pr: PrStatusSnapshot | null;
  commandArgs?: string[];
  output?: string;
}
