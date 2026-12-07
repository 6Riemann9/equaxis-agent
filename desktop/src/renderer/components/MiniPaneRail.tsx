import React, { Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronsDownUp,
  ChevronsUpDown,
  Eraser,
  Loader2,
  Maximize2,
  PanelLeft,
  PanelRight,
  Send,
  StickyNote,
  Users,
  X
} from "lucide-react";
import type { GitDiffFile } from "@shared/protocol";
import { getDesktopClient } from "../lib/client";
import { estimateSessionContextUsage } from "../lib/composer-attachments";
import { useT } from "../lib/i18n";
import { useFocusTrap } from "../lib/useFocusTrap";
import { useImeSafeEnter } from "../lib/useImeSafeEnter";
import {
  computeAutoRailCollapseMap,
  computeRailWidth,
  getMiniPaneExpandedHeight,
  MINI_PANE_HEADER_HEIGHT,
  MINI_RAIL_STATE_STORAGE_KEY,
  moveMiniPaneInRails,
  partitionMiniPanesBySide,
  pickPreviewDevScripts,
  resolveMiniDragTarget,
  sortMiniFileNodes,
  splitPathDisplay,
  type MiniPaneId,
  type MiniPaneRailSide,
  type MiniRailState
} from "../lib/mini-pane-layout";
import { useDesktopStore, type SecondaryPaneId } from "../store/useDesktopStore";
import { PaneErrorBoundary } from "./ui/PaneErrorBoundary";
import {
  NerdChevronIcon,
  NerdCodeWorkspaceIcon,
  NerdFileIcon,
  NerdFolderIcon,
  NerdGitDiffIcon,
  NerdInspectorLayersIcon,
  NerdPreviewGlobeIcon,
  NerdTerminalIcon
} from "./NerdIcons";

// 悬浮预览轨中的终端与预览面板按需加载，避免同步引入 xterm 与沙箱依赖
const AppPreviewPane = React.lazy(() =>
  import("./AppPreviewPane").then((m) => ({ default: m.AppPreviewPane }))
);
const TerminalPane = React.lazy(() =>
  import("./TerminalPane").then((m) => ({ default: m.TerminalPane }))
);

function formatCompactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${Math.round(value / 1_000)}k`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

function getMiniPaneMeta(pane: MiniPaneId): { title: string; icon: React.ReactNode } {
  switch (pane) {
    case "diff":
      return {
        title: "Changes",
        icon: <NerdGitDiffIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "files":
      return {
        title: "Files",
        icon: <NerdCodeWorkspaceIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "terminal":
      return {
        title: "Terminal",
        icon: <NerdTerminalIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "preview":
      return {
        title: "Preview",
        icon: <NerdPreviewGlobeIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "sidechat":
      return {
        title: "Side chat",
        icon: <StickyNote className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "inspector":
      return {
        title: "Context",
        icon: <NerdInspectorLayersIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "swarm":
      return {
        title: "Swarm",
        icon: <Users className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
  }
}

const ChangesMiniContent: React.FC<{
  files: GitDiffFile[];
  addedCount: number;
  removedCount: number;
  isZh: boolean;
  expandedPath: string | null;
  onToggleExpandPath: (filePath: string) => void;
  onRestore: () => void;
}> = ({
  files,
  addedCount,
  removedCount,
  isZh,
  expandedPath,
  onToggleExpandPath,
  onRestore
}) => {
  const statusTag = (status: GitDiffFile["status"]) => {
    switch (status) {
      case "added":
        return { letter: "A", cls: "text-[var(--diff-add-text)]" };
      case "deleted":
        return { letter: "D", cls: "text-[var(--diff-del-text)]" };
      case "renamed":
        return { letter: "R", cls: "text-[var(--accent-primary)]" };
      default:
        return { letter: "M", cls: "text-[var(--status-warn)]" };
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col p-2 text-[11px]">
      {files.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-[var(--text-muted)]">
          {isZh ? "工作区干净，暂无未提交改动" : "Working tree clean"}
        </div>
      ) : (
        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5">
          {files.map((file) => {
            const { name, dir } = splitPathDisplay(file.path);
            const tag = statusTag(file.status);
            const isExpanded = expandedPath === file.path;
            const snippetLines = isExpanded
              ? file.hunks.flatMap((h) => h.lines).slice(0, 10)
              : [];

            return (
              <div key={file.path} className="space-y-1">
                <button
                  type="button"
                  onClick={() => onToggleExpandPath(file.path)}
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left transition-colors ${
                    isExpanded
                      ? "bg-[var(--bg-active)]"
                      : "bg-[var(--bg-surface)]/80 hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <span className={`shrink-0 font-mono text-[10px] font-semibold ${tag.cls}`}>
                      {tag.letter}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline gap-1.5">
                        <span className="truncate font-mono text-[11px] font-medium text-[var(--text-primary)]">
                          {name}
                        </span>
                        {dir && (
                          <span className="truncate font-mono text-[9.5px] text-[var(--text-muted)]">
                            {dir}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  <span className="shrink-0 font-mono text-[10px] tabular-nums">
                    <span className="text-[var(--diff-add-text)]">+{file.added}</span>{" "}
                    <span className="text-[var(--diff-del-text)]">-{file.removed}</span>
                  </span>
                </button>

                {isExpanded && (
                  <div className="overflow-hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[10px]">
                    {file.binary ? (
                      <div className="px-2 py-1.5 text-[var(--text-muted)]">
                        {isZh ? "二进制文件，请展开 Diff 查看" : "Binary file — open full diff"}
                      </div>
                    ) : snippetLines.length === 0 ? (
                      <div className="px-2 py-1.5 text-[var(--text-muted)]">
                        {isZh ? "暂无内联片段预览" : "No inline hunk lines"}
                      </div>
                    ) : (
                      <div className="max-h-[118px] overflow-x-auto overflow-y-auto py-0.5 font-mono leading-[1.4]">
                        {snippetLines.map((line, idx) => {
                          const rowBg =
                            line.type === "add"
                              ? "bg-[var(--diff-add-bg)] text-[var(--diff-add-text)]"
                              : line.type === "del"
                                ? "bg-[var(--diff-del-bg)] text-[var(--diff-del-text)]"
                                : "text-[var(--text-secondary)]";
                          const marker = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
                          const lineNo = line.newLine ?? line.oldLine ?? "";
                          return (
                            <div key={idx} className={`flex whitespace-pre px-1.5 ${rowBg}`}>
                              <span className="mr-1.5 w-6 shrink-0 select-none text-right text-[9.5px] text-[var(--text-muted)]">
                                {lineNo}
                              </span>
                              <span className="mr-1 select-none">{marker}</span>
                              <span className="min-w-0 flex-1">{line.content}</span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    <div className="flex items-center justify-end border-t border-[var(--border-subtle)]/70 px-2 py-0.5">
                      <button
                        type="button"
                        onClick={onRestore}
                        className="text-[10px] font-medium text-[var(--accent-primary)] hover:underline"
                      >
                        {isZh ? "在 Diff 中查看" : "Open in Diff"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="mt-1.5 flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)]/60 pt-1 text-[10.5px] text-[var(--text-muted)]">
        <span className="truncate font-mono tabular-nums">
          {isZh ? `${files.length} 文件` : `${files.length} files`} ·{" "}
          <span className="text-[var(--diff-add-text)]">+{addedCount}</span>{" "}
          <span className="text-[var(--diff-del-text)]">-{removedCount}</span>
        </span>
        <button
          type="button"
          onClick={onRestore}
          className="shrink-0 font-medium text-[var(--accent-primary)] hover:underline"
        >
          {isZh ? "展开 Diff" : "Full diff"}
        </button>
      </div>
    </div>
  );
};

const ContextMiniContent: React.FC<{
  isZh: boolean;
  onRestore: () => void;
}> = ({ isZh, onRestore }) => {
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const messagesBySession = useDesktopStore((s) => s.messagesBySession);
  const activeModel = useDesktopStore((s) => s.activeModel);
  const models = useDesktopStore((s) => s.models);
  const settings = useDesktopStore((s) => s.settings);
  const gitDiff = useDesktopStore((s) => s.gitDiff);
  const gitStatus = useDesktopStore((s) => s.gitStatus);
  const approvals = useDesktopStore((s) => s.approvals);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const harnessSnapshot = useDesktopStore((s) => s.harnessSnapshot);
  const memoryStats = useDesktopStore((s) => s.memoryStats);
  const compactSession = useDesktopStore((s) => s.compactSession);
  const [compacting, setCompacting] = useState(false);

  const messages = useMemo(
    () => (activeSessionId ? messagesBySession[activeSessionId] ?? [] : []),
    [activeSessionId, messagesBySession]
  );

  const activeModelDescriptor = useMemo(() => {
    if (!activeModel) return models[0] ?? null;
    return (
      models.find((m) => m.provider === activeModel.provider && m.id === activeModel.id) ?? null
    );
  }, [activeModel, models]);

  const contextUsage = useMemo(
    () =>
      estimateSessionContextUsage({
        messages,
        globalInstructions: settings.profile.globalInstructions,
        coworkInstructions: settings.cowork.globalInstructions,
        contextWindow: activeModelDescriptor?.contextWindow
      }),
    [
      messages,
      settings.profile.globalInstructions,
      settings.cowork.globalInstructions,
      activeModelDescriptor?.contextWindow
    ]
  );

  const barColorClass =
    contextUsage.percent >= 85
      ? "bg-[var(--status-danger)]"
      : contextUsage.percent >= 65
        ? "bg-[var(--status-warn)]"
        : "bg-[var(--status-ok)]";

  const prefixRatio = harnessSnapshot?.observability?.prefixAvgRatio;
  const costUsd = harnessSnapshot?.runtime?.costUsd;
  const changedCount = gitDiff?.files?.length ?? gitStatus?.files?.length ?? 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col justify-between p-2.5 text-[11px]">
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10.5px] font-medium text-[var(--text-secondary)]">
            {isZh ? "上下文预算" : "Context budget"}
          </span>
          <div className="flex items-center gap-1.5">
            <span className="font-mono text-[10px] tabular-nums text-[var(--text-primary)]">
              {formatCompactCount(contextUsage.usedTokens)} /{" "}
              {formatCompactCount(contextUsage.contextWindow)} ({contextUsage.percent}%)
            </span>
            <button
              type="button"
              disabled={compacting || messages.length === 0}
              onClick={async () => {
                setCompacting(true);
                try {
                  await compactSession();
                } finally {
                  setCompacting(false);
                }
              }}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--accent-primary)] transition-colors hover:border-[var(--border-strong)] disabled:opacity-40"
            >
              {compacting ? "..." : isZh ? "压缩" : "Compact"}
            </button>
          </div>
        </div>

        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]">
          <div
            className={`h-full rounded-full transition-[width] duration-200 ${barColorClass}`}
            style={{ width: `${Math.min(100, Math.max(2, contextUsage.percent))}%` }}
          />
        </div>

        <div className="grid grid-cols-2 gap-1.5 pt-0.5 text-[10px]">
          {[
            {
              label: prefixRatio != null ? "KV 缓存" : typeof costUsd === "number" ? (isZh ? "费用" : "Cost") : (isZh ? "消息" : "Msgs"),
              value: prefixRatio != null ? `${Math.round(prefixRatio * 100)}%` : typeof costUsd === "number" ? `$${costUsd.toFixed(3)}` : messages.length,
              warn: false
            },
            {
              label: approvals.length > 0 ? (isZh ? "待审批" : "Pending") : (isZh ? "策略" : "Policy"),
              value: approvals.length > 0 ? approvals.length : permissionMode,
              warn: approvals.length > 0
            },
            { label: isZh ? "改动" : "Changed", value: `${changedCount}${isZh ? " 项" : ""}`, warn: false },
            { label: isZh ? "记忆" : "Memory", value: memoryStats?.ok ? memoryStats.totalMemories : 0, warn: false }
          ].map((stat) => (
            <div key={stat.label} className="flex items-center justify-between rounded-md bg-[var(--bg-surface)]/80 px-2 py-1">
              <span className="text-[var(--text-muted)]">{stat.label}</span>
              <span className={`font-mono font-medium tabular-nums ${stat.warn ? "text-[var(--status-warn)]" : "text-[var(--text-primary)]"}`}>
                {stat.value}
              </span>
            </div>
          ))}
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)]/60 pt-1 text-[10px] text-[var(--text-muted)]">
        <span className="truncate font-mono">
          {harnessSnapshot?.reliabilityMode ?? "enforce"} ·{" "}
          {activeModel?.id || (isZh ? "默认模型" : "Default")}
        </span>
        <button
          type="button"
          onClick={onRestore}
          className="shrink-0 font-medium text-[var(--accent-primary)] hover:underline"
        >
          {isZh ? "详情" : "Inspect"}
        </button>
      </div>
    </div>
  );
};

const SideChatMiniContent: React.FC<{
  isZh: boolean;
  onRestore: () => void;
}> = ({ isZh, onRestore }) => {
  const t = useT();
  const sideChatMessages = useDesktopStore((s) => s.sideChatMessages);
  const sideChatLoading = useDesktopStore((s) => s.sideChatLoading);
  const askSideChat = useDesktopStore((s) => s.askSideChat);
  const clearSideChat = useDesktopStore((s) => s.clearSideChat);
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);

  const visibleMessages = sideChatMessages.slice(-4);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [sideChatMessages.length, sideChatLoading]);

  const handleSubmit = async () => {
    const q = draft.trim();
    if (!q || sideChatLoading) return;
    setDraft("");
    await askSideChat(q);
  };

  const sideChatIme = useImeSafeEnter<HTMLInputElement>({
    allowShiftEnter: true,
    onEnter: () => {
      void handleSubmit();
    }
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden text-[11px]">
      <div ref={scrollRef} className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-2.5 py-2">
        {visibleMessages.length === 0 ? (
          <div className="space-y-1.5">
            <div className="text-[10px] text-[var(--text-muted)]">
              {isZh ? "独立瞬时便签，不污染主会话：" : "Isolated scratchpad (ephemeral):"}
            </div>
            {(isZh
              ? ["概括当前分支与改动", "解释最近问题或报错"]
              : ["Summarize branch & changes", "Explain recent issue"]
            ).map((chip) => (
              <button
                key={chip}
                type="button"
                disabled={sideChatLoading}
                onClick={() => void askSideChat(chip)}
                className="block w-full truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-left text-[10.5px] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)]/45 hover:text-[var(--text-primary)]"
              >
                {chip}
              </button>
            ))}
          </div>
        ) : (
          visibleMessages.map((msg) => (
            <div
              key={msg.id}
              className={`rounded-lg px-2 py-1 text-[10.5px] leading-snug ${
                msg.role === "user"
                  ? "ml-4 bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
              }`}
            >
              <div className="line-clamp-3 whitespace-pre-wrap">{msg.text}</div>
            </div>
          ))
        )}
        {sideChatLoading && (
          <div className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
            <Loader2 className="h-3 w-3 animate-spin text-[var(--accent-primary)]" />
            <span>{isZh ? "思考中..." : "Thinking..."}</span>
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1 border-t border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/55 px-2 py-1">
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={sideChatIme.onKeyDown}
          placeholder={isZh ? "快速提问 (Enter 发送)..." : "Ask side note..."}
          className="min-w-0 flex-1 bg-transparent text-[10.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
        />
        {sideChatMessages.length > 0 && (
          <button
            type="button"
            onClick={clearSideChat}
            aria-label={t("a11y.clearNotes")}
            title={t("a11y.clearNotes")}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Eraser className="h-3 w-3" />
          </button>
        )}
        <button
          type="button"
          disabled={!draft.trim() || sideChatLoading}
          onClick={() => void handleSubmit()}
          aria-label={t("a11y.send")}
          title={t("a11y.send")}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--accent-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-35"
        >
          <Send className="h-3 w-3" />
        </button>
        <button
          type="button"
          onClick={onRestore}
          className="shrink-0 pl-0.5 text-[10px] text-[var(--accent-primary)] hover:underline"
        >
          {isZh ? "展开" : "Open"}
        </button>
      </div>
    </div>
  );
};

const FilesMiniContent: React.FC<{
  isZh: boolean;
  peekingPath: string | null;
  onChangePeekingPath: (relPath: string | null) => void;
  onRestore: () => void;
}> = ({ isZh, peekingPath, onChangePeekingPath, onRestore }) => {
  const t = useT();
  const cwd = useDesktopStore((s) => s.cwd);
  const gitDiff = useDesktopStore((s) => s.gitDiff);
  const fileTree = useDesktopStore((s) => s.fileTree);
  const previewFile = useDesktopStore((s) => s.previewFile);
  const editorDrafts = useDesktopStore((s) => s.editorDrafts);
  const openFileEditor = useDesktopStore((s) => s.openFileEditor);

  const [peekLoading, setPeekLoading] = useState(false);
  const [peekError, setPeekError] = useState<string | null>(null);
  const [fetchedPeek, setFetchedPeek] = useState<{
    relPath: string;
    content: string;
    binary?: boolean;
  } | null>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const backBtnRef = useRef<HTMLButtonElement>(null);

  useFocusTrap(drawerRef, {
    active: Boolean(peekingPath),
    initialFocusRef: backBtnRef,
    containFocusOutside: false,
    onEscape: () => onChangePeekingPath(null)
  });

  const draftContent = peekingPath ? editorDrafts[peekingPath] : undefined;
  const storePreview =
    peekingPath && previewFile?.relPath === peekingPath ? previewFile : null;

  useEffect(() => {
    if (!peekingPath || !cwd) return;
    if (draftContent !== undefined || storePreview) {
      setPeekLoading(false);
      setPeekError(null);
      return;
    }

    let cancelled = false;
    setPeekLoading(true);
    setPeekError(null);
    getDesktopClient()
      .fsRead({ root: cwd, relPath: peekingPath, maxBytes: 64 * 1024 })
      .then((res) => {
        if (cancelled) return;
        setFetchedPeek({ relPath: res.relPath, content: res.content, binary: res.binary });
        setPeekLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setPeekError(err instanceof Error ? err.message : String(err));
        setPeekLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [cwd, peekingPath, draftContent, storePreview]);

  const sortedNodes = useMemo(() => sortMiniFileNodes(fileTree).slice(0, 10), [fileTree]);
  const recentFiles = useMemo(() => (gitDiff?.files ?? []).slice(0, 4), [gitDiff?.files]);

  const activeBinary =
    storePreview?.binary ?? (fetchedPeek?.relPath === peekingPath ? fetchedPeek.binary : false);
  const activeText =
    draftContent ??
    storePreview?.content ??
    (fetchedPeek?.relPath === peekingPath ? fetchedPeek.content : "");
  const lines = activeText ? activeText.split(/\r?\n/).slice(0, 28) : [];
  const peekDisplayName = peekingPath ? splitPathDisplay(peekingPath).name : "";

  return (
    <>
      {peekingPath && (
        <div
          ref={drawerRef}
          role="dialog"
          aria-modal="true"
          aria-label={t("a11y.fileDetail", { name: peekDisplayName })}
          data-testid="mini-files-detail-drawer"
          className="flex min-h-0 flex-1 flex-col overflow-hidden text-[11px]"
        >
          <div className="flex h-6 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/55 px-2 text-[10.5px]">
            <button ref={backBtnRef} type="button" onClick={() => onChangePeekingPath(null)} className="inline-flex shrink-0 items-center gap-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
              <ArrowLeft className="h-3 w-3" /><span>{isZh ? "返回" : "Back"}</span>
            </button>
            <span className="min-w-0 flex-1 truncate text-center font-mono font-medium text-[var(--text-primary)]">{peekDisplayName}</span>
            <button type="button" onClick={() => void openFileEditor(peekingPath)} className="shrink-0 font-medium text-[var(--accent-primary)] hover:underline">
              {isZh ? "打开编辑" : "Edit"}
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-1.5 font-mono text-[10px] leading-[1.45]">
            {peekLoading ? (
              <div className="flex h-full items-center justify-center text-[var(--text-muted)]">{isZh ? "读取源码中..." : "Loading file..."}</div>
            ) : peekError ? (
              <div className="p-2 text-[var(--status-danger)]">{peekError}</div>
            ) : activeBinary ? (
              <div className="flex h-full items-center justify-center text-[var(--text-muted)]">{isZh ? "二进制文件，请在完整编辑器查看" : "Binary file"}</div>
            ) : lines.length === 0 ? (
              <div className="flex h-full items-center justify-center text-[var(--text-muted)]">{isZh ? "空文件" : "Empty file"}</div>
            ) : (
              lines.map((line, i) => (
                <div key={i} className="flex whitespace-pre text-[var(--text-primary)]">
                  <span className="mr-2 w-6 shrink-0 select-none text-right text-[9.5px] text-[var(--text-muted)]">{i + 1}</span>
                  <span className="min-w-0 flex-1">{line}</span>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      <div className={peekingPath ? "hidden" : "flex min-h-0 flex-1 flex-col p-2 text-[11px]"}>
        <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-0.5">
          {recentFiles.length > 0 && (
            <div className="space-y-1">
              <div className="px-0.5 text-[9.5px] font-medium uppercase tracking-wide text-[var(--text-muted)]">
                {isZh ? "近期改动文件" : "Recently changed"}
              </div>
              {recentFiles.map((f) => {
                const { name, dir } = splitPathDisplay(f.path);
                return (
                  <button
                    key={`recent-${f.path}`}
                    type="button"
                    onClick={() => onChangePeekingPath(f.path)}
                    className="flex w-full items-center justify-between gap-2 rounded-md bg-[var(--bg-surface)]/80 px-2 py-1 text-left transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <NerdFileIcon fileName={f.path} className="h-3 w-3" />
                      <span className="truncate font-mono text-[10.5px] font-medium text-[var(--text-primary)]">
                        {name}
                      </span>
                    </span>
                    {dir && (
                      <span className="max-w-[96px] shrink-0 truncate font-mono text-[9.5px] text-[var(--text-muted)]">
                        {dir}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          <div className="space-y-1">
            {recentFiles.length > 0 && sortedNodes.length > 0 && (
              <div className="px-0.5 pt-0.5 text-[9.5px] font-medium uppercase tracking-wide text-[var(--text-muted)]">
                {isZh ? "项目目录" : "Workspace"}
              </div>
            )}
            {sortedNodes.length === 0 ? (
              <div className="py-3 text-center text-[var(--text-muted)]">
                {isZh ? "目录树加载中..." : "Loading tree..."}
              </div>
            ) : (
              sortedNodes.map((node) => (
                <button
                  key={node.relPath}
                  type="button"
                  onClick={() => {
                    if (node.kind === "file") {
                      onChangePeekingPath(node.relPath);
                    } else {
                      onRestore();
                    }
                  }}
                  className="flex w-full items-center gap-1.5 rounded-md bg-[var(--bg-surface)]/80 px-2 py-1 text-left font-mono text-[10.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  {node.kind === "dir" ? (
                    <NerdFolderIcon name={node.name} className="h-3 w-3" />
                  ) : (
                    <NerdFileIcon fileName={node.name} className="h-3 w-3" />
                  )}
                  <span className="truncate">{node.name}</span>
                </button>
              ))
            )}
          </div>
        </div>

        <div className="mt-1.5 flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)]/60 pt-1 text-[10.5px] text-[var(--text-muted)]">
          <span>{isZh ? `顶层 ${fileTree.length} 项` : `${fileTree.length} item(s)`}</span>
          <button
            type="button"
            onClick={onRestore}
            className="font-medium text-[var(--accent-primary)] hover:underline"
          >
            {isZh ? "打开编辑器" : "Open editor"}
          </button>
        </div>
      </div>
    </>
  );
};

const VALID_MINI_PANE_IDS = new Set<MiniPaneId>(["diff", "files", "terminal", "preview", "sidechat", "inspector", "swarm"]);

function loadMiniRailState(): MiniRailState {
  const fallback: MiniRailState = { sides: {}, order: [] };
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(MINI_RAIL_STATE_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return fallback;
    const obj = parsed as { sides?: unknown; order?: unknown };
    const sides: Partial<Record<MiniPaneId, MiniPaneRailSide>> = {};
    if (obj.sides && typeof obj.sides === "object") {
      for (const [k, v] of Object.entries(obj.sides)) {
        if (VALID_MINI_PANE_IDS.has(k as MiniPaneId) && (v === "left" || v === "right")) {
          sides[k as MiniPaneId] = v;
        }
      }
    }
    const order: MiniPaneId[] = [];
    if (Array.isArray(obj.order)) {
      for (const item of obj.order) {
        if (typeof item === "string" && VALID_MINI_PANE_IDS.has(item as MiniPaneId)) {
          order.push(item as MiniPaneId);
        }
      }
    }
    return { sides, order };
  } catch {
    return fallback;
  }
}

function persistMiniRailState(state: MiniRailState): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(MINI_RAIL_STATE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota errors
  }
}

interface MiniDragState {
  paneId: MiniPaneId;
  originSide: MiniPaneRailSide;
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  active: boolean;
  targetSide: MiniPaneRailSide;
  targetIndex: number;
}

export interface MiniPaneRailProps {
  latestSideHint?: {
    pane: MiniPaneId;
    side: MiniPaneRailSide;
    seq: number;
  } | null;
}

export const MiniPaneRail: React.FC<MiniPaneRailProps> = ({ latestSideHint = null }) => {
  const locale = useDesktopStore((s) => s.locale);
  const openPanes = useDesktopStore((s) => s.openPanes);
  const minimizedPanes = useDesktopStore((s) => s.minimizedPanes);
  const previewState = useDesktopStore((s) => s.previewState);
  const gitStatus = useDesktopStore((s) => s.gitStatus);
  const gitDiff = useDesktopStore((s) => s.gitDiff);
  const terminalTabs = useDesktopStore((s) => s.terminalTabs);
  const activeTerminalTabId = useDesktopStore((s) => s.activeTerminalTabId);
  const activeEditorPath = useDesktopStore((s) => s.activeEditorPath);
  const sideChatMessages = useDesktopStore((s) => s.sideChatMessages);
  const swarmsById = useDesktopStore((s) => s.swarmsById);
  const activeSwarmId = useDesktopStore((s) => s.activeSwarmId);

  const restoreMinimizedPane = useDesktopStore((s) => s.restoreMinimizedPane);
  const closePane = useDesktopStore((s) => s.closePane);

  const overlayRef = useRef<HTMLDivElement>(null);
  const [workspaceSize, setWorkspaceSize] = useState({ width: 1024, height: 680 });
  const [railState, setRailState] = useState<MiniRailState>(loadMiniRailState);
  const [manualCollapsed, setManualCollapsed] = useState<Partial<Record<MiniPaneId, boolean>>>({});
  const [expandedDiffPath, setExpandedDiffPath] = useState<string | null>(null);
  const [peekingFilePath, setPeekingFilePath] = useState<string | null>(null);
  const [miniDrag, setMiniDrag] = useState<MiniDragState | null>(null);

  const miniDragRef = useRef<MiniDragState | null>(null);
  const suppressHeaderClickRef = useRef(false);
  const lastAppliedHintSeqRef = useRef(0);
  const minimizedPanesRef = useRef(minimizedPanes);
  minimizedPanesRef.current = minimizedPanes;

  const isZh = locale === "zh";
  const isMultiPane = openPanes.length > 1;
  const previewRunning =
    previewState?.status === "running" && Boolean(previewState?.url);
  const addedCount = gitDiff?.added ?? gitStatus?.added ?? 0;
  const removedCount = gitDiff?.removed ?? gitStatus?.removed ?? 0;
  const hasDiffChanges =
    addedCount > 0 || removedCount > 0 || (gitDiff?.files?.length ?? 0) > 0;
  const branchName = gitStatus?.isRepo ? gitStatus.branch || "HEAD" : "";

  useEffect(() => {
    persistMiniRailState(railState);
  }, [railState]);

  useEffect(() => {
    const el = overlayRef.current;
    if (!el) return;
    const sync = () => {
      const rect = el.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      if (width > 0 && height > 0) {
        setWorkspaceSize((prev) =>
          prev.width === width && prev.height === height ? prev : { width, height }
        );
      }
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 从主分屏左侧缩小窗格时，自动优先停靠到左侧悬浮轨
  useEffect(() => {
    if (!latestSideHint || latestSideHint.seq <= lastAppliedHintSeqRef.current) return;
    lastAppliedHintSeqRef.current = latestSideHint.seq;
    setRailState((prev) =>
      moveMiniPaneInRails(minimizedPanes, prev, latestSideHint.pane, latestSideHint.side)
    );
  }, [latestSideHint, minimizedPanes]);

  // 清理已关闭小窗的手动折叠记忆与临时展开状态
  useEffect(() => {
    const active = new Set<MiniPaneId>(minimizedPanes);
    if (!active.has("diff")) setExpandedDiffPath(null);
    if (!active.has("files")) setPeekingFilePath(null);
    setManualCollapsed((prev) => {
      let changed = false;
      const next: Partial<Record<MiniPaneId, boolean>> = {};
      for (const [k, v] of Object.entries(prev) as Array<[MiniPaneId, boolean | undefined]>) {
        if (active.has(k) && v !== undefined) {
          next[k] = v;
        } else if (v !== undefined) {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [minimizedPanes]);

  // 处理小窗标题栏的引导式磁吸拖拽
  const isDraggingSession = miniDrag !== null;
  useEffect(() => {
    if (!isDraggingSession) return;

    const collectBounds = (): Record<
      MiniPaneRailSide,
      Array<{ id: MiniPaneId; top: number; bottom: number }>
    > => {
      const bounds: Record<
        MiniPaneRailSide,
        Array<{ id: MiniPaneId; top: number; bottom: number }>
      > = { left: [], right: [] };
      const container = overlayRef.current;
      if (!container) return bounds;
      const cards = container.querySelectorAll<HTMLElement>('[data-testid^="mini-pane-card-"]');
      for (const card of cards) {
        const testId = card.getAttribute("data-testid") ?? "";
        const id = testId.replace("mini-pane-card-", "") as MiniPaneId;
        const cardSide = card.getAttribute("data-rail-side");
        if (!VALID_MINI_PANE_IDS.has(id) || (cardSide !== "left" && cardSide !== "right")) {
          continue;
        }
        const rect = card.getBoundingClientRect();
        bounds[cardSide].push({ id, top: rect.top, bottom: rect.bottom });
      }
      return bounds;
    };

    const handleMove = (ev: PointerEvent) => {
      const cur = miniDragRef.current;
      if (!cur) return;
      if (!cur.active && Math.hypot(ev.clientX - cur.startX, ev.clientY - cur.startY) < 6) {
        return;
      }
      const rect = overlayRef.current?.getBoundingClientRect();
      if (!rect) return;
      const target = resolveMiniDragTarget(
        ev.clientX,
        ev.clientY,
        { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        collectBounds(),
        cur.paneId
      );
      const next: MiniDragState = {
        ...cur,
        active: true,
        currentX: ev.clientX,
        currentY: ev.clientY,
        targetSide: target.side,
        targetIndex: target.index
      };
      miniDragRef.current = next;
      setMiniDrag(next);
    };

    const handleFinish = () => {
      const cur = miniDragRef.current;
      miniDragRef.current = null;
      setMiniDrag(null);
      if (cur?.active) {
        suppressHeaderClickRef.current = true;
        window.setTimeout(() => {
          suppressHeaderClickRef.current = false;
        }, 80);
        setRailState((prev) =>
          moveMiniPaneInRails(
            minimizedPanesRef.current,
            prev,
            cur.paneId,
            cur.targetSide,
            cur.targetIndex
          )
        );
      }
    };

    const handleCancel = () => {
      miniDragRef.current = null;
      setMiniDrag(null);
    };

    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        handleCancel();
      }
    };

    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleFinish);
    window.addEventListener("pointercancel", handleCancel);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleFinish);
      window.removeEventListener("pointercancel", handleCancel);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isDraggingSession]);

  const { left: leftPanes, right: rightPanes } = useMemo(
    () => partitionMiniPanesBySide(minimizedPanes, railState),
    [minimizedPanes, railState]
  );

  const railHeight = Math.max(200, workspaceSize.height - (isMultiPane ? 56 : 20));
  const collapseOpts = useMemo(
    () => ({
      previewRunning,
      diffExpanded: Boolean(expandedDiffPath),
      filePeeking: Boolean(peekingFilePath)
    }),
    [previewRunning, expandedDiffPath, peekingFilePath]
  );

  const leftCollapseMap = useMemo(
    () => computeAutoRailCollapseMap(leftPanes, railHeight, manualCollapsed, collapseOpts),
    [leftPanes, railHeight, manualCollapsed, collapseOpts]
  );

  const rightCollapseMap = useMemo(
    () => computeAutoRailCollapseMap(rightPanes, railHeight, manualCollapsed, collapseOpts),
    [rightPanes, railHeight, manualCollapsed, collapseOpts]
  );

  if (minimizedPanes.length === 0) return null;

  const dualActive = leftPanes.length > 0 && rightPanes.length > 0;
  const railWidth = computeRailWidth(workspaceSize.width, dualActive);

  const toggleSidePanes = (sidePanes: readonly MiniPaneId[], anyExpanded: boolean) => {
    const nextCollapsed = anyExpanded;
    setManualCollapsed((prev) => {
      const next = { ...prev };
      for (const id of sidePanes) {
        next[id] = nextCollapsed;
      }
      return next;
    });
  };

  const closeSidePanes = (sidePanes: readonly MiniPaneId[]) => {
    for (const id of [...sidePanes]) {
      closePane(id);
    }
  };

  const movePaneSide = (paneId: MiniPaneId, targetSide: MiniPaneRailSide) => {
    setRailState((prev) => moveMiniPaneInRails(minimizedPanes, prev, paneId, targetSide));
  };

  const renderBadge = (paneId: SecondaryPaneId): React.ReactNode => {
    switch (paneId) {
      case "diff":
        return hasDiffChanges ? (
          <span className="shrink-0 font-mono text-[10px] tabular-nums">
            <span className="text-[var(--diff-add-text)]">+{addedCount}</span>{" "}
            <span className="text-[var(--diff-del-text)]">-{removedCount}</span>
          </span>
        ) : (
          <span className="shrink-0 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
            {isZh ? "干净" : "Clean"}
          </span>
        );
      case "terminal": {
        const activeTab = terminalTabs.find((t) => t.id === activeTerminalTabId) ?? terminalTabs[0];
        const dotClass =
          activeTab?.status === "ready"
            ? "bg-[var(--status-ok)]"
            : activeTab?.status === "connecting"
              ? "bg-[var(--status-warn)]"
              : "bg-[var(--text-muted)]";
        return (
          <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
            <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
            <span>{activeTab ? activeTab.title : isZh ? "未开启" : "Idle"}</span>
          </span>
        );
      }
      case "preview": {
        const starting = previewState?.status === "starting";
        const devCount = pickPreviewDevScripts(previewState?.scripts ?? []).length;
        return (
          <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                previewRunning
                  ? "bg-[var(--status-ok)]"
                  : starting
                    ? "bg-[var(--status-warn)]"
                    : "bg-[var(--text-muted)]"
              }`}
            />
            <span>
              {previewRunning
                ? isZh
                  ? "运行中"
                  : "Live"
                : starting
                  ? isZh
                    ? "启动中"
                    : "Starting"
                  : devCount > 0
                    ? isZh
                      ? "待启动"
                      : "Ready"
                    : isZh
                      ? "空闲"
                      : "Idle"}
            </span>
          </span>
        );
      }
      case "inspector":
        return branchName ? (
          <span className="max-w-[90px] truncate rounded bg-[var(--bg-hover)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
            {branchName}
          </span>
        ) : null;
      case "sidechat":
        return sideChatMessages.length > 0 ? (
          <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--accent-primary)]">
            {sideChatMessages.length}
          </span>
        ) : null;
      case "files": {
        const targetName = peekingFilePath
          ? splitPathDisplay(peekingFilePath).name
          : activeEditorPath
            ? splitPathDisplay(activeEditorPath).name
            : null;
        return targetName ? (
          <span className="max-w-[96px] truncate rounded bg-[var(--bg-hover)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
            {targetName}
          </span>
        ) : null;
      }
      case "swarm": {
        const swarm = (activeSwarmId ? swarmsById[activeSwarmId] : null) ?? Object.values(swarmsById)[0] ?? null;
        const working = swarm?.workers.filter((w) => w.state === "working").length ?? 0;
        const total = swarm?.workers.length ?? 0;
        return total > 0 ? (
          <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-1.5 py-0.2 font-mono text-[10px] font-medium text-[var(--accent-primary)]">
            {working}/{total}
          </span>
        ) : null;
      }
    }
  };

  const renderRail = (
    side: MiniPaneRailSide,
    panes: readonly MiniPaneId[],
    collapseMap: Partial<Record<MiniPaneId, boolean>>
  ): React.ReactNode => {
    if (panes.length === 0) return null;
    const anyExpanded = panes.some((id) => !collapseMap[id]);
    const showDropBar = Boolean(miniDrag?.active && miniDrag.targetSide === side);
    const nonDraggedPanes = showDropBar
      ? panes.filter((id) => id !== miniDrag?.paneId)
      : panes;
    let nonDraggedSeen = 0;

    return (
      <aside
        data-testid={`mini-pane-rail-${side}`}
        style={{ width: railWidth }}
        aria-label={
          side === "left"
            ? isZh
              ? "左侧悬浮预览小窗栏"
              : "Left floating preview rail"
            : isZh
              ? "右侧悬浮预览小窗栏"
              : "Right floating preview rail"
        }
        className={`pointer-events-none absolute bottom-2.5 flex flex-col ${
          side === "left" ? "left-2.5" : "right-2.5"
        } ${isMultiPane ? "top-[46px]" : "top-2.5"}`}
      >
        {panes.length >= 2 && (
          <div
            style={{ boxShadow: "var(--shadow-mini-pane)" }}
            className="pointer-events-auto mb-2 flex h-[28px] shrink-0 items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/92 px-2.5 text-[10.5px] backdrop-blur-md"
          >
            <span className="font-medium text-[var(--text-secondary)]">
              {isZh
                ? `${side === "left" ? "左侧悬浮" : "右侧悬浮"} · ${panes.length}`
                : `${side === "left" ? "Left" : "Right"} · ${panes.length}`}
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid={`mini-rail-toggle-all-${side}`}
                onClick={() => toggleSidePanes(panes, anyExpanded)}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                {anyExpanded ? (
                  <>
                    <ChevronsDownUp className="h-3 w-3" />
                    <span>{isZh ? "全部折叠" : "Collapse all"}</span>
                  </>
                ) : (
                  <>
                    <ChevronsUpDown className="h-3 w-3" />
                    <span>{isZh ? "全部展开" : "Expand all"}</span>
                  </>
                )}
              </button>
              <button
                type="button"
                data-testid={`mini-rail-close-all-${side}`}
                onClick={() => closeSidePanes(panes)}
                className="rounded px-1.5 py-0.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"
              >
                {isZh ? "清空" : "Clear"}
              </button>
            </div>
          </div>
        )}

        <div
          className={`min-h-0 flex-1 space-y-2 overflow-y-auto ${
            side === "right" ? "pr-0.5" : "pl-0.5"
          }`}
        >
          {panes.map((miniPaneId) => {
            const isBeingDragged = Boolean(miniDrag?.active && miniDrag.paneId === miniPaneId);
            const shouldInsertBefore =
              showDropBar && !isBeingDragged && nonDraggedSeen === miniDrag?.targetIndex;
            if (!isBeingDragged) {
              nonDraggedSeen += 1;
            }

            const meta = getMiniPaneMeta(miniPaneId);
            const isCollapsed = Boolean(collapseMap[miniPaneId]);
            const cardHeight = isCollapsed
              ? MINI_PANE_HEADER_HEIGHT
              : getMiniPaneExpandedHeight(miniPaneId, collapseOpts);

            const toggleSingle = () => {
              setManualCollapsed((prev) => ({
                ...prev,
                [miniPaneId]: !isCollapsed
              }));
            };

            const nextSide: MiniPaneRailSide = side === "right" ? "left" : "right";

            return (
              <React.Fragment key={`mini-${miniPaneId}`}>
                {shouldInsertBefore && (
                  <div className="h-0.5 w-full rounded-full bg-[var(--accent-primary)] shadow-[0_0_6px_var(--accent-primary)]" />
                )}
                <div
                  data-testid={`mini-pane-card-${miniPaneId}`}
                  data-rail-side={side}
                  style={{
                    height: cardHeight,
                    boxShadow: "var(--shadow-mini-pane)"
                  }}
                  className={`pointer-events-auto eq-mini-pane-enter flex w-full shrink-0 flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/96 backdrop-blur-md transition-[height,border-color,opacity] duration-150 hover:border-[var(--border-strong)] ${
                    isBeingDragged ? "opacity-40" : ""
                  }`}
                >
                  <div
                    data-testid={`mini-pane-header-${miniPaneId}`}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      const target = e.target as HTMLElement | null;
                      if (target?.closest("button, input, a")) return;
                      const ownIndex = panes.indexOf(miniPaneId);
                      const initial: MiniDragState = {
                        paneId: miniPaneId,
                        originSide: side,
                        startX: e.clientX,
                        startY: e.clientY,
                        currentX: e.clientX,
                        currentY: e.clientY,
                        active: false,
                        targetSide: side,
                        targetIndex: Math.max(0, ownIndex)
                      };
                      miniDragRef.current = initial;
                      setMiniDrag(initial);
                    }}
                    onClick={(e) => {
                      if (suppressHeaderClickRef.current) return;
                      const target = e.target as HTMLElement | null;
                      if (target?.closest("button")) return;
                      toggleSingle();
                    }}
                    onDoubleClick={() => restoreMinimizedPane(miniPaneId)}
                    className={`flex h-[32px] shrink-0 cursor-grab items-center justify-between gap-2 px-2.5 select-none active:cursor-grabbing ${
                      isCollapsed ? "" : "border-b border-[var(--border-subtle)]/70"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      {meta.icon}
                      <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">
                        {meta.title}
                      </span>
                      {renderBadge(miniPaneId)}
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      {[
                        {
                          testId: `mini-pane-dock-toggle-${miniPaneId}`,
                          onClick: () => movePaneSide(miniPaneId, nextSide),
                          title: side === "right" ? (isZh ? "移到左侧悬浮" : "Move to left rail") : (isZh ? "移到右侧悬浮" : "Move to right rail"),
                          icon: side === "right" ? <PanelLeft className="h-3.5 w-3.5" /> : <PanelRight className="h-3.5 w-3.5" />
                        },
                        {
                          testId: `mini-pane-collapse-${miniPaneId}`,
                          onClick: toggleSingle,
                          title: isCollapsed ? (isZh ? "展开小窗" : "Expand") : (isZh ? "折叠小窗" : "Collapse"),
                          icon: <NerdChevronIcon direction={isCollapsed ? "down" : "up"} className="h-3.5 w-3.5" />
                        },
                        {
                          testId: `mini-pane-restore-${miniPaneId}`,
                          onClick: () => restoreMinimizedPane(miniPaneId),
                          title: isZh ? "恢复到主分屏" : "Restore to workspace",
                          icon: <Maximize2 className="h-3.5 w-3.5" />
                        },
                        {
                          testId: `mini-pane-close-${miniPaneId}`,
                          onClick: () => closePane(miniPaneId),
                          title: isZh ? "关闭窗格" : "Close pane",
                          icon: <X className="h-3.5 w-3.5" />
                        }
                      ].map((btn) => (
                        <button
                          key={btn.testId}
                          type="button"
                          data-testid={btn.testId}
                          onClick={(e) => {
                            e.stopPropagation();
                            btn.onClick();
                          }}
                          aria-label={btn.title}
                          title={btn.title}
                          className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          {btn.icon}
                        </button>
                      ))}
                    </div>
                  </div>

                  {!isCollapsed && (
                    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]/55">
                      {miniPaneId === "terminal" && (
                        <PaneErrorBoundary paneId="mini-terminal" isZh={isZh} compact>
                          <Suspense fallback={null}>
                            <TerminalPane compact onRestore={() => restoreMinimizedPane("terminal")} />
                          </Suspense>
                        </PaneErrorBoundary>
                      )}
                      {miniPaneId === "preview" && (
                        <PaneErrorBoundary paneId="mini-preview" isZh={isZh} compact>
                          <Suspense fallback={null}>
                            <AppPreviewPane compact onRestore={() => restoreMinimizedPane("preview")} />
                          </Suspense>
                        </PaneErrorBoundary>
                      )}
                      {miniPaneId === "diff" && (
                        <ChangesMiniContent
                          files={gitDiff?.files ?? []}
                          addedCount={addedCount}
                          removedCount={removedCount}
                          isZh={isZh}
                          expandedPath={expandedDiffPath}
                          onToggleExpandPath={(p) =>
                            setExpandedDiffPath((prev) => (prev === p ? null : p))
                          }
                          onRestore={() => restoreMinimizedPane("diff")}
                        />
                      )}
                      {miniPaneId === "inspector" && (
                        <ContextMiniContent
                          isZh={isZh}
                          onRestore={() => restoreMinimizedPane("inspector")}
                        />
                      )}
                      {miniPaneId === "sidechat" && (
                        <SideChatMiniContent
                          isZh={isZh}
                          onRestore={() => restoreMinimizedPane("sidechat")}
                        />
                      )}
                      {miniPaneId === "files" && (
                        <FilesMiniContent
                          isZh={isZh}
                          peekingPath={peekingFilePath}
                          onChangePeekingPath={setPeekingFilePath}
                          onRestore={() => restoreMinimizedPane("files")}
                        />
                      )}
                      {miniPaneId === "swarm" && (() => {
                        const swarm = (activeSwarmId ? swarmsById[activeSwarmId] : null) ?? Object.values(swarmsById)[0] ?? null;
                        return (
                          <div className="flex min-h-0 flex-1 flex-col justify-between p-2.5 text-[11px]">
                            <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
                              {!swarm ? (
                                <div className="py-4 text-center text-[var(--text-muted)]">{isZh ? "暂无活跃 Swarm 编排" : "No active swarm"}</div>
                              ) : (
                                swarm.workers.slice(0, 6).map((w) => (
                                  <div key={w.name} className="flex items-center justify-between rounded-md bg-[var(--bg-surface)]/80 px-2 py-1">
                                    <span className="truncate font-mono text-[10.5px] text-[var(--text-primary)]">@{w.name}</span>
                                    <span className="text-[9.5px] text-[var(--text-muted)]">{w.state}</span>
                                  </div>
                                ))
                              )}
                            </div>
                            <button type="button" onClick={() => restoreMinimizedPane("swarm")} className="mt-1.5 shrink-0 self-end text-[10.5px] font-medium text-[var(--accent-primary)] hover:underline">
                              {isZh ? "展开 Swarm 面板" : "Open Swarm"}
                            </button>
                          </div>
                        );
                      })()}
                    </div>
                  )}
                </div>
              </React.Fragment>
            );
          })}
          {showDropBar && (miniDrag?.targetIndex ?? 0) >= nonDraggedPanes.length && (
            <div className="h-0.5 w-full rounded-full bg-[var(--accent-primary)] shadow-[0_0_6px_var(--accent-primary)]" />
          )}
        </div>
      </aside>
    );
  };

  const draggingMeta = miniDrag?.active ? getMiniPaneMeta(miniDrag.paneId) : null;
  const targetOtherHasCards = miniDrag?.active
    ? (miniDrag.targetSide === "left" ? rightPanes : leftPanes).some(
        (id) => id !== miniDrag.paneId
      )
    : false;
  const dropZoneWidth = miniDrag?.active
    ? computeRailWidth(workspaceSize.width, targetOtherHasCards)
    : railWidth;

  return (
    <div
      ref={overlayRef}
      data-testid="mini-pane-rail"
      className="pointer-events-none absolute inset-0 z-30 overflow-hidden"
    >
      {renderRail("left", leftPanes, leftCollapseMap)}
      {renderRail("right", rightPanes, rightCollapseMap)}

      {miniDrag?.active && (
        <>
          <div
            style={{ width: dropZoneWidth }}
            className={`pointer-events-none absolute bottom-2.5 z-[35] flex items-start justify-center rounded-xl border-2 border-dashed border-[var(--accent-primary)]/75 bg-[var(--accent-primary)]/10 pt-2 transition-all duration-75 ${
              miniDrag.targetSide === "left" ? "left-2.5" : "right-2.5"
            } ${isMultiPane ? "top-[46px]" : "top-2.5"}`}
          >
            <span
              style={{ boxShadow: "var(--shadow-popover)" }}
              className="rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--bg-elevated)]/95 px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)]"
            >
              {isZh
                ? miniDrag.targetSide === "left"
                  ? "停靠左侧 · 自动排列"
                  : "停靠右侧 · 自动排列"
                : miniDrag.targetSide === "left"
                  ? "Dock left · Auto-arrange"
                  : "Dock right · Auto-arrange"}
            </span>
          </div>

          {draggingMeta && (
            <div
              style={{
                left: miniDrag.currentX + 14,
                top: miniDrag.currentY + 14,
                boxShadow: "var(--shadow-popover)"
              }}
              className="pointer-events-none fixed z-50 flex items-center gap-2 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
            >
              {draggingMeta.icon}
              <span className="font-medium">{draggingMeta.title}</span>
              <span className="text-[11px] text-[var(--accent-primary)]">
                ·{" "}
                {isZh
                  ? miniDrag.targetSide === "left"
                    ? "左侧"
                    : "右侧"
                  : miniDrag.targetSide === "left"
                    ? "Left"
                    : "Right"}
              </span>
            </div>
          )}

          <div className="fixed inset-0 z-40 cursor-grabbing select-none" />
        </>
      )}
    </div>
  );
};
