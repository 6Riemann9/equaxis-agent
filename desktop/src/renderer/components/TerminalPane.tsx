import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import {
  Check, ChevronRight, ClipboardPaste, Copy, Eraser, MoreHorizontal, Plus, RotateCcw, Send, TextSelect, X
} from "lucide-react";
import type { EquaxisDesktopApi } from "@shared/protocol";
import { clampFloatingPosition } from "../lib/chat-interactions";
import { decodeBase64ToUint8Array, encodeUtf8ToBase64, getDesktopClient } from "../lib/client";
import { selectByLocale, useT, type Locale } from "../lib/i18n";
import { useImeSafeEnter } from "../lib/useImeSafeEnter";
import { useMenuNavigation } from "../lib/useMenuNavigation";
import {
  TERMINAL_SHELL_OPTIONS, classifyTerminalKey, clearSyncedPtySize, clearTerminalReplaySnapshot,
  extractTerminalBufferSnapshot, formatTerminalReplayForWrite, getTerminalShortcutLabels, getXtermTheme,
  hasTerminalReplaySnapshot, filterConptyReplayFrame, pruneTerminalReplaySnapshots, readTerminalPrefs, readTerminalReplaySnapshot,
  recordSyncedPtySize, resolveTerminalPlatform, sanitizeTerminalReplayOutput, saveTerminalReplaySnapshot,
  syncPtySizeIfNeeded, writeTerminalPrefs, type TerminalPrefs, type TerminalShellId
} from "../lib/terminal-helpers";
import { buildCodeFontStack, useDesktopStore, type TerminalTabItem } from "../store/useDesktopStore";
import { EquaxisSelect } from "./ui/EquaxisSelect";

export type { TerminalPrefs };

// 防止跨组件切换或 StrictMode 重复创建 PTY
const pendingPtySpawns = new Set<string>();

/**
 * 优先通过受信任 Electron IPC / Bridge 通道读取剪贴板文本，失败或不可用时回退浏览器 Clipboard API。
 */
export async function readTerminalClipboardText(
  api: Pick<EquaxisDesktopApi, "clipboardReadText"> = getDesktopClient()
): Promise<string> {
  try {
    if (typeof api.clipboardReadText === "function") {
      const text = await api.clipboardReadText();
      if (typeof text === "string") return text;
    }
  } catch {
    // catch-ok: Electron 主进程或 Bridge 剪贴板读取失败时回退至浏览器 Clipboard API
  }
  try {
    if (typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function") {
      return await navigator.clipboard.readText();
    }
  } catch {
    // catch-ok: 浏览器环境剪贴板读取被拒或无焦点时返回空字符串，避免阻断终端交互
  }
  return "";
}

/** 优先通过受信任 Electron IPC / Bridge 通道写入剪贴板文本，失败或不可用时回退浏览器 Clipboard API。 */
export async function writeTerminalClipboardText(
  text: string,
  api: Pick<EquaxisDesktopApi, "clipboardWriteText"> = getDesktopClient()
): Promise<boolean> {
  if (!text) return false;
  if (typeof api.clipboardWriteText === "function") {
    try {
      await api.clipboardWriteText(text);
      return true;
    } catch {
      // catch-ok: Electron 主进程或 Bridge 剪贴板写入失败时回退至浏览器 Clipboard API
    }
  }
  if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // catch-ok: 浏览器环境剪贴板写入被拒时静默降级，避免中断终端操作
    }
  }
  return false;
}

interface TerminalSurfaceHandlers {
  clear: () => void;
  selectAll: () => void;
  copySelection: (overrideText?: string) => Promise<boolean>;
  paste: () => Promise<void>;
  focus: () => void;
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
  onCopied: () => void;
  onOpenContextMenu: (payload: TerminalContextMenuOpenPayload) => void;
}

const TerminalSurface: React.FC<TerminalSurfaceProps> = ({
  tab,
  active,
  paneVisible,
  compact = false,
  prefs,
  registerSurfaceHandlers,
  onCopied,
  onOpenContextMenu
}) => {
  const brandTheme = useDesktopStore((s) => s.brandTheme);
  const codeFont = useDesktopStore((s) => s.settings.code.codeFont);
  const codeFontSize = useDesktopStore((s) => s.settings.code.codeFontSize);
  const setTerminalTabPty = useDesktopStore((s) => s.setTerminalTabPty);
  const markTerminalTabExited = useDesktopStore((s) => s.markTerminalTabExited);
  const appendTerminalOutput = useDesktopStore((s) => s.appendTerminalOutput);

  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const ptyIdRef = useRef<string | null>(tab.ptyId);
  const prefsRef = useRef<TerminalPrefs>(prefs);
  prefsRef.current = prefs;
  const registerSurfaceHandlersRef = useRef(registerSurfaceHandlers);
  registerSurfaceHandlersRef.current = registerSurfaceHandlers;
  const onCopiedRef = useRef(onCopied);
  onCopiedRef.current = onCopied;
  const onOpenContextMenuRef = useRef(onOpenContextMenu);
  onOpenContextMenuRef.current = onOpenContextMenu;

  useEffect(() => {
    ptyIdRef.current = tab.ptyId;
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
    term.loadAddon(fitAddon);
    term.open(el);

    let disposed = false;
    let pasteInFlight = false;
    let suppressNativePasteUntil = 0;

    const copySelectionToClipboard = async (overrideText?: string): Promise<boolean> => {
      const selected = overrideText !== undefined ? overrideText : term.getSelection();
      if (!selected) return false;
      const ok = await writeTerminalClipboardText(selected, api);
      if (!disposed) {
        term.clearSelection();
        if (ok) {
          onCopiedRef.current();
        }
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

    // Capture phase on xterm's surface so native rightClickHandler won't move hidden textarea or pop OS menu.
    const surface = term.element ?? el;
    const handleContextMenu = (event: MouseEvent) => {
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
    surface.addEventListener("contextmenu", handleContextMenu, true);
    surface.addEventListener("paste", handleNativePaste, true);

    // Safe WebGL acceleration with canvas/DOM fallback
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        try {
          webgl.dispose();
        } catch {
          // ignore
        }
      });
      term.loadAddon(webgl);
    } catch {
      // WebGL unavailable or blocked; default renderer remains active
    }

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

    termRef.current = term;
    fitRef.current = fitAddon;
    registerSurfaceHandlersRef.current(tab.id, {
      clear: clearTerminalAndCache,
      selectAll: () => term.selectAll(),
      copySelection: copySelectionToClipboard,
      paste: pasteFromClipboard,
      focus: () => term.focus()
    });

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
      return true;
    });

    const unsubData = api.onPtyData((ev) => {
      if (disposed || ev.id !== ptyIdRef.current) return;
      try {
        const bytes = decodeBase64ToUint8Array(ev.dataBase64);
        const rawText = textDecoder.decode(bytes, { stream: true });
        let writePayload: string | Uint8Array = bytes;
        let effectiveText = rawText;
        if (Date.now() < suppressReplayClearUntil) {
          effectiveText = filterConptyReplayFrame(rawText);
          if (!effectiveText) return;
          if (effectiveText !== rawText) writePayload = effectiveText;
        }
        term.write(writePayload);
        if (effectiveText) {
          pendingPtyId = ev.id;
          pendingOutput += effectiveText;
          if (outputFlushTimer === null) {
            outputFlushTimer = window.setTimeout(flushPendingOutput, 48);
          }
        }
      } catch {
        // ignore invalid base64 frame
      }
    });

    const unsubExit = api.onPtyExit((ev) => {
      if (disposed || ev.id !== ptyIdRef.current) return;
      clearSyncedPtySize(ev.id);
      const tail = textDecoder.decode();
      if (tail) {
        pendingPtyId = ev.id;
        pendingOutput += tail;
      }
      flushPendingOutput();
      markTerminalTabExited(ev.id, ev.code);
      term.writeln(`\r\n[process exited with code ${ev.code ?? "null"}]`);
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
      if (disposed) return;
      try {
        fitAddon.fit();
      } catch {
        // ignore if hidden/zero size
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
          term.scrollToBottom();
        }
      });
    }

    window.requestAnimationFrame(() => {
      safeFit();
      term.scrollToBottom();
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
      const cols = Math.max(40, term.cols || 80);
      const rows = Math.max(12, term.rows || 24);
      const preferredShell = prefsRef.current.defaultShell.trim();
      void api
        .ptySpawn({ cwd: liveTab.cwd, cols, rows, ...(preferredShell ? { shell: preferredShell } : {}) })
        .then((res) => {
          pendingPtySpawns.delete(tab.id);
          const shellBase = res.shell.split(/[/\\]/).pop() || "shell";
          setTerminalTabPty(tab.id, res.id, shellBase);
          if (disposed) return;
          ptyIdRef.current = res.id;
          safeFit();
          recordSyncedPtySize(res.id, term.cols, term.rows);
          void api.ptyResize({ id: res.id, cols: term.cols, rows: term.rows }).catch(() => undefined);
        })
        .catch((err) => {
          pendingPtySpawns.delete(tab.id);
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
      if (ptyResizeTimer !== null) {
        window.clearTimeout(ptyResizeTimer);
        ptyResizeTimer = null;
      }
      flushPendingOutput();
      ro.disconnect();
      inputDisposable.dispose();
      selectionDisposable.dispose();
      resizeDisposable.dispose();
      unsubData();
      unsubExit();
      // 不在这里 kill PTY，保证缩小化悬浮与分屏布局调整时保留终端会话；仅关闭标签/窗口时由 store 销毁
      if (!compact) {
        const liveSnapTab = useDesktopStore.getState().terminalTabs.find((item) => item.id === tab.id);
        const latestCursor = liveSnapTab?.outputCursor ?? liveSnapTab?.recentOutput?.length ?? 0;
        saveTerminalReplaySnapshot(tab.id, extractTerminalBufferSnapshot(term.buffer.active), latestCursor);
      }
      surface.removeEventListener("contextmenu", handleContextMenu, true);
      surface.removeEventListener("paste", handleNativePaste, true);
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // Intentionally mount once per tab ID / surface mode / restartEpoch
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, compact, tab.restartEpoch ?? 0]);

  // Sync theme, font family, font size and terminal options dynamically
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = getXtermTheme(brandTheme);
    }
  }, [brandTheme]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.cursorStyle = prefs.cursorStyle;
    term.options.cursorBlink = prefs.cursorBlink;
    term.options.scrollback = prefs.scrollback;
  }, [prefs]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = effectiveFontSize;
    term.options.fontFamily = buildCodeFontStack(codeFont);
    if (active && paneVisible) {
      try {
        fitRef.current?.fit();
      } catch {
        // ignore
      }
    }
  }, [codeFont, effectiveFontSize, active, paneVisible]);

  // Refit & focus when tab becomes visible
  useEffect(() => {
    if (active && paneVisible) {
      window.requestAnimationFrame(() => {
        try {
          fitRef.current?.fit();
          termRef.current?.scrollToBottom();
          if (!compact) {
            termRef.current?.focus();
          }
        } catch {
          // ignore
        }
      });
    }
  }, [active, paneVisible, compact]);

  // 发送从对话代码块「运行」触发的待执行终端命令
  const pendingTerminalCommand = useDesktopStore((s) => s.pendingTerminalCommand);
  const consumePendingTerminalCommand = useDesktopStore((s) => s.consumePendingTerminalCommand);
  useEffect(() => {
    if (!active || !pendingTerminalCommand || tab.status !== "ready" || !tab.ptyId) {
      return;
    }
    const ptyId = tab.ptyId;
    const cmd = consumePendingTerminalCommand();
    if (!cmd) return;
    const timer = window.setTimeout(() => {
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

const TerminalCompactPreview: React.FC<{
  cwd: string;
  tabs: TerminalTabItem[];
  activeTab: TerminalTabItem | null;
  locale: Locale;
  onAddTab: () => void;
  onSendToAgent: () => void;
  onRestore?: () => void;
}> = ({ cwd, tabs, activeTab, locale, onAddTab, onSendToAgent, onRestore }) => {
  const t = useT(locale);
  const appendTerminalOutput = useDesktopStore((s) => s.appendTerminalOutput);
  const markTerminalTabExited = useDesktopStore((s) => s.markTerminalTabExited);
  const outputRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const [cmdDraft, setCmdDraft] = useState("");

  // 最小化期间轻量保活 PTY 输出订阅，避免恢复分屏后丢失历史输出
  useEffect(() => {
    const api = getDesktopClient();
    const decoders = new Map<string, TextDecoder>();
    const unsubData = api.onPtyData((ev) => {
      if (!tabsRef.current.some((t) => t.ptyId === ev.id)) return;
      try {
        const bytes = decodeBase64ToUint8Array(ev.dataBase64);
        let decoder = decoders.get(ev.id);
        if (!decoder) {
          decoder = new TextDecoder("utf-8", { fatal: false });
          decoders.set(ev.id, decoder);
        }
        const chunk = sanitizeTerminalReplayOutput(decoder.decode(bytes, { stream: true }));
        if (chunk) {
          appendTerminalOutput(ev.id, chunk);
        }
      } catch {
        // ignore invalid base64 frame
      }
    });
    const unsubExit = api.onPtyExit((ev) => {
      if (!tabsRef.current.some((t) => t.ptyId === ev.id)) return;
      const decoder = decoders.get(ev.id);
      if (decoder) {
        const tail = sanitizeTerminalReplayOutput(decoder.decode());
        if (tail) appendTerminalOutput(ev.id, tail);
        decoders.delete(ev.id);
      }
      markTerminalTabExited(ev.id, ev.code);
    });
    return () => {
      unsubData();
      unsubExit();
    };
  }, [appendTerminalOutput, markTerminalTabExited]);

  const tailText = React.useMemo(() => {
    if (!activeTab?.recentOutput) return "";
    const lines = sanitizeTerminalReplayOutput(activeTab.recentOutput)
      .replace(/\u001b\[[0-9;]*m/g, "")
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+$/, ""))
      .filter((line) => line.trim().length > 0);
    return lines.slice(-10).join("\n");
  }, [activeTab?.recentOutput]);

  useEffect(() => {
    const el = outputRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [tailText]);

  const handleSendCommand = () => {
    const cmd = cmdDraft.trim();
    if (!cmd || !activeTab?.ptyId || activeTab.status !== "ready") return;
    const ptyId = activeTab.ptyId;
    setCmdDraft("");
    void getDesktopClient()
      .ptyWrite({
        id: ptyId,
        dataBase64: encodeUtf8ToBase64(`${cmd}\r`)
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        appendTerminalOutput(ptyId, `\n[PTY write failed: ${msg}]\n`);
      });
  };

  const cmdIme = useImeSafeEnter<HTMLInputElement>({
    allowShiftEnter: true,
    onEnter: handleSendCommand
  });

  const dirName = cwd ? cwd.split(/[/\\]/).filter(Boolean).pop() || cwd : "~";

  if (tabs.length === 0 || !activeTab) {
    return (
      <div className="flex h-full items-center justify-between gap-2.5 px-3 py-2 text-[11px]">
        <div className="min-w-0">
          <div className="truncate font-mono font-medium text-[var(--text-primary)]">
            $ {dirName}
          </div>
          <div className="mt-0.5 truncate text-[10.5px] text-[var(--text-muted)]">
            {t("vm.terminal.noActiveTerminal")}
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            onAddTab();
            onRestore?.();
          }}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)]/60"
        >
          <Plus className="h-3 w-3 text-[var(--accent-primary)]" />
          <span>{t("vm.terminal.newTabShort")}</span>
        </button>
      </div>
    );
  }

  const dotClass =
    activeTab.status === "ready"
      ? "bg-[var(--status-ok)]"
      : activeTab.status === "connecting"
        ? "bg-[var(--status-warn)] animate-pulse"
        : "bg-[var(--text-muted)]";

  const hasOutput = Boolean(activeTab.recentOutput.trim());
  const canSendCommand = activeTab.status === "ready" && Boolean(activeTab.ptyId);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex h-6 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/55 px-2.5 text-[10.5px]">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
          <span className="truncate font-mono font-medium text-[var(--text-primary)]">
            {activeTab.title}
          </span>
          {tabs.length > 1 && (
            <span className="rounded bg-[var(--bg-hover)] px-1 font-mono text-[9.5px] text-[var(--text-muted)]">
              {tabs.length}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {hasOutput && (
            <button
              type="button"
              onClick={onSendToAgent}
              aria-label={t("a11y.sendTerminalToAgent")}
              title={t("a11y.sendTerminalToAgent")}
              className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--accent-primary)]"
            >
              <Send className="h-3 w-3" />
            </button>
          )}
          {onRestore && (
            <button
              type="button"
              onClick={onRestore}
              className="shrink-0 text-[10.5px] text-[var(--accent-primary)] hover:underline"
            >
              {t("vm.terminal.expand")}
            </button>
          )}
        </div>
      </div>

      <div
        ref={outputRef}
        className="min-h-0 flex-1 overflow-y-auto px-2.5 py-1.5 font-mono text-[10.5px] leading-[1.4]"
      >
        {tailText ? (
          <pre className="whitespace-pre-wrap break-all text-[var(--text-primary)]">
            {tailText}
          </pre>
        ) : (
          <div className="space-y-1">
            <div className="flex items-center gap-1.5 text-[var(--text-primary)]">
              <span className="text-[var(--accent-primary)]">$</span>
              <span className="truncate">{dirName}</span>
            </div>
            <div className="text-[var(--text-muted)]">
              {activeTab.status === "exited"
                ? t("vm.terminal.processExited", { code: activeTab.exitCode ?? 0 })
                : t("vm.terminal.readyAwaiting")}
            </div>
          </div>
        )}
      </div>

      {canSendCommand && (
        <div className="flex shrink-0 items-center gap-1.5 border-t border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/55 px-2 py-1">
          <span className="font-mono text-[10.5px] text-[var(--accent-primary)]">$</span>
          <input
            type="text"
            value={cmdDraft}
            onChange={(e) => setCmdDraft(e.target.value)}
            onKeyDown={cmdIme.onKeyDown}
            placeholder={t("vm.terminal.runCommandPlaceholder")}
            className="min-w-0 flex-1 bg-transparent font-mono text-[10.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
        </div>
      )}
    </div>
  );
};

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
  const menuRef = useRef<HTMLDivElement>(null);
  const menuPopoverRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const surfaceHandlersRef = useRef<Record<string, TerminalSurfaceHandlers>>({});

  const t = useT(locale);
  const activeTab = terminalTabs.find((t) => t.id === activeTerminalTabId) ?? terminalTabs[0] ?? null;
  const paneVisible = compact
    ? minimizedPanes.includes("terminal")
    : openPanes.includes("terminal") && (!maximizedPane || maximizedPane === "terminal");

  const closeContextMenu = React.useCallback(() => {
    setContextMenu(null);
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
      if (e.button !== 0 || !activeTerminalTabId) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("button")) return;
      surfaceHandlersRef.current[activeTerminalTabId]?.focus();
    };
    viewport.addEventListener("mousedown", onMouseDown);
    return () => {
      viewport.removeEventListener("mousedown", onMouseDown);
    };
  }, [activeTerminalTabId]);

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
        <div className="flex min-w-[116px] flex-1 items-center gap-1 overflow-hidden">
          <div
            data-testid="terminal-tab-list"
            className={`flex flex-initial items-center gap-1 overflow-x-auto ${
              terminalTabs.length > 0 ? "min-w-[88px]" : "min-w-0"
            }`}
          >
            {terminalTabs.map((tab) => {
              const active = tab.id === activeTerminalTabId;
              return (
                <div
                  key={tab.id}
                  className={`group flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2 text-[11px] transition-colors ${
                    active
                      ? "border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)]"
                      : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setActiveTerminalTab(tab.id)}
                    className="flex items-center gap-1.5"
                  >
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        tab.status === "ready"
                          ? "bg-[var(--status-ok)]"
                          : tab.status === "exited"
                            ? "bg-[var(--status-danger)]"
                            : "animate-pulse bg-[var(--status-warn)]"
                      }`}
                    />
                    <span className="font-mono">{tab.title}</span>
                  </button>
                  {tab.status === "exited" && restartTerminalTab && (
                    <button
                      type="button"
                      onClick={() => void restartTerminalTab(tab.id)}
                      aria-label={t("a11y.restartTerminal")}
                      title={t("a11y.restartTerminal")}
                      className="rounded p-0.5 text-[var(--status-warn)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-primary)]"
                    ><RotateCcw className="h-2.5 w-2.5" /></button>
                  )}
                  <button
                    type="button"
                    aria-label={t("a11y.closeTerminalTab")}
                    onClick={() => void closeTerminalTab(tab.id)}
                    className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--status-danger)]"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </div>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => addTerminalTab(cwd)}
            aria-label={t("terminalNewTab")}
            title={t("terminalNewTab")}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <Plus className="h-3 w-3" />
          </button>
        </div>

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

          {menuOpen && (() => {
            const menuNode = (
            <div
              ref={menuPopoverRef}
              role="menu"
              aria-label={t("vm.terminal.optionsAria")}
              className={
                menuPos && typeof document !== "undefined"
                  ? "fixed z-[60] max-h-[calc(100vh-24px)] w-56 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
                  : "absolute right-0 top-full z-[60] mt-1.5 max-h-[calc(100vh-80px)] w-56 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
              }
              style={
                menuPos && typeof document !== "undefined"
                  ? { top: menuPos.top, left: menuPos.left, boxShadow: "var(--shadow-popover)" }
                  : { boxShadow: "var(--shadow-popover)" }
              }
            >
              {/* Cursor style */}
              <button
                type="button"
                role="menuitem"
                onClick={() => setSubMenu(subMenu === "cursor" ? null : "cursor")}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{t("vm.terminal.cursorStyle")}</span>
                <span className="flex items-center gap-1 font-mono text-[11px] capitalize text-[var(--text-muted)]">
                  {prefs.cursorStyle}
                  <ChevronRight
                    className={`h-3 w-3 transition-transform ${subMenu === "cursor" ? "rotate-90" : ""}`}
                  />
                </span>
              </button>

              {subMenu === "cursor" && (
                <div className="mx-1 mb-1 grid grid-cols-3 gap-1 rounded-lg bg-[var(--bg-canvas)] p-1">
                  {(["block", "bar", "underline"] as const).map((styleOpt) => (
                    <button
                      key={styleOpt}
                      type="button"
                      role="menuitemradio"
                      aria-checked={prefs.cursorStyle === styleOpt}
                      onClick={() => updatePrefs({ cursorStyle: styleOpt })}
                      className={`rounded-md py-1 text-center font-mono text-[11px] capitalize transition-colors ${
                        prefs.cursorStyle === styleOpt
                          ? "bg-[var(--accent-soft)] font-medium text-[var(--accent-primary)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      {styleOpt}
                    </button>
                  ))}
                </div>
              )}

              {/* Blink cursor */}
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={prefs.cursorBlink}
                onClick={() => updatePrefs({ cursorBlink: !prefs.cursorBlink })}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{t("vm.terminal.blinkCursor")}</span>
                {prefs.cursorBlink && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
              </button>

              {/* Copy on select */}
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={prefs.copyOnSelect}
                onClick={() => updatePrefs({ copyOnSelect: !prefs.copyOnSelect })}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{t("vm.terminal.copyOnSelect")}</span>
                {prefs.copyOnSelect && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
              </button>

              {/* Scrollback */}
              <button
                type="button"
                role="menuitem"
                onClick={() => setSubMenu(subMenu === "scrollback" ? null : "scrollback")}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{t("vm.terminal.scrollback")}</span>
                <span className="flex items-center gap-1 font-mono text-[11px] text-[var(--text-muted)]">
                  {prefs.scrollback.toLocaleString()} {t("vm.terminal.linesUnit")}
                  <ChevronRight
                    className={`h-3 w-3 transition-transform ${
                      subMenu === "scrollback" ? "rotate-90" : ""
                    }`}
                  />
                </span>
              </button>

              {subMenu === "scrollback" && (
                <div className="mx-1 mt-0.5 grid grid-cols-2 gap-1 rounded-lg bg-[var(--bg-canvas)] p-1">
                  {([1000, 4000, 10000, 25000] as const).map((lines) => (
                    <button
                      key={lines}
                      type="button"
                      role="menuitemradio"
                      aria-checked={prefs.scrollback === lines}
                      onClick={() => updatePrefs({ scrollback: lines })}
                      className={`rounded-md py-1 text-center font-mono text-[11px] transition-colors ${
                        prefs.scrollback === lines
                          ? "bg-[var(--accent-soft)] font-medium text-[var(--accent-primary)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      {lines.toLocaleString()}
                    </button>
                  ))}
                </div>
              )}
            </div>
            );
            return typeof document !== "undefined" ? createPortal(menuNode, document.body) : menuNode;
          })()}
        </div>
      </div>

      {/* Terminal Viewport */}
      <div ref={viewportRef} className="min-h-0 flex-1 bg-[var(--bg-canvas)] p-1.5">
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
              active={tab.id === activeTerminalTabId}
              paneVisible={paneVisible}
              prefs={prefs}
              registerSurfaceHandlers={(id, handlers) => {
                surfaceHandlersRef.current[id] = handlers;
              }}
              onCopied={triggerCopiedFeedback}
              onOpenContextMenu={openSurfaceContextMenu}
            />
          ))
        )}
      </div>

      {contextMenu && (() => {
        const targetTab = terminalTabs.find((item) => item.id === contextMenu.tabId) ?? activeTab;
        const canSendOutput = Boolean(targetTab && targetTab.recentOutput.trim());
        const menuItemCls =
          "flex w-full items-center justify-between gap-4 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:pointer-events-none disabled:opacity-40";
        const kbdCls =
          "rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/75 px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]";
        const focusTargetTerminal = () => {
          surfaceHandlersRef.current[contextMenu.tabId]?.focus();
          if (typeof window !== "undefined") {
            window.requestAnimationFrame(() => surfaceHandlersRef.current[contextMenu.tabId]?.focus());
          }
        };
        const entries: Array<{
          id: string;
          testId: string;
          label: string;
          icon: React.ReactNode;
          shortcut?: string;
          disabled?: boolean;
          dividerBefore?: boolean;
          onSelect: () => void;
        }> = [
          {
            id: "copy",
            testId: "terminal-ctx-copy",
            label: t("vm.terminal.copy"),
            icon: <Copy className="h-3.5 w-3.5 text-[var(--accent-primary)]" />,
            shortcut: shortcutLabels.copy,
            disabled: !contextMenu.hasSelection,
            onSelect: () => {
              const handlers = surfaceHandlersRef.current[contextMenu.tabId];
              const selectedText = contextMenu.selectedText;
              setContextMenu(null);
              void (async () => {
                if (handlers) await handlers.copySelection(selectedText);
                else if (await writeTerminalClipboardText(selectedText, getDesktopClient())) triggerCopiedFeedback();
                focusTargetTerminal();
              })();
            }
          },
          {
            id: "paste",
            testId: "terminal-ctx-paste",
            label: t("vm.terminal.paste"),
            icon: <ClipboardPaste className="h-3.5 w-3.5 text-[var(--accent-primary)]" />,
            shortcut: shortcutLabels.paste,
            onSelect: () => {
              const handlers = surfaceHandlersRef.current[contextMenu.tabId];
              setContextMenu(null);
              focusTargetTerminal();
              if (handlers) void handlers.paste().finally(focusTargetTerminal);
            }
          },
          {
            id: "select-all",
            testId: "terminal-ctx-select-all",
            label: t("vm.terminal.selectAll"),
            icon: <TextSelect className="h-3.5 w-3.5 text-[var(--text-secondary)]" />,
            dividerBefore: true,
            onSelect: () => {
              const handlers = surfaceHandlersRef.current[contextMenu.tabId];
              setContextMenu(null);
              handlers?.selectAll();
              focusTargetTerminal();
            }
          },
          {
            id: "clear",
            testId: "terminal-ctx-clear",
            label: t("vm.terminal.clear"),
            icon: <Eraser className="h-3.5 w-3.5 text-[var(--text-secondary)]" />,
            onSelect: () => {
              const handlers = surfaceHandlersRef.current[contextMenu.tabId];
              setContextMenu(null);
              handlers?.clear();
              focusTargetTerminal();
            }
          },
          {
            id: "send-to-chat",
            testId: "terminal-ctx-send-to-chat",
            label: t("vm.terminal.sendToChat"),
            icon: <Send className="h-3.5 w-3.5 text-[var(--accent-primary)]" />,
            disabled: !canSendOutput,
            dividerBefore: true,
            onSelect: () => {
              setContextMenu(null);
              handleSendOutputToAgent(targetTab);
            }
          }
        ];
        const ctxMenuNode = (
          <div
            ref={contextMenuRef}
            role="menu"
            aria-label={t("vm.terminal.contextMenuAria")}
            data-testid="terminal-context-menu"
            style={{
              position: "fixed",
              left: `${contextMenu.left}px`,
              top: `${contextMenu.top}px`,
              zIndex: 1200,
              boxShadow: "var(--shadow-popover)"
            }}
            className="w-56 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1.5 text-[var(--text-primary)]"
          >
            {entries.map((entry) => (
              <React.Fragment key={entry.id}>
                {entry.dividerBefore && <div className="my-1 border-t border-[var(--border-subtle)]" />}
                <button
                  type="button"
                  role="menuitem"
                  data-testid={entry.testId}
                  disabled={entry.disabled}
                  onClick={entry.onSelect}
                  className={menuItemCls}
                >
                  <span className="flex items-center gap-2">
                    {entry.icon}
                    <span>{entry.label}</span>
                  </span>
                  {entry.shortcut && <span className={kbdCls}>{entry.shortcut}</span>}
                </button>
              </React.Fragment>
            ))}
          </div>
        );
        return typeof document !== "undefined" && document.body
          ? createPortal(ctxMenuNode, document.body)
          : ctxMenuNode;
      })()}
    </div>
  );
};
