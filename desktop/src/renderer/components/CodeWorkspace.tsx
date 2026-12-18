import { resizeHandle } from "../lib/resize-handle";
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeftRight,
  Columns2,
  GripVertical,
  LayoutGrid,
  Maximize2,
  Minimize2,
  PictureInPicture2,
  RotateCcw,
  ShieldAlert,
  StickyNote,
  X
} from "lucide-react";
import type { DesktopSessionInfo, SessionMetaOverride, WorkspacePaneId } from "@shared/protocol";
import { resolveSessionDisplayTitle } from "@shared/session-naming";
import {
  computeDropTarget,
  getZoneLabel,
  type PaneDragState,
  type ResizeDragState
} from "../lib/pane-drop-target";
import {
  MIN_AUX_PANE_HEIGHT,
  MIN_AUX_PANE_WIDTH,
  clampRatio,
  clampSplitRatioForSize,
  computeSplitAriaBounds,
  extractSessionPaneId,
  getPaneDockSide,
  isSessionPaneId,
  makeSessionPaneId,
  minAxisPxForSubtree,
  resolveAdaptiveWorkspaceView,
  type DockSide,
  type SplitLayoutNode
} from "../lib/split-layout";
import { useFocusTrap } from "../lib/useFocusTrap";
import { isAskUserApprovalItem } from "../lib/approval-display";
import { createTranslator, useT } from "../lib/i18n";
import { resolveSessionActiveSwarm } from "../lib/swarm-sessions";
import { useDesktopStore, type SecondaryPaneId } from "../store/useDesktopStore";
import { ChatThreadPane } from "./ChatThreadPane";
import { summarizeTrackedDiff } from "./changes/ChangesDiffHelpers";
import { PaneHeaderSlotContext } from "./workspace/PaneHeaderSlotContext";
import { PaneErrorBoundary } from "./ui/PaneErrorBoundary";
import {
  NerdChatStreamIcon,
  NerdCodeWorkspaceIcon,
  NerdGitDiffIcon,
  NerdInspectorLayersIcon,
  NerdPreviewGlobeIcon,
  NerdTerminalIcon
} from "./NerdIcons";
import { PixelBeeAvatar } from "./swarm/PixelBeeAvatar";
import { WorkspaceRightMenu } from "./workspace/WorkspaceRightMenu";

// 重型工作区子面板按需懒加载，避免在仅开启对话主面板时提前加载终端、预览与编辑器依赖
const AppPreviewPane = React.lazy(() =>
  import("./AppPreviewPane").then((m) => ({ default: m.AppPreviewPane }))
);
const ChangesPane = React.lazy(() =>
  import("./ChangesPane").then((m) => ({ default: m.ChangesPane }))
);
const ContextInspectorPane = React.lazy(() =>
  import("./ContextInspectorPane").then((m) => ({ default: m.ContextInspectorPane }))
);
const FilesEditorPane = React.lazy(() =>
  import("./FilesEditorPane").then((m) => ({ default: m.FilesEditorPane }))
);
const MiniPaneRail = React.lazy(() =>
  import("./MiniPaneRail").then((m) => ({ default: m.MiniPaneRail }))
);
const SideChatPane = React.lazy(() =>
  import("./SideChatPane").then((m) => ({ default: m.SideChatPane }))
);
const SwarmOverviewPane = React.lazy(() =>
  import("./SwarmOverviewPane").then((m) => ({ default: m.SwarmOverviewPane }))
);
const TerminalPane = React.lazy(() =>
  import("./TerminalPane").then((m) => ({ default: m.TerminalPane }))
);

const DockPositionIcon: React.FC<{ side: DockSide }> = ({ side }) => {
  const fillProps =
    side === "left"
      ? { x: 3.5, y: 3.5, width: 6.5, height: 8 }
      : side === "right"
        ? { x: 10, y: 3.5, width: 6.5, height: 8 }
        : side === "top"
          ? { x: 3.5, y: 3.5, width: 13, height: 4 }
          : { x: 3.5, y: 7.5, width: 13, height: 4 };

  return (
    <svg width="20" height="15" viewBox="0 0 20 15" fill="none" aria-hidden="true">
      <rect
        x="1.5"
        y="1.5"
        width="17"
        height="12"
        rx="2.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <rect {...fillProps} rx="1" fill="currentColor" />
    </svg>
  );
};

function getPaneMeta(
  pane: WorkspacePaneId,
  locale: "zh" | "en",
  sessions: readonly DesktopSessionInfo[] = [],
  sessionMeta: Record<string, SessionMetaOverride> = {},
  activeSessionId: string | null = null
): { title: string; icon: React.ReactNode } {
  const t = createTranslator(locale);
  const tileSessionId = extractSessionPaneId(pane);
  if (tileSessionId) {
    const s = sessions.find((item) => item.id === tileSessionId);
    const title = s ? resolveSessionDisplayTitle(s, sessionMeta[s.id]?.customName) : tileSessionId.slice(0, 8);
    return {
      title,
      icon: <NerdChatStreamIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
    };
  }
  switch (pane) {
    case "diff":
      return {
        title: t("vm.pane.diff"),
        icon: <NerdGitDiffIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "files":
      return {
        title: t("vm.pane.files"),
        icon: <NerdCodeWorkspaceIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "terminal":
      return {
        title: t("vm.pane.terminal"),
        icon: <NerdTerminalIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "preview":
      return {
        title: t("vm.pane.preview"),
        icon: <NerdPreviewGlobeIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "sidechat":
      return {
        title: t("vm.pane.sidechat"),
        icon: <StickyNote className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "inspector":
      return {
        title: t("vm.pane.inspector"),
        icon: <NerdInspectorLayersIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "swarm":
      return {
        title: t("vm.pane.swarm"),
        icon: <PixelBeeAvatar name="coordinator" size={14} />
      };
    case "chat":
    default: {
      const activeSession = activeSessionId ? sessions.find((s) => s.id === activeSessionId) : undefined;
      return {
        title: activeSession
          ? resolveSessionDisplayTitle(activeSession, sessionMeta[activeSession.id]?.customName)
          : t("vm.pane.chat"),
        icon: <NerdChatStreamIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    }
  }
}

export const CodeWorkspace: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const gitStatus = useDesktopStore((s) => s.gitStatus);
  const gitDiff = useDesktopStore((s) => s.gitDiff);
  const sessions = useDesktopStore((s) => s.sessions);
  const sessionMeta = useDesktopStore((s) => s.sessionMeta);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const splitSessionId = useDesktopStore((s) => s.splitSessionId);
  const previewState = useDesktopStore((s) => s.previewState);
  const openPanes = useDesktopStore((s) => s.openPanes);
  const minimizedPanes = useDesktopStore((s) => s.minimizedPanes);
  const paneLayout = useDesktopStore((s) => s.paneLayout);
  const maximizedPane = useDesktopStore((s) => s.maximizedPane);
  const splitCompareRatio = useDesktopStore((s) => s.splitCompareRatio);
  const splitCompareSide = useDesktopStore((s) => s.splitCompareSide);
  const approvals = useDesktopStore((s) => s.approvals);
  const swarmsById = useDesktopStore((s) => s.swarmsById);
  const activeSwarmId = useDesktopStore((s) => s.activeSwarmId);

  const togglePane = useDesktopStore((s) => s.togglePane);
  const openPane = useDesktopStore((s) => s.openPane);
  const closePane = useDesktopStore((s) => s.closePane);
  const minimizePane = useDesktopStore((s) => s.minimizePane);
  const movePane = useDesktopStore((s) => s.movePane);
  const setSplitRatio = useDesktopStore((s) => s.setSplitRatio);
  const commitPaneLayout = useDesktopStore((s) => s.commitPaneLayout);
  const togglePaneSplitDirection = useDesktopStore((s) => s.togglePaneSplitDirection);
  const resetPaneLayout = useDesktopStore((s) => s.resetPaneLayout);
  const setSplitCompareRatio = useDesktopStore((s) => s.setSplitCompareRatio);
  const setMaximizedPane = useDesktopStore((s) => s.setMaximizedPane);
  const setSplitSessionId = useDesktopStore((s) => s.setSplitSessionId);

  const containerRef = useRef<HTMLDivElement>(null);
  const dockTriggerRef = useRef<HTMLButtonElement | null>(null);
  const dockPopoverRef = useRef<HTMLDivElement>(null);
  const paneElementRefs = useRef<Map<WorkspacePaneId, HTMLElement>>(new Map());

  const [dockMenuPane, setDockMenuPane] = useState<WorkspacePaneId | null>(null);
  const [dockDialogPos, setDockDialogPos] = useState<{ top: number; left: number } | null>(null);
  const [paneHeaderSlots, setPaneHeaderSlots] = useState<
    Partial<Record<WorkspacePaneId, HTMLDivElement | null>>
  >({});
  const paneHeaderSlotRefs = useRef<Partial<Record<WorkspacePaneId, HTMLDivElement | null>>>({});
  const paneHeaderSlotCallbacksRef = useRef<
    Map<WorkspacePaneId, (el: HTMLDivElement | null) => void>
  >(new Map());
  const registerPaneHeaderSlot = useCallback((paneId: WorkspacePaneId) => {
    let cb = paneHeaderSlotCallbacksRef.current.get(paneId);
    if (!cb) {
      cb = (el: HTMLDivElement | null) => {
        if (paneHeaderSlotRefs.current[paneId] === el) return;
        paneHeaderSlotRefs.current[paneId] = el;
        setPaneHeaderSlots((prev) => (prev[paneId] === el ? prev : { ...prev, [paneId]: el }));
      };
      paneHeaderSlotCallbacksRef.current.set(paneId, cb);
    }
    return cb;
  }, []);
  const [resizeDrag, setResizeDrag] = useState<ResizeDragState | null>(null);
  const [paneDrag, setPaneDrag] = useState<PaneDragState | null>(null);
  const [workspaceSize, setWorkspaceSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0
  });
  const [activeStackedPane, setActiveStackedPane] = useState<WorkspacePaneId | null>(null);
  const prevOpenPanesRef = useRef<readonly WorkspacePaneId[]>(openPanes);
  const [miniSideHint, setMiniSideHint] = useState<{
    pane: SecondaryPaneId;
    side: "left" | "right";
    seq: number;
  } | null>(null);

  const handleMinimizePane = useCallback(
    (pane: SecondaryPaneId) => {
      if (getPaneDockSide(paneLayout, pane) === "left") {
        setMiniSideHint((prev) => ({ pane, side: "left", seq: (prev?.seq ?? 0) + 1 }));
      }
      minimizePane(pane);
    },
    [minimizePane, paneLayout]
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const syncSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setWorkspaceSize((prev) =>
          Math.abs(prev.width - rect.width) >= 2 || Math.abs(prev.height - rect.height) >= 2
            ? { width: rect.width, height: rect.height }
            : prev
        );
      }
    };
    syncSize();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const adaptiveView = useMemo(
    () =>
      resolveAdaptiveWorkspaceView(
        paneLayout,
        workspaceSize.width,
        workspaceSize.height,
        activeStackedPane
      ),
    [paneLayout, workspaceSize.width, workspaceSize.height, activeStackedPane]
  );

  // 新开辅助面板落入共享标签槽时，自动切换聚焦到新面板以便立即可见
  useEffect(() => {
    const prevSet = new Set(prevOpenPanesRef.current);
    const newlyAdded = openPanes.find((p) => !prevSet.has(p));
    prevOpenPanesRef.current = openPanes;
    if (newlyAdded && adaptiveView.stackedPanes.includes(newlyAdded)) {
      setActiveStackedPane(newlyAdded);
    }
  }, [openPanes, adaptiveView.stackedPanes]);

  const resizeDragRef = useRef<ResizeDragState | null>(null);
  resizeDragRef.current = resizeDrag;
  const hasResizeSession = resizeDrag !== null;

  const t = useT(locale);

  const registerPaneElement = useCallback(
    (paneId: WorkspacePaneId) => (el: HTMLElement | null) => {
      if (el) {
        paneElementRefs.current.set(paneId, el);
      } else {
        paneElementRefs.current.delete(paneId);
      }
    },
    []
  );

  const calcDockDialogPos = useCallback((rect: DOMRect): { top: number; left: number } => {
    const winW = typeof window !== "undefined" ? window.innerWidth : 1280;
    const winH = typeof window !== "undefined" ? window.innerHeight : 800;
    const dlgW = 216;
    const dlgH = 264;
    const left = Math.max(8, Math.min(rect.right - dlgW, winW - dlgW - 8));
    const preferBelow = rect.bottom + 6 + dlgH <= winH - 8;
    const top = preferBelow
      ? Math.max(8, rect.bottom + 6)
      : Math.max(8, Math.min(rect.top - dlgH - 6, winH - dlgH - 8));
    return { top, left };
  }, []);

  // 关闭单个窗格停靠位置菜单（指针点击外部），Tab/Esc 与焦点归还交由 useFocusTrap 处理
  useEffect(() => {
    if (!dockMenuPane) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        dockPopoverRef.current &&
        !dockPopoverRef.current.contains(target) &&
        !dockTriggerRef.current?.contains(target)
      ) {
        setDockMenuPane(null);
      }
    };
    const onResize = () => {
      if (dockTriggerRef.current) {
        setDockDialogPos(calcDockDialogPos(dockTriggerRef.current.getBoundingClientRect()));
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("resize", onResize);
    };
  }, [calcDockDialogPos, dockMenuPane]);

  useFocusTrap(dockPopoverRef, {
    active: dockMenuPane !== null,
    onEscape: () => setDockMenuPane(null)
  });

  // 横纵分屏条自由缩放（移动 >= 2px 再进入拖拽态，保证双击归中不被全屏遮罩拦截）
  useEffect(() => {
    if (!hasResizeSession) return;

    const onPointerMove = (e: PointerEvent) => {
      const current = resizeDragRef.current;
      if (!current) return;
      const axisDelta =
        current.direction === "horizontal"
          ? Math.abs(e.clientX - current.startClientX)
          : Math.abs(e.clientY - current.startClientY);
      const isNowActive = current.active || axisDelta >= 2;
      if (!isNowActive) return;

      const rect = current.containerEl.getBoundingClientRect();
      const containerAxisPx = current.direction === "horizontal" ? rect.width : rect.height;
      const rawRatio =
        current.direction === "horizontal"
          ? (e.clientX - rect.left) / Math.max(1, rect.width)
          : (e.clientY - rect.top) / Math.max(1, rect.height);
      const minAxisPx =
        current.direction === "horizontal" ? MIN_AUX_PANE_WIDTH : MIN_AUX_PANE_HEIGHT;
      const nextRatio =
        current.kind === "compare"
          ? clampRatio(rawRatio, 0.2, 0.8)
          : clampSplitRatioForSize(
              rawRatio,
              containerAxisPx,
              current.minFirstPx ?? minAxisPx,
              current.minSecondPx ?? minAxisPx
            );

      const updated: ResizeDragState = {
        ...current,
        active: true,
        currentRatio: nextRatio
      };
      resizeDragRef.current = updated;
      setResizeDrag(updated);

      if (current.kind === "compare") {
        setSplitCompareRatio(nextRatio);
      } else {
        setSplitRatio(current.splitId, nextRatio, false);
      }
    };

    const onPointerUp = () => {
      const current = resizeDragRef.current;
      if (current?.active && current.kind === "tree") {
        commitPaneLayout();
      }
      resizeDragRef.current = null;
      setResizeDrag(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onPointerUp();
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    window.addEventListener("blur", onPointerUp);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("blur", onPointerUp);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [commitPaneLayout, hasResizeSession, setSplitCompareRatio, setSplitRatio]);

  const paneDragRef = useRef(paneDrag);
  paneDragRef.current = paneDrag;
  const isPaneDragging = Boolean(paneDrag);

  // 窗格标题栏自由拖拽与停靠检测（依赖布尔标志，避免每像素移动重复重绑监听器）
  useEffect(() => {
    if (!isPaneDragging) return;
    const onPointerMove = (e: PointerEvent) => {
      setPaneDrag((prev) => {
        if (!prev) return null;
        const moved = Math.hypot(e.clientX - prev.startX, e.clientY - prev.startY);
        return { ...prev, currentX: e.clientX, currentY: e.clientY, active: prev.active || moved >= 6 };
      });
    };
    const onPointerUp = (e: PointerEvent) => {
      const drag = paneDragRef.current;
      if (drag?.active) {
        const preview = computeDropTarget(e.clientX, e.clientY, drag.sourcePane, containerRef.current, paneElementRefs.current);
        if (preview) movePane(drag.sourcePane, preview.targetPane, preview.zone);
      }
      setPaneDrag(null);
    };
    const onCancel = () => {
      setPaneDrag(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isPaneDragging, movePane]);

  const dropTarget = useMemo(() => {
    if (!paneDrag?.active) return null;
    return computeDropTarget(
      paneDrag.currentX,
      paneDrag.currentY,
      paneDrag.sourcePane,
      containerRef.current,
      paneElementRefs.current
    );
  }, [paneDrag]);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const splitSession = splitSessionId
    ? sessions.find((s) => s.id === splitSessionId) ?? null
    : null;

  const sessionTitle = activeSession
    ? resolveSessionDisplayTitle(activeSession, sessionMeta[activeSession.id]?.customName)
    : t("vm.workspace.newSession");

  const splitTitle = splitSession
    ? resolveSessionDisplayTitle(splitSession, sessionMeta[splitSession.id]?.customName)
    : splitSessionId?.slice(0, 8) ?? "";

  const projectName = cwd ? cwd.split(/[/\\]/).filter(Boolean).pop() ?? cwd : "Equaxis";
  const branchName = gitStatus?.isRepo
    ? gitStatus.branch || "HEAD"
    : activeSession?.branch ?? "";

  const trackedDiffSummary = useMemo(
    () => summarizeTrackedDiff(gitDiff, gitStatus),
    [gitDiff, gitStatus]
  );
  const addedCount = trackedDiffSummary.added;
  const removedCount = trackedDiffSummary.removed;
  const hasDiffChanges =
    addedCount > 0 || removedCount > 0 || trackedDiffSummary.trackedFilesCount > 0;

  const hasSecondaryOpen = openPanes.some((p) => p !== "chat") || minimizedPanes.length > 0;
  const isMultiPane = openPanes.length > 1;

  const renderPaneContent = (pane: WorkspacePaneId) => {
    const tileSessionId = extractSessionPaneId(pane);
    if (tileSessionId) {
      return (
        <ChatThreadPane
          sessionId={tileSessionId}
          isWorkspaceTile
          findScopeId={`code-tile:${pane}`}
          isPrimaryFindPane={false}
        />
      );
    }
    switch (pane) {
      case "chat":
        if (splitSessionId && !openPanes.includes(makeSessionPaneId(splitSessionId))) {
          const isVerticalSplit = splitCompareSide === "top" || splitCompareSide === "bottom";
          const compareFirst = splitCompareSide === "left" || splitCompareSide === "top";
          const activePaneNode = <ChatThreadPane findScopeId="code-primary" isPrimaryFindPane />;
          const comparePaneNode = (
            <ChatThreadPane
              sessionId={splitSessionId}
              isSplitCompare
              findScopeId={`code-split:${splitSessionId}`}
              isPrimaryFindPane={false}
              onCloseSplit={() => setSplitSessionId(null)}
            />
          );
          const firstPaneNode = compareFirst ? comparePaneNode : activePaneNode;
          const secondPaneNode = compareFirst ? activePaneNode : comparePaneNode;
          return (
            <div
              className={`relative flex h-full min-h-0 min-w-0 flex-1 overflow-hidden ${
                isVerticalSplit ? "flex-col" : "flex-row"
              }`}
            >
              <div
                id="workspace-compare-primary"
                style={{
                  flex: `${splitCompareRatio} 1 0%`,
                  minWidth: 0,
                  minHeight: 0
                }}
                className="flex min-h-0 min-w-0 overflow-hidden"
              >
                {firstPaneNode}
              </div>

              {/* 可自由拖拽调节对比分屏尺寸的分隔条 */}
              <div
                {...resizeHandle(isVerticalSplit ? "horizontal" : "vertical",
                  t("vm.workspace.resizePanels"), splitCompareRatio * 100,
                  n => setSplitCompareRatio(n / 100), {
                    min: 20, max: 80,
                    onDragStart: (e, parentEl) => {
                      setResizeDrag({
                        kind: "compare",
                        splitId: "split-compare",
                        direction: isVerticalSplit ? "vertical" : "horizontal",
                        containerEl: parentEl,
                        currentRatio: splitCompareRatio,
                        startClientX: e.clientX,
                        startClientY: e.clientY,
                        active: false
                      });
                    }
                  })}
                aria-controls="workspace-compare-primary"
                title={t("vm.workspace.splitCompareResizeTitle")}
                className={`group relative z-10 shrink-0 touch-none bg-[var(--border-subtle)] select-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                  isVerticalSplit ? "h-[1px] cursor-row-resize" : "w-[1px] cursor-col-resize"
                }`}
              >
                <div
                  className={`absolute flex items-center justify-center ${
                    isVerticalSplit
                      ? "inset-x-0 -top-[5px] -bottom-[5px]"
                      : "inset-y-0 -left-[5px] -right-[5px]"
                  }`}
                >
                  <div
                    className={`transition-colors ${
                      isVerticalSplit
                        ? resizeDrag?.active && resizeDrag.splitId === "split-compare"
                          ? "h-[2px] w-full bg-[var(--accent-primary)]"
                          : "h-0 w-full bg-[var(--accent-primary)]/75 group-hover:h-[2px]"
                        : resizeDrag?.active && resizeDrag.splitId === "split-compare"
                          ? "h-full w-[2px] bg-[var(--accent-primary)]"
                          : "h-full w-0 bg-[var(--accent-primary)]/75 group-hover:w-[2px]"
                    }`}
                  />
                </div>
                {resizeDrag?.active && resizeDrag.splitId === "split-compare" && (
                  <div
                    style={{ boxShadow: "var(--shadow-popover)" }}
                    className="pointer-events-none absolute top-1/2 left-1/2 z-50 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--accent-primary)]"
                  >
                    {Math.round(resizeDrag.currentRatio * 100)}% / {100 - Math.round(resizeDrag.currentRatio * 100)}%
                  </div>
                )}
              </div>

              <div
                style={{
                  flex: `${1 - splitCompareRatio} 1 0%`,
                  minWidth: 0,
                  minHeight: 0
                }}
                className="flex min-h-0 min-w-0 overflow-hidden"
              >
                {secondPaneNode}
              </div>
            </div>
          );
        }
        return <ChatThreadPane isWorkspaceTile={isMultiPane} findScopeId="code-primary" isPrimaryFindPane />;
      case "diff":
        return <ChangesPane />;
      case "files":
        return <FilesEditorPane />;
      case "terminal":
        return <TerminalPane />;
      case "preview":
        return <AppPreviewPane />;
      case "sidechat":
        return <SideChatPane />;
      case "inspector":
        return <ContextInspectorPane />;
      case "swarm":
        return <SwarmOverviewPane />;
    }
  };

  const renderLeafPane = (rawPaneId: WorkspacePaneId) => {
    const isStackedHost = Boolean(
      !validMaximizedPane &&
        adaptiveView.hostPane === rawPaneId &&
        adaptiveView.stackedPanes.length > 1
    );
    const paneId =
      isStackedHost && adaptiveView.activeStackedPane ? adaptiveView.activeStackedPane : rawPaneId;
    const meta = getPaneMeta(paneId, locale, sessions, sessionMeta, activeSessionId);
    const isMax = maximizedPane === paneId;
    const isCardShell = isMultiPane || isMax;
    const showHeader = paneId !== "chat" || isCardShell;
    const isSourceDragging = paneDrag?.active && paneDrag.sourcePane === paneId;
    const isDockMenuOpen = dockMenuPane === paneId;
    const activeDockSide = isDockMenuOpen ? getPaneDockSide(paneLayout, paneId) : null;

    return (
      <div
        key={isStackedHost ? `stacked-host:${rawPaneId}` : paneId}
        ref={registerPaneElement(paneId)}
        data-pane-id={paneId}
        data-testid={`pane-wrapper-${paneId}`}
        className={`relative flex h-full w-full min-h-0 min-w-0 flex-col transition-opacity ${
          paneId !== "chat" ? "eq-pane-enter" : ""
        } ${
          isDockMenuOpen ? "z-30 overflow-visible" : "overflow-hidden"
        } ${
          isCardShell
            ? paneId === "chat"
              ? "rounded-xl border border-[var(--accent-primary)]/45 bg-[var(--bg-surface)]/85"
              : "rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/85"
            : ""
        } ${isSourceDragging ? "opacity-55" : ""}`}
      >
        {showHeader && (
          <div
            data-testid={`pane-header-${paneId}`}
            onPointerDown={(e) => {
              if (e.button !== 0 || isMax) return;
              const target = e.target as HTMLElement | null;
              if (target?.closest("button, a, input, select, [role='menuitem']")) {
                return;
              }
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                // catch-ok: 忽略不支持 pointer capture 的环境，不影响面板标题栏拖拽交互
              }
              setDockMenuPane(null);
              setPaneDrag({
                sourcePane: paneId,
                startX: e.clientX,
                startY: e.clientY,
                currentX: e.clientX,
                currentY: e.clientY,
                active: false
              });
            }}
            className={`relative flex h-[34px] shrink-0 items-center justify-between gap-2 px-2.5 select-none ${
              isCardShell
                ? "bg-transparent"
                : "border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]"
            } ${isMax ? "" : "cursor-grab active:cursor-grabbing"}`}
          >
            <div className="flex shrink-0 items-center gap-1.5">
              {!isMax && <GripVertical className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />}
              {meta.icon}
              <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">
                {meta.title}
              </span>
            </div>

            <div
              ref={registerPaneHeaderSlot(paneId)}
              className="flex min-w-0 flex-1 items-center justify-between gap-1.5 pl-1"
            />

            <div className="relative flex shrink-0 items-center gap-0.5 border-l border-[var(--border-subtle)]/70 pl-1">
              {(isMultiPane || isMax) && (
                <div className="relative">
                  <button
                    type="button"
                    data-testid={`pane-dock-btn-${paneId}`}
                    onClick={(e) => {
                      if (isDockMenuOpen) {
                        setDockMenuPane(null);
                        setDockDialogPos(null);
                      } else {
                        dockTriggerRef.current = e.currentTarget;
                        setDockDialogPos(calcDockDialogPos(e.currentTarget.getBoundingClientRect()));
                        setDockMenuPane(paneId);
                      }
                    }}
                    aria-haspopup="menu"
                    aria-expanded={isDockMenuOpen}
                    aria-label={t("a11y.paneLayoutActions")}
                    title={t("a11y.paneLayoutActions")}
                    className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
                      isDockMenuOpen
                        ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                        : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <LayoutGrid className="h-3.5 w-3.5" />
                  </button>

                  {isDockMenuOpen && (() => {
                    const dialogNode = (
                      <div
                        ref={dockPopoverRef}
                        role="dialog"
                        aria-modal="true"
                        aria-label={t("a11y.paneActions")}
                        data-testid={`pane-dock-dialog-${paneId}`}
                        className={
                          dockDialogPos && typeof document !== "undefined"
                            ? "fixed z-[60] w-[216px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2"
                            : "absolute right-0 top-full z-[60] mt-1.5 w-[216px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2"
                        }
                        style={
                          dockDialogPos && typeof document !== "undefined"
                            ? { top: dockDialogPos.top, left: dockDialogPos.left, boxShadow: "var(--shadow-popover)" }
                            : { boxShadow: "var(--shadow-popover)" }
                        }
                      >
                        <div role="menu" aria-label={t("a11y.paneActions")}>
                        {isMultiPane && !isMax && (
                          <>
                            <div className="px-1 pb-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
                              {t("vm.workspace.moveTo")}
                            </div>
                            <div className="grid grid-cols-4 gap-1 pb-1">
                              {(
                                [
                                  { side: "left" as const, zone: "root-left" as const, tip: t("vm.workspace.moveToLeft") },
                                  { side: "right" as const, zone: "root-right" as const, tip: t("vm.workspace.moveToRight") },
                                  { side: "top" as const, zone: "root-top" as const, tip: t("vm.workspace.moveToTop") },
                                  { side: "bottom" as const, zone: "root-bottom" as const, tip: t("vm.workspace.moveToBottom") }
                                ] as const
                              ).map((opt) => {
                                const isActiveSide = activeDockSide === opt.side;
                                return (
                                  <button
                                    key={opt.side}
                                    type="button"
                                    role="menuitem"
                                    data-testid={`pane-dock-side-${opt.side}`}
                                    aria-label={opt.tip}
                                    aria-current={isActiveSide ? "true" : undefined}
                                    onClick={() => {
                                      movePane(paneId, null, opt.zone);
                                      setDockMenuPane(null);
                                    }}
                                    className={`group relative flex h-8 items-center justify-center rounded-lg transition-colors ${
                                      isActiveSide
                                        ? "bg-[var(--accent-soft)] text-[var(--accent-primary)] ring-1 ring-[var(--accent-primary)]/40"
                                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                    }`}
                                  >
                                    <DockPositionIcon side={opt.side} />
                                  </button>
                                );
                              })}
                            </div>
                            <div className="my-1.5 border-t border-[var(--border-subtle)]" />
                          </>
                        )}

                        <div className="space-y-0.5">
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setMaximizedPane(isMax ? null : paneId);
                              setDockMenuPane(null);
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            {isMax ? <Minimize2 className="h-3.5 w-3.5 text-[var(--text-muted)]" /> : <Maximize2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />}
                            <span>{isMax ? t("vm.workspace.restore") : t("vm.workspace.maximize")}</span>
                          </button>

                          {paneId !== "chat" && !isSessionPaneId(paneId) && !isMax && (
                            <button
                              type="button"
                              role="menuitem"
                              data-testid={`pane-minimize-btn-${paneId}`}
                              onClick={() => {
                                handleMinimizePane(paneId as SecondaryPaneId);
                                setDockMenuPane(null);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            >
                              <PictureInPicture2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                              <span>{t("vm.workspace.minimizePreview")}</span>
                            </button>
                          )}

                          {isMultiPane && !isMax && (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                togglePaneSplitDirection(paneId);
                                setDockMenuPane(null);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            >
                              <ArrowLeftRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                              <span>{t("vm.workspace.toggleSplitAxis")}</span>
                            </button>
                          )}

                          {isMultiPane && (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                resetPaneLayout();
                                setDockMenuPane(null);
                              }}
                              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            >
                              <RotateCcw className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                              <span>{t("vm.workspace.resetLayout")}</span>
                            </button>
                          )}
                        </div>
                        </div>
                      </div>
                    );
                    return typeof document !== "undefined" ? createPortal(dialogNode, document.body) : dialogNode;
                  })()}
                </div>
              )}

              {isMax && (
                <button
                  type="button"
                  onClick={() => setMaximizedPane(null)}
                  aria-label={t("a11y.restorePane")}
                  title={t("a11y.restorePane")}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Minimize2 className="h-3.5 w-3.5" />
                </button>
              )}

              {isMultiPane && (
                <button
                  type="button"
                  onClick={() => closePane(paneId)}
                  aria-label={t("a11y.closePane")}
                  title={t("a11y.closePane")}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        )}

        {isStackedHost && (
          <div
            role="tablist"
            aria-label={t("vm.workspace.resizePanels")}
            data-testid="workspace-stacked-tabs"
            className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-2 py-1"
          >
            {adaptiveView.stackedPanes.map((sp) => {
              const spMeta = getPaneMeta(sp, locale, sessions, sessionMeta, activeSessionId);
              const isSelected = sp === paneId;
              return (
                <div
                  key={sp}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                    isSelected
                      ? "border-[var(--accent-primary)]/45 bg-[var(--bg-surface)] font-medium text-[var(--accent-primary)]"
                      : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    data-testid={`stacked-pane-tab-${sp}`}
                    onClick={() => setActiveStackedPane(sp)}
                    className="inline-flex items-center gap-1 whitespace-nowrap"
                  >
                    {spMeta.icon}
                    <span>{spMeta.title}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t("a11y.closePane")}
                    title={t("a11y.closePane")}
                    onClick={() => closePane(sp)}
                    className="ml-0.5 rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        <div
          className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${
            isCardShell
              ? "mx-1.5 mb-1.5 rounded-[10px] border border-[var(--border-subtle)]/70 bg-[var(--bg-canvas)]"
              : ""
          }`}
        >
          {(() => {
            const keepTerminalAlive =
              isStackedHost && adaptiveView.stackedPanes.includes("terminal");
            if (keepTerminalAlive) {
              const terminalMeta =
                paneId === "terminal"
                  ? meta
                  : getPaneMeta("terminal", locale, sessions, sessionMeta, activeSessionId);
              const isTerminalActive = paneId === "terminal";
              return (
                <>
                  <div
                    key="stacked-terminal-slot"
                    data-testid={isTerminalActive ? undefined : "stacked-pane-keepalive-terminal"}
                    aria-hidden={isTerminalActive ? undefined : true}
                    className={
                      isTerminalActive
                        ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                        : "hidden"
                    }
                  >
                    <PaneErrorBoundary
                      paneId="terminal"
                      paneTitle={terminalMeta.title}
                      locale={locale}
                      resetKey={`terminal:${activeSessionId ?? ""}`}
                    >
                      <Suspense fallback={null}>
                        <TerminalPane />
                      </Suspense>
                    </PaneErrorBoundary>
                  </div>
                  {!isTerminalActive && (
                    <PaneHeaderSlotContext.Provider value={paneHeaderSlots[paneId] ?? null}>
                      <PaneErrorBoundary
                        paneId={paneId}
                        paneTitle={meta.title}
                        locale={locale}
                        resetKey={`${paneId}:${activeSessionId ?? ""}`}
                      >
                        <Suspense fallback={null}>{renderPaneContent(paneId)}</Suspense>
                      </PaneErrorBoundary>
                    </PaneHeaderSlotContext.Provider>
                  )}
                </>
              );
            }
            return (
              <PaneHeaderSlotContext.Provider value={paneHeaderSlots[paneId] ?? null}>
                <PaneErrorBoundary
                  paneId={paneId}
                  paneTitle={meta.title}
                  locale={locale}
                  resetKey={`${paneId}:${activeSessionId ?? ""}`}
                >
                  <Suspense fallback={null}>{renderPaneContent(paneId)}</Suspense>
                </PaneErrorBoundary>
              </PaneHeaderSlotContext.Provider>
            );
          })()}
        </div>
      </div>
    );
  };

  const renderSplitNode = (
    node: SplitLayoutNode,
    availW = workspaceSize.width,
    availH = workspaceSize.height
  ): React.ReactNode => {
    if (node.type === "leaf") {
      return renderLeafPane(node.pane);
    }

    const isHorizontal = node.direction === "horizontal";
    const isActivelyResizing = Boolean(
      resizeDrag?.active && resizeDrag.kind === "tree" && resizeDrag.splitId === node.id
    );
    const leftPct = Math.round((isActivelyResizing && resizeDrag ? resizeDrag.currentRatio : node.ratio) * 100);
    const minFirstPx = minAxisPxForSubtree(node.first, node.direction);
    const minSecondPx = minAxisPxForSubtree(node.second, node.direction);
    const axisPx = isHorizontal ? availW : availH;
    const availAfterGap = Math.max(0, axisPx - 6);
    const firstChildAxis = availAfterGap * node.ratio;
    const secondChildAxis = availAfterGap - firstChildAxis;
    const minRatio = availAfterGap > 0 ? clampSplitRatioForSize(0.01, axisPx, minFirstPx, minSecondPx) : 0.12;
    const maxRatio = availAfterGap > 0 ? clampSplitRatioForSize(0.99, axisPx, minFirstPx, minSecondPx) : 0.88;
    const ariaBounds = computeSplitAriaBounds(minRatio, maxRatio);

    return (
      <div
        key={node.id}
        data-split-id={node.id}
        data-split-direction={node.direction}
        className={`relative flex h-full w-full min-h-0 min-w-0 overflow-hidden ${
          isHorizontal ? "flex-row" : "flex-col"
        }`}
      >
        <div
          id={`workspace-primary-${node.id}`}
          style={{
            flex: `${node.ratio} 1 0%`,
            minWidth: 0,
            minHeight: 0
          }}
          className={`flex min-h-0 min-w-0 overflow-hidden ${
            isActivelyResizing ? "" : "transition-[flex-grow] duration-[240ms] ease-[var(--ease-out-quint)]"
          }`}
        >
          {renderSplitNode(
            node.first,
            isHorizontal ? firstChildAxis : availW,
            isHorizontal ? availH : firstChildAxis
          )}
        </div>

        {/* 卡片间隐形 11px 拖拽热区与柔和 6px 间距，悬停/拖拽高亮强调线，双击归中 50/50 */}
        <div
          {...resizeHandle(isHorizontal ? "vertical" : "horizontal",
            t("vm.workspace.resizePanels"), leftPct,
            (n) =>
              setSplitRatio(
                node.id,
                clampSplitRatioForSize(n / 100, axisPx, minFirstPx, minSecondPx),
                true
              ),
            {
              min: ariaBounds.min,
              max: ariaBounds.max,
              onDragStart: (e, parentEl) => {
                setDockMenuPane(null);
                setResizeDrag({
                  kind: "tree",
                  splitId: node.id,
                  direction: node.direction,
                  containerEl: parentEl,
                  currentRatio: node.ratio,
                  startClientX: e.clientX,
                  startClientY: e.clientY,
                  active: false,
                  minFirstPx,
                  minSecondPx
                });
              }
            })}
          aria-controls={`workspace-primary-${node.id}`}
          data-testid={`pane-splitter-${node.id}`}
          title={t("vm.workspace.splitterResizeTitle")}
          className={`group relative z-10 shrink-0 touch-none select-none bg-transparent focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
            isHorizontal ? "w-1.5 cursor-col-resize" : "h-1.5 cursor-row-resize"
          }`}
        >
          <div
            className={`absolute flex items-center justify-center ${
              isHorizontal
                ? "inset-y-0 -left-[3px] -right-[3px]"
                : "inset-x-0 -top-[3px] -bottom-[3px]"
            }`}
          >
            <div
              className={`rounded-full transition-colors ${
                isHorizontal
                  ? `h-full ${
                      isActivelyResizing
                        ? "w-[2px] bg-[var(--accent-primary)]"
                        : "w-0 bg-[var(--accent-primary)]/75 group-hover:w-[2px]"
                    }`
                  : `w-full ${
                      isActivelyResizing
                        ? "h-[2px] bg-[var(--accent-primary)]"
                        : "h-0 bg-[var(--accent-primary)]/75 group-hover:h-[2px]"
                    }`
              }`}
            />
          </div>

          {isActivelyResizing && (
            <div
              style={{ boxShadow: "var(--shadow-popover)" }}
              className="pointer-events-none absolute top-1/2 left-1/2 z-50 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--accent-primary)]"
            >
              {leftPct}% / {100 - leftPct}%
            </div>
          )}
        </div>

        <div
          style={{
            flex: `${1 - node.ratio} 1 0%`,
            minWidth: 0,
            minHeight: 0
          }}
          className={`flex min-h-0 min-w-0 overflow-hidden ${
            isActivelyResizing ? "" : "transition-[flex-grow] duration-[240ms] ease-[var(--ease-out-quint)]"
          }`}
        >
          {renderSplitNode(
            node.second,
            isHorizontal ? secondChildAxis : availW,
            isHorizontal ? availH : secondChildAxis
          )}
        </div>
      </div>
    );
  };

  const draggingMeta = paneDrag?.active
    ? getPaneMeta(paneDrag.sourcePane, locale, sessions, sessionMeta, activeSessionId)
    : null;
  const activeSwarmObj = resolveSessionActiveSwarm({
    swarmsById,
    activeSwarmId,
    activeSessionId,
    sessions
  });
  const visibleSwarmWorkers = activeSwarmObj
    ? activeSwarmObj.workers.filter((w) => w.state !== "killed")
    : [];
  const swarmTotalCount = visibleSwarmWorkers.length;
  const swarmWorkingCount = visibleSwarmWorkers.filter((w) => w.state === "working").length;
  const securityApprovals = approvals.filter((item) => !isAskUserApprovalItem(item));

  const validMaximizedPane = useMemo(() => {
    if (!maximizedPane || !openPanes.includes(maximizedPane)) return null;
    const sid = extractSessionPaneId(maximizedPane);
    if (
      sid &&
      sessions.length > 0 &&
      !sessions.some((s) => s.id === sid && !sessionMeta[s.id]?.archived)
    ) {
      return null;
    }
    return maximizedPane;
  }, [maximizedPane, openPanes, sessions, sessionMeta]);

  useEffect(() => {
    if (maximizedPane && !validMaximizedPane) {
      setMaximizedPane(null);
    }
  }, [maximizedPane, setMaximizedPane, validMaximizedPane]);

  const focusOrOpenChatPane = useCallback(() => {
    if (!openPanes.includes("chat")) {
      openPane("chat");
    }
    if (validMaximizedPane && validMaximizedPane !== "chat") {
      setMaximizedPane(null);
    }
    if (typeof window !== "undefined") {
      window.requestAnimationFrame(() => {
        const chatEl = paneElementRefs.current.get("chat");
        chatEl?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        const focusTarget = chatEl?.querySelector<HTMLElement>(
          '[data-testid="chat-approvals-bar"] button, textarea, [data-testid="composer-input"]'
        );
        focusTarget?.focus?.();
      });
    }
  }, [openPane, openPanes, setMaximizedPane, validMaximizedPane]);

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* 40px Session Toolbar */}
      <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 select-none">
        {/* Left: Active Session Title + Project · Branch + Split Badge */}
        <div className="flex min-w-0 items-center gap-2 overflow-hidden">
          <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
            {sessionTitle}
          </span>
          <span className="hidden truncate font-mono text-[11px] text-[var(--text-muted)] xl:inline">
            {projectName}
            {branchName ? ` · ${branchName}` : ""}
          </span>

          {splitSessionId && (
            <div className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] text-[var(--text-primary)]">
              <Columns2 className="h-3 w-3 text-[var(--accent-primary)]" />
              <span className="max-w-[120px] truncate">{splitTitle}</span>
              <button
                type="button"
                onClick={() => setSplitSessionId(null)}
                aria-label={t("a11y.closeSplitComparison")}
                title={t("a11y.closeSplitComparison")}
                className="ml-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>

        {/* Right: 精简状态徽章（仅活跃时出现）+ 统一二级工作区菜单 */}
        <div className="relative flex shrink-0 items-center gap-1">
          {securityApprovals.length > 0 && (
            <button
              type="button"
              data-testid="workspace-pending-approvals-badge"
              onClick={focusOrOpenChatPane}
              title={t("vm.workspace.pendingApprovalsTitle", { count: securityApprovals.length })}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] px-2 text-[11px] font-medium text-[var(--status-warn)] hover:bg-[var(--status-warn)]/15"
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              <span className="tabular-nums">{t("vm.workspace.pendingApprovalsBadge", { count: securityApprovals.length })}</span>
            </button>
          )}

          {(swarmTotalCount > 0 || openPanes.includes("swarm")) && (
            <button
              type="button"
              data-testid="workspace-swarm-toggle-btn"
              onClick={() => togglePane("swarm")}
              title={t("vm.workspace.toggleSwarmTitle")}
              className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-all duration-150 active:scale-[0.95] ${
                openPanes.includes("swarm")
                  ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              <PixelBeeAvatar name="coordinator" state={swarmWorkingCount > 0 ? "active" : "waiting"} size={14} />
              <span className="hidden sm:inline">Swarm</span>
              {swarmTotalCount > 0 && (
                <span className="rounded-full bg-[var(--accent-soft)] px-1.5 py-0.2 font-mono text-[10px] tabular-nums text-[var(--accent-primary)]">
                  {swarmWorkingCount}/{swarmTotalCount}
                </span>
              )}
            </button>
          )}

          <WorkspaceRightMenu
            cwd={cwd}
            projectName={projectName}
            locale={locale}
            openPanes={openPanes}
            minimizedPanes={minimizedPanes}
            hasSecondaryOpen={hasSecondaryOpen}
            isMultiPane={isMultiPane}
            hasDiffChanges={hasDiffChanges}
            addedCount={addedCount}
            removedCount={removedCount}
            previewRunning={previewState?.status === "running"}
            swarmWorkingCount={swarmWorkingCount}
            swarmTotalCount={swarmTotalCount}
            togglePane={togglePane}
            resetPaneLayout={resetPaneLayout}
          />
        </div>
      </header>

      {/* Recursive Binary Split Workspace Container */}
      <div
        ref={containerRef}
        data-workspace-drop-root="true"
        className={`relative flex min-h-0 flex-1 overflow-hidden ${
          isMultiPane || maximizedPane ? "p-1.5" : ""
        } ${resizeDrag?.active || paneDrag?.active ? "select-none" : ""}`}
      >
        {validMaximizedPane
          ? renderLeafPane(validMaximizedPane)
          : renderSplitNode(adaptiveView.layout)}

        {/* 左右双侧自动整理悬浮预览轨 */}
        {!validMaximizedPane && minimizedPanes.length > 0 && (
          <Suspense fallback={null}>
            <MiniPaneRail latestSideHint={miniSideHint} />
          </Suspense>
        )}

        {/* Drag-to-Dock Zone Preview Overlay */}
        {dropTarget && (
          <div
            style={{
              left: dropTarget.rect.left + 4,
              top: dropTarget.rect.top + 4,
              width: Math.max(0, dropTarget.rect.width - 8),
              height: Math.max(0, dropTarget.rect.height - 8)
            }}
            className="pointer-events-none absolute z-30 flex items-center justify-center rounded-xl border-2 border-[var(--accent-primary)] bg-[var(--accent-primary)]/14 backdrop-blur-[1px] transition-all duration-75"
          >
            <span
              style={{ boxShadow: "var(--shadow-popover)" }}
              className="rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--bg-elevated)]/95 px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)]"
            >
              {getZoneLabel(dropTarget.zone, locale)}
            </span>
          </div>
        )}

        {/* Floating Drag Pill near Pointer */}
        {paneDrag?.active && draggingMeta && (
          <div
            style={{
              left: paneDrag.currentX + 14,
              top: paneDrag.currentY + 14,
              boxShadow: "var(--shadow-popover)"
            }}
            className="pointer-events-none fixed z-50 flex items-center gap-2 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
          >
            {draggingMeta.icon}
            <span className="font-medium">{draggingMeta.title}</span>
            {dropTarget && (
              <span className="text-[11px] text-[var(--accent-primary)]">
                · {getZoneLabel(dropTarget.zone, locale)}
              </span>
            )}
          </div>
        )}

        {/* Fullscreen Pointer Capture Overlay while resizing or dragging panes */}
        {resizeDrag?.active && (
          <div
            className={`fixed inset-0 z-40 ${
              resizeDrag.direction === "horizontal" ? "cursor-col-resize" : "cursor-row-resize"
            }`}
          />
        )}
        {paneDrag?.active && <div className="fixed inset-0 z-40 cursor-grabbing" />}
      </div>
    </div>
  );
};
