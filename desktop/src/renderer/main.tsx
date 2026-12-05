import React from "react";
import { createRoot } from "react-dom/client";
import "./styles/fonts.css";
import "./styles/globals.css";
import { App } from "./App";
import { useDesktopStore } from "./store/useDesktopStore";

// 挂载前按 localStorage 预置主题与画布底色，避免首屏闪烁且遵守 strict script-src CSP
if (typeof document !== "undefined" && typeof window !== "undefined") {
  try {
    const pref = localStorage.getItem("equaxis.desktop.theme") || "dark";
    const savedBrand = localStorage.getItem("equaxis.desktop.brandTheme") || "obsidian";
    const isDark =
      pref === "dark" ||
      (pref === "system" && window.matchMedia?.("(prefers-color-scheme: dark)").matches);
    const brand = isDark ? "obsidian" : savedBrand === "atelier" ? "atelier" : "celadon";
    const root = document.documentElement;
    root.classList.remove("dark", "light");
    root.classList.add(isDark ? "dark" : "light");
    root.dataset.brand = brand;
    root.style.backgroundColor =
      brand === "obsidian" ? "#1C202C" : brand === "atelier" ? "#F7F5EF" : "#F2F6F8";
  } catch {
    // ignore
  }
}

export interface RendererWindowLike {
  addEventListener: (type: string, listener: (event: any) => void) => void;
  removeEventListener?: (type: string, listener: (event: any) => void) => void;
}

export interface GlobalRendererErrorHandlerDeps {
  win?: RendererWindowLike | null;
  reportError?: (msg: string) => void;
}

export interface GlobalRendererErrorHandlerHandle {
  installed: boolean;
  alreadyInstalled: boolean;
  dispose: () => void;
}

const installedRendererTargets = new WeakSet<object>();

/** 提取渲染层未捕获错误的可读文本 */
export function formatRendererGlobalError(event: unknown, fallback = "Unexpected renderer error"): string {
  if (!event || typeof event !== "object") {
    return typeof event === "string" && event.trim() ? event.trim() : fallback;
  }
  const rec = event as {
    reason?: unknown;
    error?: unknown;
    message?: unknown;
  };
  const candidate = rec.reason ?? rec.error ?? rec.message;
  if (candidate instanceof Error) {
    return candidate.message || candidate.name || fallback;
  }
  if (typeof candidate === "string" && candidate.trim()) {
    return candidate.trim();
  }
  if (typeof rec.message === "string" && rec.message.trim()) {
    return rec.message.trim();
  }
  if (candidate !== undefined && candidate !== null) {
    try {
      return JSON.stringify(candidate) || String(candidate);
    } catch {
      return String(candidate);
    }
  }
  return fallback;
}

/**
 * 幂等注册渲染层全局 `unhandledrejection` 与 `error` 监听器，将异常转发到 Store 全局错误横幅。
 * 兼容无 DOM 的 Node / SSR 环境。
 */
export function installGlobalRendererErrorHandlers(
  deps: GlobalRendererErrorHandlerDeps = {}
): GlobalRendererErrorHandlerHandle {
  const win =
    deps.win !== undefined ? deps.win : typeof window !== "undefined" ? window : null;
  if (!win || typeof win.addEventListener !== "function") {
    return {
      installed: false,
      alreadyInstalled: false,
      dispose: () => {}
    };
  }
  if (installedRendererTargets.has(win)) {
    return {
      installed: true,
      alreadyInstalled: true,
      dispose: () => {}
    };
  }

  const reportError =
    deps.reportError ?? ((msg: string) => useDesktopStore.getState().reportGlobalError(msg));

  const onUnhandledRejection = (event: unknown) => {
    const msg = formatRendererGlobalError(event, "Unhandled promise rejection");
    reportError(msg);
  };

  const onWindowError = (event: unknown) => {
    const msg = formatRendererGlobalError(event, "Unhandled window error");
    if (
      msg === "ResizeObserver loop limit exceeded" ||
      msg === "ResizeObserver loop completed with undelivered notifications."
    ) {
      return;
    }
    reportError(msg);
  };

  win.addEventListener("unhandledrejection", onUnhandledRejection);
  win.addEventListener("error", onWindowError);
  installedRendererTargets.add(win);

  return {
    installed: true,
    alreadyInstalled: false,
    dispose: () => {
      win.removeEventListener?.("unhandledrejection", onUnhandledRejection);
      win.removeEventListener?.("error", onWindowError);
      installedRendererTargets.delete(win);
    }
  };
}

interface ErrorBoundaryState {
  error: Error | null;
}

class DesktopErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex h-screen w-screen items-center justify-center bg-[var(--bg-canvas)] p-6 text-[var(--text-primary)]">
          <div className="max-w-md rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-6 shadow-lg">
            <h1 className="font-display-equaxis text-xl text-[var(--text-primary)]">
              Equaxis Desktop Encountered an Error
            </h1>
            <p className="mt-2 font-mono text-xs break-words text-[var(--text-secondary)]">
              {this.state.error.message}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-4 rounded-lg bg-[var(--accent-primary)] px-4 py-1.5 text-xs font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
            >
              Reload Window
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

if (typeof document !== "undefined") {
  installGlobalRendererErrorHandlers();
  const rootEl = document.getElementById("root");
  if (!rootEl) {
    throw new Error("Missing #root mount element");
  }

  createRoot(rootEl).render(
    <React.StrictMode>
      <DesktopErrorBoundary>
        <App />
      </DesktopErrorBoundary>
    </React.StrictMode>
  );
}
