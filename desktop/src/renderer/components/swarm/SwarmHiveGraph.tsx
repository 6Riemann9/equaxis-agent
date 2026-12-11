import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Pause, Play, SkipBack } from "lucide-react";
import type { SwarmBoardMessage, SwarmOverviewSnapshot, SwarmWorkerCard } from "@shared/protocol";
import { useT, type Locale, type TranslatorFn } from "../../lib/i18n";
import { PixelBeeAvatar } from "./PixelBeeAvatar";

export interface SwarmHiveGraphProps {
  overview: SwarmOverviewSnapshot;
  locale: Locale;
  onMentionWorker?: (workerName: string) => void;
  onInspectWorkerSession?: (worker: SwarmWorkerCard) => void;
}

type GraphMode = "hive" | "mentions";

interface HiveCluster {
  id: string;
  title: string;
  workers: SwarmWorkerCard[];
  doneCount: number;
  x: number;
  y: number;
  r: number;
  strokeTone: "done" | "active" | "waiting";
}

function buildHexPolygonPoints(cx: number, cy: number, r: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const angle = (Math.PI / 3) * i - Math.PI / 2;
    pts.push(`${(cx + r * Math.cos(angle)).toFixed(1)},${(cy + r * Math.sin(angle)).toFixed(1)}`);
  }
  return pts.join(" ");
}

function deriveClusterKey(
  worker: SwarmWorkerCard,
  overview: SwarmOverviewSnapshot,
  visibleWorkerCount: number,
  t: TranslatorFn
): string {
  const planThread = overview.plan?.threads?.find(
    (th) => th.owner && th.owner.toLowerCase() === worker.name.toLowerCase()
  );
  if (planThread?.title) return planThread.title;

  const stripped = worker.name.replace(/-\d+$/, "");
  if (stripped && stripped !== worker.name) return stripped;
  return visibleWorkerCount <= 3 ? worker.name : t("ccs.swarm.otherCluster");
}

function formatDurationLabel(board: readonly SwarmBoardMessage[], createdAt?: string): string {
  if (board.length === 0) return "0m";
  const firstRaw = createdAt || board[0]?.createdAt || board[0]?.time;
  const lastRaw = board[board.length - 1]?.createdAt || board[board.length - 1]?.time;
  const start = firstRaw ? Date.parse(firstRaw) : NaN;
  const end = lastRaw ? Date.parse(lastRaw) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return "<1m";
  const mins = Math.max(1, Math.round((end - start) / 60_000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

/**
 * Antigravity 风格 Equaxis Swarm 蜂巢关系图：
 * - 支持「蜂巢」六边形集群图与「提及图」环形拓扑双模式切换；
 * - 支持消息板时间线逐步回放，突出展示正在通讯的 `@mention` 链路与完成态灰化小蜜蜂。
 */
export const SwarmHiveGraph: React.FC<SwarmHiveGraphProps> = ({
  overview,
  locale,
  onMentionWorker,
  onInspectWorkerSession
}) => {
  const t = useT(locale);
  const [mode, setMode] = useState<GraphMode>("hive");
  const visibleWorkers = useMemo(
    () => overview.workers.filter((w) => w.state !== "killed"),
    [overview.workers]
  );
  const sortedMessages = useMemo(
    () => [...(overview.board ?? [])].sort((a, b) => a.seq - b.seq),
    [overview.board]
  );

  const maxIdx = Math.max(0, sortedMessages.length - 1);
  const [cursorIdx, setCursorIdx] = useState<number>(maxIdx);
  const [playing, setPlaying] = useState(false);
  const graphScopeKey = `${overview.cwd ?? ""}:${overview.swarmId}`;
  const prevGraphScopeRef = useRef(graphScopeKey);

  useEffect(() => {
    if (prevGraphScopeRef.current !== graphScopeKey) {
      prevGraphScopeRef.current = graphScopeKey;
      setPlaying(false);
      setCursorIdx(maxIdx);
      return;
    }
    setCursorIdx((prev) => (prev >= maxIdx - 1 ? maxIdx : Math.min(prev, maxIdx)));
  }, [graphScopeKey, maxIdx]);

  useEffect(() => {
    if (!playing || sortedMessages.length <= 1) {
      setPlaying(false);
      return;
    }
    const timer = window.setInterval(() => {
      setCursorIdx((prev) => {
        if (prev >= maxIdx) {
          setPlaying(false);
          return maxIdx;
        }
        return prev + 1;
      });
    }, 1100);
    return () => window.clearInterval(timer);
  }, [playing, maxIdx, sortedMessages.length]);

  const activeMsg = sortedMessages[cursorIdx] ?? null;
  const isLiveTail = sortedMessages.length === 0 || cursorIdx >= maxIdx;

  // 构建蜂巢分组
  const { clusters, coordPos, overflowClusters } = useMemo(() => {
    const grouped = new Map<string, SwarmWorkerCard[]>();
    for (const w of visibleWorkers) {
      const key = deriveClusterKey(w, overview, visibleWorkers.length, t);
      const bucket = grouped.get(key) ?? [];
      bucket.push(w);
      grouped.set(key, bucket);
    }

    // 把孤立单成员归并到 Other 组（除非本身共组 <= 2）
    if (grouped.size > 3) {
      const otherTitle = t("ccs.swarm.otherCluster");
      const mergedOther = grouped.get(otherTitle) ?? [];
      for (const [k, list] of [...grouped.entries()]) {
        if (k !== otherTitle && list.length === 1 && visibleWorkers.length >= 4) {
          mergedOther.push(list[0]);
          grouped.delete(k);
        }
      }
      if (mergedOther.length > 0) grouped.set(otherTitle, mergedOther);
    }

    const allEntries = [...grouped.entries()];
    const entries = allEntries.slice(0, 6);
    const overflowCount = Math.max(0, allEntries.length - entries.length);
    const count = entries.length;
    const coord =
      count <= 1
        ? { x: 320, y: 292, r: 74 }
        : count === 2
          ? { x: 320, y: 288, r: 76 }
          : { x: 320, y: 204, r: 70 };

    const built: HiveCluster[] = entries.map(([title, list], idx) => {
      let x = 320;
      let y = 98;
      let r = 74;
      if (count === 2) {
        x = idx === 0 ? 170 : 470;
        y = 112;
        r = 78;
      } else if (count >= 3) {
        const angle = ((Math.PI * 2) / count) * idx - Math.PI / 2;
        x = 320 + Math.cos(angle) * 195;
        y = 204 + Math.sin(angle) * 116;
        r = count <= 4 ? 70 : 62;
      }
      const doneCount = list.filter((w) => w.state === "killed" || w.state === "stopped").length;
      const hasWorking = list.some((w) => w.state === "working");
      const hasWaiting = list.some((w) => w.state === "waiting");
      const strokeTone: HiveCluster["strokeTone"] = hasWorking
        ? "active"
        : doneCount === list.length && list.length > 0
          ? "done"
          : hasWaiting
            ? "waiting"
            : "done";
      return { id: title, title, workers: list, doneCount, x, y, r, strokeTone };
    });

    return { clusters: built, coordPos: coord, overflowClusters: overflowCount };
  }, [overview, t, visibleWorkers]);

  // 提及图节点坐标映射
  const mentionNodes = useMemo(() => {
    const workers = visibleWorkers;
    const nodePos = new Map<string, { x: number; y: number }>();
    nodePos.set("coordinator", { x: 320, y: 200 });
    workers.forEach((w, idx) => {
      const angle = ((Math.PI * 2) / Math.max(workers.length, 1)) * idx - Math.PI / 2;
      nodePos.set(w.name.toLowerCase(), {
        x: 320 + Math.cos(angle) * 196,
        y: 200 + Math.sin(angle) * 124
      });
    });
    return nodePos;
  }, [visibleWorkers]);

  // 当前活跃消息通讯边
  const activeEdges = useMemo(() => {
    if (!activeMsg) return [];
    const sender = activeMsg.agent.toLowerCase();
    const targets = activeMsg.mentions && activeMsg.mentions.length > 0 ? activeMsg.mentions : [];
    const resolvedTargets = targets.includes("all")
      ? visibleWorkers.map((w) => w.name.toLowerCase())
      : targets.map((tgt) => tgt.toLowerCase());

    const resolveCoordInHive = (agentName: string): { x: number; y: number } | null => {
      if (agentName === "coordinator" || agentName === "human") {
        return { x: coordPos.x, y: coordPos.y };
      }
      const cl = clusters.find((c) => c.workers.some((w) => w.name.toLowerCase() === agentName));
      return cl ? { x: cl.x, y: cl.y } : null;
    };

    const fromPt =
      mode === "hive" ? resolveCoordInHive(sender) : mentionNodes.get(sender) ?? mentionNodes.get("coordinator") ?? null;
    if (!fromPt) return [];

    const lines: Array<{ from: { x: number; y: number }; to: { x: number; y: number }; key: string }> = [];
    for (const target of resolvedTargets) {
      const toPt =
        mode === "hive" ? resolveCoordInHive(target) : mentionNodes.get(target) ?? null;
      if (toPt && (Math.abs(fromPt.x - toPt.x) > 4 || Math.abs(fromPt.y - toPt.y) > 4)) {
        lines.push({ from: fromPt, to: toPt, key: `${sender}->${target}` });
      }
    }
    return lines;
  }, [activeMsg, clusters, coordPos, mentionNodes, mode, visibleWorkers]);

  const totalDoneWorkers = visibleWorkers.filter(
    (w) => w.state === "stopped"
  ).length;
  const durationLabel = formatDurationLabel(sortedMessages, overview.createdAt);

  return (
    <section
      data-testid="swarm-hive-graph"
      className="flex flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80"
    >
      {/* 1. 回放时间线与视图切换 */}
      <div className="space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/55 px-3 py-2.5">
        <div className="flex items-center gap-2">
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              disabled={sortedMessages.length === 0 || cursorIdx === 0}
              onClick={() => {
                setPlaying(false);
                setCursorIdx(0);
              }}
              aria-label={t("a11y.firstMessage")}
              title={t("a11y.firstMessage")}
              className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-35"
            >
              <SkipBack className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={sortedMessages.length === 0 || cursorIdx === 0}
              onClick={() => {
                setPlaying(false);
                setCursorIdx((v) => Math.max(0, v - 1));
              }}
              aria-label={t("a11y.previous")}
              title={t("a11y.previous")}
              className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-35"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={sortedMessages.length <= 1}
              onClick={() => {
                if (!playing && cursorIdx >= maxIdx) setCursorIdx(0);
                setPlaying((v) => !v);
              }}
              aria-label={playing ? t("a11y.pauseTimeline") : t("a11y.playTimeline")}
              title={playing ? t("a11y.pauseTimeline") : t("a11y.playTimeline")}
              className="flex h-6 w-6 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-35"
            >
              {playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
            </button>
            <button
              type="button"
              disabled={sortedMessages.length === 0 || cursorIdx >= maxIdx}
              onClick={() => {
                setPlaying(false);
                setCursorIdx((v) => Math.min(maxIdx, v + 1));
              }}
              aria-label={t("a11y.next")}
              title={t("a11y.next")}
              className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-35"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <input
            type="range"
            min={0}
            max={maxIdx}
            value={Math.min(cursorIdx, maxIdx)}
            disabled={sortedMessages.length <= 1}
            onChange={(e) => {
              setPlaying(false);
              setCursorIdx(Number(e.target.value));
            }}
            aria-label={t("ccs.swarm.timelineAria")}
            className="h-1.5 flex-1 cursor-pointer accent-[var(--accent-primary)]"
          />

          <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                isLiveTail ? "animate-equaxis-pulse bg-[var(--status-ok)]" : "bg-[var(--status-warn)]"
              }`}
            />
            <span>{isLiveTail ? t("ccs.swarm.live") : `#${activeMsg?.seq ?? 0}`}</span>
          </span>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className="font-mono text-[var(--text-muted)]">
            {t("ccs.swarm.messagesCount", { count: sortedMessages.length })} ·{" "}
            {t("ccs.swarm.elapsedDuration", { duration: durationLabel })}
          </span>

          <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
            <button
              type="button"
              data-testid="swarm-graph-mode-hive"
              onClick={() => setMode("hive")}
              className={`rounded-md px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                mode === "hive"
                  ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {t("ccs.swarm.modeHive")}
            </button>
            <button
              type="button"
              data-testid="swarm-graph-mode-mentions"
              onClick={() => setMode("mentions")}
              className={`rounded-md px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                mode === "mentions"
                  ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {t("ccs.swarm.modeMentions")}
            </button>
          </div>
        </div>
      </div>

      {/* 2. SVG 六边形蜂巢 / 提及图画布（严格锁定 16:10，确保 SVG 与绝对定位前景零偏移对齐） */}
      <div className="relative mx-auto w-full max-w-[700px] aspect-[16/10] select-none overflow-hidden">
        <svg viewBox="0 0 640 400" className="h-full w-full">
          <defs>
            <marker
              id="eq-swarm-msg-arrow"
              markerWidth="7"
              markerHeight="7"
              refX="6"
              refY="3.5"
              orient="auto"
            >
              <polygon points="0 0, 7 3.5, 0 7" fill="#8B5CF6" />
            </marker>
          </defs>

          {mode === "hive" ? (
            <>
              {/* 各分组连接线到协调者 */}
              {clusters.map((cl) => (
                <line
                  key={`link-${cl.id}`}
                  x1={coordPos.x}
                  y1={coordPos.y}
                  x2={cl.x}
                  y2={cl.y}
                  stroke="var(--border-subtle)"
                  strokeWidth="1.2"
                  strokeDasharray={cl.strokeTone === "waiting" ? "4 4" : undefined}
                />
              ))}

              {/* 分组六边形 */}
              {clusters.map((cl) => {
                const strokeColor =
                  cl.strokeTone === "done"
                    ? "var(--status-ok)"
                    : cl.strokeTone === "active"
                      ? "var(--accent-primary)"
                      : "var(--status-warn)";
                return (
                  <polygon
                    key={`hex-${cl.id}`}
                    points={buildHexPolygonPoints(cl.x, cl.y, cl.r)}
                    fill="var(--bg-canvas)"
                    fillOpacity="0.86"
                    stroke={strokeColor}
                    strokeWidth="2"
                  />
                );
              })}

              {/* 中心 Coordinator 六边形 */}
              <polygon
                points={buildHexPolygonPoints(coordPos.x, coordPos.y, coordPos.r)}
                fill="var(--bg-canvas)"
                fillOpacity="0.94"
                stroke="var(--status-ok)"
                strokeWidth="2.4"
              />
            </>
          ) : (
            <>
              {visibleWorkers.map((w) => {
                const pt = mentionNodes.get(w.name.toLowerCase());
                if (!pt) return null;
                return (
                  <line
                    key={`base-edge-${w.name}`}
                    x1={320}
                    y1={200}
                    x2={pt.x}
                    y2={pt.y}
                    stroke="var(--border-subtle)"
                    strokeWidth="1.2"
                    strokeDasharray={w.state === "waiting" ? "4 3" : undefined}
                  />
                );
              })}
            </>
          )}

          {/* 当前回放消息高亮弧线 */}
          {activeEdges.map((edge) => (
            <line
              key={edge.key}
              x1={edge.from.x}
              y1={edge.from.y}
              x2={edge.to.x}
              y2={edge.to.y}
              stroke="#8B5CF6"
              strokeWidth="2.2"
              markerEnd="url(#eq-swarm-msg-arrow)"
            />
          ))}
        </svg>

        {/* 前景交互层：PixelBeeAvatar 与文字标识 */}
        <div className="pointer-events-none absolute inset-0">
          {mode === "hive" ? (
            <>
              {/* 中心 Coordinator 节点 */}
              <div
                style={{
                  left: `${(coordPos.x / 640) * 100}%`,
                  top: `${(coordPos.y / 400) * 100}%`,
                  width: `${((coordPos.r * 1.55) / 640) * 100}%`
                }}
                className="pointer-events-auto absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center text-center leading-tight"
              >
                <PixelBeeAvatar name="coordinator" state="active" size={30} />
                <span className="mt-0.5 text-[11px] font-semibold leading-tight text-[var(--text-primary)]">
                  Coordinator
                </span>
                <span className="font-mono text-[9.5px] leading-tight text-[var(--text-muted)]">
                  {t("ccs.swarm.workersDone", { done: totalDoneWorkers, total: visibleWorkers.length })}
                </span>
              </div>

              {/* 各组内像素小蜜蜂 */}
              {clusters.map((cl) => (
                <div
                  key={`cluster-body-${cl.id}`}
                  style={{
                    left: `${(cl.x / 640) * 100}%`,
                    top: `${(cl.y / 400) * 100}%`,
                    width: `${((cl.r * 1.62) / 640) * 100}%`
                  }}
                  className="pointer-events-auto absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center text-center leading-tight"
                >
                  <div className="max-w-full truncate text-[10px] font-semibold leading-tight text-[var(--text-primary)]">
                    {cl.title}
                  </div>
                  <div className="mb-0.5 font-mono text-[9px] leading-tight text-[var(--text-muted)]">
                    {cl.doneCount}/{cl.workers.length}
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-1">
                    {cl.workers.slice(0, 5).map((w) => (
                      <button
                        key={w.name}
                        type="button"
                        onClick={() =>
                          onInspectWorkerSession ? onInspectWorkerSession(w) : onMentionWorker?.(w.name)
                        }
                        title={
                          onInspectWorkerSession
                            ? t("ccs.swarm.beeOpenSession", { name: w.name, state: w.state })
                            : `@${w.name} (${w.state})`
                        }
                        className="group flex max-w-[48px] flex-col items-center rounded p-0.5 leading-tight transition-transform hover:scale-110"
                      >
                        <PixelBeeAvatar
                          name={w.name}
                          state={w.state === "killed" || w.state === "stopped" ? "done" : w.state}
                          size={20}
                        />
                        <span className="mt-0.5 w-full truncate font-mono text-[8.5px] leading-tight text-[var(--text-muted)] group-hover:text-[var(--text-primary)]">
                          {w.name}
                        </span>
                      </button>
                    ))}
                    {cl.workers.length > 5 && (
                      <span className="font-mono text-[10px] font-semibold text-[var(--text-muted)]">
                        +{cl.workers.length - 5}
                      </span>
                    )}
                  </div>
                </div>
              ))}
              {overflowClusters > 0 && (
                <span
                  data-testid="swarm-hive-overflow-badge"
                  title={t("ccs.swarm.moreClusters", { count: overflowClusters })}
                  className="pointer-events-auto absolute bottom-2 right-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/90 px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)]"
                >
                  +{overflowClusters}
                </span>
              )}
            </>
          ) : (
            <>
              <div
                style={{ left: "50%", top: "50%" }}
                className="pointer-events-auto absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center rounded-2xl border border-[var(--status-ok)]/50 bg-[var(--bg-canvas)]/95 px-3 py-2"
              >
                <PixelBeeAvatar name="coordinator" state="active" size={32} />
                <span className="mt-1 font-mono text-[10.5px] font-semibold text-[var(--text-primary)]">
                  @coordinator
                </span>
              </div>

              {visibleWorkers.map((w) => {
                const pt = mentionNodes.get(w.name.toLowerCase());
                if (!pt) return null;
                return (
                  <button
                    key={`mention-node-${w.name}`}
                    type="button"
                    onClick={() =>
                      onInspectWorkerSession ? onInspectWorkerSession(w) : onMentionWorker?.(w.name)
                    }
                    style={{ left: `${(pt.x / 640) * 100}%`, top: `${(pt.y / 400) * 100}%` }}
                    className="pointer-events-auto absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/95 px-2 py-1 hover:border-[var(--accent-primary)]"
                  >
                    <PixelBeeAvatar
                      name={w.name}
                      state={w.state === "killed" || w.state === "stopped" ? "done" : w.state}
                      size={22}
                    />
                    <span className="mt-0.5 max-w-[74px] truncate font-mono text-[9.5px] text-[var(--text-secondary)]">
                      @{w.name}
                    </span>
                  </button>
                );
              })}
            </>
          )}
        </div>
      </div>

      {/* 3. 底部活跃回放消息预览 + 状态图例 */}
      <div className="space-y-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-chrome)]/40 px-3 py-2 text-[11px]">
        {activeMsg && (
          <div className="flex items-center gap-2 truncate rounded-md border border-[var(--border-subtle)]/70 bg-[var(--bg-canvas)]/70 px-2 py-1">
            <PixelBeeAvatar name={activeMsg.agent} size={15} />
            <span className="font-mono text-[10px] font-semibold text-[var(--accent-primary)]">
              #{activeMsg.seq} @{activeMsg.agent}
            </span>
            <span className="truncate text-[var(--text-secondary)]">{activeMsg.text}</span>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-4 text-[10.5px] text-[var(--text-muted)]">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-3.5 bg-[var(--status-ok)]" />
            <span>{t("ccs.swarm.legendCompleted")}</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-3.5 bg-[#8B5CF6]" />
            <span>{t("ccs.swarm.legendRecent")}</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3.5 border-t-2 border-dashed border-[var(--status-warn)]" />
            <span>{t("ccs.swarm.legendWaiting")}</span>
          </span>
        </div>
      </div>
    </section>
  );
};
