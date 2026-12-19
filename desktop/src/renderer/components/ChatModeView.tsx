import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown } from "lucide-react";
import type { ChatMessage, DefaultTranscriptView, VerbosityMode } from "@shared/protocol";
import { useIsSessionAborting } from "../lib/abort-state";
import { collectSessionToolFilePaths } from "../lib/chat-file-links";
import { findMatchesInMessages, type ChatFindSection } from "../lib/chat-find";
import {
  buildMessageIndexToDisplayIndex,
  findPreviousAssistantModelLabel,
  getDisplayItemModelLabel,
  groupMessagesIntoTurnItems,
  type AssistantTurnGroup
} from "../lib/chat-turn-groups";
import { normalizeLocale, type Locale, useT } from "../lib/i18n";
import { canPauseAutoFollowOnUpwardWheel, isNearBottom } from "../lib/scroll-follow";
import { collectPanes } from "../lib/split-layout";
import { useDayPeriod } from "../lib/useDayPeriod";
import { createFallbackGreetingSeed, getWelcomePlaceholder, pickSessionWelcomeGreeting } from "../lib/welcome-copy";
import { filterApprovalsForSession } from "../store/slices/session-helpers";
import { getTranscriptWidthClass, useDesktopStore } from "../store/useDesktopStore";
import { AgentActivityBar } from "./AgentActivityBar";
import { ChatFileResolveContext } from "./ChatMarkdownContent";
import { ComposerBox, MessageAttachmentsList } from "./ComposerBox";
import { EquaxisMark } from "./EquaxisMark";
import { TodoProgressDock } from "./TodoProgressDock";
import { ChatContextMenu, ChatHistory, useChatContextMenu } from "./chat/ChatContextMenu";
import { ChatFindBar, useChatFindController } from "./chat/ChatFindBar";
import { InlineApprovalsBar } from "./chat/ChatMessageShared";
import { ChatModeAssistantSingleRow, ChatModeAssistantTurnRow } from "./chat/ChatModeAssistantRow";
import {
  ChatModePlanBanner,
  ChatModeSideChatDrawer,
  ChatModeSplitComparePane,
  resolveSplitCompareGeometry
} from "./chat/ChatModeChrome";
import { ChatModeSystemMessageRow, ChatModeUserMessageRow } from "./chat/ChatModeUserAndSystemRow";
import { ChatSelectionPopover } from "./chat/ChatSelectionPopover";
import { LoadOlderMessagesBanner } from "./chat/LoadOlderMessagesBanner";
import { useChatModeMessageActions } from "./chat/useChatModeMessageActions";
import { useChatModeVirtualScroll } from "./chat/useChatModeVirtualScroll";
import { ChatSplitWorkspace } from "./workspace/ChatSplitWorkspace";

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
  if (message.role === "system") {
    return (
      <ChatModeSystemMessageRow
        message={message}
        locale={locale}
        widthClass={widthClass}
        highlightQuery={highlightQuery}
        isActiveFindMatch={isActiveFindMatch}
      />
    );
  }

  if (message.role === "user") {
    return (
      <ChatModeUserMessageRow
        message={message}
        locale={locale}
        widthClass={widthClass}
        userAvatar={userAvatar}
        highlightQuery={highlightQuery}
        isActiveFindMatch={isActiveFindMatch}
        isSessionRunning={isSessionRunning}
        isEditing={isEditing}
        submittingEdit={submittingEdit}
        attachmentsSlot={<MessageAttachmentsList attachments={message.attachments} />}
        onStartEdit={onStartEdit}
        onCancelEdit={onCancelEdit}
        onSubmitEdit={onSubmitEdit}
        onRetry={onRetry}
        onFork={onFork}
      />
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

  return (
    <ChatModeAssistantSingleRow
      message={message}
      locale={locale}
      widthClass={widthClass}
      defaultView={defaultView}
      verbosity={verbosity}
      highlightQuery={highlightQuery}
      isActiveFindMatch={isActiveFindMatch}
      activeFindSection={activeFindSection}
      isPinned={isPinned}
      isLatest={isLatest}
      sameModelAsPrevious={sameModelAsPrevious}
      isSessionRunning={isSessionRunning}
      onExecuteAuto={onExecuteAuto}
      onExecuteStep={onExecuteStep}
      onRefinePlan={onRefinePlan}
      onFork={onFork}
      onTogglePin={onTogglePin}
    />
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
  const paneRootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contextMenu = useChatContextMenu(scrollRef);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const pinnedMessageSet = useMemo(
    () => new Set(activeSessionId ? sessionMeta[activeSessionId]?.pinnedMessageIds ?? [] : []),
    [activeSessionId, sessionMeta]
  );
  const outerStickRef = useRef(true);
  const outerProgrammaticRef = useRef(false);
  const programmaticResetRafRef = useRef<number | null>(null);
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

  const messages = useMemo(
    () => (activeSessionId ? messagesBySession[activeSessionId] ?? [] : []),
    [activeSessionId, messagesBySession]
  );
  const sessionToolPaths = useMemo(() => collectSessionToolFilePaths(messages, cwd), [messages, cwd]);
  const displayItems = useMemo(
    () => groupMessagesIntoTurnItems(messages, { isSessionRunning: Boolean(activeSession?.isRunning) }),
    [messages, activeSession?.isRunning]
  );
  const messageIndexToDisplayIndex = useMemo(
    () => buildMessageIndexToDisplayIndex(displayItems),
    [displayItems]
  );
  const windowMeta = activeSessionId ? messageWindowBySession?.[activeSessionId] : undefined;
  const hasMoreBefore = Boolean(windowMeta && (windowMeta.hasMoreBefore || windowMeta.windowStart > 0));
  const loadingOlder = Boolean(windowMeta?.loadingOlder);

  const actions = useChatModeMessageActions({
    activeSessionId,
    messages,
    t,
    composerTextareaRef,
    setPermissionMode,
    sendPrompt,
    setComposerDraft,
    setComposerAttachments,
    compactSession,
    openSideChatWithQuote,
    forkSessionAtMessage,
    rewindAndResendMessage,
    togglePinMessage
  });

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

  const { handleLoadOlder, handleScroll, scrollToBottom } = useChatModeVirtualScroll({
    activeSessionId,
    isSessionRunning: Boolean(activeSession?.isRunning),
    messages,
    displayItems,
    hasMoreBefore,
    hasMoreAfter: Boolean(windowMeta?.hasMoreAfter),
    loadingOlder,
    scrollRef,
    outerStickRef,
    outerProgrammaticRef,
    scrollBottomTick,
    virtualizer,
    clearProgrammaticScrollTimer,
    markProgrammaticScroll,
    setShowScrollBottom,
    setScrollBottomTick,
    loadOlderMessages,
    loadLatestMessagesWindow
  });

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

  const sideChatDrawerNode = (
    <ChatModeSideChatDrawer
      open={sideChatDrawerOpen}
      locale={locale}
      onClose={() => setSideChatDrawerOpen(false)}
    />
  );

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

  const { isVerticalSplit, compareFirst, splitBorderClass } = resolveSplitCompareGeometry(splitCompareSide);
  const splitComparePane = (
    <ChatModeSplitComparePane
      splitSessionId={splitSessionId}
      splitBorderClass={splitBorderClass}
      onCloseSplit={() => setSplitSessionId(null)}
    />
  );
  const planBannerNode = (
    <ChatModePlanBanner
      permissionMode={permissionMode}
      locale={locale}
      onExitPlan={() => void setPermissionMode("default")}
    />
  );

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
                <div style={{ height: `${totalVirtualSize}px`, width: "100%", position: "relative" }}>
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
                          onExecuteAuto={actions.handlePlanAuto}
                          onExecuteStep={actions.handlePlanStep}
                          onRefinePlan={actions.handleRefinePlan}
                          isPinned={pinnedMessageSet.has(turnGroup ? turnGroup.id : rowMsg.id)}
                          isLatest={isLatest}
                          sameModelAsPrevious={sameModelAsPrevious}
                          isSessionRunning={Boolean(activeSession?.isRunning)}
                          isEditing={actions.editingMessageId === rowMsg.id}
                          submittingEdit={actions.submittingEdit}
                          onStartEdit={actions.handleStartEdit}
                          onCancelEdit={actions.handleCancelEdit}
                          onSubmitEdit={actions.handleSubmitEdit}
                          onRetry={actions.handleRetryMessage}
                          onFork={actions.handleForkMessage}
                          onTogglePin={actions.handleTogglePinMessage}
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
            onQuote={actions.handleQuoteSelection}
            onSideAsk={(selected) => openSideChatWithQuote(selected)}
          />
          <ChatContextMenu
            state={contextMenu.menuState}
            locale={locale}
            isRunning={Boolean(activeSession?.isRunning)}
            onClose={contextMenu.closeMenu}
            fileActions={actions.chatFileMenuActions}
            actions={actions.contextMenuActions}
          />
        </div>

        {!compareFirst && splitComparePane}
      </div>

      {sideChatDrawerNode}
    </div>
  );
};
export default ChatModeView;
