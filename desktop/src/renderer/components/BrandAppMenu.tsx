import React, { useEffect, useRef, useState } from "react";
import {
  Code2,
  Command,
  ExternalLink,
  FolderOpen,
  Keyboard,
  Languages,
  LayoutGrid,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  ZoomIn,
  ZoomOut
} from "lucide-react";
import { COWORK_ENABLED, type BrandThemeId } from "@shared/protocol";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { getDesktopClient } from "../lib/client";
import { openTargetInExternalIde } from "../lib/external-ide";
import { selectByLocale, useT } from "../lib/i18n";
import {
  formatZoomPercent,
  getCurrentAppZoomFactor,
  resetAppZoom,
  ZOOM_CHANGED_EVENT,
  zoomInApp,
  zoomOutApp
} from "../lib/window-zoom";
import { useDesktopStore } from "../store/useDesktopStore";
import { EquaxisMark } from "./EquaxisMark";

const REPO_URL = "https://github.com/6Riemann9/equaxis-agent";

const BRAND_THEME_CHOICES: ReadonlyArray<{
  id: BrandThemeId;
  zh: string;
  en: string;
  swatch: string;
}> = [
  { id: "obsidian", zh: "暮墨", en: "Ink", swatch: "#7BD1BE" },
  { id: "celadon", zh: "瓷青", en: "Celadon", swatch: "#286383" },
  { id: "atelier", zh: "宣纸", en: "Atelier", swatch: "#9D4219" }
];

const WORKSPACE_ROUTES: ReadonlyArray<{
  id: "chat" | "code" | "cowork" | "scheduled" | "observability" | "customize";
  zh: string;
  en: string;
}> = [
  { id: "chat", zh: "对话", en: "Chat" },
  { id: "code", zh: "代码", en: "Code" },
  ...(COWORK_ENABLED ? [{ id: "cowork" as const, zh: "Cowork", en: "Cowork" }] : []),
  { id: "scheduled", zh: "定时", en: "Sched" },
  { id: "observability", zh: "观测", en: "Obs" },
  { id: "customize", zh: "扩展", en: "Ext" }
];

/**
 * 左上角 Equaxis 品牌标志交互菜单：提供新建会话、视图快切、三主题/语言切换、重置布局、快捷键与检查更新。
 */
export const BrandAppMenu: React.FC<{ defaultOpen?: boolean }> = ({ defaultOpen = false }) => {
  const locale = useDesktopStore((s) => s.locale);
  const brandTheme = useDesktopStore((s) => s.brandTheme);
  const topMode = useDesktopStore((s) => s.topMode);
  const sidebarView = useDesktopStore((s) => s.sidebarView);
  const cwd = useDesktopStore((s) => s.cwd);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const harnessSnapshot = useDesktopStore((s) => s.harnessSnapshot);
  const updateStatus = useDesktopStore((s) => s.updateStatus);
  const checkingUpdates = useDesktopStore((s) => s.checkingUpdates);
  const shortcuts = useDesktopStore((s) => s.settings.shortcuts);

  const setTopMode = useDesktopStore((s) => s.setTopMode);
  const setSidebarView = useDesktopStore((s) => s.setSidebarView);
  const createSession = useDesktopStore((s) => s.createSession);
  const setCommandPaletteOpen = useDesktopStore((s) => s.setCommandPaletteOpen);
  const setShortcutCheatsheetOpen = useDesktopStore((s) => s.setShortcutCheatsheetOpen);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);
  const setBrandTheme = useDesktopStore((s) => s.setBrandTheme);
  const toggleLocale = useDesktopStore((s) => s.toggleLocale);
  const resetPaneLayout = useDesktopStore((s) => s.resetPaneLayout);
  const checkUpdates = useDesktopStore((s) => s.checkUpdates);

  const [open, setOpen] = useState(defaultOpen);
  const [zoomFactor, setZoomFactor] = useState<number>(() => getCurrentAppZoomFactor());
  const containerRef = useRef<HTMLDivElement>(null);
  const t = useT(locale);
  const api = getDesktopClient();

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncZoom = () => setZoomFactor(getCurrentAppZoomFactor());
    if (open) syncZoom();
    window.addEventListener(ZOOM_CHANGED_EVENT, syncZoom);
    return () => window.removeEventListener(ZOOM_CHANGED_EVENT, syncZoom);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && containerRef.current && !containerRef.current.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const activeRoute =
    (COWORK_ENABLED && sidebarView === "cowork") ||
    sidebarView === "scheduled" ||
    sidebarView === "observability" ||
    sidebarView === "customize"
      ? sidebarView
      : topMode;
  const version = updateStatus?.currentVersion || bootstrap?.equaxisVersion || "1.5.0";
  const engineOnline = Boolean(bootstrap?.engineHealth?.ok || harnessSnapshot?.ok);

  const switchRoute = (route: (typeof WORKSPACE_ROUTES)[number]["id"]) => {
    if (route === "chat" || route === "code") {
      setSidebarView("sessions");
      setTopMode(route);
    } else {
      setSidebarView(route);
    }
    setOpen(false);
  };

  return (
    <div ref={containerRef} className="app-no-drag relative mr-0.5 shrink-0">
      <button
        type="button"
        data-testid="brand-app-menu-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("brandMenu.ariaLabel")}
        title={t("brandMenu.title")}
        onClick={() => setOpen((prev) => !prev)}
        className={`flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-primary)] transition-all duration-150 active:scale-[0.92] ${
          open ? "bg-[var(--bg-active)]" : "hover:bg-[var(--bg-hover)]"
        }`}
      >
        <EquaxisMark className="h-[18px] w-[18px]" />
      </button>

      {open && (
        <div
          data-testid="brand-app-menu"
          role="menu"
          aria-label={t("brandMenu.commandAria")}
          style={{ boxShadow: "var(--shadow-popover)" }}
          className="eq-modal-enter absolute left-0 top-[34px] z-50 max-h-[calc(100vh-52px)] w-72 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[12px] text-[var(--text-primary)]"
        >
          {/* 1. 品牌与引擎状态抬头 */}
          <div className="mb-1 flex items-center justify-between rounded-lg bg-[var(--bg-chrome)] px-2.5 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <EquaxisMark className="h-5 w-5 shrink-0" />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="truncate font-semibold text-[var(--text-primary)]">
                    Equaxis Desktop
                  </span>
                  <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                    v{version}
                  </span>
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      engineOnline ? "bg-[var(--status-ok)]" : "bg-[var(--status-warn)]"
                    }`}
                  />
                  <span>
                    {engineOnline ? t("brandMenu.engineReady") : t("brandMenu.engineStandby")}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* 2. 高频快捷入口 */}
          <button
            type="button"
            role="menuitem"
            data-testid="brand-menu-new-session"
            onClick={() => {
              setSidebarView("sessions");
              void createSession();
              setOpen(false);
            }}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <span className="flex items-center gap-2">
              <Plus className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{t("brandMenu.newSession")}</span>
            </span>
            <kbd className="font-mono text-[10px] text-[var(--text-muted)]">
              {formatShortcutForDisplay(shortcuts.newSession)}
            </kbd>
          </button>

          <button
            type="button"
            role="menuitem"
            data-testid="brand-menu-command-palette"
            onClick={() => {
              setOpen(false);
              setCommandPaletteOpen(true);
            }}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <span className="flex items-center gap-2">
              <Command className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              <span>{t("brandMenu.commandPalette")}</span>
            </span>
            <kbd className="font-mono text-[10px] text-[var(--text-muted)]">
              {formatShortcutForDisplay(shortcuts.commandPalette)}
            </kbd>
          </button>

          <div className="my-1 h-px bg-[var(--border-subtle)]" />

          {/* 3. 工作视图快切 */}
          <div className="px-2 py-1">
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              {t("brandMenu.workspace")}
            </div>
            <div className={`grid gap-1 ${COWORK_ENABLED ? "grid-cols-6" : "grid-cols-5"}`}>
              {WORKSPACE_ROUTES.map((item) => {
                const active = activeRoute === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`brand-menu-route-${item.id}`}
                    onClick={() => switchRoute(item.id)}
                    className={`rounded-md py-1 text-center text-[10.5px] font-medium transition-colors ${
                      active
                        ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                        : "bg-[var(--bg-chrome)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {selectByLocale(t.locale, item.zh, item.en)}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="my-1 h-px bg-[var(--border-subtle)]" />

          {/* 4. 主题、语言与工作台动作 */}
          <div className="px-2 py-1">
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              {t("brandMenu.theme")}
            </div>
            <div className="grid grid-cols-3 gap-1">
              {BRAND_THEME_CHOICES.map((theme) => {
                const selected = brandTheme === theme.id;
                return (
                  <button
                    key={theme.id}
                    type="button"
                    data-testid={`brand-menu-theme-${theme.id}`}
                    onClick={() => setBrandTheme(theme.id)}
                    className={`flex items-center justify-center gap-1.5 rounded-md border py-1 text-[11px] font-medium transition-colors ${
                      selected
                        ? "border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-chrome)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <span
                      className="h-2 w-2 rounded-full"
                      style={{ backgroundColor: theme.swatch }}
                    />
                    <span>{selectByLocale(t.locale, theme.zh, theme.en)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <button
            type="button"
            role="menuitem"
            data-testid="brand-menu-toggle-locale"
            onClick={() => {
              toggleLocale();
              setOpen(false);
            }}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <span className="flex items-center gap-2">
              <Languages className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              <span>{t("brandMenu.switchLanguage")}</span>
            </span>
            <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
              {t("brandMenu.langDirection")}
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            data-testid="brand-menu-reset-layout"
            onClick={() => {
              resetPaneLayout();
              setOpen(false);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <LayoutGrid className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>{t("brandMenu.resetLayout")}</span>
          </button>

          <div className="my-1 h-px bg-[var(--border-subtle)]" />

          {/* 4.5 界面缩放 */}
          <button
            type="button"
            role="menuitem"
            data-testid="brand-menu-zoom-reset"
            disabled={Math.round(zoomFactor * 100) === 100}
            onClick={() => {
              setZoomFactor(resetAppZoom());
              setOpen(false);
            }}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent"
          >
            <span className="flex items-center gap-2">
              <RotateCcw className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              <span>{t("brandMenu.zoomReset")}</span>
              <span className="rounded bg-[var(--bg-chrome)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                {formatZoomPercent(zoomFactor)}
              </span>
            </span>
            <kbd className="font-mono text-[10px] text-[var(--text-muted)]">
              {formatShortcutForDisplay("Mod+0") || "Ctrl+0"}
            </kbd>
          </button>

          <button
            type="button"
            role="menuitem"
            data-testid="brand-menu-zoom-in"
            onClick={() => {
              setZoomFactor(zoomInApp());
            }}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <span className="flex items-center gap-2">
              <ZoomIn className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              <span>{t("brandMenu.zoomIn")}</span>
            </span>
            <kbd className="font-mono text-[10px] text-[var(--text-muted)]">
              {(formatShortcutForDisplay("Mod+=") || "Ctrl+=").replace(/=$/, "+")}
            </kbd>
          </button>

          <button
            type="button"
            role="menuitem"
            data-testid="brand-menu-zoom-out"
            onClick={() => {
              setZoomFactor(zoomOutApp());
            }}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <span className="flex items-center gap-2">
              <ZoomOut className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              <span>{t("brandMenu.zoomOut")}</span>
            </span>
            <kbd className="font-mono text-[10px] text-[var(--text-muted)]">
              {formatShortcutForDisplay("Mod+-") || "Ctrl+-"}
            </kbd>
          </button>

          {cwd && api.isElectron && typeof api.openPath === "function" && (
            <button
              type="button"
              role="menuitem"
              data-testid="brand-menu-open-folder"
              onClick={() => {
                void api.openPath?.(cwd);
                setOpen(false);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
            >
              <FolderOpen className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              <span className="truncate">
                {t("brandMenu.openProjectFolder")}
              </span>
            </button>
          )}

          {cwd && api.isElectron && typeof api.systemOpenInIde === "function" && (
            <button
              type="button"
              role="menuitem"
              data-testid="brand-menu-open-ide"
              onClick={() => {
                void openTargetInExternalIde({ path: cwd });
                setOpen(false);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
            >
              <Code2 className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span className="truncate">
                {t("brandMenu.openProjectInIde")}
              </span>
            </button>
          )}

          <div className="my-1 h-px bg-[var(--border-subtle)]" />

          {/* 5. 系统、快捷键与更新 */}
          <button
            type="button"
            role="menuitem"
            data-testid="brand-menu-shortcuts"
            onClick={() => {
              setOpen(false);
              setShortcutCheatsheetOpen(true);
            }}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <span className="flex items-center gap-2">
              <Keyboard className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              <span>{t("brandMenu.shortcuts")}</span>
            </span>
            <kbd className="font-mono text-[10px] text-[var(--text-muted)]">
              {formatShortcutForDisplay(shortcuts.openShortcutCheatsheet)}
            </kbd>
          </button>

          <button
            type="button"
            role="menuitem"
            data-testid="brand-menu-settings"
            onClick={() => {
              setOpen(false);
              openSettingsAt("general");
            }}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <span className="flex items-center gap-2">
              <Settings className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              <span>{t("brandMenu.settings")}</span>
            </span>
            <kbd className="font-mono text-[10px] text-[var(--text-muted)]">
              {formatShortcutForDisplay(shortcuts.openSettings)}
            </kbd>
          </button>

          <button
            type="button"
            role="menuitem"
            data-testid="brand-menu-check-updates"
            onClick={() => {
              if (updateStatus?.hasUpdate) {
                setOpen(false);
                openSettingsAt("system");
              } else {
                void checkUpdates();
              }
            }}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <span className="flex items-center gap-2">
              <RefreshCw
                className={`h-3.5 w-3.5 text-[var(--text-secondary)] ${
                  checkingUpdates ? "animate-spin" : ""
                }`}
              />
              <span>
                {checkingUpdates ? t("brandMenu.checkingUpdates") : t("brandMenu.checkUpdates")}
              </span>
            </span>
            {updateStatus?.hasUpdate && (
              <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--accent-primary)]">
                v{updateStatus.latestVersion}
              </span>
            )}
          </button>

          <button
            type="button"
            role="menuitem"
            data-testid="brand-menu-homepage"
            onClick={() => {
              if (typeof api.openExternal === "function") {
                void api.openExternal(REPO_URL);
              } else if (typeof window !== "undefined") {
                window.open(REPO_URL, "_blank", "noopener,noreferrer");
              }
              setOpen(false);
            }}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <span className="flex items-center gap-2">
              <ExternalLink className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              <span>{t("brandMenu.github")}</span>
            </span>
          </button>
        </div>
      )}
    </div>
  );
};
