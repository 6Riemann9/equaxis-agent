import React from "react";
import { createPortal } from "react-dom";
import { Check, ChevronsDownUp } from "lucide-react";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import type { TranslatorFn } from "../../lib/i18n";
import { NerdChevronIcon } from "../NerdIcons";
import type { FileTreePosition } from "./files-editor-helpers";

export interface FilesEditorMoreMenuProps {
  menuPopoverRef: React.RefObject<HTMLDivElement | null>;
  menuPos: { top: number; left: number } | null;
  commandPaletteShortcut?: string;
  treeVisible: boolean;
  narrowWithoutFile: boolean;
  fileTreePos: FileTreePosition;
  wordWrap: boolean;
  autoSave: boolean;
  tabSize: 2 | 4;
  onClose: () => void;
  onOpenCommandPalette: () => void;
  onToggleTree: () => void;
  onCycleTreePos: () => void;
  onCollapseAll: () => void;
  onToggleWordWrap: () => void;
  onToggleAutoSave: () => void;
  onToggleTabSize: () => void;
  onOpenCodeSettings: () => void;
  t: TranslatorFn;
}

export const FilesEditorMoreMenu: React.FC<FilesEditorMoreMenuProps> = ({
  menuPopoverRef,
  menuPos,
  commandPaletteShortcut,
  treeVisible,
  narrowWithoutFile,
  fileTreePos,
  wordWrap,
  autoSave,
  tabSize,
  onClose,
  onOpenCommandPalette,
  onToggleTree,
  onCycleTreePos,
  onCollapseAll,
  onToggleWordWrap,
  onToggleAutoSave,
  onToggleTabSize,
  onOpenCodeSettings,
  t
}) => {
  const useFixed = Boolean(menuPos && typeof document !== "undefined");
  const menuNode = (
    <div
      ref={menuPopoverRef}
      role="menu"
      aria-label={t("ccs.files.optionsAria")}
      className={
        useFixed
          ? "fixed z-[60] max-h-[calc(100vh-24px)] w-60 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
          : "absolute right-0 top-full z-[60] mt-1.5 max-h-[calc(100vh-80px)] w-60 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
      }
      style={
        useFixed && menuPos
          ? { top: menuPos.top, left: menuPos.left, boxShadow: "var(--shadow-popover)" }
          : { boxShadow: "var(--shadow-popover)" }
      }
    >
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onOpenCommandPalette();
        }}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.files.gotoFile")}</span>
        <kbd className="font-mono text-[10.5px] text-[var(--text-muted)]">
          {formatShortcutForDisplay(commandPaletteShortcut || "Mod+K")}
        </kbd>
      </button>

      <div className="my-1 border-t border-[var(--border-subtle)]" />

      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={treeVisible}
        onClick={onToggleTree}
        disabled={narrowWithoutFile}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.files.showFileTree")}</span>
        {treeVisible && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={onCycleTreePos}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.files.treePosition")}</span>
        <span className="font-mono text-[11px] capitalize text-[var(--text-muted)]">
          {fileTreePos === "auto"
            ? t("ccs.files.posAuto")
            : fileTreePos === "left"
              ? t("ccs.files.posLeft")
              : t("ccs.files.posRight")}
        </span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onCollapseAll();
          onClose();
        }}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.files.collapseAll")}</span>
        <ChevronsDownUp className="h-3.5 w-3.5 text-[var(--text-muted)]" />
      </button>

      <div className="my-1 border-t border-[var(--border-subtle)]" />

      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={wordWrap}
        onClick={onToggleWordWrap}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.files.wordWrap")}</span>
        {wordWrap && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
      </button>

      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={autoSave}
        onClick={onToggleAutoSave}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.files.autoSave")}</span>
        {autoSave && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={onToggleTabSize}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.files.tabSize")}</span>
        <span className="font-mono text-[11px] text-[var(--text-muted)]">
          {tabSize} {t("ccs.files.spacesUnit")}
        </span>
      </button>

      <div className="my-1 border-t border-[var(--border-subtle)]" />

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          onOpenCodeSettings();
        }}
        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <span>{t("ccs.files.moreSettings")}</span>
        <NerdChevronIcon direction="right" className="h-3.5 w-3.5 text-[var(--text-muted)]" />
      </button>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(menuNode, document.body) : menuNode;
};
