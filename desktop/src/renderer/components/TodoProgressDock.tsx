import React, { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Circle, Loader2, MinusCircle, Trash2 } from "lucide-react";
import type { EquaxisTaskItem, EquaxisTaskStatus, SessionTaskGraph } from "@shared/protocol";
import { translate, useT, type I18nKey, type Locale } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";
import { GoalGateInlineBar } from "./GoalGateInlineBar";
import { NerdChevronIcon } from "./NerdIcons";

export interface TodoProgressDockProps {
  sessionId?: string | null;
  widthClass?: string;
  className?: string;
  /** 可选外部覆盖任务图与语言，便于无 Store 独立渲染测试 */
  graph?: SessionTaskGraph | null;
  locale?: Locale;
  defaultExpanded?: boolean;
  defaultEvidenceExpanded?: boolean;
}

export interface TodoProgressStats {
  completed: number;
  total: number;
  percent: number;
  hasInProgress: boolean;
  hasBlocked: boolean;
  activeLabel: string;
}

const STATUS_META_MAP: Record<
  EquaxisTaskStatus,
  { labelKey: I18nKey; badgeCls: string; Icon: React.FC<{ className?: string }>; iconCls: string }
> = {
  in_progress: {
    labelKey: "vm.todo.statusInProgress",
    badgeCls: "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)]",
    Icon: Loader2,
    iconCls: "h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent-primary)]"
  },
  completed: {
    labelKey: "vm.todo.statusCompleted",
    badgeCls: "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]",
    Icon: CheckCircle2,
    iconCls: "h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]"
  },
  blocked: {
    labelKey: "vm.todo.statusBlocked",
    badgeCls: "border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] text-[var(--status-warn)]",
    Icon: AlertTriangle,
    iconCls: "h-3.5 w-3.5 shrink-0 text-[var(--status-warn)]"
  },
  cancelled: {
    labelKey: "vm.todo.statusCancelled",
    badgeCls: "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)]",
    Icon: MinusCircle,
    iconCls: "h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
  },
  pending: {
    labelKey: "vm.todo.statusPending",
    badgeCls: "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]",
    Icon: Circle,
    iconCls: "h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
  }
};

/** 计算任务图进度统计与折叠条摘要文案 */
export function computeTodoProgressStats(graph: SessionTaskGraph, locale: Locale): TodoProgressStats {
  const activeItems = graph.items.filter((item) => item.status !== "cancelled");
  const pool = activeItems.length > 0 ? activeItems : graph.items;
  const total = pool.length;
  const completed = pool.filter((item) => item.status === "completed").length;
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
  const inProgressItem = graph.items.find((item) => item.status === "in_progress");
  const nextPendingItem = graph.items.find((item) => item.status === "pending");
  const blockedItem = graph.items.find((item) => item.status === "blocked");
  const hasUnfinished = graph.items.some(
    (item) => item.status !== "completed" && item.status !== "cancelled"
  );

  const activeLabel = !hasUnfinished
    ? translate(locale, "vm.todo.allCompleted")
    : graph.focus?.trim() ||
      inProgressItem?.title ||
      nextPendingItem?.title ||
      blockedItem?.title ||
      graph.objective?.trim() ||
      translate(locale, "vm.todo.allCompleted");

  return {
    completed,
    total,
    percent,
    hasInProgress: Boolean(inProgressItem),
    hasBlocked: Boolean(blockedItem),
    activeLabel
  };
}

/**
 * 停靠于 Chat 输入框正上方的实时任务进度条（Todos / Task Graph Dock）：
 * 无任务图、条目为空或全部任务完成后自动隐藏（零占位）；折叠态约 34px 高，点击可展开完整 Checklist。
 */
export const TodoProgressDock: React.FC<TodoProgressDockProps> = ({
  sessionId,
  widthClass = "max-w-[780px]",
  className = "",
  graph: graphProp,
  locale: localeProp,
  defaultExpanded = false,
  defaultEvidenceExpanded = false
}) => {
  const storeLocale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const taskGraphsBySession = useDesktopStore((s) => s.taskGraphsBySession);
  const updateSessionTask = useDesktopStore((s) => s.updateSessionTask);
  const clearSessionTasks = useDesktopStore((s) => s.clearSessionTasks);

  const locale = localeProp ?? storeLocale;
  const t = useT(locale);
  const targetSessionId = sessionId === undefined ? activeSessionId : sessionId;
  const isControlled = graphProp !== undefined;
  const graph = isControlled
    ? graphProp
    : targetSessionId
      ? taskGraphsBySession[targetSessionId] ?? null
      : null;

  const [expanded, setExpanded] = useState(defaultExpanded);

  const itemMap = useMemo(() => {
    const map = new Map<string, EquaxisTaskItem>();
    for (const item of graph?.items ?? []) map.set(item.id, item);
    return map;
  }, [graph]);

  const hasUnfinished = Boolean(graph?.items?.some((item) => item.status !== "completed" && item.status !== "cancelled"));
  if (!hasUnfinished || !graph) {
    return isControlled ? null : <GoalGateInlineBar cwd={cwd} locale={locale} widthClass={widthClass} className={className} />;
  }

  const stats = computeTodoProgressStats(graph, locale);
  const allCompleted = stats.total > 0 && stats.completed === stats.total;
  const dotCls = stats.hasInProgress
    ? "animate-equaxis-pulse bg-[var(--accent-primary)]"
    : allCompleted
      ? "bg-[var(--status-ok)]"
      : stats.hasBlocked
        ? "bg-[var(--status-warn)]"
        : "bg-[var(--text-muted)]";

  return (
    <>
      {!isControlled && <GoalGateInlineBar cwd={cwd} locale={locale} widthClass={widthClass} className={className ? `${className} mb-1.5` : "mb-1.5"} />}
      <div data-testid="todo-progress-dock" className={`mx-auto w-full ${widthClass} rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/88 backdrop-blur-sm ${className}`}>
      <button
        type="button"
        data-testid="todo-progress-dock-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex h-[34px] w-full items-center justify-between gap-3 px-3 text-left text-[11.5px] transition-colors hover:bg-[var(--bg-hover)]/75"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span data-testid="todo-progress-pulse-dot" className={`h-2 w-2 shrink-0 rounded-full ${dotCls}`} />
          <span className="shrink-0 font-mono text-[10.5px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
            {t("vm.todo.tasks")}
          </span>
          <span data-testid="todo-progress-summary" className="truncate font-medium text-[var(--text-primary)]">
            {stats.activeLabel}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          <div className="hidden h-1.5 w-20 overflow-hidden rounded-full bg-[var(--bg-elevated)] sm:block">
            <div
              data-testid="todo-progress-bar"
              className={`h-full rounded-full transition-all duration-200 ${
                allCompleted ? "bg-[var(--status-ok)]" : "bg-[var(--accent-primary)]"
              }`}
              style={{ width: `${stats.percent}%` }}
            />
          </div>
          <span data-testid="todo-progress-count" className="tabular-nums font-mono text-[11px] font-medium text-[var(--text-secondary)]">
            {stats.completed}/{stats.total}
          </span>
          <NerdChevronIcon direction="down" className={`h-3.5 w-3.5 text-[var(--text-muted)] transition-transform duration-150 ${expanded ? "rotate-180" : ""}`} />
        </div>
      </button>

      {expanded && (
        <div data-testid="todo-progress-checklist" className="border-t border-[var(--border-subtle)] px-3 py-2">
          {graph.objective && (
            <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
              <span className="truncate font-medium text-[var(--text-primary)]">{graph.objective}</span>
              <div className="flex shrink-0 items-center gap-1.5">
                <span className="font-mono text-[10px] text-[var(--text-muted)]">r{graph.revision}</span>
                {targetSessionId && !isControlled && (
                  <button type="button" aria-label={t("vm.todo.clearAll")} title={t("vm.todo.clearAll")} onClick={() => void clearSessionTasks(targetSessionId)} className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"><Trash2 className="h-3 w-3" /></button>
                )}
              </div>
            </div>
          )}
          <ul className="max-h-[min(16vh,224px)] space-y-1.5 overflow-y-auto overscroll-contain pr-0.5">
            {graph.items.map((item) => {
              const meta = STATUS_META_MAP[item.status] ?? STATUS_META_MAP.pending;
              const isMuted = item.status === "completed" || item.status === "cancelled";
              const StatusIcon = meta.Icon;
              const titleCls = isMuted
                ? "text-[var(--text-muted)] line-through"
                : item.status === "in_progress"
                  ? "font-medium text-[var(--text-primary)]"
                  : "text-[var(--text-primary)]";
              return (
                <li key={item.id} data-testid={`todo-item-${item.id}`} className="rounded-lg border border-[var(--border-subtle)]/80 bg-[var(--bg-canvas)]/70 px-2.5 py-1.5 text-[11.5px]">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-start gap-2">
                      {targetSessionId && !isControlled ? (
                        <button type="button" aria-label={t("vm.todo.toggleComplete")} title={t("vm.todo.toggleComplete")} onClick={() => void updateSessionTask({ sessionId: targetSessionId, taskId: item.id, patch: { status: item.status === "completed" ? "pending" : "completed" } })} className="mt-0.5 rounded hover:opacity-80"><StatusIcon className={meta.iconCls} /></button>
                      ) : (
                        <span className="mt-0.5"><StatusIcon className={meta.iconCls} /></span>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className={`leading-snug ${titleCls}`}>{item.title}</div>
                        {(item.owner || item.blockedBy.length > 0) && (
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px]">
                            {item.owner && (
                              <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[var(--text-secondary)]">
                                @{item.owner}
                              </span>
                            )}
                            {item.blockedBy.length > 0 && (
                              <span data-testid={`todo-deps-${item.id}`} className="inline-flex flex-wrap items-center gap-1 text-[var(--text-muted)]">
                                <span>{t("vm.todo.dependsOn")}</span>
                                {item.blockedBy.map((depId) => {
                                  const dep = itemMap.get(depId);
                                  const depCls = dep?.status === "completed"
                                    ? "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                                    : "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
                                  return (
                                    <span key={depId} title={dep?.title ?? depId} className={`rounded border px-1.5 py-0.2 font-mono ${depCls}`}>
                                      #{depId}
                                    </span>
                                  );
                                })}
                              </span>
                            )}
                          </div>
                        )}
                        {item.evidence && (
                          <details data-testid={`todo-evidence-${item.id}`} open={defaultEvidenceExpanded || undefined} className="mt-1.5 rounded border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/80 px-2 py-1 text-[10.5px]">
                            <summary className="cursor-pointer select-none font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                              {t("vm.todo.evidence")}
                            </summary>
                            <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[10.5px] leading-relaxed text-[var(--text-muted)]">
                              {item.evidence}
                            </pre>
                          </details>
                        )}
                      </div>
                    </div>
                    <span data-testid={`todo-status-${item.id}`} className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${meta.badgeCls}`}>
                      {t(meta.labelKey)}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      </div>
    </>
  );
};
