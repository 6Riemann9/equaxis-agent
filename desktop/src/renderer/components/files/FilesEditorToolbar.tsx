import React from "react";
import {
  AtSign,
  Check,
  ChevronsDownUp,
  Code2,
  Eye,
  ListTree,
  MoreHorizontal,
  Quote,
  Save,
  Search
} from "lucide-react";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import type { Locale, TranslatorFn } from "../../lib/i18n";
import { inferLanguageFromPath } from "../../lib/shiki";
import { NerdFileIcon, NerdPreviewGlobeIcon } from "../NerdIcons";
import { ExternalIdeOpenButton } from "../ui/ExternalIdeOpenButton";
import type { EditorSelectionQuote } from "./EditorSelectionActions";
import type { EquaxisCodeEditorHandle } from "./EquaxisCodeEditor";
import type { DualModePreviewKind } from "./FileRichPreview";
import { FilesEditorMoreMenu } from "./FilesEditorMoreMenu";
import type { FileTreePosition } from "./files-editor-helpers";

export interface FilesEditorToolbarProps {
  locale: Locale;
  hasHeaderSlot: boolean;
  currentRelPath: string | null;
  currentAbsPath: string | null;
  mentionTarget: string | null;
  isDirty: boolean;
  autoSave: boolean;
  lineCount: number;
  draftSizeKb: string;
  editorSelection: EditorSelectionQuote | null;
  hasRichMedia: boolean;
  isBinary: boolean;
  hasLoadFailure: boolean;
  viewMode: "preview" | "source";
  dualModeKind: DualModePreviewKind | null;
  canPreviewHtml: boolean;
  externalIdeSupported: boolean;
  narrow: boolean;
  activeEditorTargetLine: number | null;
  editorSaving: boolean;
  isReadOnlyFile: boolean;
  justSaved: boolean;
  treeVisible: boolean;
  menuOpen: boolean;
  menuPos: { top: number; left: number } | null;
  fileTreePos: FileTreePosition;
  wordWrap: boolean;
  tabSize: 2 | 4;
  commandPaletteShortcut?: string;
  menuRef: React.RefObject<HTMLDivElement | null>;
  menuPopoverRef: React.RefObject<HTMLDivElement | null>;
  moreBtnRef: React.RefObject<HTMLButtonElement | null>;
  cmEditorRef: React.RefObject<EquaxisCodeEditorHandle | null>;
  onMentionFile: () => void;
  onQuoteSelection: (sel: EditorSelectionQuote) => void;
  onQuoteCurrentLine: () => void;
  onSelectPreviewMode: () => void;
  onSelectSourceMode: () => void;
  onPreviewHtml: () => void;
  onSave: () => void;
  onCollapseAll: () => void;
  onToggleTree: () => void;
  onToggleMoreMenu: (rect: { bottom: number; right: number }) => void;
  onCloseMoreMenu: () => void;
  onOpenCommandPalette: () => void;
  onCycleTreePos: () => void;
  onToggleWordWrap: () => void;
  onToggleAutoSave: () => void;
  onToggleTabSize: () => void;
  onOpenCodeSettings: () => void;
  t: TranslatorFn;
}

export const FilesEditorToolbar: React.FC<FilesEditorToolbarProps> = ({
  locale,
  hasHeaderSlot,
  currentRelPath,
  currentAbsPath,
  isDirty,
  autoSave,
  lineCount,
  draftSizeKb,
  editorSelection,
  hasRichMedia,
  isBinary,
  hasLoadFailure,
  viewMode,
  dualModeKind,
  canPreviewHtml,
  externalIdeSupported,
  narrow,
  activeEditorTargetLine,
  editorSaving,
  isReadOnlyFile,
  justSaved,
  treeVisible,
  menuOpen,
  menuPos,
  fileTreePos,
  wordWrap,
  tabSize,
  commandPaletteShortcut,
  menuRef,
  menuPopoverRef,
  moreBtnRef,
  cmEditorRef,
  onMentionFile,
  onQuoteSelection,
  onQuoteCurrentLine,
  onSelectPreviewMode,
  onSelectSourceMode,
  onPreviewHtml,
  onSave,
  onCollapseAll,
  onToggleTree,
  onToggleMoreMenu,
  onCloseMoreMenu,
  onOpenCommandPalette,
  onCycleTreePos,
  onToggleWordWrap,
  onToggleAutoSave,
  onToggleTabSize,
  onOpenCodeSettings,
  t
}) => {
  return (
    <>
      <div className="flex min-w-0 items-center gap-1.5">
        {currentRelPath ? (
          <>
            <NerdFileIcon
              fileName={currentRelPath}
              className="hidden h-3.5 w-3.5 shrink-0 @[460px]:inline-block"
            />
            <span className="truncate font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
              {currentRelPath}
            </span>
            {isDirty && (
              <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)]" />
                {autoSave ? t("ccs.files.autoSaving") : t("ccs.files.unsaved")}
              </span>
            )}
            <span className="hidden shrink-0 whitespace-nowrap tabular-nums font-mono text-[10px] text-[var(--text-muted)] @[760px]:inline">
              {inferLanguageFromPath(currentRelPath)} · {lineCount} {t("fileLines")} · {draftSizeKb} KB
            </span>
          </>
        ) : !hasHeaderSlot ? (
          <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
            {t("ccs.files.workspaceFiles")}
          </span>
        ) : null}
      </div>

      <div ref={menuRef} className="relative flex shrink-0 items-center gap-0.5 @[560px]:gap-1">
        {currentRelPath && (
          <>
            <button
              type="button"
              aria-label={t("fileInsertRef")}
              title={t("fileInsertRef")}
              onClick={onMentionFile}
              className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 text-[10.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]/50 @[640px]:px-2"
            >
              <AtSign className="h-3 w-3 text-[var(--accent-primary)]" />
              <span className="hidden @[640px]:inline">{t("fileInsertRef")}</span>
            </button>

            {editorSelection ? (
              <button
                type="button"
                data-testid="files-toolbar-quote-selection-btn"
                title={`${t("ccs.files.quoteSelection")} (${formatShortcutForDisplay("Mod+L")})`}
                onClick={() => onQuoteSelection(editorSelection)}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--accent-primary)]/50 bg-[var(--accent-soft)] px-2 text-[10.5px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/20"
              >
                <Quote className="h-3 w-3" />
                <span>
                  {editorSelection.lineRangeLabel
                    ? t("ccs.files.quoteSelectionLines", { range: editorSelection.lineRangeLabel })
                    : t("ccs.files.quoteSelection")}
                </span>
              </button>
            ) : (
              !hasRichMedia &&
              !isBinary &&
              !hasLoadFailure &&
              viewMode === "source" && (
                <button
                  type="button"
                  data-testid="files-toolbar-quote-line-btn"
                  aria-label={t("ccs.files.quoteCurrentLine")}
                  title={`${t("ccs.files.quoteCurrentLineTitle")} (${formatShortcutForDisplay("Mod+L")})`}
                  onClick={onQuoteCurrentLine}
                  className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 text-[10.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]/50 @[640px]:px-2"
                >
                  <Quote className="h-3 w-3 text-[var(--accent-primary)]" />
                  <span className="hidden @[640px]:inline">{t("ccs.files.quoteCurrentLine")}</span>
                </button>
              )
            )}

            {dualModeKind && !hasLoadFailure && (
              <div
                data-testid="files-preview-mode-toggle"
                className="inline-flex h-6 items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-muted)] p-0.5 text-[10.5px]"
              >
                <button
                  type="button"
                  aria-label={t("ccs.files.modePreview")}
                  title={t("ccs.files.modePreview")}
                  onClick={onSelectPreviewMode}
                  className={`inline-flex h-5 items-center gap-1 whitespace-nowrap rounded px-1.5 font-medium transition-colors ${
                    viewMode === "preview"
                      ? "bg-[var(--bg-surface)] text-[var(--accent-primary)] shadow-xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Eye className="h-3 w-3" />
                  <span className="hidden @[520px]:inline">{t("ccs.files.modePreview")}</span>
                </button>
                <button
                  type="button"
                  aria-label={t("ccs.files.modeSource")}
                  title={t("ccs.files.modeSource")}
                  onClick={onSelectSourceMode}
                  className={`inline-flex h-5 items-center gap-1 whitespace-nowrap rounded px-1.5 font-medium transition-colors ${
                    viewMode === "source"
                      ? "bg-[var(--bg-surface)] text-[var(--accent-primary)] shadow-xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Code2 className="h-3 w-3" />
                  <span className="hidden @[520px]:inline">{t("ccs.files.modeSource")}</span>
                </button>
              </div>
            )}

            {canPreviewHtml && (
              <button
                type="button"
                data-testid="files-preview-html-btn"
                onClick={onPreviewHtml}
                title={t("ccs.files.previewHtmlTitle")}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2 text-[10.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/20"
              >
                <NerdPreviewGlobeIcon className="h-3 w-3" />
                <span>{t("ccs.files.previewBtn")}</span>
              </button>
            )}

            {!hasRichMedia && !isBinary && !hasLoadFailure && viewMode === "source" && (
              <button
                type="button"
                data-testid="files-search-btn"
                onClick={() => cmEditorRef.current?.openSearch()}
                aria-label={t("a11y.findInFile")}
                title={`${t("a11y.findInFile")} (${formatShortcutForDisplay("Mod+F")})`}
                className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Search className="h-3.5 w-3.5" />
              </button>
            )}

            {externalIdeSupported && (currentAbsPath || currentRelPath) && (
              <ExternalIdeOpenButton
                locale={locale}
                targetPath={currentAbsPath || currentRelPath}
                variant={narrow ? "icon" : "split"}
                className={
                  narrow
                    ? "flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    : undefined
                }
                testId="files-open-external-ide-btn"
                getLine={() => {
                  const cursor = cmEditorRef.current?.getCursorPosition();
                  return (
                    editorSelection?.startLine ??
                    (cursor && cursor.line > 1
                      ? cursor.line
                      : activeEditorTargetLine ?? cursor?.line ?? undefined)
                  );
                }}
                getColumn={() => {
                  const cursor = cmEditorRef.current?.getCursorPosition();
                  return !editorSelection && cursor && cursor.column > 1 ? cursor.column : undefined;
                }}
              />
            )}

            <button
              type="button"
              onClick={onSave}
              disabled={!isDirty || editorSaving || isReadOnlyFile || hasLoadFailure}
              title={formatShortcutForDisplay("Mod+S")}
              className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-[var(--accent-primary)] px-2 text-[10.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              {justSaved ? (
                <>
                  <Check className="h-3 w-3" />
                  <span>{t("ccs.files.saved")}</span>
                </>
              ) : (
                <>
                  <Save className="h-3 w-3" />
                  <span>{editorSaving ? t("ccs.files.saving") : t("ccs.files.save")}</span>
                </>
              )}
            </button>
          </>
        )}

        {treeVisible && (
          <button
            type="button"
            onClick={onCollapseAll}
            aria-label={t("a11y.collapseAllFolders")}
            title={t("a11y.collapseAllFolders")}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <ChevronsDownUp className="h-3.5 w-3.5" />
          </button>
        )}

        <button
          type="button"
          onClick={onToggleTree}
          disabled={narrow && !currentRelPath}
          aria-label={t("a11y.showFileTree")}
          title={t("a11y.showFileTree")}
          className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
            treeVisible
              ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
              : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <ListTree className="h-3.5 w-3.5" />
        </button>

        <button
          ref={moreBtnRef}
          type="button"
          data-testid="files-more-menu-btn"
          onClick={(e) => onToggleMoreMenu(e.currentTarget.getBoundingClientRect())}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={t("a11y.moreEditorOptions")}
          title={t("a11y.moreEditorOptions")}
          className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
            menuOpen
              ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
              : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <MoreHorizontal className="h-3.5 w-3.5" />
        </button>

        {menuOpen && (
          <FilesEditorMoreMenu
            menuPopoverRef={menuPopoverRef}
            menuPos={menuPos}
            commandPaletteShortcut={commandPaletteShortcut}
            treeVisible={treeVisible}
            narrowWithoutFile={narrow && !currentRelPath}
            fileTreePos={fileTreePos}
            wordWrap={wordWrap}
            autoSave={autoSave}
            tabSize={tabSize}
            onClose={onCloseMoreMenu}
            onOpenCommandPalette={onOpenCommandPalette}
            onToggleTree={onToggleTree}
            onCycleTreePos={onCycleTreePos}
            onCollapseAll={onCollapseAll}
            onToggleWordWrap={onToggleWordWrap}
            onToggleAutoSave={onToggleAutoSave}
            onToggleTabSize={onToggleTabSize}
            onOpenCodeSettings={onOpenCodeSettings}
            t={t}
          />
        )}
      </div>
    </>
  );
};
