import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Copy, ListTodo, Minimize2, MessageSquare, MessagesSquare, Sparkles } from "lucide-react";
import {
  clampFloatingPosition,
  truncateSelectionPreview
} from "../../lib/chat-interactions";
import { type Locale, useT } from "../../lib/i18n";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";

export interface ChatContextMenuState {
  open: boolean;
  left: number;
  top: number;
  selectedText: string;
  fallbackCopyText: string;
}

export interface ChatContextMenuActions {
  onCopy: (text: string) => void;
  onSideAsk: (selectedText: string) => void;
  onPlanSelection: (selectedText: string) => void;
  onCompact: () => void;
  onLearn: () => void;
  onGrillMe: () => void;
}

const CLOSED_MENU: ChatContextMenuState = {
  open: false,
  left: 0,
  top: 0,
  selectedText: "",
  fallbackCopyText: ""
};

const EDITABLE_BYPASS_SELECTOR =
  "input, textarea, select, [contenteditable='true'], [contenteditable=''], [data-testid='composer-card'], [data-chat-context-menu-ignore='true']";

interface ContextMenuTargetElementLike {
  tagName?: unknown;
  isContentEditable?: unknown;
  parentElement?: ContextMenuTargetElementLike | null;
  closest?: (selector: string) => unknown;
}

/**
 * 判断右键触发目标是否位于可编辑控件或 Composer 输入卡片内；命中时放行原生上下文菜单（保留剪切/复制/粘贴/全选）。
 */
export function shouldBypassChatContextMenu(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const candidate = target as ContextMenuTargetElementLike;
  const el =
    typeof candidate.tagName === "string" ||
    typeof candidate.closest === "function" ||
    typeof candidate.isContentEditable === "boolean"
      ? candidate
      : (candidate.parentElement ?? null);
  if (!el) return false;
  if (el.isContentEditable === true) return true;
  if (typeof el.tagName === "string") {
    const tag = el.tagName.toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      return true;
    }
  }
  return Boolean(typeof el.closest === "function" && el.closest(EDITABLE_BYPASS_SELECTOR));
}

/**
 * 管理对话消息流自定义右键菜单状态：按 `Shift+右键` 或点击可编辑输入区时直接放行系统原生菜单。
 */
export function useChatContextMenu(containerRef: React.RefObject<HTMLElement | null>) {
  const [menuState, setMenuState] = useState<ChatContextMenuState>(CLOSED_MENU);

  const closeMenu = useCallback(() => {
    setMenuState(CLOSED_MENU);
  }, []);

  const handleContextMenu = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (e.shiftKey || shouldBypassChatContextMenu(e.target)) {
        setMenuState((prev) => (prev.open ? CLOSED_MENU : prev));
        return;
      }
      e.preventDefault();

      let selectedText = "";
      if (typeof window !== "undefined" && containerRef.current) {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
          const range = sel.getRangeAt(0);
          if (containerRef.current.contains(range.commonAncestorContainer)) {
            selectedText = sel.toString().trim();
          }
        }
      }

      const targetEl = e.target as HTMLElement | null;
      const msgHolder = targetEl?.closest?.("[data-chat-message-root]") as HTMLElement | null;
      const copyTarget = msgHolder?.querySelector?.("[data-message-copy-value]") as HTMLElement | null;
      const fallbackCopyText = copyTarget?.getAttribute("data-message-copy-value") ?? "";

      const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1280;
      const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 800;
      const pos = clampFloatingPosition(
        { x: e.clientX, y: e.clientY },
        { width: 256, height: selectedText ? 290 : 250 },
        { width: viewportWidth, height: viewportHeight }
      );

      setMenuState({
        open: true,
        left: pos.left,
        top: pos.top,
        selectedText,
        fallbackCopyText
      });
    },
    [containerRef]
  );

  return { menuState, closeMenu, handleContextMenu };
}

export interface ChatContextMenuProps {
  state: ChatContextMenuState;
  locale: Locale;
  isRunning?: boolean;
  onClose: () => void;
  actions: ChatContextMenuActions;
}

/**
 * 对话区右键上下文菜单（支持复制、`/btw`、`/plan`、`/compact`、`/learn`、`/grill-me`）。
 */
export const ChatContextMenu: React.FC<ChatContextMenuProps> = ({
  state,
  locale,
  isRunning = false,
  onClose,
  actions
}) => {
  const t = useT(locale);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!state.open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingKeyEvent(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const onBlur = () => onClose();
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [state.open, onClose]);

  if (!state.open) return null;

  const copyPayload = state.selectedText || state.fallbackCopyText;
  const previewText = truncateSelectionPreview(state.selectedText);
  const itemCls =
    "flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:pointer-events-none disabled:opacity-40";
  const cmdBadgeCls =
    "rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]";

  const menuNode = (
    <div
      ref={menuRef}
      role="menu"
      data-testid="chat-context-menu"
      style={{
        position: "fixed",
        left: `${state.left}px`,
        top: `${state.top}px`,
        boxShadow: "var(--shadow-popover)"
      }}
      className="z-50 w-64 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1.5 text-[var(--text-primary)]"
    >
      {previewText && (
        <div className="mb-1 rounded-lg border-l-2 border-[var(--accent-primary)] bg-[var(--bg-surface)]/80 px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)]">
          “{previewText}”
        </div>
      )}

      <button
        type="button"
        role="menuitem"
        disabled={!copyPayload.trim()}
        onClick={() => {
          actions.onCopy(copyPayload);
          onClose();
        }}
        className={itemCls}
      >
        <span className="flex items-center gap-2">
          <Copy className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{t("ccs.chat.contextCopy")}</span>
        </span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          actions.onSideAsk(state.selectedText);
          onClose();
        }}
        className={itemCls}
      >
        <span className="flex items-center gap-2">
          <MessageSquare className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{t("ccs.chat.contextSideAsk")}</span>
        </span>
        <span className={cmdBadgeCls}>/btw</span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          actions.onPlanSelection(state.selectedText);
          onClose();
        }}
        className={itemCls}
      >
        <span className="flex items-center gap-2">
          <ListTodo className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
          <span>{t("ccs.chat.contextPlanSelection")}</span>
        </span>
        <span className={cmdBadgeCls}>/plan</span>
      </button>

      <div className="my-1 border-t border-[var(--border-subtle)]" />

      <button
        type="button"
        role="menuitem"
        disabled={isRunning}
        onClick={() => {
          actions.onCompact();
          onClose();
        }}
        className={itemCls}
      >
        <span className="flex items-center gap-2">
          <Minimize2 className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
          <span>{t("ccs.chat.contextCompact")}</span>
        </span>
        <span className={cmdBadgeCls}>/compact</span>
      </button>

      <button
        type="button"
        role="menuitem"
        disabled={isRunning}
        onClick={() => {
          actions.onLearn();
          onClose();
        }}
        className={itemCls}
      >
        <span className="flex items-center gap-2">
          <Sparkles className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
          <span>{t("ccs.chat.contextLearn")}</span>
        </span>
        <span className={cmdBadgeCls}>/learn</span>
      </button>

      <button
        type="button"
        role="menuitem"
        disabled={isRunning}
        onClick={() => {
          actions.onGrillMe();
          onClose();
        }}
        className={itemCls}
      >
        <span className="flex items-center gap-2">
          <MessagesSquare className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
          <span>{t("ccs.chat.contextGrillMe")}</span>
        </span>
        <span className={cmdBadgeCls}>/grill-me</span>
      </button>

      <div className="mt-1 border-t border-[var(--border-subtle)] px-2.5 pt-1.5 pb-0.5 text-[11px] text-[var(--text-muted)]">
        {t("ccs.chat.contextNativeHint")}
      </div>
    </div>
  );

  return typeof document !== "undefined" && document.body
    ? createPortal(menuNode, document.body)
    : menuNode;
};
