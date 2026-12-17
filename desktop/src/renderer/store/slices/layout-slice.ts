import {
  COWORK_ENABLED,
  type BrandThemeId,
  type DesktopLayoutPresetsSettings,
  type DesktopSessionInfo,
  type DesktopSettings,
  type ThemePreference,
  type TopNavMode,
  type SidebarView,
  type TranscriptWidthOption,
  type VerbosityMode,
  type WorkspacePaneId
} from "@shared/protocol";
import { buildCodeFontStack, buildTextFontStack } from "../../lib/font-stacks";
import { appendCommandAttachment, MAX_COMPOSER_COMMANDS } from "../../lib/composer-command-attachments";
import { getDesktopClient } from "../../lib/client";
import { translate, type Locale } from "../../lib/i18n";
import { resolveSessionMode } from "../../lib/session-order";
import { isSwarmWorkerSession } from "../../lib/swarm-sessions";
import { listSidebarSessions, readSessionGroupBy, writeSessionGroupBy } from "../../lib/sidebar-projects";
import {
  bindLayoutPresetToProject,
  deleteCustomLayoutPreset,
  findLayoutPresetById,
  mergeLayoutPresetsState,
  readLayoutPresetsFromStorage,
  renameCustomLayoutPreset,
  resetLayoutPresetsState,
  resolveLayoutPresetForProject,
  saveCustomLayoutPreset,
  writeLayoutPresetsToStorage
} from "../../lib/layout-presets";
import {
  clampRatio,
  collectOpenSessionIds,
  collectPanes,
  createDefaultLayout,
  extractSessionPaneId,
  insertPane,
  makeSessionPaneId,
  movePane as moveSplitLayoutPane,
  promoteSessionToPrimary,
  pruneInvalidSessionPanes,
  removePane as removeSplitLayoutPane,
  resetPaneLayout as buildResetPaneLayout,
  setSplitRatio as updateSplitLayoutRatio,
  toggleParentSplitDirection,
  validateAndNormalizeLayout
} from "../../lib/split-layout";
import { persistLastSessionState } from "./last-session-state";
import type {
  DesktopSliceCreator,
  DesktopStoreState,
  LayoutSlice,
  NavHistoryEntry,
  SecondaryPaneId,
  ThemeMode
} from "./types";

const PANE_LAYOUT_STORAGE_KEY = "equaxis.desktop.paneLayout.v1";
const MINIMIZED_PANES_STORAGE_KEY = "equaxis.desktop.minimizedPanes.v1";
const VALID_SECONDARY_PANES = new Set<string>([
  "diff",
  "files",
  "terminal",
  "preview",
  "sidechat",
  "inspector",
  "swarm"
]);

export const THEME_STORAGE_KEY = "equaxis.desktop.theme";
export const BRAND_THEME_STORAGE_KEY = "equaxis.desktop.brandTheme";
export const LOCALE_STORAGE_KEY = "equaxis.desktop.locale";
const VERBOSITY_STORAGE_KEY = "equaxis.desktop.verbosity";

function readInitialPaneLayout() {
  try {
    const raw = localStorage.getItem(PANE_LAYOUT_STORAGE_KEY);
    if (raw) {
      return validateAndNormalizeLayout(JSON.parse(raw), { stripSessionPanes: true });
    }
  } catch {
    // catch-ok: localStorage 不可用或布局 JSON 损坏时回退默认布局
  }
  return createDefaultLayout();
}

export function persistPaneLayout(layout: ReturnType<typeof createDefaultLayout>): void {
  try {
    localStorage.setItem(PANE_LAYOUT_STORAGE_KEY, JSON.stringify(layout));
  } catch {
    // catch-ok: localStorage 不可用或配额超限时静默跳过布局持久化
  }
}

function readInitialMinimizedPanes(openPanes: WorkspacePaneId[]): SecondaryPaneId[] {
  try {
    const raw = localStorage.getItem(MINIMIZED_PANES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<SecondaryPaneId>();
    for (const item of parsed) {
      if (
        typeof item === "string" &&
        VALID_SECONDARY_PANES.has(item) &&
        !openPanes.includes(item as WorkspacePaneId)
      ) {
        seen.add(item as SecondaryPaneId);
      }
    }
    return Array.from(seen);
  } catch {
    return [];
  }
}

export function persistMinimizedPanes(panes: SecondaryPaneId[]): void {
  try {
    localStorage.setItem(MINIMIZED_PANES_STORAGE_KEY, JSON.stringify(panes));
  } catch {
    // catch-ok: localStorage 不可用或配额超限时跳过最小化面板持久化
  }
}

export function readInitialThemePreference(): ThemePreference {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "system" || saved === "light" || saved === "dark") return saved;
  } catch {
    // catch-ok: localStorage 不可用时回退默认深色主题
  }
  return "dark";
}

export function readInitialBrandTheme(): BrandThemeId {
  try {
    const saved = localStorage.getItem(BRAND_THEME_STORAGE_KEY);
    if (saved === "obsidian" || saved === "celadon" || saved === "atelier") return saved;
  } catch {
    // catch-ok: localStorage 不可用时回退默认品牌主题
  }
  return "obsidian";
}

export function readInitialLocale(): Locale {
  try {
    const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === "zh" || saved === "en") return saved;
  } catch {
    // catch-ok: localStorage 不可用时回退默认中文语言
  }
  return "zh";
}

function readInitialVerbosity(): VerbosityMode {
  try {
    const saved = localStorage.getItem(VERBOSITY_STORAGE_KEY);
    if (saved === "normal" || saved === "verbose" || saved === "summary") return saved;
  } catch {
    // catch-ok: localStorage 不可用时回退默认输出详细度
  }
  return "normal";
}

const TRANSCRIPT_SIZE_VALUES = {
  small: "13px",
  medium: "14.5px",
  large: "16px"
} as const;

export { buildCodeFontStack };

/** 返回对话流内容区对应的宽度 Tailwind 类名 */
export function getTranscriptWidthClass(width: TranscriptWidthOption | undefined): string {
  if (width === "full") return "max-w-none";
  if (width === "wide") return "max-w-[980px]";
  return "max-w-[740px]";
}

/** 解析主题偏好（含跟随系统深浅色判定） */
export function resolveThemePreference(pref: ThemePreference): ThemeMode {
  if (pref === "light" || pref === "dark") return pref;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "dark";
}

/** 根据明暗模式解析最终品牌配色主题 */
export function resolveBrandTheme(
  appearance: DesktopSettings["appearance"],
  resolvedTheme: ThemeMode
): BrandThemeId {
  if (resolvedTheme === "dark") return "obsidian";
  return appearance.brandTheme === "atelier" ? "atelier" : "celadon";
}

function applyThemeToDom(theme: ThemeMode, brandTheme: BrandThemeId) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.classList.remove("dark", "light");
  root.classList.add(theme);
  root.dataset.brand = brandTheme;
  root.style.backgroundColor = "var(--bg-canvas)";
}

function applyLocaleToDom(locale: Locale) {
  if (typeof document === "undefined") return;
  document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
}

/** 将桌面设置中的主题、字体、动效与语言应用到 DOM 根节点 */
export function applySettingsToDom(settings: DesktopSettings): {
  theme: ThemeMode;
  brandTheme: BrandThemeId;
} {
  const resolved = resolveThemePreference(settings.appearance.theme);
  const brandTheme = resolveBrandTheme(settings.appearance, resolved);
  applyThemeToDom(resolved, brandTheme);
  applyLocaleToDom(settings.appearance.locale);
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.dataset.accent = settings.appearance.accentColor || "teal";
    root.dataset.motion = settings.appearance.motion || "system";
    root.style.setProperty(
      "--font-ui",
      buildTextFontStack(settings.appearance.interfaceFont)
    );
    root.style.setProperty(
      "--font-response",
      buildTextFontStack(settings.appearance.responseFont)
    );
    root.style.setProperty("--font-code", buildCodeFontStack(settings.code.codeFont));
    root.style.setProperty(
      "--font-transcript-size",
      TRANSCRIPT_SIZE_VALUES[settings.appearance.transcriptTextSize] ?? "14.5px"
    );
    const codePx = Math.max(11, Math.min(18, Math.round(settings.code.codeFontSize || 13)));
    root.style.setProperty("--font-code-size", `${codePx}px`);
  }
  return { theme: resolved, brandTheme };
}

/** 创建桌面布局、主题、导航历史与弹窗 UI 状态 Slice */
export const createLayoutSlice: DesktopSliceCreator<LayoutSlice> = (set, get) => {
  const initialThemePref = readInitialThemePreference();
  const initialBrandPref = readInitialBrandTheme();
  const initialLocale = readInitialLocale();
  const initialTheme = resolveThemePreference(initialThemePref);
  const initialBrandTheme = resolveBrandTheme(
    {
      theme: initialThemePref,
      brandTheme: initialBrandPref,
      accentColor: "teal",
      locale: initialLocale,
      interfaceFont: "sans",
      responseFont: "sans",
      transcriptTextSize: "medium",
      motion: "system"
    },
    initialTheme
  );
  const initialVerbosity = readInitialVerbosity();
  const initialPaneLayout = readInitialPaneLayout();
  const initialOpenPanes = collectPanes(initialPaneLayout);
  const initialMinimizedPanes = readInitialMinimizedPanes(initialOpenPanes);
  const initialPresetsState = readLayoutPresetsFromStorage();

  const snapshotPresetsState = (): DesktopLayoutPresetsSettings => ({
    customPresets: get().customLayoutPresets,
    projectBindings: get().projectLayoutBindings,
    activePresetId: get().activeLayoutPresetId ?? ""
  });

  const commitPresetsState = (
    nextPresets: DesktopLayoutPresetsSettings,
    persistRemote = true
  ) => {
    writeLayoutPresetsToStorage(nextPresets);
    set({
      customLayoutPresets: nextPresets.customPresets,
      projectLayoutBindings: nextPresets.projectBindings,
      activeLayoutPresetId: nextPresets.activePresetId || null
    });
    if (persistRemote) {
      void get().updateSettings({ layoutPresets: nextPresets });
    }
  };

  const applyTopModeChange = (
    nextMode: TopNavMode,
    nextSidebarView: SidebarView,
    computeNav: (
      state: DesktopStoreState
    ) => { navHistory?: NavHistoryEntry[]; navHistoryIndex: number }
  ) => {
    let targetToLoad: DesktopSessionInfo | null = null;
    set((state) => {
      if (state.topMode === nextMode && state.sidebarView === nextSidebarView) {
        return state;
      }
      const navPatch = computeNav(state);
      if (nextMode === state.topMode) {
        return {
          sidebarView: nextSidebarView,
          ...navPatch
        };
      }
      const nextLastActive = { ...state.lastActiveSessionByMode };
      const sessionList = state.sessions ?? [];
      const metaMap = state.sessionMeta ?? {};
      if (
        state.activeSessionId &&
        resolveSessionMode(state.activeSessionId, metaMap) === state.topMode
      ) {
        nextLastActive[state.topMode] = state.activeSessionId;
      }
      const candidates = listSidebarSessions(
        sessionList, metaMap, nextMode, state.registeredProjects
      ).filter((s) => !isSwarmWorkerSession(s) && !metaMap[s.id]?.archived);
      const preferredId = nextLastActive[nextMode];
      const preferred = preferredId ? candidates.find((s) => s.id === preferredId) : undefined;
      const latest =
        candidates.length > 0
          ? [...candidates].sort(
              (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
            )[0]
          : undefined;
      const target = preferred ?? latest ?? null;
      if (target) {
        nextLastActive[nextMode] = target.id;
        targetToLoad = target;
      }
      const validIds = new Set(sessionList.filter((s) => !metaMap[s.id]?.archived).map((s) => s.id));
      const nextChatPaneLayout =
        sessionList.length > 0
          ? pruneInvalidSessionPanes(state.chatPaneLayout, validIds)
          : state.chatPaneLayout;
      return {
        topMode: nextMode,
        sidebarView: nextSidebarView,
        lastActiveSessionByMode: nextLastActive,
        activeSessionId: target ? target.id : null,
        activeSessionPath: target ? target.path : null,
        activeSessionCwd: target ? target.cwd || state.cwd : state.cwd,
        // Session drafts stay in their own caches when the other mode has no open chat.
        ...(!target && state.activeSessionId ? { composerDraft: "", composerAttachments: [] } : {}),
        splitSessionId: null,
        splitCompareSide: "right",
        maximizedPane: null,
        chatMaximizedPane: null,
        ...(nextChatPaneLayout !== state.chatPaneLayout ? { chatPaneLayout: nextChatPaneLayout } : {}),
        ...navPatch
      };
    });
    if (targetToLoad && typeof get().selectSession === "function") {
      void get()
        .selectSession(targetToLoad, nextMode === "chat" ? { keepWorkspace: true } : undefined)
        .catch(() => undefined);
    }
    const postModeState = get();
    persistLastSessionState({
      topMode: postModeState.topMode,
      activeSessionId: postModeState.activeSessionId,
      lastActiveSessionByMode: postModeState.lastActiveSessionByMode
    });
  };

  return {
    topMode: "code",
    sidebarView: "sessions",
    taskCenterSection: "scheduled",
    observabilitySection: "traces",
    lastActiveSessionByMode: { chat: null, code: null },
    navHistory: [{ topMode: "code", sidebarView: "sessions" }],
    navHistoryIndex: 0,
    sidebarOpen: true,
    sidebarWidth: 240,
    projectModalOpen: false,
    setProjectModalOpen: (projectModalOpen) => set({ projectModalOpen }),
    quickEntryPending: false,
    requestQuickEntry: () => {
      const state = get();
      // Leave unfinished settings, project pickers and other dialogs intact.
      if (state.projectModalOpen || (state.settingsOpen && state.settingsActiveTab !== "shortcuts")) return;
      state.setSidebarView("sessions");
      if (state.topMode === "code") {
        if (!state.openPanes.includes("chat")) state.openPane("chat");
        if (state.maximizedPane && state.maximizedPane !== "chat") state.setMaximizedPane(null);
      } else if (state.chatMaximizedPane && state.chatMaximizedPane !== "chat") {
        state.setChatMaximizedPane(null);
      }
      set({ settingsOpen: false, quickEntryPending: true });
    },
    insertCommandInChat: (name) => {
      // Resolve the destination session before reading its draft attachments.
      const before = get();
      if (before.topMode === "chat") {
        before.setSidebarView("sessions");
        if (before.chatMaximizedPane && before.chatMaximizedPane !== "chat") {
          before.setChatMaximizedPane(null);
        }
      } else {
        before.setTopMode("code");
        before.openPane("chat");
      }
      const state = get();
      if (state.maximizedPane && state.maximizedPane !== "chat") {
        state.setMaximizedPane(null);
      }
      const next = appendCommandAttachment(state.composerAttachments, name);
      if (next !== state.composerAttachments) {
        state.setComposerAttachments(next);
      } else if (!next.some((item) => item.kind === "command" && item.name.toLowerCase() === name.toLowerCase())) {
        const full = next.filter((item) => item.kind === "command").length >= MAX_COMPOSER_COMMANDS;
        state.reportGlobalError(full
          ? translate(state.locale, "ccs.composer.commandLimit", { count: MAX_COMPOSER_COMMANDS })
          : translate(state.locale, "ccs.composer.invalidCommand", { name }));
      }
      set({ settingsOpen: false, quickEntryPending: true });
    },
    settingsOpen: false,
    settingsActiveTab: "general",
    settingsSelectedProject: null,
    commandPaletteOpen: false,
    shortcutCheatsheetOpen: false,
    sessionFilter: "active",
    sessionGroupBy: readSessionGroupBy(),

    theme: initialTheme,
    brandTheme: initialBrandTheme,
    themePreference: initialThemePref,
    locale: initialLocale,
    verbosity: initialVerbosity,

    paneLayout: initialPaneLayout,
    openPanes: initialOpenPanes,
    minimizedPanes: initialMinimizedPanes,
    maximizedPane: null,
    chatPaneLayout: createDefaultLayout(),
    chatMaximizedPane: null,
    splitCompareRatio: 0.5,
    splitCompareSide: "right",
    customLayoutPresets: initialPresetsState.customPresets,
    projectLayoutBindings: initialPresetsState.projectBindings,
    activeLayoutPresetId: initialPresetsState.activePresetId || null,

    rightPanelOpen: true,
    rightPanelWidth: 370,
    rightTab: "diff",
    terminalOpen: false,
    terminalHeight: 240,

    setTopMode: (topMode: TopNavMode) => {
      applyTopModeChange(topMode, "sessions", (state) => {
        const base = state.navHistory.slice(0, state.navHistoryIndex + 1);
        const nextEntry: NavHistoryEntry = { topMode, sidebarView: "sessions" };
        return {
          navHistory: [...base, nextEntry].slice(-30),
          navHistoryIndex: Math.min(base.length, 29)
        };
      });
    },

    setSidebarView: (requestedSidebarView: SidebarView, section = "scheduled") => {
      const sidebarView: SidebarView =
        !COWORK_ENABLED && requestedSidebarView === "cowork" ? "sessions" : requestedSidebarView;
      set((state) => {
        // Preserve the existing scheduled-task deep links and command palette shortcut.
        const sectionPatch = sidebarView === "scheduled" ? { taskCenterSection: section } : {};
        if (state.sidebarView === sidebarView) return sectionPatch;
        const base = state.navHistory.slice(0, state.navHistoryIndex + 1);
        const nextEntry: NavHistoryEntry = { topMode: state.topMode, sidebarView };
        return {
          sidebarView,
          ...sectionPatch,
          navHistory: [...base, nextEntry].slice(-30),
          navHistoryIndex: Math.min(base.length, 29)
        };
      });
    },

    setObservabilitySection: (observabilitySection) => set({ observabilitySection }),

    navigateBack: () => {
      const cur = get();
      if (cur.navHistoryIndex <= 0) return;
      const nextIdx = cur.navHistoryIndex - 1;
      const entry = cur.navHistory[nextIdx];
      if (!entry) return;
      applyTopModeChange(entry.topMode, entry.sidebarView, () => ({
        navHistoryIndex: nextIdx
      }));
    },

    navigateForward: () => {
      const cur = get();
      if (cur.navHistoryIndex >= cur.navHistory.length - 1) return;
      const nextIdx = cur.navHistoryIndex + 1;
      const entry = cur.navHistory[nextIdx];
      if (!entry) return;
      applyTopModeChange(entry.topMode, entry.sidebarView, () => ({
        navHistoryIndex: nextIdx
      }));
    },

    setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
    setSidebarWidth: (sidebarWidth) =>
      set({ sidebarWidth: Math.max(216, Math.min(420, Math.round(sidebarWidth))) }),
    setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
    setSettingsActiveTab: (settingsActiveTab) => set({ settingsActiveTab }),
    setSettingsSelectedProject: (settingsSelectedProject) => set({ settingsSelectedProject }),
    openSettingsAt: (tab) =>
      set((state) => ({
        settingsOpen: true,
        settingsActiveTab: tab ?? state.settingsActiveTab
      })),
    openProjectSettings: (projectPath) =>
      set({
        settingsOpen: true,
        settingsActiveTab: "projects",
        settingsSelectedProject: projectPath
      }),
    setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),
    setShortcutCheatsheetOpen: (shortcutCheatsheetOpen) => set({ shortcutCheatsheetOpen }),
    setSessionFilter: (sessionFilter) => set({ sessionFilter }),
    setSessionGroupBy: (sessionGroupBy) => {
      writeSessionGroupBy(sessionGroupBy);
      set({ sessionGroupBy });
    },

    setTheme: (theme) => {
      void get().updateSettings({ appearance: { theme } });
    },

    setBrandTheme: (brandTheme) => {
      const theme: ThemePreference = brandTheme === "obsidian" ? "dark" : "light";
      void get().updateSettings({ appearance: { brandTheme, theme } });
    },

    toggleTheme: () => {
      const order: BrandThemeId[] = ["obsidian", "celadon", "atelier"];
      const idx = order.indexOf(get().brandTheme);
      const next = order[(idx + 1) % order.length];
      get().setBrandTheme(next);
    },

    setLocale: (locale) => {
      void get().updateSettings({ appearance: { locale } });
    },

    toggleLocale: () => {
      const next: Locale = get().locale === "zh" ? "en" : "zh";
      void get().updateSettings({ appearance: { locale: next } });
    },

    setVerbosity: (verbosity) => {
      try {
        localStorage.setItem(VERBOSITY_STORAGE_KEY, verbosity);
      } catch {
        // catch-ok: localStorage 不可用或配额超限时跳过 verbosity 持久化
      }
      set({ verbosity });
    },

    cycleVerbosity: () => {
      const order: VerbosityMode[] = ["normal", "verbose", "summary"];
      const idx = order.indexOf(get().verbosity);
      get().setVerbosity(order[(idx + 1) % order.length]);
    },

    togglePane: (pane) => {
      const isCurrentlyOpen = get().openPanes.includes(pane);
      if (isCurrentlyOpen) {
        get().closePane(pane);
      } else {
        get().openPane(pane);
      }
    },

    openPane: (pane, opts) => {
      let shouldAddTerminal = false;
      let shouldRefreshGit = false;

      set((state) => {
        if (pane === "terminal" && state.terminalTabs.length === 0) {
          shouldAddTerminal = true;
        }
        if (pane === "diff" && !state.gitDiff && state.cwd) {
          shouldRefreshGit = true;
        }
        const nextMinimized = state.minimizedPanes.filter((p) => p !== pane);
        if (nextMinimized.length !== state.minimizedPanes.length) {
          persistMinimizedPanes(nextMinimized);
        }
        const nextLayout = insertPane(state.paneLayout, pane, opts);
        if (nextLayout !== state.paneLayout) {
          persistPaneLayout(nextLayout);
        }
        return {
          paneLayout: nextLayout,
          openPanes: collectPanes(nextLayout),
          minimizedPanes: nextMinimized,
          maximizedPane:
            state.maximizedPane && state.maximizedPane !== pane ? null : state.maximizedPane
        };
      });

      if (shouldAddTerminal) {
        get().addTerminalTab();
      }
      if (shouldRefreshGit) {
        void get().refreshGit();
      }
    },

    closePane: (pane) => {
      const tabsToKill = pane === "terminal" ? [...get().terminalTabs] : [];
      const closedSessionId = extractSessionPaneId(pane);
      let promotedSession: DesktopSessionInfo | null = null;
      set((state) => {
        const promoted =
          pane === "chat"
            ? promoteSessionToPrimary(state.paneLayout, "chat")
            : { layout: removeSplitLayoutPane(state.paneLayout, pane), promotedSessionId: null };
        const nextLayout = promoted.layout;
        const promotedId = promoted.promotedSessionId;
        persistPaneLayout(nextLayout);
        const nextMinimized = state.minimizedPanes.filter((p) => p !== pane);
        if (nextMinimized.length !== state.minimizedPanes.length) {
          persistMinimizedPanes(nextMinimized);
        }
        const remainingSessionIds = collectOpenSessionIds(nextLayout);
        const targetSession = promotedId
          ? (state.sessions ?? []).find((s) => s.id === promotedId) ?? null
          : null;
        if (targetSession) {
          promotedSession = targetSession;
        }
        const promotedLeaf = promotedId ? makeSessionPaneId(promotedId) : null;
        const shouldClearMax =
          state.maximizedPane === pane || (promotedLeaf !== null && state.maximizedPane === promotedLeaf);
        return {
          paneLayout: nextLayout,
          openPanes: collectPanes(nextLayout),
          minimizedPanes: nextMinimized,
          maximizedPane: shouldClearMax ? null : state.maximizedPane,
          ...(promotedId
            ? {
                activeSessionId: promotedId,
                activeSessionPath: targetSession?.path ?? state.activeSessionPath,
                activeSessionCwd: targetSession?.cwd || state.cwd,
                lastActiveSessionByMode: {
                  ...state.lastActiveSessionByMode,
                  [state.topMode]: promotedId
                },
                ...(state.splitSessionId === promotedId
                  ? { splitSessionId: remainingSessionIds[0] ?? null }
                  : {})
              }
            : closedSessionId && state.splitSessionId === closedSessionId
              ? { splitSessionId: remainingSessionIds[0] ?? null }
              : {}),
          ...(pane === "terminal"
            ? { terminalTabs: [], activeTerminalTabId: null, terminalOpen: false }
            : {})
        };
      });
      if (promotedSession && typeof get().selectSession === "function") {
        void get()
          .selectSession(promotedSession, { keepWorkspace: true })
          .catch(() => undefined);
      }
      if (tabsToKill.length > 0) {
        const api = getDesktopClient();
        for (const tab of tabsToKill) {
          if (tab.ptyId) {
            void api.ptyKill({ id: tab.ptyId }).catch(() => undefined);
          }
        }
      }
    },

    minimizePane: (pane) => {
      set((state) => {
        const nextLayout = removeSplitLayoutPane(state.paneLayout, pane);
        persistPaneLayout(nextLayout);
        const nextMinimized = state.minimizedPanes.includes(pane)
          ? state.minimizedPanes
          : [...state.minimizedPanes, pane];
        persistMinimizedPanes(nextMinimized);
        return {
          paneLayout: nextLayout,
          openPanes: collectPanes(nextLayout),
          minimizedPanes: nextMinimized,
          maximizedPane: state.maximizedPane === pane ? null : state.maximizedPane
        };
      });
    },

    restoreMinimizedPane: (pane) => {
      get().openPane(pane);
    },

    movePane: (sourcePane, targetPane, zone) => {
      set((state) => {
        const nextLayout = moveSplitLayoutPane(state.paneLayout, sourcePane, targetPane, zone);
        if (nextLayout === state.paneLayout) return state;
        persistPaneLayout(nextLayout);
        return {
          paneLayout: nextLayout,
          openPanes: collectPanes(nextLayout)
        };
      });
    },

    setSplitRatio: (splitId, ratio, persist = false) => {
      set((state) => {
        const nextLayout = updateSplitLayoutRatio(state.paneLayout, splitId, ratio);
        if (nextLayout === state.paneLayout) return state;
        if (persist) {
          persistPaneLayout(nextLayout);
        }
        return {
          paneLayout: nextLayout
        };
      });
    },

    commitPaneLayout: () => {
      persistPaneLayout(get().paneLayout);
    },

    togglePaneSplitDirection: (pane) => {
      set((state) => {
        const nextLayout = toggleParentSplitDirection(state.paneLayout, pane);
        if (nextLayout === state.paneLayout) return state;
        persistPaneLayout(nextLayout);
        return {
          paneLayout: nextLayout,
          openPanes: collectPanes(nextLayout)
        };
      });
    },

    resetPaneLayout: () => {
      set((state) => {
        const panesWithChat: WorkspacePaneId[] = state.openPanes.includes("chat")
          ? state.openPanes
          : ["chat", ...state.openPanes];
        const nextLayout = buildResetPaneLayout(panesWithChat);
        persistPaneLayout(nextLayout);
        return {
          paneLayout: nextLayout,
          openPanes: collectPanes(nextLayout),
          maximizedPane: null
        };
      });
    },

    setSplitCompareRatio: (ratio) => set({ splitCompareRatio: clampRatio(ratio, 0.2, 0.8) }),

    setSplitCompareSide: (splitCompareSide) => set({ splitCompareSide }),

    setMaximizedPane: (maximizedPane) => set({ maximizedPane }),

    moveChatPane: (sourcePane, targetPane, zone) => {
      set((state) => {
        const nextLayout = moveSplitLayoutPane(state.chatPaneLayout, sourcePane, targetPane, zone);
        if (nextLayout === state.chatPaneLayout) return state;
        return { chatPaneLayout: nextLayout };
      });
    },

    closeChatPane: (pane) => {
      const closedSessionId = extractSessionPaneId(pane);
      let promotedSession: DesktopSessionInfo | null = null;
      set((state) => {
        const promoted =
          pane === "chat"
            ? promoteSessionToPrimary(state.chatPaneLayout, "chat")
            : { layout: removeSplitLayoutPane(state.chatPaneLayout, pane), promotedSessionId: null };
        const nextLayout = promoted.layout;
        const promotedId = promoted.promotedSessionId;
        const remainingSessionIds = collectOpenSessionIds(nextLayout);
        const targetSession = promotedId
          ? (state.sessions ?? []).find((s) => s.id === promotedId) ?? null
          : null;
        if (targetSession) {
          promotedSession = targetSession;
        }
        const promotedLeaf = promotedId ? makeSessionPaneId(promotedId) : null;
        const shouldClearMax =
          state.chatMaximizedPane === pane ||
          (promotedLeaf !== null && state.chatMaximizedPane === promotedLeaf);
        return {
          chatPaneLayout: nextLayout,
          chatMaximizedPane: shouldClearMax ? null : state.chatMaximizedPane,
          ...(promotedId
            ? {
                activeSessionId: promotedId,
                activeSessionPath: targetSession?.path ?? state.activeSessionPath,
                activeSessionCwd: targetSession?.cwd || state.cwd,
                lastActiveSessionByMode: {
                  ...state.lastActiveSessionByMode,
                  chat: promotedId
                },
                ...(state.splitSessionId === promotedId
                  ? { splitSessionId: remainingSessionIds[0] ?? null }
                  : {})
              }
            : closedSessionId && state.splitSessionId === closedSessionId
              ? { splitSessionId: remainingSessionIds[0] ?? null }
              : {})
        };
      });
      if (promotedSession && typeof get().selectSession === "function") {
        void get()
          .selectSession(promotedSession, { keepWorkspace: true })
          .catch(() => undefined);
      }
    },

    setChatSplitRatio: (splitId, ratio) => {
      set((state) => {
        const nextLayout = updateSplitLayoutRatio(state.chatPaneLayout, splitId, ratio);
        if (nextLayout === state.chatPaneLayout) return state;
        return { chatPaneLayout: nextLayout };
      });
    },

    toggleChatPaneSplitDirection: (pane) => {
      set((state) => {
        const nextLayout = toggleParentSplitDirection(state.chatPaneLayout, pane);
        if (nextLayout === state.chatPaneLayout) return state;
        return { chatPaneLayout: nextLayout };
      });
    },

    setChatMaximizedPane: (chatMaximizedPane) => set({ chatMaximizedPane }),

    syncLayoutPresetsFromSettings: (settingsPresets) => {
      if (!settingsPresets) return;
      const merged = mergeLayoutPresetsState(snapshotPresetsState(), settingsPresets);
      writeLayoutPresetsToStorage(merged);
      set({
        customLayoutPresets: merged.customPresets,
        projectLayoutBindings: merged.projectBindings,
        activeLayoutPresetId: merged.activePresetId || null
      });
    },

    applyLayoutPreset: (presetId, opts) => {
      const currentPresets = snapshotPresetsState();
      const target = findLayoutPresetById(currentPresets, presetId);
      if (!target) return false;

      const prevOpen = get().openPanes;
      const sessions = get().sessions ?? [];
      const metaMap = get().sessionMeta ?? {};
      const validIds = new Set(sessions.filter((s) => !metaMap[s.id]?.archived).map((s) => s.id));
      const normalized = validateAndNormalizeLayout(target.layout, {
        stripSessionPanes: sessions.length === 0
      });
      const nextLayout =
        sessions.length > 0 ? pruneInvalidSessionPanes(normalized, validIds) : normalized;
      const nextOpen = collectPanes(nextLayout);
      const remainingSessionIds = collectOpenSessionIds(nextLayout);
      const prevSplit = get().splitSessionId;
      const nextSplit =
        prevSplit && remainingSessionIds.includes(prevSplit)
          ? prevSplit
          : remainingSessionIds[0] ?? null;
      const nextMinimized = (target.minimizedPanes ?? []).filter(
        (p): p is SecondaryPaneId => !nextOpen.includes(p)
      );
      const hadTerminal = prevOpen.includes("terminal") || get().minimizedPanes.includes("terminal");
      const hasTerminal = nextOpen.includes("terminal");
      const tabsToKill =
        hadTerminal && !hasTerminal && !nextMinimized.includes("terminal")
          ? [...get().terminalTabs]
          : [];
      const shouldAddTerminal = hasTerminal && get().terminalTabs.length === 0;
      const shouldRefreshGit = nextOpen.includes("diff") && !get().gitDiff && Boolean(get().cwd);

      persistPaneLayout(nextLayout);
      persistMinimizedPanes(nextMinimized);

      const nextPresets: DesktopLayoutPresetsSettings = {
        ...currentPresets,
        activePresetId: target.id
      };
      writeLayoutPresetsToStorage(nextPresets);

      set({
        paneLayout: nextLayout,
        openPanes: nextOpen,
        minimizedPanes: nextMinimized,
        maximizedPane: null,
        chatMaximizedPane: null,
        splitSessionId: nextSplit,
        activeLayoutPresetId: target.id,
        ...(tabsToKill.length > 0
          ? { terminalTabs: [], activeTerminalTabId: null, terminalOpen: false }
          : {})
      });

      if (tabsToKill.length > 0) {
        const api = getDesktopClient();
        for (const tab of tabsToKill) {
          if (tab.ptyId) {
            void api.ptyKill({ id: tab.ptyId }).catch(() => undefined);
          }
        }
      }
      if (shouldAddTerminal) {
        get().addTerminalTab();
      }
      if (shouldRefreshGit) {
        void get().refreshGit();
      }
      if (!opts?.skipPersist) {
        void get().updateSettings({ layoutPresets: nextPresets });
      }
      return true;
    },

    saveLayoutPreset: (name, presetId) => {
      const saved = saveCustomLayoutPreset(snapshotPresetsState(), {
        name,
        layout: get().paneLayout,
        minimizedPanes: get().minimizedPanes,
        presetId
      });
      if (!saved) return null;
      commitPresetsState(saved.state, true);
      return saved.preset;
    },

    renameLayoutPreset: (presetId, name) => {
      const next = renameCustomLayoutPreset(snapshotPresetsState(), presetId, name);
      if (!next) return false;
      commitPresetsState(next, true);
      return true;
    },

    deleteLayoutPreset: (presetId) => {
      const next = deleteCustomLayoutPreset(snapshotPresetsState(), presetId);
      commitPresetsState(next, true);
    },

    bindProjectLayoutPreset: (projectPath, presetId) => {
      const next = bindLayoutPresetToProject(snapshotPresetsState(), projectPath, presetId);
      commitPresetsState(next, true);
    },

    applyProjectBoundLayoutPreset: (projectPath) => {
      const bound = resolveLayoutPresetForProject(snapshotPresetsState(), projectPath);
      if (!bound) return false;
      return get().applyLayoutPreset(bound.id, { skipPersist: true });
    },

    resetWorkspaceLayoutPresets: (opts) => {
      const next = resetLayoutPresetsState(snapshotPresetsState(), opts);
      commitPresetsState(next, true);
      get().applyLayoutPreset("focus-chat", { skipPersist: true });
    },

    setRightPanelOpen: (rightPanelOpen) => set({ rightPanelOpen }),
    setRightPanelWidth: (rightPanelWidth) =>
      set({ rightPanelWidth: Math.max(320, Math.min(780, rightPanelWidth)) }),
    setRightTab: (rightTab) => set({ rightTab, rightPanelOpen: true }),
    setTerminalOpen: (terminalOpen) => {
      const tabs = get().terminalTabs;
      set({ terminalOpen });
      if (terminalOpen && tabs.length === 0) {
        get().addTerminalTab();
      }
    },
    setTerminalHeight: (terminalHeight) =>
      set({ terminalHeight: Math.max(150, Math.min(520, terminalHeight)) })
  };
};
