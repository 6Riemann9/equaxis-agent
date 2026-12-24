/**
 * 文件记忆统计、检索结果与知识图谱协议类型。
 */

export interface MemoryStatsData {
  ok: boolean;
  backend: string;
  totalMemories: number;
  totalEntities: number;
  totalFacts: number;
  wings: number;
  rootDir?: string;
  notesCount?: number;
  wikiCount?: number;
  brokenLinks?: number;
  indexExists?: boolean;
  indexLines?: number;
  newSessionsSinceDream?: number;
  lastDreamAt?: string | null;
  warnings?: string[];
  error?: string;
}

export interface MemorySearchItem {
  id: string;
  content: string;
  wing?: string;
  room?: string;
  hall?: string;
  score?: number;
  createdAt?: string;
}

export interface MemoryGraphNode {
  id: string;
  label: string;
  kind: string;
  degree: number;
}

export interface MemoryGraphEdge {
  source: string;
  target: string;
  predicate: string;
  weight?: number;
}

export interface MemoryGraphData {
  ok: boolean;
  nodes: MemoryGraphNode[];
  edges: MemoryGraphEdge[];
  error?: string;
}

export interface MemoryEntityDetail {
  ok: boolean;
  entity: string;
  incoming: Array<{ subject: string; predicate: string; source?: string }>;
  outgoing: Array<{ predicate: string; object: string; source?: string }>;
  neighbors: Array<{ name: string; degree: number }>;
  error?: string;
}

export interface CrossProjectEntry {
  id: string;
  title: string;
  content: string;
  projectRoot: string;
  category: string;
  status: string;
  decayedConfidence: number;
  evidenceCount: number;
  observedAt: string;
  premise?: string;
}

export interface CrossProjectOverview {
  enabled: boolean;
  authorizedProjects: string[];
  entries: CrossProjectEntry[];
}

export interface CrossProjectChange {
  enabled?: boolean;
  project?: string;
  authorized?: boolean;
}

export interface RefineEvidence {
  clusterId?: string;
  traceIds?: string[];
  signalIds?: string[];
  summary?: string;
  metrics?: Record<string, number>;
}

export interface RefineVerificationCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface RefineVerification {
  status: "unverified" | "passed" | "failed";
  checkedAt?: string;
  summary?: string;
  checks?: RefineVerificationCheck[];
}

export interface RefineOutcomeSlice {
  eventCount: number;
  toolCalls: number;
  toolErrors: number;
  toolSuccessRate: number;
  frictionSignals: number;
  frictionRate: number;
  avgToolLatencyMs: number;
}

export interface RefineOutcome {
  verdict: "insufficient_data" | "improved" | "neutral" | "degraded";
  evaluatedAt: string;
  windowHours: number;
  summary: string;
  before?: RefineOutcomeSlice;
  after?: RefineOutcomeSlice;
  deltas?: {
    toolSuccessRateDelta: number;
    frictionRateDelta: number;
    avgToolLatencyDeltaMs: number;
  };
}

export type RefineProposalKind = "file" | "prompt" | "note" | "config" | "skill";
export type RefineProposalSource =
  | "manual"
  | "agent"
  | "friction_miner"
  | "trace_analysis"
  | "skill_lifecycle"
  | "memory_drift"
  | "policy_audit";

export interface RefineProposal {
  id: string;
  kind: RefineProposalKind;
  target: string;
  reason: string;
  diff: string;
  status: "pending" | "applied" | "rejected" | "rolled_back";
  createdAt: string;
  title?: string;
  source?: RefineProposalSource;
  dotPath?: string;
  evidence?: RefineEvidence;
  verification?: RefineVerification;
  humanNotes?: string;
  outcome?: RefineOutcome;
  editedAt?: string;
  reviewedAt?: string;
  appliedAt?: string;
  fingerprint?: string;
}

export interface RefineProposalDetail extends RefineProposal {
  content?: string;
  value?: boolean | number | number[];
}

export interface RefineAction {
  cwd: string;
  id: string;
  humanNotes?: string;
}

export interface RefineCreateInput {
  cwd: string;
  kind: RefineProposalKind;
  target?: string;
  content?: string;
  dotPath?: string;
  value?: boolean | number | number[];
  reason: string;
  title?: string;
  source?: RefineProposalSource;
  fingerprint?: string;
  evidence?: RefineEvidence;
}

export interface RefineEditInput {
  cwd: string;
  id: string;
  content?: string;
  value?: boolean | number | number[];
  reason?: string;
  title?: string;
  humanNotes?: string;
}

export interface RefineResult {
  conflict: boolean;
  proposals: RefineProposal[];
}

export interface RefineVerifyResult {
  id: string;
  verification: RefineVerification;
  proposals: RefineProposal[];
}

export interface RsiFrictionCluster {
  clusterId: string;
  category: string;
  groupKey: string;
  severity: "low" | "medium" | "high";
  count: number;
  toolName: string | null;
  traceIds: string[];
  sessionIds: string[];
  samples: string[];
  summary: string;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  suggestedKind: RefineProposalKind;
}

export interface RsiRecommendation {
  id: string;
  source: RefineProposalSource;
  severity: "low" | "medium" | "high";
  fingerprint: string;
  title: string;
  summary: string;
  draft: Omit<RefineCreateInput, "cwd">;
}

export interface RsiPolicyHotspot {
  ruleId: string;
  issue: string;
  currentPattern: string;
  suggestedAction: string;
  suggestedPattern: string;
  rationale: string;
}

export interface RsiRoutingSuggestion {
  modelSlot: string;
  taskKind: string;
  language: string;
  currentModel: string;
  recommendedModel: string;
  currentUtility: number;
  recommendedUtility: number;
  sampleCount: number;
  expectedCostDeltaPct: number;
  expectedSuccessDelta: number;
  reason: string;
}

export interface MemoryDriftItem {
  relPath: string;
  name: string;
  status: string;
  warning: string;
  relatedFiles: string[];
}

export interface RsiScanReport {
  scannedAt: string;
  projectRoot: string;
  summary: {
    eventsScanned: number;
    frictionSignals: number;
    frictionClusters: number;
    highSeverityClusters: number;
    policyHotspots: number;
    routingSuggestions: number;
    driftedMemories: number;
    pendingSkillCandidates: number;
    pendingProposals: number;
    appliedProposals: number;
    degradedProposals: number;
    improvedProposals: number;
  };
  frictionClusters: RsiFrictionCluster[];
  policyHotspots: RsiPolicyHotspot[];
  routingSuggestions: RsiRoutingSuggestion[];
  memoryDrift: MemoryDriftItem[];
  pendingSkillCandidates: Array<{
    id: string;
    skillName: string;
    status: string;
    createdAt: string;
    description: string;
  }>;
  appliedOutcomes: Array<{
    proposalId: string;
    target: string;
    kind: RefineProposalKind;
    appliedAt: string;
    outcome: RefineOutcome;
  }>;
  recommendations: RsiRecommendation[];
}

export interface SkillCandidateItem {
  id: string;
  status: string;
  createdAt: string;
  updatedAt: string | null;
  skillName: string;
  description: string;
  evidence: string[];
  targetPath: string;
  op: string;
  contentPreview: string;
}

export interface RetiredSkillItem {
  id: string;
  skillName: string;
  reason: string;
  retiredAt: string;
  targetPath: string;
}

export interface SkillsCandidatesResult {
  candidates: SkillCandidateItem[];
  retired: RetiredSkillItem[];
}

export interface SkillCandidateReviewInput {
  cwd: string;
  id: string;
  action: "approve" | "reject" | "rollback";
  reason?: string;
}

export interface MemoryDreamHistoryItem {
  cycleId: string;
  startedAt: string;
  finishedAt?: string;
  status: string;
  sessionsConsolidated?: number;
  notesUpdated?: number;
  snapshotId?: string;
  rolledBack?: boolean;
}

export interface MemoryDreamStatusResult {
  ok: boolean;
  history: MemoryDreamHistoryItem[];
  drifted: MemoryDriftItem[];
  totalNotes: number;
}

export interface MemoryDreamRollbackResult {
  ok: boolean;
  cycleId?: string;
  restoredFiles?: number;
  removedFiles?: number;
  error?: string;
  history: MemoryDreamHistoryItem[];
}

export interface GoalGateItem {
  name: string;
  kind: "user_gate" | "quality_gate";
  question: string;
  status: "open" | "satisfied" | "blocked";
  resolution: string;
  resolvedAt: string | null;
}

export interface GoalTodoItem {
  id: string;
  text: string;
  status: "open" | "claimed" | "done";
  owner: string;
  completedAt: string | null;
  evidence: string[];
}

export interface GoalStateSnapshot {
  enabled: boolean;
  activeGoalId: string | null;
  goalCount: number;
  active: {
    id: string;
    objective: string;
    nextAction: string;
    priorityStack: string[];
    nonGoals: string[];
    gates: GoalGateItem[];
    todos: GoalTodoItem[];
    evidenceCount: number;
    quota: { spent: number; budget: number; windowHours: number };
    completedAt: string | null;
    updatedAt: string;
  } | null;
}

export interface GoalUpdateInput {
  cwd: string;
  action: "activate" | "update" | "gate" | "add_todo" | "complete_todo" | "complete";
  id?: string;
  objective?: string;
  nextAction?: string;
  gateName?: string;
  gateStatus?: "open" | "satisfied" | "blocked";
  resolution?: string;
  question?: string;
  todoId?: string;
  text?: string;
}
