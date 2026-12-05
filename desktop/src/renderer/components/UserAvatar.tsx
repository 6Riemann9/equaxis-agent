import React from "react";
import { formatAvatarInitials, isAvatarImageDataUrl } from "../lib/avatar";

export interface UserAvatarProps {
  avatar?: string;
  displayName?: string;
  sizeClass?: string;
  fallbackIcon?: React.ReactNode;
  className?: string;
}

/**
 * 统一用户头像渲染组件：支持自定义上传的栅格图片 Data URL 与文字/Emoji 缩写回退。
 */
export const UserAvatar: React.FC<UserAvatarProps> = ({
  avatar,
  displayName,
  sizeClass = "h-8 w-8",
  fallbackIcon,
  className = ""
}) => {
  const isImage = isAvatarImageDataUrl(avatar);
  const trimmedText = typeof avatar === "string" ? avatar.trim() : "";

  if (isImage) {
    return (
      <span
        className={`inline-flex ${sizeClass} shrink-0 items-center justify-center overflow-hidden rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] ${className}`}
      >
        <img
          src={trimmedText}
          alt=""
          draggable={false}
          className="h-full w-full object-cover"
        />
      </span>
    );
  }

  return (
    <span
      className={`inline-flex ${sizeClass} shrink-0 items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--accent-soft)] text-[11px] font-semibold text-[var(--accent-primary)] ${className}`}
    >
      {trimmedText ? formatAvatarInitials(trimmedText, displayName) : (fallbackIcon ?? formatAvatarInitials("", displayName))}
    </span>
  );
};
