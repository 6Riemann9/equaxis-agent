import React from "react";
import { Folder, Paperclip, Quote, X } from "lucide-react";
import { EqIcon } from "../EquaxisIcons";
import type { ChatMessageAttachment, InlineReviewComment } from "@shared/protocol";
import { type ComposerAttachment, formatByteSize } from "../../lib/composer-attachments";
import { type Locale, useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import { SharedAttachmentImageButton } from "../chat/ChatMessageShared";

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

/** 输入框顶部待发送附件、结构化引用与代码评审批注条 */
export const ComposerAttachmentStrip: React.FC<ComposerAttachmentStripProps> = ({
  attachments,
  activeComments,
  locale,
  onRemoveAttachment,
  onRemoveReviewComment,
  onClearReviewComments
}) => {
  const t = useT(locale);
  const stripAttachments = attachments.filter(
    (att) => att.kind !== "command" && att.kind !== "mention"
  );
  if (stripAttachments.length === 0 && activeComments.length === 0) return null;

  const quoteAttachments = stripAttachments.filter(
    (att): att is Extract<ComposerAttachment, { kind: "quote" }> => att.kind === "quote"
  );
  const mediaAndFileAttachments = stripAttachments.filter((att) => att.kind !== "quote");

  return (
    <div
      data-testid="composer-attachment-strip"
      className="flex min-w-0 flex-wrap max-h-[min(11vh,104px)] items-center gap-1.5 overflow-y-auto overscroll-contain border-b border-[var(--border-subtle)] px-3 py-2"
    >
      {quoteAttachments.map((att) => {
        const lineCount = att.content.split("\n").length;
        return (
          <div
            key={att.id}
            data-testid="composer-quote-card"
            title={att.content}
            className="flex w-full min-w-0 max-w-full items-start justify-between gap-2 rounded-lg border-l-2 border-[var(--accent-primary)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
          >
            <div className="min-w-0 flex-1">
              <div className="mb-0.5 flex items-center gap-1.5 text-[10px] font-medium text-[var(--accent-primary)]">
                <Quote className="h-3 w-3 shrink-0" />
                <span>{t("ccs.chat.quoteLabel")}</span>
                {lineCount > 1 && (
                  <span className="font-normal text-[var(--text-muted)]">
                    · {t("ccs.chat.quoteLines", { count: lineCount })}
                  </span>
                )}
              </div>
              <div className="line-clamp-2 whitespace-pre-wrap break-words text-[var(--text-secondary)]">
                {att.content}
              </div>
            </div>
            <button
              type="button"
              data-testid="composer-quote-remove-btn"
              aria-label={t("a11y.removeQuote")}
              title={t("a11y.removeQuote")}
              onClick={() => onRemoveAttachment(att.id)}
              className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        );
      })}

      {mediaAndFileAttachments.map((att) =>
        att.kind === "image" ? (
          <div
            key={att.id}
            data-testid="composer-attachment-chip"
            className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 pl-1 pr-1.5 text-[11px] text-[var(--text-primary)]"
            style={{ maxWidth: "min(100%, 200px)" }}
          >
            <img
              src={att.previewUrl}
              alt={att.name}
              className="h-7 w-7 shrink-0 rounded-md object-cover"
            />
            <span className="truncate font-medium">{att.name}</span>
            <button
              type="button"
              aria-label={t("a11y.removeImage", { name: att.name })}
              onClick={() => onRemoveAttachment(att.id)}
              className="shrink-0 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : att.kind === "folder" ? (
          <div
            key={att.id}
            data-testid="composer-attachment-chip"
            title={att.path}
            className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
            style={{ maxWidth: "min(100%, 220px)" }}
          >
            <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
            <span className="truncate font-medium">{att.name}</span>
            <button
              type="button"
              aria-label={t("a11y.removeFolder", { name: att.name })}
              onClick={() => onRemoveAttachment(att.id)}
              className="shrink-0 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : att.kind === "file-ref" ? (
          <div
            key={att.id}
            data-testid="composer-attachment-chip"
            title={att.path}
            className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
            style={{ maxWidth: "min(100%, 280px)" }}
          >
            <Paperclip className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
            <span className="truncate font-medium">{att.name}</span>
            <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
              {formatByteSize(att.size)}
            </span>
            <span className="shrink-0 rounded bg-[var(--bg-chrome)] px-1 py-0.5 text-[9.5px] text-[var(--text-muted)]">
              {t("ccs.composer.localPathTag")}
            </span>
            <button
              type="button"
              aria-label={t("a11y.removeFileRef", { name: att.name })}
              onClick={() => onRemoveAttachment(att.id)}
              className="shrink-0 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : (
          <div
            key={att.id}
            data-testid="composer-attachment-chip"
            title={att.path ?? att.name}
            className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
            style={{ maxWidth: "min(100%, 240px)" }}
          >
            <EqIcon name="file-text" size={14} className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
            <span className="truncate font-medium">{att.name}</span>
            <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
              {formatByteSize(att.size)}
            </span>
            <button
              type="button"
              aria-label={t("a11y.removeAttachment", { name: att.name })}
              onClick={() => onRemoveAttachment(att.id)}
              className="shrink-0 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
          className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-lg border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
          style={{ maxWidth: "min(100%, 240px)" }}
        >
          <span className="min-w-0 truncate font-mono text-[10.5px] text-[var(--accent-primary)]">
            {rc.filePath}:{rc.line}
          </span>
          <span className="min-w-0 truncate text-[var(--text-secondary)]">{rc.body}</span>
          <button
            type="button"
            aria-label={t("a11y.removeReviewComment", { target: `${rc.filePath}:${rc.line}` })}
            onClick={() => onRemoveReviewComment(rc.id)}
            className="ml-0.5 shrink-0 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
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
          {t("clearAll")}
        </button>
      )}
    </div>
  );
};

/** 历史消息气泡内展示已发送附件列表（引用附件由 UserMessageContent 独立卡片渲染） */
export const MessageAttachmentsList: React.FC<{
  attachments?: ChatMessageAttachment[];
}> = ({ attachments }) => {
  const locale = useDesktopStore((s) => s.locale);
  const t = useT(locale);
  const displayItems = attachments?.filter((att) => att.kind !== "quote") ?? [];
  if (displayItems.length === 0) return null;

  return (
    <div className="mt-2 flex flex-wrap gap-1.5 border-t border-[var(--border-subtle)] pt-2">
      {displayItems.map((att, idx) =>
        att.kind === "image" && att.previewUrl ? (
          <SharedAttachmentImageButton
            key={`${att.name}-${idx}`}
            src={att.previewUrl}
            name={att.name}
            locale={locale}
          />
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
              <EqIcon name="file-text" size={12} className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
            )}
            <span className="truncate font-mono">{att.name}</span>
            {att.size !== undefined && (
              <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                {formatByteSize(att.size)}
              </span>
            )}
            {att.referenceOnly && (
              <span className="shrink-0 rounded bg-[var(--bg-chrome)] px-1 py-0.5 text-[9.5px] text-[var(--text-muted)]">
                {t("ccs.composer.localPathTag")}
              </span>
            )}
          </span>
        )
      )}
    </div>
  );
};
