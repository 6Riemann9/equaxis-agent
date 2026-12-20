import { useEffect, useRef, useState } from "react";
import type {
  TraceAnalysisResult,
  TraceLlmPayloadsResult,
  TraceRunSummary,
  TraceTranscriptResult
} from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { traceKeyOf } from "../trace-regression-helpers";

export const TRACE_TRANSCRIPT_CACHE_MAX = 24;
export const TRACE_PAYLOADS_CACHE_MAX = 16;
export const TRACE_ANALYSIS_CACHE_MAX = 24;

function getLruCacheEntry<T>(cache: Map<string, T>, key: string): T | undefined {
  if (!cache.has(key)) return undefined;
  const value = cache.get(key)!;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function setLruCacheEntry<T>(cache: Map<string, T>, key: string, value: T, maxSize: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, value);
  while (cache.size > maxSize) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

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
  const inFlightAnalysisKeysRef = useRef<Set<string>>(new Set());
  const cacheEpochRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    cacheEpochRef.current += 1;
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
    const cached = getLruCacheEntry(transcriptCacheRef.current, cacheKey);
    if (cached) {
      setTranscript(cached);
      setTranscriptLoading(false);
      return;
    }
    let cancelled = false;
    const reqCacheEpoch = cacheEpochRef.current;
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
        if (cancelled || !mountedRef.current || cacheEpochRef.current !== reqCacheEpoch) return;
        setLruCacheEntry(transcriptCacheRef.current, cacheKey, res, TRACE_TRANSCRIPT_CACHE_MAX);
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
    const cached = getLruCacheEntry(payloadsCacheRef.current, cacheKey);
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
    const reqCacheEpoch = cacheEpochRef.current;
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
        if (cancelled || !mountedRef.current || cacheEpochRef.current !== reqCacheEpoch) return;
        setLruCacheEntry(payloadsCacheRef.current, cacheKey, res, TRACE_PAYLOADS_CACHE_MAX);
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
    setDeepAiError(null);
    if (!activeTrace) {
      activeAnalysisKeyRef.current = "";
      setDeepAiLoading(false);
      setAnalysis(null);
      setAnalysisLoading(false);
      setAnalysisError(null);
      return;
    }
    const traceCwd = activeTrace.projectCwd || cwd;
    if (!traceCwd) {
      activeAnalysisKeyRef.current = "";
      setDeepAiLoading(false);
      setAnalysis(null);
      setAnalysisLoading(false);
      setAnalysisError(null);
      return;
    }
    const traceId = traceKeyOf(activeTrace);
    const cacheKey = `${traceCwd}::${traceId}`;
    activeAnalysisKeyRef.current = cacheKey;
    setDeepAiLoading(inFlightAnalysisKeysRef.current.has(cacheKey));
    const cached = getLruCacheEntry(analysisCacheRef.current, cacheKey);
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
    const reqCacheEpoch = cacheEpochRef.current;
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
        if (cancelled || !mountedRef.current || cacheEpochRef.current !== reqCacheEpoch) return;
        if (!analysisCacheRef.current.has(cacheKey)) {
          setLruCacheEntry(analysisCacheRef.current, cacheKey, res, TRACE_ANALYSIS_CACHE_MAX);
          setAnalysis(res);
        }
      })
      .catch((err) => {
        if (!cancelled && mountedRef.current) {
          setAnalysisError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled && mountedRef.current) setAnalysisLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeTrace, cwd, generatedAt]);

  const handleRunDeepAiAnalysis = async () => {
    if (!activeTrace) return;
    const traceCwd = activeTrace.projectCwd || cwd;
    if (!traceCwd) return;
    const api = getDesktopClient();
    if (typeof api.observabilityTraceAnalyze !== "function") return;
    const traceId = traceKeyOf(activeTrace);
    const targetKey = `${traceCwd}::${traceId}`;
    if (deepAiLoading || inFlightAnalysisKeysRef.current.has(targetKey)) return;
    const reqCacheEpoch = cacheEpochRef.current;
    inFlightAnalysisKeysRef.current.add(targetKey);
    setDeepAiLoading(true);
    setDeepAiError(null);
    try {
      const res = await api.observabilityTraceAnalyze({
        cwd: traceCwd,
        traceId,
        deepAi: true
      });
      if (cacheEpochRef.current === reqCacheEpoch) {
        setLruCacheEntry(analysisCacheRef.current, targetKey, res, TRACE_ANALYSIS_CACHE_MAX);
      }
      if (
        mountedRef.current &&
        cacheEpochRef.current === reqCacheEpoch &&
        activeAnalysisKeyRef.current === targetKey
      ) {
        setAnalysis(res);
      }
    } catch (err) {
      if (
        mountedRef.current &&
        cacheEpochRef.current === reqCacheEpoch &&
        activeAnalysisKeyRef.current === targetKey
      ) {
        setDeepAiError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      inFlightAnalysisKeysRef.current.delete(targetKey);
      if (mountedRef.current && activeAnalysisKeyRef.current === targetKey) {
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
