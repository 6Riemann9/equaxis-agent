import type {
  BackgroundApprovalItem,
  BackgroundSessionTaskItem,
  BackgroundTasksSnapshot,
  DesktopAppAction,
  DesktopSettings,
  DesktopSettingsPatch
} from "../shared/protocol.js";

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
  onSwitchRoute?: (route: "chat" | "code" | "cowork" | "scheduled" | "customize") => void;
  onCheckUpdates?: () => void;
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
 * 根据后台任务快照生成系统托盘悬浮 Tooltip 文案。
 */
export function buildTrayTooltip(snapshot: BackgroundTasksSnapshot | null | undefined): string {
  if (!snapshot) return "Equaxis Desktop";
  const running = Math.max(0, Number(snapshot.totalRunning ?? 0));
  const pending = Math.max(
    0,
    Number(snapshot.totalPendingApprovals ?? snapshot.pendingApprovalCount ?? 0)
  );
  if (running === 0 && pending === 0) {
    return snapshot.managedByHub ? "Equaxis Desktop · Hub 常驻就绪" : "Equaxis Desktop";
  }

  const parts = ["Equaxis Desktop"];
  if (running > 0) parts.push(`运行中 ${running}`);
  if (pending > 0) parts.push(`待审批 ${pending}`);
  if (snapshot.managedByHub) parts.push("Hub 托管");
  return parts.join(" · ");
}

/**
 * 生成纯逻辑托盘上下文菜单模板：
 * 动态列出运行中后台会话耗时、待审批计数及每条待审批的「✓ 批准 / ✕ 拒绝」免开窗快捷操作。
 */
export function buildTrayMenuTemplate(
  snapshot: BackgroundTasksSnapshot | null | undefined,
  handlers: TrayMenuHandlers,
  options?: TrayMenuOptions
): TrayMenuItemTemplate[] {
  const items: TrayMenuItemTemplate[] = [];
  if (options?.appVersion) {
    items.push(
      {
        label: `Equaxis Desktop v${options.appVersion}${snapshot?.managedByHub ? " · Hub 常驻" : ""}`,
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
    const summaryParts = [`运行中 ${totalRunning}`];
    if (totalPending > 0) {
      summaryParts.push(`待审批 ${totalPending}`);
    }
    if (snapshot?.managedByHub) {
      summaryParts.push("Hub");
    }
    items.push({
      label: `后台任务（${summaryParts.join(" · ")}）`,
      enabled: false
    });

    for (const sess of activeSessions.slice(0, MAX_TRAY_SESSIONS)) {
      const displayName = truncateLabelText(sess.name?.trim() || sess.sessionId.slice(0, 8), 24);
      const elapsed = formatBackgroundElapsed(sess.elapsedMs);
      const statusText =
        sess.pendingApprovalCount > 0
          ? `待审批 ${sess.pendingApprovalCount}`
          : sess.isRunning
            ? "运行中"
            : "托管待命";
      const detachTag = sess.detached ? " · Detached" : "";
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
        label: `… 另有 ${activeSessions.length - MAX_TRAY_SESSIONS} 个后台会话`,
        enabled: false
      });
    }

    items.push({ type: "separator" });
  }

  if (approvals.length > 0) {
    items.push({
      label: `待审批请求（${approvals.length}）`,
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
        label: `✓ 批准 · ${toolLabel} (${shortId})`,
        click: () => handlers.onApprove?.(approval)
      });
      items.push({
        label: `✕ 拒绝 · ${toolLabel} (${shortId})`,
        click: () => handlers.onDeny?.(approval)
      });
    }

    if (approvals.length > MAX_TRAY_APPROVALS) {
      items.push({
        label: `… 另有 ${approvals.length - MAX_TRAY_APPROVALS} 条待审批`,
        enabled: false
      });
    }

    items.push({ type: "separator" });
  }

  const quickItems: TrayMenuItemTemplate[] = [];
  if (handlers.onNewSession) {
    quickItems.push({ label: "新建会话", click: handlers.onNewSession });
  }
  if (handlers.onSwitchRoute) {
    const switchRoute = handlers.onSwitchRoute;
    quickItems.push({
      label: "切换工作视图",
      type: "submenu",
      submenu: [
        { label: "对话模式 (Chat)", click: () => switchRoute("chat") },
        { label: "代码工作台 (Code)", click: () => switchRoute("code") },
        { label: "Cowork 协同", click: () => switchRoute("cowork") },
        { label: "定时任务", click: () => switchRoute("scheduled") },
        { label: "扩展与治理", click: () => switchRoute("customize") }
      ]
    });
  }
  if (handlers.onOpenCommandPalette) {
    quickItems.push({ label: "打开命令面板", click: handlers.onOpenCommandPalette });
  }
  if (handlers.onOpenSettings) {
    const openSettings = handlers.onOpenSettings;
    quickItems.push(
      { label: "偏好设置…", click: () => openSettings("general") },
      { label: "模型与服务商…", click: () => openSettings("models") }
    );
  }
  if (quickItems.length > 0) {
    items.push(...quickItems, { type: "separator" });
  }

  const prefItems: TrayMenuItemTemplate[] = [];
  if (handlers.onToggleKeepAwake) {
    prefItems.push({
      label: "保持电脑唤醒",
      type: "checkbox",
      checked: Boolean(options?.keepComputerAwake),
      click: handlers.onToggleKeepAwake
    });
  }
  if (handlers.onToggleRunOnStartup) {
    prefItems.push({
      label: "开机自动启动",
      type: "checkbox",
      checked: Boolean(options?.runOnStartup),
      click: handlers.onToggleRunOnStartup
    });
  }
  if (handlers.onToggleCloseToTray) {
    prefItems.push({
      label: "关闭窗口最小化到托盘",
      type: "checkbox",
      checked: Boolean(options?.closeToTray),
      click: handlers.onToggleCloseToTray
    });
  }
  if (handlers.onRefreshTasks || handlers.onCheckUpdates) {
    if (prefItems.length > 0) prefItems.push({ type: "separator" });
    if (handlers.onRefreshTasks) {
      prefItems.push({ label: "刷新后台状态", click: handlers.onRefreshTasks });
    }
    if (handlers.onCheckUpdates) {
      prefItems.push({ label: "检查更新…", click: handlers.onCheckUpdates });
    }
  }
  if (prefItems.length > 0) {
    items.push({ label: "偏好与系统", type: "submenu", submenu: prefItems }, { type: "separator" });
  }

  items.push(
    {
      label: "显示窗口",
      click: handlers.onShowWindow
    },
    {
      label: "隐藏窗口",
      click: handlers.onHideWindow
    },
    { type: "separator" },
    {
      label: "退出",
      click: handlers.onQuit
    }
  );

  return items;
}

export interface DesktopTrayMenuDeps {
  showWindow: () => Promise<void> | void;
  hideWindow: () => void;
  quit: () => void;
  dispatchAppAction: (action: DesktopAppAction) => Promise<void> | void;
  approve: (item: BackgroundApprovalItem) => void;
  deny: (item: BackgroundApprovalItem) => void;
  refreshTasks: () => void;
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
}

export interface TrayRefreshController {
  refreshNow: () => Promise<BackgroundTasksSnapshot | null>;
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
  const intervalMs =
    typeof options.intervalMs === "number" && Number.isFinite(options.intervalMs) && options.intervalMs >= 200
      ? Math.floor(options.intervalMs)
      : 3000;

  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;
  let queued = false;
  let disposed = false;

  const stop = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const syncActiveState = (snapshot: BackgroundTasksSnapshot | null): void => {
    if (disposed) {
      stop();
      return;
    }
    if (hasActiveBackgroundTasks(snapshot)) {
      if (timer === null) {
        timer = setInterval(() => {
          void refreshNow();
        }, intervalMs);
        timer.unref?.();
      }
    } else {
      stop();
    }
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
    syncActiveState,
    isTimerActive: () => timer !== null,
    stop,
    dispose
  };
}
