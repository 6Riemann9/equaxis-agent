import React from "react";
import { ArrowLeftRight, PictureInPicture2, RotateCcw } from "lucide-react";
import type { WorkspacePaneId } from "@shared/protocol";
import type { TranslatorFn } from "../../lib/i18n";
import { isSessionPaneId } from "../../lib/split-layout";
import type { SecondaryPaneId } from "../../store/useDesktopStore";
import { EqIcon } from "../EquaxisIcons";
import { DockPositionIcon } from "../icons/ChromeMotionIcons";

interface WorkspaceDockMenuContentProps {
  paneId: WorkspacePaneId;
  isMultiPane: boolean;
  isMax: boolean;
  activeDockSide: "left" | "right" | "top" | "bottom" | null;
  t: TranslatorFn;
  onMovePane: (paneId: WorkspacePaneId, zone: "root-left" | "root-right" | "root-top" | "root-bottom") => void;
  onToggleMaximize: (paneId: WorkspacePaneId | null) => void;
  onMinimizePane: (paneId: SecondaryPaneId) => void;
  onToggleSplitDirection: (paneId: WorkspacePaneId) => void;
  onResetLayout: () => void;
  onCloseMenu: () => void;
}

export const WorkspaceDockMenuContent: React.FC<WorkspaceDockMenuContentProps> = ({
  paneId,
  isMultiPane,
  isMax,
  activeDockSide,
  t,
  onMovePane,
  onToggleMaximize,
  onMinimizePane,
  onToggleSplitDirection,
  onResetLayout,
  onCloseMenu
}) => (
  <div role="menu" aria-label={t("a11y.paneActions")}>
    {isMultiPane && !isMax && (
      <>
        <div className="px-1 pb-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
          {t("vm.workspace.moveTo")}
        </div>
        <div className="grid grid-cols-4 gap-1 pb-1">
          {(
            [
              { side: "left" as const, zone: "root-left" as const, tip: t("vm.workspace.moveToLeft") },
              { side: "right" as const, zone: "root-right" as const, tip: t("vm.workspace.moveToRight") },
              { side: "top" as const, zone: "root-top" as const, tip: t("vm.workspace.moveToTop") },
              { side: "bottom" as const, zone: "root-bottom" as const, tip: t("vm.workspace.moveToBottom") }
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
                  onMovePane(paneId, opt.zone);
                  onCloseMenu();
                }}
                className={`group relative flex h-8 items-center justify-center rounded-lg transition-colors ${
                  isActiveSide
                    ? "bg-[var(--accent-soft)] text-[var(--accent-primary)] ring-1 ring-[var(--accent-primary)]/40"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <DockPositionIcon side={opt.side} />
              </button>
            );
          })}
        </div>
        <div className="my-1.5 border-t border-[var(--border-subtle)]" />
      </>
    )}

    <div className="space-y-0.5">
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onToggleMaximize(isMax ? null : paneId);
          onCloseMenu();
        }}
        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        {isMax ? (
          <EqIcon name="minimize-2" size={14} className="h-3.5 w-3.5 text-[var(--text-muted)]" />
        ) : (
          <EqIcon name="maximize-2" size={14} className="h-3.5 w-3.5 text-[var(--text-muted)]" />
        )}
        <span>{isMax ? t("vm.workspace.restore") : t("vm.workspace.maximize")}</span>
      </button>

      {paneId !== "chat" && !isSessionPaneId(paneId) && !isMax && (
        <button
          type="button"
          role="menuitem"
          data-testid={`pane-minimize-btn-${paneId}`}
          onClick={() => {
            onMinimizePane(paneId as SecondaryPaneId);
            onCloseMenu();
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <PictureInPicture2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <span>{t("vm.workspace.minimizePreview")}</span>
        </button>
      )}

      {isMultiPane && !isMax && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onToggleSplitDirection(paneId);
            onCloseMenu();
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <ArrowLeftRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <span>{t("vm.workspace.toggleSplitAxis")}</span>
        </button>
      )}

      {isMultiPane && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onResetLayout();
            onCloseMenu();
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <RotateCcw className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <span>{t("vm.workspace.resetLayout")}</span>
        </button>
      )}
    </div>
  </div>
);
