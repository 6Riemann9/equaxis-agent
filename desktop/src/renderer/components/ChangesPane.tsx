import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  CheckCircle2,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  ExternalLink,
  FilePenLine,
  ListTree,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  X,
  Zap
} from "lucide-react";
import type { ShadowCheckpointMeta } from "@shared/rpc/domains/git";
import {
  buildLimitedDiffHunks,
  countDiffFileLines,
  DEFAULT_DIFF_FILE_RENDER_LINE_LIMIT,
  shouldAutoCollapseDiffFile
} from "../lib/diff-limits";
import { getDesktopClient } from "../lib/client";
import { canOpenInExternalIde, openTargetInExternalIde } from "../lib/external-ide";
import { useT } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";
import {
  applySessionRewindResultToStore,
  buildSplitRows,
  collectInitialCollapsedFiles,
  filterProcessedDiffFiles,
  formatFileListPosLabel,
  refreshPreviewFileAfterRestore,
  resolveEffectiveFileListPosition,
  resolveFirstDiffFileLine,
  type ActiveDraft,
  type CheckpointCapableApi,
  type DiffLayoutMode,
  type FileListPosition,
  type ProcessedDiffHunk
} from "./changes/ChangesDiffHelpers";
import { ChangesInlineComments } from "./changes/ChangesInlineComments";
import { ImageDiffViewer, isImageDiffFilePath } from "./changes/ImageDiffViewer";
import { CheckpointTimelineBar } from "./CheckpointTimelineBar";
import { ImageLightbox } from "./ImageLightbox";
import { NerdChevronIcon, NerdFileIcon } from "./NerdIcons";

export const ChangesPane: React.FC<{ initialLayoutMode?: DiffLayoutMode }> = ({
  initialLayoutMode = "unified"
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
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

  const t = useT(locale);
  const [layoutMode, setLayoutMode] = useState<DiffLayoutMode>(initialLayoutMode);
  const [filesOverride, setFilesOverride] = useState<boolean | null>(null);
  const [fileListPos, setFileListPos] = useState<FileListPosition>("auto");
  const [wordWrap, setWordWrap] = useState(false);
  const [hideWhitespace, setHideWhitespace] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [blindCopy, setBlindCopy] = useState<"idle" | "copied" | "manual">("idle");
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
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
  const [compact, setCompact] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; alt: string; caption?: string } | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuPopoverRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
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
          setCompact(entry.contentRect.height < 400 || entry.contentRect.width < 400);
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    setBlindCopy("idle");
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!menuRef.current?.contains(target) && !menuPopoverRef.current?.contains(target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
      }
    };
    const onResize = () => {
      if (moreBtnRef.current) {
        const rect = moreBtnRef.current.getBoundingClientRect();
        setMenuPos({
          top: Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 280)),
          left: Math.max(8, Math.min(rect.right - 240, window.innerWidth - 248))
        });
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
  }, [menuOpen]);

  const rawFiles = useMemo(() => gitDiff?.files ?? [], [gitDiff]);

  useEffect(() => {
    setConfirmDiscardHunkKey(null);
    const currentPaths = new Set(rawFiles.map((file) => file.path));
    setSelectedFilePath((prev) => (prev && currentPaths.has(prev) ? prev : null));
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

  useEffect(() => {
    setDraft(null);
    setCommentBody("");
  }, [activeSessionId]);

  const openDraftForLine = (filePath: string, side: "old" | "new", lineNum: number | null, content: string) => {
    if (lineNum === null) return;
    setDraft({ filePath, side, line: lineNum, codeSnippet: content });
    setCommentBody("");
  };

  const submitDraft = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft || !commentBody.trim()) return;
    addReviewComment({ filePath: draft.filePath, side: draft.side, line: draft.line, body: commentBody.trim(), codeSnippet: draft.codeSnippet }, activeSessionId ?? undefined);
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

  const handleConfirmDiscardFile = async (filePath: string) => {
    setConfirmDiscardPath(null);
    setHunkDiscardError(null);
    try {
      await discardGitFile(filePath);
      setSelectedFilePath((prev) => (prev === filePath ? null : prev));
    } catch (err) {
      setHunkDiscardError(err instanceof Error ? err.message : String(err));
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

  const renderCommentBoxes = (filePath: string, side: "old" | "new", lineNum: number | null) => (
    <ChangesInlineComments
      filePath={filePath}
      side={side}
      lineNum={lineNum}
      locale={locale}
      reviewComments={reviewComments}
      draft={draft}
      commentBody={commentBody}
      onCommentBodyChange={setCommentBody}
      onCancelDraft={() => setDraft(null)}
      onSubmitDraft={submitDraft}
      onRemoveComment={(id) => removeReviewComment(id, activeSessionId ?? undefined)}
    />
  );

  if (gitDiff === null) {
    const isNonRepo = gitStatus !== null && !gitStatus.isRepo;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2.5 bg-[var(--bg-canvas)] p-6 text-center">
        <RefreshCw className={`h-6 w-6 text-[var(--accent-primary)]/85 ${refreshing ? "animate-spin" : ""}`} />
        <p className="text-[12.5px] font-medium text-[var(--text-secondary)]">
          {isNonRepo
            ? t("ccs.changes.notGitRepo")
            : refreshing
              ? t("ccs.changes.scanning")
              : t("ccs.changes.notLoaded")}
        </p>
        {!isNonRepo && !refreshing && (
          <button
            type="button"
            onClick={() => void handleRefresh()}
            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 text-[11.5px] text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)]"
          >
            {t("ccs.changes.refresh")}
          </button>
        )}
      </div>
    );
  }

  const showFiles = filesOverride ?? (!compact && (rawFiles.length > 1 || paneWidth > 550));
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
                      onClick={() => void handleConfirmDiscardFile(file.path)}
                      className="rounded border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-1 py-0.5 text-[9.5px] font-medium text-[var(--status-danger)] transition-colors hover:bg-[var(--status-danger)]/20"
                    >
                      {t("diffDiscard")}
                    </button>
                    <button
                      type="button"
                      aria-label={t("a11y.cancelDiscard")}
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
                    aria-label={t("diffDiscard")}
                    title={t("diffDiscard")}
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
        <span>{t("ccs.changes.uncommitted")}</span>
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
            onClick={() => setFilesOverride(!showFiles)}
            aria-label={t("a11y.toggleFileList")}
            title={t("a11y.toggleFileList")}
            className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
              showFiles
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <ListTree className="h-3.5 w-3.5" />
          </button>

          {gitStatus?.branch && (
            <span className="min-w-0 max-w-[140px] truncate font-mono text-[11px] font-medium text-[var(--text-secondary)]">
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
            aria-label={t("a11y.findInChanges")}
            title={t("a11y.findInChanges")}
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
            title="/code-review" aria-label="/code-review"
            onClick={() => void sendPrompt(t("ccs.changes.codeReviewPrompt"))}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 text-[10.5px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)]"
          >
            <Sparkles className="h-3 w-3 text-[var(--accent-primary)]" />
            {paneWidth >= 510 && <span>/code-review</span>}
          </button>

          <button
            type="button"
            title="/ultrareview" aria-label="/ultrareview"
            onClick={() => void sendPrompt(t("ccs.changes.ultraReviewPrompt"))}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)]/50"
          >
            <Zap className="h-3 w-3 text-[var(--status-warn)]" />
            {paneWidth >= 510 && <span>/ultrareview</span>}
          </button>

          <button
            ref={moreBtnRef}
            type="button"
            data-testid="changes-more-menu-btn"
            onClick={(e) => {
              if (menuOpen) {
                setMenuOpen(false);
              } else {
                const rect = e.currentTarget.getBoundingClientRect();
                const winW = typeof window !== "undefined" ? window.innerWidth : 1280;
                const winH = typeof window !== "undefined" ? window.innerHeight : 800;
                setMenuPos({
                  top: Math.max(8, Math.min(rect.bottom + 6, winH - 280)),
                  left: Math.max(8, Math.min(rect.right - 240, winW - 248))
                });
                setMenuOpen(true);
              }
            }}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={t("a11y.moreDiffOptions")}
            title={t("a11y.moreDiffOptions")}
            className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
              menuOpen
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>

          {menuOpen && (() => {
            const menuNode = (
            <div
              ref={menuPopoverRef}
              role="menu"
              aria-label={t("ccs.changes.optionsAria")}
              className={
                menuPos && typeof document !== "undefined"
                  ? "fixed z-[60] max-h-[calc(100vh-24px)] w-60 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
                  : "absolute right-0 top-full z-[60] mt-1.5 max-h-[calc(100vh-80px)] w-60 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
              }
              style={
                menuPos && typeof document !== "undefined"
                  ? { top: menuPos.top, left: menuPos.left, boxShadow: "var(--shadow-popover)" }
                  : { boxShadow: "var(--shadow-popover)" }
              }
            >
              <button
                type="button"
                role="menuitem"
                title={t("ccs.changes.blindPrompt")}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(t("ccs.changes.blindPrompt"));
                    setBlindCopy("copied");
                  } catch {
                    setBlindCopy("manual");
                  }
                }}
                className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                <span aria-live="polite">{t(blindCopy === "copied" ? "ccs.changes.blindCopied" : "ccs.changes.blindCopy")}</span>
                {blindCopy === "copied" ? <Check className="h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]" /> : <Copy className="h-3.5 w-3.5 shrink-0" />}
              </button>
              {blindCopy === "manual" && (
                <p role="status" className="select-all break-words px-2.5 py-1.5 text-xs text-[var(--text-secondary)]">{t("ccs.changes.blindPrompt")}</p>
              )}
              <div className="my-1 border-t border-[var(--border-subtle)]" />

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={showFiles}
                onClick={() => setFilesOverride(!showFiles)}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{t("ccs.changes.showFiles")}</span>
                {showFiles && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={cycleFileListPosition}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{t("ccs.changes.fileListPosition")}</span>
                <span className="font-mono text-[11px] capitalize text-[var(--text-muted)]">
                  {formatFileListPosLabel(fileListPos, locale === "zh")}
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
                <span>{t("ccs.changes.findInChanges")}</span>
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
                <span>{t("ccs.changes.collapseAll")}</span>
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
                <span>{t("ccs.changes.expandAll")}</span>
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
                <span>{t("ccs.changes.sideBySide")}</span>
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
                <span>{t("ccs.changes.wordWrap")}</span>
                {wordWrap && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
              </button>

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={hideWhitespace}
                onClick={() => setHideWhitespace((v) => !v)}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{t("ccs.changes.hideWhitespace")}</span>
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
                <span>{t("ccs.changes.moreSettings")}</span>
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
                <span>{t("ccs.changes.refreshDiff")}</span>
                <RefreshCw
                  className={`h-3.5 w-3.5 text-[var(--text-muted)] ${refreshing ? "animate-spin" : ""}`}
                />
              </button>
            </div>
            );
            return typeof document !== "undefined" ? createPortal(menuNode, document.body) : menuNode;
          })()}
        </div>
      </div>

      {/* 影子快照回滚时间线 */}
      <CheckpointTimelineBar
        compact={compact}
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
            placeholder={t("ccs.changes.filterPlaceholder")}
            className="min-w-0 flex-1 bg-transparent text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
          {findQuery && (
            <button
              type="button"
              aria-label={t("a11y.clearFilter")}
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
            {reviewComments.length} {t("queuedReviewComments")}
          </span>
          <button
            type="button"
            onClick={() => void sendPrompt(t("ccs.changes.reviewPrompt"), undefined, activeSessionId ? { targetSessionId: activeSessionId } : undefined)}
            className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
          >
            <Send className="h-3 w-3" />
            {t("diffSendCommentsNow", { count: reviewComments.length })}
          </button>
        </div>
      )}

      {hunkDiscardError && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-1.5 text-[11px] text-[var(--status-danger)]">
          <span className="truncate">{hunkDiscardError}</span>
          <button
            type="button"
            aria-label={t("a11y.dismissError")}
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
                {t("diffNoChanges")}
              </p>
              <button
                type="button"
                onClick={() => void handleRefresh()}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <RefreshCw className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`} />
                <span>{t("ccs.changes.refreshChanges")}</span>
              </button>
            </div>
          ) : processedFiles.length === 0 ? (
            <div className="p-6 text-center font-sans text-[12px] text-[var(--text-muted)]">
              {t("ccs.changes.noMatches")}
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
                          {t("ccs.changes.collapsedLines", { count: countDiffFileLines(file) })}
                        </span>
                      )}
                      <span className="tabular-nums font-mono text-[10.5px]">
                        <span className="text-[var(--diff-add-text)]">+{file.added}</span>{" "}
                        <span className="text-[var(--diff-del-text)]">-{file.removed}</span>
                      </span>
                      {file.status !== "deleted" && (
                        <>
                          <button type="button" onClick={() => void openFileEditor(file.path)} aria-label={t("a11y.openInEditor")} title={t("a11y.openInEditor")} className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"><FilePenLine className="h-3 w-3" /></button>
                          {canOpenInExternalIde() && (
                            <button type="button" data-testid={`diff-open-external-ide-${file.path}`} onClick={() => void openTargetInExternalIde({ path: file.path, line: resolveFirstDiffFileLine(file) })} aria-label={t("a11y.openInExternalIde")} title={t("a11y.openInExternalIde")} className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-primary)]"><ExternalLink className="h-3 w-3" /></button>
                          )}
                        </>
                      )}
                    </div>
                  </div>

                  {!isCollapsed &&
                    (isImageDiffFilePath(file.path) ? (
                      <ImageDiffViewer
                        cwd={cwd}
                        file={file}
                        locale={locale}
                        onOpenLightbox={setLightboxImage}
                      />
                    ) : file.binary ? (
                      <div className="p-4 text-[12px] text-[var(--text-muted)]">
                        {t("diffBinary")}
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
                                      {t("diffDiscardHunkConfirm")}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDiscardHunkKey(null)}
                                      aria-label={t("diffCommentCancel")}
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
                                    title={t("diffDiscardHunk")}
                                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] transition-colors hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)] disabled:opacity-50"
                                  >
                                    <RotateCcw className="h-2.5 w-2.5" />
                                    <span>{t("diffDiscardHunk")}</span>
                                  </button>
                                )}
                              </div>
                            )}
                          </div>

                          {layoutMode === "unified" ? (
                            <div className={!wordWrap ? "overflow-x-auto" : ""}>
                              <div className={!wordWrap ? "w-max min-w-full" : ""}>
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
                                        aria-label={t("diffAddComment")}
                                        title={t("diffAddComment")}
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
                                            : "whitespace-pre"
                                        }`}
                                      >
                                        {line.content}
                                      </pre>
                                    </div>
                                    <div className="sticky left-0 max-w-full">
                                      {renderCommentBoxes(file.path, side, targetLine)}
                                    </div>
                                  </React.Fragment>
                                );
                              })}
                              </div>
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
                                          aria-label={t("diffAddComment")}
                                          title={t("diffAddComment")}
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
                                            : "overflow-x-auto whitespace-pre [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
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
                                          aria-label={t("diffAddComment")}
                                          title={t("diffAddComment")}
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
                                            : "overflow-x-auto whitespace-pre [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                                        }`}
                                      >
                                        {row.right?.content ?? ""}
                                      </pre>
                                    </div>
                                  </div>
                                  {row.left &&
                                    renderCommentBoxes(file.path, "old", row.left.oldLine)}
                                  {row.right &&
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
                              {t("ccs.changes.cappedLines", { limit: DEFAULT_DIFF_FILE_RENDER_LINE_LIMIT })}
                            </span>
                            <button
                              type="button"
                              data-testid={`diff-show-all-btn-${file.path}`}
                              onClick={() =>
                                setExpandedLargeFiles((prev) => ({ ...prev, [file.path]: true }))
                              }
                              className="inline-flex items-center rounded-md border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/18"
                            >
                              {t("ccs.changes.truncatedLines", {
                                rendered: limitedResult.renderedLines,
                                total: limitedResult.totalLines
                              })}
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
      <ImageLightbox
        open={Boolean(lightboxImage)}
        src={lightboxImage?.src ?? null}
        alt={lightboxImage?.alt}
        caption={lightboxImage?.caption}
        locale={locale}
        onClose={() => setLightboxImage(null)}
      />
    </div>
  );
};
