import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Edit3,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  TrendingDown,
  TrendingUp,
  X
} from "lucide-react";
import type {
  RefineProposal,
  RsiRecommendation,
  RsiScanReport,
  SkillCandidateItem,
  RetiredSkillItem
} from "../../shared/protocol";
import { getDesktopClient } from "../lib/client";
import { useT } from "../lib/i18n";
import { isImeComposingKeyEvent } from "../lib/useImeSafeEnter";
import { useDesktopStore } from "../store/useDesktopStore";

const button =
  "inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[13px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50";

const smallBtn =
  "inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50";

type Action = "refineApprove" | "refineReject" | "refineRollback";
type StatusFilter = "all" | RefineProposal["status"];

const STATUS_FILTERS: readonly StatusFilter[] = ["all", "pending", "applied", "rejected", "rolled_back"];

function emitRefineUpdated(cwd: string, pendingCount: number): void {
  if (typeof window !== "undefined" && typeof CustomEvent === "function") {
    window.dispatchEvent(new CustomEvent("equaxis:refine-updated", { detail: { cwd, pendingCount } }));
  }
}

function statusBadgeClass(status: RefineProposal["status"]): string {
  switch (status) {
    case "pending":
      return "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    case "applied":
      return "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
    case "rejected":
      return "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
    case "rolled_back":
      return "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]";
  }
}

function severityTone(sev: "low" | "medium" | "high"): string {
  if (sev === "high") return "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
  if (sev === "medium") return "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
  return "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]";
}

function outcomeTone(verdict: string): string {
  if (verdict === "improved") return "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
  if (verdict === "degraded") return "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
  if (verdict === "neutral") return "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]";
  return "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)]";
}

/** 统计 unified diff 中实际增删行数量（忽略 +++/--- 头） */
function countDiffLines(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed };
}

interface EditDraftState {
  id: string;
  kind: RefineProposal["kind"];
  title: string;
  reason: string;
  humanNotes: string;
  content: string;
  valueJson: string;
}

export function RefineTab({
  cwd,
  refreshing,
  onPendingCountChange
}: {
  cwd: string;
  refreshing: boolean;
  onPendingCountChange?: (count: number) => void;
}) {
  const t = useT(useDesktopStore((s) => s.locale));
  const [rows, setRows] = useState<RefineProposal[]>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [reloadEpoch, setReloadEpoch] = useState(0);
  const [confirmation, setConfirmation] = useState<{ id: string; action: Action }>();

  // RSI 巡检状态
  const [scanReport, setScanReport] = useState<RsiScanReport | null>(null);
  const [scanning, setScanning] = useState(false);
  const [draftedIds, setDraftedIds] = useState<Record<string, boolean>>({});

  // 人类在线协同编辑与驳回批注
  const [editDraft, setEditDraft] = useState<EditDraftState | null>(null);
  const [rejectDraft, setRejectDraft] = useState<{ id: string; note: string } | null>(null);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);

  // 技能候选与退役治理
  const [skillCandidates, setSkillCandidates] = useState<SkillCandidateItem[]>([]);
  const [retiredSkills, setRetiredSkills] = useState<RetiredSkillItem[]>([]);
  const [skillBusyId, setSkillBusyId] = useState<string | null>(null);

  const reqSeqRef = useRef(0);
  const scanSeqRef = useRef(0);
  const activeCwdRef = useRef(cwd);
  activeCwdRef.current = cwd;

  const syncRows = useCallback(
    (next: RefineProposal[]) => {
      setRows(next);
      const pending = next.filter((r) => r.status === "pending").length;
      onPendingCountChange?.(pending);
      emitRefineUpdated(activeCwdRef.current, pending);
    },
    [onPendingCountChange]
  );

  // 切项目时重置视图局部状态并递增请求世代号防乱序覆写
  useEffect(() => {
    reqSeqRef.current += 1;
    scanSeqRef.current += 1;
    setScanReport(null);
    setDraftedIds({});
    setEditDraft(null);
    setRejectDraft(null);
    setConfirmation(undefined);
    setError("");
  }, [cwd]);

  // 加载提案列表与技能候选列表
  useEffect(() => {
    if (!cwd || refreshing) return;
    const targetCwd = cwd;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    const client = getDesktopClient();
    void Promise.allSettled([
      client.refineList({ cwd: targetCwd }),
      client.skillsCandidatesList({ cwd: targetCwd })
    ])
      .then(([proposalsRes, skillsRes]) => {
        if (reqSeqRef.current !== seq || activeCwdRef.current !== targetCwd) return;
        if (proposalsRes.status === "fulfilled") {
          syncRows(proposalsRes.value);
          setError("");
        } else {
          setError(String(proposalsRes.reason));
        }
        if (skillsRes.status === "fulfilled") {
          setSkillCandidates(skillsRes.value.candidates ?? []);
          setRetiredSkills(skillsRes.value.retired ?? []);
        }
      })
      .finally(() => {
        if (reqSeqRef.current === seq && activeCwdRef.current === targetCwd) {
          setLoading(false);
        }
      });
  }, [cwd, refreshing, reloadEpoch, syncRows]);

  async function runScan() {
    if (!cwd || scanning) return;
    const targetCwd = cwd;
    const seq = ++scanSeqRef.current;
    setScanning(true);
    setError("");
    try {
      const report = await getDesktopClient().refineScan({ cwd: targetCwd });
      if (scanSeqRef.current !== seq || activeCwdRef.current !== targetCwd) return;
      setScanReport(report);
      // 同步刷新提案与技能候选列表（evaluateAppliedProposals 可能更新了 outcome）
      setReloadEpoch((n) => n + 1);
    } catch (err) {
      if (scanSeqRef.current === seq && activeCwdRef.current === targetCwd) {
        setError(String(err));
      }
    } finally {
      if (scanSeqRef.current === seq && activeCwdRef.current === targetCwd) {
        setScanning(false);
      }
    }
  }

  async function draftFromRecommendation(rec: RsiRecommendation) {
    if (!cwd || busy || draftedIds[rec.id]) return;
    const targetCwd = cwd;
    setBusy(true);
    setError("");
    try {
      const res = await getDesktopClient().refineCreate({
        cwd: targetCwd,
        ...rec.draft
      });
      if (activeCwdRef.current !== targetCwd) return;
      syncRows(res.proposals);
      setDraftedIds((prev) => ({ ...prev, [rec.id]: true }));
    } catch (err) {
      if (activeCwdRef.current === targetCwd) setError(String(err));
    } finally {
      if (activeCwdRef.current === targetCwd) setBusy(false);
    }
  }

  async function review(id: string, action: Action, humanNotes?: string) {
    if (!cwd) return;
    const targetCwd = cwd;
    setBusy(true);
    setError("");
    setConfirmation(undefined);
    setRejectDraft(null);
    try {
      const result = await getDesktopClient()[action](
        humanNotes !== undefined ? { cwd: targetCwd, id, humanNotes } : { cwd: targetCwd, id }
      );
      if (activeCwdRef.current !== targetCwd) return;
      syncRows(result.proposals);
      if (result.conflict) setError(t("sx.refine.conflict"));
    } catch (err) {
      if (activeCwdRef.current === targetCwd) setError(String(err));
    } finally {
      if (activeCwdRef.current === targetCwd) setBusy(false);
    }
  }

  async function runVerify(id: string) {
    if (!cwd || verifyingId) return;
    const targetCwd = cwd;
    setVerifyingId(id);
    setError("");
    try {
      const res = await getDesktopClient().refineVerify({ cwd: targetCwd, id });
      if (activeCwdRef.current !== targetCwd) return;
      syncRows(res.proposals);
    } catch (err) {
      if (activeCwdRef.current === targetCwd) setError(String(err));
    } finally {
      if (activeCwdRef.current === targetCwd) setVerifyingId(null);
    }
  }

  async function openCoEdit(row: RefineProposal) {
    if (!cwd || busy) return;
    const targetCwd = cwd;
    setBusy(true);
    setError("");
    try {
      const detail = await getDesktopClient().refineGet({ cwd: targetCwd, id: row.id });
      if (activeCwdRef.current !== targetCwd) return;
      if (!detail) {
        setError("Proposal not found");
        return;
      }
      setEditDraft({
        id: detail.id,
        kind: detail.kind,
        title: detail.title ?? "",
        reason: detail.reason ?? "",
        humanNotes: detail.humanNotes ?? "",
        content: detail.content ?? "",
        valueJson: detail.value !== undefined ? JSON.stringify(detail.value) : ""
      });
    } catch (err) {
      if (activeCwdRef.current === targetCwd) setError(String(err));
    } finally {
      if (activeCwdRef.current === targetCwd) setBusy(false);
    }
  }

  async function saveCoEdit() {
    if (!cwd || !editDraft || busy) return;
    const targetCwd = cwd;
    setBusy(true);
    setError("");
    try {
      let parsedValue: boolean | number | number[] | undefined;
      if (editDraft.kind === "config") {
        parsedValue = JSON.parse(editDraft.valueJson) as boolean | number | number[];
      }
      const res = await getDesktopClient().refineEdit({
        cwd: targetCwd,
        id: editDraft.id,
        title: editDraft.title,
        reason: editDraft.reason,
        humanNotes: editDraft.humanNotes,
        ...(editDraft.kind === "config" ? { value: parsedValue } : { content: editDraft.content })
      });
      if (activeCwdRef.current !== targetCwd) return;
      syncRows(res.proposals);
      setEditDraft(null);
    } catch (err) {
      if (activeCwdRef.current === targetCwd) setError(String(err));
    } finally {
      if (activeCwdRef.current === targetCwd) setBusy(false);
    }
  }

  async function handleSkillReview(id: string, action: "approve" | "reject" | "rollback") {
    if (!cwd || skillBusyId) return;
    const targetCwd = cwd;
    setSkillBusyId(id);
    setError("");
    try {
      const res = await getDesktopClient().skillsCandidateReview({ cwd: targetCwd, id, action });
      if (activeCwdRef.current !== targetCwd) return;
      setSkillCandidates(res.candidates ?? []);
      setRetiredSkills(res.retired ?? []);
    } catch (err) {
      if (activeCwdRef.current === targetCwd) setError(String(err));
    } finally {
      if (activeCwdRef.current === targetCwd) setSkillBusyId(null);
    }
  }

  const counts = useMemo(() => {
    const list = rows ?? [];
    const map: Record<StatusFilter, number> = {
      all: list.length,
      pending: 0,
      applied: 0,
      rejected: 0,
      rolled_back: 0
    };
    for (const r of list) map[r.status] += 1;
    return map;
  }, [rows]);

  const visibleRows = useMemo(() => {
    const list = rows ?? [];
    return statusFilter === "all" ? list : list.filter((r) => r.status === statusFilter);
  }, [rows, statusFilter]);

  return (
    <section data-testid="refine-tab" className="space-y-4 text-[var(--text-primary)]">
      {/* 顶部引导与核心动作栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 text-[13px] text-[var(--text-secondary)]">{t("sx.refine.hint")}</p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="rsi-scan-btn"
            disabled={!cwd || scanning || busy}
            onClick={() => void runScan()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[13px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-50"
          >
            <Sparkles size={14} className={scanning ? "animate-pulse" : ""} />
            <span>{scanning ? t("sx.refine.scanning") : t("sx.refine.scanBtn")}</span>
          </button>
          <button
            type="button"
            disabled={!cwd || busy || loading}
            onClick={() => setReloadEpoch((n) => n + 1)}
            aria-label={t("sx.refine.refresh")}
            className={button}
          >
            <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
            <span>{t("sx.refine.refresh")}</span>
          </button>
        </div>
      </div>

      {/* RSI 巡检 KPI 与洞察面板 */}
      {scanReport && (
        <div data-testid="rsi-scan-report" className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2">
              <div className="text-[11px] text-[var(--text-muted)]">{t("sx.refine.kpiFriction")}</div>
              <div className="mt-0.5 flex items-baseline gap-2 font-mono text-[16px] font-semibold tabular-nums">
                <span>{scanReport.summary.frictionClusters}</span>
                {scanReport.summary.highSeverityClusters > 0 && (
                  <span className="text-[11px] font-medium text-[var(--status-danger)]">
                    {t("sx.refine.kpiHigh", { count: scanReport.summary.highSeverityClusters })}
                  </span>
                )}
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2">
              <div className="text-[11px] text-[var(--text-muted)]">{t("sx.refine.kpiPolicyRouting")}</div>
              <div className="mt-0.5 font-mono text-[16px] font-semibold tabular-nums">
                {scanReport.summary.policyHotspots} / {scanReport.summary.routingSuggestions}
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2">
              <div className="text-[11px] text-[var(--text-muted)]">{t("sx.refine.kpiMemorySkills")}</div>
              <div className="mt-0.5 font-mono text-[16px] font-semibold tabular-nums">
                {scanReport.summary.driftedMemories} / {scanReport.summary.pendingSkillCandidates}
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2">
              <div className="text-[11px] text-[var(--text-muted)]">{t("sx.refine.kpiOutcomes")}</div>
              <div className="mt-0.5 font-mono text-[12px] font-medium tabular-nums text-[var(--text-secondary)]">
                {t("sx.refine.kpiOutcomeDetail", {
                  improved: scanReport.summary.improvedProposals,
                  degraded: scanReport.summary.degradedProposals
                })}
              </div>
            </div>
          </div>

          {scanReport.recommendations.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                {t("sx.refine.recommendationsTitle", { count: scanReport.recommendations.length })}
              </h3>
              <div className="space-y-2">
                {scanReport.recommendations.map((rec) => {
                  const isDrafted = Boolean(draftedIds[rec.id]);
                  return (
                    <div
                      key={rec.id}
                      className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-medium ${severityTone(rec.severity)}`}>
                            {rec.severity}
                          </span>
                          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                            {t(`sx.refine.source.${rec.source}` as const)}
                          </span>
                          <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">{rec.title}</span>
                        </div>
                        <p className="text-[12px] leading-relaxed text-[var(--text-secondary)]">{rec.summary}</p>
                      </div>
                      <button
                        type="button"
                        disabled={busy || isDrafted}
                        onClick={() => void draftFromRecommendation(rec)}
                        className={`shrink-0 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition-colors disabled:opacity-60 ${
                          isDrafted
                            ? "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                            : "border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] text-[var(--accent-primary)] hover:bg-[var(--accent-primary)] hover:text-[var(--accent-ink)]"
                        }`}
                      >
                        {isDrafted ? t("sx.refine.drafted") : t("sx.refine.draftProposal")}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {scanReport.routingSuggestions.length > 0 && (
            <div className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3">
              <div className="text-[12px] font-semibold text-[var(--text-primary)]">{t("sx.refine.routingTitle")}</div>
              {scanReport.routingSuggestions.map((s, idx) => (
                <div key={`${s.modelSlot}-${idx}`} className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-secondary)]">
                  <span className="font-mono">
                    [{s.modelSlot}] {s.currentModel} → <strong className="text-[var(--accent-primary)]">{s.recommendedModel}</strong>
                  </span>
                  <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">{s.reason}</span>
                </div>
              ))}
            </div>
          )}

          {scanReport.policyHotspots.length > 0 && (
            <div className="space-y-1.5 rounded-lg border border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)]/35 p-3">
              <div className="text-[12px] font-semibold text-[var(--status-warn)]">
                {t("sx.refine.policyTitle", { count: scanReport.policyHotspots.length })}
              </div>
              {scanReport.policyHotspots.slice(0, 4).map((h, idx) => (
                <div key={`${h.ruleId}-${idx}`} className="text-[11.5px] text-[var(--text-secondary)]">
                  <span className="font-mono font-medium text-[var(--text-primary)]">{h.ruleId}</span>: {h.rationale}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 状态过滤胶囊 */}
      {rows && rows.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {STATUS_FILTERS.map((key) => {
            const count = counts[key];
            const active = statusFilter === key;
            if (key !== "all" && !active && count === 0) return null;
            return (
              <button
                key={key}
                type="button"
                aria-pressed={active}
                onClick={() => setStatusFilter(key)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                  active
                    ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] font-medium text-[var(--accent-primary)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                }`}
              >
                <span>{t(`sx.refine.${key}`)}</span>
                <span className="font-mono text-[10.5px] tabular-nums opacity-80">{count}</span>
              </button>
            );
          })}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3 py-2 text-[13px] text-[var(--status-danger)]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      )}

      {!rows?.length && !error && (
        <div className="rounded-xl border border-dashed border-[var(--border-strong)] p-10 text-center text-[var(--text-secondary)]">
          <ClipboardCheck className="mx-auto mb-3 h-6 w-6 text-[var(--text-muted)]" />
          <span>{t(!rows && cwd ? "sx.review.loading" : "sx.refine.empty")}</span>
        </div>
      )}

      {rows && rows.length > 0 && visibleRows.length === 0 && (
        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-8 text-center text-[13px] text-[var(--text-muted)]">
          {t("sx.refine.emptyFilter")}
        </div>
      )}

      {/* 提案审查卡片流 */}
      {visibleRows.map((row) => {
        const diffStats = countDiffLines(row.diff);
        const isEditing = editDraft?.id === row.id;
        const isRejecting = rejectDraft?.id === row.id;
        const traceCount = row.evidence?.traceIds?.length ?? 0;
        const clusterCount = row.evidence?.clusterId ? 1 : 0;
        const verdict = row.outcome?.verdict;
        const verificationPassed = row.verification?.status === "passed";
        const verificationFailed = row.verification?.status === "failed";
        const verificationChecks = row.verification?.checks ?? [];
        return (
          <article
            key={row.id}
            className="min-w-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
          >
            <header className="flex flex-wrap items-center gap-2">
              <span className={`rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium ${statusBadgeClass(row.status)}`}>
                {t(`sx.refine.${row.status}`)}
              </span>
              <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                {row.kind}
              </span>
              {row.source && (
                <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                  {t(`sx.refine.source.${row.source}` as const)}
                </span>
              )}
              <strong className="min-w-0 flex-1 break-all font-mono text-[13.5px]">
                {row.title ? `${row.title} · ${row.target}` : row.target}
              </strong>
              <span className="inline-flex items-center gap-1.5 font-mono text-[11.5px] tabular-nums">
                <span className="text-[var(--status-ok)]">+{diffStats.added}</span>
                <span className="text-[var(--status-danger)]">-{diffStats.removed}</span>
              </span>
              <time className="text-[12px] text-[var(--text-secondary)]">
                {new Date(row.createdAt).toLocaleString()}
              </time>
            </header>

            {/* 证据血缘、校验结论与生效前后归因条 */}
            {(traceCount > 0 || clusterCount > 0 || row.verification || row.outcome) && (
              <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11px]">
                {traceCount > 0 && (
                  <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 font-mono text-[var(--text-secondary)]">
                    {t("sx.refine.evidenceTraces", { count: traceCount })}
                  </span>
                )}
                {clusterCount > 0 && (
                  <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 font-mono text-[var(--text-secondary)]">
                    {t("sx.refine.evidenceClusters", { count: clusterCount })}
                  </span>
                )}
                {row.verification && row.verification.status !== "unverified" && (
                  <span
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium ${
                      verificationPassed
                        ? "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                        : "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                    }`}
                  >
                    {verificationPassed ? <CheckCircle2 size={12} /> : <AlertTriangle size={12} />}
                    <span>{t(verificationPassed ? "sx.refine.verifyPassed" : "sx.refine.verifyFailed")}</span>
                  </span>
                )}
                {verdict && (
                  <span className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium ${outcomeTone(verdict)}`}>
                    {verdict === "improved" ? (
                      <TrendingUp size={12} />
                    ) : verdict === "degraded" ? (
                      <TrendingDown size={12} />
                    ) : null}
                    <span>{t(`sx.refine.outcome.${verdict}` as const)}</span>
                    {row.outcome &&
                      typeof row.outcome.before?.toolSuccessRate === "number" &&
                      typeof row.outcome.after?.toolSuccessRate === "number" && (
                        <span className="ml-1 font-mono text-[10.5px] tabular-nums opacity-85">
                          {t("sx.refine.outcomeDetail", {
                            before: `${Math.round(row.outcome.before.toolSuccessRate * 100)}%`,
                            after: `${Math.round(row.outcome.after.toolSuccessRate * 100)}%`
                          })}
                        </span>
                      )}
                  </span>
                )}
              </div>
            )}

            {row.reason && (
              <p className="mt-2.5 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-[var(--text-secondary)]">
                {row.reason}
              </p>
            )}

            {row.humanNotes && (
              <div className="mt-2 flex items-start gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)]">
                <MessageSquare size={13} className="mt-0.5 shrink-0 text-[var(--accent-primary)]" />
                <span>
                  <strong className="text-[var(--text-primary)]">{t("sx.refine.humanNotesLabel")}: </strong>
                  {row.humanNotes}
                </span>
              </div>
            )}

            {verificationFailed && verificationChecks.length > 0 && (
              <ul className="mt-2 space-y-1 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)]/50 px-3 py-2 text-[11.5px] text-[var(--status-danger)]">
                {verificationChecks
                  .filter((c) => !c.ok)
                  .map((c, idx) => (
                    <li key={`${c.name}-${idx}`} className="font-mono">
                      [{c.name}] {c.detail}
                    </li>
                  ))}
              </ul>
            )}

            {/* 人类在线协同编辑区 */}
            {isEditing && editDraft && (
              <div data-testid="refine-coedit-form" className="mt-3 space-y-2.5 rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--bg-canvas)] p-3">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label className="block space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                    <span>{t("sx.refine.editTitleLabel")}</span>
                    <input
                      value={editDraft.title}
                      onChange={(e) => setEditDraft({ ...editDraft, title: e.target.value })}
                      className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
                    />
                  </label>
                  <label className="block space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                    <span>{t("sx.refine.editNotesLabel")}</span>
                    <input
                      value={editDraft.humanNotes}
                      onChange={(e) => setEditDraft({ ...editDraft, humanNotes: e.target.value })}
                      className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
                    />
                  </label>
                </div>
                <label className="block space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                  <span>{t("sx.refine.editReasonLabel")}</span>
                  <input
                    value={editDraft.reason}
                    onChange={(e) => setEditDraft({ ...editDraft, reason: e.target.value })}
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
                  />
                </label>
                {editDraft.kind === "config" ? (
                  <label className="block space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                    <span>{t("sx.refine.editValueLabel")}</span>
                    <input
                      value={editDraft.valueJson}
                      onChange={(e) => setEditDraft({ ...editDraft, valueJson: e.target.value })}
                      className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 py-1.5 font-mono text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
                    />
                  </label>
                ) : (
                  <label className="block space-y-1 text-[11.5px] text-[var(--text-secondary)]">
                    <span>{t("sx.refine.editContentLabel")}</span>
                    <textarea
                      rows={8}
                      value={editDraft.content}
                      onChange={(e) => setEditDraft({ ...editDraft, content: e.target.value })}
                      className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] p-2.5 font-mono text-[12px] leading-5 text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
                    />
                  </label>
                )}
                <div className="flex justify-end gap-2">
                  <button type="button" disabled={busy} className={smallBtn} onClick={() => setEditDraft(null)}>
                    {t("sx.review.cancel")}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    data-testid="refine-coedit-save"
                    onClick={() => void saveCoEdit()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                  >
                    {t("sx.refine.editSave")}
                  </button>
                </div>
              </div>
            )}

            {/* 带批注驳回输入框 */}
            {isRejecting && rejectDraft && (
              <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--bg-canvas)] p-2.5">
                <input
                  value={rejectDraft.note}
                  onChange={(e) => setRejectDraft({ ...rejectDraft, note: e.target.value })}
                  onKeyDown={(e) => {
                    if (isImeComposingKeyEvent(e)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void review(row.id, "refineReject", rejectDraft.note.trim());
                    } else if (e.key === "Escape") {
                      setRejectDraft(null);
                    }
                  }}
                  placeholder={t("sx.refine.rejectNotePlaceholder")}
                  className="min-w-[200px] flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
                />
                <button type="button" disabled={busy} className={smallBtn} onClick={() => setRejectDraft(null)}>
                  {t("sx.review.cancel")}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void review(row.id, "refineReject", rejectDraft.note.trim())}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2.5 py-1 text-[12px] font-medium text-[var(--status-danger)] hover:bg-[var(--status-danger)]/15 disabled:opacity-50"
                >
                  {t("sx.refine.rejectConfirm")}
                </button>
              </div>
            )}

            <details open={row.status === "pending"} className="mt-3">
              <summary className="cursor-pointer select-none text-[13px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                {t("sx.refine.diff")}
              </summary>
              <pre className="mt-2 max-h-96 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] py-2 font-mono text-[12.5px] leading-5">
                {row.diff.split("\n").map((line, index) => {
                  const isAdd = line.startsWith("+") && !line.startsWith("+++");
                  const isDel = line.startsWith("-") && !line.startsWith("---");
                  const isHunk = line.startsWith("@@");
                  const lineClass = isAdd
                    ? "bg-[var(--status-ok-soft)]/60 text-[var(--status-ok)]"
                    : isDel
                      ? "bg-[var(--status-danger-soft)]/60 text-[var(--status-danger)]"
                      : isHunk
                        ? "bg-[var(--accent-soft)]/50 text-[var(--accent-primary)]"
                        : "text-[var(--text-secondary)]";
                  return (
                    <span key={index} className={`block px-3 ${lineClass}`}>
                      {line || " "}
                    </span>
                  );
                })}
              </pre>
            </details>

            <footer className="mt-3 flex flex-wrap items-center justify-end gap-2">
              {confirmation?.id === row.id ? (
                <>
                  <span className="mr-auto text-[13px] text-[var(--text-secondary)]">
                    {t(confirmation.action === "refineRollback" ? "sx.refine.undoHint" : "sx.refine.applyHint")}
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    className={button}
                    onClick={() => setConfirmation(undefined)}
                  >
                    {t("sx.review.cancel")}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    data-testid="refine-confirm"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[13px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                    onClick={() => void review(row.id, confirmation.action)}
                  >
                    {t("sx.review.confirm")}
                  </button>
                </>
              ) : row.status === "pending" ? (
                <>
                  <button
                    type="button"
                    disabled={busy || verifyingId === row.id}
                    className={smallBtn}
                    onClick={() => void runVerify(row.id)}
                  >
                    <ShieldCheck size={14} />
                    <span>{verifyingId === row.id ? t("sx.refine.verifying") : t("sx.refine.verifyBtn")}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    className={smallBtn}
                    onClick={() => void openCoEdit(row)}
                  >
                    <Edit3 size={14} />
                    <span>{t("sx.refine.editBtn")}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    className={button}
                    onClick={() => setRejectDraft(isRejecting ? null : { id: row.id, note: "" })}
                  >
                    <X size={15} />
                    <span>{t("sx.refine.reject")}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    data-testid="refine-approve"
                    className={`${button} border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] font-medium text-[var(--accent-primary)]`}
                    onClick={() => setConfirmation({ id: row.id, action: "refineApprove" })}
                  >
                    <Check size={15} />
                    <span>{t("sx.refine.approve")}</span>
                  </button>
                </>
              ) : (
                row.status === "applied" && (
                  <button
                    type="button"
                    disabled={busy}
                    data-testid="refine-rollback"
                    className={`${button} ${
                      verdict === "degraded"
                        ? "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] font-medium text-[var(--status-danger)]"
                        : ""
                    }`}
                    onClick={() => setConfirmation({ id: row.id, action: "refineRollback" })}
                  >
                    <RotateCcw size={15} />
                    <span>{t("sx.refine.undo")}</span>
                  </button>
                )
              )}
            </footer>
          </article>
        );
      })}

      {/* 技能候选与退役治理区 */}
      <div
        data-testid="rsi-skills-governance"
        className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-[var(--accent-primary)]" />
            <h3 className="text-[14px] font-semibold text-[var(--text-primary)]">
              {t("sx.refine.skillsSectionTitle")}
            </h3>
          </div>
          <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
            <span>{t("sx.refine.skillsPendingCount", { count: skillCandidates.length })}</span>
            <span>·</span>
            <span>{t("sx.refine.skillsRetiredCount", { count: retiredSkills.length })}</span>
          </div>
        </div>

        {skillCandidates.length === 0 ? (
          <p className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-4 text-center text-[12px] text-[var(--text-muted)]">
            {t("sx.refine.skillsEmpty")}
          </p>
        ) : (
          <div className="space-y-2.5">
            {skillCandidates.map((cand) => {
              const isBusy = skillBusyId === cand.id;
              return (
                <div
                  key={cand.id}
                  className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                        {cand.skillName}
                      </span>
                      <span className="rounded-full border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-2 py-0.5 font-mono text-[10px] text-[var(--status-warn)]">
                        {cand.status}
                      </span>
                      <span className="font-mono text-[10.5px] tabular-nums text-[var(--text-muted)]">
                        {t("sx.refine.skillEvidenceCount", { count: cand.evidence.length })}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleSkillReview(cand.id, "reject")}
                        className={smallBtn}
                      >
                        <X size={13} />
                        <span>{t("sx.refine.skillReject")}</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleSkillReview(cand.id, "approve")}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--status-ok)] hover:bg-[var(--status-ok)]/15 disabled:opacity-50"
                      >
                        <Check size={13} />
                        <span>{t("sx.refine.skillApprove")}</span>
                      </button>
                    </div>
                  </div>
                  {cand.description && (
                    <p className="text-[12px] text-[var(--text-secondary)]">{cand.description}</p>
                  )}
                  {cand.contentPreview && (
                    <pre className="max-h-36 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      {cand.contentPreview}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {retiredSkills.length > 0 && (
          <details className="pt-1">
            <summary className="cursor-pointer select-none text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
              {t("sx.refine.skillRetiredTitle")} ({retiredSkills.length})
            </summary>
            <div className="mt-2 space-y-1.5">
              {retiredSkills.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-3 py-1.5 text-[11.5px]"
                >
                  <span className="font-mono font-medium text-[var(--text-primary)]">{item.skillName}</span>
                  <span className="text-[var(--text-muted)]">{item.reason}</span>
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
    </section>
  );
}
