import React, { useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Search
} from "lucide-react";
import type { Locale } from "../../lib/i18n";
import { useT } from "../../lib/i18n";
import { EqIcon } from "../EquaxisIcons";
import { NerdChevronIcon } from "../NerdIcons";
import {
  formatFileListPosLabel,
  type DiffLayoutMode,
  type FileListPosition
} from "./ChangesDiffHelpers";

export interface ChangesOptionsMenuProps {
  locale: Locale;
  menuPopoverRef: React.RefObject<HTMLDivElement | null>;
  menuPos: { top: number; left: number } | null;
  showFiles: boolean;
  fileListPos: FileListPosition;
  layoutMode: DiffLayoutMode;
  wordWrap: boolean;
  hideWhitespace: boolean;
  refreshing: boolean;
  onToggleShowFiles: () => void;
  onCycleFileListPosition: () => void;
  onOpenFind: () => void;
  onCollapseAll: () => void;
  onExpandAll: () => void;
  onToggleLayoutMode: () => void;
  onToggleWordWrap: () => void;
  onToggleHideWhitespace: () => void;
  onOpenSettings: () => void;
  onRefresh: () => void;
}

/**
 * 变更面板右上角「更多选项」弹出菜单（支持 Portal 渲染避免被父级 overflow 裁剪）。
 */
export const ChangesOptionsMenu: React.FC<ChangesOptionsMenuProps> = ({
  locale,
  menuPopoverRef,
  menuPos,
  showFiles,
  fileListPos,
  layoutMode,
  wordWrap,
  hideWhitespace,
  refreshing,
  onToggleShowFiles,
  onCycleFileListPosition,
  onOpenFind,
  onCollapseAll,
  onExpandAll,
  onToggleLayoutMode,
  onToggleWordWrap,
  onToggleHideWhitespace,
  onOpenSettings,
  onRefresh
}) => {
  const t = useT(locale);
  const [blindCopy, setBlindCopy] = useState<"idle" | "copied" | "manual">("idle");

  const menuNode = (
    <div
      ref={menuPopoverRef}
      role="menu"
      aria-label={t("ccs.changes.optionsAria")}
      className={
        menuPos && typeof document !== "undefined"
          ? "fixed z-[60] max-h-[calc(100vh-24px)] w-60 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
          : "absolute right-0 top-full z-[60] mt-1.5 max-h-[calc(100vh-80px)] w-60 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
      }
      style={
        menuPos && typeof document !== "undefined"
          ? { top: menuPos.top, left: menuPos.left, boxShadow: "var(--shadow-popover)" }
          : { boxShadow: "var(--shadow-popover)" }
      }
    >
      <button
        type="button"
        role="menuitem"
        title={t("ccs.changes.blindPrompt")}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(t("ccs.changes.blindPrompt"));
            setBlindCopy("copied");
          } catch {
            setBlindCopy("manual");
          }
        }}
        className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
      >
        <span aria-live="polite">
          {t(blindCopy === "copied" ? "ccs.changes.blindCopied" : "ccs.changes.blindCopy")}
        </span>
        {blindCopy === "copied" ? (
          <Check className="h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]" />
        ) : (
          <Copy className="h-3.5 w-3.5 shrink-0" />
        )}
      </button>
      {blindCopy === "manual" && (
        <p role="status" className="select-all break-words px-2.5 py-1.5 text-xs text-[var(--text-secondary)]">
          {t("ccs.changes.blindPrompt")}
        </p>
      )}
      <div className="my-1 border-t border-[var(--border-subtle)]" />

      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={showFiles}
        onClick={onToggleShowFiles}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.changes.showFiles")}</span>
        {showFiles && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={onCycleFileListPosition}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.changes.fileListPosition")}</span>
        <span className="font-mono text-[11px] capitalize text-[var(--text-muted)]">
          {formatFileListPosLabel(fileListPos, locale === "zh")}
        </span>
      </button>

      <div className="my-1 border-t border-[var(--border-subtle)]" />

      <button
        type="button"
        role="menuitem"
        onClick={onOpenFind}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.changes.findInChanges")}</span>
        <Search className="h-3.5 w-3.5 text-[var(--text-muted)]" />
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={onCollapseAll}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.changes.collapseAll")}</span>
        <ChevronsDownUp className="h-3.5 w-3.5 text-[var(--text-muted)]" />
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={onExpandAll}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.changes.expandAll")}</span>
        <ChevronsUpDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
      </button>

      <div className="my-1 border-t border-[var(--border-subtle)]" />

      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={layoutMode === "split"}
        onClick={onToggleLayoutMode}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.changes.sideBySide")}</span>
        {layoutMode === "split" && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
      </button>

      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={wordWrap}
        onClick={onToggleWordWrap}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.changes.wordWrap")}</span>
        {wordWrap && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
      </button>

      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={hideWhitespace}
        onClick={onToggleHideWhitespace}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.changes.hideWhitespace")}</span>
        {hideWhitespace && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
      </button>

      <div className="my-1 border-t border-[var(--border-subtle)]" />

      <button
        type="button"
        role="menuitem"
        onClick={onOpenSettings}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.changes.moreSettings")}</span>
        <NerdChevronIcon direction="right" className="h-3.5 w-3.5 text-[var(--text-muted)]" />
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={onRefresh}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.changes.refreshDiff")}</span>
        <EqIcon
          name="refresh-cw"
          size={14}
          className={`h-3.5 w-3.5 text-[var(--text-muted)] ${refreshing ? "animate-spin" : ""}`}
        />
      </button>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(menuNode, document.body) : menuNode;
};
