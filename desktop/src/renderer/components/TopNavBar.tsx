import React from "react";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Search,
  Settings,
  X
} from "lucide-react";
import { getDesktopClient } from "../lib/client";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { translate } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";
import { EquaxisMark } from "./EquaxisMark";

export const TopNavBar: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const shortcuts = useDesktopStore((s) => s.settings.shortcuts);
  const sidebarOpen = useDesktopStore((s) => s.sidebarOpen);
  const navHistory = useDesktopStore((s) => s.navHistory);
  const navHistoryIndex = useDesktopStore((s) => s.navHistoryIndex);
  const permissionNotice = useDesktopStore((s) => s.permissionNotice);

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
      {/* Left: Brand mark + Sidebar toggle + Back/Forward navigation */}
      <div className="app-no-drag flex items-center gap-1">
        <div
          className="mr-0.5 flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-primary)]"
          title="Equaxis Desktop"
        >
          <EquaxisMark className="h-[18px] w-[18px]" />
        </div>

        <button
          type="button"
          data-testid="sidebar-toggle-btn"
          onClick={() => setSidebarOpen(!sidebarOpen)}
          title={translate(locale, "toggleSidebar")}
          aria-label={translate(locale, "toggleSidebar")}
          aria-pressed={sidebarOpen}
          className={`flex h-7 w-7 items-center justify-center rounded-md transition-all duration-150 active:scale-[0.90] ${
            sidebarOpen
              ? "text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className="h-4 w-4"
          >
            <rect width="18" height="18" x="3" y="3" rx="2" />
            <rect
              x="4"
              y="4"
              width="5"
              height="16"
              rx="1"
              fill="currentColor"
              stroke="none"
              className="transition-[transform,opacity] duration-[220ms] ease-[var(--ease-out-quint)]"
              style={{
                transformOrigin: "4px 12px",
                transform: sidebarOpen ? "scaleX(1)" : "scaleX(0)",
                opacity: sidebarOpen ? 0.22 : 0
              }}
            />
            <line
              x1="9"
              y1="3"
              x2="9"
              y2="21"
              data-testid="sidebar-icon-divider"
              className="transition-transform duration-[220ms] ease-[var(--ease-out-quint)]"
              style={{
                transform: sidebarOpen ? "translateX(0px)" : "translateX(-2.5px)"
              }}
            />
          </svg>
        </button>

        <div className="flex items-center gap-0.5">
          <button
            type="button"
            disabled={!canGoBack}
            onClick={navigateBack}
            title={translate(locale, "navBack")}
            aria-label={translate(locale, "navBack")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-secondary)] transition-all hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96] disabled:pointer-events-none disabled:opacity-35"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={!canGoForward}
            onClick={navigateForward}
            title={translate(locale, "navForward")}
            aria-label={translate(locale, "navForward")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-secondary)] transition-all hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96] disabled:pointer-events-none disabled:opacity-35"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Right: Restrained Search & Settings icons */}
      <div className="app-no-drag flex items-center gap-0.5">
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          title={
            formatShortcutForDisplay(shortcuts.commandPalette)
              ? `${translate(locale, "searchFilesCommands")} (${formatShortcutForDisplay(shortcuts.commandPalette)})`
              : translate(locale, "searchFilesCommands")
          }
          aria-label={translate(locale, "searchFilesCommands")}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-all hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96]"
        >
          <Search className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          title={
            formatShortcutForDisplay(shortcuts.openSettings)
              ? `${translate(locale, "openSettings")} (${formatShortcutForDisplay(shortcuts.openSettings)})`
              : translate(locale, "openSettings")
          }
          aria-label={translate(locale, "openSettings")}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-all hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96]"
        >
          <Settings className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Floating policy / runtime notice toast */}
      {permissionNotice && (
        <div
          className="app-no-drag eq-modal-enter absolute right-4 top-10 z-50 flex max-w-md items-center gap-2 rounded-xl border border-[var(--status-danger)]/40 bg-[var(--bg-surface)] px-3 py-2 text-[12px] text-[var(--status-danger)]"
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
