import React, { useEffect, useRef, useState } from "react";
import { CornerUpLeft, ListOrdered, Pause } from "lucide-react";
import { useT, type Locale, type TranslatorFn } from "../../lib/i18n";
import { hasQueuedPromptExtras, type QueuedPromptItem, type QueueHold } from "../../lib/prompt-queue";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import { useDesktopStore } from "../../store/useDesktopStore";
import { EqIcon } from "../EquaxisIcons";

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
  hold?: QueueHold;
  recovery?: "saved" | "saving" | "skipped" | "saveFailed";
  targetCwd?: string;
  targetCwdAvailable?: boolean;
  onRebind?: () => Promise<boolean>;
  onDiscard?: () => void;
  isAborting?: boolean;
  approvalPending?: boolean;
  onHold?: (hold: QueueHold | null) => void;
  onMove?: (itemId: string, direction: -1 | 1) => void;
  locale?: Locale;
  onSteer: (itemId: string) => void;
  onUpdate: (itemId: string, text: string) => void;
  onRemove: (itemId: string) => void;
  editDrafts?: Record<string, string>;
  onEditStart?: (itemId: string, initialText: string) => void;
  onEditChange?: (itemId: string, text: string) => void;
  onEditCancel?: (itemId: string) => void;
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
  hold,
  recovery,
  targetCwd,
  targetCwdAvailable,
  onRebind,
  onDiscard,
  isAborting,
  approvalPending,
  onHold,
  onMove,
  isZh,
  locale,
  onSteer,
  onUpdate,
  onRemove,
  editDrafts,
  onEditStart,
  onEditChange,
  onEditCancel
}) => {
  const t = useT(resolveQueueLocale(locale, isZh));
  const storeQueueEditDrafts = useDesktopStore((s) =>
    sessionId ? s?.queueEditDraftsBySession?.[sessionId] : undefined
  );
  const setStoreQueueEditDraft = useDesktopStore((s) => s?.setQueueEditDraft);
  const clearStoreQueueEditDraft = useDesktopStore((s) => s?.clearQueueEditDraft);
  const [binding, setBinding] = useState(false);
  const [bindError, setBindError] = useState(false);
  const editInputRef = useRef<HTMLTextAreaElement>(null);

  const activeDraftMap = editDrafts ?? storeQueueEditDrafts;
  const editingItem = activeDraftMap
    ? items.find((item) => Object.prototype.hasOwnProperty.call(activeDraftMap, item.id))
    : undefined;
  const editingId = editingItem?.id ?? null;
  const editDraft = editingId && activeDraftMap ? activeDraftMap[editingId] ?? "" : "";

  useEffect(() => {
    if (!sessionId || !activeDraftMap) return;
    const itemIds = new Set(items.map((item) => item.id));
    for (const draftItemId of Object.keys(activeDraftMap)) {
      if (!itemIds.has(draftItemId)) {
        if (onEditCancel) onEditCancel(draftItemId);
        else clearStoreQueueEditDraft?.(sessionId, draftItemId);
      }
    }
  }, [sessionId, items, activeDraftMap, onEditCancel, clearStoreQueueEditDraft]);

  useEffect(() => {
    if (editingId) {
      editInputRef.current?.focus();
    }
  }, [editingId]);

  if (!sessionId || items.length === 0) return null;

  const beginEdit = (item: QueuedPromptItem) => {
    if (!hold) onHold?.("editing");
    if (onEditStart) {
      onEditStart(item.id, item.text);
    } else {
      setStoreQueueEditDraft?.(sessionId, item.id, item.text);
    }
  };

  const cancelEdit = (itemId: string) => {
    if (onEditCancel) {
      onEditCancel(itemId);
    } else {
      clearStoreQueueEditDraft?.(sessionId, itemId);
    }
  };

  const commitEdit = (item: QueuedPromptItem) => {
    const trimmed = editDraft.trim();
    if (!trimmed && !hasQueuedPromptExtras(item)) return;
    onUpdate(item.id, trimmed);
    if (onEditCancel) {
      onEditCancel(item.id);
    } else {
      clearStoreQueueEditDraft?.(sessionId, item.id);
    }
  };

  const hasCwdMismatch = Boolean(
    targetCwd && items.some((item) => Boolean(item.ownerCwd) && item.ownerCwd !== targetCwd)
  );
  const canRebindTargetCwd = Boolean(targetCwd) && (targetCwdAvailable ?? hold !== "unavailable");
  const showRecoveryActions =
    hold === "moved" ||
    hold === "unavailable" ||
    (hold === "restored" && (hasCwdMismatch || targetCwdAvailable === false));

  return (
    <div
      data-testid="composer-queue-dock"
      className="@container mb-2 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/92 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-[var(--border-subtle)]/70 bg-[var(--bg-elevated)]/45 px-3 py-1.5 text-[11px]">
        <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
          <ListOrdered className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{t("queue.title", { count: items.length })}</span>
        </div>
        <div role="status" className="order-last basis-full text-[var(--text-secondary)] @[520px]:order-none @[520px]:flex-1 @[520px]:basis-auto">
          <span data-testid="queue-state" data-hold={hold ?? ""}>
            {hold ? t(`queue.hold.${hold}`) : approvalPending ? t("queue.hintApproval") : isRunning ? t("queue.hintRunning") : t("queue.hintReady")}
          </span>
          {recovery && <span data-testid="queue-recovery-status" className={recovery === "saved" || recovery === "saving" ? "text-[var(--text-muted)]" : "text-[var(--status-danger)]"}>
            {" · "}{t(`queue.${recovery}`)}
          </span>}
        </div>
        {showRecoveryActions && (
          <div className="order-last flex basis-full flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 truncate" title={targetCwd}>{targetCwd}</span>
            {canRebindTargetCwd && (
              <button type="button" data-testid="queue-rebind" disabled={binding || !targetCwd || !onRebind || !!editingId || isAborting || approvalPending}
                className="min-h-7 rounded-md bg-[var(--accent-soft)] px-2 text-[var(--accent-primary)] disabled:opacity-50"
                onClick={async () => {
                  if (!onRebind) return;
                  setBindError(false);
                  setBinding(true);
                  try { setBindError(!await onRebind()); }
                  catch { setBindError(true); }
                  finally { setBinding(false); }
                }}>{t("queue.rebind")}</button>
            )}
            <button type="button" data-testid="queue-discard" disabled={binding || !onDiscard}
              className="min-h-7 rounded-md px-2 text-[var(--status-danger)] hover:bg-[var(--bg-hover)]"
              onClick={onDiscard}>{t("queue.discardAll")}</button>
            {bindError && <span role="alert" className="basis-full text-[var(--status-danger)]">{t("queue.rebindFailed")}</span>}
          </div>
        )}
        {!showRecoveryActions && onHold && (
          <button
            type="button"
            data-testid="queue-toggle-pause"
            disabled={Boolean(editingId || isAborting)}
            onClick={() => onHold(hold ? null : "manual")}
            className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/20 disabled:opacity-50"
          >
            {hold ? <EqIcon name="play" size={13} className="h-[13px] w-[13px]" /> : <Pause size={13} />}
            {t(hold ? "queue.resume" : "queue.pause")}
          </button>
        )}
      </div>

      <ul className="max-h-[min(17vh,168px)] divide-y divide-[var(--border-subtle)]/60 overflow-y-auto overscroll-contain">
        {items.map((item, idx) => {
          const isEditing = editingId === item.id;
          const extras = summarizeItemExtras(item, t);
          const hasExtras = hasQueuedPromptExtras(item);
          const canSaveEdit = Boolean(editDraft.trim() || hasExtras);
          const previewText = item.text.trim() || t("queue.attachmentsOnly");

          return (
            <li
              key={item.id}
              data-testid={`composer-queue-item-${item.id}`}
              className="flex flex-wrap items-start gap-x-2 gap-y-1 px-3 py-2 text-[12px]"
            >
              <span className="mt-0.5 inline-flex h-4.5 min-w-5 shrink-0 items-center justify-center rounded-md bg-[var(--bg-hover)] px-1 font-mono text-[10.5px] text-[var(--text-secondary)]">
                #{idx + 1}
              </span>

              {isEditing ? (
                <div className="flex min-w-0 flex-1 flex-col gap-1.5 @[430px]:flex-row @[430px]:items-end">
                  <textarea
                    aria-label={t("queue.editTitle")}
                    ref={editInputRef}
                    data-testid={`queue-edit-input-${item.id}`}
                    rows={2}
                    value={editDraft}
                    onChange={(e) => {
                      const nextValue = e.target.value;
                      if (onEditChange) onEditChange(item.id, nextValue);
                      else setStoreQueueEditDraft?.(sessionId, item.id, nextValue);
                    }}
                    onKeyDown={(e) => {
                      if (isImeComposingKeyEvent(e)) return;
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        commitEdit(item);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        cancelEdit(item.id);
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
                      <EqIcon name="check" size={12} className="h-3 w-3" />
                      <span>{t("queue.save")}</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`queue-edit-cancel-btn-${item.id}`}
                      onClick={() => cancelEdit(item.id)}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <EqIcon name="x" size={12} className="h-3 w-3" />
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
                  <div className="flex w-full shrink-0 flex-wrap items-center justify-end gap-1 @[430px]:w-auto">
                    {onMove && items.length > 1 && ([-1, 1] as const).map(direction => {
                      const up = direction === -1;
                      const label = t(up ? "queue.moveUp" : "queue.moveDown", { index: idx + 1 });
                      return (
                        <button key={direction} type="button" aria-label={label} title={label}
                          data-testid={`queue-move-${up ? "up" : "down"}-${item.id}`}
                          disabled={Boolean(editingId) || (up ? idx === 0 : idx === items.length - 1)}
                          className="inline-flex size-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-30"
                          onClick={() => onMove(item.id, direction)}
                        >
                          {up ? <EqIcon name="chevron-up" size={14} className="h-3.5 w-3.5" /> : <EqIcon name="chevron-down" size={14} className="h-3.5 w-3.5" />}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      data-testid={`queue-edit-btn-${item.id}`}
                      disabled={Boolean(editingId)}
                      onClick={() => beginEdit(item)}
                      title={t("queue.editTitle")}
                      className="inline-flex h-7 items-center gap-1 rounded-md disabled:opacity-45 border border-[var(--border-subtle)]/80 bg-[var(--bg-elevated)]/70 px-2 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <EqIcon name="pencil" size={12} className="h-3 w-3" />
                      <span>{t("queue.edit")}</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`queue-cancel-btn-${item.id}`}
                      onClick={() => {
                        onRemove(item.id);
                        if (onEditCancel) onEditCancel(item.id);
                        else clearStoreQueueEditDraft?.(sessionId, item.id);
                      }}
                      title={t("queue.cancelTitle")}
                      className="inline-flex h-7 items-center gap-1 rounded-md disabled:opacity-45 border border-[var(--border-subtle)]/80 bg-[var(--bg-elevated)]/70 px-2 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--status-danger)]/40 hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
                    >
                      <EqIcon name="x" size={12} className="h-3 w-3" />
                      <span>{t("queue.cancel")}</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`queue-steer-btn-${item.id}`}
                      disabled={Boolean(editingId || isAborting || approvalPending || showRecoveryActions)}
                      onClick={() => onSteer(item.id)}
                      title={isRunning ? t("queue.steerTitle") : t("queue.sendTitle")}
                      className="inline-flex h-7 items-center gap-1 rounded-md disabled:opacity-45 bg-[var(--accent-soft)] px-2 text-[11px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/20"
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
