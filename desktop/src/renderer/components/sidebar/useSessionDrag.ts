import { useCallback, useEffect, useRef, useState } from "react";
import type { DesktopSessionInfo, SessionMetaOverride } from "@shared/protocol";
import {
  computeSessionScreenDropTarget,
  type SessionScreenDropPreview
} from "../../lib/session-screen-drop";
import { moveSessionInManualOrder } from "../../lib/session-order";
import { normalizeProjectPathKey } from "../../lib/sidebar-projects";
import { useDesktopStore } from "../../store/useDesktopStore";

export type SessionDragDropTarget =
  | { kind: "pinned" }
  | {
      kind: "project";
      projectKey: string;
      projectPath: string;
      label: string;
      firstSessionId?: string;
    }
  | {
      kind: "row";
      sessionId: string;
      position: "before" | "after";
      isFirstInSection: boolean;
      inPinnedSection: boolean;
      projectPath?: string;
      lineY: number;
      lineLeft: number;
      lineWidth: number;
    }
  | {
      kind: "screen";
      preview: SessionScreenDropPreview;
    };

export interface SessionDragState {
  session: DesktopSessionInfo;
  title: string;
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  offsetX: number;
  offsetY: number;
  boxWidth: number;
  boxHeight: number;
  active: boolean;
  target: SessionDragDropTarget | null;
}

function pointInRect(
  x: number,
  y: number,
  r: DOMRect | { left: number; right: number; top: number; bottom: number; width: number; height: number },
  padX = 0,
  padY = 0
): boolean {
  return (
    r.width > 0 &&
    r.height > 0 &&
    x >= r.left - padX &&
    x <= r.right + padX &&
    y >= r.top - padY &&
    y <= r.bottom + padY
  );
}

/** 根据当前指针坐标计算会话卡片拖拽目标（侧边栏置顶/项目/行序/主屏幕分屏）。 */
export function resolveSessionDragTarget(
  clientX: number,
  clientY: number,
  draggedId: string,
  listRootEl: HTMLElement | null
): SessionDragDropTarget | null {
  if (typeof document === "undefined") return null;

  const workspaceRoots = document.querySelectorAll<HTMLElement>('[data-workspace-drop-root="true"]');
  for (const wsEl of workspaceRoots) {
    const preview = computeSessionScreenDropTarget(clientX, clientY, wsEl, draggedId);
    if (preview) {
      return { kind: "screen", preview };
    }
  }

  if (!listRootEl) return null;

  const pinnedTargets = listRootEl.querySelectorAll<HTMLElement>('[data-session-drop-pinned="true"]');
  for (const el of pinnedTargets) {
    if (pointInRect(clientX, clientY, el.getBoundingClientRect())) {
      return { kind: "pinned" };
    }
  }

  const projectHeaders = listRootEl.querySelectorAll<HTMLElement>(
    '[data-session-drop-project-header="true"]'
  );
  for (const el of projectHeaders) {
    if (!pointInRect(clientX, clientY, el.getBoundingClientRect())) continue;
    const projectPath = el.getAttribute("data-session-drop-project") ?? "";
    const projectKey = el.getAttribute("data-session-drop-project-key") ?? "";
    const label = el.getAttribute("data-session-drop-project-label") ?? projectPath;
    const firstSessionId = el.getAttribute("data-session-drop-first-id") || undefined;
    if (projectPath) {
      return { kind: "project", projectKey, projectPath, label, firstSessionId };
    }
  }

  const rowEls = listRootEl.querySelectorAll<HTMLElement>("[data-session-drop-row]");
  for (const el of rowEls) {
    const rect = el.getBoundingClientRect();
    if (!pointInRect(clientX, clientY, rect, 6, 2)) continue;
    const rowId = el.getAttribute("data-session-drop-row") ?? "";
    if (!rowId || rowId === draggedId) return null;
    const position: "before" | "after" = clientY < rect.top + rect.height / 2 ? "before" : "after";
    const isFirstInSection = el.getAttribute("data-session-first-in-section") === "true";
    const inPinnedSection = el.getAttribute("data-session-in-pinned") === "true";
    const projectPath = el.getAttribute("data-session-project-path") || undefined;
    return {
      kind: "row",
      sessionId: rowId,
      position,
      isFirstInSection,
      inPinnedSection,
      projectPath,
      lineY: position === "before" ? rect.top : rect.bottom,
      lineLeft: rect.left,
      lineWidth: rect.width
    };
  }

  const projectGroups = listRootEl.querySelectorAll<HTMLElement>("[data-session-drop-project-group]");
  for (const el of projectGroups) {
    if (!pointInRect(clientX, clientY, el.getBoundingClientRect())) continue;
    const projectPath = el.getAttribute("data-session-drop-project-group") ?? "";
    const projectKey = el.getAttribute("data-session-drop-project-key") ?? "";
    const label = el.getAttribute("data-session-drop-project-label") ?? projectPath;
    const firstSessionId = el.getAttribute("data-session-drop-first-id") || undefined;
    if (projectPath) {
      return { kind: "project", projectKey, projectPath, label, firstSessionId };
    }
  }

  return null;
}

/** 提交会话拖拽落点操作（置顶 / 跨项目迁移 / 手动排序与移至最上方 / 屏幕四向分屏）。 */
export async function commitSessionDragDrop(params: {
  draggedSession: DesktopSessionInfo;
  target: SessionDragDropTarget;
  sessionMeta: Record<string, SessionMetaOverride>;
  currentOrderedIds: readonly string[];
  applyManualOrder: (nextOrder: string[]) => void;
  onExpandProjectKey?: (groupKey: string) => void;
}): Promise<void> {
  const {
    draggedSession,
    target,
    sessionMeta,
    currentOrderedIds,
    applyManualOrder,
    onExpandProjectKey
  } = params;
  const store = useDesktopStore.getState();

  if (target.kind === "screen") {
    await store.openSessionInSplit(draggedSession, {
      targetPane: target.preview.targetPane,
      zone: target.preview.zone
    });
    return;
  }

  if (target.kind === "pinned") {
    if (!sessionMeta[draggedSession.id]?.pinned) {
      await store.pinSession(draggedSession.id, true);
    }
    applyManualOrder(
      moveSessionInManualOrder(currentOrderedIds, draggedSession.id, null, "top")
    );
    return;
  }

  if (target.kind === "project") {
    if (target.projectKey) {
      onExpandProjectKey?.(target.projectKey);
    }
    const targetNorm = normalizeProjectPathKey(target.projectPath);
    const currentNorm = normalizeProjectPathKey(draggedSession.cwd || "");
    if (targetNorm && targetNorm !== currentNorm) {
      await store.reassignSession(draggedSession.id, target.projectPath);
    }
    if (sessionMeta[draggedSession.id]?.pinned) {
      await store.pinSession(draggedSession.id, false);
    }
    const pos = target.firstSessionId && target.firstSessionId !== draggedSession.id ? "before" : "top";
    applyManualOrder(
      moveSessionInManualOrder(
        currentOrderedIds,
        draggedSession.id,
        pos === "before" ? (target.firstSessionId ?? null) : null,
        pos
      )
    );
    return;
  }

  if (target.kind === "row") {
    const wasPinned = Boolean(sessionMeta[draggedSession.id]?.pinned);
    if (target.inPinnedSection && !wasPinned) {
      await store.pinSession(draggedSession.id, true);
    } else if (!target.inPinnedSection && wasPinned) {
      await store.pinSession(draggedSession.id, false);
    }

    if (!target.inPinnedSection && target.projectPath) {
      const targetNorm = normalizeProjectPathKey(target.projectPath);
      const currentNorm = normalizeProjectPathKey(draggedSession.cwd || "");
      if (targetNorm && targetNorm !== currentNorm) {
        await store.reassignSession(draggedSession.id, target.projectPath);
      }
    }

    applyManualOrder(
      moveSessionInManualOrder(
        currentOrderedIds,
        draggedSession.id,
        target.sessionId,
        target.position
      )
    );
  }
}

export function useSessionDrag(params: {
  listRootRef: React.RefObject<HTMLDivElement | null>;
  sessionMeta: Record<string, SessionMetaOverride>;
  currentOrderedIds: readonly string[];
  applyManualOrder: (nextOrder: string[]) => void;
  onExpandProjectKey: (groupKey: string) => void;
  runAction: (task: () => Promise<unknown>) => Promise<void>;
}) {
  const {
    listRootRef,
    sessionMeta,
    currentOrderedIds,
    applyManualOrder,
    onExpandProjectKey,
    runAction
  } = params;

  const [sessionDrag, setSessionDrag] = useState<SessionDragState | null>(null);
  const dragRef = useRef<SessionDragState | null>(null);
  const suppressClickRef = useRef(false);

  const latestDepsRef = useRef({
    sessionMeta,
    currentOrderedIds,
    applyManualOrder,
    onExpandProjectKey,
    runAction
  });
  latestDepsRef.current = {
    sessionMeta,
    currentOrderedIds,
    applyManualOrder,
    onExpandProjectKey,
    runAction
  };

  const startPendingSessionDrag = useCallback(
    (
      session: DesktopSessionInfo,
      title: string,
      clientX: number,
      clientY: number,
      rowRect?: DOMRect
    ) => {
      const boxWidth = rowRect && rowRect.width > 40 ? Math.round(rowRect.width) : 216;
      const boxHeight = rowRect && rowRect.height > 20 ? Math.round(rowRect.height) : 34;
      const offsetX = rowRect
        ? Math.max(8, Math.min(boxWidth - 8, Math.round(clientX - rowRect.left)))
        : 24;
      const offsetY = rowRect
        ? Math.max(6, Math.min(boxHeight - 6, Math.round(clientY - rowRect.top)))
        : Math.round(boxHeight / 2);
      const initial: SessionDragState = {
        session,
        title,
        startX: clientX,
        startY: clientY,
        currentX: clientX,
        currentY: clientY,
        offsetX,
        offsetY,
        boxWidth,
        boxHeight,
        active: false,
        target: null
      };
      dragRef.current = initial;
      setSessionDrag(initial);
    },
    []
  );

  const isPendingOrDragging = sessionDrag !== null;

  useEffect(() => {
    if (!isPendingOrDragging) return;

    const updateDragPos = (clientX: number, clientY: number) => {
      const cur = dragRef.current;
      if (!cur) return;
      const moved = Math.hypot(clientX - cur.startX, clientY - cur.startY);
      if (!cur.active && moved < 4) return;
      const target = resolveSessionDragTarget(
        clientX,
        clientY,
        cur.session.id,
        listRootRef.current
      );
      const next: SessionDragState = {
        ...cur,
        active: true,
        currentX: clientX,
        currentY: clientY,
        target
      };
      dragRef.current = next;
      setSessionDrag(next);
    };

    const handlePointerMove = (ev: PointerEvent) => {
      updateDragPos(ev.clientX, ev.clientY);
    };

    const handleMouseMove = (ev: MouseEvent) => {
      updateDragPos(ev.clientX, ev.clientY);
    };

    const handleFinish = () => {
      const cur = dragRef.current;
      dragRef.current = null;
      setSessionDrag(null);
      if (!cur?.active) return;

      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 100);

      if (!cur.target) return;
      const deps = latestDepsRef.current;
      void deps.runAction(() =>
        commitSessionDragDrop({
          draggedSession: cur.session,
          target: cur.target!,
          sessionMeta: deps.sessionMeta,
          currentOrderedIds: deps.currentOrderedIds,
          applyManualOrder: deps.applyManualOrder,
          onExpandProjectKey: deps.onExpandProjectKey
        })
      );
    };

    const cancelDrag = () => {
      dragRef.current = null;
      setSessionDrag(null);
    };

    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        cancelDrag();
      }
    };

    window.addEventListener("pointermove", handlePointerMove, true);
    window.addEventListener("mousemove", handleMouseMove, true);
    window.addEventListener("pointerup", handleFinish, true);
    window.addEventListener("mouseup", handleFinish, true);
    window.addEventListener("pointercancel", cancelDrag, true);
    window.addEventListener("blur", cancelDrag);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove, true);
      window.removeEventListener("mousemove", handleMouseMove, true);
      window.removeEventListener("pointerup", handleFinish, true);
      window.removeEventListener("mouseup", handleFinish, true);
      window.removeEventListener("pointercancel", cancelDrag, true);
      window.removeEventListener("blur", cancelDrag);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isPendingOrDragging, listRootRef]);

  return {
    sessionDrag,
    startPendingSessionDrag,
    suppressClickRef
  };
}
