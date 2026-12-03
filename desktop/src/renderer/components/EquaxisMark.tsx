import React from "react";

export interface EquaxisMarkProps {
  className?: string;
  monochrome?: boolean;
}

/**
 * Equaxis 原创品牌几何徽标：实心精密游标 E 与右上象限信号锚点。
 * 四横一竖几何比例经网格对齐，16px–64px 尺寸下均保持高辨识度与锐利边缘。
 */
export const EquaxisMark: React.FC<EquaxisMarkProps> = ({
  className = "h-6 w-6",
  monochrome = false
}) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    aria-hidden="true"
    className={className}
  >
    {/* 左侧精密纵轴 */}
    <path d="M4.5 4.2H7.4V19.8H4.5Z" fill="currentColor" />
    {/* 顶部等衡短臂 */}
    <path d="M4.5 4.2H13.4V7.0H4.5Z" fill="currentColor" />
    {/* 中部 45° 斜切游标主轴 */}
    <path d="M4.5 10.6H17.4L15.6 13.4H4.5Z" fill="currentColor" />
    {/* 底部全长基准轴 */}
    <path d="M4.5 17.0H19.5V19.8H4.5Z" fill="currentColor" />
    {/* 右上象限光学信号锚点 */}
    <circle
      cx="17.6"
      cy="6.2"
      r="2.2"
      fill={monochrome ? "currentColor" : "var(--signal-dot, #E5484D)"}
    />
  </svg>
);
