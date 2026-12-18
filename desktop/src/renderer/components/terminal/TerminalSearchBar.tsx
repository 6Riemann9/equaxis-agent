import React from "react";
import { EqIcon } from "../EquaxisIcons";
import { useT, type Locale } from "../../lib/i18n";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";

export interface TerminalSearchBarProps {
  open: boolean;
  query: string;
  caseSensitive: boolean;
  resultIndex: number;
  resultCount: number;
  inputRef: React.RefObject<HTMLInputElement | null>;
  locale: Locale;
  onQueryChange: (nextQuery: string) => void;
  onToggleCaseSensitive: () => void;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}

/** 终端视口右上角悬浮搜索栏（基于 `@xterm/addon-search`，支持计数、大小写敏感、Enter/Shift+Enter 与 Esc 关闭）。 */
export const TerminalSearchBar: React.FC<TerminalSearchBarProps> = ({
  open,
  query,
  caseSensitive,
  resultIndex,
  resultCount,
  inputRef,
  locale,
  onQueryChange,
  onToggleCaseSensitive,
  onPrev,
  onNext,
  onClose
}) => {
  const t = useT(locale);
  if (!open) return null;

  const hasQuery = query.length > 0;
  const countLabel = !hasQuery
    ? t("chatTools.findCount", { current: 0, total: 0 })
    : resultCount > 0
      ? t("chatTools.findCount", {
          current: resultIndex >= 0 ? resultIndex + 1 : 0,
          total: resultCount
        })
      : t("chatTools.findNoResults");

  const navBtnCls =
    "flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40";

  return (
    <div
      data-testid="terminal-search-bar"
      role="search"
      aria-label={t("vm.terminal.findOpenLabel")}
      style={{ boxShadow: "var(--shadow-popover)" }}
      className="absolute right-2.5 top-2 z-20 flex w-[min(320px,calc(100%-1.25rem))] items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)]/95 px-2 py-1 backdrop-blur-md"
    >
      <EqIcon name="search" size={14} className="h-3.5 w-3.5 text-[var(--text-muted)]" />
      <input
        ref={inputRef}
        type="text"
        data-testid="terminal-search-input"
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposingKeyEvent(e)) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          } else if (e.key === "Enter") {
            e.preventDefault();
            if (!hasQuery || resultCount === 0) return;
            if (e.shiftKey) onPrev();
            else onNext();
          }
        }}
        placeholder={t("vm.terminal.findPlaceholder")}
        aria-label={t("vm.terminal.findPlaceholder")}
        className="min-w-0 flex-1 bg-transparent font-mono text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
      />
      <button
        type="button"
        data-testid="terminal-search-case-btn"
        aria-pressed={caseSensitive}
        aria-label={t("vm.terminal.findCaseSensitive")}
        title={t("vm.terminal.findCaseSensitive")}
        onClick={onToggleCaseSensitive}
        className={`flex h-6 shrink-0 items-center justify-center rounded-md px-1 font-mono text-[10px] font-semibold transition-colors ${
          caseSensitive
            ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
            : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        }`}
      >
        Aa
      </button>
      <span
        data-testid="terminal-search-count"
        role="status"
        aria-atomic="true"
        className={`shrink-0 tabular-nums font-mono text-[10px] ${
          hasQuery && resultCount === 0 ? "text-[var(--status-danger)]" : "text-[var(--text-muted)]"
        }`}
      >
        {countLabel}
      </span>
      <button
        type="button"
        data-testid="terminal-search-prev-btn"
        disabled={!hasQuery || resultCount === 0}
        onClick={onPrev}
        aria-label={t("chatTools.findPrev")}
        title={t("chatTools.findPrev")}
        className={navBtnCls}
      >
        <EqIcon name="chevron-up" size={14} className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        data-testid="terminal-search-next-btn"
        disabled={!hasQuery || resultCount === 0}
        onClick={onNext}
        aria-label={t("chatTools.findNext")}
        title={t("chatTools.findNext")}
        className={navBtnCls}
      >
        <EqIcon name="chevron-down" size={14} className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        data-testid="terminal-search-close-btn"
        onClick={onClose}
        aria-label={t("chatTools.findClose")}
        title={t("chatTools.findClose")}
        className={navBtnCls}
      >
        <EqIcon name="x" size={14} className="h-3.5 w-3.5" />
      </button>
    </div>
  );
};
