import React from "react";
import { ChevronDown, ChevronRight, Folder, Laptop, Pin } from "lucide-react";
import type { DesktopSessionInfo } from "@shared/protocol";
import { type Locale, useT } from "../../lib/i18n";
import type { SidebarProjectGroup } from "../../lib/sidebar-projects";
import { EqIcon } from "../EquaxisIcons";

export interface SidebarPinnedSectionProps {
  pinnedSessions: readonly DesktopSessionInfo[];
  hasProjectGroups: boolean;
  showProjectsListLabel: boolean;
  collapsed: boolean;
  isDraggingSession?: boolean;
  isPinnedDropActive?: boolean;
  locale: Locale;
  onToggleCollapsed: () => void;
  renderSessionRow: (
    session: DesktopSessionInfo,
    opts?: { inPinnedSection?: boolean; isFirstInSection?: boolean }
  ) => React.ReactNode;
}

/**
 * 侧边栏独立顶置「已置顶」可折叠会话区及下方「项目列表」过渡标题。
 */
export const SidebarPinnedSection: React.FC<SidebarPinnedSectionProps> = ({
  pinnedSessions,
  hasProjectGroups,
  showProjectsListLabel,
  collapsed,
  isDraggingSession = false,
  isPinnedDropActive = false,
  locale,
  onToggleCollapsed,
  renderSessionRow
}) => {
  const t = useT(locale);
  if (pinnedSessions.length === 0) {
    if (!isDraggingSession) return null;
    return (
      <div
        data-testid="sidebar-pinned-dropzone"
        data-session-drop-pinned="true"
        className={`flex h-9 items-center justify-center gap-1.5 rounded-lg border border-dashed px-2.5 text-[11.5px] font-medium transition-colors ${
          isPinnedDropActive
            ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
            : "border-[var(--border-strong)] bg-[var(--bg-surface)]/55 text-[var(--text-muted)]"
        }`}
      >
        <Pin className="h-3 w-3 shrink-0" />
        <span>{t("sx.sidebar.pinnedDropHint")}</span>
      </div>
    );
  }

  return (
    <>
      <div
        data-testid="sidebar-pinned-section"
        className={
          hasProjectGroups
            ? "space-y-0.5 border-b border-[var(--border-subtle)]/70 pb-2"
            : "space-y-0.5"
        }
      >
        <div
          data-testid="project-header-__pinned__"
          data-session-drop-pinned="true"
          className={`relative z-10 flex h-7 items-center justify-between gap-1 rounded-md px-1.5 text-[12px] transition-colors ${
            isPinnedDropActive
              ? "bg-[var(--accent-soft)] text-[var(--accent-primary)] ring-1 ring-[var(--accent-primary)]/50"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/50 hover:text-[var(--text-primary)]"
          }`}
        >
          <button
            type="button"
            onClick={onToggleCollapsed}
            aria-label={
              collapsed ? t("sx.sidebar.expandGroupAria") : t("sx.sidebar.collapseGroupAria")
            }
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-medium"
          >
            <Pin className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
            <span className="truncate">{t("sx.sidebar.pinnedSectionTitle")}</span>
            {collapsed ? (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            )}
          </button>
          <span className="tabular-nums shrink-0 rounded-full bg-[var(--bg-canvas)]/75 px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
            {pinnedSessions.length}
          </span>
        </div>

        {!collapsed && (
          <div className="space-y-0.5">
            {pinnedSessions.map((session, idx) =>
              renderSessionRow(session, {
                inPinnedSection: true,
                isFirstInSection: idx === 0
              })
            )}
          </div>
        )}
      </div>

      {showProjectsListLabel && hasProjectGroups && (
        <div className="px-2 pt-0.5 text-[11px] font-semibold tracking-wide text-[var(--text-muted)]">
          {t("sx.sidebar.projectsListTitle")}
        </div>
      )}
    </>
  );
};

export interface SidebarGroupLeadingIconProps {
  group: SidebarProjectGroup;
  activeProjectTitle: string;
}

/**
 * 根据分组维度渲染分组头部前导图标或语义圆点。
 */
export const SidebarGroupLeadingIcon: React.FC<SidebarGroupLeadingIconProps> = ({
  group,
  activeProjectTitle
}) => {
  if (group.kind === "project") {
    return (
      <span
        title={group.isActiveProject ? activeProjectTitle : group.path}
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
          group.isActiveProject
            ? "bg-[var(--accent-primary)] ring-2 ring-[var(--accent-soft)]"
            : "bg-[var(--text-muted)]/40"
        }`}
      />
    );
  }
  if (group.kind === "repo") {
    return <EqIcon name="git-branch" size={14} className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />;
  }
  if (group.kind === "environment") {
    if (group.key === "env:worktree") {
      return <EqIcon name="git-branch" size={14} className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />;
    }
    if (group.key === "env:scratch") {
      return <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />;
    }
    return <Laptop className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />;
  }
  if (group.kind === "status") {
    const dotClass =
      group.key === "status:approval"
        ? "bg-[var(--status-warn)]"
        : group.key === "status:running"
          ? "animate-pulse bg-[var(--accent-primary)]"
          : "bg-[var(--text-muted)]/45";
    return <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />;
  }
  return null;
};
