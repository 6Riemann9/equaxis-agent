import React from "react";
import { Check, ShieldAlert, ShieldCheck, X } from "lucide-react";
import type {
  ApprovalDecision,
  ApprovalItem,
  SessionApprovalRuleItem
} from "@shared/protocol";
import type { Locale } from "../lib/i18n";

function formatApprovalRiskBadge(risk: string | undefined, locale: string) {
  const normalized = String(risk ?? "high").toLowerCase();
  const isZh = locale === "zh";
  switch (normalized) {
    case "blocked":
      return {
        label: isZh ? "已阻断" : "BLOCKED",
        cls: "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
      };
    case "low":
      return {
        label: isZh ? "低风险" : "LOW",
        cls: "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
      };
    case "medium":
      return {
        label: isZh ? "中风险" : "MEDIUM",
        cls: "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
      };
    default:
      return {
        label: isZh ? "高风险" : "HIGH",
        cls: "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
      };
  }
}

export interface ChatApprovalsBarProps {
  approvals: readonly ApprovalItem[];
  sessionApprovalRules: readonly SessionApprovalRuleItem[];
  locale: Locale;
  widthClass: string;
  onResolveApproval: (id: string, decision: ApprovalDecision) => Promise<void>;
  onRevokeSessionRule: (params?: { id?: string }) => Promise<void>;
}

/** 会话线程底部的内联待审批卡片与本会话已放行规则条 */
export const ChatApprovalsBar: React.FC<ChatApprovalsBarProps> = ({
  approvals,
  sessionApprovalRules,
  locale,
  widthClass,
  onResolveApproval,
  onRevokeSessionRule
}) => {
  if (approvals.length === 0 && sessionApprovalRules.length === 0) {
    return null;
  }

  return (
    <div
      data-testid="inline-approvals-bar"
      className="shrink-0 space-y-2 border-t border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-4 py-2.5"
    >
      {approvals.map((item) => {
        const riskBadge = formatApprovalRiskBadge(item.risk, locale);
        const canRememberSession =
          !item.isEscalation && String(item.risk).toLowerCase() !== "blocked";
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
                    className={`rounded border px-1.5 py-0.2 font-mono text-[10px] font-semibold uppercase ${riskBadge.cls}`}
                  >
                    {riskBadge.label}
                  </span>
                  {item.isEscalation && (
                    <span className="rounded border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--status-danger)]">
                      {locale === "zh" ? "沙箱提权" : "ESCALATION"}
                    </span>
                  )}
                  {item.ruleId && (
                    <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-muted)]">
                      {item.ruleId}
                    </span>
                  )}
                  {item.timeoutMs !== undefined && (
                    <span className="font-mono text-[10px] text-[var(--text-muted)]">
                      {item.timeoutMs === 0
                        ? locale === "zh"
                          ? "不超时"
                          : "No timeout"
                        : `${Math.max(1, Math.round(item.timeoutMs / 1000))}s`}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-secondary)]">
                  {item.summary}
                </div>
                {item.reason && item.reason !== item.summary && (
                  <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">{item.reason}</div>
                )}
                {item.allowHint && (
                  <div className="mt-1 rounded bg-[var(--bg-canvas)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                    {locale === "zh" ? "放行建议：" : "Allow hint: "}
                    {item.allowHint}
                  </div>
                )}
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => void onResolveApproval(item.id, "approve")}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--status-ok)]/45 bg-[var(--status-ok-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--status-ok)] transition-colors hover:bg-[var(--status-ok)]/18"
              >
                <Check className="h-3 w-3" />
                {locale === "zh" ? "批准" : "Approve"}
              </button>
              {canRememberSession && (
                <button
                  type="button"
                  onClick={() => void onResolveApproval(item.id, "approve_session")}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/18"
                >
                  <ShieldCheck className="h-3 w-3" />
                  {locale === "zh" ? "允许本会话" : "Allow Session"}
                </button>
              )}
              <button
                type="button"
                onClick={() => void onResolveApproval(item.id, "deny")}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--status-danger)] hover:bg-[var(--status-danger)]/15"
              >
                <X className="h-3 w-3" />
                {locale === "zh" ? "拒绝" : "Deny"}
              </button>
            </div>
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
              {locale === "zh" ? "本会话已放行规则" : "Session Allow Rules"}
            </span>
            {sessionApprovalRules.map((rule) => (
              <span
                key={rule.id}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-primary)]"
              >
                <span>{rule.signature}</span>
                <button
                  type="button"
                  aria-label={locale === "zh" ? "撤销该会话放行规则" : "Revoke rule"}
                  title={locale === "zh" ? "撤销该会话放行规则" : "Revoke rule"}
                  onClick={() => void onRevokeSessionRule({ id: rule.id })}
                  className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--status-danger)]"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </span>
            ))}
          </div>
          <button
            type="button"
            onClick={() => void onRevokeSessionRule({})}
            className="text-[10.5px] text-[var(--text-muted)] hover:text-[var(--status-danger)]"
          >
            {locale === "zh" ? "全部撤销" : "Clear all"}
          </button>
        </div>
      )}
    </div>
  );
};
