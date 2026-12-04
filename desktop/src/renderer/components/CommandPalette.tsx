import React, { useEffect, useMemo, useRef, useState } from "react";
import { Command, FileCode2, Search, Zap } from "lucide-react";
import type { FileSearchMatch } from "@shared/protocol";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { getDesktopClient } from "../lib/client";
import { translate } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";

interface PaletteCommand {
  id: string;
  label: string;
  shortcut?: string;
  run: () => void | Promise<void>;
}

export const CommandPalette: React.FC = () => {
  const open = useDesktopStore((s) => s.commandPaletteOpen);
  const setOpen = useDesktopStore((s) => s.setCommandPaletteOpen);
  const locale = useDesktopStore((s) => s.locale);
  const shortcuts = useDesktopStore((s) => s.settings.shortcuts);
  const cwd = useDesktopStore((s) => s.cwd);
  const sidebarOpen = useDesktopStore((s) => s.sidebarOpen);

  const toggleTheme = useDesktopStore((s) => s.toggleTheme);
  const setBrandTheme = useDesktopStore((s) => s.setBrandTheme);
  const toggleLocale = useDesktopStore((s) => s.toggleLocale);
  const createSession = useDesktopStore((s) => s.createSession);
  const setSidebarOpen = useDesktopStore((s) => s.setSidebarOpen);
  const setTopMode = useDesktopStore((s) => s.setTopMode);
  const setSidebarView = useDesktopStore((s) => s.setSidebarView);
  const setSettingsOpen = useDesktopStore((s) => s.setSettingsOpen);
  const togglePane = useDesktopStore((s) => s.togglePane);
  const cycleVerbosity = useDesktopStore((s) => s.cycleVerbosity);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
  const cyclePermissionMode = useDesktopStore((s) => s.cyclePermissionMode);
  const compactSession = useDesktopStore((s) => s.compactSession);
  const openFileEditor = useDesktopStore((s) => s.openFileEditor);

  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<FileSearchMatch[]>([]);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [totalScanned, setTotalScanned] = useState<number>(0);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const commands = useMemo<PaletteCommand[]>(
    () => [
      {
        id: "new-session",
        label: translate(locale, "cmdNewSession"),
        shortcut: formatShortcutForDisplay(shortcuts.newSession) || undefined,
        run: () => createSession().then(() => undefined)
      },
      {
        id: "code-review",
        label: translate(locale, "cmdCodeReview"),
        run: () => {
          setSidebarView("sessions");
          setTopMode("code");
          return sendPrompt(
            locale === "zh"
              ? "/code-review 请审查当前工作区 Git Diff 变更。"
              : "/code-review Please review workspace Git diff changes."
          );
        }
      },
      {
        id: "cycle-perm",
        label: translate(locale, "cmdCyclePermission"),
        shortcut: formatShortcutForDisplay(shortcuts.cyclePermissionMode) || undefined,
        run: () => cyclePermissionMode()
      },
      {
        id: "open-diff",
        label: translate(locale, "cmdOpenDiff"),
        run: () => {
          setSidebarView("sessions");
          setTopMode("code");
          togglePane("diff");
        }
      },
      {
        id: "open-files",
        label: translate(locale, "cmdOpenFiles"),
        run: () => {
          setSidebarView("sessions");
          setTopMode("code");
          togglePane("files");
        }
      },
      {
        id: "toggle-terminal",
        label: translate(locale, "cmdToggleTerminal"),
        shortcut: formatShortcutForDisplay(shortcuts.toggleTerminal) || undefined,
        run: () => {
          setSidebarView("sessions");
          setTopMode("code");
          togglePane("terminal");
        }
      },
      {
        id: "open-preview",
        label: translate(locale, "cmdOpenPreview"),
        run: () => {
          setSidebarView("sessions");
          setTopMode("code");
          togglePane("preview");
        }
      },
      {
        id: "open-sidechat",
        label: translate(locale, "cmdOpenSideChat"),
        shortcut: formatShortcutForDisplay(shortcuts.toggleSideChat) || undefined,
        run: () => {
          setSidebarView("sessions");
          setTopMode("code");
          togglePane("sidechat");
        }
      },
      {
        id: "cycle-verbosity",
        label: translate(locale, "cmdToggleVerbosity"),
        shortcut: formatShortcutForDisplay(shortcuts.cycleVerbosity) || undefined,
        run: () => cycleVerbosity()
      },
      {
        id: "mode-code",
        label: translate(locale, "cmdModeCode"),
        run: () => setTopMode("code")
      },
      {
        id: "mode-cowork",
        label: translate(locale, "cmdModeCowork"),
        run: () => setSidebarView("cowork")
      },
      {
        id: "mode-chat",
        label: translate(locale, "cmdModeChat"),
        run: () => setTopMode("chat")
      },
      {
        id: "open-scheduled",
        label: translate(locale, "cmdOpenScheduled"),
        run: () => setSidebarView("scheduled")
      },
      {
        id: "open-customize",
        label: translate(locale, "cmdOpenCustomize"),
        run: () => setSidebarView("customize")
      },
      {
        id: "toggle-sidebar",
        label: translate(locale, "cmdToggleSidebar"),
        shortcut: formatShortcutForDisplay(shortcuts.toggleSidebar) || undefined,
        run: () => setSidebarOpen(!sidebarOpen)
      },
      {
        id: "compact",
        label: translate(locale, "cmdCompact"),
        run: () => compactSession()
      },
      {
        id: "open-settings",
        label: translate(locale, "cmdOpenSettings"),
        shortcut: formatShortcutForDisplay(shortcuts.openSettings) || undefined,
        run: () => setSettingsOpen(true)
      },
      {
        id: "switch-theme",
        label: translate(locale, "cmdSwitchTheme"),
        run: () => toggleTheme()
      },
      {
        id: "theme-obsidian",
        label: locale === "zh" ? "切换主题：01 曜石光学 (Obsidian Optic)" : "Theme: 01 Obsidian Optic (Dark)",
        run: () => setBrandTheme("obsidian")
      },
      {
        id: "theme-celadon",
        label: locale === "zh" ? "切换主题：02 汝窑瓷青 (Ru Celadon)" : "Theme: 02 Ru Celadon (Light)",
        run: () => setBrandTheme("celadon")
      },
      {
        id: "theme-atelier",
        label: locale === "zh" ? "切换主题：03 宣纸墨石 (Atelier Stone)" : "Theme: 03 Atelier Stone (Paper)",
        run: () => setBrandTheme("atelier")
      },
      {
        id: "switch-locale",
        label: translate(locale, "cmdSwitchLocale"),
        run: () => toggleLocale()
      }
    ],
    [
      compactSession,
      createSession,
      cyclePermissionMode,
      cycleVerbosity,
      locale,
      sendPrompt,
      setBrandTheme,
      setSettingsOpen,
      setSidebarOpen,
      setSidebarView,
      setTopMode,
      shortcuts,
      sidebarOpen,
      toggleLocale,
      togglePane,
      toggleTheme
    ]
  );

  const isCommandMode = query.trimStart().startsWith(">");
  const cleanQuery = isCommandMode ? query.trimStart().slice(1).trim() : query.trim();

  const filteredCommands = useMemo(() => {
    if (!cleanQuery && !isCommandMode) return commands.slice(0, 6);
    const q = cleanQuery.toLowerCase();
    return commands.filter(
      (c) => c.label.toLowerCase().includes(q) || c.id.toLowerCase().includes(q)
    );
  }, [cleanQuery, commands, isCommandMode]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelectedIdx(0);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  useEffect(() => {
    if (!open || !cwd || isCommandMode) {
      setMatches([]);
      setElapsedMs(null);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      void getDesktopClient()
        .fsSearch({ root: cwd, query: cleanQuery, limit: 16 })
        .then((res) => {
          if (cancelled) return;
          setMatches(res.matches);
          setElapsedMs(res.elapsedMs);
          setTotalScanned(res.totalScanned);
          setSelectedIdx(0);
        })
        .catch(() => undefined);
    }, 30);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, cwd, cleanQuery, isCommandMode]);

  useEffect(() => {
    itemRefs.current[selectedIdx]?.scrollIntoView({ block: "nearest" });
  }, [selectedIdx]);

  if (!open) return null;

  type Entry =
    | { kind: "file"; match: FileSearchMatch }
    | { kind: "cmd"; cmd: PaletteCommand };

  const entries: Entry[] = [
    ...(!isCommandMode ? matches.map((match) => ({ kind: "file" as const, match })) : []),
    ...filteredCommands.map((cmd) => ({ kind: "cmd" as const, cmd }))
  ];

  const executeEntry = async (entry: Entry | undefined) => {
    if (!entry) return;
    setOpen(false);
    if (entry.kind === "file") {
      setSidebarView("sessions");
      setTopMode("code");
      await openFileEditor(entry.match.relPath);
    } else {
      await entry.cmd.run();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      return;
    }
    if (entries.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIdx((i) => (i + 1) % entries.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIdx((i) => (i - 1 + entries.length) % entries.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      void executeEntry(entries[selectedIdx]);
    }
  };

  itemRefs.current = [];

  return (
    <div
      className="eq-backdrop-enter fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-[12vh] backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div
        className="eq-modal-enter w-full max-w-2xl overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--glass-bg)] backdrop-blur-[18px]"
        style={{ boxShadow: "var(--shadow-popover)" }}
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder={translate(locale, "palettePlaceholder")}
            className="flex-1 bg-transparent text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
          {elapsedMs !== null && (
            <span className="tabular-nums inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--accent-primary)]">
              <Zap className="h-3 w-3" />
              {elapsedMs.toFixed(1)}ms ({totalScanned})
            </span>
          )}
        </div>

        <div className="max-h-[55vh] overflow-y-auto p-2">
          {!isCommandMode && matches.length > 0 && (
            <div className="mb-2">
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {translate(locale, "paletteFilesHeader")}
              </div>
              {matches.map((m, idx) => {
                const selected = idx === selectedIdx;
                return (
                  <button
                    key={m.relPath}
                    ref={(el) => {
                      itemRefs.current[idx] = el;
                    }}
                    type="button"
                    onMouseEnter={() => setSelectedIdx(idx)}
                    onClick={() => void executeEntry({ kind: "file", match: m })}
                    className={`flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left font-mono text-[12px] transition-colors ${
                      selected
                        ? "eq-active-anchor bg-[var(--bg-active)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <span className="flex items-center gap-2 truncate">
                      <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                      <span className="truncate">{m.relPath}</span>
                    </span>
                    <span className="tabular-nums shrink-0 text-[10px] text-[var(--text-muted)]">
                      {Number(m.score).toFixed(1)}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {filteredCommands.length > 0 && (
            <div>
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {translate(locale, "paletteCommandsHeader")}
              </div>
              {filteredCommands.map((cmd, idx) => {
                const flatIndex = (!isCommandMode ? matches.length : 0) + idx;
                const selected = flatIndex === selectedIdx;
                return (
                  <button
                    key={cmd.id}
                    ref={(el) => {
                      itemRefs.current[flatIndex] = el;
                    }}
                    type="button"
                    onMouseEnter={() => setSelectedIdx(flatIndex)}
                    onClick={() => void executeEntry({ kind: "cmd", cmd })}
                    className={`flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left text-[12.5px] transition-colors ${
                      selected
                        ? "eq-active-anchor bg-[var(--bg-active)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <Command className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                      <span>{cmd.label}</span>
                    </span>
                    {cmd.shortcut && (
                      <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                        {cmd.shortcut}
                      </kbd>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {entries.length === 0 && (
            <div className="py-8 text-center text-[12px] text-[var(--text-muted)]">
              {translate(locale, "noMatches")}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-4 py-1.5 text-[10.5px] text-[var(--text-muted)]">
          <span>{translate(locale, "paletteTip")}</span>
          <span className="font-mono">Rust fs.search</span>
        </div>
      </div>
    </div>
  );
};
