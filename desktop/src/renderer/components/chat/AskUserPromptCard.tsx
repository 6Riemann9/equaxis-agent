import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, HelpCircle, Send, X } from "lucide-react";
import type { ApprovalDecision, ApprovalItem } from "@shared/protocol";
import { type Locale, useT } from "../../lib/i18n";
import { hasVisibleBlockingOverlay, type OverlayDocumentLike } from "../../lib/useFocusTrap";
import { isImeComposingKeyEvent, type ImeKeyEventLike } from "../../lib/useImeSafeEnter";

export const ASK_USER_BLOCKING_OVERLAY_SELECTOR =
  '[role="dialog"], [role="menu"], [role="listbox"], [data-testid="chat-find-bar"]';

export interface AskUserKeyDownTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
}

export interface AskUserKeyEventLike extends ImeKeyEventLike {
  key: string;
  defaultPrevented?: boolean;
  target?: AskUserKeyDownTargetLike | EventTarget | null;
  preventDefault: () => void;
  stopPropagation: () => void;
}

export interface HandleAskUserKeyDownOptions {
  event: AskUserKeyEventLike;
  method: string;
  parsedOptions: ReadonlyArray<{ rawValue: string }>;
  submitAnswer: (decision: ApprovalDecision, selectedOption?: string) => void | Promise<void>;
  cardElement?: { contains?: (target: Node | null) => boolean } | null;
  doc?: OverlayDocumentLike | null;
}

/**
 * 处理 `AskUserPromptCard` 全局快捷键（`Esc` 拒绝与数字键 `1..N` 快速选定），仅在真实可见阻塞浮层存在时让出。
 */
export function handleAskUserPromptKeyDown({
  event,
  method,
  parsedOptions,
  submitAnswer,
  cardElement,
  doc = typeof document !== "undefined" ? document : null
}: HandleAskUserKeyDownOptions): boolean {
  if (event.defaultPrevented || isImeComposingKeyEvent(event)) return false;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  if (hasVisibleBlockingOverlay(doc, ASK_USER_BLOCKING_OVERLAY_SELECTOR)) {
    return false;
  }

  const target = (event.target ?? null) as (AskUserKeyDownTargetLike & Node) | null;
  const tagName = typeof target?.tagName === "string" ? target.tagName.toUpperCase() : "";
  const isEditableTarget = Boolean(
    target?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(tagName)
  );

  if (event.key === "Escape") {
    if (isEditableTarget && !(cardElement?.contains && target && cardElement.contains(target))) {
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    void submitAnswer("deny");
    return true;
  }

  if (method !== "select" || parsedOptions.length === 0) return false;
  if (isEditableTarget) return false;

  const num = Number(event.key);
  if (Number.isInteger(num) && num >= 1 && num <= parsedOptions.length) {
    event.preventDefault();
    event.stopPropagation();
    void submitAnswer("approve", parsedOptions[num - 1].rawValue);
    return true;
  }

  return false;
}

export interface AskUserPromptCardProps {
  item: ApprovalItem;
  locale: Locale;
  widthClass?: string;
  onResolve: (id: string, decision: ApprovalDecision, responseValue?: string) => Promise<void> | void;
}

interface ParsedSelectOption {
  rawValue: string;
  label: string;
  description?: string;
  recommended: boolean;
}

const RECOMMENDED_SUFFIX_RE = /\s*(?:\(\s*recommended\s*\)|[（(]\s*推荐\s*[）)])\s*$/i;

function parseSelectOption(raw: string): ParsedSelectOption {
  const nlIdx = raw.indexOf("\n");
  const rawLabel = nlIdx === -1 ? raw.trim() : raw.slice(0, nlIdx).trim();
  const description = nlIdx === -1 ? undefined : raw.slice(nlIdx + 1).trim() || undefined;
  const recommended = RECOMMENDED_SUFFIX_RE.test(rawLabel);
  const label = recommended ? rawLabel.replace(RECOMMENDED_SUFFIX_RE, "").trim() : rawLabel;
  return {
    rawValue: raw,
    label: label || rawLabel,
    recommended,
    ...(description ? { description } : {})
  };
}

/**
 * 主动提问交互卡片：当模型调用 `ask_user` 工具或在不确定处主动向用户征询决策时渲染。
 */
export const AskUserPromptCard: React.FC<AskUserPromptCardProps> = ({
  item,
  locale,
  widthClass = "w-full",
  onResolve
}) => {
  const t = useT(locale);
  const [customInput, setCustomInput] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const method = item.dialogMethod ?? (item.options?.length ? "select" : "confirm");
  const parsedOptions = useMemo(
    () => (item.options ?? []).map(parseSelectOption),
    [item.options]
  );
  const questionTitle = item.reason?.trim() || item.summary;
  const submittingRef = useRef(false);
  const cardRef = useRef<HTMLDivElement>(null);

  const submitAnswer = useCallback(
    async (decision: ApprovalDecision, responseValue?: string) => {
      if (submittingRef.current) return;
      submittingRef.current = true;
      setSubmitting(true);
      try {
        await onResolve(item.id, decision, responseValue);
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [item.id, onResolve]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      handleAskUserPromptKeyDown({
        event: e,
        method,
        parsedOptions,
        submitAnswer,
        cardElement: cardRef.current
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [method, parsedOptions, submitAnswer]);

  return (
    <div
      ref={cardRef}
      data-testid="ask-user-prompt-card"
      className={`mx-auto w-full ${widthClass} rounded-xl border border-[var(--accent-primary)]/40 bg-[var(--bg-surface)] px-4 py-3 text-[12.5px] shadow-sm`}
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2">
          <HelpCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
          <div className="min-w-0">
            <div className="mb-0.5 flex flex-wrap items-center gap-2">
              <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
                {t("ccs.chat.askUserBadge")}
              </span>
              {method === "select" && parsedOptions.length > 0 && (
                <span className="text-[10.5px] text-[var(--text-muted)]">
                  {t("ccs.chat.askUserShortcutHint", { count: parsedOptions.length })}
                </span>
              )}
            </div>
            <div className="font-medium leading-snug text-[var(--text-primary)]">
              {questionTitle}
            </div>
          </div>
        </div>
        <button
          type="button"
          disabled={submitting}
          onClick={() => void submitAnswer("deny")}
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-3 w-3" />
          <span>{t("ccs.chat.askUserDismiss")}</span>
        </button>
      </div>

      {method === "select" && parsedOptions.length > 0 && (
        <div className="space-y-1.5">
          {parsedOptions.map((opt, idx) => (
            <button
              key={`${idx}-${opt.label}`}
              type="button"
              disabled={submitting}
              data-testid={`ask-user-option-${idx}`}
              onClick={() => void submitAnswer("approve", opt.rawValue)}
              className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors disabled:opacity-50 ${
                opt.recommended
                  ? "border-[var(--accent-primary)]/50 bg-[var(--accent-soft)]/35 hover:border-[var(--accent-primary)] hover:bg-[var(--accent-soft)]/55"
                  : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 hover:border-[var(--accent-primary)]/60 hover:bg-[var(--bg-hover)]"
              }`}
            >
              <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border border-[var(--border-strong)] font-mono text-[10px] text-[var(--text-muted)]">
                {idx + 1}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 font-medium text-[var(--text-primary)]">
                  <span>{opt.label}</span>
                  {opt.recommended && (
                    <span
                      data-testid={`ask-user-recommended-${idx}`}
                      className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent-primary)]"
                    >
                      {t("ccs.chat.askUserRecommended")}
                    </span>
                  )}
                </div>
                {opt.description && (
                  <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                    {opt.description}
                  </div>
                )}
              </div>
            </button>
          ))}
        </div>
      )}

      {method === "confirm" ? (
        <div className="mt-2.5 flex items-center gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void submitAnswer("approve")}
            className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-3 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
          >
            <Check className="h-3 w-3" />
            <span>{t("ccs.chat.askUserConfirmYes")}</span>
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void submitAnswer("deny")}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] px-3 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <span>{t("ccs.chat.askUserConfirmNo")}</span>
          </button>
        </div>
      ) : (
        <div className="mt-1.5 flex items-center gap-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2 focus-within:border-[var(--accent-primary)]/65">
          <span
            aria-hidden="true"
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded border border-[var(--border-strong)] font-mono text-[10px] text-[var(--text-muted)]"
          >
            ✎
          </span>
          <input
            type="text"
            value={customInput}
            aria-label={t("ccs.chat.askUserCustomLabel")}
            onChange={(e) => setCustomInput(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposingKeyEvent(e)) return;
              if (e.key === "Enter" && customInput.trim() && !submitting) {
                e.preventDefault();
                void submitAnswer("approve", customInput.trim());
              }
            }}
            placeholder={item.placeholder || t("ccs.chat.askUserCustomPlaceholder")}
            className="min-w-0 flex-1 bg-transparent text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
          <button
            type="button"
            disabled={!customInput.trim() || submitting}
            onClick={() => void submitAnswer("approve", customInput.trim())}
            aria-label={t("ccs.chat.askUserSubmit")}
            title={t("ccs.chat.askUserSubmit")}
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2 py-1 text-[11px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-35"
          >
            <Send className="h-3 w-3" />
            <span>{t("ccs.chat.askUserSubmit")}</span>
          </button>
        </div>
      )}
    </div>
  );
};
