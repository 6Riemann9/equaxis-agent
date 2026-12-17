import path from "node:path";
import { pathToFileURL } from "node:url";
import type { BrowserWindow } from "electron";
import { resolveWindowBoundsFilePath } from "./window-bounds.js";

export interface WindowEmitScope {
  sessionId?: string;
  projectRoot?: string;
}

export interface WindowScopeTarget {
  isPrimary: boolean;
  sessionId?: string;
  projectRoot?: string;
}

export interface WindowEntryTarget {
  entryUrl?: string;
  fallbackEntryUrl?: string;
  htmlFilePath?: string;
}

export function sanitizeWindowBoundsId(windowId: string): string {
  const replaced = String(windowId ?? "").trim().slice(0, 256).replace(/[^A-Za-z0-9._-]+/g, "-");
  let start = 0;
  let end = replaced.length;
  while (start < end && (replaced[start] === "." || replaced[start] === "_" || replaced[start] === "-")) {
    start += 1;
  }
  while (end > start && (replaced[end - 1] === "." || replaced[end - 1] === "_" || replaced[end - 1] === "-")) {
    end -= 1;
  }
  const cleaned = replaced.slice(start, end).slice(0, 64);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "secondary";
  }
  return cleaned.replace(/\.{2,}/g, "-");
}

export function resolveBoundsFileForWindow(
  userDataDir: string,
  windowId: string,
  isPrimary: boolean
): string {
  if (isPrimary) {
    return resolveWindowBoundsFilePath(userDataDir);
  }
  return path.join(userDataDir, `window-bounds-${sanitizeWindowBoundsId(windowId)}.json`);
}

export function normalizeScopeProjectRoot(projectRoot?: string): string | undefined {
  if (typeof projectRoot !== "string") return undefined;
  const trimmed = projectRoot.trim();
  if (!trimmed) return undefined;
  const normalized = path.normalize(trimmed).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function extractAgentEventScope(payload: unknown): WindowEmitScope | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const candidate = payload as { sessionId?: unknown; cwd?: unknown; projectRoot?: unknown };
  const sessionId =
    typeof candidate.sessionId === "string" && candidate.sessionId.trim()
      ? candidate.sessionId.trim()
      : undefined;
  const projectRoot =
    typeof candidate.projectRoot === "string" && candidate.projectRoot.trim()
      ? candidate.projectRoot.trim()
      : typeof candidate.cwd === "string" && candidate.cwd.trim()
        ? candidate.cwd.trim()
        : undefined;
  return sessionId || projectRoot ? { sessionId, projectRoot } : undefined;
}

export function extractPtyEventScope(payload: unknown): WindowEmitScope | undefined {
  return extractAgentEventScope(payload);
}

export function extractPreviewEventScope(payload: unknown): WindowEmitScope | undefined {
  return extractAgentEventScope(payload);
}

export function matchesWindowScope(record: WindowScopeTarget, scope?: WindowEmitScope): boolean {
  const targetSession = typeof scope?.sessionId === "string" ? scope.sessionId.trim() : "";
  const targetProject = normalizeScopeProjectRoot(scope?.projectRoot);
  if (!targetSession && !targetProject) {
    return true;
  }

  const boundSession = typeof record.sessionId === "string" ? record.sessionId.trim() : "";
  const boundProject = normalizeScopeProjectRoot(record.projectRoot);
  if (boundSession && targetSession && boundSession !== targetSession) return false;
  if (boundProject && targetProject && boundProject !== targetProject) return false;

  if (targetSession) {
    if (boundSession && boundSession === targetSession) return true;
    if (!boundSession && boundProject && targetProject && boundProject === targetProject) return true;
    return !boundSession && !boundProject && record.isPrimary;
  }

  if (targetProject) {
    if (boundProject && boundProject === targetProject) return true;
    return !boundSession && !boundProject && record.isPrimary;
  }

  return record.isPrimary;
}

/**
 * 判定是否启用无焦点后台 E2E 模式（仅在 `isE2e` 为真且设置 `EQUAXIS_E2E_BACKGROUND=1/true` 时启用）。
 */
export function isE2eBackgroundMode(
  isE2e = false,
  env: Record<string, string | undefined> = process.env
): boolean {
  if (!isE2e) return false;
  const raw = env?.EQUAXIS_E2E_BACKGROUND?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function bringManagedWindowToFront(
  win: BrowserWindow | null | undefined,
  isE2e = false,
  background = isE2eBackgroundMode(isE2e)
): void {
  if (!win || win.isDestroyed?.()) return;
  try {
    if (background) {
      // 后台 E2E 模式仅非激活显示，避免调用 restore/moveTop/focus/setAlwaysOnTop 抢夺前台焦点
      if (typeof win.showInactive === "function") {
        win.showInactive();
      } else {
        win.show?.();
      }
      return;
    }
    if (win.isMinimized?.()) win.restore?.();
    win.show?.();
    win.moveTop?.();
    if (process.platform === "win32" && !isE2e) {
      win.setAlwaysOnTop?.(true);
      win.focus?.();
      win.setAlwaysOnTop?.(false);
    } else {
      win.focus?.();
    }
  } catch {
    // catch-ok: window may be torn down asynchronously while focusing
  }
}

export function buildWindowEntryUrl(
  target: WindowEntryTarget,
  params: { sessionId?: string; projectRoot?: string; compact?: boolean }
): string {
  const base =
    target.entryUrl?.trim() ||
    (target.htmlFilePath ? pathToFileURL(target.htmlFilePath).toString() : "http://127.0.0.1/");
  const url = new URL(base);
  if (params.sessionId) url.searchParams.set("session", params.sessionId);
  if (params.projectRoot) url.searchParams.set("project", params.projectRoot);
  if (params.compact) url.searchParams.set("compact", "1");
  return url.toString();
}

export function sendWhenMainFrameReady(win: BrowserWindow, channel: string, payload: unknown): void {
  const wc = win.webContents as unknown as {
    send: (ch: string, arg: unknown) => void;
    isLoadingMainFrame?: () => boolean;
    once?: (ev: string, fn: () => void) => void;
  };
  if (wc?.isLoadingMainFrame?.() && typeof wc.once === "function") {
    wc.once("did-finish-load", () => {
      if (!win.isDestroyed?.()) wc.send(channel, payload);
    });
    return;
  }
  wc?.send(channel, payload);
}
