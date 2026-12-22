import { create } from "zustand";
import { installWindowQueueRecovery } from "./window-queue-recovery";
import type {
  ModelDescriptor,
  PermissionMode,
  RegisteredProjectItem,
  SessionMetaOverride,
  SshHostEntry,
  TopNavMode
} from "@shared/protocol";
import { clearSessionTransientActivity } from "../lib/agent-activity";
import { getDesktopClient } from "../lib/client";
import { registerLocaleHook, type Locale } from "../lib/i18n";
import { resolveEffectiveProjectDefault } from "../lib/model-identity";
import { resolveEffectiveDefaultPermissionMode } from "../lib/permission-defaults";
import { sanitizeUserFacingError } from "../lib/sanitize-notice";
import { mergeServerAndLocalSessionMeta } from "../lib/session-order";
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
import { createPaSlice } from "./slices/pa-slice";
import { addStreamingId, pickPrunedExtraCaches, removeStreamingId } from "./slices/session-cache-helpers";
import { createSessionSlice, commitSessionCacheUpdate } from "./slices/session-slice";
import {
  mergeDiskHistoryWithStreamingTail,
  syncDesktopWindowScope
} from "./slices/session/session-crud-actions";
import { settleStreamingMessages } from "./slices/session/session-event-reducer";
import { createSwarmSlice } from "./slices/swarm-slice";
import { createTodosSlice } from "./slices/todos-slice";
import type {
  DesktopSliceCreator,
  DesktopState,
  DesktopStoreState,
  NavHistoryEntry,
  PaRemoteThreadState,
  PaSlice,
  SecondaryPaneId,
  SessionFilter,
  SessionGroupBy,
  SwarmSlice,
  TerminalTabItem,
  ThemeMode,
  TodosSlice,
  UpdateSessionTaskInput
} from "./slices/types";
import { createSidebarWorkspaceFilter } from "../lib/sidebar-projects";
import { normalizeClientPath } from "./slices/types";
import {
  hasScopedWindowLaunchParams,
  readLastSessionState,
  resolveStartupWorkspaceCwd
} from "./slices/last-session-state";
import { createWorkspaceSlice } from "./slices/workspace-slice";

export type {
  DesktopSliceCreator,
  DesktopState,
  DesktopStoreState,
  NavHistoryEntry,
  PaRemoteThreadState,
  PaSlice,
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
let detachSystemThemeListener: (() => void) | null = null;

/** 桌面端全局状态 Store：按领域 Slice 组合 Layout、Workspace、Session、Governance、Todos 与 Swarm */
export const useDesktopStore = create<DesktopStoreState>()((set, get, store) => {
  const workspaceSlice = createWorkspaceSlice(set, get, store);
  return {
  ...createLayoutSlice(set, get, store),
  ...workspaceSlice,
  switchWorkspace: async (nextCwd) => {
    await workspaceSlice.switchWorkspace(nextCwd);
    const after = get();
    syncDesktopWindowScope(getDesktopClient(), {
      sessionId: after.activeSessionId,
      projectRoot: after.cwd,
      clearSession: !after.activeSessionId
    });
  },
  ...createSessionSlice(set, get, store),
  ...createGovernanceSlice(set, get, store),
  ...createTodosSlice(set, get, store),
  ...createSwarmSlice(set, get, store),
  ...createPaSlice(set, get, store),

  theme: initialDomVisuals.theme,
  brandTheme: initialDomVisuals.brandTheme,

  bootstrapping: true,
  bootstrap: null,
  bootstrapError: null,
  globalErrorBanner: null,

  reportGlobalError: (msg) => {
    const raw = typeof msg === "string" ? msg.trim() : String(msg ?? "").trim();
    if (!raw) return;
    const clean = sanitizeUserFacingError(raw, raw);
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
            if (normalizeClientPath(state.cwd) !== normalizeClientPath(get().cwd)) return;
            set({ previewState: state });
          });

          if (typeof api.onPaEvent === "function") {
            api.onPaEvent((ev) => {
              get().paHandleEvent(ev);
            });
          }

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
              if (typeof get().paRefreshState === "function") {
                void get().paRefreshState().catch(() => {
                  // catch-ok: WebSocket 重连后后台刷新 PA 状态失败时不阻塞本地恢复流程
                });
              }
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
                    const backendRunning = Boolean(detail.session.isRunning);
                    if (!backendRunning) {
                      clearSessionTransientActivity(detail.session.id);
                    }
                    set((state) => {
                      const nextSessions = state.sessions.map((s) =>
                        s.id === detail.session.id
                          ? {
                              ...s,
                              isRunning: backendRunning,
                              updatedAt: detail.session.updatedAt || s.updatedAt,
                              messageCount: detail.session.messageCount ?? s.messageCount
                            }
                          : s
                      );
                      const nextStreamingIds = backendRunning
                        ? addStreamingId(state.streamingSessionIds, detail.session.id)
                        : removeStreamingId(state.streamingSessionIds, detail.session.id);
                      const existingMessages = state.messagesBySession[detail.session.id] ?? [];
                      const resolvedMessages = backendRunning
                        ? detail.messages.length > 0
                          ? mergeDiskHistoryWithStreamingTail(detail.messages, existingMessages)
                          : existingMessages
                        : detail.messages.length > 0
                          ? detail.messages
                          : settleStreamingMessages(existingMessages, false);
                      const cache = commitSessionCacheUpdate({
                        state,
                        sessionId: detail.session.id,
                        messages: resolvedMessages,
                        preserveNonEmptyMemory: false,
                        windowMode: "replace",
                        touch: true,
                        prune: true,
                        streamingSessionIds: nextStreamingIds,
                        sessions: nextSessions
                      });
                      return {
                        sessions: nextSessions,
                        streamingSessionIds: nextStreamingIds,
                        messagesBySession: cache.messagesBySession,
                        sessionAccessOrder: cache.sessionAccessOrder,
                        messageWindowBySession: cache.messageWindowBySession,
                        ...pickPrunedExtraCaches(cache)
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

        const savedLastState = readLastSessionState();
        const hasExplicitWindowTarget = hasScopedWindowLaunchParams(
          typeof window !== "undefined" ? window.location?.search : ""
        );
        const rawDefaultCwd = bootstrap.defaultCwd || "";
        const isVisibleWorkspace = createSidebarWorkspaceFilter(registeredProjects);
        const initialCwd = resolveStartupWorkspaceCwd({
          savedCwd: savedLastState?.cwd,
          defaultCwd: rawDefaultCwd,
          recentWorkspaces: bootstrap.recentWorkspaces?.filter(isVisibleWorkspace),
          registeredProjects,
          hasExplicitLaunchTarget: hasExplicitWindowTarget
        });
        if (
          initialCwd &&
          normalizeClientPath(initialCwd) !== normalizeClientPath(rawDefaultCwd) &&
          typeof api.switchWorkspace === "function"
        ) {
          await api.switchWorkspace({ cwd: initialCwd }).catch((err) => {
            console.warn(
              `[workspace] initial switchWorkspace failed for ${initialCwd}:`,
              err instanceof Error ? err.message : String(err ?? "")
            );
          });
        }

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
            // catch-ok: 忽略无痕模式或 localStorage 主题与语言缓存写入异常
          }
          set({
            settings: serverSettings,
            queueRecoveryEnabled: serverSettings.code.recoverTextQueueOnReload === true,
            theme: resolved.theme,
            brandTheme: resolved.brandTheme,
            themePreference: serverSettings.appearance.theme,
            locale: serverSettings.appearance.locale
          });
        }

        if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
          detachSystemThemeListener?.();
          const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
          const onSystemThemeChange = () => {
            const cur = get().settings;
            if (cur.appearance.theme === "system") {
              const nextVisuals = applySettingsToDom(cur);
              set({ theme: nextVisuals.theme, brandTheme: nextVisuals.brandTheme });
            }
          };
          mediaQuery.addEventListener?.("change", onSystemThemeChange);
          detachSystemThemeListener = () =>
            mediaQuery.removeEventListener?.("change", onSystemThemeChange);
        }

        const initialTopMode: TopNavMode =
          !hasExplicitWindowTarget && savedLastState?.topMode
            ? savedLastState.topMode
            : get().topMode;
        const initialCwdKey = normalizeClientPath(initialCwd);
        const baseRecent = bootstrap.recentWorkspaces ?? (initialCwd ? [initialCwd] : []);
        const restoredRecent =
          initialCwd && initialCwdKey !== normalizeClientPath(rawDefaultCwd)
            ? [
                initialCwd,
                ...baseRecent.filter((p) => normalizeClientPath(p) !== initialCwdKey)
              ].slice(0, 8)
            : baseRecent;
        const restoredLastActive =
          !hasExplicitWindowTarget && savedLastState?.lastActiveSessionByMode
            ? {
                chat: savedLastState.lastActiveSessionByMode.chat ?? null,
                code: savedLastState.lastActiveSessionByMode.code ?? null
              }
            : get().lastActiveSessionByMode;
        const preferredSettingsProject =
          registeredProjects.find((p) => normalizeClientPath(p.path) === initialCwdKey)?.path ??
          registeredProjects[0]?.path ??
          (initialCwd || null);

        set({
          bootstrapping: false,
          bootstrapError: null,
          bootstrap,
          cwd: initialCwd,
          activeSessionCwd: initialCwd,
          topMode: initialTopMode,
          ...(initialTopMode !== get().topMode
            ? {
                navHistory: [{ topMode: initialTopMode, sidebarView: "sessions" as const }],
                navHistoryIndex: 0
              }
            : {}),
          lastActiveSessionByMode: restoredLastActive,
          recentWorkspaces: restoredRecent.filter(isVisibleWorkspace),
          registeredProjects,
          settingsSelectedProject: preferredSettingsProject,
          models,
          projectDefaultModel,
          projectDefaultPermissionMode,
          permissionMode: initialPermissionMode,
          activeModel: defaultModel,
          sessionMeta: mergeServerAndLocalSessionMeta(sessionMeta ?? {}),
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
          await get().refreshWorkspace(initialCwd, {
            restoreSavedSession: !hasExplicitWindowTarget,
            preferredSessionId: !hasExplicitWindowTarget
              ? savedLastState?.activeSessionId ?? null
              : null
          });
        }

        const resolvedSettings = serverSettings ?? get().settings;
        if (
          resolvedSettings.privacy.checkUpdatesOnStart &&
          resolvedSettings.system.networkProfile !== "offline"
        ) {
          void get().checkUpdates().catch(() => undefined);
        }

        if (typeof get().paRefreshState === "function") {
          void get().paRefreshState().catch(() => {
            // catch-ok: 启动阶段异步同步 PA 状态失败时不阻塞桌面工作台首屏渲染
          });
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
  };
});

function useStoreLocale(): Locale {
  return useDesktopStore((s) => s.locale ?? s.settings.appearance.locale ?? "zh");
}

registerLocaleHook(useStoreLocale);
installWindowQueueRecovery(useDesktopStore, getDesktopClient);
