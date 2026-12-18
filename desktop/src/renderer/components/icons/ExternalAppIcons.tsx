/**
 * 外部 IDE 与系统终端品牌 16×16 矢量小图标（无外部网络依赖，高清清晰辨识）。
 */

import React from "react";
import type { ExternalIdeId } from "@shared/protocol";

export type ExternalAppIconId = ExternalIdeId | "default-app";

export const ExternalAppIcon: React.FC<{ id: ExternalAppIconId; className?: string }> = ({
  id,
  className = "h-4 w-4 shrink-0"
}) => {
  switch (id) {
    case "vscode":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
          <path d="M11.6 1.5L14.5 2.9V13.1L11.6 14.5L5.2 9.4L2.5 11.4L1.5 10.8V5.2L2.5 4.6L5.2 6.6L11.6 1.5Z" fill="#23A9F2" />
          <path d="M11.6 1.5L14.5 2.9V13.1L11.6 14.5V1.5Z" fill="#007ACC" />
          <path d="M11.6 5.2L7.3 8L11.6 10.8V5.2Z" fill="#181C1C" fillOpacity="0.22" />
        </svg>
      );
    case "vscode-insiders":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
          <path d="M11.6 1.5L14.5 2.9V13.1L11.6 14.5L5.2 9.4L2.5 11.4L1.5 10.8V5.2L2.5 4.6L5.2 6.6L11.6 1.5Z" fill="#24BFA5" />
          <path d="M11.6 1.5L14.5 2.9V13.1L11.6 14.5V1.5Z" fill="#17917D" />
        </svg>
      );
    case "cursor":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="13" rx="3.2" fill="#232629" />
          <path d="M8 3.2L12.2 5.6V10.4L8 12.8L3.8 10.4V5.6L8 3.2Z" fill="#525860" />
          <path d="M8 3.2L12.2 5.6L8 8L3.8 5.6L8 3.2Z" fill="#E6E9EC" />
          <path d="M8 8L12.2 5.6V10.4L8 12.8V8Z" fill="#9AA2AC" />
        </svg>
      );
    case "zed":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="13" rx="3" fill="#1A1D21" />
          <rect x="3.4" y="3.4" width="9.2" height="9.2" rx="1.2" stroke="#D8DEE9" strokeWidth="1" strokeOpacity="0.85" />
          <path d="M5.4 5.5H10.6L5.4 10.5H10.6" stroke="#FFFFFF" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "antigravity":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
          <defs>
            <linearGradient id="eq-agy-g" x1="2" y1="13" x2="14" y2="3" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#4285F4" />
              <stop offset="35%" stopColor="#34A853" />
              <stop offset="70%" stopColor="#FBBC05" />
              <stop offset="100%" stopColor="#EA4335" />
            </linearGradient>
          </defs>
          <path d="M2.6 13.2C4.5 11.4 6.1 4.2 8 3.2C9.9 4.2 11.5 11.4 13.4 13.2" stroke="url(#eq-agy-g)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "windsurf":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="13" rx="3.2" fill="#0F2C2E" />
          <path d="M3.5 10.5C5.2 6.5 7 6.5 8.5 9.2C9.8 6.2 11.2 5.4 12.6 5.4" stroke="#38E0C0" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "trae":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="13" rx="3.2" fill="#18181B" />
          <path d="M4.5 5.2H11.5M8 5.2V11.2" stroke="#FF4D4F" strokeWidth="2" strokeLinecap="round" />
        </svg>
      );
    case "webstorm":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="13" rx="3" fill="#07C3F2" />
          <rect x="3.5" y="3.5" width="9" height="9" rx="1.4" fill="#111315" />
          <path d="M5 10.5H8.5" stroke="#FFFFFF" strokeWidth="1.2" strokeLinecap="round" />
          <path d="M5 6L5.9 8.6L6.8 6.6L7.7 8.6L8.6 6" stroke="#FFFFFF" strokeWidth="1.05" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "default-app":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
          <path d="M2 4.5C2 3.7 2.7 3 3.5 3H6.5L7.8 4.4H12.5C13.3 4.4 14 5.1 14 5.9V11.8C14 12.6 13.3 13.2 12.5 13.2H3.5C2.7 13.2 2 12.6 2 11.8V4.5Z" fill="#F5C451" />
          <rect x="4.2" y="6.8" width="7.6" height="4.4" rx="1" fill="#3B82F6" />
        </svg>
      );
    case "terminal":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
          <rect x="1.5" y="2.2" width="13" height="11.6" rx="2.4" fill="#3D434A" />
          <path d="M4.5 6.2L7 8.3L4.5 10.4" stroke="#F4F6F8" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M8.5 10.4H11.5" stroke="#9EE6CF" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      );
    case "git-bash":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
          <rect x="8" y="1.4" width="9.3" height="9.3" rx="1.6" transform="rotate(45 8 1.4)" fill="#F05032" />
          <circle cx="8" cy="5.8" r="1.15" fill="#FFFFFF" />
          <circle cx="8" cy="10.2" r="1.15" fill="#FFFFFF" />
          <circle cx="10.4" cy="8" r="1.15" fill="#FFFFFF" />
          <path d="M8 6.8V9.2M8 6.8L9.6 7.6" stroke="#FFFFFF" strokeWidth="1.1" />
        </svg>
      );
    case "wsl":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
          <ellipse cx="8" cy="8.6" rx="4.6" ry="5.6" fill="#2A5AAB" />
          <ellipse cx="8" cy="9.4" rx="3" ry="3.8" fill="#FFFFFF" />
          <circle cx="6.7" cy="6.2" r="0.85" fill="#181C1C" />
          <circle cx="9.3" cy="6.2" r="0.85" fill="#181C1C" />
          <path d="M6.8 7.7H9.2L8 9.2L6.8 7.7Z" fill="#F59E0B" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="13" rx="3" fill="#4B5563" />
          <path d="M5.5 6L3.8 8L5.5 10M10.5 6L12.2 8L10.5 10M8.6 5.2L7.4 10.8" stroke="#FFFFFF" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
  }
};
