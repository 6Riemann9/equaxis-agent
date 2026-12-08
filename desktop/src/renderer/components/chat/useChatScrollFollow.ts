import {
  useCallback,
  useEffect,
  useLayoutEffect,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction
} from "react";
import type { useVirtualizer } from "@tanstack/react-virtual";
import {
  computeDistanceFromBottom,
  computeNextAutoFollowState,
  isNearBottom
} from "../../lib/scroll-follow";
import { computeAnchoredScrollTop } from "./LoadOlderMessagesBanner";

export interface PendingScrollAnchor {
  scrollHeight: number;
  scrollTop: number;
  firstMsgId?: string;
  prevLength?: number;
}

export interface UseChatScrollFollowOptions {
  targetSessionId: string | null;
  displayItems: ReadonlyArray<{ id: string }>;
  totalVirtualSize: number;
  hasMoreBefore: boolean;
  loadingOlder: boolean;
  hasMoreAfter: boolean;
  scrollParentRef: RefObject<HTMLDivElement | null>;
  virtualizer: ReturnType<typeof useVirtualizer<HTMLDivElement, Element>>;
  loadOlderMessages: (
    sessionId?: string,
    opts?: { limit?: number }
  ) => Promise<{ loaded: number }>;
  outerStickRef: MutableRefObject<boolean>;
  outerProgrammaticRef: MutableRefObject<boolean>;
  outerLastScrollTopRef: MutableRefObject<number>;
  pendingAnchorRef: MutableRefObject<PendingScrollAnchor | null>;
  scrollBottomTick: number;
  setStickToBottom: Dispatch<SetStateAction<boolean>>;
  setScrollBottomTick: Dispatch<SetStateAction<number>>;
  clearProgrammaticScrollTimer: () => void;
  markProgrammaticScroll: () => void;
}

/** 管理消息流虚拟列表的自动吸底、历史前插视口锚定与顶部触顶分页加载逻辑。 */
export function useChatScrollFollow(options: UseChatScrollFollowOptions) {
  const {
    targetSessionId,
    displayItems,
    totalVirtualSize,
    hasMoreBefore,
    loadingOlder,
    hasMoreAfter,
    scrollParentRef,
    virtualizer,
    loadOlderMessages,
    outerStickRef,
    outerProgrammaticRef,
    outerLastScrollTopRef,
    pendingAnchorRef,
    scrollBottomTick,
    setStickToBottom,
    setScrollBottomTick,
    clearProgrammaticScrollTimer,
    markProgrammaticScroll
  } = options;

  useEffect(() => clearProgrammaticScrollTimer, [clearProgrammaticScrollTimer]);

  useEffect(() => {
    outerStickRef.current = true;
    outerProgrammaticRef.current = false;
    clearProgrammaticScrollTimer();
    pendingAnchorRef.current = null;
    setStickToBottom(true);
    setScrollBottomTick((n) => n + 1);
  }, [
    targetSessionId,
    clearProgrammaticScrollTimer,
    outerStickRef,
    outerProgrammaticRef,
    pendingAnchorRef,
    setStickToBottom,
    setScrollBottomTick
  ]);

  useLayoutEffect(() => {
    const pending = pendingAnchorRef.current;
    const el = scrollParentRef.current;
    if (!pending || !el) return;

    const firstChanged = displayItems[0]?.id !== pending.firstMsgId;
    const heightIncreased = el.scrollHeight > pending.scrollHeight;
    if (!firstChanged && !heightIncreased) return;

    let nextScrollTop = computeAnchoredScrollTop(
      pending.scrollHeight,
      el.scrollHeight,
      pending.scrollTop
    );

    if (
      firstChanged &&
      pending.firstMsgId &&
      (displayItems.length <= (pending.prevLength ?? 0) || !heightIncreased)
    ) {
      const anchorIndex = displayItems.findIndex((m) => m.id === pending.firstMsgId);
      if (anchorIndex > 0) {
        const anchorEntry = virtualizer.getOffsetForIndex(anchorIndex, "start");
        const firstEntry = virtualizer.getOffsetForIndex(0, "start");
        if (anchorEntry && firstEntry) {
          const prependedDelta = Math.max(0, anchorEntry[0] - firstEntry[0]);
          nextScrollTop = Math.max(nextScrollTop, pending.scrollTop + prependedDelta);
        }
      }
    }

    if (Math.abs(nextScrollTop - el.scrollTop) > 0.5) {
      markProgrammaticScroll();
      el.scrollTop = nextScrollTop;
    }
    outerLastScrollTopRef.current = el.scrollTop;
    pendingAnchorRef.current = null;
  }, [
    displayItems,
    virtualizer,
    markProgrammaticScroll,
    scrollParentRef,
    pendingAnchorRef,
    outerLastScrollTopRef
  ]);

  useEffect(() => {
    if (!outerStickRef.current || displayItems.length === 0) return;
    const raf = window.requestAnimationFrame(() => {
      const el = scrollParentRef.current;
      if (!el || !outerStickRef.current) return;
      const vItems = virtualizer.getVirtualItems();
      const lastRendered = vItems.some((item) => item.index === displayItems.length - 1);
      if (lastRendered) {
        const dist = computeDistanceFromBottom(el);
        if (dist > 2) {
          const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
          if (Math.abs(targetTop - el.scrollTop) > 0.5) {
            markProgrammaticScroll();
            el.scrollTop = targetTop;
            outerLastScrollTopRef.current = el.scrollTop;
          }
        }
      } else {
        markProgrammaticScroll();
        virtualizer.scrollToIndex(displayItems.length - 1, { align: "end" });
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [
    displayItems,
    scrollBottomTick,
    virtualizer,
    markProgrammaticScroll,
    scrollParentRef,
    outerStickRef,
    outerLastScrollTopRef
  ]);

  // 内容折叠回缩到可视底部阈值内时自动恢复吸底状态，隐藏多余的「回到底部」悬浮按钮
  useEffect(() => {
    if (outerStickRef.current || hasMoreAfter) return;
    const raf = window.requestAnimationFrame(() => {
      const el = scrollParentRef.current;
      if (!el || outerStickRef.current) return;
      if (isNearBottom(el, 48)) {
        outerStickRef.current = true;
        setStickToBottom(true);
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [
    totalVirtualSize,
    displayItems.length,
    hasMoreAfter,
    scrollParentRef,
    outerStickRef,
    setStickToBottom
  ]);

  const handleLoadOlder = useCallback(async () => {
    if (!targetSessionId || !hasMoreBefore || loadingOlder) return;
    const el = scrollParentRef.current;
    if (el) {
      pendingAnchorRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        firstMsgId: displayItems[0]?.id,
        prevLength: displayItems.length
      };
    }
    outerStickRef.current = false;
    setStickToBottom(false);
    const res = await loadOlderMessages(targetSessionId);
    if (res.loaded === 0 && pendingAnchorRef.current) {
      pendingAnchorRef.current = null;
    }
  }, [
    targetSessionId,
    hasMoreBefore,
    loadingOlder,
    displayItems,
    loadOlderMessages,
    scrollParentRef,
    pendingAnchorRef,
    outerStickRef,
    setStickToBottom
  ]);

  const handleScroll = useCallback(() => {
    const el = scrollParentRef.current;
    if (!el) return;
    const wasProgrammatic = outerProgrammaticRef.current;
    const nextFollow = computeNextAutoFollowState({
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      currentFollow: outerStickRef.current,
      prevScrollTop: outerLastScrollTopRef.current,
      thresholdPx: 48,
      isProgrammatic: wasProgrammatic
    });
    outerProgrammaticRef.current = false;
    clearProgrammaticScrollTimer();
    outerLastScrollTopRef.current = el.scrollTop;
    if (nextFollow !== outerStickRef.current) {
      outerStickRef.current = nextFollow;
      setStickToBottom(nextFollow);
    }
    if (
      !wasProgrammatic &&
      el.scrollTop <= 32 &&
      !outerStickRef.current &&
      hasMoreBefore &&
      !loadingOlder
    ) {
      void handleLoadOlder();
    }
  }, [
    scrollParentRef,
    outerProgrammaticRef,
    outerStickRef,
    outerLastScrollTopRef,
    clearProgrammaticScrollTimer,
    setStickToBottom,
    hasMoreBefore,
    loadingOlder,
    handleLoadOlder
  ]);

  return {
    handleLoadOlder,
    handleScroll
  };
}
