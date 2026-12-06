import React from "react";
import { ChevronUp, Loader2 } from "lucide-react";
import type { SessionMessageWindowMeta } from "../../store/session-retention";

/**
 * 根据历史消息前插前后的滚动容器高度差，计算保持视口阅读锚点不变的 scrollTop。
 */
export function computeAnchoredScrollTop(
  prevScrollHeight: number,
  nextScrollHeight: number,
  prevScrollTop: number
): number {
  const safePrevTop = Number.isFinite(prevScrollTop) ? Math.max(0, prevScrollTop) : 0;
  const safePrevHeight = Number.isFinite(prevScrollHeight) ? prevScrollHeight : 0;
  const safeNextHeight = Number.isFinite(nextScrollHeight) ? nextScrollHeight : 0;
  return safePrevTop + Math.max(0, safeNextHeight - safePrevHeight);
}

export interface LoadOlderMessagesBannerProps {
  windowMeta?: SessionMessageWindowMeta;
  isZh: boolean;
  widthClass: string;
  onLoadOlder: () => void;
}

/**
 * 长会话消息列表顶部的历史分页加载哨兵横幅，仅在顶部仍有未载入消息时显示。
 */
export const LoadOlderMessagesBanner: React.FC<LoadOlderMessagesBannerProps> = ({
  windowMeta,
  isZh,
  widthClass,
  onLoadOlder
}) => {
  if (!windowMeta || (!windowMeta.hasMoreBefore && windowMeta.windowStart <= 0)) {
    return null;
  }

  const loading = Boolean(windowMeta.loadingOlder);
  const label = loading
    ? isZh
      ? "正在加载更早消息…"
      : "Loading older messages…"
    : isZh
      ? `加载更早消息（顶部还有 ${windowMeta.windowStart} 条）`
      : `Load older messages (${windowMeta.windowStart} earlier)`;

  return (
    <div
      data-testid="load-older-sentinel"
      className={`mx-auto flex w-full ${widthClass} justify-center pb-2 pt-3`}
    >
      <button
        type="button"
        data-testid="load-older-messages-btn"
        disabled={loading}
        onClick={onLoadOlder}
        className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 px-3.5 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)]/50 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-60"
      >
        {loading ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-primary)]" />
        ) : (
          <ChevronUp className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
        )}
        <span>{label}</span>
      </button>
    </div>
  );
};
