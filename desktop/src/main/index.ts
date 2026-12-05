import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeTheme,
  Notification,
  powerSaveBlocker,
  protocol,
  session,
  shell,
  Tray
} from "electron";
import type {
  BackgroundApprovalItem,
  BackgroundTasksSnapshot,
  BrandThemeId,
  DesktopSettings
} from "../shared/protocol.js";
import { DESKTOP_RPC_METHODS } from "../shared/rpc/registry.js";
import {
  createAppIcon,
  createTrayIcon,
  resolveAppIconFilePath,
  resolveNotificationIconPath
} from "./app-icons.js";
import {
  registerWindowsAppUserModelMetadata,
  resolveWindowsRelaunchCommand
} from "./windows-aumid.js";
import { DesktopRuntime, type DesktopRuntimeOptions } from "./desktop-runtime.js";
import { defaultEquaxisHomeDir, readDesktopSettings } from "./desktop-settings.js";
import { resolveDesktopRoot } from "./paths.js";
import {
  buildTrayMenuTemplate,
  buildTrayTooltip,
  createTrayRefreshController
} from "./tray-controller.js";

const APP_SCHEME = "equaxis";

const BRAND_WINDOW_CHROME: Record<
  BrandThemeId,
  { bg: string; topbar: string; symbol: string }
> = {
  obsidian: { bg: "#1C202C", topbar: "#171B25", symbol: "#B1B8C7" },
  celadon: { bg: "#F2F6F8", topbar: "#E9EFF3", symbol: "#4C6073" },
  atelier: { bg: "#F7F5EF", topbar: "#EFECE4", symbol: "#645D53" }
};

function resolveWindowChrome(settings: DesktopSettings) {
  const pref = settings.appearance.theme;
  const isDark =
    pref === "dark"
      ? true
      : pref === "light"
        ? false
        : nativeTheme.shouldUseDarkColors;
  if (isDark) return BRAND_WINDOW_CHROME.obsidian;
  return settings.appearance.brandTheme === "atelier"
    ? BRAND_WINDOW_CHROME.atelier
    : BRAND_WINDOW_CHROME.celadon;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};

if (!process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT) {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true
      }
    }
  ]);
}

const DESKTOP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "frame-src http://127.0.0.1:* http://localhost:* http://[::1]:* https://127.0.0.1:* https://localhost:* https://[::1]:*",
  "connect-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:* ws://127.0.0.1:* ws://localhost:* ws://[::1]:*",
  "object-src 'none'",
  "base-uri 'self'"
].join("; ");

function registerEquaxisProtocol(rendererDistDir: string): void {
  protocol.handle(APP_SCHEME, (request) => {
    const reqUrl = new URL(request.url);
    const rel = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, "");
    const rootDir = path.resolve(rendererDistDir);
    const candidate = path.resolve(rootDir, rel || "index.html");
    const inside = candidate === rootDir || candidate.startsWith(rootDir + path.sep);
    if (!inside) {
      return new Response("Forbidden", { status: 403 });
    }

    const relExt = rel ? path.extname(rel).toLowerCase() : "";
    const candidateExists = fs.existsSync(candidate) && !fs.statSync(candidate).isDirectory();
    if (!candidateExists && relExt && relExt !== ".html") {
      return new Response("Not Found", {
        status: 404,
        headers: { "X-Content-Type-Options": "nosniff" }
      });
    }

    const targetFile = candidateExists ? candidate : path.join(rootDir, "index.html");
    if (!fs.existsSync(targetFile)) {
      return new Response(
        "<!doctype html><html><body style='background:#0A0C10;color:#E6EDF3;font-family:sans-serif;padding:24px'><h2>Equaxis Desktop</h2><p>Renderer bundle missing. Run <code>npm --prefix desktop run build:renderer</code>.</p></body></html>",
        {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": DESKTOP_CSP,
            "X-Content-Type-Options": "nosniff"
          }
        }
      );
    }

    const ext = path.extname(targetFile).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "X-Content-Type-Options": "nosniff"
    };
    if (ext === ".html") {
      headers["Content-Security-Policy"] = DESKTOP_CSP;
    }
    return new Response(fs.readFileSync(targetFile), {
      status: 200,
      headers
    });
  });
}

export function registerIpcHandlers(
  runtime: DesktopRuntime,
  getMainWindow: () => BrowserWindow | null
): void {
  // 基于单源声明式注册表统一注册全部 RPC IPC 通道，消除手工维护列表的漂移风险
  for (const method of DESKTOP_RPC_METHODS) {
    ipcMain.handle(`equaxis:${method}`, async (_event, params) => {
      return await runtime.invokeRpc(method, params);
    });
  }

  ipcMain.handle("equaxis:windowAction", async (_event, action: "minimize" | "maximize" | "close") => {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return;
    if (action === "minimize") win.minimize();
    else if (action === "maximize") {
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
    } else if (action === "close") {
      win.close();
    }
  });

  ipcMain.handle("equaxis:openExternal", async (_event, rawUrl: string) => {
    const parsed = new URL(String(rawUrl));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Blocked non-HTTP external URL: ${parsed.protocol}`);
    }
    await shell.openExternal(parsed.toString());
  });

  ipcMain.handle("equaxis:openPath", async (_event, rawTargetPath: string) => {
    const raw = typeof rawTargetPath === "string" ? rawTargetPath.trim() : "";
    if (!raw || raw.includes("\0")) {
      throw new Error("Target path is required");
    }
    const target = path.resolve(raw);
    const settings = await runtime.settingsGet();
    const allowedRoots = [
      defaultEquaxisHomeDir(),
      runtime.defaultCwd,
      settings.cowork.artifactsDir,
      ...runtime.getAuthorizedWorkspaceRoots()
    ]
      .filter(Boolean)
      .map((r) => path.resolve(r));

    const isAllowed = allowedRoots.some((root) => {
      const rel = path.relative(root, target);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    });
    if (!isAllowed) {
      throw new Error(`Refusing to open path outside authorized Equaxis directories: ${raw}`);
    }
    if (!fs.existsSync(target)) {
      fs.mkdirSync(target, { recursive: true });
    }
    const st = fs.statSync(target);
    if (st.isFile()) {
      shell.showItemInFolder(target);
    } else {
      const openErr = await shell.openPath(target);
      if (openErr) {
        throw new Error(openErr);
      }
    }
  });

  ipcMain.handle("equaxis:systemFlashAttention", async () => {
    const win = getMainWindow();
    if (win && !win.isDestroyed() && !win.isFocused()) {
      win.flashFrame(true);
    }
  });
}

interface E2eIsolationConfig {
  disableTray: boolean;
  userDataDir?: string;
  runtimeOptions: Partial<DesktopRuntimeOptions>;
}

/**
 * 仅在未打包的开发/测试态读取可选 E2E 隔离环境变量，覆盖运行时目录与 CLI 入口；
 * 打包态或未配置任何 E2E 变量时保持 100% 原生产行为。
 */
function resolveE2eIsolationConfig(): E2eIsolationConfig {
  if (app.isPackaged) {
    return { disableTray: false, runtimeOptions: {} };
  }

  const rawHome = process.env.EQUAXIS_E2E_HOME?.trim();
  const rawCwd = process.env.EQUAXIS_E2E_CWD?.trim();
  const rawAgentCli = process.env.EQUAXIS_E2E_AGENT_CLI?.trim();
  const disableTray =
    process.env.EQUAXIS_E2E_DISABLE_TRAY === "1" ||
    process.env.EQUAXIS_E2E_DISABLE_TRAY === "true";

  const runtimeOptions: Partial<DesktopRuntimeOptions> = {};
  if (rawCwd) {
    runtimeOptions.defaultCwd = path.resolve(rawCwd);
  }
  if (rawAgentCli) {
    runtimeOptions.agentCliPath = path.resolve(rawAgentCli);
  }

  let userDataDir: string | undefined;
  if (rawHome) {
    const e2eHomeDir = path.resolve(rawHome);
    const equaxisDir = path.join(e2eHomeDir, ".equaxis");
    const piAgentDir = path.join(e2eHomeDir, ".pi", "agent");
    userDataDir = path.join(e2eHomeDir, "electron-user-data");
    fs.mkdirSync(equaxisDir, { recursive: true });
    fs.mkdirSync(piAgentDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    if (!process.env.PI_CODING_AGENT_DIR?.trim()) {
      process.env.PI_CODING_AGENT_DIR = piAgentDir;
    }
    if (!process.env.EQUAXIS_HOME?.trim()) {
      process.env.EQUAXIS_HOME = e2eHomeDir;
    }

    Object.assign(runtimeOptions, {
      settingsFile: path.join(equaxisDir, "desktop-settings.json"),
      projectsFile: path.join(equaxisDir, "desktop-projects.json"),
      uiStateFile: path.join(equaxisDir, "desktop-ui-state.json"),
      hooksGlobalFile: path.join(equaxisDir, "hooks.json"),
      mcpServersFile: path.join(equaxisDir, "mcp-servers.json"),
      userSkillsDir: path.join(equaxisDir, "skills"),
      schedulesFile: path.join(equaxisDir, "desktop-schedules.json"),
      scheduleRunsFile: path.join(equaxisDir, "desktop-schedule-runs.json"),
      connectorPoliciesFile: path.join(equaxisDir, "desktop-connector-policies.json"),
      sshConfigFile: path.join(e2eHomeDir, ".ssh", "config"),
      scratchSessionsDir: path.join(equaxisDir, "scratch-sessions"),
      teleportStateDir: path.join(equaxisDir, "teleport"),
      piAgentHomeDir: piAgentDir
    });
  }

  return { disableTray, userDataDir, runtimeOptions };
}

function bringWindowToFront(win: BrowserWindow, isE2e: boolean): void {
  if (win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.moveTop();
  if (process.platform === "win32" && !isE2e) {
    // 穿透 Windows 11 后台进程聚焦保护，瞬间置顶聚焦后立刻恢复普通层级
    win.setAlwaysOnTop(true);
    win.focus();
    win.setAlwaysOnTop(false);
  } else {
    win.focus();
  }
}

async function bootstrapElectronApp(): Promise<void> {
  const e2eConfig = resolveE2eIsolationConfig();
  const isE2e = Boolean(e2eConfig.userDataDir);
  const winAppUserModelId = app.isPackaged ? "dev.equaxis.desktop" : "dev.equaxis.desktop.live";
  if (process.platform === "win32") {
    app.setAppUserModelId(winAppUserModelId);
  }
  if (!isE2e && !app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  if (e2eConfig.userDataDir) {
    app.setPath("userData", e2eConfig.userDataDir);
  }

  const desktopRoot = resolveDesktopRoot(import.meta.url);
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const preloadPath = path.resolve(currentDir, "../preload/index.cjs");
  const rendererDistDir = path.join(desktopRoot, "dist", "renderer");

  let mainWindow: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let trayEnabled = !e2eConfig.disableTray;
  let powerBlockerId: number | null = null;
  let currentSettings: DesktopSettings = readDesktopSettings(
    e2eConfig.runtimeOptions.settingsFile
  );
  const runningSessions = new Set<string>();
  let isQuitting = false;
  let electronReady = false;
  let lastTraySnapshot: BackgroundTasksSnapshot | null = null;
  let cachedNotificationIconPath: string | null = null;

  const resolveCachedNotificationIconPath = (): string | null => {
    if (cachedNotificationIconPath && fs.existsSync(cachedNotificationIconPath)) {
      return cachedNotificationIconPath;
    }
    let userDataDir: string | undefined;
    try {
      userDataDir = app.getPath("userData");
    } catch {
      userDataDir = undefined;
    }
    cachedNotificationIconPath = resolveNotificationIconPath(currentDir, userDataDir);
    return cachedNotificationIconPath;
  };

  const renderTray = (snapshot: BackgroundTasksSnapshot | null): void => {
    lastTraySnapshot = snapshot;
    if (!tray || !trayEnabled) return;
    try {
      tray.setToolTip(buildTrayTooltip(snapshot));
      tray.setContextMenu(
        Menu.buildFromTemplate(
          buildTrayMenuTemplate(snapshot, {
            onShowWindow: () => {
              void showOrCreateWindow();
            },
            onHideWindow: () => {
              mainWindow?.hide();
            },
            onQuit: () => {
              isQuitting = true;
              app.quit();
            },
            onApprove: (item) => {
              void handleTrayApprovalDecision(item, "approve");
            },
            onDeny: (item) => {
              void handleTrayApprovalDecision(item, "deny");
            }
          })
        )
      );
    } catch {
      // 无图形托盘环境或销毁竞态安全忽略
    }
  };

  const trayRefreshController = createTrayRefreshController({
    fetchSnapshot: async () => await runtime.backgroundTasksSnapshot(),
    onSnapshot: (snapshot) => {
      renderTray(snapshot);
    },
    intervalMs: 3000
  });

  const handleTrayApprovalDecision = async (
    item: BackgroundApprovalItem,
    decision: "approve" | "deny"
  ): Promise<void> => {
    try {
      await runtime.backgroundApprovalResolve({
        approvalId: item.id,
        decision,
        ...(item.sessionId ? { sessionId: item.sessionId } : {}),
        ...(item.cwd ? { cwd: item.cwd } : {})
      });
    } catch {
      // 忽略单次免开窗审批调用异常，随后刷新托盘状态
    } finally {
      await trayRefreshController.refreshNow();
    }
  };

  const ensureTrayCreated = (): void => {
    if (tray) return;
    try {
      tray = new Tray(createTrayIcon(currentDir));
      renderTray(lastTraySnapshot);
      tray.on("click", () => {
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
          mainWindow.hide();
        } else {
          void showOrCreateWindow();
        }
      });
    } catch {
      // 无图形托盘环境（如无头 Linux 测试）安全跳过
    }
  };

  const syncPowerSaveBlocker = (): void => {
    const shouldStayAwake =
      Boolean(currentSettings.system.keepComputerAwake) ||
      (Boolean(currentSettings.code.keepAwakeWhileWorking) && runningSessions.size > 0);
    try {
      if (shouldStayAwake && powerBlockerId === null) {
        powerBlockerId = powerSaveBlocker.start("prevent-app-suspension");
      } else if (!shouldStayAwake && powerBlockerId !== null) {
        if (powerSaveBlocker.isStarted(powerBlockerId)) {
          powerSaveBlocker.stop(powerBlockerId);
        }
        powerBlockerId = null;
      }
    } catch {
      // ignore unsupported platform power blocker errors
    }
  };

  const applySystemSettings = (settings: DesktopSettings): void => {
    currentSettings = settings;
    if (!electronReady) return;

    try {
      if (app.isPackaged) {
        app.setLoginItemSettings({ openAtLogin: Boolean(settings.system.runOnStartup) });
      }
    } catch {
      // ignore login item unsupported error
    }

    if (!e2eConfig.disableTray) {
      try {
        globalShortcut.unregisterAll();
        const rawShortcut = settings.system.quickEntryShortcut?.trim();
        if (rawShortcut) {
          const accelerator = rawShortcut.replace(/\bCtrl\b/gi, "CommandOrControl");
          globalShortcut.register(accelerator, () => {
            void showOrCreateWindow();
          });
        }
      } catch {
        // ignore invalid or conflicted OS shortcut
      }
    }

    trayEnabled = !e2eConfig.disableTray && Boolean(settings.system.systemTray);
    if (trayEnabled) {
      ensureTrayCreated();
      void trayRefreshController.refreshNow();
    } else {
      trayRefreshController.stop();
      if (tray) {
        tray.destroy();
        tray = null;
      }
    }

    if (mainWindow && !mainWindow.isDestroyed()) {
      const chrome = resolveWindowChrome(settings);
      try {
        mainWindow.setBackgroundColor(chrome.bg);
        if (process.platform === "win32" || process.platform === "linux") {
          mainWindow.setTitleBarOverlay({
            color: chrome.topbar,
            symbolColor: chrome.symbol,
            height: 38
          });
        }
      } catch {
        // 忽略不支持动态覆写窗口标题栏外观的平台异常
      }
    }

    syncPowerSaveBlocker();

    try {
      if (settings.system.proxyMode === "direct") {
        void session.defaultSession.setProxy({ mode: "direct" });
      } else if (settings.system.proxyMode === "custom" && settings.system.proxyUrl) {
        void session.defaultSession.setProxy({
          mode: "fixed_servers",
          proxyRules: settings.system.proxyUrl,
          proxyBypassRules: settings.system.proxyBypassRules || "<local>"
        });
      } else {
        void session.defaultSession.setProxy({ mode: "system" });
      }
    } catch {
      // ignore unsupported session proxy error
    }
  };

  const runtime = new DesktopRuntime({
    ...e2eConfig.runtimeOptions,
    desktopRoot,
    onSettingsChanged: (nextSettings) => {
      applySystemSettings(nextSettings);
    },
    isWindowFocused: () =>
      Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()),
    showNativeNotification: ({ title, body }) => {
      if (!Notification.isSupported()) return false;
      const iconPath = resolveCachedNotificationIconPath();
      const fallbackIcon = !iconPath ? createAppIcon(currentDir) : null;
      const icon = iconPath ?? (fallbackIcon && !fallbackIcon.isEmpty() ? fallbackIcon : undefined);
      const n = new Notification({
        title,
        body,
        ...(icon ? { icon } : {}),
        silent: true
      });
      n.on("click", () => {
        void showOrCreateWindow();
      });
      n.show();
      return true;
    },
    flashAttention: () => {
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) {
        mainWindow.flashFrame(true);
      }
    },
    pickDirectoryImpl: async () => {
      const targetWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const result = targetWin
        ? await dialog.showOpenDialog(targetWin, {
            properties: ["openDirectory", "createDirectory"]
          })
        : await dialog.showOpenDialog({
            properties: ["openDirectory", "createDirectory"]
          });
      if (result.canceled || result.filePaths.length === 0) return null;
      return result.filePaths[0];
    }
  });

  const emitToRenderer = (channel: string, payload: unknown): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send(channel, payload);
  };

  const unsubPtyData = runtime.onPtyData((ev) => emitToRenderer("equaxis:event:pty.data", ev));
  const unsubPtyExit = runtime.onPtyExit((ev) => emitToRenderer("equaxis:event:pty.exit", ev));
  const unsubAgent = runtime.onAgentEvent((ev) => {
    if (ev.type === "status") {
      if (ev.isRunning) runningSessions.add(ev.sessionId);
      else runningSessions.delete(ev.sessionId);
      syncPowerSaveBlocker();
      if (trayEnabled) void trayRefreshController.refreshNow();
    } else if (ev.type === "agent_end") {
      runningSessions.delete(ev.sessionId);
      syncPowerSaveBlocker();
      if (trayEnabled) void trayRefreshController.refreshNow();
    } else if (
      trayEnabled &&
      (ev.type === "approval_requested" ||
        ev.type === "approval_resolved" ||
        ev.type === "error")
    ) {
      void trayRefreshController.refreshNow();
    }
    emitToRenderer("equaxis:event:agent.event", ev);
  });
  const unsubPreview = runtime.onPreviewEvent((ev) =>
    emitToRenderer("equaxis:event:preview.event", ev)
  );

  const createMainWindow = async (): Promise<BrowserWindow> => {
    const initialChrome = resolveWindowChrome(currentSettings);
    const icoFilePath = resolveAppIconFilePath(currentDir);
    const appIcon = createAppIcon(currentDir);
    const win = new BrowserWindow({
      width: 1440,
      height: 920,
      minWidth: 1024,
      minHeight: 680,
      show: false,
      ...(icoFilePath ? { icon: icoFilePath } : !appIcon.isEmpty() ? { icon: appIcon } : {}),
      backgroundColor: initialChrome.bg,
      titleBarStyle: "hidden",
      ...(process.platform === "win32" || process.platform === "linux"
        ? {
            titleBarOverlay: {
              color: initialChrome.topbar,
              symbolColor: initialChrome.symbol,
              height: 38
            }
          }
        : {}),
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false
      }
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith("http://") || url.startsWith("https://")) {
        void shell.openExternal(url);
      }
      return { action: "deny" };
    });

    if (!appIcon.isEmpty()) {
      win.setIcon(appIcon);
    }
    if (process.platform === "win32" && !isE2e && icoFilePath) {
      const relaunchCommand = resolveWindowsRelaunchCommand({
        envCommand: process.env.EQUAXIS_RELAUNCH_COMMAND,
        isPackaged: app.isPackaged,
        execPath: process.execPath,
        mainEntryPath: path.resolve(currentDir, "index.mjs")
      });
      win.setAppDetails({
        appId: winAppUserModelId,
        appIconPath: icoFilePath,
        appIconIndex: 0,
        relaunchCommand,
        relaunchDisplayName: "Equaxis Desktop"
      });
    }

    win.once("ready-to-show", () => {
      bringWindowToFront(win, isE2e);
    });

    win.on("focus", () => {
      win.flashFrame(false);
    });

    win.on("close", (event) => {
      if (
        !isQuitting &&
        currentSettings.system.closeBehavior === "tray" &&
        trayEnabled &&
        tray
      ) {
        event.preventDefault();
        win.hide();
      }
    });

    win.on("closed", () => {
      if (mainWindow === win) {
        mainWindow = null;
      }
    });

    mainWindow = win;
    const devUrl = process.env.EQUAXIS_DEV_URL?.trim() || process.env.VITE_DEV_SERVER_URL?.trim();
    if (devUrl) {
      await win.loadURL(devUrl);
    } else {
      await win.loadURL(`${APP_SCHEME}://app/index.html`);
    }

    if (!win.isDestroyed() && !win.isVisible()) {
      bringWindowToFront(win, isE2e);
    }

    return win;
  };

  const showOrCreateWindow = async (): Promise<void> => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      bringWindowToFront(mainWindow, isE2e);
      return;
    }
    await createMainWindow();
  };

  if (!isE2e) {
    app.on("second-instance", () => {
      if (electronReady) {
        void showOrCreateWindow();
      }
    });
  }

  let cleanupPromise: Promise<void> | null = null;
  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      trayRefreshController.dispose();
      unsubPtyData();
      unsubPtyExit();
      unsubAgent();
      unsubPreview();
      try {
        globalShortcut.unregisterAll();
      } catch {
        // ignore
      }
      if (powerBlockerId !== null) {
        try {
          if (powerSaveBlocker.isStarted(powerBlockerId)) {
            powerSaveBlocker.stop(powerBlockerId);
          }
        } catch {
          // ignore
        }
        powerBlockerId = null;
      }
      if (tray) {
        tray.destroy();
        tray = null;
      }
      await runtime.dispose();
    })();
    return cleanupPromise;
  };

  await app.whenReady();
  electronReady = true;
  if (process.platform === "win32" && !isE2e) {
    void registerWindowsAppUserModelMetadata({
      appUserModelId: winAppUserModelId,
      displayName: "Equaxis Desktop",
      iconPath: resolveCachedNotificationIconPath()
    });
  }
  if (process.platform === "darwin" && app.dock) {
    const dockIcon = createAppIcon(currentDir);
    if (!dockIcon.isEmpty()) {
      app.dock.setIcon(dockIcon);
    }
  }

  registerEquaxisProtocol(rendererDistDir);
  registerIpcHandlers(runtime, () => mainWindow);

  applySystemSettings(await runtime.settingsGet());

  await createMainWindow();

  app.on("activate", () => {
    void showOrCreateWindow();
  });

  app.on("before-quit", (event) => {
    if (isQuitting) return;
    isQuitting = true;
    event.preventDefault();
    void cleanup().finally(() => {
      app.exit(0);
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });
}

if (!process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT) {
  void bootstrapElectronApp();
}
