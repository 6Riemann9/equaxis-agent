import React, { useEffect, useState } from "react";
import { Loader2, Square } from "lucide-react";
import type { ChatMessage } from "@shared/protocol";
import { deriveAgentActivity, formatElapsedCompact } from "../lib/agent-activity";

export interface AgentActivityBarProps {
  isRunning: boolean;
  messages: readonly ChatMessage[];
  locale: "zh" | "en";
  widthClass: string;
  onAbort: () => void;
}

export const AgentActivityBar: React.FC<AgentActivityBarProps> = ({
  isRunning,
  messages,
  locale,
  widthClass,
  onAbort
}) => {
  const activity = deriveAgentActivity({ isRunning, messages, locale });
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!activity) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 250);
    return () => window.clearInterval(timer);
  }, [activity?.phase, activity?.startedAt, activity?.toolName]);

  if (!activity) return null;

  const elapsed = formatElapsedCompact(Math.max(0, now - activity.startedAt));

  return (
    <div
      data-testid="agent-activity-bar"
      className={`mx-auto flex w-full ${widthClass} items-center justify-between gap-3 rounded-xl border border-[var(--status-ok)]/35 bg-[var(--bg-surface)]/95 px-3.5 py-2 text-[12px]`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--status-ok)]" />
        <span className="animate-equaxis-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-ok)]" />
        <span className="shrink-0 font-medium text-[var(--text-primary)]">{activity.label}</span>
        {activity.detail && (
          <span className="truncate font-mono text-[11px] text-[var(--text-muted)]">
            {activity.detail}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2.5">
        <span className="tabular-nums font-mono text-[11px] text-[var(--text-secondary)]">
          {elapsed}
        </span>
        <button
          type="button"
          onClick={onAbort}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-chrome)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--status-danger)]/50 hover:text-[var(--status-danger)]"
        >
          <Square className="h-2.5 w-2.5 fill-current" />
          <span>{locale === "zh" ? "停止" : "Stop"}</span>
        </button>
      </div>
    </div>
  );
};
