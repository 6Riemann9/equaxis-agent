import React from "react";
import { createPortal } from "react-dom";
import { GripVertical } from "lucide-react";
import { type Locale, useT } from "../../lib/i18n";
import { getSessionScreenDropLabel } from "../../lib/session-screen-drop";
import type { SessionDragState } from "./useSessionDrag";

export interface SessionDragOverlayProps {
  drag: SessionDragState | null;
  locale: Locale;
}

/**
 * 侧边栏会话拖拽的跨区可视化浮层：渲染插入指示线、主屏幕 Dock 四向分屏预览框与跟随指针移动的完整会话卡片框。
 */
export const SessionDragOverlay: React.FC<SessionDragOverlayProps> = ({ drag, locale }) => {
  const t = useT(locale);
  if (!drag?.active || typeof document === "undefined") {
    return null;
  }

  const { target } = drag;
  let targetHint = "";
  if (target?.kind === "pinned") {
    targetHint = t("sx.sidebar.dropPinTop");
  } else if (target?.kind === "project") {
    targetHint = t("sx.sidebar.dropMoveToProject", { name: target.label });
  } else if (target?.kind === "row") {
    targetHint =
      target.position === "before" && target.isFirstInSection
        ? t("sx.sidebar.dropMoveTop")
        : t("sx.sidebar.dropInsertHere");
  } else if (target?.kind === "screen") {
    targetHint = getSessionScreenDropLabel(target.preview.zone, locale);
  }

  const boxLeft = Math.round(drag.currentX - drag.offsetX);
  const boxTop = Math.round(drag.currentY - drag.offsetY);

  return createPortal(
    <>
      <div className="fixed inset-0 z-[45] cursor-grabbing select-none" />

      {target?.kind === "row" && (
        <div
          data-testid="session-drag-insert-line"
          style={{
            left: target.lineLeft + 4,
            top: target.lineY - 1,
            width: Math.max(24, target.lineWidth - 8)
          }}
          className="pointer-events-none fixed z-[49] h-[2px] rounded-full bg-[var(--accent-primary)]"
        >
          <span className="absolute -top-[3px] -left-1 h-2 w-2 rounded-full bg-[var(--accent-primary)]" />
        </div>
      )}

      {target?.kind === "screen" && (
        <div
          data-testid="session-screen-drop-overlay"
          data-drop-zone={target.preview.zone}
          style={{
            left: target.preview.workspaceRect.left + target.preview.rect.left + 6,
            top: target.preview.workspaceRect.top + target.preview.rect.top + 6,
            width: Math.max(0, target.preview.rect.width - 12),
            height: Math.max(0, target.preview.rect.height - 12)
          }}
          className="pointer-events-none fixed z-[48] flex items-center justify-center rounded-xl border-2 border-[var(--accent-primary)] bg-[var(--accent-primary)]/16 backdrop-blur-[1px] transition-all duration-75"
        >
          <span
            style={{ boxShadow: "var(--shadow-popover)" }}
            className="rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--bg-elevated)]/95 px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)]"
          >
            {getSessionScreenDropLabel(target.preview.zone, locale)}
          </span>
        </div>
      )}

      {/* 跟随指针移动的完整会话卡片框幽灵副本 */}
      <div
        data-testid="session-drag-floating-pill"
        style={{
          left: boxLeft,
          top: boxTop,
          width: drag.boxWidth
        }}
        className="pointer-events-none fixed z-[60] flex flex-col gap-1"
      >
        <div
          data-testid="session-drag-ghost-box"
          style={{ height: drag.boxHeight, boxShadow: "var(--shadow-popover)" }}
          className="flex w-full items-center gap-1.5 rounded-md border border-[var(--accent-primary)]/75 bg-[var(--bg-elevated)] px-2.5 text-[12.5px] font-medium text-[var(--text-primary)] ring-2 ring-[var(--accent-primary)]/20"
        >
          <GripVertical className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
          <span className="min-w-0 flex-1 truncate">{drag.title}</span>
        </div>
        {targetHint && (
          <div
            style={{ boxShadow: "var(--shadow-popover)" }}
            className="inline-flex w-fit max-w-full items-center gap-1 self-start rounded-md border border-[var(--accent-primary)]/45 bg-[var(--bg-elevated)]/95 px-2 py-0.5 text-[11px] font-medium text-[var(--accent-primary)]"
          >
            <span className="truncate">{targetHint}</span>
          </div>
        )}
      </div>
    </>,
    document.body
  );
};
