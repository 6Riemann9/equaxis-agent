import { useEffect, useRef, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import { isImeComposingKeyEvent } from "./useImeSafeEnter";

export interface MenuAnchor {
  target: EventTarget;
  clientX: number;
  clientY: number;
}

/** Use the focused element as the anchor for a keyboard-invoked context menu. */
export function contextMenuTrigger(
  open: ((anchor: MenuAnchor) => void) | undefined,
  { bypass, focusable = false }: { bypass?: (target: EventTarget) => boolean; focusable?: boolean } = {}
) {
  if (!open) return {};
  return {
    "aria-keyshortcuts": "Shift+F10",
    tabIndex: focusable ? 0 : undefined,
    onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey ||
          isImeComposingKeyEvent(event) || bypass?.(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      const anchor = event.target instanceof HTMLElement ? event.target : event.currentTarget;
      const rect = anchor.getBoundingClientRect();
      open({
        target: anchor,
        clientX: rect.left + Math.min(rect.width / 2, 24),
        clientY: rect.top + Math.min(rect.height, 32)
      });
    },
    onContextMenu(event: MouseEvent<HTMLElement>) {
      if (event.defaultPrevented || event.shiftKey || bypass?.(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      open(event);
    }
  };
}

/** One keyboard owner per popup. Keep the focus inside the menu until it is dismissed. */
export function useMenuNavigation(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  onClose: () => void
) {
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const menu = ref.current;
    if (!active || !menu) return;
    const previous = document.activeElement;
    const items = () => Array.from(menu.querySelectorAll<HTMLButtonElement>(
      'button:not(:disabled):not([aria-disabled="true"])'
    )).filter(item => item.getClientRects().length > 0 && !item.closest('[inert], [aria-hidden="true"]'));
    const restore = () => {
      if (previous instanceof HTMLElement && previous.isConnected &&
          (menu.contains(document.activeElement) || document.activeElement === document.body)) {
        previous.focus({ preventScroll: true });
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposingKeyEvent(event)) return;
      if (event.key === "Escape" || (event.key === "Tab" && menu.role === "menu")) {
        if (event.key === "Escape") event.preventDefault();
        event.stopPropagation();
        restore();
        close.current();
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          !(event.target instanceof HTMLButtonElement)) return;
      const list = items();
      if (!list.length) return;
      const index = list.indexOf(event.target);
      let next: number;
      switch (event.key) {
        case "ArrowUp": next = (index + list.length - 1) % list.length; break;
        case "ArrowDown": next = (index + 1) % list.length; break;
        case "Home": next = 0; break;
        case "End": next = list.length - 1; break;
        default: return;
      }
      event.preventDefault();
      event.stopPropagation();
      list[next].focus();
    };
    items()[0]?.focus({ preventScroll: true });
    menu.addEventListener("keydown", onKeyDown);
    return () => {
      menu.removeEventListener("keydown", onKeyDown);
      restore();
    };
  }, [active, ref]);
}
