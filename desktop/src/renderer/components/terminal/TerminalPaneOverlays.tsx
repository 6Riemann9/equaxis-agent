import React from "react";
import { getDesktopClient } from "../../lib/client";
import type { Locale } from "../../lib/i18n";
import type { getTerminalShortcutLabels } from "../../lib/terminal-helpers";
import type { TerminalTabItem } from "../../store/useDesktopStore";
import { writeTerminalClipboardText } from "./terminal-clipboard";
import { TerminalContextMenu } from "./TerminalContextMenu";
import type { TerminalContextMenuState, TerminalSurfaceHandlers } from "./terminal-surface-types";

type TerminalShortcutLabels = ReturnType<typeof getTerminalShortcutLabels>;

interface TerminalPaneContextMenuOverlayProps {
  contextMenu: TerminalContextMenuState | null;
  menuRef: React.RefObject<HTMLDivElement | null>;
  terminalTabs: TerminalTabItem[];
  activeTab: TerminalTabItem | null;
  surfaceHandlersRef: React.MutableRefObject<Record<string, TerminalSurfaceHandlers>>;
  shortcutLabels: TerminalShortcutLabels;
  locale: Locale;
  onDismiss: () => void;
  onCopied: () => void;
  onSendOutputToAgent: (targetTab: TerminalTabItem | null) => void;
}

export const TerminalPaneContextMenuOverlay: React.FC<TerminalPaneContextMenuOverlayProps> = ({
  contextMenu,
  menuRef,
  terminalTabs,
  activeTab,
  surfaceHandlersRef,
  shortcutLabels,
  locale,
  onDismiss,
  onCopied,
  onSendOutputToAgent
}) => {
  if (!contextMenu) return null;
  const targetTab = terminalTabs.find((item) => item.id === contextMenu.tabId) ?? activeTab;
  const focusTargetTerminal = () => {
    surfaceHandlersRef.current[contextMenu.tabId]?.focus();
    if (typeof window !== "undefined") {
      window.requestAnimationFrame(() => surfaceHandlersRef.current[contextMenu.tabId]?.focus());
    }
  };

  return (
    <TerminalContextMenu
      menuRef={menuRef}
      left={contextMenu.left}
      top={contextMenu.top}
      hasSelection={contextMenu.hasSelection}
      canSendOutput={Boolean(targetTab && targetTab.recentOutput.trim())}
      shortcutLabels={shortcutLabels}
      locale={locale}
      onCopy={() => {
        const handlers = surfaceHandlersRef.current[contextMenu.tabId];
        const selectedText = contextMenu.selectedText;
        onDismiss();
        void (async () => {
          if (handlers) await handlers.copySelection(selectedText);
          else if (await writeTerminalClipboardText(selectedText, getDesktopClient())) onCopied();
          focusTargetTerminal();
        })();
      }}
      onPaste={() => {
        const handlers = surfaceHandlersRef.current[contextMenu.tabId];
        onDismiss();
        focusTargetTerminal();
        if (handlers) void handlers.paste().finally(focusTargetTerminal);
      }}
      onSelectAll={() => {
        const handlers = surfaceHandlersRef.current[contextMenu.tabId];
        onDismiss();
        handlers?.selectAll();
        focusTargetTerminal();
      }}
      onClear={() => {
        const handlers = surfaceHandlersRef.current[contextMenu.tabId];
        onDismiss();
        handlers?.clear();
        focusTargetTerminal();
      }}
      onSendToChat={() => {
        onDismiss();
        onSendOutputToAgent(targetTab);
      }}
    />
  );
};
