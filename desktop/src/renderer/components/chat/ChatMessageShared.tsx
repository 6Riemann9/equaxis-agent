/**
 * 共享对话消息卡片组件：供 `ChatThreadPane`（Code 分屏工作台）与 `ChatModeView`（纯净对话视图）复用。
 * 包含：
 * - 助手消息悬浮一键复制按钮 `CopyMessageButton`
 * - 工具调用卡片 `ToolCard`（含内联 `ui://` MCP App 沙箱展开/收起）
 * - Plan 模式交互确认卡片 `PlanConfirmCard`
 * - 可展开全文摘要与实时 1s 倒计时的审批队列栏 `InlineApprovalsBar`
 */
import React, { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  Loader2,
  Maximize2,
  MessageSquarePlus,
  Play,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X
} from "lucide-react";
import type {
  ApprovalDecision,
  ApprovalItem,
  DefaultTranscriptView,
  SessionApprovalRuleItem,
  ToolExecutionCard,
  VerbosityMode
} from "@shared/protocol";
import { isSameCommandOrSummary } from "@shared/approval-notice";
import { formatElapsedCompact } from "../../lib/agent-activity";
import { localizeApprovalReason } from "../../lib/approval-display";
import { resolveChatFileTarget } from "../../lib/chat-file-links";
import { splitTextByFindQuery, type ChatFindSection } from "../../lib/chat-find";
import { extractThinkingPreview, isShortCompactThinking } from "../../lib/chat-turn-groups";
import { type Locale, type TranslatorFn, useT } from "../../lib/i18n";
import { extractMcpAppResourcesFromToolOutput, type McpAppResourceInput } from "../../lib/mcp-apps";
import { computeNextAutoFollowState } from "../../lib/scroll-follow";
import { useDesktopStore } from "../../store/useDesktopStore";
import { ImageLightbox } from "../ImageLightbox";
import {
  NerdChevronIcon,
  NerdFileIcon,
  NerdPreviewGlobeIcon,
  NerdSandboxShieldIcon,
  NerdToolIcon
} from "../NerdIcons";
import { isSwarmToolName, SwarmToolOpenPill } from "../swarm/SwarmLaunchCard";
import { PaneErrorBoundary } from "../ui/PaneErrorBoundary";
import { AskUserPromptCard } from "./AskUserPromptCard";
import { ToolApprovalHeader } from "./ToolApprovalHeader";

const McpAppSandboxView = React.lazy(() =>
  import("../McpAppSandboxView").then((m) => ({ default: m.McpAppSandboxView }))
);

function resolveSharedLocale(locale?: Locale, legacyIsZh?: boolean): Locale | undefined {
  if (locale) return locale;
  if (legacyIsZh === true) return "zh";
  if (legacyIsZh === false) return "en";
  return undefined;
}

/** 高亮展示匹配页内搜索关键词的纯文本片段 */
export const HighlightedText: React.FC<{
  text: string;
  query?: string;
  active?: boolean;
}> = ({ text, query = "", active = false }) => {
  const clean = query.trim();
  if (!clean) return <>{text}</>;
  const segs = splitTextByFindQuery(text, clean);
  if (!segs.some((s) => s.match)) return <>{text}</>;
  return (
    <>
      {segs.map((seg, idx) =>
        seg.match ? (
          <mark
            key={idx}
            data-testid="chat-find-highlight"
            data-find-active={active ? "true" : undefined}
            className={
              active
                ? "rounded-sm bg-[var(--accent-primary)]/35 px-0.5 text-[var(--text-primary)] ring-1 ring-[var(--accent-primary)]"
                : "rounded-sm bg-[var(--status-warn-soft)] px-0.5 text-[var(--text-primary)]"
            }
          >
            {seg.text}
          </mark>
        ) : (
          <React.Fragment key={idx}>{seg.text}</React.Fragment>
        )
      )}
    </>
  );
};

/** 历史消息气泡中的可点击图片附件按钮（点击打开 ImageLightbox 预览） */
export const SharedAttachmentImageButton: React.FC<{
  src: string;
  name: string;
  locale: Locale;
}> = ({ src, name, locale }) => {
  const t = useT(locale);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        data-testid="chat-attachment-image-btn"
        onClick={() => setLightboxOpen(true)}
        aria-label={t("chatTools.openImageLightbox", { name })}
        title={t("chatTools.openImageLightbox", { name })}
        className="inline-flex max-w-[180px] items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 pl-1 pr-2 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)] hover:text-[var(--text-primary)]"
      >
        <img src={src} alt={name} className="h-7 w-7 shrink-0 rounded-md object-cover" />
        <span className="truncate font-medium text-[var(--text-primary)]">{name}</span>
      </button>
      <ImageLightbox
        open={lightboxOpen}
        src={src}
        alt={name}
        locale={locale}
        onClose={() => setLightboxOpen(false)}
      />
    </>
  );
};

/** 共享可折叠推理思考区（支持多步紧凑摘要、流式自动跟随与 Ctrl+F 命中高亮/自动展开） */
export const SharedThinkingFold: React.FC<{
  thinking: string;
  streaming?: boolean;
  verbosity?: VerbosityMode;
  defaultView: DefaultTranscriptView;
  highlightQuery?: string;
  isActiveFindHit?: boolean;
  titleText?: string;
  followText?: string;
  charsText?: string;
  compact?: boolean;
  bulkExpanded?: { expanded: boolean; version: number } | null;
}> = ({
  thinking,
  streaming,
  verbosity = "normal",
  defaultView,
  highlightQuery = "",
  isActiveFindHit = false,
  titleText,
  followText,
  charsText,
  compact = false,
  bulkExpanded = null
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const t = useT(locale);
  const preferExpanded =
    Boolean(streaming) || verbosity === "verbose" || defaultView === "thinking" || defaultView === "verbose";
  const [open, setOpen] = useState(preferExpanded);
  const [autoFollow, setAutoFollow] = useState(true);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const programmaticRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const lastBulkVersionRef = useRef<number | null>(null);

  useEffect(() => {
    if (verbosity === "verbose" || defaultView === "thinking" || defaultView === "verbose") {
      setOpen(true);
    } else if (!streaming) {
      setOpen(false);
    }
  }, [verbosity, defaultView, streaming]);

  useEffect(() => {
    if (!bulkExpanded || bulkExpanded.version === lastBulkVersionRef.current) return;
    lastBulkVersionRef.current = bulkExpanded.version;
    setOpen(bulkExpanded.expanded);
  }, [bulkExpanded]);

  useEffect(() => {
    if (isActiveFindHit && highlightQuery.trim()) setOpen(true);
  }, [isActiveFindHit, highlightQuery]);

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
    if (!el || el.scrollHeight <= el.clientHeight + 1) return;
    e.stopPropagation();
    programmaticRef.current = false;
    if (e.deltaY < 0 && stickRef.current) {
      stickRef.current = false;
      setAutoFollow(false);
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

  // 多步过程中简短的一句话思考免折叠直接内联展示，彻底消除无意义的二次点击
  if (compact && !streaming && isShortCompactThinking(thinking)) {
    return (
      <div
        data-testid="thinking-compact-inline"
        className="flex items-start gap-2 rounded-md px-2 py-0.5 text-[11.5px] leading-[1.55] text-[var(--text-muted)]"
      >
        <span
          aria-hidden="true"
          className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--text-muted)]/45"
        />
        <div
          className="min-w-0 flex-1 whitespace-pre-wrap"
          style={{ fontFamily: "var(--font-response)" }}
        >
          <HighlightedText text={thinking.trim()} query={highlightQuery} active={isActiveFindHit} />
        </div>
      </div>
    );
  }

  const previewText = extractThinkingPreview(thinking, compact ? 84 : 64);
  const resolvedTitle = titleText ?? t("thinkingLabel");
  const resolvedChars = charsText ?? t("chatTools.thinkingChars", { count: thinking.length });

  return (
    <div className={compact ? "py-0.5" : "mb-2.5"}>
      <div
        className={`flex w-full items-center justify-between gap-2 rounded-lg transition-colors hover:bg-[var(--bg-hover)]/75 ${
          compact
            ? "px-2 py-0.5 text-[11.5px] text-[var(--text-muted)]"
            : "px-2 py-1 text-[12px] text-[var(--text-secondary)]"
        }`}
      >
        <button
          type="button"
          data-testid="thinking-fold-toggle"
          aria-expanded={open}
          aria-label={t("chatTools.thinkingAriaLabel")}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            {compact ? (
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  streaming
                    ? "animate-equaxis-pulse bg-[var(--accent-primary)]"
                    : "bg-[var(--text-muted)]/55"
                }`}
              />
            ) : (
              <Sparkles
                aria-hidden="true"
                className={`h-3.5 w-3.5 shrink-0 ${
                  streaming
                    ? "animate-equaxis-pulse text-[var(--accent-primary)]"
                    : "text-[var(--text-muted)]"
                }`}
              />
            )}
            {compact ? (
              <span
                className={`min-w-0 truncate ${
                  streaming
                    ? "font-medium text-[var(--text-primary)]"
                    : open
                      ? "font-medium text-[var(--text-secondary)]"
                      : "text-[var(--text-muted)]"
                }`}
              >
                {open || !previewText ? resolvedTitle : previewText}
              </span>
            ) : (
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className={`shrink-0 font-medium ${streaming ? "text-[var(--text-primary)]" : ""}`}>
                  {resolvedTitle}
                </span>
                {!open && previewText && (
                  <span className="min-w-0 truncate font-normal text-[var(--text-muted)]">
                    · {previewText}
                  </span>
                )}
              </span>
            )}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 tabular-nums font-mono text-[10.5px] text-[var(--text-muted)]">
            <span>{resolvedChars}</span>
            <NerdChevronIcon
              direction={open ? "down" : "right"}
              className="h-3 w-3 shrink-0 transition-transform duration-150"
            />
          </span>
        </button>
        {open && streaming && !autoFollow && (
          <button
            type="button"
            data-testid="thinking-follow-btn"
            onClick={handleResumeFollow}
            className="shrink-0 rounded-full bg-[var(--status-ok-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--status-ok)] transition-colors hover:bg-[var(--status-ok)]/20"
          >
            {followText ?? t("chatTools.thinkingFollow")}
          </button>
        )}
      </div>
      {open && (
        <div
          ref={bodyRef}
          onWheel={handleBodyWheel}
          onPointerDown={() => { programmaticRef.current = false; }}
          onScroll={handleBodyScroll}
          className={`mt-1 ml-2 overflow-y-auto overscroll-contain border-l whitespace-pre-wrap text-[var(--text-secondary)] [overflow-anchor:none] ${
            compact
              ? "max-h-56 pl-3 py-0.5 text-[11.5px] leading-[1.62]"
              : "max-h-60 border-l-2 pl-3.5 py-1 text-[12.5px] leading-[1.72]"
          } ${streaming ? "border-[var(--accent-primary)]/45" : "border-[var(--border-subtle)]/85"}`}
          style={{ fontFamily: "var(--font-response)" }}
        >
          <HighlightedText text={thinking} query={highlightQuery} active={isActiveFindHit} />
        </div>
      )}
    </div>
  );
};

export const CopyMessageButton: React.FC<{ text: string; locale?: Locale } & Partial<{ isZh: boolean }>> = ({
  text,
  isZh,
  locale
}) => {
  const t = useT(resolveSharedLocale(locale, isZh));
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  if (!text.trim()) return null;

  const handleCopy = () => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => undefined);
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      title={copied ? t("ccs.chat.copied") : t("ccs.chat.copyResponse")}
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)] opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
    >
      {copied ? (
        <>
          <Check className="h-3 w-3 text-[var(--status-ok)]" />
          <span className="text-[var(--status-ok)]">{t("ccs.chat.copied")}</span>
        </>
      ) : (
        <>
          <Copy className="h-3 w-3" />
          <span>{t("ccs.chat.copy")}</span>
        </>
      )}
    </button>
  );
};

const InlineToolMcpAppCard: React.FC<{
  resource: McpAppResourceInput;
  locale: Locale;
  theme: "dark" | "light";
  onOpenInPreview: (resource: McpAppResourceInput) => void;
}> = ({ resource, locale, theme, onOpenInPreview }) => {
  const t = useT(locale);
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
          title={collapsed ? t("ccs.chat.expandMcpApp") : t("ccs.chat.collapseMcpApp")}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
        >
          <NerdChevronIcon
            direction={collapsed ? "right" : "down"}
            className="h-3.5 w-3.5 text-[var(--text-muted)]"
          />
          <NerdSandboxShieldIcon className="h-3.5 w-3.5 text-[var(--status-ok)]" />
          <span className="truncate font-medium text-[var(--text-primary)]">{displayTitle}</span>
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
            {collapsed ? t("ccs.chat.show") : t("ccs.chat.hide")}
          </button>
          <button
            type="button"
            data-testid="chat-inline-mcp-app-expand-preview"
            onClick={() => onOpenInPreview(resource)}
            className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/20"
          >
            <Maximize2 className="h-2.5 w-2.5 shrink-0" />
            <span>{t("ccs.chat.expandInPreview")}</span>
          </button>
        </div>
      </div>

      {!collapsed && (
        <PaneErrorBoundary paneId="mcp-app-inline" isZh={locale === "zh"} compact resetKey={resource.uri}>
          <Suspense fallback={null}>
            <McpAppSandboxView resource={resource} isZh={locale === "zh"} theme={theme} compact maxHeight={420} />
          </Suspense>
        </PaneErrorBoundary>
      )}
    </div>
  );
};

export const SharedToolCard: React.FC<{
  tool: ToolExecutionCard;
  verbosity: VerbosityMode;
  highlightQuery?: string;
  activeFindSection?: ChatFindSection | null;
}> = ({
  tool,
  verbosity,
  highlightQuery = "",
  activeFindSection = null
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const theme = useDesktopStore((s) => s.theme);
  const cwd = useDesktopStore((s) => s.cwd);
  const openPreviewTarget = useDesktopStore((s) => s.openPreviewTarget);
  const openFileEditor = useDesktopStore((s) => s.openFileEditor);
  const openMcpAppInPreview = useDesktopStore((s) => s.openMcpAppInPreview);
  const t = useT(locale);
  const [expanded, setExpanded] = useState(tool.status === "error" || verbosity === "verbose");
  const userToggledRef = useRef(false);
  const mountTimeRef = useRef<number>(Date.now());
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    userToggledRef.current = false;
    if (verbosity === "verbose") setExpanded(true);
    else if (tool.status !== "error") setExpanded(false);
  }, [verbosity]);

  useEffect(() => {
    if (tool.status === "error") {
      setExpanded(true);
    }
  }, [tool.status]);

  useEffect(() => {
    const q = highlightQuery.trim().toLowerCase();
    if (activeFindSection === "toolOutput" && q && tool.output?.toLowerCase().includes(q)) {
      setExpanded(true);
    }
  }, [activeFindSection, highlightQuery, tool.output]);

  const toolFileTarget = useMemo(
    () => (tool.status === "done" && tool.argsSummary ? resolveChatFileTarget(tool.argsSummary, cwd) : null),
    [tool.status, tool.argsSummary, cwd]
  );

  const mcpAppResources = useMemo(
    () => (tool.status !== "running" && tool.output ? extractMcpAppResourcesFromToolOutput(tool.output) : []),
    [tool.status, tool.output]
  );

  useEffect(() => {
    if (tool.status !== "running") return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [tool.status, tool.startedAt]);

  const runningElapsedMs = Math.max(0, now - (tool.startedAt ?? mountTimeRef.current));
  const statusColor =
    tool.status === "running"
      ? "text-[var(--status-ok)]"
      : tool.status === "error"
        ? "text-[var(--status-danger)]"
        : tool.status === "aborted"
          ? "text-[var(--status-warn)]"
          : "text-[var(--text-muted)]";
  const statusText =
    tool.status === "running"
      ? t("toolRunning")
      : tool.status === "error"
        ? t("toolError")
        : tool.status === "aborted"
          ? t("toolAborted")
          : t("toolDone");

  return (
    <div className="py-0.5" data-tool-status={tool.status}>
      {tool.approval && (
        <ToolApprovalHeader
          approval={tool.approval}
          toolArgsSummary={tool.argsSummary}
          locale={locale}
        />
      )}
      <div className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-[11.5px] transition-colors hover:bg-[var(--bg-hover)]/80">
        <button
          type="button"
          onClick={() => {
            userToggledRef.current = true;
            setExpanded((v) => !v);
          }}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <NerdChevronIcon
            direction={expanded ? "down" : "right"}
            className="h-3.5 w-3.5 text-[var(--text-muted)] transition-transform duration-150"
          />
          {tool.status === "running" ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--status-ok)]" />
          ) : (
            <NerdToolIcon toolName={tool.name} className="h-3.5 w-3.5 text-[var(--accent-primary)]/85" />
          )}
          <span className="font-mono font-semibold text-[var(--text-primary)]">{tool.name}</span>
          {tool.argsSummary && (
            <span className="truncate font-mono text-[11px] text-[var(--text-muted)]">
              <HighlightedText text={tool.argsSummary} query={highlightQuery} active={activeFindSection === "toolArgs"} />
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-2.5">
          {isSwarmToolName(tool.name) && <SwarmToolOpenPill tool={tool} locale={locale} />}
          {toolFileTarget ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (toolFileTarget.isHtml) void openPreviewTarget(toolFileTarget.relPath).catch(() => undefined);
                else void openFileEditor(toolFileTarget.relPath);
              }}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-soft)]"
            >
              {toolFileTarget.isHtml ? (
                <NerdPreviewGlobeIcon className="h-3 w-3" />
              ) : (
                <NerdFileIcon fileName={toolFileTarget.relPath} className="h-3 w-3" />
              )}
              <span>{toolFileTarget.isHtml ? t("ccs.chat.preview") : t("ccs.chat.open")}</span>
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
          <span className={`inline-flex items-center gap-1.5 text-[10.5px] font-medium ${statusColor}`}>
            {tool.status === "running" && (
              <span className="animate-equaxis-pulse h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
            )}
            {statusText}
          </span>
        </div>
      </div>

      {mcpAppResources.map((res, idx) => (
        <InlineToolMcpAppCard
          key={`${res.uri}-${idx}`}
          resource={res}
          locale={locale}
          theme={theme}
          onOpenInPreview={openMcpAppInPreview}
        />
      ))}

      {expanded && tool.output && (
        <div className="ml-3 mt-1 border-l-2 border-[var(--border-subtle)]/80 pl-3">
          <pre className="max-h-60 overflow-auto rounded-lg bg-[var(--bg-input)]/75 px-3 py-2 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
            <HighlightedText text={tool.output} query={highlightQuery} active={activeFindSection === "toolOutput"} />
          </pre>
        </div>
      )}
      {expanded && !tool.output && tool.status === "running" && (
        <div className="ml-3 mt-1 border-l-2 border-[var(--status-ok)]/40 pl-3">
          <div className="flex items-center gap-2 rounded-lg bg-[var(--bg-input)]/70 px-3 py-2 font-mono text-[11px] text-[var(--text-muted)]">
            <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--status-ok)]" />
            <span>{t("ccs.chat.waitingOutput")}</span>
          </div>
        </div>
      )}
    </div>
  );
};

export const PlanConfirmCard: React.FC<{
  locale: Locale;
  onExecuteAuto: () => void;
  onExecuteStep: () => void;
  onRefinePlan: () => void;
}> = ({ locale, onExecuteAuto, onExecuteStep, onRefinePlan }) => {
  const t = useT(locale);
  return (
  <div className="mt-4 rounded-r-xl border-l-2 border-[var(--status-warn)] bg-[var(--status-warn-soft)]/75 p-3.5">
    <div className="flex items-start gap-2.5">
      <NerdSandboxShieldIcon className="mt-0.5 h-4 w-4 text-[var(--status-warn)]" />
      <div className="flex-1">
        <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
          {t("planConfirmTitle")}
        </div>
        <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
          {t("planConfirmDesc")}
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onExecuteAuto}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
          >
            <Play className="h-3 w-3" />
            {t("planExecAuto")}
          </button>
          <button
            type="button"
            onClick={onExecuteStep}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            {t("planExecStep")}
          </button>
          <button
            type="button"
            onClick={onRefinePlan}
            className="inline-flex items-center gap-1.5 rounded-lg border border-transparent px-2.5 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <MessageSquarePlus className="h-3 w-3" />
            {t("planAddFeedback")}
          </button>
        </div>
      </div>
    </div>
  </div>
  );
};

function formatApprovalRiskBadge(risk: string | undefined, t: TranslatorFn) {
  const normalized = String(risk ?? "high").toLowerCase();
  switch (normalized) {
    case "blocked":
      return { label: t("ccs.approvals.blocked"), cls: "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] text-[var(--status-danger)]" };
    case "low":
      return { label: t("ccs.approvals.low"), cls: "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]" };
    case "medium":
      return { label: t("ccs.approvals.medium"), cls: "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--status-warn)]" };
    default:
      return { label: t("ccs.approvals.high"), cls: "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] text-[var(--status-danger)]" };
  }
}

export const InlineApprovalsBar: React.FC<{
  approvals: readonly ApprovalItem[];
  sessionApprovalRules: readonly SessionApprovalRuleItem[];
  locale: Locale;
  widthClass: string;
  onResolveApproval: (id: string, decision: ApprovalDecision, responseValue?: string) => Promise<void> | void;
  onRevokeSessionRule: (params: { id?: string }) => Promise<void> | void;
}> = ({
  approvals,
  sessionApprovalRules,
  locale,
  widthClass,
  onResolveApproval,
  onRevokeSessionRule
}) => {
  const t = useT(locale);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasTimedApprovals = approvals.some((a) => (a.timeoutMs ?? 0) > 0);
  useEffect(() => {
    if (!hasTimedApprovals) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasTimedApprovals]);

  if (approvals.length === 0 && sessionApprovalRules.length === 0) return null;

  const askUserItems = approvals.filter(
    (item) => item.interactionKind === "ask_user" || item.toolName === "ask_user"
  );
  const securityApprovals = approvals.filter(
    (item) => item.interactionKind !== "ask_user" && item.toolName !== "ask_user"
  );
  const hasSecurityBanner = securityApprovals.length > 0 || sessionApprovalRules.length > 0;

  return (
    <div
      data-testid="inline-approvals-bar"
      className={`shrink-0 space-y-2 border-t px-4 py-2.5 ${
        hasSecurityBanner
          ? "border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)]"
          : "border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60"
      }`}
    >
      {askUserItems.map((item) => (
        <AskUserPromptCard
          key={item.id}
          item={item}
          locale={locale}
          widthClass={widthClass}
          onResolve={onResolveApproval}
        />
      ))}
      {securityApprovals.map((item) => {
        const riskBadge = formatApprovalRiskBadge(item.risk, t);
        const canRememberSession =
          item.rememberForSession !== false &&
          !item.isEscalation &&
          String(item.risk).toLowerCase() !== "blocked";
        const isExpanded = Boolean(expandedIds[item.id]);
        const createdMs = item.createdAt ? Date.parse(item.createdAt) : NaN;
        const remainingSec =
          item.timeoutMs && item.timeoutMs > 0
            ? Number.isFinite(createdMs)
              ? Math.max(0, Math.ceil((createdMs + item.timeoutMs - nowMs) / 1000))
              : Math.max(1, Math.round(item.timeoutMs / 1000))
            : null;

        return (
          <div
            key={item.id}
            className={`mx-auto flex w-full ${widthClass} flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface)] px-3.5 py-2.5 text-[12px] ring-1 ring-[var(--status-warn)]/35`}
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warn)]" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 font-medium text-[var(--text-primary)]">
                  <span className="font-mono text-[11.5px] text-[var(--status-warn)]">{item.toolName}</span>
                  <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${riskBadge.cls}`}>
                    {riskBadge.label}
                  </span>
                  {item.isEscalation && (
                    <span className="rounded border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--status-danger)]">
                      {t("ccs.approvals.escalation")}
                    </span>
                  )}
                  {item.ruleId && (
                    <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                      {item.ruleId}
                    </span>
                  )}
                  {item.timeoutMs !== undefined && (
                    <span className="tabular-nums font-mono text-[10px] text-[var(--text-muted)]">
                      {item.timeoutMs === 0 ? t("ccs.approvals.noTimeout") : `${remainingSec ?? 0}s`}
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => setExpandedIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                  title={isExpanded ? t("ccs.approvals.collapseSummary") : t("ccs.approvals.expandSummary")}
                  className={`mt-0.5 block w-full text-left font-mono text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] ${
                    isExpanded ? "whitespace-pre-wrap break-all" : "truncate"
                  }`}
                >
                  {item.summary}
                </button>
                {(() => {
                  const localizedReason = item.reason ? localizeApprovalReason(item.reason, locale) : "";
                  if (!localizedReason || isSameCommandOrSummary(localizedReason, item.summary)) return null;
                  return <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">{localizedReason}</div>;
                })()}
                {item.allowHint && (
                  <div className="mt-1 rounded bg-[var(--bg-canvas)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                    {t("ccs.approvals.allowHintPrefix")}
                    {item.allowHint}
                  </div>
                )}
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => void onResolveApproval(item.id, "approve")}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--status-ok)]/45 bg-[var(--status-ok-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--status-ok)] transition-colors hover:bg-[var(--status-ok)]/18"
              >
                <Check className="h-3 w-3" />
                {t("ccs.approvals.approve")}
              </button>
              {canRememberSession && (
                <button
                  type="button"
                  onClick={() => void onResolveApproval(item.id, "approve_session")}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/18"
                >
                  <ShieldCheck className="h-3 w-3" />
                  {t("ccs.approvals.allowSession")}
                </button>
              )}
              <button
                type="button"
                onClick={() => void onResolveApproval(item.id, "deny")}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--status-danger)] hover:bg-[var(--status-danger)]/15"
              >
                <X className="h-3 w-3" />
                {t("ccs.approvals.deny")}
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
              {t("ccs.approvals.sessionRules")}
            </span>
            {sessionApprovalRules.map((rule) => (
              <span
                key={rule.id}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-primary)]"
              >
                <span>{rule.signature}</span>
                <button
                  type="button"
                  aria-label={t("a11y.revokeSessionRule")}
                  title={t("a11y.revokeSessionRule")}
                  onClick={() => void onRevokeSessionRule({ id: rule.id })}
                  className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--status-danger)]"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </span>
            ))}
          </div>
          <button
            type="button"
            onClick={() => void onRevokeSessionRule({})}
            className="text-[10.5px] text-[var(--text-muted)] hover:text-[var(--status-danger)]"
          >
            {t("ccs.approvals.clearAll")}
          </button>
        </div>
      )}
    </div>
  );
};
