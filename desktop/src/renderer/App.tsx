import React, { Suspense, useEffect, useRef, useState } from "react";
import { listSidebarSessions } from "./lib/sidebar-projects";
import { AlertCircle, AlertTriangle, RefreshCw, X } from "lucide-react";
import { resizeHandle } from "./lib/resize-handle";
import { createTranslator } from "./lib/i18n";
import { SessionSidebar } from "./components/SessionSidebar";
import { matchesShortcutEvent, matchSessionSlotShortcut } from "@shared/shortcuts";
import { COWORK_ENABLED, type WorkspaceTrustStatus } from "@shared/protocol";
import { getDesktopClient } from "./lib/client";
import { normalizeProjectPathKey } from "./lib/layout-presets";
import {
  orderQuickSwitchSessions,
  readManualSessionOrder,
  readSessionSortBy
} from "./lib/session-order";
import { isSwarmWorkerSession } from "./lib/swarm-sessions";
import { hasVisibleBlockingOverlay } from "./lib/useFocusTrap";
import { resetAppZoom, restoreSavedAppZoom, zoomInApp, zoomOutApp } from "./lib/window-zoom";
import { TopNavBar } from "./components/TopNavBar";
import { useWindowBootstrap } from "./hooks/useWindowBootstrap";
import { useDesktopStore } from "./store/useDesktopStore";

// 主视图与全局弹窗按需懒加载，避免非首屏路由、桌宠与弹窗代码打入入口主包
const MascotActivity = React.lazy(() =>
  import("./components/mascot/Mascot").then((m) => ({ default: m.MascotActivity }))
);
const ChatModeView = React.lazy(() =>
  import("./components/ChatModeView").then((m) => ({ default: m.ChatModeView }))
);
const CodeWorkspace = React.lazy(() =>
  import("./components/CodeWorkspace").then((m) => ({ default: m.CodeWorkspace }))
);
const CoworkModeView = React.lazy(() =>
  import("./components/CoworkModeView").then((m) => ({ default: m.CoworkModeView }))
);
const CustomizeView = React.lazy(() =>
  import("./components/CustomizeView").then((m) => ({ default: m.CustomizeView }))
);
const ObservabilityView = React.lazy(() =>
  import("./components/ObservabilityView").then((m) => ({ default: m.ObservabilityView }))
);
const ScheduledTasksView = React.lazy(() =>
  import("./components/ScheduledTasksView").then((m) => ({ default: m.ScheduledTasksView }))
);
const SettingsModal = React.lazy(() =>
  import("./components/SettingsModal").then((m) => ({ default: m.SettingsModal }))
);
const RemoteNodeWorkspace = React.lazy(() =>
  import("./components/pa/RemoteNodeWorkspace").then((m) => ({ default: m.RemoteNodeWorkspace }))
);
const loadAppOverlays = () => import("./components/AppOverlays");
const ShortcutCheatsheetModal = React.lazy(() =>
  loadAppOverlays().then((m) => ({
    default: m.ShortcutCheatsheetModal
  }))
);
const CommandPalette = React.lazy(() =>
  loadAppOverlays().then((m) => ({ default: m.CommandPalette }))
);
const WorkspaceTrustModal = React.lazy(() =>
  loadAppOverlays().then((m) => ({ default: m.WorkspaceTrustModal }))
);
const GlobalTooltipLayer = React.lazy(() =>
  loadAppOverlays().then((m) => ({ default: m.GlobalTooltipLayer }))
);

const ROUTE_ORDER = ["chat", "code", "cowork", "scheduled", "observability", "customize"] as const;
type RouteKey = (typeof ROUTE_ORDER)[number];

export const App: React.FC = () => {
  const initDesktop = useDesktopStore((s) => s.initDesktop);
  const retryBootstrap = useDesktopStore((s) => s.retryBootstrap);
  const dismissGlobalError = useDesktopStore((s) => s.dismissGlobalError);
  const locale = useDesktopStore((s) => s.locale);
  const bootstrapping = useDesktopStore((s) => s.bootstrapping);
  const bootstrapError = useDesktopStore((s) => s.bootstrapError);
  const globalErrorBanner = useDesktopStore((s) => s.globalErrorBanner);
  const topMode = useDesktopStore((s) => s.topMode);
  const sidebarView = useDesktopStore((s) => s.sidebarView);
  const sidebarOpen = useDesktopStore((s) => s.sidebarOpen);
  const sidebarWidth = useDesktopStore((s) => s.sidebarWidth);
  const setSidebarWidth = useDesktopStore((s) => s.setSidebarWidth);
  const settingsOpen = useDesktopStore((s) => s.settingsOpen);
  const commandPaletteOpen = useDesktopStore((s) => s.commandPaletteOpen);
  const shortcutCheatsheetOpen = useDesktopStore((s) => s.shortcutCheatsheetOpen);
  const cwd = useDesktopStore((s) => s.cwd);
  const paActiveNodeId = useDesktopStore((s) => s.paActiveNodeId);
  const serverLayoutPresets = useDesktopStore((s) => s.settings.layoutPresets);
  const syncLayoutPresetsFromSettings = useDesktopStore((s) => s.syncLayoutPresetsFromSettings);
  const applyProjectBoundLayoutPreset = useDesktopStore((s) => s.applyProjectBoundLayoutPreset);

  const [draggingSidebar, setDraggingSidebar] = useState(false);
  const [tooltipLayerReady, setTooltipLayerReady] = useState(false);
  const [trustPromptStatus, setTrustPromptStatus] = useState<WorkspaceTrustStatus | null>(null);
  const [trustSubmitting, setTrustSubmitting] = useState(false);
  const [trustError, setTrustError] = useState<string | null>(null);
  const trustPromptOpenRef = useRef(false);
  trustPromptOpenRef.current = Boolean(trustPromptStatus);
  const dismissedUntrustedCwdsRef = useRef<Set<string>>(new Set());
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" && Number.isFinite(window.innerWidth) && window.innerWidth > 0
      ? window.innerWidth
      : 1280
  );

  // 依据主视图路由索引变化方向计算 120fps 合成入场位移方向
  const routeKey: RouteKey =
    COWORK_ENABLED && sidebarView === "cowork"
      ? "cowork"
      : sidebarView === "scheduled"
        ? "scheduled"
        : sidebarView === "observability"
          ? "observability"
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
    restoreSavedAppZoom();
  }, []);

  // 首帧渲染就绪后延迟安排浏览器空闲期预取 SettingsModal 外壳与全局 Tooltip 层，避免在 FCP 前抢占冷启动请求
  useEffect(() => {
    if (typeof window === "undefined") return;
    const SETTINGS_PREFETCH_DELAY_MS = 2000;
    let cancelled = false;
    let idleHandle: number | null = null;
    let idleTimeoutHandle: number | null = null;
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const prefetchSettingsModal = () => {
      if (cancelled) return;
      setTooltipLayerReady(true);
      void import("./components/SettingsModal").catch(() => {
        // catch-ok: 空闲预取 SettingsModal 失败时忽略，实际打开时仍会按需重新加载
      });
    };
    const enqueueIdlePrefetch = () => {
      if (cancelled) return;
      if (typeof win.requestIdleCallback === "function") {
        idleHandle = win.requestIdleCallback(prefetchSettingsModal, { timeout: 2500 });
      } else {
        prefetchSettingsModal();
      }
    };
    const scheduleIdlePrefetch = () => {
      if (cancelled) return;
      const api = getDesktopClient();
      if (typeof api.startupMarkRendererFirstPaint === "function") {
        void api.startupMarkRendererFirstPaint().catch(() => {
          // catch-ok: 首帧性能埋点上报失败时不影响渲染主流程
        });
      }
      idleTimeoutHandle = window.setTimeout(enqueueIdlePrefetch, SETTINGS_PREFETCH_DELAY_MS);
    };
    let rafHandle: number | null = null;
    let rafFallbackTimeout: number | null = null;
    if (typeof window.requestAnimationFrame === "function") {
      rafHandle = window.requestAnimationFrame(scheduleIdlePrefetch);
    } else {
      rafFallbackTimeout = window.setTimeout(scheduleIdlePrefetch, 0);
    }

    return () => {
      cancelled = true;
      if (rafHandle !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafHandle);
      }
      if (rafFallbackTimeout !== null) {
        window.clearTimeout(rafFallbackTimeout);
      }
      if (idleHandle !== null && typeof win.cancelIdleCallback === "function") {
        win.cancelIdleCallback(idleHandle);
      }
      if (idleTimeoutHandle !== null) {
        window.clearTimeout(idleTimeoutHandle);
      }
    };
  }, []);

  // 首次指针移动/悬停、按键或键盘聚焦到带 title 元素时立即激活 GlobalTooltipLayer，避免冷启动首帧提前拉取 AppOverlays
  useEffect(() => {
    if (tooltipLayerReady || typeof document === "undefined") return;
    const activate = () => setTooltipLayerReady(true);
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Element | null;
      if (!target || typeof target.matches !== "function") return;
      try {
        if (target.matches(":focus-visible") && target.closest("[title]")) {
          activate();
        }
      } catch {
        // catch-ok: 忽略不支持 :focus-visible 的环境
      }
    };
    const opts: AddEventListenerOptions = { capture: true, passive: true };
    document.addEventListener("pointermove", activate, opts);
    document.addEventListener("pointerover", activate, opts);
    document.addEventListener("keydown", activate, opts);
    document.addEventListener("focusin", onFocusIn, opts);
    return () => {
      document.removeEventListener("pointermove", activate, opts);
      document.removeEventListener("pointerover", activate, opts);
      document.removeEventListener("keydown", activate, opts);
      document.removeEventListener("focusin", onFocusIn, opts);
    };
  }, [tooltipLayerReady]);

  useEffect(() => {
    const cleanCwd = typeof cwd === "string" ? cwd.trim() : "";
    if (!cleanCwd) return;
    let cancelled = false;
    const api = getDesktopClient();
    if (typeof api.workspaceTrustStatus !== "function") return;
    void api
      .workspaceTrustStatus({ cwd: cleanCwd })
      .then((res) => {
        if (cancelled) return;
        setTrustError(null);
        if (res && res.hasExecutableConfig && !res.trusted && !dismissedUntrustedCwdsRef.current.has(res.cwd)) {
          setTrustPromptStatus(res);
        } else {
          setTrustPromptStatus(null);
        }
      })
      .catch(() => {
        // catch-ok: 信任探针异常时不阻塞工作台首屏渲染。
      });
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  // 解析多窗口启动参数并响应系统托盘与 Deep Link 下发的跨端导航/操作指令
  const windowBootstrap = useWindowBootstrap();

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
    if (!cwd || !serverLayoutPresets) return;
    const key = normalizeProjectPathKey(cwd);
    if (!key || lastAppliedProjectKeyRef.current === key) return;
    if (applyProjectBoundLayoutPreset(cwd)) {
      lastAppliedProjectKeyRef.current = key;
    }
  }, [cwd, serverLayoutPresets, applyProjectBoundLayoutPreset]);

  useEffect(() => {
    const onResize = () => {
      if (Number.isFinite(window.innerWidth) && window.innerWidth > 0) {
        setViewportWidth(window.innerWidth);
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 全局工作台快捷键：按 settings.shortcuts 动态匹配
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.closest?.('[data-shortcut-recorder="true"]')) return;
      const state = useDesktopStore.getState();
      const shortcuts = state.settings.shortcuts;
      const isEditable = Boolean(
        targetEl?.isContentEditable ||
        (targetEl && ["INPUT", "TEXTAREA", "SELECT"].includes(targetEl.tagName))
      );
      if (isEditable) {
        const blocking =
          trustPromptOpenRef.current ||
          state.commandPaletteOpen ||
          state.shortcutCheatsheetOpen ||
          state.settingsOpen ||
          hasVisibleBlockingOverlay(document, '[role="dialog"]');
        if (
          !blocking &&
          matchesShortcutEvent(shortcuts.cyclePermissionMode, e) &&
          !targetEl?.closest?.(".xterm")
        ) {
          e.preventDefault();
          void state.cyclePermissionMode();
          return;
        }
        if (!e.metaKey && !e.ctrlKey && !e.altKey) return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        if (e.key === "+" || e.key === "=" || e.code === "NumpadAdd") {
          e.preventDefault();
          zoomInApp();
          return;
        }
        if (e.key === "-" || e.key === "_" || e.code === "NumpadSubtract") {
          e.preventDefault();
          zoomOutApp();
          return;
        }
        if (!e.shiftKey && (e.key === "0" || e.code === "Digit0" || e.code === "Numpad0")) {
          e.preventDefault();
          resetAppZoom();
          return;
        }
      }

      if (trustPromptOpenRef.current) return;

      if (state.commandPaletteOpen) {
        if (matchesShortcutEvent(shortcuts.commandPalette, e)) {
          e.preventDefault();
          state.setCommandPaletteOpen(false);
        }
        return;
      }

      if (state.shortcutCheatsheetOpen) {
        if (matchesShortcutEvent(shortcuts.openShortcutCheatsheet, e)) {
          e.preventDefault();
          state.setShortcutCheatsheetOpen(false);
        }
        return;
      }

      if (
        !state.settingsOpen &&
        typeof document !== "undefined" &&
        hasVisibleBlockingOverlay(document, '[role="dialog"]')
      ) {
        return;
      }

      if (matchesShortcutEvent(shortcuts.openSettings, e)) {
        e.preventDefault();
        state.setSettingsOpen(!state.settingsOpen);
        return;
      }

      if (state.settingsOpen) return;

      if (matchesShortcutEvent(shortcuts.openShortcutCheatsheet, e)) {
        e.preventDefault();
        state.setShortcutCheatsheetOpen(true);
        return;
      }

      const slotIdx = matchSessionSlotShortcut(e);
      if (slotIdx !== null) {
        const modeSessions = listSidebarSessions(state.sessions, state.sessionMeta, state.topMode, state.registeredProjects)
          .filter((session) => !isSwarmWorkerSession(session));
        const ordered = orderQuickSwitchSessions(
          modeSessions,
          state.sessionMeta,
          readSessionSortBy(),
          readManualSessionOrder()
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
        if (state.topMode === "chat") {
          if (state.sidebarView !== "sessions") {
            state.setSidebarView("sessions");
          }
          state.setSideChatDrawerOpen(!state.sideChatDrawerOpen);
        } else if (state.sidebarView !== "sessions" || state.topMode !== "code") {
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

  // 全局 Ctrl/Cmd + 滚轮缩放（图片预览器与灯箱内保留各自独立画布缩放）
  useEffect(() => {
    let lastWheelAt = 0;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.deltaY === 0) return;
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.closest?.('[data-testid="file-image-preview"], [data-testid="image-lightbox"]')) {
        return;
      }
      e.preventDefault();
      const now = Date.now();
      if (now - lastWheelAt < 80) return;
      lastWheelAt = now;
      if (e.deltaY < 0) zoomInApp();
      else zoomOutApp();
    };
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => window.removeEventListener("wheel", onWheel);
  }, []);

  // 侧栏拖拽调宽（支持 pointercancel / blur / Escape 安全退出）
  useEffect(() => {
    if (!draggingSidebar) return;

    const onMove = (e: MouseEvent | PointerEvent) => {
      setSidebarWidth(e.clientX);
    };
    const stopDragging = () => setDraggingSidebar(false);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDraggingSidebar(false);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("pointerup", stopDragging);
    window.addEventListener("mouseup", stopDragging);
    window.addEventListener("pointercancel", stopDragging);
    window.addEventListener("blur", stopDragging);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("pointerup", stopDragging);
      window.removeEventListener("mouseup", stopDragging);
      window.removeEventListener("pointercancel", stopDragging);
      window.removeEventListener("blur", stopDragging);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [draggingSidebar, setSidebarWidth]);

  // 窄窗口保护：确保主路由区域至少保留 380px，并在 <1120px 窄屏时优雅收窄默认侧栏至 <=204px
  const minMainWidth = 380;
  const maxAllowedSidebar = Math.max(200, viewportWidth - minMainWidth);
  const narrowSidebarCap =
    viewportWidth > 0 && viewportWidth < 1120 ? Math.min(204, maxAllowedSidebar) : maxAllowedSidebar;
  const openSidebarWidth = Math.min(sidebarWidth, narrowSidebarCap);

  const renderMainRoute = () => {
    if (paActiveNodeId !== "local") {
      return <RemoteNodeWorkspace />;
    }
    if (COWORK_ENABLED && sidebarView === "cowork") {
      return <CoworkModeView />;
    }
    if (sidebarView === "scheduled") {
      return <ScheduledTasksView />;
    }
    if (sidebarView === "observability") {
      return <ObservabilityView />;
    }
    if (sidebarView === "customize") {
      return <CustomizeView />;
    }
    return topMode === "chat" ? <ChatModeView /> : <CodeWorkspace />;
  };

  return (
    <div
      data-compact-window={windowBootstrap.compact ? "true" : "false"}
      className={`flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)] ${
        draggingSidebar ? "select-none" : ""
      }`}
    >
      <TopNavBar />
      {!bootstrapping && !bootstrapError && (
        <Suspense fallback={null}>
          <MascotActivity />
        </Suspense>
      )}

      {bootstrapError && (
        <div
          data-testid="bootstrap-error-banner"
          role="alert"
          className="z-30 flex flex-wrap items-center justify-between gap-3 border-b border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-4 py-2 text-[12px] text-[var(--status-danger)]"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <span className="font-semibold">
                {locale === "zh" ? "桌面工作台初始化失败：" : "Desktop initialization failed: "}
              </span>
              <span className="break-all font-mono text-[11.5px]">{bootstrapError}</span>
            </div>
          </div>
          <button
            type="button"
            data-testid="retry-bootstrap-btn"
            disabled={bootstrapping}
            onClick={() => void retryBootstrap()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--status-danger)]/45 bg-[var(--bg-surface)] px-3 py-1 text-[11.5px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-elevated)] disabled:opacity-55"
          >
            <RefreshCw className={`h-3 w-3 ${bootstrapping ? "animate-spin" : ""}`} />
            <span>
              {bootstrapping
                ? locale === "zh"
                  ? "正在重试..."
                  : "Retrying..."
                : locale === "zh"
                  ? "重试初始化"
                  : "Retry Initialization"}
            </span>
          </button>
        </div>
      )}

      {globalErrorBanner && (
        <div
          data-testid="global-error-banner"
          role="alert"
          className="z-30 flex items-center justify-between gap-3 border-b border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-4 py-1.5 text-[12px] text-[var(--status-warn)]"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]">
              {globalErrorBanner}
            </span>
          </div>
          <button
            type="button"
            data-testid="dismiss-global-error-btn"
            onClick={dismissGlobalError}
            aria-label={locale === "zh" ? "关闭错误提示" : "Dismiss error"}
            className="shrink-0 rounded p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          id="workspace-sidebar" data-testid="sidebar-shell"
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
              transform: sidebarOpen ? "none" : "translateX(-16px)",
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
          {...resizeHandle("vertical", createTranslator(locale)("vm.workspace.resizeSidebar"), openSidebarWidth, setSidebarWidth, {
            min: Math.min(216, maxAllowedSidebar), max: Math.min(420, maxAllowedSidebar),
            reset: 240, step: 16, hidden: !sidebarOpen, unit: "px",
            onDragStart: () => setDraggingSidebar(true)
          })}
          aria-controls="workspace-sidebar"
          className={`shrink-0 touch-none bg-transparent focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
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
            key={paActiveNodeId !== "local" ? `remote:${paActiveNodeId}` : routeKey}
            style={{ "--view-enter-y": `${enterDirRef.current}px` } as React.CSSProperties}
            className="eq-view-enter flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center bg-[var(--bg-canvas)] text-[12px] text-[var(--text-muted)]">
                  {locale === "zh" ? "正在加载工作区…" : "Loading view…"}
                </div>
              }
            >
              {renderMainRoute()}
            </Suspense>
          </div>
        </main>

        {/* 拖拽期间防 iframe / xterm 吞噬 mousemove */}
        {draggingSidebar && <div className="fixed inset-0 z-40 cursor-col-resize" />}
      </div>

      <Suspense fallback={null}>
        {commandPaletteOpen ? <CommandPalette /> : null}
        {shortcutCheatsheetOpen ? <ShortcutCheatsheetModal /> : null}
        {settingsOpen ? <SettingsModal /> : null}
        {trustPromptStatus ? (
          <WorkspaceTrustModal
            locale={locale}
            status={trustPromptStatus}
            submitting={trustSubmitting}
            errorMessage={trustError}
            onKeepRestricted={() => {
              dismissedUntrustedCwdsRef.current.add(trustPromptStatus.cwd);
              setTrustError(null);
              setTrustPromptStatus(null);
            }}
            onTrust={() => {
              if (trustSubmitting) return;
              setTrustSubmitting(true);
              setTrustError(null);
              void getDesktopClient()
                .workspaceTrustSet({ cwd: trustPromptStatus.cwd, trusted: true })
                .then(() => {
                  dismissedUntrustedCwdsRef.current.delete(trustPromptStatus.cwd);
                  setTrustPromptStatus(null);
                })
                .catch((err) => {
                  const message = err instanceof Error ? err.message : String(err);
                  console.warn("[App] workspaceTrustSet failed:", err);
                  setTrustError(message);
                  useDesktopStore.getState().reportGlobalError?.(message);
                })
                .finally(() => setTrustSubmitting(false));
            }}
          />
        ) : null}
        {tooltipLayerReady || commandPaletteOpen || shortcutCheatsheetOpen || Boolean(trustPromptStatus) ? (
          <GlobalTooltipLayer />
        ) : null}
      </Suspense>
    </div>
  );
};
export default App;
