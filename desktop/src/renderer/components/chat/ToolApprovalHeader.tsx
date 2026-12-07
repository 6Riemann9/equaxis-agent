import React from "react";
import { ShieldAlert, ShieldCheck, ShieldX } from "lucide-react";
import type { ToolApprovalRecord } from "@shared/protocol";
import {
  formatApprovalRiskText,
  formatApprovalStatusText,
  localizeApprovalReason,
  shouldShowApprovalSummary
} from "../../lib/approval-display";
import type { Locale } from "../../lib/i18n";

export interface ToolApprovalHeaderProps {
  approval: ToolApprovalRecord;
  toolArgsSummary?: string;
  locale: Locale;
}

/** 渲染挂靠在工具执行卡片顶部的双语审批记录时间线条（去重命令行） */
export const ToolApprovalHeader: React.FC<ToolApprovalHeaderProps> = ({
  approval,
  toolArgsSummary,
  locale
}) => {
  const riskNormalized = String(approval.risk ?? "high").toLowerCase();
  const status = approval.status ?? "pending";
  const riskText = formatApprovalRiskText(approval.risk, locale);
  const statusText = formatApprovalStatusText(status, approval.decision, locale);
  const localizedReason = localizeApprovalReason(approval.reason, locale);
  const showExtraSummary = shouldShowApprovalSummary(
    approval.summary,
    toolArgsSummary,
    localizedReason
  );

  const isNegative = status === "denied" || status === "timeout" || status === "cancelled" || riskNormalized === "blocked";
  const isApproved = status === "approved";

  const toneCls = isNegative
    ? "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)]/55 text-[var(--status-danger)]"
    : isApproved
      ? "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)]/45 text-[var(--status-ok)]"
      : "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)]/60 text-[var(--status-warn)]";

  const Icon = isNegative ? ShieldX : isApproved ? ShieldCheck : ShieldAlert;

  return (
    <div
      data-testid="tool-approval-timeline-header"
      className={`mb-1 flex flex-wrap items-center gap-1.5 rounded-md border-l-2 px-2.5 py-1 text-[11px] ${toneCls}`}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" />
      <span className="font-semibold">{riskText}</span>
      <span className="opacity-65">·</span>
      <span className="font-medium">{statusText}</span>
      {localizedReason && (
        <span className="min-w-0 truncate text-[var(--text-secondary)]">
          {localizedReason}
        </span>
      )}
      {showExtraSummary && approval.summary && (
        <span className="min-w-0 truncate font-mono text-[10.5px] text-[var(--text-muted)]">
          {approval.summary}
        </span>
      )}
    </div>
  );
};
