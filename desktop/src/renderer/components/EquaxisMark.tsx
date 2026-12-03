import React from "react";

export interface EquaxisMarkProps {
  className?: string;
}

/**
 * Equaxis 原创品牌几何徽标：平衡双轴（Equa-Axis）与中心菱形支点。
 */
export const EquaxisMark: React.FC<EquaxisMarkProps> = ({ className = "h-6 w-6" }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    aria-hidden="true"
    className={className}
  >
    <rect
      x="2.5"
      y="2.5"
      width="19"
      height="19"
      rx="5.5"
      stroke="currentColor"
      strokeOpacity="0.28"
      strokeWidth="1.35"
    />
    <path
      d="M12 5.2V18.8M6.2 8.5H17.8M6.2 15.5H17.8"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
    />
    <path
      d="M12 9.4L14.6 12L12 14.6L9.4 12L12 9.4Z"
      fill="currentColor"
    />
  </svg>
);
