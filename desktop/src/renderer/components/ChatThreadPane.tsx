import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, Flame, Lock, Pin, ShieldAlert, X } from "lucide-react";
import { wrapPromptInstruction } from "@shared/prompt-instruction";
import { resolveSessionDisplayTitle } from "@shared/session-naming";
import { useIsSessionAborting } from "../lib/abort-state";
import { collectSessionToolFilePaths } from "../lib/chat-file-links";
import { findMatchesInMessages } from "../lib/chat-find";
import {
  buildMessageIndexToDisplayIndex,
  extractCompletedAskUserItems,
  groupMessagesIntoTurnItems
} from "../lib/chat-turn-groups";
import { translate, useT } from "../lib/i18n";
import { sanitizeAssistantMessageText } from "../lib/sanitize-leaked-tool-xml";
import {
  canPauseAutoFollowOnUpwardWheel,
  isNearBottom
} from "../lib/scroll-follow";
import { useDayPeriod } from "../lib/useDayPeriod";
import { createFallbackGreetingSeed, pickSessionWelcomeGreeting } from "../lib/welcome-copy";
import { findReturnMainSession, isSwarmWorkerSession, parseSwarmWorkerSession } from "../lib/swarm-sessions";
import { getTranscriptWidthClass, useDesktopStore } from "../store/useDesktopStore";
import { runInlineMessageEditSubmit } from "../store/slices/session-helpers";
import { AgentActivityBar } from "./AgentActivityBar";
import { ChatApprovalsBar } from "./ChatApprovalsBar";
import { ChatFileResolveContext, ChatMarkdownContent } from "./ChatMarkdownContent";
import { ComposerBox, MessageAttachmentsList } from "./ComposerBox";
import { EquaxisMark } from "./EquaxisMark";
import { NerdChevronIcon } from "./NerdIcons";
import { PlanConfirmationCard } from "./PlanConfirmationCard";
import { AskUserSummaryCard } from "./chat/AskUserSummaryCard";
import { ChatContextMenu, ChatHistory, useChatContextMenu } from "./chat/ChatContextMenu";
import { buildDefaultChatFileMenuActions } from "./chat/ChatFileContextMenu";
import { ChatFindBar, useChatFindController } from "./chat/ChatFindBar";
import { AssistantMessageActionBar } from "./chat/ChatMessageActionBar";
import {
  AssistantTurnMessageRow,
  SystemAndUserMessageRow,
  type ChatMessageRowProps
} from "./chat/ChatMessageRow";
import {
  CopyMessageButton,
  SharedThinkingFold,
  SharedToolCard
} from "./chat/ChatMessageShared";
import { ChatSelectionPopover } from "./chat/ChatSelectionPopover";
import { LoadOlderMessagesBanner } from "./chat/LoadOlderMessagesBanner";
import { useChatPlanActions } from "./chat/useChatPlanActions";
import { useChatScrollFollow } from "./chat/useChatScrollFollow";
import {
  isSwarmToolName,
  SwarmMessageActionBanner,
  SwarmWorkerSessionBanner
} from "./swarm/SwarmLaunchCard";
import { TodoProgressDock } from "./TodoProgressDock";

let lastVisitedMainSessionId: string | null = null;

export interface ChatThreadPaneProps {
  sessionId?: string;
  isSplitCompare?: boolean;
  isWorkspaceTile?: boolean;
  composerMode?: "code" | "chat";
  findScopeId?: string;
  isPrimaryFindPane?: boolean;
  onCloseSplit?: () => void;
}
export const MessageRow: React.FC<ChatMessageRowProps> = React.memo(({
  message,
  turnGroup,
  verbosity,
  widthClass,
  defaultView,
  userAvatar,
  highlightQuery = "",
  isActiveFindMatch = false,
  activeHitMessageId = null,
  activeFindSection = null,
  onExecuteAuto,
  onExecuteStep,
  onExecuteSwarm,
  onRefinePlan,
  isPinned = false,
  isSessionRunning = false,
  isReadOnly = false,
  isEditing = false,
  submittingEdit = false,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onRetry,
  onFork,
  onTogglePin
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const t = useT(locale);
  const [summaryExpanded, setSummaryExpanded] = useState(false);

  if (message.role === "system" || message.role === "user") {
    return (
      <SystemAndUserMessageRow
        message={message}
        widthClass={widthClass}
        userAvatar={userAvatar}
        highlightQuery={highlightQuery}
        isActiveFindMatch={isActiveFindMatch}
        isSessionRunning={isSessionRunning}
        isReadOnly={isReadOnly}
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
      <AssistantTurnMessageRow
        turnGroup={turnGroup}
        verbosity={verbosity}
        widthClass={widthClass}
        defaultView={defaultView}
        highlightQuery={highlightQuery}
        isActiveFindMatch={isActiveFindMatch}
        activeHitMessageId={activeHitMessageId}
        activeFindSection={activeFindSection}
        isPinned={isPinned}
        isSessionRunning={isSessionRunning}
        isReadOnly={isReadOnly}
        submittingEdit={submittingEdit}
        onExecuteAuto={onExecuteAuto}
        onExecuteStep={onExecuteStep}
        onExecuteSwarm={onExecuteSwarm}
        onRefinePlan={onRefinePlan}
        onFork={onFork}
        onTogglePin={onTogglePin}
      />
    );
  }

  const hasThinking = Boolean(message.thinking);
  const toolCount = message.tools?.length ?? 0;
  const displayText = sanitizeAssistantMessageText(message);
  const askUserItems = extractCompletedAskUserItems([message]);
  const hasErrorTool = Boolean(message.tools?.some((tool) => tool.status === "error"));
  const collapseDetails = verbosity === "summary" && !summaryExpanded && !hasErrorTool;
  const collapsedParts = [
    hasThinking ? t("ccs.chat.summaryCollapsedThinking") : "",
    toolCount > 0 ? t("ccs.chat.summaryCollapsedTools", { count: toolCount }) : ""
  ]
    .filter(Boolean)
    .join(t("ccs.chat.summaryCollapsedJoin"));

  return (
    <div
      data-find-active={isActiveFindMatch ? "true" : undefined}
      data-chat-message-root="true"
      className={`group mx-auto w-full ${widthClass} py-3.5 ${
        isActiveFindMatch ? "rounded-xl ring-1 ring-[var(--accent-primary)]/40" : ""
      }`}
    >
      {/* 无外框直接排印在画布上的助手回复流 */}
      <div className="mb-2.5 flex items-center justify-between text-[11.5px] text-[var(--text-muted)]">
        <div className="flex items-center gap-2">
          <EquaxisMark className="h-4.5 w-4.5 shrink-0" thinking={Boolean(message.streaming)} />
          <span className="font-semibold text-[var(--text-primary)]">Equaxis</span>
          {message.modelLabel && (
            <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
              · {message.modelLabel}
            </span>
          )}
          {isPinned && (
            <span className="inline-flex items-center gap-1 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
              <Pin className="h-2.5 w-2.5" />
              {t("ccs.chat.pinnedBadge")}
            </span>
          )}
          {!message.streaming && message.aborted && (
            <span
              data-testid="assistant-aborted-badge"
              className="rounded-md border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-warn)]"
            >
              {translate(locale, "messageAborted")}
            </span>
          )}
          {message.streaming && (
            <span className="inline-flex items-center gap-1.5 text-[10.5px] font-medium text-[var(--status-ok)]">
              <span className="animate-equaxis-pulse h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
              {message.tools?.some((tool) => tool.status === "running")
                ? t("ccs.chat.runningTool")
                : displayText.trim().length > 0
                  ? t("ccs.chat.generatingLabel")
                  : (message.thinking ?? "").trim().length > 0 && toolCount === 0
                    ? t("ccs.chat.thinkingLabel")
                    : t("ccs.chat.generatingLabel")}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <CopyMessageButton text={displayText} locale={locale} />
          <span className="tabular-nums font-mono text-[10px]">
            {new Date(message.timestamp).toLocaleTimeString([], {
              hour: "2-digit",
              minute: "2-digit",
              second: "2-digit"
            })}
          </span>
        </div>
      </div>

      {collapseDetails && (hasThinking || toolCount > 0) ? (
        <>
          {toolCount > 0 && displayText && (
            <div className="mb-2.5">
              <ChatMarkdownContent
                text={displayText}
                highlightQuery={highlightQuery}
                isActiveFindMatch={isActiveFindMatch && activeFindSection === "text"}
              />
            </div>
          )}
          <button
            type="button"
            onClick={() => setSummaryExpanded(true)}
            className="mb-2.5 inline-flex items-center gap-2 rounded-lg bg-[var(--bg-surface)]/80 px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <NerdChevronIcon direction="right" className="h-3 w-3 text-[var(--accent-primary)]" />
            <span>{t("ccs.chat.summaryCollapsedPrefix", { parts: collapsedParts })}</span>
          </button>
          {toolCount === 0 && displayText && (
            <ChatMarkdownContent
              text={displayText}
              highlightQuery={highlightQuery}
              isActiveFindMatch={isActiveFindMatch && activeFindSection === "text"}
            />
          )}
        </>
      ) : (
        <>
          {verbosity === "summary" && summaryExpanded && (hasThinking || toolCount > 0) && (
            <button
              type="button"
              onClick={() => setSummaryExpanded(false)}
              className="mb-2 inline-flex items-center gap-1 text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <NerdChevronIcon direction="down" className="h-3 w-3" />
              {t("ccs.chat.summaryCollapseDetails")}
            </button>
          )}

          {message.thinking && (
            <SharedThinkingFold
              thinking={message.thinking}
              streaming={message.streaming}
              verbosity={verbosity}
              defaultView={defaultView}
              highlightQuery={highlightQuery}
              isActiveFindHit={isActiveFindMatch && activeFindSection === "thinking"}
            />
          )}

          {displayText && (
            <div className={toolCount > 0 ? "mb-2.5" : undefined}>
              <ChatMarkdownContent
                text={displayText}
                highlightQuery={highlightQuery}
                isActiveFindMatch={isActiveFindMatch && activeFindSection === "text"}
              />
            </div>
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
        </>
      )}

      {message.tools?.some((tool) => isSwarmToolName(tool.name)) && (
        <SwarmMessageActionBanner tools={message.tools} locale={locale} />
      )}

      <AskUserSummaryCard items={askUserItems} locale={locale} />

      {/* Interactive Plan Confirmation Card */}
      {message.planPending && !message.streaming && (
        <PlanConfirmationCard
          locale={locale}
          onExecuteAuto={onExecuteAuto}
          onExecuteStep={onExecuteStep}
          onExecuteSwarm={onExecuteSwarm}
          onRefinePlan={onRefinePlan}
        />
      )}

      {!message.streaming && (onFork || onTogglePin || displayText.trim().length > 0) && (
        <AssistantMessageActionBar
          usage={message.usage}
          timestamp={message.timestamp}
          copyText={displayText}
          locale={locale}
          pinned={isPinned}
          disabledActions={isReadOnly || isSessionRunning}
          onFork={onFork ? () => onFork(message.entryId ?? message.id) : undefined}
          onTogglePin={onTogglePin ? () => onTogglePin(message.id) : undefined}
        />
      )}
      <span className="hidden" aria-hidden="true" data-message-copy-value={displayText} />
    </div>
  );
});

export const ChatThreadPane: React.FC<ChatThreadPaneProps> = ({
  sessionId: sessionIdProp,
  isSplitCompare = false,
  isWorkspaceTile = false,
  composerMode = "code",
  findScopeId,
  isPrimaryFindPane,
  onCloseSplit
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const sessions = useDesktopStore((s) => s.sessions);
  const sessionMeta = useDesktopStore((s) => s.sessionMeta);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const messagesBySession = useDesktopStore((s) => s.messagesBySession);
  const messageWindowBySession = useDesktopStore((s) => s.messageWindowBySession);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const verbosity = useDesktopStore((s) => s.verbosity);
  const approvals = useDesktopStore((s) => s.approvals);
  const sessionApprovalRules = useDesktopStore((s) => s.sessionApprovalRules);
  const transcriptWidth = useDesktopStore((s) => s.settings.code.transcriptWidth);
  const defaultTranscriptView = useDesktopStore((s) => s.settings.code.defaultTranscriptView);
  const userAvatar = useDesktopStore((s) => s.settings.profile.avatar);
  const widthClass = getTranscriptWidthClass(transcriptWidth);

  const abortAgent = useDesktopStore((s) => s.abortAgent);
  const setPermissionMode = useDesktopStore((s) => s.setPermissionMode);
  const setSplitSessionId = useDesktopStore((s) => s.setSplitSessionId);
  const resolveApproval = useDesktopStore((s) => s.resolveApproval);
  const selectSession = useDesktopStore((s) => s.selectSession);
  const revokeSessionApprovalRule = useDesktopStore((s) => s.revokeSessionApprovalRule);
  const loadOlderMessages = useDesktopStore((s) => s.loadOlderMessages);
  const loadLatestMessagesWindow = useDesktopStore((s) => s.loadLatestMessagesWindow);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
  const compactSession = useDesktopStore((s) => s.compactSession);
  const setComposerAttachments = useDesktopStore((s) => s.setComposerAttachments);
  const openSideChatWithQuote = useDesktopStore((s) => s.openSideChatWithQuote);
  const forkSessionAtMessage = useDesktopStore((s) => s.forkSessionAtMessage);
  const rewindAndResendMessage = useDesktopStore((s) => s.rewindAndResendMessage);
  const togglePinMessage = useDesktopStore((s) => s.togglePinMessage);
  const t = useT(locale);

  const targetSessionId = sessionIdProp ?? activeSessionId;
  const draftTargetArg =
    targetSessionId && targetSessionId !== activeSessionId ? targetSessionId : undefined;
  const paneApprovals = useMemo(
    () =>
      approvals.filter((a) =>
        a.sessionId ? a.sessionId === targetSessionId : targetSessionId === activeSessionId
      ),
    [approvals, targetSessionId, activeSessionId]
  );
  const paneApprovalRules = targetSessionId === activeSessionId ? sessionApprovalRules : [];
  const windowMeta = targetSessionId ? messageWindowBySession?.[targetSessionId] : undefined;
  const hasMoreBefore = Boolean(
    windowMeta && (windowMeta.hasMoreBefore || windowMeta.windowStart > 0)
  );
  const loadingOlder = Boolean(windowMeta?.loadingOlder);
  const targetSession = sessions.find((s) => s.id === targetSessionId) ?? null;
  const isTargetAborting = useIsSessionAborting(targetSessionId);
  const parsedSwarmWorker = useMemo(() => parseSwarmWorkerSession(targetSession), [targetSession]);
  if (!isSplitCompare && targetSession && !isSwarmWorkerSession(targetSession)) {
    lastVisitedMainSessionId = targetSession.id;
  }
  const returnMainSession = useMemo(
    () =>
      parsedSwarmWorker
        ? findReturnMainSession(sessions, targetSession, lastVisitedMainSessionId)
        : null,
    [parsedSwarmWorker, sessions, targetSession]
  );
  const messages = useMemo(
    () => (targetSessionId ? messagesBySession[targetSessionId] ?? [] : []),
    [targetSessionId, messagesBySession]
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
    () => groupMessagesIntoTurnItems(messages, { isSessionRunning: Boolean(targetSession?.isRunning) }),
    [messages, targetSession?.isRunning]
  );
  const messageIndexToDisplayIndex = useMemo(
    () => buildMessageIndexToDisplayIndex(displayItems),
    [displayItems]
  );

  const paneRootRef = useRef<HTMLElement>(null);
  const scrollParentRef = useRef<HTMLDivElement>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [submittingEdit, setSubmittingEdit] = useState(false);
  const submittingEditRef = useRef(false);
  const editOpSeqRef = useRef(0);
  const generatedScopeId = useId();
  const contextMenu = useChatContextMenu(scrollParentRef);
  const pinnedMessageSet = useMemo(
    () => new Set(targetSessionId ? sessionMeta[targetSessionId]?.pinnedMessageIds ?? [] : []),
    [targetSessionId, sessionMeta]
  );
  const [stickToBottom, setStickToBottom] = useState(true);
  const [scrollBottomTick, setScrollBottomTick] = useState(0);
  const outerStickRef = useRef(true);
  const fallbackGreetingSeedRef = useRef(createFallbackGreetingSeed("code"));
  const dayPeriod = useDayPeriod();
  const welcomeTitle = useMemo(
    () =>
      pickSessionWelcomeGreeting({
        mode: "code",
        locale: locale === "en" ? "en" : "zh",
        sessionId: targetSessionId,
        fallbackSeed: fallbackGreetingSeedRef.current,
        period: dayPeriod
      }),
    [locale, targetSessionId, dayPeriod]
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

  const virtualizer = useVirtualizer({
    count: displayItems.length,
    getScrollElement: () => scrollParentRef.current,
    getItemKey: (index) => displayItems[index]?.id ?? index,
    estimateSize: () => 148,
    paddingStart: 16,
    paddingEnd: 16,
    overscan: 6
  });
  const totalVirtualSize = virtualizer.getTotalSize();

  const resolvedScopeId =
    findScopeId ??
    (isSplitCompare
      ? `code-split:${targetSessionId ?? generatedScopeId}`
      : isWorkspaceTile
        ? `tile:${targetSessionId ?? generatedScopeId}`
        : "code-primary");
  const resolvedIsPrimaryPane = isPrimaryFindPane ?? (!isSplitCompare && !isWorkspaceTile);

  const find = useChatFindController({
    scopeId: resolvedScopeId,
    isPrimaryPane: resolvedIsPrimaryPane,
    sessionId: targetSessionId,
    messages,
    paneRootRef,
    virtualizer,
    resolveScrollIndex: (messageIndex) => messageIndexToDisplayIndex.get(messageIndex) ?? messageIndex,
    onBeforeProgrammaticScroll: () => {
      outerStickRef.current = false;
      markProgrammaticScroll();
      setStickToBottom(false);
    }
  });

  useEffect(() => {
    setEditingMessageId(null);
  }, [targetSessionId]);

  const { handleLoadOlder, handleScroll } = useChatScrollFollow({
    targetSessionId,
    displayItems,
    totalVirtualSize,
    hasMoreBefore,
    loadingOlder,
    hasMoreAfter: Boolean(windowMeta?.hasMoreAfter),
    scrollParentRef,
    virtualizer,
    loadOlderMessages,
    outerStickRef,
    outerProgrammaticRef,
    outerLastScrollTopRef,
    pendingAnchorRef,
    scrollBottomTick,
    setStickToBottom,
    setScrollBottomTick,
    clearProgrammaticScrollTimer,
    markProgrammaticScroll
  });

  const handleOuterWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < 0) {
      const el = scrollParentRef.current;
      if (!el || !canPauseAutoFollowOnUpwardWheel(el, 48)) return;
      virtualizer.cancelScroll();
      outerProgrammaticRef.current = false;
      clearProgrammaticScrollTimer();
      if (outerStickRef.current) {
        outerStickRef.current = false;
        setStickToBottom(false);
      }
    }
  };

  const handleOuterPointerDown = () => {
    virtualizer.cancelScroll();
    outerProgrammaticRef.current = false;
    clearProgrammaticScrollTimer();
  };

  const enableOuterStick = useCallback(() => {
    outerStickRef.current = true;
    setStickToBottom(true);
    setScrollBottomTick((n) => n + 1);
  }, []);

  const handleJumpToBottom = useCallback(async () => {
    if (targetSessionId && windowMeta?.hasMoreAfter) {
      await loadLatestMessagesWindow(targetSessionId);
    }
    enableOuterStick();
    const el = scrollParentRef.current;
    const latestMsgs = targetSessionId
      ? (useDesktopStore.getState().messagesBySession[targetSessionId] ?? messages)
      : messages;
    const latestLen = groupMessagesIntoTurnItems(latestMsgs, {
      isSessionRunning: Boolean(targetSession?.isRunning)
    }).length;
    if (latestLen > 0) {
      if (!el || !isNearBottom(el, 2)) {
        markProgrammaticScroll();
      }
      virtualizer.scrollToIndex(latestLen - 1, { align: "end" });
    }
  }, [
    targetSessionId,
    targetSession?.isRunning,
    windowMeta?.hasMoreAfter,
    loadLatestMessagesWindow,
    enableOuterStick,
    markProgrammaticScroll,
    messages,
    virtualizer
  ]);

  const {
    handleExecuteAuto,
    handleExecuteStep,
    handleExecuteSwarm,
    handleQuoteSelection,
    handlePlanFromSelection,
    handleRefinePlan
  } = useChatPlanActions({
    draftTargetArg,
    composerTextareaRef,
    setPermissionMode,
    setComposerAttachments
  });

  const handleStartEdit = useCallback((msgId?: string) => {
    if (msgId) setEditingMessageId(msgId);
  }, []);

  const handleCancelEdit = useCallback(() => {
    setEditingMessageId(null);
  }, []);

  const handleSubmitEdit = useCallback(
    (nextText: string, msgId?: string) => {
      if (!targetSessionId || !msgId || submittingEditRef.current) return;
      const originSessionId = targetSessionId;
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
    [targetSessionId, rewindAndResendMessage]
  );

  const handleRetryMessage = useCallback(
    (msgId?: string, text?: string) => {
      if (!targetSessionId || !msgId || submittingEditRef.current) return;
      const targetMsg = messages.find((m) => m.id === msgId);
      const hasPayload = Boolean(
        text?.trim() ||
          targetMsg?.attachments?.length ||
          targetMsg?.reviewComments?.length ||
          targetMsg?.images?.length
      );
      if (!hasPayload) return;
      submittingEditRef.current = true;
      setSubmittingEdit(true);
      void rewindAndResendMessage(
        targetSessionId,
        msgId,
        text ?? targetMsg?.text ?? ""
      ).finally(() => {
        submittingEditRef.current = false;
        setSubmittingEdit(false);
      });
    },
    [targetSessionId, messages, rewindAndResendMessage]
  );

  const handleForkMessage = useCallback(
    (targetMsgId: string) => {
      if (!targetSessionId || submittingEditRef.current) return;
      submittingEditRef.current = true;
      setSubmittingEdit(true);
      void forkSessionAtMessage(targetSessionId, targetMsgId).finally(() => {
        submittingEditRef.current = false;
        setSubmittingEdit(false);
      });
    },
    [targetSessionId, forkSessionAtMessage]
  );

  const handleTogglePinMessage = useCallback(
    (targetMsgId: string) => {
      if (!targetSessionId) return;
      void togglePinMessage(targetSessionId, targetMsgId);
    },
    [targetSessionId, togglePinMessage]
  );

  const splitTitle = targetSession
    ? resolveSessionDisplayTitle(targetSession, sessionMeta[targetSession.id]?.customName)
    : t("ccs.chat.compareSession");

  return (
    <section
      ref={paneRootRef}
      data-chat-find-scope="true"
      onFocusCapture={find.markScopeActive}
      onPointerDownCapture={find.markScopeActive}
      className="relative flex min-h-0 flex-1 flex-col bg-[var(--bg-canvas)]"
    >
      {/* Split Compare Header Bar */}
      {isSplitCompare && !isWorkspaceTile && (
        <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3">
          <div className="flex min-w-0 items-center gap-2 text-[11.5px]">
            <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-medium text-[10px] text-[var(--accent-primary)]">
              {t("ccs.chat.compareTag")}
            </span>
            <span className="truncate font-medium text-[var(--text-primary)]">{splitTitle}</span>
            {targetSession?.branch && (
              <span className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                · {targetSession.branch}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => (onCloseSplit ? onCloseSplit() : setSplitSessionId(null))}
            aria-label={t("ccs.chat.closeCompare")}
            title={t("ccs.chat.closeCompare")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Swarm Worker 子会话防迷路返回条 */}
      {!isSplitCompare && parsedSwarmWorker && (
        <SwarmWorkerSessionBanner
          parsed={parsedSwarmWorker}
          returnTarget={returnMainSession}
          isZh={locale === "zh"}
          onReturnMain={(s) => void selectSession(s)}
        />
      )}

      {/* 权限护栏 / 高风险模式常驻提示条（plan / zen / bypass 窄视口同样保持可见退出按钮） */}
      {!isSplitCompare && (permissionMode === "plan" || permissionMode === "zen" || permissionMode === "bypass") && (() => {
        const isPlan = permissionMode === "plan";
        const isZen = permissionMode === "zen";
        const barTone = isPlan
          ? "border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)]"
          : "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)]";
        const textTone = isPlan ? "text-[var(--status-warn)]" : "text-[var(--status-danger)]";
        const btnBorder = isPlan
          ? "border-[var(--status-warn)]/40"
          : "border-[var(--status-danger)]/45";
        const bannerTitle = isPlan
          ? t("planBannerTitle")
          : isZen
            ? t("zenBannerTitle")
            : t("bypassBannerTitle");
        const bannerDesc = isPlan
          ? t("planBannerDesc")
          : isZen
            ? t("zenBannerDesc")
            : t("bypassBannerDesc");
        const exitLabel = isPlan
          ? t("ccs.chat.exitPlan")
          : isZen
            ? t("ccs.chat.exitZen")
            : t("ccs.chat.exitBypass");
        return (
          <div
            data-testid="permission-mode-banner"
            data-permission-mode={permissionMode}
            className={`flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5 text-[12px] sm:gap-3 sm:px-4 sm:py-2 ${barTone}`}
          >
            <div className={`flex min-w-0 flex-1 items-center gap-2 ${textTone}`}>
              {isPlan ? (
                <Lock className="h-3.5 w-3.5 shrink-0" />
              ) : isZen ? (
                <Flame className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className="min-w-0 truncate font-semibold">{bannerTitle}</span>
              <span className="hidden text-[var(--text-secondary)] md:inline">
                — {bannerDesc}
              </span>
            </div>
            <button
              type="button"
              data-testid="exit-permission-mode-btn"
              onClick={() => void setPermissionMode("default")}
              className={`shrink-0 whitespace-nowrap rounded-md border bg-[var(--bg-surface)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] ${btnBorder}`}
            >
              {exitLabel}
            </button>
          </div>
        );
      })()}

      {/* 滚区与页内搜栏、回到底部悬浮胶囊统一封装在独立 flex-1 容器内，物理隔绝与底部 Dock 的重叠 */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <ChatFindBar {...find.barProps} />
        <ChatHistory
          ref={scrollParentRef}
          aria-label={messages.length ? t("chatTools.chatHistory") : undefined}
          onScroll={handleScroll}
          onWheel={handleOuterWheel}
          onPointerDown={handleOuterPointerDown}
          onContextMenu={messages.length === 0 ? undefined : contextMenu.handleContextMenu}
          className="relative min-h-0 flex-1 overflow-y-auto px-4 [container-type:inline-size] [overflow-anchor:none] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-primary)]"
        >
        {messages.length === 0 ? (
            <div className={`mx-auto flex min-h-full ${widthClass} flex-col items-center justify-center py-8`}>
              <div data-testid="welcome-brand-logo" className="mb-3.5 flex items-center justify-center text-[var(--text-primary)]">
                <EquaxisMark className="h-10 w-10" />
              </div>

              <h1 className="font-display-equaxis mb-6 text-center text-[clamp(18px,4.5cqw,30px)] font-semibold leading-tight tracking-tight text-[var(--text-primary)]">
                {welcomeTitle}
              </h1>

              {/* Centered Equaxis Workbench Composer */}
              <TodoProgressDock
                sessionId={targetSessionId}
                widthClass="w-full"
                className="mb-2"
              />
              <ComposerBox
                sessionId={targetSessionId ?? undefined}
                mode={composerMode}
                showEnvBar={composerMode !== "chat"}
                textareaRef={composerTextareaRef}
                onSubmitted={enableOuterStick}
              />
            </div>
        ) : (
          <>
            <LoadOlderMessagesBanner
              windowMeta={windowMeta}
              isZh={locale === "zh"}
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
                return (
                  <div
                    key={item.id}
                    data-index={vRow.index}
                    ref={virtualizer.measureElement}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${vRow.start}px)`
                    }}
                  >
                    <MessageRow
                      message={rowMsg}
                      turnGroup={turnGroup}
                      verbosity={verbosity}
                      widthClass={widthClass}
                      defaultView={defaultTranscriptView}
                      userAvatar={userAvatar}
                      highlightQuery={hasHit ? find.highlightQuery : ""}
                      isActiveFindMatch={isActiveHit}
                      activeHitMessageId={isActiveHit ? activeHitId : null}
                      activeFindSection={isActiveHit ? find.activeHit?.section ?? null : null}
                      onExecuteAuto={handleExecuteAuto}
                      onExecuteStep={handleExecuteStep}
                      onExecuteSwarm={handleExecuteSwarm}
                      onRefinePlan={handleRefinePlan}
                      isPinned={pinnedMessageSet.has(turnGroup ? turnGroup.id : rowMsg.id)}
                      isSessionRunning={Boolean(targetSession?.isRunning)}
                      isReadOnly={false}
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
          </>
        )}
        </ChatHistory>

        {/* Jump to Bottom Floating Pill */}
        {!stickToBottom && messages.length > 0 && (
          <div className="pointer-events-none absolute right-5 bottom-2.5 z-20 flex justify-end">
            <button
              type="button"
              onClick={() => void handleJumpToBottom()}
              style={{ boxShadow: "var(--shadow-popover)" }}
              className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)]/92 px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] backdrop-blur-sm hover:border-[var(--accent-primary)]"
            >
              <ArrowDown className="h-3 w-3 text-[var(--accent-primary)]" />
              {translate(locale, "jumpBottom")}
            </button>
          </div>
        )}
      </div>

      {/* Live Agent Activity Bar */}
      {(Boolean(targetSession?.isRunning) || isTargetAborting) && (
        <div className="shrink-0 px-4 pb-2">
          <AgentActivityBar
            isRunning={Boolean(targetSession?.isRunning)}
            isStopping={isTargetAborting}
            messages={messages}
            locale={locale}
            widthClass={widthClass}
            onAbort={() => void abortAgent(targetSessionId ?? undefined)}
          />
        </div>
      )}

      {/* Inline Pending Approvals & Active Session Rules Bar */}
      {(paneApprovals.length > 0 || paneApprovalRules.length > 0) && (
        <ChatApprovalsBar
          approvals={paneApprovals}
          sessionApprovalRules={paneApprovalRules}
          locale={locale}
          widthClass={widthClass}
          onResolveApproval={resolveApproval}
          onRevokeSessionRule={revokeSessionApprovalRule}
        />
      )}

      {/* Docked Bottom Composer when Conversation is Active */}
      {messages.length > 0 && (
        <div className="shrink-0 bg-[var(--bg-canvas)] px-4 pb-3 pt-2">
          <TodoProgressDock
            sessionId={targetSessionId}
            widthClass={widthClass}
            className="mb-2"
          />
          <ComposerBox
            sessionId={targetSessionId ?? undefined}
            mode={composerMode}
            showEnvBar={composerMode !== "chat"}
            textareaRef={composerTextareaRef}
            onSubmitted={enableOuterStick}
          />
        </div>
      )}
      <ChatSelectionPopover
        containerRef={scrollParentRef}
        locale={locale}
        onQuote={handleQuoteSelection}
        onSideAsk={(selected) => openSideChatWithQuote(selected)}
      />
      <ChatContextMenu
        state={contextMenu.menuState}
        locale={locale}
        isRunning={Boolean(targetSession?.isRunning)}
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
          onCompact: () => void compactSession(draftTargetArg),
          onLearn: () =>
            void sendPrompt("/learn", undefined, {
              promptPrefix: wrapPromptInstruction(t("ccs.composer.learnPromptTemplate")),
              ...(draftTargetArg ? { targetSessionId: draftTargetArg } : {})
            }),
          onGrillMe: () =>
            void sendPrompt("/grill-me", undefined, {
              promptPrefix: wrapPromptInstruction(t("ccs.composer.grillMePromptTemplate")),
              ...(draftTargetArg ? { targetSessionId: draftTargetArg } : {})
            })
        }}
      />
    </section>
  );
};
