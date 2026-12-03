import React from "react";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  PanelLeft,
  Search,
  Settings,
  X
} from "lucide-react";
import type { TopNavMode } from "@shared/protocol";
import { getDesktopClient } from "../lib/client";
import { translate } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";

const TOP_MODES: Array<{ id: TopNavMode; labelKey: "navChat" | "navCowork" | "navCode" }> = [
  { id: "chat", labelKey: "navChat" },
  { id: "cowork", labelKey: "navCowork" },
  { id: "code", labelKey: "navCode" }
];

export const TopNavBar: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const topMode = useDesktopStore((s) => s.topMode);
  const sidebarView = useDesktopStore((s) => s.sidebarView);
  const sidebarOpen = useDesktopStore((s) => s.sidebarOpen);
  const navHistory = useDesktopStore((s) => s.navHistory);
  const navHistoryIndex = useDesktopStore((s) => s.navHistoryIndex);
  const permissionNotice = useDesktopStore((s) => s.permissionNotice);

  const setTopMode = useDesktopStore((s) => s.setTopMode);
  const setSidebarOpen = useDesktopStore((s) => s.setSidebarOpen);
  const navigateBack = useDesktopStore((s) => s.navigateBack);
  const navigateForward = useDesktopStore((s) => s.navigateForward);
  const setCommandPaletteOpen = useDesktopStore((s) => s.setCommandPaletteOpen);
  const setSettingsOpen = useDesktopStore((s) => s.setSettingsOpen);
  const clearPermissionNotice = useDesktopStore((s) => s.clearPermissionNotice);

  const api = getDesktopClient();
  const isMacElectron = api.isElectron && api.platform === "darwin";
  const isWinElectron = api.isElectron && api.platform === "win32";

  const canGoBack = navHistoryIndex > 0;
  const canGoForward = navHistoryIndex < navHistory.length - 1;

  return (
    <header
      className={`app-drag relative z-30 flex h-[38px] shrink-0 select-none items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2.5 ${
        isMacElectron ? "pl-[78px]" : ""
      } ${isWinElectron ? "pr-[140px]" : ""}`}
    >
      {/* Left: Sidebar toggle + Back/Forward navigation */}
      <div className="app-no-drag flex items-center gap-1">
        <button
          type="button"
          onClick={() => setSidebarOpen(!sidebarOpen)}
          title={translate(locale, "toggleSidebar")}
          aria-label={translate(locale, "toggleSidebar")}
          className={`flex h-7 w-7 items-center justify-center rounded-md transition-colors ${
            sidebarOpen
              ? "text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <PanelLeft className="h-4 w-4" />
        </button>

        <div className="flex items-center gap-0.5">
          <button
            type="button"
            disabled={!canGoBack}
            onClick={navigateBack}
            title={translate(locale, "navBack")}
            aria-label={translate(locale, "navBack")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-35"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={!canGoForward}
            onClick={navigateForward}
            title={translate(locale, "navForward")}
            aria-label={translate(locale, "navForward")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-35"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Center: Claude Desktop 3-way pill [ Chat | Cowork | Code ] */}
      <nav
        aria-label="Workspace mode"
        className="app-no-drag absolute left-1/2 -translate-x-1/2 flex items-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/75 p-0.5"
      >
        {TOP_MODES.map((item) => {
          const active = sidebarView === "sessions" && topMode === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTopMode(item.id)}
              className={`rounded-full px-3.5 py-0.5 text-[12px] font-medium transition-all ${
                active
                  ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-[0_1px_2px_rgba(0,0,0,0.22)] ring-1 ring-[var(--border-strong)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {translate(locale, item.labelKey)}
            </button>
          );
        })}
      </nav>

      {/* Right: Restrained Search & Settings icons */}
      <div className="app-no-drag flex items-center gap-0.5">
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          title={`${translate(locale, "searchFilesCommands")} (Ctrl+K)`}
          aria-label={translate(locale, "searchFilesCommands")}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <Search className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          title={translate(locale, "openSettings")}
          aria-label={translate(locale, "openSettings")}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <Settings className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Floating policy / runtime notice toast */}
      {permissionNotice && (
        <div
          className="app-no-drag absolute right-4 top-10 z-50 flex max-w-md items-center gap-2 rounded-xl border border-[var(--status-danger)]/40 bg-[var(--bg-surface)] px-3 py-2 text-[12px] text-[var(--status-danger)]"
          style={{ boxShadow: "var(--shadow-popover)" }}
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span className="flex-1">{permissionNotice}</span>
          <button
            type="button"
            onClick={clearPermissionNotice}
            className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </header>
  );
};
