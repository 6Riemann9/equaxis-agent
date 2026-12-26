import { useCallback, useEffect, useRef, useState } from "react";
import { clampFloatingPosition } from "../../lib/chat-interactions";
import { getDesktopClient } from "../../lib/client";
import { useT } from "../../lib/i18n";
import {
  getTerminalShortcutLabels,
  pruneTerminalReplaySnapshots,
  readTerminalPrefs,
  resolveTerminalPlatform,
  writeTerminalPrefs,
  type TerminalPrefs
} from "../../lib/terminal-helpers";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import { useDesktopStore, type TerminalTabItem } from "../../store/useDesktopStore";
import { ensureBackgroundPtyListener } from "./terminal-bg-listener";
import type {
  TerminalContextMenuOpenPayload,
  TerminalContextMenuState,
  TerminalSearchResults,
  TerminalSurfaceHandlers
} from "./terminal-surface-types";

export function computeTerminalMoreMenuPosition(
  rect: Pick<DOMRect, "bottom" | "right">,
  viewport: { width: number; height: number }
): { top: number; left: number } {
  return {
    top: Math.max(8, Math.min(rect.bottom + 6, viewport.height - 220)),
    left: Math.max(8, Math.min(rect.right - 224, viewport.width - 232))
  };
}

export function useTerminalPaneController(compact: boolean) {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const openPanes = useDesktopStore((s) => s.openPanes);
  const minimizedPanes = useDesktopStore((s) => s.minimizedPanes);
  const maximizedPane = useDesktopStore((s) => s.maximizedPane);
  const terminalTabs = useDesktopStore((s) => s.terminalTabs);
  const activeTerminalTabId = useDesktopStore((s) => s.activeTerminalTabId);

  const addTerminalTab = useDesktopStore((s) => s.addTerminalTab);
  const closeTerminalTab = useDesktopStore((s) => s.closeTerminalTab);
  const restartTerminalTab = useDesktopStore((s) => s.restartTerminalTab);
  const setActiveTerminalTab = useDesktopStore((s) => s.setActiveTerminalTab);
  const appendToComposer = useDesktopStore((s) => s.appendToComposer);

  const [prefs, setPrefs] = useState<TerminalPrefs>(() => readTerminalPrefs());
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [subMenu, setSubMenu] = useState<"cursor" | "scrollback" | null>(null);
  const [contextMenu, setContextMenu] = useState<TerminalContextMenuState | null>(null);
  const [copiedFeedback, setCopiedFeedback] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchResults, setSearchResults] = useState<TerminalSearchResults>({
    resultIndex: -1,
    resultCount: 0
  });

  const menuRef = useRef<HTMLDivElement>(null);
  const menuPopoverRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const surfaceHandlersRef = useRef<Record<string, TerminalSurfaceHandlers>>({});

  const t = useT(locale);
  const activeTab = terminalTabs.find((tab) => tab.id === activeTerminalTabId) ?? terminalTabs[0] ?? null;
  const activeTabId = activeTab?.id ?? null;
  const paneVisible = compact
    ? minimizedPanes.includes("terminal")
    : openPanes.includes("terminal") && (!maximizedPane || maximizedPane === "terminal");

  const closeContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  const openSearchBar = useCallback(() => {
    setContextMenu(null);
    setMenuOpen(false);
    setSearchOpen(true);
    if (typeof window !== "undefined") {
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    }
  }, []);

  const closeSearchBar = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery("");
    setSearchResults({ resultIndex: -1, resultCount: 0 });
    for (const handlers of Object.values(surfaceHandlersRef.current)) {
      handlers.clearSearch();
    }
    if (activeTabId) {
      surfaceHandlersRef.current[activeTabId]?.focus();
    }
  }, [activeTabId]);

  const handleSearchResultsChange = useCallback(
    (tabId: string, result: TerminalSearchResults) => {
      if (tabId === activeTabId) setSearchResults(result);
    },
    [activeTabId]
  );

  const registerSurface = useCallback((id: string, handlers: TerminalSurfaceHandlers) => {
    surfaceHandlersRef.current[id] = handlers;
  }, []);

  const unregisterSurface = useCallback((id: string, handlers: TerminalSurfaceHandlers) => {
    if (surfaceHandlersRef.current[id] === handlers) {
      delete surfaceHandlersRef.current[id];
    }
  }, []);

  const triggerCopiedFeedback = useCallback(() => {
    setCopiedFeedback(true);
    if (copiedTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(copiedTimerRef.current);
    }
    if (typeof window !== "undefined") {
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedFeedback(false);
      }, 1500);
    }
  }, []);

  const openSurfaceContextMenu = useCallback((payload: TerminalContextMenuOpenPayload) => {
    const winW = typeof window !== "undefined" ? window.innerWidth : 1280;
    const winH = typeof window !== "undefined" ? window.innerHeight : 800;
    const pos = clampFloatingPosition(
      { x: payload.clientX, y: payload.clientY },
      { width: 224, height: 224 },
      { width: winW, height: winH }
    );
    setMenuOpen(false);
    setContextMenu({
      tabId: payload.tabId,
      left: pos.left,
      top: pos.top,
      hasSelection: payload.hasSelection,
      selectedText: payload.selectedText
    });
  }, []);

  useEffect(() => {
    ensureBackgroundPtyListener(getDesktopClient());
  }, []);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const liveIds = new Set(terminalTabs.map((item) => item.id));
    pruneTerminalReplaySnapshots(liveIds);
    for (const key of Object.keys(surfaceHandlersRef.current)) {
      if (!liveIds.has(key)) {
        delete surfaceHandlersRef.current[key];
      }
    }
  }, [terminalTabs]);

  useEffect(() => {
    if (!paneVisible || !activeTab || (contextMenu && contextMenu.tabId !== activeTab.id)) {
      setContextMenu(null);
    }
  }, [paneVisible, activeTab, contextMenu]);

  useMenuNavigation(contextMenuRef, Boolean(contextMenu), closeContextMenu);

  useEffect(() => {
    if (!contextMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!contextMenuRef.current?.contains(target)) {
        setContextMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingKeyEvent(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setContextMenu(null);
      }
    };
    const onDismiss = () => setContextMenu(null);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onDismiss);
    window.addEventListener("blur", onDismiss);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onDismiss);
      window.removeEventListener("blur", onDismiss);
    };
  }, [contextMenu]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0 || !activeTabId) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("button, input, textarea, [role='search']")) return;
      surfaceHandlersRef.current[activeTabId]?.focus();
    };
    viewport.addEventListener("mousedown", onMouseDown);
    return () => {
      viewport.removeEventListener("mousedown", onMouseDown);
    };
  }, [activeTabId]);

  useEffect(() => {
    if (!searchOpen) return;
    if (!activeTabId || !searchQuery) {
      setSearchResults({ resultIndex: -1, resultCount: 0 });
      if (activeTabId) surfaceHandlersRef.current[activeTabId]?.clearSearch();
      return;
    }
    surfaceHandlersRef.current[activeTabId]?.findNext(searchQuery, {
      caseSensitive: searchCaseSensitive,
      incremental: true
    });
  }, [searchOpen, searchQuery, searchCaseSensitive, activeTabId]);

  useEffect(() => {
    if (!menuOpen) {
      setSubMenu(null);
      return;
    }
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!menuRef.current?.contains(target) && !menuPopoverRef.current?.contains(target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingKeyEvent(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
        moreBtnRef.current?.focus({ preventScroll: true });
      }
    };
    const onResize = () => {
      if (moreBtnRef.current) {
        setMenuPos(
          computeTerminalMoreMenuPosition(moreBtnRef.current.getBoundingClientRect(), {
            width: window.innerWidth,
            height: window.innerHeight
          })
        );
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
  }, [menuOpen]);

  const updatePrefs = (patch: Partial<TerminalPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      writeTerminalPrefs(next);
      return next;
    });
  };

  const handleToggleMoreMenu = (buttonEl: HTMLButtonElement) => {
    if (menuOpen) {
      setMenuOpen(false);
      return;
    }
    setContextMenu(null);
    const winW = typeof window !== "undefined" ? window.innerWidth : 1280;
    const winH = typeof window !== "undefined" ? window.innerHeight : 800;
    setMenuPos(
      computeTerminalMoreMenuPosition(buttonEl.getBoundingClientRect(), { width: winW, height: winH })
    );
    setMenuOpen(true);
  };

  const handleClear = () => {
    if (!activeTab) return;
    surfaceHandlersRef.current[activeTab.id]?.clear();
    surfaceHandlersRef.current[activeTab.id]?.focus();
  };

  const handleSendOutputToAgent = (targetTab: TerminalTabItem | null = activeTab) => {
    if (!targetTab || !targetTab.recentOutput.trim()) return;
    const tail = targetTab.recentOutput.trim().slice(-2400);
    appendToComposer(`${t("vm.terminal.sendOutputPromptPrefix")}\n\`\`\`terminal\n${tail}\n\`\`\``);
  };

  const shortcutLabels = getTerminalShortcutLabels(resolveTerminalPlatform(getDesktopClient().platform));

  return {
    t,
    locale,
    cwd,
    terminalTabs,
    activeTab,
    activeTabId,
    paneVisible,
    addTerminalTab,
    closeTerminalTab,
    restartTerminalTab,
    setActiveTerminalTab,
    prefs,
    updatePrefs,
    menuOpen,
    menuPos,
    subMenu,
    setSubMenu,
    contextMenu,
    setContextMenu,
    copiedFeedback,
    searchOpen,
    searchQuery,
    setSearchQuery,
    searchCaseSensitive,
    setSearchCaseSensitive,
    searchResults,
    menuRef,
    menuPopoverRef,
    contextMenuRef,
    viewportRef,
    searchInputRef,
    moreBtnRef,
    surfaceHandlersRef,
    shortcutLabels,
    openSearchBar,
    closeSearchBar,
    handleSearchResultsChange,
    registerSurface,
    unregisterSurface,
    triggerCopiedFeedback,
    openSurfaceContextMenu,
    handleToggleMoreMenu,
    handleClear,
    handleSendOutputToAgent
  };
}
