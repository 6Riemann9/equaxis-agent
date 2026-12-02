"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  forceCenter,
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  type Simulation,
} from "d3-force";

export interface GraphEdge {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  confidence?: number;
  valid_from?: string | null;
  valid_to?: string | null;
  extracted_at?: string;
  metadata?: Record<string, unknown>;
  conflict?: boolean;
}

export interface GraphDrawer {
  id: string;
  content: string;
  wing?: string;
  room?: string;
  hall?: string;
  source_file?: string;
  filed_at?: string;
}

export interface EntityDetailTriple {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  direction?: "outgoing" | "incoming";
  valid_from?: string | null;
  valid_to?: string | null;
  confidence: number;
  metadata?: Record<string, unknown>;
  extracted_at?: string;
  conflict?: boolean;
  conflict_reason?: string;
}

export interface EntityNeighborSummary {
  name: string;
  type?: string | null;
  outgoing_count: number;
  incoming_count: number;
  edge_count: number;
  predicates: string[];
  max_confidence: number;
  has_conflict?: boolean;
}

export interface EntityDrawerSummary {
  id: string;
  wing: string;
  room: string;
  hall?: string;
  preview: string;
  source_file?: string;
  filed_at?: string;
}

export interface EntityDetailResult {
  entity: string;
  exists: boolean;
  type?: string | null;
  outgoing: EntityDetailTriple[];
  incoming: EntityDetailTriple[];
  neighbors: EntityNeighborSummary[];
  drawers: EntityDrawerSummary[];
  stats?: {
    outgoing_count: number;
    incoming_count: number;
    neighbor_count: number;
    drawer_count: number;
    conflict_count: number;
  };
  source?: "full" | "page";
}

export interface GraphPathHop {
  hop: number;
  from: string;
  to: string;
  direction?: "outgoing" | "incoming";
  id: string;
  subject: string;
  predicate: string;
  object: string;
  confidence?: number;
}

export interface GraphPathResult {
  found: boolean;
  from: string;
  to: string;
  hops: number;
  nodes: string[];
  edges: GraphPathHop[];
  source?: "full" | "page";
}

interface GraphNode {
  id: string;
  degree: number;
  x: number;
  y: number;
  fx: number | null;
  fy: number | null;
}

interface GraphLink {
  id: string;
  source: GraphNode;
  target: GraphNode;
  predicate: string;
}

const VIEW_W = 1000;
const VIEW_H = 640;
const MIN_ZOOM = 0.15;
const MAX_ZOOM = 4;

function nodeRadius(degree: number): number {
  return 6 + Math.min(degree, 6) * 2.2;
}

function formatConfidence(value: number | undefined): string {
  const num = typeof value === "number" && Number.isFinite(value) ? value : 1;
  return `${Math.round(Math.max(0, Math.min(1, num)) * 100)}%`;
}

function formatShortTime(value: string | undefined): string {
  if (!value) return "";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? "" : parsed.toLocaleDateString();
}

/** Local fallback entity drill-down over the currently loaded snapshot page. */
export function buildLocalEntityDetail(
  entityName: string,
  facts: GraphEdge[],
  drawers: GraphDrawer[] = [],
): EntityDetailResult {
  const needle = entityName.trim().toLowerCase();
  const activeObjectsByPair = new Map<string, Set<string>>();
  for (const fact of facts) {
    if (fact.valid_to) continue;
    const key = `${fact.subject.toLowerCase()}\u0000${fact.predicate}`;
    if (!activeObjectsByPair.has(key)) activeObjectsByPair.set(key, new Set());
    activeObjectsByPair.get(key)!.add(fact.object.toLowerCase());
  }

  const outgoing: EntityDetailTriple[] = [];
  const incoming: EntityDetailTriple[] = [];
  const neighborMap = new Map<string, {
    name: string;
    outgoing_count: number;
    incoming_count: number;
    edge_count: number;
    predicates: Set<string>;
    max_confidence: number;
    has_conflict: boolean;
  }>();
  let conflictCount = 0;

  const touchNeighbor = (name: string, direction: "outgoing" | "incoming", triple: EntityDetailTriple) => {
    const key = name.toLowerCase();
    let agg = neighborMap.get(key);
    if (!agg) {
      agg = {
        name,
        outgoing_count: 0,
        incoming_count: 0,
        edge_count: 0,
        predicates: new Set(),
        max_confidence: 0,
        has_conflict: false,
      };
      neighborMap.set(key, agg);
    }
    if (direction === "outgoing") agg.outgoing_count += 1;
    else agg.incoming_count += 1;
    agg.edge_count += 1;
    agg.predicates.add(triple.predicate);
    agg.max_confidence = Math.max(agg.max_confidence, triple.confidence);
    if (triple.conflict) agg.has_conflict = true;
  };

  for (const fact of facts) {
    const subLower = fact.subject.toLowerCase();
    const objLower = fact.object.toLowerCase();
    if (subLower !== needle && objLower !== needle) continue;
    const pairKey = `${subLower}\u0000${fact.predicate}`;
    const conflict = Boolean(fact.conflict) || (!fact.valid_to && (activeObjectsByPair.get(pairKey)?.size ?? 0) > 1);
    if (conflict) conflictCount += 1;
    const formatted: EntityDetailTriple = {
      id: fact.id,
      subject: fact.subject,
      predicate: fact.predicate,
      object: fact.object,
      valid_from: fact.valid_from,
      valid_to: fact.valid_to,
      confidence: fact.confidence ?? 1,
      metadata: fact.metadata,
      extracted_at: fact.extracted_at,
      conflict,
    };
    if (subLower === needle) {
      outgoing.push({ ...formatted, direction: "outgoing" });
      touchNeighbor(fact.object, "outgoing", formatted);
    }
    if (objLower === needle) {
      incoming.push({ ...formatted, direction: "incoming" });
      if (subLower !== needle) touchNeighbor(fact.subject, "incoming", formatted);
    }
  }

  const neighbors: EntityNeighborSummary[] = [...neighborMap.values()]
    .map((agg) => ({
      name: agg.name,
      outgoing_count: agg.outgoing_count,
      incoming_count: agg.incoming_count,
      edge_count: agg.edge_count,
      predicates: [...agg.predicates].sort(),
      max_confidence: agg.max_confidence,
      has_conflict: agg.has_conflict,
    }))
    .sort((a, b) => b.edge_count - a.edge_count || a.name.localeCompare(b.name));

  const matchedDrawers: EntityDrawerSummary[] = drawers
    .filter((drawer) => (drawer.content ?? "").toLowerCase().includes(needle))
    .slice(0, 8)
    .map((drawer) => ({
      id: drawer.id,
      wing: drawer.wing ?? "",
      room: drawer.room ?? "",
      hall: drawer.hall,
      source_file: drawer.source_file,
      filed_at: drawer.filed_at,
      preview: (drawer.content ?? "").replace(/\s+/g, " ").slice(0, 140),
    }));

  return {
    entity: entityName,
    exists: outgoing.length > 0 || incoming.length > 0,
    outgoing,
    incoming,
    neighbors,
    drawers: matchedDrawers,
    stats: {
      outgoing_count: outgoing.length,
      incoming_count: incoming.length,
      neighbor_count: neighbors.length,
      drawer_count: matchedDrawers.length,
      conflict_count: conflictCount,
    },
    source: "page",
  };
}

/** Local fallback BFS shortest path over the visible fact edges. */
export function findLocalGraphPath(
  from: string,
  to: string,
  visibleFacts: GraphEdge[],
  maxHops = 5,
): GraphPathResult {
  const start = from.trim();
  const target = to.trim();
  if (!start || !target) {
    return { found: false, from: start, to: target, hops: 0, nodes: [], edges: [], source: "page" };
  }
  if (start.toLowerCase() === target.toLowerCase()) {
    return { found: true, from: start, to: target, hops: 0, nodes: [start], edges: [], source: "page" };
  }

  const adjacency = new Map<string, Array<{ neighbor: string; fact: GraphEdge }>>();
  const canonicalName = new Map<string, string>();
  const addAdjacency = (node: string, neighbor: string, fact: GraphEdge) => {
    const key = node.toLowerCase();
    if (!canonicalName.has(key)) canonicalName.set(key, node);
    if (!adjacency.has(key)) adjacency.set(key, []);
    adjacency.get(key)!.push({ neighbor, fact });
  };

  for (const fact of visibleFacts) {
    addAdjacency(fact.subject, fact.object, fact);
    if (fact.subject.toLowerCase() !== fact.object.toLowerCase()) {
      addAdjacency(fact.object, fact.subject, fact);
    }
  }

  const startKey = start.toLowerCase();
  const targetKey = target.toLowerCase();
  const visited = new Set<string>([startKey]);
  const parent = new Map<string, { prevKey: string; prevName: string; toName: string; fact: GraphEdge }>();
  const queue: Array<{ key: string; name: string; depth: number }> = [
    { key: startKey, name: canonicalName.get(startKey) ?? start, depth: 0 },
  ];

  let found = false;
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxHops) continue;
    for (const { neighbor, fact } of adjacency.get(current.key) ?? []) {
      const nextKey = neighbor.toLowerCase();
      if (visited.has(nextKey)) continue;
      visited.add(nextKey);
      parent.set(nextKey, { prevKey: current.key, prevName: current.name, toName: neighbor, fact });
      if (nextKey === targetKey) {
        found = true;
        break;
      }
      queue.push({ key: nextKey, name: neighbor, depth: current.depth + 1 });
    }
    if (found) break;
  }

  if (!found) {
    return { found: false, from: start, to: target, hops: 0, nodes: [], edges: [], source: "page" };
  }

  const nodes: string[] = [];
  const rawSteps: Array<{ from: string; to: string; fact: GraphEdge }> = [];
  let cursorKey = targetKey;
  let cursorName = parent.get(targetKey)?.toName ?? target;
  while (cursorKey !== startKey) {
    nodes.push(cursorName);
    const step = parent.get(cursorKey)!;
    rawSteps.push({ from: step.prevName, to: cursorName, fact: step.fact });
    cursorKey = step.prevKey;
    cursorName = step.prevName;
  }
  nodes.push(canonicalName.get(startKey) ?? start);
  nodes.reverse();
  rawSteps.reverse();

  const edges: GraphPathHop[] = rawSteps.map((step, index) => ({
    hop: index + 1,
    from: step.from,
    to: step.to,
    direction: step.fact.subject.toLowerCase() === step.from.toLowerCase() ? "outgoing" : "incoming",
    id: step.fact.id,
    subject: step.fact.subject,
    predicate: step.fact.predicate,
    object: step.fact.object,
    confidence: step.fact.confidence,
  }));

  return {
    found: true,
    from: nodes[0],
    to: nodes[nodes.length - 1],
    hops: edges.length,
    nodes,
    edges,
    source: "page",
  };
}

export function KnowledgeGraph({
  facts,
  drawers,
  cwd,
  height,
}: {
  facts: GraphEdge[];
  drawers?: GraphDrawer[];
  cwd?: string | null;
  height?: number;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [transform, setTransform] = useState({ x: 0, y: 0, k: 1 });
  const [hovered, setHovered] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [nodes, setNodes] = useState<GraphNode[]>([]);
  const [links, setLinks] = useState<GraphLink[]>([]);
  const [fitted, setFitted] = useState(false);
  // Predicate filter: null = show all; otherwise only these predicates render.
  const [predicates, setPredicates] = useState<string[] | null>(null);
  // Path tracing: traceFrom marks the start entity; clicking another node
  // while set computes and shows the shortest path between them.
  const [traceFrom, setTraceFrom] = useState<string | null>(null);
  const [traceResult, setTraceResult] = useState<GraphPathResult | null>(null);
  const [traceLoading, setTraceLoading] = useState(false);

  // Full-store entity detail loaded on demand when cwd is provided.
  const [remoteDetail, setRemoteDetail] = useState<EntityDetailResult | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const simulationRef = useRef<Simulation<GraphNode, GraphLink> | null>(null);
  const transformRef = useRef(transform);
  transformRef.current = transform;

  const allPredicates = useMemo(() => {
    const counts = new Map<string, number>();
    for (const fact of facts) counts.set(fact.predicate, (counts.get(fact.predicate) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [facts]);

  const visibleFacts = useMemo(
    () => (predicates === null ? facts : facts.filter((fact) => predicates.includes(fact.predicate))),
    [facts, predicates]
  );

  const { nodeMap } = useMemo(() => {
    const map = new Map<string, GraphNode>();
    for (const fact of visibleFacts) {
      for (const name of [fact.subject, fact.object]) {
        if (!map.has(name)) map.set(name, { id: name, degree: 0, x: 0, y: 0, fx: null, fy: null });
      }
      map.get(fact.subject)!.degree += 1;
      map.get(fact.object)!.degree += 1;
    }
    return { nodeMap: map };
  }, [visibleFacts]);

  const fitToNodes = useCallback((nodeList: GraphNode[]) => {
    if (nodeList.length === 0) return;
    const xs = nodeList.map((node) => node.x);
    const ys = nodeList.map((node) => node.y);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const pad = 90;
    const width = Math.max(maxX - minX, 60);
    const heightBox = Math.max(maxY - minY, 60);
    const k = Math.min((VIEW_W - pad * 2) / width, (VIEW_H - pad * 2) / heightBox, 1.6);
    setTransform({
      k,
      x: VIEW_W / 2 - ((minX + maxX) / 2) * k,
      y: VIEW_H / 2 - ((minY + maxY) / 2) * k,
    });
  }, []);

  const startSimulation = useCallback(() => {
    const initialNodes = [...nodeMap.values()].map((node) => ({
      ...node,
      x: VIEW_W / 2 + (Math.random() - 0.5) * VIEW_W * 0.6,
      y: VIEW_H / 2 + (Math.random() - 0.5) * VIEW_H * 0.6,
      fx: null,
      fy: null,
    }));
    const initialLinks: GraphLink[] = visibleFacts.map((fact) => ({
      id: fact.id,
      source: initialNodes.find((node) => node.id === fact.subject)!,
      target: initialNodes.find((node) => node.id === fact.object)!,
      predicate: fact.predicate,
    }));

    const simulation = forceSimulation<GraphNode, GraphLink>(initialNodes)
      .force("link", forceLink<GraphNode, GraphLink>(initialLinks).id((node) => node.id).distance(120).strength(0.6))
      .force("charge", forceManyBody<GraphNode>().strength(-420))
      .force("collide", forceCollide<GraphNode>().radius((node) => nodeRadius(node.degree) + 14))
      .force("center", forceCenter(VIEW_W / 2, VIEW_H / 2))
      .alphaDecay(0.028)
      .velocityDecay(0.32);

    simulation.on("tick", () => {
      setNodes([...initialNodes]);
      setLinks([...initialLinks]);
      if (!fitted && simulation.alpha() < 0.12) {
        setFitted(true);
        fitToNodes(initialNodes);
      }
    });

    simulationRef.current?.stop();
    simulationRef.current = simulation;
    setFitted(false);
  }, [nodeMap, visibleFacts, fitted, fitToNodes]);

  useEffect(() => {
    startSimulation();
    return () => {
      simulationRef.current?.stop();
      simulationRef.current = null;
    };
  }, [startSimulation]);

  // Fetch full-store entity_detail when cwd is set and a node/entity is selected.
  useEffect(() => {
    if (!selected || !cwd) {
      setRemoteDetail(null);
      setDetailLoading(false);
      return;
    }
    const controller = new AbortController();
    setDetailLoading(true);
    setRemoteDetail(null);
    fetch(`/api/memory?cwd=${encodeURIComponent(cwd)}&entity=${encodeURIComponent(selected)}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json() as EntityDetailResult;
        setRemoteDetail({ ...data, source: "full" });
      })
      .catch(() => {
        // Offline/error fallback: keep local snapshot page view smoothly.
        if (!controller.signal.aborted) setRemoteDetail(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) setDetailLoading(false);
      });
    return () => controller.abort();
  }, [selected, cwd]);

  const worldFromScreen = useCallback((screenX: number, screenY: number) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    const t = transformRef.current;
    return {
      x: (screenX - rect.left - t.x) / t.k,
      y: (screenY - rect.top - t.y) / t.k,
    };
  }, []);

  const handleWheel = useCallback((event: React.WheelEvent<SVGSVGElement>) => {
    event.preventDefault();
    const rect = svgRef.current!.getBoundingClientRect();
    const t = transformRef.current;
    const cursorX = event.clientX - rect.left;
    const cursorY = event.clientY - rect.top;
    const factor = Math.exp(-event.deltaY * 0.0012);
    const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, t.k * factor));
    setTransform({
      k,
      x: cursorX - ((cursorX - t.x) / t.k) * k,
      y: cursorY - ((cursorY - t.y) / t.k) * k,
    });
  }, []);

  const panRef = useRef<{ startX: number; startY: number; baseX: number; baseY: number } | null>(null);
  const handleBackgroundPointerDown = useCallback((event: React.PointerEvent<SVGSVGElement>) => {
    if (event.target !== event.currentTarget) return;
    panRef.current = { startX: event.clientX, startY: event.clientY, baseX: transformRef.current.x, baseY: transformRef.current.y };
    (event.currentTarget as SVGSVGElement).setPointerCapture(event.pointerId);
  }, []);

  const handleBackgroundPointerMove = useCallback((event: React.PointerEvent<SVGSVGElement>) => {
    const pan = panRef.current;
    if (!pan) return;
    setTransform((t) => ({
      ...t,
      x: pan.baseX + (event.clientX - pan.startX),
      y: pan.baseY + (event.clientY - pan.startY),
    }));
  }, []);

  const handleBackgroundPointerUp = useCallback(() => {
    panRef.current = null;
  }, []);

  const dragRef = useRef<{ pointerId: number; node: GraphNode } | null>(null);

  const handleNodePointerDown = useCallback((event: React.PointerEvent<SVGGElement>, node: GraphNode) => {
    event.stopPropagation();
    setSelected(node.id);
    (event.currentTarget as SVGGElement).setPointerCapture(event.pointerId);
    dragRef.current = { pointerId: event.pointerId, node };
    const point = worldFromScreen(event.clientX, event.clientY);
    node.fx = point.x;
    node.fy = point.y;
    simulationRef.current?.alphaTarget(0.08).restart();
  }, [worldFromScreen]);

  const handleNodePointerMove = useCallback((event: React.PointerEvent<SVGGElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const point = worldFromScreen(event.clientX, event.clientY);
    drag.node.fx = point.x;
    drag.node.fy = point.y;
  }, [worldFromScreen]);

  const handleNodePointerUp = useCallback((event: React.PointerEvent<SVGGElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    simulationRef.current?.alphaTarget(0);
    (event.currentTarget as SVGGElement).releasePointerCapture(event.pointerId);
  }, []);

  const connectedIds = useMemo(() => {
    if (!hovered && !selected) return new Set<string>();
    const ids = new Set<string>([hovered ?? selected ?? ""]);
    for (const link of links) {
      const sourceId = (link.source as GraphNode).id;
      const targetId = (link.target as GraphNode).id;
      if (sourceId === hovered || sourceId === selected) ids.add(targetId);
      if (targetId === hovered || targetId === selected) ids.add(sourceId);
    }
    return ids;
  }, [hovered, selected, links]);

  const localDetail = useMemo(() => {
    if (!selected) return null;
    return buildLocalEntityDetail(selected, facts, drawers ?? []);
  }, [selected, facts, drawers]);

  const activeDetail = useMemo(() => {
    if (!selected) return null;
    if (remoteDetail && remoteDetail.entity.toLowerCase() === selected.toLowerCase()) {
      return remoteDetail;
    }
    return localDetail;
  }, [selected, remoteDetail, localDetail]);

  const traceAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => { traceAbortRef.current?.abort(); }, []);

  const runPathTrace = useCallback((fromEntity: string, toEntity: string) => {
    traceAbortRef.current?.abort();
    const fallback = findLocalGraphPath(fromEntity, toEntity, visibleFacts, 5);
    setTraceResult(fallback);
    if (!cwd) return;
    if (predicates !== null && predicates.length === 0) {
      setTraceResult({ found: false, from: fromEntity, to: toEntity, hops: 0, nodes: [], edges: [], source: "full" });
      return;
    }

    const controller = new AbortController();
    traceAbortRef.current = controller;
    setTraceLoading(true);

    const params = new URLSearchParams({
      cwd,
      from: fromEntity,
      to: toEntity,
      maxHops: "5",
    });
    if (predicates !== null) {
      for (const predicate of predicates) params.append("predicate", predicate);
    }

    fetch(`/api/memory?${params.toString()}`, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json() as GraphPathResult;
        setTraceResult({ ...data, source: "full" });
      })
      .catch(() => {
        // Keep local fallback smoothly if offline/unconfigured.
      })
      .finally(() => {
        if (!controller.signal.aborted) setTraceLoading(false);
      });
  }, [cwd, visibleFacts, predicates]);

  // Adjacent pairs along the traced path, for edge highlighting.
  const tracePairs = useMemo(() => {
    const pairs = new Set<string>();
    const pathNodes = traceResult?.found ? traceResult.nodes : [];
    for (let i = 0; i < pathNodes.length - 1; i += 1) {
      pairs.add(`${pathNodes[i].toLowerCase()}\u0000${pathNodes[i + 1].toLowerCase()}`);
      pairs.add(`${pathNodes[i + 1].toLowerCase()}\u0000${pathNodes[i].toLowerCase()}`);
    }
    return pairs;
  }, [traceResult]);

  const traceNodeSet = useMemo(() => {
    const set = new Set<string>();
    if (traceResult?.found) {
      for (const node of traceResult.nodes) set.add(node.toLowerCase());
    }
    return set;
  }, [traceResult]);

  const handleSelectEntity = useCallback(
    (nodeId: string) => {
      setSelected(nodeId);
      if (traceFrom && traceFrom.toLowerCase() !== nodeId.toLowerCase()) {
        runPathTrace(traceFrom, nodeId);
      } else {
        traceAbortRef.current?.abort();
        setTraceResult(null);
      }
    },
    [traceFrom, runPathTrace]
  );

  if (facts.length === 0) {
    return <div className="memory-empty">No graph facts match this search.</div>;
  }

  const togglePredicate = (predicate: string) => {
    if (predicates === null) {
      // First toggle-off starts from the full set minus the toggled one.
      setPredicates(allPredicates.map(([name]) => name).filter((name) => name !== predicate));
      return;
    }
    const next = predicates.includes(predicate)
      ? predicates.filter((name) => name !== predicate)
      : [...predicates, predicate];
    // Toggling everything back on returns to "all" (null).
    setPredicates(next.length === allPredicates.length ? null : next);
  };

  return (
    <div className="memory-graph" style={height ? { height } : undefined}>
      <div className="memory-graph-toolbar">
        <span className="memory-graph-hint">drag nodes · scroll to zoom · click a node for details</span>
        <div className="memory-graph-chips">
          {allPredicates.length > 1 && allPredicates.map(([predicate, count]) => {
            const active = predicates === null || predicates.includes(predicate);
            return (
              <button
                key={predicate}
                className={`memory-graph-chip${active ? " active" : ""}`}
                onClick={() => togglePredicate(predicate)}
              >
                {predicate} <em>{count}</em>
              </button>
            );
          })}
        </div>
        <button className="memory-action-btn" onClick={startSimulation}>↻ Relayout</button>
      </div>
      <div className="memory-graph-canvas">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          style={{ width: "100%", height: "100%", cursor: panRef.current ? "grabbing" : "grab", touchAction: "none" }}
          onWheel={handleWheel}
          onPointerDown={handleBackgroundPointerDown}
          onPointerMove={handleBackgroundPointerMove}
          onPointerUp={handleBackgroundPointerUp}
          onClick={() => setSelected(null)}
        >
          <defs>
            <marker id="memory-arrow" viewBox="0 0 10 10" refX="20" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--text-dim)" />
            </marker>
          </defs>
          <g transform={`translate(${transform.x},${transform.y}) scale(${transform.k})`}>
            {links.map((link) => {
              const source = link.source as GraphNode;
              const target = link.target as GraphNode;
              const onTrace = tracePairs.has(`${source.id.toLowerCase()}\u0000${target.id.toLowerCase()}`);
              const active = onTrace || (connectedIds.has(source.id) && connectedIds.has(target.id));
              const dim = (hovered || selected) && !active;
              const midX = (source.x + target.x) / 2;
              const midY = (source.y + target.y) / 2;
              return (
                <g key={link.id}>
                  <line
                    x1={source.x} y1={source.y} x2={target.x} y2={target.y}
                    stroke={onTrace ? "var(--warn)" : active ? "var(--accent)" : "var(--text-dim)"}
                    strokeOpacity={dim ? 0.12 : active ? 0.9 : 0.45}
                    strokeWidth={onTrace ? 2.6 : active ? 1.8 : 1}
                    markerEnd={active ? "url(#memory-arrow)" : undefined}
                    onMouseEnter={() => setHovered(source.id)}
                    onMouseLeave={() => setHovered(null)}
                  />
                  {active && (
                    <text
                      x={midX} y={midY - 6}
                      textAnchor="middle"
                      fontSize={12}
                      fill={onTrace ? "var(--warn)" : "var(--accent)"}
                      style={{ pointerEvents: "none", fontFamily: "var(--font-mono)" }}
                    >
                      {link.predicate}
                    </text>
                  )}
                </g>
              );
            })}
            {nodes.map((node) => {
              const isHovered = hovered === node.id;
              const isSelected = selected?.toLowerCase() === node.id.toLowerCase();
              const onTrace = traceNodeSet.has(node.id.toLowerCase());
              const dim = (hovered || selected) && !connectedIds.has(node.id) && !onTrace;
              const radius = nodeRadius(node.degree);
              return (
                <g
                  key={node.id}
                  transform={`translate(${node.x},${node.y})`}
                  onPointerDown={(event) => handleNodePointerDown(event, node)}
                  onPointerMove={handleNodePointerMove}
                  onPointerUp={handleNodePointerUp}
                  onClick={(event) => { event.stopPropagation(); handleSelectEntity(node.id); }}
                  onMouseEnter={() => setHovered(node.id)}
                  onMouseLeave={() => setHovered(null)}
                  style={{ cursor: "grab", opacity: dim ? 0.15 : 1 }}
                >
                  <circle
                    r={radius}
                    fill={traceFrom?.toLowerCase() === node.id.toLowerCase() || onTrace ? "var(--warn)" : isSelected || isHovered ? "var(--accent)" : "var(--bg-panel)"}
                    stroke={traceFrom?.toLowerCase() === node.id.toLowerCase() || onTrace ? "var(--warn)" : isSelected || isHovered ? "var(--accent)" : "var(--text-muted)"}
                    strokeWidth={isSelected || isHovered || traceFrom?.toLowerCase() === node.id.toLowerCase() || onTrace ? 2 : 1.2}
                  />
                  <text
                    y={radius + 13}
                    textAnchor="middle"
                    fontSize={node.id.length > 18 ? 10.5 : 12}
                    fill={isHovered || isSelected ? "var(--text)" : "var(--text-dim)"}
                    style={{ pointerEvents: "none", userSelect: "none" }}
                  >
                    {node.id}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>
        {selected && activeDetail && (
          <div className="memory-graph-detail">
            <div className="memory-graph-detail-title">
              <div className="memory-graph-detail-heading">
                <strong>{activeDetail.entity}</strong>
                {activeDetail.type && activeDetail.type !== "unknown" && (
                  <span className="memory-graph-badge">{activeDetail.type}</span>
                )}
              </div>
              <div className="memory-graph-detail-actions">
                <button
                  className={`memory-action-btn${traceFrom === selected ? " active" : ""}`}
                  onClick={() => {
                    setTraceFrom(traceFrom === selected ? null : selected);
                    setTraceResult(null);
                  }}
                  title={traceFrom === selected ? "Cancel path tracing from this entity" : "Trace shortest path from this entity, then click another node"}
                >
                  {traceFrom === selected ? "tracing from here..." : "trace path"}
                </button>
                <button aria-label="Close entity details" onClick={() => { setSelected(null); setTraceResult(null); }}>×</button>
              </div>
            </div>

            <div className="memory-graph-meta-row">
              <span>{activeDetail.source === "full" ? "full store" : "current page"}{detailLoading ? " · syncing…" : ""}</span>
              <span>
                {activeDetail.outgoing.length} out · {activeDetail.incoming.length} in · {activeDetail.neighbors.length} neighbors
                {(activeDetail.stats?.conflict_count ?? 0) > 0 && (
                  <strong className="memory-graph-conflict"> · {activeDetail.stats!.conflict_count} conflict</strong>
                )}
              </span>
            </div>

            {traceResult && (
              <div className="memory-graph-trace">
                {traceLoading && <em>tracing full KG…</em>}
                {traceResult.found ? (
                  <>
                    <em>path: {traceResult.hops} hop{traceResult.hops === 1 ? "" : "s"} ({traceResult.source === "full" ? "full store" : "current page"})</em>
                    {traceResult.edges.length > 0 ? (
                      <div className="memory-graph-hops">
                        {traceResult.edges.map((hop) => (
                          <div key={`${hop.id}-${hop.hop}`} className="memory-graph-hop">
                            <button type="button" className="memory-graph-entity-link" onClick={() => handleSelectEntity(hop.from)}>{hop.from}</button>
                            <span className="memory-graph-hop-pred">{hop.direction === "incoming" ? `← ${hop.predicate} —` : `— ${hop.predicate} →`}</span>
                            <button type="button" className="memory-graph-entity-link" onClick={() => handleSelectEntity(hop.to)}>{hop.to}</button>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <span>{traceResult.nodes.join(" → ")}</span>
                    )}
                  </>
                ) : (
                  <em>{traceResult.source === "full" ? "no path found in full KG (max 5 hops)" : "no path found within the current page"}</em>
                )}
              </div>
            )}

            {activeDetail.neighbors.length > 0 && (
              <div className="memory-graph-section">
                <em>adjacent entities ({activeDetail.neighbors.length})</em>
                <div className="memory-graph-neighbors">
                  {activeDetail.neighbors.slice(0, 12).map((neighbor) => (
                    <button
                      key={neighbor.name}
                      type="button"
                      className={`memory-graph-neighbor${neighbor.has_conflict ? " conflict" : ""}`}
                      onClick={() => handleSelectEntity(neighbor.name)}
                      title={`${neighbor.predicates.join(", ")} · max confidence ${formatConfidence(neighbor.max_confidence)}`}
                    >
                      <span>{neighbor.name}</span>
                      <b>{neighbor.edge_count}</b>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {activeDetail.outgoing.length === 0 && activeDetail.incoming.length === 0 && (
              <div className="memory-graph-empty">No facts involve this entity.</div>
            )}

            {activeDetail.outgoing.length > 0 && (
              <div className="memory-graph-section">
                <em>outgoing ({activeDetail.outgoing.length})</em>
                {activeDetail.outgoing.map((fact) => (
                  <div key={`out-${fact.id}`} className={`memory-fact${fact.conflict ? " conflict" : ""}`}>
                    <div className="memory-fact-main">
                      <b>{fact.subject}</b>
                      <span>{fact.predicate}</span>
                      <button type="button" className="memory-graph-entity-link" onClick={() => handleSelectEntity(fact.object)}>{fact.object}</button>
                    </div>
                    <div className="memory-fact-meta">
                      <span>{formatConfidence(fact.confidence)}</span>
                      {fact.extracted_at && <span>{formatShortTime(fact.extracted_at)}</span>}
                      {fact.conflict && <strong className="memory-graph-conflict">conflict</strong>}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {activeDetail.incoming.length > 0 && (
              <div className="memory-graph-section">
                <em>incoming ({activeDetail.incoming.length})</em>
                {activeDetail.incoming.map((fact) => (
                  <div key={`in-${fact.id}`} className={`memory-fact${fact.conflict ? " conflict" : ""}`}>
                    <div className="memory-fact-main">
                      <button type="button" className="memory-graph-entity-link" onClick={() => handleSelectEntity(fact.subject)}>{fact.subject}</button>
                      <span>{fact.predicate}</span>
                      <b>{fact.object}</b>
                    </div>
                    <div className="memory-fact-meta">
                      <span>{formatConfidence(fact.confidence)}</span>
                      {fact.extracted_at && <span>{formatShortTime(fact.extracted_at)}</span>}
                      {fact.conflict && <strong className="memory-graph-conflict">conflict</strong>}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {activeDetail.drawers.length > 0 && (
              <div className="memory-graph-mentions">
                <em>associated memories ({activeDetail.stats?.drawer_count ?? activeDetail.drawers.length})</em>
                {activeDetail.drawers.map((drawer) => (
                  <div key={drawer.id} className="memory-graph-mention" title={drawer.preview}>
                    <b>{drawer.wing}/{drawer.room}</b>
                    <span>{drawer.preview}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
