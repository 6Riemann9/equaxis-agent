import type {
  EquaxisTaskItem,
  SessionTaskGraph,
  SwarmOverviewSnapshot,
  SwarmPlanThread,
  SwarmWorkerCard
} from "@shared/protocol";

export type TaskTreeNodeKind = "coordinator" | "thread" | "worker" | "todo";

export interface UnifiedTodoInputItem extends EquaxisTaskItem {
  createdAt?: string;
  dependsOn?: string[];
  blocks?: string[];
}

export type TaskGraphInput = Omit<SessionTaskGraph, "items"> & {
  items: readonly UnifiedTodoInputItem[];
};

export interface TaskTreeNode {
  id: string;
  kind: TaskTreeNodeKind;
  title: string;
  status: string;
  owner?: string;
  workerName?: string;
  sessionId?: string;
  parentId: string | null;
  depth: number;
  startMs: number;
  endMs: number;
  durationMs: number;
  durationSharePct: number;
  blockedBy: string[];
  blocks: string[];
  dependsOn: string[];
  evidence?: string;
  summary?: string;
  createdAt?: string;
  updatedAt?: string;
  children: TaskTreeNode[];
}

export interface TaskDependencyEdge {
  id: string;
  fromId: string;
  toId: string;
  kind: "blocks" | "dependsOn" | "waitingOn";
  fromTitle: string;
  toTitle: string;
}

export interface UnifiedTaskTreeResult {
  root: TaskTreeNode | null;
  nodesById: Record<string, TaskTreeNode>;
  timeline: TaskTreeNode[];
  edges: TaskDependencyEdge[];
  totalDurationMs: number;
  minEpochMs: number;
  maxEpochMs: number;
  todoCount: number;
  workerCount: number;
}

type RawSpan = { startEpoch: number; endEpoch: number };

const cleanHandle = (raw?: string) => (typeof raw === "string" ? raw.trim().replace(/^@+/, "").toLowerCase() : "");
const parseEpochMs = (raw?: string): number | null => {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
};
const uniqueStrings = (vals: ReadonlyArray<string | undefined>): string[] => {
  const seen = new Set<string>();
  return vals.reduce<string[]>((acc, v) => {
    const clean = typeof v === "string" ? v.trim() : "";
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      acc.push(clean);
    }
    return acc;
  }, []);
};

/** 格式化毫秒耗时为简洁可读文本（ms / s / m） */
export function formatDurationMs(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
  if (safe < 1000) return `${safe}ms`;
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
  const mins = Math.floor(safe / 60_000);
  const secs = Math.round((safe % 60_000) / 1000);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function collectEpochBounds(
  overview: SwarmOverviewSnapshot | null | undefined,
  todos: readonly UnifiedTodoInputItem[],
  taskGraph: TaskGraphInput | null | undefined
): { minEpoch: number; maxEpoch: number } {
  const stamps: number[] = [];
  const push = (iso?: string) => {
    const ms = parseEpochMs(iso);
    if (ms !== null) stamps.push(ms);
  };
  push(overview?.createdAt);
  push(overview?.updatedAt);
  push(overview?.plan?.updatedAt);
  push(taskGraph?.updatedAt);
  overview?.plan?.threads?.forEach((th) => push(th.updatedAt));
  overview?.workers?.forEach((w) => push(w.updatedAt));
  overview?.board?.forEach((m) => { push(m.createdAt); push(m.time); });
  todos.forEach((t) => { push(t.createdAt); push(t.updatedAt); });
  return stamps.length ? { minEpoch: Math.min(...stamps), maxEpoch: Math.max(...stamps) } : { minEpoch: 0, maxEpoch: 0 };
}

function normalizeAndSpanTodos(todos: readonly UnifiedTodoInputItem[], minEpoch: number, maxEpoch: number) {
  const dependsMap = new Map<string, string[]>();
  const blocksMap = new Map<string, string[]>();
  for (const t of todos) {
    dependsMap.set(t.id, uniqueStrings([...(t.blockedBy ?? []), ...(t.dependsOn ?? [])]));
    blocksMap.set(t.id, uniqueStrings(t.blocks ?? []));
  }
  for (const t of todos) {
    for (const depId of dependsMap.get(t.id) ?? []) {
      const b = blocksMap.get(depId);
      if (b && !b.includes(t.id)) b.push(t.id);
    }
    for (const downId of blocksMap.get(t.id) ?? []) {
      const d = dependsMap.get(downId);
      if (d && !d.includes(t.id)) d.push(t.id);
    }
  }
  const spans = new Map<string, RawSpan>();
  const todoMap = new Map(todos.map((t) => [t.id, t]));
  const visiting = new Set<string>();
  const resolveSpan = (id: string): RawSpan => {
    if (spans.has(id)) return spans.get(id)!;
    const item = todoMap.get(id);
    if (!item || visiting.has(id)) return { startEpoch: minEpoch, endEpoch: minEpoch };
    visiting.add(id);
    const endEpoch = parseEpochMs(item.updatedAt) ?? maxEpoch;
    const createdEpoch = parseEpochMs(item.createdAt);
    const depEnds = (dependsMap.get(id) ?? []).map((d) => resolveSpan(d).endEpoch).filter((ts) => ts <= endEpoch);
    const startEpoch = createdEpoch !== null ? Math.min(createdEpoch, endEpoch) : depEnds.length > 0 ? Math.max(...depEnds) : minEpoch;
    visiting.delete(id);
    const span = { startEpoch, endEpoch: Math.max(startEpoch, endEpoch) };
    spans.set(id, span);
    return span;
  };
  todos.forEach((t) => resolveSpan(t.id));
  return { dependsMap, blocksMap, todoSpans: spans };
}

/** 根据树节点解析对应的 SwarmWorkerCard（用于点击跳转到 Worker 会话） */
export function resolveWorkerForTreeNode(
  overview: SwarmOverviewSnapshot | null | undefined,
  node: Pick<TaskTreeNode, "workerName"> | null | undefined
): SwarmWorkerCard | null {
  const name = cleanHandle(node?.workerName);
  if (!name || !overview?.workers) return null;
  return overview.workers.find((w) => cleanHandle(w.name) === name) ?? null;
}

/** 融合 SwarmOverviewSnapshot 与 TaskGraphSnapshot，构建层级任务树、时间线、耗时占比及依赖边 */
export function buildUnifiedTaskTree(overview: SwarmOverviewSnapshot | null | undefined, taskGraph?: TaskGraphInput | null): UnifiedTaskTreeResult {
  const threads: readonly SwarmPlanThread[] = overview?.plan?.threads ?? [];
  const workers: readonly SwarmWorkerCard[] = overview?.workers ?? [];
  const todos: readonly UnifiedTodoInputItem[] = taskGraph?.items ?? [];
  if (!overview && todos.length === 0) {
    return { root: null, nodesById: {}, timeline: [], edges: [], totalDurationMs: 0, minEpochMs: 0, maxEpochMs: 0, todoCount: 0, workerCount: 0 };
  }
  const { minEpoch, maxEpoch } = collectEpochBounds(overview, todos, taskGraph);
  const { dependsMap, blocksMap, todoSpans } = normalizeAndSpanTodos(todos, minEpoch, maxEpoch);
  const workerMap = new Map<string, SwarmWorkerCard>(workers.map((w) => [cleanHandle(w.name), w]));
  const threadOwnerMap = new Map<string, SwarmPlanThread>();
  for (const th of threads) {
    const key = cleanHandle(th.owner);
    if (key && !threadOwnerMap.has(key)) threadOwnerMap.set(key, th);
  }
  const nodesById: Record<string, TaskTreeNode> = {};
  const rawSpans = new Map<string, RawSpan>();
  const addNode = (base: Omit<TaskTreeNode, "depth" | "startMs" | "endMs" | "durationMs" | "durationSharePct" | "children">, span: RawSpan): TaskTreeNode => {
    const node: TaskTreeNode = { ...base, depth: 0, startMs: 0, endMs: 0, durationMs: 0, durationSharePct: 0, children: [] };
    nodesById[node.id] = node;
    rawSpans.set(node.id, { startEpoch: span.startEpoch, endEpoch: Math.max(span.startEpoch, span.endEpoch) });
    return node;
  };
  const root = addNode({
    id: "coordinator", kind: "coordinator", title: overview?.plan?.title || overview?.title || taskGraph?.objective || "Coordinator",
    status: overview?.status || "active", owner: "coordinator", workerName: "coordinator", sessionId: overview?.sessionId, parentId: null,
    blockedBy: [], blocks: [], dependsOn: [], summary: overview?.plan?.objective || taskGraph?.focus,
    createdAt: overview?.createdAt, updatedAt: overview?.updatedAt || taskGraph?.updatedAt
  }, { startEpoch: minEpoch, endEpoch: maxEpoch });

  for (const th of threads) {
    const ow = workerMap.get(cleanHandle(th.owner));
    addNode({
      id: `thread:${th.id}`, kind: "thread", title: th.title, status: th.status ?? "pending", owner: th.owner,
      workerName: ow?.name, sessionId: ow?.sessionId, parentId: root.id, blockedBy: [], blocks: [], dependsOn: [], summary: th.summary, updatedAt: th.updatedAt
    }, { startEpoch: minEpoch, endEpoch: parseEpochMs(th.updatedAt) ?? parseEpochMs(ow?.updatedAt) ?? maxEpoch });
  }
  for (const w of workers) {
    const pKey = cleanHandle(w.parent);
    const parentWorker = pKey && pKey !== "coordinator" ? workerMap.get(pKey) : undefined;
    const matchedThread = threadOwnerMap.get(cleanHandle(w.name));
    const parentId = parentWorker ? `worker:${parentWorker.name}` : matchedThread ? `thread:${matchedThread.id}` : root.id;
    const msgTimes = (overview?.board ?? [])
      .filter((m) => cleanHandle(m.agent) === cleanHandle(w.name) || (m.mentions ?? []).some((x) => cleanHandle(x) === cleanHandle(w.name)))
      .map((m) => parseEpochMs(m.createdAt) ?? parseEpochMs(m.time)).filter((ms): ms is number => ms !== null);
    addNode({
      id: `worker:${w.name}`, kind: "worker", title: `@${w.name}`, status: w.state, owner: w.name, workerName: w.name,
      sessionId: w.sessionId, parentId, blockedBy: w.waitingOn ?? [], blocks: [], dependsOn: w.waitingOn ?? [], summary: w.taskSummary, updatedAt: w.updatedAt
    }, { startEpoch: msgTimes.length ? Math.min(...msgTimes) : minEpoch, endEpoch: parseEpochMs(w.updatedAt) ?? (msgTimes.length ? Math.max(...msgTimes) : maxEpoch) });
  }
  for (const item of todos) {
    const oKey = cleanHandle(item.owner);
    const mw = oKey ? workerMap.get(oKey) : undefined;
    const mt = threads.find((th) => th.id === item.owner || (oKey && cleanHandle(th.owner) === oKey)) ?? null;
    const boundWorker = mw ?? (mt?.owner ? workerMap.get(cleanHandle(mt.owner)) : undefined);
    const deps = dependsMap.get(item.id) ?? [];
    addNode({
      id: `todo:${item.id}`, kind: "todo", title: item.title, status: item.status, owner: item.owner, workerName: boundWorker?.name,
      sessionId: boundWorker?.sessionId, parentId: mw ? `worker:${mw.name}` : mt ? `thread:${mt.id}` : root.id,
      blockedBy: deps, blocks: blocksMap.get(item.id) ?? [], dependsOn: deps, evidence: item.evidence, createdAt: item.createdAt, updatedAt: item.updatedAt
    }, todoSpans.get(item.id) ?? { startEpoch: minEpoch, endEpoch: maxEpoch });
  }
  for (const node of Object.values(nodesById)) if (node.parentId && nodesById[node.parentId]) nodesById[node.parentId].children.push(node);
  const expandSpan = (node: TaskTreeNode, depth: number): RawSpan => {
    node.depth = depth;
    const cur = rawSpans.get(node.id)!;
    for (const child of node.children) {
      const cs = expandSpan(child, depth + 1);
      if (node.kind !== "todo") { cur.startEpoch = Math.min(cur.startEpoch, cs.startEpoch); cur.endEpoch = Math.max(cur.endEpoch, cs.endEpoch); }
    }
    return cur;
  };
  const totalSpan = expandSpan(root, 0);
  const totalDurationMs = Math.max(0, Math.round(totalSpan.endEpoch - totalSpan.startEpoch));
  for (const node of Object.values(nodesById)) {
    const span = rawSpans.get(node.id)!;
    node.startMs = Math.max(0, Math.round(span.startEpoch - totalSpan.startEpoch));
    node.endMs = Math.max(node.startMs, Math.round(span.endEpoch - totalSpan.startEpoch));
    node.durationMs = node.endMs - node.startMs;
    node.durationSharePct = totalDurationMs > 0 ? Number(Math.min(100, (node.durationMs / totalDurationMs) * 100).toFixed(1)) : 0;
  }
  const edges: TaskDependencyEdge[] = [];
  const seen = new Set<string>();
  const addEdge = (fromId: string, toId: string, kind: TaskDependencyEdge["kind"]) => {
    const key = `${kind}:${fromId}->${toId}`;
    if (seen.has(key) || !nodesById[fromId] || !nodesById[toId]) return;
    seen.add(key);
    edges.push({ id: key, fromId, toId, kind, fromTitle: nodesById[fromId].title, toTitle: nodesById[toId].title });
  };
  for (const item of todos) {
    for (const depId of dependsMap.get(item.id) ?? []) addEdge(`todo:${depId}`, `todo:${item.id}`, item.dependsOn?.includes(depId) && !item.blockedBy?.includes(depId) ? "dependsOn" : "blocks");
    for (const downId of blocksMap.get(item.id) ?? []) addEdge(`todo:${item.id}`, `todo:${downId}`, "blocks");
  }
  for (const w of workers) for (const depName of w.waitingOn ?? []) addEdge(`worker:${depName}`, `worker:${w.name}`, "waitingOn");
  const timeline = Object.values(nodesById).sort((a, b) => a.startMs - b.startMs || a.depth - b.depth);
  return { root, nodesById, timeline, edges, totalDurationMs, minEpochMs: totalSpan.startEpoch, maxEpochMs: totalSpan.endEpoch, todoCount: todos.length, workerCount: workers.length };
}
