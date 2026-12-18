import { sumTurnUsage } from "../lib/chat-turn-groups";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertCircle,
  ArrowDown,
  Lock,
  X
} from "lucide-react";
import { VerificationCard } from "./chat/VerificationCard";
import type { ChatMessage, DefaultTranscriptView, VerbosityMode } from "@shared/protocol";
import { useIsSessionAborting } from "../lib/abort-state";
import { formatApprovalSystemNoticeText } from "../lib/approval-display";
import { collectSessionToolFilePaths } from "../lib/chat-file-links";
import { findMatchesInMessages, type ChatFindSection } from "../lib/chat-find";
import { appendQuoteAttachment } from "../lib/composer-attachments";
import { wrapPromptInstruction } from "@shared/prompt-instruction";
import {
  buildMessageIndexToDisplayIndex,
  extractCompletedAskUserItems,
  findPreviousAssistantModelLabel,
  getDisplayItemModelLabel,
  groupMessagesIntoTurnItems,
  type AssistantTurnGroup
} from "../lib/chat-turn-groups";
import { normalizeLocale, translate, type Locale, useT } from "../lib/i18n";
import {
  sanitizeAssistantMessageText,
  sanitizeAssistantTurnTexts
} from "../lib/sanitize-leaked-tool-xml";
import { sanitizeUserFacingError } from "../lib/sanitize-notice";
import { hasVisibleBlockingOverlay } from "../lib/useFocusTrap";
import { isImeComposingKeyEvent } from "../lib/useImeSafeEnter";
import {
  canPauseAutoFollowOnUpwardWheel,
  computeDistanceFromBottom,
  computeNextAutoFollowState,
  isNearBottom
} from "../lib/scroll-follow";
import { useDayPeriod } from "../lib/useDayPeriod";
import { createFallbackGreetingSeed, getWelcomePlaceholder, pickSessionWelcomeGreeting } from "../lib/welcome-copy";
import { getTranscriptWidthClass, useDesktopStore } from "../store/useDesktopStore";
import { runInlineMessageEditSubmit } from "../store/slices/session-helpers";
import { AgentActivityBar } from "./AgentActivityBar";
import { collectPanes } from "../lib/split-layout";
import { filterApprovalsForSession } from "../store/slices/session-helpers";
import { ChatFileResolveContext, ChatMarkdownContent } from "./ChatMarkdownContent";
import { ChatThreadPane } from "./ChatThreadPane";
import { ComposerBox, MessageAttachmentsList } from "./ComposerBox";
import { getCleanUserMessageText, UserMessageContent } from "./chat/UserMessageContent";
import { ChatSplitWorkspace } from "./workspace/ChatSplitWorkspace";
import { EquaxisMark } from "./EquaxisMark";
import { TodoProgressDock } from "./TodoProgressDock";
const SideChatPane = React.lazy(() =>
  import("./SideChatPane").then((m) => ({ default: m.SideChatPane }))
);
import { UserAvatar } from "./UserAvatar";
import { AskUserSummaryCard } from "./chat/AskUserSummaryCard";
import { AssistantCollapsedPreview, AssistantMessageHeader } from "./chat/AssistantMessageHeader";
import {
  AssistantTurnWorkFold,
  CompactInlineThinkingToggle,
  useAssistantTurnFoldState
} from "./chat/AssistantTurnWorkFold";
import { ChatContextMenu, ChatHistory, useChatContextMenu } from "./chat/ChatContextMenu";
import { buildDefaultChatFileMenuActions } from "./chat/ChatFileContextMenu";
import { ChatFindBar, useChatFindController } from "./chat/ChatFindBar";
import {
  AssistantMessageActionBar,
  UserMessageActionBar,
  UserMessageInlineEditor
} from "./chat/ChatMessageActionBar";
import {
  HighlightedText,
  InlineApprovalsBar,
  PlanConfirmCard,
  SharedThinkingFold,
  SharedToolCard
} from "./chat/ChatMessageShared";
import { ChatSelectionPopover } from "./chat/ChatSelectionPopover";
import {
  computeAnchoredScrollTop,
  LoadOlderMessagesBanner
} from "./chat/LoadOlderMessagesBanner";

/** 纯净对话视图中的聚合助手回合行（独立组件以安全调用折叠状态 Hook） */
const ChatModeAssistantTurnRow: React.FC<{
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
}> = ({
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

export const ChatMessageItem: React.FC<{
  message: ChatMessage;
  turnGroup?: AssistantTurnGroup;
  locale: Locale;
  widthClass: string;
  defaultView: DefaultTranscriptView;
  verbosity: VerbosityMode;
  userAvatar: string;
  highlightQuery?: string;
  isActiveFindMatch?: boolean;
  activeHitMessageId?: string | null;
  activeFindSection?: ChatFindSection | null;
  onExecuteAuto: () => void;
  onExecuteStep: () => void;
  onRefinePlan: () => void;
  isPinned?: boolean;
  isLatest?: boolean;
  sameModelAsPrevious?: boolean;
  isSessionRunning?: boolean;
  isEditing?: boolean;
  submittingEdit?: boolean;
  onStartEdit?: (messageId?: string) => void;
  onCancelEdit?: () => void;
  onSubmitEdit?: (nextText: string, messageId?: string) => void;
  onRetry?: (messageId?: string, text?: string) => void;
  onFork?: (targetMessageId: string) => void;
  onTogglePin?: (targetMessageId: string) => void;
}> = React.memo(({
  message,
  turnGroup,
  locale,
  widthClass,
  defaultView,
  verbosity,
  userAvatar,
  highlightQuery = "",
  isActiveFindMatch = false,
  activeHitMessageId = null,
  activeFindSection = null,
  onExecuteAuto,
  onExecuteStep,
  onRefinePlan,
  isPinned = false,
  isLatest = false,
  sameModelAsPrevious = false,
  isSessionRunning = false,
  isEditing = false,
  submittingEdit = false,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onRetry,
  onFork,
  onTogglePin
}) => {
  const t = useT(locale);
  if (message.role === "system") {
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
                <button type="button" onClick={() => useDesktopStore.getState().openSettingsAt("models")}
                  className="ml-2 rounded-md px-2 py-1 text-xs font-semibold text-[var(--accent-primary)] hover:bg-[var(--bg-hover)]">
                  {t("sx.live.toModels")} →
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  if (message.role === "user") {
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
                attachmentsSlot={<MessageAttachmentsList attachments={message.attachments} />}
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
  }

  if (turnGroup) {
    return (
      <ChatModeAssistantTurnRow
        turnGroup={turnGroup}
        locale={locale}
        widthClass={widthClass}
        defaultView={defaultView}
        verbosity={verbosity}
        highlightQuery={highlightQuery}
        isActiveFindMatch={isActiveFindMatch}
        activeHitMessageId={activeHitMessageId}
        activeFindSection={activeFindSection}
        isPinned={isPinned}
        isLatest={isLatest}
        sameModelAsPrevious={sameModelAsPrevious}
        isSessionRunning={isSessionRunning}
        submittingEdit={submittingEdit}
        onExecuteAuto={onExecuteAuto}
        onExecuteStep={onExecuteStep}
        onRefinePlan={onRefinePlan}
        onFork={onFork}
        onTogglePin={onTogglePin}
      />
    );
  }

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
});

export const ChatModeView: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const sessions = useDesktopStore((s) => s.sessions);
  const sessionMeta = useDesktopStore((s) => s.sessionMeta);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const messagesBySession = useDesktopStore((s) => s.messagesBySession);
  const messageWindowBySession = useDesktopStore((s) => s.messageWindowBySession);
  const verbosity = useDesktopStore((s) => s.verbosity);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const approvals = useDesktopStore((s) => s.approvals);
  const sessionApprovalRules = useDesktopStore((s) => s.sessionApprovalRules);
  const setPermissionMode = useDesktopStore((s) => s.setPermissionMode);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
  const setComposerDraft = useDesktopStore((s) => s.setComposerDraft);
  const setComposerAttachments = useDesktopStore((s) => s.setComposerAttachments);
  const compactSession = useDesktopStore((s) => s.compactSession);
  const openSideChatWithQuote = useDesktopStore((s) => s.openSideChatWithQuote);
  const sideChatDrawerOpen = useDesktopStore((s) => s.sideChatDrawerOpen);
  const setSideChatDrawerOpen = useDesktopStore((s) => s.setSideChatDrawerOpen);
  const splitSessionId = useDesktopStore((s) => s.splitSessionId);
  const splitCompareSide = useDesktopStore((s) => s.splitCompareSide);
  const setSplitSessionId = useDesktopStore((s) => s.setSplitSessionId);
  const chatPaneLayout = useDesktopStore((s) => s.chatPaneLayout);
  const chatMaximizedPane = useDesktopStore((s) => s.chatMaximizedPane);
  const forkSessionAtMessage = useDesktopStore((s) => s.forkSessionAtMessage);
  const rewindAndResendMessage = useDesktopStore((s) => s.rewindAndResendMessage);
  const togglePinMessage = useDesktopStore((s) => s.togglePinMessage);
  const resolveApproval = useDesktopStore((s) => s.resolveApproval);
  const revokeSessionApprovalRule = useDesktopStore((s) => s.revokeSessionApprovalRule);
  const abortAgent = useDesktopStore((s) => s.abortAgent);
  const loadOlderMessages = useDesktopStore((s) => s.loadOlderMessages);
  const loadLatestMessagesWindow = useDesktopStore((s) => s.loadLatestMessagesWindow);
  const transcriptWidth = useDesktopStore((s) => s.settings.code.transcriptWidth);
  const defaultTranscriptView = useDesktopStore((s) => s.settings.code.defaultTranscriptView);
  const userAvatar = useDesktopStore((s) => s.settings.profile.avatar);
  const widthClass = getTranscriptWidthClass(transcriptWidth);
  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const activeApprovals = useMemo(
    () => filterApprovalsForSession(approvals, activeSessionId),
    [approvals, activeSessionId]
  );
  const isActiveAborting = useIsSessionAborting(activeSessionId);

  const t = useT(locale);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [scrollBottomTick, setScrollBottomTick] = useState(0);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [submittingEdit, setSubmittingEdit] = useState(false);
  const submittingEditRef = useRef(false);
  const editOpSeqRef = useRef(0);
  const paneRootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contextMenu = useChatContextMenu(scrollRef);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const pinnedMessageSet = useMemo(
    () => new Set(activeSessionId ? sessionMeta[activeSessionId]?.pinnedMessageIds ?? [] : []),
    [activeSessionId, sessionMeta]
  );
  const outerStickRef = useRef(true);
  const fallbackGreetingSeedRef = useRef(createFallbackGreetingSeed("chat"));
  const dayPeriod = useDayPeriod();
  const welcomeLocale = normalizeLocale(locale);
  const welcomeTitle = useMemo(
    () =>
      pickSessionWelcomeGreeting({
        mode: "chat",
        locale: welcomeLocale,
        sessionId: activeSessionId,
        fallbackSeed: fallbackGreetingSeedRef.current,
        period: dayPeriod
      }),
    [welcomeLocale, activeSessionId, dayPeriod]
  );
  const outerProgrammaticRef = useRef(false);
  const programmaticResetRafRef = useRef<number | null>(null);
  const outerLastScrollTopRef = useRef(0);
  const clearProgrammaticScrollTimer = useCallback(() => {
    if (programmaticResetRafRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(programmaticResetRafRef.current);
      programmaticResetRafRef.current = null;
    }
  }, []);
  const markProgrammaticScroll = useCallback(() => {
    outerProgrammaticRef.current = true;
    clearProgrammaticScrollTimer();
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      programmaticResetRafRef.current = window.requestAnimationFrame(() => {
        outerProgrammaticRef.current = false;
        programmaticResetRafRef.current = null;
      });
    }
  }, [clearProgrammaticScrollTimer]);
  const pendingAnchorRef = useRef<{
    scrollHeight: number;
    scrollTop: number;
    firstMsgId?: string;
    prevLength?: number;
  } | null>(null);

  const messages = useMemo(
    () => (activeSessionId ? messagesBySession[activeSessionId] ?? [] : []),
    [activeSessionId, messagesBySession]
  );
  const sessionToolPaths = useMemo(() => collectSessionToolFilePaths(messages, cwd), [messages, cwd]);
  const chatFileMenuActions = useMemo(
    () =>
      buildDefaultChatFileMenuActions((text) => {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(text).catch(() => undefined);
        }
      }),
    []
  );
  const displayItems = useMemo(
    () => groupMessagesIntoTurnItems(messages, { isSessionRunning: Boolean(activeSession?.isRunning) }),
    [messages, activeSession?.isRunning]
  );
  const messageIndexToDisplayIndex = useMemo(
    () => buildMessageIndexToDisplayIndex(displayItems),
    [displayItems]
  );
  const windowMeta = activeSessionId ? messageWindowBySession?.[activeSessionId] : undefined;
  const hasMoreBefore = Boolean(
    windowMeta && (windowMeta.hasMoreBefore || windowMeta.windowStart > 0)
  );
  const loadingOlder = Boolean(windowMeta?.loadingOlder);

  const virtualizer = useVirtualizer({
    count: displayItems.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => displayItems[index]?.id ?? index,
    estimateSize: () => 148,
    paddingStart: 32,
    paddingEnd: 32,
    overscan: 6
  });
  const totalVirtualSize = virtualizer.getTotalSize();

  const find = useChatFindController({
    scopeId: "chat-mode",
    isPrimaryPane: true,
    sessionId: activeSessionId,
    messages,
    paneRootRef,
    virtualizer,
    resolveScrollIndex: (messageIndex) => messageIndexToDisplayIndex.get(messageIndex) ?? messageIndex,
    onBeforeProgrammaticScroll: () => {
      outerStickRef.current = false;
      markProgrammaticScroll();
      setShowScrollBottom(true);
    }
  });

  useEffect(() => clearProgrammaticScrollTimer, [clearProgrammaticScrollTimer]);

  useEffect(() => {
    editOpSeqRef.current += 1;
    submittingEditRef.current = false;
    setSubmittingEdit(false);
    outerStickRef.current = true;
    outerProgrammaticRef.current = false;
    clearProgrammaticScrollTimer();
    pendingAnchorRef.current = null;
    setEditingMessageId(null);
    setShowScrollBottom(false);
    setScrollBottomTick((n) => n + 1);
  }, [activeSessionId, clearProgrammaticScrollTimer]);

  useEffect(() => {
    if (!sideChatDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isImeComposingKeyEvent(e)) return;
      const st = useDesktopStore.getState();
      if (st.settingsOpen || st.commandPaletteOpen || st.shortcutCheatsheetOpen) return;
      if (
        hasVisibleBlockingOverlay(
          document,
          '[role="dialog"], [role="alertdialog"], [data-equaxis-select-portal="true"], [role="listbox"]'
        )
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      setSideChatDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sideChatDrawerOpen, setSideChatDrawerOpen]);

  const handlePlanAuto = useCallback(async () => {
    try {
      await setPermissionMode("acceptEdits");
      await sendPrompt(t("ccs.chat.planAutoPrompt"), []);
    } catch (err) {
      useDesktopStore.setState({ permissionNotice: sanitizeUserFacingError(err) });
    }
  }, [setPermissionMode, sendPrompt, t]);

  const handlePlanStep = useCallback(async () => {
    try {
      await setPermissionMode("default");
      await sendPrompt(t("ccs.chat.planStepPrompt"), []);
    } catch (err) {
      useDesktopStore.setState({ permissionNotice: sanitizeUserFacingError(err) });
    }
  }, [setPermissionMode, sendPrompt, t]);

  const handleRefinePlan = useCallback(() => {
    setComposerDraft(t("ccs.chat.planRefinePrefix"));
    composerTextareaRef.current?.focus();
  }, [setComposerDraft, t]);

  const handleStartEdit = useCallback((msgId?: string) => {
    if (msgId) setEditingMessageId(msgId);
  }, []);

  const handleCancelEdit = useCallback(() => {
    setEditingMessageId(null);
  }, []);

  const handleSubmitEdit = useCallback(
    (nextText: string, msgId?: string) => {
      if (!activeSessionId || !msgId || submittingEditRef.current) return;
      const originSessionId = activeSessionId;
      const opSeq = ++editOpSeqRef.current;
      submittingEditRef.current = true;
      setSubmittingEdit(true);
      void runInlineMessageEditSubmit({
        sessionId: originSessionId,
        messageId: msgId,
        nextText,
        rewindAndResendMessage,
        getMessagesForSession: (sid) => useDesktopStore.getState().messagesBySession[sid],
        setEditingMessageId,
        onSettled: () => {
          if (editOpSeqRef.current === opSeq) {
            submittingEditRef.current = false;
            setSubmittingEdit(false);
          }
        }
      });
    },
    [activeSessionId, rewindAndResendMessage]
  );

  const handleRetryMessage = useCallback(
    (msgId?: string, text?: string) => {
      if (!activeSessionId || !msgId || submittingEditRef.current) return;
      const targetMsg = messages.find((m) => m.id === msgId);
      const hasPayload = Boolean(
        text?.trim() ||
          targetMsg?.attachments?.length ||
          targetMsg?.reviewComments?.length ||
          targetMsg?.images?.length
      );
      if (!hasPayload) return;
      const opSeq = ++editOpSeqRef.current;
      submittingEditRef.current = true;
      setSubmittingEdit(true);
      void rewindAndResendMessage(
        activeSessionId,
        msgId,
        text ?? targetMsg?.text ?? ""
      ).finally(() => {
        if (editOpSeqRef.current === opSeq) {
          submittingEditRef.current = false;
          setSubmittingEdit(false);
        }
      });
    },
    [activeSessionId, messages, rewindAndResendMessage]
  );

  const handleForkMessage = useCallback(
    (targetMsgId: string) => {
      if (!activeSessionId || submittingEditRef.current) return;
      const opSeq = ++editOpSeqRef.current;
      submittingEditRef.current = true;
      setSubmittingEdit(true);
      void forkSessionAtMessage(activeSessionId, targetMsgId).finally(() => {
        if (editOpSeqRef.current === opSeq) {
          submittingEditRef.current = false;
          setSubmittingEdit(false);
        }
      });
    },
    [activeSessionId, forkSessionAtMessage]
  );

  const handleTogglePinMessage = useCallback(
    (targetMsgId: string) => {
      if (!activeSessionId) return;
      void togglePinMessage(activeSessionId, targetMsgId);
    },
    [activeSessionId, togglePinMessage]
  );

  const handleQuoteSelection = useCallback(
    (selectedText: string) => {
      if (!selectedText.trim()) return;
      setComposerAttachments((prev) => appendQuoteAttachment(prev, selectedText));
      window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
    },
    [setComposerAttachments]
  );

  const handlePlanFromSelection = useCallback(
    async (selectedText: string) => {
      await setPermissionMode("plan");
      if (selectedText.trim()) {
        setComposerAttachments((prev) => appendQuoteAttachment(prev, selectedText));
        window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
      }
    },
    [setPermissionMode, setComposerAttachments]
  );

  useLayoutEffect(() => {
    const pending = pendingAnchorRef.current;
    const el = scrollRef.current;
    if (!pending || !el) return;

    const firstChanged = displayItems[0]?.id !== pending.firstMsgId;
    const heightIncreased = el.scrollHeight > pending.scrollHeight;
    if (!firstChanged && !heightIncreased) {
      if (!loadingOlder) {
        pendingAnchorRef.current = null;
      }
      return;
    }

    let nextScrollTop = computeAnchoredScrollTop(
      pending.scrollHeight,
      el.scrollHeight,
      pending.scrollTop
    );

    if (
      firstChanged &&
      pending.firstMsgId &&
      (displayItems.length <= (pending.prevLength ?? 0) || !heightIncreased)
    ) {
      const anchorIndex = displayItems.findIndex((m) => m.id === pending.firstMsgId);
      if (anchorIndex > 0) {
        const anchorEntry = virtualizer.getOffsetForIndex(anchorIndex, "start");
        const firstEntry = virtualizer.getOffsetForIndex(0, "start");
        if (anchorEntry && firstEntry) {
          const prependedDelta = Math.max(0, anchorEntry[0] - firstEntry[0]);
          nextScrollTop = Math.max(nextScrollTop, pending.scrollTop + prependedDelta);
        }
      }
    }

    if (Math.abs(nextScrollTop - el.scrollTop) > 0.5) {
      markProgrammaticScroll();
      el.scrollTop = nextScrollTop;
    }
    outerLastScrollTopRef.current = el.scrollTop;
    pendingAnchorRef.current = null;
  }, [displayItems, virtualizer, markProgrammaticScroll, loadingOlder]);

  // 跟随流式输出滚动到底部
  useEffect(() => {
    if (!outerStickRef.current || displayItems.length === 0) return;
    const raf = window.requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el || !outerStickRef.current) return;
      const vItems = virtualizer.getVirtualItems();
      const lastRendered = vItems.some((item) => item.index === displayItems.length - 1);
      if (lastRendered) {
        if (computeDistanceFromBottom(el) > 2) {
          const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
          if (Math.abs(targetTop - el.scrollTop) > 0.5) {
            markProgrammaticScroll();
            el.scrollTop = targetTop;
            outerLastScrollTopRef.current = el.scrollTop;
          }
        }
      } else {
        markProgrammaticScroll();
        virtualizer.scrollToIndex(displayItems.length - 1, { align: "end" });
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [displayItems, scrollBottomTick, virtualizer, markProgrammaticScroll]);

  // 内容折叠回缩到可视底部阈值内时自动恢复吸底状态，隐藏多余的「回到底部」悬浮按钮
  useEffect(() => {
    if (outerStickRef.current || windowMeta?.hasMoreAfter) return;
    const raf = window.requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el || outerStickRef.current) return;
      if (isNearBottom(el, 48)) {
        outerStickRef.current = true;
        setShowScrollBottom(false);
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [totalVirtualSize, displayItems.length, windowMeta?.hasMoreAfter]);

  const handleLoadOlder = useCallback(async () => {
    if (!activeSessionId || !hasMoreBefore || loadingOlder) return;
    const el = scrollRef.current;
    if (el) {
      pendingAnchorRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        firstMsgId: displayItems[0]?.id,
        prevLength: displayItems.length
      };
    }
    outerStickRef.current = false;
    setShowScrollBottom(true);
    const res = await loadOlderMessages(activeSessionId);
    if (res.loaded === 0 && pendingAnchorRef.current) {
      pendingAnchorRef.current = null;
    }
  }, [activeSessionId, hasMoreBefore, loadingOlder, displayItems, loadOlderMessages]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const wasProgrammatic = outerProgrammaticRef.current;
    const nextFollow = computeNextAutoFollowState({
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      currentFollow: outerStickRef.current,
      prevScrollTop: outerLastScrollTopRef.current,
      thresholdPx: 48,
      isProgrammatic: wasProgrammatic
    });
    outerProgrammaticRef.current = false;
    clearProgrammaticScrollTimer();
    outerLastScrollTopRef.current = el.scrollTop;
    if (nextFollow !== outerStickRef.current) {
      outerStickRef.current = nextFollow;
      setShowScrollBottom(!nextFollow);
    }
    if (
      !wasProgrammatic &&
      el.scrollTop <= 32 &&
      !outerStickRef.current &&
      hasMoreBefore &&
      !loadingOlder
    ) {
      void handleLoadOlder();
    }
  };

  const handleOuterWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < 0) {
      const el = scrollRef.current;
      if (!el || !canPauseAutoFollowOnUpwardWheel(el, 48)) return;
      virtualizer.cancelScroll();
      outerProgrammaticRef.current = false;
      clearProgrammaticScrollTimer();
      if (outerStickRef.current) {
        outerStickRef.current = false;
        setShowScrollBottom(true);
      }
    }
  };

  const scrollToBottom = async () => {
    if (activeSessionId && windowMeta?.hasMoreAfter) {
      await loadLatestMessagesWindow(activeSessionId);
    }
    outerStickRef.current = true;
    const el = scrollRef.current;
    const latestMsgs = activeSessionId
      ? (useDesktopStore.getState().messagesBySession[activeSessionId] ?? messages)
      : messages;
    const latestLen = groupMessagesIntoTurnItems(latestMsgs, {
      isSessionRunning: Boolean(activeSession?.isRunning)
    }).length;
    if (latestLen > 0) {
      if (!el || !isNearBottom(el, 2)) {
        markProgrammaticScroll();
      }
      virtualizer.scrollToIndex(latestLen - 1, { align: "end" });
    }
    setShowScrollBottom(false);
    setScrollBottomTick((n) => n + 1);
  };

  const composerNode = (
    <ComposerBox
      mode="chat"
      showEnvBar={false}
      textareaRef={composerTextareaRef}
      placeholder={getWelcomePlaceholder("chat", welcomeLocale)}
      onSubmitted={() => {
        outerStickRef.current = true;
        setShowScrollBottom(false);
        setScrollBottomTick((n) => n + 1);
      }}
    />
  );

  const sideChatDrawerNode = sideChatDrawerOpen ? (
    <aside
      data-testid="chat-mode-sidechat-drawer"
      className="flex h-full w-80 shrink-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-canvas)] lg:w-96"
    >
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3 text-[12px]">
        <span className="font-semibold text-[var(--text-primary)]">
          {t("ccs.chat.sideAskTitle")}
        </span>
        <button
          type="button"
          onClick={() => setSideChatDrawerOpen(false)}
          aria-label={t("ccs.chat.closeSideChat")}
          title={t("ccs.chat.closeSideChat")}
          className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="min-h-0 flex-1">
        <React.Suspense fallback={null}>
          <SideChatPane />
        </React.Suspense>
      </div>
    </aside>
  ) : null;

  const isChatMultiSplit = Boolean(
    chatMaximizedPane || (chatPaneLayout && collectPanes(chatPaneLayout).length > 1)
  );
  if (isChatMultiSplit) {
    return (
      <div className="relative flex h-full w-full overflow-hidden bg-[var(--bg-canvas)]">
        <ChatSplitWorkspace />
        {sideChatDrawerNode}
      </div>
    );
  }

  const isVerticalSplit = splitCompareSide === "top" || splitCompareSide === "bottom";
  const compareFirst = splitCompareSide === "left" || splitCompareSide === "top";
  const splitBorderClass =
    splitCompareSide === "left"
      ? "border-r"
      : splitCompareSide === "top"
        ? "border-b"
        : splitCompareSide === "bottom"
          ? "border-t"
          : "border-l";

  const splitComparePane = splitSessionId ? (
    <div
      data-testid="chat-mode-split-compare"
      className={`flex min-h-0 min-w-0 flex-1 flex-col ${splitBorderClass} border-[var(--border-subtle)] bg-[var(--bg-canvas)]`}
    >
      <ChatThreadPane
        sessionId={splitSessionId}
        isSplitCompare
        findScopeId={`chat-compare:${splitSessionId}`}
        isPrimaryFindPane={false}
        onCloseSplit={() => setSplitSessionId(null)}
      />
    </div>
  ) : null;

  const planBannerNode = permissionMode === "plan" ? (
    <div
      data-testid="chat-mode-plan-banner"
      className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] px-4 py-2 text-[12px]"
    >
      <div className="flex items-center gap-2 text-[var(--status-warn)]">
        <Lock className="h-3.5 w-3.5 shrink-0" />
        <span className="font-semibold">{translate(locale, "planBannerTitle")}</span>
        <span className="hidden text-[var(--text-secondary)] md:inline">
          — {translate(locale, "planBannerDesc")}
        </span>
      </div>
      <button
        type="button"
        onClick={() => void setPermissionMode("default")}
        className="shrink-0 rounded-md border border-[var(--status-warn)]/40 bg-[var(--bg-surface)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
      >
        {t("ccs.chat.exitPlan")}
      </button>
    </div>
  ) : null;

  // 空状态：居中简洁欢迎标题与输入框
  if (messages.length === 0) {
    const emptyPrimaryNode = (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
        {planBannerNode}
        <div className="min-h-0 flex-1 overflow-y-auto px-6">
          <div className="flex min-h-full w-full flex-col items-center justify-center py-10">
            <div className={`flex w-full ${widthClass} flex-col items-center`}>
              <div data-testid="welcome-brand-logo" className="mb-3.5 flex items-center justify-center text-[var(--text-primary)]">
                <EquaxisMark className="h-10 w-10" />
              </div>

              <h1 className="font-display-equaxis mb-7 text-center text-[32px] font-semibold tracking-tight text-[var(--text-primary)] sm:text-[36px]">
                {welcomeTitle}
              </h1>

              <TodoProgressDock sessionId={activeSessionId} widthClass="w-full" className="mb-2" />
              {composerNode}
            </div>
          </div>
        </div>
      </div>
    );
    return (
      <div className="relative flex h-full w-full overflow-hidden bg-[var(--bg-canvas)]">
        <div
          data-workspace-drop-root="true"
          className={`flex min-h-0 min-w-0 flex-1 overflow-hidden ${
            splitSessionId && isVerticalSplit ? "flex-col" : "flex-row"
          }`}
        >
          {compareFirst ? (
            <>
              {splitComparePane}
              {emptyPrimaryNode}
            </>
          ) : (
            <>
              {emptyPrimaryNode}
              {splitComparePane}
            </>
          )}
        </div>
        {sideChatDrawerNode}
      </div>
    );
  }

  // 对话流视图
  return (
    <div
      data-workspace-drop-root="true"
      className="relative flex h-full w-full overflow-hidden bg-[var(--bg-canvas)]"
    >
      <div
        className={`flex min-h-0 min-w-0 flex-1 overflow-hidden ${
          splitSessionId && isVerticalSplit ? "flex-col" : "flex-row"
        }`}
      >
        {compareFirst && splitComparePane}
        <div
          ref={paneRootRef}
          data-chat-find-scope="true"
          onFocusCapture={find.markScopeActive}
          onPointerDownCapture={find.markScopeActive}
          className="relative flex min-h-0 min-w-0 flex-1 flex-col"
        >
          {planBannerNode}
          <div className="relative flex min-h-0 flex-1 flex-col">
            <ChatFindBar {...find.barProps} />
            <ChatHistory
              ref={scrollRef}
              aria-label={t("chatTools.chatHistory")}
              data-testid="chat-mode-scroll"
              onScroll={handleScroll}
              onWheel={handleOuterWheel}
              onPointerDown={() => {
                virtualizer.cancelScroll();
                outerProgrammaticRef.current = false;
              }}
              onContextMenu={contextMenu.handleContextMenu}
              className="min-h-0 flex-1 overflow-y-auto px-6 [overflow-anchor:none] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-primary)]"
            >
        <LoadOlderMessagesBanner
          windowMeta={windowMeta}
          locale={locale}
          widthClass={widthClass}
          onLoadOlder={() => void handleLoadOlder()}
        />
        <ChatFileResolveContext.Provider value={sessionToolPaths}>
        <div
          style={{
            height: `${totalVirtualSize}px`,
            width: "100%",
            position: "relative"
          }}
        >
          {virtualizer.getVirtualItems().map((vRow) => {
            const item = displayItems[vRow.index];
            if (!item) return null;
            const rowMsg = item.kind === "assistant_turn" ? item.group.lastMessage : item.message;
            const turnGroup = item.kind === "assistant_turn" ? item.group : undefined;
            const hitMsgs = item.kind === "assistant_turn" ? item.group.messages : [item.message];
            const hasHit = Boolean(find.highlightQuery && findMatchesInMessages(hitMsgs, find.highlightQuery).length > 0);
            const activeHitId = find.activeHit?.messageId ?? null;
            const isActiveHit = Boolean(
              find.activeHit &&
                (item.kind === "assistant_turn"
                  ? item.group.memberMessageIds.includes(find.activeHit.messageId)
                  : find.activeHit.messageId === item.message.id)
            );
            const currentModelLabel = getDisplayItemModelLabel(item);
            const prevModelLabel = currentModelLabel
              ? findPreviousAssistantModelLabel(displayItems, vRow.index)
              : undefined;
            const sameModelAsPrevious = Boolean(
              currentModelLabel && prevModelLabel && currentModelLabel === prevModelLabel
            );
            const isLatest = vRow.index === displayItems.length - 1;
            return (
              <div
                key={item.id}
                data-index={vRow.index}
                ref={virtualizer.measureElement}
                className={vRow.index < displayItems.length - 1 ? "pb-5" : undefined}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${vRow.start}px)`
                }}
              >
                <ChatMessageItem
                  message={rowMsg}
                  turnGroup={turnGroup}
                  locale={locale}
                  widthClass={widthClass}
                  defaultView={defaultTranscriptView}
                  verbosity={verbosity}
                  userAvatar={userAvatar}
                  highlightQuery={hasHit ? find.highlightQuery : ""}
                  isActiveFindMatch={isActiveHit}
                  activeHitMessageId={isActiveHit ? activeHitId : null}
                  activeFindSection={isActiveHit ? find.activeHit?.section ?? null : null}
                  onExecuteAuto={handlePlanAuto}
                  onExecuteStep={handlePlanStep}
                  onRefinePlan={handleRefinePlan}
                  isPinned={pinnedMessageSet.has(turnGroup ? turnGroup.id : rowMsg.id)}
                  isLatest={isLatest}
                  sameModelAsPrevious={sameModelAsPrevious}
                  isSessionRunning={Boolean(activeSession?.isRunning)}
                  isEditing={editingMessageId === rowMsg.id}
                  submittingEdit={submittingEdit}
                  onStartEdit={handleStartEdit}
                  onCancelEdit={handleCancelEdit}
                  onSubmitEdit={handleSubmitEdit}
                  onRetry={handleRetryMessage}
                  onFork={handleForkMessage}
                  onTogglePin={handleTogglePinMessage}
                />
              </div>
            );
          })}
        </div>
        </ChatFileResolveContext.Provider>
            </ChatHistory>

            {showScrollBottom && (
              <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center">
                <button
                  type="button"
                  onClick={() => void scrollToBottom()}
                  style={{ boxShadow: "var(--shadow-popover)" }}
                  className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3.5 py-1.5 text-[12px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-surface)]"
                >
                  <ArrowDown className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                  <span>{t("ccs.chat.jumpBottom")}</span>
                </button>
              </div>
            )}
          </div>

      {(Boolean(activeSession?.isRunning) || isActiveAborting) && (
        <div className="shrink-0 px-6 pb-2">
          <AgentActivityBar
            isRunning={Boolean(activeSession?.isRunning)}
            isStopping={isActiveAborting}
            messages={messages}
            locale={locale}
            widthClass={widthClass}
            onAbort={() => void abortAgent()}
          />
        </div>
      )}

      <InlineApprovalsBar
        approvals={activeApprovals}
        sessionApprovalRules={sessionApprovalRules}
        locale={locale}
        widthClass={widthClass}
        onResolveApproval={resolveApproval}
        onRevokeSessionRule={revokeSessionApprovalRule}
      />

      <div className="shrink-0 bg-gradient-to-t from-[var(--bg-canvas)] via-[var(--bg-canvas)] to-transparent px-6 pt-2 pb-3">
        <TodoProgressDock sessionId={activeSessionId} widthClass={widthClass} className="mb-2" />
        {composerNode}
      </div>

      <ChatSelectionPopover
        containerRef={scrollRef}
        locale={locale}
        onQuote={handleQuoteSelection}
        onSideAsk={(selected) => openSideChatWithQuote(selected)}
      />
      <ChatContextMenu
        state={contextMenu.menuState}
        locale={locale}
        isRunning={Boolean(activeSession?.isRunning)}
        onClose={contextMenu.closeMenu}
        fileActions={chatFileMenuActions}
        actions={{
          onCopy: (text) => {
            if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
              void navigator.clipboard.writeText(text).catch(() => undefined);
            }
          },
          onSideAsk: (selected) => openSideChatWithQuote(selected),
          onPlanSelection: (selected) => void handlePlanFromSelection(selected),
          onCompact: () => void compactSession(),
          onLearn: () =>
            void sendPrompt("/learn", [], {
              promptPrefix: wrapPromptInstruction(t("ccs.composer.learnPromptTemplate"))
            }),
          onGrillMe: () =>
            void sendPrompt("/grill-me", [], {
              promptPrefix: wrapPromptInstruction(t("ccs.composer.grillMePromptTemplate"))
            })
        }}
      />
      </div>

      {!compareFirst && splitComparePane}
      </div>

      {sideChatDrawerNode}
    </div>
  );
};
export default ChatModeView;
