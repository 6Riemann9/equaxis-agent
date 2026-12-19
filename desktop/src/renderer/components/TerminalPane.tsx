import React, { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Check, Eraser, MoreHorizontal, Plus, Search, Send } from "lucide-react";
import { getDesktopClient } from "../lib/client";
import { selectByLocale } from "../lib/i18n";
// 紧凑 preview 的快捷命令框通过 TerminalCompactPreview 复用 useImeSafeEnter 输入法防误发守卫
import {
  TERMINAL_SHELL_OPTIONS,
  extractTerminalBufferSnapshot,
  getXtermTheme,
  isXtermRendererAlive,
  registerMountedPtyConsumer,
  resolveTerminalPlatform,
  sanitizeTerminalExternalUrl,
  saveTerminalReplaySnapshot,
  type TerminalPrefs,
  type TerminalShellId
} from "../lib/terminal-helpers";
import { buildCodeFontStack, useDesktopStore } from "../store/useDesktopStore";
import { TerminalCompactPreview } from "./terminal/TerminalCompactPreview";
import { readTerminalClipboardText, writeTerminalClipboardText } from "./terminal/terminal-clipboard";
import { TerminalOptionsMenu } from "./terminal/TerminalOptionsMenu";
import { TerminalPaneContextMenuOverlay } from "./terminal/TerminalPaneOverlays";
import { TerminalSearchBar } from "./terminal/TerminalSearchBar";
import { TerminalTabStrip } from "./terminal/TerminalTabStrip";
import { attachTerminalInputAndClipboard, attachTerminalPtyBridge } from "./terminal/terminal-pty-bridge";
import type { TerminalSurfaceProps } from "./terminal/terminal-surface-types";
import { useTerminalPaneController } from "./terminal/useTerminalPaneController";
import { computeEffectiveTerminalFontSize, useTerminalSurfaceSync } from "./terminal/useTerminalSurfaceSync";
import { EquaxisSelect } from "./ui/EquaxisSelect";

export type { TerminalPrefs };
export { readTerminalClipboardText, writeTerminalClipboardText };

const TerminalSurface: React.FC<TerminalSurfaceProps> = ({
  tab,
  active,
  paneVisible,
  compact = false,
  prefs,
  registerSurfaceHandlers,
  unregisterSurfaceHandlers,
  onCopied,
  onOpenContextMenu,
  onOpenSearch,
  onSearchResultsChange
}) => {
  const brandTheme = useDesktopStore((s) => s.brandTheme);
  const codeFont = useDesktopStore((s) => s.settings.code.codeFont);
  const codeFontSize = useDesktopStore((s) => s.settings.code.codeFontSize);
  const setTerminalTabPty = useDesktopStore((s) => s.setTerminalTabPty);
  const markTerminalTabExited = useDesktopStore((s) => s.markTerminalTabExited);
  const markTerminalTabFailed = useDesktopStore((s) => s.markTerminalTabFailed);
  const appendTerminalOutput = useDesktopStore((s) => s.appendTerminalOutput);

  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const webglRef = useRef<WebglAddon | null>(null);
  const disposedRef = useRef(false);
  const ptyIdRef = useRef<string | null>(tab.ptyId);
  const brandThemeRef = useRef(brandTheme);
  brandThemeRef.current = brandTheme;
  const prefsRef = useRef<TerminalPrefs>(prefs);
  prefsRef.current = prefs;
  const registerSurfaceHandlersRef = useRef(registerSurfaceHandlers);
  registerSurfaceHandlersRef.current = registerSurfaceHandlers;
  const unregisterSurfaceHandlersRef = useRef(unregisterSurfaceHandlers);
  unregisterSurfaceHandlersRef.current = unregisterSurfaceHandlers;
  const onCopiedRef = useRef(onCopied);
  onCopiedRef.current = onCopied;
  const onOpenContextMenuRef = useRef(onOpenContextMenu);
  onOpenContextMenuRef.current = onOpenContextMenu;
  const onOpenSearchRef = useRef(onOpenSearch);
  onOpenSearchRef.current = onOpenSearch;
  const onSearchResultsChangeRef = useRef(onSearchResultsChange);
  onSearchResultsChangeRef.current = onSearchResultsChange;

  useEffect(() => {
    ptyIdRef.current = tab.ptyId;
    return registerMountedPtyConsumer(tab.ptyId);
  }, [tab.ptyId]);

  const effectiveFontSize = computeEffectiveTerminalFontSize(codeFontSize, compact);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const api = getDesktopClient();
    const initialPrefs = prefsRef.current;
    const platform = resolveTerminalPlatform(api.platform);
    const isWindows = platform === "win32";
    const term = new Terminal({
      cursorStyle: initialPrefs.cursorStyle,
      cursorBlink: initialPrefs.cursorBlink,
      fontSize: effectiveFontSize,
      lineHeight: compact ? 1.32 : 1.4,
      fontFamily: buildCodeFontStack(codeFont),
      theme: getXtermTheme(brandTheme),
      scrollback: initialPrefs.scrollback,
      allowProposedApi: true,
      ...(isWindows ? { windowsPty: { backend: "conpty" } } : {})
    });
    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon({ highlightLimit: 1000 });
    const webLinksAddon = new WebLinksAddon((event, uri) => {
      if (event.button !== 0 || term.hasSelection()) return;
      const safeUrl = sanitizeTerminalExternalUrl(uri);
      if (safeUrl && typeof api.openExternal === "function") {
        void api.openExternal(safeUrl).catch(() => {
          // catch-ok: 外部浏览器打开终端链接失败时不中断终端交互
        });
      }
    });
    term.loadAddon(fitAddon);
    term.loadAddon(searchAddon);
    term.loadAddon(webLinksAddon);

    let disposed = false;
    disposedRef.current = false;
    let opened = false;
    let webglAddon: WebglAddon | null = null;
    let webglFailed = false;
    let surface: HTMLElement | null = null;
    const isDisposed = () => disposed || disposedRef.current;

    const isRendererAlive = (instance: Terminal | null): boolean =>
      isXtermRendererAlive(
        instance as unknown as Parameters<typeof isXtermRendererAlive>[0],
        isDisposed()
      );

    const safeScrollToBottom = () => {
      if (!opened || !isRendererAlive(term)) return;
      try {
        term.scrollToBottom();
      } catch {
        // catch-ok: 终端卸载过渡态或渲染器重建瞬间 scrollToBottom 可能触发 xterm dimensions 竞态
      }
    };

    const disposeWebglSafely = () => {
      const currentWebgl = webglAddon ?? webglRef.current;
      webglAddon = null;
      webglRef.current = null;
      if (!currentWebgl) return;
      try {
        currentWebgl.dispose();
      } catch {
        // catch-ok: WebGL 上下文丢失或终端销毁时插件可能已提前释放
      }
    };

    const attachWebglIfVisible = () => {
      if (disposed || !opened || webglAddon || webglFailed) return;
      if (el.clientWidth < 16 || el.clientHeight < 16) return;
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => {
          if (isDisposed()) return;
          webglFailed = true;
          disposeWebglSafely();
        });
        term.loadAddon(webgl);
        webglAddon = webgl;
        webglRef.current = webgl;
      } catch {
        // catch-ok: WebGL 不可用或被宿主策略拦截时保留默认 DOM/Canvas 渲染器
        webglFailed = true;
      }
    };

    const handleContextMenu = (event: MouseEvent) => {
      if (disposed || !opened) return;
      event.preventDefault();
      event.stopPropagation();
      const hasSelection = term.hasSelection();
      const selectedText = hasSelection ? term.getSelection() : "";
      term.focus();
      onOpenContextMenuRef.current({
        tabId: tab.id,
        clientX: event.clientX,
        clientY: event.clientY,
        hasSelection,
        selectedText
      });
    };

    const clipboard = attachTerminalInputAndClipboard({
      term,
      api,
      platform,
      isDisposed,
      prefsRef,
      onCopiedRef,
      onOpenSearchRef
    });

    const ensureTerminalOpened = (): boolean => {
      if (disposed) return false;
      if (opened) {
        attachWebglIfVisible();
        return true;
      }
      // 隐藏（0x0）容器延迟到首次可见再 open，避免 xterm Viewport/WebGL 在不可见阶段产生半初始化渲染器
      if (el.clientWidth < 16 || el.clientHeight < 16) return false;
      term.open(el);
      opened = true;
      surface = term.element ?? el;
      surface.addEventListener("contextmenu", handleContextMenu, true);
      surface.addEventListener("paste", clipboard.handleNativePaste, true);
      attachWebglIfVisible();
      return true;
    };

    const safeFit = () => {
      if (disposed || el.clientWidth < 16 || el.clientHeight < 16) return;
      if (!ensureTerminalOpened()) return;
      if (!isRendererAlive(term)) return;
      try {
        fitAddon.fit();
      } catch {
        // catch-ok: 终端面板隐藏或零尺寸阶段 fit 计算异常安全跳过
      }
    };

    const searchResultsDisposable = searchAddon.onDidChangeResults?.((res) => {
      if (!disposed) {
        onSearchResultsChangeRef.current(tab.id, res);
      }
    });

    ensureTerminalOpened();
    termRef.current = term;
    fitRef.current = fitAddon;

    const ptyBridge = attachTerminalPtyBridge({
      tab,
      compact,
      term,
      searchAddon,
      api,
      el,
      ptyIdRef,
      brandThemeRef,
      prefsRef,
      onSearchResultsChangeRef,
      clipboard,
      isDisposed,
      safeFit,
      safeScrollToBottom,
      setTerminalTabPty,
      markTerminalTabExited,
      markTerminalTabFailed,
      appendTerminalOutput
    });
    registerSurfaceHandlersRef.current(tab.id, ptyBridge.surfaceHandlers);

    const ro = new ResizeObserver(() => {
      safeFit();
    });
    ro.observe(el);

    return () => {
      disposed = true;
      disposedRef.current = true;
      ro.disconnect();
      searchResultsDisposable?.dispose();
      clipboard.disposeSelectionListener();
      ptyBridge.dispose();
      unregisterSurfaceHandlersRef.current(tab.id, ptyBridge.surfaceHandlers);
      // 不在这里 kill PTY，保证缩小化悬浮与分屏布局调整时保留终端会话；仅关闭标签/窗口时由 store 销毁
      if (!compact) {
        const liveSnapTab = useDesktopStore.getState().terminalTabs.find((item) => item.id === tab.id);
        const latestCursor = liveSnapTab?.outputCursor ?? liveSnapTab?.recentOutput?.length ?? 0;
        saveTerminalReplaySnapshot(tab.id, extractTerminalBufferSnapshot(term.buffer.active), latestCursor);
      }
      surface?.removeEventListener("contextmenu", handleContextMenu, true);
      surface?.removeEventListener("paste", clipboard.handleNativePaste, true);
      // 必须先于 term.dispose() 显式销毁 WebglAddon，避免 xterm 清空 RenderService._renderer 后再回调读 dimensions
      disposeWebglSafely();
      try {
        term.dispose();
      } catch {
        // catch-ok: 终端卸载阶段 xterm 内部销毁异常不影响 React 清理收尾
      }
      termRef.current = null;
      fitRef.current = null;
    };
    // Intentionally mount once per tab ID / surface mode / restartEpoch
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, compact, tab.restartEpoch ?? 0]);

  useTerminalSurfaceSync({
    tab,
    active,
    paneVisible,
    compact,
    brandTheme,
    prefs,
    codeFont,
    effectiveFontSize,
    containerRef,
    termRef,
    fitRef,
    disposedRef
  });

  return (
    <div
      ref={containerRef}
      role="group"
      aria-label={tab.title}
      className={`h-full w-full overflow-hidden ${active ? "block" : "hidden"}`}
    />
  );
};

export interface TerminalPaneProps {
  compact?: boolean;
  onRestore?: () => void;
}

export const TerminalPane: React.FC<TerminalPaneProps> = ({ compact = false, onRestore }) => {
  const ctrl = useTerminalPaneController(compact);
  const { t, locale, cwd, terminalTabs, activeTab, activeTabId } = ctrl;

  if (compact) {
    return (
      <TerminalCompactPreview
        cwd={cwd}
        tabs={terminalTabs}
        activeTab={activeTab}
        locale={locale}
        onAddTab={ctrl.addTerminalTab}
        onSendToAgent={ctrl.handleSendOutputToAgent}
        onRestore={onRestore}
      />
    );
  }

  return (
    <div className="@container flex h-full min-w-0 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Sub-toolbar: Tabs, Actions & Terminal More Menu */}
      <div className="flex h-9 min-w-0 shrink-0 items-center justify-between gap-1 overflow-hidden border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-1.5 @[460px]:gap-2 @[460px]:px-2.5">
        <TerminalTabStrip
          tabs={terminalTabs}
          activeTabId={activeTabId}
          locale={locale}
          canRestart={Boolean(ctrl.restartTerminalTab)}
          onSelect={ctrl.setActiveTerminalTab}
          onRestart={(id) => void ctrl.restartTerminalTab?.(id)}
          onClose={(id) => void ctrl.closeTerminalTab(id)}
          onAdd={() => ctrl.addTerminalTab(cwd)}
        />

        <div ref={ctrl.menuRef} className="relative flex shrink-0 items-center gap-1">
          {ctrl.copiedFeedback && (
            <span
              role="status"
              aria-live="polite"
              data-testid="terminal-copied-badge"
              title={t("vm.terminal.copied")}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--status-ok)]/35 bg-[var(--status-ok)]/12 px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--status-ok)]"
            >
              <Check className="h-3 w-3 shrink-0" />
              <span className="hidden @[480px]:inline">{t("vm.terminal.copied")}</span>
            </span>
          )}
          {activeTab && (
            <span
              title={activeTab.cwd}
              className="hidden min-w-0 max-w-[120px] truncate font-mono text-[10px] text-[var(--text-muted)] @[680px]:inline-block"
            >
              {activeTab.cwd}
            </span>
          )}

          <EquaxisSelect<TerminalShellId>
            size="sm"
            mono
            dataTestId="terminal-shell-select"
            ariaLabel={t("vm.terminal.defaultShellAria")}
            value={ctrl.prefs.defaultShell}
            options={TERMINAL_SHELL_OPTIONS.map((opt) => ({
              value: opt.value,
              label: selectByLocale(locale, opt.labelZh, opt.label)
            }))}
            onChange={(nextShell) => ctrl.updatePrefs({ defaultShell: nextShell })}
            className="h-6! max-w-[84px]! px-1.5 text-[10.5px] @[480px]:max-w-[116px]! @[480px]:px-2 @[640px]:max-w-[144px]!"
          />

          <button
            type="button"
            data-testid="terminal-search-toggle-btn"
            onClick={() => (ctrl.searchOpen ? ctrl.closeSearchBar() : ctrl.openSearchBar())}
            disabled={!activeTab}
            aria-label={t("a11y.terminalSearch")}
            aria-pressed={ctrl.searchOpen}
            title={t("a11y.terminalSearch")}
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] transition-colors disabled:opacity-40 ${
              ctrl.searchOpen
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Search className="h-3 w-3 shrink-0" />
          </button>

          <button
            type="button"
            onClick={ctrl.handleClear}
            disabled={!activeTab}
            aria-label={t("terminalClear")}
            title={t("terminalClear")}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] px-1.5 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40 @[560px]:px-2"
          >
            <Eraser className="h-3 w-3 shrink-0" />
            <span className="hidden @[560px]:inline">{t("terminalClear")}</span>
          </button>

          <button
            type="button"
            onClick={() => ctrl.handleSendOutputToAgent()}
            disabled={!activeTab || !activeTab.recentOutput.trim()}
            aria-label={t("terminalSendOutput")}
            title={t("terminalSendOutput")}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-1.5 text-[10.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-40 @[480px]:px-2"
          >
            <Send className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
            <span className="hidden @[480px]:inline @[660px]:hidden">{t("send")}</span>
            <span className="hidden @[660px]:inline">{t("terminalSendOutput")}</span>
          </button>

          <button
            ref={ctrl.moreBtnRef}
            type="button"
            data-testid="terminal-more-menu-btn"
            onClick={(e) => ctrl.handleToggleMoreMenu(e.currentTarget)}
            aria-haspopup="menu"
            aria-expanded={ctrl.menuOpen}
            aria-label={t("a11y.terminalOptions")}
            title={t("a11y.terminalOptions")}
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors ${
              ctrl.menuOpen
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>

          {ctrl.menuOpen && (
            <TerminalOptionsMenu
              menuPopoverRef={ctrl.menuPopoverRef}
              menuPos={ctrl.menuPos}
              prefs={ctrl.prefs}
              subMenu={ctrl.subMenu}
              locale={locale}
              onToggleSubMenu={ctrl.setSubMenu}
              onUpdatePrefs={ctrl.updatePrefs}
            />
          )}
        </div>
      </div>

      {/* Terminal Viewport */}
      <div ref={ctrl.viewportRef} className="relative min-h-0 flex-1 bg-[var(--bg-canvas)] p-1.5">
        <TerminalSearchBar
          open={ctrl.searchOpen && Boolean(activeTab)}
          query={ctrl.searchQuery}
          caseSensitive={ctrl.searchCaseSensitive}
          resultIndex={ctrl.searchResults.resultIndex}
          resultCount={ctrl.searchResults.resultCount}
          inputRef={ctrl.searchInputRef}
          locale={locale}
          onQueryChange={ctrl.setSearchQuery}
          onToggleCaseSensitive={() => ctrl.setSearchCaseSensitive((v) => !v)}
          onPrev={() => {
            if (activeTabId && ctrl.searchQuery) {
              ctrl.surfaceHandlersRef.current[activeTabId]?.findPrevious(ctrl.searchQuery, {
                caseSensitive: ctrl.searchCaseSensitive
              });
            }
          }}
          onNext={() => {
            if (activeTabId && ctrl.searchQuery) {
              ctrl.surfaceHandlersRef.current[activeTabId]?.findNext(ctrl.searchQuery, {
                caseSensitive: ctrl.searchCaseSensitive
              });
            }
          }}
          onClose={ctrl.closeSearchBar}
        />
        {terminalTabs.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-[12px] text-[var(--text-muted)]">
            <p>{t("terminalNoTabs")}</p>
            <button
              type="button"
              onClick={() => ctrl.addTerminalTab(cwd)}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("terminalNewTab")}</span>
            </button>
          </div>
        ) : (
          terminalTabs.map((tab) => (
            <TerminalSurface
              key={tab.id}
              tab={tab}
              active={tab.id === activeTabId}
              paneVisible={ctrl.paneVisible}
              prefs={ctrl.prefs}
              registerSurfaceHandlers={ctrl.registerSurface}
              unregisterSurfaceHandlers={ctrl.unregisterSurface}
              onCopied={ctrl.triggerCopiedFeedback}
              onOpenContextMenu={ctrl.openSurfaceContextMenu}
              onOpenSearch={ctrl.openSearchBar}
              onSearchResultsChange={ctrl.handleSearchResultsChange}
            />
          ))
        )}
      </div>

      <TerminalPaneContextMenuOverlay
        contextMenu={ctrl.contextMenu}
        menuRef={ctrl.contextMenuRef}
        terminalTabs={terminalTabs}
        activeTab={activeTab}
        surfaceHandlersRef={ctrl.surfaceHandlersRef}
        shortcutLabels={ctrl.shortcutLabels}
        locale={locale}
        onDismiss={() => ctrl.setContextMenu(null)}
        onCopied={ctrl.triggerCopiedFeedback}
        onSendOutputToAgent={ctrl.handleSendOutputToAgent}
      />
    </div>
  );
};
