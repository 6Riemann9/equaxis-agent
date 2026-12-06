import React from "react";
import { FileText, Folder, Paperclip, X } from "lucide-react";
import type { ChatMessageAttachment, InlineReviewComment } from "@shared/protocol";
import { type ComposerAttachment, formatByteSize } from "../../lib/composer-attachments";
import { type Locale, translate } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";

/** 从文件夹路径提取末端展示名称 */
export function extractFolderDisplayName(folderPath: string): string {
  const parts = folderPath.trim().split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? (folderPath.trim() || "folder");
}

export interface ComposerAttachmentStripProps {
  attachments: ComposerAttachment[];
  activeComments: InlineReviewComment[];
  locale: Locale;
  onRemoveAttachment: (id: string) => void;
  onRemoveReviewComment: (id: string) => void;
  onClearReviewComments: () => void;
}

/** 输入框顶部待发送附件与代码评审批注条 */
export const ComposerAttachmentStrip: React.FC<ComposerAttachmentStripProps> = ({
  attachments,
  activeComments,
  locale,
  onRemoveAttachment,
  onRemoveReviewComment,
  onClearReviewComments
}) => {
  const isZh = locale === "zh";
  if (attachments.length === 0 && activeComments.length === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] px-3 py-2">
      {attachments.map((att) =>
        att.kind === "image" ? (
          <div
            key={att.id}
            data-testid="composer-attachment-chip"
            className="inline-flex max-w-[200px] items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 pl-1 pr-1.5 text-[11px] text-[var(--text-primary)]"
          >
            <img
              src={att.previewUrl}
              alt={att.name}
              className="h-7 w-7 shrink-0 rounded-md object-cover"
            />
            <span className="truncate font-medium">{att.name}</span>
            <button
              type="button"
              aria-label={isZh ? `移除图片 ${att.name}` : `Remove image ${att.name}`}
              onClick={() => onRemoveAttachment(att.id)}
              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : att.kind === "folder" ? (
          <div
            key={att.id}
            data-testid="composer-attachment-chip"
            title={att.path}
            className="inline-flex max-w-[220px] items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
          >
            <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
            <span className="truncate font-medium">{att.name}</span>
            <button
              type="button"
              aria-label={isZh ? `移除文件夹 ${att.name}` : `Remove folder ${att.name}`}
              onClick={() => onRemoveAttachment(att.id)}
              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : att.kind === "file-ref" ? (
          <div
            key={att.id}
            data-testid="composer-attachment-chip"
            title={att.path}
            className="inline-flex max-w-[280px] items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
          >
            <Paperclip className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
            <span className="truncate font-medium">{att.name}</span>
            <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
              {formatByteSize(att.size)}
            </span>
            <span className="shrink-0 rounded bg-[var(--bg-chrome)] px-1 py-0.5 text-[9.5px] text-[var(--text-muted)]">
              {isZh ? "本地路径" : "Local path"}
            </span>
            <button
              type="button"
              aria-label={isZh ? `移除文件引用 ${att.name}` : `Remove file reference ${att.name}`}
              onClick={() => onRemoveAttachment(att.id)}
              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : (
          <div
            key={att.id}
            data-testid="composer-attachment-chip"
            title={att.path ?? att.name}
            className="inline-flex max-w-[240px] items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
          >
            <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
            <span className="truncate font-medium">{att.name}</span>
            <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
              {formatByteSize(att.size)}
            </span>
            <button
              type="button"
              aria-label={isZh ? `移除附件 ${att.name}` : `Remove attachment ${att.name}`}
              onClick={() => onRemoveAttachment(att.id)}
              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )
      )}

      {activeComments.map((rc) => (
        <span
          key={rc.id}
          title={rc.body}
          className="inline-flex max-w-[240px] items-center gap-1 rounded-lg border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
        >
          <span className="truncate font-mono text-[10.5px] text-[var(--accent-primary)]">
            {rc.filePath}:{rc.line}
          </span>
          <span className="truncate text-[var(--text-secondary)]">{rc.body}</span>
          <button
            type="button"
            aria-label={isZh ? `移除批注 ${rc.filePath}:${rc.line}` : `Remove review comment ${rc.filePath}:${rc.line}`}
            onClick={() => onRemoveReviewComment(rc.id)}
            className="ml-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}

      {activeComments.length > 0 && (
        <button
          type="button"
          onClick={onClearReviewComments}
          className="ml-auto text-[10.5px] text-[var(--text-muted)] hover:text-[var(--status-danger)]"
        >
          {translate(locale, "clearAll")}
        </button>
      )}
    </div>
  );
};

/** 历史消息气泡内展示已发送附件列表 */
export const MessageAttachmentsList: React.FC<{
  attachments?: ChatMessageAttachment[];
}> = ({ attachments }) => {
  const locale = useDesktopStore((s) => s.locale);
  const isZh = locale === "zh";
  if (!attachments || attachments.length === 0) return null;

  return (
    <div className="mt-2 flex flex-wrap gap-1.5 border-t border-[var(--border-subtle)] pt-2">
      {attachments.map((att, idx) =>
        att.kind === "image" && att.previewUrl ? (
          <div
            key={`${att.name}-${idx}`}
            className="inline-flex max-w-[180px] items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 pl-1 pr-2 text-[11px] text-[var(--text-secondary)]"
          >
            <img
              src={att.previewUrl}
              alt={att.name}
              className="h-7 w-7 shrink-0 rounded-md object-cover"
            />
            <span className="truncate font-medium text-[var(--text-primary)]">{att.name}</span>
          </div>
        ) : att.kind === "folder" ? (
          <span
            key={`${att.name}-${idx}`}
            title={att.path}
            className="inline-flex max-w-[220px] items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]"
          >
            <Folder className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
            <span className="truncate font-mono">{att.name}</span>
          </span>
        ) : (
          <span
            key={`${att.name}-${idx}`}
            title={att.path ?? att.name}
            className="inline-flex max-w-[280px] items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]"
          >
            {att.referenceOnly ? (
              <Paperclip className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
            ) : (
              <FileText className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
            )}
            <span className="truncate font-mono">{att.name}</span>
            {att.size !== undefined && (
              <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                {formatByteSize(att.size)}
              </span>
            )}
            {att.referenceOnly && (
              <span className="shrink-0 rounded bg-[var(--bg-chrome)] px-1 py-0.5 text-[9.5px] text-[var(--text-muted)]">
                {isZh ? "本地路径" : "Local path"}
              </span>
            )}
          </span>
        )
      )}
    </div>
  );
};
