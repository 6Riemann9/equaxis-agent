import type React from "react";
import type { Terminal } from "@xterm/xterm";
import type { SearchAddon } from "@xterm/addon-search";
import { decodeBase64ToUint8Array, encodeUtf8ToBase64, type getDesktopClient } from "../../lib/client";
import {
  bufferEarlyPtyEvent,
  classifyTerminalKey,
  clearSyncedPtySize,
  clearTerminalReplaySnapshot,
  drainEarlyPtyEvents,
  filterConptyReplayFrame,
  formatTerminalReplayForWrite,
  getXtermSearchDecorations,
  hasTerminalReplaySnapshot,
  isXtermRendererAlive,
  readTerminalReplaySnapshot,
  recordSyncedPtySize,
  registerMountedPtyConsumer,
  sanitizeTerminalReplayOutput,
  syncPtySizeIfNeeded,
  type TerminalPlatform,
  type TerminalPrefs
} from "../../lib/terminal-helpers";
import { useDesktopStore, type TerminalTabItem } from "../../store/useDesktopStore";
import { readTerminalClipboardText, writeTerminalClipboardText } from "./terminal-clipboard";
import type { TerminalSearchResults, TerminalSurfaceHandlers } from "./terminal-surface-types";

type DesktopClient = ReturnType<typeof getDesktopClient>;
type BrandTheme = ReturnType<typeof useDesktopStore.getState>["brandTheme"];

// 防止跨组件切换或 StrictMode 重复创建 PTY；WeakSet 避免多标签并发 spawn 时重复暂存同一早到事件对象
const pendingPtySpawns = new Set<string>();
const seenEarlyPtyEventObjects = new WeakSet<object>();

export interface TerminalClipboardController {
  copySelectionToClipboard: (overrideText?: string) => Promise<boolean>;
  pasteFromClipboard: () => Promise<void>;
  handleNativePaste: (event: ClipboardEvent) => void;
  disposeSelectionListener: () => void;
}

export function attachTerminalInputAndClipboard(params: {
  term: Terminal;
  api: DesktopClient;
  platform: TerminalPlatform;
  isDisposed: () => boolean;
  prefsRef: React.MutableRefObject<TerminalPrefs>;
  onCopiedRef: React.MutableRefObject<() => void>;
  onOpenSearchRef: React.MutableRefObject<() => void>;
}): TerminalClipboardController {
  const { term, api, platform, isDisposed, prefsRef, onCopiedRef, onOpenSearchRef } = params;
  let pasteInFlight = false;
  let suppressNativePasteUntil = 0;

  const canTouchTerm = () =>
    isXtermRendererAlive(
      term as unknown as Parameters<typeof isXtermRendererAlive>[0],
      isDisposed()
    );

  const copySelectionToClipboard = async (overrideText?: string): Promise<boolean> => {
    if (isDisposed()) return false;
    const selected = overrideText !== undefined ? overrideText : (canTouchTerm() ? term.getSelection() : "");
    if (!selected) return false;
    const ok = await writeTerminalClipboardText(selected, api);
    if (canTouchTerm() && ok) {
      try {
        term.clearSelection();
      } catch {
        // catch-ok: 复制完成恰逢终端销毁过渡态时安全跳过清选区
      }
      onCopiedRef.current();
    }
    return ok;
  };

  const pasteFromClipboard = async (): Promise<void> => {
    if (!canTouchTerm() || pasteInFlight) return;
    pasteInFlight = true;
    suppressNativePasteUntil = Date.now() + 400;
    try {
      const text = await readTerminalClipboardText(api);
      if (canTouchTerm() && text) {
        try {
          term.paste(text);
        } catch {
          // catch-ok: 剪贴板粘贴恰逢终端销毁或未就绪时安全跳过
        }
      }
    } finally {
      pasteInFlight = false;
    }
  };

  const handleNativePaste = (event: ClipboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
    if (isDisposed()) return;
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

  const selectionDisposable = term.onSelectionChange(() => {
    if (!prefsRef.current.copyOnSelect) return;
    const selected = term.getSelection();
    if (selected) {
      void writeTerminalClipboardText(selected, api);
    }
  });

  return {
    copySelectionToClipboard,
    pasteFromClipboard,
    handleNativePaste,
    disposeSelectionListener: () => selectionDisposable.dispose()
  };
}

export interface TerminalPtyBridgeHandle {
  surfaceHandlers: TerminalSurfaceHandlers;
  dispose: () => void;
}

export function attachTerminalPtyBridge(params: {
  tab: TerminalTabItem;
  compact: boolean;
  term: Terminal;
  searchAddon: SearchAddon;
  api: DesktopClient;
  el: HTMLDivElement;
  ptyIdRef: React.MutableRefObject<string | null>;
  brandThemeRef: React.MutableRefObject<BrandTheme>;
  prefsRef: React.MutableRefObject<TerminalPrefs>;
  onSearchResultsChangeRef: React.MutableRefObject<(tabId: string, result: TerminalSearchResults) => void>;
  clipboard: TerminalClipboardController;
  isDisposed: () => boolean;
  safeFit: () => void;
  safeScrollToBottom: () => void;
  setTerminalTabPty: (tabId: string, ptyId: string, shell: string, expectedEpoch?: number) => boolean;
  markTerminalTabExited: (ptyId: string, code: number | null) => void;
  markTerminalTabFailed: (tabId: string) => void;
  appendTerminalOutput: (ptyId: string, chunk: string) => void;
}): TerminalPtyBridgeHandle {
  const {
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
  } = params;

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

  const canTouchRenderer = () =>
    isXtermRendererAlive(
      term as unknown as Parameters<typeof isXtermRendererAlive>[0],
      isDisposed()
    );

  const clearTerminalAndCache = () => {
    pendingOutput = "";
    pendingPtyId = null;
    if (outputFlushTimer !== null) {
      window.clearTimeout(outputFlushTimer);
      outputFlushTimer = null;
    }
    if (canTouchRenderer()) {
      try {
        term.write("\u001b[2J\u001b[3J\u001b[H");
        term.clear();
      } catch {
        // catch-ok: 清屏恰逢终端未 open 或销毁过渡态时仍继续清理回放缓存
      }
    }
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
      if (isDisposed() || ptyIdRef.current !== pid) return;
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
    selectAll: () => {
      if (!canTouchRenderer()) return;
      try {
        term.selectAll();
      } catch {
        // catch-ok: 全选恰逢终端未就绪或销毁过渡态时安全跳过
      }
    },
    copySelection: clipboard.copySelectionToClipboard,
    paste: clipboard.pasteFromClipboard,
    focus: () => {
      if (!canTouchRenderer()) return;
      try {
        term.focus();
      } catch {
        // catch-ok: 聚焦恰逢终端未就绪或销毁过渡态时安全跳过
      }
    },
    findNext: (query, opts) => {
      if (!canTouchRenderer()) {
        onSearchResultsChangeRef.current(tab.id, { resultIndex: -1, resultCount: 0 });
        return;
      }
      try {
        if (!query) {
          searchAddon.clearDecorations?.();
          onSearchResultsChangeRef.current(tab.id, { resultIndex: -1, resultCount: 0 });
          return;
        }
        searchAddon.findNext(query, buildSearchOpts(opts?.caseSensitive, opts?.incremental));
      } catch {
        // catch-ok: 搜索恰逢终端渲染器未就绪或销毁过渡态时安全归零结果
        onSearchResultsChangeRef.current(tab.id, { resultIndex: -1, resultCount: 0 });
      }
    },
    findPrevious: (query, opts) => {
      if (!query || !canTouchRenderer()) return;
      try {
        searchAddon.findPrevious(query, buildSearchOpts(opts?.caseSensitive));
      } catch {
        // catch-ok: 向上搜索恰逢终端渲染器未就绪或销毁过渡态时安全跳过
      }
    },
    clearSearch: () => {
      if (canTouchRenderer()) {
        try {
          searchAddon.clearDecorations?.();
        } catch {
          // catch-ok: 清理搜索装饰恰逢终端渲染器销毁过渡态时安全跳过
        }
      }
      onSearchResultsChangeRef.current(tab.id, { resultIndex: -1, resultCount: 0 });
    }
  };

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

  const shouldBufferEarly = (ev: { id: string }) => {
    const liveEpoch =
      useDesktopStore.getState().terminalTabs.find((item) => item.id === tab.id)?.restartEpoch ??
      tab.restartEpoch ??
      0;
    return (
      !ptyIdRef.current &&
      pendingPtySpawns.has(`${tab.id}:${liveEpoch}`) &&
      !seenEarlyPtyEventObjects.has(ev) &&
      !useDesktopStore.getState().terminalTabs.some((item) => item.ptyId === ev.id)
    );
  };

  const unsubData = api.onPtyData((ev) => {
    if (isDisposed()) return;
    if (ev.id === ptyIdRef.current) {
      handlePtyData(ev);
    } else if (shouldBufferEarly(ev)) {
      seenEarlyPtyEventObjects.add(ev);
      bufferEarlyPtyEvent(ev.id, { kind: "data", dataBase64: ev.dataBase64 });
    }
  });

  const unsubExit = api.onPtyExit((ev) => {
    if (isDisposed()) return;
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
        if (isDisposed()) return;
        const msg = err instanceof Error ? err.message : String(err);
        term.writeln(`\r\n[PTY write failed: ${msg}]`);
      });
  });

  const resizeDisposable = term.onResize(({ cols, rows }) => {
    if (compact) return;
    const pid = ptyIdRef.current;
    if (pid) schedulePtyResize(pid, cols, rows);
  });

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
      if (!isDisposed()) {
        safeFit();
        safeScrollToBottom();
      }
    });
  }

  let releaseSpawnConsumer = () => {};
  let spawnRafId: number | null = window.requestAnimationFrame(() => {
    spawnRafId = null;
    if (isDisposed()) return;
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

    const spawnEpoch = liveTab.restartEpoch ?? 0;
    const spawnKey = `${tab.id}:${spawnEpoch}`;
    if (liveTab.status === "exited" || pendingPtySpawns.has(spawnKey)) {
      return;
    }

    pendingPtySpawns.add(spawnKey);
    const cols = Math.max(40, term.cols || 80);
    const rows = Math.max(12, term.rows || 24);
    const preferredShell = prefsRef.current.defaultShell.trim();
    void api
      .ptySpawn({ cwd: liveTab.cwd, cols, rows, ...(preferredShell ? { shell: preferredShell } : {}) })
      .then((res) => {
        const earlyEvents = drainEarlyPtyEvents(res.id);
        const shellBase = res.shell.split(/[/\\]/).pop() || "shell";
        const bound = setTerminalTabPty(tab.id, res.id, shellBase, spawnEpoch);
        if (!bound) return;
        if (isDisposed()) {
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
        const currentTab = useDesktopStore.getState().terminalTabs.find((item) => item.id === tab.id);
        if (currentTab && (currentTab.restartEpoch ?? 0) === spawnEpoch) {
          markTerminalTabFailed(tab.id);
        }
        if (!isDisposed()) {
          term.writeln(`\r\n[PTY spawn failed: ${err instanceof Error ? err.message : String(err)}]`);
        }
      })
      .finally(() => {
        pendingPtySpawns.delete(spawnKey);
      });
  });

  const dispose = () => {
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
    inputDisposable.dispose();
    resizeDisposable.dispose();
    unsubData();
    unsubExit();
  };

  return { surfaceHandlers, dispose };
}
