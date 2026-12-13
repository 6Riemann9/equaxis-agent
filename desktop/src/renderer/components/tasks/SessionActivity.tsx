import { useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowUpRight, ChevronDown, RefreshCw, Search, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { canStopBackgroundRun } from "../../lib/background-tasks";
import { useT, type I18nKey } from "../../lib/i18n";
import { formatCompactRelativeAge } from "../../lib/sidebar-projects";
import { canEditQueue, matchingSession, runCenterAction, taskRows, type CenterAction, type TaskRow } from "../../lib/task-center";
import { useDesktopStore } from "../../store/useDesktopStore";
import { EquaxisSelect } from "../ui/EquaxisSelect";
import { ActivityDetails } from "./ActivityDetails";

const states = ["all", "waiting", "running", "queued", "paused", "recent"] as const;
type StatusFilter = (typeof states)[number];

const button =
  "inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50";

const badgeStyles: Record<TaskRow["status"], { pill: string; dot: string; pulse?: boolean }> = {
  waiting: {
    pill: "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--status-warn)]",
    dot: "bg-[var(--status-warn)]"
  },
  running: {
    pill: "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]",
    dot: "bg-[var(--status-ok)]",
    pulse: true
  },
  paused: {
    pill: "border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)]/70 text-[var(--status-warn)]",
    dot: "bg-[var(--status-warn)]"
  },
  queued: {
    pill: "border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] text-[var(--accent-primary)]",
    dot: "bg-[var(--accent-primary)]"
  },
  recent: {
    pill: "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]",
    dot: "bg-[var(--text-muted)]"
  }
};

function shortProjectLabel(cwd: string, fallback: string): string {
  if (!cwd) return fallback;
  const trimmed = cwd.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : cwd;
}

export function SessionActivity() {
  const t = useT();
  const activity = useDesktopStore(
    useShallow((s) => ({
      sessions: s.sessions,
      sessionMeta: s.sessionMeta,
      streamingSessionIds: s.streamingSessionIds,
      queuedPromptsBySession: s.queuedPromptsBySession,
      queueHolds: s.queueHolds,
      approvals: s.approvals,
      backgroundTasks: s.backgroundTasks
    }))
  );
  const stale = useDesktopStore((s) => s.backgroundTasksStale);
  const rows = useMemo(() => taskRows(activity), [activity]);
  const projects = useMemo(() => [...new Set(rows.map((row) => row.cwd))].sort(), [rows]);
  const [project, setProject] = useState("*");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [limit, setLimit] = useState(20);
  const [expanded, setExpanded] = useState("");
  const [busy, setBusy] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const [failed, setFailed] = useState(false);
  const locked = useRef(false);
  const [confirmation, setConfirmation] = useState<{ row: TaskRow; action: CenterAction }>();

  /** 先按项目和搜索词筛选，再统计各状态计数，保证状态胶囊数字与当前筛选视角同步 */
  const scopedRows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return rows.filter(
      (row) =>
        (project === "*" || row.cwd === project) &&
        (!term || [row.title, row.cwd, row.id].some((value) => value.toLowerCase().includes(term)))
    );
  }, [rows, search, project]);

  const statusCounts = useMemo(() => {
    const counts: Record<StatusFilter, number> = {
      all: scopedRows.length,
      waiting: 0,
      running: 0,
      queued: 0,
      paused: 0,
      recent: 0
    };
    for (const row of scopedRows) counts[row.status] += 1;
    return counts;
  }, [scopedRows]);

  const visible = useMemo(
    () => (filter === "all" ? scopedRows : scopedRows.filter((row) => row.status === filter)),
    [scopedRows, filter]
  );

  const projectOptions = useMemo(() => {
    const unassignedLabel = t("vm.center.unassigned");
    return [
      { value: "*", label: t("vm.center.projects") },
      ...projects.map((p) => ({
        value: p,
        label: shortProjectLabel(p, unassignedLabel),
        ...(p ? { description: p } : {})
      }))
    ];
  }, [projects, t]);

  function reset() {
    setLimit(20);
    setConfirmation(undefined);
    setExpanded("");
    setFailed(false);
  }

  async function perform(task: () => Promise<boolean>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setConfirmation(undefined);
    setFailed(false);
    try {
      if (!(await task())) setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  async function open(row: TaskRow) {
    if (row.mismatched) return false;
    if (!row.session) await useDesktopStore.getState().refreshSessions();
    const state = useDesktopStore.getState();
    if (state.sidebarView !== "scheduled" || state.taskCenterSection !== "sessions") return false;
    const target = matchingSession(state, row);
    if (!target) return false;
    await state.selectSession(target);
    return true;
  }

  function toggle(row: TaskRow) {
    setConfirmation(undefined);
    setExpanded(expanded === row.key ? "" : row.key);
  }

  function request(row: TaskRow, action: CenterAction) {
    setConfirmation({ row, action });
    setExpanded(row.key);
  }

  const activeConfirmation =
    confirmation && visible.slice(0, limit).some((row) => row.key === confirmation.row.key)
      ? confirmation
      : null;

  return (
    <div className="space-y-3">
      {/* 顶部工具栏：搜索框、项目筛选下拉、刷新 */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex min-w-0 flex-[1_1_220px] items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 focus-within:border-[var(--accent-primary)]">
          <Search aria-hidden className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
          <input
            type="text"
            className="h-8 min-w-0 flex-1 bg-transparent px-2 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
            aria-label={t("vm.center.search")}
            placeholder={t("vm.center.search")}
            value={search}
            onChange={(event) => {
              reset();
              setSearch(event.target.value);
            }}
          />
          {search && (
            <button
              type="button"
              aria-label={t("vm.center.clearSearch")}
              onClick={() => {
                reset();
                setSearch("");
              }}
              className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <EquaxisSelect
          size="sm"
          value={project}
          options={projectOptions}
          searchable={projects.length >= 6}
          ariaLabel={t("vm.center.projects")}
          dataTestId="task-center-project-select"
          className="min-w-[160px] max-w-full flex-[0_1_220px]"
          onChange={(next) => {
            reset();
            setProject(next);
          }}
        />

        <button
          type="button"
          aria-label={t("vm.scheduled.refresh")}
          title={t("vm.scheduled.refresh")}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          disabled={busy}
          onClick={() =>
            void perform(async () => {
              const state = useDesktopStore.getState();
              await Promise.all([state.refreshSessions(), state.refreshBackgroundTasks()]);
              setEpoch((n) => n + 1);
              return true;
            })
          }
        >
          <RefreshCw aria-hidden className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
        </button>
      </div>

      {/* 横向状态计数胶囊过滤条 */}
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("vm.center.all")}>
        {states.map((status) => {
          const count = statusCounts[status];
          const active = filter === status;
          if (status !== "all" && !active && count === 0) return null;
          return (
            <button
              key={status}
              type="button"
              aria-pressed={active}
              onClick={() => {
                reset();
                setFilter(status);
              }}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                active
                  ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] font-medium text-[var(--accent-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              }`}
            >
              {status !== "all" && (
                <span
                  className={`h-1.5 w-1.5 rounded-full ${badgeStyles[status].dot} ${
                    badgeStyles[status].pulse ? "animate-pulse" : ""
                  }`}
                />
              )}
              <span>{t(("vm.center." + status) as I18nKey)}</span>
              <span className="font-mono text-[10.5px] tabular-nums opacity-80">{count}</span>
            </button>
          );
        })}
      </div>

      {(stale || failed) && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-3 py-2 text-xs text-[var(--status-warn)]"
        >
          <AlertTriangle aria-hidden className="h-3.5 w-3.5 shrink-0" />
          <span>{t(stale ? "vm.center.stale" : "vm.center.unavailable")}</span>
        </div>
      )}

      {!visible.length && (
        <p className="rounded-xl border border-dashed border-[var(--border-subtle)] py-12 text-center text-sm text-[var(--text-secondary)]">
          {t("vm.center.none")}
        </p>
      )}

      <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] empty:hidden">
        {visible.slice(0, limit).map((row) => {
          const selected = row.key === expanded;
          const canQueue = canEditQueue(row, activity);
          const confirm = selected && activeConfirmation?.row.key === row.key ? activeConfirmation : null;
          const badge = badgeStyles[row.status];
          return (
            <article key={row.key} className="space-y-3 px-3 py-3 sm:px-4">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="flex min-w-0 flex-[1_1_260px] items-center gap-2 text-left"
                  aria-expanded={selected}
                  onClick={() => toggle(row)}
                >
                  <ChevronDown
                    aria-hidden
                    className={`h-4 w-4 shrink-0 text-[var(--text-secondary)] transition-transform ${selected ? "" : "-rotate-90"}`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-[var(--text-primary)]" title={row.title}>
                      {row.title || t("vm.center.info")}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-[var(--text-secondary)]" title={row.cwd}>
                      {row.cwd || t("vm.center.unassigned")}
                    </span>
                  </span>
                </button>
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${badge.pill}`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${badge.dot} ${badge.pulse ? "animate-pulse" : ""}`} />
                  {t(("vm.center." + row.status) as I18nKey)}
                </span>
                <span title={row.updatedAt} className="text-xs tabular-nums text-[var(--text-muted)]">
                  {formatCompactRelativeAge(row.updatedAt)}
                </span>
                <button
                  type="button"
                  disabled={busy || row.mismatched || !row.id}
                  className={button}
                  onClick={() => void perform(() => open(row))}
                >
                  <span>{t("vm.center.open")}</span>
                  <ArrowUpRight aria-hidden className="h-3.5 w-3.5" />
                </button>
              </div>
              {selected && !row.mismatched && (
                <div className="space-y-3 text-xs leading-relaxed [overflow-wrap:anywhere] sm:pl-6">
                  <ActivityDetails
                    key={JSON.stringify([row.key, row.path, epoch])}
                    row={row}
                    busy={busy || stale}
                    request={(action) => request(row, action)}
                  />
                  <div className="flex flex-wrap items-center gap-2 empty:hidden">
                    {row.queueIds.length > 0 && (
                      <>
                        <span className="rounded bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                          {t("vm.center.enqueued", { count: row.queueIds.length })}
                        </span>
                        {canQueue && row.held !== "editing" ? (
                          <>
                            <button
                              type="button"
                              className={button}
                              disabled={busy || (Boolean(row.held) && stale)}
                              onClick={() => request(row, { type: row.held ? "resume" : "pause" })}
                            >
                              {t(row.held ? "vm.center.resume" : "vm.center.pause")}
                            </button>
                            <button
                              type="button"
                              className={button}
                              disabled={busy}
                              onClick={() => request(row, { type: "clear" })}
                            >
                              {t("vm.center.clear")}
                            </button>
                          </>
                        ) : (
                          <span>{t("vm.center.check")}</span>
                        )}
                      </>
                    )}
                    {row.background && canStopBackgroundRun(row.background) && (
                      <button
                        type="button"
                        className={`${button} border-[var(--status-danger)]/35 text-[var(--status-danger)] hover:bg-[var(--status-danger-soft)]`}
                        disabled={busy || stale}
                        onClick={() => request(row, { type: "stop" })}
                      >
                        {t("vm.center.stop")}
                      </button>
                    )}
                  </div>
                  {confirm && (
                    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
                      <strong>{t(("vm.center." + confirm.action.type) as I18nKey)}</strong>
                      {"approval" in confirm.action && (
                        <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                          {confirm.action.approval.toolName}
                        </span>
                      )}
                      {confirm.action.type === "pause" && <span>{t("vm.center.actionHint")}</span>}
                      <button
                        type="button"
                        className={button}
                        disabled={busy}
                        onClick={() => setConfirmation(undefined)}
                      >
                        {t("vm.center.cancel")}
                      </button>
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2.5 py-1.5 text-xs font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                        disabled={busy}
                        onClick={() =>
                          void perform(() =>
                            runCenterAction(useDesktopStore.getState(), confirm.row, confirm.action)
                          )
                        }
                      >
                        {t("vm.center.confirm")}
                      </button>
                    </div>
                  )}
                </div>
              )}
              {selected && row.mismatched && (
                <div className="text-xs text-[var(--status-warn)]">{t("vm.center.unavailable")}</div>
              )}
            </article>
          );
        })}
      </div>
      {visible.length > limit && (
        <button type="button" className={button} onClick={() => setLimit((n) => n + 20)}>
          {t("vm.center.more")}
        </button>
      )}
    </div>
  );
}
