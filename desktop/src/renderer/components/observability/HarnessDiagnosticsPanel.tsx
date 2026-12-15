import React, { useMemo, useState } from "react";
import {
  Activity,
  Check,
  CheckCircle2,
  Copy,
  Wrench,
  XCircle
} from "lucide-react";
import type { HarnessSnapshotData, TraceToolMetricsRow } from "@shared/protocol";
import { useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import { useObsT } from "./obs-copy";

export interface HarnessDiagnosticsPanelProps {
  harnessSnapshot?: HarnessSnapshotData | null;
  toolMetrics: TraceToolMetricsRow[];
}

export const HarnessDiagnosticsPanel: React.FC<HarnessDiagnosticsPanelProps> = ({
  harnessSnapshot: propHarnessSnapshot,
  toolMetrics
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const storeHarnessSnapshot = useDesktopStore((s) => s.harnessSnapshot);
  const harnessSnapshot =
    propHarnessSnapshot !== undefined ? propHarnessSnapshot : storeHarnessSnapshot;
  const t = useT(locale);
  const ot = useObsT(locale);

  const [doctorFilter, setDoctorFilter] = useState<"all" | "fail">("all");
  const [copiedPolicy, setCopiedPolicy] = useState(false);

  const doctorChecks = useMemo(() => harnessSnapshot?.doctor?.checks ?? [], [harnessSnapshot]);
  const doctorPassCount = useMemo(() => doctorChecks.filter((c) => c.ok).length, [doctorChecks]);
  const visibleDoctorChecks = useMemo(
    () => (doctorFilter === "fail" ? doctorChecks.filter((c) => !c.ok) : doctorChecks),
    [doctorChecks, doctorFilter]
  );

  const handleCopyPolicyFingerprint = async () => {
    const val = harnessSnapshot?.policyRuleVersion;
    if (!val) return;
    try {
      await navigator.clipboard.writeText(val);
      setCopiedPolicy(true);
      window.setTimeout(() => setCopiedPolicy(false), 1600);
    } catch {
      // catch-ok: ignore clipboard errors
    }
  };

  return (
    <div data-testid="obs-harness-panel" className="space-y-5">
      {/* 核心指纹与指标卡 */}
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="text-[11.5px] text-[var(--text-muted)]">{t("sx.customize.profileReliability")}</div>
          <div className="mt-1.5 flex items-center gap-2 font-mono text-[15px] font-semibold text-[var(--text-primary)]">
            <span>{harnessSnapshot?.profile ?? "full"}</span>
            <span className="text-[var(--text-muted)]">·</span>
            <span className="text-[var(--accent-primary)]">
              {harnessSnapshot?.reliabilityMode ?? "enforce"}
            </span>
          </div>
          <div className="mt-1 text-[11px] text-[var(--text-muted)]">
            {harnessSnapshot?.runtime?.activeExtensions ?? 0} {t("sx.customize.activeExtensionsUnit")}
          </div>
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="flex items-center justify-between text-[11.5px] text-[var(--text-muted)]">
            <span>Policy Rule Version</span>
            <button
              type="button"
              onClick={() => void handleCopyPolicyFingerprint()}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {copiedPolicy ? (
                <>
                  <Check className="h-3 w-3 text-[var(--status-ok)]" />
                  <span>{t("sx.customize.copied")}</span>
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" />
                  <span>{t("sx.customize.copyFingerprint")}</span>
                </>
              )}
            </button>
          </div>
          <div className="mt-1.5 truncate font-mono text-[14px] font-semibold text-[var(--accent-primary)]">
            {harnessSnapshot?.policyRuleVersion ?? "v1"}
          </div>
          <div className="mt-1 text-[11px] text-[var(--text-muted)]">{t("sx.customize.policyHashDesc")}</div>
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="text-[11.5px] text-[var(--text-muted)]">{t("sx.customize.traceCost")}</div>
          <div className="tabular-nums mt-1.5 font-mono text-[15px] font-semibold text-[var(--text-primary)]">
            {harnessSnapshot?.runtime?.traceCount ?? 0} traces
            {typeof harnessSnapshot?.runtime?.costUsd === "number"
              ? ` · $${harnessSnapshot.runtime.costUsd.toFixed(3)}`
              : ""}
          </div>
          <div className="mt-1 text-[11px] text-[var(--text-muted)]">
            {harnessSnapshot?.runtime?.approvalsPending ?? 0} {t("sx.customize.pendingApprovalsUnit")}
          </div>
        </div>

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="text-[11.5px] text-[var(--text-muted)]">{t("sx.customize.evalStats")}</div>
          <div className="tabular-nums mt-1.5 font-mono text-[15px] font-semibold text-[var(--status-ok)]">
            {typeof harnessSnapshot?.eval?.successRate === "number"
              ? `${Math.round(harnessSnapshot.eval.successRate * 100)}%`
              : "N/A"}
          </div>
          <div className="tabular-nums mt-1 text-[11px] text-[var(--text-muted)]">
            {harnessSnapshot?.eval?.samples ?? 0} samples
            {typeof harnessSnapshot?.eval?.avgLatencyMs === "number"
              ? ` · avg ${harnessSnapshot.eval.avgLatencyMs}ms`
              : ""}
          </div>
        </div>
      </div>

      {/* 按工具维度的真实调用与延迟统计 */}
      {toolMetrics.length > 0 && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
          <div className="mb-3 flex items-center gap-2">
            <Wrench className="h-4 w-4 text-[var(--accent-primary)]" />
            <h2 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
              {ot("obs.harness.byToolTitle")}
            </h2>
          </div>
          <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)]">
            <table className="w-full border-collapse text-left text-[12px]">
              <thead className="bg-[var(--bg-canvas)] text-[11px] text-[var(--text-muted)]">
                <tr>
                  <th className="px-3 py-2 font-medium">{ot("obs.harness.colTool")}</th>
                  <th className="px-3 py-2 text-right font-medium">{ot("obs.harness.colCalls")}</th>
                  <th className="px-3 py-2 text-right font-medium">{ot("obs.harness.colErrors")}</th>
                  <th className="px-3 py-2 text-right font-medium">{ot("obs.harness.colSuccessRate")}</th>
                  <th className="px-3 py-2 text-right font-medium">{ot("obs.harness.colAvgLatency")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)] font-mono text-[11.5px] tabular-nums">
                {toolMetrics.map((row) => {
                  const rate = row.calls > 0 ? Math.round(((row.calls - row.errors) / row.calls) * 100) : 100;
                  return (
                    <tr key={row.toolName} className="bg-[var(--bg-surface)]/50">
                      <td className="px-3 py-2 font-medium text-[var(--text-primary)]">{row.toolName}</td>
                      <td className="px-3 py-2 text-right text-[var(--text-secondary)]">{row.calls}</td>
                      <td
                        className={`px-3 py-2 text-right ${
                          row.errors > 0 ? "text-[var(--status-danger)]" : "text-[var(--text-secondary)]"
                        }`}
                      >
                        {row.errors}
                      </td>
                      <td
                        className={`px-3 py-2 text-right ${
                          rate < 100 ? "text-[var(--status-warn)]" : "text-[var(--status-ok)]"
                        }`}
                      >
                        {rate}%
                      </td>
                      <td className="px-3 py-2 text-right text-[var(--text-secondary)]">{row.avgLatencyMs}ms</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 23 项 Doctor 自检完整列表 */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Activity className="h-4.5 w-4.5 text-[var(--accent-primary)]" />
            <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
              {t("sx.customize.doctorTitle", {
                passed: doctorPassCount,
                total: doctorChecks.length
              })}
            </h2>
            <span
              className={`rounded-full px-2.5 py-0.5 font-mono text-[10.5px] font-semibold ${
                harnessSnapshot?.doctor?.ok
                  ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                  : "bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
              }`}
            >
              {harnessSnapshot?.doctor?.ok ? "READY" : "ATTENTION"}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setDoctorFilter("all")}
              className={`rounded-lg px-2.5 py-1 text-[11.5px] ${
                doctorFilter === "all"
                  ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              {t("sx.customize.doctorAllBtn", { count: doctorChecks.length })}
            </button>
            <button
              type="button"
              onClick={() => setDoctorFilter("fail")}
              className={`rounded-lg px-2.5 py-1 text-[11.5px] ${
                doctorFilter === "fail"
                  ? "bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              {t("sx.customize.doctorFailedBtn", {
                count: doctorChecks.length - doctorPassCount
              })}
            </button>
          </div>
        </div>

        {visibleDoctorChecks.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-8 text-center text-[12.5px] text-[var(--text-muted)]">
            {doctorChecks.length === 0 ? t("sx.customize.waitingHarness") : t("sx.customize.allChecksPassed")}
          </div>
        ) : (
          <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50">
            {visibleDoctorChecks.map((chk, idx) => (
              <div
                key={chk.id || `${chk.label}-${idx}`}
                className="flex flex-col gap-1 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="tabular-nums w-6 shrink-0 font-mono text-[10.5px] text-[var(--text-muted)]">
                    #{String(idx + 1).padStart(2, "0")}
                  </span>
                  {chk.ok ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--status-ok)]" />
                  ) : (
                    <XCircle className="h-4 w-4 shrink-0 text-[var(--status-danger)]" />
                  )}
                  <span className="text-[12.5px] font-medium text-[var(--text-primary)]">{chk.label}</span>
                </div>
                <span className="font-mono text-[11.5px] break-all text-[var(--text-secondary)] sm:text-right">
                  {chk.detail}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
