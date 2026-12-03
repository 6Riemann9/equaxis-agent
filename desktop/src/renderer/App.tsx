import React, { useEffect, useState } from "react";
import { ChatModeView } from "./components/ChatModeView";
import { CodeWorkspace } from "./components/CodeWorkspace";
import { CommandPalette } from "./components/CommandPalette";
import { CoworkModeView } from "./components/CoworkModeView";
import { CustomizeView } from "./components/CustomizeView";
import { ScheduledTasksView } from "./components/ScheduledTasksView";
import { SessionSidebar } from "./components/SessionSidebar";
import { SettingsModal } from "./components/SettingsModal";
import { TopNavBar } from "./components/TopNavBar";
import { useDesktopStore } from "./store/useDesktopStore";

export const App: React.FC = () => {
  const initDesktop = useDesktopStore((s) => s.initDesktop);
  const topMode = useDesktopStore((s) => s.topMode);
  const sidebarView = useDesktopStore((s) => s.sidebarView);
  const sidebarOpen = useDesktopStore((s) => s.sidebarOpen);
  const sidebarWidth = useDesktopStore((s) => s.sidebarWidth);
  const setSidebarWidth = useDesktopStore((s) => s.setSidebarWidth);

  const [draggingSidebar, setDraggingSidebar] = useState(false);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280
  );

  useEffect(() => {
    void initDesktop();
  }, [initDesktop]);

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 全局桌面快捷键：Ctrl/Cmd+K, Ctrl/Cmd+B, Shift+Tab, Ctrl/Cmd+`, Ctrl/Cmd+;, Ctrl/Cmd+O
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const state = useDesktopStore.getState();

      // Ctrl/Cmd + K -> 全局命令面板
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        state.setCommandPaletteOpen(!state.commandPaletteOpen);
        return;
      }

      // Ctrl/Cmd + B -> 折叠/展开侧栏
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        state.setSidebarOpen(!state.sidebarOpen);
        return;
      }

      // Shift + Tab -> 循环切换 6 档权限模式
      if (e.shiftKey && !mod && !e.altKey && e.key === "Tab") {
        e.preventDefault();
        void state.cyclePermissionMode();
        return;
      }

      // Ctrl/Cmd + ` -> 切换集成终端窗格
      if (mod && !e.shiftKey && !e.altKey && (e.key === "`" || e.code === "Backquote")) {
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

      // Ctrl/Cmd + ; -> 切换 Side Chat 便签窗格
      if (mod && !e.shiftKey && !e.altKey && (e.key === ";" || e.code === "Semicolon")) {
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

      // Ctrl/Cmd + O -> 切换 Normal / Verbose / Summary 视图
      if (mod && !e.shiftKey && !e.altKey && (e.key.toLowerCase() === "o" || e.code === "KeyO")) {
        e.preventDefault();
        state.cycleVerbosity();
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
  const effectiveSidebarWidth = sidebarOpen
    ? Math.min(sidebarWidth, maxAllowedSidebar)
    : 0;

  const renderMainRoute = () => {
    if (sidebarView === "scheduled") {
      return <ScheduledTasksView />;
    }
    if (sidebarView === "customize") {
      return <CustomizeView />;
    }
    switch (topMode) {
      case "chat":
        return <ChatModeView />;
      case "cowork":
        return <CoworkModeView />;
      case "code":
      default:
        return <CodeWorkspace />;
    }
  };

  return (
    <div
      className={`flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)] ${
        draggingSidebar ? "select-none" : ""
      }`}
    >
      <TopNavBar />

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {sidebarOpen && (
          <>
            <div
              style={{ width: effectiveSidebarWidth }}
              className="h-full shrink-0 overflow-hidden"
            >
              <SessionSidebar />
            </div>
            <div
              role="separator"
              aria-orientation="vertical"
              onMouseDown={() => setDraggingSidebar(true)}
              className="w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-[var(--accent-primary)]/60"
            />
          </>
        )}

        <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {renderMainRoute()}
        </main>

        {/* 拖拽期间防 iframe / xterm 吞噬 mousemove */}
        {draggingSidebar && <div className="fixed inset-0 z-40 cursor-col-resize" />}
      </div>

      <CommandPalette />
      <SettingsModal />
    </div>
  );
};
export default App;
