import React from "react";
import { CheckCircle2, Circle, DollarSign, Layers, Loader2, RefreshCw } from "lucide-react";
import type { SwarmOverviewSnapshot, SwarmPlanDoc, SwarmPlanThreadStatus } from "@shared/protocol";
import { translate, type Locale } from "../../lib/i18n";
import { EquaxisSelect } from "../ui/EquaxisSelect";
import { PixelBeeAvatar } from "./PixelBeeAvatar";

export type SwarmViewTab = "overview" | "board" | "members" | "graph" | "timeline";

/** Swarm 看板顶部状态总览栏与四视图导航 Tab */
export const SwarmOverviewHeader: React.FC<{
  activeSwarm: SwarmOverviewSnapshot;
  swarmList: SwarmOverviewSnapshot[];
  viewTab: SwarmViewTab;
  locale: Locale;
  swarmLoading: boolean;
  onSelectSwarm: (swarmId: string) => void;
  onChangeTab: (tab: SwarmViewTab) => void;
  onRefresh: () => void;
}> = ({ activeSwarm, swarmList, viewTab, locale, swarmLoading, onSelectSwarm, onChangeTab, onRefresh }) => {
  const isZh = locale === "zh";
  const workingCount = activeSwarm.workers.filter((w) => w.state === "working").length;
  const totalCount = activeSwarm.workers.length;
  const boardCount = activeSwarm.board?.length ?? 0;
  const computedCost =
    activeSwarm.totalCostUsd ?? activeSwarm.workers.reduce((acc, w) => acc + (w.totalCostUsd ?? 0), 0);
  const tabs: Array<{ id: SwarmViewTab; label: string; count?: number }> = [
    { id: "overview", label: isZh ? "概览" : "Overview" },
    { id: "board", label: isZh ? "消息板" : "Board", count: boardCount },
    { id: "members", label: isZh ? "成员" : "Members", count: totalCount + 1 },
    { id: "graph", label: isZh ? "关系图" : "Graph" },
    { id: "timeline", label: translate(locale, "evalBench.tabTimeline") }
  ];

  return (
    <header className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-3 pt-2">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <PixelBeeAvatar name="coordinator" state={workingCount > 0 ? "active" : "waiting"} size={20} />
          {swarmList.length > 1 ? (
            <EquaxisSelect
              size="sm"
              ariaLabel={isZh ? "切换 Swarm 会话" : "Select swarm"}
              value={activeSwarm.swarmId}
              options={swarmList.map((item) => ({ value: item.swarmId, label: item.title || item.swarmId }))}
              onChange={onSelectSwarm}
              className="max-w-[220px]"
            />
          ) : (
            <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
              {activeSwarm.title || activeSwarm.plan?.title || activeSwarm.swarmId}
            </span>
          )}
          <span className="rounded-full border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--accent-primary)]">
            {workingCount}/{totalCount} {isZh ? "活跃" : "working"}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="hidden items-center gap-1 text-[10.5px] font-medium text-[var(--status-ok)] sm:inline-flex">
            <span className="animate-equaxis-pulse h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
            {isZh ? "实时" : "Live"}
          </span>
          <span
            data-testid="swarm-cost-badge"
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px] tabular-nums ${
              activeSwarm.costBrakeTriggered
                ? "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
            }`}
          >
            <DollarSign className="h-3 w-3" />
            <span>
              {computedCost.toFixed(4)}
              {typeof activeSwarm.budgetUsd === "number" ? ` / ${activeSwarm.budgetUsd.toFixed(2)}` : ""}
            </span>
          </span>
          <button
            type="button"
            data-testid="swarm-refresh-btn"
            disabled={swarmLoading}
            onClick={onRefresh}
            aria-label={translate(locale, "a11y.refreshSwarmOverview")}
            title={translate(locale, "a11y.refreshSwarmOverview")}
            className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-45"
          >
            {swarmLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      <nav data-testid="swarm-view-tabs" className="flex items-center gap-4 text-[11.5px]">
        {tabs.map((tab) => {
          const active = viewTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              data-testid={`swarm-tab-${tab.id}`}
              onClick={() => onChangeTab(tab.id)}
              className={`inline-flex items-center gap-1.5 border-b-2 pb-1.5 font-medium transition-colors ${
                active
                  ? "border-[var(--accent-primary)] text-[var(--text-primary)]"
                  : "border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <span>{tab.label}</span>
              {typeof tab.count === "number" && (
                <span className="font-mono text-[10px] opacity-75">{tab.count}</span>
              )}
            </button>
          );
        })}
      </nav>
    </header>
  );
};

function getThreadBadgeCls(status?: SwarmPlanThreadStatus): string {
  switch (status) {
    case "completed":
      return "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
    case "in_progress":
      return "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)]";
    case "blocked":
      return "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    default:
      return "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)]";
  }
}

/** Swarm 空态引导视图 */
export const SwarmEmptyState: React.FC<{
  locale: Locale;
  loading: boolean;
  onRefresh: () => void;
}> = ({ locale, loading, onRefresh }) => {
  const isZh = locale === "zh";
  return (
    <div
      data-testid="swarm-overview-pane"
      className="flex h-full flex-col items-center justify-center bg-[var(--bg-canvas)] p-6 text-center"
    >
      <div
        data-testid="swarm-empty-state"
        className="max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 p-6"
      >
        <div className="mx-auto mb-3 flex items-center justify-center">
          <PixelBeeAvatar name="coordinator" state="active" size={40} framed />
        </div>
        <h3 className="text-[14px] font-semibold text-[var(--text-primary)]">
          {isZh ? "暂无活跃 Swarm 编排任务" : "No active Swarm orchestration"}
        </h3>
        <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
          {isZh
            ? "可在下方输入框键入 /swarm <任务> 启动多只彩色像素小蜜蜂并行协作；运行时可查看蜂巢关系图、消息板与 Worktree 安全合入。"
            : "Type /swarm <task> in the composer to dispatch colorful pixel bee workers with live Hive graph, shared board, and worktree controls."}
        </p>
        <button
          type="button"
          data-testid="swarm-refresh-btn"
          disabled={loading}
          onClick={onRefresh}
          className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>{isZh ? "刷新 Swarm 状态" : "Refresh Swarm"}</span>
        </button>
      </div>
    </div>
  );
};

/** Swarm 协作目标与计划线程卡片区 */
export const SwarmPlanSection: React.FC<{
  plan: SwarmPlanDoc | null | undefined;
  locale: Locale;
}> = ({ plan, locale }) => {
  const isZh = locale === "zh";
  const threads = plan?.threads ?? [];
  if (!plan?.objective && threads.length === 0) return null;

  const completedCount = threads.filter((t) => t.status === "completed").length;

  return (
    <section
      data-testid="swarm-plan-section"
      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] font-semibold text-[var(--text-primary)]">
        <span className="flex items-center gap-1.5">
          <Layers className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{isZh ? "协作目标与任务分组" : "Objective & Plan Threads"}</span>
        </span>
        {threads.length > 0 && (
          <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] font-medium text-[var(--status-ok)]">
            <CheckCircle2 className="h-3.5 w-3.5" />
            <span>
              {completedCount} / {threads.length} {isZh ? "项任务已完成" : "tasks completed"}
            </span>
          </span>
        )}
      </div>
      {plan?.objective && (
        <p className="mt-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">{plan.objective}</p>
      )}
      {threads.length > 0 && (
        <div className="mt-2 grid grid-cols-1 gap-1.5 @md:grid-cols-2">
          {threads.map((th) => (
            <div
              key={th.id}
              className="flex items-start justify-between gap-2 rounded-lg border border-[var(--border-subtle)]/80 bg-[var(--bg-canvas)]/70 px-2.5 py-1.5 text-[11.5px]"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  {th.status === "completed" ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]" />
                  ) : (
                    <Circle className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                  )}
                  <span className="truncate font-medium text-[var(--text-primary)]">{th.title}</span>
                </div>
                {th.summary && (
                  <p className="mt-0.5 line-clamp-1 text-[10.5px] text-[var(--text-muted)]">{th.summary}</p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {th.owner && (
                  <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-secondary)]">
                    @{th.owner}
                  </span>
                )}
                {th.status && (
                  <span className={`rounded border px-1.5 py-0.2 font-mono text-[9.5px] ${getThreadBadgeCls(th.status)}`}>
                    {th.status}
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
