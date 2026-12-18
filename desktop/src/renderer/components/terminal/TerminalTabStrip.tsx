import React from "react";
import { Plus, RotateCcw, X } from "lucide-react";
import { useT, type Locale } from "../../lib/i18n";
import type { TerminalTabItem } from "../../store/useDesktopStore";

export interface TerminalTabStripProps {
  tabs: readonly TerminalTabItem[];
  activeTabId: string | null;
  locale: Locale;
  canRestart: boolean;
  onSelect: (tabId: string) => void;
  onRestart: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onAdd: () => void;
}

/** 终端顶部标签栏与新建按钮。 */
export const TerminalTabStrip: React.FC<TerminalTabStripProps> = ({
  tabs,
  activeTabId,
  locale,
  canRestart,
  onSelect,
  onRestart,
  onClose,
  onAdd
}) => {
  const t = useT(locale);
  return (
    <div className="flex min-w-[116px] flex-1 items-center gap-1 overflow-hidden">
      <div
        data-testid="terminal-tab-list"
        className={`flex flex-initial items-center gap-1 overflow-x-auto ${
          tabs.length > 0 ? "min-w-[88px]" : "min-w-0"
        }`}
      >
        {tabs.map((tab) => {
          const active = tab.id === activeTabId;
          return (
            <div
              key={tab.id}
              className={`group flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2 text-[11px] transition-colors ${
                active
                  ? "border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)]"
                  : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <button
                type="button"
                onClick={() => onSelect(tab.id)}
                className="flex items-center gap-1.5"
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    tab.status === "ready"
                      ? "bg-[var(--status-ok)]"
                      : tab.status === "exited"
                        ? "bg-[var(--status-danger)]"
                        : "animate-pulse bg-[var(--status-warn)]"
                  }`}
                />
                <span className="font-mono">{tab.title}</span>
              </button>
              {tab.status === "exited" && canRestart && (
                <button
                  type="button"
                  onClick={() => onRestart(tab.id)}
                  aria-label={t("a11y.restartTerminal")}
                  title={t("a11y.restartTerminal")}
                  className="rounded p-0.5 text-[var(--status-warn)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-primary)]"
                >
                  <RotateCcw className="h-2.5 w-2.5" />
                </button>
              )}
              <button
                type="button"
                aria-label={t("a11y.closeTerminalTab")}
                onClick={() => onClose(tab.id)}
                className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--status-danger)]"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </div>
          );
        })}
      </div>

      <button
        type="button"
        onClick={onAdd}
        aria-label={t("terminalNewTab")}
        title={t("terminalNewTab")}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
      >
        <Plus className="h-3 w-3" />
      </button>
    </div>
  );
};
