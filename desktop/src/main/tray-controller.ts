import {
  COWORK_ENABLED,
  type BackgroundApprovalItem,
  type BackgroundSessionTaskItem,
  type BackgroundTasksSnapshot,
  type DesktopAppAction,
  type DesktopSettings,
  type DesktopSettingsPatch
} from "../shared/protocol.js";

export type TrayLocale = DesktopSettings["appearance"]["locale"];

export interface TrayMessages {
  appName: string;
  hubReady: string;
  hubVersionTag: string;
  hubManagedTag: string;
  hubCompactTag: string;
  runningCount: (count: number) => string;
  pendingCount: (count: number) => string;
  backgroundTasksHeader: (summary: string) => string;
  sessionPendingStatus: (count: number) => string;
  sessionRunningStatus: string;
  sessionStandbyStatus: string;
  sessionDetachedTag: string;
  moreSessions: (count: number) => string;
  pendingApprovalsHeader: (count: number) => string;
  approveAction: (tool: string, shortId: string) => string;
  denyAction: (tool: string, shortId: string) => string;
  moreApprovals: (count: number) => string;
  newSession: string;
  switchView: string;
  routeChat: string;
  routeCode: string;
  routeCowork: string;
  routeScheduled: string;
  routeCustomize: string;
  openCommandPalette: string;
  preferences: string;
  modelsAndProviders: string;
  preferencesAndSystem: string;
  keepComputerAwake: string;
  runOnStartup: string;
  closeToTray: string;
  refreshTasks: string;
  exportDiagnostics: string;
  checkUpdates: string;
  showWindow: string;
  hideWindow: string;
  quit: string;
}

/** 系统托盘双语（zh / en）文案字典 */
export const TRAY_MESSAGES: Record<TrayLocale, TrayMessages> = {
  zh: {
    appName: "Equaxis Desktop",
    hubReady: "Hub 常驻就绪",
    hubVersionTag: " · Hub 常驻",
    hubManagedTag: "Hub 托管",
    hubCompactTag: "Hub",
    runningCount: (count) => `运行中 ${count}`,
    pendingCount: (count) => `待审批 ${count}`,
    backgroundTasksHeader: (summary) => `后台任务（${summary}）`,
    sessionPendingStatus: (count) => `待审批 ${count}`,
    sessionRunningStatus: "运行中",
    sessionStandbyStatus: "托管待命",
    sessionDetachedTag: " · Detached",
    moreSessions: (count) => `… 另有 ${count} 个后台会话`,
    pendingApprovalsHeader: (count) => `待审批请求（${count}）`,
    approveAction: (tool, shortId) => `✓ 批准 · ${tool} (${shortId})`,
    denyAction: (tool, shortId) => `✕ 拒绝 · ${tool} (${shortId})`,
    moreApprovals: (count) => `… 另有 ${count} 条待审批`,
    newSession: "新建会话",
    switchView: "切换工作视图",
    routeChat: "对话模式 (Chat)",
    routeCode: "代码工作台 (Code)",
    routeCowork: "Cowork 协同",
    routeScheduled: "定时任务",
    routeCustomize: "扩展与治理",
    openCommandPalette: "打开命令面板",
    preferences: "偏好设置…",
    modelsAndProviders: "模型与服务商…",
    preferencesAndSystem: "偏好与系统",
    keepComputerAwake: "保持电脑唤醒",
    runOnStartup: "开机自动启动",
    closeToTray: "关闭窗口最小化到托盘",
    refreshTasks: "刷新后台状态",
    exportDiagnostics: "导出诊断包…",
    checkUpdates: "检查更新…",
    showWindow: "显示窗口",
    hideWindow: "隐藏窗口",
    quit: "退出"
  },
  en: {
    appName: "Equaxis Desktop",
    hubReady: "Hub Ready",
    hubVersionTag: " · Hub Managed",
    hubManagedTag: "Hub Managed",
    hubCompactTag: "Hub",
    runningCount: (count) => `Running ${count}`,
    pendingCount: (count) => `Pending ${count}`,
    backgroundTasksHeader: (summary) => `Background Tasks (${summary})`,
    sessionPendingStatus: (count) => `Pending ${count}`,
    sessionRunningStatus: "Running",
    sessionStandbyStatus: "Standby",
    sessionDetachedTag: " · Detached",
    moreSessions: (count) => `… ${count} more background session(s)`,
    pendingApprovalsHeader: (count) => `Pending Approvals (${count})`,
    approveAction: (tool, shortId) => `✓ Approve · ${tool} (${shortId})`,
    denyAction: (tool, shortId) => `✕ Deny · ${tool} (${shortId})`,
    moreApprovals: (count) => `… ${count} more pending approval(s)`,
    newSession: "New Session",
    switchView: "Switch View",
    routeChat: "Chat",
    routeCode: "Code Workbench",
    routeCowork: "Cowork",
    routeScheduled: "Scheduled Tasks",
    routeCustomize: "Customize & Governance",
    openCommandPalette: "Command Palette",
    preferences: "Preferences…",
    modelsAndProviders: "Models & Providers…",
    preferencesAndSystem: "Preferences & System",
    keepComputerAwake: "Keep Computer Awake",
    runOnStartup: "Run on Startup",
    closeToTray: "Minimize to Tray on Close",
    refreshTasks: "Refresh Background Status",
    exportDiagnostics: "Export Diagnostic Bundle…",
    checkUpdates: "Check for Updates…",
    showWindow: "Show Window",
    hideWindow: "Hide Window",
    quit: "Quit"
  }
};

/** 规范化托盘语言标识，默认回退至简体中文 */
export function resolveTrayLocale(locale?: string | null): TrayLocale {
  return locale === "en" ? "en" : "zh";
}

/** 获取指定语言的系统托盘文案词典 */
export function getTrayMessages(locale?: string | null): TrayMessages {
  return TRAY_MESSAGES[resolveTrayLocale(locale)];
}

/** 与 Electron MenuItemConstructorOptions 结构兼容的无依赖托盘菜单项定义 */
export interface TrayMenuItemTemplate {
  label?: string;
  type?: "normal" | "separator" | "submenu" | "checkbox" | "radio";
  enabled?: boolean;
  checked?: boolean;
  click?: () => void;
  submenu?: TrayMenuItemTemplate[];
}

export interface TrayMenuOptions {
  appVersion?: string;
  locale?: TrayLocale;
  keepComputerAwake?: boolean;
  runOnStartup?: boolean;
  closeToTray?: boolean;
}

export interface TrayMenuHandlers {
  onShowWindow: () => void;
  onHideWindow: () => void;
  onQuit: () => void;
  onApprove?: (item: BackgroundApprovalItem) => void;
  onDeny?: (item: BackgroundApprovalItem) => void;
  onSelectSession?: (session: BackgroundSessionTaskItem) => void;
  onNewSession?: () => void;
  onOpenCommandPalette?: () => void;
  onOpenSettings?: (tab?: string) => void;
  onSwitchRoute?: (route: "chat" | "code" | "cowork" | "scheduled" | "observability" | "customize") => void;
  onCheckUpdates?: () => void;
  onExportDiagnostics?: () => void;
  onRefreshTasks?: () => void;
  onToggleKeepAwake?: () => void;
  onToggleRunOnStartup?: () => void;
  onToggleCloseToTray?: () => void;
}

const MAX_TRAY_SESSIONS = 6;
const MAX_TRAY_APPROVALS = 6;

function truncateLabelText(raw: string, maxLen: number): string {
  const clean = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * 将后台会话毫秒耗时格式化为适合托盘提示与菜单展示的紧凑文本（如 `12s`、`3m 05s`、`1h 20m`）。
 */
export function formatBackgroundElapsed(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return `${totalMinutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}

/**
 * 判断当前是否存在运行中后台会话或待处理审批（用于决定是否维持低频刷新定时器）。
 */
export function hasActiveBackgroundTasks(
  snapshot: BackgroundTasksSnapshot | null | undefined
): boolean {
  if (!snapshot) return false;
  if (snapshot.totalRunning > 0 || snapshot.totalPendingApprovals > 0) {
    return true;
  }
  return snapshot.sessions.some((s) => s.isRunning || s.pendingApprovalCount > 0);
}

/**
 * 根据后台任务快照与界面语言生成系统托盘悬浮 Tooltip 文案。
 */
export function buildTrayTooltip(
  snapshot: BackgroundTasksSnapshot | null | undefined,
  localeOrOptions?: TrayLocale | { locale?: TrayLocale }
): string {
  const rawLocale =
    typeof localeOrOptions === "string" ? localeOrOptions : localeOrOptions?.locale;
  const msg = getTrayMessages(rawLocale);
  if (!snapshot) return msg.appName;
  const running = Math.max(0, Number(snapshot.totalRunning ?? 0));
  const pending = Math.max(
    0,
    Number(snapshot.totalPendingApprovals ?? snapshot.pendingApprovalCount ?? 0)
  );
  if (running === 0 && pending === 0) {
    return snapshot.managedByHub ? `${msg.appName} · ${msg.hubReady}` : msg.appName;
  }

  const parts = [msg.appName];
  if (running > 0) parts.push(msg.runningCount(running));
  if (pending > 0) parts.push(msg.pendingCount(pending));
  if (snapshot.managedByHub) parts.push(msg.hubManagedTag);
  return parts.join(" · ");
}

/**
 * 生成纯逻辑托盘上下文菜单模板：
 * 动态列出运行中后台会话耗时、待审批计数及每条待审批的免开窗快捷操作，并严格消费 locale。
 */
export function buildTrayMenuTemplate(
  snapshot: BackgroundTasksSnapshot | null | undefined,
  handlers: TrayMenuHandlers,
  options?: TrayMenuOptions
): TrayMenuItemTemplate[] {
  const msg = getTrayMessages(options?.locale);
  const items: TrayMenuItemTemplate[] = [];
  if (options?.appVersion) {
    items.push(
      {
        label: `${msg.appName} v${options.appVersion}${snapshot?.managedByHub ? msg.hubVersionTag : ""}`,
        enabled: false
      },
      { type: "separator" }
    );
  }
  const allSessions = snapshot?.sessions ?? [];
  const activeSessions = allSessions.filter(
    (s) => s.isRunning || s.pendingApprovalCount > 0 || s.detached
  );
  const approvals = snapshot?.pendingApprovals ?? [];
  const totalRunning = Math.max(0, Number(snapshot?.totalRunning ?? 0));
  const totalPending = Math.max(
    0,
    Number(snapshot?.totalPendingApprovals ?? approvals.length ?? 0)
  );

  if (activeSessions.length > 0 || totalRunning > 0 || totalPending > 0) {
    const summaryParts = [msg.runningCount(totalRunning)];
    if (totalPending > 0) {
      summaryParts.push(msg.pendingCount(totalPending));
    }
    if (snapshot?.managedByHub) {
      summaryParts.push(msg.hubCompactTag);
    }
    items.push({
      label: msg.backgroundTasksHeader(summaryParts.join(" · ")),
      enabled: false
    });

    for (const sess of activeSessions.slice(0, MAX_TRAY_SESSIONS)) {
      const displayName = truncateLabelText(sess.name?.trim() || sess.sessionId.slice(0, 8), 24);
      const elapsed = formatBackgroundElapsed(sess.elapsedMs);
      const statusText =
        sess.pendingApprovalCount > 0
          ? msg.sessionPendingStatus(sess.pendingApprovalCount)
          : sess.isRunning
            ? msg.sessionRunningStatus
            : msg.sessionStandbyStatus;
      const detachTag = sess.detached ? msg.sessionDetachedTag : "";
      items.push({
        label: `● ${displayName} · ${elapsed} · ${statusText}${detachTag}`,
        enabled: Boolean(handlers.onSelectSession),
        ...(handlers.onSelectSession
          ? { click: () => handlers.onSelectSession?.(sess) }
          : {})
      });
    }

    if (activeSessions.length > MAX_TRAY_SESSIONS) {
      items.push({
        label: msg.moreSessions(activeSessions.length - MAX_TRAY_SESSIONS),
        enabled: false
      });
    }

    items.push({ type: "separator" });
  }

  if (approvals.length > 0) {
    items.push({
      label: msg.pendingApprovalsHeader(approvals.length),
      enabled: false
    });

    for (const approval of approvals.slice(0, MAX_TRAY_APPROVALS)) {
      const toolLabel = truncateLabelText(approval.toolName || "tool", 18);
      const summaryText = truncateLabelText(approval.summary || approval.id, 38);
      const shortId = approval.id.slice(0, 8);
      items.push({
        label: `⚠ ${toolLabel}: ${summaryText}`,
        enabled: false
      });
      items.push({
        label: msg.approveAction(toolLabel, shortId),
        click: () => handlers.onApprove?.(approval)
      });
      items.push({
        label: msg.denyAction(toolLabel, shortId),
        click: () => handlers.onDeny?.(approval)
      });
    }

    if (approvals.length > MAX_TRAY_APPROVALS) {
      items.push({
        label: msg.moreApprovals(approvals.length - MAX_TRAY_APPROVALS),
        enabled: false
      });
    }

    items.push({ type: "separator" });
  }

  const quickItems: TrayMenuItemTemplate[] = [];
  if (handlers.onNewSession) {
    quickItems.push({ label: msg.newSession, click: handlers.onNewSession });
  }
  if (handlers.onSwitchRoute) {
    const switchRoute = handlers.onSwitchRoute;
    quickItems.push({
      label: msg.switchView,
      type: "submenu",
      submenu: [
        { label: msg.routeChat, click: () => switchRoute("chat") },
        { label: msg.routeCode, click: () => switchRoute("code") },
        ...(COWORK_ENABLED ? [{ label: msg.routeCowork, click: () => switchRoute("cowork") }] : []),
        { label: msg.routeScheduled, click: () => switchRoute("scheduled") },
        { label: msg.routeCustomize, click: () => switchRoute("customize") }
      ]
    });
  }
  if (handlers.onOpenCommandPalette) {
    quickItems.push({ label: msg.openCommandPalette, click: handlers.onOpenCommandPalette });
  }
  if (handlers.onOpenSettings) {
    const openSettings = handlers.onOpenSettings;
    quickItems.push(
      { label: msg.preferences, click: () => openSettings("general") },
      { label: msg.modelsAndProviders, click: () => openSettings("models") }
    );
  }
  if (quickItems.length > 0) {
    items.push(...quickItems, { type: "separator" });
  }

  const prefItems: TrayMenuItemTemplate[] = [];
  if (handlers.onToggleKeepAwake) {
    prefItems.push({
      label: msg.keepComputerAwake,
      type: "checkbox",
      checked: Boolean(options?.keepComputerAwake),
      click: handlers.onToggleKeepAwake
    });
  }
  if (handlers.onToggleRunOnStartup) {
    prefItems.push({
      label: msg.runOnStartup,
      type: "checkbox",
      checked: Boolean(options?.runOnStartup),
      click: handlers.onToggleRunOnStartup
    });
  }
  if (handlers.onToggleCloseToTray) {
    prefItems.push({
      label: msg.closeToTray,
      type: "checkbox",
      checked: Boolean(options?.closeToTray),
      click: handlers.onToggleCloseToTray
    });
  }
  if (handlers.onRefreshTasks || handlers.onCheckUpdates || handlers.onExportDiagnostics) {
    if (prefItems.length > 0) prefItems.push({ type: "separator" });
    if (handlers.onRefreshTasks) {
      prefItems.push({ label: msg.refreshTasks, click: handlers.onRefreshTasks });
    }
    if (handlers.onExportDiagnostics) {
      prefItems.push({ label: msg.exportDiagnostics, click: handlers.onExportDiagnostics });
    }
    if (handlers.onCheckUpdates) {
      prefItems.push({ label: msg.checkUpdates, click: handlers.onCheckUpdates });
    }
  }
  if (prefItems.length > 0) {
    items.push({ label: msg.preferencesAndSystem, type: "submenu", submenu: prefItems }, { type: "separator" });
  }

  items.push(
    {
      label: msg.showWindow,
      click: handlers.onShowWindow
    },
    {
      label: msg.hideWindow,
      click: handlers.onHideWindow
    },
    { type: "separator" },
    {
      label: msg.quit,
      click: handlers.onQuit
    }
  );

  return items;
}

export interface TraySurfaceLike<TMenu = unknown> {
  setToolTip: (tip: string) => void;
  setContextMenu: (menu: TMenu) => void;
}

/**
 * 统一渲染并刷新托盘 Tooltip 与上下文菜单（供初始化创建及语言/设置变更时即时调用）。
 */
export function refreshTrayPresentation<TMenu>(params: {
  tray: TraySurfaceLike<TMenu> | null | undefined;
  buildMenu: (template: TrayMenuItemTemplate[]) => TMenu;
  snapshot: BackgroundTasksSnapshot | null | undefined;
  handlers: TrayMenuHandlers;
  options?: TrayMenuOptions;
}): boolean {
  const { tray, buildMenu, snapshot, handlers, options } = params;
  if (!tray) return false;
  tray.setToolTip(buildTrayTooltip(snapshot, options?.locale));
  const template = buildTrayMenuTemplate(snapshot, handlers, options);
  tray.setContextMenu(buildMenu(template));
  return true;
}

export interface DesktopTrayMenuDeps {
  showWindow: () => Promise<void> | void;
  hideWindow: () => void;
  quit: () => void;
  dispatchAppAction: (action: DesktopAppAction) => Promise<void> | void;
  approve: (item: BackgroundApprovalItem) => void;
  deny: (item: BackgroundApprovalItem) => void;
  refreshTasks: () => void;
  exportDiagnostics?: () => Promise<void> | void;
  getSettings: () => DesktopSettings;
  updateSettings: (patch: DesktopSettingsPatch) => Promise<unknown>;
}

/**
 * 组装完整桌面托盘交互回调集（含快捷新建会话、视图切换、审批与系统开关实时同步）。
 */
export function createDesktopTrayMenuHandlers(deps: DesktopTrayMenuDeps): TrayMenuHandlers {
  return {
    onShowWindow: () => void deps.showWindow(),
    onHideWindow: deps.hideWindow,
    onQuit: deps.quit,
    onApprove: deps.approve,
    onDeny: deps.deny,
    onSelectSession: (sess) =>
      void deps.dispatchAppAction({
        type: "select_session",
        sessionId: sess.sessionId,
        ...(sess.cwd ? { cwd: sess.cwd } : {})
      }),
    onNewSession: () => void deps.dispatchAppAction({ type: "new_session" }),
    onOpenCommandPalette: () => void deps.dispatchAppAction({ type: "open_command_palette" }),
    onOpenSettings: (tab) =>
      void deps.dispatchAppAction({ type: "open_settings", ...(tab ? { tab } : {}) }),
    onSwitchRoute: (route) => void deps.dispatchAppAction({ type: "switch_route", route }),
    onExportDiagnostics: deps.exportDiagnostics
      ? () => void deps.exportDiagnostics?.()
      : undefined,
    onCheckUpdates: () => void deps.dispatchAppAction({ type: "check_updates" }),
    onRefreshTasks: deps.refreshTasks,
    onToggleKeepAwake: () => {
      const cur = deps.getSettings();
      void deps.updateSettings({ system: { keepComputerAwake: !cur.system.keepComputerAwake } });
    },
    onToggleRunOnStartup: () => {
      const cur = deps.getSettings();
      void deps.updateSettings({ system: { runOnStartup: !cur.system.runOnStartup } });
    },
    onToggleCloseToTray: () => {
      const cur = deps.getSettings();
      void deps.updateSettings({
        system: { closeBehavior: cur.system.closeBehavior === "tray" ? "quit" : "tray" }
      });
    }
  };
}

export interface TrayRefreshControllerOptions {
  fetchSnapshot: () => Promise<BackgroundTasksSnapshot>;
  onSnapshot: (snapshot: BackgroundTasksSnapshot) => void;
  intervalMs?: number;
  resolveIntervalMs?: () => number;
}

export interface TrayRefreshController {
  refreshNow: () => Promise<BackgroundTasksSnapshot | null>;
  rerender: () => void;
  syncActiveState: (snapshot: BackgroundTasksSnapshot | null) => void;
  isTimerActive: () => boolean;
  stop: () => void;
  dispose: () => void;
}

/**
 * 纯逻辑托盘刷新控制器：仅在存在后台运行会话或待审批时维持低频定时器，无后台任务时零定时器空转。
 */
export function createTrayRefreshController(
  options: TrayRefreshControllerOptions
): TrayRefreshController {
  const normalizeInterval = (raw?: number): number =>
    typeof raw === "number" && Number.isFinite(raw) && raw >= 200 ? Math.floor(raw) : 3000;
  const baseIntervalMs = normalizeInterval(options.intervalMs);

  let activeIntervalMs = baseIntervalMs;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;
  let queued = false;
  let disposed = false;
  let lastSnapshot: BackgroundTasksSnapshot | null = null;

  const stop = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const syncActiveState = (snapshot: BackgroundTasksSnapshot | null): void => {
    lastSnapshot = snapshot;
    if (disposed) {
      stop();
      return;
    }
    const nextIntervalMs = options.resolveIntervalMs
      ? normalizeInterval(options.resolveIntervalMs())
      : baseIntervalMs;
    if (hasActiveBackgroundTasks(snapshot)) {
      if (timer !== null && activeIntervalMs !== nextIntervalMs) {
        stop();
      }
      activeIntervalMs = nextIntervalMs;
      if (timer === null) {
        timer = setInterval(() => {
          void refreshNow();
        }, activeIntervalMs);
        timer.unref?.();
      }
    } else {
      activeIntervalMs = nextIntervalMs;
      stop();
    }
  };

  const rerender = (): void => {
    if (disposed || !lastSnapshot) return;
    options.onSnapshot(lastSnapshot);
  };

  const refreshNow = async (): Promise<BackgroundTasksSnapshot | null> => {
    if (disposed) {
      stop();
      return null;
    }
    if (inFlight) {
      queued = true;
      return null;
    }
    inFlight = true;
    try {
      const snapshot = await options.fetchSnapshot();
      if (disposed) {
        stop();
        return null;
      }
      lastSnapshot = snapshot;
      options.onSnapshot(snapshot);
      syncActiveState(snapshot);
      return snapshot;
    } catch {
      return null;
    } finally {
      inFlight = false;
      if (queued && !disposed) {
        queued = false;
        void refreshNow();
      }
    }
  };

  const dispose = (): void => {
    disposed = true;
    queued = false;
    stop();
  };

  return {
    refreshNow,
    rerender,
    syncActiveState,
    isTimerActive: () => timer !== null,
    stop,
    dispose
  };
}
