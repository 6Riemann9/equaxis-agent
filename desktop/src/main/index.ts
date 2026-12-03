import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  protocol,
  shell,
  Tray
} from "electron";
import { DesktopRuntime } from "./desktop-runtime.js";
import { resolveDesktopRoot } from "./paths.js";

const APP_SCHEME = "equaxis";
const WARM_CHARCOAL_BG = "#1E1E1D";
const WARM_TOPBAR_BG = "#191918";
const WARM_SYMBOL_COLOR = "#A6A49E";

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
  // 16x16 Obsidian + Indigo/Cyan 极简矢量 SVG 托盘图标，避免外部资源路径缺失
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">',
    '<rect width="16" height="16" rx="4" fill="#0A0C10"/>',
    '<rect x="1" y="1" width="14" height="14" rx="3.2" fill="none" stroke="#6366F1" stroke-width="1.2"/>',
    '<path d="M4.5 5.2h7M4.5 8h5.2M4.5 10.8h7" stroke="#22D3EE" stroke-width="1.5" stroke-linecap="round"/>',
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
    "sideChatAsk"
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
}

async function bootstrapElectronApp(): Promise<void> {
  const desktopRoot = resolveDesktopRoot(import.meta.url);
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const preloadPath = path.resolve(currentDir, "../preload/index.cjs");
  const rendererDistDir = path.join(desktopRoot, "dist", "renderer");

  let mainWindow: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let isQuitting = false;

  const runtime = new DesktopRuntime({
    desktopRoot,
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
  const unsubAgent = runtime.onAgentEvent((ev) => emitToRenderer("equaxis:event:agent.event", ev));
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
      backgroundColor: WARM_CHARCOAL_BG,
      titleBarStyle: "hidden",
      ...(process.platform === "win32" || process.platform === "linux"
        ? {
            titleBarOverlay: {
              color: WARM_TOPBAR_BG,
              symbolColor: WARM_SYMBOL_COLOR,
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
      if (tray) {
        tray.destroy();
        tray = null;
      }
      await runtime.dispose();
    })();
    return cleanupPromise;
  };

  await app.whenReady();

  registerEquaxisProtocol(rendererDistDir);
  registerIpcHandlers(runtime, () => mainWindow);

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
