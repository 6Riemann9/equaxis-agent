import React, { Suspense, useEffect, useRef, useState } from "react";
import { ChatModeView } from "./components/ChatModeView";
import { SessionSidebar } from "./components/SessionSidebar";
import { matchesShortcutEvent, matchSessionSlotShortcut } from "@shared/shortcuts";
import { normalizeProjectPathKey } from "./lib/layout-presets";
import { orderQuickSwitchSessions, readSessionSortBy } from "./lib/session-order";
import { TopNavBar } from "./components/TopNavBar";
import { useDesktopStore } from "./store/useDesktopStore";

// 主视图与全局弹窗按需懒加载，避免非首屏路由与弹窗代码打入入口主包
const CodeWorkspace = React.lazy(() =>
  import("./components/CodeWorkspace").then((m) => ({ default: m.CodeWorkspace }))
);
const CoworkModeView = React.lazy(() =>
  import("./components/CoworkModeView").then((m) => ({ default: m.CoworkModeView }))
);
const CustomizeView = React.lazy(() =>
  import("./components/CustomizeView").then((m) => ({ default: m.CustomizeView }))
);
const ScheduledTasksView = React.lazy(() =>
  import("./components/ScheduledTasksView").then((m) => ({ default: m.ScheduledTasksView }))
);
const SettingsModal = React.lazy(() =>
  import("./components/SettingsModal").then((m) => ({ default: m.SettingsModal }))
);
const ShortcutCheatsheetModal = React.lazy(() =>
  import("./components/ShortcutCheatsheetModal").then((m) => ({
    default: m.ShortcutCheatsheetModal
  }))
);
const CommandPalette = React.lazy(() =>
  import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette }))
);

const ROUTE_ORDER = ["chat", "code", "cowork", "scheduled", "customize"] as const;
type RouteKey = (typeof ROUTE_ORDER)[number];

export const App: React.FC = () => {
  const initDesktop = useDesktopStore((s) => s.initDesktop);
  const topMode = useDesktopStore((s) => s.topMode);
  const sidebarView = useDesktopStore((s) => s.sidebarView);
  const sidebarOpen = useDesktopStore((s) => s.sidebarOpen);
  const sidebarWidth = useDesktopStore((s) => s.sidebarWidth);
  const setSidebarWidth = useDesktopStore((s) => s.setSidebarWidth);
  const settingsOpen = useDesktopStore((s) => s.settingsOpen);
  const commandPaletteOpen = useDesktopStore((s) => s.commandPaletteOpen);
  const shortcutCheatsheetOpen = useDesktopStore((s) => s.shortcutCheatsheetOpen);
  const cwd = useDesktopStore((s) => s.cwd);
  const serverLayoutPresets = useDesktopStore((s) => s.settings.layoutPresets);
  const syncLayoutPresetsFromSettings = useDesktopStore((s) => s.syncLayoutPresetsFromSettings);
  const applyProjectBoundLayoutPreset = useDesktopStore((s) => s.applyProjectBoundLayoutPreset);

  const [draggingSidebar, setDraggingSidebar] = useState(false);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280
  );

  // 依据主视图路由索引变化方向计算 120fps 合成入场位移方向
  const routeKey: RouteKey =
    sidebarView === "cowork"
      ? "cowork"
      : sidebarView === "scheduled"
        ? "scheduled"
        : sidebarView === "customize"
          ? "customize"
          : topMode;
  const prevRouteRef = useRef<RouteKey>(routeKey);
  const enterDirRef = useRef<number>(8);
  if (prevRouteRef.current !== routeKey) {
    const prevIdx = ROUTE_ORDER.indexOf(prevRouteRef.current);
    const nextIdx = ROUTE_ORDER.indexOf(routeKey);
    enterDirRef.current = nextIdx >= prevIdx ? 8 : -8;
    prevRouteRef.current = routeKey;
  }

  const lastAppliedProjectKeyRef = useRef<string>("");

  useEffect(() => {
    void initDesktop();
  }, [initDesktop]);

  useEffect(() => {
    if (!serverLayoutPresets) return;
    syncLayoutPresetsFromSettings(serverLayoutPresets);
    if (cwd) {
      const key = normalizeProjectPathKey(cwd);
      if (key && lastAppliedProjectKeyRef.current !== key) {
        if (applyProjectBoundLayoutPreset(cwd)) {
          lastAppliedProjectKeyRef.current = key;
        }
      }
    }
  }, [serverLayoutPresets, syncLayoutPresetsFromSettings, cwd, applyProjectBoundLayoutPreset]);

  useEffect(() => {
    if (!cwd) return;
    const key = normalizeProjectPathKey(cwd);
    if (!key || lastAppliedProjectKeyRef.current === key) return;
    lastAppliedProjectKeyRef.current = key;
    applyProjectBoundLayoutPreset(cwd);
  }, [cwd, applyProjectBoundLayoutPreset]);

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 全局工作台快捷键：按 settings.shortcuts 动态匹配
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.closest?.('[data-shortcut-recorder="true"]')) return;

      const state = useDesktopStore.getState();
      const shortcuts = state.settings.shortcuts;

      if (matchesShortcutEvent(shortcuts.openSettings, e)) {
        e.preventDefault();
        state.setSettingsOpen(!state.settingsOpen);
        return;
      }

      if (state.settingsOpen) return;

      if (matchesShortcutEvent(shortcuts.openShortcutCheatsheet, e)) {
        e.preventDefault();
        if (state.commandPaletteOpen) {
          state.setCommandPaletteOpen(false);
        }
        state.setShortcutCheatsheetOpen(!state.shortcutCheatsheetOpen);
        return;
      }

      if (state.shortcutCheatsheetOpen) return;

      const slotIdx = matchSessionSlotShortcut(e);
      if (slotIdx !== null) {
        const ordered = orderQuickSwitchSessions(
          state.sessions,
          state.sessionMeta,
          readSessionSortBy()
        );
        const targetSession = ordered[slotIdx];
        if (targetSession) {
          e.preventDefault();
          state.setSidebarView("sessions");
          void state.selectSession(targetSession);
        }
        return;
      }

      if (matchesShortcutEvent(shortcuts.commandPalette, e)) {
        e.preventDefault();
        state.setCommandPaletteOpen(!state.commandPaletteOpen);
        return;
      }

      if (matchesShortcutEvent(shortcuts.toggleSidebar, e)) {
        e.preventDefault();
        state.setSidebarOpen(!state.sidebarOpen);
        return;
      }

      if (matchesShortcutEvent(shortcuts.newSession, e)) {
        e.preventDefault();
        state.setSidebarView("sessions");
        void state.createSession();
        return;
      }

      if (matchesShortcutEvent(shortcuts.cyclePermissionMode, e)) {
        e.preventDefault();
        void state.cyclePermissionMode();
        return;
      }

      if (matchesShortcutEvent(shortcuts.toggleTerminal, e)) {
        e.preventDefault();
        if (state.sidebarView !== "sessions" || state.topMode !== "code") {
          state.setSidebarView("sessions");
          state.setTopMode("code");
          state.openPane("terminal");
        } else {
          state.togglePane("terminal");
        }
        return;
      }

      if (matchesShortcutEvent(shortcuts.toggleSideChat, e)) {
        e.preventDefault();
        if (state.sidebarView !== "sessions" || state.topMode !== "code") {
          state.setSidebarView("sessions");
          state.setTopMode("code");
          state.openPane("sidechat");
        } else {
          state.togglePane("sidechat");
        }
        return;
      }

      if (matchesShortcutEvent(shortcuts.cycleVerbosity, e)) {
        e.preventDefault();
        state.cycleVerbosity();
        return;
      }

      if (matchesShortcutEvent(shortcuts.toggleVoiceDictation, e)) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("equaxis:toggle-voice-dictation"));
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // 侧栏拖拽调宽
  useEffect(() => {
    if (!draggingSidebar) return;

    const onMouseMove = (e: MouseEvent) => {
      setSidebarWidth(e.clientX);
    };
    const onMouseUp = () => setDraggingSidebar(false);

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [draggingSidebar, setSidebarWidth]);

  // 窄窗口保护：确保主路由区域至少保留 380px
  const minMainWidth = 380;
  const maxAllowedSidebar = Math.max(200, viewportWidth - minMainWidth);
  const openSidebarWidth = Math.min(sidebarWidth, maxAllowedSidebar);

  const renderMainRoute = () => {
    if (sidebarView === "cowork") {
      return <CoworkModeView />;
    }
    if (sidebarView === "scheduled") {
      return <ScheduledTasksView />;
    }
    if (sidebarView === "customize") {
      return <CustomizeView />;
    }
    return topMode === "chat" ? <ChatModeView /> : <CodeWorkspace />;
  };

  return (
    <div
      className={`flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)] ${
        draggingSidebar ? "select-none" : ""
      }`}
    >
      <div className="eq-paper-noise" aria-hidden="true" />
      <TopNavBar />

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          data-testid="sidebar-shell"
          aria-hidden={!sidebarOpen}
          inert={!sidebarOpen || undefined}
          style={{ width: sidebarOpen ? openSidebarWidth : 0 }}
          className={`h-full shrink-0 overflow-hidden ${
            draggingSidebar ? "" : "eq-sidebar-transition"
          }`}
        >
          <div
            style={{
              width: openSidebarWidth,
              transform: sidebarOpen ? "translate3d(0, 0, 0)" : "translate3d(-16px, 0, 0)",
              opacity: sidebarOpen ? 1 : 0
            }}
            className={`h-full ${
              draggingSidebar ? "" : "eq-sidebar-content-transition"
            } ${sidebarOpen ? "" : "pointer-events-none"}`}
          >
            <SessionSidebar />
          </div>
        </div>
        <div
          role="separator"
          aria-orientation="vertical"
          aria-hidden={!sidebarOpen}
          onMouseDown={() => setDraggingSidebar(true)}
          className={`shrink-0 bg-transparent ${
            draggingSidebar
              ? ""
              : "transition-[width,opacity,background-color] duration-[220ms] ease-[var(--ease-out-quint)]"
          } ${
            sidebarOpen
              ? "w-1 cursor-col-resize opacity-100 hover:bg-[var(--accent-primary)]/60"
              : "pointer-events-none w-0 opacity-0"
          }`}
        />

        <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <div
            key={routeKey}
            style={{ "--view-enter-y": `${enterDirRef.current}px` } as React.CSSProperties}
            className="eq-view-enter flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <Suspense fallback={null}>{renderMainRoute()}</Suspense>
          </div>
        </main>

        {/* 拖拽期间防 iframe / xterm 吞噬 mousemove */}
        {draggingSidebar && <div className="fixed inset-0 z-40 cursor-col-resize" />}
      </div>

      <Suspense fallback={null}>
        {commandPaletteOpen ? <CommandPalette /> : null}
        {shortcutCheatsheetOpen ? <ShortcutCheatsheetModal /> : null}
        {settingsOpen ? <SettingsModal /> : null}
      </Suspense>
    </div>
  );
};
export default App;
