import React, { useEffect, useState } from "react";
import { AlertTriangle, FileCode2, History, MessageSquareWarning, RotateCcw, Trash2, Undo2, X } from "lucide-react";
import { formatCheckpointTime, type CheckpointRestorePreview } from "./ChangesDiffHelpers";

const DEFAULT_VISIBLE_FILE_LIMIT = 12;

export interface CheckpointRestoreDialogProps {
  preview: CheckpointRestorePreview | null;
  isZh: boolean;
  restoring: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

interface PreviewFileListProps {
  files: readonly string[];
  emptyText: string;
  expanded: boolean;
  onToggleExpand: () => void;
  isZh: boolean;
  dangerTone?: boolean;
}

/** 渲染待恢复或待删除文件列表（超出 12 条时默认折叠显示 +N 提示） */
const PreviewFileList: React.FC<PreviewFileListProps> = ({
  files,
  emptyText,
  expanded,
  onToggleExpand,
  isZh,
  dangerTone = false
}) => {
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
          {isZh ? `+${hiddenCount} 项（展开全部）` : `+${hiddenCount} more (show all)`}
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
  restoring,
  onCancel,
  onConfirm
}) => {
  const [showAllRestored, setShowAllRestored] = useState(false);
  const [showAllDeleted, setShowAllDeleted] = useState(false);

  useEffect(() => {
    setShowAllRestored(false);
    setShowAllDeleted(false);
  }, [preview?.checkpoint.id, preview?.mode]);

  useEffect(() => {
    if (!preview) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !restoring) {
        e.preventDefault();
        onCancel();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [preview, restoring, onCancel]);

  if (!preview) return null;

  const { mode, checkpoint, dryRunResult, removedMessagesCount, removedTurnsCount } = preview;
  const isSyncMode = mode === "code_and_chat";
  const restoredFiles = dryRunResult.restoredFiles ?? [];
  const deletedFiles = dryRunResult.deletedFiles ?? [];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !restoring) onCancel();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        data-testid="checkpoint-restore-confirm-dialog"
        className="w-full max-w-lg rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 font-sans text-[var(--text-primary)] shadow-2xl"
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
                  {isSyncMode
                    ? isZh
                      ? "代码+对话同步回滚"
                      : "Restore Code + Chat"
                    : isZh
                      ? "仅回滚代码"
                      : "Restore Code Only"}
                </span>
              </span>
            </div>
            <p className="font-mono text-[10.5px] text-[var(--text-muted)]">
              {isZh ? "快照时间" : "Snapshot"}: {formatCheckpointTime(checkpoint.createdAt)} · {checkpoint.id}
            </p>
          </div>
          <button
            type="button"
            disabled={restoring}
            onClick={onCancel}
            aria-label={isZh ? "关闭" : "Close"}
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-3 space-y-2.5">
          {/* 区块 1：将被恢复的文件 */}
          <div
            data-testid="checkpoint-preview-restored-files"
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)]/50 p-2.5"
          >
            <div className="flex items-center justify-between text-[11.5px] font-medium text-[var(--text-secondary)]">
              <span className="inline-flex items-center gap-1.5">
                <FileCode2 className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>{isZh ? "将被恢复的文件" : "Files to Restore"}</span>
              </span>
              <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10.5px] text-[var(--text-primary)]">
                {restoredFiles.length}
              </span>
            </div>
            <PreviewFileList
              files={restoredFiles}
              emptyText={isZh ? "无变更文件需恢复" : "No modified files to restore"}
              expanded={showAllRestored}
              onToggleExpand={() => setShowAllRestored(true)}
              isZh={isZh}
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
                <span>{isZh ? "将被删除的新增文件" : "Added Files to Delete"}</span>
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
              emptyText={isZh ? "无新增文件将被删除" : "No added files will be deleted"}
              expanded={showAllDeleted}
              onToggleExpand={() => setShowAllDeleted(true)}
              isZh={isZh}
              dangerTone={deletedFiles.length > 0}
            />
          </div>

          {/* 区块 3：将被回退的对话轮数 */}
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
                <span>{isZh ? "对话历史影响" : "Conversation Impact"}</span>
              </span>
              {isSyncMode && (
                <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10.5px] text-[var(--text-primary)]">
                  {isZh
                    ? `${removedTurnsCount} 轮 / ${removedMessagesCount} 条`
                    : `${removedTurnsCount} turn(s) / ${removedMessagesCount} msg(s)`}
                </span>
              )}
            </div>
            {isSyncMode ? (
              <div className="mt-1 space-y-1 text-[11px] text-[var(--text-secondary)]">
                <p>
                  {isZh
                    ? `将回退 ${removedTurnsCount} 轮对话（移除 ${removedMessagesCount} 条后续消息）。`
                    : `Will rewind ${removedTurnsCount} conversation turn(s) (${removedMessagesCount} message(s)).`}
                </p>
                <p className="text-[var(--text-primary)]">
                  {isZh
                    ? "将自动创建 .bak 备份文件，刷新或重启后仍生效。"
                    : "Automatically creates a .bak backup file; changes persist across refresh or restart."}
                </p>
              </div>
            ) : (
              <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                {isZh
                  ? "仅回滚工作区代码，保留全部对话记录。"
                  : "Restores workspace code only; all conversation messages will be preserved."}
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
            {isZh ? "取消" : "Cancel"}
          </button>
          <button
            type="button"
            data-testid="checkpoint-confirm-execute-btn"
            disabled={restoring}
            onClick={onConfirm}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
          >
            {isSyncMode ? <Undo2 className="h-3.5 w-3.5" /> : <RotateCcw className="h-3.5 w-3.5" />}
            <span>
              {restoring
                ? isZh
                  ? "正在回滚..."
                  : "Restoring..."
                : isZh
                  ? "确认回滚"
                  : "Confirm Restore"}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
