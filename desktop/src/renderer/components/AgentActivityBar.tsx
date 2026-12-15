import React, { useEffect, useState, useSyncExternalStore } from "react";
import { Square } from "lucide-react";
import type { ChatMessage } from "@shared/protocol";
import {
  deriveAgentActivity,
  formatElapsedCompact,
  getSessionTransientActivity,
  getTransientActivityVersion,
  subscribeTransientActivity,
  type SessionTransientActivity
} from "../lib/agent-activity";
import { useT } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";
import { EquaxisMark } from "./EquaxisMark";

export interface AgentActivityBarProps {
  isRunning: boolean;
  isStopping?: boolean;
  messages: readonly ChatMessage[];
  locale: "zh" | "en";
  widthClass: string;
  onAbort: () => void;
  sessionId?: string | null;
  transientActivity?: SessionTransientActivity | null;
}

export const AgentActivityBar: React.FC<AgentActivityBarProps> = ({
  isRunning,
  isStopping = false,
  messages,
  locale,
  widthClass,
  onAbort,
  sessionId,
  transientActivity
}) => {
  const t = useT(locale);
  useSyncExternalStore(
    subscribeTransientActivity,
    getTransientActivityVersion,
    getTransientActivityVersion
  );
  const inferredSessionId = useDesktopStore((state) => {
    if (sessionId) return sessionId;
    for (const [sid, list] of Object.entries(state.messagesBySession)) {
      if (list === messages) return sid;
    }
    if (
      state.activeSessionId &&
      (messages.length === 0 || !state.messagesBySession[state.activeSessionId]?.length)
    ) {
      return state.activeSessionId;
    }
    return null;
  });
  const effectiveTransient =
    transientActivity !== undefined
      ? transientActivity
      : getSessionTransientActivity(inferredSessionId);
  const activity = deriveAgentActivity({
    isRunning,
    isStopping,
    messages,
    locale,
    transientActivity: effectiveTransient
  });
  const hasActivity = Boolean(activity);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!hasActivity) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 250);
    return () => window.clearInterval(timer);
  }, [hasActivity, activity?.phase, activity?.label, activity?.startedAt, activity?.toolName]);

  if (!activity) return null;

  const elapsed = formatElapsedCompact(Math.max(0, now - activity.startedAt));

  return (
    <div
      data-testid="agent-activity-bar"
      className={`mx-auto flex w-full ${widthClass} items-center justify-between gap-3 rounded-xl bg-[var(--bg-surface)]/78 px-3.5 py-2 text-[12px] ring-1 ring-[var(--border-subtle)]/70 backdrop-blur-sm`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <EquaxisMark className="h-4 w-4 shrink-0" thinking />
        <span className="shrink-0 font-medium text-[var(--text-primary)]">{activity.label}</span>
        {activity.detail && (
          <span className="truncate font-mono text-[11px] text-[var(--text-muted)]">
            {activity.detail}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2.5">
        <span className="tabular-nums font-mono text-[11px] text-[var(--text-muted)]">
          {elapsed}
        </span>
        <button
          type="button"
          onClick={onAbort}
          disabled={isStopping}
          className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-elevated)]/85 px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)] disabled:cursor-not-allowed disabled:opacity-60"
        >
          <Square className="h-2.5 w-2.5 fill-current" />
          <span>{isStopping ? t("activity.stopping") : t("stop")}</span>
        </button>
      </div>
    </div>
  );
};
