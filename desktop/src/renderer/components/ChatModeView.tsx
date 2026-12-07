import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertCircle,
  ArrowDown
} from "lucide-react";
import type { ChatMessage, DefaultTranscriptView, VerbosityMode } from "@shared/protocol";
import { useIsSessionAborting } from "../lib/abort-state";
import { formatApprovalSystemNoticeText } from "../lib/approval-display";
import { findMatchesInMessages, type ChatFindSection } from "../lib/chat-find";
import { normalizeLocale, type Locale, useT } from "../lib/i18n";
import { computeDistanceFromBottom, computeNextAutoFollowState } from "../lib/scroll-follow";
import { useDayPeriod } from "../lib/useDayPeriod";
import { createFallbackGreetingSeed, getWelcomePlaceholder, pickSessionWelcomeGreeting } from "../lib/welcome-copy";
import { getTranscriptWidthClass, useDesktopStore } from "../store/useDesktopStore";
import { AgentActivityBar } from "./AgentActivityBar";
import { ChatMarkdownContent } from "./ChatMarkdownContent";
import { ComposerBox, MessageAttachmentsList } from "./ComposerBox";
import { EquaxisMark } from "./EquaxisMark";
import { UserAvatar } from "./UserAvatar";
import { ChatFindBar, useChatFindController } from "./chat/ChatFindBar";
import {
  CopyMessageButton,
  HighlightedText,
  InlineApprovalsBar,
  PlanConfirmCard,
  SharedThinkingFold,
  SharedToolCard
} from "./chat/ChatMessageShared";
import {
  computeAnchoredScrollTop,
  LoadOlderMessagesBanner
} from "./chat/LoadOlderMessagesBanner";

export const ChatMessageItem: React.FC<{
  message: ChatMessage;
  locale: Locale;
  widthClass: string;
  defaultView: DefaultTranscriptView;
  verbosity: VerbosityMode;
  userAvatar: string;
  highlightQuery?: string;
  isActiveFindMatch?: boolean;
  activeFindSection?: ChatFindSection | null;
  onExecuteAuto: () => void;
  onExecuteStep: () => void;
  onRefinePlan: () => void;
}> = React.memo(({
  message,
  locale,
  widthClass,
  defaultView,
  verbosity,
  userAvatar,
  highlightQuery = "",
  isActiveFindMatch = false,
  activeFindSection = null,
  onExecuteAuto,
  onExecuteStep,
  onRefinePlan
}) => {
  const t = useT(locale);
  if (message.role === "system") {
    return (
      <div
        data-find-active={isActiveFindMatch ? "true" : undefined}
        className={`mx-auto w-full ${widthClass} ${isActiveFindMatch ? "rounded-xl ring-1 ring-[var(--accent-primary)]/45" : ""}`}
      >
        <div className="flex items-start gap-2.5 rounded-r-xl border-l-2 border-[var(--accent-primary)] bg-[var(--accent-soft)]/70 px-3.5 py-2.5 text-[12.5px] text-[var(--text-primary)]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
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
    return (
      <div
        data-find-active={isActiveFindMatch ? "true" : undefined}
        className={`mx-auto flex w-full ${widthClass} items-end justify-end gap-2.5 py-1`}
      >
        <div
          className={`max-w-[82%] rounded-2xl bg-[var(--bg-surface)]/92 px-4 py-2.5 text-[length:var(--font-transcript-size)] leading-[1.68] text-[var(--text-primary)] ${
            isActiveFindMatch ? "ring-1 ring-[var(--accent-primary)]/60" : ""
          }`}
          style={{ fontFamily: "var(--font-response)" }}
        >
          <div className="whitespace-pre-wrap">
            <HighlightedText text={message.text} query={highlightQuery} active={isActiveFindMatch} />
          </div>
          <MessageAttachmentsList attachments={message.attachments} />
        </div>
        {userAvatar && <UserAvatar avatar={userAvatar} sizeClass="h-7 w-7" />}
      </div>
    );
  }

  return (
    <div
      data-find-active={isActiveFindMatch ? "true" : undefined}
      className={`group mx-auto w-full ${widthClass} ${
        isActiveFindMatch ? "rounded-xl ring-1 ring-[var(--accent-primary)]/40" : ""
      }`}
    >
      <div className="flex items-start gap-3">
        <div className="mt-0.5 shrink-0 text-[var(--text-primary)]">
          <EquaxisMark className="h-4.5 w-4.5" thinking={Boolean(message.streaming)} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-[var(--text-primary)]">Equaxis</span>
              {message.modelLabel && (
                <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                  · {message.modelLabel}
                </span>
              )}
              {!message.streaming && message.aborted && (
                <span
                  data-testid="assistant-aborted-badge"
                  className="rounded-md border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-warn)]"
                >
                  {t("messageAborted")}
                </span>
              )}
              {message.streaming && (
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--status-ok)]">
                  <span className="animate-equaxis-pulse h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
                  {t("ccs.chat.writing")}
                </span>
              )}
            </div>
            <CopyMessageButton text={message.text} locale={locale} />
          </div>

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

          {message.text ? (
            <ChatMarkdownContent
              text={message.text}
              highlightQuery={highlightQuery}
              isActiveFindMatch={isActiveFindMatch && activeFindSection === "text"}
            />
          ) : (
            message.streaming && (
              <div className="py-1 text-[13px] text-[var(--text-muted)]">
                {t("ccs.chat.streamingThinking")}
              </div>
            )
          )}

          {message.planPending && !message.streaming && (
            <PlanConfirmCard
              locale={locale}
              onExecuteAuto={onExecuteAuto}
              onExecuteStep={onExecuteStep}
              onRefinePlan={onRefinePlan}
            />
          )}
        </div>
      </div>
    </div>
  );
});

export const ChatModeView: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const sessions = useDesktopStore((s) => s.sessions);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const messagesBySession = useDesktopStore((s) => s.messagesBySession);
  const messageWindowBySession = useDesktopStore((s) => s.messageWindowBySession);
  const verbosity = useDesktopStore((s) => s.verbosity);
  const approvals = useDesktopStore((s) => s.approvals);
  const sessionApprovalRules = useDesktopStore((s) => s.sessionApprovalRules);
  const setPermissionMode = useDesktopStore((s) => s.setPermissionMode);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
  const setComposerDraft = useDesktopStore((s) => s.setComposerDraft);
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
  const isActiveAborting = useIsSessionAborting(activeSessionId);

  const t = useT(locale);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [scrollBottomTick, setScrollBottomTick] = useState(0);
  const paneRootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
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
  const outerLastScrollTopRef = useRef(0);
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
  const windowMeta = activeSessionId ? messageWindowBySession?.[activeSessionId] : undefined;
  const hasMoreBefore = Boolean(
    windowMeta && (windowMeta.hasMoreBefore || windowMeta.windowStart > 0)
  );
  const loadingOlder = Boolean(windowMeta?.loadingOlder);

  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => messages[index]?.id ?? index,
    estimateSize: () => 148,
    paddingStart: 32,
    paddingEnd: 32,
    overscan: 6
  });

  const find = useChatFindController({
    scopeId: "chat-mode",
    isPrimaryPane: true,
    sessionId: activeSessionId,
    messages,
    paneRootRef,
    virtualizer,
    onBeforeProgrammaticScroll: () => {
      outerStickRef.current = false;
      outerProgrammaticRef.current = true;
      setShowScrollBottom(true);
    }
  });

  useEffect(() => {
    outerStickRef.current = true;
    outerProgrammaticRef.current = false;
    pendingAnchorRef.current = null;
    setShowScrollBottom(false);
    setScrollBottomTick((n) => n + 1);
  }, [activeSessionId]);

  useLayoutEffect(() => {
    const pending = pendingAnchorRef.current;
    const el = scrollRef.current;
    if (!pending || !el) return;

    const firstChanged = messages[0]?.id !== pending.firstMsgId;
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
      (messages.length <= (pending.prevLength ?? 0) || !heightIncreased)
    ) {
      const anchorIndex = messages.findIndex((m) => m.id === pending.firstMsgId);
      if (anchorIndex > 0) {
        const anchorEntry = virtualizer.getOffsetForIndex(anchorIndex, "start");
        const firstEntry = virtualizer.getOffsetForIndex(0, "start");
        if (anchorEntry && firstEntry) {
          const prependedDelta = Math.max(0, anchorEntry[0] - firstEntry[0]);
          nextScrollTop = Math.max(nextScrollTop, pending.scrollTop + prependedDelta);
        }
      }
    }

    outerProgrammaticRef.current = true;
    el.scrollTop = nextScrollTop;
    outerLastScrollTopRef.current = el.scrollTop;
    pendingAnchorRef.current = null;
  }, [messages, virtualizer]);

  // 跟随流式输出滚动到底部
  useEffect(() => {
    if (!outerStickRef.current || messages.length === 0) return;
    const raf = window.requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el || !outerStickRef.current) return;
      const vItems = virtualizer.getVirtualItems();
      const lastRendered = vItems.some((item) => item.index === messages.length - 1);
      if (lastRendered) {
        if (computeDistanceFromBottom(el) > 2) {
          outerProgrammaticRef.current = true;
          el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
          outerLastScrollTopRef.current = el.scrollTop;
        }
      } else {
        outerProgrammaticRef.current = true;
        virtualizer.scrollToIndex(messages.length - 1, { align: "end" });
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [messages, scrollBottomTick, virtualizer]);

  const handleLoadOlder = useCallback(async () => {
    if (!activeSessionId || !hasMoreBefore || loadingOlder) return;
    const el = scrollRef.current;
    if (el) {
      pendingAnchorRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        firstMsgId: messages[0]?.id,
        prevLength: messages.length
      };
    }
    outerStickRef.current = false;
    setShowScrollBottom(true);
    const res = await loadOlderMessages(activeSessionId);
    if (res.loaded === 0 && pendingAnchorRef.current) {
      pendingAnchorRef.current = null;
    }
  }, [activeSessionId, hasMoreBefore, loadingOlder, messages, loadOlderMessages]);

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
      virtualizer.cancelScroll();
      outerProgrammaticRef.current = false;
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
    outerProgrammaticRef.current = true;
    const latestLen = activeSessionId
      ? (useDesktopStore.getState().messagesBySession[activeSessionId]?.length ?? messages.length)
      : messages.length;
    if (latestLen > 0) {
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
        outerProgrammaticRef.current = true;
        setShowScrollBottom(false);
        setScrollBottomTick((n) => n + 1);
      }}
    />
  );

  // 空状态：居中简洁欢迎标题与输入框
  if (messages.length === 0) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center overflow-y-auto bg-[var(--bg-canvas)] px-6 py-10">
        <div className={`flex w-full ${widthClass} flex-col items-center`}>
          <div className="mb-4 flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--accent-soft)] text-[var(--text-primary)]">
            <EquaxisMark className="h-6 w-6" />
          </div>

          <h1 className="font-display-equaxis mb-7 text-center text-[32px] font-semibold tracking-tight text-[var(--text-primary)] sm:text-[36px]">
            {welcomeTitle}
          </h1>

          {composerNode}
        </div>
      </div>
    );
  }

  // 对话流视图
  return (
    <div
      ref={paneRootRef}
      data-chat-find-scope="true"
      onFocusCapture={find.markScopeActive}
      onPointerDownCapture={find.markScopeActive}
      className="relative flex h-full w-full flex-col bg-[var(--bg-canvas)]"
    >
      <ChatFindBar {...find.barProps} />
      <div
        ref={scrollRef}
        data-testid="chat-mode-scroll"
        onScroll={handleScroll}
        onWheel={handleOuterWheel}
        onPointerDown={() => {
          virtualizer.cancelScroll();
          outerProgrammaticRef.current = false;
        }}
        className="flex-1 overflow-y-auto px-6 [overflow-anchor:none]"
      >
        <LoadOlderMessagesBanner
          windowMeta={windowMeta}
          locale={locale}
          widthClass={widthClass}
          onLoadOlder={() => void handleLoadOlder()}
        />
        <div
          style={{
            height: `${virtualizer.getTotalSize()}px`,
            width: "100%",
            position: "relative"
          }}
        >
          {virtualizer.getVirtualItems().map((vRow) => {
            const msg = messages[vRow.index];
            const hasHit = Boolean(find.highlightQuery && findMatchesInMessages([msg], find.highlightQuery).length > 0);
            const isActiveHit = Boolean(find.activeHit && find.activeHit.messageId === msg.id);
            return (
              <div
                key={msg.id}
                data-index={vRow.index}
                ref={virtualizer.measureElement}
                className={vRow.index < messages.length - 1 ? "pb-7" : undefined}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${vRow.start}px)`
                }}
              >
                <ChatMessageItem
                  message={msg}
                  locale={locale}
                  widthClass={widthClass}
                  defaultView={defaultTranscriptView}
                  verbosity={verbosity}
                  userAvatar={userAvatar}
                  highlightQuery={hasHit ? find.highlightQuery : ""}
                  isActiveFindMatch={isActiveHit}
                  activeFindSection={isActiveHit ? find.activeHit?.section ?? null : null}
                  onExecuteAuto={async () => {
                    await setPermissionMode("acceptEdits");
                    await sendPrompt(t("ccs.chat.planAutoPrompt"));
                  }}
                  onExecuteStep={async () => {
                    await setPermissionMode("default");
                    await sendPrompt(t("ccs.chat.planStepPrompt"));
                  }}
                  onRefinePlan={() => {
                    setComposerDraft(t("ccs.chat.planRefinePrefix"));
                    composerTextareaRef.current?.focus();
                  }}
                />
              </div>
            );
          })}
        </div>
      </div>

      {showScrollBottom && (() => {
        const hasApprovalsBanner = approvals.length > 0 || sessionApprovalRules.length > 0;
        const hasRunningBar = Boolean(activeSession?.isRunning);
        const bottomClass =
          hasApprovalsBanner && hasRunningBar
            ? "bottom-64"
            : hasApprovalsBanner
              ? "bottom-56"
              : hasRunningBar
                ? "bottom-48"
                : "bottom-36";
        return (
          <button
            type="button"
            onClick={() => void scrollToBottom()}
            style={{ boxShadow: "var(--shadow-popover)" }}
            className={`absolute ${bottomClass} left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3.5 py-1.5 text-[12px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-surface)]`}
          >
            <ArrowDown className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>{t("ccs.chat.jumpBottom")}</span>
          </button>
        );
      })()}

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
        approvals={approvals}
        sessionApprovalRules={sessionApprovalRules}
        locale={locale}
        widthClass={widthClass}
        onResolveApproval={resolveApproval}
        onRevokeSessionRule={revokeSessionApprovalRule}
      />

      <div className="shrink-0 bg-gradient-to-t from-[var(--bg-canvas)] via-[var(--bg-canvas)] to-transparent px-6 pt-2 pb-5">
        {composerNode}
      </div>
    </div>
  );
};
export default ChatModeView;
