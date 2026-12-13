import React from "react";
import { Maximize2, PanelLeft, PanelRight, X } from "lucide-react";
import { useT, type Locale } from "../../lib/i18n";
import type { MiniPaneId, MiniPaneRailSide } from "../../lib/mini-pane-layout";
import { NerdChevronIcon } from "../NerdIcons";
import { getMiniPaneMeta, MiniPaneBadge } from "./MiniPaneBadge";

/**
 * 悬浮小窗卡片标题栏，负责拖拽触发、徽标状态展示与停靠/折叠/恢复/关闭操作
 */
export const MiniPaneCardHeader: React.FC<{
  miniPaneId: MiniPaneId;
  side: MiniPaneRailSide;
  isCollapsed: boolean;
  locale: Locale;
  hasDiffChanges: boolean;
  addedCount: number;
  removedCount: number;
  previewRunning: boolean;
  branchName: string;
  peekingFilePath: string | null;
  onStartDrag: (clientX: number, clientY: number) => void;
  shouldSuppressClick: () => boolean;
  onToggleCollapse: () => void;
  onMoveSide: () => void;
  onRestore: () => void;
  onClose: () => void;
}> = ({
  miniPaneId,
  side,
  isCollapsed,
  locale,
  hasDiffChanges,
  addedCount,
  removedCount,
  previewRunning,
  branchName,
  peekingFilePath,
  onStartDrag,
  shouldSuppressClick,
  onToggleCollapse,
  onMoveSide,
  onRestore,
  onClose
}) => {
  const t = useT(locale);
  const meta = getMiniPaneMeta(miniPaneId, locale);

  return (
    // 标题栏空白区支持点击快捷折叠，键盘无障碍操作由右侧独立折叠按钮承担
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
    <div
      data-testid={`mini-pane-header-${miniPaneId}`}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest("button, input, a")) return;
        onStartDrag(e.clientX, e.clientY);
      }}
      onClick={(e) => {
        if (shouldSuppressClick()) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest("button")) return;
        onToggleCollapse();
      }}
      onDoubleClick={onRestore}
      className={`flex h-[32px] shrink-0 cursor-grab items-center justify-between gap-2 px-2.5 select-none active:cursor-grabbing ${
        isCollapsed ? "" : "border-b border-[var(--border-subtle)]/70"
      }`}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        {meta.icon}
        <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">
          {meta.title}
        </span>
        <MiniPaneBadge
          paneId={miniPaneId}
          locale={locale}
          hasDiffChanges={hasDiffChanges}
          addedCount={addedCount}
          removedCount={removedCount}
          previewRunning={previewRunning}
          branchName={branchName}
          peekingFilePath={peekingFilePath}
        />
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {[
          {
            testId: `mini-pane-dock-toggle-${miniPaneId}`,
            onClick: onMoveSide,
            title: side === "right" ? t("ccs.mini.moveToLeft") : t("ccs.mini.moveToRight"),
            icon:
              side === "right" ? (
                <PanelLeft className="h-3.5 w-3.5" />
              ) : (
                <PanelRight className="h-3.5 w-3.5" />
              )
          },
          {
            testId: `mini-pane-collapse-${miniPaneId}`,
            onClick: onToggleCollapse,
            title: isCollapsed ? t("ccs.mini.expand") : t("ccs.mini.collapse"),
            icon: (
              <NerdChevronIcon
                direction={isCollapsed ? "down" : "up"}
                className="h-3.5 w-3.5"
              />
            )
          },
          {
            testId: `mini-pane-restore-${miniPaneId}`,
            onClick: onRestore,
            title: t("ccs.mini.restore"),
            icon: <Maximize2 className="h-3.5 w-3.5" />
          },
          {
            testId: `mini-pane-close-${miniPaneId}`,
            onClick: onClose,
            title: t("ccs.mini.close"),
            icon: <X className="h-3.5 w-3.5" />
          }
        ].map((btn) => (
          <button
            key={btn.testId}
            type="button"
            data-testid={btn.testId}
            onClick={(e) => {
              e.stopPropagation();
              btn.onClick();
            }}
            aria-label={btn.title}
            title={btn.title}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {btn.icon}
          </button>
        ))}
      </div>
    </div>
  );
};
