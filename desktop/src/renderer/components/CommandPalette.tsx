import React, { useEffect, useMemo, useRef, useState } from "react";
import { File, Image, Zap } from "lucide-react";
import { EqIcon, type EquaxisIconName } from "./EquaxisIcons";
import { type FileSearchMatch, type SessionSearchHit } from "@shared/protocol";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { redactSessionPreview, resolveSessionDisplayTitle } from "@shared/session-naming";
import { getDesktopClient } from "../lib/client";
import { translate } from "../lib/i18n";
import { resolveFileIconMeta } from "../lib/nerd-icon-map";
import { useFocusTrap } from "../lib/useFocusTrap";
import { isImeComposingKeyEvent } from "../lib/useImeSafeEnter";
import { resetAppZoom, zoomInApp, zoomOutApp } from "../lib/window-zoom";
import { useDesktopStore } from "../store/useDesktopStore";

export type PaletteFileIconKind = "file-code" | "file-text" | "image" | "file";

const CODE_FILE_KINDS = new Set([
  "typescript", "react", "javascript", "rust", "python",
  "html", "css", "json", "config", "shell", "git", "docker", "package"
]);
const EXTRA_IMAGE_EXT_RE = /\.(?:gif|bmp|avif)$/i;
const TEXT_EXT_RE = /\.(?:txt|text|rst|adoc|log|csv|tsv|markdown)$/i;
const DOC_BASENAME_RE = /^(?:readme|license|changelog|notice|authors)$/i;
const EXTRA_CODE_EXT_RE = /\.(?:go|java|kt|kts|c|cc|cpp|cxx|h|hpp|cs|rb|php|swift|scala|lua|zig|vue|svelte|astro|graphql|gql|proto|xml|sql)$/i;

/** 复用 resolveFileIconMeta 按显式白名单将命令面板文件结果归类为代码 / 文档 / 图片 / 通用文件四档图标 */
export function resolvePaletteFileIconKind(relPath: string): PaletteFileIconKind {
  const clean = relPath.replace(/\\/g, "/").trim();
  const base = (clean.split("/").pop() ?? clean).toLowerCase();
  const { kind } = resolveFileIconMeta(clean);
  if (kind === "image" || EXTRA_IMAGE_EXT_RE.test(base)) return "image";
  if (kind === "markdown" || TEXT_EXT_RE.test(base)) return "file-text";
  if (CODE_FILE_KINDS.has(kind) || EXTRA_CODE_EXT_RE.test(base)) return "file-code";
  if (DOC_BASENAME_RE.test(base)) return "file-text";
  return "file";
}

function renderPaletteFileIcon(relPath: string, selected: boolean): React.ReactNode {
  const cls = `h-3.5 w-3.5 shrink-0 ${selected ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)]"}`;
  const kind = resolvePaletteFileIconKind(relPath);
  if (kind === "file-code" || kind === "file-text") return <EqIcon name={kind} size={14} className={cls} />;
  if (kind === "image") return <Image className={cls} aria-hidden="true" />;
  return <File className={cls} aria-hidden="true" />;
}

interface PaletteCommand {
  id: string;
  label: string;
  icon: EquaxisIconName;
  shortcut?: string;
  run: () => void | Promise<unknown>;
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
  const selectSession = useDesktopStore((s) => s.selectSession);

  const [paletteMode, setPaletteMode] = useState<"files" | "sessions">("files");
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<FileSearchMatch[]>([]);
  const [sessionHits, setSessionHits] = useState<SessionSearchHit[]>([]);
  const [searchMeta, setSearchMeta] = useState<{ elapsedMs: number; ftsEnabled: boolean } | null>(null);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [totalScanned, setTotalScanned] = useState<number>(0);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const commands = useMemo<PaletteCommand[]>(
    () => [
      {
        id: "new-session",
        label: translate(locale, "cmdNewSession"),
        icon: "chat",
        shortcut: formatShortcutForDisplay(shortcuts.newSession) || undefined,
        run: () => createSession().then(() => undefined)
      },
      {
        id: "search-sessions",
        label: locale === "zh" ? "搜索历史会话正文 (FTS5 全文检索)" : "Search session history (FTS5 full-text)",
        icon: "history",
        run: () => {
          setPaletteMode("sessions");
          setQuery("");
          setSelectedIdx(0);
          window.requestAnimationFrame(() => inputRef.current?.focus());
        }
      },
      {
        id: "code-review",
        label: translate(locale, "cmdCodeReview"),
        icon: "code",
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
        icon: "sandbox",
        shortcut: formatShortcutForDisplay(shortcuts.cyclePermissionMode) || undefined,
        run: () => cyclePermissionMode()
      },
      {
        id: "open-diff",
        label: translate(locale, "cmdOpenDiff"),
        icon: "diff",
        run: () => {
          setSidebarView("sessions");
          setTopMode("code");
          togglePane("diff");
        }
      },
      {
        id: "open-files",
        label: translate(locale, "cmdOpenFiles"),
        icon: "files",
        run: () => {
          setSidebarView("sessions");
          setTopMode("code");
          togglePane("files");
        }
      },
      {
        id: "toggle-terminal",
        label: translate(locale, "cmdToggleTerminal"),
        icon: "terminal",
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
        icon: "preview",
        run: () => {
          setSidebarView("sessions");
          setTopMode("code");
          togglePane("preview");
        }
      },
      {
        id: "open-sidechat",
        label: translate(locale, "cmdOpenSideChat"),
        icon: "chat",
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
        icon: "info",
        shortcut: formatShortcutForDisplay(shortcuts.cycleVerbosity) || undefined,
        run: () => cycleVerbosity()
      },
      {
        id: "mode-code",
        label: translate(locale, "cmdModeCode"),
        icon: "code",
        run: () => setTopMode("code")
      },
      {
        id: "mode-chat",
        label: translate(locale, "cmdModeChat"),
        icon: "chat",
        run: () => setTopMode("chat")
      },
      {
        id: "open-scheduled",
        label: translate(locale, "cmdOpenScheduled"),
        icon: "tasks",
        run: () => setSidebarView("scheduled")
      },
      {
        id: "open-observability",
        label: translate(locale, "cmdOpenObservability"),
        icon: "observability",
        run: () => setSidebarView("observability")
      },
      {
        id: "open-customize",
        label: translate(locale, "cmdOpenCustomize"),
        icon: "customize",
        run: () => setSidebarView("customize")
      },
      {
        id: "open-rsi-workbench",
        label: translate(locale, "cmdOpenRsi"),
        icon: "sparkles",
        run: () => {
          setSidebarView("customize");
          window.setTimeout(() => {
            window.dispatchEvent(new CustomEvent("equaxis:customize-tab", { detail: { tab: "refine" } }));
          }, 0);
        }
      },
      {
        id: "open-workflows",
        label: translate(locale, "cmdOpenWorkflows"),
        icon: "tasks",
        run: () => setSidebarView("scheduled")
      },
      {
        id: "toggle-sidebar",
        label: translate(locale, "cmdToggleSidebar"),
        icon: "monitor",
        shortcut: formatShortcutForDisplay(shortcuts.toggleSidebar) || undefined,
        run: () => setSidebarOpen(!sidebarOpen)
      },
      {
        id: "compact",
        label: translate(locale, "cmdCompact"),
        icon: "sparkles",
        run: () => compactSession()
      },
      {
        id: "open-settings",
        label: translate(locale, "cmdOpenSettings"),
        icon: "settings",
        shortcut: formatShortcutForDisplay(shortcuts.openSettings) || undefined,
        run: () => setSettingsOpen(true)
      },
      {
        id: "switch-theme",
        label: translate(locale, "cmdSwitchTheme"),
        icon: "sun",
        run: () => toggleTheme()
      },
      {
        id: "theme-obsidian",
        label: locale === "zh" ? "切换主题：01 暮墨温玉 (Twilight Ink)" : "Theme: 01 Twilight Ink (Dark)",
        icon: "sun",
        run: () => setBrandTheme("obsidian")
      },
      {
        id: "theme-celadon",
        label: locale === "zh" ? "切换主题：02 汝窑瓷青 (Ru Celadon)" : "Theme: 02 Ru Celadon (Light)",
        icon: "sun",
        run: () => setBrandTheme("celadon")
      },
      {
        id: "theme-atelier",
        label: locale === "zh" ? "切换主题：03 宣纸墨石 (Atelier Stone)" : "Theme: 03 Atelier Stone (Paper)",
        icon: "sun",
        run: () => setBrandTheme("atelier")
      },
      {
        id: "switch-locale",
        label: translate(locale, "cmdSwitchLocale"),
        icon: "globe",
        run: () => toggleLocale()
      },
      {
        id: "zoom-in",
        label: translate(locale, "brandMenu.zoomIn"),
        icon: "zoom-in",
        shortcut: formatShortcutForDisplay("Mod+=")?.replace(/=$/, "+") || "Ctrl++",
        run: () => {
          zoomInApp();
        }
      },
      {
        id: "zoom-out",
        label: translate(locale, "brandMenu.zoomOut"),
        icon: "zoom-out",
        shortcut: formatShortcutForDisplay("Mod+-") || "Ctrl+-",
        run: () => {
          zoomOutApp();
        }
      },
      {
        id: "zoom-reset",
        label: translate(locale, "brandMenu.zoomReset"),
        icon: "zoom-reset",
        shortcut: formatShortcutForDisplay("Mod+0") || "Ctrl+0",
        run: () => {
          resetAppZoom();
        }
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
  const isAtSessionPrefix = query.trimStart().startsWith("@");
  const isSessionMode = !isCommandMode && (paletteMode === "sessions" || isAtSessionPrefix);
  const cleanQuery = isCommandMode
    ? query.trimStart().slice(1).trim()
    : isAtSessionPrefix
      ? query.trimStart().slice(1).trim()
      : query.trim();

  const filteredCommands = useMemo(() => {
    if (isSessionMode) return [];
    if (!cleanQuery && !isCommandMode) return commands.slice(0, 6);
    const q = cleanQuery.toLowerCase();
    return commands.filter(
      (c) => c.label.toLowerCase().includes(q) || c.id.toLowerCase().includes(q)
    );
  }, [cleanQuery, commands, isCommandMode, isSessionMode]);

  useEffect(() => {
    if (!open) return;
    setPaletteMode("files");
    setQuery("");
    setSessionHits([]);
    setSearchMeta(null);
    setSelectedIdx(0);
  }, [open]);

  useFocusTrap(dialogRef, {
    active: open,
    initialFocusRef: inputRef,
    onEscape: () => setOpen(false)
  });

  useEffect(() => {
    if (!open || !isSessionMode) {
      if (!isSessionMode) {
        setSessionHits([]);
        setSearchMeta(null);
      }
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      void getDesktopClient()
        .sessionsSearch({ query: cleanQuery, limit: 20 })
        .then((res) => {
          if (cancelled) return;
          setSessionHits(Array.isArray(res?.hits) ? res.hits : []);
          setSearchMeta({ elapsedMs: Number(res?.elapsedMs ?? 0), ftsEnabled: Boolean(res?.ftsEnabled) });
          setSelectedIdx(0);
        })
        .catch(() => {
          // catch-ok: 命令面板异步检索异常时保持空状态兜底
        });
    }, 100);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, cleanQuery, isSessionMode]);

  useEffect(() => {
    if (!open || !cwd || isCommandMode || isSessionMode) {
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
        .catch(() => {
          // catch-ok: 文件搜索请求竞态或工作区未就绪时忽略旧响应
        });
    }, 30);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, cwd, cleanQuery, isCommandMode, isSessionMode]);

  useEffect(() => {
    itemRefs.current[selectedIdx]?.scrollIntoView({ block: "nearest" });
  }, [selectedIdx]);

  if (!open) return null;

  type Entry =
    | { kind: "file"; match: FileSearchMatch }
    | { kind: "session"; hit: SessionSearchHit }
    | { kind: "cmd"; cmd: PaletteCommand };

  const entries: Entry[] = isSessionMode
    ? sessionHits.map((hit) => ({ kind: "session" as const, hit }))
    : [
        ...(!isCommandMode ? matches.map((match) => ({ kind: "file" as const, match })) : []),
        ...filteredCommands.map((cmd) => ({ kind: "cmd" as const, cmd }))
      ];

  const executeEntry = async (entry: Entry | undefined) => {
    if (!entry) return;
    if (entry.kind === "cmd" && entry.cmd.id === "search-sessions") {
      await entry.cmd.run();
      return;
    }
    setOpen(false);
    if (entry.kind === "session") {
      await selectSession(entry.hit.session);
    } else if (entry.kind === "file") {
      setSidebarView("sessions");
      setTopMode("code");
      await openFileEditor(entry.match.relPath);
    } else {
      await entry.cmd.run();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(e)) return;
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
      role="presentation"
      className="eq-backdrop-enter fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-[12vh] backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={locale === "zh" ? "命令面板与文件检索" : "Command Palette"}
        data-testid="command-palette-modal"
        className="eq-modal-enter w-full max-w-2xl overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--glass-bg)] backdrop-blur-[18px]"
        style={{ boxShadow: "var(--shadow-popover)" }}
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-4 py-3">
          {isSessionMode ? (
            <EqIcon name="history" size={16} className="h-4 w-4 text-[var(--accent-primary)]" />
          ) : (
            <EqIcon name="search" size={16} className="h-4 w-4 text-[var(--accent-primary)]" />
          )}
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder={
              isSessionMode
                ? locale === "zh"
                  ? "输入关键词全文检索历史会话标题、首句或对话正文..."
                  : "Search session titles and conversation text (FTS5)..."
                : translate(locale, "palettePlaceholder")
            }
            className="flex-1 bg-transparent text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
          <div className="flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] p-0.5 text-[11px]">
            <button
              type="button"
              data-testid="palette-mode-files"
              onClick={() => {
                setPaletteMode("files");
                setQuery((prev) =>
                  prev.trimStart().startsWith("@") ? prev.trimStart().slice(1).trimStart() : prev
                );
                setSelectedIdx(0);
                inputRef.current?.focus();
              }}
              className={`rounded-md px-2 py-0.5 transition-colors ${
                !isSessionMode
                  ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {locale === "zh" ? "文件" : "Files"}
            </button>
            <button
              type="button"
              data-testid="palette-mode-sessions"
              onClick={() => {
                setPaletteMode("sessions");
                setSelectedIdx(0);
                inputRef.current?.focus();
              }}
              className={`rounded-md px-2 py-0.5 transition-colors ${
                isSessionMode
                  ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {locale === "zh" ? "会话" : "Sessions"}
            </button>
          </div>
          {!isSessionMode && elapsedMs !== null && (
            <span className="tabular-nums inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--accent-primary)]">
              <Zap className="h-3 w-3" />
              {elapsedMs.toFixed(1)}ms ({totalScanned})
            </span>
          )}
          {isSessionMode && searchMeta !== null && (
            <span className="tabular-nums inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--accent-primary)]">
              <Zap className="h-3 w-3" />
              {searchMeta.elapsedMs.toFixed(1)}ms {searchMeta.ftsEnabled ? "FTS5" : "Index"}
            </span>
          )}
        </div>

        <div className="max-h-[55vh] overflow-y-auto p-2">
          {isSessionMode && sessionHits.length > 0 && (
            <div className="mb-2">
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {locale === "zh" ? `匹配会话 (${sessionHits.length})` : `Matching sessions (${sessionHits.length})`}
              </div>
              {sessionHits.map((hit, idx) => {
                const selected = idx === selectedIdx;
                const s = hit.session;
                const projectLabel =
                  s.registeredProjectName ||
                  (s.cwd ? s.cwd.split(/[/\\]/).filter(Boolean).pop() : "") ||
                  (locale === "zh" ? "未分配" : "Unassigned");
                return (
                  <button
                    key={s.id}
                    ref={(el) => {
                      itemRefs.current[idx] = el;
                    }}
                    type="button"
                    data-testid="palette-session-hit"
                    onMouseEnter={() => setSelectedIdx(idx)}
                    onClick={() => void executeEntry({ kind: "session", hit })}
                    className={`flex w-full flex-col gap-0.5 rounded-md px-2.5 py-2 text-left transition-colors ${
                      selected
                        ? "eq-active-anchor bg-[var(--bg-active)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-[12px]">
                      <span className="flex min-w-0 items-center gap-2 font-medium text-[var(--text-primary)]">
                        <EqIcon
                          name="chat"
                          size={14}
                          active={selected}
                          className={selected ? "h-3.5 w-3.5 shrink-0" : "h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"}
                        />
                        <span className="truncate">{resolveSessionDisplayTitle(s, s.customName)}</span>
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                        {projectLabel} · {s.messageCount} msgs
                      </span>
                    </div>
                    {hit.snippet && (
                      <div className="truncate pl-5.5 text-[11px] text-[var(--text-muted)]">
                        {redactSessionPreview(hit.snippet)}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {!isSessionMode && !isCommandMode && matches.length > 0 && (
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
                      {renderPaletteFileIcon(m.relPath, selected)}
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
                      <EqIcon
                        name={cmd.icon}
                        size={14}
                        active={selected}
                        className={selected ? "h-3.5 w-3.5 shrink-0" : "h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"}
                      />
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
          <span>
            {isSessionMode
              ? locale === "zh"
                ? "↑↓ 选择会话 · Enter 跳转对话 · @ 直达会话搜索 · > 命令"
                : "↑↓ Navigate · Enter Open session · @ Sessions · > Commands"
              : translate(locale, "paletteTip")}
          </span>
          <span className="font-mono">{isSessionMode ? "SQLite FTS5" : "Rust fs.search"}</span>
        </div>
      </div>
    </div>
  );
};
