import React from "react";
import { Flame } from "lucide-react";
import { createTranslator, type Locale } from "../../lib/i18n";

export interface ComposerZenBannerProps {
  locale: Locale;
  onExit: () => void;
}

/**
 * 对话框正下方的 Zen 全权限模式专属警示条：
 * 持续提示当前处于无视所有风险检查与沙箱隔离的状态，并提供一键退出入口。
 */
export const ComposerZenBanner: React.FC<ComposerZenBannerProps> = ({ locale, onExit }) => {
  const t = createTranslator(locale);

  return (
    <div
      data-testid="composer-zen-banner"
      role="status"
      className="mt-2 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-3 py-1.5 text-[11.5px]"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-[var(--status-danger)]/15 px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--status-danger)]">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--status-danger)]" />
          <Flame className="h-3 w-3 shrink-0" />
          <span>{t("ccs.composer.zenBannerBadge")}</span>
        </span>
        <span className="min-w-0 truncate text-[var(--text-primary)]" title={t("ccs.composer.zenBannerText")}>
          {t("ccs.composer.zenBannerText")}
        </span>
      </div>
      <button
        type="button"
        data-testid="composer-zen-exit-btn"
        onClick={onExit}
        className="shrink-0 rounded-md border border-[var(--status-danger)]/45 bg-[var(--bg-surface)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--status-danger)] transition-colors hover:bg-[var(--bg-elevated)]"
      >
        {t("ccs.composer.zenBannerExit")}
      </button>
    </div>
  );
};
