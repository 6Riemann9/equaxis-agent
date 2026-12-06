import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { AlertCircle, ArrowDown, Lock, X } from "lucide-react";
import type { ChatMessage, DefaultTranscriptView, VerbosityMode } from "@shared/protocol";
import { translate } from "../lib/i18n";
import { computeDistanceFromBottom, computeNextAutoFollowState } from "../lib/scroll-follow";
import { useDayPeriod } from "../lib/useDayPeriod";
import { pickSessionWelcomeGreeting } from "../lib/welcome-copy";
import { findReturnMainSession, isSwarmWorkerSession, parseSwarmWorkerSession } from "../lib/swarm-sessions";
import { getTranscriptWidthClass, useDesktopStore } from "../store/useDesktopStore";
import { AgentActivityBar } from "./AgentActivityBar";
import { ChatApprovalsBar } from "./ChatApprovalsBar";
import { ChatMarkdownContent } from "./ChatMarkdownContent";
import { ComposerBox, MessageAttachmentsList } from "./ComposerBox";
import { EquaxisMark } from "./EquaxisMark";
import { NerdChevronIcon, NerdFileIcon } from "./NerdIcons";
import { PlanConfirmationCard } from "./PlanConfirmationCard";
import { CopyMessageButton, SharedToolCard } from "./chat/ChatMessageShared";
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
  onCloseSplit?: () => void;
}
const ThinkingSection: React.FC<{
  thinking: string;
  streaming?: boolean;
  verbosity: VerbosityMode;
  defaultView: DefaultTranscriptView;
}> = ({ thinking, streaming, verbosity, defaultView }) => {
  const locale = useDesktopStore((s) => s.locale);
  const preferExpanded =
    Boolean(streaming) || verbosity === "verbose" || defaultView === "thinking" || defaultView === "verbose";
  const [open, setOpen] = useState(preferExpanded);
  const [autoFollow, setAutoFollow] = useState(true);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const programmaticRef = useRef(false);
  const lastScrollTopRef = useRef(0);

  useEffect(() => {
    if (verbosity === "verbose" || defaultView === "thinking" || defaultView === "verbose") {
      setOpen(true);
    } else if (!streaming) {
      setOpen(false);
    }
  }, [verbosity, defaultView, streaming]);

  useEffect(() => {
    if (open && streaming) {
      stickRef.current = true;
      setAutoFollow(true);
    }
  }, [open, streaming]);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el || !open || !streaming || !stickRef.current) return;
    const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
    if (Math.abs(el.scrollTop - targetTop) > 1) {
      programmaticRef.current = true;
      el.scrollTop = targetTop;
      lastScrollTopRef.current = el.scrollTop;
    }
  }, [thinking, open, streaming]);

  const handleBodyWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const el = bodyRef.current;
    if (!el) return;
    if (el.scrollHeight > el.clientHeight + 1) {
      e.stopPropagation();
      programmaticRef.current = false;
      if (e.deltaY < 0 && stickRef.current) {
        stickRef.current = false;
        setAutoFollow(false);
      }
    }
  };

  const handleBodyScroll = () => {
    const el = bodyRef.current;
    if (!el) return;
    const nextFollow = computeNextAutoFollowState({
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      currentFollow: stickRef.current,
      prevScrollTop: lastScrollTopRef.current,
      thresholdPx: 24,
      isProgrammatic: programmaticRef.current
    });
    programmaticRef.current = false;
    lastScrollTopRef.current = el.scrollTop;
    if (nextFollow !== stickRef.current) {
      stickRef.current = nextFollow;
      setAutoFollow(nextFollow);
    }
  };

  const handleResumeFollow = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    stickRef.current = true;
    setAutoFollow(true);
    const el = bodyRef.current;
    if (el) {
      programmaticRef.current = true;
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      lastScrollTopRef.current = el.scrollTop;
    }
  };

  return (
    <div className="mb-3">
      <div className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]/75">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left font-medium"
        >
          <EquaxisMark
            className="h-4 w-4 shrink-0"
            thinking={Boolean(streaming)}
          />
          <span className={`truncate ${streaming ? "text-[var(--text-primary)]" : ""}`}>
            {translate(locale, "thinkingLabel")}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-2">
          {open && streaming && !autoFollow && (
            <button
              type="button"
              data-testid="thinking-follow-btn"
              onClick={handleResumeFollow}
              className="rounded-full bg-[var(--status-ok-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--status-ok)] transition-colors hover:bg-[var(--status-ok)]/20"
            >
              {locale === "zh" ? "跟随最新" : "Follow"}
            </button>
          )}
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="inline-flex items-center gap-1 tabular-nums font-mono text-[10.5px] text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
          >
            <span>
              {thinking.length} {locale === "zh" ? "字" : "chars"}
            </span>
            <NerdChevronIcon
              direction="down"
              className={`h-3.5 w-3.5 transition-transform duration-150 ${
                open ? "rotate-180" : ""
              }`}
            />
          </button>
        </div>
      </div>
      {open && (
        <div
          ref={bodyRef}
          onWheel={handleBodyWheel}
          onPointerDown={() => {
            programmaticRef.current = false;
          }}
          onScroll={handleBodyScroll}
          className={`mt-1 ml-2 max-h-60 overflow-y-auto overscroll-contain border-l-2 pl-3.5 py-1 text-[12.5px] leading-[1.72] whitespace-pre-wrap text-[var(--text-secondary)] [overflow-anchor:none] ${
            streaming
              ? "border-[var(--accent-primary)]/45"
              : "border-[var(--border-subtle)]/85"
          }`}
          style={{ fontFamily: "var(--font-response)" }}
        >
          {thinking}
        </div>
      )}
    </div>
  );
};

const MessageRow: React.FC<{
  message: ChatMessage;
  verbosity: VerbosityMode;
  widthClass: string;
  defaultView: DefaultTranscriptView;
  userAvatar: string;
  onExecuteAuto: () => void;
  onExecuteStep: () => void;
  onExecuteSwarm: () => void;
  onRefinePlan: () => void;
}> = React.memo(({
  message,
  verbosity,
  widthClass,
  defaultView,
  userAvatar,
  onExecuteAuto,
  onExecuteStep,
  onExecuteSwarm,
  onRefinePlan
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const [summaryExpanded, setSummaryExpanded] = useState(false);

  if (message.role === "system") {
    return (
      <div className={`mx-auto w-full ${widthClass} py-2`}>
        <div className="flex items-start gap-2.5 rounded-r-xl border-l-2 border-[var(--status-warn)] bg-[var(--status-warn-soft)]/70 px-3.5 py-2.5 text-[12.5px] text-[var(--text-primary)]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warn)]" />
          <div className="whitespace-pre-wrap leading-relaxed">{message.text}</div>
        </div>
      </div>
    );
  }

  if (message.role === "user") {
    return (
      <div className={`mx-auto flex w-full ${widthClass} items-end justify-end gap-2.5 py-3`}>
        <div
          className="max-w-[85%] rounded-2xl bg-[var(--bg-surface)]/92 px-4 py-2.5 text-[length:var(--font-transcript-size)] leading-[1.68] text-[var(--text-primary)]"
          style={{ fontFamily: "var(--font-response)" }}
        >
          <div className="whitespace-pre-wrap">{message.text}</div>
          <MessageAttachmentsList attachments={message.attachments} />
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
        {userAvatar && <UserAvatar avatar={userAvatar} sizeClass="h-7 w-7" />}
      </div>
    );
  }

  const hasThinking = Boolean(message.thinking);
  const toolCount = message.tools?.length ?? 0;
  const hasErrorTool = Boolean(message.tools?.some((t) => t.status === "error"));
  const collapseDetails = verbosity === "summary" && !summaryExpanded && !hasErrorTool;

  return (
    <div className={`group mx-auto w-full ${widthClass} py-3.5`}>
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
            <ThinkingSection
              thinking={message.thinking}
              streaming={message.streaming}
              verbosity={verbosity}
              defaultView={defaultView}
            />
          )}

          {message.tools && message.tools.length > 0 && (
            <div className="mb-3 space-y-0.5">
              {message.tools.map((tool) => (
                <SharedToolCard key={tool.id} tool={tool} verbosity={verbosity} />
              ))}
            </div>
          )}
        </>
      )}

      {message.text && <ChatMarkdownContent text={message.text} />}

      {message.tools?.some((t) => isSwarmToolName(t.name)) && (
        <SwarmMessageActionBanner tools={message.tools} isZh={locale === "zh"} />
      )}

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
    </div>
  );
});

export const ChatThreadPane: React.FC<ChatThreadPaneProps> = ({
  sessionId: sessionIdProp,
  isSplitCompare = false,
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

  const targetSessionId = sessionIdProp ?? activeSessionId;
  const windowMeta = targetSessionId ? messageWindowBySession?.[targetSessionId] : undefined;
  const hasMoreBefore = Boolean(
    windowMeta && (windowMeta.hasMoreBefore || windowMeta.windowStart > 0)
  );
  const loadingOlder = Boolean(windowMeta?.loadingOlder);
  const targetSession = sessions.find((s) => s.id === targetSessionId) ?? null;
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

  const scrollParentRef = useRef<HTMLDivElement>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const [stickToBottom, setStickToBottom] = useState(true);
  const [scrollBottomTick, setScrollBottomTick] = useState(0);
  const outerStickRef = useRef(true);
  const fallbackGreetingSeedRef = useRef(`code-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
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
  const outerLastScrollTopRef = useRef(0);
  const pendingAnchorRef = useRef<{
    scrollHeight: number;
    scrollTop: number;
    firstMsgId?: string;
    prevLength?: number;
  } | null>(null);

  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => scrollParentRef.current,
    getItemKey: (index) => messages[index]?.id ?? index,
    estimateSize: () => 148,
    paddingStart: 16,
    paddingEnd: 16,
    overscan: 6
  });

  useEffect(() => {
    outerStickRef.current = true;
    outerProgrammaticRef.current = false;
    pendingAnchorRef.current = null;
    setStickToBottom(true);
    setScrollBottomTick((n) => n + 1);
  }, [targetSessionId]);

  useLayoutEffect(() => {
    const pending = pendingAnchorRef.current;
    const el = scrollParentRef.current;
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

  useEffect(() => {
    if (!outerStickRef.current || messages.length === 0) return;
    const raf = window.requestAnimationFrame(() => {
      const el = scrollParentRef.current;
      if (!el || !outerStickRef.current) return;
      const vItems = virtualizer.getVirtualItems();
      const lastRendered = vItems.some((item) => item.index === messages.length - 1);
      if (lastRendered) {
        const dist = computeDistanceFromBottom(el);
        if (dist > 2) {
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
    if (!targetSessionId || !hasMoreBefore || loadingOlder) return;
    const el = scrollParentRef.current;
    if (el) {
      pendingAnchorRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        firstMsgId: messages[0]?.id,
        prevLength: messages.length
      };
    }
    outerStickRef.current = false;
    setStickToBottom(false);
    const res = await loadOlderMessages(targetSessionId);
    if (res.loaded === 0 && pendingAnchorRef.current) {
      pendingAnchorRef.current = null;
    }
  }, [targetSessionId, hasMoreBefore, loadingOlder, messages, loadOlderMessages]);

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
      virtualizer.cancelScroll();
      outerProgrammaticRef.current = false;
      if (outerStickRef.current) {
        outerStickRef.current = false;
        setStickToBottom(false);
      }
    }
  };

  const handleOuterPointerDown = () => {
    virtualizer.cancelScroll();
    outerProgrammaticRef.current = false;
  };

  const enableOuterStick = useCallback(() => {
    outerStickRef.current = true;
    outerProgrammaticRef.current = true;
    setStickToBottom(true);
    setScrollBottomTick((n) => n + 1);
  }, []);

  const handleJumpToBottom = useCallback(async () => {
    if (targetSessionId && windowMeta?.hasMoreAfter) {
      await loadLatestMessagesWindow(targetSessionId);
    }
    enableOuterStick();
    const latestLen = targetSessionId
      ? (useDesktopStore.getState().messagesBySession[targetSessionId]?.length ?? messages.length)
      : messages.length;
    if (latestLen > 0) {
      virtualizer.scrollToIndex(latestLen - 1, { align: "end" });
    }
  }, [
    targetSessionId,
    windowMeta?.hasMoreAfter,
    loadLatestMessagesWindow,
    enableOuterStick,
    messages.length,
    virtualizer
  ]);

  const handleExecuteAuto = useCallback(async () => {
    const st = useDesktopStore.getState();
    await st.setPermissionMode("auto");
    await st.sendPrompt(
      st.locale === "zh"
        ? "请按照以上确认的计划，在 Auto 模式下开始执行。"
        : "Proceed with executing the confirmed plan under Auto mode."
    );
  }, []);

  const handleExecuteStep = useCallback(async () => {
    const st = useDesktopStore.getState();
    await st.setPermissionMode("default");
    await st.sendPrompt(
      st.locale === "zh"
        ? "请按照以上计划开始执行，关键变更前逐步请求确认。"
        : "Proceed step-by-step under Default approval mode."
    );
  }, []);

  const handleExecuteSwarm = useCallback(async () => {
    const st = useDesktopStore.getState();
    st.setTopMode("code");
    st.openPane("swarm");
    await st.setPermissionMode("acceptEdits");
    await st.sendPrompt(
      st.locale === "zh"
        ? "请将以上已确认的计划拆分为互不冲突的任务，使用 Equaxis Swarm（`swarm` / `post_message` / `swarm_wait`）拉起多智能体并行协同执行；代码写者 Worker 请强制使用 `workspace: \"worktree\"` 隔离并在完成后通知审阅与合并。"
        : "Execute the confirmed plan concurrently using Equaxis Swarm (`swarm` / `post_message` / `swarm_wait`): decompose into non-overlapping tasks, isolate code writers with `workspace: \"worktree\"`, and notify when ready for diff review and merge."
    );
  }, []);

  const handleRefinePlan = useCallback(() => {
    const st = useDesktopStore.getState();
    st.setComposerDraft(
      st.locale === "zh" ? "关于以上计划的修改意见：\n" : "Plan refinement feedback:\n"
    );
    composerTextareaRef.current?.focus();
  }, []);

  const splitTitle = targetSession
    ? sessionMeta[targetSession.id]?.customName ||
      targetSession.name ||
      targetSession.firstMessage ||
      targetSession.id.slice(0, 8)
    : locale === "zh"
      ? "对照会话"
      : "Compare session";

  return (
    <section className="relative flex min-h-0 flex-1 flex-col bg-[var(--bg-canvas)]">
      {/* Split Compare Header Bar */}
      {isSplitCompare && (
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
        className="relative min-h-0 flex-1 overflow-y-auto px-4 [overflow-anchor:none]"
      >
        {messages.length === 0 ? (
          isSplitCompare ? (
            <div className="flex h-full items-center justify-center text-[12px] text-[var(--text-muted)]">
              {locale === "zh" ? "该对照会话暂无消息记录" : "No messages in comparison session"}
            </div>
          ) : (
            <div className={`mx-auto flex min-h-full ${widthClass} flex-col items-center justify-center py-8`}>
              <div className="mb-3.5 flex items-center justify-center text-[var(--text-primary)]">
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
                textareaRef={composerTextareaRef}
                onSubmitted={enableOuterStick}
              />
            </div>
          )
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
                height: `${virtualizer.getTotalSize()}px`,
                width: "100%",
                position: "relative"
              }}
            >
              {virtualizer.getVirtualItems().map((vRow) => {
                const msg = messages[vRow.index];
                return (
                  <div
                    key={msg.id}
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
                      message={msg}
                      verbosity={verbosity}
                      widthClass={widthClass}
                      defaultView={defaultTranscriptView}
                      userAvatar={userAvatar}
                      onExecuteAuto={handleExecuteAuto}
                      onExecuteStep={handleExecuteStep}
                      onExecuteSwarm={handleExecuteSwarm}
                      onRefinePlan={handleRefinePlan}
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
        const hasApprovalsBanner =
          !isSplitCompare && (approvals.length > 0 || sessionApprovalRules.length > 0);
        const hasRunningBar = !isSplitCompare && Boolean(targetSession?.isRunning);
        const bottomClass = isSplitCompare
          ? "bottom-4"
          : hasApprovalsBanner && hasRunningBar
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
      {!isSplitCompare && Boolean(targetSession?.isRunning) && (
        <div className="shrink-0 px-4 pb-2">
          <AgentActivityBar
            isRunning={Boolean(targetSession?.isRunning)}
            messages={messages}
            locale={locale}
            widthClass={widthClass}
            onAbort={() => void abortAgent()}
          />
        </div>
      )}

      {/* Inline Pending Approvals & Active Session Rules Bar */}
      {!isSplitCompare && (
        <ChatApprovalsBar
          approvals={approvals}
          sessionApprovalRules={sessionApprovalRules}
          locale={locale}
          widthClass={widthClass}
          onResolveApproval={resolveApproval}
          onRevokeSessionRule={revokeSessionApprovalRule}
        />
      )}

      {/* Docked Bottom Composer when Conversation is Active */}
      {!isSplitCompare && messages.length > 0 && (
        <div className="shrink-0 bg-[var(--bg-canvas)] px-4 pb-3 pt-2">
          <TodoProgressDock
            sessionId={targetSessionId}
            widthClass={widthClass}
            className="mb-2"
          />
          <ComposerBox
            textareaRef={composerTextareaRef}
            onSubmitted={enableOuterStick}
          />
        </div>
      )}
    </section>
  );
};
