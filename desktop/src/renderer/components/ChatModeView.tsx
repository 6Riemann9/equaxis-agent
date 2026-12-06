import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertCircle,
  ArrowDown
} from "lucide-react";
import type { ChatMessage, DefaultTranscriptView, VerbosityMode } from "@shared/protocol";
import { resolveChatFileTarget } from "../lib/chat-file-links";
import { getDesktopClient } from "../lib/client";
import { computeDistanceFromBottom, computeNextAutoFollowState } from "../lib/scroll-follow";
import { getTranscriptWidthClass, useDesktopStore } from "../store/useDesktopStore";
import { AgentActivityBar } from "./AgentActivityBar";
import { ChatFileLinkPill } from "./ChatFileLinkPill";
import { CodeBlock } from "./CodeBlock";
import { ComposerBox, MessageAttachmentsList } from "./ComposerBox";
import { EquaxisMark } from "./EquaxisMark";
import { NerdChevronIcon } from "./NerdIcons";
import { UserAvatar } from "./UserAvatar";
import {
  CopyMessageButton,
  InlineApprovalsBar,
  PlanConfirmCard,
  SharedToolCard
} from "./chat/ChatMessageShared";

const ChatMarkdown: React.FC<{ text: string }> = ({ text }) => {
  const cwd = useDesktopStore((s) => s.cwd);
  const openPreviewTarget = useDesktopStore((s) => s.openPreviewTarget);
  const openFileEditor = useDesktopStore((s) => s.openFileEditor);

  return (
    <div className="equaxis-markdown">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          code(props) {
            const { className, children, ...rest } = props;
            const raw = String(children ?? "").replace(/\n$/, "");
            const match = /language-([^\s]+)/.exec(className || "");
            const isBlock = Boolean(match) || raw.includes("\n");
            if (!isBlock) {
              const fileTarget = resolveChatFileTarget(raw, cwd);
              if (fileTarget) {
                return <ChatFileLinkPill target={fileTarget} label={children} />;
              }
              return (
                <code
                  {...rest}
                  className="rounded-[5px] bg-[var(--bg-elevated)]/80 px-1.5 py-[1px] font-mono text-[0.88em] text-[var(--accent-primary)]"
                >
                  {children}
                </code>
              );
            }
            return <CodeBlock code={raw} language={match?.[1] || "text"} className="my-3" />;
          },
          a(props) {
            const { href = "", children, ...rest } = props;
            const fileTarget = resolveChatFileTarget(href, cwd);
            return (
              <a
                {...rest}
                href={href}
                onClick={(e) => {
                  if (fileTarget) {
                    e.preventDefault();
                    if (fileTarget.isHtml) {
                      void openPreviewTarget(fileTarget.relPath).catch(() => undefined);
                    } else {
                      void openFileEditor(fileTarget.relPath);
                    }
                  } else if (/^https?:\/\//i.test(href)) {
                    e.preventDefault();
                    void getDesktopClient().openExternal?.(href);
                  }
                }}
              >
                {children}
              </a>
            );
          },
          pre({ children }) {
            return <>{children}</>;
          }
        }}
      >
        {text}
      </Markdown>
    </div>
  );
};

const ThinkingFold: React.FC<{
  thinking: string;
  streaming?: boolean;
  isZh: boolean;
  defaultView: DefaultTranscriptView;
}> = ({ thinking, streaming, isZh, defaultView }) => {
  const [open, setOpen] = useState(
    Boolean(streaming) || defaultView === "thinking" || defaultView === "verbose"
  );
  const [autoFollow, setAutoFollow] = useState(true);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const programmaticRef = useRef(false);
  const lastScrollTopRef = useRef(0);

  useEffect(() => {
    if (defaultView === "thinking" || defaultView === "verbose") {
      setOpen(true);
    } else if (!streaming) {
      setOpen(false);
    }
  }, [defaultView, streaming]);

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
            {isZh ? "思考过程" : "Thinking process"}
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
              {isZh ? "跟随最新" : "Follow"}
            </button>
          )}
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="inline-flex items-center gap-1 tabular-nums font-mono text-[10.5px] text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
          >
            <span>
              {thinking.length} {isZh ? "字" : "chars"}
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

const ChatMessageItem: React.FC<{
  message: ChatMessage;
  isZh: boolean;
  widthClass: string;
  defaultView: DefaultTranscriptView;
  verbosity: VerbosityMode;
  userAvatar: string;
  onExecuteAuto: () => void;
  onExecuteStep: () => void;
  onRefinePlan: () => void;
}> = ({
  message,
  isZh,
  widthClass,
  defaultView,
  verbosity,
  userAvatar,
  onExecuteAuto,
  onExecuteStep,
  onRefinePlan
}) => {
  const locale = isZh ? "zh" : "en";
  if (message.role === "system") {
    return (
      <div className={`mx-auto w-full ${widthClass}`}>
        <div className="flex items-start gap-2.5 rounded-r-xl border-l-2 border-[var(--accent-primary)] bg-[var(--accent-soft)]/70 px-3.5 py-2.5 text-[12.5px] text-[var(--text-primary)]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
          <div className="whitespace-pre-wrap leading-relaxed">{message.text}</div>
        </div>
      </div>
    );
  }

  if (message.role === "user") {
    return (
      <div className={`mx-auto flex w-full ${widthClass} items-end justify-end gap-2.5 py-1`}>
        <div
          className="max-w-[82%] rounded-2xl bg-[var(--bg-surface)]/92 px-4 py-2.5 text-[length:var(--font-transcript-size)] leading-[1.68] text-[var(--text-primary)]"
          style={{ fontFamily: "var(--font-response)" }}
        >
          <div className="whitespace-pre-wrap">{message.text}</div>
          <MessageAttachmentsList attachments={message.attachments} />
        </div>
        {userAvatar && <UserAvatar avatar={userAvatar} sizeClass="h-7 w-7" />}
      </div>
    );
  }

  return (
    <div className={`group mx-auto w-full ${widthClass}`}>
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
              {message.streaming && (
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--status-ok)]">
                  <span className="animate-equaxis-pulse h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
                  {isZh ? "生成中" : "Writing"}
                </span>
              )}
            </div>
            <CopyMessageButton text={message.text} isZh={isZh} />
          </div>

          {message.thinking && (
            <ThinkingFold
              thinking={message.thinking}
              streaming={message.streaming}
              isZh={isZh}
              defaultView={defaultView}
            />
          )}

          {message.tools && message.tools.length > 0 && (
            <div className="mb-3 space-y-0.5">
              {message.tools.map((t) => (
                <SharedToolCard key={t.id} tool={t} verbosity={verbosity} />
              ))}
            </div>
          )}

          {message.text ? (
            <ChatMarkdown text={message.text} />
          ) : (
            message.streaming && (
              <div className="py-1 text-[13px] text-[var(--text-muted)]">
                {isZh ? "正在组织回复…" : "Thinking…"}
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
};

export const ChatModeView: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const sessions = useDesktopStore((s) => s.sessions);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const messagesBySession = useDesktopStore((s) => s.messagesBySession);
  const verbosity = useDesktopStore((s) => s.verbosity);
  const approvals = useDesktopStore((s) => s.approvals);
  const sessionApprovalRules = useDesktopStore((s) => s.sessionApprovalRules);
  const setPermissionMode = useDesktopStore((s) => s.setPermissionMode);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
  const setComposerDraft = useDesktopStore((s) => s.setComposerDraft);
  const resolveApproval = useDesktopStore((s) => s.resolveApproval);
  const revokeSessionApprovalRule = useDesktopStore((s) => s.revokeSessionApprovalRule);
  const abortAgent = useDesktopStore((s) => s.abortAgent);
  const transcriptWidth = useDesktopStore((s) => s.settings.code.transcriptWidth);
  const defaultTranscriptView = useDesktopStore((s) => s.settings.code.defaultTranscriptView);
  const userAvatar = useDesktopStore((s) => s.settings.profile.avatar);
  const widthClass = getTranscriptWidthClass(transcriptWidth);
  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;

  const isZh = locale === "zh";
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const outerStickRef = useRef(true);
  const outerProgrammaticRef = useRef(false);
  const outerLastScrollTopRef = useRef(0);

  const messages = useMemo(
    () => (activeSessionId ? messagesBySession[activeSessionId] ?? [] : []),
    [activeSessionId, messagesBySession]
  );

  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 148,
    overscan: 6
  });

  useEffect(() => {
    outerStickRef.current = true;
    outerProgrammaticRef.current = false;
    setShowScrollBottom(false);
  }, [activeSessionId]);

  // 跟随流式输出滚动到底部
  useEffect(() => {
    if (!outerStickRef.current || showScrollBottom || messages.length === 0) return;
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
  }, [messages, showScrollBottom, virtualizer]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const nextFollow = computeNextAutoFollowState({
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      currentFollow: outerStickRef.current,
      prevScrollTop: outerLastScrollTopRef.current,
      thresholdPx: 48,
      isProgrammatic: outerProgrammaticRef.current
    });
    outerProgrammaticRef.current = false;
    outerLastScrollTopRef.current = el.scrollTop;
    if (nextFollow !== outerStickRef.current) {
      outerStickRef.current = nextFollow;
      setShowScrollBottom(!nextFollow);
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

  const scrollToBottom = () => {
    outerStickRef.current = true;
    outerProgrammaticRef.current = true;
    if (messages.length > 0) {
      virtualizer.scrollToIndex(messages.length - 1, { align: "end" });
    }
    setShowScrollBottom(false);
  };

  const composerNode = (
    <ComposerBox
      mode="chat"
      showEnvBar={false}
      textareaRef={composerTextareaRef}
      placeholder={isZh ? "输入问题..." : "Ask anything..."}
      onSubmitted={() => {
        outerStickRef.current = true;
        outerProgrammaticRef.current = true;
        setShowScrollBottom(false);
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
            {isZh ? "今天想探讨点什么？" : "How can I help you today?"}
          </h1>

          {composerNode}
        </div>
      </div>
    );
  }

  // 对话流视图
  return (
    <div className="relative flex h-full w-full flex-col bg-[var(--bg-canvas)]">
      <div
        ref={scrollRef}
        data-testid="chat-mode-scroll"
        onScroll={handleScroll}
        onWheel={handleOuterWheel}
        onPointerDown={() => {
          virtualizer.cancelScroll();
          outerProgrammaticRef.current = false;
        }}
        className="flex-1 overflow-y-auto px-6 py-8 [overflow-anchor:none]"
      >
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
                  isZh={isZh}
                  widthClass={widthClass}
                  defaultView={defaultTranscriptView}
                  verbosity={verbosity}
                  userAvatar={userAvatar}
                  onExecuteAuto={async () => {
                    await setPermissionMode("acceptEdits");
                    await sendPrompt(
                      isZh
                        ? "请按照以上计划自动应用全部变更。"
                        : "Proceed with the plan and auto-accept edits."
                    );
                  }}
                  onExecuteStep={async () => {
                    await setPermissionMode("default");
                    await sendPrompt(
                      isZh
                        ? "请按照以上计划开始执行，关键变更前逐步请求确认。"
                        : "Proceed step-by-step under Default approval mode."
                    );
                  }}
                  onRefinePlan={() => {
                    setComposerDraft(
                      isZh ? "关于以上计划的修改意见：\n" : "Plan refinement feedback:\n"
                    );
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
            onClick={scrollToBottom}
            style={{ boxShadow: "var(--shadow-popover)" }}
            className={`absolute ${bottomClass} left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3.5 py-1.5 text-[12px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-surface)]`}
          >
            <ArrowDown className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>{isZh ? "回到底部" : "Jump to latest"}</span>
          </button>
        );
      })()}

      {Boolean(activeSession?.isRunning) && (
        <div className="shrink-0 px-6 pb-2">
          <AgentActivityBar
            isRunning={Boolean(activeSession?.isRunning)}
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
