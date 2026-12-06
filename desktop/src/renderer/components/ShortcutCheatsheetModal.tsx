import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Command,
  Keyboard,
  Search,
  SlidersHorizontal,
  X
} from "lucide-react";
import {
  buildShortcutCatalog,
  filterShortcutCatalog,
  findShortcutConflicts,
  formatShortcutForDisplay,
  type ShortcutCatalogGroupId
} from "@shared/shortcuts";
import { useDesktopStore } from "../store/useDesktopStore";

export const ShortcutCheatsheetModal: React.FC = () => {
  const open = useDesktopStore((s) => s.shortcutCheatsheetOpen);
  const setOpen = useDesktopStore((s) => s.setShortcutCheatsheetOpen);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);
  const shortcuts = useDesktopStore((s) => s.settings.shortcuts);
  const quickEntryShortcut = useDesktopStore((s) => s.settings.system.quickEntryShortcut);
  const locale = useDesktopStore((s) => s.locale);

  const isZh = locale === "zh";
  const [query, setQuery] = useState("");
  const [activeGroup, setActiveGroup] = useState<ShortcutCatalogGroupId | "all">("all");
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveGroup("all");
    const raf = window.requestAnimationFrame(() => searchInputRef.current?.focus());
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, setOpen]);

  const groups = useMemo(
    () => buildShortcutCatalog(shortcuts, quickEntryShortcut),
    [shortcuts, quickEntryShortcut]
  );

  const filteredGroups = useMemo(
    () => filterShortcutCatalog(groups, query, activeGroup),
    [groups, query, activeGroup]
  );

  const conflicts = useMemo(() => findShortcutConflicts(shortcuts), [shortcuts]);
  const conflictingIds = useMemo(
    () => new Set(Object.values(conflicts).flat()),
    [conflicts]
  );

  const totalShown = useMemo(
    () => filteredGroups.reduce((sum, g) => sum + g.items.length, 0),
    [filteredGroups]
  );

  if (!open) return null;

  return (
    <div
      data-testid="shortcut-cheatsheet-backdrop"
      className="eq-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-3 backdrop-blur-[2px] sm:p-5"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        data-testid="shortcut-cheatsheet-modal"
        aria-label={isZh ? "快捷键速查" : "Keyboard Shortcuts Cheatsheet"}
        className="eq-modal-enter flex h-[620px] max-h-[86vh] w-full max-w-[820px] flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)]"
        style={{ boxShadow: "var(--shadow-popover)" }}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-5 py-3">
          <div className="flex items-center gap-2.5">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent-primary)]">
              <Keyboard className="h-4 w-4" />
            </span>
            <div>
              <h2 className="font-display-equaxis text-[15px] font-semibold text-[var(--text-primary)]">
                {isZh ? "完整快捷键速查" : "Keyboard Shortcuts Cheatsheet"}
              </h2>
              <p className="text-[11px] text-[var(--text-muted)]">
                {isZh
                  ? "支持关键字检索，点击「自定义」可直接跳转至快捷键录制设置"
                  : "Search all workbench shortcuts or jump to Settings to customize bindings"}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="cheatsheet-open-settings-btn"
              onClick={() => {
                setOpen(false);
                openSettingsAt("shortcuts");
              }}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)]"
            >
              <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{isZh ? "管理快捷键" : "Customize"}</span>
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label={isZh ? "关闭" : "Close"}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Search & Group Filter Bar */}
        <div className="shrink-0 space-y-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/55 px-5 py-3">
          <div className="relative">
            <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-[var(--text-muted)]" />
            <input
              ref={searchInputRef}
              data-testid="cheatsheet-search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                isZh
                  ? "搜索快捷键、功能名称或按键（如 whisper、1-9、预设、终端）..."
                  : "Search shortcuts, actions, or keys (e.g. voice, 1-9, preset, terminal)..."
              }
              className="h-8.5 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] pr-8 pl-9 text-[12.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear search"
                className="absolute top-2.5 right-2.5 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setActiveGroup("all")}
              className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                activeGroup === "all"
                  ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {isZh ? "全部分组" : "All"}
            </button>
            {groups.map((g) => {
              const active = activeGroup === g.id;
              return (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => setActiveGroup(g.id)}
                  className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    active
                      ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                      : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {isZh ? g.titleZh : g.titleEn}
                </button>
              );
            })}
          </div>
        </div>

        {/* Shortcut Groups Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {Object.keys(conflicts).length > 0 && (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-3.5 py-2 text-[12px] text-[var(--status-warn)]">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>
                  {isZh
                    ? `检测到 ${Object.keys(conflicts).length} 组自定义快捷键存在按键冲突`
                    : `${Object.keys(conflicts).length} shortcut binding conflict(s) detected`}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  openSettingsAt("shortcuts");
                }}
                className="shrink-0 font-medium underline"
              >
                {isZh ? "前往修复" : "Resolve"}
              </button>
            </div>
          )}

          {filteredGroups.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-10 text-center text-[12.5px] text-[var(--text-muted)]">
              {isZh ? "没有匹配的快捷键条目" : "No matching shortcuts found"}
            </div>
          ) : (
            filteredGroups.map((group) => (
              <section key={group.id} className="space-y-2">
                <div className="flex items-center justify-between px-1">
                  <h3 className="text-[11.5px] font-semibold tracking-wide text-[var(--text-secondary)]">
                    {isZh ? group.titleZh : group.titleEn}
                  </h3>
                  <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                    {group.items.length}
                  </span>
                </div>

                <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
                  {group.items.map((item) => {
                    const hasConflict = Boolean(item.actionId && conflictingIds.has(item.actionId));
                    return (
                      <div
                        key={item.id}
                        className={`flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-[12px] ${
                          hasConflict ? "bg-[var(--status-warn-soft)]/50" : ""
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
                            <span>{isZh ? item.labelZh : item.labelEn}</span>
                            {hasConflict && (
                              <span className="rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] text-[var(--status-warn)]">
                                {isZh ? "冲突" : "Conflict"}
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                            {isZh ? item.descZh : item.descEn}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
                          <kbd
                            className={`rounded-md border px-2 py-0.5 font-mono text-[11px] ${
                              hasConflict
                                ? "border-[var(--status-warn)]/55 bg-[var(--bg-surface)] text-[var(--status-warn)]"
                                : "border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)]"
                            }`}
                          >
                            {item.comboDisplay || (isZh ? "未绑定" : "Unbound")}
                          </kbd>
                          {item.customizable && (
                            <button
                              type="button"
                              data-testid={`cheatsheet-customize-${item.id}`}
                              onClick={() => {
                                setOpen(false);
                                openSettingsAt(item.settingsTab ?? "shortcuts");
                              }}
                              title={isZh ? "前往设置自定义按键" : "Jump to customize shortcut"}
                              className="inline-flex h-6 items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]"
                            >
                              <span>{isZh ? "自定义" : "Edit"}</span>
                              <ArrowUpRight className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-5 py-2 text-[11px] text-[var(--text-muted)]">
          <span className="inline-flex items-center gap-1.5">
            <Command className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>
              {isZh
                ? `共显示 ${totalShown} 项快捷键 · 按 ${formatShortcutForDisplay(shortcuts.openShortcutCheatsheet || "Mod+/") || "Esc"} 关闭`
                : `Showing ${totalShown} shortcuts · Press Esc to close`}
            </span>
          </span>
          <span className="font-mono">Mod+Alt+1–9 · Mod+/ · Mod+Shift+M</span>
        </div>
      </div>
    </div>
  );
};
