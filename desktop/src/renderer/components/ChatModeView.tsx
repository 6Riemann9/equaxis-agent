import React, { useEffect, useMemo, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Brain,
  ChevronDown,
  MessageSquarePlus,
  Sparkles,
  Square
} from "lucide-react";
import type { ChatMessage, DefaultTranscriptView } from "@shared/protocol";
import { getTranscriptWidthClass, useDesktopStore } from "../store/useDesktopStore";
import { CodeBlock } from "./CodeBlock";
import { EquaxisMark } from "./EquaxisMark";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"] as const;

const ChatMarkdown: React.FC<{ text: string }> = ({ text }) => (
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
        pre({ children }) {
          return <>{children}</>;
        }
      }}
    >
      {text}
    </Markdown>
  </div>
);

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
        <div className="max-w-[82%] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5 text-[14px] leading-relaxed text-[var(--text-primary)] shadow-xs">
          <div className="whitespace-pre-wrap">{message.text}</div>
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
        <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[var(--accent-primary)]">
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
  const sessions = useDesktopStore((s) => s.sessions);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const messagesBySession = useDesktopStore((s) => s.messagesBySession);
  const models = useDesktopStore((s) => s.models);
  const activeModel = useDesktopStore((s) => s.activeModel);
  const thinkingLevel = useDesktopStore((s) => s.thinkingLevel);
  const transcriptWidth = useDesktopStore((s) => s.settings.code.transcriptWidth);
  const defaultTranscriptView = useDesktopStore((s) => s.settings.code.defaultTranscriptView);
  const userAvatar = useDesktopStore((s) => s.settings.profile.avatar);
  const widthClass = getTranscriptWidthClass(transcriptWidth);

  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
  const abortAgent = useDesktopStore((s) => s.abortAgent);
  const setModel = useDesktopStore((s) => s.setModel);
  const setThinkingLevel = useDesktopStore((s) => s.setThinkingLevel);
  const createSession = useDesktopStore((s) => s.createSession);

  const isZh = locale === "zh";
  const [draft, setDraft] = useState("");
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );
  const messages = useMemo(
    () => (activeSessionId ? messagesBySession[activeSessionId] ?? [] : []),
    [activeSessionId, messagesBySession]
  );
  const isRunning = Boolean(activeSession?.isRunning);

  const currentModelLabel = useMemo(() => {
    if (!activeModel) {
      return isZh ? "默认模型" : "Default model";
    }
    const found = models.find(
      (m) => m.provider === activeModel.provider && m.id === activeModel.id
    );
    return found?.name || activeModel.id;
  }, [activeModel, models, isZh]);

  // 自动调整输入框高度
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(200, Math.max(48, el.scrollHeight))}px`;
  }, [draft]);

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

  const handleSend = async (overrideText?: string) => {
    const text = (overrideText ?? draft).trim();
    if (!text || isRunning) return;
    if (!overrideText) setDraft("");
    setShowScrollBottom(false);
    // 通用问答模式显式传空 reviewComments，避免携带 Code 模式待发评审
    await sendPrompt(text, []);
  };

  const cycleThinking = () => {
    const idx = THINKING_LEVELS.indexOf(
      thinkingLevel as (typeof THINKING_LEVELS)[number]
    );
    const next = THINKING_LEVELS[(idx + 1) % THINKING_LEVELS.length] ?? "medium";
    void setThinkingLevel(next);
  };

  const composerCard = (
    <div className={`relative mx-auto w-full ${widthClass}`}>
      <div className="rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-input)] px-4 pt-3.5 pb-2.5 shadow-sm transition-colors focus-within:border-[var(--accent-primary)]/70">
        <textarea
          ref={textareaRef}
          rows={2}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void handleSend();
            }
          }}
          placeholder={
            isZh
              ? "输入任何问题、方案探讨或写作任务… (Enter 发送，Shift+Enter 换行)"
              : "Ask anything, brainstorm ideas, or draft text… (Enter to send, Shift+Enter for newline)"
          }
          className="max-h-[200px] min-h-[48px] w-full resize-none bg-transparent text-[14.5px] leading-relaxed text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none"
        />

        <div className="mt-2 flex items-center justify-between gap-2 pt-1">
          <div className="flex items-center gap-1.5">
            {/* 模型选择 */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setModelMenuOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span className="max-w-[180px] truncate font-medium">{currentModelLabel}</span>
                <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              </button>

              {modelMenuOpen && (
                <div className="absolute bottom-full left-0 z-30 mb-1.5 max-h-64 w-64 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1 shadow-xl">
                  {models.length === 0 ? (
                    <div className="px-3 py-2 text-[12px] text-[var(--text-muted)]">
                      {isZh ? "未探测到可用模型" : "No models detected"}
                    </div>
                  ) : (
                    models.map((m) => {
                      const active =
                        activeModel?.provider === m.provider && activeModel?.id === m.id;
                      return (
                        <button
                          key={`${m.provider}:${m.id}`}
                          type="button"
                          onClick={() => {
                            void setModel(m.provider, m.id);
                            setModelMenuOpen(false);
                          }}
                          className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors ${
                            active
                              ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                              : "text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                          }`}
                        >
                          <span className="truncate font-medium">{m.name || m.id}</span>
                          <span className="ml-2 shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                            {m.provider}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              )}
            </div>

            {/* 推理深度微胶囊 */}
            <button
              type="button"
              onClick={cycleThinking}
              title={isZh ? "点击切换推理思考强度" : "Cycle thinking level"}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]"
            >
              <Sparkles className="h-3 w-3 text-[var(--accent-primary)]" />
              <span>{isZh ? "思考" : "Think"}: {thinkingLevel}</span>
            </button>
          </div>

          <div className="flex items-center gap-2">
            {messages.length > 0 && (
              <button
                type="button"
                onClick={() => void createSession()}
                title={isZh ? "开启新对话" : "New chat"}
                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <MessageSquarePlus className="h-3.5 w-3.5" />
                <span>{isZh ? "新对话" : "New"}</span>
              </button>
            )}

            {isRunning ? (
              <button
                type="button"
                onClick={() => void abortAgent()}
                aria-label={isZh ? "停止生成" : "Stop generating"}
                className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-primary)] text-white transition-colors hover:bg-[var(--accent-hover)]"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleSend()}
                disabled={!draft.trim()}
                aria-label={isZh ? "发送消息" : "Send message"}
                className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-primary)] text-white transition-all hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-35"
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  // 空状态：居中简洁欢迎标题与输入框
  if (messages.length === 0) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center overflow-y-auto bg-[var(--bg-canvas)] px-6 py-10">
        <div className={`flex w-full ${widthClass} flex-col items-center`}>
          <div className="mb-4 flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--accent-soft)] text-[var(--accent-primary)]">
            <EquaxisMark className="h-6 w-6" />
          </div>

          <h1 className="font-display-equaxis text-center text-[32px] font-semibold tracking-tight text-[var(--text-primary)] sm:text-[36px]">
            {isZh ? "今天想探讨点什么？" : "How can I help you today?"}
          </h1>
          <p className="mt-2 mb-7 text-center text-[13.5px] text-[var(--text-secondary)]">
            {isZh
              ? "专注通用问答、方案推演与文字创作 · 无代码工具栏干扰"
              : "Focused general conversation, reasoning & writing — free of workspace clutter"}
          </p>

          {composerCard}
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
          className="absolute bottom-36 left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3.5 py-1.5 text-[12px] text-[var(--text-primary)] shadow-lg transition-colors hover:bg-[var(--bg-surface)]"
        >
          <ArrowDown className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{isZh ? "回到底部" : "Jump to latest"}</span>
        </button>
      )}

      <div className="shrink-0 bg-gradient-to-t from-[var(--bg-canvas)] via-[var(--bg-canvas)] to-transparent px-6 pt-2 pb-5">
        {composerCard}
      </div>
    </div>
  );
};
export default ChatModeView;
