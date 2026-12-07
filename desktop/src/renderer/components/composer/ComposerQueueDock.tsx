import React, { useEffect, useRef, useState } from "react";
import { Check, CornerUpLeft, ListOrdered, Pencil, Trash2, X } from "lucide-react";
import { useT, type Locale, type TranslatorFn } from "../../lib/i18n";
import type { QueuedPromptItem } from "../../lib/prompt-queue";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";

function resolveQueueLocale(locale?: Locale, legacyIsZh?: boolean): Locale | undefined {
  if (locale) return locale;
  if (legacyIsZh === true) return "zh";
  if (legacyIsZh === false) return "en";
  return undefined;
}

export interface ComposerQueueDockProps extends Partial<{ isZh: boolean }> {
  sessionId: string | null;
  items: QueuedPromptItem[];
  isRunning: boolean;
  locale?: Locale;
  onSteer: (itemId: string) => void;
  onUpdate: (itemId: string, text: string) => void;
  onRemove: (itemId: string) => void;
}

function summarizeItemExtras(item: QueuedPromptItem, t: TranslatorFn): string | null {
  const attachCount = item.displayAttachments?.length ?? 0;
  const reviewCount = item.reviewComments?.length ?? 0;
  const parts: string[] = [];
  if (attachCount > 0) parts.push(t("queue.attachmentsSuffix", { count: attachCount }));
  if (reviewCount > 0) parts.push(t("queue.commentsSuffix", { count: reviewCount }));
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** 输入框上方待发送消息队列区：支持逐条修改、取消或立即插队发送 */
export const ComposerQueueDock: React.FC<ComposerQueueDockProps> = ({
  sessionId,
  items,
  isRunning,
  isZh,
  locale,
  onSteer,
  onUpdate,
  onRemove
}) => {
  const t = useT(resolveQueueLocale(locale, isZh));
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const editInputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (editingId && !items.some((item) => item.id === editingId)) {
      setEditingId(null);
      setEditDraft("");
    }
  }, [editingId, items]);

  useEffect(() => {
    if (editingId) {
      editInputRef.current?.focus();
    }
  }, [editingId]);

  if (!sessionId || items.length === 0) return null;

  const beginEdit = (item: QueuedPromptItem) => {
    setEditingId(item.id);
    setEditDraft(item.text);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditDraft("");
  };

  const commitEdit = (item: QueuedPromptItem) => {
    const trimmed = editDraft.trim();
    const hasExtras = Boolean(
      item.reviewComments?.length || item.images?.length || item.displayAttachments?.length || item.promptPrefix
    );
    if (!trimmed && !hasExtras) return;
    onUpdate(item.id, trimmed);
    setEditingId(null);
    setEditDraft("");
  };

  return (
    <div
      data-testid="composer-queue-dock"
      className="mb-2 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/92 shadow-xs"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)]/70 bg-[var(--bg-elevated)]/45 px-3 py-1.5 text-[11px]">
        <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
          <ListOrdered className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{t("queue.title", { count: items.length })}</span>
        </div>
        <span className="truncate text-[10.5px] text-[var(--text-muted)]">
          {isRunning ? t("queue.hintRunning") : t("queue.hintPaused")}
        </span>
      </div>

      <ul className="divide-y divide-[var(--border-subtle)]/60">
        {items.map((item, idx) => {
          const isEditing = editingId === item.id;
          const extras = summarizeItemExtras(item, t);
          const hasExtras = Boolean(extras || item.promptPrefix);
          const canSaveEdit = Boolean(editDraft.trim() || hasExtras);
          const previewText = item.text.trim() || t("queue.attachmentsOnly");

          return (
            <li
              key={item.id}
              data-testid={`composer-queue-item-${item.id}`}
              className="flex items-start gap-2.5 px-3 py-2 text-[12px]"
            >
              <span className="mt-0.5 inline-flex h-4.5 min-w-5 shrink-0 items-center justify-center rounded-md bg-[var(--bg-hover)] px-1 font-mono text-[10.5px] text-[var(--text-secondary)]">
                #{idx + 1}
              </span>

              {isEditing ? (
                <div className="flex min-w-0 flex-1 flex-col gap-1.5 sm:flex-row sm:items-end">
                  <textarea
                    ref={editInputRef}
                    data-testid={`queue-edit-input-${item.id}`}
                    rows={2}
                    value={editDraft}
                    onChange={(e) => setEditDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeComposingKeyEvent(e)) return;
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        commitEdit(item);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        cancelEdit();
                      }
                    }}
                    className="min-h-[44px] w-full flex-1 resize-y rounded-lg border border-[var(--border-focus)] bg-[var(--bg-input)] px-2.5 py-1.5 text-[12px] leading-relaxed text-[var(--text-primary)] outline-none"
                  />
                  <div className="flex shrink-0 items-center gap-1 self-end">
                    <button
                      type="button"
                      data-testid={`queue-save-btn-${item.id}`}
                      disabled={!canSaveEdit}
                      onClick={() => commitEdit(item)}
                      className="inline-flex h-7 items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2 text-[11px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <Check className="h-3 w-3" />
                      <span>{t("queue.save")}</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`queue-edit-cancel-btn-${item.id}`}
                      onClick={cancelEdit}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                      <span>{t("queue.discard")}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-2 break-words leading-relaxed text-[var(--text-primary)]">
                      {previewText}
                    </p>
                    {extras && (
                      <span className="mt-0.5 inline-block text-[10.5px] text-[var(--text-muted)]">
                        {extras}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      data-testid={`queue-edit-btn-${item.id}`}
                      onClick={() => beginEdit(item)}
                      title={t("queue.editTitle")}
                      className="inline-flex h-6.5 items-center gap-1 rounded-md border border-[var(--border-subtle)]/80 bg-[var(--bg-elevated)]/70 px-2 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Pencil className="h-3 w-3" />
                      <span>{t("queue.edit")}</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`queue-cancel-btn-${item.id}`}
                      onClick={() => onRemove(item.id)}
                      title={t("queue.cancelTitle")}
                      className="inline-flex h-6.5 items-center gap-1 rounded-md border border-[var(--border-subtle)]/80 bg-[var(--bg-elevated)]/70 px-2 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--status-danger)]/40 hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>{t("queue.cancel")}</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`queue-steer-btn-${item.id}`}
                      onClick={() => onSteer(item.id)}
                      title={isRunning ? t("queue.steerTitle") : t("queue.sendTitle")}
                      className="inline-flex h-6.5 items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 text-[11px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/20"
                    >
                      <CornerUpLeft className="h-3 w-3" />
                      <span>{isRunning ? t("queue.steer") : t("queue.send")}</span>
                    </button>
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
};
