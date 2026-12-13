import React, { useEffect, useId, useMemo, useState } from "react";
import { ArrowUpRight, ChevronDown, ChevronRight, Square, X } from "lucide-react";
import { redactSessionPreview } from "@shared/session-naming";
import type {
  BackgroundApprovalItem,
  BackgroundSessionTaskItem,
  BackgroundTasksSnapshot,
  DesktopSessionInfo
} from "@shared/protocol";
import { formatElapsedCompact } from "../../lib/agent-activity";
import { isAskUserApprovalItem } from "../../lib/approval-display";
import {
  approvalRemainingSeconds,
  backgroundElapsedMs,
  canStopBackgroundRun
} from "../../lib/background-tasks";
import { type Locale, useT } from "../../lib/i18n";
import { normalizeProjectPathKey, resolveSessionProjectLabel } from "../../lib/sidebar-projects";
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

type SessionTarget = Pick<BackgroundSessionTaskItem, "sessionId" | "cwd">;
type StopTarget = { sessionId: string; runStartedAtMs: number };

/** 侧边栏后台托管任务与跨会话快捷审批面板。 */
export const SidebarBackgroundTasksPanel: React.FC<SidebarBackgroundTasksPanelProps> = ({
  backgroundTasks, hubDaemonManaged, sessions, cwd, locale, getSessionTitle, runAction
}) => {
  const t = useT(locale);
  const listId = useId();
  const stale = useDesktopStore((s) => s.backgroundTasksStale);
  const projects = useDesktopStore((s) => s.registeredProjects);
  const [expanded, setExpanded] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<StopTarget | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const active = useMemo(
    () => (backgroundTasks?.sessions ?? [])
      .filter((s) => s.isRunning || s.pendingApprovalCount > 0 || s.detached)
      .sort((a, b) => Number(b.isRunning) - Number(a.isRunning)),
    [backgroundTasks]
  );
  const approvals = useMemo(
    () => (backgroundTasks?.pendingApprovals ?? [])
      .filter((a) => !isAskUserApprovalItem(a) && (!a.status || a.status === "pending")),
    [backgroundTasks]
  );
  const titles = useMemo(() => {
    const map = new Map(sessions.map((s) => [s.id, s]));
    return new Map(active.map((s) => {
      const matched = map.get(s.sessionId);
      const title = (matched && getSessionTitle(matched)) || redactSessionPreview(s.name?.trim()) || s.sessionId.slice(0, 8);
      return [s.sessionId, title];
    }));
  }, [active, getSessionTitle, sessions]);
  const running = backgroundTasks?.totalRunning ?? 0;
  const hasItems = active.length > 0 || approvals.length > 0;
  const ticking = expanded && !stale &&
    (running > 0 || approvals.some((item) => (item.timeoutMs ?? 0) > 0));

  useEffect(() => {
    if (!ticking) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);

  useEffect(() => {
    if (!confirm) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key === "Escape") setConfirm(null);
    };
    window.addEventListener("keydown", cancel);
    const timer = window.setTimeout(() => setConfirm(null), 10000);
    return () => {
      window.removeEventListener("keydown", cancel);
      window.clearTimeout(timer);
    };
  }, [confirm]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  if (!hasItems && !hubDaemonManaged && !stale && !notice) return null;

  const locate = ({ sessionId, cwd: targetCwd }: SessionTarget) =>
    runAction(async () => {
      const store = useDesktopStore.getState();
      const existing = store.sessions.find((s) => s.id === sessionId);
      if (existing) return store.selectSession(existing);
      if (targetCwd && normalizeProjectPathKey(targetCwd) !== normalizeProjectPathKey(cwd)) {
        await store.switchWorkspace(targetCwd);
      } else {
        await store.refreshSessions();
      }
      const refreshed = useDesktopStore.getState();
      const target = refreshed.sessions.find((s) => s.id === sessionId);
      if (!target) throw new Error(t("sx.sidebar.bgMissing"));
      await refreshed.selectSession(target);
    });

  const perform = async (task: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    setConfirm(null);
    try {
      await runAction(task);
    } finally {
      setBusy(false);
    }
  };

  const resolve = (item: BackgroundApprovalItem, decision: "approve" | "deny") =>
    perform(async () => {
      const state = useDesktopStore.getState();
      const pending = state.backgroundTasks?.pendingApprovals.some((a) =>
        a.id === item.id && a.sessionId === item.sessionId && a.cwd === item.cwd &&
        a.createdAt === item.createdAt && a.risk === item.risk && a.summary === item.summary &&
        a.toolName === item.toolName && !isAskUserApprovalItem(a)
      );
      if (!pending || state.backgroundTasksStale || approvalRemainingSeconds(item, Date.now()) === 0 ||
          (decision === "approve" && item.risk?.trim().toLowerCase() === "blocked")) {
        throw new Error(t("sx.sidebar.bgResolveFailed"));
      }
      const result = await state.resolveBackgroundApproval({
        approvalId: item.id,
        decision,
        ...(item.sessionId ? { sessionId: item.sessionId } : {}),
        ...(item.cwd ? { cwd: item.cwd } : {})
      });
      if (!result?.ok || result.approvalId !== item.id || result.decision !== decision) {
        throw new Error(t("sx.sidebar.bgResolveFailed"));
      }
      setNotice(t(decision === "approve" ? "sx.sidebar.bgApproved" : "sx.sidebar.bgDenied"));
    });

  const stop = (target: StopTarget) => perform(async () => {
    const state = useDesktopStore.getState();
    const session = state.backgroundTasks?.sessions.find((s) => s.sessionId === target.sessionId);
    if (!session || state.backgroundTasksStale || !canStopBackgroundRun(session) ||
        session.runStartedAtMs !== target.runStartedAtMs) {
      throw new Error(t("sx.sidebar.bgStopFailed"));
    }
    try {
      await state.abortAgent(target.sessionId, target.runStartedAtMs);
    } catch {
      throw new Error(t("sx.sidebar.bgStopFailed"));
    }
  });

  return (
    <section
      data-testid="sidebar-background-tasks"
      className="shrink-0 border-b border-[var(--border-subtle)] px-2 py-1.5 text-[11px] text-[var(--text-secondary)]"
    >
      <button
        type="button"
        data-testid="sidebar-bg-toggle"
        aria-expanded={hasItems && expanded}
        aria-controls={hasItems ? listId : undefined}
        title={t("sx.sidebar.toggleBgTasksAria")}
        disabled={!hasItems}
        onClick={() => { setConfirm(null); setExpanded(!expanded); }}
        className="flex w-full flex-wrap items-center gap-1 rounded px-1 py-0.5 enabled:hover:bg-[var(--bg-surface)]"
      >
        {hasItems && (expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />)}
        <span className="mr-auto font-medium text-[var(--text-primary)]">{t("sx.sidebar.bgTasks")}</span>
        {(backgroundTasks?.managedByHub || hubDaemonManaged) && (
          <span className="font-mono text-[10px] text-[var(--text-muted)]">Hub</span>
        )}
        {approvals.length > 0 && (
          <span data-testid="sidebar-bg-pending-count" className="rounded-full bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--status-warn)]">
            {t("sx.sidebar.bgPendingBadge", { count: approvals.length })}
          </span>
        )}
        {running > 0 && (
          <span data-testid="sidebar-bg-running-count" className="rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--accent-primary)]">
            {t("sx.sidebar.bgRunningBadge", { count: running })}
          </span>
        )}
      </button>

      {stale && (
        <div role="alert" className="mt-1 flex items-center justify-between gap-1 px-1 text-[var(--status-warn)]">
          {t("sx.sidebar.bgStale")}
          <button
            type="button"
            data-testid="sidebar-bg-retry"
            disabled={busy}
            onClick={() => void perform(async () => { await useDesktopStore.getState().refreshBackgroundTasks(); })}
            className="shrink-0 rounded px-1 py-0.5 text-[var(--accent-primary)] hover:underline disabled:opacity-50"
          >
            {t("sx.sidebar.bgRetry")}
          </button>
        </div>
      )}
      {notice && <div role="status" className="mt-1 px-1 text-[var(--text-primary)]">{notice}</div>}

      {hasItems && (
        <div
          id={listId}
          data-testid="sidebar-bg-list"
          hidden={!expanded}
          className="mt-1 max-h-[min(32vh,19rem)] space-y-1 overflow-y-auto overscroll-contain"
        >
          {expanded && approvals.map((item) => {
            const risk = item.risk?.trim().toLowerCase();
            const low = risk === "low";
            const medium = risk === "medium";
            const blocked = risk === "blocked";
            const remaining = approvalRemainingSeconds(item, nowMs);
            const disabled = stale || busy || remaining === 0 || !item.id.trim();
            const title = titles.get(item.sessionId) || item.sessionId.slice(0, 8);
            const project = resolveSessionProjectLabel(item.cwd, projects, t);
            return (
              <div
                key={JSON.stringify([item.cwd, item.sessionId, item.id])}
                data-testid={`sidebar-bg-approval-${item.id}`}
                className="rounded-md border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)]/45 px-2 py-1.5"
              >
                <div className="flex items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate font-medium text-[var(--text-primary)]" title={item.toolName}>{item.toolName}</span>
                  <span className={low ? "text-[var(--status-ok)]" : medium ? "text-[var(--status-warn)]" : "text-[var(--status-danger)]"}>
                    {t(low ? "ccs.approvals.low" : medium ? "ccs.approvals.medium" : blocked ? "ccs.approvals.blocked" : "ccs.approvals.high")}
                  </span>
                  {!stale && remaining !== null && (
                    <span className="tabular-nums">
                      {remaining === 0 ? t("sx.sidebar.bgExpired") : t("sx.sidebar.bgRemaining", { count: remaining })}
                    </span>
                  )}
                  {item.timeoutMs === 0 && <span>{t("ccs.approvals.noTimeout")}</span>}
                </div>
                {item.sessionId && !item.sessionId.startsWith("queue:") ? (
                  <button
                    type="button"
                    data-testid={`sidebar-bg-locate-${item.id}`}
                    title={`${item.cwd}\n${title}`}
                    aria-label={t("sx.sidebar.bgOpenSession", { title: `${project} · ${title}` })}
                    onClick={() => void locate(item)}
                    className="mt-0.5 flex w-full items-center gap-1 text-left text-[var(--accent-primary)] hover:underline"
                  >
                    <span className="truncate">{project} · {title}</span>
                    <ArrowUpRight size={12} className="shrink-0" />
                  </button>
                ) : <div className="truncate" title={item.cwd}>{project}</div>}
                <div className="mt-0.5 max-h-24 select-text overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                  {item.summary || item.reason}
                </div>
                <div className="mt-1.5 flex gap-1.5">
                  <button
                    type="button"
                    data-testid={`sidebar-bg-deny-${item.id}`}
                    disabled={disabled}
                    onClick={() => void resolve(item, "deny")}
                    className="flex-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1 py-1 hover:text-[var(--text-primary)] disabled:opacity-50"
                  >
                    {t("sx.sidebar.bgDeny")}
                  </button>
                  <button
                    type="button"
                    data-testid={`sidebar-bg-approve-${item.id}`}
                    disabled={disabled || blocked}
                    onClick={() => void resolve(item, "approve")}
                    className="flex-1 rounded bg-[var(--accent-primary)] px-1 py-1 font-medium text-[var(--accent-ink)] hover:opacity-90 disabled:opacity-50"
                  >
                    {t("sx.sidebar.bgApprove")}
                  </button>
                </div>
              </div>
            );
          })}

          {expanded && active.map((session) => {
            const { sessionId, isRunning, runStartedAtMs } = session;
            const title = titles.get(sessionId) || sessionId;
            const project = resolveSessionProjectLabel(session.cwd, projects, t);
            const stoppable = canStopBackgroundRun(session);
            const confirming = !stale && stoppable && confirm?.sessionId === sessionId &&
              confirm.runStartedAtMs === runStartedAtMs;
            return (
              <div
                key={sessionId}
                className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 px-1 hover:border-[var(--border-strong)]"
              >
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    data-testid={`sidebar-bg-session-${sessionId}`}
                    title={`${session.cwd}\n${title}`}
                    aria-label={t("sx.sidebar.bgOpenSession", { title: `${project} · ${title}` })}
                    onClick={() => void locate(session)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 px-1 py-1 text-left hover:text-[var(--accent-primary)]"
                  >
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${session.pendingApprovalCount > 0
                      ? "bg-[var(--status-warn)]" : isRunning ? "bg-[var(--accent-primary)]" : "bg-[var(--text-muted)]"}`} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{title}</span>
                      <span className="block truncate text-[10px] text-[var(--text-muted)]">
                        {project}{session.detached && ` · ${t("sx.sidebar.bgDetached")}`}
                      </span>
                      {isRunning && !stoppable && (
                        <span className="block text-[10px] text-[var(--accent-primary)]">{t("sx.sidebar.bgStopInSession")}</span>
                      )}
                    </span>
                    {isRunning && !stale && (
                      <span className="shrink-0 font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                        {formatElapsedCompact(backgroundElapsedMs(session, backgroundTasks?.updatedAt ?? "", nowMs))}
                      </span>
                    )}
                  </button>
                  {stoppable && !confirming && (
                    <button
                      type="button"
                      data-testid={`sidebar-bg-stop-${sessionId}`}
                      aria-label={t("sx.sidebar.bgStop", { title })}
                      title={t("sx.sidebar.bgStop", { title })}
                      disabled={busy || stale}
                      onClick={() => setConfirm({ sessionId, runStartedAtMs: session.runStartedAtMs })}
                      className="rounded p-1.5 hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)] disabled:opacity-50"
                    >
                      <Square size={12} />
                    </button>
                  )}
                </div>
                {confirming && (
                  <div className="flex items-center gap-1 px-1 pb-1">
                    <button
                      type="button"
                      data-testid={`sidebar-bg-confirm-stop-${sessionId}`}
                      disabled={busy}
                      onClick={() => void stop(confirm)}
                      className="flex-1 rounded bg-[var(--status-danger-soft)] px-1 py-1 font-medium text-[var(--status-danger)]"
                    >
                      {t("sx.sidebar.bgConfirmStop")}
                    </button>
                    <button
                      type="button"
                      className="flex items-center gap-0.5 rounded px-1 py-1 hover:bg-[var(--bg-canvas)]"
                      onClick={() => setConfirm(null)}
                    >
                      <X size={11} />{t("sx.sidebar.cancel")}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
