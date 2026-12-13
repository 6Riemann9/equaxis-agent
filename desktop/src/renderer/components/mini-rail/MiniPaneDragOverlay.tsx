import React from "react";
import { useT, type Locale } from "../../lib/i18n";
import { getMiniPaneMeta } from "./MiniPaneBadge";
import type { MiniDragState } from "./useMiniPaneDrag";

export const MiniPaneDragOverlay: React.FC<{
  miniDrag: MiniDragState;
  dropZoneWidth: number;
  isMultiPane: boolean;
  locale: Locale;
}> = ({ miniDrag, dropZoneWidth, isMultiPane, locale }) => {
  const t = useT(locale);
  const draggingMeta = getMiniPaneMeta(miniDrag.paneId, locale);

  return (
    <>
      <div
        style={{ width: dropZoneWidth }}
        className={`pointer-events-none absolute bottom-2.5 z-[35] flex items-start justify-center rounded-xl border-2 border-dashed border-[var(--accent-primary)]/75 bg-[var(--accent-primary)]/10 pt-2 transition-all duration-75 ${
          miniDrag.targetSide === "left" ? "left-2.5" : "right-2.5"
        } ${isMultiPane ? "top-[46px]" : "top-2.5"}`}
      >
        <span
          style={{ boxShadow: "var(--shadow-popover)" }}
          className="rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--bg-elevated)]/95 px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)]"
        >
          {miniDrag.targetSide === "left" ? t("ccs.mini.dockLeft") : t("ccs.mini.dockRight")}
        </span>
      </div>

      <div
        style={{
          left: miniDrag.currentX + 14,
          top: miniDrag.currentY + 14,
          boxShadow: "var(--shadow-popover)"
        }}
        className="pointer-events-none fixed z-50 flex items-center gap-2 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
      >
        {draggingMeta.icon}
        <span className="font-medium">{draggingMeta.title}</span>
        <span className="text-[11px] text-[var(--accent-primary)]">
          ·{" "}
          {miniDrag.targetSide === "left" ? t("ccs.mini.sideLeft") : t("ccs.mini.sideRight")}
        </span>
      </div>

      <div className="fixed inset-0 z-40 cursor-grabbing select-none" />
    </>
  );
};
