import type { WorkspacePaneId } from "@shared/protocol";
import { createTranslator, type I18nKey } from "./i18n";
import { computeDropTarget, PANE_EDGE_RATIO } from "./pane-drop-target";
import type { PaneDropZone } from "./split-layout";

/** 对比分屏停靠方位 */
export type SplitCompareSide = "left" | "right" | "top" | "bottom";

/** 拖拽会话卡片进入屏幕区域时的落点方位 */
export type SessionScreenDropZone = PaneDropZone;

/** 拖拽会话卡片进入屏幕区域的高亮预览信息 */
export interface SessionScreenDropPreview {
  zone: SessionScreenDropZone;
  targetPane: WorkspacePaneId | null;
  workspaceRect: { left: number; top: number; width: number; height: number };
  rect: { left: number; top: number; width: number; height: number };
}

/** 根据鼠标位置计算将侧边栏会话拖入主屏幕时的多窗格分屏/打开热区预览 */
export function computeSessionScreenDropTarget(
  clientX: number,
  clientY: number,
  workspaceEl: HTMLElement | null,
  draggedSessionId?: string
): SessionScreenDropPreview | null {
  if (!workspaceEl) return null;
  const r = workspaceEl.getBoundingClientRect();
  if (
    r.width <= 0 ||
    r.height <= 0 ||
    clientX < r.left ||
    clientX > r.right ||
    clientY < r.top ||
    clientY > r.bottom
  ) {
    return null;
  }

  const workspaceRect = {
    left: r.left,
    top: r.top,
    width: r.width,
    height: r.height
  };

  if (typeof workspaceEl.querySelectorAll === "function") {
    const paneEls = new Map<WorkspacePaneId, HTMLElement>();
    const nodes = workspaceEl.querySelectorAll<HTMLElement>("[data-pane-id]");
    for (const el of nodes) {
      const pid = el.getAttribute("data-pane-id") as WorkspacePaneId | null;
      if (pid) paneEls.set(pid, el);
    }
    if (paneEls.size > 0) {
      const sourcePlaceholder = (
        draggedSessionId ? `session:${draggedSessionId}` : "__incoming_session__"
      ) as WorkspacePaneId;
      const preview = computeDropTarget(
        clientX,
        clientY,
        sourcePlaceholder,
        workspaceEl,
        paneEls
      );
      if (preview) {
        return {
          zone: preview.zone,
          targetPane: preview.targetPane,
          workspaceRect,
          rect: preview.rect
        };
      }
    }
  }

  const relX = (clientX - r.left) / r.width;
  const relY = (clientY - r.top) / r.height;
  const edges: Array<{ zone: SplitCompareSide; d: number }> = [
    { zone: "left", d: relX },
    { zone: "right", d: 1 - relX },
    { zone: "top", d: relY },
    { zone: "bottom", d: 1 - relY }
  ];
  edges.sort((a, b) => a.d - b.d);
  const closest = edges[0];
  const zone: SessionScreenDropZone = closest.d < PANE_EDGE_RATIO ? closest.zone : "center";

  switch (zone) {
    case "left":
      return {
        zone,
        targetPane: null,
        workspaceRect,
        rect: { left: 0, top: 0, width: r.width * 0.5, height: r.height }
      };
    case "right":
      return {
        zone,
        targetPane: null,
        workspaceRect,
        rect: { left: r.width * 0.5, top: 0, width: r.width * 0.5, height: r.height }
      };
    case "top":
      return {
        zone,
        targetPane: null,
        workspaceRect,
        rect: { left: 0, top: 0, width: r.width, height: r.height * 0.5 }
      };
    case "bottom":
      return {
        zone,
        targetPane: null,
        workspaceRect,
        rect: { left: 0, top: r.height * 0.5, width: r.width, height: r.height * 0.5 }
      };
    case "center":
      return {
        zone,
        targetPane: null,
        workspaceRect,
        rect: { left: 0, top: 0, width: r.width, height: r.height }
      };
  }
}

const SESSION_DROP_ZONE_KEYS: Record<SessionScreenDropZone, I18nKey> = {
  left: "sx.sidebar.dropScreenLeft",
  right: "sx.sidebar.dropScreenRight",
  top: "sx.sidebar.dropScreenTop",
  bottom: "sx.sidebar.dropScreenBottom",
  center: "sx.sidebar.dropScreenCenter",
  "root-left": "drop.rootLeft",
  "root-right": "drop.rootRight",
  "root-top": "drop.rootTop",
  "root-bottom": "drop.rootBottom"
};

/** 返回会话拖入工作区屏幕热区的双语提示文案 */
export function getSessionScreenDropLabel(
  zone: SessionScreenDropZone,
  locale: "zh" | "en"
): string {
  return createTranslator(locale)(SESSION_DROP_ZONE_KEYS[zone]);
}
