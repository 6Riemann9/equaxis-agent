import React, { useEffect, useRef } from "react";
import { MessageSquarePlus, Trash2 } from "lucide-react";
import type { InlineReviewComment } from "@shared/protocol";
import { translate, type Locale } from "../../lib/i18n";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import type { ActiveDraft } from "./ChangesDiffHelpers";

export interface ChangesInlineCommentsProps {
  filePath: string;
  side: "old" | "new";
  lineNum: number | null;
  locale: Locale;
  reviewComments: readonly InlineReviewComment[];
  draft: ActiveDraft | null;
  commentBody: string;
  onCommentBodyChange: (value: string) => void;
  onCancelDraft: () => void;
  onSubmitDraft: (e: React.FormEvent) => void;
  onRemoveComment: (id: string) => void;
}

/** 渲染单行 Diff 下方的已保存行内评审意见与新建评审草稿框 */
export const ChangesInlineComments: React.FC<ChangesInlineCommentsProps> = ({
  filePath,
  side,
  lineNum,
  locale,
  reviewComments,
  draft,
  commentBody,
  onCommentBodyChange,
  onCancelDraft,
  onSubmitDraft,
  onRemoveComment
}) => {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const matchingComments = lineNum === null
    ? []
    : reviewComments.filter((c) => c.filePath === filePath && c.side === side && c.line === lineNum);
  const isDrafting = Boolean(
    lineNum !== null && draft && draft.filePath === filePath && draft.side === side && draft.line === lineNum
  );

  useEffect(() => {
    if (isDrafting) textareaRef.current?.focus();
  }, [isDrafting]);

  if (lineNum === null || (matchingComments.length === 0 && !isDrafting)) return null;

  return (
    <div className="border-y border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3 py-2 font-sans">
      {matchingComments.map((c) => (
        <div
          key={c.id}
          className="mb-1.5 flex items-start justify-between gap-2 rounded-lg border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2.5 py-1.5 text-[11.5px]"
        >
          <div className="min-w-0">
            <div className="font-mono text-[10px] text-[var(--accent-primary)]">
              L{c.line} ({c.side})
            </div>
            <div className="mt-0.5 text-[var(--text-primary)]">{c.body}</div>
          </div>
          <button
            type="button"
            aria-label={translate(locale, "a11y.deleteComment")}
            onClick={() => onRemoveComment(c.id)}
            className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--status-danger)]"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </div>
      ))}

      {isDrafting && draft && (
        <form
          onSubmit={onSubmitDraft}
          className="rounded-lg border border-[var(--accent-primary)]/50 bg-[var(--bg-surface)] p-2"
        >
          <textarea
            ref={textareaRef}
            rows={2}
            value={commentBody}
            onChange={(e) => onCommentBodyChange(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposingKeyEvent(e)) return;
              if (e.key === "Escape") {
                e.preventDefault();
                onCancelDraft();
              } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                onSubmitDraft(e);
              }
            }}
            placeholder={translate(locale, "diffCommentPlaceholder", { line: draft.line })}
            className="w-full resize-none bg-transparent font-sans text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
          <div className="mt-2 flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={onCancelDraft}
              className="rounded px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              {translate(locale, "diffCommentCancel")}
            </button>
            <button
              type="submit"
              disabled={!commentBody.trim()}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-40"
            >
              <MessageSquarePlus className="h-3 w-3" />
              {translate(locale, "diffCommentSave")}
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
