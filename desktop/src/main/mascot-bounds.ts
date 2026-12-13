import type { Point, Rectangle } from "electron";

/** Electron window positions and browser screen coordinates use desktop DIP.
 * Displays to the left/above the primary monitor legitimately have negative origins. */
export function mascotBounds(work: Rectangle, size: number, saved?: Point): Rectangle {
  const edge = Math.min(size, work.width, work.height);
  const right = work.x + work.width - edge;
  const bottom = work.y + work.height - edge;
  return {
    x: Math.max(work.x, Math.min(right, Math.round(saved?.x ?? right - 32))),
    y: Math.max(work.y, Math.min(bottom, Math.round(saved?.y ?? bottom - 24))),
    width: edge,
    height: edge
  };
}

export function isDesktopPoint(value: unknown): value is Point {
  if (!value || typeof value !== "object") return false;
  const { x, y } = value as Partial<Point>;
  return typeof x === "number" && Number.isFinite(x) && Math.abs(x) < 1_000_000
    && typeof y === "number" && Number.isFinite(y) && Math.abs(y) < 1_000_000;
}

// The square stays anchored. Only the transient window rectangle includes speech.
export function speechBounds(work: Rectangle, figure: Rectangle): {
  rect: Rectangle; side: "above" | "below" | null;
} {
  const gap = 96;
  const above = figure.y - work.y >= gap;
  if (!above && figure.y + figure.height + gap > work.y + work.height) {
    return { rect: figure, side: null };
  }
  return {
    rect: { ...figure, y: above ? figure.y - gap : figure.y, height: figure.height + gap },
    side: above ? "above" : "below"
  };
}
