import React from "react";

export type DockIconSide = "left" | "right" | "top" | "bottom";

/** 顶栏左侧边栏开关动态图标（保留 sidebar-icon-divider 供单测定位） */
export const SidebarToggleIcon: React.FC<{
  open: boolean;
  className?: string;
}> = ({ open, className = "h-4 w-4" }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.65"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    className={className}
  >
    <rect width="18" height="18" x="3" y="3" rx="2" />
    <rect
      x="4"
      y="4"
      width="5"
      height="16"
      rx="1"
      fill="currentColor"
      stroke="none"
      className="transition-[transform,opacity] duration-[220ms] ease-[var(--ease-out-quint)]"
      style={{
        transformOrigin: "4px 12px",
        transform: open ? "scaleX(1)" : "scaleX(0)",
        opacity: open ? 0.22 : 0
      }}
    />
    <line
      x1="9"
      y1="3"
      x2="9"
      y2="21"
      data-testid="sidebar-icon-divider"
      className="transition-transform duration-[220ms] ease-[var(--ease-out-quint)]"
      style={{
        transform: open ? "translateX(0px)" : "translateX(-2.5px)"
      }}
    />
  </svg>
);

/** 工作区右上角辅助面板开关动态图标（保留 panes-icon-divider 供单测定位） */
export const RightPanesToggleIcon: React.FC<{
  active: boolean;
  className?: string;
}> = ({ active, className = "h-3.5 w-3.5" }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.65"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    className={className}
  >
    <rect width="18" height="18" x="3" y="3" rx="2" />
    <rect
      x="15"
      y="4"
      width="5"
      height="16"
      rx="1"
      fill="currentColor"
      stroke="none"
      className="transition-[transform,opacity] duration-[220ms] ease-[var(--ease-out-quint)]"
      style={{
        transformOrigin: "20px 12px",
        transform: active ? "scaleX(1)" : "scaleX(0)",
        opacity: active ? 0.22 : 0
      }}
    />
    <line
      x1="15"
      y1="3"
      x2="15"
      y2="21"
      data-testid="panes-icon-divider"
      className="transition-transform duration-[220ms] ease-[var(--ease-out-quint)]"
      style={{ transform: active ? "translateX(0px)" : "translateX(2.5px)" }}
    />
  </svg>
);

/** 工作区面板停靠方向示意图标 */
export const DockPositionIcon: React.FC<{ side: DockIconSide }> = ({ side }) => {
  const fillProps =
    side === "left"
      ? { x: 3.5, y: 3.5, width: 6.5, height: 8 }
      : side === "right"
        ? { x: 10, y: 3.5, width: 6.5, height: 8 }
        : side === "top"
          ? { x: 3.5, y: 3.5, width: 13, height: 4 }
          : { x: 3.5, y: 7.5, width: 13, height: 4 };

  return (
    <svg width="20" height="15" viewBox="0 0 20 15" fill="none" aria-hidden="true">
      <rect
        x="1.5"
        y="1.5"
        width="17"
        height="12"
        rx="2.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <rect {...fillProps} rx="1" fill="currentColor" />
    </svg>
  );
};
