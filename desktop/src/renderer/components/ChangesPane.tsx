import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  CheckCircle2,
  ChevronsDownUp,
  ChevronsUpDown,
  FilePenLine,
  ListTree,
  MessageSquarePlus,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  Trash2,
  X,
  Zap
} from "lucide-react";
import type { GitDiffFile } from "@shared/protocol";
import type { ShadowCheckpointMeta } from "@shared/rpc/domains/git";
import {
  buildLimitedDiffHunks,
  countDiffFileLines,
  DEFAULT_DIFF_FILE_RENDER_LINE_LIMIT,
  shouldAutoCollapseDiffFile
} from "../lib/diff-limits";
import { getDesktopClient } from "../lib/client";
import { isImeComposingKeyEvent } from "../lib/useImeSafeEnter";
import { translate } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";
import {
  applySessionRewindResultToStore,
  buildSplitRows,
  collectInitialCollapsedFiles,
  filterProcessedDiffFiles,
  formatFileListPosLabel,
  refreshPreviewFileAfterRestore,
  resolveEffectiveFileListPosition,
  type ActiveDraft,
  type CheckpointCapableApi,
  type DiffLayoutMode,
  type FileListPosition,
  type ProcessedDiffHunk
} from "./changes/ChangesDiffHelpers";
import { CheckpointTimelineBar } from "./CheckpointTimelineBar";
import { NerdChevronIcon, NerdFileIcon } from "./NerdIcons";

export const ChangesPane: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const gitStatus = useDesktopStore((s) => s.gitStatus);
  const gitDiff = useDesktopStore((s) => s.gitDiff);
  const reviewComments = useDesktopStore((s) => s.reviewComments);
  const addReviewComment = useDesktopStore((s) => s.addReviewComment);
  const removeReviewComment = useDesktopStore((s) => s.removeReviewComment);
  const discardGitFile = useDesktopStore((s) => s.discardGitFile);
  const discardGitHunk = useDesktopStore((s) => s.discardGitHunk);
  const refreshGit = useDesktopStore((s) => s.refreshGit);
  const openFileEditor = useDesktopStore((s) => s.openFileEditor);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);

  const isZh = locale === "zh";
  const [layoutMode, setLayoutMode] = useState<DiffLayoutMode>("unified");
  const [showFiles, setShowFiles] = useState(true);
  const [fileListPos, setFileListPos] = useState<FileListPosition>("auto");
  const [wordWrap, setWordWrap] = useState(false);
  const [hideWhitespace, setHideWhitespace] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>(() =>
    collectInitialCollapsedFiles(gitDiff?.files ?? [])
  );
  const [expandedLargeFiles, setExpandedLargeFiles] = useState<Record<string, boolean>>({});
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [draft, setDraft] = useState<ActiveDraft | null>(null);
  const [commentBody, setCommentBody] = useState("");
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);
  const [confirmDiscardHunkKey, setConfirmDiscardHunkKey] = useState<string | null>(null);
  const [discardingHunkKey, setDiscardingHunkKey] = useState<string | null>(null);
  const [hunkDiscardError, setHunkDiscardError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [paneWidth, setPaneWidth] = useState(720);

  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const fileSectionRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const seenDiffPathsRef = useRef<Set<string>>(
    new Set((gitDiff?.files ?? []).map((file) => file.path))
  );

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    setPaneWidth(el.clientWidth || 720);
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) {
          setPaneWidth(entry.contentRect.width);
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const rawFiles = useMemo(() => gitDiff?.files ?? [], [gitDiff]);

  useEffect(() => {
    setConfirmDiscardHunkKey(null);
    const currentPaths = new Set(rawFiles.map((file) => file.path));
    const newlyCollapsed: string[] = [];
    for (const file of rawFiles) {
      if (!seenDiffPathsRef.current.has(file.path) && shouldAutoCollapseDiffFile(file)) {
        newlyCollapsed.push(file.path);
      }
    }
    seenDiffPathsRef.current = currentPaths;

    setCollapsedFiles((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [key, value] of Object.entries(prev)) {
        if (currentPaths.has(key)) {
          next[key] = value;
        } else {
          changed = true;
        }
      }
      for (const filePath of newlyCollapsed) {
        if (next[filePath] === undefined) {
          next[filePath] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });

    setExpandedLargeFiles((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const key of keys) {
        if (currentPaths.has(key) && prev[key]) {
          next[key] = true;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [rawFiles]);

  const processedFiles = useMemo(
    () => filterProcessedDiffFiles(rawFiles, findQuery, hideWhitespace),
    [rawFiles, findQuery, hideWhitespace]
  );

  const activeFilePath = selectedFilePath ?? processedFiles[0]?.path ?? null;

  const openDraftForLine = (filePath: string, side: "old" | "new", lineNum: number | null, content: string) => {
    if (lineNum === null) return;
    setDraft({ filePath, side, line: lineNum, codeSnippet: content });
    setCommentBody("");
  };

  const submitDraft = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft || !commentBody.trim()) return;
    addReviewComment({ filePath: draft.filePath, side: draft.side, line: draft.line, body: commentBody.trim(), codeSnippet: draft.codeSnippet });
    setDraft(null);
    setCommentBody("");
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    setHunkDiscardError(null);
    try {
      await refreshGit();
    } finally {
      setRefreshing(false);
    }
  };

  /** 执行代码+对话同步回滚并刷新 Store 会话消息及列表计数 */
  const handleRestoreWithConversation = async (checkpoint: ShadowCheckpointMeta) => {
    const { activeSessionId, activeSessionPath, cwd, refreshSessions } = useDesktopStore.getState();
    if (!activeSessionId) return;
    const cutoffMs = Date.parse(checkpoint.createdAt);
    if (!Number.isFinite(cutoffMs)) return;
    const api = getDesktopClient() as CheckpointCapableApi;
    const rewindRes =
      typeof api.sessionRewind === "function"
        ? await api.sessionRewind({
            sessionId: activeSessionId,
            sessionPath: activeSessionPath ?? undefined,
            cwd,
            beforeTimestampMs: cutoffMs,
            checkpointId: checkpoint.id
          })
        : null;
    applySessionRewindResultToStore(activeSessionId, rewindRes, cutoffMs);
    void refreshSessions();
  };

  /** 回滚完成后刷新当前 Diff 列表与正在预览的工作区文件 */
  const handleAfterCheckpointRestore = async () => {
    await handleRefresh();
    if (useDesktopStore.getState().previewFile?.relPath) {
      await refreshPreviewFileAfterRestore();
    }
  };

  const handleConfirmDiscardHunk = async (filePath: string, hunk: ProcessedDiffHunk) => {
    const hunkKey = `${filePath}::${hunk.rawHunkIndex}`;
    setConfirmDiscardHunkKey(null);
    setHunkDiscardError(null);
    setDiscardingHunkKey(hunkKey);
    try {
      await discardGitHunk({
        filePath,
        hunkIndex: hunk.rawHunkIndex,
        oldStart: hunk.oldStart,
        newStart: hunk.newStart
      });
    } catch (err) {
      setHunkDiscardError(err instanceof Error ? err.message : String(err));
    } finally {
      setDiscardingHunkKey((cur) => (cur === hunkKey ? null : cur));
    }
  };

  const handleCollapseAll = () => {
    const next: Record<string, boolean> = {};
    for (const f of rawFiles) {
      next[f.path] = true;
    }
    setCollapsedFiles(next);
  };

  const handleExpandAll = () => {
    setCollapsedFiles({});
  };

  const handleSelectFile = (filePath: string) => {
    setSelectedFilePath(filePath);
    setCollapsedFiles((prev) => ({ ...prev, [filePath]: false }));
    window.requestAnimationFrame(() => {
      fileSectionRefs.current[filePath]?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  };

  const cycleFileListPosition = () => {
    setFileListPos((prev) => (prev === "auto" ? "left" : prev === "left" ? "right" : "auto"));
  };

  const renderCommentBoxes = (filePath: string, side: "old" | "new", lineNum: number | null) => {
    if (lineNum === null) return null;
    const matchingComments = reviewComments.filter(
      (c) => c.filePath === filePath && c.side === side && c.line === lineNum
    );
    const isDrafting =
      draft && draft.filePath === filePath && draft.side === side && draft.line === lineNum;

    if (matchingComments.length === 0 && !isDrafting) return null;

    return (
      <div className="border-y border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3 py-2 font-sans">
        {matchingComments.map((c) => (
          <div
            key={c.id}
            className="mb-1.5 flex items-start justify-between gap-2 rounded-lg border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2.5 py-1.5 text-[11.5px]"
          >
            <div className="min-w-0">
              <div className="font-mono text-[10px] text-[var(--accent-primary)]">
                L{c.line} ({c.side})
              </div>
              <div className="mt-0.5 text-[var(--text-primary)]">{c.body}</div>
            </div>
            <button
              type="button"
              aria-label={translate(locale, "a11y.deleteComment")}
              onClick={() => removeReviewComment(c.id)}
              className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--status-danger)]"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          </div>
        ))}

        {isDrafting && draft && (
          <form
            onSubmit={submitDraft}
            className="rounded-lg border border-[var(--accent-primary)]/50 bg-[var(--bg-surface)] p-2"
          >
            <textarea
              autoFocus
              rows={2}
              value={commentBody}
              onChange={(e) => setCommentBody(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposingKeyEvent(e)) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  setDraft(null);
                } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  submitDraft(e);
                }
              }}
              placeholder={translate(locale, "diffCommentPlaceholder", { line: draft.line })}
              className="w-full resize-none bg-transparent font-sans text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
            />
            <div className="mt-2 flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setDraft(null)}
                className="rounded px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                {translate(locale, "diffCommentCancel")}
              </button>
              <button
                type="submit"
                disabled={!commentBody.trim()}
                className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-40"
              >
                <MessageSquarePlus className="h-3 w-3" />
                {translate(locale, "diffCommentSave")}
              </button>
            </div>
          </form>
        )}
      </div>
    );
  };

  if (gitDiff === null) {
    const isNonRepo = gitStatus !== null && !gitStatus.isRepo;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2.5 bg-[var(--bg-canvas)] p-6 text-center">
        <RefreshCw className={`h-6 w-6 text-[var(--accent-primary)]/85 ${refreshing ? "animate-spin" : ""}`} />
        <p className="text-[12.5px] font-medium text-[var(--text-secondary)]">
          {isNonRepo
            ? (isZh ? "当前工作区不是 Git 仓库" : "Workspace is not a Git repository")
            : refreshing
              ? (isZh ? "正在扫描 Git 变更..." : "Scanning Git changes...")
              : (isZh ? "尚未加载 Git 变更" : "Git changes not loaded")}
        </p>
        {!isNonRepo && !refreshing && (
          <button
            type="button"
            onClick={() => void handleRefresh()}
            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 text-[11.5px] text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)]"
          >
            {isZh ? "刷新" : "Refresh"}
          </button>
        )}
      </div>
    );
  }

  const effectivePos = resolveEffectiveFileListPosition(fileListPos, paneWidth);

  const fileSidebarNode =
    showFiles && rawFiles.length > 0 ? (
    <aside
      className={`flex shrink-0 flex-col overflow-hidden bg-[var(--bg-sidebar)] ${
        effectivePos === "top"
          ? "max-h-36 border-b border-[var(--border-subtle)]"
          : effectivePos === "right"
            ? "w-52 border-l border-[var(--border-subtle)]"
            : "w-52 border-r border-[var(--border-subtle)]"
      }`}
    >
      <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
        {processedFiles.map((file) => {
          const active = activeFilePath === file.path;
          return (
            <div
              key={file.path}
              className={`group flex items-center justify-between gap-1.5 rounded-lg px-2 py-1 text-[11.5px] transition-colors ${
                active
                  ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <button
                type="button"
                onClick={() => handleSelectFile(file.path)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                <NerdFileIcon fileName={file.path} className="h-3.5 w-3.5" />
                <span className="truncate font-mono text-[11px]">{file.path}</span>
              </button>

              <div className="flex shrink-0 items-center gap-1">
                <span className="tabular-nums font-mono text-[10px]">
                  <span className="text-[var(--diff-add-text)]">+{file.added}</span>{" "}
                  <span className="text-[var(--diff-del-text)]">-{file.removed}</span>
                </span>
                {confirmDiscardPath === file.path ? (
                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmDiscardPath(null);
                        void discardGitFile(file.path);
                      }}
                      className="rounded border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-1 py-0.5 text-[9.5px] font-medium text-[var(--status-danger)] transition-colors hover:bg-[var(--status-danger)]/20"
                    >
                      {translate(locale, "diffDiscard")}
                    </button>
                    <button
                      type="button"
                      aria-label={translate(locale, "a11y.cancelDiscard")}
                      onClick={() => setConfirmDiscardPath(null)}
                      className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDiscardPath(file.path)}
                    aria-label={translate(locale, "diffDiscard")}
                    title={translate(locale, "diffDiscard")}
                    className="rounded p-0.5 text-[var(--text-muted)] opacity-0 transition-opacity hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)] group-hover:opacity-100"
                  >
                    <RotateCcw className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Uncommitted Summary Footer */}
      <div className="flex items-center justify-between border-t border-[var(--border-subtle)] px-2.5 py-1.5 text-[10.5px] text-[var(--text-muted)]">
        <span>{isZh ? "未提交变更" : "Uncommitted changes"}</span>
        <span className="tabular-nums font-mono">
          {processedFiles.length}/{rawFiles.length}
        </span>
      </div>
    </aside>
  ) : null;

  return (
    <div ref={rootRef} className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Compact Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setShowFiles((v) => !v)}
            aria-label={translate(locale, "a11y.toggleFileList")}
            title={translate(locale, "a11y.toggleFileList")}
            className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
              showFiles
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <ListTree className="h-3.5 w-3.5" />
          </button>

          {gitStatus?.branch && (
            <span className="max-w-[140px] truncate font-mono text-[11px] font-medium text-[var(--text-secondary)]">
              {gitStatus.branch}
            </span>
          )}
          <span className="tabular-nums font-mono text-[11px]">
            <span className="text-[var(--diff-add-text)]">+{gitDiff?.added ?? 0}</span>{" "}
            <span className="text-[var(--diff-del-text)]">-{gitDiff?.removed ?? 0}</span>
          </span>
        </div>

        <div ref={menuRef} className="relative flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setFindOpen((v) => {
                const next = !v;
                if (next) {
                  window.requestAnimationFrame(() => findInputRef.current?.focus());
                }
                return next;
              });
            }}
            aria-label={translate(locale, "a11y.findInChanges")}
            title={translate(locale, "a11y.findInChanges")}
            className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
              findOpen
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Search className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() =>
              void sendPrompt(
                isZh
                  ? "/code-review 请审查当前工作区全部 Git Diff 变更，重点排查逻辑缺陷、边界与安全问题。"
                  : "/code-review Please review all current Git diff changes for bugs, edge cases, and security issues."
              )
            }
            className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 text-[10.5px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)]"
          >
            <Sparkles className="h-3 w-3 text-[var(--accent-primary)]" />
            <span>/code-review</span>
          </button>

          <button
            type="button"
            onClick={() =>
              void sendPrompt(
                isZh
                  ? "/ultrareview 请对当前工作区 Git Diff 执行深度多维度审查（并发安全、边界条件、性能瓶颈与架构一致性）。"
                  : "/ultrareview Perform a deep multi-angle code review of the current Git diff covering concurrency, edge cases, performance, and architecture."
              )
            }
            className="hidden sm:inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)]/50"
          >
            <Zap className="h-3 w-3 text-[var(--status-warn)]" />
            <span>/ultrareview</span>
          </button>

          <button
            type="button"
            data-testid="changes-more-menu-btn"
            onClick={() => setMenuOpen((v) => !v)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={translate(locale, "a11y.moreDiffOptions")}
            title={translate(locale, "a11y.moreDiffOptions")}
            className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
              menuOpen
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>

          {menuOpen && (
            <div
              role="menu"
              aria-label={isZh ? "Changes 选项" : "Changes options"}
              className="absolute right-0 top-full z-50 mt-1.5 w-60 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
              style={{ boxShadow: "var(--shadow-popover)" }}
            >
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={showFiles}
                onClick={() => setShowFiles((v) => !v)}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "显示文件列表" : "Show files"}</span>
                {showFiles && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={cycleFileListPosition}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "文件列表位置" : "File list position"}</span>
                <span className="font-mono text-[11px] capitalize text-[var(--text-muted)]">
                  {formatFileListPosLabel(fileListPos, isZh)}
                </span>
              </button>

              <div className="my-1 border-t border-[var(--border-subtle)]" />

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFindOpen(true);
                  setMenuOpen(false);
                  window.requestAnimationFrame(() => findInputRef.current?.focus());
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "在变更中搜索" : "Find in changes"}</span>
                <Search className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  handleCollapseAll();
                  setMenuOpen(false);
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "折叠所有文件" : "Collapse all files"}</span>
                <ChevronsDownUp className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  handleExpandAll();
                  setMenuOpen(false);
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "展开所有文件" : "Expand all files"}</span>
                <ChevronsUpDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              </button>

              <div className="my-1 border-t border-[var(--border-subtle)]" />

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={layoutMode === "split"}
                onClick={() => setLayoutMode((m) => (m === "split" ? "unified" : "split"))}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "并排对比视图" : "Side by side"}</span>
                {layoutMode === "split" && (
                  <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                )}
              </button>

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={wordWrap}
                onClick={() => setWordWrap((w) => !w)}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "代码自动换行" : "Word wrap"}</span>
                {wordWrap && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
              </button>

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={hideWhitespace}
                onClick={() => setHideWhitespace((v) => !v)}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "隐藏纯空白变更" : "Hide whitespace changes"}</span>
                {hideWhitespace && (
                  <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                )}
              </button>

              <div className="my-1 border-t border-[var(--border-subtle)]" />

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  openSettingsAt("code");
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "更多代码设置" : "More settings"}</span>
                <NerdChevronIcon direction="right" className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  void handleRefresh();
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "刷新 Git Diff" : "Refresh"}</span>
                <RefreshCw
                  className={`h-3.5 w-3.5 text-[var(--text-muted)] ${refreshing ? "animate-spin" : ""}`}
                />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 影子快照回滚时间线 */}
      <CheckpointTimelineBar
        onRestoreWithConversation={handleRestoreWithConversation}
        onAfterRestore={handleAfterCheckpointRestore}
      />

      {/* Find in changes bar */}
      {findOpen && (
        <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/40 px-2.5 py-1.5">
          <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          <input
            ref={findInputRef}
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            placeholder={isZh ? "过滤文件路径或 Diff 内容..." : "Filter file path or diff lines..."}
            className="min-w-0 flex-1 bg-transparent text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
          {findQuery && (
            <button
              type="button"
              aria-label={translate(locale, "a11y.clearFilter")}
              onClick={() => setFindQuery("")}
              className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      )}

      {/* Queued Inline Comments Immediate Send Bar */}
      {reviewComments.length > 0 && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--accent-primary)]/25 bg-[var(--accent-soft)] px-3 py-1.5">
          <span className="text-[11px] font-medium text-[var(--text-primary)]">
            {reviewComments.length} {translate(locale, "queuedReviewComments")}
          </span>
          <button
            type="button"
            onClick={() =>
              void sendPrompt(
                isZh
                  ? "请根据以下精确到代码行的评审意见定向修改代码："
                  : "Please update the code according to these line-level review comments:"
              )
            }
            className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
          >
            <Send className="h-3 w-3" />
            {translate(locale, "diffSendCommentsNow", { count: reviewComments.length })}
          </button>
        </div>
      )}

      {hunkDiscardError && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-1.5 text-[11px] text-[var(--status-danger)]">
          <span className="truncate">{hunkDiscardError}</span>
          <button
            type="button"
            aria-label={translate(locale, "a11y.dismissError")}
            onClick={() => setHunkDiscardError(null)}
            className="shrink-0 rounded p-0.5 hover:bg-[var(--status-danger)]/15"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* Main Split Stage: File list + Diff Hunks */}
      <div
        className={`flex min-h-0 flex-1 overflow-hidden ${
          effectivePos === "top"
            ? "flex-col"
            : effectivePos === "right"
              ? "flex-row-reverse"
              : "flex-row"
        }`}
      >
        {fileSidebarNode}

        <div className="min-h-0 min-w-0 flex-1 overflow-auto bg-[var(--bg-input)]/40 font-mono text-[11.5px] leading-[1.58]">
          {rawFiles.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center p-6 text-center font-sans">
              <CheckCircle2 className="mb-2.5 h-8 w-8 text-[var(--status-ok)]/85" />
              <p className="text-[12.5px] font-medium text-[var(--text-secondary)]">
                {translate(locale, "diffNoChanges")}
              </p>
              <button
                type="button"
                onClick={() => void handleRefresh()}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <RefreshCw className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`} />
                <span>{isZh ? "刷新变更" : "Refresh"}</span>
              </button>
            </div>
          ) : processedFiles.length === 0 ? (
            <div className="p-6 text-center font-sans text-[12px] text-[var(--text-muted)]">
              {isZh ? "没有匹配的变更行" : "No matching diff changes"}
            </div>
          ) : (
            processedFiles.map((file) => {
              const isCollapsed = Boolean(collapsedFiles[file.path]);
              const isLargeFile = shouldAutoCollapseDiffFile(file);
              const showFullDiff = Boolean(expandedLargeFiles[file.path]);
              const limitedResult = showFullDiff
                ? {
                    hunks: file.hunks,
                    renderedLines: file.hunks.reduce((sum, h) => sum + h.lines.length, 0),
                    totalLines: file.hunks.reduce((sum, h) => sum + h.lines.length, 0),
                    truncated: false
                  }
                : buildLimitedDiffHunks(file.hunks, DEFAULT_DIFF_FILE_RENDER_LINE_LIMIT);
              return (
                <div
                  key={file.path}
                  ref={(el) => {
                    fileSectionRefs.current[file.path] = el;
                  }}
                  className="border-b border-[var(--border-subtle)]"
                >
                  {/* Per-file Collapsible Header */}
                  <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2.5 py-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedFiles((prev) => ({ ...prev, [file.path]: !isCollapsed }))
                      }
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      <NerdChevronIcon
                        direction={isCollapsed ? "right" : "down"}
                        className="h-3.5 w-3.5 text-[var(--text-muted)]"
                      />
                      <NerdFileIcon fileName={file.path} className="h-3.5 w-3.5" />
                      <span className="truncate font-mono text-[11px] font-medium text-[var(--text-primary)]">
                        {file.path}
                      </span>
                    </button>
                    <div className="flex shrink-0 items-center gap-2">
                      {isCollapsed && isLargeFile && (
                        <span
                          data-testid={`diff-auto-collapsed-badge-${file.path}`}
                          className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-sans text-[10px] text-[var(--text-muted)]"
                        >
                          {isZh
                            ? `${countDiffFileLines(file)} 行 · 已默认折叠`
                            : `${countDiffFileLines(file)} lines · collapsed`}
                        </span>
                      )}
                      <span className="tabular-nums font-mono text-[10.5px]">
                        <span className="text-[var(--diff-add-text)]">+{file.added}</span>{" "}
                        <span className="text-[var(--diff-del-text)]">-{file.removed}</span>
                      </span>
                      {file.status !== "deleted" && (
                        <button
                          type="button"
                          onClick={() => void openFileEditor(file.path)}
                          aria-label={translate(locale, "a11y.openInEditor")}
                          title={translate(locale, "a11y.openInEditor")}
                          className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <FilePenLine className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  {!isCollapsed &&
                    (file.binary ? (
                      <div className="p-4 text-[12px] text-[var(--text-muted)]">
                        {translate(locale, "diffBinary")}
                      </div>
                    ) : (
                      <>
                        {limitedResult.hunks.map((hunk, hIdx) => {
                        const hunkKey = `${file.path}::${hunk.rawHunkIndex}`;
                        const isConfirmingHunk = confirmDiscardHunkKey === hunkKey;
                        const isDiscardingHunk = discardingHunkKey === hunkKey;
                        return (
                        <div key={`${file.path}-hunk-${hunk.rawHunkIndex}`}>
                          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/45 px-3 py-0.5 text-[10.5px] text-[var(--accent-primary)]">
                            <span className="min-w-0 truncate">{hunk.header}</span>
                            {file.status === "modified" && (
                              <div className="flex shrink-0 items-center gap-1 font-sans">
                                {isConfirmingHunk ? (
                                  <>
                                    <button
                                      type="button"
                                      data-testid={`diff-hunk-confirm-btn-${hunk.rawHunkIndex}`}
                                      disabled={isDiscardingHunk}
                                      onClick={() => void handleConfirmDiscardHunk(file.path, hunk)}
                                      className="rounded border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-danger)] transition-colors hover:bg-[var(--status-danger)]/20 disabled:opacity-50"
                                    >
                                      {translate(locale, "diffDiscardHunkConfirm")}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDiscardHunkKey(null)}
                                      aria-label={translate(locale, "diffCommentCancel")}
                                      className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                    >
                                      <X className="h-3 w-3" />
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    data-testid={`diff-hunk-discard-btn-${hunk.rawHunkIndex}`}
                                    disabled={isDiscardingHunk}
                                    onClick={() => setConfirmDiscardHunkKey(hunkKey)}
                                    title={translate(locale, "diffDiscardHunk")}
                                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] transition-colors hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)] disabled:opacity-50"
                                  >
                                    <RotateCcw className="h-2.5 w-2.5" />
                                    <span>{translate(locale, "diffDiscardHunk")}</span>
                                  </button>
                                )}
                              </div>
                            )}
                          </div>

                          {layoutMode === "unified" ? (
                            <div>
                              {hunk.lines.map((line, lIdx) => {
                                const side: "old" | "new" = line.type === "del" ? "old" : "new";
                                const targetLine = side === "old" ? line.oldLine : line.newLine;
                                const rowBg =
                                  line.type === "add"
                                    ? "bg-[var(--diff-add-bg)]"
                                    : line.type === "del"
                                      ? "bg-[var(--diff-del-bg)]"
                                      : "";
                                const sign =
                                  line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
                                const signColor =
                                  line.type === "add"
                                    ? "text-[var(--diff-add-text)]"
                                    : line.type === "del"
                                      ? "text-[var(--diff-del-text)]"
                                      : "text-[var(--text-muted)]";

                                return (
                                  <React.Fragment key={`${hIdx}-${lIdx}`}>
                                    <div
                                      className={`group flex items-stretch hover:brightness-105 ${rowBg}`}
                                    >
                                      <span className="tabular-nums w-10 shrink-0 select-none border-r border-[var(--border-subtle)] px-1.5 text-right text-[10.5px] text-[var(--text-muted)]">
                                        {line.oldLine ?? ""}
                                      </span>
                                      <span className="tabular-nums w-10 shrink-0 select-none border-r border-[var(--border-subtle)] px-1.5 text-right text-[10.5px] text-[var(--text-muted)]">
                                        {line.newLine ?? ""}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          openDraftForLine(file.path, side, targetLine, line.content)
                                        }
                                        aria-label={translate(locale, "diffAddComment")}
                                        title={translate(locale, "diffAddComment")}
                                        className="flex w-6 shrink-0 items-center justify-center text-[var(--accent-primary)] opacity-0 transition-opacity hover:bg-[var(--accent-soft)] group-hover:opacity-100"
                                      >
                                        <Plus className="h-3 w-3" />
                                      </button>
                                      <span
                                        className={`w-4 shrink-0 select-none text-center ${signColor}`}
                                      >
                                        {sign}
                                      </span>
                                      <pre
                                        className={`m-0 min-w-0 flex-1 pr-3 text-[var(--text-primary)] ${
                                          wordWrap
                                            ? "whitespace-pre-wrap break-words"
                                            : "overflow-x-auto whitespace-pre"
                                        }`}
                                      >
                                        {line.content}
                                      </pre>
                                    </div>
                                    {renderCommentBoxes(file.path, side, targetLine)}
                                  </React.Fragment>
                                );
                              })}
                            </div>
                          ) : (
                            <div>
                              {buildSplitRows(hunk.lines).map((row, rIdx) => (
                                <React.Fragment key={`${hIdx}-split-${rIdx}`}>
                                  <div className="grid grid-cols-2 divide-x divide-[var(--border-subtle)]">
                                    <div
                                      className={`group flex min-w-0 items-stretch ${
                                        row.left?.type === "del" ? "bg-[var(--diff-del-bg)]" : ""
                                      }`}
                                    >
                                      <span className="tabular-nums w-9 shrink-0 select-none border-r border-[var(--border-subtle)] px-1 text-right text-[10px] text-[var(--text-muted)]">
                                        {row.left?.oldLine ?? ""}
                                      </span>
                                      {row.left ? (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            openDraftForLine(
                                              file.path,
                                              "old",
                                              row.left?.oldLine ?? null,
                                              row.left?.content ?? ""
                                            )
                                          }
                                          aria-label={translate(locale, "diffAddComment")}
                                          title={translate(locale, "diffAddComment")}
                                          className="flex w-5 shrink-0 items-center justify-center text-[var(--accent-primary)] opacity-0 group-hover:opacity-100"
                                        >
                                          <Plus className="h-3 w-3" />
                                        </button>
                                      ) : (
                                        <span className="w-5 shrink-0" />
                                      )}
                                      <pre
                                        className={`m-0 min-w-0 flex-1 pr-2 text-[var(--text-primary)] ${
                                          wordWrap
                                            ? "whitespace-pre-wrap break-words"
                                            : "overflow-x-auto whitespace-pre"
                                        }`}
                                      >
                                        {row.left?.content ?? ""}
                                      </pre>
                                    </div>

                                    <div
                                      className={`group flex min-w-0 items-stretch ${
                                        row.right?.type === "add" ? "bg-[var(--diff-add-bg)]" : ""
                                      }`}
                                    >
                                      <span className="tabular-nums w-9 shrink-0 select-none border-r border-[var(--border-subtle)] px-1 text-right text-[10px] text-[var(--text-muted)]">
                                        {row.right?.newLine ?? ""}
                                      </span>
                                      {row.right ? (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            openDraftForLine(
                                              file.path,
                                              "new",
                                              row.right?.newLine ?? null,
                                              row.right?.content ?? ""
                                            )
                                          }
                                          aria-label={translate(locale, "diffAddComment")}
                                          title={translate(locale, "diffAddComment")}
                                          className="flex w-5 shrink-0 items-center justify-center text-[var(--accent-primary)] opacity-0 group-hover:opacity-100"
                                        >
                                          <Plus className="h-3 w-3" />
                                        </button>
                                      ) : (
                                        <span className="w-5 shrink-0" />
                                      )}
                                      <pre
                                        className={`m-0 min-w-0 flex-1 pr-2 text-[var(--text-primary)] ${
                                          wordWrap
                                            ? "whitespace-pre-wrap break-words"
                                            : "overflow-x-auto whitespace-pre"
                                        }`}
                                      >
                                        {row.right?.content ?? ""}
                                      </pre>
                                    </div>
                                  </div>
                                  {row.left &&
                                    renderCommentBoxes(file.path, "old", row.left.oldLine)}
                                  {row.right &&
                                    row.right.type !== "context" &&
                                    renderCommentBoxes(file.path, "new", row.right.newLine)}
                                </React.Fragment>
                              ))}
                            </div>
                          )}
                        </div>
                        );
                        })}
                        {limitedResult.truncated && (
                          <div
                            data-testid={`diff-truncated-footer-${file.path}`}
                            className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-chrome)]/75 px-3 py-2 font-sans text-[11.5px] text-[var(--text-secondary)]"
                          >
                            <span>
                              {isZh
                                ? `为保持渲染流畅，默认最多渲染 ${DEFAULT_DIFF_FILE_RENDER_LINE_LIMIT} 行`
                                : `Capped at ${DEFAULT_DIFF_FILE_RENDER_LINE_LIMIT} lines for responsiveness`}
                            </span>
                            <button
                              type="button"
                              data-testid={`diff-show-all-btn-${file.path}`}
                              onClick={() =>
                                setExpandedLargeFiles((prev) => ({ ...prev, [file.path]: true }))
                              }
                              className="inline-flex items-center rounded-md border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/18"
                            >
                              {isZh
                                ? `已截断显示 ${limitedResult.renderedLines} / ${limitedResult.totalLines} 行 · 显示全部`
                                : `Showing ${limitedResult.renderedLines} / ${limitedResult.totalLines} lines · Show all`}
                            </button>
                          </div>
                        )}
                      </>
                    ))}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
