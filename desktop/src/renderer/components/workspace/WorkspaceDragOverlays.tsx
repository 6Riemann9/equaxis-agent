import React from "react";
import {
  getZoneLabel,
  type DropTargetPreview,
  type PaneDragState,
  type ResizeDragState
} from "../../lib/pane-drop-target";

interface WorkspaceDragOverlaysProps {
  locale: "zh" | "en";
  dropTarget: DropTargetPreview | null;
  paneDrag: PaneDragState | null;
  draggingMeta: { title: string; icon: React.ReactNode } | null;
  resizeDrag: ResizeDragState | null;
}

export const WorkspaceDragOverlays: React.FC<WorkspaceDragOverlaysProps> = ({
  locale,
  dropTarget,
  paneDrag,
  draggingMeta,
  resizeDrag
}) => (
  <>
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
  </>
);
