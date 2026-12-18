import React from "react";
import { createPortal } from "react-dom";
import { ClipboardPaste, Copy, Eraser, Send, TextSelect } from "lucide-react";
import { useT, type Locale } from "../../lib/i18n";

export interface TerminalContextMenuProps {
  menuRef: React.RefObject<HTMLDivElement | null>;
  left: number;
  top: number;
  hasSelection: boolean;
  canSendOutput: boolean;
  shortcutLabels: { copy: string; paste: string };
  locale: Locale;
  onCopy: () => void;
  onPaste: () => void;
  onSelectAll: () => void;
  onClear: () => void;
  onSendToChat: () => void;
}

/** 终端右键上下文菜单（通过 Portal 挂到 `document.body`，避开父容器裁切）。 */
export const TerminalContextMenu: React.FC<TerminalContextMenuProps> = ({
  menuRef,
  left,
  top,
  hasSelection,
  canSendOutput,
  shortcutLabels,
  locale,
  onCopy,
  onPaste,
  onSelectAll,
  onClear,
  onSendToChat
}) => {
  const t = useT(locale);
  const menuItemCls =
    "flex w-full items-center justify-between gap-4 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:pointer-events-none disabled:opacity-40";
  const kbdCls =
    "rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/75 px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]";

  const entries: Array<{
    id: string;
    testId: string;
    label: string;
    icon: React.ReactNode;
    shortcut?: string;
    disabled?: boolean;
    dividerBefore?: boolean;
    onSelect: () => void;
  }> = [
    {
      id: "copy",
      testId: "terminal-ctx-copy",
      label: t("vm.terminal.copy"),
      icon: <Copy className="h-3.5 w-3.5 text-[var(--accent-primary)]" />,
      shortcut: shortcutLabels.copy,
      disabled: !hasSelection,
      onSelect: onCopy
    },
    {
      id: "paste",
      testId: "terminal-ctx-paste",
      label: t("vm.terminal.paste"),
      icon: <ClipboardPaste className="h-3.5 w-3.5 text-[var(--accent-primary)]" />,
      shortcut: shortcutLabels.paste,
      onSelect: onPaste
    },
    {
      id: "select-all",
      testId: "terminal-ctx-select-all",
      label: t("vm.terminal.selectAll"),
      icon: <TextSelect className="h-3.5 w-3.5 text-[var(--text-secondary)]" />,
      dividerBefore: true,
      onSelect: onSelectAll
    },
    {
      id: "clear",
      testId: "terminal-ctx-clear",
      label: t("vm.terminal.clear"),
      icon: <Eraser className="h-3.5 w-3.5 text-[var(--text-secondary)]" />,
      onSelect: onClear
    },
    {
      id: "send-to-chat",
      testId: "terminal-ctx-send-to-chat",
      label: t("vm.terminal.sendToChat"),
      icon: <Send className="h-3.5 w-3.5 text-[var(--accent-primary)]" />,
      disabled: !canSendOutput,
      dividerBefore: true,
      onSelect: onSendToChat
    }
  ];

  const node = (
    <div
      ref={menuRef}
      role="menu"
      aria-label={t("vm.terminal.contextMenuAria")}
      data-testid="terminal-context-menu"
      style={{
        position: "fixed",
        left: `${left}px`,
        top: `${top}px`,
        zIndex: 1200,
        boxShadow: "var(--shadow-popover)"
      }}
      className="w-56 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1.5 text-[var(--text-primary)]"
    >
      {entries.map((entry) => (
        <React.Fragment key={entry.id}>
          {entry.dividerBefore && <div className="my-1 border-t border-[var(--border-subtle)]" />}
          <button
            type="button"
            role="menuitem"
            data-testid={entry.testId}
            disabled={entry.disabled}
            onClick={entry.onSelect}
            className={menuItemCls}
          >
            <span className="flex items-center gap-2">
              {entry.icon}
              <span>{entry.label}</span>
            </span>
            {entry.shortcut && <span className={kbdCls}>{entry.shortcut}</span>}
          </button>
        </React.Fragment>
      ))}
    </div>
  );

  return typeof document !== "undefined" && document.body ? createPortal(node, document.body) : node;
};
