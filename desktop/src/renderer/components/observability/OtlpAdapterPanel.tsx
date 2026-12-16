import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Code2,
  Info,
  Loader2,
  Lock,
  Plus,
  Radio,
  Save,
  Send,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Zap
} from "lucide-react";
import type {
  LocalLlmIoMode,
  ObservabilityPersistMinLevel,
  OtlpConfigSnapshot,
  OtlpExportActionResult,
  TraceRunSummary
} from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import { EquaxisSelect } from "../ui/EquaxisSelect";
import { useObsT } from "./obs-copy";

function sameCwd(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  return (
    a.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() ===
    b.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  );
}

export interface OtlpAdapterPanelProps {
  cwd: string;
  traces: TraceRunSummary[];
  initialTraceId?: string;
  onConfigSaved?: () => void;
}

export const OtlpAdapterPanel: React.FC<OtlpAdapterPanelProps> = ({
  cwd,
  traces,
  initialTraceId,
  onConfigSaved
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const t = useT(locale);
  const ot = useObsT(locale);

  const [snapshot, setSnapshot] = useState<OtlpConfigSnapshot | null>(null);
  const [loadedCwd, setLoadedCwd] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [scope, setScope] = useState<"global" | "project">("global");
  const [localContentLink, setLocalContentLink] = useState(true);
  const [captureLocalLlmIo, setCaptureLocalLlmIo] = useState<LocalLlmIoMode>("redacted");
  const [persistMinLevel, setPersistMinLevel] = useState<ObservabilityPersistMinLevel>("info");
  const [capturePrompts, setCapturePrompts] = useState(false);
  const [captureResponses, setCaptureResponses] = useState(false);
  const [captureTools, setCaptureTools] = useState(false);
  const [captureThinking, setCaptureThinking] = useState(false);
  const [maxContentBytes, setMaxContentBytes] = useState("16384");
  const [enabled, setEnabled] = useState(false);
  const [endpoint, setEndpoint] = useState("");
  const [tracesEndpoint, setTracesEndpoint] = useState("");
  const [serviceName, setServiceName] = useState("equaxis-agent");
  const [flushIntervalMs, setFlushIntervalMs] = useState("5000");
  const [maxBatchSize, setMaxBatchSize] = useState("32");
  const [timeoutMs, setTimeoutMs] = useState("5000");
  const [existingHeaderKeys, setExistingHeaderKeys] = useState<string[]>([]);
  const [removedHeaderKeys, setRemovedHeaderKeys] = useState<string[]>([]);
  const [pendingHeaders, setPendingHeaders] = useState<Array<{ key: string; value: string }>>([]);
  const [newHeaderKey, setNewHeaderKey] = useState("");
  const [newHeaderValue, setNewHeaderValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedBanner, setSavedBanner] = useState(false);

  const [selectedTraceId, setSelectedTraceId] = useState(initialTraceId ?? "");
  const [exportBusyMode, setExportBusyMode] = useState<"preview" | "test" | "push" | null>(null);
  const [exportResult, setExportResult] = useState<OtlpExportActionResult | null>(null);

  const activeCwdRef = useRef(cwd);
  activeCwdRef.current = cwd;
  const initialTraceIdRef = useRef(initialTraceId);
  initialTraceIdRef.current = initialTraceId;
  const loadConfigReqSeqRef = useRef(0);
  const saveConfigReqSeqRef = useRef(0);
  const exportReqSeqRef = useRef(0);

  useEffect(() => {
    exportReqSeqRef.current += 1;
    setExportBusyMode(null);
    setSelectedTraceId(initialTraceId ?? "");
    setExportResult(null);
  }, [initialTraceId]);

  useEffect(() => {
    activeCwdRef.current = cwd;
    loadConfigReqSeqRef.current += 1;
    saveConfigReqSeqRef.current += 1;
    exportReqSeqRef.current += 1;
    setSnapshot(null);
    setLoadedCwd("");
    setLoading(Boolean(cwd));
    setLocalContentLink(true);
    setCaptureLocalLlmIo("redacted");
    setPersistMinLevel("info");
    setCapturePrompts(false);
    setCaptureResponses(false);
    setCaptureTools(false);
    setCaptureThinking(false);
    setMaxContentBytes("16384");
    setEnabled(false);
    setEndpoint("");
    setTracesEndpoint("");
    setServiceName("equaxis-agent");
    setFlushIntervalMs("5000");
    setMaxBatchSize("32");
    setTimeoutMs("5000");
    setExistingHeaderKeys([]);
    setRemovedHeaderKeys([]);
    setPendingHeaders([]);
    setNewHeaderKey("");
    setNewHeaderValue("");
    setSelectedTraceId(initialTraceIdRef.current ?? "");
    setExportResult(null);
    setExportBusyMode(null);
    setSaving(false);
    setSavedBanner(false);
    setError(null);
  }, [cwd]);

  const hydrateEditable = useCallback((snap: OtlpConfigSnapshot, targetScope: "global" | "project") => {
    const src = targetScope === "project" ? snap.projectEditable : snap.globalEditable;
    setLocalContentLink(src.localContentLink ?? true);
    setCaptureLocalLlmIo(src.captureLocalLlmIo ?? "redacted");
    setPersistMinLevel(src.persistMinLevel ?? "info");
    setCapturePrompts(Boolean(src.capturePrompts));
    setCaptureResponses(Boolean(src.captureResponses));
    setCaptureTools(Boolean(src.captureTools));
    setCaptureThinking(Boolean(src.captureThinking));
    setMaxContentBytes(String(src.maxContentBytes ?? 16384));
    setEnabled(src.enabled);
    setEndpoint(src.endpoint);
    setTracesEndpoint(src.tracesEndpoint);
    setServiceName(src.serviceName || "equaxis-agent");
    setFlushIntervalMs(String(src.flushIntervalMs));
    setMaxBatchSize(String(src.maxBatchSize));
    setTimeoutMs(String(src.timeoutMs));
    setExistingHeaderKeys(src.headerKeys);
    setRemovedHeaderKeys([]);
    setPendingHeaders([]);
  }, []);

  const loadConfig = useCallback(async () => {
    if (!cwd) {
      setSnapshot(null);
      setLoadedCwd("");
      setLoading(false);
      return;
    }
    const reqCwd = cwd;
    const reqSeq = ++loadConfigReqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const snap = await getDesktopClient().observabilityOtlpConfigGet({ cwd: reqCwd });
      if (activeCwdRef.current !== reqCwd || loadConfigReqSeqRef.current !== reqSeq) return;
      setSnapshot(snap);
      setLoadedCwd(reqCwd);
      hydrateEditable(snap, scope);
    } catch (err) {
      if (activeCwdRef.current !== reqCwd || loadConfigReqSeqRef.current !== reqSeq) return;
      setSnapshot(null);
      setLoadedCwd("");
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (activeCwdRef.current === reqCwd && loadConfigReqSeqRef.current === reqSeq) {
        setLoading(false);
      }
    }
  }, [cwd, hydrateEditable, scope]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const configReady = Boolean(cwd && snapshot && loadedCwd === cwd && !loading);

  const scopedTraces = useMemo(
    () =>
      cwd
        ? traces.filter((tr) => !tr.projectCwd || sameCwd(tr.projectCwd, cwd))
        : [],
    [cwd, traces]
  );

  const effectiveSelectedTraceId = useMemo(() => {
    if (!cwd) return "";
    const candidate = selectedTraceId.trim();
    if (candidate) {
      if (traces.length > 0) {
        const inScoped = scopedTraces.some(
          (tr) => tr.runId === candidate || tr.traceId === candidate
        );
        if (inScoped) return candidate;
        return scopedTraces[0]?.runId || scopedTraces[0]?.traceId || "";
      }
      return candidate;
    }
    return scopedTraces[0]?.runId || scopedTraces[0]?.traceId || "";
  }, [cwd, scopedTraces, selectedTraceId, traces]);

  const handleScopeChange = (nextScope: "global" | "project") => {
    setScope(nextScope);
    if (snapshot) hydrateEditable(snapshot, nextScope);
    setSavedBanner(false);
  };

  const handleAddHeader = () => {
    const k = newHeaderKey.trim();
    const v = newHeaderValue.trim();
    if (!k || !v) return;
    setPendingHeaders((prev) => [...prev.filter((item) => item.key !== k), { key: k, value: v }]);
    setRemovedHeaderKeys((prev) => prev.filter((item) => item !== k));
    setNewHeaderKey("");
    setNewHeaderValue("");
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cwd || saving || !configReady) return;
    const reqCwd = cwd;
    const reqSeq = ++saveConfigReqSeqRef.current;
    setSaving(true);
    setError(null);
    setSavedBanner(false);
    try {
      const upsertHeaders: Record<string, string> = {};
      for (const pair of pendingHeaders) {
        upsertHeaders[pair.key] = pair.value;
      }
      const rawMaxBytes = Math.round(Number(maxContentBytes));
      const safeMaxContentBytes = Number.isFinite(rawMaxBytes)
        ? Math.min(65536, Math.max(512, rawMaxBytes))
        : 16384;
      const updated = await getDesktopClient().observabilityOtlpConfigSave({
        cwd: reqCwd,
        scope,
        enabled,
        endpoint: endpoint.trim(),
        tracesEndpoint: tracesEndpoint.trim(),
        serviceName: serviceName.trim() || "equaxis-agent",
        flushIntervalMs: Number(flushIntervalMs) || 5000,
        maxBatchSize: Number(maxBatchSize) || 32,
        timeoutMs: Number(timeoutMs) || 5000,
        localContentLink,
        captureLocalLlmIo,
        persistMinLevel,
        capturePrompts,
        captureResponses,
        captureTools,
        captureThinking,
        maxContentBytes: safeMaxContentBytes,
        ...(Object.keys(upsertHeaders).length > 0 ? { upsertHeaders } : {}),
        ...(removedHeaderKeys.length > 0 ? { removeHeaderKeys: removedHeaderKeys } : {})
      });
      if (activeCwdRef.current !== reqCwd || saveConfigReqSeqRef.current !== reqSeq) return;
      setSnapshot(updated);
      setLoadedCwd(reqCwd);
      hydrateEditable(updated, scope);
      setNewHeaderKey("");
      setNewHeaderValue("");
      setSavedBanner(true);
      onConfigSaved?.();
    } catch (err) {
      if (activeCwdRef.current !== reqCwd || saveConfigReqSeqRef.current !== reqSeq) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (activeCwdRef.current === reqCwd && saveConfigReqSeqRef.current === reqSeq) {
        setSaving(false);
      }
    }
  };

  const runExportAction = async (mode: "preview" | "test" | "push") => {
    if (!cwd || exportBusyMode) return;
    const reqCwd = cwd;
    const reqSeq = ++exportReqSeqRef.current;
    setExportBusyMode(mode);
    setError(null);
    try {
      const targetTraceId = effectiveSelectedTraceId || undefined;
      const res = await getDesktopClient().observabilityOtlpExport({
        cwd: reqCwd,
        mode,
        ...(targetTraceId ? { traceId: targetTraceId } : {})
      });
      if (activeCwdRef.current !== reqCwd || exportReqSeqRef.current !== reqSeq) return;
      setExportResult(res);
    } catch (err) {
      if (activeCwdRef.current !== reqCwd || exportReqSeqRef.current !== reqSeq) return;
      setExportResult({
        ok: false,
        mode,
        active: Boolean(snapshot?.active),
        spanCount: 0,
        exported: 0,
        durationMs: 0,
        error: err instanceof Error ? err.message : String(err)
      });
    } finally {
      if (activeCwdRef.current === reqCwd && exportReqSeqRef.current === reqSeq) {
        setExportBusyMode(null);
      }
    }
  };

  return (
    <div data-testid="obs-otel-panel" className="space-y-5">
      {error && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-4 py-2.5 text-[12.5px] text-[var(--status-danger)]"
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      )}

      {/* 三信号适配状态总览（Traces / Metrics / Audit Logs + 强制脱敏） */}
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
        {(
          [
            {
              key: "traces",
              title: "OTLP Traces (/v1/traces)",
              signal: snapshot?.traces,
              detail: "GenAI SemConv · Span Tree"
            },
            {
              key: "metrics",
              title: "OTLP Metrics (/v1/metrics)",
              signal: snapshot?.metrics,
              detail: "Latency · Tokens · Cost"
            },
            {
              key: "logs",
              title: "OTLP Audit Logs (/v1/logs)",
              signal: snapshot?.logs,
              detail: "Approvals · Policy Decisions"
            }
          ] as const
        ).map((item) => (
          <div
            key={item.key}
            className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-medium text-[var(--text-muted)]">{item.title}</span>
              <span
                className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${
                  item.signal?.enabled
                    ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                    : "bg-[var(--bg-elevated)] text-[var(--text-muted)]"
                }`}
              >
                {item.signal?.enabled ? ot("obs.otlp.badgeActive") : ot("obs.otlp.badgeStandby")}
              </span>
            </div>
            <div className="mt-1.5 truncate font-mono text-[12px] text-[var(--text-primary)]">
              {item.signal?.endpointOrigin || ot("obs.otlp.notConfigured")}
            </div>
            <div className="mt-1 text-[11px] text-[var(--text-muted)]">{item.detail}</div>
          </div>
        ))}

        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11.5px] font-medium text-[var(--text-muted)]">
              {ot("obs.otlp.redactionCard")}
            </span>
            <ShieldCheck className="h-4 w-4 text-[var(--status-ok)]" />
          </div>
          <div className="mt-1.5 font-mono text-[13px] font-semibold text-[var(--status-ok)]">
            {snapshot?.redactionMode ?? "full"} · Zero-Secret
          </div>
          <div className="mt-1 text-[11px] text-[var(--text-muted)]">{ot("obs.otlp.redactionDesc")}</div>
        </div>
      </div>

      {(snapshot?.envOverrideActive || (snapshot?.envSignals?.length ?? 0) > 0) && snapshot && (
        <div className="flex items-start gap-2.5 rounded-xl border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-4 py-3 text-[12px] text-[var(--status-warn)]">
          <Info className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <div className="font-medium">{ot("obs.otlp.envOverrideTitle")}</div>
            <div className="mt-0.5 font-mono text-[11px] opacity-90">
              {snapshot.envSignals.join(", ")}
            </div>
          </div>
        </div>
      )}

      {/* OTLP 配置编辑表单 */}
      <form
        onSubmit={(e) => void handleSave(e)}
        className="space-y-4 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3.5">
          <div>
            <div className="flex items-center gap-2">
              <Radio className="h-4.5 w-4.5 text-[var(--accent-primary)]" />
              <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
                {ot("obs.otlp.configTitle")}
              </h2>
            </div>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
              {scope === "project" ? snapshot?.projectConfigPath : snapshot?.globalConfigPath}
            </p>
          </div>

          <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11.5px]">
            <button
              type="button"
              onClick={() => handleScopeChange("global")}
              className={`rounded-md px-3 py-1 font-medium ${
                scope === "global"
                  ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {ot("obs.otlp.scopeGlobal")}
            </button>
            <button
              type="button"
              onClick={() => handleScopeChange("project")}
              className={`rounded-md px-3 py-1 font-medium ${
                scope === "project"
                  ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {ot("obs.otlp.scopeProject")}
            </button>
          </div>
        </div>

        {loading && !snapshot ? (
          <div className="py-8 text-center text-[12px] text-[var(--text-muted)]">
            <Loader2 className="mr-1.5 inline h-4 w-4 animate-spin" />
            {t("common.loading")}
          </div>
        ) : (
          <>
            {/* 区块 A：本机观测控制（数据留在本机，绝不外发） */}
            <div
              data-testid="obs-privacy-local-section"
              className="space-y-3.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Lock className="h-4 w-4 text-[var(--status-ok)]" />
                  <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                    {ot("obs.privacy.localSectionTitle")}
                  </h3>
                </div>
                <span className="rounded-full border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--status-ok)]">
                  {ot("obs.privacy.localSectionBadge")}
                </span>
              </div>
              <p className="text-[11.5px] text-[var(--text-muted)]">
                {ot("obs.privacy.localSectionDesc")}
              </p>

              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-[var(--text-primary)]">
                    {ot("obs.privacy.localLinkLabel")}
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                    {ot("obs.privacy.localLinkDesc")}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  data-testid="obs-privacy-local-link"
                  aria-checked={localContentLink}
                  aria-label={ot("obs.privacy.localLinkLabel")}
                  onClick={() => setLocalContentLink((prev) => !prev)}
                  className={`relative h-5.5 w-10 shrink-0 rounded-full transition-colors ${
                    localContentLink
                      ? "bg-[var(--accent-primary)]"
                      : "border border-[var(--border-strong)] bg-[var(--bg-elevated)]"
                  }`}
                >
                  <span
                    className={`absolute top-0.5 left-0.5 h-4 w-4 rounded-full transition-transform ${
                      localContentLink
                        ? "translate-x-4.5 bg-[var(--accent-ink)]"
                        : "translate-x-0 bg-[var(--bg-surface)]"
                    }`}
                  />
                </button>
              </div>

              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3">
                <div>
                  <div className="text-[13px] font-medium text-[var(--text-primary)]">
                    {ot("obs.privacy.llmIoModeLabel")}
                  </div>
                  <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                    {ot("obs.privacy.llmIoModeDesc")}
                  </p>
                </div>
                <div
                  role="radiogroup"
                  data-testid="obs-privacy-llm-io-mode"
                  aria-label={ot("obs.privacy.llmIoModeLabel")}
                  className="mt-3 grid grid-cols-1 gap-2.5 md:grid-cols-3"
                >
                  {(
                    [
                      {
                        value: "redacted" as const,
                        title: ot("obs.privacy.llmIoRedactedTitle"),
                        desc: ot("obs.privacy.llmIoRedactedDesc"),
                        badge: ot("obs.privacy.llmIoRecommendedBadge"),
                        tone: "ok" as const
                      },
                      {
                        value: "off" as const,
                        title: ot("obs.privacy.llmIoOffTitle"),
                        desc: ot("obs.privacy.llmIoOffDesc"),
                        badge: ot("obs.privacy.llmIoOffBadge"),
                        tone: "muted" as const
                      },
                      {
                        value: "raw" as const,
                        title: ot("obs.privacy.llmIoRawTitle"),
                        desc: ot("obs.privacy.llmIoRawDesc"),
                        badge: ot("obs.privacy.llmIoRawBadge"),
                        tone: "warn" as const
                      }
                    ] as const
                  ).map((opt) => {
                    const selected = captureLocalLlmIo === opt.value;
                    const cardTone = selected
                      ? opt.tone === "warn"
                        ? "border-[var(--status-warn)]/55 bg-[var(--status-warn-soft)]/35"
                        : opt.tone === "ok"
                          ? "border-[var(--status-ok)]/50 bg-[var(--status-ok-soft)]/30"
                          : "border-[var(--accent-primary)]/45 bg-[var(--accent-soft)]/25"
                      : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 hover:border-[var(--border-strong)]";
                    return (
                      <label
                        key={opt.value}
                        htmlFor={`obs-privacy-llm-io-${opt.value}`}
                        className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition-colors ${cardTone}`}
                      >
                        <input
                          id={`obs-privacy-llm-io-${opt.value}`}
                          type="radio"
                          name="obs-privacy-llm-io-mode"
                          value={opt.value}
                          data-testid={`obs-privacy-llm-io-mode-${opt.value}`}
                          aria-label={opt.title}
                          checked={selected}
                          onChange={() => setCaptureLocalLlmIo(opt.value)}
                          className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent-primary)]"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                              {opt.title}
                            </span>
                            {opt.tone === "warn" ? (
                              <span className="inline-flex items-center gap-1 rounded-full border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-2 py-0.25 text-[10px] font-medium text-[var(--status-warn)]">
                                <ShieldAlert className="h-3 w-3" />
                                <span>{opt.badge}</span>
                              </span>
                            ) : opt.tone === "ok" ? (
                              <span className="inline-flex items-center gap-1 rounded-full border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-2 py-0.25 text-[10px] font-medium text-[var(--status-ok)]">
                                <ShieldCheck className="h-3 w-3" />
                                <span>{opt.badge}</span>
                              </span>
                            ) : (
                              <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.25 text-[10px] text-[var(--text-muted)]">
                                {opt.badge}
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                            {opt.desc}
                          </p>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <span className="block text-[13px] font-medium text-[var(--text-primary)]">
                      {ot("obs.privacy.persistLevelLabel")}
                    </span>
                    <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                      {ot("obs.privacy.persistLevelDesc")}
                    </p>
                  </div>
                  <EquaxisSelect
                    dataTestId="obs-privacy-persist-level"
                    ariaLabel={ot("obs.privacy.persistLevelLabel")}
                    value={persistMinLevel}
                    onChange={(next) => setPersistMinLevel(next as ObservabilityPersistMinLevel)}
                    className="min-w-[260px]"
                    options={[
                      { value: "info", label: ot("obs.privacy.levelInfo") },
                      { value: "debug", label: ot("obs.privacy.levelDebug") },
                      { value: "warn", label: ot("obs.privacy.levelWarn") },
                      { value: "error", label: ot("obs.privacy.levelError") }
                    ]}
                  />
                </div>
              </div>
            </div>

            {/* 区块 B：远端 OTLP 导出内容授权（默认全关 · 强制密钥脱敏） */}
            <div
              data-testid="obs-privacy-remote-section"
              className="space-y-3.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-[var(--accent-primary)]" />
                  <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                    {ot("obs.privacy.remoteSectionTitle")}
                  </h3>
                </div>
                <span className="rounded-full border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--accent-primary)]">
                  {ot("obs.privacy.remoteSectionBadge")}
                </span>
              </div>

              <div className="flex items-start gap-2.5 rounded-xl border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)]/55 px-3.5 py-2.5 text-[11.5px] text-[var(--text-primary)]">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-ok)]" />
                <div>
                  <div className="font-medium text-[var(--status-ok)]">
                    {ot("obs.privacy.remoteBannerTitle")}
                  </div>
                  <div className="mt-0.5 text-[var(--text-secondary)]">
                    {ot("obs.privacy.remoteBannerDesc")}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                {(
                  [
                    {
                      id: "prompts",
                      testId: "obs-otlp-capture-prompts",
                      checked: capturePrompts,
                      onChange: setCapturePrompts,
                      label: ot("obs.privacy.capturePromptsLabel"),
                      desc: ot("obs.privacy.capturePromptsDesc"),
                      highRisk: false
                    },
                    {
                      id: "responses",
                      testId: "obs-otlp-capture-responses",
                      checked: captureResponses,
                      onChange: setCaptureResponses,
                      label: ot("obs.privacy.captureResponsesLabel"),
                      desc: ot("obs.privacy.captureResponsesDesc"),
                      highRisk: false
                    },
                    {
                      id: "tools",
                      testId: "obs-otlp-capture-tools",
                      checked: captureTools,
                      onChange: setCaptureTools,
                      label: ot("obs.privacy.captureToolsLabel"),
                      desc: ot("obs.privacy.captureToolsDesc"),
                      highRisk: true
                    },
                    {
                      id: "thinking",
                      testId: "obs-otlp-capture-thinking",
                      checked: captureThinking,
                      onChange: setCaptureThinking,
                      label: ot("obs.privacy.captureThinkingLabel"),
                      desc: ot("obs.privacy.captureThinkingDesc"),
                      highRisk: false
                    }
                  ] as const
                ).map((item) => (
                  <label
                    key={item.id}
                    htmlFor={`obs-otlp-capture-${item.id}`}
                    className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors ${
                      item.checked
                        ? item.highRisk
                          ? "border-[var(--status-warn)]/50 bg-[var(--status-warn-soft)]/35"
                          : "border-[var(--accent-primary)]/45 bg-[var(--accent-soft)]/25"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]"
                    }`}
                  >
                    <input
                      id={`obs-otlp-capture-${item.id}`}
                      type="checkbox"
                      data-testid={item.testId}
                      aria-label={item.label}
                      checked={item.checked}
                      onChange={(e) => item.onChange(e.target.checked)}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent-primary)]"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                          {item.label}
                        </span>
                        {item.highRisk ? (
                          <span className="inline-flex items-center gap-1 rounded-full border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-2 py-0.25 text-[10px] font-medium text-[var(--status-warn)]">
                            <ShieldAlert className="h-3 w-3" />
                            <span>{ot("obs.privacy.highRiskTag")}</span>
                          </span>
                        ) : (
                          <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.25 text-[10px] text-[var(--text-muted)]">
                            {ot("obs.privacy.safeDefaultTag")}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                        {item.desc}
                      </p>
                    </div>
                  </label>
                ))}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3">
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor="obs-otlp-max-content-bytes-input"
                    className="block text-[12.5px] font-medium text-[var(--text-primary)]"
                  >
                    {ot("obs.privacy.maxContentBytesLabel")}
                  </label>
                  <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                    {ot("obs.privacy.maxContentBytesHint")}
                  </p>
                </div>
                <input
                  id="obs-otlp-max-content-bytes-input"
                  type="number"
                  data-testid="obs-otlp-max-content-bytes"
                  min={512}
                  max={65536}
                  step={512}
                  value={maxContentBytes}
                  onChange={(e) => setMaxContentBytes(e.target.value)}
                  className="tabular-nums h-9 w-32 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 font-mono text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                />
              </div>

              {/* OTLP/HTTP Collector 连接设置 */}
              <div className="space-y-3.5 border-t border-[var(--border-subtle)] pt-3.5">
                <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
                  {ot("obs.privacy.collectorSubTitle")}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3">
                  <div>
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">
                      {ot("obs.otlp.enableLabel")}
                    </div>
                    <div className="text-[11.5px] text-[var(--text-muted)]">{ot("obs.otlp.enableDesc")}</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    data-testid="obs-otlp-enable-switch"
                    aria-checked={enabled}
                    aria-label={ot("obs.otlp.enableLabel")}
                    onClick={() => setEnabled((prev) => !prev)}
                    className={`relative h-5.5 w-10 shrink-0 rounded-full transition-colors ${
                      enabled
                        ? "bg-[var(--accent-primary)]"
                        : "border border-[var(--border-strong)] bg-[var(--bg-elevated)]"
                    }`}
                  >
                    <span
                      className={`absolute top-0.5 left-0.5 h-4 w-4 rounded-full transition-transform ${
                        enabled
                          ? "translate-x-4.5 bg-[var(--accent-ink)]"
                          : "translate-x-0 bg-[var(--bg-surface)]"
                      }`}
                    />
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div>
                    <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                      {ot("obs.otlp.endpointLabel")}
                    </label>
                    <input
                      value={endpoint}
                      onChange={(e) => setEndpoint(e.target.value)}
                      placeholder="http://127.0.0.1:4318"
                      className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 font-mono text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    <p className="mt-1 text-[11px] text-[var(--text-muted)]">{ot("obs.otlp.endpointHint")}</p>
                  </div>

                  <div>
                    <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                      {ot("obs.otlp.tracesEndpointLabel")}
                    </label>
                    <input
                      value={tracesEndpoint}
                      onChange={(e) => setTracesEndpoint(e.target.value)}
                      placeholder="https://collector.example.com/v1/traces"
                      className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 font-mono text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                  </div>

                  <div>
                    <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                      {ot("obs.otlp.serviceNameLabel")}
                    </label>
                    <input
                      value={serviceName}
                      onChange={(e) => setServiceName(e.target.value)}
                      placeholder="equaxis-agent"
                      className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 font-mono text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                  </div>

                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <label className="mb-1.5 block text-[11px] font-medium text-[var(--text-secondary)]">
                        {ot("obs.otlp.flushMs")}
                      </label>
                      <input
                        type="number"
                        min={200}
                        max={300000}
                        value={flushIntervalMs}
                        onChange={(e) => setFlushIntervalMs(e.target.value)}
                        className="tabular-nums h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                      />
                    </div>
                    <div>
                      <label className="mb-1.5 block text-[11px] font-medium text-[var(--text-secondary)]">
                        {ot("obs.otlp.batchSize")}
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={1000}
                        value={maxBatchSize}
                        onChange={(e) => setMaxBatchSize(e.target.value)}
                        className="tabular-nums h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                      />
                    </div>
                    <div>
                      <label className="mb-1.5 block text-[11px] font-medium text-[var(--text-secondary)]">
                        {ot("obs.otlp.timeoutMs")}
                      </label>
                      <input
                        type="number"
                        min={200}
                        max={120000}
                        value={timeoutMs}
                        onChange={(e) => setTimeoutMs(e.target.value)}
                        className="tabular-nums h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                      />
                    </div>
                  </div>
                </div>

                {/* 自定义 Headers（脱敏管理） */}
                <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
                  <div className="text-[12px] font-medium text-[var(--text-secondary)]">
                    {ot("obs.otlp.headersTitle")}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {existingHeaderKeys
                      .filter((k) => !removedHeaderKeys.includes(k))
                      .map((k) => (
                        <span
                          key={k}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)]"
                        >
                          <span>{k}: ••••••</span>
                          <button
                            type="button"
                            aria-label={`${t("common.remove")} ${k}`}
                            onClick={() => setRemovedHeaderKeys((prev) => [...prev, k])}
                            className="text-[var(--text-muted)] hover:text-[var(--status-danger)]"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </span>
                      ))}
                    {pendingHeaders.map((pair) => (
                      <span
                        key={pair.key}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2 py-1 font-mono text-[11px] text-[var(--accent-primary)]"
                      >
                        <span>{pair.key} (new)</span>
                        <button
                          type="button"
                          aria-label={`${t("common.remove")} ${pair.key}`}
                          onClick={() =>
                            setPendingHeaders((prev) => prev.filter((item) => item.key !== pair.key))
                          }
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <input
                      value={newHeaderKey}
                      onChange={(e) => setNewHeaderKey(e.target.value)}
                      placeholder="Authorization"
                      className="h-8 min-w-[140px] flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    <input
                      type="password"
                      value={newHeaderValue}
                      onChange={(e) => setNewHeaderValue(e.target.value)}
                      placeholder="Bearer ..."
                      className="h-8 min-w-[180px] flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    <button
                      type="button"
                      onClick={handleAddHeader}
                      className="inline-flex h-8 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{t("common.add")}</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="min-w-0 flex-1 space-y-0.5">
                {savedBanner ? (
                  <span className="inline-flex items-center gap-1.5 text-[12px] text-[var(--status-ok)]">
                    <Check className="h-4 w-4 shrink-0" />
                    <span>{ot("obs.otlp.savedNotice")}</span>
                  </span>
                ) : (
                  <p className="text-[11.5px] text-[var(--text-muted)]">
                    {ot("obs.privacy.previewVerifyHint")}
                  </p>
                )}
                {snapshot?.telemetryFile && (
                  <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                    {snapshot.telemetryFile}
                  </div>
                )}
              </div>
              <button
                type="submit"
                data-testid="obs-otlp-save-btn"
                disabled={saving || !configReady}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                <span>{ot("obs.otlp.saveBtn")}</span>
              </button>
            </div>
          </>
        )}
      </form>

      {/* OTLP 负载预览与 Collector 联调推送 */}
      <section className="space-y-3.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
              {ot("obs.otlp.toolsTitle")}
            </h3>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">{ot("obs.otlp.toolsDesc")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {scopedTraces.length > 0 && (
              <EquaxisSelect
                size="sm"
                mono
                ariaLabel={ot("obs.otlp.selectTraceLabel")}
                value={effectiveSelectedTraceId}
                onChange={(next) => setSelectedTraceId(next)}
                className="max-w-[260px]"
                options={scopedTraces.map((tr) => ({
                  value: tr.runId ?? tr.traceId,
                  label: `${tr.objective.slice(0, 32)} (${tr.traceId.slice(0, 8)})`
                }))}
              />
            )}
            <button
              type="button"
              data-testid="obs-otlp-preview-btn"
              disabled={exportBusyMode !== null}
              onClick={() => void runExportAction("preview")}
              className="inline-flex h-8.5 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-[12px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              {exportBusyMode === "preview" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Code2 className="h-3.5 w-3.5" />
              )}
              <span>{ot("obs.otlp.previewBtn")}</span>
            </button>
            <button
              type="button"
              data-testid="obs-otlp-test-btn"
              disabled={exportBusyMode !== null}
              onClick={() => void runExportAction("test")}
              className="inline-flex h-8.5 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-[12px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              {exportBusyMode === "test" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Zap className="h-3.5 w-3.5" />
              )}
              <span>{ot("obs.otlp.testBtn")}</span>
            </button>
            <button
              type="button"
              data-testid="obs-otlp-push-btn"
              disabled={exportBusyMode !== null}
              onClick={() => void runExportAction("push")}
              className="inline-flex h-8.5 items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              {exportBusyMode === "push" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5" />
              )}
              <span>{ot("obs.otlp.pushBtn")}</span>
            </button>
          </div>
        </div>

        {exportResult && (
          <div className="space-y-2.5">
            <div
              className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-[12px] ${
                exportResult.ok
                  ? "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                  : "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
              }`}
            >
              <div className="flex items-center gap-2">
                {exportResult.ok ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                ) : (
                  <AlertCircle className="h-4 w-4 shrink-0" />
                )}
                <span className="font-mono">
                  {exportResult.error
                    ? exportResult.error
                    : exportResult.mode === "preview"
                      ? ot("obs.otlp.previewReady", {
                          spans: exportResult.spanCount,
                          redacted: exportResult.redactionStats?.total ?? 0,
                          stripped: exportResult.redactionStats?.stripped ?? 0
                        })
                      : ot("obs.otlp.exportOk", {
                          exported: exportResult.exported,
                          ms: exportResult.durationMs
                        })}
                </span>
              </div>
              {exportResult.tracesUrl && (
                <span className="font-mono text-[11px] opacity-85">{exportResult.tracesUrl}</span>
              )}
            </div>

            {exportResult.payloadPreview && (
              <pre
                data-testid="obs-otlp-payload-preview"
                className="max-h-80 overflow-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]"
              >
                {exportResult.payloadPreview}
              </pre>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
