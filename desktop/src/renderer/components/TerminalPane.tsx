import React, { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Check, Eraser, MoreHorizontal, Plus, Search, Send } from "lucide-react";
import { clampFloatingPosition } from "../lib/chat-interactions";
import { decodeBase64ToUint8Array, encodeUtf8ToBase64, getDesktopClient } from "../lib/client";
import { selectByLocale, useT } from "../lib/i18n";
// 紧凑 preview 的快捷命令框通过 TerminalCompactPreview 复用 useImeSafeEnter 输入法防误发守卫
import { useMenuNavigation } from "../lib/useMenuNavigation";
import {
  TERMINAL_SHELL_OPTIONS, bufferEarlyPtyEvent, classifyTerminalKey, clearSyncedPtySize,
  clearTerminalReplaySnapshot, drainEarlyPtyEvents, extractTerminalBufferSnapshot,
  filterConptyReplayFrame, formatTerminalReplayForWrite, getTerminalShortcutLabels,
  getXtermSearchDecorations, getXtermTheme, hasTerminalReplaySnapshot, isXtermRendererAlive,
  pruneTerminalReplaySnapshots,
  readTerminalPrefs, readTerminalReplaySnapshot, recordSyncedPtySize, registerMountedPtyConsumer,
  resolveTerminalPlatform, sanitizeTerminalExternalUrl, sanitizeTerminalReplayOutput,
  saveTerminalReplaySnapshot, syncPtySizeIfNeeded, writeTerminalPrefs,
  type TerminalPrefs, type TerminalShellId
} from "../lib/terminal-helpers";
import { buildCodeFontStack, useDesktopStore, type TerminalTabItem } from "../store/useDesktopStore";
import { TerminalCompactPreview } from "./terminal/TerminalCompactPreview";
import { readTerminalClipboardText, writeTerminalClipboardText } from "./terminal/terminal-clipboard";
import { ensureBackgroundPtyListener } from "./terminal/terminal-bg-listener";
import { TerminalContextMenu } from "./terminal/TerminalContextMenu";
import { TerminalOptionsMenu } from "./terminal/TerminalOptionsMenu";
import { TerminalSearchBar } from "./terminal/TerminalSearchBar";
import { TerminalTabStrip } from "./terminal/TerminalTabStrip";
import { EquaxisSelect } from "./ui/EquaxisSelect";

export type { TerminalPrefs };
export { readTerminalClipboardText, writeTerminalClipboardText };

// 防止跨组件切换或 StrictMode 重复创建 PTY；WeakSet 避免多标签并发 spawn 时重复暂存同一早到事件对象
const pendingPtySpawns = new Set<string>();
const seenEarlyPtyEventObjects = new WeakSet<object>();

interface TerminalSurfaceHandlers {
  clear: () => void;
  selectAll: () => void;
  copySelection: (overrideText?: string) => Promise<boolean>;
  paste: () => Promise<void>;
  focus: () => void;
  findNext: (query: string, opts?: { caseSensitive?: boolean; incremental?: boolean }) => void;
  findPrevious: (query: string, opts?: { caseSensitive?: boolean }) => void;
  clearSearch: () => void;
}

interface TerminalContextMenuOpenPayload {
  tabId: string;
  clientX: number;
  clientY: number;
  hasSelection: boolean;
  selectedText: string;
}

interface TerminalContextMenuState {
  tabId: string;
  left: number;
  top: number;
  hasSelection: boolean;
  selectedText: string;
}

interface TerminalSurfaceProps {
  tab: TerminalTabItem;
  active: boolean;
  paneVisible: boolean;
  compact?: boolean;
  prefs: TerminalPrefs;
  registerSurfaceHandlers: (tabId: string, handlers: TerminalSurfaceHandlers) => void;
  unregisterSurfaceHandlers: (tabId: string, handlers: TerminalSurfaceHandlers) => void;
  onCopied: () => void;
  onOpenContextMenu: (payload: TerminalContextMenuOpenPayload) => void;
  onOpenSearch: () => void;
  onSearchResultsChange: (tabId: string, result: { resultIndex: number; resultCount: number }) => void;
}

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

  const effectiveFontSize = compact
    ? Math.max(10, Math.min(13, (codeFontSize || 13) - 2))
    : Math.max(11, Math.min(18, codeFontSize || 13));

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
    let pasteInFlight = false;
    let suppressNativePasteUntil = 0;

    const isRendererAlive = (instance: Terminal | null): boolean =>
      isXtermRendererAlive(
        instance as unknown as Parameters<typeof isXtermRendererAlive>[0],
        disposed || disposedRef.current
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
          if (disposed || disposedRef.current) return;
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
      surface.addEventListener("paste", handleNativePaste, true);
      attachWebglIfVisible();
      return true;
    };

    const searchResultsDisposable = searchAddon.onDidChangeResults?.((res) => {
      if (!disposed) {
        onSearchResultsChangeRef.current(tab.id, res);
      }
    });

    const copySelectionToClipboard = async (overrideText?: string): Promise<boolean> => {
      const selected = overrideText !== undefined ? overrideText : term.getSelection();
      if (!selected) return false;
      const ok = await writeTerminalClipboardText(selected, api);
      if (!disposed && ok) {
        term.clearSelection();
        onCopiedRef.current();
      }
      return ok;
    };

    const pasteFromClipboard = async (): Promise<void> => {
      if (disposed || pasteInFlight) return;
      pasteInFlight = true;
      suppressNativePasteUntil = Date.now() + 400;
      try {
        const text = await readTerminalClipboardText(api);
        if (!disposed && text) {
          term.paste(text);
        }
      } finally {
        pasteInFlight = false;
      }
    };

    const handleNativePaste = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      if (disposed) return;
      if (Date.now() < suppressNativePasteUntil || pasteInFlight) {
        return;
      }
      const clipboardText = event.clipboardData?.getData("text/plain") ?? "";
      if (clipboardText) {
        term.paste(clipboardText);
        return;
      }
      void pasteFromClipboard();
    };

    ensureTerminalOpened();

    const textDecoder = new TextDecoder("utf-8", { fatal: false });
    let pendingOutput = "";
    let pendingPtyId: string | null = null;
    let outputFlushTimer: number | null = null;
    let ptyResizeTimer: number | null = null;
    let suppressReplayClearUntil = 0;
    let replayGuardUntil = 0;

    const flushPendingOutput = () => {
      if (outputFlushTimer !== null) {
        window.clearTimeout(outputFlushTimer);
        outputFlushTimer = null;
      }
      if (pendingOutput && pendingPtyId) {
        const chunk = sanitizeTerminalReplayOutput(pendingOutput);
        const pid = pendingPtyId;
        pendingOutput = "";
        if (chunk) {
          appendTerminalOutput(pid, chunk);
        }
      }
    };

    const clearTerminalAndCache = () => {
      pendingOutput = "";
      pendingPtyId = null;
      if (outputFlushTimer !== null) {
        window.clearTimeout(outputFlushTimer);
        outputFlushTimer = null;
      }
      term.write("\u001b[2J\u001b[3J\u001b[H");
      term.clear();
      clearTerminalReplaySnapshot(tab.id);
      useDesktopStore.setState((state) => ({
        terminalTabs: state.terminalTabs.map((item) =>
          item.id === tab.id ? { ...item, recentOutput: "", outputCursor: 0 } : item
        )
      }));
    };

    const schedulePtyResize = (pid: string, cols: number, rows: number) => {
      if (compact) return;
      if (ptyResizeTimer !== null) {
        window.clearTimeout(ptyResizeTimer);
      }
      ptyResizeTimer = window.setTimeout(() => {
        ptyResizeTimer = null;
        if (disposed || ptyIdRef.current !== pid) return;
        const nextCols = Math.max(40, term.cols || cols || 80);
        const nextRows = Math.max(10, term.rows || rows || 24);
        const resized = syncPtySizeIfNeeded(pid, nextCols, nextRows, (payload) => api.ptyResize(payload));
        if (resized && Date.now() < replayGuardUntil) {
          suppressReplayClearUntil = Math.max(suppressReplayClearUntil, Date.now() + 800);
        }
      }, 280);
    };

    const buildSearchOpts = (caseSensitive?: boolean, incremental?: boolean) => ({
      caseSensitive: Boolean(caseSensitive),
      ...(incremental ? { incremental: true } : {}),
      decorations: getXtermSearchDecorations(brandThemeRef.current)
    });
    const surfaceHandlers: TerminalSurfaceHandlers = {
      clear: clearTerminalAndCache,
      selectAll: () => term.selectAll(),
      copySelection: copySelectionToClipboard,
      paste: pasteFromClipboard,
      focus: () => term.focus(),
      findNext: (query, opts) => {
        if (!query) {
          searchAddon.clearDecorations?.();
          onSearchResultsChangeRef.current(tab.id, { resultIndex: -1, resultCount: 0 });
          return;
        }
        searchAddon.findNext(query, buildSearchOpts(opts?.caseSensitive, opts?.incremental));
      },
      findPrevious: (query, opts) => {
        if (!query) return;
        searchAddon.findPrevious(query, buildSearchOpts(opts?.caseSensitive));
      },
      clearSearch: () => {
        searchAddon.clearDecorations?.();
        onSearchResultsChangeRef.current(tab.id, { resultIndex: -1, resultCount: 0 });
      }
    };
    termRef.current = term;
    fitRef.current = fitAddon;
    registerSurfaceHandlersRef.current(tab.id, surfaceHandlers);

    term.attachCustomKeyEventHandler((ev) => {
      const action = classifyTerminalKey(
        {
          key: ev.key,
          ctrlKey: ev.ctrlKey,
          shiftKey: ev.shiftKey,
          altKey: ev.altKey,
          metaKey: ev.metaKey,
          type: ev.type
        },
        term.hasSelection(),
        platform
      );
      if (action === "noop") {
        ev.preventDefault();
        return false;
      }
      if (action === "copy") {
        ev.preventDefault();
        if (!ev.repeat) {
          void copySelectionToClipboard();
        }
        return false;
      }
      if (action === "paste") {
        ev.preventDefault();
        suppressNativePasteUntil = Date.now() + 400;
        if (!ev.repeat) {
          void pasteFromClipboard();
        }
        return false;
      }
      if (action === "search") {
        ev.preventDefault();
        if (!ev.repeat) {
          onOpenSearchRef.current();
        }
        return false;
      }
      return true;
    });

    const handlePtyData = (ev: { id: string; dataBase64: string }) => {
      try {
        const bytes = decodeBase64ToUint8Array(ev.dataBase64);
        const rawText = textDecoder.decode(bytes, { stream: true });
        const effectiveText =
          Date.now() < suppressReplayClearUntil ? filterConptyReplayFrame(rawText) : rawText;
        if (!effectiveText) return;
        // 始终写入增量解码后的字符串，避免在过滤保护窗口内外混用 Uint8Array 与 string 导致多字节 UTF-8 错位
        term.write(effectiveText);
        pendingPtyId = ev.id;
        pendingOutput += effectiveText;
        if (outputFlushTimer === null) {
          outputFlushTimer = window.setTimeout(flushPendingOutput, 48);
        }
      } catch {
        // catch-ok: 安全跳过实时终端输出流中受损的 base64 帧
      }
    };

    const handlePtyExit = (ev: { id: string; code: number | null }) => {
      clearSyncedPtySize(ev.id);
      const tail = textDecoder.decode();
      if (tail) {
        term.write(tail);
        pendingPtyId = ev.id;
        pendingOutput += tail;
      }
      flushPendingOutput();
      markTerminalTabExited(ev.id, ev.code);
      term.writeln(`\r\n[process exited with code ${ev.code ?? "null"}]`);
    };

    const shouldBufferEarly = (ev: { id: string }) =>
      !ptyIdRef.current &&
      pendingPtySpawns.has(tab.id) &&
      !seenEarlyPtyEventObjects.has(ev) &&
      !useDesktopStore.getState().terminalTabs.some((item) => item.ptyId === ev.id);

    const unsubData = api.onPtyData((ev) => {
      if (disposed) return;
      if (ev.id === ptyIdRef.current) {
        handlePtyData(ev);
      } else if (shouldBufferEarly(ev)) {
        seenEarlyPtyEventObjects.add(ev);
        bufferEarlyPtyEvent(ev.id, { kind: "data", dataBase64: ev.dataBase64 });
      }
    });

    const unsubExit = api.onPtyExit((ev) => {
      if (disposed) return;
      if (ev.id === ptyIdRef.current) {
        handlePtyExit(ev);
      } else if (shouldBufferEarly(ev)) {
        seenEarlyPtyEventObjects.add(ev);
        bufferEarlyPtyEvent(ev.id, { kind: "exit", code: ev.code });
      }
    });

    const inputDisposable = term.onData((data) => {
      suppressReplayClearUntil = 0;
      replayGuardUntil = 0;
      const pid = ptyIdRef.current;
      if (!pid) return;
      void api
        .ptyWrite({
          id: pid,
          dataBase64: encodeUtf8ToBase64(data)
        })
        .catch((err) => {
          if (disposed) return;
          const msg = err instanceof Error ? err.message : String(err);
          term.writeln(`\r\n[PTY write failed: ${msg}]`);
        });
    });

    const selectionDisposable = term.onSelectionChange(() => {
      if (!prefsRef.current.copyOnSelect) return;
      const selected = term.getSelection();
      if (selected) {
        void writeTerminalClipboardText(selected, api);
      }
    });

    const resizeDisposable = term.onResize(({ cols, rows }) => {
      if (compact) return;
      const pid = ptyIdRef.current;
      if (pid) schedulePtyResize(pid, cols, rows);
    });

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

    // 如果 tab 已携带活跃 PTY（如缩小预览与分屏之间切换），先贴合容器尺寸再回放并滚动到底部
    if (el.clientWidth > 0 && el.clientHeight > 0) {
      safeFit();
    }
    const latestTab =
      useDesktopStore.getState().terminalTabs.find((item) => item.id === tab.id) ?? tab;

    const replayText = hasTerminalReplaySnapshot(tab.id)
      ? readTerminalReplaySnapshot(
          tab.id,
          latestTab.recentOutput,
          latestTab.outputCursor ?? latestTab.recentOutput.length
        )
      : formatTerminalReplayForWrite(latestTab.recentOutput);
    if (replayText) {
      if (!compact && latestTab.ptyId) {
        suppressReplayClearUntil = Date.now() + 1200;
        replayGuardUntil = Date.now() + 1200;
      }
      term.write(replayText, () => {
        if (!disposed) {
          safeFit();
          safeScrollToBottom();
        }
      });
    }

    let releaseSpawnConsumer = () => {};
    let spawnRafId: number | null = window.requestAnimationFrame(() => {
      spawnRafId = null;
      if (disposed) return;
      safeFit();
      safeScrollToBottom();
      const liveTab =
        useDesktopStore.getState().terminalTabs.find((item) => item.id === tab.id) ?? latestTab;

      if (liveTab.ptyId && liveTab.status !== "exited") {
        ptyIdRef.current = liveTab.ptyId;
        if (compact) return;
        schedulePtyResize(liveTab.ptyId, term.cols, term.rows);
        return;
      }

      if (liveTab.status === "exited" || pendingPtySpawns.has(tab.id)) {
        return;
      }

      pendingPtySpawns.add(tab.id);
      const spawnEpoch = liveTab.restartEpoch ?? 0;
      const cols = Math.max(40, term.cols || 80);
      const rows = Math.max(12, term.rows || 24);
      const preferredShell = prefsRef.current.defaultShell.trim();
      void api
        .ptySpawn({ cwd: liveTab.cwd, cols, rows, ...(preferredShell ? { shell: preferredShell } : {}) })
        .then((res) => {
          pendingPtySpawns.delete(tab.id);
          const earlyEvents = drainEarlyPtyEvents(res.id);
          const shellBase = res.shell.split(/[/\\]/).pop() || "shell";
          const bound = setTerminalTabPty(tab.id, res.id, shellBase, spawnEpoch);
          if (!bound) return;
          if (disposed) {
            const earlyDecoder = new TextDecoder("utf-8", { fatal: false });
            for (const item of earlyEvents) {
              if (item.kind === "data") {
                const chunk = sanitizeTerminalReplayOutput(
                  earlyDecoder.decode(decodeBase64ToUint8Array(item.dataBase64), { stream: true })
                );
                if (chunk) appendTerminalOutput(res.id, chunk);
              } else {
                const tail = sanitizeTerminalReplayOutput(earlyDecoder.decode());
                if (tail) appendTerminalOutput(res.id, tail);
                clearSyncedPtySize(res.id);
                markTerminalTabExited(res.id, item.code);
              }
            }
            return;
          }
          ptyIdRef.current = res.id;
          releaseSpawnConsumer();
          releaseSpawnConsumer = registerMountedPtyConsumer(res.id);
          recordSyncedPtySize(res.id, cols, rows);
          for (const item of earlyEvents) {
            if (item.kind === "data") {
              handlePtyData({ id: res.id, dataBase64: item.dataBase64 });
            } else {
              handlePtyExit({ id: res.id, code: item.code });
            }
          }
          safeFit();
          syncPtySizeIfNeeded(
            res.id,
            Math.max(40, term.cols || cols),
            Math.max(10, term.rows || rows),
            (payload) => api.ptyResize(payload)
          );
        })
        .catch((err) => {
          pendingPtySpawns.delete(tab.id);
          const currentTab = useDesktopStore.getState().terminalTabs.find((item) => item.id === tab.id);
          if (currentTab && (currentTab.restartEpoch ?? 0) === spawnEpoch) {
            markTerminalTabFailed(tab.id);
          }
          if (!disposed) {
            term.writeln(
              `\r\n[PTY spawn failed: ${err instanceof Error ? err.message : String(err)}]`
            );
          }
        });
    });

    const ro = new ResizeObserver(() => {
      safeFit();
    });
    ro.observe(el);

    return () => {
      disposed = true;
      disposedRef.current = true;
      if (spawnRafId !== null) {
        window.cancelAnimationFrame(spawnRafId);
        spawnRafId = null;
      }
      releaseSpawnConsumer();
      if (ptyResizeTimer !== null) {
        window.clearTimeout(ptyResizeTimer);
        ptyResizeTimer = null;
      }
      flushPendingOutput();
      ro.disconnect();
      searchResultsDisposable?.dispose();
      inputDisposable.dispose();
      selectionDisposable.dispose();
      resizeDisposable.dispose();
      unsubData();
      unsubExit();
      unregisterSurfaceHandlersRef.current(tab.id, surfaceHandlers);
      // 不在这里 kill PTY，保证缩小化悬浮与分屏布局调整时保留终端会话；仅关闭标签/窗口时由 store 销毁
      if (!compact) {
        const liveSnapTab = useDesktopStore.getState().terminalTabs.find((item) => item.id === tab.id);
        const latestCursor = liveSnapTab?.outputCursor ?? liveSnapTab?.recentOutput?.length ?? 0;
        saveTerminalReplaySnapshot(tab.id, extractTerminalBufferSnapshot(term.buffer.active), latestCursor);
      }
      surface?.removeEventListener("contextmenu", handleContextMenu, true);
      surface?.removeEventListener("paste", handleNativePaste, true);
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

  // Sync theme, font family, font size and terminal options dynamically
  useEffect(() => {
    const term = termRef.current;
    if (!term || disposedRef.current) return;
    try {
      term.options.theme = getXtermTheme(brandTheme);
    } catch {
      // catch-ok: 主题切换恰逢终端未 open 或销毁过渡态时安全跳过
    }
  }, [brandTheme]);

  useEffect(() => {
    const term = termRef.current;
    if (!term || disposedRef.current) return;
    try {
      term.options.cursorStyle = prefs.cursorStyle;
      term.options.cursorBlink = prefs.cursorBlink;
      term.options.scrollback = prefs.scrollback;
    } catch {
      // catch-ok: 终端偏好更新恰逢销毁过渡态时安全跳过
    }
  }, [prefs]);

  useEffect(() => {
    const term = termRef.current;
    if (!term || disposedRef.current) return;
    try {
      term.options.fontSize = effectiveFontSize;
      term.options.fontFamily = buildCodeFontStack(codeFont);
    } catch {
      // catch-ok: 终端字体更新恰逢销毁过渡态时安全跳过
    }
    const el = containerRef.current;
    if (active && paneVisible && el && el.clientWidth >= 16 && el.clientHeight >= 16) {
      try {
        if (term.element) {
          fitRef.current?.fit();
        }
      } catch {
        // catch-ok: 字体更新期间若终端容器尚未就绪则安全跳过 fit
      }
    }
  }, [codeFont, effectiveFontSize, active, paneVisible]);

  // Refit & focus when tab becomes visible
  useEffect(() => {
    if (!active || !paneVisible) return;
    const rafId = window.requestAnimationFrame(() => {
      const el = containerRef.current;
      const term = termRef.current;
      if (!term || disposedRef.current) return;
      try {
        if (el && el.clientWidth >= 16 && el.clientHeight >= 16 && term.element) {
          fitRef.current?.fit();
        }
        if (term.element) {
          term.scrollToBottom();
          if (!compact) {
            term.focus();
          }
        }
      } catch {
        // catch-ok: 切回显示焦点或滚动到底部时元素可能正处于卸载过渡态
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [active, paneVisible, compact]);

  // 发送从对话代码块「运行」触发的待执行终端命令（在定时器回调内再消费，避免等待期间卸载丢失命令）
  const pendingTerminalCommand = useDesktopStore((s) => s.pendingTerminalCommand);
  const consumePendingTerminalCommand = useDesktopStore((s) => s.consumePendingTerminalCommand);
  useEffect(() => {
    if (!active || !pendingTerminalCommand || tab.status !== "ready" || !tab.ptyId) {
      return;
    }
    const ptyId = tab.ptyId;
    const timer = window.setTimeout(() => {
      const cmd = consumePendingTerminalCommand();
      if (!cmd) return;
      void getDesktopClient()
        .ptyWrite({
          id: ptyId,
          dataBase64: encodeUtf8ToBase64(`${cmd}\r`)
        })
        .catch(() => undefined);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [active, pendingTerminalCommand, tab.status, tab.ptyId, consumePendingTerminalCommand]);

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
  const [searchResults, setSearchResults] = useState<{ resultIndex: number; resultCount: number }>({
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
  const activeTab = terminalTabs.find((t) => t.id === activeTerminalTabId) ?? terminalTabs[0] ?? null;
  const activeTabId = activeTab?.id ?? null;
  const paneVisible = compact
    ? minimizedPanes.includes("terminal")
    : openPanes.includes("terminal") && (!maximizedPane || maximizedPane === "terminal");

  const closeContextMenu = React.useCallback(() => {
    setContextMenu(null);
  }, []);

  const openSearchBar = React.useCallback(() => {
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

  const closeSearchBar = React.useCallback(() => {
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

  const handleSearchResultsChange = React.useCallback(
    (tabId: string, result: { resultIndex: number; resultCount: number }) => {
      if (tabId === activeTabId) setSearchResults(result);
    },
    [activeTabId]
  );

  const registerSurface = React.useCallback((id: string, handlers: TerminalSurfaceHandlers) => {
    surfaceHandlersRef.current[id] = handlers;
  }, []);

  const unregisterSurface = React.useCallback((id: string, handlers: TerminalSurfaceHandlers) => {
    if (surfaceHandlersRef.current[id] === handlers) {
      delete surfaceHandlersRef.current[id];
    }
  }, []);

  const triggerCopiedFeedback = React.useCallback(() => {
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

  const openSurfaceContextMenu = React.useCallback((payload: TerminalContextMenuOpenPayload) => {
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
      if (e.key === "Escape") {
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
      if (
        !menuRef.current?.contains(target) &&
        !menuPopoverRef.current?.contains(target)
      ) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
      }
    };
    const onResize = () => {
      if (moreBtnRef.current) {
        const rect = moreBtnRef.current.getBoundingClientRect();
        const winW = window.innerWidth;
        const winH = window.innerHeight;
        setMenuPos({
          top: Math.max(8, Math.min(rect.bottom + 6, winH - 220)),
          left: Math.max(8, Math.min(rect.right - 224, winW - 232))
        });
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

  const handleClear = () => {
    if (!activeTab) return;
    surfaceHandlersRef.current[activeTab.id]?.clear();
    surfaceHandlersRef.current[activeTab.id]?.focus();
  };

  const handleSendOutputToAgent = (targetTab: TerminalTabItem | null = activeTab) => {
    if (!targetTab || !targetTab.recentOutput.trim()) return;
    const tail = targetTab.recentOutput.trim().slice(-2400);
    appendToComposer(
      `${t("vm.terminal.sendOutputPromptPrefix")}\n\`\`\`terminal\n${tail}\n\`\`\``
    );
  };

  const shortcutLabels = getTerminalShortcutLabels(resolveTerminalPlatform(getDesktopClient().platform));

  if (compact) {
    return (
      <TerminalCompactPreview
        cwd={cwd}
        tabs={terminalTabs}
        activeTab={activeTab}
        locale={locale}
        onAddTab={addTerminalTab}
        onSendToAgent={handleSendOutputToAgent}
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
          canRestart={Boolean(restartTerminalTab)}
          onSelect={setActiveTerminalTab}
          onRestart={(id) => void restartTerminalTab?.(id)}
          onClose={(id) => void closeTerminalTab(id)}
          onAdd={() => addTerminalTab(cwd)}
        />

        <div ref={menuRef} className="relative flex shrink-0 items-center gap-1">
          {copiedFeedback && (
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
            value={prefs.defaultShell}
            options={TERMINAL_SHELL_OPTIONS.map((opt) => ({
              value: opt.value,
              label: selectByLocale(locale, opt.labelZh, opt.label)
            }))}
            onChange={(nextShell) => updatePrefs({ defaultShell: nextShell })}
            className="h-6! max-w-[84px]! px-1.5 text-[10.5px] @[480px]:max-w-[116px]! @[480px]:px-2 @[640px]:max-w-[144px]!"
          />

          <button
            type="button"
            data-testid="terminal-search-toggle-btn"
            onClick={() => (searchOpen ? closeSearchBar() : openSearchBar())}
            disabled={!activeTab}
            aria-label={t("a11y.terminalSearch")}
            aria-pressed={searchOpen}
            title={t("a11y.terminalSearch")}
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] transition-colors disabled:opacity-40 ${
              searchOpen
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Search className="h-3 w-3 shrink-0" />
          </button>

          <button
            type="button"
            onClick={handleClear}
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
            onClick={() => handleSendOutputToAgent()}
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
            ref={moreBtnRef}
            type="button"
            data-testid="terminal-more-menu-btn"
            onClick={(e) => {
              if (menuOpen) {
                setMenuOpen(false);
              } else {
                setContextMenu(null);
                const rect = e.currentTarget.getBoundingClientRect();
                const winW = typeof window !== "undefined" ? window.innerWidth : 1280;
                const winH = typeof window !== "undefined" ? window.innerHeight : 800;
                setMenuPos({
                  top: Math.max(8, Math.min(rect.bottom + 6, winH - 220)),
                  left: Math.max(8, Math.min(rect.right - 224, winW - 232))
                });
                setMenuOpen(true);
              }
            }}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={t("a11y.terminalOptions")}
            title={t("a11y.terminalOptions")}
            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors ${
              menuOpen
                ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>

          {menuOpen && (
            <TerminalOptionsMenu
              menuPopoverRef={menuPopoverRef}
              menuPos={menuPos}
              prefs={prefs}
              subMenu={subMenu}
              locale={locale}
              onToggleSubMenu={setSubMenu}
              onUpdatePrefs={updatePrefs}
            />
          )}
        </div>
      </div>

      {/* Terminal Viewport */}
      <div ref={viewportRef} className="relative min-h-0 flex-1 bg-[var(--bg-canvas)] p-1.5">
        <TerminalSearchBar
          open={searchOpen && Boolean(activeTab)}
          query={searchQuery}
          caseSensitive={searchCaseSensitive}
          resultIndex={searchResults.resultIndex}
          resultCount={searchResults.resultCount}
          inputRef={searchInputRef}
          locale={locale}
          onQueryChange={setSearchQuery}
          onToggleCaseSensitive={() => setSearchCaseSensitive((v) => !v)}
          onPrev={() => {
            if (activeTabId && searchQuery) {
              surfaceHandlersRef.current[activeTabId]?.findPrevious(searchQuery, {
                caseSensitive: searchCaseSensitive
              });
            }
          }}
          onNext={() => {
            if (activeTabId && searchQuery) {
              surfaceHandlersRef.current[activeTabId]?.findNext(searchQuery, {
                caseSensitive: searchCaseSensitive
              });
            }
          }}
          onClose={closeSearchBar}
        />
        {terminalTabs.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-[12px] text-[var(--text-muted)]">
            <p>{t("terminalNoTabs")}</p>
            <button
              type="button"
              onClick={() => addTerminalTab(cwd)}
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
              paneVisible={paneVisible}
              prefs={prefs}
              registerSurfaceHandlers={registerSurface}
              unregisterSurfaceHandlers={unregisterSurface}
              onCopied={triggerCopiedFeedback}
              onOpenContextMenu={openSurfaceContextMenu}
              onOpenSearch={openSearchBar}
              onSearchResultsChange={handleSearchResultsChange}
            />
          ))
        )}
      </div>

      {contextMenu && (() => {
        const targetTab = terminalTabs.find((item) => item.id === contextMenu.tabId) ?? activeTab;
        const focusTargetTerminal = () => {
          surfaceHandlersRef.current[contextMenu.tabId]?.focus();
          if (typeof window !== "undefined") {
            window.requestAnimationFrame(() => surfaceHandlersRef.current[contextMenu.tabId]?.focus());
          }
        };
        return (
          <TerminalContextMenu
            menuRef={contextMenuRef}
            left={contextMenu.left}
            top={contextMenu.top}
            hasSelection={contextMenu.hasSelection}
            canSendOutput={Boolean(targetTab && targetTab.recentOutput.trim())}
            shortcutLabels={shortcutLabels}
            locale={locale}
            onCopy={() => {
              const handlers = surfaceHandlersRef.current[contextMenu.tabId];
              const selectedText = contextMenu.selectedText;
              setContextMenu(null);
              void (async () => {
                if (handlers) await handlers.copySelection(selectedText);
                else if (await writeTerminalClipboardText(selectedText, getDesktopClient())) triggerCopiedFeedback();
                focusTargetTerminal();
              })();
            }}
            onPaste={() => {
              const handlers = surfaceHandlersRef.current[contextMenu.tabId];
              setContextMenu(null);
              focusTargetTerminal();
              if (handlers) void handlers.paste().finally(focusTargetTerminal);
            }}
            onSelectAll={() => {
              const handlers = surfaceHandlersRef.current[contextMenu.tabId];
              setContextMenu(null);
              handlers?.selectAll();
              focusTargetTerminal();
            }}
            onClear={() => {
              const handlers = surfaceHandlersRef.current[contextMenu.tabId];
              setContextMenu(null);
              handlers?.clear();
              focusTargetTerminal();
            }}
            onSendToChat={() => {
              setContextMenu(null);
              handleSendOutputToAgent(targetTab);
            }}
          />
        );
      })()}
    </div>
  );
};
