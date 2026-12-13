import { useEffect, useMemo, useRef } from "react";
import type { DesktopAppAction, DesktopSessionInfo } from "@shared/protocol";
import { getDesktopClient } from "../lib/client";
import { normalizeProjectPathKey } from "../lib/layout-presets";
import { hasVisibleBlockingOverlay } from "../lib/useFocusTrap";
import { useDesktopStore } from "../store/useDesktopStore";

export interface WindowLaunchParams {
  sessionId?: string;
  projectRoot?: string;
  compact: boolean;
}

export interface WindowBootstrapStoreApi {
  cwd: string;
  sessions: DesktopSessionInfo[];
  setSidebarView: (view: "sessions" | "cowork" | "scheduled" | "customize") => void;
  setSidebarOpen: (open: boolean) => void;
  setTopMode: (mode: "chat" | "code") => void;
  setCommandPaletteOpen: (open: boolean) => void;
  requestQuickEntry: () => void;
  openSettingsAt: (tab?: string) => void;
  switchWorkspace: (nextCwd: string) => Promise<void>;
  refreshSessions: () => Promise<unknown>;
  selectSession: (session: DesktopSessionInfo) => Promise<void>;
  createSession: () => Promise<unknown>;
  checkUpdates: () => Promise<unknown>;
}

export interface WindowScopeClientApi {
  windowSetScope?: (input: {
    sessionId?: string;
    projectRoot?: string;
    compact?: boolean;
  }) => Promise<unknown>;
  onAppAction?: (listener: (action: DesktopAppAction) => void) => () => void;
}

export function parseWindowLaunchParams(search: string): WindowLaunchParams {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const rawSession = params.get("session")?.trim();
  const rawProject = params.get("project")?.trim();
  const compactFlag = params.get("compact");
  return {
    ...(rawSession ? { sessionId: rawSession } : {}),
    ...(rawProject ? { projectRoot: rawProject } : {}),
    compact: compactFlag === "1" || compactFlag === "true"
  };
}

async function selectSessionById(
  getState: () => WindowBootstrapStoreApi,
  sessionId: string
): Promise<boolean> {
  const direct = getState().sessions.find((item) => item.id === sessionId);
  if (direct) {
    await getState().selectSession(direct);
    return true;
  }
  await getState().refreshSessions();
  const refreshed = getState().sessions.find((item) => item.id === sessionId);
  if (!refreshed) return false;
  await getState().selectSession(refreshed);
  return true;
}

export async function applyWindowLaunchParams(
  launch: WindowLaunchParams,
  getState: () => WindowBootstrapStoreApi,
  clientApi?: WindowScopeClientApi
): Promise<void> {
  if (!launch.sessionId && !launch.projectRoot && !launch.compact) {
    return;
  }

  const state = getState();
  state.setSidebarView("sessions");
  if (launch.compact) {
    state.setSidebarOpen(false);
  }

  if (
    launch.projectRoot &&
    normalizeProjectPathKey(launch.projectRoot) !== normalizeProjectPathKey(state.cwd)
  ) {
    await state.switchWorkspace(launch.projectRoot);
  }

  if (launch.sessionId) {
    await selectSessionById(getState, launch.sessionId);
  }

  if (typeof clientApi?.windowSetScope === "function") {
    try {
      await clientApi.windowSetScope({
        sessionId: launch.sessionId,
        projectRoot: launch.projectRoot,
        compact: launch.compact
      });
    } catch {
      // catch-ok: window scope sync is a no-op outside multi-window Electron hosts
    }
  }
}

export async function handleWindowAppAction(
  action: DesktopAppAction,
  getState: () => WindowBootstrapStoreApi,
  clientApi?: WindowScopeClientApi
): Promise<void> {
  const state = getState();
  if (action.type === "quick_entry") {
    if (typeof document !== "undefined" && (
      document.querySelector('[data-shortcut-recorder="true"]') ||
      hasVisibleBlockingOverlay(document, '[role="dialog"]:not([data-shortcuts-settings])')
    )) return;
    state.requestQuickEntry();
    return;
  }
  if (action.type === "new_session") {
    state.setSidebarView("sessions");
    await state.createSession();
    return;
  }
  if (action.type === "open_command_palette") {
    state.setCommandPaletteOpen(true);
    return;
  }
  if (action.type === "open_settings") {
    state.openSettingsAt(action.tab || "general");
    return;
  }
  if (action.type === "switch_route") {
    if (action.route === "chat" || action.route === "code") {
      state.setSidebarView("sessions");
      state.setTopMode(action.route);
    } else {
      state.setSidebarView(action.route);
    }
    return;
  }
  if (action.type === "select_session") {
    state.setSidebarView("sessions");
    await selectSessionById(getState, action.sessionId);
    return;
  }
  if (action.type === "check_updates") {
    state.openSettingsAt("system");
    await state.checkUpdates();
    return;
  }
  if (action.type === "export_diagnostics") {
    state.openSettingsAt("system");
    return;
  }
  if (action.type === "open-project") {
    state.setSidebarView("sessions");
    if (normalizeProjectPathKey(action.projectRoot) !== normalizeProjectPathKey(state.cwd)) {
      await state.switchWorkspace(action.projectRoot);
    }
    await state.refreshSessions();
    return;
  }
  if (action.type === "open-session") {
    await applyWindowLaunchParams(
      {
        sessionId: action.sessionId,
        projectRoot: action.projectRoot,
        compact: Boolean(action.compact)
      },
      getState,
      clientApi
    );
    return;
  }
  if (action.type === "teleport-session") {
    state.setSidebarView("sessions");
    state.setTopMode("chat");
    const found = await selectSessionById(getState, action.sessionId);
    if (!found) {
      state.setCommandPaletteOpen(true);
    }
  }
}

export function useWindowBootstrap(): WindowLaunchParams {
  const bootstrapping = useDesktopStore((s) => s.bootstrapping);
  const appliedLaunchRef = useRef(false);

  const launchParams = useMemo<WindowLaunchParams>(() => {
    const search = typeof window !== "undefined" ? window.location?.search ?? "" : "";
    return parseWindowLaunchParams(search);
  }, []);

  useEffect(() => {
    if (bootstrapping || appliedLaunchRef.current) return;
    appliedLaunchRef.current = true;
    const api = getDesktopClient();
    void applyWindowLaunchParams(launchParams, () => useDesktopStore.getState(), api);
  }, [bootstrapping, launchParams]);

  useEffect(() => {
    const api = getDesktopClient();
    if (typeof api.onAppAction !== "function") return;
    return api.onAppAction((action) => {
      void handleWindowAppAction(action, () => useDesktopStore.getState(), api);
    });
  }, []);

  return launchParams;
}
