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
  nativeImage,
  powerSaveBlocker,
  protocol,
  shell,
  Tray
} from "electron";
import type { DesktopSettings } from "../shared/protocol.js";
import { DesktopRuntime } from "./desktop-runtime.js";
import { defaultEquaxisHomeDir, readDesktopSettings } from "./desktop-settings.js";
import { resolveDesktopRoot } from "./paths.js";

const APP_SCHEME = "equaxis";
const EQUAXIS_OBSIDIAN_BG = "#111418";
const EQUAXIS_TOPBAR_BG = "#0C0F13";
const EQUAXIS_SYMBOL_COLOR = "#98A6B8";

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

function createTrayIcon() {
  // 16x16 Equaxis Obsidian + 玉青平衡坐标轴几何 SVG 托盘图标
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">',
    '<rect width="16" height="16" rx="4" fill="#111418"/>',
    '<rect x="0.8" y="0.8" width="14.4" height="14.4" rx="3.4" fill="none" stroke="#22B8A6" stroke-opacity="0.45" stroke-width="1"/>',
    '<path d="M8 3.2v9.6M3.5 5.8h9M3.5 10.2h9" stroke="#22B8A6" stroke-width="1.35" stroke-linecap="round"/>',
    '<polygon points="8,6.2 9.8,8 8,9.8 6.2,8" fill="#E6EDF5"/>',
    "</svg>"
  ].join("");
  const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
  return nativeImage.createFromDataURL(dataUrl);
}

const DESKTOP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "frame-src http://127.0.0.1:* http://localhost:* http://[::1]:*",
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

function registerIpcHandlers(
  runtime: DesktopRuntime,
  getMainWindow: () => BrowserWindow | null
): void {
  const rpcMethods = [
    "getBootstrap",
    "pickDirectory",
    "fsTree",
    "fsSearch",
    "fsRead",
    "fsWrite",
    "gitStatus",
    "gitDiff",
    "gitWorktrees",
    "gitWorktreeCreate",
    "gitWorktreeRemove",
    "gitDiscard",
    "ptySpawn",
    "ptyWrite",
    "ptyResize",
    "ptyKill",
    "setPermissionMode",
    "sessionsList",
    "sessionsRead",
    "sessionsCreate",
    "agentSend",
    "agentAbort",
    "agentCompact",
    "agentSetModel",
    "agentSetThinkingLevel",
    "modelsList",
    "commandsList",
    "harnessSnapshot",
    "memoryStats",
    "memorySearch",
    "memoryGraph",
    "memoryEntity",
    "approvalsList",
    "approvalsResolve",
    "previewState",
    "previewStart",
    "previewStop",
    "sessionMetaList",
    "sessionMetaUpdate",
    "sshHostsList",
    "scheduledList",
    "scheduledUpsert",
    "scheduledDelete",
    "schedulesRunNow",
    "companionOverview",
    "companionSubmitTask",
    "connectorPoliciesGet",
    "connectorPoliciesSet",
    "sideChatAsk",
    "settingsGet",
    "settingsUpdate",
    "privacyOverview",
    "usageSummary",
    "storageStats",
    "storageClearCache",
    "mcpServersGet",
    "mcpServersSave",
    "skillsList",
    "skillsUpsert",
    "skillsDelete",
    "extensionsList",
    "extensionsUpdate",
    "settingsExport",
    "settingsImport"
  ] as const;

  for (const method of rpcMethods) {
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

async function bootstrapElectronApp(): Promise<void> {
  const desktopRoot = resolveDesktopRoot(import.meta.url);
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const preloadPath = path.resolve(currentDir, "../preload/index.cjs");
  const rendererDistDir = path.join(desktopRoot, "dist", "renderer");

  let mainWindow: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let trayEnabled = true;
  let powerBlockerId: number | null = null;
  let currentSettings: DesktopSettings = readDesktopSettings();
  const runningSessions = new Set<string>();
  let isQuitting = false;
  let electronReady = false;

  const ensureTrayCreated = (): void => {
    if (tray) return;
    try {
      tray = new Tray(createTrayIcon());
      tray.setToolTip("Equaxis Desktop");
      tray.setContextMenu(
        Menu.buildFromTemplate([
          {
            label: "显示 Equaxis Desktop",
            click: () => {
              void showOrCreateWindow();
            }
          },
          {
            label: "隐藏窗口",
            click: () => {
              mainWindow?.hide();
            }
          },
          { type: "separator" },
          {
            label: "退出",
            click: () => {
              isQuitting = true;
              app.quit();
            }
          }
        ])
      );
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

    trayEnabled = Boolean(settings.system.systemTray);
    if (trayEnabled) {
      ensureTrayCreated();
    } else if (tray) {
      tray.destroy();
      tray = null;
    }

    syncPowerSaveBlocker();
  };

  const runtime = new DesktopRuntime({
    desktopRoot,
    onSettingsChanged: (nextSettings) => {
      applySystemSettings(nextSettings);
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
    } else if (ev.type === "agent_end") {
      runningSessions.delete(ev.sessionId);
      syncPowerSaveBlocker();
    }
    emitToRenderer("equaxis:event:agent.event", ev);
  });
  const unsubPreview = runtime.onPreviewEvent((ev) =>
    emitToRenderer("equaxis:event:preview.event", ev)
  );

  const createMainWindow = async (): Promise<BrowserWindow> => {
    const win = new BrowserWindow({
      width: 1440,
      height: 920,
      minWidth: 1024,
      minHeight: 680,
      show: false,
      backgroundColor: EQUAXIS_OBSIDIAN_BG,
      titleBarStyle: "hidden",
      ...(process.platform === "win32" || process.platform === "linux"
        ? {
            titleBarOverlay: {
              color: EQUAXIS_TOPBAR_BG,
              symbolColor: EQUAXIS_SYMBOL_COLOR,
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

    win.once("ready-to-show", () => {
      win.show();
    });

    win.on("focus", () => {
      win.flashFrame(false);
    });

    win.on("close", (event) => {
      if (!isQuitting && trayEnabled && tray) {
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

    return win;
  };

  const showOrCreateWindow = async (): Promise<void> => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      return;
    }
    await createMainWindow();
  };

  let cleanupPromise: Promise<void> | null = null;
  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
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

void bootstrapElectronApp();
