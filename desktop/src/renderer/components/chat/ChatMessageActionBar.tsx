import { estimatedCost } from "../../lib/usage-format";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, GitFork, Pencil, Pin, RotateCcw, Send, Square, Volume2, X } from "lucide-react";
import { formatCompactMessageDate } from "../../lib/chat-interactions";
import { type Locale, useT } from "../../lib/i18n";
import { formatReadableModelLabel } from "../../lib/model-identity";
import { desktopTtsPlayer, useTtsPlayerSnapshot } from "../../lib/tts-player";
import { normalizeTtsSettings } from "../../lib/tts-text-splitter";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import { useDesktopStore } from "../../store/useDesktopStore";

function useCopyWithFeedback(text: string): { copied: boolean; triggerCopy: () => void } {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const triggerCopy = () => {
    if (!text.trim() || typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
      return;
    }
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => undefined);
  };

  return { copied, triggerCopy };
}

export interface UserMessageActionBarProps {
  timestamp: number;
  copyText: string;
  locale: Locale;
  disabledActions?: boolean;
  onFork?: () => void;
  onRetry?: () => void;
  onEdit?: () => void;
}

/**
 * 用户消息气泡下方操作条（日期/时间、分叉、退回重试、编辑重发、复制）。
 */
export const UserMessageActionBar: React.FC<UserMessageActionBarProps> = ({
  timestamp,
  copyText,
  locale,
  disabledActions = false,
  onFork,
  onRetry,
  onEdit
}) => {
  const t = useT(locale);
  const { copied, triggerCopy } = useCopyWithFeedback(copyText);
  const compactTime = formatCompactMessageDate(timestamp, locale);
  const fullTime = timestamp > 0 ? new Date(timestamp).toLocaleString() : "";

  const btnCls =
    "flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-35";

  return (
    <div
      data-testid="user-message-action-bar"
      className="mt-1 flex items-center justify-end gap-0.5 text-[11px] text-[var(--text-muted)]"
    >
      {compactTime && (
        <span
          className="mr-1 tabular-nums text-[var(--text-muted)] transition-colors duration-150 group-hover/user:text-[var(--text-secondary)] group-focus-within/user:text-[var(--text-secondary)]"
          title={fullTime}
        >
          {compactTime}
        </span>
      )}
      <div
        className={`flex items-center gap-0.5 transition-opacity duration-150 ${
          copied ? "opacity-100" : "opacity-0 group-hover/user:opacity-100 focus-within:opacity-100"
        }`}
      >
        {onFork && (
          <button
            type="button"
            data-testid="user-msg-fork-btn"
            disabled={disabledActions}
            onClick={onFork}
            aria-label={t("ccs.chat.forkFromHere")}
            title={t("ccs.chat.forkFromHere")}
            className={btnCls}
          >
            <GitFork className="h-3.5 w-3.5" />
          </button>
        )}
        {onRetry && (
          <button
            type="button"
            data-testid="user-msg-retry-btn"
            disabled={disabledActions}
            onClick={onRetry}
            aria-label={t("ccs.chat.rewindAndRetry")}
            title={t("ccs.chat.rewindAndRetry")}
            className={btnCls}
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
        )}
        {onEdit && (
          <button
            type="button"
            data-testid="user-msg-edit-btn"
            disabled={disabledActions}
            onClick={onEdit}
            aria-label={t("ccs.chat.editAndResend")}
            title={t("ccs.chat.editAndResend")}
            className={btnCls}
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          type="button"
          data-testid="user-msg-copy-btn"
          onClick={triggerCopy}
          aria-label={copied ? t("ccs.chat.copied") : t("ccs.chat.copyUserMessage")}
          title={copied ? t("ccs.chat.copied") : t("ccs.chat.copyUserMessage")}
          className={btnCls}
        >
          {copied ? (
            <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </button>
      </div>
    </div>
  );
};

export interface UserMessageInlineEditorProps {
  initialText: string;
  locale: Locale;
  submitting?: boolean;
  onCancel: () => void;
  onSubmit: (nextText: string) => void;
}

/**
 * 用户消息原位编辑框：修改后退回该节点并重新发送。
 */
export const UserMessageInlineEditor: React.FC<UserMessageInlineEditorProps> = ({
  initialText,
  locale,
  submitting = false,
  onCancel,
  onSubmit
}) => {
  const t = useT(locale);
  const [draft, setDraft] = useState(initialText);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const canSend = draft.trim().length > 0 && !submitting;

  return (
    <div
      data-testid="user-message-inline-editor"
      className="w-full max-w-[85%] rounded-2xl border border-[var(--accent-primary)]/55 bg-[var(--bg-surface)] p-3 shadow-sm"
    >
      <textarea
        ref={textareaRef}
        rows={3}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposingKeyEvent(e)) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && canSend) {
            e.preventDefault();
            onSubmit(draft.trim());
          }
        }}
        className="w-full resize-y bg-transparent text-[length:var(--font-transcript-size)] leading-relaxed text-[var(--text-primary)] outline-none"
        style={{ fontFamily: "var(--font-response)" }}
      />
      <div className="mt-2 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-3 w-3" />
          <span>{t("ccs.chat.cancelEdit")}</span>
        </button>
        <button
          type="button"
          disabled={!canSend}
          onClick={() => onSubmit(draft.trim())}
          className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-40"
        >
          <Send className="h-3 w-3" />
          <span>{t("ccs.chat.saveAndSend")}</span>
        </button>
      </div>
    </div>
  );
};

export interface AssistantMessageActionBarProps {
  timestamp: number;
  copyText: string;
  locale: Locale;
  modelLabel?: string | null;
  sameModelAsPrevious?: boolean;
  pinned?: boolean;
  isLatest?: boolean;
  disabledActions?: boolean;
  usage?: import("@shared/protocol").ChatMessageUsage;
  onFork?: () => void;
  onTogglePin?: () => void;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

/**
 * 助手消息底部左对齐操作栏（复制 Markdown、朗读、分叉、收藏置顶与紧凑 Token 计数；
 * 缓存命中率与精确费用收进 `title` 提示，时间统一由消息头展示以避免重复）。
 */
export const AssistantMessageActionBar: React.FC<AssistantMessageActionBarProps> = ({
  timestamp,
  copyText,
  locale,
  modelLabel,
  sameModelAsPrevious = false,
  pinned = false,
  isLatest = false,
  disabledActions = false,
  usage,
  onFork,
  onTogglePin
}) => {
  const t = useT(locale);
  const models = useDesktopStore((s) => s.models);
  const readableModel = formatReadableModelLabel(modelLabel, models);
  const rawModel = typeof modelLabel === "string" ? modelLabel.trim() : "";
  const compactTime = formatCompactMessageDate(timestamp, locale);
  const fullTime = Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp).toLocaleString() : "";
  const { copied, triggerCopy } = useCopyWithFeedback(copyText);
  const rawTts = useDesktopStore((s) => s.settings.tts);
  const ttsSettings = useMemo(() => normalizeTtsSettings(rawTts), [rawTts]);
  const ttsSnap = useTtsPlayerSnapshot();
  const speechId = `msg:${timestamp}:${copyText.slice(0, 32)}`;
  const isSpeakingThis = ttsSnap.status !== "idle" && ttsSnap.activeSpeechId === speechId;

  const btnCls =
    "flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-35";
  const visibilityCls =
    pinned || isSpeakingThis || copied
      ? "opacity-100"
      : isLatest
        ? "opacity-85 group-hover:opacity-100 focus-within:opacity-100"
        : "opacity-0 group-hover:opacity-100 focus-within:opacity-100";

  return (
    <div
      data-testid="assistant-message-action-bar"
      className={`mt-1.5 -ml-1 flex items-center gap-0.5 text-[10.5px] text-[var(--text-muted)] transition-opacity duration-150 ${visibilityCls}`}
    >
      {copyText.trim().length > 0 && (
        <button
          type="button"
          data-testid="assistant-msg-copy-btn"
          onClick={triggerCopy}
          aria-label={copied ? t("ccs.chat.copied") : t("ccs.chat.copyResponse")}
          title={copied ? t("ccs.chat.copied") : t("ccs.chat.copyResponse")}
          className={btnCls}
        >
          {copied ? (
            <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </button>
      )}
      {ttsSettings.enabled && copyText.trim().length > 0 && (
        <button
          type="button"
          data-testid="assistant-msg-speak-btn"
          aria-pressed={isSpeakingThis}
          onClick={() => {
            if (isSpeakingThis) {
              desktopTtsPlayer.stop(true);
            } else {
              desktopTtsPlayer.speakText(copyText, ttsSettings, {
                speechId,
                interrupt: true
              });
            }
          }}
          aria-label={isSpeakingThis ? t("ccs.chat.stopSpeaking") : t("ccs.chat.speakResponse")}
          title={isSpeakingThis ? t("ccs.chat.stopSpeaking") : t("ccs.chat.speakResponse")}
          className={`${btnCls} ${isSpeakingThis ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]" : ""}`}
        >
          {isSpeakingThis ? (
            <Square className="h-3 w-3 fill-current" />
          ) : (
            <Volume2 className="h-3.5 w-3.5" />
          )}
        </button>
      )}
      {onFork && (
        <button
          type="button"
          data-testid="assistant-msg-fork-btn"
          disabled={disabledActions}
          onClick={onFork}
          aria-label={t("ccs.chat.forkFromHere")}
          title={t("ccs.chat.forkFromHere")}
          className={btnCls}
        >
          <GitFork className="h-3.5 w-3.5" />
        </button>
      )}
      {onTogglePin && (
        <button
          type="button"
          data-testid="assistant-msg-pin-btn"
          aria-pressed={pinned}
          onClick={onTogglePin}
          aria-label={pinned ? t("ccs.chat.unpinMessage") : t("ccs.chat.pinMessage")}
          title={pinned ? t("ccs.chat.unpinMessage") : t("ccs.chat.pinMessage")}
          className={`${btnCls} ${pinned ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]" : ""}`}
        >
          <Pin className="h-3.5 w-3.5" />
        </button>
      )}
      {usage && Number(usage.totalTokens) > 0 && (() => {
        const inputTok = Math.max(0, Number(usage.inputTokens) || 0);
        const outputTok = Math.max(0, Number(usage.outputTokens) || 0);
        const cacheReadTok = Math.max(0, Number(usage.cacheReadTokens) || 0);
        const cacheWriteTok = Math.max(0, Number(usage.cacheWriteTokens) || 0);
        const totalTok = Math.max(0, Number(usage.totalTokens) || 0);
        const denom = inputTok + cacheReadTok + cacheWriteTok;
        const hitPct =
          denom > 0 && (cacheReadTok > 0 || cacheWriteTok > 0)
            ? Math.round((cacheReadTok / denom) * 100)
            : null;
        const cacheReadLabel =
          cacheReadTok > 0
            ? `cache_read ${cacheReadTok.toLocaleString()}${hitPct !== null ? ` (${hitPct}%)` : ""}`
            : "";
        const tooltip = [
          `in ${inputTok.toLocaleString()}`,
          `out ${outputTok.toLocaleString()}`,
          cacheReadLabel,
          cacheWriteTok > 0 ? `cache_write ${cacheWriteTok.toLocaleString()}` : "",
          hitPct !== null && cacheReadTok === 0 ? `cache ${hitPct}%` : "",
          typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd > 0
            ? t("sx.models.estimatedCost", { cost: estimatedCost(usage.costUsd) })
            : ""
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <span
            data-testid="assistant-msg-usage-pill"
            title={tooltip}
            className="ml-1.5 inline-flex cursor-default items-center text-[11px] tabular-nums text-[var(--text-muted)] transition-colors hover:text-[var(--text-secondary)]"
          >
            {formatCompactTokens(totalTok)} tok
          </span>
        );
      })()}
      {(readableModel || compactTime) && (
        <span className="ml-2 inline-flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
          {readableModel && (
            <span
              data-testid="assistant-msg-model-label"
              title={rawModel || readableModel}
              className={`max-w-[260px] truncate transition-[color,opacity] duration-150 group-hover:text-[var(--text-secondary)] ${
                sameModelAsPrevious
                  ? "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                  : "opacity-100"
              }`}
            >
              {readableModel}
            </span>
          )}
          {readableModel && compactTime && (
            <span aria-hidden="true" className="opacity-45">·</span>
          )}
          {compactTime && (
            <span
              data-testid="assistant-msg-timestamp"
              title={fullTime || undefined}
              className="shrink-0 tabular-nums transition-colors duration-150 group-hover:text-[var(--text-secondary)]"
            >
              {compactTime}
            </span>
          )}
        </span>
      )}
    </div>
  );
};
