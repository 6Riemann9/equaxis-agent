import React, { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Eraser, Plus, Send, X } from "lucide-react";
import {
  decodeBase64ToUint8Array,
  encodeUtf8ToBase64,
  getDesktopClient
} from "../lib/client";
import { translate } from "../lib/i18n";
import { useDesktopStore, type TerminalTabItem } from "../store/useDesktopStore";

const DARK_XTERM_THEME = {
  background: "#1E1E1D",
  foreground: "#EEECE8",
  cursor: "#D97757",
  cursorAccent: "#1E1E1D",
  selectionBackground: "rgba(217, 119, 87, 0.30)",
  black: "#262624",
  red: "#E06C65",
  green: "#6FB983",
  yellow: "#E2A354",
  blue: "#D97757",
  magenta: "#C88CA4",
  cyan: "#82A89C",
  white: "#EEECE8",
  brightBlack: "#787670",
  brightRed: "#F08D86",
  brightGreen: "#7CD494",
  brightYellow: "#ECC07B",
  brightBlue: "#E48D70",
  brightMagenta: "#D9A4B8",
  brightCyan: "#9CC0B5",
  brightWhite: "#FAF9F5"
};

const LIGHT_XTERM_THEME = {
  background: "#FAF9F5",
  foreground: "#1A1918",
  cursor: "#C96442",
  cursorAccent: "#FAF9F5",
  selectionBackground: "rgba(201, 100, 66, 0.22)",
  black: "#262624",
  red: "#C53B34",
  green: "#2E7D4A",
  yellow: "#B26A18",
  blue: "#C96442",
  magenta: "#9C5B76",
  cyan: "#387266",
  white: "#F3F1EA",
  brightBlack: "#5E5C56",
  brightRed: "#D64E47",
  brightGreen: "#3A945A",
  brightYellow: "#C97D22",
  brightBlue: "#D97757",
  brightMagenta: "#B06D88",
  brightCyan: "#48887A",
  brightWhite: "#FFFFFF"
};

interface TerminalSurfaceProps {
  tab: TerminalTabItem;
  active: boolean;
  paneVisible: boolean;
  registerClearHandler: (tabId: string, fn: () => void) => void;
}

const TerminalSurface: React.FC<TerminalSurfaceProps> = ({
  tab,
  active,
  paneVisible,
  registerClearHandler
}) => {
  const theme = useDesktopStore((s) => s.theme);
  const setTerminalTabPty = useDesktopStore((s) => s.setTerminalTabPty);
  const markTerminalTabExited = useDesktopStore((s) => s.markTerminalTabExited);
  const appendTerminalOutput = useDesktopStore((s) => s.appendTerminalOutput);

  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const ptyIdRef = useRef<string | null>(tab.ptyId);

  useEffect(() => {
    ptyIdRef.current = tab.ptyId;
  }, [tab.ptyId]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const api = getDesktopClient();
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      lineHeight: 1.4,
      fontFamily: '"JetBrains Mono", "Cascadia Code", ui-monospace, monospace',
      theme: theme === "dark" ? DARK_XTERM_THEME : LIGHT_XTERM_THEME,
      scrollback: 4000,
      allowProposedApi: true
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);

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

    termRef.current = term;
    fitRef.current = fitAddon;
    registerClearHandler(tab.id, () => term.clear());

    let disposed = false;
    const textDecoder = new TextDecoder("utf-8", { fatal: false });
    let pendingOutput = "";
    let pendingPtyId: string | null = null;
    let outputFlushTimer: number | null = null;

    const flushPendingOutput = () => {
      if (outputFlushTimer !== null) {
        window.clearTimeout(outputFlushTimer);
        outputFlushTimer = null;
      }
      if (pendingOutput && pendingPtyId) {
        const chunk = pendingOutput;
        const pid = pendingPtyId;
        pendingOutput = "";
        appendTerminalOutput(pid, chunk);
      }
    };

    const unsubData = api.onPtyData((ev) => {
      if (disposed || ev.id !== ptyIdRef.current) return;
      try {
        const bytes = decodeBase64ToUint8Array(ev.dataBase64);
        term.write(bytes);
        const text = textDecoder.decode(bytes, { stream: true });
        if (text) {
          pendingPtyId = ev.id;
          pendingOutput += text;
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
      const pid = ptyIdRef.current;
      if (!pid) return;
      void api.ptyWrite({
        id: pid,
        dataBase64: encodeUtf8ToBase64(data)
      });
    });

    const resizeDisposable = term.onResize(({ cols, rows }) => {
      const pid = ptyIdRef.current;
      if (!pid) return;
      void api.ptyResize({ id: pid, cols, rows }).catch(() => undefined);
    });

    const safeFit = () => {
      if (disposed) return;
      try {
        fitAddon.fit();
      } catch {
        // ignore if hidden/zero size
      }
    };

    window.requestAnimationFrame(() => {
      safeFit();
      const cols = Math.max(40, term.cols || 80);
      const rows = Math.max(12, term.rows || 24);
      void api
        .ptySpawn({ cwd: tab.cwd, cols, rows })
        .then((res) => {
          if (disposed) {
            void api.ptyKill({ id: res.id }).catch(() => undefined);
            return;
          }
          ptyIdRef.current = res.id;
          const shellBase = res.shell.split(/[/\\]/).pop() || "shell";
          setTerminalTabPty(tab.id, res.id, shellBase);
          safeFit();
          void api.ptyResize({ id: res.id, cols: term.cols, rows: term.rows }).catch(() => undefined);
        })
        .catch((err) => {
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
      flushPendingOutput();
      ro.disconnect();
      inputDisposable.dispose();
      resizeDisposable.dispose();
      unsubData();
      unsubExit();
      const pid = ptyIdRef.current;
      if (pid) {
        void api.ptyKill({ id: pid }).catch(() => undefined);
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // Intentionally mount once per tab ID
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id]);

  // Sync warm theme dynamically
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = theme === "dark" ? DARK_XTERM_THEME : LIGHT_XTERM_THEME;
    }
  }, [theme]);

  // Refit & focus when tab becomes visible
  useEffect(() => {
    if (active && paneVisible) {
      window.requestAnimationFrame(() => {
        try {
          fitRef.current?.fit();
          termRef.current?.focus();
        } catch {
          // ignore
        }
      });
    }
  }, [active, paneVisible]);

  return (
    <div
      ref={containerRef}
      className={`h-full w-full overflow-hidden ${active ? "block" : "hidden"}`}
    />
  );
};

export const TerminalPane: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const openPanes = useDesktopStore((s) => s.openPanes);
  const maximizedPane = useDesktopStore((s) => s.maximizedPane);
  const terminalTabs = useDesktopStore((s) => s.terminalTabs);
  const activeTerminalTabId = useDesktopStore((s) => s.activeTerminalTabId);

  const addTerminalTab = useDesktopStore((s) => s.addTerminalTab);
  const closeTerminalTab = useDesktopStore((s) => s.closeTerminalTab);
  const setActiveTerminalTab = useDesktopStore((s) => s.setActiveTerminalTab);
  const appendToComposer = useDesktopStore((s) => s.appendToComposer);

  const clearHandlersRef = useRef<Record<string, () => void>>({});
  const activeTab = terminalTabs.find((t) => t.id === activeTerminalTabId) ?? null;
  const paneVisible =
    openPanes.includes("terminal") && (!maximizedPane || maximizedPane === "terminal");

  const handleClear = () => {
    if (!activeTab) return;
    clearHandlersRef.current[activeTab.id]?.();
  };

  const handleSendOutputToAgent = () => {
    if (!activeTab || !activeTab.recentOutput.trim()) return;
    const tail = activeTab.recentOutput.trim().slice(-2400);
    appendToComposer(
      `${
        locale === "zh"
          ? "以下是我集成终端的近期输出，请帮我分析："
          : "Recent output from my integrated terminal:"
      }\n\`\`\`terminal\n${tail}\n\`\`\``
    );
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Sub-toolbar: Tabs & Actions */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-2.5">
        <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
          {terminalTabs.map((tab) => {
            const active = tab.id === activeTerminalTabId;
            return (
              <div
                key={tab.id}
                className={`group flex h-6 items-center gap-1.5 rounded-md border px-2 text-[11px] transition-colors ${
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
                    className={`h-1.5 w-1.5 rounded-full ${
                      tab.status === "ready"
                        ? "bg-[var(--status-ok)]"
                        : tab.status === "exited"
                          ? "bg-[var(--status-danger)]"
                          : "animate-pulse bg-[var(--status-warn)]"
                    }`}
                  />
                  <span className="font-mono">{tab.title}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void closeTerminalTab(tab.id)}
                  className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--status-danger)]"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            );
          })}

          <button
            type="button"
            onClick={() => addTerminalTab(cwd)}
            title={translate(locale, "terminalNewTab")}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <Plus className="h-3 w-3" />
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {activeTab && (
            <span className="hidden max-w-[160px] truncate font-mono text-[10px] text-[var(--text-muted)] xl:inline">
              {activeTab.cwd}
            </span>
          )}

          <button
            type="button"
            onClick={handleClear}
            disabled={!activeTab}
            title={translate(locale, "terminalClear")}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <Eraser className="h-3 w-3" />
            <span className="hidden md:inline">{translate(locale, "terminalClear")}</span>
          </button>

          <button
            type="button"
            onClick={handleSendOutputToAgent}
            disabled={!activeTab || !activeTab.recentOutput.trim()}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 text-[10.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-40"
          >
            <Send className="h-3 w-3 text-[var(--accent-primary)]" />
            <span>{translate(locale, "terminalSendOutput")}</span>
          </button>
        </div>
      </div>

      {/* Terminal Viewport */}
      <div className="min-h-0 flex-1 bg-[var(--bg-canvas)]">
        {terminalTabs.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-[12px] text-[var(--text-muted)]">
            <p>{translate(locale, "terminalNoTabs")}</p>
            <button
              type="button"
              onClick={() => addTerminalTab(cwd)}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[11.5px] font-medium text-white hover:bg-[var(--accent-hover)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{translate(locale, "terminalNewTab")}</span>
            </button>
          </div>
        ) : (
          terminalTabs.map((tab) => (
            <TerminalSurface
              key={tab.id}
              tab={tab}
              active={tab.id === activeTerminalTabId}
              paneVisible={paneVisible}
              registerClearHandler={(id, fn) => {
                clearHandlersRef.current[id] = fn;
              }}
            />
          ))
        )}
      </div>
    </div>
  );
};
