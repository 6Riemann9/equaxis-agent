import React, { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { clampFloatingPosition } from "../../lib/chat-interactions";
import { type Locale, useT } from "../../lib/i18n";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";

export interface SelectionPopoverPosition {
  text: string;
  left: number;
  top: number;
}

export interface ChatSelectionPopoverProps {
  containerRef: React.RefObject<HTMLElement | null>;
  locale: Locale;
  onQuote: (selectedText: string) => void;
  onSideAsk: (selectedText: string) => void;
  forceVisibleState?: SelectionPopoverPosition | null;
}

function isEditableElement(node: Node | null): boolean {
  const el = node instanceof HTMLElement ? node : node?.parentElement;
  if (!el) return false;
  return Boolean(el.closest("input, textarea, select, [contenteditable='true']"));
}

function readSelectionInsideContainer(
  container: HTMLElement | null
): SelectionPopoverPosition | null {
  if (!container || typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const text = sel.toString().trim();
  if (!text) return null;
  const range = sel.getRangeAt(0);
  const anchorNode = range.commonAncestorContainer;
  if (!container.contains(anchorNode) || isEditableElement(anchorNode)) {
    return null;
  }
  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) return null;
  const { left, top } = clampFloatingPosition(
    { x: rect.left + rect.width / 2 - 115, y: rect.bottom + 8 },
    { width: 236, height: 34 },
    { width: window.innerWidth, height: window.innerHeight }
  );
  return { text, left, top };
}

/**
 * 对话线程左键文本选区悬浮栏：`引用 Ctrl+L` 与 `旁路提问 Ctrl+E`。
 */
export const ChatSelectionPopover: React.FC<ChatSelectionPopoverProps> = ({
  containerRef,
  locale,
  onQuote,
  onSideAsk,
  forceVisibleState = null
}) => {
  const t = useT(locale);
  const [popover, setPopover] = useState<SelectionPopoverPosition | null>(forceVisibleState);

  const refreshSelection = useCallback(() => {
    setPopover(readSelectionInsideContainer(containerRef.current));
  }, [containerRef]);

  useEffect(() => {
    if (forceVisibleState) {
      setPopover(forceVisibleState);
      return;
    }
    const container = containerRef.current;
    if (!container) return;

    const handleMouseUp = () => {
      window.requestAnimationFrame(refreshSelection);
    };
    const handleSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        setPopover(null);
      }
    };
    const handleScroll = () => setPopover(null);
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingKeyEvent(e)) return;
      if (e.key === "Escape") {
        setPopover(null);
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (!mod || e.altKey || e.shiftKey) return;
      const lower = e.key.toLowerCase();
      if (lower !== "l" && lower !== "e") return;
      const current = readSelectionInsideContainer(container);
      if (!current) return;
      e.preventDefault();
      e.stopPropagation();
      setPopover(null);
      window.getSelection()?.removeAllRanges();
      if (lower === "l") onQuote(current.text);
      else onSideAsk(current.text);
    };

    document.addEventListener("mouseup", handleMouseUp);
    container.addEventListener("scroll", handleScroll, { passive: true });
    document.addEventListener("selectionchange", handleSelectionChange);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("mouseup", handleMouseUp);
      container.removeEventListener("scroll", handleScroll);
      document.removeEventListener("selectionchange", handleSelectionChange);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [containerRef, forceVisibleState, onQuote, onSideAsk, refreshSelection]);

  if (!popover) return null;

  const pillNode = (
    <div
      role="toolbar"
      aria-label={`${t("ccs.chat.quoteAction")} / ${t("ccs.chat.sideAskAction")}`}
      data-testid="chat-selection-popover"
      onMouseDown={(e) => e.preventDefault()}
      style={{
        position: "fixed",
        left: `${popover.left}px`,
        top: `${popover.top}px`,
        boxShadow: "var(--shadow-popover)"
      }}
      className="z-50 inline-flex items-center overflow-hidden rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[12px] text-[var(--text-primary)]"
    >
      <button
        type="button"
        data-testid="selection-quote-btn"
        onClick={() => {
          const selected = popover.text;
          setPopover(null);
          if (typeof window !== "undefined") window.getSelection()?.removeAllRanges();
          onQuote(selected);
        }}
        className="inline-flex items-center gap-1.5 px-3 py-1 transition-colors hover:bg-[var(--bg-hover)]"
      >
        <span className="font-medium">{t("ccs.chat.quoteAction")}</span>
        <kbd className="font-mono text-[10.5px] text-[var(--text-muted)]">
          {formatShortcutForDisplay("Mod+L")}
        </kbd>
      </button>
      <span className="h-4 w-px bg-[var(--border-subtle)]" />
      <button
        type="button"
        data-testid="selection-side-ask-btn"
        onClick={() => {
          const selected = popover.text;
          setPopover(null);
          if (typeof window !== "undefined") window.getSelection()?.removeAllRanges();
          onSideAsk(selected);
        }}
        className="inline-flex items-center gap-1.5 px-3 py-1 transition-colors hover:bg-[var(--bg-hover)]"
      >
        <span className="font-medium">{t("ccs.chat.sideAskAction")}</span>
        <kbd className="font-mono text-[10.5px] text-[var(--text-muted)]">
          {formatShortcutForDisplay("Mod+E")}
        </kbd>
      </button>
    </div>
  );

  return typeof document !== "undefined" && document.body
    ? createPortal(pillNode, document.body)
    : pillNode;
};
