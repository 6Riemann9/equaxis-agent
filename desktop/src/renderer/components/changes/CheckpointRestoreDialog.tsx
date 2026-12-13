import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, FileCode2, History, MessageSquareWarning, RotateCcw, Trash2, Undo2, X } from "lucide-react";
import { createTranslator, useT, type Locale } from "../../lib/i18n";
import { useFocusTrap } from "../../lib/useFocusTrap";
import { formatCheckpointTime, type CheckpointRestorePreview } from "./ChangesDiffHelpers";

const DEFAULT_VISIBLE_FILE_LIMIT = 12;

export interface CheckpointRestoreDialogProps extends Partial<{ isZh: boolean }> {
  preview: CheckpointRestorePreview | null;
  locale?: Locale;
  restoring: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

interface PreviewFileListProps {
  files: readonly string[];
  emptyText: string;
  expanded: boolean;
  onToggleExpand: () => void;
  locale: Locale;
  dangerTone?: boolean;
}

/** 渲染待恢复或待删除文件列表（超出 12 条时默认折叠显示 +N 提示） */
const PreviewFileList: React.FC<PreviewFileListProps> = ({
  files,
  emptyText,
  expanded,
  onToggleExpand,
  locale,
  dangerTone = false
}) => {
  const t = createTranslator(locale);
  if (files.length === 0) {
    return <p className="mt-1 text-[11px] text-[var(--text-muted)]">{emptyText}</p>;
  }

  const visibleFiles = expanded ? files : files.slice(0, DEFAULT_VISIBLE_FILE_LIMIT);
  const hiddenCount = Math.max(0, files.length - visibleFiles.length);

  return (
    <div className="mt-1.5 space-y-1">
      <ul className="max-h-36 space-y-1 overflow-y-auto pr-1">
        {visibleFiles.map((filePath) => (
          <li
            key={filePath}
            className={`truncate rounded border px-2 py-0.5 font-mono text-[11px] ${
              dangerTone
                ? "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)]/70 text-[var(--status-danger)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-input)] text-[var(--text-primary)]"
            }`}
            title={filePath}
          >
            {filePath}
          </li>
        ))}
      </ul>
      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={onToggleExpand}
          className="text-[10.5px] font-medium text-[var(--accent-primary)] hover:underline"
        >
          {t("checkpoint.expandMore", { count: hiddenCount })}
        </button>
      )}
    </div>
  );
};

/**
 * Shadow Checkpoint 回滚二次确认模态框：
 * 基于 dryRun 预演结果清晰展示即将恢复的文件、即将删除的新增文件与回退对话轮次。
 */
export const CheckpointRestoreDialog: React.FC<CheckpointRestoreDialogProps> = ({
  preview,
  isZh,
  locale,
  restoring,
  onCancel,
  onConfirm
}) => {
  const storeT = useT();
  let resolvedLocale: Locale = storeT.locale;
  if (locale) resolvedLocale = locale;
  else if (isZh === true) resolvedLocale = "zh";
  else if (isZh === false) resolvedLocale = "en";
  const t = createTranslator(resolvedLocale);
  const [showAllRestored, setShowAllRestored] = useState(false);
  const [showAllDeleted, setShowAllDeleted] = useState(false);
  const [showAllRetained, setShowAllRetained] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setShowAllRestored(false);
    setShowAllDeleted(false);
    setShowAllRetained(false);
  }, [preview?.checkpoint.id, preview?.mode]);

  useFocusTrap(dialogRef, {
    active: Boolean(preview),
    onEscape: () => {
      if (!restoring) onCancel();
    }
  });

  if (!preview) return null;

  const { mode, checkpoint, dryRunResult, removedMessagesCount, removedTurnsCount } = preview;
  const isSyncMode = mode === "code_and_chat";
  const restoredFiles = dryRunResult.restoredFiles ?? [];
  const deletedFiles = dryRunResult.deletedFiles ?? [];
  const retainedFiles = dryRunResult.retainedFiles ?? [];
  const nothingToRestore = !isSyncMode && !restoredFiles.length && !deletedFiles.length && retainedFiles.length > 0;

  const modalNode = (
    <div
      role="presentation"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !restoring) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={checkpoint.label || checkpoint.id}
        data-testid="checkpoint-restore-confirm-dialog"
        className="max-h-full w-full max-w-lg overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 font-sans text-[var(--text-primary)] shadow-2xl"
      >
        {/* 标题、快照时间与回滚模式徽章 */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <History className="h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
              <h3 className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">
                {checkpoint.label || checkpoint.id}
              </h3>
              <span
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] font-medium ${
                  isSyncMode
                    ? "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                    : "border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] text-[var(--text-primary)]"
                }`}
              >
                {isSyncMode ? <Undo2 className="h-3 w-3" /> : <RotateCcw className="h-3 w-3 text-[var(--status-warn)]" />}
                <span>
                  {isSyncMode ? t("checkpoint.syncTitle") : t("checkpoint.codeOnlyTitle")}
                </span>
              </span>
            </div>
            <p className="font-mono text-[10.5px] text-[var(--text-muted)]">
              {t("checkpoint.snapshotLabel")}: {formatCheckpointTime(checkpoint.createdAt)} · {checkpoint.id}
            </p>
          </div>
          <button
            type="button"
            disabled={restoring}
            onClick={onCancel}
            aria-label={t("checkpoint.closeAria")}
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-3 space-y-2.5">
          {dryRunResult.backend === "workspace-guard" && (
            <div role="note" className="rounded-lg bg-[var(--status-warn-soft)] p-3 text-xs text-[var(--status-warn)]">
              {t("sx.live.limitedRestore")}
            </div>
          )}
          {/* 区块 1：将被恢复的文件 */}
          <div
            data-testid="checkpoint-preview-restored-files"
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)]/50 p-2.5"
          >
            <div className="flex items-center justify-between text-[11.5px] font-medium text-[var(--text-secondary)]">
              <span className="inline-flex items-center gap-1.5">
                <FileCode2 className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>{t("checkpoint.filesToRestore")}</span>
              </span>
              <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10.5px] text-[var(--text-primary)]">
                {restoredFiles.length}
              </span>
            </div>
            <PreviewFileList
              files={restoredFiles}
              emptyText={t("checkpoint.noFilesToRestore")}
              expanded={showAllRestored}
              onToggleExpand={() => setShowAllRestored(true)}
              locale={t.locale}
            />
          </div>

          {/* 区块 2：将被删除的新增文件 */}
          <div
            data-testid="checkpoint-preview-deleted-files"
            className={`rounded-lg border p-2.5 ${
              deletedFiles.length > 0
                ? "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)]/45"
                : "border-[var(--border-subtle)] bg-[var(--bg-chrome)]/50"
            }`}
          >
            <div className="flex items-center justify-between text-[11.5px] font-medium">
              <span
                className={`inline-flex items-center gap-1.5 ${
                  deletedFiles.length > 0 ? "text-[var(--status-danger)]" : "text-[var(--text-secondary)]"
                }`}
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t("checkpoint.filesToDelete")}</span>
              </span>
              <span
                className={`rounded px-1.5 py-0.2 font-mono text-[10.5px] ${
                  deletedFiles.length > 0
                    ? "bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                    : "bg-[var(--bg-surface)] text-[var(--text-primary)]"
                }`}
              >
                {deletedFiles.length}
              </span>
            </div>
            <PreviewFileList
              files={deletedFiles}
              emptyText={t("checkpoint.noFilesToDelete")}
              expanded={showAllDeleted}
              onToggleExpand={() => setShowAllDeleted(true)}
              locale={t.locale}
              dangerTone={deletedFiles.length > 0}
            />
          </div>

          {retainedFiles.length > 0 && (
            <div
              data-testid="checkpoint-preview-retained-files"
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)]/50 p-2.5"
            >
              <div className="flex items-center justify-between gap-2 text-[11.5px] font-medium text-[var(--text-secondary)]">
                <span>{t("checkpoint.filesToKeep")}</span>
                <span className="font-mono text-[10.5px]">{retainedFiles.length}</span>
              </div>
              <PreviewFileList
                files={retainedFiles}
                emptyText=""
                expanded={showAllRetained}
                onToggleExpand={() => setShowAllRetained(true)}
                locale={t.locale}
              />
            </div>
          )}

          {/* 对话影响 */}
          <div
            data-testid="checkpoint-preview-chat-turns"
            className={`rounded-lg border p-2.5 ${
              isSyncMode
                ? "border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)]/55"
                : "border-[var(--border-subtle)] bg-[var(--bg-chrome)]/50"
            }`}
          >
            <div className="flex items-center justify-between text-[11.5px] font-medium text-[var(--text-primary)]">
              <span className="inline-flex items-center gap-1.5">
                {isSyncMode ? (
                  <AlertTriangle className="h-3.5 w-3.5 text-[var(--status-warn)]" />
                ) : (
                  <MessageSquareWarning className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                )}
                <span>{t("checkpoint.conversationImpact")}</span>
              </span>
              {isSyncMode && (
                <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10.5px] text-[var(--text-primary)]">
                  {t("checkpoint.turnsMsgsBadge", { turns: removedTurnsCount, msgs: removedMessagesCount })}
                </span>
              )}
            </div>
            {isSyncMode ? (
              <div className="mt-1 space-y-1 text-[11px] text-[var(--text-secondary)]">
                <p>
                  {t("checkpoint.rewindSummary", { turns: removedTurnsCount, msgs: removedMessagesCount })}
                </p>
                <p className="text-[var(--text-primary)]">
                  {t("checkpoint.backupNote")}
                </p>
              </div>
            ) : (
              <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                {t("checkpoint.codeOnlyNote")}
              </p>
            )}
          </div>
        </div>

        {/* 底部操作区 */}
        <div className="mt-4 flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-3">
          <button
            type="button"
            data-testid="checkpoint-confirm-cancel-btn"
            disabled={restoring}
            onClick={onCancel}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            {t("checkpoint.cancel")}
          </button>
          <button
            type="button"
            data-testid="checkpoint-confirm-execute-btn"
            disabled={restoring || nothingToRestore}
            onClick={onConfirm}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
          >
            {isSyncMode ? <Undo2 className="h-3.5 w-3.5" /> : <RotateCcw className="h-3.5 w-3.5" />}
            <span>
              {restoring ? t("checkpoint.restoring") : nothingToRestore ? t("checkpoint.noFilesToRestore") : t("checkpoint.confirmRestore")}
            </span>
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body && typeof document.createElement === "function") {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
};
