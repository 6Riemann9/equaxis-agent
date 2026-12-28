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
import { DEFAULT_MASCOT, mergeMascotSettings } from "@shared/mascot";
import { getDesktopClient } from "../../lib/client";
import { resolveEffectiveDefaultPermissionMode } from "../../lib/permission-defaults";
import { sanitizeUserFacingError } from "../../lib/sanitize-notice";
import {
  applySettingsToDom,
  BRAND_THEME_STORAGE_KEY,
  LOCALE_STORAGE_KEY,
  readInitialBrandTheme,
  readInitialLocale,
  readInitialThemePreference,
  THEME_STORAGE_KEY
} from "./layout-slice";
import {
  collectOpenVisibleCwds,
  collectOpenVisibleSessionIds,
  filterApprovalsForSession
} from "./session-helpers";
import { normalizeClientPath, storeEpochs, type DesktopSliceCreator, type GovernanceSlice } from "./types";

export const DEFAULT_CLIENT_SETTINGS: DesktopSettings = {
  version: 1,
  mascot: { ...DEFAULT_MASCOT },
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
    recoverTextQueueOnReload: true,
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
  },
  tts: {
    enabled: true,
    autoRead: true,
    endpoint: "http://127.0.0.1:8880",
    voice: "小e",
    useIcl: true,
    temperature: 0.95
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
    mascot: mergeMascotSettings(patch.mascot, base.mascot),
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
    ...(patch.tts !== undefined || base.tts !== undefined
      ? { tts: { ...(base.tts ?? {}), ...(patch.tts ?? {}) } as DesktopSettings["tts"] }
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
export const createGovernanceSlice: DesktopSliceCreator<GovernanceSlice> = (set, get) => {
  let settingsWriteQueue = Promise.resolve();
  let latestSettingsWriteSeq = 0;
  let pendingSettingsWrites = 0;
  let rollbackBaseSettings: DesktopSettings | null = null;
  let latestProjectRefresh = 0;
  let latestSessionApprovalRulesSeq = 0;
  let latestMemorySearchSeq = 0;

  return {
  settings: DEFAULT_CLIENT_SETTINGS,
  settingsSaveError: null,
  clearSettingsSaveError: () => set({ settingsSaveError: null }),
  queueRecoveryEnabled: null,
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
    if (pendingSettingsWrites === 0) {
      rollbackBaseSettings = prevSettings;
    }
    pendingSettingsWrites += 1;
    const optimistic = mergeSettingsPatch(prevSettings, patch);
    const resolved = applySettingsToDom(optimistic);
    const writeSeq = ++latestSettingsWriteSeq;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, optimistic.appearance.theme);
      localStorage.setItem(BRAND_THEME_STORAGE_KEY, resolved.brandTheme);
      localStorage.setItem(LOCALE_STORAGE_KEY, optimistic.appearance.locale);
    } catch {
      // catch-ok: localStorage 不可用或配额超限时跳过乐观缓存写入
    }
    set({
      settings: optimistic,
      settingsSaveError: null,
      theme: resolved.theme,
      brandTheme: resolved.brandTheme,
      themePreference: optimistic.appearance.theme,
      locale: optimistic.appearance.locale
    });

    const runWrite = settingsWriteQueue.catch(() => undefined).then(async () => {
      try {
        const saved = await getDesktopClient().settingsUpdate({ patch });
        rollbackBaseSettings = saved;
        // These writes are serialized. Even if a newer view update is pending,
        // the last successful persistence decision governs queue storage.
        const queueRecoveryEnabled = saved.code.recoverTextQueueOnReload === true;
        if (get().queueRecoveryEnabled !== queueRecoveryEnabled) set({ queueRecoveryEnabled });
        // 仅当当前写入仍是最新批次时覆写本地状态，避免并发串行响应倒灌覆盖更新设置
        if (latestSettingsWriteSeq === writeSeq) {
          const savedResolved = applySettingsToDom(saved);
          set({
            settings: saved,
            settingsSaveError: null,
            theme: savedResolved.theme,
            brandTheme: savedResolved.brandTheme,
            themePreference: saved.appearance.theme,
            locale: saved.appearance.locale
          });
        }
      } catch (err) {
        const safeError = sanitizeUserFacingError(err);
        if (latestSettingsWriteSeq === writeSeq) {
          const fallbackSettings = rollbackBaseSettings ?? prevSettings;
          const fallbackResolved = applySettingsToDom(fallbackSettings);
          try {
            localStorage.setItem(THEME_STORAGE_KEY, fallbackSettings.appearance.theme);
            localStorage.setItem(BRAND_THEME_STORAGE_KEY, fallbackResolved.brandTheme);
            localStorage.setItem(LOCALE_STORAGE_KEY, fallbackSettings.appearance.locale);
          } catch {
            // catch-ok: localStorage 不可用或配额超限时跳过设置回滚写入
          }
          set({
            settings: fallbackSettings,
            theme: fallbackResolved.theme,
            brandTheme: fallbackResolved.brandTheme,
            themePreference: fallbackSettings.appearance.theme,
            locale: fallbackSettings.appearance.locale,
            ...(opts?.throwOnError ? {} : { settingsSaveError: safeError })
          });
        }
        if (opts?.throwOnError) {
          throw err;
        }
      } finally {
        pendingSettingsWrites = Math.max(0, pendingSettingsWrites - 1);
        if (pendingSettingsWrites === 0) {
          rollbackBaseSettings = null;
        }
      }
    });
    settingsWriteQueue = runWrite.catch(() => undefined);
    await runWrite;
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
    const request = ++latestProjectRefresh;
    const previous = get().registeredProjects;
    const registeredProjects = await getDesktopClient().projectsList().catch(() => null);
    // A newer refresh or a completed add, update or removal owns the project list.
    if (!registeredProjects || request !== latestProjectRefresh || previous !== get().registeredProjects) {
      return;
    }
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
    const targetPrefix = targetNorm ? (targetNorm.endsWith("/") ? targetNorm : `${targetNorm}/`) : "";
    const matchesTargetOrSub = (candidate?: string | null): boolean => {
      const norm = normalizeClientPath(candidate ?? "");
      return Boolean(targetNorm && norm && (norm === targetNorm || norm.startsWith(targetPrefix)));
    };
    const removedIndex = prevProjects.findIndex(
      (p) => normalizeClientPath(p.path) === targetNorm
    );
    const registeredProjects = await getDesktopClient().projectsRemove({ projectPath });
    const nextProject = registeredProjects.find((p) => p.exists);
    const isRemovingCurrentCwd = matchesTargetOrSub(get().cwd);
    const activeSession = get().sessions?.find((s) => s.id === get().activeSessionId);
    const activeBelongsToRemoved =
      matchesTargetOrSub(get().activeSessionCwd) || matchesTargetOrSub(activeSession?.cwd);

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
      const shouldClearLastProject = !nextProject && (isRemovingCurrentCwd || activeBelongsToRemoved);
      return {
        registeredProjects,
        recentWorkspaces: state.recentWorkspaces.filter((p) => !matchesTargetOrSub(p)),
        settingsSelectedProject: stillSelected
          ? state.settingsSelectedProject
          : registeredProjects[fallbackIdx]?.path ?? null,
        ...(shouldClearLastProject
          ? {
              cwd: "",
              activeSessionId: null,
              activeSessionPath: null,
              activeSessionCwd: "",
              fileTree: [],
              gitStatus: null,
              gitDiff: null,
              worktrees: [],
              previewFile: null,
              activeEditorPath: null,
              activeEditorAbsPath: null,
              projectDefaultModel: null,
              projectDefaultPermissionMode: null
            }
          : {})
      };
    });

    // 若移除的是当前活跃项目，自动平滑切换至第一个仍存在的已注册项目；若已无剩余项目则递增世代阻断滞留刷新
    if (isRemovingCurrentCwd) {
      if (nextProject) {
        await get().switchWorkspace(nextProject.path);
      } else {
        storeEpochs.workspace += 1;
        storeEpochs.gitRefresh += 1;
        storeEpochs.fileTreeRefresh += 1;
        storeEpochs.governanceRefresh += 1;
        storeEpochs.sessionSelect += 1;
      }
    }
  },

  pruneMissingProjects: async () => {
    const prevProjects = get().registeredProjects;
    const registeredProjects = await getDesktopClient().projectsRemove({ pruneMissing: true });
    const remainingNorms = new Set(
      registeredProjects.filter((p) => p.exists !== false).map((p) => normalizeClientPath(p.path)).filter(Boolean)
    );
    const prunedNorms = new Set(
      prevProjects
        .map((p) => normalizeClientPath(p.path))
        .filter((norm) => Boolean(norm) && !remainingNorms.has(norm))
    );
    const belongsToRemaining = (candidate: string): boolean => {
      const norm = normalizeClientPath(candidate);
      if (!norm || prunedNorms.has(norm) || remainingNorms.size === 0) return false;
      if (remainingNorms.has(norm)) return true;
      for (const root of remainingNorms) {
        if (norm.startsWith(root.endsWith("/") ? root : `${root}/`)) return true;
      }
      return false;
    };
    set((state) => {
      const stillSelected =
        state.settingsSelectedProject &&
        registeredProjects.some(
          (p) => normalizeClientPath(p.path) === normalizeClientPath(state.settingsSelectedProject!)
        );
      return {
        registeredProjects,
        recentWorkspaces: state.recentWorkspaces.filter(belongsToRemaining),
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
    const approvalCwds = collectOpenVisibleCwds(get(), cwd);
    const [harnessSnapshot, memoryStats, memoryGraph, rawApprovalLists, sessionApprovalRules, companionOverview] =
      await Promise.all([
        api.harnessSnapshot({ cwd }).catch(() => null),
        api.memoryStats({ cwd }).catch(() => null),
        api.memoryGraph({ cwd, limit: 36 }).catch(() => null),
        typeof api.approvalsList === "function"
          ? Promise.all(
              approvalCwds.map((target) =>
                api.approvalsList({ cwd: target }).catch(() => [] as ApprovalItem[])
              )
            )
          : Promise.resolve([] as ApprovalItem[][]),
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
    const seenApprovalIds = new Set<string>();
    const mergedApprovals: ApprovalItem[] = [];
    for (const list of rawApprovalLists) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item?.id || seenApprovalIds.has(item.id)) continue;
        seenApprovalIds.add(item.id);
        mergedApprovals.push(item);
      }
    }
    const latestState = get();
    const approvals = filterApprovalsForSession(
      mergedApprovals,
      collectOpenVisibleSessionIds(latestState),
      undefined,
      latestState.activeSessionId
    );
    const sessionRulesMatch = (latestState.activeSessionId ?? undefined) === activeSessionId;
    set({
      harnessSnapshot,
      memoryStats,
      memoryGraph,
      approvals,
      ...(sessionRulesMatch
        ? { sessionApprovalRules: Array.isArray(sessionApprovalRules) ? sessionApprovalRules : [] }
        : {}),
      companionOverview
    });
  },

  resolveApproval: async (id, decision, responseValue) => {
    const state = get();
    const targetApproval =
      state.approvals.find((a) => a.id === id) ??
      state.backgroundTasks?.pendingApprovals?.find((a) => a.id === id);
    if (!targetApproval) return;
    const sessionId = targetApproval.sessionId || undefined;
    const sessionCwd = sessionId
      ? state.sessions.find((s) => s.id === sessionId)?.cwd
      : undefined;
    const targetCwd =
      targetApproval.cwd || sessionCwd || state.cwd;
    if (!targetCwd) return;
    if (sessionId && decision === "deny") state.setQueueHold(sessionId, "denied");
    const result = await getDesktopClient().approvalsResolve({
      cwd: targetCwd,
      id,
      decision,
      ...(sessionId ? { sessionId } : {}),
      ...(responseValue !== undefined ? { responseValue } : {})
    });
    if (!result.ok) {
      set({ permissionNotice: state.locale === "zh"
        ? "审批已失效或已处理，正在刷新列表。"
        : "This approval is no longer pending. Refreshing the list." });
    }
    await get().refreshGovernance(state.cwd || targetCwd);
  },

  refreshSessionApprovalRules: async (targetCwd, sessionId) => {
    const cwd = targetCwd ?? get().cwd;
    if (!cwd) return;
    const wEpoch = storeEpochs.workspace;
    const sEpoch = storeEpochs.sessionSelect;
    const reqSeq = ++latestSessionApprovalRulesSeq;
    const activeSid = sessionId ?? get().activeSessionId ?? undefined;
    const api = getDesktopClient();
    const sessionApprovalRules =
      typeof api.sessionApprovalRulesList === "function"
        ? await api
            .sessionApprovalRulesList({ cwd, ...(activeSid ? { sessionId: activeSid } : {}) })
            .catch(() => [] as SessionApprovalRuleItem[])
        : [];
    const latest = get();
    if (
      storeEpochs.workspace !== wEpoch ||
      storeEpochs.sessionSelect !== sEpoch ||
      latestSessionApprovalRulesSeq !== reqSeq ||
      normalizeClientPath(latest.cwd) !== normalizeClientPath(cwd) ||
      (latest.activeSessionId ?? undefined) !== activeSid
    ) {
      return;
    }
    set({ sessionApprovalRules });
  },

  revokeSessionApprovalRule: async (params) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const api = getDesktopClient();
    if (typeof api.sessionApprovalRulesRevoke !== "function") return;
    const wEpoch = storeEpochs.workspace;
    const sEpoch = storeEpochs.sessionSelect;
    const reqSeq = ++latestSessionApprovalRulesSeq;
    const activeSid = params?.sessionId ?? get().activeSessionId ?? undefined;
    const res = await api.sessionApprovalRulesRevoke({
      cwd,
      ...(activeSid ? { sessionId: activeSid } : {}),
      ...(params?.id ? { id: params.id } : {}),
      ...(params?.signature ? { signature: params.signature } : {})
    });
    const latest = get();
    if (
      storeEpochs.workspace !== wEpoch ||
      storeEpochs.sessionSelect !== sEpoch ||
      latestSessionApprovalRulesSeq !== reqSeq ||
      normalizeClientPath(latest.cwd) !== normalizeClientPath(cwd) ||
      (latest.activeSessionId ?? undefined) !== activeSid
    ) {
      return;
    }
    set({ sessionApprovalRules: res.rules });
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

  startCompanionWorker: async () => {
    const cwd = get().cwd;
    if (!cwd) return;
    const res = await getDesktopClient().companionWorkerStart({ cwd });
    if (get().cwd === cwd) {
      set({ companionOverview: res.overview });
    }
  },

  stopCompanionWorker: async () => {
    const cwd = get().cwd;
    if (!cwd) return;
    const res = await getDesktopClient().companionWorkerStop({ cwd });
    if (get().cwd === cwd) {
      set({ companionOverview: res.overview });
    }
  },

  searchMemory: async (query) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const wEpoch = storeEpochs.workspace;
    const reqSeq = ++latestMemorySearchSeq;
    const memoryResults = await getDesktopClient().memorySearch({ cwd, query, limit: 20 });
    if (
      storeEpochs.workspace !== wEpoch ||
      latestMemorySearchSeq !== reqSeq ||
      normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
    ) {
      return;
    }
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
    set({ scheduledTasks: Array.isArray(scheduledTasks) ? scheduledTasks : [] });
  },

  upsertScheduledTask: async (task) => {
    const wEpoch = storeEpochs.workspace;
    const currentCwd = get().cwd;
    const targetCwd = task.cwd?.trim() || currentCwd;
    if (!targetCwd) return;
    const scheduledTasks = await getDesktopClient().scheduledUpsert({ cwd: targetCwd, task });
    if (storeEpochs.workspace !== wEpoch) return;
    if (normalizeClientPath(targetCwd) === normalizeClientPath(get().cwd)) {
      set({ scheduledTasks });
    } else if (get().scheduledTasks.some((item) => item.id === task.id)) {
      set((state) => ({
        scheduledTasks: state.scheduledTasks.filter((item) => item.id !== task.id)
      }));
    }
  },

  deleteScheduledTask: async (id, targetCwdArg) => {
    const wEpoch = storeEpochs.workspace;
    const currentCwd = get().cwd;
    const matchedTask = get().scheduledTasks.find((item) => item.id === id);
    const targetCwd = targetCwdArg?.trim() || matchedTask?.cwd?.trim() || currentCwd;
    if (!targetCwd) return;
    const scheduledTasks = await getDesktopClient().scheduledDelete({ cwd: targetCwd, id });
    if (storeEpochs.workspace !== wEpoch) return;
    if (normalizeClientPath(targetCwd) === normalizeClientPath(get().cwd)) {
      set({ scheduledTasks });
    } else {
      set((state) => ({
        scheduledTasks: state.scheduledTasks.filter((item) => item.id !== id)
      }));
    }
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
  };
};
