import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Circle,
  Clock,
  ExternalLink,
  GitBranch,
  Layers,
  Loader2,
  Network
} from "lucide-react";
import type { SwarmOverviewSnapshot, SwarmWorkerCard } from "@shared/protocol";
import { useT, type Locale } from "../../lib/i18n";
import {
  buildUnifiedTaskTree,
  formatDurationMs,
  resolveWorkerForTreeNode,
  type TaskGraphInput,
  type TaskTreeNode,
  type TaskTreeNodeKind
} from "../../lib/task-tree-model";

export interface SwarmTaskTreeViewProps {
  overview: SwarmOverviewSnapshot | null | undefined;
  taskGraph?: TaskGraphInput | null;
  locale: Locale;
  defaultMode?: "tree" | "timeline";
  onJumpToWorker?: (worker: SwarmWorkerCard) => void;
}

function getStatusBadge(
  status: string,
  t: ReturnType<typeof useT>
): { label: string; badgeCls: string; barCls: string } {
  switch (status) {
    case "completed":
      return {
        label: t("evalBench.statusCompleted"),
        badgeCls: "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]",
        barCls: "bg-[var(--status-ok)]"
      };
    case "in_progress":
    case "working":
    case "active":
      return {
        label: status === "working" ? t("evalBench.statusWorking") : t("evalBench.statusInProgress"),
        badgeCls: "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)]",
        barCls: "bg-[var(--accent-primary)]"
      };
    case "waiting":
      return {
        label: t("evalBench.statusWaiting"),
        badgeCls: "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-[var(--status-ok)]",
        barCls: "bg-[var(--status-ok)]/75"
      };
    case "blocked":
    case "stopped":
      return {
        label: status === "stopped" ? t("evalBench.statusStopped") : t("evalBench.statusBlocked"),
        badgeCls: "border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] text-[var(--status-warn)]",
        barCls: "bg-[var(--status-warn)]"
      };
    case "cancelled":
    case "killed":
      return {
        label: status === "killed" ? t("evalBench.statusKilled") : t("evalBench.statusCancelled"),
        badgeCls: "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)]",
        barCls: "bg-[var(--text-muted)]/60"
      };
    default:
      return {
        label: t("evalBench.statusPending"),
        badgeCls: "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]",
        barCls: "bg-[var(--text-secondary)]/55"
      };
  }
}

function getKindLabel(kind: TaskTreeNodeKind, t: ReturnType<typeof useT>): string {
  switch (kind) {
    case "coordinator":
      return t("evalBench.coordinatorNode");
    case "thread":
      return t("evalBench.threadGroup");
    case "worker":
      return t("evalBench.workerNode");
    default:
      return t("evalBench.todoNode");
  }
}

function StatusIcon({ status }: { status: string }) {
  if (status === "completed") return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]" />;
  if (status === "in_progress" || status === "working" || status === "active") {
    return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent-primary)]" />;
  }
  if (status === "blocked" || status === "stopped") {
    return <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--status-warn)]" />;
  }
  return <Circle className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />;
}

/** Swarm + Task Todos 统一任务树与执行时间线视图 */
export const SwarmTaskTreeView: React.FC<SwarmTaskTreeViewProps> = ({
  overview,
  taskGraph,
  locale,
  defaultMode = "tree",
  onJumpToWorker
}) => {
  const t = useT(locale);
  const [mode, setMode] = useState<"tree" | "timeline">(defaultMode);

  const tree = useMemo(() => buildUnifiedTaskTree(overview, taskGraph), [overview, taskGraph]);
  const resolveWorker = (node: TaskTreeNode): SwarmWorkerCard | null => resolveWorkerForTreeNode(overview, node);

  if (!tree.root) {
    return (
      <div
        data-testid="swarm-task-tree-view"
        className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 p-6 text-center text-[12px] text-[var(--text-muted)]"
      >
        {t("evalBench.emptyTree")}
      </div>
    );
  }

  const totalNodes = Object.keys(tree.nodesById).length;

  const renderJumpButton = (node: TaskTreeNode, worker: SwarmWorkerCard) => (
    <button
      type="button"
      data-testid={`swarm-jump-worker-${node.id}`}
      aria-label={t("evalBench.jumpWorkerAria", { name: worker.name })}
      onClick={() => onJumpToWorker?.(worker)}
      className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--accent-primary)] hover:border-[var(--accent-primary)] hover:bg-[var(--accent-soft)]"
    >
      <ExternalLink className="h-2.5 w-2.5 shrink-0" />
      <span className="truncate">@{worker.name}</span>
      <span className="hidden shrink-0 sm:inline">· {t("evalBench.jumpToWorker")}</span>
    </button>
  );

  const renderTreeBranch = (node: TaskTreeNode): React.ReactNode => {
    const meta = getStatusBadge(node.status, t);
    const boundWorker = resolveWorker(node);
    return (
      <div key={node.id} className="space-y-1.5">
        <div
          data-testid={`swarm-tree-node-${node.id}`}
          style={{ marginLeft: `${Math.min(node.depth, 4) * 14}px` }}
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 px-3 py-2 transition-colors hover:border-[var(--border-strong)]"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <StatusIcon status={node.status} />
              <span className="shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
                {getKindLabel(node.kind, t)}
              </span>
              {boundWorker && onJumpToWorker ? (
                <button
                  type="button"
                  onClick={() => onJumpToWorker(boundWorker)}
                  className="truncate text-left text-[12px] font-medium text-[var(--text-primary)] hover:text-[var(--accent-primary)]"
                >
                  {node.title}
                </button>
              ) : (
                <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">{node.title}</span>
              )}
            </div>
            <div className="flex max-w-full flex-wrap items-center gap-1.5">
              <span className="font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                {formatDurationMs(node.durationMs)} ({node.durationSharePct}%)
              </span>
              {boundWorker && onJumpToWorker && renderJumpButton(node, boundWorker)}
              <span className={`shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-medium ${meta.badgeCls}`}>
                {meta.label}
              </span>
            </div>
          </div>

          {(node.summary || node.evidence || node.blockedBy.length > 0 || node.blocks.length > 0) && (
            <div className="mt-1.5 space-y-1 pl-5 text-[10.5px]">
              {(node.summary || node.evidence) && (
                <p className="line-clamp-2 text-[var(--text-secondary)]">{node.evidence || node.summary}</p>
              )}
              {(node.blockedBy.length > 0 || node.blocks.length > 0) && (
                <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                  {node.blockedBy.length > 0 && (
                    <span className="rounded border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[var(--status-warn)]">
                      {t("evalBench.blockedByPrefix")}
                      {node.blockedBy.join(", ")}
                    </span>
                  )}
                  {node.blocks.length > 0 && (
                    <span className="rounded border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-1.5 py-0.5 text-[var(--accent-primary)]">
                      {t("evalBench.blocksPrefix")}
                      {node.blocks.join(", ")}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
        {node.children.map((child) => renderTreeBranch(child))}
      </div>
    );
  };

  return (
    <section
      data-testid="swarm-task-tree-view"
      className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/55 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
            <Network className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>{t("evalBench.treeTitle")}</span>
          </div>
          <p className="mt-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
            {t("evalBench.summaryStats", {
              nodes: totalNodes,
              todos: tree.todoCount,
              deps: tree.edges.length,
              duration: formatDurationMs(tree.totalDurationMs)
            })}
          </p>
        </div>

        <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11px]">
          <button
            type="button"
            data-testid="swarm-tree-mode-tree"
            onClick={() => setMode("tree")}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors ${
              mode === "tree"
                ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Layers className="h-3 w-3" />
            <span>{t("evalBench.modeTree")}</span>
          </button>
          <button
            type="button"
            data-testid="swarm-tree-mode-timeline"
            onClick={() => setMode("timeline")}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors ${
              mode === "timeline"
                ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Clock className="h-3 w-3" />
            <span>{t("evalBench.modeTimeline")}</span>
          </button>
        </div>
      </div>

      {mode === "tree" ? (
        <div className="space-y-1.5">{renderTreeBranch(tree.root)}</div>
      ) : (
        <div className="overflow-x-auto pb-1">
          <div className="min-w-[440px] space-y-2">
            <div className="grid grid-cols-[minmax(120px,1.2fr)_minmax(100px,1.6fr)_auto] items-center gap-2 border-b border-[var(--border-subtle)] pb-1 text-[10px] font-medium text-[var(--text-muted)]">
            <span>{t("evalBench.modeTree")}</span>
            <span>
              {t("evalBench.timelineStart")} → {t("evalBench.timelineDuration")}
            </span>
            <span className="text-right">{t("evalBench.timelineShare")}</span>
          </div>
          {tree.timeline.map((node) => {
            const meta = getStatusBadge(node.status, t);
            const boundWorker = resolveWorker(node);
            const leftPct =
              tree.totalDurationMs > 0
                ? Math.min(96, Math.max(0, (node.startMs / tree.totalDurationMs) * 100))
                : 0;
            const widthPct =
              tree.totalDurationMs > 0 ? Math.max(3, Math.min(100 - leftPct, node.durationSharePct)) : 100;

            return (
              <div
                key={node.id}
                data-testid={`swarm-timeline-row-${node.id}`}
                className="grid grid-cols-[minmax(120px,1.2fr)_minmax(100px,1.6fr)_auto] items-center gap-2 rounded-lg border border-[var(--border-subtle)]/75 bg-[var(--bg-canvas)]/75 px-2.5 py-1.5 text-[11px]"
              >
                <div className="flex min-w-0 items-center gap-1.5" style={{ paddingLeft: `${Math.min(node.depth, 3) * 10}px` }}>
                  <StatusIcon status={node.status} />
                  {boundWorker && onJumpToWorker ? (
                    <button
                      type="button"
                      onClick={() => onJumpToWorker(boundWorker)}
                      className="truncate text-left font-medium text-[var(--text-primary)] hover:text-[var(--accent-primary)]"
                    >
                      {node.title}
                    </button>
                  ) : (
                    <span className="truncate font-medium text-[var(--text-primary)]">{node.title}</span>
                  )}
                </div>

                <div className="relative h-4 overflow-hidden rounded bg-[var(--bg-elevated)]">
                  <div
                    className={`absolute top-0.5 bottom-0.5 rounded-sm transition-all ${meta.barCls}`}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    title={`+${formatDurationMs(node.startMs)} · ${formatDurationMs(node.durationMs)} (${node.durationSharePct}%)`}
                  />
                </div>

                <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
                  <span>+{formatDurationMs(node.startMs)}</span>
                  <span>·</span>
                  <span>{formatDurationMs(node.durationMs)}</span>
                  <span className="text-[var(--text-primary)]">{node.durationSharePct}%</span>
                  {boundWorker && onJumpToWorker && renderJumpButton(node, boundWorker)}
                </div>
              </div>
            );
          })}
          </div>
        </div>
      )}

      {tree.edges.length > 0 && (
        <div
          data-testid="swarm-dependency-edges"
          className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2"
        >
          <div className="flex items-center gap-1 text-[10.5px] font-medium text-[var(--text-secondary)]">
            <GitBranch className="h-3 w-3 text-[var(--accent-primary)]" />
            <span>{t("evalBench.dependenciesTitle")}</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {tree.edges.map((edge) => (
              <span
                key={edge.id}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
              >
                <span className="max-w-[140px] truncate">{edge.fromTitle}</span>
                <ArrowRight className="h-2.5 w-2.5 text-[var(--status-warn)]" />
                <span className="max-w-[140px] truncate">{edge.toTitle}</span>
              </span>
            ))}
          </div>
        </div>
      )}
    </section>
  );
};
