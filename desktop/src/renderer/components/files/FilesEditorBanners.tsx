import React from "react";
import { AlertTriangle, Save } from "lucide-react";
import type { Locale, TranslatorFn } from "../../lib/i18n";
import { EqIcon } from "../EquaxisIcons";
import { NerdFolderIcon } from "../NerdIcons";
import { ExternalIdeOpenButton } from "../ui/ExternalIdeOpenButton";
import type { EditorSelectionQuote } from "./EditorSelectionActions";

export const FilesEditorEmptyState: React.FC<{ t: TranslatorFn }> = ({ t }) => (
  <div className="flex h-full flex-col items-center justify-center p-6 text-center">
    <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--bg-surface)] text-[var(--text-muted)]">
      <NerdFolderIcon open className="h-5 w-5" />
    </div>
    <div className="text-[13px] font-medium text-[var(--text-primary)]">
      {t("ccs.files.emptyTitle")}
    </div>
    <p className="mt-1 max-w-xs text-[12px] leading-relaxed text-[var(--text-muted)]">
      {t("ccs.files.emptyDesc")}
    </p>
  </div>
);

export interface FilesEditorLoadErrorStateProps {
  editorLoadError: string | null;
  editorLoadErrorKind: string | null;
  activeEditorAbsPath: string | null;
  onRetry: () => void;
  onOneClickAuthorizeAndOpen: () => void;
  onPickFolderAndOpen: () => void;
  t: TranslatorFn;
}

export const FilesEditorLoadErrorState: React.FC<FilesEditorLoadErrorStateProps> = ({
  editorLoadError,
  editorLoadErrorKind,
  activeEditorAbsPath,
  onRetry,
  onOneClickAuthorizeAndOpen,
  onPickFolderAndOpen,
  t
}) => (
  <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
    <div className="max-w-md rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-4 py-3 text-[12px] text-[var(--status-danger)]">
      <div className="font-medium">{t("ccs.files.loadFailed")}</div>
      {editorLoadError && <div className="mt-1 font-mono text-[11px]">{editorLoadError}</div>}
      {editorLoadErrorKind === "unauthorized" ? (
        <div className="mt-1.5 text-[11px] text-[var(--text-secondary)]">
          {t("ccs.files.errorUnauthorizedHint")}
        </div>
      ) : editorLoadErrorKind === "not_found" ? (
        <div className="mt-1.5 text-[11px] text-[var(--text-secondary)]">
          {t("ccs.files.errorNotFoundHint")}
        </div>
      ) : null}
    </div>
    <div className="flex flex-wrap items-center justify-center gap-2">
      <button
        type="button"
        onClick={onRetry}
        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
      >
        <EqIcon name="refresh-cw" size={14} className="h-3.5 w-3.5" />
        <span>{t("ccs.files.retry")}</span>
      </button>
      {editorLoadErrorKind === "unauthorized" && (
        <>
          {activeEditorAbsPath && (
            <button
              type="button"
              data-testid="files-authorize-folder-btn"
              onClick={onOneClickAuthorizeAndOpen}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/20"
            >
              <EqIcon name="folder-open" size={14} className="h-3.5 w-3.5" />
              <span>{t("ccs.files.authorizeFolderBtn")}</span>
            </button>
          )}
          <button
            type="button"
            data-testid="files-pick-folder-btn"
            onClick={onPickFolderAndOpen}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <EqIcon name="folder-open" size={14} className="h-3.5 w-3.5" />
            <span>{t("ccs.files.pickFolderBtn")}</span>
          </button>
        </>
      )}
    </div>
  </div>
);

export interface FilesEditorStatusBannersProps {
  locale: Locale;
  currentRelPath: string | null;
  currentAbsPath: string | null;
  hasConflict: boolean;
  editorSaving: boolean;
  isReadOnlyExternal: boolean;
  externalIdeSupported: boolean;
  editorSelection: EditorSelectionQuote | null;
  activeEditorTargetLine: number | null;
  onReloadFromDisk: () => void;
  onForceOverwrite: () => void;
  onRevealInFolder: () => void;
  onOpenSystemDefault: () => void;
  t: TranslatorFn;
}

export const FilesEditorStatusBanners: React.FC<FilesEditorStatusBannersProps> = ({
  locale,
  currentRelPath,
  currentAbsPath,
  hasConflict,
  editorSaving,
  isReadOnlyExternal,
  externalIdeSupported,
  editorSelection,
  activeEditorTargetLine,
  onReloadFromDisk,
  onForceOverwrite,
  onRevealInFolder,
  onOpenSystemDefault,
  t
}) => (
  <>
    {hasConflict && currentRelPath && (
      <div
        role="alert"
        data-testid="files-save-conflict-banner"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--status-warn)]/40 bg-[var(--status-warn)]/12 px-3 py-1.5 text-[11px]"
      >
        <div className="flex min-w-0 items-center gap-1.5 text-[var(--text-primary)]">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--status-warn)]" />
          <span>{t("ccs.files.conflictBanner")}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            data-testid="files-conflict-reload-btn"
            onClick={onReloadFromDisk}
            className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <EqIcon name="refresh-cw" size={12} className="h-3 w-3" />
            <span>{t("ccs.files.conflictReload")}</span>
          </button>
          <button
            type="button"
            data-testid="files-conflict-overwrite-btn"
            disabled={editorSaving}
            onClick={onForceOverwrite}
            className="inline-flex h-6 items-center gap-1 rounded border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2 text-[10.5px] font-medium text-[var(--status-danger)] hover:bg-[var(--status-danger)]/20 disabled:opacity-40"
          >
            <Save className="h-3 w-3" />
            <span>{t("ccs.files.conflictOverwrite")}</span>
          </button>
        </div>
      </div>
    )}

    {isReadOnlyExternal && (
      <div
        data-testid="files-external-readonly-banner"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-muted)] px-3 py-1.5 text-[11px]"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 rounded border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
            {t("ccs.files.externalReadOnlyBanner")}
          </span>
          {currentAbsPath && (
            <span
              className="truncate font-mono text-[10.5px] text-[var(--text-muted)]"
              title={currentAbsPath}
            >
              {currentAbsPath}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onRevealInFolder}
            className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <EqIcon name="folder-open" size={12} className="h-3 w-3" />
            <span>{t("ccs.files.revealInFolder")}</span>
          </button>
          {externalIdeSupported && (currentAbsPath || currentRelPath) && (
            <ExternalIdeOpenButton
              locale={locale}
              targetPath={currentAbsPath || currentRelPath || ""}
              getLine={() => editorSelection?.startLine ?? activeEditorTargetLine ?? undefined}
              className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            />
          )}
          <button
            type="button"
            onClick={onOpenSystemDefault}
            className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <EqIcon name="external-link" size={12} className="h-3 w-3" />
            <span>{t("ccs.files.openSystemDefault")}</span>
          </button>
        </div>
      </div>
    )}
  </>
);

export const FilesEditorBinaryState: React.FC<{
  onOpenSystemDefault: () => void;
  t: TranslatorFn;
}> = ({ onOpenSystemDefault, t }) => (
  <div className="flex flex-col items-start gap-3 p-4">
    <div className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-[12px] text-[var(--text-muted)]">
      {t("fileBinary")}
    </div>
    <button
      type="button"
      onClick={onOpenSystemDefault}
      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
    >
      <EqIcon name="external-link" size={14} className="h-3.5 w-3.5" />
      <span>{t("ccs.files.openSystemDefault")}</span>
    </button>
  </div>
);
