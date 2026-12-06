import { create } from "zustand";
import type {
  ModelDescriptor,
  PermissionMode,
  RegisteredProjectItem,
  SessionMetaOverride,
  SshHostEntry
} from "@shared/protocol";
import { getDesktopClient } from "../lib/client";
import { resolveEffectiveProjectDefault } from "../lib/model-identity";
import { resolveEffectiveDefaultPermissionMode } from "../lib/permission-defaults";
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
import { createSwarmSlice } from "./slices/swarm-slice";
import { createTodosSlice } from "./slices/todos-slice";
import type {
  DesktopSliceCreator,
  DesktopState,
  DesktopStoreState,
  NavHistoryEntry,
  RightTab,
  SecondaryPaneId,
  SessionFilter,
  SessionGroupBy,
  SwarmSlice,
  TerminalTabItem,
  ThemeMode,
  TodosSlice,
  UpdateSessionTaskInput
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
  SwarmSlice,
  TerminalTabItem,
  ThemeMode,
  TodosSlice,
  UpdateSessionTaskInput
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
let initInFlight: Promise<void> | null = null;
let listenersBound = false;

/** 桌面端全局状态 Store：按领域 Slice 组合 Layout、Workspace、Session、Governance、Todos 与 Swarm */
export const useDesktopStore = create<DesktopStoreState>()((set, get, store) => ({
  ...createLayoutSlice(set, get, store),
  ...createWorkspaceSlice(set, get, store),
  ...createSessionSlice(set, get, store),
  ...createGovernanceSlice(set, get, store),
  ...createTodosSlice(set, get, store),
  ...createSwarmSlice(set, get, store),

  theme: initialDomVisuals.theme,
  brandTheme: initialDomVisuals.brandTheme,

  bootstrapping: true,
  bootstrap: null,
  bootstrapError: null,
  globalErrorBanner: null,

  reportGlobalError: (msg) => {
    const clean = typeof msg === "string" ? msg.trim() : String(msg ?? "").trim();
    if (!clean) return;
    const bounded = clean.length > 500 ? `${clean.slice(0, 497)}...` : clean;
    set({ globalErrorBanner: bounded });
  },

  dismissGlobalError: () => {
    set({ globalErrorBanner: null });
  },

  retryBootstrap: async () => {
    if (initInFlight) {
      await initInFlight;
    }
    initializedOnce = false;
    set({
      bootstrapping: true,
      bootstrapError: null
    });
    await get().initDesktop();
  },

  initDesktop: async () => {
    if (initInFlight) return initInFlight;
    if (initializedOnce) return;
    initializedOnce = true;
    set({ bootstrapping: true, bootstrapError: null });

    const run = (async () => {
      try {
        const api = getDesktopClient();

        if (!listenersBound) {
          api.onAgentEvent((event) => {
            if (event.sessionId === "__desktop_main__" && event.type === "system_notice") {
              get().reportGlobalError(event.message);
              return;
            }
            get().handleAgentEvent(event);
          });

          api.onPreviewEvent((state) => {
            set({ previewState: state });
          });

          if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
            window.addEventListener("equaxis:ws-reconnected", () => {
              const curCwd = get().cwd;
              if (curCwd) {
                void get().refreshGovernance(curCwd);
                void get().refreshGit(curCwd);
              }
              // WS 重连后全量同步跨项目会话列表与各项目统计信息
              void get().refreshSessions();
              void get().refreshProjects();
              const activeId = get().activeSessionId;
              const activePath = get().activeSessionPath;
              if (activeId) {
                void get().loadSessionTasks?.(activeId, curCwd || undefined);
              }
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
                      const nextOrder = touchSessionAccess(
                        state.sessionAccessOrder,
                        detail.session.id
                      );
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
          listenersBound = true;
        }

        const [bootstrap, models, sessionMeta, sshHosts, serverSettings, registeredProjects] =
          await Promise.all([
            api.getBootstrap(),
            api.modelsList().catch(() => [] as ModelDescriptor[]),
            api.sessionMetaList().catch(() => ({} as Record<string, SessionMetaOverride>)),
            api.sshHostsList().catch(() => [] as SshHostEntry[]),
            api.settingsGet().catch(() => null),
            api.projectsList().catch(() => [] as RegisteredProjectItem[])
          ]);

        if (!bootstrap || typeof bootstrap !== "object") {
          throw new Error("Bootstrap payload is empty or invalid");
        }

        const initialCwd = bootstrap.defaultCwd || "";
        const effectiveSettings = serverSettings ?? get().settings;
        const projCfg = initialCwd
          ? await api.projectConfigGet({ projectPath: initialCwd }).catch(() => null)
          : null;
        const projectDefaultModel = resolveEffectiveProjectDefault(projCfg);
        const defaultModel =
          projectDefaultModel ??
          (models.length > 0 ? { provider: models[0].provider, id: models[0].id } : null);
        const projectDefaultPermissionMode: PermissionMode | null =
          projCfg?.defaultPermissionMode || null;
        const initialPermissionMode = resolveEffectiveDefaultPermissionMode({
          projectDefaultPermissionMode,
          globalDefaultPermissionMode: effectiveSettings.code.defaultPermissionMode,
          sandboxed: Boolean(bootstrap.sandboxed),
          allowBypassInSandbox: effectiveSettings.code.allowBypassInSandbox
        });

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
          bootstrapError: null,
          bootstrap,
          cwd: initialCwd,
          activeSessionCwd: initialCwd,
          recentWorkspaces: bootstrap.recentWorkspaces ?? (initialCwd ? [initialCwd] : []),
          registeredProjects,
          settingsSelectedProject: registeredProjects[0]?.path ?? (initialCwd || null),
          models,
          projectDefaultModel,
          projectDefaultPermissionMode,
          permissionMode: initialPermissionMode,
          activeModel: defaultModel,
          sessionMeta: sessionMeta ?? {},
          sshHosts: sshHosts ?? [],
          selectedSshHost: sshHosts?.[0]?.alias ?? null
        });

        if (initialPermissionMode !== "default" && typeof api.setPermissionMode === "function") {
          await api
            .setPermissionMode({
              sessionId: "preview",
              cwd: initialCwd,
              mode: initialPermissionMode
            })
            .catch(() => undefined);
        }

        if (initialCwd) {
          await get().refreshWorkspace(initialCwd);
        }

        if ((serverSettings ?? get().settings).privacy.checkUpdatesOnStart) {
          void get().checkUpdates().catch(() => undefined);
        }
      } catch (err) {
        initializedOnce = false;
        const message = err instanceof Error ? err.message : String(err);
        set({
          bootstrapping: false,
          bootstrapError: message || "Desktop initialization failed"
        });
      } finally {
        initInFlight = null;
      }
    })();

    initInFlight = run;
    return run;
  }
}));
