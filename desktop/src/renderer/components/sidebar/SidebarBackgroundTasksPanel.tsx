import React, { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type {
  BackgroundApprovalItem,
  BackgroundSessionTaskItem,
  BackgroundTasksSnapshot,
  DesktopSessionInfo
} from "@shared/protocol";
import { formatElapsedCompact } from "../../lib/agent-activity";
import { isAskUserApprovalItem } from "../../lib/approval-display";
import { type Locale, useT } from "../../lib/i18n";
import { normalizeProjectPathKey } from "../../lib/sidebar-projects";
import { useDesktopStore } from "../../store/useDesktopStore";

export interface SidebarBackgroundTasksPanelProps {
  backgroundTasks: BackgroundTasksSnapshot | null;
  hubDaemonManaged: boolean;
  sessions: readonly DesktopSessionInfo[];
  cwd: string;
  locale: Locale;
  getSessionTitle: (session: DesktopSessionInfo) => string;
  runAction: (task: () => Promise<unknown>) => Promise<void>;
}

/**
 * 侧边栏后台托管任务与跨会话快捷审批面板。
 */
export const SidebarBackgroundTasksPanel: React.FC<SidebarBackgroundTasksPanelProps> = ({
  backgroundTasks,
  hubDaemonManaged,
  sessions,
  cwd,
  locale,
  getSessionTitle,
  runAction
}) => {
  const t = useT(locale);
  const [bgExpanded, setBgExpanded] = useState(true);
  const [bgNowMs, setBgNowMs] = useState(() => Date.now());
  const [resolvingBgApprovalId, setResolvingBgApprovalId] = useState<string | null>(null);

  const bgActiveSessions = useMemo(
    () =>
      (backgroundTasks?.sessions ?? []).filter(
        (s) => s.isRunning || s.pendingApprovalCount > 0 || s.detached
      ),
    [backgroundTasks]
  );
  const bgPendingApprovals = useMemo(
    () => (backgroundTasks?.pendingApprovals ?? []).filter((item) => !isAskUserApprovalItem(item)),
    [backgroundTasks]
  );
  const bgRunningCount = backgroundTasks?.totalRunning ?? 0;
  const bgPendingCount = bgPendingApprovals.length;
  const hasRunningBgSession = bgActiveSessions.some((s) => s.isRunning);

  useEffect(() => {
    if (!hasRunningBgSession) return;
    setBgNowMs(Date.now());
    const timer = window.setInterval(() => setBgNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasRunningBgSession]);

  if (bgActiveSessions.length === 0 && bgPendingApprovals.length === 0 && !hubDaemonManaged) {
    return null;
  }

  const handleLocateBackgroundSession = (bgSess: BackgroundSessionTaskItem) =>
    runAction(async () => {
      const store = useDesktopStore.getState();
      const existing = sessions.find((s) => s.id === bgSess.sessionId);
      if (existing) {
        await store.selectSession(existing);
        return;
      }
      if (bgSess.cwd && normalizeProjectPathKey(bgSess.cwd) !== normalizeProjectPathKey(cwd)) {
        await store.switchWorkspace(bgSess.cwd);
      } else {
        await store.refreshSessions();
      }
      const afterSwitch = useDesktopStore
        .getState()
        .sessions.find((s) => s.id === bgSess.sessionId);
      if (afterSwitch) await useDesktopStore.getState().selectSession(afterSwitch);
    });

  const handleSidebarBackgroundApproval = async (
    item: BackgroundApprovalItem,
    decision: "approve" | "deny"
  ) => {
    if (resolvingBgApprovalId) return;
    setResolvingBgApprovalId(item.id);
    try {
      await runAction(() =>
        useDesktopStore.getState().resolveBackgroundApproval({
          approvalId: item.id,
          decision,
          ...(item.sessionId ? { sessionId: item.sessionId } : {}),
          ...(item.cwd ? { cwd: item.cwd } : {})
        })
      );
    } finally {
      setResolvingBgApprovalId(null);
    }
  };

  return (
    <div
      data-testid="sidebar-background-tasks"
      className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/45 px-2.5 py-2"
    >
      <div className="flex items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={() => setBgExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11.5px] font-medium text-[var(--text-primary)]"
        >
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              bgRunningCount > 0
                ? "animate-pulse bg-[var(--accent-primary)]"
                : bgPendingCount > 0
                  ? "bg-[var(--status-warn)]"
                  : "bg-[var(--text-muted)]"
            }`}
          />
          <span className="truncate">{t("sx.sidebar.bgTasks")}</span>
          {(backgroundTasks?.managedByHub || hubDaemonManaged) && (
            <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
              Hub
            </span>
          )}
        </button>
        <div className="flex shrink-0 items-center gap-1">
          {bgRunningCount > 0 && (
            <span
              data-testid="sidebar-bg-running-count"
              className="tabular-nums rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--accent-primary)]"
            >
              {t("sx.sidebar.bgRunningBadge", { count: bgRunningCount })}
            </span>
          )}
          {bgPendingCount > 0 && (
            <span
              data-testid="sidebar-bg-pending-count"
              className="tabular-nums rounded-full bg-[var(--status-warn-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--status-warn)]"
            >
              {t("sx.sidebar.bgPendingBadge", { count: bgPendingCount })}
            </span>
          )}
          {(bgActiveSessions.length > 0 || bgPendingApprovals.length > 0) && (
            <button
              type="button"
              onClick={() => setBgExpanded((v) => !v)}
              aria-label={t("sx.sidebar.toggleBgTasksAria")}
              className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              {bgExpanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            </button>
          )}
        </div>
      </div>

      {bgExpanded && (bgActiveSessions.length > 0 || bgPendingApprovals.length > 0) && (
        <div className="mt-1.5 space-y-1">
          {bgActiveSessions.slice(0, 4).map((bgSess) => {
            const matched = sessions.find((s) => s.id === bgSess.sessionId);
            const label = matched
              ? getSessionTitle(matched)
              : bgSess.name?.trim() || bgSess.sessionId.slice(0, 8);
            const startedTs = Date.parse(bgSess.startedAt || "");
            const liveElapsedMs =
              bgSess.isRunning && Number.isFinite(startedTs)
                ? Math.max(bgSess.elapsedMs, bgNowMs - startedTs)
                : bgSess.elapsedMs;
            return (
              <button
                key={bgSess.sessionId}
                type="button"
                data-testid={`sidebar-bg-session-${bgSess.sessionId}`}
                onClick={() => void handleLocateBackgroundSession(bgSess)}
                title={bgSess.cwd || label}
                className="flex w-full items-center justify-between gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 px-2 py-1 text-left text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      bgSess.pendingApprovalCount > 0
                        ? "bg-[var(--status-warn)]"
                        : bgSess.isRunning
                          ? "animate-pulse bg-[var(--accent-primary)]"
                          : "bg-[var(--text-muted)]"
                    }`}
                  />
                  <span className="truncate">{label}</span>
                  {bgSess.detached && (
                    <span className="shrink-0 font-mono text-[9.5px] text-[var(--text-muted)]">
                      detach
                    </span>
                  )}
                </span>
                <span className="tabular-nums shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                  {formatElapsedCompact(liveElapsedMs)}
                </span>
              </button>
            );
          })}

          {bgPendingApprovals.slice(0, 4).map((item) => {
            const busy = resolvingBgApprovalId === item.id;
            return (
              <div
                key={`${item.sessionId}-${item.id}`}
                data-testid={`sidebar-bg-approval-${item.id}`}
                className="rounded-md border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)]/45 px-2 py-1.5 text-[11px]"
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="truncate font-medium text-[var(--text-primary)]">
                    {item.toolName}
                  </span>
                  {item.sessionId && (
                    <button
                      type="button"
                      onClick={() => {
                        const target = bgActiveSessions.find((s) => s.sessionId === item.sessionId);
                        if (target) void handleLocateBackgroundSession(target);
                      }}
                      className="shrink-0 font-mono text-[9.5px] text-[var(--accent-primary)] hover:underline"
                    >
                      {item.sessionId.slice(0, 6)}
                    </button>
                  )}
                </div>
                {item.summary && (
                  <div className="mt-0.5 truncate text-[10.5px] text-[var(--text-secondary)]">
                    {item.summary}
                  </div>
                )}
                <div className="mt-1.5 flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid={`sidebar-bg-approve-${item.id}`}
                    disabled={resolvingBgApprovalId !== null}
                    onClick={() => void handleSidebarBackgroundApproval(item, "approve")}
                    className="flex-1 rounded bg-[var(--accent-primary)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-ink)] transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    {busy ? "..." : t("sx.sidebar.bgApprove")}
                  </button>
                  <button
                    type="button"
                    data-testid={`sidebar-bg-deny-${item.id}`}
                    disabled={resolvingBgApprovalId !== null}
                    onClick={() => void handleSidebarBackgroundApproval(item, "deny")}
                    className="flex-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
                  >
                    {t("sx.sidebar.bgDeny")}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
