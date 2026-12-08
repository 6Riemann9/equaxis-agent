import type {
  ApprovalItem,
  DesktopSettings,
  DesktopSettingsPatch,
  PermissionMode,
  ScheduledTaskItem,
  SessionApprovalRuleItem,
  UpdateCheckResult
} from "@shared/protocol";
import { DEFAULT_WORKBENCH_SHORTCUTS } from "@shared/shortcuts";
import { getDesktopClient } from "../../lib/client";
import { resolveEffectiveDefaultPermissionMode } from "../../lib/permission-defaults";
import {
  applySettingsToDom,
  BRAND_THEME_STORAGE_KEY,
  LOCALE_STORAGE_KEY,
  readInitialBrandTheme,
  readInitialLocale,
  readInitialThemePreference,
  THEME_STORAGE_KEY
} from "./layout-slice";
import { normalizeClientPath, storeEpochs, type DesktopSliceCreator, type GovernanceSlice } from "./types";

export const DEFAULT_CLIENT_SETTINGS: DesktopSettings = {
  version: 1,
  profile: {
    displayName: "",
    avatar: "",
    workRole: "",
    globalInstructions: ""
  },
  appearance: {
    theme: readInitialThemePreference(),
    brandTheme: readInitialBrandTheme(),
    accentColor: "teal",
    locale: readInitialLocale(),
    interfaceFont: "sans",
    responseFont: "sans",
    transcriptTextSize: "medium",
    motion: "system"
  },
  privacy: {
    redactDiagnostics: true,
    localTelemetryEnabled: true,
    checkUpdatesOnStart: false
  },
  code: {
    lightCodeTheme: "github-light-default",
    darkCodeTheme: "github-dark-default",
    codeFont: "",
    codeFontSize: 13,
    transcriptWidth: "narrow",
    defaultTranscriptView: "normal",
    midTurnSendMode: "queue",
    defaultPermissionMode: "default",
    allowBypassInSandbox: false,
    parallelWorkflows: false,
    notifyAttention: false,
    keepAwakeWhileWorking: true,
    keepAwakeOnBattery: true,
    promptSuggestions: true,
    summaryAndNextSteps: true,
    archiveInactiveSessions: "never",
    worktreeLocation: "inside-project",
    autoSwitchModels: true,
    fallbackProvider: "",
    fallbackModel: "",
    outputStyle: "default"
  },
  cowork: {
    artifactsDir: "",
    trustedFolders: [],
    globalInstructions: ""
  },
  system: {
    runOnStartup: false,
    quickEntryShortcut: "Ctrl+Alt+Space",
    systemTray: true,
    keepComputerAwake: false,
    closeBehavior: "tray",
    proxyMode: "system",
    proxyUrl: "",
    proxyBypassRules: "localhost;127.0.0.1;[::1]",
    networkProfile: "online"
  },
  notifications: {
    enabled: true,
    nativeBanner: true,
    soundEnabled: true,
    soundPreset: "subtle",
    onlyWhenUnfocused: true,
    flashTaskbar: false,
    events: {
      agentCompleted: true,
      approvalRequested: true,
      agentError: true,
      scheduleCompleted: true
    },
    channels: {
      webhookUrl: "",
      ntfyUrl: "",
      telegramBotToken: "",
      telegramChatId: ""
    }
  },
  shortcuts: { ...DEFAULT_WORKBENCH_SHORTCUTS },
  browser: {
    mode: "managed",
    executablePath: "",
    cdpEndpoint: "http://127.0.0.1:9222",
    headless: false,
    persistProfile: true,
    profileDir: "",
    allowLocalhost: true,
    allowedDomains: [],
    blockedDomains: [],
    useSystemProxy: true,
    timeoutMs: 15000,
    viewportWidth: 1280,
    viewportHeight: 800
  }
};

function mergeSettingsPatch(base: DesktopSettings, patch: DesktopSettingsPatch): DesktopSettings {
  const nextFlash =
    patch.notifications?.flashTaskbar !== undefined
      ? patch.notifications.flashTaskbar
      : patch.code?.notifyAttention !== undefined
        ? patch.code.notifyAttention
        : base.notifications.flashTaskbar;
  return {
    version: 1,
    profile: { ...base.profile, ...(patch.profile ?? {}) },
    appearance: { ...base.appearance, ...(patch.appearance ?? {}) },
    privacy: { ...base.privacy, ...(patch.privacy ?? {}) },
    code: { ...base.code, ...(patch.code ?? {}), notifyAttention: nextFlash },
    cowork: {
      ...base.cowork,
      ...(patch.cowork ?? {}),
      trustedFolders: patch.cowork?.trustedFolders ?? base.cowork.trustedFolders
    },
    system: { ...base.system, ...(patch.system ?? {}) },
    notifications: {
      ...base.notifications,
      ...(patch.notifications ?? {}),
      flashTaskbar: nextFlash,
      events: {
        ...base.notifications.events,
        ...(patch.notifications?.events ?? {})
      },
      channels: {
        ...base.notifications.channels,
        ...(patch.notifications?.channels ?? {})
      }
    },
    shortcuts: {
      ...base.shortcuts,
      ...(patch.shortcuts ?? {})
    },
    browser: {
      ...base.browser,
      ...(patch.browser ?? {}),
      allowedDomains: patch.browser?.allowedDomains ?? base.browser.allowedDomains,
      blockedDomains: patch.browser?.blockedDomains ?? base.browser.blockedDomains
    },
    ...(patch.voice !== undefined || base.voice !== undefined
      ? { voice: { ...(base.voice ?? {}), ...(patch.voice ?? {}) } as DesktopSettings["voice"] }
      : {}),
    ...(patch.layoutPresets !== undefined || base.layoutPresets !== undefined
      ? {
          layoutPresets: {
            ...(base.layoutPresets ?? {}),
            ...(patch.layoutPresets ?? {})
          } as DesktopSettings["layoutPresets"]
        }
      : {})
  };
}

/** 创建设置中心、模型、项目、审批、记忆、治理快照、调度任务与 Companion Slice */
export const createGovernanceSlice: DesktopSliceCreator<GovernanceSlice> = (set, get) => ({
  settings: DEFAULT_CLIENT_SETTINGS,
  updateStatus: null,
  checkingUpdates: false,
  models: [],
  projectDefaultModel: null,
  projectDefaultPermissionMode: null,
  registeredProjects: [],
  harnessSnapshot: null,
  memoryStats: null,
  memoryResults: [],
  memoryGraph: null,
  approvals: [],
  sessionApprovalRules: [],
  companionOverview: null,
  scheduledTasks: [],

  checkUpdates: async (channel?: "stable" | "beta") => {
    set({ checkingUpdates: true });
    try {
      const result = await getDesktopClient().systemCheckUpdates(
        channel ? { channel } : undefined
      );
      set({ updateStatus: result, checkingUpdates: false });
      return result;
    } catch (err) {
      const fallback: UpdateCheckResult = {
        ok: false,
        currentVersion: "0.0.0",
        hasUpdate: false,
        ...(channel ? { channel } : {}),
        checkedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err)
      };
      set({ updateStatus: fallback, checkingUpdates: false });
      return fallback;
    }
  },

  updateSettings: async (patch, opts) => {
    const prevSettings = get().settings;
    const prevResolved = applySettingsToDom(prevSettings);
    const optimistic = mergeSettingsPatch(prevSettings, patch);
    const resolved = applySettingsToDom(optimistic);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, optimistic.appearance.theme);
      localStorage.setItem(BRAND_THEME_STORAGE_KEY, resolved.brandTheme);
      localStorage.setItem(LOCALE_STORAGE_KEY, optimistic.appearance.locale);
    } catch {
      // catch-ok: localStorage 不可用或配额超限时跳过乐观缓存写入
    }
    set({
      settings: optimistic,
      theme: resolved.theme,
      brandTheme: resolved.brandTheme,
      themePreference: optimistic.appearance.theme,
      locale: optimistic.appearance.locale
    });

    try {
      const saved = await getDesktopClient().settingsUpdate({ patch });
      const savedResolved = applySettingsToDom(saved);
      set({
        settings: saved,
        theme: savedResolved.theme,
        brandTheme: savedResolved.brandTheme,
        themePreference: saved.appearance.theme,
        locale: saved.appearance.locale
      });
    } catch (err) {
      if (opts?.throwOnError) {
        applySettingsToDom(prevSettings);
        try {
          localStorage.setItem(THEME_STORAGE_KEY, prevSettings.appearance.theme);
          localStorage.setItem(BRAND_THEME_STORAGE_KEY, prevResolved.brandTheme);
          localStorage.setItem(LOCALE_STORAGE_KEY, prevSettings.appearance.locale);
        } catch {
          // catch-ok: localStorage 不可用或配额超限时跳过设置回滚写入
        }
        set({
          settings: prevSettings,
          theme: prevResolved.theme,
          brandTheme: prevResolved.brandTheme,
          themePreference: prevSettings.appearance.theme,
          locale: prevSettings.appearance.locale
        });
        throw err;
      }
      // 桥接未就绪时保留本地已应用的视图设置
    }
  },

  refreshModels: async () => {
    try {
      const models = await getDesktopClient().modelsList();
      set((state) => ({
        models,
        activeModel:
          state.activeModel ??
          state.projectDefaultModel ??
          (models[0] ? { provider: models[0].provider, id: models[0].id } : null)
      }));
    } catch {
      // catch-ok: 桥接未就绪或查询瞬态失败时保留当前模型列表缓存
    }
  },

  /** 同步工作区默认模型并在指定时应用到当前活跃会话 */
  syncProjectDefaultModel: async (model, opts) => {
    const provider = model?.provider?.trim() ?? "";
    const id = model?.id?.trim() ?? "";
    const normalized = provider && id ? { provider, id } : null;
    set({ projectDefaultModel: normalized });
    if (opts?.applyToActive && normalized) {
      await get().setModel(normalized.provider, normalized.id);
    } else if (!opts?.applyToActive && normalized && !get().activeModel) {
      set({ activeModel: normalized });
    }
  },

  /** 同步工作区默认权限模式（留空时回落全局默认），并在指定时立即应用到当前会话 */
  syncProjectDefaultPermissionMode: async (mode, opts) => {
    const normalized: PermissionMode | null = mode ? (mode as PermissionMode) : null;
    set({ projectDefaultPermissionMode: normalized });
    if (!opts?.applyToActive) return;
    const st = get();
    const targetMode = resolveEffectiveDefaultPermissionMode({
      projectDefaultPermissionMode: normalized,
      globalDefaultPermissionMode: st.settings.code.defaultPermissionMode,
      sandboxed: Boolean(st.bootstrap?.sandboxed),
      allowBypassInSandbox: st.settings.code.allowBypassInSandbox
    });
    await st.setPermissionMode(targetMode, { markExplicit: false });
  },

  refreshProjects: async () => {
    const registeredProjects = await getDesktopClient()
      .projectsList()
      .catch(() => get().registeredProjects);
    set((state) => {
      const keepSelected =
        state.settingsSelectedProject &&
        registeredProjects.some((p) => p.path === state.settingsSelectedProject);
      return {
        registeredProjects,
        settingsSelectedProject: keepSelected
          ? state.settingsSelectedProject
          : registeredProjects[0]?.path ?? state.settingsSelectedProject
      };
    });
  },

  addProject: async (projectPath, name, opts) => {
    const res = await getDesktopClient().projectsAdd({
      ...(projectPath ? { path: projectPath } : {}),
      ...(name ? { name } : {}),
      ...(opts?.createIfMissing ? { createIfMissing: true } : {})
    });
    set((state) => ({
      registeredProjects: res.projects,
      settingsSelectedProject: res.project?.path ?? state.settingsSelectedProject
    }));
    if (opts?.switchToProject && res.project?.path) {
      await get().switchWorkspace(res.project.path);
    }
    return res.project;
  },

  updateProject: async (projectPath, patch) => {
    const registeredProjects = await getDesktopClient().projectsUpdate({
      projectPath,
      ...patch
    });
    set({ registeredProjects });
  },

  removeProject: async (projectPath) => {
    const prevProjects = get().registeredProjects;
    const targetNorm = normalizeClientPath(projectPath);
    const removedIndex = prevProjects.findIndex(
      (p) => normalizeClientPath(p.path) === targetNorm
    );
    const registeredProjects = await getDesktopClient().projectsRemove({ projectPath });
    set((state) => {
      const stillSelected =
        state.settingsSelectedProject &&
        registeredProjects.some(
          (p) => normalizeClientPath(p.path) === normalizeClientPath(state.settingsSelectedProject!)
        );
      const fallbackIdx =
        removedIndex >= 0
          ? Math.min(removedIndex, Math.max(0, registeredProjects.length - 1))
          : 0;
      return {
        registeredProjects,
        recentWorkspaces: state.recentWorkspaces.filter(
          (p) => normalizeClientPath(p) !== targetNorm
        ),
        settingsSelectedProject: stillSelected
          ? state.settingsSelectedProject
          : registeredProjects[fallbackIdx]?.path ?? null
      };
    });

    // 若移除的是当前活跃项目，自动平滑切换至第一个仍存在的已注册项目
    if (normalizeClientPath(get().cwd) === targetNorm) {
      const nextProject = registeredProjects.find((p) => p.exists);
      if (nextProject) {
        await get().switchWorkspace(nextProject.path);
      }
    }
  },

  pruneMissingProjects: async () => {
    const registeredProjects = await getDesktopClient().projectsRemove({ pruneMissing: true });
    set((state) => {
      const stillSelected =
        state.settingsSelectedProject &&
        registeredProjects.some((p) => p.path === state.settingsSelectedProject);
      return {
        registeredProjects,
        settingsSelectedProject: stillSelected
          ? state.settingsSelectedProject
          : registeredProjects[0]?.path ?? null
      };
    });
  },

  refreshGovernance: async (targetCwd) => {
    const cwd = targetCwd ?? get().cwd;
    if (!cwd) return;
    const wEpoch = storeEpochs.workspace;
    const govEpoch = ++storeEpochs.governanceRefresh;
    const api = getDesktopClient();
    const activeSessionId = get().activeSessionId ?? undefined;
    const [harnessSnapshot, memoryStats, memoryGraph, approvals, sessionApprovalRules, companionOverview] =
      await Promise.all([
        api.harnessSnapshot({ cwd }).catch(() => null),
        api.memoryStats({ cwd }).catch(() => null),
        api.memoryGraph({ cwd, limit: 36 }).catch(() => null),
        api.approvalsList({ cwd }).catch(() => [] as ApprovalItem[]),
        typeof api.sessionApprovalRulesList === "function"
          ? api
              .sessionApprovalRulesList({
                cwd,
                ...(activeSessionId ? { sessionId: activeSessionId } : {})
              })
              .catch(() => [] as SessionApprovalRuleItem[])
          : Promise.resolve([] as SessionApprovalRuleItem[]),
        api.companionOverview({ cwd }).catch(() => null)
      ]);
    if (
      storeEpochs.workspace !== wEpoch ||
      storeEpochs.governanceRefresh !== govEpoch ||
      get().cwd !== cwd
    ) {
      return;
    }
    set({
      harnessSnapshot,
      memoryStats,
      memoryGraph,
      approvals,
      sessionApprovalRules,
      companionOverview
    });
  },

  resolveApproval: async (id, decision, responseValue) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const sessionId = get().activeSessionId ?? undefined;
    await getDesktopClient().approvalsResolve({
      cwd,
      id,
      decision,
      ...(sessionId ? { sessionId } : {}),
      ...(responseValue !== undefined ? { responseValue } : {})
    });
    await get().refreshGovernance(cwd);
  },

  refreshSessionApprovalRules: async (targetCwd, sessionId) => {
    const cwd = targetCwd ?? get().cwd;
    if (!cwd) return;
    const activeSid = sessionId ?? get().activeSessionId ?? undefined;
    const api = getDesktopClient();
    const sessionApprovalRules =
      typeof api.sessionApprovalRulesList === "function"
        ? await api
            .sessionApprovalRulesList({ cwd, ...(activeSid ? { sessionId: activeSid } : {}) })
            .catch(() => [] as SessionApprovalRuleItem[])
        : [];
    if (get().cwd === cwd) {
      set({ sessionApprovalRules });
    }
  },

  revokeSessionApprovalRule: async (params) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const api = getDesktopClient();
    if (typeof api.sessionApprovalRulesRevoke !== "function") return;
    const activeSid = params?.sessionId ?? get().activeSessionId ?? undefined;
    const res = await api.sessionApprovalRulesRevoke({
      cwd,
      ...(activeSid ? { sessionId: activeSid } : {}),
      ...(params?.id ? { id: params.id } : {}),
      ...(params?.signature ? { signature: params.signature } : {})
    });
    if (get().cwd === cwd) {
      set({ sessionApprovalRules: res.rules });
    }
  },

  refreshCompanion: async (targetCwd) => {
    const cwd = targetCwd ?? get().cwd;
    if (!cwd) return;
    const wEpoch = storeEpochs.workspace;
    const companionOverview = await getDesktopClient()
      .companionOverview({ cwd })
      .catch(() => null);
    if (storeEpochs.workspace !== wEpoch || get().cwd !== cwd) return;
    set({ companionOverview });
  },

  submitCompanionTask: async ({ teammate, instruction, priority }) => {
    const cwd = get().cwd;
    if (!cwd) return null;
    const res = await getDesktopClient().companionSubmitTask({
      cwd,
      teammate,
      instruction,
      priority
    });
    if (get().cwd === cwd) {
      set({ companionOverview: res.overview });
    }
    return res.task;
  },

  searchMemory: async (query) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const memoryResults = await getDesktopClient().memorySearch({ cwd, query, limit: 20 });
    set({ memoryResults });
  },

  refreshScheduled: async (targetCwd) => {
    const cwd = targetCwd ?? get().cwd;
    if (!cwd) return;
    const wEpoch = storeEpochs.workspace;
    const scheduledTasks = await getDesktopClient()
      .scheduledList({ cwd })
      .catch(() => [] as ScheduledTaskItem[]);
    if (storeEpochs.workspace !== wEpoch || get().cwd !== cwd) return;
    set({ scheduledTasks });
  },

  upsertScheduledTask: async (task) => {
    const cwd = task.cwd || get().cwd;
    if (!cwd) return;
    const scheduledTasks = await getDesktopClient().scheduledUpsert({ cwd, task });
    set({ scheduledTasks });
  },

  deleteScheduledTask: async (id) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const scheduledTasks = await getDesktopClient().scheduledDelete({ cwd, id });
    set({ scheduledTasks });
  },

  runScheduledNow: async (id, targetCwd) => {
    const cwd = targetCwd?.trim() || get().cwd;
    if (!cwd || !id) return null;
    const res = await getDesktopClient().schedulesRunNow({ cwd, id });
    if (get().cwd === cwd) {
      set({ scheduledTasks: res.tasks });
    }
    return res;
  }
});
