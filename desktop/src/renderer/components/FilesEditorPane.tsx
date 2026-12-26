import React from "react";
import { createPortal } from "react-dom";
import { AlertTriangle } from "lucide-react";
import { getDesktopClient } from "../lib/client";
import { contextMenuTrigger } from "../lib/useMenuNavigation";
import { useDesktopStore } from "../store/useDesktopStore";
import { EditorContextMenu, EditorSelectionPopover } from "./files/EditorSelectionActions";
import { EquaxisCodeEditor } from "./files/EquaxisCodeEditor";
import { shouldAcceptEditorDraftFlush } from "./files/files-editor-helpers";
import { FileRichPreview } from "./files/FileRichPreview";
import {
  FilesEditorBinaryState,
  FilesEditorEmptyState,
  FilesEditorLoadErrorState,
  FilesEditorStatusBanners
} from "./files/FilesEditorBanners";
import { FilesEditorToolbar } from "./files/FilesEditorToolbar";
import { FilesTreeSidebar } from "./files/FilesTreeSidebar";
import { useFilesEditorController } from "./files/useFilesEditorController";

export const FilesEditorPane: React.FC = () => {
  const ctrl = useFilesEditorController();
  const { t, currentRelPath } = ctrl;

  const treeNode = ctrl.treeVisible ? (
    <FilesTreeSidebar
      locale={ctrl.locale}
      nodes={ctrl.displayedTreeNodes}
      treeFilter={ctrl.treeFilter}
      onTreeFilterChange={ctrl.setTreeFilter}
      fileTreePos={ctrl.fileTreePos}
      selectedPath={currentRelPath}
      editorDirty={ctrl.editorDirty}
      collapseEpoch={ctrl.collapseEpoch}
      isLoading={ctrl.treeLoading || ctrl.customTreeLoading}
      isZenMode={ctrl.isZenMode}
      effectiveShowAll={ctrl.effectiveShowAll}
      activeTreeRoot={ctrl.activeTreeRoot}
      treeRootBaseName={ctrl.treeRootBaseName}
      parentTreeDir={ctrl.parentTreeDir}
      browseRoot={ctrl.browseRoot}
      externalTreeTargetRoot={ctrl.externalTreeTargetRoot}
      externalTreeBaseName={ctrl.externalTreeBaseName}
      onGoUp={() => {
        if (ctrl.parentTreeDir) ctrl.setBrowseRoot(ctrl.parentTreeDir);
      }}
      onToggleShowAll={() => ctrl.setShowAllOverride(!ctrl.effectiveShowAll)}
      onRefresh={ctrl.handleRefreshTree}
      onLocateExternal={() => {
        if (ctrl.externalTreeTargetRoot) ctrl.setBrowseRoot(ctrl.externalTreeTargetRoot);
      }}
      onResetWorkspace={() => ctrl.setBrowseRoot(null)}
      onSelectFile={ctrl.handleSelectTreeFile}
      onExpandDir={ctrl.handleExpandTreeDir}
    />
  ) : null;

  const toolbarInner = (
    <FilesEditorToolbar
      locale={ctrl.locale}
      hasHeaderSlot={Boolean(ctrl.headerSlot)}
      currentRelPath={currentRelPath}
      currentAbsPath={ctrl.currentAbsPath}
      mentionTarget={ctrl.mentionTarget}
      isDirty={ctrl.isDirty}
      autoSave={ctrl.autoSave}
      lineCount={ctrl.lineCount}
      draftSizeKb={ctrl.draftSizeKb}
      editorSelection={ctrl.editorSelection}
      hasRichMedia={ctrl.hasRichMedia}
      isBinary={ctrl.isBinary}
      hasLoadFailure={ctrl.hasLoadFailure}
      viewMode={ctrl.viewMode}
      dualModeKind={ctrl.dualModeKind}
      canPreviewHtml={ctrl.canPreviewHtml}
      externalIdeSupported={ctrl.externalIdeSupported}
      narrow={ctrl.narrow}
      activeEditorTargetLine={ctrl.activeEditorTargetLine}
      editorSaving={ctrl.editorSaving}
      isReadOnlyFile={ctrl.isReadOnlyFile}
      justSaved={ctrl.justSaved}
      treeVisible={ctrl.treeVisible}
      menuOpen={ctrl.menuOpen}
      menuPos={ctrl.menuPos}
      fileTreePos={ctrl.fileTreePos}
      wordWrap={ctrl.wordWrap}
      tabSize={ctrl.tabSize}
      commandPaletteShortcut={ctrl.shortcuts?.commandPalette}
      menuRef={ctrl.menuRef}
      menuPopoverRef={ctrl.menuPopoverRef}
      moreBtnRef={ctrl.moreBtnRef}
      cmEditorRef={ctrl.cmEditorRef}
      onMentionFile={() => {
        if (ctrl.mentionTarget) {
          ctrl.mentionFileInChatAndFocusComposer(ctrl.mentionTarget);
        }
      }}
      onQuoteSelection={ctrl.quoteSelectionToChat}
      onQuoteCurrentLine={ctrl.handleQuoteCurrentLine}
      onSelectPreviewMode={() => {
        if (!currentRelPath) return;
        ctrl.cmEditorRef.current?.flushDraft();
        ctrl.setViewModeByPath((prev) => ({ ...prev, [currentRelPath]: "preview" }));
      }}
      onSelectSourceMode={() => {
        if (!currentRelPath) return;
        ctrl.setViewModeByPath((prev) => ({ ...prev, [currentRelPath]: "source" }));
      }}
      onPreviewHtml={() => void ctrl.handlePreviewHtml()}
      onSave={() => void ctrl.handleSave()}
      onCollapseAll={() => ctrl.setCollapseEpoch((c) => c + 1)}
      onToggleTree={ctrl.toggleTree}
      onToggleMoreMenu={ctrl.toggleMoreMenu}
      onCloseMoreMenu={() => ctrl.setMenuOpen(false)}
      onOpenCommandPalette={() => ctrl.setCommandPaletteOpen(true)}
      onCycleTreePos={ctrl.cycleTreePos}
      onToggleWordWrap={() => ctrl.setWordWrap((v) => !v)}
      onToggleAutoSave={() => ctrl.setAutoSave((v) => !v)}
      onToggleTabSize={() => ctrl.setTabSize((s) => (s === 2 ? 4 : 2))}
      onOpenCodeSettings={() => ctrl.openSettingsAt("code")}
      t={t}
    />
  );

  return (
    <div ref={ctrl.filesRoot} className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {ctrl.headerSlot ? (
        createPortal(toolbarInner, ctrl.headerSlot)
      ) : (
        <div className="@container flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-2.5 py-1.5">
          {toolbarInner}
        </div>
      )}

      {/* Main Split Body */}
      <div
        className={`flex min-h-0 flex-1 overflow-hidden ${
          ctrl.fileTreePos === "right" ? "flex-row-reverse" : "flex-row"
        }`}
      >
        {ctrl.narrow && ctrl.treeVisible ? (
          <div className="flex min-w-0 flex-1 [&>*]:!w-full">{treeNode}</div>
        ) : (
          treeNode
        )}

        <div
          hidden={ctrl.narrow && ctrl.treeVisible}
          className={
            ctrl.narrow && ctrl.treeVisible
              ? "hidden"
              : "flex min-w-0 flex-1 flex-col overflow-hidden"
          }
        >
          {!currentRelPath ? (
            <FilesEditorEmptyState t={t} />
          ) : ctrl.previewFileLoading ? (
            <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--text-muted)]">
              {t("common.loading")}
            </div>
          ) : ctrl.hasLoadFailure ? (
            <FilesEditorLoadErrorState
              editorLoadError={ctrl.editorLoadError}
              editorLoadErrorKind={ctrl.editorLoadErrorKind}
              activeEditorAbsPath={ctrl.activeEditorAbsPath}
              onRetry={() =>
                void ctrl.openFileEditor(
                  currentRelPath,
                  ctrl.activeEditorAbsPath ? { absPath: ctrl.activeEditorAbsPath } : undefined
                )
              }
              onOneClickAuthorizeAndOpen={() => void ctrl.handleOneClickAuthorizeAndOpen()}
              onPickFolderAndOpen={() => void ctrl.handlePickFolderAndOpen()}
              t={t}
            />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <FilesEditorStatusBanners
                locale={ctrl.locale}
                currentRelPath={currentRelPath}
                currentAbsPath={ctrl.currentAbsPath}
                hasConflict={ctrl.hasConflict}
                editorSaving={ctrl.editorSaving}
                isReadOnlyExternal={ctrl.isReadOnlyExternal}
                externalIdeSupported={ctrl.externalIdeSupported}
                editorSelection={ctrl.editorSelection}
                activeEditorTargetLine={ctrl.activeEditorTargetLine}
                onReloadFromDisk={() => void ctrl.handleReloadFromDisk()}
                onForceOverwrite={() => void ctrl.handleForceOverwrite()}
                onRevealInFolder={ctrl.handleRevealInFolder}
                onOpenSystemDefault={ctrl.handleOpenSystemDefault}
                t={t}
              />

              {ctrl.hasRichMedia || (ctrl.dualModeKind && ctrl.viewMode === "preview") ? (
                <div
                  ref={ctrl.previewRef}
                  role="region"
                  aria-label={`${t("ccs.files.modePreview")} · ${currentRelPath}`}
                  className="flex min-h-0 flex-1 flex-col overflow-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-primary)]"
                  onPointerUp={(e) => ctrl.syncDomPreviewSelection(e.clientX, e.clientY)}
                  {...contextMenuTrigger(
                    ({ clientX, clientY }) => {
                      ctrl.syncDomPreviewSelection(clientX, clientY);
                      ctrl.setSelectionPopoverPos(null);
                      ctrl.setEditorCtxMenu({ left: clientX, top: clientY });
                    },
                    { focusable: true }
                  )}
                >
                  <FileRichPreview
                    previewFile={ctrl.previewFile}
                    relPath={currentRelPath}
                    draftContent={ctrl.currentDraft}
                    dualModeKind={ctrl.dualModeKind}
                    onOpenSystemDefault={ctrl.handleOpenSystemDefault}
                  />
                </div>
              ) : ctrl.isBinary ? (
                <FilesEditorBinaryState
                  onOpenSystemDefault={ctrl.handleOpenSystemDefault}
                  t={t}
                />
              ) : (
                <>
                  {ctrl.isTruncated && (
                    <div className="flex items-center gap-2 border-b border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] px-3 py-1.5 text-[11px] text-[var(--status-warn)]">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        {t("fileTruncated")} — {t("ccs.files.truncatedReadOnly")}
                      </span>
                    </div>
                  )}

                  <div className="flex min-h-0 flex-1 overflow-hidden bg-[var(--bg-input)]">
                    <EquaxisCodeEditor
                      ref={ctrl.cmEditorRef}
                      docKey={ctrl.editorDocKey}
                      filePath={currentRelPath}
                      workspaceCwd={ctrl.cwd}
                      displayPath={ctrl.mentionTarget || currentRelPath}
                      lang={ctrl.currentLang}
                      value={ctrl.currentDraft}
                      syncEpoch={ctrl.reloadEpoch}
                      brandTheme={ctrl.brandTheme}
                      wordWrap={ctrl.wordWrap}
                      tabSize={ctrl.tabSize}
                      readOnly={ctrl.isTruncated || ctrl.isReadOnlyExternal}
                      targetLine={ctrl.activeEditorTargetLine}
                      jumpEpoch={ctrl.activeEditorJumpEpoch}
                      onDraftChange={(boundPath, nextValue, boundCwd) => {
                        // 只读校验已由 EquaxisCodeEditor 按文档世代锁定在 activeReadOnlyRef；
                        // 同时拦截切换工作区后的跨项目串写与 discardGitFile 后的脏稿复活
                        if (
                          !shouldAcceptEditorDraftFlush({
                            boundPath,
                            boundCwd,
                            liveState: useDesktopStore.getState()
                          })
                        ) {
                          return;
                        }
                        ctrl.setEditorDraft(boundPath, nextValue);
                      }}
                      onDirtyTransition={() => {
                        if (currentRelPath && !ctrl.isTruncated && !ctrl.isReadOnlyExternal) {
                          ctrl.setLocalDirtyPath(currentRelPath);
                        }
                      }}
                      onDocMetricsChange={ctrl.setLiveDocMetrics}
                      onSaveRequest={() => void ctrl.handleSave()}
                      onSelectionChange={(quote, coords) => {
                        ctrl.setEditorSelection(quote);
                        ctrl.setSelectionPopoverPos(quote && coords ? coords : null);
                      }}
                      onQuoteSelection={ctrl.quoteSelectionToChat}
                      onSideAskSelection={ctrl.sideAskSelection}
                      onContextMenuOpen={(pos, quote) => {
                        ctrl.setEditorSelection(quote);
                        ctrl.setSelectionPopoverPos(null);
                        ctrl.setEditorCtxMenu(pos);
                      }}
                    />
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {ctrl.editorSelection && ctrl.selectionPopoverPos && !ctrl.editorCtxMenu && (
        <EditorSelectionPopover
          selection={ctrl.editorSelection}
          left={ctrl.selectionPopoverPos.left}
          top={ctrl.selectionPopoverPos.top}
          locale={ctrl.locale}
          onQuote={() => ctrl.quoteSelectionToChat(ctrl.editorSelection!)}
          onSideAsk={() => ctrl.sideAskSelection(ctrl.editorSelection!)}
          onCopy={() => {
            ctrl.copyToClipboard(ctrl.editorSelection!.text);
            ctrl.setSelectionPopoverPos(null);
          }}
        />
      )}

      {ctrl.editorCtxMenu && currentRelPath && (
        <EditorContextMenu
          left={ctrl.editorCtxMenu.left}
          top={ctrl.editorCtxMenu.top}
          locale={ctrl.locale}
          relPath={currentRelPath}
          absPath={ctrl.currentAbsPath}
          selection={ctrl.editorSelection}
          isElectron={Boolean(getDesktopClient().isElectron)}
          onClose={() => ctrl.setEditorCtxMenu(null)}
          onQuoteSelection={
            ctrl.editorSelection ? () => ctrl.quoteSelectionToChat(ctrl.editorSelection!) : undefined
          }
          onSideAskSelection={
            ctrl.editorSelection ? () => ctrl.sideAskSelection(ctrl.editorSelection!) : undefined
          }
          onCopySelection={
            ctrl.editorSelection ? () => ctrl.copyToClipboard(ctrl.editorSelection!.text) : undefined
          }
          onCopyLocation={
            ctrl.editorSelection
              ? () => ctrl.copyToClipboard(ctrl.editorSelection!.locationLabel)
              : undefined
          }
          onInsertFileMention={() => {
            if (ctrl.mentionTarget) {
              ctrl.mentionFileInChatAndFocusComposer(ctrl.mentionTarget);
            }
          }}
          onCopyFilePath={() => ctrl.copyToClipboard(ctrl.currentAbsPath || currentRelPath)}
          onRevealInFolder={ctrl.currentAbsPath ? ctrl.handleRevealInFolder : undefined}
          onOpenInExternalIde={
            ctrl.externalIdeSupported && (ctrl.currentAbsPath || currentRelPath)
              ? () => ctrl.handleOpenInExternalIde()
              : undefined
          }
          externalIdeLabel={ctrl.activeIde?.label ?? null}
          onOpenSystemDefault={ctrl.currentAbsPath ? ctrl.handleOpenSystemDefault : undefined}
        />
      )}
    </div>
  );
};
