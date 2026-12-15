import React from "react";
import { CheckCircle2, Circle, DollarSign, Layers, Loader2, RefreshCw } from "lucide-react";
import type { SwarmOverviewSnapshot, SwarmPlanDoc, SwarmPlanThreadStatus } from "@shared/protocol";
import { useT, type Locale } from "../../lib/i18n";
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
  const t = useT(locale);
  const visibleWorkers = activeSwarm.workers.filter((w) => w.state !== "killed");
  const workingCount = visibleWorkers.filter((w) => w.state === "working").length;
  const totalCount = visibleWorkers.length;
  const boardCount = activeSwarm.board?.length ?? 0;
  const computedCost =
    activeSwarm.totalCostUsd ?? activeSwarm.workers.reduce((acc, w) => acc + (w.totalCostUsd ?? 0), 0);
  const tabs: Array<{ id: SwarmViewTab; label: string; count?: number }> = [
    { id: "overview", label: t("ccs.swarm.tabOverview") },
    { id: "board", label: t("ccs.swarm.tabBoard"), count: boardCount },
    { id: "members", label: t("ccs.swarm.tabMembers"), count: totalCount + 1 },
    { id: "graph", label: t("ccs.swarm.tabGraph") },
    { id: "timeline", label: t("evalBench.tabTimeline") }
  ];

  return (
    <header className="@container min-w-0 shrink-0 overflow-hidden border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-2.5 pt-2 @[320px]:px-3">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 pb-1.5">
        <div className="flex min-w-[160px] flex-1 items-center gap-2">
          <PixelBeeAvatar name="coordinator" state={workingCount > 0 ? "active" : "waiting"} size={20} className="shrink-0" />
          {swarmList.length > 1 ? (
            <EquaxisSelect
              size="sm"
              ariaLabel={t("ccs.swarm.selectSwarmAria")}
              value={activeSwarm.swarmId}
              options={swarmList.map((item) => ({ value: item.swarmId, label: item.title || item.swarmId }))}
              onChange={onSelectSwarm}
              className="min-w-[110px] max-w-[220px] flex-1"
            />
          ) : (
            <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-[var(--text-primary)]">
              {activeSwarm.title || activeSwarm.plan?.title || activeSwarm.swarmId}
            </span>
          )}
        </div>

        <div className="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">
          <span className="shrink-0 whitespace-nowrap rounded-full border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--accent-primary)]">
            {t("ccs.swarm.workingCount", { working: workingCount, total: totalCount })}
          </span>
          <span className="hidden shrink-0 whitespace-nowrap items-center gap-1 text-[10.5px] font-medium text-[var(--status-ok)] @md:inline-flex">
            <span className="animate-equaxis-pulse h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
            {t("ccs.swarm.live")}
          </span>
          <span
            data-testid="swarm-cost-badge"
            className={`inline-flex shrink-0 whitespace-nowrap items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px] tabular-nums ${
              activeSwarm.costBrakeTriggered
                ? "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
            }`}
          >
            <DollarSign className="h-3 w-3 shrink-0" />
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
            aria-label={t("a11y.refreshSwarmOverview")}
            title={t("a11y.refreshSwarmOverview")}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-45"
          >
            {swarmLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      <nav data-testid="swarm-view-tabs" className="flex items-center gap-3 overflow-x-auto text-[11.5px]">
        {tabs.map((tab) => {
          const active = viewTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              data-testid={`swarm-tab-${tab.id}`}
              onClick={() => onChangeTab(tab.id)}
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 pb-1.5 font-medium transition-colors ${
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
  const t = useT(locale);
  return (
    <div
      data-testid="swarm-overview-pane"
      className="@container flex h-full w-full max-w-full min-w-0 flex-col items-center justify-center overflow-hidden bg-[var(--bg-canvas)] px-2 py-2.5 text-center @[240px]:px-5 @[440px]:p-6"
    >
      <div
        data-testid="swarm-empty-state"
        className="w-full max-w-md min-w-0 overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-2 py-3 @[240px]:px-5 @[440px]:p-6"
      >
        <div className="mx-auto mb-2.5 flex items-center justify-center @[320px]:mb-3">
          <PixelBeeAvatar name="coordinator" state="active" size={40} framed />
        </div>
        <h3 className="max-w-full min-w-0 [overflow-wrap:anywhere] text-[12px] font-semibold text-[var(--text-primary)] @[320px]:text-[14px]">
          {t("ccs.swarm.emptyTitle")}
        </h3>
        <p className="mt-1.5 max-w-full min-w-0 [overflow-wrap:anywhere] text-[11px] leading-relaxed text-[var(--text-secondary)] @[320px]:text-[12px]">
          {t("ccs.swarm.emptyDesc")}
        </p>
        <button
          type="button"
          data-testid="swarm-refresh-btn"
          disabled={loading}
          onClick={onRefresh}
          aria-label={t("ccs.swarm.refreshBtn")}
          title={t("ccs.swarm.refreshBtn")}
          className="mt-3 inline-flex max-w-full min-w-0 flex-wrap items-center justify-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 @[240px]:px-3 @[320px]:mt-4 @[320px]:text-[12px]"
        >
          <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${loading ? "animate-spin" : ""}`} />
          <span className="hidden min-w-0 [overflow-wrap:anywhere] @[190px]:inline">{t("ccs.swarm.refreshBtn")}</span>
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
  const t = useT(locale);
  const threads = plan?.threads ?? [];
  if (!plan?.objective && threads.length === 0) return null;

  const completedCount = threads.filter((th) => th.status === "completed").length;

  return (
    <section
      data-testid="swarm-plan-section"
      className="min-w-0 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 p-2.5 @[320px]:p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] font-semibold text-[var(--text-primary)]">
        <span className="flex min-w-0 items-center gap-1.5">
          <Layers className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
          <span className="truncate">{t("ccs.swarm.planSectionTitle")}</span>
        </span>
        {threads.length > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] font-medium text-[var(--status-ok)]">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>
              {t("ccs.swarm.tasksCompleted", { completed: completedCount, total: threads.length })}
            </span>
          </span>
        )}
      </div>
      {plan?.objective && (
        <p className="mt-1 break-words text-[12px] leading-relaxed text-[var(--text-secondary)]">{plan.objective}</p>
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
