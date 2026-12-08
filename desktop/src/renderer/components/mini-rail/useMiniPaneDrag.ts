import { useEffect, useRef, useState } from "react";
import {
  moveMiniPaneInRails,
  resolveMiniDragTarget,
  type MiniPaneId,
  type MiniPaneRailSide,
  type MiniRailState
} from "../../lib/mini-pane-layout";
import { VALID_MINI_PANE_IDS } from "./mini-pane-rail-state";

export interface MiniDragState {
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

export function useMiniPaneDrag(params: {
  overlayRef: React.RefObject<HTMLDivElement | null>;
  minimizedPanesRef: React.MutableRefObject<readonly MiniPaneId[]>;
  setRailState: React.Dispatch<React.SetStateAction<MiniRailState>>;
}) {
  const { overlayRef, minimizedPanesRef, setRailState } = params;
  const [miniDrag, setMiniDrag] = useState<MiniDragState | null>(null);
  const miniDragRef = useRef<MiniDragState | null>(null);
  const suppressHeaderClickRef = useRef(false);

  const startPendingDrag = (
    paneId: MiniPaneId,
    side: MiniPaneRailSide,
    ownIndex: number,
    clientX: number,
    clientY: number
  ) => {
    const initial: MiniDragState = {
      paneId,
      originSide: side,
      startX: clientX,
      startY: clientY,
      currentX: clientX,
      currentY: clientY,
      active: false,
      targetSide: side,
      targetIndex: Math.max(0, ownIndex)
    };
    miniDragRef.current = initial;
    setMiniDrag(initial);
  };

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
    window.addEventListener("blur", handleCancel);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleFinish);
      window.removeEventListener("pointercancel", handleCancel);
      window.removeEventListener("blur", handleCancel);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isDraggingSession, overlayRef, minimizedPanesRef, setRailState]);

  return {
    miniDrag,
    suppressHeaderClickRef,
    startPendingDrag
  };
}
