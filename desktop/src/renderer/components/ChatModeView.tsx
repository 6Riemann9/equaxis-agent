import React, { useEffect, useMemo, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertCircle,
  ArrowDown,
  Brain
} from "lucide-react";
import type { ChatMessage, DefaultTranscriptView } from "@shared/protocol";
import { resolveChatFileTarget } from "../lib/chat-file-links";
import { getDesktopClient } from "../lib/client";
import { getTranscriptWidthClass, useDesktopStore } from "../store/useDesktopStore";
import { ChatFileLinkPill } from "./ChatFileLinkPill";
import { CodeBlock } from "./CodeBlock";
import { ComposerBox, MessageAttachmentsList } from "./ComposerBox";
import { EquaxisMark } from "./EquaxisMark";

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
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[12px] text-[var(--accent-primary)]"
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
  return (
    <div className="mb-2.5 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-3 py-1.5 text-[11.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]"
      >
        <span className="flex items-center gap-1.5 font-medium">
          <Brain
            className={`h-3.5 w-3.5 text-[var(--accent-primary)] ${streaming ? "animate-pulse" : ""}`}
          />
          <span>{isZh ? "思考过程" : "Thinking process"}</span>
        </span>
        <span className="tabular-nums font-mono text-[10.5px] text-[var(--text-muted)]">
          {thinking.length} {isZh ? "字" : "chars"} {open ? "▲" : "▼"}
        </span>
      </button>
      {open && (
        <div className="max-h-56 overflow-y-auto border-t border-[var(--border-subtle)] px-3.5 py-2.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-[var(--text-secondary)]">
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
  userAvatar: string;
}> = ({ message, isZh, widthClass, defaultView, userAvatar }) => {
  if (message.role === "system") {
    return (
      <div className={`mx-auto w-full ${widthClass}`}>
        <div className="flex items-start gap-2.5 rounded-xl border border-[var(--accent-primary)]/30 bg-[var(--accent-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--text-primary)]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
          <div className="whitespace-pre-wrap leading-relaxed">{message.text}</div>
        </div>
      </div>
    );
  }

  if (message.role === "user") {
    return (
      <div className={`mx-auto flex w-full ${widthClass} items-end justify-end gap-2`}>
        <div className="max-w-[82%] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5 text-[14px] leading-relaxed text-[var(--text-primary)]">
          <div className="whitespace-pre-wrap">{message.text}</div>
          <MessageAttachmentsList attachments={message.attachments} />
        </div>
        {userAvatar && (
          <span
            aria-hidden="true"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[11px] font-semibold text-[var(--accent-primary)]"
          >
            {userAvatar.slice(0, 2)}
          </span>
        )}
      </div>
    );
  }

  return (
    <div className={`mx-auto w-full ${widthClass}`}>
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[var(--text-primary)]">
          <EquaxisMark className="h-3.5 w-3.5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex items-center gap-2 text-[11.5px] text-[var(--text-muted)]">
            <span className="font-medium text-[var(--text-secondary)]">Equaxis</span>
            {message.modelLabel && (
              <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10px]">
                {message.modelLabel}
              </span>
            )}
            {message.streaming && (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--accent-primary)]">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--accent-primary)]" />
                {isZh ? "生成中" : "Writing"}
              </span>
            )}
          </div>

          {message.thinking && (
            <ThinkingFold
              thinking={message.thinking}
              streaming={message.streaming}
              isZh={isZh}
              defaultView={defaultView}
            />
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
        </div>
      </div>
    </div>
  );
};

export const ChatModeView: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const messagesBySession = useDesktopStore((s) => s.messagesBySession);
  const transcriptWidth = useDesktopStore((s) => s.settings.code.transcriptWidth);
  const defaultTranscriptView = useDesktopStore((s) => s.settings.code.defaultTranscriptView);
  const userAvatar = useDesktopStore((s) => s.settings.profile.avatar);
  const widthClass = getTranscriptWidthClass(transcriptWidth);

  const isZh = locale === "zh";
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const messages = useMemo(
    () => (activeSessionId ? messagesBySession[activeSessionId] ?? [] : []),
    [activeSessionId, messagesBySession]
  );

  // 跟随流式输出滚动到底部
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || showScrollBottom) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, showScrollBottom]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowScrollBottom(distanceFromBottom > 120);
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setShowScrollBottom(false);
  };

  const composerNode = (
    <ComposerBox
      mode="chat"
      showEnvBar={false}
      placeholder={isZh ? "输入问题..." : "Ask anything..."}
      onSubmitted={() => setShowScrollBottom(false)}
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
        onScroll={handleScroll}
        className="flex-1 space-y-7 overflow-y-auto px-6 py-8"
      >
        {messages.map((msg) => (
          <ChatMessageItem
            key={msg.id}
            message={msg}
            isZh={isZh}
            widthClass={widthClass}
            defaultView={defaultTranscriptView}
            userAvatar={userAvatar}
          />
        ))}
      </div>

      {showScrollBottom && (
        <button
          type="button"
          onClick={scrollToBottom}
          style={{ boxShadow: "var(--shadow-popover)" }}
          className="absolute bottom-36 left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3.5 py-1.5 text-[12px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-surface)]"
        >
          <ArrowDown className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{isZh ? "回到底部" : "Jump to latest"}</span>
        </button>
      )}

      <div className="shrink-0 bg-gradient-to-t from-[var(--bg-canvas)] via-[var(--bg-canvas)] to-transparent px-6 pt-2 pb-5">
        {composerNode}
      </div>
    </div>
  );
};
export default ChatModeView;
