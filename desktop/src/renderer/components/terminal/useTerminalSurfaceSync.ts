import type React from "react";
import { useEffect } from "react";
import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { encodeUtf8ToBase64, getDesktopClient } from "../../lib/client";
import { getXtermTheme, isXtermRendererAlive, type TerminalPrefs } from "../../lib/terminal-helpers";
import {
  buildCodeFontStack,
  useDesktopStore,
  type TerminalTabItem
} from "../../store/useDesktopStore";

type BrandTheme = ReturnType<typeof useDesktopStore.getState>["brandTheme"];

function canTouchXtermRenderer(term: Terminal | null, disposed: boolean): term is Terminal {
  return isXtermRendererAlive(
    term as unknown as Parameters<typeof isXtermRendererAlive>[0],
    disposed
  );
}

export function computeEffectiveTerminalFontSize(codeFontSize: number | undefined, compact: boolean): number {
  return compact
    ? Math.max(10, Math.min(13, (codeFontSize || 13) - 2))
    : Math.max(11, Math.min(18, codeFontSize || 13));
}

export function useTerminalSurfaceSync(params: {
  tab: TerminalTabItem;
  active: boolean;
  paneVisible: boolean;
  compact: boolean;
  brandTheme: BrandTheme;
  prefs: TerminalPrefs;
  codeFont: string;
  effectiveFontSize: number;
  containerRef: React.RefObject<HTMLDivElement | null>;
  termRef: React.MutableRefObject<Terminal | null>;
  fitRef: React.MutableRefObject<FitAddon | null>;
  disposedRef: React.MutableRefObject<boolean>;
}) {
  const {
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
  } = params;

  // Sync theme, font family, font size and terminal options dynamically
  useEffect(() => {
    const term = termRef.current;
    if (!canTouchXtermRenderer(term, disposedRef.current)) return;
    try {
      term.options.theme = getXtermTheme(brandTheme);
    } catch {
      // catch-ok: 主题切换恰逢终端未 open 或销毁过渡态时安全跳过
    }
  }, [brandTheme, termRef, disposedRef]);

  useEffect(() => {
    const term = termRef.current;
    if (!canTouchXtermRenderer(term, disposedRef.current)) return;
    try {
      term.options.cursorStyle = prefs.cursorStyle;
      term.options.cursorBlink = prefs.cursorBlink;
      term.options.scrollback = prefs.scrollback;
    } catch {
      // catch-ok: 终端偏好更新恰逢销毁过渡态时安全跳过
    }
  }, [prefs, termRef, disposedRef]);

  useEffect(() => {
    const term = termRef.current;
    if (!canTouchXtermRenderer(term, disposedRef.current)) return;
    try {
      term.options.fontSize = effectiveFontSize;
      term.options.fontFamily = buildCodeFontStack(codeFont);
    } catch {
      // catch-ok: 终端字体更新恰逢销毁过渡态时安全跳过
    }
    const el = containerRef.current;
    if (active && paneVisible && el && el.clientWidth >= 16 && el.clientHeight >= 16) {
      try {
        if (canTouchXtermRenderer(term, disposedRef.current)) {
          fitRef.current?.fit();
        }
      } catch {
        // catch-ok: 字体更新期间若终端容器尚未就绪则安全跳过 fit
      }
    }
  }, [codeFont, effectiveFontSize, active, paneVisible, containerRef, termRef, fitRef, disposedRef]);

  // Refit & focus when tab becomes visible
  useEffect(() => {
    if (!active || !paneVisible) return;
    const rafId = window.requestAnimationFrame(() => {
      const el = containerRef.current;
      const term = termRef.current;
      if (!canTouchXtermRenderer(term, disposedRef.current)) return;
      try {
        if (el && el.clientWidth >= 16 && el.clientHeight >= 16) {
          fitRef.current?.fit();
        }
        term.scrollToBottom();
        if (!compact) {
          term.focus();
        }
      } catch {
        // catch-ok: 切回显示焦点或滚动到底部时元素可能正处于卸载过渡态
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [active, paneVisible, compact, containerRef, termRef, fitRef, disposedRef]);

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
}
