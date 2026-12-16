import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  BrainCircuit,
  Radio,
  RefreshCw,
  ShieldCheck
} from "lucide-react";
import type {
  HarnessSnapshotData,
  MemoryGraphData,
  MemoryStatsData,
  ObservabilitySection,
  ObservabilityTracesResult
} from "@shared/protocol";
import { getDesktopClient } from "../lib/client";
import { useT } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";
import { HarnessDiagnosticsPanel } from "./observability/HarnessDiagnosticsPanel";
import { MemoryAtlasPanel } from "./observability/MemoryAtlasPanel";
import { useObsT } from "./observability/obs-copy";
import { OtlpAdapterPanel } from "./observability/OtlpAdapterPanel";
import { TraceRegressionPanel } from "./observability/TraceRegressionPanel";
import { EquaxisSelect } from "./ui/EquaxisSelect";

const ALL_PROJECTS_VALUE = "__all__";

function sameObsCwd(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  return (
    a.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() ===
    b.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  );
}

/**
 * 独立「观测与记忆」中心视图：位于左侧栏「任务中心 / 定时任务」正下方，
 * 统一整合 Trace 回归中心、OTel/OTLP 适配、项目/跨项目记忆图谱与 Harness 诊断。
 */
export const ObservabilityView: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const registeredProjects = useDesktopStore((s) => s.registeredProjects);
  const activeTab = useDesktopStore((s) => s.observabilitySection);
  const setActiveTab = useDesktopStore((s) => s.setObservabilitySection);
  const storeHarnessSnapshot = useDesktopStore((s) => s.harnessSnapshot);
  const storeMemoryStats = useDesktopStore((s) => s.memoryStats);
  const storeMemoryGraph = useDesktopStore((s) => s.memoryGraph);
  const refreshGovernance = useDesktopStore((s) => s.refreshGovernance);
  const t = useT(locale);
  const ot = useObsT(locale);

  const [selectedProjectCwd, setSelectedProjectCwd] = useState<string>("");
  const isAllProjects = selectedProjectCwd === ALL_PROJECTS_VALUE;
  const targetCwd = isAllProjects ? cwd : selectedProjectCwd || cwd;
  const isAlternateProject = Boolean(!isAllProjects && targetCwd && targetCwd !== cwd);

  const [scopedGov, setScopedGov] = useState<{
    cwd: string;
    harnessSnapshot: HarnessSnapshotData | null;
    memoryStats: MemoryStatsData | null;
    memoryGraph: MemoryGraphData | null;
  } | null>(null);
  const govReqSeqRef = useRef(0);
  const tracesReqSeqRef = useRef(0);

  useEffect(() => {
    setSelectedProjectCwd("");
    setOtlpTraceId("");
  }, [cwd]);

  const projectOptions = useMemo(() => {
    const out: Array<{ path: string; label: string }> = [];
    const seen = new Set<string>();
    const add = (p: string, name?: string) => {
      const clean = p.trim();
      if (!clean) return;
      const key = clean.replace(/\\/g, "/").toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ path: clean, label: name?.trim() || clean.split(/[\\/]/).filter(Boolean).at(-1) || clean });
    };
    if (cwd) {
      const matched = registeredProjects.find(
        (p) => p.path.replace(/\\/g, "/").toLowerCase() === cwd.replace(/\\/g, "/").toLowerCase()
      );
      add(cwd, matched?.name);
    }
    for (const p of registeredProjects) {
      if (p.exists !== false) add(p.path, p.name);
    }
    if (selectedProjectCwd && selectedProjectCwd !== ALL_PROJECTS_VALUE) {
      add(selectedProjectCwd);
    }
    return out;
  }, [cwd, registeredProjects, selectedProjectCwd]);

  const [tracesBundle, setTracesBundle] = useState<{
    data: ObservabilityTracesResult;
    targetCwd: string;
    isAllProjects: boolean;
  } | null>(null);
  const [loadingTraces, setLoadingTraces] = useState(false);
  const [tracesError, setTracesError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [otlpTraceId, setOtlpTraceId] = useState<string>("");

  const tracesData =
    tracesBundle &&
    tracesBundle.isAllProjects === isAllProjects &&
    sameObsCwd(tracesBundle.targetCwd, targetCwd) &&
    sameObsCwd(tracesBundle.data.cwd, targetCwd)
      ? tracesBundle.data
      : null;

  const loadTraces = useCallback(async () => {
    if (!targetCwd) return;
    const reqCwd = targetCwd;
    const reqAllProjects = isAllProjects;
    const reqSeq = ++tracesReqSeqRef.current;
    setLoadingTraces(true);
    setTracesError(null);
    try {
      const res = await getDesktopClient().observabilityTracesList({
        cwd: reqCwd,
        limit: 0,
        includeArchives: true,
        ...(reqAllProjects ? { allProjects: true } : {})
      });
      if (tracesReqSeqRef.current !== reqSeq) return;
      setTracesBundle({ data: res, targetCwd: reqCwd, isAllProjects: reqAllProjects });
    } catch (err) {
      if (tracesReqSeqRef.current !== reqSeq) return;
      setTracesError(err instanceof Error ? err.message : String(err));
    } finally {
      if (tracesReqSeqRef.current === reqSeq) {
        setLoadingTraces(false);
      }
    }
  }, [targetCwd, isAllProjects]);

  const loadGovernance = useCallback(async () => {
    if (!targetCwd) return;
    if (!isAlternateProject) {
      setScopedGov(null);
      await refreshGovernance(targetCwd);
      return;
    }
    const seq = ++govReqSeqRef.current;
    const api = getDesktopClient();
    const [nextHarness, nextMemStats, nextMemGraph] = await Promise.all([
      api.harnessSnapshot({ cwd: targetCwd }).catch(() => null),
      api.memoryStats({ cwd: targetCwd }).catch(() => null),
      api.memoryGraph({ cwd: targetCwd, limit: 36 }).catch(() => null)
    ]);
    if (govReqSeqRef.current !== seq) return;
    setScopedGov({
      cwd: targetCwd,
      harnessSnapshot: nextHarness,
      memoryStats: nextMemStats,
      memoryGraph: nextMemGraph
    });
  }, [targetCwd, isAlternateProject, refreshGovernance]);

  const harnessSnapshot = isAlternateProject
    ? scopedGov?.cwd === targetCwd
      ? scopedGov.harnessSnapshot
      : null
    : storeHarnessSnapshot;
  const memoryStats = isAlternateProject
    ? scopedGov?.cwd === targetCwd
      ? scopedGov.memoryStats
      : null
    : storeMemoryStats;
  const memoryGraph = isAlternateProject
    ? scopedGov?.cwd === targetCwd
      ? scopedGov.memoryGraph
      : null
    : storeMemoryGraph;

  useEffect(() => {
    tracesReqSeqRef.current += 1;
    setTracesBundle(null);
    setTracesError(null);
    if (!targetCwd) return;
    void loadGovernance();
    void loadTraces();
  }, [targetCwd, isAllProjects, loadGovernance, loadTraces]);

  const handleRefresh = async () => {
    if (!targetCwd || refreshing) return;
    setRefreshing(true);
    try {
      await Promise.all([loadGovernance(), loadTraces()]);
    } finally {
      setRefreshing(false);
    }
  };

  const issueCount = useMemo(
    () => (tracesData?.traces ?? []).filter((item) => item.status !== "ok").length,
    [tracesData]
  );

  const doctorChecks = harnessSnapshot?.doctor?.checks ?? [];
  const doctorFailed = doctorChecks.filter((c) => !c.ok).length;

  const tabs: Array<{
    id: ObservabilitySection;
    label: string;
    icon: React.FC<{ className?: string }>;
    badge?: string;
    badgeTone?: "ok" | "warn" | "danger" | "muted";
  }> = [
    {
      id: "traces",
      label: ot("obs.tab.traces"),
      icon: Activity,
      ...(issueCount > 0
        ? { badge: String(issueCount), badgeTone: "danger" }
        : tracesData?.traces.length
          ? { badge: String(tracesData.traces.length), badgeTone: "muted" }
          : {})
    },
    {
      id: "otel",
      label: ot("obs.tab.otel"),
      icon: Radio,
      badge: tracesData?.otlp.active ? "ON" : "LOCAL",
      badgeTone: tracesData?.otlp.active ? "ok" : "muted"
    },
    {
      id: "memory",
      label: ot("obs.tab.memory"),
      icon: BrainCircuit,
      ...(memoryStats?.totalMemories
        ? { badge: String(memoryStats.totalMemories), badgeTone: "muted" }
        : {})
    },
    {
      id: "harness",
      label: ot("obs.tab.harness"),
      icon: ShieldCheck,
      ...(doctorChecks.length > 0
        ? {
            badge: doctorFailed > 0 ? `${doctorFailed}!` : `${doctorChecks.length}/${doctorChecks.length}`,
            badgeTone: doctorFailed > 0 ? "warn" : "ok"
          }
        : {})
    }
  ];

  const handleOpenOtlpForTrace = (traceId: string, projectCwd?: string) => {
    if (projectCwd && isAllProjects) {
      setSelectedProjectCwd(projectCwd === cwd ? "" : projectCwd);
    }
    setOtlpTraceId(traceId || "");
    setActiveTab("otel");
  };

  const handleOpenPrivacySettings = (projectCwd?: string) => {
    if (projectCwd && isAllProjects) {
      setSelectedProjectCwd(projectCwd === cwd ? "" : projectCwd);
    }
    setOtlpTraceId("");
    setActiveTab("otel");
  };

  return (
    <div
      data-testid="observability-center"
      className="flex h-full w-full flex-col overflow-hidden bg-[var(--bg-canvas)]"
    >
      {/* 顶栏与 4 个子页签 */}
      <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-6 pt-6 pb-0">
        <div className="mx-auto max-w-6xl">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2.5">
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent-primary)]">
                  <Activity className="h-4.5 w-4.5" />
                </span>
                <div>
                  <h1 className="font-display-equaxis text-[25px] font-semibold tracking-tight text-[var(--text-primary)]">
                    {ot("obs.title")}
                  </h1>
                </div>
              </div>
              <p className="mt-1 text-[12.5px] text-[var(--text-secondary)]">{ot("obs.subtitle")}</p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {projectOptions.length >= 1 && (
                <EquaxisSelect
                  size="sm"
                  mono
                  ariaLabel={ot("obs.projectLabel")}
                  dataTestId="obs-project-select"
                  value={isAllProjects ? ALL_PROJECTS_VALUE : targetCwd}
                  onChange={(next) => {
                    setSelectedProjectCwd(next);
                    setOtlpTraceId("");
                  }}
                  className="max-w-[220px]"
                  options={[
                    { value: ALL_PROJECTS_VALUE, label: ot("obs.allProjects") },
                    ...projectOptions.map((opt) => ({ value: opt.path, label: opt.label }))
                  ]}
                />
              )}
              <button
                type="button"
                data-testid="obs-refresh-btn"
                onClick={() => void handleRefresh()}
                disabled={refreshing || loadingTraces}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-55"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshing || loadingTraces ? "animate-spin" : ""}`} />
                <span>{t("common.refresh")}</span>
              </button>
            </div>
          </div>

          <div className="mt-5 flex flex-wrap gap-1.5" role="tablist" aria-label={ot("obs.title")}>
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              const badgeCls =
                tab.badgeTone === "danger"
                  ? "bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                  : tab.badgeTone === "warn"
                    ? "bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
                    : tab.badgeTone === "ok"
                      ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                      : "bg-[var(--bg-surface)] text-[var(--text-muted)]";

              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`obs-tab-${tab.id}`}
                  onClick={() => setActiveTab(tab.id)}
                  className={`relative inline-flex items-center gap-2 rounded-t-xl border-b-2 px-3.5 py-2.5 text-[12.5px] font-medium transition-colors ${
                    active
                      ? "border-[var(--accent-primary)] bg-[var(--bg-canvas)] text-[var(--text-primary)]"
                      : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Icon
                    className={`h-3.5 w-3.5 ${
                      active ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)]"
                    }`}
                  />
                  <span>{tab.label}</span>
                  {tab.badge && (
                    <span className={`tabular-nums rounded-full px-1.5 py-0.5 font-mono text-[10px] ${badgeCls}`}>
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 子页签主内容区 */}
      <div className="flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto max-w-6xl">
          {activeTab === "traces" && (
            <TraceRegressionPanel
              cwd={targetCwd}
              data={tracesData}
              loading={loadingTraces}
              error={tracesError}
              onRefresh={loadTraces}
              onOpenOtlpForTrace={handleOpenOtlpForTrace}
              onOpenPrivacySettings={handleOpenPrivacySettings}
            />
          )}
          {activeTab === "otel" && (
            <OtlpAdapterPanel
              cwd={targetCwd}
              traces={tracesData?.traces ?? []}
              initialTraceId={otlpTraceId}
              onConfigSaved={() => void handleRefresh()}
            />
          )}
          {activeTab === "memory" && (
            <MemoryAtlasPanel
              cwd={targetCwd}
              memoryStats={memoryStats}
              memoryGraph={memoryGraph}
            />
          )}
          {activeTab === "harness" && (
            <HarnessDiagnosticsPanel
              harnessSnapshot={harnessSnapshot}
              toolMetrics={tracesData?.metrics.byTool ?? []}
            />
          )}
        </div>
      </div>
    </div>
  );
};

export default ObservabilityView;
