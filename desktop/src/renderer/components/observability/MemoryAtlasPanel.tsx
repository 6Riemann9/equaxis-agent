import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BrainCircuit,
  CheckCircle2,
  Database,
  ExternalLink,
  History,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Trash2
} from "lucide-react";
import type {
  CrossProjectOverview,
  MemoryDreamStatusResult,
  MemoryEntityDetail,
  MemoryGraphData,
  MemorySearchItem,
  MemoryStatsData
} from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { useT } from "../../lib/i18n";
import { storeEpochs } from "../../store/slices/types";
import { useDesktopStore } from "../../store/useDesktopStore";
import { useObsT } from "./obs-copy";

export interface MemoryAtlasPanelProps {
  cwd: string;
  memoryStats?: MemoryStatsData | null;
  memoryGraph?: MemoryGraphData | null;
}

export const MemoryAtlasPanel: React.FC<MemoryAtlasPanelProps> = ({
  cwd,
  memoryStats: propMemoryStats,
  memoryGraph: propMemoryGraph
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const storeMemoryStats = useDesktopStore((s) => s.memoryStats);
  const storeMemoryGraph = useDesktopStore((s) => s.memoryGraph);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);
  const memoryStats = propMemoryStats !== undefined ? propMemoryStats : storeMemoryStats;
  const memoryGraph = propMemoryGraph !== undefined ? propMemoryGraph : storeMemoryGraph;
  const t = useT(locale);
  const ot = useObsT(locale);

  const [crossData, setCrossData] = useState<CrossProjectOverview | null>(null);
  const [crossBusy, setCrossBusy] = useState(false);
  const [dreamStatus, setDreamStatus] = useState<MemoryDreamStatusResult | null>(null);
  const [dreamLoading, setDreamLoading] = useState(false);
  const [dreamRollingId, setDreamRollingId] = useState<string | null>(null);
  const [dreamNotice, setDreamNotice] = useState<string | null>(null);
  const dreamReqSeqRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    void getDesktopClient()
      .crossProjectMemoryGet()
      .then((res) => {
        if (!cancelled) setCrossData(res);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  const handleToggleCross = async () => {
    if (!crossData || crossBusy) return;
    setCrossBusy(true);
    try {
      setCrossData(await getDesktopClient().crossProjectMemoryUpdate({ enabled: !crossData.enabled }));
    } finally {
      setCrossBusy(false);
    }
  };

  const handleForgetCross = async (id: string) => {
    if (crossBusy) return;
    setCrossBusy(true);
    try {
      setCrossData(await getDesktopClient().crossProjectMemoryForget({ id }));
    } finally {
      setCrossBusy(false);
    }
  };

  const [memQuery, setMemQuery] = useState("");
  const [memoryResults, setMemoryResults] = useState<MemorySearchItem[]>([]);
  const [searchingMem, setSearchingMem] = useState(false);
  const [memError, setMemError] = useState<string | null>(null);
  const [selectedEntity, setSelectedEntity] = useState<string | null>(null);
  const [entityTrail, setEntityTrail] = useState<string[]>([]);
  const [entityDetail, setEntityDetail] = useState<MemoryEntityDetail | null>(null);
  const [loadingEntity, setLoadingEntity] = useState(false);
  const entityReqSeqRef = useRef(0);
  const searchReqSeqRef = useRef(0);
  const activeCwdRef = useRef(cwd);
  activeCwdRef.current = cwd;

  useEffect(() => {
    setMemoryResults([]);
    setMemError(null);
    setSearchingMem(false);
    setSelectedEntity(null);
    setEntityTrail([]);
    setEntityDetail(null);
    setDreamNotice(null);
    return () => {
      entityReqSeqRef.current += 1;
      searchReqSeqRef.current += 1;
      dreamReqSeqRef.current += 1;
    };
  }, [cwd]);

  const loadDreamStatus = async (targetCwd: string) => {
    if (!targetCwd) {
      setDreamStatus(null);
      return;
    }
    const seq = ++dreamReqSeqRef.current;
    setDreamLoading(true);
    try {
      const res = await getDesktopClient().memoryDreamStatus({ cwd: targetCwd });
      if (dreamReqSeqRef.current !== seq || activeCwdRef.current !== targetCwd) return;
      setDreamStatus(res);
    } catch {
      // catch-ok: dream status panel degrades gracefully when memory dir is absent
      if (dreamReqSeqRef.current === seq && activeCwdRef.current === targetCwd) {
        setDreamStatus(null);
      }
    } finally {
      if (dreamReqSeqRef.current === seq && activeCwdRef.current === targetCwd) {
        setDreamLoading(false);
      }
    }
  };

  useEffect(() => {
    void loadDreamStatus(cwd);
  }, [cwd]);

  const handleRollbackDream = async (cycleId: string) => {
    if (!cwd || dreamRollingId) return;
    const targetCwd = cwd;
    setDreamRollingId(cycleId);
    setDreamNotice(null);
    try {
      const res = await getDesktopClient().memoryDreamRollback({ cwd: targetCwd, cycleId });
      if (activeCwdRef.current !== targetCwd) return;
      if (res.ok) {
        setDreamNotice(
          ot("obs.memory.dreamRollbackOk", {
            cycleId: res.cycleId ?? cycleId,
            restored: res.restoredFiles ?? 0,
            removed: res.removedFiles ?? 0
          })
        );
        await loadDreamStatus(targetCwd);
      } else if (res.error) {
        setDreamNotice(res.error);
      }
    } catch (err) {
      if (activeCwdRef.current === targetCwd) {
        setDreamNotice(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (activeCwdRef.current === targetCwd) setDreamRollingId(null);
    }
  };

  const inspectEntity = async (entityName: string, pushTrail = true) => {
    if (!cwd || !entityName) return;
    const seq = ++entityReqSeqRef.current;
    setSelectedEntity(entityName);
    if (pushTrail) {
      setEntityTrail((prev) =>
        prev[prev.length - 1] === entityName ? prev : [...prev.slice(-7), entityName]
      );
    }
    setLoadingEntity(true);
    try {
      const detail = await getDesktopClient().memoryEntity({ cwd, entity: entityName });
      if (entityReqSeqRef.current !== seq) return;
      setEntityDetail(detail);
    } catch {
      if (entityReqSeqRef.current !== seq) return;
      setEntityDetail(null);
    } finally {
      if (entityReqSeqRef.current === seq) {
        setLoadingEntity(false);
      }
    }
  };

  const activeFocalId = useMemo(() => {
    if (selectedEntity) return selectedEntity;
    return memoryGraph?.nodes?.[0]?.id ?? null;
  }, [selectedEntity, memoryGraph]);

  const graphLayout = useMemo(() => {
    const rawNodes = (memoryGraph?.nodes ?? []).slice(0, 26);
    const edges = memoryGraph?.edges ?? [];
    const width = 560;
    const height = 340;
    const cx = width / 2;
    const cy = height / 2;

    const focalIndex = activeFocalId ? rawNodes.findIndex((n) => n.id === activeFocalId) : 0;
    const orderedNodes = [...rawNodes];
    if (focalIndex > 0) {
      const [focal] = orderedNodes.splice(focalIndex, 1);
      orderedNodes.unshift(focal);
    }

    const coords = new Map<string, { x: number; y: number }>();
    orderedNodes.forEach((node, idx) => {
      if (idx === 0) {
        coords.set(node.id, { x: cx, y: cy });
        return;
      }
      const ring = idx <= 8 ? 1 : 2;
      const ringCount =
        ring === 1 ? Math.min(8, orderedNodes.length - 1) : Math.max(1, orderedNodes.length - 9);
      const indexInRing = ring === 1 ? idx - 1 : idx - 9;
      const angle = (indexInRing / ringCount) * Math.PI * 2 - Math.PI / 2;
      const rx = ring === 1 ? 124 : 226;
      const ry = ring === 1 ? 86 : 136;
      coords.set(node.id, {
        x: cx + Math.cos(angle) * rx,
        y: cy + Math.sin(angle) * ry
      });
    });

    return { width, height, nodes: orderedNodes, edges, coords };
  }, [memoryGraph, activeFocalId]);

  const handleSearchMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = memQuery.trim();
    if (!q || !cwd) return;
    const targetCwd = cwd;
    const wEpoch = storeEpochs.workspace;
    const seq = ++searchReqSeqRef.current;
    setSearchingMem(true);
    setMemError(null);
    try {
      const results = await getDesktopClient().memorySearch({ cwd: targetCwd, query: q, limit: 20 });
      if (
        searchReqSeqRef.current !== seq ||
        storeEpochs.workspace !== wEpoch ||
        activeCwdRef.current !== targetCwd
      ) {
        return;
      }
      setMemoryResults(Array.isArray(results) ? results : []);
    } catch (err) {
      if (
        searchReqSeqRef.current !== seq ||
        storeEpochs.workspace !== wEpoch ||
        activeCwdRef.current !== targetCwd
      ) {
        return;
      }
      setMemError(err instanceof Error ? err.message : String(err));
    } finally {
      if (
        searchReqSeqRef.current === seq &&
        storeEpochs.workspace === wEpoch &&
        activeCwdRef.current === targetCwd
      ) {
        setSearchingMem(false);
      }
    }
  };

  return (
    <div data-testid="obs-memory-panel" className="space-y-5">
      {/* 顶部记忆健康摘要与即时搜索 */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Database className="h-4.5 w-4.5 text-[var(--accent-primary)]" />
            <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
              {t("sx.customize.memorySearchTitle")}
            </h2>
          </div>

          {memoryStats && (
            <div className="tabular-nums flex flex-wrap items-center gap-2 font-mono text-[11.5px] text-[var(--text-secondary)]">
              <span className="rounded-md bg-[var(--bg-canvas)] px-2 py-0.5">{memoryStats.backend}</span>
              <span>{memoryStats.totalMemories} memories</span>
              <span>·</span>
              <span>{memoryStats.totalEntities} entities</span>
              <span>·</span>
              <span>{memoryStats.totalFacts} facts</span>
              <span>·</span>
              <span>{memoryStats.wings} wings</span>
              {typeof memoryStats.wikiCount === "number" && (
                <>
                  <span>·</span>
                  <span>{memoryStats.wikiCount} wiki</span>
                </>
              )}
              {typeof memoryStats.brokenLinks === "number" && memoryStats.brokenLinks > 0 && (
                <span className="rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10.5px] text-[var(--status-warn)]">
                  {ot("obs.memory.brokenLinks", { count: memoryStats.brokenLinks })}
                </span>
              )}
            </div>
          )}
        </div>

        {memoryStats &&
          (memoryStats.indexExists !== undefined ||
            memoryStats.newSessionsSinceDream !== undefined ||
            memoryStats.lastDreamAt) && (
            <div className="tabular-nums mb-3 flex flex-wrap items-center gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-3 py-2 font-mono text-[11px] text-[var(--text-muted)]">
              <span>
                MEMORY.md: {memoryStats.indexExists ? `${memoryStats.indexLines ?? 0} lines` : "—"}
              </span>
              {typeof memoryStats.newSessionsSinceDream === "number" && (
                <span>
                  {ot("obs.memory.dreamPending", { count: memoryStats.newSessionsSinceDream })}
                </span>
              )}
              {memoryStats.lastDreamAt && (
                <span>
                  {ot("obs.memory.lastDream", { time: memoryStats.lastDreamAt.slice(0, 16).replace("T", " ") })}
                </span>
              )}
            </div>
          )}

        <form onSubmit={(e) => void handleSearchMemory(e)} className="flex gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-[var(--text-muted)]" />
            <input
              value={memQuery}
              onChange={(e) => setMemQuery(e.target.value)}
              placeholder={t("sx.customize.memoryPlaceholder")}
              className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-9 text-[13px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
            />
          </div>
          <button
            type="submit"
            disabled={searchingMem || !memQuery.trim()}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--accent-primary)] px-4 text-[12.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-50"
          >
            <span>{searchingMem ? t("sx.customize.searching") : t("sx.customize.searchBtn")}</span>
          </button>
        </form>

        {memError && (
          <div className="mt-3 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3.5 py-2 text-[12px] text-[var(--status-danger)]">
            {memError}
          </div>
        )}

        {memoryResults.length > 0 && (
          <div className="mt-4 grid max-h-64 grid-cols-1 gap-2.5 overflow-y-auto md:grid-cols-2">
            {memoryResults.map((item) => (
              <div
                key={item.id}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3"
              >
                <div className="flex items-center justify-between gap-2 text-[10.5px]">
                  <span className="font-mono text-[var(--accent-primary)]">
                    {[item.wing, item.room, item.hall].filter(Boolean).join(" / ") || "drawer"}
                  </span>
                  {typeof item.score === "number" && (
                    <span className="tabular-nums font-mono text-[var(--text-muted)]">
                      score {item.score.toFixed(2)}
                    </span>
                  )}
                </div>
                <p className="mt-1.5 line-clamp-3 text-[12px] leading-relaxed text-[var(--text-primary)]">
                  {item.content}
                </p>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 交互式 SVG 知识图谱 + 实体三元组钻取 */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 lg:col-span-7">
          <div className="mb-3 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <BrainCircuit className="h-4.5 w-4.5 text-[var(--accent-primary)]" />
              <h3 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
                {t("sx.customize.knowledgeGraphTitle")}
              </h3>
            </div>
            <span className="tabular-nums font-mono text-[11px] text-[var(--text-muted)]">
              {graphLayout.nodes.length} nodes · {graphLayout.edges.length} edges
            </span>
          </div>

          {graphLayout.nodes.length === 0 ? (
            <div className="flex h-72 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-chrome)] text-center">
              <ShieldAlert className="mb-2 h-7 w-7 text-[var(--text-muted)]" />
              <p className="text-[12.5px] text-[var(--text-secondary)]">
                {t("sx.customize.noKnowledgeTriples")}
              </p>
            </div>
          ) : (
            <div className="overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-chrome)]">
              <svg viewBox={`0 0 ${graphLayout.width} ${graphLayout.height}`} className="h-[340px] w-full select-none">
                <defs>
                  <radialGradient id="equaxis-obs-node-glow" cx="50%" cy="50%" r="50%">
                    <stop offset="0%" stopColor="var(--accent-primary)" stopOpacity="0.42" />
                    <stop offset="100%" stopColor="var(--accent-primary)" stopOpacity="0" />
                  </radialGradient>
                </defs>

                {graphLayout.edges.map((edge, idx) => {
                  const p1 = graphLayout.coords.get(edge.source);
                  const p2 = graphLayout.coords.get(edge.target);
                  if (!p1 || !p2) return null;
                  const highlighted = activeFocalId === edge.source || activeFocalId === edge.target;
                  return (
                    <g key={`${edge.source}-${edge.target}-${idx}`}>
                      <line
                        x1={p1.x}
                        y1={p1.y}
                        x2={p2.x}
                        y2={p2.y}
                        stroke={highlighted ? "var(--accent-primary)" : "var(--border-strong)"}
                        strokeWidth={highlighted ? 1.75 : 1}
                        strokeOpacity={highlighted ? 0.92 : 0.72}
                      />
                      {highlighted && (
                        <text
                          x={(p1.x + p2.x) / 2}
                          y={(p1.y + p2.y) / 2 - 4}
                          textAnchor="middle"
                          fill="var(--accent-primary)"
                          fontSize="8.5"
                          fontFamily="var(--font-code)"
                        >
                          {edge.predicate}
                        </text>
                      )}
                    </g>
                  );
                })}

                {graphLayout.nodes.map((node, idx) => {
                  const pos = graphLayout.coords.get(node.id);
                  if (!pos) return null;
                  const isCenterOrSelected = node.id === activeFocalId || (!activeFocalId && idx === 0);
                  const r = isCenterOrSelected
                    ? 15
                    : Math.min(12, 6.5 + Math.sqrt(Math.max(1, node.degree)) * 1.8);
                  return (
                    <g key={node.id} onClick={() => void inspectEntity(node.id)} className="cursor-pointer">
                      {isCenterOrSelected && (
                        <circle cx={pos.x} cy={pos.y} r={r + 12} fill="url(#equaxis-obs-node-glow)" />
                      )}
                      <circle
                        cx={pos.x}
                        cy={pos.y}
                        r={r}
                        fill={isCenterOrSelected ? "var(--accent-primary)" : "var(--bg-elevated)"}
                        stroke={isCenterOrSelected ? "var(--text-primary)" : "var(--text-muted)"}
                        strokeWidth={isCenterOrSelected ? 2 : 1.1}
                      />
                      <text
                        x={pos.x}
                        y={pos.y + r + 12}
                        textAnchor="middle"
                        fill={isCenterOrSelected ? "var(--text-primary)" : "var(--text-secondary)"}
                        fontSize={isCenterOrSelected ? "10" : "9"}
                        fontWeight={isCenterOrSelected ? "600" : "400"}
                        fontFamily="var(--font-code)"
                      >
                        {node.label.slice(0, 18)}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          )}
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 lg:col-span-5">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
              {t("sx.customize.entityDetailsTitle")}
            </h3>
            {selectedEntity && (
              <span className="rounded-md bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--accent-primary)]">
                {selectedEntity}
              </span>
            )}
          </div>

          {entityTrail.length > 1 && (
            <div className="mb-3 flex flex-wrap items-center gap-1 text-[11px] text-[var(--text-muted)]">
              {entityTrail.map((item, i) => (
                <React.Fragment key={`${item}-${i}`}>
                  {i > 0 && <span>/</span>}
                  <button
                    type="button"
                    onClick={() => void inspectEntity(item, false)}
                    className={`font-mono hover:text-[var(--accent-primary)] ${
                      item === selectedEntity ? "font-semibold text-[var(--accent-primary)]" : ""
                    }`}
                  >
                    {item}
                  </button>
                </React.Fragment>
              ))}
            </div>
          )}

          {!selectedEntity ? (
            <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-12 text-center text-[12.5px] text-[var(--text-muted)]">
              {t("sx.customize.selectNodeHint")}
            </div>
          ) : loadingEntity ? (
            <div className="py-10 text-center text-[12.5px] text-[var(--text-muted)]">
              {t("sx.customize.loading")}
            </div>
          ) : entityDetail && entityDetail.ok ? (
            <div className="space-y-4">
              <div>
                <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  {t("sx.customize.outgoingCount", { count: entityDetail.outgoing.length })}
                </div>
                {entityDetail.outgoing.length === 0 ? (
                  <div className="text-[11.5px] text-[var(--text-muted)]">{t("sx.customize.none")}</div>
                ) : (
                  <div className="max-h-36 space-y-1 overflow-y-auto font-mono text-[11.5px]">
                    {entityDetail.outgoing.map((row, i) => (
                      <div
                        key={`${row.predicate}-${row.object}-${i}`}
                        className="flex items-center gap-1.5 rounded-lg bg-[var(--bg-canvas)]/70 px-2.5 py-1.5"
                      >
                        <span className="shrink-0 text-[var(--accent-primary)]">{row.predicate}</span>
                        <span className="text-[var(--text-muted)]">→</span>
                        <button
                          type="button"
                          onClick={() => void inspectEntity(row.object)}
                          className="truncate text-left text-[var(--text-primary)] underline decoration-dotted hover:text-[var(--accent-primary)]"
                        >
                          {row.object}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div>
                <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  {t("sx.customize.incomingCount", { count: entityDetail.incoming.length })}
                </div>
                {entityDetail.incoming.length === 0 ? (
                  <div className="text-[11.5px] text-[var(--text-muted)]">{t("sx.customize.none")}</div>
                ) : (
                  <div className="max-h-36 space-y-1 overflow-y-auto font-mono text-[11.5px]">
                    {entityDetail.incoming.map((row, i) => (
                      <div
                        key={`${row.subject}-${row.predicate}-${i}`}
                        className="flex items-center gap-1.5 rounded-lg bg-[var(--bg-canvas)]/70 px-2.5 py-1.5"
                      >
                        <button
                          type="button"
                          onClick={() => void inspectEntity(row.subject)}
                          className="truncate text-left text-[var(--text-primary)] underline decoration-dotted hover:text-[var(--accent-primary)]"
                        >
                          {row.subject}
                        </button>
                        <span className="text-[var(--text-muted)]">→</span>
                        <span className="shrink-0 text-[var(--accent-primary)]">{row.predicate}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {entityDetail.neighbors.length > 0 && (
                <div>
                  <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    {t("sx.customize.neighborsTitle")}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {entityDetail.neighbors.map((nb) => (
                      <button
                        key={nb.name}
                        type="button"
                        onClick={() => void inspectEntity(nb.name)}
                        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]"
                      >
                        {nb.name} ({nb.degree})
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-4 text-[12px] text-[var(--text-muted)]">
              {entityDetail?.error || t("sx.customize.noTriplesFound")}
            </div>
          )}
        </div>
      </div>

      {/* Dream 记忆巩固回滚与漂移治理 */}
      <section data-testid="obs-memory-dream-section" className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <History className="h-4.5 w-4.5 text-[var(--accent-primary)]" />
            <h3 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
              {ot("obs.memory.dreamTitle")}
            </h3>
          </div>
          <button
            type="button"
            disabled={!cwd || dreamLoading}
            onClick={() => void loadDreamStatus(cwd)}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${dreamLoading ? "animate-spin" : ""}`} />
            <span>{ot("obs.memory.dreamRefresh")}</span>
          </button>
        </div>

        {dreamNotice && (
          <div className="mb-3 rounded-lg border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)]/50 px-3 py-1.5 text-[11.5px] text-[var(--text-primary)]">
            {dreamNotice}
          </div>
        )}

        {dreamStatus && (
          <div className="mb-3">
            {dreamStatus.drifted.length > 0 ? (
              <div className="space-y-1.5 rounded-xl border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)]/40 p-3">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--status-warn)]">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>{ot("obs.memory.dreamDriftTitle", { count: dreamStatus.drifted.length })}</span>
                </div>
                <div className="max-h-36 space-y-1 overflow-y-auto">
                  {dreamStatus.drifted.map((item) => (
                    <div key={item.relPath} className="rounded-lg bg-[var(--bg-canvas)]/80 px-2.5 py-1.5 text-[11.5px]">
                      <span className="font-mono font-medium text-[var(--text-primary)]">{item.relPath}</span>
                      <span className="ml-2 text-[var(--text-secondary)]">{item.warning}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-1.5 rounded-lg border border-[var(--status-ok)]/30 bg-[var(--status-ok-soft)]/35 px-3 py-2 text-[11.5px] text-[var(--status-ok)]">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                <span>{ot("obs.memory.dreamDriftNone", { count: dreamStatus.totalNotes })}</span>
              </div>
            )}
          </div>
        )}

        {!dreamStatus?.history?.length ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-3 py-4 text-center text-[12px] text-[var(--text-muted)]">
            {ot("obs.memory.dreamEmpty")}
          </div>
        ) : (
          <div className="max-h-52 space-y-1.5 overflow-y-auto">
            {dreamStatus.history.slice(0, 8).map((cycle) => {
              const canRollback = Boolean(cycle.snapshotId) && !cycle.rolledBack;
              return (
                <div
                  key={cycle.cycleId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-3 py-2 text-[11.5px]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 font-mono">
                      <span className="font-medium text-[var(--text-primary)]">{cycle.cycleId}</span>
                      <span className="text-[10.5px] text-[var(--text-muted)]">
                        {cycle.startedAt ? cycle.startedAt.slice(0, 16).replace("T", " ") : ""}
                      </span>
                      <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                        {cycle.rolledBack ? ot("obs.memory.dreamRolledBack") : cycle.status}
                      </span>
                    </div>
                  </div>
                  {canRollback && (
                    <button
                      type="button"
                      disabled={Boolean(dreamRollingId)}
                      onClick={() => void handleRollbackDream(cycle.cycleId)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>
                        {dreamRollingId === cycle.cycleId
                          ? ot("obs.memory.dreamRollingBack")
                          : ot("obs.memory.dreamRollback")}
                      </span>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 跨项目共享记忆摘要与快捷治理（自包含渲染，不拆出跨入口微 chunk） */}
      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
                {ot("obs.memory.crossTitle")}
              </h3>
              <span
                className={`rounded-full px-2 py-0.5 font-mono text-[10.5px] font-medium ${
                  crossData?.enabled
                    ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                    : "bg-[var(--bg-elevated)] text-[var(--text-muted)]"
                }`}
              >
                {crossData?.enabled ? ot("obs.memory.crossEnabled") : ot("obs.memory.crossDisabled")}
              </span>
            </div>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
              {ot("obs.memory.crossSummary", {
                projects: crossData?.authorizedProjects.length ?? 0,
                entries: crossData?.entries.length ?? 0
              })}
            </p>
          </div>

          <div className="flex items-center gap-2">
            {crossData && (
              <button
                type="button"
                role="switch"
                aria-checked={crossData.enabled}
                aria-label={ot("obs.memory.crossTitle")}
                disabled={crossBusy}
                onClick={() => void handleToggleCross()}
                className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                  crossData.enabled
                    ? "bg-[var(--accent-primary)]"
                    : "border border-[var(--border-strong)] bg-[var(--bg-elevated)]"
                }`}
              >
                <span
                  className={`absolute top-0.5 left-0.5 h-3.5 w-3.5 rounded-full transition-transform ${
                    crossData.enabled
                      ? "translate-x-4 bg-[var(--accent-ink)]"
                      : "translate-x-0 bg-[var(--bg-surface)]"
                  }`}
                />
              </button>
            )}
            <button
              type="button"
              onClick={() => openSettingsAt("privacy")}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <span>{ot("obs.memory.crossManage")}</span>
              <ExternalLink className="h-3 w-3" />
            </button>
          </div>
        </div>

        {crossData?.enabled && crossData.entries.length > 0 && (
          <div className="mt-3.5 grid max-h-60 grid-cols-1 gap-2.5 overflow-y-auto md:grid-cols-2">
            {crossData.entries.map((entry) => (
              <div
                key={entry.id}
                className="flex items-start justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                    {entry.title}
                  </div>
                  <p className="mt-1 line-clamp-2 text-[11.5px] text-[var(--text-secondary)]">
                    {entry.content}
                  </p>
                  <div className="tabular-nums mt-1.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                    {entry.category} · {Math.round(entry.decayedConfidence * 100)}% · #{entry.evidenceCount}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={crossBusy}
                  aria-label={t("sx.cross.forget")}
                  onClick={() => void handleForgetCross(entry.id)}
                  className="shrink-0 rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
