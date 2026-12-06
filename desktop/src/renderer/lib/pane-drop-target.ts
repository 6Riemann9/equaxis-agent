import type { WorkspacePaneId } from "@shared/protocol";
import type { PaneDropZone, SplitDirection } from "./split-layout";

/** 分屏分隔条拖拽状态 */
export interface ResizeDragState {
  kind: "tree" | "compare";
  splitId: string;
  direction: SplitDirection;
  containerEl: HTMLElement;
  currentRatio: number;
  startClientX: number;
  startClientY: number;
  active: boolean;
}

/** 工作区窗格拖拽状态 */
export interface PaneDragState {
  sourcePane: WorkspacePaneId;
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  active: boolean;
}

/** 拖拽停靠热区预览矩形 */
export interface DropTargetPreview {
  targetPane: WorkspacePaneId | null;
  zone: PaneDropZone;
  rect: { left: number; top: number; width: number; height: number };
}

export const ROOT_EDGE_THRESHOLD_PX = 28;
export const PANE_EDGE_RATIO = 0.28;

/** 返回窗格拖拽停靠区域的双语提示文案 */
export function getZoneLabel(zone: PaneDropZone, locale: "zh" | "en"): string {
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

/** 根据鼠标指针坐标计算当前窗格拖拽的目标停靠区域与预览高亮矩形 */
export function computeDropTarget(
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

  const rootEdgeCandidates: Array<{ zone: PaneDropZone; d: number }> = [
    { zone: "root-left", d: clientX - rootRect.left },
    { zone: "root-right", d: rootRect.right - clientX },
    { zone: "root-top", d: clientY - rootRect.top },
    { zone: "root-bottom", d: rootRect.bottom - clientY }
  ];
  rootEdgeCandidates.sort((a, b) => a.d - b.d);
  const nearestRoot = rootEdgeCandidates[0];
  if (nearestRoot.d <= ROOT_EDGE_THRESHOLD_PX) {
    const w = rootRect.width;
    const h = rootRect.height;
    switch (nearestRoot.zone) {
      case "root-left":
        return { targetPane: null, zone: "root-left", rect: { left: 0, top: 0, width: Math.round(w * 0.36), height: h } };
      case "root-right":
        return {
          targetPane: null,
          zone: "root-right",
          rect: { left: Math.round(w * 0.64), top: 0, width: Math.round(w * 0.36), height: h }
        };
      case "root-top":
        return { targetPane: null, zone: "root-top", rect: { left: 0, top: 0, width: w, height: Math.round(h * 0.34) } };
      case "root-bottom":
        return {
          targetPane: null,
          zone: "root-bottom",
          rect: { left: 0, top: Math.round(h * 0.66), width: w, height: Math.round(h * 0.34) }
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
        return { targetPane: paneId, zone, rect: { left: baseLeft, top: baseTop, width: r.width * 0.5, height: r.height } };
      case "right":
        return {
          targetPane: paneId,
          zone,
          rect: { left: baseLeft + r.width * 0.5, top: baseTop, width: r.width * 0.5, height: r.height }
        };
      case "top":
        return { targetPane: paneId, zone, rect: { left: baseLeft, top: baseTop, width: r.width, height: r.height * 0.5 } };
      case "bottom":
        return {
          targetPane: paneId,
          zone,
          rect: { left: baseLeft, top: baseTop + r.height * 0.5, width: r.width, height: r.height * 0.5 }
        };
      case "center":
        return { targetPane: paneId, zone, rect: { left: baseLeft, top: baseTop, width: r.width, height: r.height } };
    }
  }

  return null;
}
