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

export interface RefineProposal {
  id: string;
  kind: "file" | "prompt" | "note" | "config";
  target: string;
  reason: string;
  diff: string;
  status: "pending" | "applied" | "rejected" | "rolled_back";
  createdAt: string;
}
export interface RefineAction { cwd: string; id: string }
export interface RefineResult { conflict: boolean; proposals: RefineProposal[] }
