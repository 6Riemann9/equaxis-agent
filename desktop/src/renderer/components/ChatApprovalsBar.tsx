import React, { useEffect, useRef, useState } from "react";
import { Check, MessageSquareWarning, ShieldAlert, ShieldCheck, X } from "lucide-react";
import { isSameCommandOrSummary } from "@shared/approval-notice";
import type {
  ApprovalDecision,
  ApprovalItem,
  SessionApprovalRuleItem
} from "@shared/protocol";
import { localizeApprovalReason } from "../lib/approval-display";
import { type Locale, type TranslatorFn, useT } from "../lib/i18n";
import { isImeComposingKeyEvent } from "../lib/useImeSafeEnter";
import { AskUserPromptCard } from "./chat/AskUserPromptCard";

function formatApprovalRiskBadge(risk: string | undefined, t: TranslatorFn) {
  const normalized = String(risk ?? "high").trim().toLowerCase();
  switch (normalized) {
    case "blocked":
      return {
        label: t("ccs.approvals.blocked"),
        cls: "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
      };
    case "low":
      return {
        label: t("ccs.approvals.low"),
        cls: "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
      };
    case "medium":
      return {
        label: t("ccs.approvals.medium"),
        cls: "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
      };
    default:
      return {
        label: t("ccs.approvals.high"),
        cls: "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
      };
  }
}

export interface ChatApprovalsBarProps {
  approvals: readonly ApprovalItem[];
  sessionApprovalRules: readonly SessionApprovalRuleItem[];
  locale: Locale;
  widthClass: string;
  onResolveApproval: (id: string, decision: ApprovalDecision, responseValue?: string) => Promise<void>;
  onRevokeSessionRule: (params?: { id?: string }) => Promise<void>;
}

/** 会话线程底部的内联待审批卡片、主动提问卡片与本会话已放行规则条 */
export const ChatApprovalsBar: React.FC<ChatApprovalsBarProps> = ({
  approvals,
  sessionApprovalRules,
  locale,
  widthClass,
  onResolveApproval,
  onRevokeSessionRule
}) => {
  const t = useT(locale);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [steerOpenId, setSteerOpenId] = useState<string | null>(null);
  const [steerNotes, setSteerNotes] = useState<Record<string, string>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pendingIds, setPendingIds] = useState<Record<string, boolean>>({});
  const inFlightIdsRef = useRef<Set<string>>(new Set());

  const hasTimedApprovals = approvals.some((a) => (a.timeoutMs ?? 0) > 0);
  useEffect(() => {
    if (!hasTimedApprovals) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasTimedApprovals]);

  if (approvals.length === 0 && sessionApprovalRules.length === 0) {
    return null;
  }

  const handleResolveClick = async (id: string, decision: ApprovalDecision, responseValue?: string) => {
    if (inFlightIdsRef.current.has(id)) return;
    inFlightIdsRef.current.add(id);
    setPendingIds((prev) => ({ ...prev, [id]: true }));
    try {
      await onResolveApproval(id, decision, responseValue);
      if (steerOpenId === id) setSteerOpenId(null);
    } finally {
      inFlightIdsRef.current.delete(id);
      setPendingIds((prev) => {
        if (!prev[id]) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  };

  const handleRevokeSessionRule = (params?: { id?: string }) => {
    void onRevokeSessionRule(params).catch((err) => {
      console.warn(
        "[ChatApprovalsBar] Failed to revoke session approval rule:",
        err instanceof Error ? err.message : String(err)
      );
    });
  };

  const askUserItems = approvals.filter(
    (item) => item.interactionKind === "ask_user" || item.toolName === "ask_user"
  );
  const securityApprovals = approvals.filter(
    (item) => item.interactionKind !== "ask_user" && item.toolName !== "ask_user"
  );
  const hasSecurityBanner = securityApprovals.length > 0 || sessionApprovalRules.length > 0;

  return (
    <div
      data-testid="inline-approvals-bar"
      className={`max-h-[min(22vh,220px)] shrink-0 space-y-2 overflow-y-auto overscroll-contain border-t px-4 py-2.5 ${
        hasSecurityBanner
          ? "border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)]"
          : "border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60"
      }`}
    >
      {askUserItems.map((item) => (
        <AskUserPromptCard
          key={item.id}
          item={item}
          locale={locale}
          widthClass={widthClass}
          onResolve={onResolveApproval}
        />
      ))}
      {securityApprovals.map((item) => {
        const riskBadge = formatApprovalRiskBadge(item.risk, t);
        const blocked = item.risk?.trim().toLowerCase() === "blocked";
        const canRememberSession =
          item.rememberForSession !== false &&
          !item.isEscalation &&
          !blocked;
        const isExpanded = Boolean(expandedIds[item.id]);
        const createdMs = item.createdAt ? Date.parse(item.createdAt) : NaN;
        const remainingSec =
          item.timeoutMs && item.timeoutMs > 0
            ? Number.isFinite(createdMs)
              ? Math.max(0, Math.ceil((createdMs + item.timeoutMs - nowMs) / 1000))
              : 0
            : null;
        const isPendingAction = Boolean(pendingIds[item.id]) || remainingSec === 0 ||
          Boolean(item.status && item.status !== "pending");

        return (
          <div
            key={item.id}
            className={`mx-auto flex w-full ${widthClass} flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface)] px-3.5 py-2.5 text-[12px] ring-1 ring-[var(--status-warn)]/35`}
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warn)]" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 font-medium text-[var(--text-primary)]">
                  <span className="font-mono text-[11.5px] text-[var(--status-warn)]">
                    {item.toolName}
                  </span>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${riskBadge.cls}`}
                  >
                    {riskBadge.label}
                  </span>
                  {item.isEscalation && (
                    <span className="rounded border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--status-danger)]">
                      {t("ccs.approvals.escalation")}
                    </span>
                  )}
                  {item.ruleId && (
                    <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                      {item.ruleId}
                    </span>
                  )}
                  {item.timeoutMs !== undefined && (
                    <span className="tabular-nums font-mono text-[10px] text-[var(--text-muted)]">
                      {item.timeoutMs === 0 ? t("ccs.approvals.noTimeout") : `${remainingSec ?? 0}s`}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setExpandedIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                  title={isExpanded ? t("ccs.approvals.collapseSummary") : t("ccs.approvals.expandSummary")}
                  className={`mt-0.5 block w-full text-left font-mono text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] ${
                    isExpanded ? "whitespace-pre-wrap break-all" : "truncate"
                  }`}
                >
                  {item.summary}
                </button>
                {(() => {
                  const localizedReason = item.reason ? localizeApprovalReason(item.reason, locale) : "";
                  if (!localizedReason || isSameCommandOrSummary(localizedReason, item.summary)) return null;
                  return <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">{localizedReason}</div>;
                })()}
                {item.allowHint && (
                  <div className="mt-1 rounded bg-[var(--bg-canvas)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                    {t("ccs.approvals.allowHintPrefix")}
                    {localizeApprovalReason(item.allowHint, locale)}
                  </div>
                )}
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {!blocked && (
                <button
                  type="button"
                  disabled={isPendingAction}
                  onClick={() => setSteerOpenId((prev) => (prev === item.id ? null : item.id))}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <MessageSquareWarning className="h-3 w-3" />
                  {t("ccs.approvals.denySteer")}
                </button>
              )}
              <button
                type="button"
                disabled={isPendingAction || blocked}
                onClick={() => void handleResolveClick(item.id, "approve")}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--status-ok)]/45 bg-[var(--status-ok-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--status-ok)] transition-colors hover:bg-[var(--status-ok)]/18 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Check className="h-3 w-3" />
                {t("ccs.approvals.approve")}
              </button>
              {canRememberSession && (
                <button
                  type="button"
                  disabled={isPendingAction}
                  onClick={() => void handleResolveClick(item.id, "approve_session")}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/18 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <ShieldCheck className="h-3 w-3" />
                  {t("ccs.approvals.allowSession")}
                </button>
              )}
              <button
                type="button"
                disabled={isPendingAction}
                onClick={() => void handleResolveClick(item.id, "deny")}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--status-danger)] hover:bg-[var(--status-danger)]/15 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <X className="h-3 w-3" />
                {t("ccs.approvals.deny")}
              </button>
            </div>
            {steerOpenId === item.id && (
              <div className="mt-1.5 flex w-full items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2">
                <input
                  value={steerNotes[item.id] ?? ""}
                  onChange={(e) => setSteerNotes((prev) => ({ ...prev, [item.id]: e.target.value }))}
                  onKeyDown={(e) => {
                    if (isImeComposingKeyEvent(e)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      const note = (steerNotes[item.id] ?? "").trim();
                      void handleResolveClick(item.id, "deny", note || undefined);
                    } else if (e.key === "Escape") {
                      setSteerOpenId(null);
                    }
                  }}
                  placeholder={t("ccs.approvals.denySteerPlaceholder")}
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 py-1 text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
                />
                <button
                  type="button"
                  disabled={isPendingAction}
                  onClick={() => {
                    const note = (steerNotes[item.id] ?? "").trim();
                    void handleResolveClick(item.id, "deny", note || undefined);
                  }}
                  className="shrink-0 rounded-lg border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--status-danger)] hover:bg-[var(--status-danger)]/15 disabled:opacity-50"
                >
                  {t("ccs.approvals.denySteerSubmit")}
                </button>
              </div>
            )}
          </div>
        );
      })}
      {sessionApprovalRules.length > 0 && (
        <div
          data-testid="session-approval-rules-bar"
          className={`mx-auto flex w-full ${widthClass} flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11px]`}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 font-medium text-[var(--text-secondary)]">
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              {t("ccs.approvals.sessionRules")}
            </span>
            {sessionApprovalRules.map((rule) => (
              <span
                key={rule.id}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-primary)]"
              >
                <span>{rule.signature}</span>
                <button
                  type="button"
                  aria-label={t("ccs.approvals.revokeRule")}
                  title={t("ccs.approvals.revokeRule")}
                  onClick={() => handleRevokeSessionRule({ id: rule.id })}
                  className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--status-danger)]"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </span>
            ))}
          </div>
          <button
            type="button"
            onClick={() => handleRevokeSessionRule({})}
            className="text-[10.5px] text-[var(--text-muted)] hover:text-[var(--status-danger)]"
          >
            {t("ccs.approvals.clearAll")}
          </button>
        </div>
      )}
    </div>
  );
};
