import React from "react";
import { AlertCircle } from "lucide-react";
import type { ChatMessage } from "@shared/protocol";
import { formatApprovalSystemNoticeText } from "../../lib/approval-display";
import { useT, type Locale } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import { UserAvatar } from "../UserAvatar";
import { UserMessageActionBar, UserMessageInlineEditor } from "./ChatMessageActionBar";
import { HighlightedText } from "./ChatMessageShared";
import { getCleanUserMessageText, UserMessageContent } from "./UserMessageContent";
import { VerificationCard } from "./VerificationCard";

export const ChatModeSystemMessageRow: React.FC<{
  message: ChatMessage;
  locale: Locale;
  widthClass: string;
  highlightQuery: string;
  isActiveFindMatch: boolean;
}> = ({ message, locale, widthClass, highlightQuery, isActiveFindMatch }) => {
  const t = useT(locale);
  return (
    <div
      data-find-active={isActiveFindMatch ? "true" : undefined}
      className={`mx-auto w-full ${widthClass} ${isActiveFindMatch ? "rounded-xl ring-1 ring-[var(--accent-primary)]/45" : ""}`}
    >
      {message.verification ? (
        <VerificationCard verification={message.verification} locale={locale} active={isActiveFindMatch}>
          {message.text && <HighlightedText text={message.text} query={highlightQuery} active={isActiveFindMatch} />}
        </VerificationCard>
      ) : (
        <div className="flex items-start gap-2.5 rounded-r-xl border-l-2 border-[var(--accent-primary)] bg-[var(--accent-soft)]/70 px-3.5 py-2.5 text-[12.5px] text-[var(--text-primary)]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
          <div className="whitespace-pre-wrap leading-relaxed">
            <HighlightedText
              text={formatApprovalSystemNoticeText(message.text, locale)}
              query={highlightQuery}
              active={isActiveFindMatch}
            />
            {/\[MODEL_AUTH_(MISSING|REJECTED)\]/.test(message.text) && (
              <button
                type="button"
                onClick={() => useDesktopStore.getState().openSettingsAt("models")}
                className="ml-2 rounded-md px-2 py-1 text-xs font-semibold text-[var(--accent-primary)] hover:bg-[var(--bg-hover)]"
              >
                {t("sx.live.toModels")} →
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export const ChatModeUserMessageRow: React.FC<{
  message: ChatMessage;
  locale: Locale;
  widthClass: string;
  userAvatar: string;
  highlightQuery: string;
  isActiveFindMatch: boolean;
  isSessionRunning: boolean;
  isEditing: boolean;
  submittingEdit: boolean;
  attachmentsSlot: React.ReactNode;
  onStartEdit?: (messageId?: string) => void;
  onCancelEdit?: () => void;
  onSubmitEdit?: (nextText: string, messageId?: string) => void;
  onRetry?: (messageId?: string, text?: string) => void;
  onFork?: (targetMessageId: string) => void;
}> = ({
  message,
  locale,
  widthClass,
  userAvatar,
  highlightQuery,
  isActiveFindMatch,
  isSessionRunning,
  isEditing,
  submittingEdit,
  attachmentsSlot,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onRetry,
  onFork
}) => {
  const cleanCopyText = getCleanUserMessageText(message.text);
  return (
    <div
      data-find-active={isActiveFindMatch ? "true" : undefined}
      data-chat-message-root="true"
      className={`group/user mx-auto flex w-full ${widthClass} flex-col items-end py-1`}
    >
      <div className="flex w-full items-end justify-end gap-2.5">
        {isEditing && onCancelEdit && onSubmitEdit ? (
          <UserMessageInlineEditor
            initialText={cleanCopyText}
            locale={locale}
            submitting={submittingEdit}
            onCancel={onCancelEdit}
            onSubmit={(nextText) => onSubmitEdit(nextText, message.id)}
          />
        ) : (
          <div
            className={`max-w-[82%] rounded-2xl border border-[var(--border-user-bubble)] bg-[var(--bg-user-bubble)] px-4 py-2.5 text-[length:var(--font-transcript-size)] leading-[1.68] text-[var(--text-primary)] ${
              isActiveFindMatch ? "ring-1 ring-[var(--accent-primary)]/60" : ""
            }`}
            style={{ fontFamily: "var(--font-response)" }}
          >
            <UserMessageContent
              text={message.text}
              attachments={message.attachments}
              locale={locale}
              highlightQuery={highlightQuery}
              isActiveFindMatch={isActiveFindMatch}
              attachmentsSlot={attachmentsSlot}
            />
          </div>
        )}
        {userAvatar && <UserAvatar avatar={userAvatar} sizeClass="h-7 w-7" />}
      </div>
      {!isEditing && (
        <div className={userAvatar ? "pr-9" : undefined}>
          <UserMessageActionBar
            timestamp={message.timestamp}
            copyText={cleanCopyText}
            locale={locale}
            disabledActions={isSessionRunning || submittingEdit}
            onFork={onFork ? () => onFork(message.entryId ?? message.id) : undefined}
            onRetry={onRetry ? () => onRetry(message.id, message.text) : undefined}
            onEdit={onStartEdit ? () => onStartEdit(message.id) : undefined}
          />
        </div>
      )}
      <span className="hidden" aria-hidden="true" data-message-copy-value={cleanCopyText} />
    </div>
  );
};
