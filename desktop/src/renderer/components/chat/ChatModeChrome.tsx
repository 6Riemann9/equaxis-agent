import React, { useEffect } from "react";
import { Lock, X } from "lucide-react";
import type { PermissionMode } from "@shared/protocol";
import { translate, useT, type Locale } from "../../lib/i18n";
import { hasVisibleBlockingOverlay } from "../../lib/useFocusTrap";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import { useDesktopStore } from "../../store/useDesktopStore";
import { ChatThreadPane } from "../ChatThreadPane";

const SideChatPane = React.lazy(() =>
  import("../SideChatPane").then((m) => ({ default: m.SideChatPane }))
);

export type SplitCompareSide = "left" | "right" | "top" | "bottom";

export interface SplitCompareGeometry {
  isVerticalSplit: boolean;
  compareFirst: boolean;
  splitBorderClass: string;
}

export function resolveSplitCompareGeometry(splitCompareSide: SplitCompareSide): SplitCompareGeometry {
  const isVerticalSplit = splitCompareSide === "top" || splitCompareSide === "bottom";
  const compareFirst = splitCompareSide === "left" || splitCompareSide === "top";
  const splitBorderClass =
    splitCompareSide === "left"
      ? "border-r"
      : splitCompareSide === "top"
        ? "border-b"
        : splitCompareSide === "bottom"
          ? "border-t"
          : "border-l";
  return { isVerticalSplit, compareFirst, splitBorderClass };
}

export const ChatModeSideChatDrawer: React.FC<{
  open: boolean;
  locale: Locale;
  onClose: () => void;
}> = ({ open, locale, onClose }) => {
  const t = useT(locale);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isImeComposingKeyEvent(e)) return;
      const st = useDesktopStore.getState();
      if (st.settingsOpen || st.commandPaletteOpen || st.shortcutCheatsheetOpen) return;
      if (
        hasVisibleBlockingOverlay(
          document,
          '[role="dialog"], [role="alertdialog"], [data-equaxis-select-portal="true"], [role="listbox"]'
        )
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <aside
      data-testid="chat-mode-sidechat-drawer"
      className="flex h-full w-80 shrink-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-canvas)] lg:w-96"
    >
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3 text-[12px]">
        <span className="font-semibold text-[var(--text-primary)]">{t("ccs.chat.sideAskTitle")}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("ccs.chat.closeSideChat")}
          title={t("ccs.chat.closeSideChat")}
          className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="min-h-0 flex-1">
        <React.Suspense fallback={null}>
          <SideChatPane />
        </React.Suspense>
      </div>
    </aside>
  );
};

export const ChatModePlanBanner: React.FC<{
  permissionMode: PermissionMode;
  locale: Locale;
  onExitPlan: () => void;
}> = ({ permissionMode, locale, onExitPlan }) => {
  const t = useT(locale);
  if (permissionMode !== "plan") return null;
  return (
    <div
      data-testid="chat-mode-plan-banner"
      className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] px-4 py-2 text-[12px]"
    >
      <div className="flex items-center gap-2 text-[var(--status-warn)]">
        <Lock className="h-3.5 w-3.5 shrink-0" />
        <span className="font-semibold">{translate(locale, "planBannerTitle")}</span>
        <span className="hidden text-[var(--text-secondary)] md:inline">
          — {translate(locale, "planBannerDesc")}
        </span>
      </div>
      <button
        type="button"
        onClick={onExitPlan}
        className="shrink-0 rounded-md border border-[var(--status-warn)]/40 bg-[var(--bg-surface)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
      >
        {t("ccs.chat.exitPlan")}
      </button>
    </div>
  );
};

export const ChatModeSplitComparePane: React.FC<{
  splitSessionId: string | null;
  splitBorderClass: string;
  onCloseSplit: () => void;
}> = ({ splitSessionId, splitBorderClass, onCloseSplit }) => {
  if (!splitSessionId) return null;
  return (
    <div
      data-testid="chat-mode-split-compare"
      className={`flex min-h-0 min-w-0 flex-1 flex-col ${splitBorderClass} border-[var(--border-subtle)] bg-[var(--bg-canvas)]`}
    >
      <ChatThreadPane
        sessionId={splitSessionId}
        isSplitCompare
        findScopeId={`chat-compare:${splitSessionId}`}
        isPrimaryFindPane={false}
        onCloseSplit={onCloseSplit}
      />
    </div>
  );
};
