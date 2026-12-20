import React from "react";
import { Check, ShieldAlert, ShieldCheck, X } from "lucide-react";
import type { ApprovalDecision, PaNodeApprovalSnapshot } from "@shared/protocol";
import type { Locale, TranslatorFn } from "../../../lib/i18n";
import { AskUserPromptCard } from "../../chat/AskUserPromptCard";
import { toApprovalItem } from "./remote-workspace-helpers";

export interface RemoteApprovalsZoneProps {
  locale: Locale;
  t: TranslatorFn<Locale>;
  widthClass: string;
  visibleApprovals: PaNodeApprovalSnapshot[];
  expandedApprovalIds: Record<string, boolean>;
  resolvingApprovalIds: Record<string, boolean>;
  onToggleExpand: (approvalId: string) => void;
  onResolveApproval: (
    approvalId: string,
    decision: ApprovalDecision,
    responseValue?: string,
    itemSessionId?: string
  ) => Promise<void>;
}

/** 内联远程审批与 Ask-User 交互卡片区 */
export const RemoteApprovalsZone: React.FC<RemoteApprovalsZoneProps> = ({
  locale,
  t,
  widthClass,
  visibleApprovals,
  expandedApprovalIds,
  resolvingApprovalIds,
  onToggleExpand,
  onResolveApproval
}) => {
  if (visibleApprovals.length === 0) return null;

  return (
    <div
      data-testid="remote-approvals-zone"
      className="shrink-0 space-y-2 border-t border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-4 py-2.5"
    >
      {visibleApprovals.map((item) => {
        if (item.interactionKind === "ask_user" || item.toolName === "ask_user") {
          return (
            <AskUserPromptCard
              key={item.id}
              item={toApprovalItem(item)}
              locale={locale}
              widthClass={widthClass}
              onResolve={(id, decision, rv) =>
                onResolveApproval(id, decision, rv, item.sessionId)
              }
            />
          );
        }
        const isExpanded = Boolean(expandedApprovalIds[item.id]);
        const pending = Boolean(resolvingApprovalIds[item.id]);
        const blocked = item.risk.toLowerCase() === "blocked";
        return (
          <div
            key={item.id}
            className={`mx-auto flex w-full ${widthClass} flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface)] px-3.5 py-2.5 text-[12px] ring-1 ring-[var(--status-warn)]/35`}
          >
            <div className="flex min-w-[min(100%,200px)] flex-1 items-start gap-2">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warn)]" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 font-medium text-[var(--text-primary)]">
                  <span className="shrink-0 whitespace-nowrap rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--status-warn)]">
                    {t("pa.workspace.approvalBadge")}
                  </span>
                  <span className="font-mono text-[11.5px] text-[var(--text-primary)]">
                    {item.toolName}
                  </span>
                  <span className="rounded border border-[var(--border-subtle)] px-1.5 py-0.2 font-mono text-[10px] uppercase text-[var(--text-muted)]">
                    {item.risk}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => onToggleExpand(item.id)}
                  title={
                    isExpanded
                      ? t("pa.workspace.collapseSummary")
                      : t("pa.workspace.expandSummary")
                  }
                  className={`mt-0.5 block w-full text-left font-mono text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] ${
                    isExpanded ? "whitespace-pre-wrap break-all" : "truncate"
                  }`}
                >
                  {item.summary}
                </button>
                {item.reason && item.reason !== item.summary && (
                  <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                    {item.reason}
                  </div>
                )}
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={pending || blocked}
                onClick={() =>
                  void onResolveApproval(item.id, "approve", undefined, item.sessionId)
                }
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--status-ok)]/45 bg-[var(--status-ok-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--status-ok)] hover:bg-[var(--status-ok)]/20 disabled:opacity-50"
              >
                <Check className="h-3 w-3" />
                <span>{t("pa.workspace.approveOnce")}</span>
              </button>
              {!blocked && (
                <button
                  type="button"
                  disabled={pending}
                  onClick={() =>
                    void onResolveApproval(
                      item.id,
                      "approve_session",
                      undefined,
                      item.sessionId
                    )
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/20 disabled:opacity-50"
                >
                  <ShieldCheck className="h-3 w-3" />
                  <span>{t("pa.workspace.approveSession")}</span>
                </button>
              )}
              <button
                type="button"
                disabled={pending}
                onClick={() =>
                  void onResolveApproval(item.id, "deny", undefined, item.sessionId)
                }
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--status-danger)] hover:bg-[var(--status-danger)]/20 disabled:opacity-50"
              >
                <X className="h-3 w-3" />
                <span>{t("pa.workspace.deny")}</span>
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
};
