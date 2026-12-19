import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspacePaneId } from "@shared/protocol";
import {
  computeDropTarget,
  type PaneDragState,
  type ResizeDragState
} from "../../lib/pane-drop-target";
import {
  MIN_AUX_PANE_HEIGHT,
  MIN_AUX_PANE_WIDTH,
  clampRatio,
  clampSplitRatioForSize,
  resolveAdaptiveWorkspaceView,
  type SplitLayoutNode
} from "../../lib/split-layout";
import type { useDesktopStore } from "../../store/useDesktopStore";

type DesktopState = ReturnType<typeof useDesktopStore.getState>;

interface UseWorkspaceDragAndResizeParams {
  openPanes: readonly WorkspacePaneId[];
  paneLayout: SplitLayoutNode;
  movePane: DesktopState["movePane"];
  setSplitRatio: DesktopState["setSplitRatio"];
  commitPaneLayout: DesktopState["commitPaneLayout"];
  setSplitCompareRatio: DesktopState["setSplitCompareRatio"];
}

export function useWorkspaceDragAndResize({
  openPanes,
  paneLayout,
  movePane,
  setSplitRatio,
  commitPaneLayout,
  setSplitCompareRatio
}: UseWorkspaceDragAndResizeParams) {
  const containerRef = useRef<HTMLDivElement>(null);
  const paneElementRefs = useRef<Map<WorkspacePaneId, HTMLElement>>(new Map());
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

  const [resizeDrag, setResizeDrag] = useState<ResizeDragState | null>(null);
  const [paneDrag, setPaneDrag] = useState<PaneDragState | null>(null);
  const [workspaceSize, setWorkspaceSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0
  });
  const [activeStackedPane, setActiveStackedPane] = useState<WorkspacePaneId | null>(null);
  const prevOpenPanesRef = useRef<readonly WorkspacePaneId[]>(openPanes);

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
        const preview = computeDropTarget(
          e.clientX,
          e.clientY,
          drag.sourcePane,
          containerRef.current,
          paneElementRefs.current
        );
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

  return {
    containerRef,
    paneElementRefs,
    paneHeaderSlots,
    registerPaneHeaderSlot,
    registerPaneElement,
    resizeDrag,
    setResizeDrag,
    paneDrag,
    setPaneDrag,
    workspaceSize,
    adaptiveView,
    setActiveStackedPane,
    dropTarget
  };
}
