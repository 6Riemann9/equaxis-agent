import React from "react";
import { ChevronsDownUp, ChevronsUpDown } from "lucide-react";
import { useT, type Locale } from "../../lib/i18n";
import type { MiniPaneRailSide } from "../../lib/mini-pane-layout";

/**
 * 悬浮小窗侧边栏顶部多窗格批量控制栏（全部折叠/展开与清空）
 */
export const MiniRailHeaderBar: React.FC<{
  side: MiniPaneRailSide;
  paneCount: number;
  anyExpanded: boolean;
  locale: Locale;
  onToggleAll: () => void;
  onCloseAll: () => void;
}> = ({ side, paneCount, anyExpanded, locale, onToggleAll, onCloseAll }) => {
  const t = useT(locale);
  if (paneCount < 2) return null;

  return (
    <div
      style={{ boxShadow: "var(--shadow-mini-pane)" }}
      className="pointer-events-auto mb-2 flex h-[28px] shrink-0 items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/92 px-2.5 text-[10.5px] backdrop-blur-md"
    >
      <span className="font-medium text-[var(--text-secondary)]">
        {side === "left"
          ? t("ccs.mini.leftSideCount", { count: paneCount })
          : t("ccs.mini.rightSideCount", { count: paneCount })}
      </span>
      <div className="flex items-center gap-1">
        <button
          type="button"
          data-testid={`mini-rail-toggle-all-${side}`}
          onClick={onToggleAll}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          {anyExpanded ? (
            <>
              <ChevronsDownUp className="h-3 w-3" />
              <span>{t("ccs.mini.collapseAll")}</span>
            </>
          ) : (
            <>
              <ChevronsUpDown className="h-3 w-3" />
              <span>{t("ccs.mini.expandAll")}</span>
            </>
          )}
        </button>
        <button
          type="button"
          data-testid={`mini-rail-close-all-${side}`}
          onClick={onCloseAll}
          className="rounded px-1.5 py-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"
        >
          {t("ccs.mini.clear")}
        </button>
      </div>
    </div>
  );
};
