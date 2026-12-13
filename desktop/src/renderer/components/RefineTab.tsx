import React, { useEffect, useMemo, useState } from "react";
import { AlertCircle, Check, ClipboardCheck, RefreshCw, RotateCcw, X } from "lucide-react";
import type { RefineProposal } from "../../shared/protocol";
import { getDesktopClient } from "../lib/client";
import { useT } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";

const button =
  "inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[13px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50";

type Action = "refineApprove" | "refineReject" | "refineRollback";
type StatusFilter = "all" | RefineProposal["status"];

const STATUS_FILTERS: readonly StatusFilter[] = ["all", "pending", "applied", "rejected", "rolled_back"];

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

export function RefineTab({ cwd, refreshing }: { cwd: string; refreshing: boolean }) {
  const t = useT(useDesktopStore((s) => s.locale));
  const [rows, setRows] = useState<RefineProposal[]>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [reloadEpoch, setReloadEpoch] = useState(0);
  const [confirmation, setConfirmation] = useState<{ id: string; action: Action }>();

  useEffect(() => {
    if (!cwd || refreshing || busy) return;
    let cancelled = false;
    setLoading(true);
    void getDesktopClient()
      .refineList({ cwd })
      .then((result) => {
        if (!cancelled) {
          setRows(result);
          setError("");
        }
      })
      .catch((err) => {
        if (!cancelled) setError(String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cwd, refreshing, busy, reloadEpoch]);

  async function review(id: string, action: Action) {
    setBusy(true);
    setError("");
    setConfirmation(undefined);
    try {
      const result = await getDesktopClient()[action]({ cwd, id });
      setRows(result.proposals);
      if (result.conflict) setError(t("sx.refine.conflict"));
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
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
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[13px] text-[var(--text-secondary)]">{t("sx.refine.hint")}</p>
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

      {visibleRows.map((row) => {
        const diffStats = countDiffLines(row.diff);
        return (
          <article
            key={row.id}
            className="min-w-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
          >
            <header className="flex flex-wrap items-center gap-3">
              <span
                className={`rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium ${statusBadgeClass(row.status)}`}
              >
                {t(`sx.refine.${row.status}`)}
              </span>
              <strong className="min-w-0 flex-1 break-all font-mono text-[14px]">{row.target}</strong>
              <span className="inline-flex items-center gap-1.5 font-mono text-[11.5px] tabular-nums">
                <span className="text-[var(--status-ok)]">+{diffStats.added}</span>
                <span className="text-[var(--status-danger)]">-{diffStats.removed}</span>
              </span>
              <time className="text-[12px] text-[var(--text-secondary)]">
                {new Date(row.createdAt).toLocaleString()}
              </time>
            </header>

            {row.reason && (
              <p className="mt-3 whitespace-pre-wrap break-words text-[13.5px] leading-relaxed text-[var(--text-secondary)]">
                {row.reason}
              </p>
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
                    disabled={busy}
                    className={button}
                    onClick={() => void review(row.id, "refineReject")}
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
                    className={button}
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
    </section>
  );
}
