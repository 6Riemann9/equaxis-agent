import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import type { ChatMessage } from "@shared/protocol";
import { groupMessagesIntoTurnItems } from "../../lib/chat-turn-groups";
import {
  computeDistanceFromBottom,
  computeNextAutoFollowState,
  isNearBottom
} from "../../lib/scroll-follow";
import { useDesktopStore } from "../../store/useDesktopStore";
import { computeAnchoredScrollTop } from "./LoadOlderMessagesBanner";

type DisplayTurnItem = ReturnType<typeof groupMessagesIntoTurnItems>[number];

interface PendingScrollAnchor {
  scrollHeight: number;
  scrollTop: number;
  firstMsgId?: string;
  prevLength?: number;
}

interface UseChatModeVirtualScrollParams {
  activeSessionId: string | null;
  isSessionRunning: boolean;
  messages: ChatMessage[];
  displayItems: DisplayTurnItem[];
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  loadingOlder: boolean;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  outerStickRef: React.MutableRefObject<boolean>;
  outerProgrammaticRef: React.MutableRefObject<boolean>;
  scrollBottomTick: number;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  clearProgrammaticScrollTimer: () => void;
  markProgrammaticScroll: () => void;
  setShowScrollBottom: React.Dispatch<React.SetStateAction<boolean>>;
  setScrollBottomTick: React.Dispatch<React.SetStateAction<number>>;
  loadOlderMessages: (sessionId: string) => Promise<{ loaded: number }>;
  loadLatestMessagesWindow: (sessionId: string) => Promise<unknown>;
}

export function useChatModeVirtualScroll({
  activeSessionId,
  isSessionRunning,
  messages,
  displayItems,
  hasMoreBefore,
  hasMoreAfter,
  loadingOlder,
  scrollRef,
  outerStickRef,
  outerProgrammaticRef,
  scrollBottomTick,
  virtualizer,
  clearProgrammaticScrollTimer,
  markProgrammaticScroll,
  setShowScrollBottom,
  setScrollBottomTick,
  loadOlderMessages,
  loadLatestMessagesWindow
}: UseChatModeVirtualScrollParams) {
  const outerLastScrollTopRef = useRef(0);
  const pendingAnchorRef = useRef<PendingScrollAnchor | null>(null);

  useEffect(() => clearProgrammaticScrollTimer, [clearProgrammaticScrollTimer]);

  useEffect(() => {
    outerStickRef.current = true;
    outerProgrammaticRef.current = false;
    clearProgrammaticScrollTimer();
    pendingAnchorRef.current = null;
    setShowScrollBottom(false);
    setScrollBottomTick((n) => n + 1);
  }, [
    activeSessionId,
    clearProgrammaticScrollTimer,
    outerProgrammaticRef,
    outerStickRef,
    setScrollBottomTick,
    setShowScrollBottom
  ]);

  useLayoutEffect(() => {
    const pending = pendingAnchorRef.current;
    const el = scrollRef.current;
    if (!pending || !el) return;

    const firstChanged = displayItems[0]?.id !== pending.firstMsgId;
    const heightIncreased = el.scrollHeight > pending.scrollHeight;
    if (!firstChanged && !heightIncreased) {
      if (!loadingOlder) {
        pendingAnchorRef.current = null;
      }
      return;
    }

    let nextScrollTop = computeAnchoredScrollTop(pending.scrollHeight, el.scrollHeight, pending.scrollTop);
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
  }, [displayItems, virtualizer, markProgrammaticScroll, loadingOlder, scrollRef]);

  // 跟随流式输出滚动到底部
  useEffect(() => {
    if (!outerStickRef.current || displayItems.length === 0) return;
    const raf = window.requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el || !outerStickRef.current) return;
      const vItems = virtualizer.getVirtualItems();
      const lastRendered = vItems.some((item) => item.index === displayItems.length - 1);
      if (lastRendered) {
        if (computeDistanceFromBottom(el) > 2) {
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
  }, [displayItems, scrollBottomTick, virtualizer, markProgrammaticScroll, outerStickRef, scrollRef]);

  const handleLoadOlder = useCallback(async () => {
    if (!activeSessionId || !hasMoreBefore || loadingOlder) return;
    const el = scrollRef.current;
    if (el) {
      pendingAnchorRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        firstMsgId: displayItems[0]?.id,
        prevLength: displayItems.length
      };
    }
    outerStickRef.current = false;
    setShowScrollBottom(true);
    const res = await loadOlderMessages(activeSessionId);
    if (res.loaded === 0 && pendingAnchorRef.current) {
      pendingAnchorRef.current = null;
    }
  }, [
    activeSessionId,
    hasMoreBefore,
    loadingOlder,
    displayItems,
    loadOlderMessages,
    outerStickRef,
    scrollRef,
    setShowScrollBottom
  ]);

  const handleScroll = () => {
    const el = scrollRef.current;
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
      setShowScrollBottom(!nextFollow);
    }
    if (!wasProgrammatic && el.scrollTop <= 32 && !outerStickRef.current && hasMoreBefore && !loadingOlder) {
      void handleLoadOlder();
    }
  };

  const scrollToBottom = async () => {
    if (activeSessionId && hasMoreAfter) {
      await loadLatestMessagesWindow(activeSessionId);
    }
    outerStickRef.current = true;
    const el = scrollRef.current;
    const latestMsgs = activeSessionId
      ? (useDesktopStore.getState().messagesBySession[activeSessionId] ?? messages)
      : messages;
    const latestLen = groupMessagesIntoTurnItems(latestMsgs, {
      isSessionRunning
    }).length;
    if (latestLen > 0) {
      if (!el || !isNearBottom(el, 2)) {
        markProgrammaticScroll();
      }
      virtualizer.scrollToIndex(latestLen - 1, { align: "end" });
    }
    setShowScrollBottom(false);
    setScrollBottomTick((n) => n + 1);
  };

  return {
    handleLoadOlder,
    handleScroll,
    scrollToBottom
  };
}
