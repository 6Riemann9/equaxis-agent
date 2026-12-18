import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { FolderOpen, PinOff } from "lucide-react";
import type { SidebarProjectGroup } from "../../lib/sidebar-projects";
import { useT, type Locale } from "../../lib/i18n";
import { EqIcon } from "../EquaxisIcons";

/**
 * 项目分组右键 / 更多操作菜单 Props。
 */
export interface ProjectGroupMenuProps {
  /** 当前操作的目标项目分组 */
  group: SidebarProjectGroup;
  /** Portal 弹出层固定定位坐标 */
  pos: { top: number; left: number };
  /** 当前界面是否为简体中文 */
  isZh: boolean;
  /** 菜单容器 Ref，供外层点击穿透判定与 Esc 关闭使用 */
  menuRef: React.RefObject<HTMLDivElement | null>;
  /** 切换为当前活跃工作区项目的回调 */
  onSwitchProject: (projectPath: string) => void;
  /** 在该项目目录下新建会话的回调 */
  onNewSession: (projectPath: string) => void;
  /** 触发该项目内联重命名的回调 */
  onStartRename: (group: SidebarProjectGroup) => void;
  /** 切换项目置顶状态的回调 */
  onTogglePin: (group: SidebarProjectGroup) => void;
  /** 打开项目配置设置页的回调 */
  onOpenProjectSettings: (projectPath: string) => void;
  /** 从工作台项目列表移除该项目的回调（不删除磁盘文件） */
  onRemoveProject: (projectPath: string) => void;
  /** 可选关闭菜单回调 */
  onClose?: () => void;
}

/**
 * 侧边栏项目分组操作 Portal 菜单：支持切换活跃项目、在此新建会话、重命名、置顶、项目配置及二次确认移除。
 */
export const ProjectGroupMenu: React.FC<ProjectGroupMenuProps> = ({
  group,
  pos,
  isZh,
  menuRef,
  onSwitchProject,
  onNewSession,
  onStartRename,
  onTogglePin,
  onOpenProjectSettings,
  onRemoveProject,
  onClose
}) => {
  let propLocale: Locale = "en";
  if (isZh) {
    propLocale = "zh";
  }
  const t = useT(propLocale);
  const [confirmRemove, setConfirmRemove] = useState(false);

  // 切换目标项目或重新打开定位时重置二次确认态
  useEffect(() => {
    setConfirmRemove(false);
  }, [group.key, pos.top, pos.left]);

  if (typeof document === "undefined") {
    return null;
  }

  const hasProjectPath = Boolean(group.path);

  return createPortal(
    <div
      ref={menuRef}
      data-testid="project-group-menu"
      role="menu"
      aria-label={t("sx.sidebar.projectMenuAria")}
      style={{
        maxHeight: `calc(100dvh - ${pos.top + 8}px)`,
        overflowY: "auto",
        top: pos.top,
        left: pos.left,
        boxShadow: "var(--shadow-popover)"
      }}
      className="eq-modal-enter fixed z-50 w-52 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[12.5px] text-[var(--text-primary)]"
    >
      {!group.isActiveProject && hasProjectPath && (
        <button
          type="button"
          role="menuitem"
          data-testid="project-menu-switch-btn"
          onClick={() => {
            onSwitchProject(group.path);
            onClose?.();
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
        >
          <FolderOpen className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{t("sx.sidebar.setActiveProject")}</span>
        </button>
      )}

      <button
        type="button"
        role="menuitem"
        data-testid="project-menu-new-session-btn"
        disabled={!hasProjectPath}
        onClick={() => {
          if (!hasProjectPath) return;
          onNewSession(group.path);
          onClose?.();
        }}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
      >
        <EqIcon name="plus" size={14} className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
        <span>{t("sx.sidebar.newSessionHere")}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        data-testid="project-menu-rename-btn"
        disabled={!hasProjectPath}
        onClick={() => {
          if (!hasProjectPath) return;
          onStartRename(group);
          onClose?.();
        }}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
      >
        <EqIcon name="pencil" size={14} className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
        <span>{t("sx.sidebar.renameProject")}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        data-testid="project-menu-pin-btn"
        disabled={!hasProjectPath}
        onClick={() => {
          if (!hasProjectPath) return;
          onTogglePin(group);
          onClose?.();
        }}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {group.pinned ? (
          <>
            <PinOff className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>{t("sx.sidebar.unpinProject")}</span>
          </>
        ) : (
          <>
            <EqIcon name="pin" size={14} className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>{t("sx.sidebar.pinProject")}</span>
          </>
        )}
      </button>

      <button
        type="button"
        role="menuitem"
        data-testid="project-menu-settings-btn"
        disabled={!hasProjectPath}
        onClick={() => {
          if (!hasProjectPath) return;
          onOpenProjectSettings(group.path);
          onClose?.();
        }}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
      >
        <EqIcon name="customize" size={14} className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
        <span>{t("sx.sidebar.projectSettings")}</span>
      </button>

      <div className="my-1 h-px bg-[var(--border-subtle)]" />

      {confirmRemove ? (
        <div className="space-y-1.5 rounded-lg bg-[var(--bg-canvas)]/70 p-1.5">
          <div className="text-[11px] leading-snug text-[var(--text-muted)]">
            {t("sx.sidebar.removeProjectNote")}
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              data-testid="project-menu-confirm-remove-btn"
              disabled={!hasProjectPath}
              onClick={() => {
                if (!hasProjectPath) return;
                setConfirmRemove(false);
                onRemoveProject(group.path);
                onClose?.();
              }}
              className="flex-1 rounded-md bg-[var(--accent-primary)] px-2 py-1 text-[11px] font-semibold text-[var(--accent-ink)] hover:opacity-90 disabled:opacity-50"
            >
              {t("sx.sidebar.confirmRemoveProject")}
            </button>
            <button
              type="button"
              onClick={() => setConfirmRemove(false)}
              className="rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              {t("sx.sidebar.cancel")}
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          role="menuitem"
          data-testid="project-menu-remove-btn"
          disabled={!hasProjectPath}
          onClick={() => setConfirmRemove(true)}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          <EqIcon name="folder-minus" size={14} className="h-3.5 w-3.5" />
          <span>{t("sx.sidebar.removeFromList")}</span>
        </button>
      )}
    </div>,
    document.body
  );
};
