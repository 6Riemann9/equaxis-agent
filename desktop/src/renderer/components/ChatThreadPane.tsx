import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { AlertCircle, ArrowDown, Lock, Pin, X } from "lucide-react";
import type { ChatMessage, DefaultTranscriptView, VerbosityMode } from "@shared/protocol";
import { useIsSessionAborting } from "../lib/abort-state";
import { formatApprovalSystemNoticeText } from "../lib/approval-display";
import { findMatchesInMessages, type ChatFindSection } from "../lib/chat-find";
import { appendQuoteAttachment } from "../lib/composer-attachments";
import { wrapPromptInstruction } from "@shared/prompt-instruction";
import {
  buildMessageIndexToDisplayIndex,
  extractCompletedAskUserItems,
  groupMessagesIntoTurnItems,
  type AssistantTurnGroup
} from "../lib/chat-turn-groups";
import { translate, useT } from "../lib/i18n";
import {
  canPauseAutoFollowOnUpwardWheel,
  computeDistanceFromBottom,
  computeNextAutoFollowState,
  isNearBottom
} from "../lib/scroll-follow";
import { useDayPeriod } from "../lib/useDayPeriod";
import { createFallbackGreetingSeed, pickSessionWelcomeGreeting } from "../lib/welcome-copy";
import { findReturnMainSession, isSwarmWorkerSession, parseSwarmWorkerSession } from "../lib/swarm-sessions";
import { getTranscriptWidthClass, useDesktopStore } from "../store/useDesktopStore";
import { AgentActivityBar } from "./AgentActivityBar";
import { ChatApprovalsBar } from "./ChatApprovalsBar";
import { ChatMarkdownContent } from "./ChatMarkdownContent";
import { ComposerBox, MessageAttachmentsList } from "./ComposerBox";
import { getCleanUserMessageText, UserMessageContent } from "./chat/UserMessageContent";
import { EquaxisMark } from "./EquaxisMark";
import { NerdChevronIcon, NerdFileIcon } from "./NerdIcons";
import { PlanConfirmationCard } from "./PlanConfirmationCard";
import { AskUserSummaryCard } from "./chat/AskUserSummaryCard";
import { AssistantTurnWorkFold } from "./chat/AssistantTurnWorkFold";
import { ChatContextMenu, useChatContextMenu } from "./chat/ChatContextMenu";
import { ChatFindBar, useChatFindController } from "./chat/ChatFindBar";
import {
  AssistantMessageActionBar,
  UserMessageActionBar,
  UserMessageInlineEditor
} from "./chat/ChatMessageActionBar";
import {
  CopyMessageButton,
  HighlightedText,
  SharedThinkingFold,
  SharedToolCard
} from "./chat/ChatMessageShared";
import { ChatSelectionPopover } from "./chat/ChatSelectionPopover";
import {
  computeAnchoredScrollTop,
  LoadOlderMessagesBanner
} from "./chat/LoadOlderMessagesBanner";
import {
  isSwarmToolName,
  SwarmMessageActionBanner,
  SwarmWorkerSessionBanner
} from "./swarm/SwarmLaunchCard";
import { TodoProgressDock } from "./TodoProgressDock";
import { UserAvatar } from "./UserAvatar";

let lastVisitedMainSessionId: string | null = null;

export interface ChatThreadPaneProps {
  sessionId?: string;
  isSplitCompare?: boolean;
  isWorkspaceTile?: boolean;
  composerMode?: "code" | "chat";
  onCloseSplit?: () => void;
}
export const MessageRow: React.FC<{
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
  isSessionRunning?: boolean;
  isReadOnly?: boolean;
  isEditing?: boolean;
  submittingEdit?: boolean;
  onStartEdit?: () => void;
  onCancelEdit?: () => void;
  onSubmitEdit?: (nextText: string) => void;
  onRetry?: () => void;
  onFork?: (targetMessageId: string) => void;
  onTogglePin?: (targetMessageId: string) => void;
}> = React.memo(({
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

  if (message.role === "system") {
    return (
      <div
        data-find-active={isActiveFindMatch ? "true" : undefined}
        className={`mx-auto w-full ${widthClass} py-2 ${isActiveFindMatch ? "rounded-xl ring-1 ring-[var(--accent-primary)]/45" : ""}`}
      >
        <div className="flex items-start gap-2.5 rounded-r-xl border-l-2 border-[var(--status-warn)] bg-[var(--status-warn-soft)]/70 px-3.5 py-2.5 text-[12.5px] text-[var(--text-primary)]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warn)]" />
          <div className="whitespace-pre-wrap leading-relaxed">
            <HighlightedText
              text={formatApprovalSystemNoticeText(message.text, locale)}
              query={highlightQuery}
              active={isActiveFindMatch}
            />
          </div>
        </div>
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
              onSubmit={onSubmitEdit}
            />
          ) : (
            <div
              className={`max-w-[85%] rounded-2xl bg-[var(--bg-surface)]/92 px-4 py-2.5 text-[length:var(--font-transcript-size)] leading-[1.68] text-[var(--text-primary)] ${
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
              disabledActions={isReadOnly || isSessionRunning}
              onFork={onFork ? () => onFork(message.entryId ?? message.id) : undefined}
              onRetry={onRetry}
              onEdit={onStartEdit}
            />
          </div>
        )}
        <span className="hidden" aria-hidden="true" data-message-copy-value={cleanCopyText} />
      </div>
    );
  }

  if (turnGroup) {
    const headerMsg = turnGroup.lastMessage;
    const displayModelLabel =
      headerMsg.modelLabel || turnGroup.messages.find((m) => Boolean(m.modelLabel))?.modelLabel;
    const copyText =
      turnGroup.finalMessage?.text ?? (!turnGroup.hasProcess ? headerMsg.text : "");
    const allTools = turnGroup.messages.flatMap((m) => m.tools ?? []);
    const askUserItems = extractCompletedAskUserItems(turnGroup.messages);
    const hasRunningTool = allTools.some((t) => t.status === "running");
    const hasFinalText = Boolean(turnGroup.finalMessage?.text?.trim());
    const turnAborted = !turnGroup.isActive && Boolean(headerMsg.aborted);

    return (
      <div
        data-find-active={isActiveFindMatch ? "true" : undefined}
        data-chat-message-root="true"
        className={`group mx-auto w-full ${widthClass} py-3.5 ${
          isActiveFindMatch ? "rounded-xl ring-1 ring-[var(--accent-primary)]/40" : ""
        }`}
      >
        <div className="mb-2.5 flex items-center justify-between text-[11.5px] text-[var(--text-muted)]">
          <div className="flex items-center gap-2">
            <EquaxisMark className="h-4.5 w-4.5 shrink-0" thinking={turnGroup.isActive} />
            <span className="font-semibold text-[var(--text-primary)]">Equaxis</span>
            {displayModelLabel && (
              <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                · {displayModelLabel}
              </span>
            )}
            {isPinned && (
              <span className="inline-flex items-center gap-1 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
                <Pin className="h-2.5 w-2.5" />
                {t("ccs.chat.pinnedBadge")}
              </span>
            )}
            {turnAborted && (
              <span
                data-testid="assistant-aborted-badge"
                className="rounded-md border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-warn)]"
              >
                {translate(locale, "messageAborted")}
              </span>
            )}
            {turnGroup.isActive && (
              <span className="inline-flex items-center gap-1.5 text-[10.5px] font-medium text-[var(--status-ok)]">
                <span className="animate-equaxis-pulse h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
                {hasRunningTool
                  ? locale === "zh"
                    ? "执行工具中"
                    : "Running tool"
                  : hasFinalText
                    ? locale === "zh"
                      ? "生成中"
                      : "Generating"
                    : locale === "zh"
                      ? "生成中"
                      : "Generating"}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <CopyMessageButton text={copyText} isZh={locale === "zh"} />
            <span className="tabular-nums font-mono text-[10px]">
              {new Date(headerMsg.timestamp).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit"
              })}
            </span>
          </div>
        </div>

        <AssistantTurnWorkFold
          group={turnGroup}
          locale={locale}
          verbosity={verbosity}
          defaultView={defaultView}
          highlightQuery={highlightQuery}
          activeHitMessageId={activeHitMessageId}
          activeFindSection={activeFindSection}
        />

        <AskUserSummaryCard items={askUserItems} locale={locale} />

        {turnGroup.finalMessage?.text && (
          <ChatMarkdownContent
            text={turnGroup.finalMessage.text}
            highlightQuery={highlightQuery}
            isActiveFindMatch={
              isActiveFindMatch &&
              activeFindSection === "text" &&
              (!activeHitMessageId || activeHitMessageId === turnGroup.finalMessage.id)
            }
          />
        )}

        {allTools.some((t) => isSwarmToolName(t.name)) && (
          <SwarmMessageActionBanner tools={allTools} isZh={locale === "zh"} />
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

        {!turnGroup.isActive && (onFork || onTogglePin || copyText.trim().length > 0) && (
          <AssistantMessageActionBar
            timestamp={headerMsg.timestamp}
            copyText={copyText}
            locale={locale}
            pinned={isPinned}
            disabledActions={isReadOnly || isSessionRunning}
            onFork={onFork ? () => onFork(headerMsg.entryId ?? headerMsg.id) : undefined}
            onTogglePin={onTogglePin ? () => onTogglePin(turnGroup.id) : undefined}
          />
        )}
        <span className="hidden" aria-hidden="true" data-message-copy-value={copyText} />
      </div>
    );
  }

  const hasThinking = Boolean(message.thinking);
  const toolCount = message.tools?.length ?? 0;
  const askUserItems = extractCompletedAskUserItems([message]);
  const hasErrorTool = Boolean(message.tools?.some((t) => t.status === "error"));
  const collapseDetails = verbosity === "summary" && !summaryExpanded && !hasErrorTool;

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
              {message.tools?.some((t) => t.status === "running")
                ? locale === "zh"
                  ? "执行工具中"
                  : "Running tool"
                : message.text.trim().length > 0
                  ? locale === "zh"
                    ? "生成中"
                    : "Generating"
                  : (message.thinking ?? "").trim().length > 0 && (message.tools?.length ?? 0) === 0
                    ? locale === "zh"
                      ? "思考中"
                      : "Thinking"
                    : locale === "zh"
                      ? "生成中"
                      : "Generating"}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <CopyMessageButton text={message.text} isZh={locale === "zh"} />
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
          {toolCount > 0 && message.text && (
            <div className="mb-2.5">
              <ChatMarkdownContent
                text={message.text}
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
            <span>
              {locale === "zh"
                ? `精简视图：已折叠 ${hasThinking ? "推理过程" : ""}${
                    hasThinking && toolCount > 0 ? " 与 " : ""
                  }${toolCount > 0 ? `${toolCount} 个工具调用` : ""}`
                : `Summary: collapsed ${hasThinking ? "thinking" : ""}${
                    hasThinking && toolCount > 0 ? " & " : ""
                  }${toolCount > 0 ? `${toolCount} tool calls` : ""}`}
            </span>
          </button>
          {toolCount === 0 && message.text && (
            <ChatMarkdownContent
              text={message.text}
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
              {locale === "zh" ? "收起过程详情" : "Collapse details"}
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

          {message.text && (
            <div className={toolCount > 0 ? "mb-2.5" : undefined}>
              <ChatMarkdownContent
                text={message.text}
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

      {message.tools?.some((t) => isSwarmToolName(t.name)) && (
        <SwarmMessageActionBanner tools={message.tools} isZh={locale === "zh"} />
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

      {!message.streaming && (onFork || onTogglePin || message.text.trim().length > 0) && (
        <AssistantMessageActionBar
          timestamp={message.timestamp}
          copyText={message.text}
          locale={locale}
          pinned={isPinned}
          disabledActions={isReadOnly || isSessionRunning}
          onFork={onFork ? () => onFork(message.entryId ?? message.id) : undefined}
          onTogglePin={onTogglePin ? () => onTogglePin(message.id) : undefined}
        />
      )}
      <span className="hidden" aria-hidden="true" data-message-copy-value={message.text} />
    </div>
  );
});

export const ChatThreadPane: React.FC<ChatThreadPaneProps> = ({
  sessionId: sessionIdProp,
  isSplitCompare = false,
  isWorkspaceTile = false,
  composerMode = "code",
  onCloseSplit
}) => {
  const locale = useDesktopStore((s) => s.locale);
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

  const find = useChatFindController({
    scopeId: isSplitCompare ? "code-split" : "code-primary",
    isPrimaryPane: !isSplitCompare,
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

  useEffect(() => clearProgrammaticScrollTimer, [clearProgrammaticScrollTimer]);

  useEffect(() => {
    outerStickRef.current = true;
    outerProgrammaticRef.current = false;
    clearProgrammaticScrollTimer();
    pendingAnchorRef.current = null;
    setEditingMessageId(null);
    setStickToBottom(true);
    setScrollBottomTick((n) => n + 1);
  }, [targetSessionId]);

  useLayoutEffect(() => {
    const pending = pendingAnchorRef.current;
    const el = scrollParentRef.current;
    if (!pending || !el) return;

    const firstChanged = displayItems[0]?.id !== pending.firstMsgId;
    const heightIncreased = el.scrollHeight > pending.scrollHeight;
    if (!firstChanged && !heightIncreased) return;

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
  }, [displayItems, virtualizer, markProgrammaticScroll]);

  useEffect(() => {
    if (!outerStickRef.current || displayItems.length === 0) return;
    const raf = window.requestAnimationFrame(() => {
      const el = scrollParentRef.current;
      if (!el || !outerStickRef.current) return;
      const vItems = virtualizer.getVirtualItems();
      const lastRendered = vItems.some((item) => item.index === displayItems.length - 1);
      if (lastRendered) {
        const dist = computeDistanceFromBottom(el);
        if (dist > 2) {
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
      const el = scrollParentRef.current;
      if (!el || outerStickRef.current) return;
      if (isNearBottom(el, 48)) {
        outerStickRef.current = true;
        setStickToBottom(true);
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [totalVirtualSize, displayItems.length, windowMeta?.hasMoreAfter]);

  const handleLoadOlder = useCallback(async () => {
    if (!targetSessionId || !hasMoreBefore || loadingOlder) return;
    const el = scrollParentRef.current;
    if (el) {
      pendingAnchorRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        firstMsgId: displayItems[0]?.id,
        prevLength: displayItems.length
      };
    }
    outerStickRef.current = false;
    setStickToBottom(false);
    const res = await loadOlderMessages(targetSessionId);
    if (res.loaded === 0 && pendingAnchorRef.current) {
      pendingAnchorRef.current = null;
    }
  }, [targetSessionId, hasMoreBefore, loadingOlder, displayItems, loadOlderMessages]);

  const handleScroll = () => {
    const el = scrollParentRef.current;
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
      setStickToBottom(nextFollow);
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

  const handleExecuteAuto = useCallback(async () => {
    const st = useDesktopStore.getState();
    await st.setPermissionMode("auto");
    await st.sendPrompt(
      st.locale === "zh"
        ? "请按照以上确认的计划，在 Auto 模式下开始执行。"
        : "Proceed with executing the confirmed plan under Auto mode.",
      undefined,
      draftTargetArg ? { targetSessionId: draftTargetArg } : undefined
    );
  }, [draftTargetArg]);

  const handleExecuteStep = useCallback(async () => {
    const st = useDesktopStore.getState();
    await st.setPermissionMode("default");
    await st.sendPrompt(
      st.locale === "zh"
        ? "请按照以上计划开始执行，关键变更前逐步请求确认。"
        : "Proceed step-by-step under Default approval mode.",
      undefined,
      draftTargetArg ? { targetSessionId: draftTargetArg } : undefined
    );
  }, [draftTargetArg]);

  const handleExecuteSwarm = useCallback(async () => {
    const st = useDesktopStore.getState();
    st.setTopMode("code");
    st.openPane("swarm");
    await st.setPermissionMode("acceptEdits");
    await st.sendPrompt(
      st.locale === "zh"
        ? "请将以上已确认的计划拆分为互不冲突的任务，使用 Equaxis Swarm（`swarm` / `post_message` / `swarm_wait`）拉起多智能体并行协同执行；代码写者 Worker 请强制使用 `workspace: \"worktree\"` 隔离并在完成后通知审阅与合并。"
        : "Execute the confirmed plan concurrently using Equaxis Swarm (`swarm` / `post_message` / `swarm_wait`): decompose into non-overlapping tasks, isolate code writers with `workspace: \"worktree\"`, and notify when ready for diff review and merge.",
      undefined,
      draftTargetArg ? { targetSessionId: draftTargetArg } : undefined
    );
  }, [draftTargetArg]);

  const handleQuoteSelection = useCallback(
    (selectedText: string) => {
      if (!selectedText.trim()) return;
      setComposerAttachments((prev) => appendQuoteAttachment(prev, selectedText), draftTargetArg);
      window.requestAnimationFrame(() => {
        composerTextareaRef.current?.focus();
      });
    },
    [setComposerAttachments, draftTargetArg]
  );

  const handlePlanFromSelection = useCallback(
    async (selectedText: string) => {
      await setPermissionMode("plan");
      if (selectedText.trim()) {
        setComposerAttachments((prev) => appendQuoteAttachment(prev, selectedText), draftTargetArg);
        window.requestAnimationFrame(() => composerTextareaRef.current?.focus());
      }
    },
    [setPermissionMode, setComposerAttachments, draftTargetArg]
  );

  const handleRefinePlan = useCallback(() => {
    const st = useDesktopStore.getState();
    st.setComposerDraft(
      st.locale === "zh" ? "关于以上计划的修改意见：\n" : "Plan refinement feedback:\n",
      draftTargetArg
    );
    composerTextareaRef.current?.focus();
  }, [draftTargetArg]);

  const splitTitle = targetSession
    ? sessionMeta[targetSession.id]?.customName ||
      targetSession.name ||
      targetSession.firstMessage ||
      targetSession.id.slice(0, 8)
    : locale === "zh"
      ? "对照会话"
      : "Compare session";

  return (
    <section
      ref={paneRootRef}
      data-chat-find-scope="true"
      onFocusCapture={find.markScopeActive}
      onPointerDownCapture={find.markScopeActive}
      className="relative flex min-h-0 flex-1 flex-col bg-[var(--bg-canvas)]"
    >
      <ChatFindBar {...find.barProps} />
      {/* Split Compare Header Bar */}
      {isSplitCompare && !isWorkspaceTile && (
        <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3">
          <div className="flex min-w-0 items-center gap-2 text-[11.5px]">
            <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-medium text-[10px] text-[var(--accent-primary)]">
              {locale === "zh" ? "对比会话" : "Compare"}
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
            aria-label={locale === "zh" ? "关闭分屏对比" : "Close comparison"}
            title={locale === "zh" ? "关闭分屏对比" : "Close comparison"}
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

      {/* Plan Mode Sticky Amber Guardrail Banner */}
      {!isSplitCompare && permissionMode === "plan" && (
        <div className="flex items-center justify-between gap-3 border-b border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] px-4 py-2 text-[12px]">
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
            Exit Plan
          </button>
        </div>
      )}

      {/* Message Stream or Clean Centered Empty State */}
      <div
        ref={scrollParentRef}
        onScroll={handleScroll}
        onWheel={handleOuterWheel}
        onPointerDown={handleOuterPointerDown}
        onContextMenu={messages.length === 0 ? undefined : contextMenu.handleContextMenu}
        className="relative min-h-0 flex-1 overflow-y-auto px-4 [overflow-anchor:none]"
      >
        {messages.length === 0 ? (
            <div className={`mx-auto flex min-h-full ${widthClass} flex-col items-center justify-center py-8`}>
              <div data-testid="welcome-brand-logo" className="mb-3.5 flex items-center justify-center text-[var(--text-primary)]">
                <EquaxisMark className="h-10 w-10" />
              </div>

              <h1 className="font-display-equaxis mb-6 text-center text-[26px] font-semibold tracking-tight text-[var(--text-primary)] sm:text-[30px]">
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
                      onStartEdit={() => setEditingMessageId(rowMsg.id)}
                      onCancelEdit={() => setEditingMessageId(null)}
                      onSubmitEdit={(nextText) => {
                        if (!targetSessionId || submittingEdit) return;
                        setSubmittingEdit(true);
                        void rewindAndResendMessage(targetSessionId, rowMsg.id, nextText).finally(
                          () => {
                            setSubmittingEdit(false);
                            setEditingMessageId(null);
                          }
                        );
                      }}
                      onRetry={() => {
                        if (!targetSessionId || !rowMsg.text.trim()) return;
                        void rewindAndResendMessage(targetSessionId, rowMsg.id, rowMsg.text);
                      }}
                      onFork={(targetMsgId) => {
                        if (!targetSessionId) return;
                        void forkSessionAtMessage(targetSessionId, targetMsgId);
                      }}
                      onTogglePin={(targetMsgId) => {
                        if (!targetSessionId) return;
                        void togglePinMessage(targetSessionId, targetMsgId);
                      }}
                    />
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      {/* Jump to Bottom Floating Pill */}
      {!stickToBottom && messages.length > 0 && (() => {
        const hasApprovalsBanner = paneApprovals.length > 0 || paneApprovalRules.length > 0;
        const hasRunningBar = Boolean(targetSession?.isRunning);
        const bottomClass = hasApprovalsBanner && hasRunningBar
          ? "bottom-64"
          : hasApprovalsBanner
            ? "bottom-56"
            : hasRunningBar
              ? "bottom-48"
              : "bottom-36";
        return (
          <div className={`pointer-events-none absolute left-1/2 z-20 -translate-x-1/2 ${bottomClass}`}>
            <button
              type="button"
              onClick={() => void handleJumpToBottom()}
              style={{ boxShadow: "var(--shadow-popover)" }}
              className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
            >
              <ArrowDown className="h-3 w-3 text-[var(--accent-primary)]" />
              {translate(locale, "jumpBottom")}
            </button>
          </div>
        );
      })()}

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
        onClose={contextMenu.closeMenu}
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
