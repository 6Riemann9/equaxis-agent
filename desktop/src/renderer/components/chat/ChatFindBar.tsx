import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EqIcon } from "../EquaxisIcons";
import type { ChatMessage } from "@shared/protocol";
import {
  findMatchesInMessages,
  shouldHandleChatFindShortcut,
  stepFindMatchIndex,
  type ChatFindHit,
  type ElementLike
} from "../../lib/chat-find";
import { useT, type Locale } from "../../lib/i18n";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import { useDesktopStore } from "../../store/useDesktopStore";

export interface ChatFindBarProps {
  open: boolean;
  query: string;
  currentIndex: number;
  totalHits: number;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  locale?: Locale;
  onQueryChange: (nextQuery: string) => void;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}

/** 对话区域悬浮页内搜索栏（支持计数、Enter/Shift+Enter 跳转与 Esc 关闭） */
export const ChatFindBar: React.FC<ChatFindBarProps> = ({
  open,
  query,
  currentIndex,
  totalHits,
  inputRef,
  locale,
  onQueryChange,
  onPrev,
  onNext,
  onClose
}) => {
  const t = useT(locale);
  if (!open) return null;

  const hasQuery = query.trim().length > 0;
  const countLabel = !hasQuery
    ? t("chatTools.findCount", { current: 0, total: 0 })
    : totalHits > 0
      ? t("chatTools.findCount", { current: currentIndex + 1, total: totalHits })
      : t("chatTools.findNoResults");

  const navBtnCls =
    "flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40";

  return (
    <div
      data-testid="chat-find-bar"
      role="search"
      aria-label={t("chatTools.findOpenLabel")}
      style={{ boxShadow: "var(--shadow-popover)" }}
      className="eq-modal-enter absolute right-4 top-3 z-30 flex w-[min(360px,calc(100%-2rem))] items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)]/95 px-2.5 py-1.5 backdrop-blur-md"
    >
      <EqIcon name="search" size={14} className="h-3.5 w-3.5 text-[var(--text-muted)]" />
      <input
        ref={inputRef}
        type="text"
        data-testid="chat-find-input"
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposingKeyEvent(e)) return;
          if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
          else if (e.key === "Enter") { e.preventDefault(); if (e.shiftKey) onPrev(); else onNext(); }
        }}
        placeholder={t("chatTools.findPlaceholder")}
        aria-label={t("chatTools.findPlaceholder")}
        className="min-w-0 flex-1 bg-transparent text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
      />
      <span data-testid="chat-find-count" role="status" aria-atomic="true" className={`shrink-0 tabular-nums font-mono text-[10.5px] ${hasQuery && totalHits === 0 ? "text-[var(--status-danger)]" : "text-[var(--text-muted)]"}`}>
        {countLabel}
      </span>
      <button type="button" data-testid="chat-find-prev-btn" disabled={totalHits === 0} onClick={onPrev} aria-label={t("chatTools.findPrev")} title={t("chatTools.findPrev")} className={navBtnCls}>
        <EqIcon name="chevron-up" size={14} className="h-3.5 w-3.5" />
      </button>
      <button type="button" data-testid="chat-find-next-btn" disabled={totalHits === 0} onClick={onNext} aria-label={t("chatTools.findNext")} title={t("chatTools.findNext")} className={navBtnCls}>
        <EqIcon name="chevron-down" size={14} className="h-3.5 w-3.5" />
      </button>
      <button type="button" data-testid="chat-find-close-btn" onClick={onClose} aria-label={t("chatTools.findClose")} title={t("chatTools.findClose")} className={navBtnCls}>
        <EqIcon name="x" size={14} className="h-3.5 w-3.5" />
      </button>
    </div>
  );
};

let lastActiveChatScopeId: string | null = null;

export interface VirtualizerScrollLike {
  scrollToIndex: (index: number, options?: { align?: "start" | "center" | "end" | "auto" }) => void;
}

/** 封装对话内 `Ctrl+F` 搜索状态、多窗格焦点仲裁与虚拟滚动定位逻辑 */
export function useChatFindController(options: {
  scopeId: string;
  isPrimaryPane: boolean;
  sessionId?: string | null;
  messages: readonly ChatMessage[];
  paneRootRef: React.RefObject<HTMLElement | null>;
  virtualizer: VirtualizerScrollLike;
  resolveScrollIndex?: (messageIndex: number, messageId: string) => number;
  onBeforeProgrammaticScroll?: () => void;
}) {
  const { scopeId, isPrimaryPane, sessionId, messages, paneRootRef, virtualizer, resolveScrollIndex, onBeforeProgrammaticScroll } = options;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [hitIndex, setHitIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const hits = useMemo(() => (open ? findMatchesInMessages(messages, query) : []), [open, messages, query]);
  const safeHitIndex = hits.length > 0 ? Math.min(hitIndex, hits.length - 1) : 0;
  const activeHit: ChatFindHit | null = hits[safeHitIndex] ?? null;
  const highlightQuery = open ? query.trim() : "";

  useEffect(() => {
    returnFocusRef.current = null;
    setOpen(false);
    setQuery("");
    setHitIndex(0);
  }, [sessionId]);

  const scrollToHit = useCallback(
    (hit: ChatFindHit | undefined) => {
      if (!hit) return;
      onBeforeProgrammaticScroll?.();
      const targetIndex = resolveScrollIndex
        ? resolveScrollIndex(hit.messageIndex, hit.messageId)
        : hit.messageIndex;
      virtualizer.scrollToIndex(targetIndex, { align: "center" });
    },
    [onBeforeProgrammaticScroll, resolveScrollIndex, virtualizer]
  );

  const handleQueryChange = useCallback(
    (nextQuery: string) => {
      setQuery(nextQuery);
      setHitIndex(0);
      const nextHits = findMatchesInMessages(messages, nextQuery);
      if (nextHits[0]) scrollToHit(nextHits[0]);
    },
    [messages, scrollToHit]
  );

  const handleStep = useCallback(
    (direction: 1 | -1) => {
      if (hits.length === 0) return;
      const next = stepFindMatchIndex(safeHitIndex, hits.length, direction);
      setHitIndex(next);
      scrollToHit(hits[next]);
    },
    [hits, safeHitIndex, scrollToHit]
  );

  const handleClose = useCallback(() => {
    const previous = returnFocusRef.current;
    returnFocusRef.current = null;
    // A pointer click in the transcript can move focus while find is still open.
    if (inputRef.current?.closest('[role="search"]')?.contains(document.activeElement)) {
      const fallback = paneRootRef.current?.querySelector<HTMLElement>('[role="log"]');
      const target = previous?.isConnected ? previous : fallback;
      target?.focus({ preventScroll: true });
    }
    setOpen(false);
    setQuery("");
    setHitIndex(0);
  }, [paneRootRef]);

  // 卸载时清理全局作用域记忆，防止切视图或关闭对比窗后 Ctrl+F 失灵
  useEffect(() => {
    return () => {
      if (lastActiveChatScopeId === scopeId) {
        lastActiveChatScopeId = null;
      }
    };
  }, [scopeId]);

  // 搜索栏打开期间即使焦点移至上一条/下一条按钮或消息列表，按 Esc 仍可收起并阻止向外冒泡
  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isImeComposingKeyEvent(e)) return;
      const st = useDesktopStore.getState();
      if (st.settingsOpen || st.commandPaletteOpen || st.shortcutCheatsheetOpen) return;
      const root = paneRootRef.current;
      const activeEl = document.activeElement;
      const focusInside = Boolean(root && activeEl && root.contains(activeEl));
      if (activeEl?.closest('[role="dialog"], [role="menu"], [role="listbox"]')) return;
      if (!focusInside && lastActiveChatScopeId !== scopeId) return;
      e.preventDefault();
      e.stopPropagation();
      handleClose();
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [open, paneRootRef, scopeId, handleClose]);

  // 命中跳转后确保已渲染的高亮 <mark>（含展开后的长消息/折叠区内部命中）进入可视区域
  useEffect(() => {
    if (!open || !highlightQuery || !activeHit || typeof window === "undefined") return;
    const raf = window.requestAnimationFrame(() => {
      const root = paneRootRef.current;
      if (!root) return;
      const target =
        root.querySelector<HTMLElement>('[data-testid="chat-find-highlight"][data-find-active="true"]') ??
        root.querySelector<HTMLElement>('[data-testid="chat-find-highlight"]');
      target?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, highlightQuery, activeHit, paneRootRef]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      const st = useDesktopStore.getState();
      const modalOpen = Boolean(st.settingsOpen || st.commandPaletteOpen || st.shortcutCheatsheetOpen);
      const root = paneRootRef.current;
      const activeEl = (typeof document !== "undefined" ? document.activeElement : null) as ElementLike | null;
      const ok = shouldHandleChatFindShortcut({
        key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey,
        defaultPrevented: e.defaultPrevented, isComposing: e.isComposing || e.keyCode === 229,
        modalOpen, hasMessages: messages.length > 0, isPrimaryPane,
        isLastActiveScope: lastActiveChatScopeId === scopeId, hasAnyActiveScope: lastActiveChatScopeId !== null,
        paneContainsActiveElement: Boolean(root && activeEl && root.contains(activeEl as Node)), activeElement: activeEl
      });
      if (!ok || document.activeElement?.closest('[role="dialog"], [role="menu"], [role="listbox"]')) return;
      e.preventDefault();
      e.stopPropagation();
      lastActiveChatScopeId = scopeId;
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && root?.contains(focused) && !inputRef.current?.closest('[role="search"]')?.contains(focused)) {
        returnFocusRef.current = focused;
      }
      setOpen(true);
      window.requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.select(); });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isPrimaryPane, messages.length, paneRootRef, scopeId]);

  const markScopeActive = useCallback(() => { lastActiveChatScopeId = scopeId; }, [scopeId]);
  const barProps: ChatFindBarProps = {
    open, query, currentIndex: safeHitIndex, totalHits: hits.length, inputRef,
    onQueryChange: handleQueryChange, onPrev: () => handleStep(-1), onNext: () => handleStep(1), onClose: handleClose
  };
  return { open, highlightQuery, activeHit, barProps, markScopeActive, closeFind: handleClose };
}
