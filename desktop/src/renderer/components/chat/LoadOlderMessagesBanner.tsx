import React from "react";
import { ChevronUp, Loader2 } from "lucide-react";
import { useT, type Locale } from "../../lib/i18n";
import type { SessionMessageWindowMeta } from "../../store/session-retention";

function resolveBannerLocale(locale?: Locale, legacyIsZh?: boolean): Locale | undefined {
  if (locale) return locale;
  if (legacyIsZh === true) return "zh";
  if (legacyIsZh === false) return "en";
  return undefined;
}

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

export interface LoadOlderMessagesBannerProps extends Partial<{ isZh: boolean }> {
  windowMeta?: SessionMessageWindowMeta;
  locale?: Locale;
  widthClass: string;
  onLoadOlder: () => void;
}

/**
 * 长会话消息列表顶部的历史分页加载哨兵横幅，仅在顶部仍有未载入消息时显示。
 */
export const LoadOlderMessagesBanner: React.FC<LoadOlderMessagesBannerProps> = ({
  windowMeta,
  isZh,
  locale,
  widthClass,
  onLoadOlder
}) => {
  const t = useT(resolveBannerLocale(locale, isZh));
  if (!windowMeta || (!windowMeta.hasMoreBefore && windowMeta.windowStart <= 0)) {
    return null;
  }

  const loading = Boolean(windowMeta.loadingOlder);
  const label = loading
    ? t("ccs.chat.loadingOlder")
    : t("ccs.chat.loadOlderCount", { count: windowMeta.windowStart });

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
