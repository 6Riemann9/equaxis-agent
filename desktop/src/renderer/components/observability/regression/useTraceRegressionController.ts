import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  EvalBenchSnapshotResult,
  ObservabilityTracesResult,
  PermissionMode,
  TraceAnalysisFinding,
  TraceLlmPayloadsResult,
  TraceRegressionCase,
  TraceRegressionSnapshot,
  TraceReplayResult,
  TraceRunSummary
} from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { useT } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { useObsT } from "../obs-copy";
import {
  buildExchangeByStepId,
  buildPayloadSummary,
  buildTurnOutputByStepId,
  findTraceRunById,
  lockTargetFromTrace,
  resolveSavedCaseReplayTarget,
  traceKeyOf,
  type LockedTraceFormTarget,
  type TraceFilterKind
} from "../trace-regression-helpers";
import {
  computeCacheRatePct,
  computeMaxStepDurationMs,
  countTraceCategories,
  enrichTracesWithSessions,
  filterTracesList,
  isCrossProjectPath,
  resolveActiveTraceDiff,
  resolveFullTracePrompt,
  resolveVisibleTraceSteps
} from "./regression-helpers";
import { useTraceDetailLoaders } from "./useTraceDetailLoaders";

export interface UseTraceRegressionControllerParams {
  cwd: string;
  data: ObservabilityTracesResult | null;
  onRefresh: () => Promise<void>;
  onOpenOtlpForTrace: (traceId: string, projectCwd?: string) => void;
  onOpenPrivacySettings?: (projectCwd?: string) => void;
  initialPayloads?: TraceLlmPayloadsResult | null;
}

export function useTraceRegressionController({
  cwd,
  data,
  onRefresh,
  onOpenOtlpForTrace,
  onOpenPrivacySettings,
  initialPayloads
}: UseTraceRegressionControllerParams) {
  const locale = useDesktopStore((s) => s.locale);
  const models = useDesktopStore((s) => s.models);
  const sessions = useDesktopStore((s) => s.sessions);
  const refreshModels = useDesktopStore((s) => s.refreshModels);
  const selectSession = useDesktopStore((s) => s.selectSession);
  const setSidebarView = useDesktopStore((s) => s.setSidebarView);
  const t = useT(locale);
  const ot = useObsT(locale);

  const [filterKind, setFilterKind] = useState<TraceFilterKind>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(60);
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);
  const [compareTraceId, setCompareTraceId] = useState<string | null>(null);
  const [showAllSteps, setShowAllSteps] = useState(false);
  const [expandedStepIds, setExpandedStepIds] = useState<Record<string, boolean>>({});
  const [copiedTraceId, setCopiedTraceId] = useState(false);

  // Replay workbench state
  const [replayOpen, setReplayOpen] = useState(false);
  const [replayModelKey, setReplayModelKey] = useState("");
  const [replayPermission, setReplayPermission] = useState<PermissionMode>("plan");
  const [replayPrompt, setReplayPrompt] = useState("");
  const [replaying, setReplaying] = useState(false);
  const [replayResult, setReplayResult] = useState<TraceReplayResult | null>(null);
  const [replayError, setReplayError] = useState<string | null>(null);
  const [replayTarget, setReplayTarget] = useState<LockedTraceFormTarget | null>(null);

  // Save regression case form state
  const [saveCaseOpen, setSaveCaseOpen] = useState(false);
  const [caseName, setCaseName] = useState("");
  const [casePrompt, setCasePrompt] = useState("");
  const [caseNotes, setCaseNotes] = useState("");
  const [savingCase, setSavingCase] = useState(false);
  const [caseError, setCaseError] = useState<string | null>(null);
  const [saveCaseTarget, setSaveCaseTarget] = useState<LockedTraceFormTarget | null>(null);
  const [casesOverride, setCasesOverride] = useState<TraceRegressionCase[] | null>(null);

  // Offline eval benchmark state
  const [benchSnapshot, setBenchSnapshot] = useState<EvalBenchSnapshotResult | null>(null);
  const [benchLoading, setBenchLoading] = useState(false);
  const [benchError, setBenchError] = useState<string | null>(null);

  const activeCwdRef = useRef(cwd);
  activeCwdRef.current = cwd;
  const replayReqSeqRef = useRef(0);
  const saveCaseReqSeqRef = useRef(0);
  const deleteCaseReqSeqRef = useRef(0);
  const benchReqSeqRef = useRef(0);
  const snapshotReqSeqRef = useRef(0);

  // Regression frozen snapshot viewer state
  const [expandedSnapshots, setExpandedSnapshots] = useState<Record<string, boolean>>({});
  const [snapshotDataByCaseId, setSnapshotDataByCaseId] = useState<
    Record<string, TraceRegressionSnapshot | null | undefined>
  >({});
  const [snapshotLoadingByCaseId, setSnapshotLoadingByCaseId] = useState<Record<string, boolean>>({});
  const [snapshotErrorByCaseId, setSnapshotErrorByCaseId] = useState<Record<string, string | null>>({});
  const [proposingFindingId, setProposingFindingId] = useState<string | null>(null);
  const [proposedFindingIds, setProposedFindingIds] = useState<Record<string, boolean>>({});
  const [proposeError, setProposeError] = useState<string | null>(null);

  useEffect(() => {
    if (models.length === 0) void refreshModels();
  }, [models.length, refreshModels]);

  useEffect(() => {
    setCasesOverride(null);
  }, [data?.generatedAt, cwd]);

  // 切换工作区时使在途异步请求失效并彻底隔离前序项目的选型、重跑结果与模型配置
  useEffect(() => {
    activeCwdRef.current = cwd;
    replayReqSeqRef.current += 1;
    saveCaseReqSeqRef.current += 1;
    deleteCaseReqSeqRef.current += 1;
    benchReqSeqRef.current += 1;
    snapshotReqSeqRef.current += 1;
    setSelectedTraceId(null);
    setCompareTraceId(null);
    setReplayOpen(false);
    setReplayTarget(null);
    setReplayModelKey("");
    setReplayPermission("plan");
    setReplayPrompt("");
    setReplaying(false);
    setReplayResult(null);
    setReplayError(null);
    setSaveCaseOpen(false);
    setSaveCaseTarget(null);
    setCaseName("");
    setCasePrompt("");
    setCaseNotes("");
    setSavingCase(false);
    setCaseError(null);
    setExpandedSnapshots({});
    setSnapshotDataByCaseId({});
    setSnapshotLoadingByCaseId({});
    setSnapshotErrorByCaseId({});
    setBenchSnapshot(null);
    setBenchLoading(false);
    setBenchError(null);
  }, [cwd]);

  useEffect(() => {
    setVisibleCount(60);
  }, [filterKind, searchQuery, cwd, data?.projectCount]);

  const loadBench = useCallback(
    async (runLive: boolean) => {
      if (!cwd) return;
      const reqCwd = cwd;
      const reqSeq = ++benchReqSeqRef.current;
      setBenchLoading(true);
      setBenchError(null);
      try {
        const res = await getDesktopClient().evalBenchSnapshot({ cwd: reqCwd, runLive });
        if (activeCwdRef.current !== reqCwd || benchReqSeqRef.current !== reqSeq) return;
        setBenchSnapshot(res);
        if (res.error) setBenchError(res.error);
      } catch (err) {
        if (activeCwdRef.current !== reqCwd || benchReqSeqRef.current !== reqSeq) return;
        setBenchError(err instanceof Error ? err.message : String(err));
      } finally {
        if (activeCwdRef.current === reqCwd && benchReqSeqRef.current === reqSeq) setBenchLoading(false);
      }
    },
    [cwd]
  );

  useEffect(() => {
    if (!cwd) return;
    void loadBench(false);
  }, [cwd, loadBench]);

  const sessionById = useMemo(() => {
    const map = new Map<string, (typeof sessions)[number]>();
    for (const s of sessions) map.set(s.id, s);
    return map;
  }, [sessions]);

  const traces = useMemo(
    () => enrichTracesWithSessions(data?.traces ?? [], sessionById),
    [data?.traces, sessionById]
  );

  const filteredTraces = useMemo(
    () => filterTracesList(traces, filterKind, searchQuery),
    [traces, filterKind, searchQuery]
  );

  const activeTrace = useMemo(() => {
    if (selectedTraceId) {
      const exact = findTraceRunById(traces, selectedTraceId);
      if (exact) return exact;
    }
    return filteredTraces[0] ?? traces[0] ?? null;
  }, [selectedTraceId, traces, filteredTraces]);

  const loaders = useTraceDetailLoaders({
    cwd,
    generatedAt: data?.generatedAt,
    activeTrace,
    initialPayloads
  });

  const compareTrace = useMemo(
    () => findTraceRunById(traces, compareTraceId),
    [compareTraceId, traces]
  );

  const activeDiff = useMemo(
    () => resolveActiveTraceDiff(activeTrace, compareTrace, replayResult),
    [activeTrace, compareTrace, replayResult]
  );

  const visibleSteps = useMemo(
    () => resolveVisibleTraceSteps(activeTrace, showAllSteps),
    [activeTrace, showAllSteps]
  );

  const maxStepDurationMs = useMemo(
    () => computeMaxStepDurationMs(visibleSteps),
    [visibleSteps]
  );

  const turnOutputByStepId = useMemo(
    () => buildTurnOutputByStepId(activeTrace, loaders.transcript),
    [activeTrace, loaders.transcript]
  );

  const payloadSummary = useMemo(
    () => buildPayloadSummary(loaders.payloads),
    [loaders.payloads]
  );

  const exchangeByStepId = useMemo(
    () => buildExchangeByStepId(activeTrace, loaders.payloads),
    [activeTrace, loaders.payloads]
  );

  const regressions = casesOverride ?? data?.regressions ?? [];

  const syncModelKeyForTarget = (nextTargetCwd: string) => {
    if (isCrossProjectPath(nextTargetCwd, cwd)) {
      setReplayModelKey("");
      return;
    }
    const prevTargetCwd = replayTarget?.cwd ?? "";
    const targetChanged = Boolean(prevTargetCwd) && isCrossProjectPath(prevTargetCwd, nextTargetCwd);
    if (targetChanged || !replayModelKey) {
      setReplayModelKey(models[0] ? `${models[0].provider}::${models[0].id}` : "");
    }
  };

  const openReplayFor = (trace: TraceRunSummary, customPrompt?: string) => {
    const nextTarget = lockTargetFromTrace(trace, cwd);
    replayReqSeqRef.current += 1;
    setReplaying(false);
    setSelectedTraceId(traceKeyOf(trace));
    setReplayTarget(nextTarget);
    setReplayPrompt(customPrompt ?? resolveFullTracePrompt(trace, activeTrace, loaders.transcript));
    syncModelKeyForTarget(nextTarget.cwd);
    setReplayResult(null);
    setReplayError(null);
    setReplayOpen(true);
  };

  const handleReplaySavedCase = (item: TraceRegressionCase) => {
    const resolved = resolveSavedCaseReplayTarget(item, traces, cwd);
    replayReqSeqRef.current += 1;
    setReplaying(false);
    if (resolved.matchedTrace) setSelectedTraceId(traceKeyOf(resolved.matchedTrace));
    setReplayTarget(resolved.target);
    setReplayPrompt(resolved.prompt);
    syncModelKeyForTarget(resolved.target.cwd);
    setReplayResult(null);
    setReplayError(null);
    setReplayOpen(true);
  };

  const openSaveCaseFor = (trace: TraceRunSummary) => {
    const fullPrompt = resolveFullTracePrompt(trace, activeTrace, loaders.transcript);
    const titleBase = fullPrompt.replace(/\s+/g, " ").trim();
    setSaveCaseTarget(lockTargetFromTrace(trace, cwd));
    setCaseName((titleBase || trace.objective).slice(0, 64));
    setCasePrompt(fullPrompt);
    setCaseNotes(trace.failureSummary ?? "");
    setCaseError(null);
    setSaveCaseOpen(true);
  };

  const handleExpandFindingSteps = (stepIds: string[]) => {
    if (!activeTrace || stepIds.length === 0) return;
    const visibleIdSet = new Set(visibleSteps.map((s) => s.id));
    if (stepIds.some((id) => !visibleIdSet.has(id))) {
      setShowAllSteps(true);
    }
    setExpandedStepIds((prev) => {
      const next = { ...prev };
      for (const id of stepIds) next[id] = true;
      return next;
    });
  };

  const handleToggleCaseSnapshot = async (item: TraceRegressionCase) => {
    const currentlyOpen = Boolean(expandedSnapshots[item.id]);
    if (currentlyOpen) {
      setExpandedSnapshots((prev) => ({ ...prev, [item.id]: false }));
      return;
    }
    setExpandedSnapshots((prev) => ({ ...prev, [item.id]: true }));
    if (
      Object.prototype.hasOwnProperty.call(snapshotDataByCaseId, item.id) &&
      snapshotDataByCaseId[item.id] !== undefined
    ) {
      return;
    }
    const targetCaseCwd = item.projectCwd || cwd;
    if (!targetCaseCwd) return;
    const api = getDesktopClient();
    if (typeof api.observabilityRegressionSnapshotGet !== "function") return;
    const reqCwd = cwd;
    const reqSeq = snapshotReqSeqRef.current;
    setSnapshotLoadingByCaseId((prev) => ({ ...prev, [item.id]: true }));
    setSnapshotErrorByCaseId((prev) => ({ ...prev, [item.id]: null }));
    try {
      const snap = await api.observabilityRegressionSnapshotGet({ cwd: targetCaseCwd, caseId: item.id });
      if (activeCwdRef.current !== reqCwd || snapshotReqSeqRef.current !== reqSeq) return;
      setSnapshotDataByCaseId((prev) => ({ ...prev, [item.id]: snap }));
    } catch (err) {
      if (activeCwdRef.current !== reqCwd || snapshotReqSeqRef.current !== reqSeq) return;
      setSnapshotErrorByCaseId((prev) => ({
        ...prev,
        [item.id]: err instanceof Error ? err.message : String(err)
      }));
    } finally {
      if (activeCwdRef.current === reqCwd && snapshotReqSeqRef.current === reqSeq) {
        setSnapshotLoadingByCaseId((prev) => ({ ...prev, [item.id]: false }));
      }
    }
  };

  const handleOpenPrivacyTab = (projectCwd?: string) => {
    if (onOpenPrivacySettings) {
      onOpenPrivacySettings(projectCwd);
    } else {
      onOpenOtlpForTrace("", projectCwd);
    }
  };

  const handleRunReplay = async (e: React.FormEvent) => {
    e.preventDefault();
    const prompt = replayPrompt.trim();
    const targetTraceCwd = replayTarget?.cwd || activeTrace?.projectCwd || cwd;
    const baselineTraceId = replayTarget
      ? replayTarget.traceId
      : activeTrace
        ? traceKeyOf(activeTrace)
        : undefined;
    if (!targetTraceCwd || !prompt || replaying) return;
    const reqCwd = cwd;
    const reqSeq = ++replayReqSeqRef.current;
    setReplaying(true);
    setReplayError(null);
    try {
      const [provider, model] = replayModelKey ? replayModelKey.split("::") : ["", ""];
      const res = await getDesktopClient().observabilityTraceReplay({
        cwd: targetTraceCwd,
        ...(baselineTraceId ? { baselineTraceId } : {}),
        prompt,
        ...(provider && model ? { provider, model } : {}),
        permissionMode: replayPermission
      });
      if (activeCwdRef.current !== reqCwd || replayReqSeqRef.current !== reqSeq) return;
      setReplayResult(res);
      if (!res.ok && res.error) setReplayError(res.error);
      if (res.newTraceId && baselineTraceId && res.newTraceId !== baselineTraceId) {
        setCompareTraceId(res.newTraceId);
      }
      await onRefresh();
    } catch (err) {
      if (activeCwdRef.current !== reqCwd || replayReqSeqRef.current !== reqSeq) return;
      setReplayError(err instanceof Error ? err.message : String(err));
    } finally {
      if (activeCwdRef.current === reqCwd && replayReqSeqRef.current === reqSeq) setReplaying(false);
    }
  };

  const handleSaveCase = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetTraceCwd = saveCaseTarget?.cwd || activeTrace?.projectCwd || cwd;
    const targetTraceId = saveCaseTarget?.traceId || (activeTrace ? traceKeyOf(activeTrace) : "");
    if (!targetTraceCwd || !targetTraceId || savingCase) return;
    const trimmedName = caseName.trim();
    const trimmedPrompt = casePrompt.trim();
    if (!trimmedName || !trimmedPrompt) {
      setCaseError(ot("obs.cases.missingFields"));
      return;
    }
    const reqCwd = cwd;
    const reqSeq = ++saveCaseReqSeqRef.current;
    setSavingCase(true);
    setCaseError(null);
    try {
      const updated = await getDesktopClient().observabilityRegressionSave({
        cwd: targetTraceCwd,
        traceId: targetTraceId,
        name: trimmedName,
        prompt: trimmedPrompt,
        expectedMaxFailures: 0,
        ...(caseNotes.trim() ? { notes: caseNotes.trim() } : {})
      });
      if (activeCwdRef.current !== reqCwd || saveCaseReqSeqRef.current !== reqSeq) return;
      if ((data?.projectCount ?? 1) > 1) {
        await onRefresh();
      } else {
        setCasesOverride(updated);
      }
      if (activeCwdRef.current !== reqCwd || saveCaseReqSeqRef.current !== reqSeq) return;
      setSaveCaseOpen(false);
      setSaveCaseTarget(null);
    } catch (err) {
      if (activeCwdRef.current !== reqCwd || saveCaseReqSeqRef.current !== reqSeq) return;
      setCaseError(err instanceof Error ? err.message : String(err));
    } finally {
      if (activeCwdRef.current === reqCwd && saveCaseReqSeqRef.current === reqSeq) setSavingCase(false);
    }
  };

  const handleDeleteCase = async (id: string, projectCwd?: string) => {
    const targetCaseCwd = projectCwd || cwd;
    if (!targetCaseCwd) return;
    const reqCwd = cwd;
    const reqSeq = ++deleteCaseReqSeqRef.current;
    try {
      const updated = await getDesktopClient().observabilityRegressionDelete({ cwd: targetCaseCwd, id });
      if (activeCwdRef.current !== reqCwd || deleteCaseReqSeqRef.current !== reqSeq) return;
      setExpandedSnapshots((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setSnapshotDataByCaseId((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      if ((data?.projectCount ?? 1) > 1) {
        await onRefresh();
      } else {
        setCasesOverride(updated);
      }
    } catch (err) {
      if (activeCwdRef.current !== reqCwd || deleteCaseReqSeqRef.current !== reqSeq) return;
      setCaseError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyTraceId = async (traceId: string) => {
    try {
      await navigator.clipboard.writeText(traceId);
      setCopiedTraceId(true);
      window.setTimeout(() => setCopiedTraceId(false), 1500);
    } catch {
      // catch-ok: 剪贴板 API 权限受限或不可用时静默忽略，不影响 Trace 查看
    }
  };

  const handleOpenSession = (sessionId: string) => {
    const matched = sessionById.get(sessionId);
    if (!matched) return;
    setSidebarView("sessions");
    void selectSession(matched);
  };

  const handleCreateProposalFromFinding = async (finding: TraceAnalysisFinding) => {
    if (!activeTrace || proposingFindingId) return;
    const targetCwd = activeTrace.projectCwd || cwd;
    if (!targetCwd) return;
    setProposingFindingId(finding.id);
    setProposeError(null);
    try {
      const slug = `trace-${finding.category.replace(/[^a-z0-9_-]/gi, "-").toLowerCase()}-${finding.id.replace(/[^a-z0-9_-]/gi, "").slice(0, 12).toLowerCase() || "rule"}`;
      const target = `.equaxis/skills/${slug}/SKILL.md`;
      const content = [
        "---",
        `name: ${slug}`,
        `description: Prevent repeated ${finding.category} issue observed in trace ${activeTrace.traceId.slice(0, 12)}`,
        "---",
        `# Trace Improvement Skill (${finding.category})`,
        "",
        `## Finding: ${finding.title}`,
        finding.detail,
        "",
        "## Actionable Guidance",
        finding.suggestion || "Avoid repeating the failing pattern observed in this trace and verify inputs before retrying.",
        ""
      ].join("\n");
      const res = await getDesktopClient().refineCreate({
        cwd: targetCwd,
        kind: "skill",
        target,
        title: `Trace ${finding.category}: ${finding.title}`.slice(0, 120),
        reason: `${finding.detail}${finding.suggestion ? ` | Suggestion: ${finding.suggestion}` : ""}`,
        content,
        source: "trace_analysis",
        fingerprint: `trace:${finding.category}:${finding.id}`,
        evidence: {
          traceIds: [activeTrace.traceId],
          summary: finding.detail
        }
      });
      setProposedFindingIds((prev) => ({ ...prev, [finding.id]: true }));
      const pendingCount = res.proposals.filter((p) => p.status === "pending").length;
      if (typeof window !== "undefined" && typeof CustomEvent === "function") {
        window.dispatchEvent(new CustomEvent("equaxis:refine-updated", { detail: { cwd: targetCwd, pendingCount } }));
      }
    } catch (err) {
      setProposeError(err instanceof Error ? err.message : String(err));
    } finally {
      setProposingFindingId(null);
    }
  };

  const cacheRatePct = computeCacheRatePct(data?.metrics);
  const { issueCount, slowCount } = useMemo(() => countTraceCategories(traces), [traces]);

  return {
    t,
    ot,
    models,
    sessionById,
    traces,
    filteredTraces,
    activeTrace,
    filterKind,
    setFilterKind,
    searchQuery,
    setSearchQuery,
    visibleCount,
    setVisibleCount,
    setSelectedTraceId,
    compareTraceId,
    setCompareTraceId,
    showAllSteps,
    setShowAllSteps,
    expandedStepIds,
    setExpandedStepIds,
    copiedTraceId,
    replayOpen,
    setReplayOpen,
    replayTarget,
    setReplayTarget,
    replayModelKey,
    setReplayModelKey,
    replayPermission,
    setReplayPermission,
    replayPrompt,
    setReplayPrompt,
    replaying,
    replayResult,
    replayError,
    saveCaseOpen,
    setSaveCaseOpen,
    saveCaseTarget,
    setSaveCaseTarget,
    caseName,
    setCaseName,
    casePrompt,
    setCasePrompt,
    caseNotes,
    setCaseNotes,
    savingCase,
    caseError,
    benchSnapshot,
    benchLoading,
    benchError,
    expandedSnapshots,
    snapshotDataByCaseId,
    snapshotLoadingByCaseId,
    snapshotErrorByCaseId,
    regressions,
    activeDiff,
    visibleSteps,
    maxStepDurationMs,
    turnOutputByStepId,
    payloadSummary,
    exchangeByStepId,
    cacheRatePct,
    issueCount,
    slowCount,
    ...loaders,
    loadBench,
    openReplayFor,
    handleReplaySavedCase,
    openSaveCaseFor,
    handleExpandFindingSteps,
    handleToggleCaseSnapshot,
    handleOpenPrivacyTab,
    handleRunReplay,
    handleSaveCase,
    handleDeleteCase,
    handleCopyTraceId,
    handleOpenSession,
    proposingFindingId,
    proposedFindingIds,
    proposeError,
    handleCreateProposalFromFinding
  };
}
