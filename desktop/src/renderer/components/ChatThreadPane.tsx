import React, { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertCircle,
  ArrowDown,
  Check,
  Loader2,
  Lock,
  Maximize2,
  MessageSquarePlus,
  Play,
  ShieldAlert,
  ShieldCheck,
  X
} from "lucide-react";
import type { ChatMessage, DefaultTranscriptView, ToolExecutionCard, VerbosityMode } from "@shared/protocol";
import { formatElapsedCompact } from "../lib/agent-activity";
import { resolveChatFileTarget } from "../lib/chat-file-links";
import { getDesktopClient } from "../lib/client";
import { translate } from "../lib/i18n";
import {
  extractMcpAppResourcesFromToolOutput,
  type McpAppResourceInput
} from "../lib/mcp-apps";
import { computeDistanceFromBottom, computeNextAutoFollowState } from "../lib/scroll-follow";
import { getTranscriptWidthClass, useDesktopStore } from "../store/useDesktopStore";
import { AgentActivityBar } from "./AgentActivityBar";
import { ChatFileLinkPill } from "./ChatFileLinkPill";
import { CodeBlock } from "./CodeBlock";
import { ComposerBox, MessageAttachmentsList } from "./ComposerBox";
import { EquaxisMark } from "./EquaxisMark";
import {
  NerdChevronIcon,
  NerdFileIcon,
  NerdPreviewGlobeIcon,
  NerdSandboxShieldIcon,
  NerdToolIcon
} from "./NerdIcons";
import { UserAvatar } from "./UserAvatar";

// 仅在工具结果出现 ui:// 资源且卡片处于展开态时按需加载 MCP App 安全沙箱视图
const McpAppSandboxView = React.lazy(() =>
  import("./McpAppSandboxView").then((m) => ({ default: m.McpAppSandboxView }))
);

export interface ChatThreadPaneProps {
  sessionId?: string;
  isSplitCompare?: boolean;
  onCloseSplit?: () => void;
}

/**
 * 会话工具卡片内联 MCP App（ui://）紧凑安全沙箱容器：
 * 保留严格 CSP + sandbox="allow-scripts" + nonce 隔离，并支持单条收起/重展与一键展开到 Preview 窗格。
 */
const InlineToolMcpAppCard: React.FC<{
  resource: McpAppResourceInput;
  isZh: boolean;
  theme: "dark" | "light";
  onOpenInPreview: (resource: McpAppResourceInput) => void;
}> = ({ resource, isZh, theme, onOpenInPreview }) => {
  const [collapsed, setCollapsed] = useState(false);
  const cleanTitle = resource.title?.trim();
  const displayTitle = cleanTitle || resource.uri;

  return (
    <div
      data-testid="chat-inline-mcp-app"
      className="ml-3 mt-1.5 border-l-2 border-[var(--accent-primary)]/35 pl-3 py-1"
    >
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <button
          type="button"
          data-testid="chat-inline-mcp-app-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((v) => !v)}
          title={
            collapsed
              ? isZh
                ? "展开内联 MCP App"
                : "Expand inline MCP App"
              : isZh
                ? "收起内联 MCP App"
                : "Collapse inline MCP App"
          }
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
        >
          <NerdChevronIcon
            direction={collapsed ? "right" : "down"}
            className="h-3.5 w-3.5 text-[var(--text-muted)]"
          />
          <NerdSandboxShieldIcon className="h-3.5 w-3.5 text-[var(--status-ok)]" />
          <span className="truncate font-medium text-[var(--text-primary)]">
            {displayTitle}
          </span>
          {cleanTitle && cleanTitle !== resource.uri ? (
            <span className="hidden truncate font-mono text-[10px] text-[var(--text-muted)] sm:inline">
              {resource.uri}
            </span>
          ) : null}
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            className="rounded-md bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {collapsed ? (isZh ? "展开" : "Show") : isZh ? "收起" : "Hide"}
          </button>
          <button
            type="button"
            data-testid="chat-inline-mcp-app-expand-preview"
            onClick={() => onOpenInPreview(resource)}
            className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/20"
          >
            <Maximize2 className="h-2.5 w-2.5 shrink-0" />
            <span>{isZh ? "在预览窗格中展开" : "Expand in Preview"}</span>
          </button>
        </div>
      </div>

      {!collapsed && (
        <Suspense fallback={null}>
          <McpAppSandboxView
            resource={resource}
            isZh={isZh}
            theme={theme}
            compact
            maxHeight={420}
          />
        </Suspense>
      )}
    </div>
  );
};

const ToolCard: React.FC<{ tool: ToolExecutionCard; verbosity: VerbosityMode }> = ({
  tool,
  verbosity
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const theme = useDesktopStore((s) => s.theme);
  const cwd = useDesktopStore((s) => s.cwd);
  const openPreviewTarget = useDesktopStore((s) => s.openPreviewTarget);
  const openFileEditor = useDesktopStore((s) => s.openFileEditor);
  const openMcpAppInPreview = useDesktopStore((s) => s.openMcpAppInPreview);
  const isZh = locale === "zh";
  const [expanded, setExpanded] = useState(
    tool.status === "error" || verbosity === "verbose"
  );
  const mountTimeRef = useRef<number>(Date.now());
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    if (verbosity === "verbose") {
      setExpanded(true);
    } else if (tool.status !== "error") {
      setExpanded(false);
    }
  }, [verbosity, tool.status]);

  const toolFileTarget = useMemo(
    () =>
      tool.status === "done" && tool.argsSummary
        ? resolveChatFileTarget(tool.argsSummary, cwd)
        : null,
    [tool.status, tool.argsSummary, cwd]
  );

  // 仅在非运行态且存在输出时提取 ui:// MCP Apps 资源，无 ui:// 时零额外解析开销
  const mcpAppResources = useMemo(
    () =>
      tool.status !== "running" && tool.output
        ? extractMcpAppResourcesFromToolOutput(tool.output)
        : [],
    [tool.status, tool.output]
  );

  useEffect(() => {
    if (tool.status !== "running") return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 250);
    return () => window.clearInterval(timer);
  }, [tool.status, tool.startedAt]);

  const runningElapsedMs = Math.max(0, now - (tool.startedAt ?? mountTimeRef.current));

  const statusColor =
    tool.status === "running"
      ? "text-[var(--status-ok)]"
      : tool.status === "error"
        ? "text-[var(--status-danger)]"
        : "text-[var(--text-muted)]";

  const statusText =
    tool.status === "running"
      ? translate(locale, "toolRunning")
      : tool.status === "error"
        ? translate(locale, "toolError")
        : translate(locale, "toolDone");

  return (
    <div className="py-0.5">
      <div className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-[11.5px] transition-colors hover:bg-[var(--bg-hover)]/80">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <NerdChevronIcon
            direction="right"
            className={`h-3.5 w-3.5 text-[var(--text-muted)] transition-transform duration-150 ${
              expanded ? "rotate-90" : ""
            }`}
          />
          {tool.status === "running" ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--status-ok)]" />
          ) : (
            <NerdToolIcon
              toolName={tool.name}
              className="h-3.5 w-3.5 text-[var(--accent-primary)]/85"
            />
          )}
          <span className="font-mono font-semibold text-[var(--text-primary)]">{tool.name}</span>
          {tool.argsSummary && (
            <span className="truncate font-mono text-[11px] text-[var(--text-muted)]">
              {tool.argsSummary}
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-2.5">
          {toolFileTarget ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (toolFileTarget.isHtml) {
                  void openPreviewTarget(toolFileTarget.relPath).catch(() => undefined);
                } else {
                  void openFileEditor(toolFileTarget.relPath);
                }
              }}
              title={
                toolFileTarget.isHtml
                  ? isZh
                    ? `在 Preview 中预览 ${toolFileTarget.relPath}`
                    : `Preview ${toolFileTarget.relPath}`
                  : isZh
                    ? `在 Files 中打开 ${toolFileTarget.relPath}`
                    : `Open ${toolFileTarget.relPath} in Files`
              }
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-soft)]"
            >
              {toolFileTarget.isHtml ? (
                <NerdPreviewGlobeIcon className="h-3 w-3" />
              ) : (
                <NerdFileIcon fileName={toolFileTarget.relPath} className="h-3 w-3" />
              )}
              <span>{toolFileTarget.isHtml ? (isZh ? "预览" : "Preview") : isZh ? "打开" : "Open"}</span>
            </button>
          ) : null}
          {tool.status === "running" ? (
            <span className="tabular-nums font-mono text-[10.5px] text-[var(--status-ok)]">
              {formatElapsedCompact(runningElapsedMs)}
            </span>
          ) : (
            typeof tool.durationMs === "number" && (
              <span className="tabular-nums font-mono text-[10.5px] text-[var(--text-muted)]">
                {tool.durationMs}ms
              </span>
            )
          )}
          <span
            className={`inline-flex items-center gap-1.5 text-[10.5px] font-medium ${statusColor}`}
          >
            {tool.status === "running" && (
              <span className="animate-equaxis-pulse h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
            )}
            {statusText}
          </span>
        </div>
      </div>

      {mcpAppResources.length > 0 &&
        mcpAppResources.map((res, idx) => (
          <InlineToolMcpAppCard
            key={`${res.uri}-${idx}`}
            resource={res}
            isZh={isZh}
            theme={theme}
            onOpenInPreview={openMcpAppInPreview}
          />
        ))}

      {expanded && tool.output && (
        <div className="ml-3 mt-1 border-l-2 border-[var(--border-subtle)]/80 pl-3">
          <pre className="max-h-60 overflow-auto rounded-lg bg-[var(--bg-input)]/75 px-3 py-2 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
            {tool.output}
          </pre>
        </div>
      )}
      {expanded && !tool.output && tool.status === "running" && (
        <div className="ml-3 mt-1 border-l-2 border-[var(--status-ok)]/40 pl-3">
          <div className="flex items-center gap-2 rounded-lg bg-[var(--bg-input)]/70 px-3 py-2 font-mono text-[11px] text-[var(--text-muted)]">
            <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--status-ok)]" />
            <span>{locale === "zh" ? "等待命令输出…" : "Waiting for command output…"}</span>
          </div>
        </div>
      )}
    </div>
  );
};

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

const MarkdownContent: React.FC<{ text: string }> = ({ text }) => {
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

const MessageRow: React.FC<{
  message: ChatMessage;
  verbosity: VerbosityMode;
  widthClass: string;
  defaultView: DefaultTranscriptView;
  userAvatar: string;
  onExecuteAuto: () => void;
  onExecuteStep: () => void;
  onRefinePlan: () => void;
}> = ({
  message,
  verbosity,
  widthClass,
  defaultView,
  userAvatar,
  onExecuteAuto,
  onExecuteStep,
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
    <div className={`mx-auto w-full ${widthClass} py-3.5`}>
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

        <span className="tabular-nums font-mono text-[10px]">
          {new Date(message.timestamp).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit"
          })}
        </span>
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
                <ToolCard key={tool.id} tool={tool} verbosity={verbosity} />
              ))}
            </div>
          )}
        </>
      )}

      {message.text && <MarkdownContent text={message.text} />}

      {/* Interactive Plan Confirmation Card */}
      {message.planPending && !message.streaming && (
        <div className="mt-4 rounded-r-xl border-l-2 border-[var(--status-warn)] bg-[var(--status-warn-soft)]/75 p-3.5">
          <div className="flex items-start gap-2.5">
            <NerdSandboxShieldIcon className="mt-0.5 h-4 w-4 text-[var(--status-warn)]" />
            <div className="flex-1">
              <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                {translate(locale, "planConfirmTitle")}
              </div>
              <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                {translate(locale, "planConfirmDesc")}
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={onExecuteAuto}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                >
                  <Play className="h-3 w-3" />
                  {translate(locale, "planExecAuto")}
                </button>
                <button
                  type="button"
                  onClick={onExecuteStep}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  {translate(locale, "planExecStep")}
                </button>
                <button
                  type="button"
                  onClick={onRefinePlan}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-transparent px-2.5 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <MessageSquarePlus className="h-3 w-3" />
                  {translate(locale, "planAddFeedback")}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

function formatApprovalRiskBadge(risk: string | undefined, locale: string) {
  const normalized = String(risk ?? "high").toLowerCase();
  const isZh = locale === "zh";
  switch (normalized) {
    case "blocked":
      return {
        label: isZh ? "已阻断" : "BLOCKED",
        cls: "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
      };
    case "low":
      return {
        label: isZh ? "低风险" : "LOW",
        cls: "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
      };
    case "medium":
      return {
        label: isZh ? "中风险" : "MEDIUM",
        cls: "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
      };
    default:
      return {
        label: isZh ? "高风险" : "HIGH",
        cls: "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
      };
  }
}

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
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const verbosity = useDesktopStore((s) => s.verbosity);
  const approvals = useDesktopStore((s) => s.approvals);
  const sessionApprovalRules = useDesktopStore((s) => s.sessionApprovalRules);
  const transcriptWidth = useDesktopStore((s) => s.settings.code.transcriptWidth);
  const defaultTranscriptView = useDesktopStore((s) => s.settings.code.defaultTranscriptView);
  const userAvatar = useDesktopStore((s) => s.settings.profile.avatar);
  const widthClass = getTranscriptWidthClass(transcriptWidth);

  const setComposerDraft = useDesktopStore((s) => s.setComposerDraft);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
  const abortAgent = useDesktopStore((s) => s.abortAgent);
  const setPermissionMode = useDesktopStore((s) => s.setPermissionMode);
  const setSplitSessionId = useDesktopStore((s) => s.setSplitSessionId);
  const resolveApproval = useDesktopStore((s) => s.resolveApproval);
  const revokeSessionApprovalRule = useDesktopStore((s) => s.revokeSessionApprovalRule);

  const targetSessionId = sessionIdProp ?? activeSessionId;
  const targetSession = sessions.find((s) => s.id === targetSessionId) ?? null;
  const messages = useMemo(
    () => (targetSessionId ? messagesBySession[targetSessionId] ?? [] : []),
    [targetSessionId, messagesBySession]
  );

  const scrollParentRef = useRef<HTMLDivElement>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const [stickToBottom, setStickToBottom] = useState(true);
  const outerStickRef = useRef(true);
  const outerProgrammaticRef = useRef(false);
  const outerLastScrollTopRef = useRef(0);

  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => 148,
    overscan: 6
  });

  useEffect(() => {
    if (!outerStickRef.current || !stickToBottom || messages.length === 0) return;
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
  }, [messages, stickToBottom, virtualizer]);

  const handleScroll = () => {
    const el = scrollParentRef.current;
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
      setStickToBottom(nextFollow);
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

  const enableOuterStick = () => {
    outerStickRef.current = true;
    outerProgrammaticRef.current = true;
    setStickToBottom(true);
  };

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
            title={locale === "zh" ? "关闭分屏对比" : "Close comparison"}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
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
        className="relative min-h-0 flex-1 overflow-y-auto px-4 py-4 [overflow-anchor:none]"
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
                {locale === "zh" ? "今天打算构建什么？" : "What are we building?"}
              </h1>

              {/* Centered Equaxis Workbench Composer */}
              <ComposerBox
                textareaRef={composerTextareaRef}
                onSubmitted={enableOuterStick}
              />
            </div>
          )
        ) : (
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
                    onExecuteAuto={async () => {
                      await setPermissionMode("auto");
                      await sendPrompt(
                        locale === "zh"
                          ? "请按照以上确认的计划，在 Auto 模式下开始执行。"
                          : "Proceed with executing the confirmed plan under Auto mode."
                      );
                    }}
                    onExecuteStep={async () => {
                      await setPermissionMode("default");
                      await sendPrompt(
                        locale === "zh"
                          ? "请按照以上计划开始执行，关键变更前逐步请求确认。"
                          : "Proceed step-by-step under Default approval mode."
                      );
                    }}
                    onRefinePlan={() => {
                      setComposerDraft(
                        locale === "zh"
                          ? "关于以上计划的修改意见：\n"
                          : "Plan refinement feedback:\n"
                      );
                      composerTextareaRef.current?.focus();
                    }}
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Jump to Bottom Floating Pill */}
      {!stickToBottom && messages.length > 0 && (
        <div
          className={`pointer-events-none absolute left-1/2 z-20 -translate-x-1/2 ${
            isSplitCompare ? "bottom-4" : "bottom-40"
          }`}
        >
          <button
            type="button"
            onClick={() => {
              enableOuterStick();
              virtualizer.scrollToIndex(messages.length - 1, { align: "end" });
            }}
            style={{ boxShadow: "var(--shadow-popover)" }}
            className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
          >
            <ArrowDown className="h-3 w-3 text-[var(--accent-primary)]" />
            {translate(locale, "jumpBottom")}
          </button>
        </div>
      )}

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
      {!isSplitCompare && (approvals.length > 0 || sessionApprovalRules.length > 0) && (
        <div
          data-testid="inline-approvals-bar"
          className="shrink-0 space-y-2 border-t border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-4 py-2.5"
        >
          {approvals.map((item) => {
            const riskBadge = formatApprovalRiskBadge(item.risk, locale);
            const canRememberSession =
              !item.isEscalation && String(item.risk).toLowerCase() !== "blocked";
            return (
              <div
                key={item.id}
                className={`mx-auto flex w-full ${widthClass} flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface)] px-3.5 py-2.5 text-[12px] ring-1 ring-[var(--status-warn)]/35`}
              >
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warn)]" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5 font-medium text-[var(--text-primary)]">
                      <span className="font-mono text-[11.5px] text-[var(--status-warn)]">
                        {item.toolName}
                      </span>
                      <span
                        className={`rounded border px-1.5 py-0.2 font-mono text-[10px] font-semibold uppercase ${riskBadge.cls}`}
                      >
                        {riskBadge.label}
                      </span>
                      {item.isEscalation && (
                        <span className="rounded border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--status-danger)]">
                          {locale === "zh" ? "沙箱提权" : "ESCALATION"}
                        </span>
                      )}
                      {item.ruleId && (
                        <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-muted)]">
                          {item.ruleId}
                        </span>
                      )}
                      {item.timeoutMs !== undefined && (
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          {item.timeoutMs === 0
                            ? locale === "zh"
                              ? "不超时"
                              : "No timeout"
                            : `${Math.max(1, Math.round(item.timeoutMs / 1000))}s`}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-secondary)]">
                      {item.summary}
                    </div>
                    {item.reason && item.reason !== item.summary && (
                      <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        {item.reason}
                      </div>
                    )}
                    {item.allowHint && (
                      <div className="mt-1 rounded bg-[var(--bg-canvas)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                        {locale === "zh" ? "放行建议：" : "Allow hint: "}
                        {item.allowHint}
                      </div>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void resolveApproval(item.id, "approve")}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--status-ok)]/45 bg-[var(--status-ok-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--status-ok)] transition-colors hover:bg-[var(--status-ok)]/18"
                  >
                    <Check className="h-3 w-3" />
                    {locale === "zh" ? "批准" : "Approve"}
                  </button>
                  {canRememberSession && (
                    <button
                      type="button"
                      onClick={() => void resolveApproval(item.id, "approve_session")}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/18"
                    >
                      <ShieldCheck className="h-3 w-3" />
                      {locale === "zh" ? "允许本会话" : "Allow Session"}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void resolveApproval(item.id, "deny")}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--status-danger)] hover:bg-[var(--status-danger)]/15"
                  >
                    <X className="h-3 w-3" />
                    {locale === "zh" ? "拒绝" : "Deny"}
                  </button>
                </div>
              </div>
            );
          })}
          {sessionApprovalRules.length > 0 && (
            <div
              data-testid="session-approval-rules-bar"
              className={`mx-auto flex w-full ${widthClass} flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11px]`}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 font-medium text-[var(--text-secondary)]">
                  <ShieldCheck className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                  {locale === "zh" ? "本会话已放行规则" : "Session Allow Rules"}
                </span>
                {sessionApprovalRules.map((rule) => (
                  <span
                    key={rule.id}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-primary)]"
                  >
                    <span>{rule.signature}</span>
                    <button
                      type="button"
                      title={locale === "zh" ? "撤销该会话放行规则" : "Revoke rule"}
                      onClick={() => void revokeSessionApprovalRule({ id: rule.id })}
                      className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--status-danger)]"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  </span>
                ))}
              </div>
              <button
                type="button"
                onClick={() => void revokeSessionApprovalRule({})}
                className="text-[10.5px] text-[var(--text-muted)] hover:text-[var(--status-danger)]"
              >
                {locale === "zh" ? "全部撤销" : "Clear all"}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Docked Bottom Composer when Conversation is Active */}
      {!isSplitCompare && messages.length > 0 && (
        <div className="shrink-0 bg-[var(--bg-canvas)] px-4 pb-3 pt-2">
          <ComposerBox
            textareaRef={composerTextareaRef}
            onSubmitted={enableOuterStick}
          />
        </div>
      )}
    </section>
  );
};
