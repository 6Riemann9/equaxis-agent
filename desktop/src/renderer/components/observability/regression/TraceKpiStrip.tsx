import React from "react";
import { Radio } from "lucide-react";
import type { ObservabilityTracesResult, TraceRunSummary } from "@shared/protocol";
import type { useObsT } from "../obs-copy";
import {
  formatCost,
  formatDuration,
  formatTokens,
  traceKeyOf
} from "../trace-regression-helpers";

type ObsTranslatorFn = ReturnType<typeof useObsT>;

export interface TraceKpiStripProps {
  data: ObservabilityTracesResult | null;
  activeTrace: TraceRunSummary | null;
  cacheRatePct: number | null;
  onOpenOtlpForTrace: (traceId: string, projectCwd?: string) => void;
  ot: ObsTranslatorFn;
}

export const TraceKpiStrip: React.FC<TraceKpiStripProps> = ({
  data,
  activeTrace,
  cacheRatePct,
  onOpenOtlpForTrace,
  ot
}) => {
  const m = data?.metrics;

  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
        <div className="text-[11px] text-[var(--text-muted)]">{ot("obs.kpi.toolSuccess")}</div>
        <div
          className={`tabular-nums mt-1 font-mono text-[18px] font-semibold ${
            m?.toolSuccessRate !== null && m?.toolSuccessRate !== undefined && m.toolSuccessRate < 1
              ? "text-[var(--status-warn)]"
              : "text-[var(--status-ok)]"
          }`}
        >
          {m?.toolSuccessRate !== null && m?.toolSuccessRate !== undefined
            ? `${Math.round(m.toolSuccessRate * 100)}%`
            : "N/A"}
        </div>
        <div className="tabular-nums mt-0.5 text-[11px] text-[var(--text-muted)]">
          {ot("obs.kpi.toolBreakdown", {
            calls: m?.toolCalls ?? 0,
            errors: m?.toolErrors ?? 0
          })}
        </div>
      </div>

      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
        <div className="text-[11px] text-[var(--text-muted)]">{ot("obs.kpi.latency")}</div>
        <div className="tabular-nums mt-1 font-mono text-[18px] font-semibold text-[var(--text-primary)]">
          {formatDuration(m?.p95ToolLatencyMs)}
        </div>
        <div className="tabular-nums mt-0.5 text-[11px] text-[var(--text-muted)]">
          {ot("obs.kpi.avgLatency", { avg: formatDuration(m?.avgToolLatencyMs) })}
        </div>
      </div>

      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
        <div className="text-[11px] text-[var(--text-muted)]">{ot("obs.kpi.tokens")}</div>
        <div className="tabular-nums mt-1 font-mono text-[18px] font-semibold text-[var(--text-primary)]">
          {formatTokens(m?.usage.totalTokens)}
        </div>
        <div className="tabular-nums mt-0.5 text-[11px] text-[var(--text-muted)]">
          {cacheRatePct !== null
            ? ot("obs.kpi.cacheHit", { pct: cacheRatePct })
            : ot("obs.kpi.llmCalls", { count: m?.llmCalls ?? 0 })}
        </div>
      </div>

      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
        <div className="text-[11px] text-[var(--text-muted)]">{ot("obs.kpi.cost")}</div>
        <div className="tabular-nums mt-1 font-mono text-[18px] font-semibold text-[var(--text-primary)]">
          {formatCost(m?.costUsd)}
        </div>
        <div className="tabular-nums mt-0.5 text-[11px] text-[var(--text-muted)]">
          {ot("obs.kpi.eventsCount", { count: m?.totalEvents ?? 0 })}
        </div>
      </div>

      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
        <div className="text-[11px] text-[var(--text-muted)]">{ot("obs.kpi.prefix")}</div>
        <div className="tabular-nums mt-1 font-mono text-[18px] font-semibold text-[var(--accent-primary)]">
          {m?.prefixStability.avgRatio !== null && m?.prefixStability.avgRatio !== undefined
            ? `${Math.round(m.prefixStability.avgRatio * 100)}%`
            : "N/A"}
        </div>
        <div className="tabular-nums mt-0.5 text-[11px] text-[var(--text-muted)]">
          {ot("obs.kpi.samplesCount", { count: m?.prefixStability.samples ?? 0 })}
        </div>
      </div>

      <button
        type="button"
        onClick={() => onOpenOtlpForTrace(activeTrace ? traceKeyOf(activeTrace) : "", activeTrace?.projectCwd)}
        className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 text-left transition-colors hover:border-[var(--accent-primary)]/50 hover:bg-[var(--bg-elevated)]"
      >
        <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
          <span>OTel / OTLP</span>
          <Radio
            className={`h-3.5 w-3.5 ${
              data?.otlp.active ? "text-[var(--status-ok)]" : "text-[var(--text-muted)]"
            }`}
          />
        </div>
        <div
          className={`mt-1 font-mono text-[15px] font-semibold ${
            data?.otlp.active ? "text-[var(--status-ok)]" : "text-[var(--text-secondary)]"
          }`}
        >
          {data?.otlp.active ? ot("obs.otlp.badgeActive") : ot("obs.otlp.badgeLocal")}
        </div>
        <div className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--text-muted)]">
          {data?.otlp.tracesOrigin || ot("obs.otlp.configureHint")}
        </div>
      </button>
    </div>
  );
};
