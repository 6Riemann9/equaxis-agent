import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeftRight,
  Bookmark,
  Check,
  Columns2,
  GripVertical,
  LayoutGrid,
  LayoutTemplate,
  Maximize2,
  Minimize2,
  Pencil,
  PictureInPicture2,
  Plus,
  RotateCcw,
  ShieldAlert,
  StickyNote,
  Trash2,
  X
} from "lucide-react";
import type { WorkspacePaneId } from "@shared/protocol";
import {
  BUILTIN_LAYOUT_PRESETS,
  getPresetPaneSummary,
  normalizeProjectPathKey
} from "../lib/layout-presets";
import {
  clampRatio,
  getPaneDockSide,
  type DockSide,
  type PaneDropZone,
  type SplitDirection,
  type SplitLayoutNode
} from "../lib/split-layout";
import { useDesktopStore, type SecondaryPaneId } from "../store/useDesktopStore";
import { ChatThreadPane } from "./ChatThreadPane";
import {
  NerdChatStreamIcon,
  NerdCodeWorkspaceIcon,
  NerdGitDiffIcon,
  NerdInspectorLayersIcon,
  NerdPreviewGlobeIcon,
  NerdTerminalIcon
} from "./NerdIcons";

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

interface ResizeDragState {
  kind: "tree" | "compare";
  splitId: string;
  direction: SplitDirection;
  containerEl: HTMLElement;
  currentRatio: number;
  startClientX: number;
  startClientY: number;
  active: boolean;
}

interface PaneDragState {
  sourcePane: WorkspacePaneId;
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  active: boolean;
}

interface DropTargetPreview {
  targetPane: WorkspacePaneId | null;
  zone: PaneDropZone;
  rect: { left: number; top: number; width: number; height: number };
}

const ROOT_EDGE_THRESHOLD_PX = 28;
const PANE_EDGE_RATIO = 0.28;

function getPaneMeta(
  pane: WorkspacePaneId,
  _locale: "zh" | "en"
): { title: string; icon: React.ReactNode } {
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
    case "chat":
      return {
        title: "Chat",
        icon: <NerdChatStreamIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
  }
}

function getZoneLabel(zone: PaneDropZone, locale: "zh" | "en"): string {
  const isZh = locale === "zh";
  switch (zone) {
    case "left":
      return isZh ? "停靠到该区域左侧" : "Split left";
    case "right":
      return isZh ? "停靠到该区域右侧" : "Split right";
    case "top":
      return isZh ? "停靠到该区域上方" : "Split top";
    case "bottom":
      return isZh ? "停靠到该区域下方" : "Split bottom";
    case "center":
      return isZh ? "交换两个面板位置" : "Swap positions";
    case "root-left":
      return isZh ? "停靠到工作区最左侧" : "Dock workspace left";
    case "root-right":
      return isZh ? "停靠到工作区最右侧" : "Dock workspace right";
    case "root-top":
      return isZh ? "停靠到工作区顶部" : "Dock workspace top";
    case "root-bottom":
      return isZh ? "停靠到工作区底部" : "Dock workspace bottom";
  }
}

function computeDropTarget(
  clientX: number,
  clientY: number,
  sourcePane: WorkspacePaneId,
  containerEl: HTMLElement | null,
  paneEls: Map<WorkspacePaneId, HTMLElement>
): DropTargetPreview | null {
  if (!containerEl) return null;
  const rootRect = containerEl.getBoundingClientRect();
  if (
    clientX < rootRect.left ||
    clientX > rootRect.right ||
    clientY < rootRect.top ||
    clientY > rootRect.bottom
  ) {
    return null;
  }

  const distLeft = clientX - rootRect.left;
  const distRight = rootRect.right - clientX;
  const distTop = clientY - rootRect.top;
  const distBottom = rootRect.bottom - clientY;

  const rootEdgeCandidates: Array<{ zone: PaneDropZone; d: number }> = [
    { zone: "root-left", d: distLeft },
    { zone: "root-right", d: distRight },
    { zone: "root-top", d: distTop },
    { zone: "root-bottom", d: distBottom }
  ];
  rootEdgeCandidates.sort((a, b) => a.d - b.d);
  const nearestRoot = rootEdgeCandidates[0];
  if (nearestRoot.d <= ROOT_EDGE_THRESHOLD_PX) {
    const w = rootRect.width;
    const h = rootRect.height;
    switch (nearestRoot.zone) {
      case "root-left":
        return {
          targetPane: null,
          zone: "root-left",
          rect: { left: 0, top: 0, width: Math.round(w * 0.36), height: h }
        };
      case "root-right":
        return {
          targetPane: null,
          zone: "root-right",
          rect: {
            left: Math.round(w * 0.64),
            top: 0,
            width: Math.round(w * 0.36),
            height: h
          }
        };
      case "root-top":
        return {
          targetPane: null,
          zone: "root-top",
          rect: { left: 0, top: 0, width: w, height: Math.round(h * 0.34) }
        };
      case "root-bottom":
        return {
          targetPane: null,
          zone: "root-bottom",
          rect: {
            left: 0,
            top: Math.round(h * 0.66),
            width: w,
            height: Math.round(h * 0.34)
          }
        };
    }
  }

  for (const [paneId, el] of paneEls.entries()) {
    if (paneId === sourcePane) continue;
    const r = el.getBoundingClientRect();
    if (
      clientX < r.left ||
      clientX > r.right ||
      clientY < r.top ||
      clientY > r.bottom ||
      r.width <= 0 ||
      r.height <= 0
    ) {
      continue;
    }

    const relX = (clientX - r.left) / r.width;
    const relY = (clientY - r.top) / r.height;
    const edges: Array<{ zone: "left" | "right" | "top" | "bottom"; d: number }> = [
      { zone: "left", d: relX },
      { zone: "right", d: 1 - relX },
      { zone: "top", d: relY },
      { zone: "bottom", d: 1 - relY }
    ];
    edges.sort((a, b) => a.d - b.d);
    const closest = edges[0];
    const zone: PaneDropZone = closest.d < PANE_EDGE_RATIO ? closest.zone : "center";

    const baseLeft = r.left - rootRect.left;
    const baseTop = r.top - rootRect.top;
    switch (zone) {
      case "left":
        return {
          targetPane: paneId,
          zone,
          rect: { left: baseLeft, top: baseTop, width: r.width * 0.5, height: r.height }
        };
      case "right":
        return {
          targetPane: paneId,
          zone,
          rect: {
            left: baseLeft + r.width * 0.5,
            top: baseTop,
            width: r.width * 0.5,
            height: r.height
          }
        };
      case "top":
        return {
          targetPane: paneId,
          zone,
          rect: { left: baseLeft, top: baseTop, width: r.width, height: r.height * 0.5 }
        };
      case "bottom":
        return {
          targetPane: paneId,
          zone,
          rect: {
            left: baseLeft,
            top: baseTop + r.height * 0.5,
            width: r.width,
            height: r.height * 0.5
          }
        };
      case "center":
        return {
          targetPane: paneId,
          zone,
          rect: { left: baseLeft, top: baseTop, width: r.width, height: r.height }
        };
    }
  }

  return null;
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
  const approvals = useDesktopStore((s) => s.approvals);
  const customLayoutPresets = useDesktopStore((s) => s.customLayoutPresets);
  const projectLayoutBindings = useDesktopStore((s) => s.projectLayoutBindings);
  const activeLayoutPresetId = useDesktopStore((s) => s.activeLayoutPresetId);

  const togglePane = useDesktopStore((s) => s.togglePane);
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
  const applyLayoutPreset = useDesktopStore((s) => s.applyLayoutPreset);
  const saveLayoutPreset = useDesktopStore((s) => s.saveLayoutPreset);
  const renameLayoutPreset = useDesktopStore((s) => s.renameLayoutPreset);
  const deleteLayoutPreset = useDesktopStore((s) => s.deleteLayoutPreset);
  const bindProjectLayoutPreset = useDesktopStore((s) => s.bindProjectLayoutPreset);
  const resetWorkspaceLayoutPresets = useDesktopStore((s) => s.resetWorkspaceLayoutPresets);

  const containerRef = useRef<HTMLDivElement>(null);
  const paneMenuRef = useRef<HTMLDivElement>(null);
  const presetMenuRef = useRef<HTMLDivElement>(null);
  const dockMenuRef = useRef<HTMLDivElement>(null);
  const paneElementRefs = useRef<Map<WorkspacePaneId, HTMLElement>>(new Map());

  const [paneMenuOpen, setPaneMenuOpen] = useState(false);
  const [presetMenuOpen, setPresetMenuOpen] = useState(false);
  const [newPresetName, setNewPresetName] = useState("");
  const [renamingPresetId, setRenamingPresetId] = useState<string | null>(null);
  const [renamePresetDraft, setRenamePresetDraft] = useState("");
  const [dockMenuPane, setDockMenuPane] = useState<WorkspacePaneId | null>(null);
  const [resizeDrag, setResizeDrag] = useState<ResizeDragState | null>(null);
  const [paneDrag, setPaneDrag] = useState<PaneDragState | null>(null);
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

  const resizeDragRef = useRef<ResizeDragState | null>(null);
  resizeDragRef.current = resizeDrag;
  const hasResizeSession = resizeDrag !== null;

  const isZh = locale === "zh";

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

  // 关闭顶部工作区面板下拉菜单
  useEffect(() => {
    if (!paneMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (paneMenuRef.current && !paneMenuRef.current.contains(e.target as Node)) {
        setPaneMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPaneMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [paneMenuOpen]);

  // 关闭顶部布局预设下拉菜单
  useEffect(() => {
    if (!presetMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (presetMenuRef.current && !presetMenuRef.current.contains(e.target as Node)) {
        setPresetMenuOpen(false);
        setRenamingPresetId(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPresetMenuOpen(false);
        setRenamingPresetId(null);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [presetMenuOpen]);

  // 关闭单个窗格停靠位置菜单
  useEffect(() => {
    if (!dockMenuPane) return;
    const onPointerDown = (e: MouseEvent) => {
      if (dockMenuRef.current && !dockMenuRef.current.contains(e.target as Node)) {
        setDockMenuPane(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setDockMenuPane(null);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [dockMenuPane]);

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
      const rawRatio =
        current.direction === "horizontal"
          ? (e.clientX - rect.left) / Math.max(1, rect.width)
          : (e.clientY - rect.top) / Math.max(1, rect.height);
      const nextRatio =
        current.kind === "compare"
          ? clampRatio(rawRatio, 0.2, 0.8)
          : clampRatio(rawRatio);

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

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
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
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPaneDrag(null);
    };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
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
    ? sessionMeta[activeSession.id]?.customName ||
      activeSession.name ||
      activeSession.firstMessage ||
      activeSession.id.slice(0, 8)
    : isZh
      ? "新建会话"
      : "New session";

  const splitTitle = splitSession
    ? sessionMeta[splitSession.id]?.customName ||
      splitSession.name ||
      splitSession.firstMessage ||
      splitSession.id.slice(0, 8)
    : splitSessionId?.slice(0, 8) ?? "";

  const projectName = cwd ? cwd.split(/[/\\]/).filter(Boolean).pop() ?? cwd : "Equaxis";
  const branchName = gitStatus?.isRepo
    ? gitStatus.branch || "HEAD"
    : activeSession?.branch ?? "";

  const addedCount = gitDiff?.added ?? gitStatus?.added ?? 0;
  const removedCount = gitDiff?.removed ?? gitStatus?.removed ?? 0;
  const hasDiffChanges = addedCount > 0 || removedCount > 0 || (gitDiff?.files?.length ?? 0) > 0;

  const hasSecondaryOpen = openPanes.some((p) => p !== "chat") || minimizedPanes.length > 0;
  const isMultiPane = openPanes.length > 1;
  const paneMenuItems: Array<{
    id: Exclude<WorkspacePaneId, "chat">;
    label: string;
    icon: React.ReactNode;
    shortcut?: string;
  }> = [
    { id: "diff", label: "Changes", icon: <NerdGitDiffIcon className="h-3.5 w-3.5" /> },
    { id: "files", label: "Files", icon: <NerdCodeWorkspaceIcon className="h-3.5 w-3.5" /> },
    {
      id: "terminal",
      label: "Terminal",
      icon: <NerdTerminalIcon className="h-3.5 w-3.5" />,
      shortcut: "Ctrl+`"
    },
    { id: "preview", label: "Preview", icon: <NerdPreviewGlobeIcon className="h-3.5 w-3.5" /> },
    {
      id: "sidechat",
      label: "Side chat",
      icon: <StickyNote className="h-3.5 w-3.5" />,
      shortcut: "Ctrl+;"
    },
    { id: "inspector", label: "Context", icon: <NerdInspectorLayersIcon className="h-3.5 w-3.5" /> }
  ];

  const renderPaneContent = (pane: WorkspacePaneId) => {
    switch (pane) {
      case "chat":
        if (splitSessionId) {
          return (
            <div className="relative flex h-full min-w-0 flex-1 overflow-hidden">
              <div
                style={{ flex: `${splitCompareRatio} 1 0%`, minWidth: 160 }}
                className="flex min-w-0 overflow-hidden"
              >
                <ChatThreadPane />
              </div>

              {/* 可自由拖拽调节对比分屏宽度的分隔条 */}
              <div
                role="separator"
                aria-orientation="vertical"
                onDoubleClick={() => setSplitCompareRatio(0.5)}
                onPointerDown={(e) => {
                  const parentEl = e.currentTarget.parentElement;
                  if (!parentEl || e.button !== 0) return;
                  e.preventDefault();
                  setResizeDrag({
                    kind: "compare",
                    splitId: "split-compare",
                    direction: "horizontal",
                    containerEl: parentEl,
                    currentRatio: splitCompareRatio,
                    startClientX: e.clientX,
                    startClientY: e.clientY,
                    active: false
                  });
                }}
                title={isZh ? "拖拽调节分屏宽度，双击恢复 50%" : "Drag to resize, double-click to reset"}
                className="group relative z-10 w-[1px] shrink-0 cursor-col-resize bg-[var(--border-subtle)] select-none"
              >
                <div className="absolute inset-y-0 -left-[5px] -right-[5px] flex items-center justify-center">
                  <div
                    className={`h-full transition-colors ${
                      resizeDrag?.active && resizeDrag.splitId === "split-compare"
                        ? "w-[2px] bg-[var(--accent-primary)]"
                        : "w-0 bg-[var(--accent-primary)]/75 group-hover:w-[2px]"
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
                style={{ flex: `${1 - splitCompareRatio} 1 0%`, minWidth: 160 }}
                className="flex min-w-0 overflow-hidden"
              >
                <ChatThreadPane
                  sessionId={splitSessionId}
                  isSplitCompare
                  onCloseSplit={() => setSplitSessionId(null)}
                />
              </div>
            </div>
          );
        }
        return <ChatThreadPane />;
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
    }
  };

  const renderLeafPane = (paneId: WorkspacePaneId) => {
    const meta = getPaneMeta(paneId, locale);
    const isMax = maximizedPane === paneId;
    const isCardShell = isMultiPane || isMax;
    const showHeader = paneId !== "chat" || isCardShell;
    const isSourceDragging = paneDrag?.active && paneDrag.sourcePane === paneId;
    const isDockMenuOpen = dockMenuPane === paneId;
    const activeDockSide = isDockMenuOpen ? getPaneDockSide(paneLayout, paneId) : null;

    return (
      <div
        key={paneId}
        ref={registerPaneElement(paneId)}
        data-pane-id={paneId}
        data-testid={`pane-wrapper-${paneId}`}
        className={`relative flex h-full w-full min-h-0 min-w-0 flex-col transition-opacity ${
          paneId !== "chat" ? "eq-pane-enter" : ""
        } ${
          isDockMenuOpen ? "z-30 overflow-visible" : "overflow-hidden"
        } ${
          isCardShell
            ? "rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/85"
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
            <div className="flex min-w-0 items-center gap-1.5">
              {!isMax && <GripVertical className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />}
              {meta.icon}
              <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">
                {meta.title}
              </span>
            </div>

            <div className="relative flex shrink-0 items-center gap-0.5">
              {paneId !== "chat" && !isMax && (
                <button
                  type="button"
                  data-testid={`pane-minimize-btn-${paneId}`}
                  onClick={() => handleMinimizePane(paneId as SecondaryPaneId)}
                  title={isZh ? "缩小为悬浮预览" : "Minimize to floating preview"}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <PictureInPicture2 className="h-3.5 w-3.5" />
                </button>
              )}

              {isMultiPane && !isMax && (
                <div ref={isDockMenuOpen ? dockMenuRef : undefined} className="relative">
                  <button
                    type="button"
                    data-testid={`pane-dock-btn-${paneId}`}
                    onClick={() => setDockMenuPane(isDockMenuOpen ? null : paneId)}
                    aria-haspopup="menu"
                    aria-expanded={isDockMenuOpen}
                    title={isZh ? "停靠位置与布局" : "Move to & layout"}
                    className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
                      isDockMenuOpen
                        ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                        : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <LayoutGrid className="h-3.5 w-3.5" />
                  </button>

                  {isDockMenuOpen && (
                    <div
                      role="menu"
                      aria-label={isZh ? "移动到" : "Move to"}
                      className="absolute right-0 top-full z-50 mt-1.5 w-[216px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2"
                      style={{ boxShadow: "var(--shadow-popover)" }}
                    >
                      <div className="px-1 pb-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
                        {isZh ? "移动到" : "Move to"}
                      </div>

                      {/* 四向可视化停靠缩略图栏 */}
                      <div className="grid grid-cols-4 gap-1 pb-1">
                        {(
                          [
                            {
                              side: "left" as const,
                              zone: "root-left" as const,
                              tip: isZh ? "移动到左侧" : "Move to left"
                            },
                            {
                              side: "right" as const,
                              zone: "root-right" as const,
                              tip: isZh ? "移动到右侧" : "Move to right"
                            },
                            {
                              side: "top" as const,
                              zone: "root-top" as const,
                              tip: isZh ? "移动到顶部" : "Move to top"
                            },
                            {
                              side: "bottom" as const,
                              zone: "root-bottom" as const,
                              tip: isZh ? "移动到底部" : "Move to bottom"
                            }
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
                              <span
                                style={{ boxShadow: "var(--shadow-popover)" }}
                                className="pointer-events-none absolute -top-7 left-1/2 z-50 -translate-x-1/2 whitespace-nowrap rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-primary)] opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                              >
                                {opt.tip}
                              </span>
                            </button>
                          );
                        })}
                      </div>

                      <div className="my-1.5 border-t border-[var(--border-subtle)]" />

                      <div className="space-y-0.5">
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setMaximizedPane(paneId);
                            setDockMenuPane(null);
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <Maximize2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                          <span>{isZh ? "展开窗格" : "Expand"}</span>
                        </button>

                        {paneId !== "chat" && (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              handleMinimizePane(paneId as SecondaryPaneId);
                              setDockMenuPane(null);
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <PictureInPicture2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                            <span>{isZh ? "缩小为悬浮预览" : "Minimize preview"}</span>
                          </button>
                        )}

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
                          <span>{isZh ? "切换横/竖分屏" : "Toggle split axis"}</span>
                        </button>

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
                          <span>{isZh ? "重置分屏布局" : "Reset layout"}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <button
                type="button"
                onClick={() => setMaximizedPane(isMax ? null : paneId)}
                title={
                  isMax
                    ? isZh
                      ? "还原窗格"
                      : "Restore pane"
                    : isZh
                      ? "最大化窗格"
                      : "Maximize pane"
                }
                className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                {isMax ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
              </button>

              {isMultiPane && (
                <button
                  type="button"
                  onClick={() => closePane(paneId)}
                  title={isZh ? "关闭窗格" : "Close pane"}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        )}

        <div
          className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${
            isCardShell
              ? "mx-1.5 mb-1.5 rounded-[10px] border border-[var(--border-subtle)]/70 bg-[var(--bg-canvas)]"
              : ""
          }`}
        >
          <Suspense fallback={null}>{renderPaneContent(paneId)}</Suspense>
        </div>
      </div>
    );
  };

  const renderSplitNode = (node: SplitLayoutNode): React.ReactNode => {
    if (node.type === "leaf") {
      return renderLeafPane(node.pane);
    }

    const isHorizontal = node.direction === "horizontal";
    const isActivelyResizing = Boolean(
      resizeDrag?.active && resizeDrag.kind === "tree" && resizeDrag.splitId === node.id
    );
    const leftPct = Math.round((isActivelyResizing && resizeDrag ? resizeDrag.currentRatio : node.ratio) * 100);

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
          style={{
            flex: `${node.ratio} 1 0%`,
            minWidth: isHorizontal ? 140 : 0,
            minHeight: isHorizontal ? 0 : 110
          }}
          className={`flex min-h-0 min-w-0 overflow-hidden ${
            isActivelyResizing ? "" : "transition-[flex-grow] duration-[240ms] ease-[var(--ease-out-quint)]"
          }`}
        >
          {renderSplitNode(node.first)}
        </div>

        {/* 卡片间隐形 11px 拖拽热区与柔和 6px 间距，悬停/拖拽高亮强调线，双击归中 50/50 */}
        <div
          role="separator"
          aria-orientation={isHorizontal ? "vertical" : "horizontal"}
          data-testid={`pane-splitter-${node.id}`}
          onDoubleClick={() => setSplitRatio(node.id, 0.5, true)}
          onPointerDown={(e) => {
            const parentEl = e.currentTarget.parentElement;
            if (!parentEl || e.button !== 0) return;
            e.preventDefault();
            setDockMenuPane(null);
            setResizeDrag({
              kind: "tree",
              splitId: node.id,
              direction: node.direction,
              containerEl: parentEl,
              currentRatio: node.ratio,
              startClientX: e.clientX,
              startClientY: e.clientY,
              active: false
            });
          }}
          title={
            isZh
              ? "拖拽自由调整尺寸，双击恢复 50% / 50%"
              : "Drag to resize freely, double-click to reset 50/50"
          }
          className={`group relative z-10 shrink-0 select-none bg-transparent ${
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
            minWidth: isHorizontal ? 140 : 0,
            minHeight: isHorizontal ? 0 : 110
          }}
          className={`flex min-h-0 min-w-0 overflow-hidden ${
            isActivelyResizing ? "" : "transition-[flex-grow] duration-[240ms] ease-[var(--ease-out-quint)]"
          }`}
        >
          {renderSplitNode(node.second)}
        </div>
      </div>
    );
  };

  const draggingMeta = paneDrag?.active ? getPaneMeta(paneDrag.sourcePane, locale) : null;
  const rightPanelActive = paneMenuOpen || hasSecondaryOpen;
  const projectPathKey = normalizeProjectPathKey(cwd);
  const boundPresetId = projectPathKey ? projectLayoutBindings[projectPathKey] ?? "" : "";
  const allPresets = useMemo(
    () => [...BUILTIN_LAYOUT_PRESETS, ...customLayoutPresets],
    [customLayoutPresets]
  );
  const activePresetObj = allPresets.find((p) => p.id === activeLayoutPresetId) ?? null;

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
                title={isZh ? "退出分屏对比" : "Close split comparison"}
                className="ml-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>

        {/* Right: Diff indicator + Pending Approvals + Layout Presets + Workspace Panes Popover */}
        <div className="relative flex shrink-0 items-center gap-1">
          {approvals.length > 0 && (
            <button
              type="button"
              onClick={() => togglePane("chat")}
              title={
                isZh
                  ? `存在 ${approvals.length} 项高危/沙箱提权待审批`
                  : `${approvals.length} pending approval(s)`
              }
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] px-2 text-[11px] font-medium text-[var(--status-warn)] hover:bg-[var(--status-warn)]/15"
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              <span className="tabular-nums">
                {isZh ? `${approvals.length} 待审批` : `${approvals.length} pending`}
              </span>
            </button>
          )}
          {hasDiffChanges && (
            <button
              type="button"
              onClick={() => togglePane("diff")}
              title={isZh ? "查看代码变更 Diff" : "View Changes Diff"}
              className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 font-mono text-[11.5px] tabular-nums transition-all duration-150 active:scale-[0.95] ${
                openPanes.includes("diff")
                  ? "bg-[var(--bg-active)]"
                  : "hover:bg-[var(--bg-hover)]"
              }`}
            >
              <span className="text-[var(--diff-add-text)]">+{addedCount}</span>
              <span className="text-[var(--diff-del-text)]">-{removedCount}</span>
            </button>
          )}

          {/* Layout Presets Popover */}
          <div ref={presetMenuRef} className="relative flex items-center">
            <button
              type="button"
              data-testid="workspace-layout-presets-btn"
              onClick={() => {
                setPaneMenuOpen(false);
                setPresetMenuOpen((v) => !v);
              }}
              aria-haspopup="menu"
              aria-expanded={presetMenuOpen}
              title={isZh ? "多项目工作区布局预设" : "Workspace layout presets"}
              className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-all duration-150 active:scale-[0.96] ${
                presetMenuOpen || boundPresetId
                  ? "bg-[var(--bg-hover)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              <LayoutTemplate className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span className="hidden max-w-[116px] truncate md:inline">
                {activePresetObj
                  ? isZh
                    ? activePresetObj.nameZh ?? activePresetObj.name
                    : activePresetObj.name
                  : isZh
                    ? "布局预设"
                    : "Presets"}
              </span>
              {boundPresetId && (
                <Bookmark className="h-2.5 w-2.5 shrink-0 fill-current text-[var(--accent-primary)]" />
              )}
            </button>

            {presetMenuOpen && (
              <div
                role="menu"
                data-testid="workspace-layout-presets-menu"
                aria-label={isZh ? "工作区布局预设" : "Workspace layout presets"}
                className="eq-modal-enter absolute right-0 top-full z-40 mt-1.5 w-80 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2.5 text-[12px]"
                style={{ boxShadow: "var(--shadow-popover)" }}
              >
                <div className="mb-1.5 flex items-center justify-between px-1">
                  <span className="text-[11px] font-semibold text-[var(--text-primary)]">
                    {isZh ? "工作区布局预设" : "Layout Presets"}
                  </span>
                  {cwd && (
                    <span className="max-w-[165px] truncate font-mono text-[10px] text-[var(--text-muted)]">
                      {projectName}
                    </span>
                  )}
                </div>

                {/* Save Current Layout as Custom Preset */}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!newPresetName.trim()) return;
                    const created = saveLayoutPreset(newPresetName);
                    if (created) {
                      setNewPresetName("");
                    }
                  }}
                  className="mb-2 flex items-center gap-1.5"
                >
                  <input
                    data-testid="layout-preset-name-input"
                    value={newPresetName}
                    onChange={(e) => setNewPresetName(e.target.value)}
                    placeholder={isZh ? "将当前分屏存为预设..." : "Save current layout as..."}
                    className="h-7 min-w-0 flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-input)] px-2 text-[11.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                  />
                  <button
                    type="submit"
                    data-testid="layout-preset-save-btn"
                    disabled={!newPresetName.trim()}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2 text-[11px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
                  >
                    <Plus className="h-3 w-3" />
                    <span>{isZh ? "保存" : "Save"}</span>
                  </button>
                </form>

                {/* Built-in + Custom Preset List */}
                <div className="max-h-64 space-y-1 overflow-y-auto pr-0.5">
                  {allPresets.map((preset) => {
                    const isActive = activeLayoutPresetId === preset.id;
                    const isBound = boundPresetId === preset.id;
                    const panes = getPresetPaneSummary(preset);
                    const isRenaming = renamingPresetId === preset.id;

                    return (
                      <div
                        key={preset.id}
                        className={`rounded-lg border px-2 py-1.5 transition-colors ${
                          isActive
                            ? "border-[var(--accent-primary)]/45 bg-[var(--bg-active)]"
                            : "border-transparent bg-[var(--bg-elevated)]/50 hover:bg-[var(--bg-hover)]"
                        }`}
                      >
                        {isRenaming ? (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              if (renamePresetDraft.trim()) {
                                renameLayoutPreset(preset.id, renamePresetDraft);
                                setRenamingPresetId(null);
                              }
                            }}
                            className="flex items-center gap-1"
                          >
                            <input
                              autoFocus
                              value={renamePresetDraft}
                              onChange={(e) => setRenamePresetDraft(e.target.value)}
                              className="h-6 min-w-0 flex-1 rounded border border-[var(--accent-primary)] bg-[var(--bg-input)] px-1.5 text-[11px] text-[var(--text-primary)] outline-none"
                            />
                            <button
                              type="submit"
                              className="rounded bg-[var(--accent-primary)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-ink)]"
                            >
                              {isZh ? "确定" : "OK"}
                            </button>
                            <button
                              type="button"
                              onClick={() => setRenamingPresetId(null)}
                              className="rounded px-1 py-0.5 text-[10px] text-[var(--text-muted)]"
                            >
                              {isZh ? "取消" : "Cancel"}
                            </button>
                          </form>
                        ) : (
                          <div className="flex items-start justify-between gap-2">
                            <button
                              type="button"
                              data-testid={`layout-preset-apply-${preset.id}`}
                              onClick={() => {
                                applyLayoutPreset(preset.id);
                                setPresetMenuOpen(false);
                              }}
                              className="min-w-0 flex-1 text-left"
                            >
                              <div className="flex items-center gap-1.5">
                                <span className="truncate font-medium text-[var(--text-primary)]">
                                  {isZh ? preset.nameZh ?? preset.name : preset.name}
                                </span>
                                {preset.builtin ? (
                                  <span className="rounded bg-[var(--bg-canvas)] px-1 py-0.5 text-[9.5px] text-[var(--text-muted)]">
                                    {isZh ? "内置" : "Built-in"}
                                  </span>
                                ) : (
                                  <span className="rounded bg-[var(--accent-soft)] px-1 py-0.5 text-[9.5px] text-[var(--accent-primary)]">
                                    {isZh ? "自定义" : "Custom"}
                                  </span>
                                )}
                                {isActive && (
                                  <Check className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
                                )}
                              </div>
                              <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]">
                                {panes.join(" · ")}
                              </div>
                            </button>

                            <div className="flex shrink-0 items-center gap-0.5">
                              {cwd && (
                                <button
                                  type="button"
                                  data-testid={`layout-preset-bind-${preset.id}`}
                                  onClick={() =>
                                    bindProjectLayoutPreset(cwd, isBound ? null : preset.id)
                                  }
                                  title={
                                    isBound
                                      ? isZh
                                        ? "取消绑定该项目默认预设"
                                        : "Unbind project default"
                                      : isZh
                                        ? "设为当前项目默认预设"
                                        : "Set as default for this project"
                                  }
                                  className={`rounded p-1 transition-colors ${
                                    isBound
                                      ? "text-[var(--accent-primary)]"
                                      : "text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                                  }`}
                                >
                                  <Bookmark
                                    className={`h-3 w-3 ${isBound ? "fill-current" : ""}`}
                                  />
                                </button>
                              )}
                              {!preset.builtin && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setRenamingPresetId(preset.id);
                                      setRenamePresetDraft(preset.name);
                                    }}
                                    title={isZh ? "重命名预设" : "Rename preset"}
                                    className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                                  >
                                    <Pencil className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => deleteLayoutPreset(preset.id)}
                                    title={isZh ? "删除预设" : "Delete preset"}
                                    className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                <div className="mt-2 flex items-center justify-between border-t border-[var(--border-subtle)] pt-2">
                  <button
                    type="button"
                    data-testid="layout-preset-reset-btn"
                    onClick={() => {
                      resetWorkspaceLayoutPresets(cwd ? { projectPath: cwd } : undefined);
                      setPresetMenuOpen(false);
                    }}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>{isZh ? "重置当前项目布局" : "Reset project layout"}</span>
                  </button>
                  {boundPresetId && (
                    <span className="text-[10px] text-[var(--accent-primary)]">
                      {isZh ? "已绑定项目默认" : "Project bound"}
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>

          <div ref={paneMenuRef} className="relative flex items-center">

          <button
            type="button"
            data-testid="workspace-panes-menu-btn"
            onClick={() => setPaneMenuOpen((v) => !v)}
            aria-haspopup="menu"
            aria-expanded={paneMenuOpen}
            title={isZh ? "工作区面板" : "Workspace panes"}
            className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-all duration-150 active:scale-[0.90] ${
              rightPanelActive
                ? "bg-[var(--bg-hover)] text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="h-3.5 w-3.5"
            >
              <rect width="18" height="18" x="3" y="3" rx="2" />
              <rect
                x="15"
                y="4"
                width="5"
                height="16"
                rx="1"
                fill="currentColor"
                stroke="none"
                className="transition-[transform,opacity] duration-[220ms] ease-[var(--ease-out-quint)]"
                style={{
                  transformOrigin: "20px 12px",
                  transform: rightPanelActive ? "scaleX(1)" : "scaleX(0)",
                  opacity: rightPanelActive ? 0.22 : 0
                }}
              />
              <line
                x1="15"
                y1="3"
                x2="15"
                y2="21"
                data-testid="panes-icon-divider"
                className="transition-transform duration-[220ms] ease-[var(--ease-out-quint)]"
                style={{
                  transform: rightPanelActive ? "translateX(0px)" : "translateX(2.5px)"
                }}
              />
            </svg>
            <span
              className={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)] transition-[transform,opacity] duration-[200ms] ease-[var(--ease-out-quint)] ${
                hasSecondaryOpen ? "scale-100 opacity-100" : "scale-0 opacity-0"
              }`}
            />
          </button>

          <div
            role="menu"
            data-testid="workspace-panes-menu"
            data-state={paneMenuOpen ? "open" : "closed"}
            aria-hidden={!paneMenuOpen}
            inert={!paneMenuOpen || undefined}
            aria-label={isZh ? "工作区面板" : "Workspace panes"}
            className="eq-popover-panel absolute right-0 top-full z-40 mt-1.5 w-60 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
            style={{ boxShadow: "var(--shadow-popover)" }}
          >
            <div className="px-2.5 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
              {isZh ? "工作区面板" : "Workspace panes"}
            </div>

            <div className="space-y-0.5">
              {paneMenuItems.map((item) => {
                const active = openPanes.includes(item.id);
                const isMinimized = minimizedPanes.includes(item.id as SecondaryPaneId);
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={active}
                    onClick={() => {
                      togglePane(item.id);
                      setPaneMenuOpen(false);
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-all duration-150 active:scale-[0.98] ${
                      active
                        ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <span className={active || isMinimized ? "text-[var(--accent-primary)]" : ""}>
                        {item.icon}
                      </span>
                      <span className="font-medium">{item.label}</span>
                      {item.id === "preview" && previewState?.status === "running" && (
                        <span className="h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
                      )}
                    </span>

                    <span className="flex items-center gap-1.5">
                      {isMinimized && (
                        <span className="rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
                          {isZh ? "悬浮中" : "Floating"}
                        </span>
                      )}
                      {item.id === "diff" && hasDiffChanges && (
                        <span className="font-mono text-[10.5px] tabular-nums">
                          <span className="text-[var(--diff-add-text)]">+{addedCount}</span>{" "}
                          <span className="text-[var(--diff-del-text)]">-{removedCount}</span>
                        </span>
                      )}
                      {item.shortcut && !isMinimized && (
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          {item.shortcut}
                        </span>
                      )}
                      {active && (
                        <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                      )}
                    </span>
                  </button>
                );
              })}
            </div>

            {isMultiPane && (
              <div className="mt-1.5 border-t border-[var(--border-subtle)] pt-1.5">
                <button
                  type="button"
                  data-testid="reset-pane-layout-btn"
                  role="menuitem"
                  onClick={() => {
                    resetPaneLayout();
                    setPaneMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-all duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.98]"
                >
                  <RotateCcw className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>{isZh ? "重置分屏布局" : "Reset split layout"}</span>
                </button>
              </div>
            )}
          </div>
          </div>
        </div>
      </header>

      {/* Recursive Binary Split Workspace Container */}
      <div
        ref={containerRef}
        className={`relative flex min-h-0 flex-1 overflow-hidden ${
          isMultiPane || maximizedPane ? "p-1.5" : ""
        } ${resizeDrag?.active || paneDrag?.active ? "select-none" : ""}`}
      >
        {maximizedPane && openPanes.includes(maximizedPane)
          ? renderLeafPane(maximizedPane)
          : renderSplitNode(paneLayout)}

        {/* 左右双侧自动整理悬浮预览轨 */}
        {!maximizedPane && minimizedPanes.length > 0 && (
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
