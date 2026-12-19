import React, { useState } from "react";
import type { ChatMessage, DefaultTranscriptView, VerbosityMode } from "@shared/protocol";
import type { ChatFindSection } from "../../lib/chat-find";
import {
  extractCompletedAskUserItems,
  sumTurnUsage,
  type AssistantTurnGroup
} from "../../lib/chat-turn-groups";
import { useT, type Locale } from "../../lib/i18n";
import {
  sanitizeAssistantMessageText,
  sanitizeAssistantTurnTexts
} from "../../lib/sanitize-leaked-tool-xml";
import { ChatMarkdownContent } from "../ChatMarkdownContent";
import { EquaxisMark } from "../EquaxisMark";
import { AskUserSummaryCard } from "./AskUserSummaryCard";
import { AssistantCollapsedPreview, AssistantMessageHeader } from "./AssistantMessageHeader";
import {
  AssistantTurnWorkFold,
  CompactInlineThinkingToggle,
  useAssistantTurnFoldState
} from "./AssistantTurnWorkFold";
import { AssistantMessageActionBar } from "./ChatMessageActionBar";
import { PlanConfirmCard, SharedThinkingFold, SharedToolCard } from "./ChatMessageShared";

export interface ChatModeAssistantTurnRowProps {
  turnGroup: AssistantTurnGroup;
  locale: Locale;
  widthClass: string;
  defaultView: DefaultTranscriptView;
  verbosity: VerbosityMode;
  highlightQuery: string;
  isActiveFindMatch: boolean;
  activeHitMessageId: string | null;
  activeFindSection: ChatFindSection | null;
  isPinned: boolean;
  isLatest: boolean;
  sameModelAsPrevious: boolean;
  isSessionRunning: boolean;
  submittingEdit: boolean;
  onExecuteAuto: () => void;
  onExecuteStep: () => void;
  onRefinePlan: () => void;
  onFork?: (targetMessageId: string) => void;
  onTogglePin?: (targetMessageId: string) => void;
}

/** 纯净对话视图中的聚合助手回合行（独立组件以安全调用折叠状态 Hook） */
export const ChatModeAssistantTurnRow: React.FC<ChatModeAssistantTurnRowProps> = ({
  turnGroup,
  locale,
  widthClass,
  defaultView,
  verbosity,
  highlightQuery,
  isActiveFindMatch,
  activeHitMessageId,
  activeFindSection,
  isPinned,
  isLatest,
  sameModelAsPrevious,
  isSessionRunning,
  submittingEdit,
  onExecuteAuto,
  onExecuteStep,
  onRefinePlan,
  onFork,
  onTogglePin
}) => {
  const t = useT(locale);
  const headerMsg = turnGroup.lastMessage;
  const displayModelLabel =
    headerMsg.modelLabel || turnGroup.messages.find((m) => Boolean(m.modelLabel))?.modelLabel;
  const { finalDisplayText, copyText } = sanitizeAssistantTurnTexts(turnGroup);
  const askUserItems = extractCompletedAskUserItems(turnGroup.messages);
  const turnAborted = !turnGroup.isActive && Boolean(headerMsg.aborted);
  const [replyCollapsed, setReplyCollapsed] = useState(false);
  const canCollapseReply = !turnGroup.isActive && (Boolean(finalDisplayText.trim()) || turnGroup.hasProcess);
  const isReplyCollapsed = canCollapseReply && replyCollapsed && !(highlightQuery.trim() && isActiveFindMatch);
  const foldState = useAssistantTurnFoldState({
    group: turnGroup,
    verbosity,
    defaultView,
    highlightQuery
  });

  return (
    <div
      data-find-active={isActiveFindMatch ? "true" : undefined}
      data-chat-message-root="true"
      className={`group mx-auto w-full ${widthClass} ${
        isActiveFindMatch ? "rounded-xl ring-1 ring-[var(--accent-primary)]/40" : ""
      }`}
    >
      <div className="flex items-start gap-2.5">
        <div className="mt-0.5 shrink-0 text-[var(--text-primary)]">
          <EquaxisMark className="h-4 w-4 opacity-90" thinking={turnGroup.isActive} />
        </div>
        <div className="min-w-0 flex-1">
          <AssistantMessageHeader
            locale={locale}
            timestamp={headerMsg.timestamp}
            modelLabel={displayModelLabel}
            sameModelAsPrevious={sameModelAsPrevious}
            showMark={false}
            isPinned={isPinned}
            isAborted={turnAborted}
            isActive={turnGroup.isActive}
            activeLabel={t("ccs.chat.writing")}
            collapsed={isReplyCollapsed}
            onToggleCollapse={canCollapseReply ? () => setReplyCollapsed((v) => !v) : undefined}
            inlineFoldSlot={
              !isReplyCollapsed && foldState.showInlineToggle ? (
                <CompactInlineThinkingToggle
                  group={turnGroup}
                  locale={locale}
                  onExpand={() => foldState.setExpanded(true)}
                />
              ) : undefined
            }
          />

          {isReplyCollapsed ? (
            <AssistantCollapsedPreview text={finalDisplayText} onExpand={() => setReplyCollapsed(false)} />
          ) : (
            <>
              <AssistantTurnWorkFold
                group={turnGroup}
                locale={locale}
                verbosity={verbosity}
                defaultView={defaultView}
                highlightQuery={highlightQuery}
                activeHitMessageId={activeHitMessageId}
                activeFindSection={activeFindSection}
                expanded={foldState.expanded}
                onToggleExpanded={foldState.toggleExpanded}
                hideWhenCollapsed={foldState.canInlineInHeader}
              />

              <AskUserSummaryCard items={askUserItems} locale={locale} />

              {finalDisplayText ? (
                <ChatMarkdownContent
                  text={finalDisplayText}
                  highlightQuery={highlightQuery}
                  isActiveFindMatch={
                    isActiveFindMatch &&
                    activeFindSection === "text" &&
                    (!activeHitMessageId || turnGroup.finalMessageIds.includes(activeHitMessageId))
                  }
                />
              ) : (
                turnGroup.isActive &&
                !turnGroup.hasProcess && (
                  <div className="py-1 text-[13px] text-[var(--text-muted)]">
                    {t("ccs.chat.streamingThinking")}
                  </div>
                )
              )}

              {headerMsg.planPending && !turnGroup.isActive && (
                <PlanConfirmCard
                  locale={locale}
                  onExecuteAuto={onExecuteAuto}
                  onExecuteStep={onExecuteStep}
                  onRefinePlan={onRefinePlan}
                />
              )}

              {!turnGroup.isActive && (onFork || onTogglePin || copyText.trim().length > 0) && (
                <AssistantMessageActionBar
                  usage={sumTurnUsage(turnGroup.messages)}
                  timestamp={headerMsg.timestamp}
                  copyText={copyText}
                  locale={locale}
                  modelLabel={displayModelLabel}
                  sameModelAsPrevious={sameModelAsPrevious}
                  pinned={isPinned}
                  isLatest={isLatest}
                  disabledActions={isSessionRunning || submittingEdit}
                  onFork={onFork ? () => onFork(headerMsg.entryId ?? headerMsg.id) : undefined}
                  onTogglePin={onTogglePin ? () => onTogglePin(turnGroup.id) : undefined}
                />
              )}
            </>
          )}
          <span className="hidden" aria-hidden="true" data-message-copy-value={copyText} />
        </div>
      </div>
    </div>
  );
};

export interface ChatModeAssistantSingleRowProps {
  message: ChatMessage;
  locale: Locale;
  widthClass: string;
  defaultView: DefaultTranscriptView;
  verbosity: VerbosityMode;
  highlightQuery: string;
  isActiveFindMatch: boolean;
  activeFindSection: ChatFindSection | null;
  isPinned: boolean;
  isLatest: boolean;
  sameModelAsPrevious: boolean;
  isSessionRunning: boolean;
  onExecuteAuto: () => void;
  onExecuteStep: () => void;
  onRefinePlan: () => void;
  onFork?: (targetMessageId: string) => void;
  onTogglePin?: (targetMessageId: string) => void;
}

/** 纯净对话视图中的单条助手消息行 */
export const ChatModeAssistantSingleRow: React.FC<ChatModeAssistantSingleRowProps> = ({
  message,
  locale,
  widthClass,
  defaultView,
  verbosity,
  highlightQuery,
  isActiveFindMatch,
  activeFindSection,
  isPinned,
  isLatest,
  sameModelAsPrevious,
  isSessionRunning,
  onExecuteAuto,
  onExecuteStep,
  onRefinePlan,
  onFork,
  onTogglePin
}) => {
  const t = useT(locale);
  const askUserItems = extractCompletedAskUserItems([message]);
  const displayText = sanitizeAssistantMessageText(message);

  return (
    <div
      data-find-active={isActiveFindMatch ? "true" : undefined}
      data-chat-message-root="true"
      className={`group mx-auto w-full ${widthClass} ${
        isActiveFindMatch ? "rounded-xl ring-1 ring-[var(--accent-primary)]/40" : ""
      }`}
    >
      <div className="flex items-start gap-2.5">
        <div className="mt-0.5 shrink-0 text-[var(--text-primary)]">
          <EquaxisMark className="h-4 w-4 opacity-90" thinking={Boolean(message.streaming)} />
        </div>
        <div className="min-w-0 flex-1">
          <AssistantMessageHeader
            locale={locale}
            timestamp={message.timestamp}
            modelLabel={message.modelLabel}
            sameModelAsPrevious={sameModelAsPrevious}
            showMark={false}
            isPinned={isPinned}
            isAborted={!message.streaming && Boolean(message.aborted)}
            isActive={Boolean(message.streaming)}
            activeLabel={t("ccs.chat.writing")}
          />

          {message.thinking && (
            <SharedThinkingFold
              thinking={message.thinking}
              streaming={message.streaming}
              verbosity={verbosity}
              defaultView={defaultView}
              highlightQuery={highlightQuery}
              isActiveFindHit={isActiveFindMatch && activeFindSection === "thinking"}
              titleText={t("ccs.chat.thinkingProcess")}
              followText={t("ccs.chat.thinkingFollow")}
              charsText={t("ccs.chat.thinkingChars", { count: message.thinking.length })}
            />
          )}

          {displayText ? (
            <div className={message.tools && message.tools.length > 0 ? "mb-2.5" : undefined}>
              <ChatMarkdownContent
                text={displayText}
                highlightQuery={highlightQuery}
                isActiveFindMatch={isActiveFindMatch && activeFindSection === "text"}
              />
            </div>
          ) : (
            message.streaming &&
            !(message.tools && message.tools.length > 0) && (
              <div className="py-1 text-[13px] text-[var(--text-muted)]">
                {t("ccs.chat.streamingThinking")}
              </div>
            )
          )}

          {message.tools && message.tools.length > 0 && (
            <div className="mb-3 space-y-0.5">
              {message.tools.map((tool) => (
                <SharedToolCard
                  key={tool.id}
                  tool={tool}
                  verbosity={verbosity}
                  highlightQuery={highlightQuery}
                  activeFindSection={isActiveFindMatch ? activeFindSection : null}
                />
              ))}
            </div>
          )}

          <AskUserSummaryCard items={askUserItems} locale={locale} />

          {message.planPending && !message.streaming && (
            <PlanConfirmCard
              locale={locale}
              onExecuteAuto={onExecuteAuto}
              onExecuteStep={onExecuteStep}
              onRefinePlan={onRefinePlan}
            />
          )}

          {!message.streaming && (onFork || onTogglePin || displayText.trim().length > 0) && (
            <AssistantMessageActionBar
              usage={message.usage}
              timestamp={message.timestamp}
              copyText={displayText}
              locale={locale}
              modelLabel={message.modelLabel}
              sameModelAsPrevious={sameModelAsPrevious}
              pinned={isPinned}
              isLatest={isLatest}
              disabledActions={isSessionRunning}
              onFork={onFork ? () => onFork(message.entryId ?? message.id) : undefined}
              onTogglePin={onTogglePin ? () => onTogglePin(message.id) : undefined}
            />
          )}
          <span className="hidden" aria-hidden="true" data-message-copy-value={displayText} />
        </div>
      </div>
    </div>
  );
};
