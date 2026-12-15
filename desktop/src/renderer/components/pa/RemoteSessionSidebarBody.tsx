import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Clock,
  FolderOpen,
  Play,
  Plus,
  RefreshCw,
  Search,
  Square,
  Trash2,
  X
} from "lucide-react";
import type { PaRemoteSessionSummary } from "@shared/protocol";
import { useT } from "../../lib/i18n";
import { formatCompactRelativeAge } from "../../lib/sidebar-projects";
import { normalizeClientPath } from "../../store/slices/types";
import { useDesktopStore } from "../../store/useDesktopStore";
import { EquaxisSelect } from "../ui/EquaxisSelect";

function extractBasename(rawPath: string): string {
  const clean = rawPath.trim().replace(/[\\/]+$/, "");
  if (!clean) return "";
  const parts = clean.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? clean;
}

interface MergedRemoteSession extends PaRemoteSessionSummary {
  pendingApprovalCount: number;
  startedAt?: string;
}

export interface RemoteSessionSidebarBodyProps {
  onSessionSelected?: () => void;
}

/** 远程节点专属侧边栏主体：项目切换、搜索、新建远程对话、会话列表与离线队列 */
export const RemoteSessionSidebarBody: React.FC<RemoteSessionSidebarBodyProps> = ({
  onSessionSelected
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const paState = useDesktopStore((s) => s.paState);
  const paActiveNodeId = useDesktopStore((s) => s.paActiveNodeId);
  const paSelectedProjectByNode = useDesktopStore((s) => s.paSelectedProjectByNode);
  const paSessionsByNode = useDesktopStore((s) => s.paSessionsByNode);
  const paActiveSessionByNode = useDesktopStore((s) => s.paActiveSessionByNode);
  const paLiveApprovalsByNode = useDesktopStore((s) => s.paLiveApprovalsByNode);

  const paSelectRemoteProject = useDesktopStore((s) => s.paSelectRemoteProject);
  const paLoadRemoteSessions = useDesktopStore((s) => s.paLoadRemoteSessions);
  const paSelectRemoteSession = useDesktopStore((s) => s.paSelectRemoteSession);
  const paStartNewRemoteSession = useDesktopStore((s) => s.paStartNewRemoteSession);
  const paAbortRemoteSession = useDesktopStore((s) => s.paAbortRemoteSession);
  const paOfflineAction = useDesktopStore((s) => s.paOfflineAction);

  const t = useT(locale);
  const [searchQuery, setSearchQuery] = useState("");
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const nodeId = paActiveNodeId;
  const fleetNodes = paState?.fleet.nodes ?? [];
  const activeNode = fleetNodes.find((n) => n.nodeId === nodeId) ?? null;
  const projects = useMemo(() => activeNode?.projects ?? [], [activeNode?.projects]);
  const selectedCwd = paSelectedProjectByNode[nodeId] ?? projects[0]?.path ?? "";
  const sessionsCache = paSessionsByNode[nodeId];
  const activeSession = paActiveSessionByNode[nodeId] ?? null;
  const offlineQueue = paState?.fleet.offlineQueue ?? [];

  useEffect(() => {
    setSearchQuery("");
  }, [nodeId]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) clearTimeout(debounceRef.current);
    };
  }, []);

  const handleQueryChange = (nextQuery: string) => {
    setSearchQuery(nextQuery);
    if (debounceRef.current !== null) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      if (activeNode?.online) {
        void paLoadRemoteSessions(nodeId, {
          cwd: selectedCwd || undefined,
          query: nextQuery.trim()
        });
      }
    }, 260);
  };

  const projectOptions = useMemo(() => {
    const base = projects.map((p) => ({
      value: p.path,
      label: p.name || extractBasename(p.path) || p.path,
      description: p.path
    }));
    return [
      { value: "__all__", label: t("pa.sidebar.allProjects") },
      ...base
    ];
  }, [projects, t]);

  const mergedSessions = useMemo(() => {
    const byId = new Map<string, MergedRemoteSession>();
    const byFile = new Map<string, MergedRemoteSession>();
    const list: MergedRemoteSession[] = [];

    for (const item of sessionsCache?.sessions ?? []) {
      const merged: MergedRemoteSession = { ...item, pendingApprovalCount: 0 };
      list.push(merged);
      if (merged.sessionId) byId.set(merged.sessionId, merged);
      if (merged.sessionFile) byFile.set(normalizeClientPath(merged.sessionFile), merged);
    }

    for (const live of activeNode?.sessions ?? []) {
      const normFile = live.sessionFile ? normalizeClientPath(live.sessionFile) : "";
      const hit = byId.get(live.sessionId) ?? (normFile ? byFile.get(normFile) : undefined);
      if (hit) {
        hit.isRunning = Boolean(live.isRunning);
        hit.status = live.status;
        hit.pendingApprovalCount = live.pendingApprovalCount || 0;
        if (live.modelLabel) hit.modelLabel = live.modelLabel;
        if (live.permissionMode) hit.permissionMode = live.permissionMode;
        if (live.startedAt) hit.startedAt = live.startedAt;
      } else {
        const created: MergedRemoteSession = {
          sessionId: live.sessionId,
          sessionFile: live.sessionFile ?? "",
          cwd: live.cwd ?? "",
          title: live.sessionId,
          preview: "",
          messageCount: 0,
          updatedAt: live.startedAt || new Date().toISOString(),
          isRunning: Boolean(live.isRunning),
          status: live.status,
          pendingApprovalCount: live.pendingApprovalCount || 0,
          ...(live.permissionMode ? { permissionMode: live.permissionMode } : {}),
          ...(live.modelLabel ? { modelLabel: live.modelLabel } : {}),
          ...(live.startedAt ? { startedAt: live.startedAt } : {})
        };
        list.unshift(created);
        byId.set(created.sessionId, created);
      }
    }

    const q = searchQuery.trim().toLowerCase();
    const cwdNorm = selectedCwd ? normalizeClientPath(selectedCwd) : "";
    const filtered = list.filter((item) => {
      if (cwdNorm && item.cwd && normalizeClientPath(item.cwd) !== cwdNorm) return false;
      if (!q) return true;
      return `${item.title} ${item.preview} ${item.sessionId} ${item.cwd}`.toLowerCase().includes(q);
    });

    return filtered.sort((a, b) => {
      if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
      const tA = Date.parse(a.updatedAt || a.startedAt || "") || 0;
      const tB = Date.parse(b.updatedAt || b.startedAt || "") || 0;
      return tB - tA;
    });
  }, [sessionsCache?.sessions, activeNode?.sessions, searchQuery, selectedCwd]);

  const pendingApprovalsCount = useMemo(() => {
    const ids = new Set((activeNode?.pendingApprovals ?? []).map((a) => a.id));
    for (const a of Object.values(paLiveApprovalsByNode[nodeId] ?? {})) {
      ids.add(a.id);
    }
    return activeNode?.online ? ids.size : 0;
  }, [activeNode?.pendingApprovals, activeNode?.online, paLiveApprovalsByNode, nodeId]);

  return (
    <div data-testid="remote-session-sidebar-body" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* 新建远程对话 + 项目切换 + 搜索 */}
      <div className="space-y-2 border-b border-[var(--border-subtle)] p-2.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="remote-new-session-btn"
            onClick={() => {
              paStartNewRemoteSession(nodeId, selectedCwd);
              onSessionSelected?.();
            }}
            className="flex h-8.5 min-w-0 flex-1 items-center gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[13px] font-medium text-[var(--text-primary)] transition-all hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] active:scale-[0.985]"
          >
            <span className="flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-md bg-[var(--accent-soft)] text-[var(--accent-primary)]">
              <Plus className="h-3.5 w-3.5 stroke-2" />
            </span>
            <span className="truncate">{t("pa.sidebar.newRemoteChat")}</span>
          </button>
          <button
            type="button"
            data-testid="remote-refresh-sessions-btn"
            aria-label={t("pa.sidebar.refreshSessionsAria")}
            title={t("pa.sidebar.refreshSessionsAria")}
            disabled={Boolean(sessionsCache?.loading) || !activeNode?.online}
            onClick={() =>
              void paLoadRemoteSessions(nodeId, {
                cwd: selectedCwd || undefined,
                query: searchQuery.trim()
              })
            }
            className="flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-45"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${sessionsCache?.loading ? "animate-spin" : ""}`} />
          </button>
        </div>

        {projects.length > 0 && (
          <div className="space-y-1">
            <div className="flex items-center gap-1 px-0.5 text-[10.5px] font-medium text-[var(--text-muted)]">
              <FolderOpen className="h-3 w-3 shrink-0" />
              <span>{t("pa.sidebar.projectLabel")}</span>
            </div>
            <EquaxisSelect<string>
              size="sm"
              className="w-full"
              ariaLabel={t("pa.sidebar.projectLabel")}
              dataTestId="remote-project-select"
              value={selectedCwd || "__all__"}
              options={projectOptions}
              onChange={(val) =>
                void paSelectRemoteProject(nodeId, val === "__all__" ? "" : val)
              }
            />
          </div>
        )}

        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2 h-3 w-3 text-[var(--text-muted)]" />
          <input
            value={searchQuery}
            onChange={(e) => handleQueryChange(e.target.value)}
            placeholder={t("pa.sidebar.searchPlaceholder")}
            aria-label={t("pa.sidebar.searchPlaceholder")}
            data-testid="remote-session-search-input"
            className="h-7 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-6 pl-6.5 text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
          />
          {searchQuery && (
            <button
              type="button"
              aria-label={t("pa.sidebar.clearSearchAria")}
              onClick={() => handleQueryChange("")}
              className="absolute right-1.5 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {pendingApprovalsCount > 0 && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--status-warn)]">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">
            {t("pa.sidebar.pendingApprovalsNotice", { count: pendingApprovalsCount })}
          </span>
        </div>
      )}

      {/* 会话数量栏 */}
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)]/70 px-2.5 py-1.5 text-[11.5px] font-semibold text-[var(--text-muted)]">
        <span>{t("pa.sidebar.sessionsCount", { count: mergedSessions.length })}</span>
        {sessionsCache?.loading && (
          <span className="text-[10.5px] font-normal text-[var(--accent-primary)]">
            {t("pa.sidebar.loadingSessions")}
          </span>
        )}
      </div>

      {sessionsCache?.error && (
        <div className="mx-2 mt-2 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2.5 py-1.5 text-[11px] text-[var(--status-danger)]">
          {sessionsCache.error}
        </div>
      )}

      {/* 远程会话列表 */}
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto px-2 py-2">
        {mergedSessions.length === 0 ? (
          <div className="px-3 py-6 text-center text-[11.5px] leading-relaxed text-[var(--text-muted)]">
            {activeNode?.online ? t("pa.sidebar.emptyOnline") : t("pa.sidebar.emptyOffline")}
          </div>
        ) : (
          mergedSessions.map((item) => {
            const isSelected =
              activeSession?.sessionId === item.sessionId ||
              (Boolean(activeSession?.sessionFile) &&
                Boolean(item.sessionFile) &&
                normalizeClientPath(activeSession?.sessionFile ?? "") ===
                  normalizeClientPath(item.sessionFile));
            const title = item.title || item.sessionId;
            const age = formatCompactRelativeAge(item.updatedAt || item.startedAt || "");

            return (
              <div
                key={`${item.sessionId}-${item.sessionFile}`}
                data-testid={`remote-session-row-${item.sessionId}`}
                className={`group flex items-start justify-between gap-1 rounded-lg px-2 py-1.5 transition-colors ${
                  isSelected
                    ? "eq-active-anchor bg-[var(--bg-active)] text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    void paSelectRemoteSession(nodeId, {
                      sessionId: item.sessionId,
                      sessionFile: item.sessionFile,
                      cwd: item.cwd
                    });
                    onSessionSelected?.();
                  }}
                  className="min-w-0 flex-1 text-left"
                >
                  <div className="flex items-center gap-1.5">
                    {item.pendingApprovalCount > 0 ? (
                      <span
                        title={t("pa.sidebar.statusPendingApproval")}
                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-warn)]"
                      />
                    ) : item.isRunning ? (
                      <span
                        title={t("pa.sidebar.statusRunning")}
                        className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--status-ok)]"
                      />
                    ) : null}
                    <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                      {title}
                    </span>
                  </div>
                  {item.preview && (
                    <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                      {item.preview}
                    </div>
                  )}
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                    {item.cwd && <span className="truncate max-w-[96px]">{extractBasename(item.cwd)}</span>}
                    {age && <span className="tabular-nums">{age}</span>}
                    {item.modelLabel && (
                      <span className="truncate rounded bg-[var(--bg-canvas)]/80 px-1 py-0.2 font-mono">
                        {item.modelLabel}
                      </span>
                    )}
                  </div>
                </button>
                {item.isRunning && (
                  <button
                    type="button"
                    aria-label={t("pa.sidebar.stopSessionAria", { title })}
                    title={t("pa.sidebar.stopSessionAria", { title })}
                    onClick={(e) => {
                      e.stopPropagation();
                      void paAbortRemoteSession(nodeId, item.sessionId);
                    }}
                    className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--status-danger)] transition-colors hover:bg-[var(--status-danger-soft)]"
                  >
                    <Square className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })
        )}

        {/* 离线队列 */}
        {offlineQueue.length > 0 && (
          <div className="mt-3 border-t border-[var(--border-subtle)] pt-2">
            <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] font-semibold text-[var(--text-muted)]">
              <Clock className="h-3 w-3" />
              <span>{t("pa.sidebar.offlineQueueTitle", { count: offlineQueue.length })}</span>
            </div>
            <div className="space-y-1.5">
              {offlineQueue.map((item) => {
                const targetNode = fleetNodes.find((n) => n.nodeId === item.nodeId);
                const promptPreview =
                  typeof item.payload?.prompt === "string"
                    ? item.payload.prompt
                    : item.action;
                return (
                  <div
                    key={item.id}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-2 py-1.5 text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {targetNode?.name || item.nodeId}
                      </span>
                      <span
                        className={`shrink-0 rounded px-1 py-0.2 text-[10px] ${
                          targetNode?.online
                            ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                            : "bg-[var(--bg-canvas)] text-[var(--text-muted)]"
                        }`}
                      >
                        {targetNode?.online
                          ? t("pa.sidebar.offlineReady")
                          : t("pa.sidebar.offlineWaiting")}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate text-[10.5px] text-[var(--text-muted)]">
                      {promptPreview}
                    </div>
                    <div className="mt-1.5 flex items-center justify-end gap-1">
                      {targetNode?.online && (
                        <button
                          type="button"
                          onClick={() => void paOfflineAction(item.id, "flush")}
                          className="inline-flex items-center gap-1 rounded bg-[var(--accent-primary)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
                        >
                          <Play className="h-2.5 w-2.5" />
                          <span>{t("pa.sidebar.offlineFlush")}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={t("pa.sidebar.offlineDropAria")}
                        title={t("pa.sidebar.offlineDropAria")}
                        onClick={() => void paOfflineAction(item.id, "drop")}
                        className="flex h-5.5 w-5.5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
