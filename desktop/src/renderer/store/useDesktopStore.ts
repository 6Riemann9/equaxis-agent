import { create } from "zustand";
import type {
  ModelDescriptor,
  RegisteredProjectItem,
  SessionMetaOverride,
  SshHostEntry
} from "@shared/protocol";
import { getDesktopClient } from "../lib/client";
import {
  pruneSessionCaches,
  touchSessionAccess,
  trimSessionMessages,
  trimSessionToolCards
} from "./session-retention";
import { createGovernanceSlice, DEFAULT_CLIENT_SETTINGS } from "./slices/governance-slice";
import {
  applySettingsToDom,
  BRAND_THEME_STORAGE_KEY,
  buildCodeFontStack,
  createLayoutSlice,
  getTranscriptWidthClass,
  LOCALE_STORAGE_KEY,
  resolveBrandTheme,
  resolveThemePreference,
  THEME_STORAGE_KEY
} from "./slices/layout-slice";
import { createSessionSlice } from "./slices/session-slice";
import type {
  DesktopSliceCreator,
  DesktopState,
  DesktopStoreState,
  NavHistoryEntry,
  RightTab,
  SecondaryPaneId,
  SessionFilter,
  SessionGroupBy,
  TerminalTabItem,
  ThemeMode
} from "./slices/types";
import { createWorkspaceSlice } from "./slices/workspace-slice";

export type {
  DesktopSliceCreator,
  DesktopState,
  DesktopStoreState,
  NavHistoryEntry,
  RightTab,
  SecondaryPaneId,
  SessionFilter,
  SessionGroupBy,
  TerminalTabItem,
  ThemeMode
};

export {
  buildCodeFontStack,
  getTranscriptWidthClass,
  resolveBrandTheme,
  resolveThemePreference
};

// 初始化时将本地主题与字体变量同步到 DOM 根节点
const initialDomVisuals = applySettingsToDom(DEFAULT_CLIENT_SETTINGS);

let initializedOnce = false;

/** 桌面端全局状态 Store：按领域 Slice 组合 Layout、Workspace、Session 与 Governance */
export const useDesktopStore = create<DesktopStoreState>()((set, get, store) => ({
  ...createLayoutSlice(set, get, store),
  ...createWorkspaceSlice(set, get, store),
  ...createSessionSlice(set, get, store),
  ...createGovernanceSlice(set, get, store),

  theme: initialDomVisuals.theme,
  brandTheme: initialDomVisuals.brandTheme,

  bootstrapping: true,
  bootstrap: null,

  initDesktop: async () => {
    if (initializedOnce) return;
    initializedOnce = true;

    const api = getDesktopClient();

    api.onAgentEvent((event) => {
      get().handleAgentEvent(event);
    });

    api.onPreviewEvent((state) => {
      set({ previewState: state });
    });

    if (typeof window !== "undefined") {
      window.addEventListener("equaxis:ws-reconnected", () => {
        const curCwd = get().cwd;
        if (curCwd) {
          void get().refreshGovernance(curCwd);
          void get().refreshGit(curCwd);
          void api
            .sessionsList({ cwd: curCwd })
            .then((sessions) => {
              if (get().cwd === curCwd) {
                set({ sessions });
              }
            })
            .catch(() => undefined);
        }
        const activeId = get().activeSessionId;
        const activePath = get().activeSessionPath;
        if (activeId && activePath) {
          void api
            .sessionsRead({
              sessionPath: activePath,
              permissionMode: get().permissionMode
            })
            .then((detail) => {
              if (get().activeSessionId !== detail.session.id) return;
              set((state) => {
                const bounded = trimSessionToolCards(trimSessionMessages(detail.messages));
                const nextOrder = touchSessionAccess(state.sessionAccessOrder, detail.session.id);
                const pruned = pruneSessionCaches({
                  messagesBySession: {
                    ...state.messagesBySession,
                    [detail.session.id]: bounded
                  },
                  accessOrder: nextOrder,
                  activeSessionId: state.activeSessionId,
                  splitSessionId: state.splitSessionId,
                  streamingSessionIds: state.streamingSessionIds,
                  sessions: state.sessions
                });
                return {
                  messagesBySession: pruned.messagesBySession,
                  sessionAccessOrder: pruned.accessOrder
                };
              });
            })
            .catch(() => undefined);
        }
      });
    }

    try {
      const [bootstrap, models, sessionMeta, sshHosts, serverSettings, registeredProjects] =
        await Promise.all([
          api.getBootstrap(),
          api.modelsList().catch(() => [] as ModelDescriptor[]),
          api.sessionMetaList().catch(() => ({} as Record<string, SessionMetaOverride>)),
          api.sshHostsList().catch(() => [] as SshHostEntry[]),
          api.settingsGet().catch(() => null),
          api.projectsList().catch(() => [] as RegisteredProjectItem[])
        ]);

      const initialCwd = bootstrap.defaultCwd || "";
      const projCfg = initialCwd
        ? await api.projectConfigGet({ projectPath: initialCwd }).catch(() => null)
        : null;
      const projectDefaultModel =
        projCfg?.defaultProvider && projCfg?.defaultModel
          ? { provider: projCfg.defaultProvider, id: projCfg.defaultModel }
          : null;
      const defaultModel =
        projectDefaultModel ??
        (models.length > 0 ? { provider: models[0].provider, id: models[0].id } : null);

      if (serverSettings) {
        const resolved = applySettingsToDom(serverSettings);
        try {
          localStorage.setItem(THEME_STORAGE_KEY, serverSettings.appearance.theme);
          localStorage.setItem(BRAND_THEME_STORAGE_KEY, resolved.brandTheme);
          localStorage.setItem(LOCALE_STORAGE_KEY, serverSettings.appearance.locale);
        } catch {
          // 忽略本地存储异常
        }
        set({
          settings: serverSettings,
          theme: resolved.theme,
          brandTheme: resolved.brandTheme,
          themePreference: serverSettings.appearance.theme,
          locale: serverSettings.appearance.locale
        });
      }

      if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
        const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
        mediaQuery.addEventListener?.("change", () => {
          const cur = get().settings;
          if (cur.appearance.theme === "system") {
            const nextVisuals = applySettingsToDom(cur);
            set({ theme: nextVisuals.theme, brandTheme: nextVisuals.brandTheme });
          }
        });
      }

      set({
        bootstrapping: false,
        bootstrap,
        cwd: initialCwd,
        activeSessionCwd: initialCwd,
        recentWorkspaces: bootstrap.recentWorkspaces ?? (initialCwd ? [initialCwd] : []),
        registeredProjects,
        settingsSelectedProject: registeredProjects[0]?.path ?? (initialCwd || null),
        models,
        projectDefaultModel,
        activeModel: defaultModel,
        sessionMeta: sessionMeta ?? {},
        sshHosts: sshHosts ?? [],
        selectedSshHost: sshHosts?.[0]?.alias ?? null
      });

      if (initialCwd) {
        await get().refreshWorkspace(initialCwd);
      }

      if ((serverSettings ?? get().settings).privacy.checkUpdatesOnStart) {
        void get().checkUpdates().catch(() => undefined);
      }
    } catch (err) {
      set({
        bootstrapping: false,
        permissionNotice: err instanceof Error ? err.message : String(err)
      });
    }
  }
}));
