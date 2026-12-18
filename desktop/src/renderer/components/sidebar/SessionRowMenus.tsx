import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArchiveRestore,
  ArrowLeftRight,
  Bot,
  ChevronRight,
  FolderInput,
  Monitor,
  Smartphone,
  Unlock
} from "lucide-react";
import {
  COWORK_ENABLED,
  type DesktopSessionInfo,
  type RegisteredProjectItem,
  type TeleportLockState,
  type TeleportTarget
} from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { useT, type Locale } from "../../lib/i18n";
import type { SessionSortBy } from "../../lib/session-order";
import { normalizeProjectPathKey, type SessionGroupBy } from "../../lib/sidebar-projects";
import { EqIcon } from "../EquaxisIcons";
import { NerdTerminalIcon } from "../NerdIcons";
import { SessionExportItem, SessionNewWindowItem } from "./SessionExportItem";

type ViewSubmenu = "group" | "sort" | "advanced" | null;

export { clampPopoverPosition } from "./menu-position";
export { exportSessionHtmlAndDownload } from "./SessionExportItem";

/**
 * 侧边栏会话视图过滤与排序菜单 Props。
 */
export interface SessionViewMenuProps {
  /** Portal 弹出层定位坐标 */
  pos: { top: number; left: number };
  /** 当前界面是否为简体中文 */
  isZh: boolean;
  /** 菜单容器 Ref */
  menuRef: React.RefObject<HTMLDivElement | null>;
  /** 当前分组方式 */
  sessionGroupBy: SessionGroupBy;
  /** 变更分组方式回调 */
  onChangeGroupBy: (groupBy: SessionGroupBy) => void;
  /** 当前排序方式 */
  sortBy: SessionSortBy;
  /** 变更排序方式回调 */
  onChangeSortBy: (sortBy: SessionSortBy) => void;
  /** 当前会话状态筛选（活跃 / 已归档） */
  sessionFilter: "active" | "archived";
  /** 变更状态筛选回调 */
  onChangeFilter: (filter: "active" | "archived") => void;
  /** 是否已展开搜索输入栏 */
  showSearch: boolean;
  /** 切换搜索输入栏显示回调 */
  onToggleSearch: () => void;
  /** 是否处于默认视图配置 */
  isDefaultView: boolean;
  /** 恢复默认视图配置回调 */
  onResetDefaults: () => void;
  /** 一键查看全部活跃会话回调 */
  onViewAll: () => void;
  onOpenHistory?: () => void;
  /** 是否隐藏分组依据菜单项（对话模式隐藏项目分组入口） */
  hideGroupBy?: boolean;
  /** 关闭菜单回调 */
  onClose?: () => void;
}

/**
 * 侧边栏会话分组、排序与筛选视图菜单。
 */
export const SessionViewMenu: React.FC<SessionViewMenuProps> = ({
  pos,
  isZh,
  menuRef,
  sessionGroupBy,
  onChangeGroupBy,
  sortBy,
  onChangeSortBy,
  sessionFilter,
  onChangeFilter,
  showSearch,
  onToggleSearch,
  isDefaultView,
  onResetDefaults,
  onViewAll,
  onOpenHistory,
  hideGroupBy = false,
  onClose
}) => {
  let propLocale: Locale = "en";
  if (isZh) {
    propLocale = "zh";
  }
  const t = useT(propLocale);
  const [viewSubmenu, setViewSubmenu] = useState<ViewSubmenu>(null);

  useEffect(() => {
    setViewSubmenu(null);
  }, [pos.top, pos.left]);

  if (typeof document === "undefined") {
    return null;
  }

  const archivedOnly = sessionFilter === "archived";
  const canFlyout =
    typeof window !== "undefined" && window.innerWidth - (pos.left + 232) >= 164;

  const groupOptions: ReadonlyArray<{ id: SessionGroupBy; label: string }> = [
    { id: "project", label: t("sx.sidebar.viewGroupFolder") },
    { id: "repo", label: t("sx.sidebar.viewGroupRepo") },
    { id: "environment", label: t("sx.sidebar.viewGroupEnvironment") },
    { id: "status", label: t("sx.sidebar.viewGroupStatus") },
    { id: "recent", label: t("sx.sidebar.viewGroupNone") }
  ];
  const sortOptions: ReadonlyArray<{ id: SessionSortBy; label: string }> = [
    { id: "updated", label: t("sx.sidebar.viewSortUpdated") },
    { id: "created", label: t("sx.sidebar.viewSortCreated") },
    { id: "name", label: t("sx.sidebar.viewSortName") },
    { id: "manual", label: t("sx.sidebar.viewSortManual") }
  ];
  const activeGroupLabel =
    groupOptions.find((opt) => opt.id === sessionGroupBy)?.label ?? t("sx.sidebar.viewGroupFolder");
  const activeSortLabel =
    sortOptions.find((opt) => opt.id === sortBy)?.label ?? t("sx.sidebar.viewSortUpdated");

  const renderOptionList = <T extends string>(
    options: ReadonlyArray<{ id: T; label: string }>,
    currentId: T,
    onPick: (id: T) => void,
    testIdPrefix?: string
  ) => (
    <div
      style={canFlyout ? { boxShadow: "var(--shadow-popover)" } : undefined}
      className={
        canFlyout
          ? "w-40 space-y-0.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1"
          : "my-0.5 space-y-0.5 rounded-lg bg-[var(--bg-canvas)]/70 p-1"
      }
    >
      {options.map((opt) => (
        <button
          key={opt.id}
          type="button"
          data-testid={testIdPrefix ? `${testIdPrefix}-${opt.id}` : undefined}
          onClick={() => {
            onPick(opt.id);
            setViewSubmenu(null);
          }}
          className={`flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-[12px] transition-colors ${
            currentId === opt.id
              ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <span>{opt.label}</span>
          {currentId === opt.id && <EqIcon name="check" size={14} className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
        </button>
      ))}
    </div>
  );

  return createPortal(
    <div
      ref={menuRef}
      data-testid="session-view-menu"
      role="menu"
      style={{
        top: pos.top,
        left: pos.left,
        boxShadow: "var(--shadow-popover)"
      }}
      className="eq-modal-enter fixed z-50 w-58 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[12.5px] text-[var(--text-primary)]"
    >
      {/* 分组依据 */}
      {!hideGroupBy && (
        <div className="relative">
          <button
            type="button"
            data-testid="view-menu-group-trigger"
            onMouseEnter={() => {
              if (canFlyout) setViewSubmenu("group");
            }}
            onClick={() => setViewSubmenu((v) => (v === "group" ? null : "group"))}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            <span>{t("sx.sidebar.viewGroupBy")}</span>
            <span className="flex items-center gap-1 text-[11.5px] text-[var(--text-muted)]">
              <span>{activeGroupLabel}</span>
              <ChevronRight
                className={`h-3.5 w-3.5 transition-transform ${
                  !canFlyout && viewSubmenu === "group" ? "rotate-90" : ""
                }`}
              />
            </span>
          </button>
          {viewSubmenu === "group" &&
            (canFlyout ? (
              <div className="absolute top-0 left-full z-50 pl-1.5">
                {renderOptionList(groupOptions, sessionGroupBy, onChangeGroupBy, "view-group-opt")}
              </div>
            ) : (
              renderOptionList(groupOptions, sessionGroupBy, onChangeGroupBy, "view-group-opt")
            ))}
        </div>
      )}

      {/* 排序方式 */}
      <div className="relative">
        <button
          type="button"
          data-testid="view-menu-sort-trigger"
          onMouseEnter={() => {
            if (canFlyout) setViewSubmenu("sort");
          }}
          onClick={() => setViewSubmenu((v) => (v === "sort" ? null : "sort"))}
          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
        >
          <span>{t("sx.sidebar.viewSortBy")}</span>
          <span className="flex items-center gap-1 text-[11.5px] text-[var(--text-muted)]">
            <span>{activeSortLabel}</span>
            <ChevronRight
              className={`h-3.5 w-3.5 transition-transform ${
                !canFlyout && viewSubmenu === "sort" ? "rotate-90" : ""
              }`}
            />
          </span>
        </button>
        {viewSubmenu === "sort" &&
          (canFlyout ? (
            <div className="absolute top-0 left-full z-50 pl-1.5">
              {renderOptionList(sortOptions, sortBy, onChangeSortBy)}
            </div>
          ) : (
            renderOptionList(sortOptions, sortBy, onChangeSortBy)
          ))}
      </div>

      {/* 仅已归档一键开关 */}
      <button
        type="button"
        role="switch"
        aria-checked={archivedOnly}
        data-testid="view-menu-archived-switch"
        onClick={() => {
          setViewSubmenu(null);
          onChangeFilter(archivedOnly ? "active" : "archived");
        }}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
      >
        <span>{t("sx.sidebar.viewArchivedOnly")}</span>
        <span
          aria-hidden="true"
          className={`inline-flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors ${
            archivedOnly ? "bg-[var(--accent-primary)]" : "bg-[var(--bg-active)]"
          }`}
        >
          <span
            className={`h-3 w-3 rounded-full bg-[var(--bg-surface)] shadow-xs transition-transform ${
              archivedOnly ? "translate-x-3" : "translate-x-0"
            }`}
          />
        </span>
      </button>

      <div className="my-1 h-px bg-[var(--border-subtle)]" />

      {onOpenHistory && (
        <button
          type="button"
          role="menuitem"
          data-testid="view-menu-open-history"
          onClick={() => { onClose?.(); onOpenHistory(); }}
          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
        >
          {t("sx.sidebar.allHistory")}
          <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
        </button>
      )}
      {/* 高级选项折叠区 */}
      <button
        type="button"
        data-testid="view-menu-advanced-trigger"
        onClick={() => setViewSubmenu((v) => (v === "advanced" ? null : "advanced"))}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("sx.sidebar.viewAdvanced")}</span>
        <ChevronRight
          className={`h-3.5 w-3.5 text-[var(--text-muted)] transition-transform ${
            viewSubmenu === "advanced" ? "rotate-90" : ""
          }`}
        />
      </button>
      {viewSubmenu === "advanced" && (
        <div className="my-0.5 space-y-0.5 rounded-lg bg-[var(--bg-canvas)]/70 p-1">
          <button
            type="button"
            onClick={() => onToggleSearch()}
            className="flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <span>{t("sx.sidebar.viewShowSearchBar")}</span>
            {showSearch && (
              <EqIcon name="check" size={14} className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            )}
          </button>

          <button
            type="button"
            disabled={isDefaultView}
            onClick={() => {
              setViewSubmenu(null);
              onResetDefaults();
              onClose?.();
            }}
            className="flex w-full items-center rounded-md px-2 py-1 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-default disabled:text-[var(--text-muted)] disabled:hover:bg-transparent"
          >
            {t("sx.sidebar.viewResetDefaults")}
          </button>

          <button
            type="button"
            onClick={() => {
              setViewSubmenu(null);
              onViewAll();
              onClose?.();
            }}
            className="flex w-full items-center rounded-md px-2 py-1 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {t("sx.sidebar.viewAll")}
          </button>
        </div>
      )}
    </div>,
    document.body
  );
};

/**
 * 单行会话更多操作菜单 Props。
 */
export interface SessionRowActionMenuProps {
  /** 目标会话 */
  session: DesktopSessionInfo;
  /** Portal 弹出层定位坐标 */
  pos: { top: number; left: number };
  /** 当前界面语言 */
  locale: Locale;
  /** 该会话是否已置顶 */
  isPinned: boolean;
  /** 该会话是否已归档 */
  isArchived: boolean;
  /** 可供迁移的目标已注册项目列表 */
  availableProjects: readonly RegisteredProjectItem[];
  /** 菜单容器 Ref */
  menuRef: React.RefObject<HTMLDivElement | null>;
  /** 触发会话重命名回调 */
  onRename: (session: DesktopSessionInfo) => void;
  /** 切换会话置顶回调 */
  onTogglePin: (session: DesktopSessionInfo) => void;
  /** 分屏对比打开会话回调 */
  onCompareSplit: (session: DesktopSessionInfo) => void;
  /** 打开跨端接力 Teleport 面板回调 */
  onOpenTeleport: (session: DesktopSessionInfo, triggerRect: DOMRect) => void;
  /** 迁移会话到其他项目的回调 */
  onMoveToProject: (session: DesktopSessionInfo, targetProjectPath: string) => void;
  /** 归档或恢复归档会话回调 */
  onToggleArchive: (session: DesktopSessionInfo) => void;
  /** 导出脱敏 HTML 会话回调（可选） */
  onExportHtml?: (session: DesktopSessionInfo) => void;
  /** 确认永久删除会话回调 */
  onDelete: (session: DesktopSessionInfo) => void;
  /** 关闭菜单回调 */
  onClose?: () => void;
}

/**
 * 侧边栏单条会话的上下文更多操作菜单（含重命名、置顶、分屏、Teleport、移动到项目、归档与删除二次确认）。
 */
export const SessionRowActionMenu: React.FC<SessionRowActionMenuProps> = ({
  session, pos, locale, isPinned, isArchived, availableProjects, menuRef,
  onRename, onTogglePin, onCompareSplit, onOpenTeleport, onMoveToProject, onToggleArchive, onExportHtml, onDelete, onClose
}) => {
  const t = useT(locale);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [moveSubmenuOpen, setMoveSubmenuOpen] = useState(false);

  // 切换目标会话时重置二次确认与子菜单展开状态
  useEffect(() => {
    setConfirmDelete(false);
    setMoveSubmenuOpen(false);
  }, [session.id, pos.top, pos.left]);

  const sessionCwdKey = normalizeProjectPathKey(session.cwd || "");
  const movableProjects = useMemo(() => {
    const seen = new Set<string>();
    const list: RegisteredProjectItem[] = [];
    for (const proj of availableProjects) {
      if (!proj || !proj.exists) continue;
      const projKey = normalizeProjectPathKey(proj.path);
      if (!projKey || projKey === sessionCwdKey || seen.has(projKey)) continue;
      seen.add(projKey);
      list.push(proj);
    }
    return list;
  }, [availableProjects, sessionCwdKey]);

  if (typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div
      ref={menuRef}
      data-testid="session-row-menu"
      role="menu"
      style={{
        maxHeight: `calc(100dvh - ${pos.top + 8}px)`,
        overflowY: "auto",
        top: pos.top,
        left: pos.left,
        boxShadow: "var(--shadow-popover)"
      }}
      className="eq-modal-enter fixed z-50 w-48 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[12.5px] text-[var(--text-primary)]"
    >
      <button
        type="button"
        onClick={() => {
          onRename(session);
          onClose?.();
        }}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
      >
        <EqIcon name="pencil" size={14} className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
        <span>{t("sx.sidebar.rowRename")}</span>
      </button>

      <button
        type="button"
        onClick={() => {
          onTogglePin(session);
          onClose?.();
        }}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
      >
        <EqIcon name={isPinned ? "pin-off" : "pin"} size={14} className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
        <span>
          {isPinned
            ? t("unpinSession")
            : t("pinSession")}
        </span>
      </button>

      <button
        type="button"
        onClick={() => {
          onCompareSplit(session);
          onClose?.();
        }}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
      >
        <EqIcon name="split-horizontal" size={14} className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
        <span>{t("sx.sidebar.rowCompareSplit")}</span>
      </button>

      <button
        type="button"
        data-session-teleport-trigger="true"
        data-testid="row-menu-teleport-btn"
        onClick={(e) => {
          onOpenTeleport(session, e.currentTarget.getBoundingClientRect());
        }}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
      >
        <ArrowLeftRight className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
        <span>{t("sx.sidebar.rowTeleport")}</span>
      </button>

      {/* 跨项目会话迁移子菜单 */}
      <button
        type="button"
        data-testid="row-menu-move-project-btn"
        aria-expanded={moveSubmenuOpen}
        onClick={() => {
          setConfirmDelete(false);
          setMoveSubmenuOpen((prev) => !prev);
        }}
        className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
      >
        <span className="flex min-w-0 items-center gap-2">
          <FolderInput className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
          <span className="truncate">{t("sx.sidebar.rowMoveToProject")}</span>
        </span>
        <ChevronRight
          className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform ${
            moveSubmenuOpen ? "rotate-90" : ""
          }`}
        />
      </button>

      {moveSubmenuOpen && (
        <div
          data-testid="row-menu-move-project-list"
          className="my-0.5 max-h-44 space-y-0.5 overflow-y-auto rounded-lg bg-[var(--bg-canvas)]/70 p-1"
        >
          {movableProjects.length === 0 ? (
            <div className="px-2 py-1 text-[11.5px] text-[var(--text-muted)]">
              {t("sx.sidebar.rowNoOtherProjects")}
            </div>
          ) : (
            movableProjects.map((proj) => (
              <button
                key={proj.id || proj.path}
                type="button"
                data-testid={`row-menu-move-project-item-${proj.id || normalizeProjectPathKey(proj.path)}`}
                title={proj.path}
                onClick={() => {
                  onMoveToProject(session, proj.path);
                  onClose?.();
                }}
                className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <EqIcon name="folder-open" size={12} className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
                <span className="min-w-0 flex-1 truncate">{proj.name}</span>
              </button>
            ))
          )}
        </div>
      )}

      <div className="my-1 h-px bg-[var(--border-subtle)]" />

      <SessionNewWindowItem session={session} locale={locale} onClose={onClose} />

      <SessionExportItem session={session} locale={locale} onExportHtml={onExportHtml} onClose={onClose} />

      <button type="button" onClick={() => { onToggleArchive(session); onClose?.(); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]">
        {isArchived ? (
          <>
            <ArchiveRestore className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>{t("unarchiveSession")}</span>
          </>
        ) : (
          <>
            <EqIcon name="archive" size={14} className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>{t("archiveSession")}</span>
          </>
        )}
      </button>

      {confirmDelete ? (
        <div className="mt-1 flex items-center gap-1 px-1">
          <button
            type="button"
            data-testid="confirm-delete-session-btn"
            onClick={() => {
              setConfirmDelete(false);
              onDelete(session);
              onClose?.();
            }}
            className="flex-1 rounded-md bg-[var(--status-danger)] px-2 py-1 text-[11px] font-semibold text-[var(--status-danger-ink)] hover:opacity-90"
          >
            {t("confirmDeleteSession")}
          </button>
          <button
            type="button"
            onClick={() => setConfirmDelete(false)}
            className="rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            {t("sx.sidebar.cancel")}
          </button>
        </div>
      ) : (
        <button
          type="button"
          data-testid="delete-session-btn"
          onClick={() => {
            setMoveSubmenuOpen(false);
            setConfirmDelete(true);
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--status-danger)] hover:bg-[var(--status-danger-soft)]"
        >
          <EqIcon name="trash" size={14} className="h-3.5 w-3.5" />
          <span>{t("deleteSession")}</span>
        </button>
      )}
    </div>,
    document.body
  );
};

/**
 * 跨端会话接力 Teleport 控制弹层 Props。
 */
export interface SessionTeleportPopoverProps {
  /** 目标接力会话 */
  session: DesktopSessionInfo;
  /** Portal 弹出层定位坐标 */
  pos: { top: number; left: number };
  /** 当前工作区目录（作为 session.cwd 为空时的兜底） */
  cwd: string;
  /** 当前界面是否为简体中文 */
  isZh: boolean;
  /** 弹窗容器 Ref */
  menuRef: React.RefObject<HTMLDivElement | null>;
  /** 关闭弹窗回调 */
  onClose: () => void;
}

/**
 * 构造无凭据泄漏风险的跨端 Teleport CLI 命令预览文本。
 */
function buildTeleportCommandPreview(
  session: DesktopSessionInfo,
  fallbackCwd: string,
  target: TeleportTarget,
  seq?: number
): string {
  const seqPart = typeof seq === "number" ? ` --expected-seq ${seq}` : "";
  const sessionCwd = session.cwd || fallbackCwd;
  const cwdPart = sessionCwd
    ? ` --cwd ${
        /^[A-Za-z0-9_./\\:-]+$/.test(sessionCwd)
          ? sessionCwd
          : `"${sessionCwd.replace(/(["$`\\])/g, "\\$1")}"`
      }`
    : "";
  return `equaxis teleport ${session.id} --to ${target}${seqPart}${cwdPart}`;
}

/**
 * 跨端会话接力（Teleport）控制浮层：展示当前锁持有端、乐观锁 seq、目标端切换与释放控制。
 */
export const SessionTeleportPopover: React.FC<SessionTeleportPopoverProps> = ({
  session,
  pos,
  cwd,
  isZh,
  menuRef,
  onClose
}) => {
  let propLocale: Locale = "en";
  if (isZh) {
    propLocale = "zh";
  }
  const t = useT(propLocale);
  const [teleportStatus, setTeleportStatus] = useState<TeleportLockState | null>(null);
  const [teleportLoading, setTeleportLoading] = useState(false);
  const [teleportBusyTarget, setTeleportBusyTarget] = useState<
    TeleportTarget | "release" | null
  >(null);
  const [teleportCommand, setTeleportCommand] = useState(() =>
    buildTeleportCommandPreview(session, cwd, "cli")
  );
  const [teleportCopied, setTeleportCopied] = useState(false);
  const [teleportNotice, setTeleportNotice] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);

  const teleportEpochRef = useRef(0);
  const teleportCopyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (teleportCopyTimerRef.current !== null) {
        window.clearTimeout(teleportCopyTimerRef.current);
      }
    };
  }, []);

  const formatTeleportHolderLabel = useCallback(
    (target: TeleportTarget | null): string => {
      switch (target) {
        case "cli":
          return "CLI";
        case "companion":
          return "Companion Worker";
        case "pwa":
          return t("sx.sidebar.teleportHolderPwa");
        case "desktop":
          return "Desktop";
        default:
          return t("sx.sidebar.teleportHolderUnlocked");
      }
    },
    [t]
  );

  const copyCommandText = useCallback(async (text: string): Promise<boolean> => {
    if (!text) return false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setTeleportCopied(true);
        if (teleportCopyTimerRef.current !== null) {
          window.clearTimeout(teleportCopyTimerRef.current);
        }
        teleportCopyTimerRef.current = window.setTimeout(() => {
          setTeleportCopied(false);
        }, 1800);
        return true;
      }
    } catch {
      // catch-ok: 剪贴板权限受限时静默降级为展示命令文本供手动复制
    }
    return false;
  }, []);

  const refreshTeleportStatus = useCallback(
    async (targetSession: DesktopSessionInfo) => {
      const api = getDesktopClient();
      if (typeof api.sessionTeleportStatus !== "function") return;
      const epoch = ++teleportEpochRef.current;
      setTeleportLoading(true);
      try {
        const next = await api.sessionTeleportStatus({ sessionId: targetSession.id });
        if (teleportEpochRef.current !== epoch) return;
        setTeleportStatus(next);
        setTeleportCommand(
          buildTeleportCommandPreview(targetSession, cwd, "cli", next.seq)
        );
      } catch (err) {
        if (teleportEpochRef.current !== epoch) return;
        setTeleportNotice({
          kind: "error",
          text: err instanceof Error ? err.message : String(err)
        });
      } finally {
        if (teleportEpochRef.current === epoch) {
          setTeleportLoading(false);
        }
      }
    },
    [cwd]
  );

  // 每次打开或切换会话时初始化预览命令并拉取最新接力锁状态
  useEffect(() => {
    setTeleportNotice(null);
    setTeleportCopied(false);
    setTeleportStatus(null);
    setTeleportBusyTarget(null);
    setTeleportCommand(buildTeleportCommandPreview(session, cwd, "cli"));
    void refreshTeleportStatus(session);
  }, [session, cwd, refreshTeleportStatus]);

  const handleTeleportTarget = async (target: TeleportTarget) => {
    if (teleportBusyTarget) return;
    const api = getDesktopClient();
    if (typeof api.sessionTeleport !== "function") return;
    setTeleportBusyTarget(target);
    setTeleportNotice(null);
    setTeleportCopied(false);
    try {
      const res = await api.sessionTeleport({
        sessionId: session.id,
        target,
        cwd: session.cwd || cwd || undefined,
        sessionFile: session.path || undefined,
        expectedSeq: teleportStatus?.seq
      });
      setTeleportStatus(res.lock);
      setTeleportCommand(
        res.command || buildTeleportCommandPreview(session, cwd, target, res.seq)
      );
      if (!res.ok) {
        setTeleportNotice({
          kind: "error",
          text: res.error || t("sx.sidebar.teleportSeqConflict")
        });
        return;
      }
      if (target === "cli" && res.command) {
        await copyCommandText(res.command);
      }
      setTeleportNotice({
        kind: "ok",
        text: t("sx.sidebar.teleportSuccess", {
          holder: formatTeleportHolderLabel(target),
          seq: res.seq
        })
      });
    } catch (err) {
      setTeleportNotice({
        kind: "error",
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setTeleportBusyTarget(null);
    }
  };

  const handleTeleportRelease = async () => {
    if (teleportBusyTarget) return;
    const api = getDesktopClient();
    if (typeof api.sessionTeleportRelease !== "function") return;
    setTeleportBusyTarget("release");
    setTeleportNotice(null);
    try {
      const res = await api.sessionTeleportRelease({
        sessionId: session.id,
        expectedSeq: teleportStatus?.seq,
        force: true
      });
      setTeleportStatus(res.lock);
      setTeleportCommand(buildTeleportCommandPreview(session, cwd, "cli", res.seq));
      if (!res.ok) {
        setTeleportNotice({
          kind: "error",
          text: res.error || t("sx.sidebar.teleportReleaseConflict")
        });
        return;
      }
      setTeleportNotice({
        kind: "ok",
        text: res.released
          ? t("sx.sidebar.teleportLockReleased", { seq: res.seq })
          : t("sx.sidebar.teleportNoActiveLock")
      });
    } catch (err) {
      setTeleportNotice({
        kind: "error",
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setTeleportBusyTarget(null);
    }
  };

  if (typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div
      ref={menuRef}
      data-testid="session-teleport-panel"
      role="dialog"
      aria-label={t("sx.sidebar.teleportPanelAria")}
      style={{
        top: pos.top,
        left: pos.left,
        maxHeight: `calc(100vh - ${Math.max(8, pos.top + 8)}px)`,
        boxShadow: "var(--shadow-popover)"
      }}
      className="eq-modal-enter fixed z-50 w-[304px] overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2.5 text-[12px] text-[var(--text-primary)]"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <ArrowLeftRight className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
          <span className="truncate font-semibold">
            {t("sx.sidebar.teleportPanelTitle")}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="teleport-refresh-btn"
            disabled={teleportLoading}
            onClick={() => void refreshTeleportStatus(session)}
            aria-label={t("a11y.refreshLockStatus")}
            title={t("a11y.refreshLockStatus")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <EqIcon name="refresh-cw" size={12} className={`h-3 w-3 ${teleportLoading ? "animate-spin" : ""}`} />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("sx.sidebar.teleportCloseAria")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <EqIcon name="x" size={14} className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="mb-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-2.5 py-2">
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span className="flex items-center gap-1.5 font-medium">
            {teleportStatus?.locked ? (
              <>
                <EqIcon name="lock" size={12} className="h-3 w-3 text-[var(--status-warn)]" />
                <span>
                  {t("sx.sidebar.teleportHolderPrefix")}
                  {formatTeleportHolderLabel(teleportStatus.holder)}
                </span>
              </>
            ) : teleportStatus?.stale ? (
              <>
                <Unlock className="h-3 w-3 text-[var(--status-warn)]" />
                <span className="text-[var(--status-warn)]">
                  {t("sx.sidebar.teleportStaleLock")}
                </span>
              </>
            ) : (
              <>
                <Unlock className="h-3 w-3 text-[var(--status-ok)]" />
                <span className="text-[var(--text-secondary)]">
                  {t("sx.sidebar.teleportUnlockedStatus")}
                </span>
              </>
            )}
          </span>
          <span
            data-testid="teleport-seq-badge"
            className="tabular-nums rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
          >
            seq #{teleportStatus?.seq ?? 0}
          </span>
        </div>
        <div className="mt-1 truncate font-mono text-[10px] text-[var(--text-muted)]">
          {session.id}
        </div>
      </div>

      <div className="space-y-1">
        <button
          type="button"
          data-testid="teleport-to-cli-btn"
          disabled={teleportBusyTarget !== null}
          onClick={() => void handleTeleportTarget("cli")}
          className="flex w-full items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/40 px-2.5 py-1.5 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
        >
          <span className="flex items-center gap-2">
            <NerdTerminalIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>{t("sx.sidebar.teleportOpenCli")}</span>
          </span>
          <span className="font-mono text-[10px] text-[var(--text-muted)]">
            equaxis teleport
          </span>
        </button>

        {COWORK_ENABLED && (
          <button
            type="button"
            data-testid="teleport-to-companion-btn"
            disabled={teleportBusyTarget !== null}
            onClick={() => void handleTeleportTarget("companion")}
            className="flex w-full items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/40 px-2.5 py-1.5 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            <span className="flex items-center gap-2">
              <Bot className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              <span>{t("sx.sidebar.teleportSendCompanion")}</span>
            </span>
            <span className="font-mono text-[10px] text-[var(--text-muted)]">worker</span>
          </button>
        )}

        <button
          type="button"
          data-testid="teleport-to-pwa-btn"
          disabled={teleportBusyTarget !== null}
          onClick={() => void handleTeleportTarget("pwa")}
          className="flex w-full items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/40 px-2.5 py-1.5 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
        >
          <span className="flex items-center gap-2">
            <Smartphone className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>{t("sx.sidebar.teleportHandoffPwa")}</span>
          </span>
          <span className="font-mono text-[10px] text-[var(--text-muted)]">pwa</span>
        </button>

        {teleportStatus?.locked && teleportStatus.holder !== "desktop" && (
          <button
            type="button"
            data-testid="teleport-to-desktop-btn"
            disabled={teleportBusyTarget !== null}
            onClick={() => void handleTeleportTarget("desktop")}
            className="flex w-full items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/40 px-2.5 py-1.5 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            <span className="flex items-center gap-2">
              <Monitor className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{t("sx.sidebar.teleportReclaimDesktop")}</span>
            </span>
            <span className="font-mono text-[10px] text-[var(--text-muted)]">desktop</span>
          </button>
        )}
      </div>

      {teleportCommand && (
        <div className="mt-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
          <div className="mb-1 flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)]">
            <span>{t("sx.sidebar.teleportCliCommand")}</span>
            <button
              type="button"
              data-testid="teleport-copy-cmd-btn"
              onClick={() => void copyCommandText(teleportCommand)}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {teleportCopied ? (
                <>
                  <EqIcon name="check" size={12} className="h-3 w-3 text-[var(--status-ok)]" />
                  <span>{t("sx.sidebar.teleportCopied")}</span>
                </>
              ) : (
                <>
                  <EqIcon name="copy" size={12} className="h-3 w-3" />
                  <span>{t("sx.sidebar.teleportCopy")}</span>
                </>
              )}
            </button>
          </div>
          <div
            data-testid="teleport-command-text"
            className="break-all select-all font-mono text-[10.5px] leading-relaxed text-[var(--text-primary)]"
          >
            {teleportCommand}
          </div>
        </div>
      )}

      {teleportNotice && (
        <div
          data-testid="teleport-notice"
          className={`mt-2 rounded-md px-2 py-1.5 text-[11px] ${
            teleportNotice.kind === "error"
              ? "bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
              : "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
          }`}
        >
          {teleportNotice.text}
        </div>
      )}

      <div className="mt-2 flex items-center justify-between border-t border-[var(--border-subtle)] pt-2">
        <span className="text-[10.5px] text-[var(--text-muted)]">
          {t("sx.sidebar.teleportSeqNote")}
        </span>
        <button
          type="button"
          data-testid="teleport-release-btn"
          disabled={
            teleportBusyTarget !== null ||
            (!teleportStatus?.locked && !teleportStatus?.stale)
          }
          onClick={() => void handleTeleportRelease()}
          className="flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
        >
          <Unlock className="h-3 w-3" />
          <span>{t("sx.sidebar.teleportReleaseLock")}</span>
        </button>
      </div>
    </div>,
    document.body
  );
};

export { ProjectGroupMenu } from "./ProjectGroupMenu";
export { SessionDragOverlay } from "./SessionDragOverlay";
export { TopNavProjectMenu } from "./TopNavProjectMenu";
export { performSessionExitFlow, removeSessionWorktree } from "./session-exit";
