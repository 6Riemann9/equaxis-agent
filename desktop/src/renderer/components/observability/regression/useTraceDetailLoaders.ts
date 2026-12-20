import { useEffect, useRef, useState } from "react";
import type {
  TraceAnalysisResult,
  TraceLlmPayloadsResult,
  TraceRunSummary,
  TraceTranscriptResult
} from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { traceKeyOf } from "../trace-regression-helpers";

export interface UseTraceDetailLoadersParams {
  cwd: string;
  generatedAt: string | undefined;
  activeTrace: TraceRunSummary | null;
  initialPayloads?: TraceLlmPayloadsResult | null;
}

export function useTraceDetailLoaders({
  cwd,
  generatedAt,
  activeTrace,
  initialPayloads
}: UseTraceDetailLoadersParams) {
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

  useEffect(() => {
    transcriptCacheRef.current.clear();
    payloadsCacheRef.current.clear();
    analysisCacheRef.current.clear();
  }, [generatedAt, cwd]);

  useEffect(() => {
    setTranscript(null);
    setPayloads(null);
    setAnalysis(null);
    setAnalysisError(null);
    setDeepAiError(null);
  }, [cwd]);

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
  }, [activeTrace, cwd, generatedAt]);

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
  }, [activeTrace, cwd, generatedAt]);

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
  }, [activeTrace, cwd, generatedAt]);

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

  return {
    transcript,
    transcriptLoading,
    showFullTurns,
    setShowFullTurns,
    payloads,
    payloadsLoading,
    payloadsOpen,
    setPayloadsOpen,
    expandedExchangeIds,
    setExpandedExchangeIds,
    showFullContextByExchange,
    setShowFullContextByExchange,
    showFullContextByStep,
    setShowFullContextByStep,
    analysis,
    analysisLoading,
    analysisError,
    deepAiLoading,
    deepAiError,
    handleRunDeepAiAnalysis
  };
}
