import type { KeyboardEvent, PointerEvent } from "react";
import { isImeComposingKeyEvent } from "./useImeSafeEnter";

interface ResizeOptions {
  min?: number;
  max?: number;
  step?: number;
  reset?: number;
  hidden?: boolean;
  unit?: string;
  onDragStart?: (e: PointerEvent<HTMLDivElement>, container: HTMLElement) => void;
}

/** Keep pointer, keyboard and screen-reader controls consistent across split panes. */
export function resizeHandle(
  orientation: "vertical" | "horizontal",
  label: string,
  value: number,
  apply: (value: number) => void,
  { min = 12, max = 88, step = 5, reset = 50, hidden = false, unit = "%", onDragStart }: ResizeOptions = {}
) {
  const vertical = orientation === "vertical";
  const resize = (next: number) => apply(Math.min(max, Math.max(min, next)));
  return {
    role: "separator",
    tabIndex: hidden ? -1 : 0,
    "aria-hidden": hidden || undefined,
    "aria-orientation": orientation,
    "aria-label": label,
    "aria-valuenow": Math.round(value),
    "aria-valuetext": Math.round(value) + unit,
    "aria-valuemin": min,
    "aria-valuemax": max,
    onPointerDown(e: PointerEvent<HTMLDivElement>) {
      if (hidden || e.button !== 0 || !onDragStart) return;
      const handle = e.currentTarget;
      const parent = handle.parentElement;
      if (!parent) return;
      e.preventDefault();
      handle.focus({ preventScroll: true });
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {
        // catch-ok: window listeners still track dragging if capture is unavailable.
      }
      onDragStart(e, parent);
    },
    onDoubleClick() {
      if (!hidden) resize(reset);
    },
    onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
      if (hidden || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || isImeComposingKeyEvent(e)) return;
      const increment = e.shiftKey ? 1 : step;
      let next: number;
      if (e.key === (vertical ? "ArrowLeft" : "ArrowUp")) next = value - increment;
      else if (e.key === (vertical ? "ArrowRight" : "ArrowDown")) next = value + increment;
      else if (e.key === "Enter") next = reset;
      else if (e.key === "Home") next = min;
      else if (e.key === "End") next = max;
      else return;
      e.preventDefault();
      e.stopPropagation();
      resize(next);
    }
  };
}
