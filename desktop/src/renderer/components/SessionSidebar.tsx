import React, { useMemo, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  Clock,
  Code2,
  MessageSquare,
  Pin,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  SplitSquareHorizontal,
  Users,
  X
} from "lucide-react";
import type { DesktopSessionInfo } from "@shared/protocol";
import { translate, type Locale } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";

function extractProjectName(cwd: string): string {
  const parts = cwd.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? (cwd || "workspace");
}

function formatRelativeTime(isoOrMs: string | number, locale: Locale): string {
  const ts = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return translate(locale, "justNow");
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return translate(locale, "minutesAgo", { n: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return translate(locale, "hoursAgo", { n: hours });
  const days = Math.floor(hours / 24);
  return translate(locale, "daysAgo", { n: days });
}

export const SessionSidebar: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const topMode = useDesktopStore((s) => s.topMode);
  const sidebarView = useDesktopStore((s) => s.sidebarView);
  const sessions = useDesktopStore((s) => s.sessions);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const splitSessionId = useDesktopStore((s) => s.splitSessionId);
  const sessionMeta = useDesktopStore((s) => s.sessionMeta);
  const sessionFilter = useDesktopStore((s) => s.sessionFilter);
  const sessionGroupBy = useDesktopStore((s) => s.sessionGroupBy);
  const scheduledTasks = useDesktopStore((s) => s.scheduledTasks);
  const approvals = useDesktopStore((s) => s.approvals);

  const setTopMode = useDesktopStore((s) => s.setTopMode);
  const setSidebarView = useDesktopStore((s) => s.setSidebarView);
  const createSession = useDesktopStore((s) => s.createSession);
  const selectSession = useDesktopStore((s) => s.selectSession);
  const setSessionFilter = useDesktopStore((s) => s.setSessionFilter);
  const setSessionGroupBy = useDesktopStore((s) => s.setSessionGroupBy);
  const pinSession = useDesktopStore((s) => s.pinSession);
  const archiveSession = useDesktopStore((s) => s.archiveSession);
  const setSettingsOpen = useDesktopStore((s) => s.setSettingsOpen);

  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);

  const enabledSchedulesCount = scheduledTasks.filter((t) => t.enabled).length;

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = sessions.filter((session) => {
      const meta = sessionMeta[session.id];
      const archived = Boolean(meta?.archived);
      if (sessionFilter === "archived" ? !archived : archived) {
        return false;
      }
      if (!q) return true;
      const title = (meta?.customName || session.name || session.firstMessage || session.id).toLowerCase();
      const project = extractProjectName(session.cwd).toLowerCase();
      const branch = (session.branch || "").toLowerCase();
      return title.includes(q) || project.includes(q) || branch.includes(q);
    });

    return list.sort((a, b) => {
      const pinA = sessionMeta[a.id]?.pinned ? 1 : 0;
      const pinB = sessionMeta[b.id]?.pinned ? 1 : 0;
      if (pinA !== pinB) return pinB - pinA;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
  }, [query, sessionFilter, sessionMeta, sessions]);

  const groupedSessions = useMemo(() => {
    if (sessionGroupBy === "recent") {
      return [{ label: null as string | null, items: filteredSessions }];
    }
    const groups = new Map<string, DesktopSessionInfo[]>();
    for (const s of filteredSessions) {
      const proj = extractProjectName(s.cwd);
      const bucket = groups.get(proj);
      if (bucket) {
        bucket.push(s);
      } else {
        groups.set(proj, [s]);
      }
    }
    return Array.from(groups.entries()).map(([label, items]) => ({ label, items }));
  }, [filteredSessions, sessionGroupBy]);

  const handleNewSession = async () => {
    if (creating) return;
    setCreating(true);
    try {
      await createSession();
    } finally {
      setCreating(false);
    }
  };

  return (
    <aside className="flex h-full w-full flex-col overflow-hidden border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] select-none">
      {/* Top Mode Switcher: [ Chat | Code ] above New session & Sessions */}
      <div className="border-b border-[var(--border-subtle)] px-2.5 pt-2.5 pb-2">
        <div
          role="tablist"
          aria-label="Workspace mode"
          className="grid grid-cols-2 gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/75 p-0.5"
        >
          {(
            [
              { id: "chat" as const, labelKey: "navChat" as const, icon: MessageSquare },
              { id: "code" as const, labelKey: "navCode" as const, icon: Code2 }
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = sidebarView === "sessions" && topMode === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTopMode(item.id)}
                className={`flex h-7 items-center justify-center gap-1.5 rounded-md text-[12px] font-medium transition-all ${
                  active
                    ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-[0_1px_2px_rgba(0,0,0,0.22)] ring-1 ring-[var(--border-strong)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/60 hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon
                  className={`h-3.5 w-3.5 ${
                    active ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)]"
                  }`}
                />
                <span>{translate(locale, item.labelKey)}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Top Action Block: + New session, Cowork, Scheduled, Customize */}
      <div className="space-y-1 border-b border-[var(--border-subtle)] p-2.5">
        <button
          type="button"
          onClick={() => void handleNewSession()}
          disabled={creating}
          className="flex h-8 w-full items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-2.5 text-[12.5px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] disabled:opacity-60"
        >
          <span className="flex items-center gap-2">
            <span className="flex h-4.5 w-4.5 items-center justify-center rounded-md bg-[var(--accent-soft)] text-[var(--accent-primary)]">
              <Plus className="h-3 w-3 stroke-[2.25]" />
            </span>
            <span>{translate(locale, "newSession")}</span>
          </span>
          <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
            Ctrl+N
          </kbd>
        </button>

        <div className="pt-1 space-y-0.5">
          <button
            type="button"
            onClick={() => setSidebarView(sidebarView === "cowork" ? "sessions" : "cowork")}
            className={`flex h-8 w-full items-center justify-between rounded-lg px-2.5 text-[12.5px] transition-colors ${
              sidebarView === "cowork"
                ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="flex items-center gap-2">
              <Users
                className={`h-3.5 w-3.5 ${
                  sidebarView === "cowork"
                    ? "text-[var(--accent-primary)]"
                    : "text-[var(--text-muted)]"
                }`}
              />
              <span>{translate(locale, "navCowork")}</span>
            </span>
            {approvals.length > 0 && (
              <span className="tabular-nums rounded-full bg-[var(--status-warn-soft)] px-1.5 py-0.2 font-mono text-[10px] font-medium text-[var(--status-warn)]">
                {approvals.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setSidebarView(sidebarView === "scheduled" ? "sessions" : "scheduled")}
            className={`flex h-8 w-full items-center justify-between rounded-lg px-2.5 text-[12.5px] transition-colors ${
              sidebarView === "scheduled"
                ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="flex items-center gap-2">
              <Clock
                className={`h-3.5 w-3.5 ${
                  sidebarView === "scheduled"
                    ? "text-[var(--accent-primary)]"
                    : "text-[var(--text-muted)]"
                }`}
              />
              <span>{translate(locale, "navScheduled")}</span>
            </span>
            {enabledSchedulesCount > 0 && (
              <span className="tabular-nums rounded-full bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-muted)]">
                {enabledSchedulesCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setSidebarView(sidebarView === "customize" ? "sessions" : "customize")}
            className={`flex h-8 w-full items-center justify-between rounded-lg px-2.5 text-[12.5px] transition-colors ${
              sidebarView === "customize"
                ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="flex items-center gap-2">
              <SlidersHorizontal
                className={`h-3.5 w-3.5 ${
                  sidebarView === "customize"
                    ? "text-[var(--accent-primary)]"
                    : "text-[var(--text-muted)]"
                }`}
              />
              <span>{translate(locale, "navCustomize")}</span>
            </span>
          </button>
        </div>
      </div>

      {/* Filter & Grouping Controls */}
      <div className="space-y-2 border-b border-[var(--border-subtle)] px-2.5 py-2">
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2.5 h-3 w-3 text-[var(--text-muted)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={translate(locale, "filterSessionsPlaceholder")}
            className="h-7 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] pl-7 pr-6 text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none transition-colors focus:border-[var(--accent-primary)]/70"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="absolute right-1.5 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        <div className="flex items-center justify-between gap-1.5">
          {/* Active / Archived */}
          <div className="inline-flex rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-0.5 text-[10.5px]">
            <button
              type="button"
              onClick={() => setSessionFilter("active")}
              className={`rounded px-2 py-0.5 font-medium transition-colors ${
                sessionFilter === "active"
                  ? "bg-[var(--bg-surface)] text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
              }`}
            >
              {translate(locale, "filterActive")}
            </button>
            <button
              type="button"
              onClick={() => setSessionFilter("archived")}
              className={`rounded px-2 py-0.5 font-medium transition-colors ${
                sessionFilter === "archived"
                  ? "bg-[var(--bg-surface)] text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
              }`}
            >
              {translate(locale, "filterArchived")}
            </button>
          </div>

          {/* Recent / Project */}
          <div className="inline-flex rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-0.5 text-[10.5px]">
            <button
              type="button"
              onClick={() => setSessionGroupBy("recent")}
              className={`rounded px-2 py-0.5 font-medium transition-colors ${
                sessionGroupBy === "recent"
                  ? "bg-[var(--bg-surface)] text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
              }`}
            >
              {translate(locale, "groupRecent")}
            </button>
            <button
              type="button"
              onClick={() => setSessionGroupBy("project")}
              className={`rounded px-2 py-0.5 font-medium transition-colors ${
                sessionGroupBy === "project"
                  ? "bg-[var(--bg-surface)] text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
              }`}
            >
              {translate(locale, "groupProject")}
            </button>
          </div>
        </div>
      </div>

      {/* Session List: Strict 2-line compact cards */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {filteredSessions.length === 0 ? (
          <div className="mx-1 rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-5 text-center text-[11.5px] text-[var(--text-muted)]">
            {sessions.length === 0
              ? translate(locale, "noSessions")
              : translate(locale, "noSessionsFiltered")}
          </div>
        ) : (
          <div className="space-y-3">
            {groupedSessions.map((group) => (
              <div key={group.label ?? "__recent__"} className="space-y-0.5">
                {group.label && (
                  <div className="px-2 pb-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    {group.label}
                  </div>
                )}

                {group.items.map((session) => {
                  const meta = sessionMeta[session.id];
                  const isPinned = Boolean(meta?.pinned);
                  const isArchived = Boolean(meta?.archived);
                  const isActive =
                    sidebarView === "sessions" && session.id === activeSessionId;
                  const isSplit = session.id === splitSessionId;
                  const title =
                    meta?.customName ||
                    session.name ||
                    session.firstMessage ||
                    session.id.slice(0, 8);
                  const projectName = extractProjectName(session.cwd);
                  const relTime = formatRelativeTime(session.updatedAt, locale);

                  const metaLineParts = [projectName];
                  if (session.branch) metaLineParts.push(session.branch);
                  if (relTime) metaLineParts.push(relTime);

                  return (
                    <div
                      key={session.id}
                      role="button"
                      tabIndex={0}
                      title={translate(locale, "splitCompareHint")}
                      onClick={(e) => {
                        const isSplitClick = e.ctrlKey || e.metaKey;
                        void selectSession(session, isSplitClick ? { split: true } : undefined);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          void selectSession(
                            session,
                            e.ctrlKey || e.metaKey ? { split: true } : undefined
                          );
                        }
                      }}
                      className={`group relative flex cursor-pointer flex-col gap-0.5 rounded-lg border px-2.5 py-2 transition-colors ${
                        isActive
                          ? "border-[var(--accent-primary)]/40 bg-[var(--bg-active)]"
                          : isSplit
                            ? "border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)]"
                            : "border-transparent hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      {/* Row 1: status dot + title + pin/archive actions */}
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          {session.isRunning ? (
                            <span
                              title={translate(locale, "sessionRunning")}
                              className="animate-equaxis-pulse h-2 w-2 shrink-0 rounded-full bg-[var(--accent-primary)]"
                            />
                          ) : isActive ? (
                            <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--status-ok)]" />
                          ) : (
                            <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--text-muted)]/55" />
                          )}
                          <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                            {title}
                          </span>
                        </div>

                        <div className="flex shrink-0 items-center gap-0.5">
                          {isSplit && (
                            <SplitSquareHorizontal className="mr-0.5 h-3 w-3 text-[var(--status-warn)]" />
                          )}

                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void pinSession(session.id);
                            }}
                            title={
                              isPinned
                                ? translate(locale, "unpinSession")
                                : translate(locale, "pinSession")
                            }
                            className={`rounded p-1 transition-opacity ${
                              isPinned
                                ? "text-[var(--accent-primary)] opacity-100"
                                : "text-[var(--text-muted)] opacity-0 hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] group-hover:opacity-100"
                            }`}
                          >
                            <Pin className="h-3 w-3" />
                          </button>

                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void archiveSession(session.id);
                            }}
                            title={
                              isArchived
                                ? translate(locale, "unarchiveSession")
                                : translate(locale, "archiveSession")
                            }
                            className="rounded p-1 text-[var(--text-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] group-hover:opacity-100"
                          >
                            {isArchived ? (
                              <ArchiveRestore className="h-3 w-3" />
                            ) : (
                              <Archive className="h-3 w-3" />
                            )}
                          </button>
                        </div>
                      </div>

                      {/* Row 2: project · branch · relative time */}
                      <div className="truncate pl-4 text-[11px] text-[var(--text-muted)]">
                        {metaLineParts.join(" · ")}
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Bottom Bar: Settings trigger */}
      <div className="border-t border-[var(--border-subtle)] p-2">
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-[12.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <Settings className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <span>{translate(locale, "settingsLabel")}</span>
        </button>
      </div>
    </aside>
  );
};
