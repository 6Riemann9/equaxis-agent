import React from "react";
import { Activity, GitCompare, Loader2, Search } from "lucide-react";
import type { TraceRunSummary } from "@shared/protocol";
import type { TranslatorFn } from "../../../lib/i18n";
import type { useObsT } from "../obs-copy";
import {
  formatCost,
  formatDuration,
  formatShortTime,
  statusTone,
  traceKeyOf,
  type TraceFilterKind
} from "../trace-regression-helpers";

type ObsTranslatorFn = ReturnType<typeof useObsT>;

export interface TraceListSidebarProps {
  traces: readonly TraceRunSummary[];
  filteredTraces: readonly TraceRunSummary[];
  activeTrace: TraceRunSummary | null;
  projectCount: number;
  loading: boolean;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  filterKind: TraceFilterKind;
  onFilterKindChange: (kind: TraceFilterKind) => void;
  issueCount: number;
  slowCount: number;
  visibleCount: number;
  onShowMore: () => void;
  onShowAll: () => void;
  compareTraceId: string | null;
  onSelectTrace: (traceKey: string) => void;
  onToggleCompareTrace: (traceKey: string | null) => void;
  t: TranslatorFn;
  ot: ObsTranslatorFn;
}

export const TraceListSidebar: React.FC<TraceListSidebarProps> = ({
  traces,
  filteredTraces,
  activeTrace,
  projectCount,
  loading,
  searchQuery,
  onSearchQueryChange,
  filterKind,
  onFilterKindChange,
  issueCount,
  slowCount,
  visibleCount,
  onShowMore,
  onShowAll,
  compareTraceId,
  onSelectTrace,
  onToggleCompareTrace,
  t,
  ot
}) => {
  return (
    <section className="flex flex-col rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 lg:col-span-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
          {ot("obs.traces.listTitle")}
        </h2>
        <span className="tabular-nums font-mono text-[11px] text-[var(--text-muted)]">
          {filteredTraces.length}/{traces.length}
        </span>
      </div>

      <div className="relative mb-2.5">
        <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-[var(--text-muted)]" />
        <input
          value={searchQuery}
          onChange={(e) => onSearchQueryChange(e.target.value)}
          placeholder={ot("obs.traces.searchPlaceholder")}
          aria-label={ot("obs.traces.searchPlaceholder")}
          className="h-8.5 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-8.5 text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
        />
      </div>

      <div className="mb-3 flex flex-wrap gap-1">
        {(
          [
            { id: "all", label: ot("obs.traces.filterAll"), count: traces.length },
            { id: "issues", label: ot("obs.traces.filterIssues"), count: issueCount },
            { id: "slow", label: ot("obs.traces.filterSlow"), count: slowCount }
          ] as const
        ).map((pill) => (
          <button
            key={pill.id}
            type="button"
            data-testid={`obs-filter-${pill.id}`}
            onClick={() => onFilterKindChange(pill.id)}
            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
              filterKind === pill.id
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span>{pill.label}</span>
            <span className="tabular-nums font-mono text-[10px] opacity-80">{pill.count}</span>
          </button>
        ))}
      </div>

      {loading && traces.length === 0 ? (
        <div className="flex flex-1 items-center justify-center py-14 text-[12px] text-[var(--text-muted)]">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          <span>{t("common.loading")}</span>
        </div>
      ) : filteredTraces.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-12 text-center text-[12px] text-[var(--text-muted)]">
          <Activity className="mb-2 h-6 w-6 opacity-60" />
          <span>{traces.length === 0 ? ot("obs.traces.emptyAll") : ot("obs.traces.emptyFiltered")}</span>
        </div>
      ) : (
        <div className="max-h-[540px] space-y-2 overflow-y-auto pr-0.5">
          {filteredTraces.slice(0, visibleCount).map((item) => {
            const itemKey = traceKeyOf(item);
            const selected = activeTrace ? traceKeyOf(activeTrace) === itemKey : false;
            const isCompareTarget = compareTraceId === itemKey;
            const showProjectTag = projectCount > 1 && Boolean(item.projectName);
            return (
              <div
                key={itemKey}
                data-testid={`obs-trace-row-${itemKey}`}
                role="button"
                tabIndex={0}
                onClick={() => onSelectTrace(itemKey)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectTrace(itemKey);
                  }
                }}
                className={`cursor-pointer rounded-xl border p-3 transition-all ${
                  selected
                    ? "border-[var(--accent-primary)] bg-[var(--bg-active)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="line-clamp-2 text-[12.5px] font-medium text-[var(--text-primary)]">
                    {item.objective}
                  </span>
                  <span
                    className={`shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[10px] font-medium ${statusTone(item.status)}`}
                  >
                    {ot(`obs.status.${item.status}`)}
                  </span>
                </div>

                <div className="tabular-nums mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                  {showProjectTag && (
                    <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.25 text-[10px] text-[var(--accent-primary)]">
                      {item.projectName}
                    </span>
                  )}
                  <span>{formatShortTime(item.endedAt)}</span>
                  <span>·</span>
                  <span>{formatDuration(item.durationMs)}</span>
                  <span>·</span>
                  <span>{ot("obs.traces.toolsShort", { count: item.toolCalls })}</span>
                  {item.toolErrors > 0 && (
                    <span className="text-[var(--status-danger)]">
                      {ot("obs.traces.errorsShort", { count: item.toolErrors })}
                    </span>
                  )}
                  {item.costUsd > 0 && <span>· {formatCost(item.costUsd)}</span>}
                </div>

                <div className="mt-2 flex items-center justify-between gap-2">
                  <span className="max-w-[160px] truncate rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                    {item.model || item.provider || item.traceId.slice(0, 12)}
                  </span>
                  {activeTrace && traceKeyOf(activeTrace) !== itemKey && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleCompareTrace(isCompareTarget ? null : itemKey);
                      }}
                      className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] transition-colors ${
                        isCompareTarget
                          ? "bg-[var(--accent-soft)] font-medium text-[var(--accent-primary)]"
                          : "text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <GitCompare className="h-3 w-3" />
                      <span>{isCompareTarget ? ot("obs.diff.comparing") : ot("obs.diff.compareBtn")}</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}

          {filteredTraces.length > visibleCount && (
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                data-testid="obs-traces-show-more"
                onClick={onShowMore}
                className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                {ot("obs.traces.showMore", { count: filteredTraces.length - visibleCount })}
              </button>
              <button
                type="button"
                data-testid="obs-traces-show-all"
                onClick={onShowAll}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                {ot("obs.traces.showAll")}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
