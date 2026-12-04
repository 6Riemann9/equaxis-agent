import React from "react";

export interface EquaxisMarkProps {
  className?: string;
  monochrome?: boolean;
  tone?: "auto" | "light" | "dark";
  thinking?: boolean;
}

/**
 * Equaxis 定稿品牌标识（A6）：
 * 左墨平切基座（10.8→8.2）与右太极渐粗拱（7.8→11.8）围合异色双点，
 * 搭配右上孤立 G2 翡翠锚块，默认随三套桌面主题自适应浅/深配色；
 * 当 thinking=true 时启用温润太极呼吸与翡翠锚光动效。
 */
export const EquaxisMark: React.FC<EquaxisMarkProps> = ({
  className = "h-6 w-6",
  monochrome = false,
  tone = "auto",
  thinking = false
}) => {
  const palette = monochrome
    ? {
        leftArch: "currentColor",
        rightArch: "currentColor",
        leftDot: "currentColor",
        accent: "currentColor"
      }
    : tone === "light"
      ? {
          leftArch: "#111317",
          rightArch: "#3A4250",
          leftDot: "#8A93A2",
          accent: "#10B981"
        }
      : tone === "dark"
        ? {
            leftArch: "#ECE9E2",
            rightArch: "#9EA8BB",
            leftDot: "#707C92",
            accent: "#5CD6A8"
          }
        : {
            leftArch: "var(--mark-arch-primary, #ECE9E2)",
            rightArch: "var(--mark-arch-secondary, #9EA8BB)",
            leftDot: "var(--mark-dot-muted, #707C92)",
            accent: "var(--mark-accent, #5CD6A8)"
          };

  return (
    <svg
      viewBox="0 0 100 100"
      fill="none"
      aria-hidden="true"
      className={`${thinking ? "eq-mark-thinking" : ""} ${className}`}
    >
      {/* 左拱：深墨平切基座 */}
      <path
        className={thinking ? "eq-mark-arch-left" : undefined}
        d="M 24.8 78.05 A 2 2 0 0 1 22.8 80.05 L 16 80.05 A 2 2 0 0 1 14 78.05 L 14 39.85 A 24.2 24.2 0 0 1 62.4 39.85 L 62.4 43.25 A 1.9 1.9 0 0 1 60.5 45.15 L 56.1 45.15 A 1.9 1.9 0 0 1 54.2 43.25 L 54.2 39.85 A 14.7 14.7 0 0 0 24.8 39.85 Z"
        fill={palette.leftArch}
      />
      {/* 右拱：左细右粗太极弧 */}
      <path
        className={thinking ? "eq-mark-arch-right" : undefined}
        d="M 37 58.25 A 3.9 3.9 0 0 1 44.8 58.25 L 44.8 59.85 A 14.7 14.7 0 0 0 74.2 59.85 A 5.9 5.9 0 0 1 86 59.85 A 24.5 24.5 0 0 1 37 59.85 Z"
        fill={palette.rightArch}
      />
      {/* 左阴阳眼 */}
      <path
        className={thinking ? "eq-mark-dot-left" : undefined}
        d="M 34.2 39.85 A 5.3 5.3 0 1 1 44.8 39.85 A 5.3 5.3 0 1 1 34.2 39.85 Z"
        fill={palette.leftDot}
      />
      {/* 右阴阳眼 */}
      <path
        className={thinking ? "eq-mark-dot-right" : undefined}
        d="M 54.2 59.85 A 5.3 5.3 0 1 1 64.8 59.85 A 5.3 5.3 0 1 1 54.2 59.85 Z"
        fill={palette.accent}
      />
      {/* 右上孤立 G2 翡翠锚块 */}
      <path
        className={thinking ? "eq-mark-anchor" : undefined}
        d="M 67.569 15.65 L 79.6 15.65 A 5.4 5.4 0 0 1 85 21.05 L 85 39.15 A 5.4 5.4 0 0 1 74.2 39.15 L 74.2 39.85 A 34.7 34.7 0 0 0 65.369 18.65 A 2.6 2.6 0 0 1 67.569 15.65 Z"
        fill={palette.accent}
      />
    </svg>
  );
};
