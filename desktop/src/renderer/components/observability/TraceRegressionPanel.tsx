import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, AlertCircle, AlertTriangle, BookmarkPlus, Check, Copy, ExternalLink, GitCompare, Loader2, Play, Radio, Search, X } from "lucide-react";
import type { EvalBenchSnapshotResult, ObservabilityTracesResult, PermissionMode, TraceAnalysisResult, TraceDiffSummary, TraceLlmExchange, TraceLlmPayloadsResult, TraceLlmSystemPromptRef, TraceRegressionCase, TraceRegressionSnapshot, TraceReplayResult, TraceRunSummary, TraceTranscriptResult, TraceTranscriptTurnOutput } from "@shared/protocol";
import { EquaxisSelect } from "../ui/EquaxisSelect";
import { getDesktopClient } from "../../lib/client";
import { useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import { useObsT } from "./obs-copy";
import {
  traceKeyOf,
  findTraceRunById,
  statusTone,
  formatDuration,
  formatCost,
  formatTokens,
  formatShortTime,
  computeClientDiff,
  isKeyStep,
  lockTargetFromTrace,
  resolveSavedCaseReplayTarget,
  type LockedTraceFormTarget,
  type PayloadSummaryData,
  type TraceFilterKind
} from "./trace-regression-helpers";
import { TraceAnalysisSection } from "./TraceAnalysisSection";
import { TracePayloadAndTranscriptSection } from "./TracePayloadAndTranscriptSection";
import { TraceSavedCasesAndBenchSection } from "./TraceSavedCasesAndBenchSection";
import { TraceStepTimelineSection } from "./TraceStepTimelineSection";

export interface TraceRegressionPanelProps {
  cwd: string;
  data: ObservabilityTracesResult | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => Promise<void>;
  onOpenOtlpForTrace: (traceId: string, projectCwd?: string) => void;
  onOpenPrivacySettings?: (projectCwd?: string) => void;
  /** 可选初始模型报文快照（供 SSR 预渲染或测试注入，客户端运行时自动按需拉取刷新） */
  initialPayloads?: TraceLlmPayloadsResult | null;
}

export const TraceRegressionPanel: React.FC<TraceRegressionPanelProps> = ({
  cwd,
  data,
  loading,
  error,
  onRefresh,
  onOpenOtlpForTrace,
  onOpenPrivacySettings,
  initialPayloads
}) => {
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

  // On-demand local session I/O transcript state
  const [transcript, setTranscript] = useState<TraceTranscriptResult | null>(null);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [showFullTurns, setShowFullTurns] = useState(false);
  const transcriptCacheRef = useRef<Map<string, TraceTranscriptResult>>(new Map());

  // On-demand per-call LLM I/O payloads state
  const [payloads, setPayloads] = useState<TraceLlmPayloadsResult | null>(initialPayloads ?? null);
  const [payloadsLoading, setPayloadsLoading] = useState(false);
  const [payloadsOpen, setPayloadsOpen] = useState(true);
  const [expandedExchangeIds, setExpandedExchangeIds] = useState<Record<string, boolean>>({});
  const [showFullContextByExchange, setShowFullContextByExchange] = useState<Record<string, boolean>>({});
  const [showFullContextByStep, setShowFullContextByStep] = useState<Record<string, boolean>>({});
  const payloadsCacheRef = useRef<Map<string, TraceLlmPayloadsResult>>(new Map());

  // Built-in smart Trace diagnosis state (zero-cost local + explicit Deep AI)
  const [analysis, setAnalysis] = useState<TraceAnalysisResult | null>(null);
  const [analysisLoading, setAnalysisLoading] = useState(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [deepAiLoading, setDeepAiLoading] = useState(false);
  const [deepAiError, setDeepAiError] = useState<string | null>(null);
  const analysisCacheRef = useRef<Map<string, TraceAnalysisResult>>(new Map());
  const activeAnalysisKeyRef = useRef<string>("");

  // Regression frozen snapshot viewer state
  const [expandedSnapshots, setExpandedSnapshots] = useState<Record<string, boolean>>({});
  const [snapshotDataByCaseId, setSnapshotDataByCaseId] = useState<
    Record<string, TraceRegressionSnapshot | null | undefined>
  >({});
  const [snapshotLoadingByCaseId, setSnapshotLoadingByCaseId] = useState<Record<string, boolean>>({});
  const [snapshotErrorByCaseId, setSnapshotErrorByCaseId] = useState<Record<string, string | null>>({});

  useEffect(() => {
    if (models.length === 0) void refreshModels();
  }, [models.length, refreshModels]);

  useEffect(() => {
    setCasesOverride(null);
    transcriptCacheRef.current.clear();
    payloadsCacheRef.current.clear();
    analysisCacheRef.current.clear();
  }, [data?.generatedAt, cwd]);

  useEffect(() => {
    setVisibleCount(60);
  }, [filterKind, searchQuery, cwd, data?.projectCount]);

  const loadBench = useCallback(
    async (runLive: boolean) => {
      if (!cwd) return;
      setBenchLoading(true);
      setBenchError(null);
      try {
        const res = await getDesktopClient().evalBenchSnapshot({ cwd, runLive });
        setBenchSnapshot(res);
        if (res.error) setBenchError(res.error);
      } catch (err) {
        setBenchError(err instanceof Error ? err.message : String(err));
      } finally {
        setBenchLoading(false);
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

  const traces = useMemo(() => {
    const raw = data?.traces ?? [];
    return raw.map((trace) => {
      const matched = trace.sessionId ? sessionById.get(trace.sessionId) : undefined;
      const isFallbackTitle =
        trace.objective.startsWith("Session ") || trace.objective.startsWith("Trace ");
      const enrichedObjective =
        isFallbackTitle && matched?.firstMessage?.trim()
          ? matched.firstMessage.trim()
          : isFallbackTitle && matched?.name?.trim()
            ? matched.name.trim()
            : trace.objective;
      return { ...trace, objective: enrichedObjective };
    });
  }, [data?.traces, sessionById]);

  const filteredTraces = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return traces.filter((item) => {
      if (filterKind === "issues" && item.status === "ok") return false;
      if (filterKind === "slow" && item.slowToolCalls === 0 && item.durationMs < 1000) return false;
      if (!q) return true;
      return [
        item.objective,
        item.projectName ?? "",
        item.traceId,
        item.sessionId ?? "",
        item.provider ?? "",
        item.model ?? "",
        item.failureSummary ?? "",
        ...item.toolSequence
      ]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [traces, filterKind, searchQuery]);

  const activeTrace = useMemo(() => {
    if (selectedTraceId) {
      const exact = findTraceRunById(traces, selectedTraceId);
      if (exact) return exact;
    }
    return filteredTraces[0] ?? traces[0] ?? null;
  }, [selectedTraceId, traces, filteredTraces]);

  useEffect(() => {
    setShowFullTurns(false);
    if (!activeTrace?.sessionId) {
      setTranscript(null);
      setTranscriptLoading(false);
      return;
    }
    const traceCwd = activeTrace.projectCwd || cwd;
    if (!traceCwd) {
      setTranscript(null);
      setTranscriptLoading(false);
      return;
    }
    const cacheKey = `${traceCwd}::${traceKeyOf(activeTrace)}::${activeTrace.sessionId}`;
    const cached = transcriptCacheRef.current.get(cacheKey);
    if (cached) {
      setTranscript(cached);
      setTranscriptLoading(false);
      return;
    }
    let cancelled = false;
    setTranscriptLoading(true);
    setTranscript(null);
    const api = getDesktopClient();
    if (typeof api.observabilityTraceTranscript !== "function") {
      setTranscriptLoading(false);
      return;
    }
    void api
      .observabilityTraceTranscript({
        cwd: traceCwd,
        sessionId: activeTrace.sessionId,
        startedAt: activeTrace.startedAt,
        endedAt: activeTrace.endedAt,
        objective: activeTrace.objective,
        ...(activeTrace.entryIds && activeTrace.entryIds.length > 0
          ? { entryIds: activeTrace.entryIds }
          : {})
      })
      .then((res) => {
        if (cancelled) return;
        transcriptCacheRef.current.set(cacheKey, res);
        setTranscript(res);
      })
      .catch(() => {
        if (!cancelled) {
          setTranscript({
            found: false,
            sessionId: activeTrace.sessionId!,
            messages: [],
            toolIoByCallId: {}
          });
        }
      })
      .finally(() => {
        if (!cancelled) setTranscriptLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTrace, cwd, data?.generatedAt]);

  useEffect(() => {
    setExpandedExchangeIds({});
    setShowFullContextByExchange({});
    setShowFullContextByStep({});
    if (!activeTrace?.traceId) {
      setPayloads(null);
      setPayloadsLoading(false);
      return;
    }
    const traceCwd = activeTrace.projectCwd || cwd;
    if (!traceCwd) {
      setPayloads(null);
      setPayloadsLoading(false);
      return;
    }
    const cacheKey = `${traceCwd}::${traceKeyOf(activeTrace)}::${activeTrace.sessionId ?? ""}::${activeTrace.startedAt}::${activeTrace.endedAt}`;
    const cached = payloadsCacheRef.current.get(cacheKey);
    if (cached) {
      setPayloads(cached);
      setPayloadsLoading(false);
      return;
    }
    const api = getDesktopClient();
    if (typeof api.observabilityTracePayloads !== "function") {
      setPayloadsLoading(false);
      return;
    }
    let cancelled = false;
    setPayloadsLoading(true);
    setPayloads(null);
    void api
      .observabilityTracePayloads({
        cwd: traceCwd,
        traceId: activeTrace.traceId,
        ...(activeTrace.sessionId ? { sessionId: activeTrace.sessionId } : {}),
        startedAt: activeTrace.startedAt,
        endedAt: activeTrace.endedAt
      })
      .then((res) => {
        if (cancelled) return;
        payloadsCacheRef.current.set(cacheKey, res);
        setPayloads(res);
      })
      .catch(() => {
        if (!cancelled) {
          setPayloads({
            found: false,
            traceId: activeTrace.traceId,
            systemPrompts: {},
            exchanges: []
          });
        }
      })
      .finally(() => {
        if (!cancelled) setPayloadsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTrace, cwd, data?.generatedAt]);

  useEffect(() => {
    setDeepAiLoading(false);
    setDeepAiError(null);
    if (!activeTrace) {
      activeAnalysisKeyRef.current = "";
      setAnalysis(null);
      setAnalysisLoading(false);
      setAnalysisError(null);
      return;
    }
    const traceCwd = activeTrace.projectCwd || cwd;
    if (!traceCwd) {
      activeAnalysisKeyRef.current = "";
      setAnalysis(null);
      setAnalysisLoading(false);
      setAnalysisError(null);
      return;
    }
    const traceId = traceKeyOf(activeTrace);
    const cacheKey = `${traceCwd}::${traceId}`;
    activeAnalysisKeyRef.current = cacheKey;
    const cached = analysisCacheRef.current.get(cacheKey);
    if (cached) {
      setAnalysis(cached);
      setAnalysisLoading(false);
      setAnalysisError(null);
      return;
    }
    const api = getDesktopClient();
    if (typeof api.observabilityTraceAnalyze !== "function") {
      setAnalysis(null);
      setAnalysisLoading(false);
      setAnalysisError(null);
      return;
    }
    let cancelled = false;
    setAnalysisLoading(true);
    setAnalysisError(null);
    setAnalysis(null);
    void api
      .observabilityTraceAnalyze({
        cwd: traceCwd,
        traceId,
        deepAi: false
      })
      .then((res) => {
        if (cancelled) return;
        analysisCacheRef.current.set(cacheKey, res);
        setAnalysis(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setAnalysisError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setAnalysisLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTrace, cwd, data?.generatedAt]);

  const compareTrace = useMemo(() => {
    return findTraceRunById(traces, compareTraceId);
  }, [compareTraceId, traces]);

  const activeDiff: TraceDiffSummary | null = useMemo(() => {
    if (activeTrace && compareTrace && traceKeyOf(activeTrace) !== traceKeyOf(compareTrace)) {
      return computeClientDiff(activeTrace, compareTrace);
    }
    if (
      replayResult?.diff &&
      activeTrace &&
      (replayResult.baselineTraceId === traceKeyOf(activeTrace) ||
        replayResult.baselineTraceId === activeTrace.traceId)
    ) {
      return replayResult.diff;
    }
    return null;
  }, [activeTrace, compareTrace, replayResult]);

  const visibleSteps = useMemo(() => {
    if (!activeTrace) return [];
    const list = showAllSteps ? activeTrace.steps : activeTrace.steps.filter(isKeyStep);
    return list.length > 0 ? list : activeTrace.steps;
  }, [activeTrace, showAllSteps]);

  const maxStepDurationMs = useMemo(() => {
    let max = 0;
    for (const s of visibleSteps) {
      if (typeof s.durationMs === "number" && s.durationMs > max) max = s.durationMs;
    }
    return max;
  }, [visibleSteps]);

  const turnOutputByStepId = useMemo(() => {
    const map = new Map<string, TraceTranscriptTurnOutput>();
    if (!activeTrace || !transcript?.found || !transcript.turnOutputs?.length) {
      return map;
    }
    const turnOutputs = transcript.turnOutputs;
    const byEntryId = new Map<string, TraceTranscriptTurnOutput>();
    const byIndex = new Map<number, TraceTranscriptTurnOutput>();
    for (const item of turnOutputs) {
      if (item.entryId) byEntryId.set(item.entryId, item);
      byIndex.set(item.turnIndex, item);
    }

    let turnEndSeq = 0;
    let providerRespSeq = 0;
    for (const step of activeTrace.steps) {
      if (step.event === "turn_end") {
        const matched =
          (step.messageEntryId ? byEntryId.get(step.messageEntryId) : undefined) ??
          (typeof step.turnIndex === "number" ? byIndex.get(step.turnIndex) : undefined) ??
          turnOutputs[turnEndSeq];
        if (matched) map.set(step.id, matched);
        turnEndSeq += 1;
      } else if (
        step.event === "provider_response" ||
        step.event === "after_provider_response" ||
        step.event === "llm_response"
      ) {
        const matched =
          (step.messageEntryId ? byEntryId.get(step.messageEntryId) : undefined) ??
          (typeof step.turnIndex === "number" ? byIndex.get(step.turnIndex) : undefined) ??
          turnOutputs[providerRespSeq];
        if (matched) map.set(step.id, matched);
        providerRespSeq += 1;
      }
    }
    return map;
  }, [activeTrace, transcript]);

  const payloadSummary = useMemo<PayloadSummaryData>(() => {
    const exchanges = payloads?.found ? payloads.exchanges : [];
    const effectiveMode: "raw" | "redacted" =
      payloads?.mode === "raw" || exchanges.some((ex) => ex.mode === "raw") ? "raw" : "redacted";
    let totalRedacted = 0;
    const usageCountBySha = new Map<string, number>();
    const orderedShas: string[] = [];
    for (const ex of exchanges) {
      if (typeof ex.redactedCount === "number" && ex.redactedCount > 0) {
        totalRedacted += ex.redactedCount;
      }
      if (ex.systemPromptSha) {
        if (!usageCountBySha.has(ex.systemPromptSha)) {
          orderedShas.push(ex.systemPromptSha);
        }
        usageCountBySha.set(ex.systemPromptSha, (usageCountBySha.get(ex.systemPromptSha) ?? 0) + 1);
      }
    }
    const sysMap = payloads?.systemPrompts ?? {};
    for (const key of Object.keys(sysMap)) {
      const ref = sysMap[key];
      if (ref && typeof ref.redactedCount === "number" && ref.redactedCount > 0) {
        totalRedacted += ref.redactedCount;
      }
      if (!usageCountBySha.has(key)) orderedShas.push(key);
    }
    const systemPromptEntries: Array<{ ref: TraceLlmSystemPromptRef; usageCount: number }> = [];
    for (const sha of orderedShas) {
      const ref = sysMap[sha];
      if (!ref) continue;
      systemPromptEntries.push({ ref, usageCount: usageCountBySha.get(sha) ?? 0 });
    }
    return { exchanges, effectiveMode, totalRedacted, systemPromptEntries };
  }, [payloads]);

  const exchangeByStepId = useMemo(() => {
    const map = new Map<string, { exchange: TraceLlmExchange; callIndex: number }>();
    if (!activeTrace || !payloads?.found || payloads.exchanges.length === 0) {
      return map;
    }
    const byRecordId = new Map<string, { exchange: TraceLlmExchange; callIndex: number }>();
    const bySpanId = new Map<string, { exchange: TraceLlmExchange; callIndex: number }>();
    const byTurnIndex = new Map<number, { exchange: TraceLlmExchange; callIndex: number }>();
    payloads.exchanges.forEach((exchange, callIndex) => {
      const entry = { exchange, callIndex };
      if (exchange.recordId) byRecordId.set(exchange.recordId, entry);
      if (exchange.spanId && !bySpanId.has(exchange.spanId)) bySpanId.set(exchange.spanId, entry);
      if (typeof exchange.turnIndex === "number" && !byTurnIndex.has(exchange.turnIndex)) {
        byTurnIndex.set(exchange.turnIndex, entry);
      }
    });

    let turnEndSeq = 0;
    let providerRespSeq = 0;
    for (const step of activeTrace.steps) {
      if (step.event === "turn_end") {
        const matched =
          (step.llmPayloadRecordId ? byRecordId.get(step.llmPayloadRecordId) : undefined) ??
          (step.spanId ? bySpanId.get(step.spanId) : undefined) ??
          (typeof step.turnIndex === "number" ? byTurnIndex.get(step.turnIndex) : undefined) ??
          (payloads.exchanges[turnEndSeq]
            ? { exchange: payloads.exchanges[turnEndSeq], callIndex: turnEndSeq }
            : undefined);
        if (matched) map.set(step.id, matched);
        turnEndSeq += 1;
      } else if (
        step.event === "provider_response" ||
        step.event === "after_provider_response" ||
        step.event === "llm_response"
      ) {
        const matched =
          (step.llmPayloadRecordId ? byRecordId.get(step.llmPayloadRecordId) : undefined) ??
          (step.spanId ? bySpanId.get(step.spanId) : undefined) ??
          (typeof step.turnIndex === "number" ? byTurnIndex.get(step.turnIndex) : undefined) ??
          (payloads.exchanges[providerRespSeq]
            ? { exchange: payloads.exchanges[providerRespSeq], callIndex: providerRespSeq }
            : undefined);
        if (matched) map.set(step.id, matched);
        providerRespSeq += 1;
      }
    }
    return map;
  }, [activeTrace, payloads]);

  const regressions = casesOverride ?? data?.regressions ?? [];

  const resolveFullPromptFor = (trace: TraceRunSummary): string => {
    if (
      activeTrace &&
      traceKeyOf(trace) === traceKeyOf(activeTrace) &&
      transcript?.userPrompt?.trim()
    ) {
      return transcript.userPrompt;
    }
    return trace.objective;
  };

  const openReplayFor = (trace: TraceRunSummary, customPrompt?: string) => {
    setSelectedTraceId(traceKeyOf(trace));
    setReplayTarget(lockTargetFromTrace(trace, cwd));
    setReplayPrompt(customPrompt ?? resolveFullPromptFor(trace));
    if (!replayModelKey && models[0]) {
      setReplayModelKey(`${models[0].provider}::${models[0].id}`);
    }
    setReplayError(null);
    setReplayOpen(true);
  };

  const handleReplaySavedCase = (item: TraceRegressionCase) => {
    const resolved = resolveSavedCaseReplayTarget(item, traces, cwd);
    if (resolved.matchedTrace) {
      setSelectedTraceId(traceKeyOf(resolved.matchedTrace));
    }
    setReplayTarget(resolved.target);
    setReplayPrompt(resolved.prompt);
    if (!replayModelKey && models[0]) {
      setReplayModelKey(`${models[0].provider}::${models[0].id}`);
    }
    setReplayError(null);
    setReplayOpen(true);
  };

  const openSaveCaseFor = (trace: TraceRunSummary) => {
    const fullPrompt = resolveFullPromptFor(trace);
    const titleBase = fullPrompt.replace(/\s+/g, " ").trim();
    setSaveCaseTarget(lockTargetFromTrace(trace, cwd));
    setCaseName((titleBase || trace.objective).slice(0, 64));
    setCasePrompt(fullPrompt);
    setCaseNotes(trace.failureSummary ?? "");
    setCaseError(null);
    setSaveCaseOpen(true);
  };

  const handleRunDeepAiAnalysis = async () => {
    if (!activeTrace || deepAiLoading) return;
    const traceCwd = activeTrace.projectCwd || cwd;
    if (!traceCwd) return;
    const api = getDesktopClient();
    if (typeof api.observabilityTraceAnalyze !== "function") return;
    const traceId = traceKeyOf(activeTrace);
    const targetKey = `${traceCwd}::${traceId}`;
    setDeepAiLoading(true);
    setDeepAiError(null);
    try {
      const res = await api.observabilityTraceAnalyze({
        cwd: traceCwd,
        traceId,
        deepAi: true
      });
      analysisCacheRef.current.set(targetKey, res);
      if (activeAnalysisKeyRef.current === targetKey) {
        setAnalysis(res);
      }
    } catch (err) {
      if (activeAnalysisKeyRef.current === targetKey) {
        setDeepAiError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (activeAnalysisKeyRef.current === targetKey) {
        setDeepAiLoading(false);
      }
    }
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
    setSnapshotLoadingByCaseId((prev) => ({ ...prev, [item.id]: true }));
    setSnapshotErrorByCaseId((prev) => ({ ...prev, [item.id]: null }));
    try {
      const snap = await api.observabilityRegressionSnapshotGet({
        cwd: targetCaseCwd,
        caseId: item.id
      });
      setSnapshotDataByCaseId((prev) => ({ ...prev, [item.id]: snap }));
    } catch (err) {
      setSnapshotErrorByCaseId((prev) => ({
        ...prev,
        [item.id]: err instanceof Error ? err.message : String(err)
      }));
    } finally {
      setSnapshotLoadingByCaseId((prev) => ({ ...prev, [item.id]: false }));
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
      setReplayResult(res);
      if (!res.ok && res.error) setReplayError(res.error);
      if (res.newTraceId && baselineTraceId && res.newTraceId !== baselineTraceId) {
        setCompareTraceId(res.newTraceId);
      }
      await onRefresh();
    } catch (err) {
      setReplayError(err instanceof Error ? err.message : String(err));
    } finally {
      setReplaying(false);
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
      if ((data?.projectCount ?? 1) > 1) {
        await onRefresh();
      } else {
        setCasesOverride(updated);
      }
      setSaveCaseOpen(false);
      setSaveCaseTarget(null);
    } catch (err) {
      setCaseError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingCase(false);
    }
  };

  const handleDeleteCase = async (id: string, projectCwd?: string) => {
    const targetCaseCwd = projectCwd || cwd;
    if (!targetCaseCwd) return;
    try {
      const updated = await getDesktopClient().observabilityRegressionDelete({ cwd: targetCaseCwd, id });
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

  const m = data?.metrics;
  const cacheRatePct =
    m && m.usage.inputTokens + m.usage.cacheReadTokens > 0
      ? Math.round((m.usage.cacheReadTokens / (m.usage.inputTokens + m.usage.cacheReadTokens)) * 100)
      : null;

  const issueCount = useMemo(() => traces.filter((item) => item.status !== "ok").length, [traces]);
  const slowCount = useMemo(
    () => traces.filter((item) => item.slowToolCalls > 0 || item.durationMs >= 1000).length,
    [traces]
  );

  return (
    <div data-testid="obs-traces-panel" className="space-y-5">
      {error && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-4 py-2.5 text-[12.5px] text-[var(--status-danger)]"
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      )}

      {/* 顶部实时遥测 KPI 卡片 */}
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
          onClick={() => onOpenOtlpForTrace(activeTrace?.traceId ?? "")}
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

      {/* 主工作区：左历史 Trace 列表 + 右逐步时间线与重跑对比 */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* 左侧历史 Trace 列表 */}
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
              onChange={(e) => setSearchQuery(e.target.value)}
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
                onClick={() => setFilterKind(pill.id)}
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
                const showProjectTag = (data?.projectCount ?? 1) > 1 && Boolean(item.projectName);
                return (
                  <div
                    key={itemKey}
                    data-testid={`obs-trace-row-${itemKey}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedTraceId(itemKey)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedTraceId(itemKey);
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
                            setCompareTraceId(isCompareTarget ? null : itemKey);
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
                    onClick={() => setVisibleCount((prev) => prev + 80)}
                    className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    {ot("obs.traces.showMore", { count: filteredTraces.length - visibleCount })}
                  </button>
                  <button
                    type="button"
                    data-testid="obs-traces-show-all"
                    onClick={() => setVisibleCount(filteredTraces.length)}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    {ot("obs.traces.showAll")}
                  </button>
                </div>
              )}
            </div>
          )}
        </section>

        {/* 右侧 Trace 详情、重跑回归、Diff 与 Span 时间线 */}
        <section className="space-y-4 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 lg:col-span-8">
          {!activeTrace ? (
            <div className="flex h-full min-h-[320px] flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] text-center text-[13px] text-[var(--text-muted)]">
              <Activity className="mb-2.5 h-8 w-8 opacity-50" />
              <p>{ot("obs.traces.selectHint")}</p>
            </div>
          ) : (
            <>
              {/* 顶部摘要与操作按钮 */}
              <div className="space-y-3 border-b border-[var(--border-subtle)] pb-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-full border px-2 py-0.5 font-mono text-[10.5px] font-semibold ${statusTone(activeTrace.status)}`}
                      >
                        {ot(`obs.status.${activeTrace.status}`)}
                      </span>
                      <h3 className="min-w-0 truncate text-[15px] font-semibold text-[var(--text-primary)]">
                        {activeTrace.objective}
                      </h3>
                    </div>
                    <div className="tabular-nums mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-[11px] text-[var(--text-muted)]">
                      <button
                        type="button"
                        onClick={() => void handleCopyTraceId(activeTrace.traceId)}
                        className="inline-flex items-center gap-1 rounded bg-[var(--bg-canvas)] px-1.5 py-0.5 hover:text-[var(--text-primary)]"
                      >
                        <span>trace:{activeTrace.traceId.slice(0, 14)}</span>
                        {copiedTraceId ? (
                          <Check className="h-3 w-3 text-[var(--status-ok)]" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </button>
                      {(activeTrace.provider || activeTrace.model) && (
                        <span>
                          {[activeTrace.provider, activeTrace.model].filter(Boolean).join(" / ")}
                        </span>
                      )}
                      <span>{formatShortTime(activeTrace.startedAt)}</span>
                      <span>· {formatDuration(activeTrace.durationMs)}</span>
                      <span>· {formatTokens(activeTrace.usage.totalTokens)} tok</span>
                      <span>· {formatCost(activeTrace.costUsd)}</span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="obs-replay-open-btn"
                      onClick={() => openReplayFor(activeTrace)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                    >
                      <Play className="h-3.5 w-3.5" />
                      <span>{ot("obs.replay.openBtn")}</span>
                    </button>
                    <button
                      type="button"
                      data-testid="obs-save-case-open-btn"
                      onClick={() => openSaveCaseFor(activeTrace)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    >
                      <BookmarkPlus className="h-3.5 w-3.5" />
                      <span>{ot("obs.cases.saveBtn")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenOtlpForTrace(traceKeyOf(activeTrace), activeTrace.projectCwd)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    >
                      <Radio className="h-3.5 w-3.5" />
                      <span>{ot("obs.otlp.inspectBtn")}</span>
                    </button>
                    {activeTrace.sessionId && sessionById.has(activeTrace.sessionId) && (
                      <button
                        type="button"
                        onClick={() => handleOpenSession(activeTrace.sessionId!)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        <span>{ot("obs.traces.openSession")}</span>
                      </button>
                    )}
                  </div>
                </div>

                {activeTrace.failureSummary && (
                  <div className="flex items-start gap-2 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 break-all font-mono">{activeTrace.failureSummary}</span>
                  </div>
                )}

                {/* 快速选择对比目标 Trace */}
                {traces.length > 1 && (
                  <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                    <GitCompare className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <span className="text-[var(--text-muted)]">{ot("obs.diff.selectLabel")}</span>
                    <EquaxisSelect
                      size="sm"
                      mono
                      ariaLabel={ot("obs.diff.selectLabel")}
                      value={compareTraceId ?? ""}
                      onChange={(next) => setCompareTraceId(next || null)}
                      className="max-w-xs"
                      options={[
                        { value: "", label: ot("obs.diff.noneOption") },
                        ...traces
                          .filter((item) => traceKeyOf(item) !== traceKeyOf(activeTrace))
                          .map((item) => ({
                            value: traceKeyOf(item),
                            label: `[${ot(`obs.status.${item.status}`)}] ${item.objective.slice(0, 36)} (${item.model || item.traceId.slice(0, 8)})`
                          }))
                      ]}
                    />
                    {compareTraceId && (
                      <button
                        type="button"
                        onClick={() => setCompareTraceId(null)}
                        className="rounded px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        {t("common.clear")}
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* 切换模型重跑表单 */}
              {replayOpen && (
                <form
                  onSubmit={(e) => void handleRunReplay(e)}
                  data-testid="obs-replay-form"
                  className="space-y-3 rounded-xl border border-[var(--accent-primary)]/40 bg-[var(--bg-canvas)] p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
                      <Play className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                      <span>{ot("obs.replay.panelTitle")}</span>
                      {replayTarget?.label && (
                        <span
                          data-testid="obs-replay-locked-project"
                          title={replayTarget.cwd}
                          className="max-w-[200px] truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10.5px] font-normal text-[var(--text-secondary)]"
                        >
                          {replayTarget.label}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      aria-label={t("common.close")}
                      onClick={() => {
                        setReplayOpen(false);
                        setReplayTarget(null);
                      }}
                      className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                        {ot("obs.replay.targetModel")}
                      </label>
                      <EquaxisSelect
                        size="sm"
                        mono
                        ariaLabel={ot("obs.replay.targetModel")}
                        value={replayModelKey}
                        onChange={(next) => setReplayModelKey(next)}
                        className="w-full"
                        options={[
                          { value: "", label: ot("obs.replay.defaultModelOption") },
                          ...models.map((item) => ({
                            value: `${item.provider}::${item.id}`,
                            label: `${item.provider} / ${item.id}`
                          }))
                        ]}
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                        {ot("obs.replay.permissionMode")}
                      </label>
                      <EquaxisSelect
                        size="sm"
                        mono
                        ariaLabel={ot("obs.replay.permissionMode")}
                        value={replayPermission}
                        onChange={(next) => setReplayPermission(next as PermissionMode)}
                        className="w-full"
                        options={[
                          { value: "plan", label: `plan (${ot("obs.replay.permPlanHint")})` },
                          { value: "dontAsk", label: `dontAsk (${ot("obs.replay.permDontAskHint")})` },
                          { value: "default", label: `default (${ot("obs.replay.permDefaultHint")})` }
                        ]}
                      />
                    </div>
                  </div>

                  <div>
                    <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                      {ot("obs.replay.promptLabel")}
                    </label>
                    <textarea
                      rows={3}
                      value={replayPrompt}
                      onChange={(e) => setReplayPrompt(e.target.value)}
                      placeholder={ot("obs.replay.promptPlaceholder")}
                      className="w-full resize-y rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] p-2.5 text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                  </div>

                  {replayError && (
                    <div className="rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]">
                      {replayError}
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-[var(--text-muted)]">{ot("obs.replay.safetyHint")}</span>
                    <button
                      type="submit"
                      disabled={replaying || !replayPrompt.trim()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                    >
                      {replaying ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                      <span>{replaying ? ot("obs.replay.runningBtn") : ot("obs.replay.runBtn")}</span>
                    </button>
                  </div>
                </form>
              )}

              {/* 转为回归用例表单 */}
              {saveCaseOpen && (
                <form
                  onSubmit={(e) => void handleSaveCase(e)}
                  data-testid="obs-save-case-form"
                  className="space-y-3 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                        {ot("obs.cases.formTitle")}
                      </span>
                      {saveCaseTarget?.label && (
                        <span
                          data-testid="obs-save-locked-project"
                          title={saveCaseTarget.cwd}
                          className="max-w-[200px] truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]"
                        >
                          {saveCaseTarget.label}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      aria-label={t("common.close")}
                      onClick={() => {
                        setSaveCaseOpen(false);
                        setSaveCaseTarget(null);
                      }}
                      className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <input
                      value={caseName}
                      onChange={(e) => setCaseName(e.target.value)}
                      placeholder={ot("obs.cases.namePlaceholder")}
                      className="h-8.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    <input
                      value={caseNotes}
                      onChange={(e) => setCaseNotes(e.target.value)}
                      placeholder={ot("obs.cases.notesPlaceholder")}
                      className="h-8.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                  </div>
                  <textarea
                    rows={2}
                    value={casePrompt}
                    onChange={(e) => setCasePrompt(e.target.value)}
                    placeholder={ot("obs.replay.promptPlaceholder")}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] p-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                  />
                  {caseError && <p className="text-[11.5px] text-[var(--status-danger)]">{caseError}</p>}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] text-[var(--text-muted)]">
                      {ot("obs.cases.saveSnapshotHint")}
                    </span>
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setSaveCaseOpen(false);
                          setSaveCaseTarget(null);
                        }}
                        className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[12px] text-[var(--text-secondary)]"
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="submit"
                        disabled={savingCase}
                        className="rounded-lg bg-[var(--accent-primary)] px-3.5 py-1 text-[12px] font-medium text-[var(--accent-ink)] disabled:opacity-50"
                      >
                        {savingCase ? t("common.loading") : t("common.save")}
                      </button>
                    </div>
                  </div>
                </form>
              )}

              <TraceAnalysisSection
                activeDiff={activeDiff}
                analysis={analysis}
                analysisLoading={analysisLoading}
                analysisError={analysisError}
                deepAiLoading={deepAiLoading}
                deepAiError={deepAiError}
                onRunDeepAiAnalysis={() => void handleRunDeepAiAnalysis()}
                onExpandFindingSteps={handleExpandFindingSteps}
                ot={ot}
                t={t}
              />

              <TracePayloadAndTranscriptSection
                activeTrace={activeTrace}
                transcript={transcript}
                transcriptLoading={transcriptLoading}
                showFullTurns={showFullTurns}
                setShowFullTurns={setShowFullTurns}
                payloads={payloads}
                payloadsLoading={payloadsLoading}
                payloadsOpen={payloadsOpen}
                setPayloadsOpen={setPayloadsOpen}
                payloadSummary={payloadSummary}
                expandedExchangeIds={expandedExchangeIds}
                setExpandedExchangeIds={setExpandedExchangeIds}
                showFullContextByExchange={showFullContextByExchange}
                setShowFullContextByExchange={setShowFullContextByExchange}
                onOpenPrivacyTab={handleOpenPrivacyTab}
                ot={ot}
                t={t}
              />

              <TraceStepTimelineSection
                activeTrace={activeTrace}
                visibleSteps={visibleSteps}
                showAllSteps={showAllSteps}
                setShowAllSteps={setShowAllSteps}
                maxStepDurationMs={maxStepDurationMs}
                expandedStepIds={expandedStepIds}
                setExpandedStepIds={setExpandedStepIds}
                showFullContextByStep={showFullContextByStep}
                setShowFullContextByStep={setShowFullContextByStep}
                exchangeByStepId={exchangeByStepId}
                turnOutputByStepId={turnOutputByStepId}
                transcript={transcript}
                ot={ot}
              />

            </>
          )}
        </section>
      </div>

      <TraceSavedCasesAndBenchSection
        regressions={regressions}
        expandedSnapshots={expandedSnapshots}
        snapshotDataByCaseId={snapshotDataByCaseId}
        snapshotLoadingByCaseId={snapshotLoadingByCaseId}
        snapshotErrorByCaseId={snapshotErrorByCaseId}
        onToggleCaseSnapshot={(item) => void handleToggleCaseSnapshot(item)}
        onDeleteCase={(id, projectCwd) => void handleDeleteCase(id, projectCwd)}
        onReplaySavedCase={handleReplaySavedCase}
        benchSnapshot={benchSnapshot}
        benchLoading={benchLoading}
        benchError={benchError}
        onLoadBench={(runLive) => void loadBench(runLive)}
        ot={ot}
        t={t}
      />

    </div>
  );
};
