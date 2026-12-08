import React, { Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Eraser,
  Loader2,
  Send
} from "lucide-react";
import { getDesktopClient } from "../lib/client";
import { useT } from "../lib/i18n";
import { useFocusTrap } from "../lib/useFocusTrap";
import { useImeSafeEnter } from "../lib/useImeSafeEnter";
import {
  computeAutoRailCollapseMap,
  computeRailWidth,
  getMiniPaneExpandedHeight,
  MINI_PANE_HEADER_HEIGHT,
  moveMiniPaneInRails,
  partitionMiniPanesBySide,
  sortMiniFileNodes,
  splitPathDisplay,
  type MiniPaneId,
  type MiniPaneRailSide,
  type MiniRailState
} from "../lib/mini-pane-layout";
import { useDesktopStore } from "../store/useDesktopStore";
import { PaneErrorBoundary } from "./ui/PaneErrorBoundary";
import { NerdFileIcon, NerdFolderIcon } from "./NerdIcons";
import { ChangesMiniContent } from "./mini-rail/ChangesMiniContent";
import { ContextMiniContent } from "./mini-rail/ContextMiniContent";
import { MiniPaneCardHeader } from "./mini-rail/MiniPaneCardHeader";
import { MiniPaneDragOverlay } from "./mini-rail/MiniPaneDragOverlay";
import { MiniRailHeaderBar } from "./mini-rail/MiniRailHeaderBar";
import { SwarmMiniContent } from "./mini-rail/SwarmMiniContent";
import { loadMiniRailState, persistMiniRailState } from "./mini-rail/mini-pane-rail-state";
import { useMiniPaneDrag } from "./mini-rail/useMiniPaneDrag";

// 悬浮预览轨中的终端与预览面板按需加载，避免同步引入 xterm 与沙箱依赖
const AppPreviewPane = React.lazy(() =>
  import("./AppPreviewPane").then((m) => ({ default: m.AppPreviewPane }))
);
const TerminalPane = React.lazy(() =>
  import("./TerminalPane").then((m) => ({ default: m.TerminalPane }))
);

const SideChatMiniContent: React.FC<{
  onRestore: () => void;
}> = ({ onRestore }) => {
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
              {t("ccs.mini.sideChatIntro")}
            </div>
            {[t("ccs.mini.sideChatChip1"), t("ccs.mini.sideChatChip2")].map((chip) => (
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
            <span>{t("ccs.mini.thinking")}</span>
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1 border-t border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/55 px-2 py-1">
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={sideChatIme.onKeyDown}
          placeholder={t("ccs.mini.sideChatPlaceholder")}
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
          {t("ccs.mini.open")}
        </button>
      </div>
    </div>
  );
};

const FilesMiniContent: React.FC<{
  peekingPath: string | null;
  onChangePeekingPath: (relPath: string | null) => void;
  onRestore: () => void;
}> = ({ peekingPath, onChangePeekingPath, onRestore }) => {
  const t = useT();
  const cwd = useDesktopStore((s) => s.cwd);
  const gitDiff = useDesktopStore((s) => s.gitDiff);
  const fileTree = useDesktopStore((s) => s.fileTree);
  const treeLoading = useDesktopStore((s) => s.treeLoading);
  const previewFile = useDesktopStore((s) => s.previewFile);
  const editorDrafts = useDesktopStore((s) => s.editorDrafts);
  const openFileEditor = useDesktopStore((s) => s.openFileEditor);
  const refreshFileTree = useDesktopStore((s) => s.refreshFileTree);
  const requestedTreeCwdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!cwd) return;
    if (fileTree.length > 0) {
      requestedTreeCwdRef.current = cwd;
      return;
    }
    if (requestedTreeCwdRef.current !== cwd && !treeLoading) {
      requestedTreeCwdRef.current = cwd;
      void refreshFileTree(cwd);
    }
  }, [cwd, fileTree.length, treeLoading, refreshFileTree]);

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
              <ArrowLeft className="h-3 w-3" /><span>{t("ccs.mini.back")}</span>
            </button>
            <span className="min-w-0 flex-1 truncate text-center font-mono font-medium text-[var(--text-primary)]">{peekDisplayName}</span>
            <button type="button" onClick={() => void openFileEditor(peekingPath)} className="shrink-0 font-medium text-[var(--accent-primary)] hover:underline">
              {t("ccs.mini.openEdit")}
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-1.5 font-mono text-[10px] leading-[1.45]">
            {peekLoading ? (
              <div className="flex h-full items-center justify-center text-[var(--text-muted)]">{t("ccs.mini.loadingFile")}</div>
            ) : peekError ? (
              <div className="p-2 text-[var(--status-danger)]">{peekError}</div>
            ) : activeBinary ? (
              <div className="flex h-full items-center justify-center text-[var(--text-muted)]">{t("ccs.mini.binaryFile")}</div>
            ) : lines.length === 0 ? (
              <div className="flex h-full items-center justify-center text-[var(--text-muted)]">{t("ccs.mini.emptyFile")}</div>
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
                {t("ccs.mini.recentlyChanged")}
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
                {t("ccs.mini.workspace")}
              </div>
            )}
            {sortedNodes.length === 0 ? (
              <div className="py-3 text-center text-[var(--text-muted)]">
                {treeLoading ? t("ccs.mini.loadingTree") : t("emptyTree")}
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
          <span>{t("ccs.mini.topItemsCount", { count: fileTree.length })}</span>
          <button
            type="button"
            onClick={onRestore}
            className="font-medium text-[var(--accent-primary)] hover:underline"
          >
            {t("ccs.mini.openEditor")}
          </button>
        </div>
      </div>
    </>
  );
};

export interface MiniPaneRailProps {
  latestSideHint?: {
    pane: MiniPaneId;
    side: MiniPaneRailSide;
    seq: number;
  } | null;
}

export const MiniPaneRail: React.FC<MiniPaneRailProps> = ({ latestSideHint = null }) => {
  const locale = useDesktopStore((s) => s.locale);
  const t = useT(locale);
  const openPanes = useDesktopStore((s) => s.openPanes);
  const minimizedPanes = useDesktopStore((s) => s.minimizedPanes);
  const previewState = useDesktopStore((s) => s.previewState);
  const gitStatus = useDesktopStore((s) => s.gitStatus);
  const gitDiff = useDesktopStore((s) => s.gitDiff);

  const restoreMinimizedPane = useDesktopStore((s) => s.restoreMinimizedPane);
  const closePane = useDesktopStore((s) => s.closePane);

  const overlayRef = useRef<HTMLDivElement>(null);
  const [workspaceSize, setWorkspaceSize] = useState({ width: 1024, height: 680 });
  const [railState, setRailState] = useState<MiniRailState>(loadMiniRailState);
  const [manualCollapsed, setManualCollapsed] = useState<Partial<Record<MiniPaneId, boolean>>>({});
  const [expandedDiffPath, setExpandedDiffPath] = useState<string | null>(null);
  const [peekingFilePath, setPeekingFilePath] = useState<string | null>(null);

  const lastAppliedHintSeqRef = useRef(0);
  const minimizedPanesRef = useRef(minimizedPanes);
  minimizedPanesRef.current = minimizedPanes;

  const { miniDrag, suppressHeaderClickRef, startPendingDrag } = useMiniPaneDrag({
    overlayRef,
    minimizedPanesRef,
    setRailState
  });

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
        aria-label={side === "left" ? t("ccs.mini.leftRailAria") : t("ccs.mini.rightRailAria")}
        className={`pointer-events-none absolute bottom-2.5 flex flex-col ${
          side === "left" ? "left-2.5" : "right-2.5"
        } ${isMultiPane ? "top-[46px]" : "top-2.5"}`}
      >
        <MiniRailHeaderBar
          side={side}
          paneCount={panes.length}
          anyExpanded={anyExpanded}
          locale={locale}
          onToggleAll={() => toggleSidePanes(panes, anyExpanded)}
          onCloseAll={() => closeSidePanes(panes)}
        />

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
                  <MiniPaneCardHeader
                    miniPaneId={miniPaneId}
                    side={side}
                    isCollapsed={isCollapsed}
                    locale={locale}
                    hasDiffChanges={hasDiffChanges}
                    addedCount={addedCount}
                    removedCount={removedCount}
                    previewRunning={previewRunning}
                    branchName={branchName}
                    peekingFilePath={peekingFilePath}
                    onStartDrag={(clientX, clientY) =>
                      startPendingDrag(
                        miniPaneId,
                        side,
                        panes.indexOf(miniPaneId),
                        clientX,
                        clientY
                      )
                    }
                    shouldSuppressClick={() => suppressHeaderClickRef.current}
                    onToggleCollapse={toggleSingle}
                    onMoveSide={() => movePaneSide(miniPaneId, nextSide)}
                    onRestore={() => restoreMinimizedPane(miniPaneId)}
                    onClose={() => closePane(miniPaneId)}
                  />

                  {!isCollapsed && (
                    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]/55">
                      {miniPaneId === "terminal" && (
                        <PaneErrorBoundary paneId="mini-terminal" isZh={locale === "zh"} compact>
                          <Suspense fallback={null}>
                            <TerminalPane compact onRestore={() => restoreMinimizedPane("terminal")} />
                          </Suspense>
                        </PaneErrorBoundary>
                      )}
                      {miniPaneId === "preview" && (
                        <PaneErrorBoundary paneId="mini-preview" isZh={locale === "zh"} compact>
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
                          locale={locale}
                          expandedPath={expandedDiffPath}
                          onToggleExpandPath={(p) =>
                            setExpandedDiffPath((prev) => (prev === p ? null : p))
                          }
                          onRestore={() => restoreMinimizedPane("diff")}
                        />
                      )}
                      {miniPaneId === "inspector" && (
                        <ContextMiniContent
                          locale={locale}
                          onRestore={() => restoreMinimizedPane("inspector")}
                        />
                      )}
                      {miniPaneId === "sidechat" && (
                        <SideChatMiniContent
                          onRestore={() => restoreMinimizedPane("sidechat")}
                        />
                      )}
                      {miniPaneId === "files" && (
                        <FilesMiniContent
                          peekingPath={peekingFilePath}
                          onChangePeekingPath={setPeekingFilePath}
                          onRestore={() => restoreMinimizedPane("files")}
                        />
                      )}
                      {miniPaneId === "swarm" && (
                        <SwarmMiniContent
                          locale={locale}
                          onRestore={() => restoreMinimizedPane("swarm")}
                        />
                      )}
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
      className={`pointer-events-none absolute inset-0 overflow-hidden ${miniDrag?.active ? "z-40" : "z-20"}`}
    >
      {renderRail("left", leftPanes, leftCollapseMap)}
      {renderRail("right", rightPanes, rightCollapseMap)}

      {miniDrag?.active && (
        <MiniPaneDragOverlay
          miniDrag={miniDrag}
          dropZoneWidth={dropZoneWidth}
          isMultiPane={isMultiPane}
          locale={locale}
        />
      )}
    </div>
  );
};
