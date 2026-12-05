import React from "react";
import { MessageSquarePlus, Play } from "lucide-react";
import { translate, type Locale } from "../lib/i18n";
import { NerdSandboxShieldIcon } from "./NerdIcons";

export interface PlanConfirmationCardProps {
  locale: Locale;
  onExecuteAuto: () => void;
  onExecuteStep: () => void;
  onRefinePlan: () => void;
}

/** Plan Mode 只读规划完成后的交互式执行确认卡片 */
export const PlanConfirmationCard: React.FC<PlanConfirmationCardProps> = ({
  locale,
  onExecuteAuto,
  onExecuteStep,
  onRefinePlan
}) => (
  <div className="mt-4 rounded-r-xl border-l-2 border-[var(--status-warn)] bg-[var(--status-warn-soft)]/75 p-3.5">
    <div className="flex items-start gap-2.5">
      <NerdSandboxShieldIcon className="mt-0.5 h-4 w-4 text-[var(--status-warn)]" />
      <div className="flex-1">
        <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
          {translate(locale, "planConfirmTitle")}
        </div>
        <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
          {translate(locale, "planConfirmDesc")}
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onExecuteAuto}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
          >
            <Play className="h-3 w-3" />
            {translate(locale, "planExecAuto")}
          </button>
          <button
            type="button"
            onClick={onExecuteStep}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            {translate(locale, "planExecStep")}
          </button>
          <button
            type="button"
            onClick={onRefinePlan}
            className="inline-flex items-center gap-1.5 rounded-lg border border-transparent px-2.5 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <MessageSquarePlus className="h-3 w-3" />
            {translate(locale, "planAddFeedback")}
          </button>
        </div>
      </div>
    </div>
  </div>
);
