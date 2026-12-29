import { CalendarClock, Home, ListChecks, PanelsTopLeft, Workflow } from "lucide-react";
import React, { Suspense, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import { SessionActivity } from "./SessionActivity";
import { WorkflowEditor } from "./WorkflowEditor";

const PersonalHomePanel = React.lazy(() =>
  import("./PersonalHomePanel").then((m) => ({ default: m.PersonalHomePanel }))
);

const sections = [
  ["sessions", "vm.center.sessions", PanelsTopLeft],
  ["personal", "vm.center.personal", Home],
  ["scheduled", "vm.scheduled.title", CalendarClock],
  ["templates", "vm.center.templates", Workflow]
] as const;

export function TaskCenterView({ children }: { children: ReactNode }) {
  const locale = useDesktopStore((s) => s.locale);
  const t = useT(locale);
  const section = useDesktopStore((s) => s.taskCenterSection);
  const setSidebarView = useDesktopStore((s) => s.setSidebarView);
  const { enabled, waitingCount, runningCount } = useDesktopStore(
    useShallow((s) => {
      const enabledCount = s.scheduledTasks.filter((task) => task.enabled).length;
      const pendingApprovals = new Set<string>();
      for (const a of s.approvals) {
        if (a.status === "pending" && a.sessionId) pendingApprovals.add(a.sessionId);
      }
      for (const a of s.backgroundTasks?.pendingApprovals ?? []) {
        if (a.status === "pending" && a.sessionId) pendingApprovals.add(a.sessionId);
      }
      const running = new Set<string>(s.streamingSessionIds);
      for (const bg of s.backgroundTasks?.sessions ?? []) {
        if (bg.isRunning && bg.sessionId) running.add(bg.sessionId);
      }
      return {
        enabled: enabledCount,
        waitingCount: pendingApprovals.size,
        runningCount: running.size
      };
    })
  );

  return (
    <div
      data-testid="task-center"
      className="h-full w-full overflow-y-auto bg-[var(--bg-canvas)] px-3 py-5 text-[var(--text-primary)] sm:px-6 sm:py-7"
    >
      <div className="mx-auto max-w-5xl space-y-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="flex items-center gap-3 font-display-equaxis text-[24px] font-semibold tracking-tight">
            <ListChecks aria-hidden className="h-6 w-6 text-[var(--accent-primary)]" />
            <span>{t("vm.center.title")}</span>
          </h1>
          {(waitingCount > 0 || runningCount > 0) && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {waitingCount > 0 && (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-2.5 py-0.5 font-medium tabular-nums text-[var(--status-warn)]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--status-warn)]" />
                  {t("vm.center.pending", { count: waitingCount })}
                </span>
              )}
              {runningCount > 0 && (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-2.5 py-0.5 font-medium tabular-nums text-[var(--status-ok)]">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--status-ok)]" />
                  {t("vm.center.running")} · {runningCount}
                </span>
              )}
            </div>
          )}
        </header>

        <nav
          aria-label={t("vm.center.title")}
          className="flex flex-wrap gap-1 border-b border-[var(--border-subtle)] pb-2"
        >
          {sections.map(([id, label, Icon]) => {
            const sessionBadge = waitingCount || runningCount;
            const sessionWarn = waitingCount > 0;
            return (
              <button
                key={id}
                type="button"
                data-testid={"tasks-" + id}
                aria-pressed={section === id}
                className="inline-flex items-center gap-2 rounded-lg px-3 py-2 text-[13px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] aria-pressed:bg-[var(--bg-active)] aria-pressed:text-[var(--text-primary)]"
                onClick={() => setSidebarView("scheduled", id)}
              >
                <Icon aria-hidden className="h-4 w-4" />
                <span>{t(label)}</span>
                {id === "sessions" && sessionBadge > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums ${
                      sessionWarn
                        ? "bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
                        : "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                    }`}
                  >
                    {sessionBadge}
                  </span>
                )}
                {id === "scheduled" && enabled > 0 && (
                  <span className="rounded-full bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                    {enabled}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {section === "sessions" && <SessionActivity />}
        {section === "personal" && (
          <Suspense fallback={null}>
            <PersonalHomePanel />
          </Suspense>
        )}
        {/* Keep unsaved schedule and template edits intact across tab changes. */}
        <div hidden={section !== "scheduled"}>{children}</div>
        <div hidden={section !== "templates"}>
          <WorkflowEditor key={locale} />
        </div>
      </div>
    </div>
  );
}
