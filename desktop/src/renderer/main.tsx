import React from "react";
import { createRoot } from "react-dom/client";
import "./styles/fonts.css";
import "./styles/globals.css";
import { App } from "./App";

// 挂载前按 localStorage 预置主题与画布底色，避免首屏闪烁且遵守 strict script-src CSP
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
