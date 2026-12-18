import React from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight } from "lucide-react";
import { useT, type Locale } from "../../lib/i18n";
import type { TerminalPrefs } from "../../lib/terminal-helpers";

export interface TerminalOptionsMenuProps {
  menuPopoverRef: React.RefObject<HTMLDivElement | null>;
  menuPos: { top: number; left: number } | null;
  prefs: TerminalPrefs;
  subMenu: "cursor" | "scrollback" | null;
  locale: Locale;
  onToggleSubMenu: (next: "cursor" | "scrollback" | null) => void;
  onUpdatePrefs: (patch: Partial<TerminalPrefs>) => void;
}

/** 终端更多选项弹出菜单（光标样式、闪烁、选中即复制、回滚行数）。 */
export const TerminalOptionsMenu: React.FC<TerminalOptionsMenuProps> = ({
  menuPopoverRef,
  menuPos,
  prefs,
  subMenu,
  locale,
  onToggleSubMenu,
  onUpdatePrefs
}) => {
  const t = useT(locale);
  const usePortal = Boolean(menuPos && typeof document !== "undefined");
  const menuNode = (
    <div
      ref={menuPopoverRef}
      role="menu"
      aria-label={t("vm.terminal.optionsAria")}
      className={
        usePortal
          ? "fixed z-[60] max-h-[calc(100vh-24px)] w-56 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
          : "absolute right-0 top-full z-[60] mt-1.5 max-h-[calc(100vh-80px)] w-56 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
      }
      style={
        usePortal && menuPos
          ? { top: menuPos.top, left: menuPos.left, boxShadow: "var(--shadow-popover)" }
          : { boxShadow: "var(--shadow-popover)" }
      }
    >
      <button
        type="button"
        role="menuitem"
        onClick={() => onToggleSubMenu(subMenu === "cursor" ? null : "cursor")}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("vm.terminal.cursorStyle")}</span>
        <span className="flex items-center gap-1 font-mono text-[11px] capitalize text-[var(--text-muted)]">
          {prefs.cursorStyle}
          <ChevronRight
            className={`h-3 w-3 transition-transform ${subMenu === "cursor" ? "rotate-90" : ""}`}
          />
        </span>
      </button>

      {subMenu === "cursor" && (
        <div className="mx-1 mb-1 grid grid-cols-3 gap-1 rounded-lg bg-[var(--bg-canvas)] p-1">
          {(["block", "bar", "underline"] as const).map((styleOpt) => (
            <button
              key={styleOpt}
              type="button"
              role="menuitemradio"
              aria-checked={prefs.cursorStyle === styleOpt}
              onClick={() => onUpdatePrefs({ cursorStyle: styleOpt })}
              className={`rounded-md py-1 text-center font-mono text-[11px] capitalize transition-colors ${
                prefs.cursorStyle === styleOpt
                  ? "bg-[var(--accent-soft)] font-medium text-[var(--accent-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              {styleOpt}
            </button>
          ))}
        </div>
      )}

      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={prefs.cursorBlink}
        onClick={() => onUpdatePrefs({ cursorBlink: !prefs.cursorBlink })}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("vm.terminal.blinkCursor")}</span>
        {prefs.cursorBlink && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
      </button>

      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={prefs.copyOnSelect}
        onClick={() => onUpdatePrefs({ copyOnSelect: !prefs.copyOnSelect })}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("vm.terminal.copyOnSelect")}</span>
        {prefs.copyOnSelect && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => onToggleSubMenu(subMenu === "scrollback" ? null : "scrollback")}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("vm.terminal.scrollback")}</span>
        <span className="flex items-center gap-1 font-mono text-[11px] text-[var(--text-muted)]">
          {prefs.scrollback.toLocaleString()} {t("vm.terminal.linesUnit")}
          <ChevronRight
            className={`h-3 w-3 transition-transform ${
              subMenu === "scrollback" ? "rotate-90" : ""
            }`}
          />
        </span>
      </button>

      {subMenu === "scrollback" && (
        <div className="mx-1 mt-0.5 grid grid-cols-2 gap-1 rounded-lg bg-[var(--bg-canvas)] p-1">
          {([1000, 4000, 10000, 25000] as const).map((lines) => (
            <button
              key={lines}
              type="button"
              role="menuitemradio"
              aria-checked={prefs.scrollback === lines}
              onClick={() => onUpdatePrefs({ scrollback: lines })}
              className={`rounded-md py-1 text-center font-mono text-[11px] transition-colors ${
                prefs.scrollback === lines
                  ? "bg-[var(--accent-soft)] font-medium text-[var(--accent-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              {lines.toLocaleString()}
            </button>
          ))}
        </div>
      )}
    </div>
  );

  return typeof document !== "undefined" ? createPortal(menuNode, document.body) : menuNode;
};
