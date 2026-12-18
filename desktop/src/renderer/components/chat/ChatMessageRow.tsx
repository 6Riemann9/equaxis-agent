import React, { useState } from "react";
import { VerificationCard } from "./VerificationCard";
import { AlertCircle } from "lucide-react";
import type { ChatMessage, DefaultTranscriptView, VerbosityMode } from "@shared/protocol";
import { formatApprovalSystemNoticeText } from "../../lib/approval-display";
import type { ChatFindSection } from "../../lib/chat-find";
import { sumTurnUsage, extractCompletedAskUserItems, type AssistantTurnGroup } from "../../lib/chat-turn-groups";
import { translate, useT } from "../../lib/i18n";
import { sanitizeAssistantTurnTexts } from "../../lib/sanitize-leaked-tool-xml";
import { useDesktopStore } from "../../store/useDesktopStore";
import { ChatMarkdownContent } from "../ChatMarkdownContent";
import { NerdFileIcon } from "../NerdIcons";
import { PlanConfirmationCard } from "../PlanConfirmationCard";
import { isSwarmToolName, SwarmMessageActionBanner } from "../swarm/SwarmLaunchCard";
import { UserAvatar } from "../UserAvatar";
import { AskUserSummaryCard } from "./AskUserSummaryCard";
import { AssistantCollapsedPreview, AssistantMessageHeader } from "./AssistantMessageHeader";
import {
  AssistantTurnWorkFold,
  CompactInlineThinkingToggle,
  useAssistantTurnFoldState
} from "./AssistantTurnWorkFold";
import {
  AssistantMessageActionBar,
  UserMessageActionBar,
  UserMessageInlineEditor
} from "./ChatMessageActionBar";
import { HighlightedText } from "./ChatMessageShared";
import { getCleanUserMessageText, UserMessageContent } from "./UserMessageContent";

export interface ChatMessageRowProps {
  message: ChatMessage;
  turnGroup?: AssistantTurnGroup;
  verbosity: VerbosityMode;
  widthClass: string;
  defaultView: DefaultTranscriptView;
  userAvatar: string;
  highlightQuery?: string;
  isActiveFindMatch?: boolean;
  activeHitMessageId?: string | null;
  activeFindSection?: ChatFindSection | null;
  onExecuteAuto: () => void;
  onExecuteStep: () => void;
  onExecuteSwarm: () => void;
  onRefinePlan: () => void;
  isPinned?: boolean;
  isLatest?: boolean;
  sameModelAsPrevious?: boolean;
  isSessionRunning?: boolean;
  isReadOnly?: boolean;
  isEditing?: boolean;
  submittingEdit?: boolean;
  onStartEdit?: (messageId?: string) => void;
  onCancelEdit?: () => void;
  onSubmitEdit?: (nextText: string, messageId?: string) => void;
  onRetry?: (messageId?: string, text?: string) => void;
  onFork?: (targetMessageId: string) => void;
  onTogglePin?: (targetMessageId: string) => void;
}

/** 渲染系统通知与用户气泡行（供 ChatThreadPane MessageRow 复用，保持主面板文件体积可控） */
export const SystemAndUserMessageRow: React.FC<{
  message: ChatMessage;
  widthClass: string;
  userAvatar: string;
  highlightQuery: string;
  isActiveFindMatch: boolean;
  isSessionRunning: boolean;
  isReadOnly: boolean;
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
  widthClass,
  userAvatar,
  highlightQuery,
  isActiveFindMatch,
  isSessionRunning,
  isReadOnly,
  isEditing,
  submittingEdit,
  attachmentsSlot,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onRetry,
  onFork
}) => {
  const locale = useDesktopStore((s) => s.locale);

  if (message.role === "system") {
    return (
      <div
        data-find-active={isActiveFindMatch ? "true" : undefined}
        className={`mx-auto w-full ${widthClass} py-2 ${isActiveFindMatch ? "rounded-xl ring-1 ring-[var(--accent-primary)]/45" : ""}`}
      >
        {message.verification ? (
          <VerificationCard verification={message.verification} locale={locale} active={isActiveFindMatch}>
            {message.text && <HighlightedText text={message.text} query={highlightQuery} active={isActiveFindMatch} />}
          </VerificationCard>
        ) : (
          <div className="flex items-start gap-2.5 rounded-r-xl border-l-2 border-[var(--status-warn)] bg-[var(--status-warn-soft)]/70 px-3.5 py-2.5 text-[12.5px] text-[var(--text-primary)]">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warn)]" />
            <div className="whitespace-pre-wrap break-words leading-relaxed">
              <HighlightedText
                text={formatApprovalSystemNoticeText(message.text, locale)}
                query={highlightQuery}
                active={isActiveFindMatch}
              />
              {/\[MODEL_AUTH_(MISSING|REJECTED)\]/.test(message.text) && (
                <button type="button" onClick={() => useDesktopStore.getState().openSettingsAt("models")}
                  className="ml-2 rounded-md px-2 py-1 text-xs font-semibold text-[var(--accent-primary)] hover:bg-[var(--bg-hover)]">
                  {translate(locale, "sx.live.toModels")} →
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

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
            className={`max-w-[85%] rounded-2xl border border-[var(--border-user-bubble)] bg-[var(--bg-user-bubble)] px-4 py-2.5 text-[length:var(--font-transcript-size)] leading-[1.68] text-[var(--text-primary)] ${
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
            {message.reviewComments && message.reviewComments.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5 pt-1.5">
                {message.reviewComments.map((rc) => (
                  <span
                    key={rc.id}
                    className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--accent-primary)]"
                  >
                    <NerdFileIcon fileName={rc.filePath} className="h-3 w-3" />
                    {rc.filePath}:{rc.line}
                  </span>
                ))}
              </div>
            )}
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
            disabledActions={isReadOnly || isSessionRunning || submittingEdit}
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

/** 渲染已聚合多步推理与工具流的助手 Turn 卡片 */
export const AssistantTurnMessageRow: React.FC<{
  turnGroup: AssistantTurnGroup;
  verbosity: VerbosityMode;
  widthClass: string;
  defaultView: DefaultTranscriptView;
  highlightQuery: string;
  isActiveFindMatch: boolean;
  activeHitMessageId: string | null;
  activeFindSection: ChatFindSection | null;
  isPinned: boolean;
  isLatest?: boolean;
  sameModelAsPrevious?: boolean;
  isSessionRunning: boolean;
  isReadOnly: boolean;
  submittingEdit?: boolean;
  onExecuteAuto: () => void;
  onExecuteStep: () => void;
  onExecuteSwarm: () => void;
  onRefinePlan: () => void;
  onFork?: (targetMessageId: string) => void;
  onTogglePin?: (targetMessageId: string) => void;
}> = ({
  turnGroup,
  verbosity,
  widthClass,
  defaultView,
  highlightQuery,
  isActiveFindMatch,
  activeHitMessageId,
  activeFindSection,
  isPinned,
  isLatest = false,
  sameModelAsPrevious = false,
  isSessionRunning,
  isReadOnly,
  submittingEdit = false,
  onExecuteAuto,
  onExecuteStep,
  onExecuteSwarm,
  onRefinePlan,
  onFork,
  onTogglePin
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const t = useT(locale);
  const headerMsg = turnGroup.lastMessage;
  const displayModelLabel =
    headerMsg.modelLabel || turnGroup.messages.find((m) => Boolean(m.modelLabel))?.modelLabel;
  const allTools = turnGroup.messages.flatMap((m) => m.tools ?? []);
  const { finalDisplayText, copyText } = sanitizeAssistantTurnTexts(turnGroup);
  const askUserItems = extractCompletedAskUserItems(turnGroup.messages);
  const hasRunningTool = allTools.some((tool) => tool.status === "running");
  const hasFinalText = Boolean(finalDisplayText.trim());
  const hasThinkingOnly =
    !hasFinalText &&
    allTools.length === 0 &&
    turnGroup.messages.some((m) => Boolean((m.thinking ?? "").trim()));
  const turnAborted = !turnGroup.isActive && Boolean(headerMsg.aborted);
  const activeLabel = hasRunningTool
    ? t("ccs.chat.runningTool")
    : hasThinkingOnly
      ? t("ccs.chat.thinkingLabel")
      : t("ccs.chat.generatingLabel");
  const [replyCollapsed, setReplyCollapsed] = useState(false);
  const canCollapseReply = !turnGroup.isActive && (hasFinalText || allTools.length > 0);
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
      className={`group mx-auto w-full ${widthClass} py-2.5 ${
        isActiveFindMatch ? "rounded-xl ring-1 ring-[var(--accent-primary)]/40" : ""
      }`}
    >
      <AssistantMessageHeader
        locale={locale}
        timestamp={headerMsg.timestamp}
        modelLabel={displayModelLabel}
        sameModelAsPrevious={sameModelAsPrevious}
        isPinned={isPinned}
        isAborted={turnAborted}
        isActive={turnGroup.isActive}
        activeLabel={activeLabel}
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

          {finalDisplayText && (
            <ChatMarkdownContent
              text={finalDisplayText}
              highlightQuery={highlightQuery}
              isActiveFindMatch={
                isActiveFindMatch &&
                activeFindSection === "text" &&
                (!activeHitMessageId || turnGroup.finalMessageIds.includes(activeHitMessageId))
              }
            />
          )}

          {allTools.some((tool) => isSwarmToolName(tool.name)) && (
            <SwarmMessageActionBanner tools={allTools} locale={locale} />
          )}

          {headerMsg.planPending && !turnGroup.isActive && (
            <PlanConfirmationCard
              locale={locale}
              onExecuteAuto={onExecuteAuto}
              onExecuteStep={onExecuteStep}
              onExecuteSwarm={onExecuteSwarm}
              onRefinePlan={onRefinePlan}
            />
          )}

          {!turnGroup.isActive && (onFork || onTogglePin || copyText.trim().length > 0) && (() => {
            const turnUsage = sumTurnUsage(turnGroup.messages);
            return (
              <AssistantMessageActionBar
                timestamp={headerMsg.timestamp}
                copyText={copyText}
                locale={locale}
                modelLabel={displayModelLabel}
                sameModelAsPrevious={sameModelAsPrevious}
                pinned={isPinned}
                isLatest={isLatest}
                usage={turnUsage}
                disabledActions={isReadOnly || isSessionRunning || submittingEdit}
                onFork={onFork ? () => onFork(headerMsg.entryId ?? headerMsg.id) : undefined}
                onTogglePin={onTogglePin ? () => onTogglePin(turnGroup.id) : undefined}
              />
            );
          })()}
        </>
      )}
      <span className="hidden" aria-hidden="true" data-message-copy-value={copyText} />
    </div>
  );
};
