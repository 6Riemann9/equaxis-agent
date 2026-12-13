import { useEffect, type RefObject } from "react";
import { isReducedMotionActive } from "../lib/spring";
import { hasVisibleBlockingOverlay } from "../lib/useFocusTrap";
import { useDesktopStore } from "../store/useDesktopStore";

/** Consume the request after the primary composer mounts, even on a lazy route change. */
export function useQuickEntryFocus(ref: RefObject<HTMLTextAreaElement | null>, isPrimary: boolean) {
  const pending = useDesktopStore((s) => s.quickEntryPending);
  useEffect(() => {
    if (!pending || !isPrimary) return;
    const frame = requestAnimationFrame(() => {
      if (!useDesktopStore.getState().quickEntryPending) return;
      useDesktopStore.setState({ quickEntryPending: false });
      const input = ref.current;
      if (!input || hasVisibleBlockingOverlay(document, '[role="dialog"]')) return;
      input.focus();
      if (!isReducedMotionActive()) {
        input.closest("[data-composer-root]")?.animate?.(
          [{ opacity: 0.75 }, { opacity: 1 }], { duration: 180, easing: "ease-out" }
        );
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [pending, isPrimary, ref]);
}
