import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as electronNs from "electron";
import {
  app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeTheme,
  Notification, powerSaveBlocker, protocol, session, shell, Tray
} from "electron";
import { resolveNetworkProfilePolicy } from "../shared/network-profile.js";
import {
  COWORK_ENABLED,
  type BackgroundApprovalItem,
  type BackgroundTasksSnapshot,
  type BrandThemeId,
  type DesktopAppAction,
  type DesktopSettings,
  type SystemReloadMode,
  type SystemReloadResult
} from "../shared/protocol.js";
import { DESKTOP_RPC_METHODS } from "../shared/rpc/registry.js";
import { QuickEntryBinding } from "./quick-entry.js";
import { startDevUiInspector } from "./dev-ui-inspector.js";
import { MascotWindow } from "./mascot-window.js";
import { detectQuickEntryApp } from "./quick-entry-windows.js";
import { createAppIcon, createTrayIcon, resolveAppIconFilePath, resolveNotificationIconPath } from "./app-icons.js";
import {
  MCP_SANDBOX_SCHEME,
  MCP_SANDBOX_SCHEME_PRIVILEGE,
  registerMcpSandboxDoc,
  registerMcpSandboxProtocol
} from "./mcp-sandbox-protocol.js";
import {
  assertTrustedIpcSender,
  createRateLimitedWindowOpenHandler,
  installSessionPermissionHandlers,
  installWebContentsNavigationGuards,
  isTrustedAppOrigin,
  resolveIsTrulyPackaged,
  resolveMainWindowEntryUrl
} from "./security-hardening.js";
import {
  registerWindowsAppUserModelMetadata,
  resolveWindowsAppUserModelId,
  resolveWindowsRelaunchCommand
} from "./windows-aumid.js";
import { DesktopRuntime, type DesktopRuntimeOptions } from "./desktop-runtime.js";
import { defaultEquaxisHomeDir, readDesktopSettings, resolvePiAgentDir } from "./desktop-settings.js";
import { importRepoModule, resolveDesktopRoot, resolveRepoRoot } from "./paths.js";
import { defaultStartupTracer, installStartupWarningFilter, markStartupStage } from "./startup-trace.js";
import { createDesktopTrayMenuHandlers, createTrayRefreshController, refreshTrayPresentation } from "./tray-controller.js";
import { deepLinkToAppAction, deepLinkToEventPayload, extractDeepLinkFromArgv, parseEquaxisDeepLink } from "./deep-link.js";
import {
  buildAppRelaunchOptions,
  computeMainArtifactsSignature,
  decideSystemReloadAction,
  DEV_SUPERVISOR_RESTART_EXIT_CODE,
  resolveRelaunchStrategy,
  runWithTimeout
} from "./window-shell-helpers.js";
import type { ScreenLike } from "./window-bounds.js";
import {
  extractAgentEventScope,
  extractPreviewEventScope,
  extractPtyEventScope,
  registerWebContentsContextMenu,
  WindowManager
} from "./window-manager.js";

const APP_SCHEME = "equaxis";

const BRAND_WINDOW_CHROME: Record<
  BrandThemeId,
  { bg: string; topbar: string; symbol: string }
> = {
  obsidian: { bg: "#191B20", topbar: "#15181D", symbol: "#B1B8C7" },
  celadon: { bg: "#FBFCFD", topbar: "#F5F6F8", symbol: "#35404E" },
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
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};

if (!process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT) {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
    },
    MCP_SANDBOX_SCHEME_PRIVILEGE
  ]);
}

const DESKTOP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `frame-src ${MCP_SANDBOX_SCHEME}: blob: http://127.0.0.1:* http://localhost:* https://127.0.0.1:* https://localhost:*`,
  "media-src 'self' data: blob:",
  // 允许渲染层直接请求同源与本地 loopback TTS / HTTPS 远端端点，阻止非本机明文 HTTP 与未授权协议
  "connect-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:* https:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join("; ");

function resolveCanonicalNearestPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    let probe = resolved;
    const tail: string[] = [];
    while (true) {
      const parent = path.dirname(probe);
      tail.unshift(path.basename(probe));
      if (parent === probe) break;
      probe = parent;
      try {
        return path.resolve(fs.realpathSync.native(probe), ...tail);
      } catch {
        // catch-ok: 尚未创建的祖先目录继续向上回溯直至命中最近存在的真实父目录
      }
    }
    return resolved;
  }
}

function isPathWithinRoot(rootDir: string, targetPath: string): boolean {
  const normRoot = process.platform === "win32" ? rootDir.toLowerCase() : rootDir;
  const normTarget = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
  const rel = path.relative(normRoot, normTarget);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function registerEquaxisProtocol(rendererDistDir: string): void {
  protocol.handle(APP_SCHEME, (request) => {
    let reqUrl: URL;
    try {
      reqUrl = new URL(request.url);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    let rel: string;
    try {
      rel = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, "");
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    const rootDir = path.resolve(rendererDistDir);
    const realRootDir = resolveCanonicalNearestPath(rootDir);
    const candidate = path.resolve(rootDir, rel || "index.html");
    const realCandidate = resolveCanonicalNearestPath(candidate);
    if (!isPathWithinRoot(rootDir, candidate) || !isPathWithinRoot(realRootDir, realCandidate)) {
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
    const realTargetFile = resolveCanonicalNearestPath(targetFile);
    if (!isPathWithinRoot(realRootDir, realTargetFile)) {
      return new Response("Forbidden", { status: 403 });
    }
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
      headers["Cache-Control"] = "no-store";
    }
    return new Response(fs.readFileSync(targetFile), {
      status: 200,
      headers
    });
  });
}

export type IpcWindowProvider = WindowManager | (() => BrowserWindow | null);

export interface RegisterIpcHandlersOptions {
  mascot?: Pick<MascotWindow, "gesture" | "remark" | "resetPosition">;
  quickEntry?: QuickEntryBinding;
  onReload?: (params?: { mode?: SystemReloadMode }) => Promise<SystemReloadResult>;
}

export function registerIpcHandlers(
  runtime: DesktopRuntime,
  windowProvider: IpcWindowProvider,
  options?: RegisterIpcHandlersOptions
): void {
  const isPackaged = isTrulyPackagedApp();
  const windowManager = typeof windowProvider === "function" ? null : windowProvider;
  const getMainWindow = typeof windowProvider === "function" ? windowProvider : () => windowProvider.getPrimaryWindow();
  const getManagedWindows = windowManager ? () => windowManager.getManagedWindows() : undefined;

  const resolveSenderWindow = (event: Electron.IpcMainInvokeEvent): BrowserWindow | null => {
    const wc = event?.sender;
    if (windowManager && wc) {
      const managed = windowManager.getWindowByWebContents(wc)?.win;
      if (managed) return managed;
    }
    const fromWc = (BrowserWindow as unknown as { fromWebContents?: (w: unknown) => BrowserWindow | null })?.fromWebContents;
    return (typeof fromWc === "function" && wc ? fromWc(wc) : null) ?? getMainWindow();
  };

  const handleTrusted = (channel: string, handler: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown) => {
    ipcMain.handle(channel, async (event, ...args) => {
      assertTrustedIpcSender(event, { getMainWindow, ...(getManagedWindows ? { getManagedWindows } : {}), isPackaged, env: process.env, appScheme: APP_SCHEME });
      return await handler(event, ...args);
    });
  };
  for (const method of DESKTOP_RPC_METHODS) {
    handleTrusted(`equaxis:${method}`, (_event, params) => {
      const shortcut = method === "settingsUpdate" ? params?.patch?.system?.quickEntryShortcut : undefined;
      const invoke = () => runtime.invokeRpc(method, params);
      return options?.quickEntry && typeof shortcut === "string"
        ? options.quickEntry.save(shortcut, invoke)
        : invoke();
    });
  }
  handleTrusted("equaxis:quickEntryStatus", (_event, rejected) =>
    options?.quickEntry?.report(rejected) ?? { state: "unsupported" });
  handleTrusted("equaxis:quickEntryDetect", (event, combo) => {
    const win = resolveSenderWindow(event);
    if (!win) return null;
    return detectQuickEntryApp(win, options?.quickEntry?.diagnosticCombo(combo) ?? null);
  });
  handleTrusted("equaxis:windowAction", (event, action: "minimize" | "maximize" | "close") => {
    const win = resolveSenderWindow(event);
    if (!win || win.isDestroyed?.()) return;
    if (action === "minimize") win.minimize();
    else if (action === "maximize") { if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
    else if (action === "close") win.close();
  });
  handleTrusted("equaxis:windowOpenSession", async (_event, input) => {
    if (!windowManager) throw new Error("WindowManager is not available");
    return await windowManager.openSessionWindow(input);
  });
  handleTrusted("equaxis:windowSetScope", (event, input) =>
    windowManager ? windowManager.setWindowScope({ windowId: typeof input?.windowId === "string" ? input.windowId : undefined, webContents: event?.sender }, input ?? {}) : null
  );
  handleTrusted("equaxis:windowList", () => (windowManager ? windowManager.listWindows() : []));
  handleTrusted("equaxis:mascotGesture", (event, action) => options?.mascot?.gesture(resolveSenderWindow(event), action));
  handleTrusted("equaxis:mascotRemark", (event, kind) => options?.mascot?.remark(resolveSenderWindow(event), kind));
  handleTrusted("equaxis:resetMascotPosition", () => options?.mascot?.resetPosition());
  handleTrusted("equaxis:openExternal", async (_event, rawUrl: string) => {
    const parsed = new URL(String(rawUrl));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`Blocked non-HTTP external URL: ${parsed.protocol}`);
    if (parsed.username || parsed.password) throw new Error("Blocked external URL with embedded credentials");
    await shell.openExternal(parsed.toString());
  });
  handleTrusted("equaxis:openPath", async (_event, rawTargetPath: string, options?: { mode?: "reveal" | "open" }) => {
    const raw = typeof rawTargetPath === "string" ? rawTargetPath.trim() : "";
    if (!raw || raw.includes("\0")) throw new Error("Target path is required");
    const target = path.resolve(raw);
    const settings = await runtime.settingsGet();
    const allowedRoots = [defaultEquaxisHomeDir(), runtime.defaultCwd, settings.cowork.artifactsDir, ...runtime.getAuthorizedWorkspaceRoots()]
      .filter(Boolean).map((r) => path.resolve(r));
    const realTarget = resolveCanonicalNearestPath(target);
    const realRoots = allowedRoots.map((r) => resolveCanonicalNearestPath(r));
    // 先校验 canonical 边界再检测文件存在性，避免越界路径信息探测及 symlink/macOS /var 误拦截
    if (!realRoots.some((realRoot) => isPathWithinRoot(realRoot, realTarget)) && !runtime.isAuthorizedReadPath(realTarget)) {
      throw new Error(`Refusing to open path outside authorized Equaxis directories: ${raw}`);
    }
    if (!fs.existsSync(realTarget)) throw new Error(`Target path does not exist: ${raw}`);
    if (fs.statSync(realTarget).isFile()) {
      if (options?.mode === "open") {
        const openErr = await shell.openPath(realTarget);
        if (openErr) throw new Error(openErr);
      } else {
        shell.showItemInFolder(realTarget);
      }
    } else {
      const openErr = await shell.openPath(realTarget);
      if (openErr) throw new Error(openErr);
    }
  });
  handleTrusted("equaxis:systemFlashAttention", (event) => {
    const win = resolveSenderWindow(event);
    if (win && !win.isDestroyed?.() && !win.isFocused?.()) win.flashFrame?.(true);
  });
  const resolveElectronClipboard = () => {
    const ns = electronNs as unknown as {
      clipboard?: Electron.Clipboard;
      default?: { clipboard?: Electron.Clipboard };
    };
    return ns.clipboard ?? ns.default?.clipboard ?? null;
  };
  handleTrusted("equaxis:clipboardReadText", () => {
    const nativeClipboard = resolveElectronClipboard();
    if (!nativeClipboard) {
      throw new Error("Electron clipboard is unavailable");
    }
    return nativeClipboard.readText();
  });
  handleTrusted("equaxis:clipboardWriteText", (_event, text: unknown) => {
    if (typeof text !== "string") {
      throw new Error("Clipboard text must be a string");
    }
    const nativeClipboard = resolveElectronClipboard();
    if (!nativeClipboard) {
      throw new Error("Electron clipboard is unavailable");
    }
    nativeClipboard.writeText(text);
  });
  handleTrusted("equaxis:systemReload", async (event, params?: { mode?: SystemReloadMode }) => {
    const rawMode = params?.mode;
    const mode: SystemReloadMode =
      rawMode === "renderer" || rawMode === "relaunch" || rawMode === "smart" ? rawMode : "smart";
    if (options?.onReload) {
      return await options.onReload({ mode });
    }
    const targetWindows = windowManager
      ? windowManager.getManagedWindows()
      : [resolveSenderWindow(event)].filter((w): w is BrowserWindow => Boolean(w));
    for (const win of targetWindows) {
      if (!win.isDestroyed?.()) win.webContents?.reloadIgnoringCache?.();
    }
    return { action: "reloaded" } as SystemReloadResult;
  });
  handleTrusted("equaxis:registerMcpSandboxDoc", (_event, html: string) => registerMcpSandboxDoc(html));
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
function isTrulyPackagedApp(): boolean {
  return resolveIsTrulyPackaged({
    appIsPackaged: Boolean((app as { isPackaged?: boolean } | undefined)?.isPackaged),
    execPath: process.execPath,
    resourcesPath: (process as { resourcesPath?: string }).resourcesPath
  });
}

function resolveE2eIsolationConfig(): E2eIsolationConfig {
  if (isTrulyPackagedApp()) {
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
    const piAgentDir = path.join(equaxisDir, "agent");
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
      piAgentHomeDir: e2eHomeDir
    });
  }

  return { disableTray, userDataDir, runtimeOptions };
}

export interface QuitLifecycleHandlers {
  onQuitApp: () => void;
  onExitApp: (code: number) => void;
  cleanup: () => Promise<void>;
}

export interface QuitLifecycleController {
  readonly state: { allowWindowClose: boolean; cleanupStarted: boolean };
  onTrayQuit: () => void;
  shouldAllowWindowClose: (closeToTrayActive: boolean) => boolean;
  onBeforeQuit: (event: { preventDefault: () => void }) => boolean;
  onSessionEnd: () => Promise<void>;
}

/**
 * 拆分托盘退出与进程清理生命周期状态：
 * - `allowWindowClose`: 仅放行窗口 close 事件（避免误隐藏至托盘），绝不阻断 `before-quit`；
 * - `cleanupStarted`: 确保 `before-quit` 仅接管并等待一次异步 `cleanup()` 后退出。
 */
export function createQuitLifecycleState(
  handlers: QuitLifecycleHandlers
): QuitLifecycleController {
  const state = {
    allowWindowClose: false,
    cleanupStarted: false
  };

  return {
    state,
    onTrayQuit: () => {
      state.allowWindowClose = true;
      handlers.onQuitApp();
    },
    shouldAllowWindowClose: (closeToTrayActive: boolean) => {
      if (state.allowWindowClose || state.cleanupStarted) {
        return true;
      }
      return !closeToTrayActive;
    },
    onBeforeQuit: (event: { preventDefault: () => void }) => {
      if (state.cleanupStarted) {
        return false;
      }
      state.cleanupStarted = true;
      state.allowWindowClose = true;
      event.preventDefault();
      void runWithTimeout(handlers.cleanup(), 3_000)
        .catch(() => {
          // 退出清理异常不得阻断进程收尾退出
        })
        .finally(() => {
          handlers.onExitApp(0);
        });
      return true;
    },
    onSessionEnd: () => {
      state.allowWindowClose = true;
      return handlers.cleanup().catch(() => {
        // Windows 关机/注销时忽略异步清理尾错
      });
    }
  };
}

/**
 * 判断是否以隐藏到托盘模式静默启动主窗口（不抢占前台焦点）。
 * 仅当系统托盘启用且传入 `--hidden` 或 OS 登录静默启动标记为 true 时生效。
 */
export function shouldStartWindowHidden(
  argv: readonly string[],
  wasOpenedAsHidden: boolean,
  trayEnabled: boolean
): boolean {
  if (!trayEnabled) {
    return false;
  }
  if (wasOpenedAsHidden) {
    return true;
  }
  return (
    Array.isArray(argv) &&
    argv.some((arg) => typeof arg === "string" && arg.trim() === "--hidden")
  );
}

/**
 * 构建 Windows 任务栏 `win.setAppDetails(...)` 配置；
 * 若物理 `.ico` 路径缺失则回退至可执行文件自身内嵌图标 (`process.execPath`, index 0)。
 */
export function buildWindowsAppDetailsOptions(params: {
  appId: string;
  icoFilePath: string | null;
  execPath: string;
  envCommand?: string;
  isPackaged: boolean;
  mainEntryPath: string;
}) {
  return {
    appId: params.appId,
    appIconPath: params.icoFilePath || params.execPath,
    appIconIndex: 0,
    relaunchCommand: resolveWindowsRelaunchCommand({
      envCommand: params.envCommand,
      isPackaged: params.isPackaged,
      execPath: params.execPath,
      mainEntryPath: params.mainEntryPath
    }),
    relaunchDisplayName: "Equaxis Desktop"
  };
}

export function buildLoginItemSettings(
  runOnStartup: boolean,
  platform: NodeJS.Platform = process.platform
) {
  const enabled = Boolean(runOnStartup);
  return {
    openAtLogin: enabled,
    ...(platform === "win32" ? { args: ["--hidden"] } : { openAsHidden: enabled })
  };
}

export interface TrackableNotificationLike {
  on: {
    (event: "click", listener: () => void): unknown;
    (event: "close", listener: () => void): unknown;
    (event: "failed", listener: () => void): unknown;
  };
  show: () => void;
}

export interface NotificationCollectionLike<T> {
  add: (item: T) => unknown;
  delete: (item: T) => unknown;
}

/**
 * 保留系统通知实例强引用直至 `click` / `close` / `failed` 触发，防止 V8 过早 GC 导致点击回调丢失。
 */
export function trackAndShowNotification<T extends TrackableNotificationLike>(
  activeNotifications: NotificationCollectionLike<T>,
  notification: T,
  onClick: () => void
): T {
  activeNotifications.add(notification);
  const release = (): void => {
    activeNotifications.delete(notification);
  };
  notification.on("click", () => {
    release();
    onClick();
  });
  notification.on("close", release);
  notification.on("failed", release);
  try {
    notification.show();
  } catch (err) {
    release();
    throw err;
  }
  return notification;
}

const PROCESS_ERROR_TOKEN_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: /Bearer\s+[A-Za-z0-9._\-+/=]+/gi, replacement: "Bearer [REDACTED]" },
  {
    re: /(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[A-Za-z0-9-]{8,})/g,
    replacement: "[REDACTED]"
  },
  {
    re: /((?:api[-_]?key|secret|token|password|passwd|authorization|cookie|credential|private[-_]?key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    replacement: "$1[REDACTED]"
  },
  {
    re: /(https?:\/\/)[^/\s:@]+:[^@\s]+@/gi,
    replacement: "$1[REDACTED]@"
  }
];

/** 对主进程未捕获异常文本执行密钥脱敏并限制长度，避免敏感凭据泄露到 stderr 或前端横幅 */
export function sanitizeProcessErrorText(raw: unknown, maxLen = 2000): string {
  let text = "";
  if (raw instanceof Error) {
    text = raw.stack || raw.message || raw.name || "Unknown Error";
  } else if (typeof raw === "string") {
    text = raw;
  } else {
    try {
      text = JSON.stringify(raw) ?? String(raw);
    } catch {
      text = String(raw);
    }
  }
  for (const { re, replacement } of PROCESS_ERROR_TOKEN_PATTERNS) {
    text = text.replace(re, replacement);
  }
  const trimmed = text.trim() || "Unknown error";
  return trimmed.length > maxLen ? `${trimmed.slice(0, Math.max(0, maxLen - 3))}...` : trimmed;
}

export interface GlobalProcessErrorEvent {
  kind: "unhandledRejection" | "uncaughtException";
  message: string;
  detail: string;
}

export interface GlobalProcessErrorHandlerDeps {
  proc?: {
    on: (
      event: "unhandledRejection" | "uncaughtException",
      listener: (...args: any[]) => void
    ) => unknown;
    off?: (
      event: "unhandledRejection" | "uncaughtException",
      listener: (...args: any[]) => void
    ) => unknown;
    removeListener?: (
      event: "unhandledRejection" | "uncaughtException",
      listener: (...args: any[]) => void
    ) => unknown;
  };
  writeStderr?: (chunk: string) => void;
  notifyRenderer?: (event: GlobalProcessErrorEvent) => void;
  onError?: (event: GlobalProcessErrorEvent) => void;
  sanitize?: (raw: unknown, maxLen?: number) => string;
}

export interface GlobalProcessErrorHandlerHandle {
  installed: boolean;
  alreadyInstalled: boolean;
  dispose: () => void;
}

const installedProcessErrorHandlers = new WeakMap<object, GlobalProcessErrorHandlerHandle>();
let mainProcessErrorNotifier: ((event: GlobalProcessErrorEvent) => void) | null = null;

/**
 * 幂等注册主进程 `unhandledRejection` 与 `uncaughtException` 兜底处理器：
 * 脱敏写入 stderr 并通知渲染层展示警告，避免静默崩溃或污染测试 runner。
 */
export function installGlobalProcessErrorHandlers(
  deps: GlobalProcessErrorHandlerDeps = {}
): GlobalProcessErrorHandlerHandle {
  const proc = deps.proc ?? process;
  const existing = installedProcessErrorHandlers.get(proc);
  if (existing) {
    return {
      installed: true,
      alreadyInstalled: true,
      dispose: existing.dispose
    };
  }

  const writeStderr = deps.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
  const sanitize = deps.sanitize ?? sanitizeProcessErrorText;
  const notify = deps.notifyRenderer ?? deps.onError;
  let handling = false;

  const handleFailure = (kind: GlobalProcessErrorEvent["kind"], rawErr: unknown) => {
    if (handling) return;
    handling = true;
    try {
      const detail = sanitize(rawErr, 2000);
      const rawMessage =
        rawErr instanceof Error ? rawErr.message || rawErr.name : typeof rawErr === "string" ? rawErr : detail;
      const message = sanitize(rawMessage, 280);
      try {
        writeStderr(`[Equaxis Main] ${kind}: ${detail}\n`);
      } catch {
        // catch-ok: avoid recursive throw if stderr stream itself is closed or unwritable
      }
      try {
        notify?.({ kind, message, detail });
      } catch {
        // catch-ok: prevent secondary throw if renderer notification callback fails during error handling
      }
    } finally {
      handling = false;
    }
  };

  const onUnhandledRejection = (reason: unknown) => {
    handleFailure("unhandledRejection", reason);
  };
  const onUncaughtException = (error: unknown) => {
    handleFailure("uncaughtException", error);
  };

  proc.on("unhandledRejection", onUnhandledRejection);
  proc.on("uncaughtException", onUncaughtException);

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    const remove = proc.off?.bind(proc) ?? proc.removeListener?.bind(proc);
    if (remove) {
      remove("unhandledRejection", onUnhandledRejection);
      remove("uncaughtException", onUncaughtException);
    }
    installedProcessErrorHandlers.delete(proc);
  };

  const handle: GlobalProcessErrorHandlerHandle = {
    installed: true,
    alreadyInstalled: false,
    dispose
  };
  installedProcessErrorHandlers.set(proc, handle);
  return handle;
}

function applyChromeToWindow(win: BrowserWindow, settings: DesktopSettings): void {
  if (win.isDestroyed?.()) return;
  const chrome = resolveWindowChrome(settings);
  try {
    win.setBackgroundColor(chrome.bg);
    if (process.platform === "win32" || process.platform === "linux") {
      win.setTitleBarOverlay({ color: chrome.topbar, symbolColor: chrome.symbol, height: 38 });
    }
  } catch (err) {
    console.warn(`[Equaxis Main] setTitleBarOverlay error: ${sanitizeProcessErrorText(err, 280)}`);
  }
}

export async function bootstrapElectronApp(): Promise<void> {
  installStartupWarningFilter({ tracer: defaultStartupTracer });
  markStartupStage("processStart");
  const e2eConfig = resolveE2eIsolationConfig();
  const rawEqAgentDir = process.env.EQUAXIS_AGENT_DIR?.trim() ?? "";
  const rawPiAgentDir = process.env.PI_CODING_AGENT_DIR?.trim() ?? "";
  if (
    rawEqAgentDir ||
    !rawPiAgentDir ||
    rawPiAgentDir === "~" ||
    rawPiAgentDir.startsWith("~/") ||
    rawPiAgentDir.startsWith("~\\")
  ) {
    process.env.PI_CODING_AGENT_DIR = resolvePiAgentDir(
      rawEqAgentDir ? undefined : e2eConfig.runtimeOptions.piAgentHomeDir
    );
  }
  try {
    const pathsMod = await importRepoModule<{
      migrateLegacyPiAgentDirIfNeeded?: (opts?: { homeDir?: string; env?: NodeJS.ProcessEnv }) => {
        migrated?: boolean;
        reason?: string;
        error?: string;
        targetDir?: string;
        legacyDir?: string;
      };
    }>("packages/protocol/equaxis-paths.mjs", e2eConfig.runtimeOptions.repoRoot ?? resolveRepoRoot());
    const migrationResult = pathsMod.migrateLegacyPiAgentDirIfNeeded?.({
      homeDir: e2eConfig.runtimeOptions.piAgentHomeDir,
      env: process.env
    });
    if (migrationResult?.reason === "error") {
      console.warn(
        `[Equaxis Main] agentDir migration failed (${sanitizeProcessErrorText(migrationResult.legacyDir ?? "", 180)} -> ${sanitizeProcessErrorText(migrationResult.targetDir ?? "", 180)}): ${sanitizeProcessErrorText(migrationResult.error ?? "unknown error", 220)}`
      );
    }
  } catch (err) {
    console.warn(`[Equaxis Main] agentDir migration skipped: ${sanitizeProcessErrorText(err, 220)}`);
  }
  const isE2e = Boolean(e2eConfig.userDataDir);
  const isPackaged = isTrulyPackagedApp();
  const winAppUserModelId = resolveWindowsAppUserModelId({ isPackaged, execPath: process.execPath });
  if (process.platform === "win32") app.setAppUserModelId(winAppUserModelId);
  if (!isE2e && !app.requestSingleInstanceLock()) { app.quit(); return; }
  if (e2eConfig.userDataDir) app.setPath("userData", e2eConfig.userDataDir);

  if (!isE2e && typeof app.setAsDefaultProtocolClient === "function") {
    try {
      if (process.platform === "win32" && !isPackaged && process.argv.length >= 2) {
        app.setAsDefaultProtocolClient(APP_SCHEME, process.execPath, [path.resolve(process.argv[1])]);
      } else {
        app.setAsDefaultProtocolClient(APP_SCHEME);
      }
    } catch (err) {
      console.warn(`[Equaxis Main] protocol client registration failed: ${sanitizeProcessErrorText(err, 220)}`);
    }
  }

  const desktopRoot = resolveDesktopRoot(import.meta.url);
  const bootMainSignature = isPackaged ? "" : computeMainArtifactsSignature(desktopRoot);
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const preloadPath = path.resolve(currentDir, "../preload/index.cjs");
  const rendererDistDir = path.join(desktopRoot, "dist", "renderer");

  let tray: Tray | null = null;
  let trayEnabled = !e2eConfig.disableTray;
  let powerBlockerId: number | null = null;
  let currentSettings: DesktopSettings = readDesktopSettings(e2eConfig.runtimeOptions.settingsFile);
  markStartupStage("readSettings");
  const runningSessions = new Set<string>();
  const activeNotifications = new Set<Notification>();
  let electronReady = false;
  let pendingDeepLinkUrl: string | null = extractDeepLinkFromArgv(process.argv);
  let lastTraySnapshot: BackgroundTasksSnapshot | null = null;
  let cachedNotificationIconPath: string | null = null;
  let cleanupPromise: Promise<void> | null = null;
  let devUiInspector: Awaited<ReturnType<typeof startDevUiInspector>> = null;
  let runtime: DesktopRuntime | null = null;
  let trayRefreshController: ReturnType<typeof createTrayRefreshController> | null = null;
  let unsubPtyData = () => {};
  let unsubPtyExit = () => {};
  let unsubAgent = () => {};
  let unsubPreview = () => {};
  let unsubPa = () => {};
  let pendingRelaunchOptions: { execPath: string; args: string[] } | null = null;
  let pendingExitCodeOverride: number | null = null;
  const quitLifecycle = createQuitLifecycleState({
    onQuitApp: () => app.quit(),
    onExitApp: (code) => {
      const finalCode = pendingExitCodeOverride ?? code;
      const shouldSupervisorExit = pendingExitCodeOverride === DEV_SUPERVISOR_RESTART_EXIT_CODE;
      pendingExitCodeOverride = null;
      if (shouldSupervisorExit) {
        pendingRelaunchOptions = null;
        try {
          app.releaseSingleInstanceLock?.();
        } catch (err) {
          console.warn(
            `[Equaxis Main] releaseSingleInstanceLock failed: ${sanitizeProcessErrorText(err, 220)}`
          );
        }
      } else if (pendingRelaunchOptions) {
        const relaunchOpts = pendingRelaunchOptions;
        pendingRelaunchOptions = null;
        try {
          // 自重启前清除开发服务器环境变量，防止失效的 dev server 地址透传给新进程导致连接拒绝黑屏
          delete process.env.EQUAXIS_DEV_URL;
          delete process.env.VITE_DEV_SERVER_URL;
          app.releaseSingleInstanceLock?.();
          app.relaunch?.(relaunchOpts);
        } catch (err) {
          console.warn(`[Equaxis Main] app.relaunch failed: ${sanitizeProcessErrorText(err, 220)}`);
        }
      }
      app.exit(finalCode);
    },
    cleanup: () => cleanup()
  });

  const icoFilePath = resolveAppIconFilePath(currentDir);
  const appIcon = createAppIcon(currentDir);
  /** 在窗口创建与 ready-to-show 阶段同步窗口图标及 Windows 任务栏身份，防止自定义标题栏首帧重绘丢图标 */
  const syncWindowsWindowIdentity = (win: BrowserWindow): void => {
    if (win.isDestroyed?.()) return;
    if (!appIcon.isEmpty()) win.setIcon?.(appIcon);
    if (process.platform === "win32" && !isE2e) {
      win.setAppDetails?.(buildWindowsAppDetailsOptions({
        appId: winAppUserModelId,
        icoFilePath,
        execPath: process.execPath,
        envCommand: process.env.EQUAXIS_RELAUNCH_COMMAND,
        isPackaged,
        mainEntryPath: path.resolve(currentDir, "index.mjs")
      }));
    }
  };
  const getUserDataDir = (): string | null => {
    try {
      return app.getPath("userData");
    } catch {
      // catch-ok: userData path unavailable in mocked or early teardown state
      return null;
    }
  };

  const mascot = new MascotWindow({
    preload: path.resolve(currentDir, "../preload/mascot.cjs"),
    settings: () => currentSettings,
    userData: getUserDataDir,
    openSettings: async () => dispatchAppAction({ type: "open_settings", tab: "mascot" })
  });
  const windowManager = new WindowManager({
    getUserDataDir,
    isE2e,
    getScreenApi: () => (electronNs as unknown as { screen?: ScreenLike }).screen ?? null,
    shouldCloseToTray: () => !quitLifecycle.shouldAllowWindowClose(currentSettings.system.closeBehavior === "tray" && trayEnabled && Boolean(tray)),
    buildWindowOptions: (initialBounds) => {
      const initialChrome = resolveWindowChrome(currentSettings);
      return {
        ...initialBounds,
        show: false,
        ...(icoFilePath ? { icon: icoFilePath } : !appIcon.isEmpty() ? { icon: appIcon } : {}),
        backgroundColor: initialChrome.bg,
        titleBarStyle: "hidden",
        ...(process.platform === "win32" || process.platform === "linux"
          ? { titleBarOverlay: { color: initialChrome.topbar, symbolColor: initialChrome.symbol, height: 38 } }
          : {}),
        webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false }
      };
    },
    createBrowserWindow: (opts) => new BrowserWindow(opts),
    getEntryTarget: () => ({
      entryUrl: resolveMainWindowEntryUrl({ isPackaged, env: process.env, appScheme: APP_SCHEME }),
      fallbackEntryUrl: `${APP_SCHEME}://app/index.html`
    }),
    configureWebContents: (win) => {
      mascot.attach(win);
      win.webContents.setWindowOpenHandler(
        createRateLimitedWindowOpenHandler({
          maxPerMinute: 10,
          openExternal: (url) => shell.openExternal(url),
          isAllowedOrigin: (url) => isTrustedAppOrigin(url, { isPackaged, env: process.env, appScheme: APP_SCHEME })
        })
      );
      registerWebContentsContextMenu(win, {
        buildMenu: (template) =>
          Menu.buildFromTemplate(template as unknown as Electron.MenuItemConstructorOptions[]),
        getLocale: () => currentSettings.appearance.locale
      });
      syncWindowsWindowIdentity(win);
      win.once?.("ready-to-show", () => {
        syncWindowsWindowIdentity(win);
      });
    },
    buildContextMenu: (template) =>
      Menu.buildFromTemplate(template as unknown as Electron.MenuItemConstructorOptions[]),
    getContextMenuLocale: () => currentSettings.appearance.locale,
    applyWindowChrome: (win) => applyChromeToWindow(win, currentSettings),
    onPrimaryWindowReady: () => { markStartupStage("windowReady"); },
    onWindowSessionEnd: () => { void quitLifecycle.onSessionEnd(); }
  });

  const dispatchAppAction = async (action: DesktopAppAction): Promise<void> => { await windowManager.dispatchAppAction(action); };
  const disableQuickEntry =
    !isPackaged &&
    (process.env.EQUAXIS_E2E_DISABLE_QUICK_ENTRY === "1" ||
      process.env.EQUAXIS_E2E_DISABLE_QUICK_ENTRY === "true");
  const quickEntry = disableQuickEntry ? undefined : new QuickEntryBinding(globalShortcut, () => {
    void dispatchAppAction({ type: "quick_entry" }).catch((err) => {
      console.warn(`[Equaxis Main] Quick Entry failed: ${sanitizeProcessErrorText(err, 280)}`);
    });
  });

  const handleDeepLinkUrl = async (rawUrl: string): Promise<void> => {
    const parsed = parseEquaxisDeepLink(rawUrl);
    if (!parsed) {
      console.warn(`[Equaxis Main] ignored invalid deep link: ${sanitizeProcessErrorText(rawUrl, 160)}`);
      return;
    }
    await windowManager.dispatchAppAction(deepLinkToAppAction(parsed), null, deepLinkToEventPayload(parsed));
  };

  const resolveCachedNotificationIconPath = (): string | null => {
    if (cachedNotificationIconPath && fs.existsSync(cachedNotificationIconPath)) {
      return cachedNotificationIconPath;
    }
    let userDataDir: string | undefined;
    try { userDataDir = app.getPath("userData"); } catch { userDataDir = undefined; }
    cachedNotificationIconPath = resolveNotificationIconPath(currentDir, userDataDir);
    return cachedNotificationIconPath;
  };

  const renderTray = (snapshot: BackgroundTasksSnapshot | null): void => {
    lastTraySnapshot = snapshot;
    const activeRuntime = runtime;
    const activeTrayRefresh = trayRefreshController;
    if (!tray || !trayEnabled || !activeRuntime || !activeTrayRefresh) return;
    try {
      const appVersion = typeof (app as { getVersion?: () => string }).getVersion === "function"
        ? (app as { getVersion: () => string }).getVersion() : "1.5.0";
      const handlers = createDesktopTrayMenuHandlers({
        showWindow: async () => { await windowManager.showOrCreatePrimaryWindow(); },
        hideWindow: () => { windowManager.getPrimaryWindow()?.hide(); },
        quit: () => quitLifecycle.onTrayQuit(),
        dispatchAppAction,
        exportDiagnostics: async () => {
          const result = await activeRuntime.diagnosticsExportBundle();
          try {
            shell.showItemInFolder(result.filePath);
          } catch {
            // catch-ok: reveal bundle in file manager is best-effort
          }
        },
        approve: (item) => { void handleTrayApprovalDecision(item, "approve"); },
        deny: (item) => { void handleTrayApprovalDecision(item, "deny"); },
        refreshTasks: () => { void activeTrayRefresh.refreshNow(); },
        getSettings: () => currentSettings,
        updateSettings: (patch) => activeRuntime.settingsUpdate({ patch })
      });
      refreshTrayPresentation({
        tray,
        buildMenu: (tpl) => Menu.buildFromTemplate(tpl),
        snapshot,
        handlers,
        options: {
          appVersion,
          locale: currentSettings.appearance.locale,
          keepComputerAwake: Boolean(currentSettings.system.keepComputerAwake),
          runOnStartup: Boolean(currentSettings.system.runOnStartup),
          closeToTray: currentSettings.system.closeBehavior === "tray"
        }
      });
    } catch (err) {
      console.warn(`[Equaxis Main] tray menu update failed: ${sanitizeProcessErrorText(err, 280)}`);
    }
  };

  const handleTrayApprovalDecision = async (item: BackgroundApprovalItem, decision: "approve" | "deny"): Promise<void> => {
    const activeRuntime = runtime;
    if (!activeRuntime) return;
    try {
      await activeRuntime.backgroundApprovalResolve({
        approvalId: item.id,
        decision,
        ...(item.sessionId ? { sessionId: item.sessionId } : {}),
        ...(item.cwd ? { cwd: item.cwd } : {})
      });
    } catch (err) {
      console.warn(`[Equaxis Main] tray approval decision failed: ${sanitizeProcessErrorText(err, 280)}`);
    } finally {
      await trayRefreshController?.refreshNow();
    }
  };

  const ensureTrayCreated = (): void => {
    if (tray) return;
    try {
      tray = new Tray(createTrayIcon(currentDir));
      renderTray(lastTraySnapshot);
      tray.on("click", () => {
        windowManager.togglePrimaryFromTray();
      });
    } catch {
      // catch-ok: skip system tray cleanly in headless or unsupported desktop environments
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
    } catch (err) {
      console.warn(`[Equaxis Main] powerSaveBlocker error: ${sanitizeProcessErrorText(err, 280)}`);
    }
  };

  const applySystemSettings = (settings: DesktopSettings): void => {
    const prevLocale = currentSettings.appearance.locale;
    currentSettings = settings;
    if (!electronReady) return;

    try {
      if (isPackaged) {
        app.setLoginItemSettings(buildLoginItemSettings(Boolean(settings.system.runOnStartup)));
      }
    } catch (err) {
      console.warn(
        `[Equaxis Main] setLoginItemSettings error: ${sanitizeProcessErrorText(err, 280)}`
      );
    }

    quickEntry?.sync(settings.system.quickEntryShortcut, settings.shortcuts);

    trayEnabled = !e2eConfig.disableTray && Boolean(settings.system.systemTray);
    if (trayEnabled) {
      const hadTray = Boolean(tray);
      ensureTrayCreated();
      if (hadTray && prevLocale !== settings.appearance.locale) {
        renderTray(lastTraySnapshot);
      }
      void trayRefreshController?.refreshNow();
    } else {
      trayRefreshController?.stop();
      if (tray) {
        tray.destroy();
        tray = null;
      }
    }

    windowManager.applyThemeChromeAll();
    mascot.sync();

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
    } catch (err) {
      console.warn(`[Equaxis Main] session.setProxy error: ${sanitizeProcessErrorText(err, 280)}`);
    }
  };

  mainProcessErrorNotifier = (ev) => {
    windowManager.emitToRenderer("equaxis:event:agent.event", {
      sessionId: "__desktop_main__",
      type: "system_notice",
      level: "error",
      message: `[${ev.kind}] ${ev.message}`
    });
  };

  if (!isE2e) {
    app.on("second-instance", (_event, argv) => {
      if (!electronReady) return;
      const deepLinkUrl = extractDeepLinkFromArgv(argv);
      if (deepLinkUrl) {
        void handleDeepLinkUrl(deepLinkUrl);
        return;
      }
      void windowManager.showOrCreatePrimaryWindow();
    });
    app.on("open-url", (event, url) => {
      event.preventDefault?.();
      if (!electronReady) {
        pendingDeepLinkUrl = url;
        return;
      }
      void handleDeepLinkUrl(url);
    });
  }

  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      mainProcessErrorNotifier = null;
      trayRefreshController?.dispose();
      unsubPtyData();
      unsubPtyExit();
      unsubAgent();
      unsubPreview();
      unsubPa();
      mascot.dispose();
      try {
        devUiInspector?.close();
      } catch {
        console.warn("[Equaxis Main] Could not remove the local UI inspection descriptor");
      }
      windowManager.dispose();
      activeNotifications.clear();
      try {
        quickEntry?.dispose();
      } catch {
        // catch-ok: OS hotkeys are released when the process exits.
      }
      if (powerBlockerId !== null) {
        try {
          if (powerSaveBlocker.isStarted(powerBlockerId)) {
            powerSaveBlocker.stop(powerBlockerId);
          }
        } catch {
          // catch-ok: ignore powerSaveBlocker.stop error during app quit cleanup
        }
        powerBlockerId = null;
      }
      if (tray) {
        tray.destroy();
        tray = null;
      }
      if (runtime) await runtime.dispose();
    })();
    return cleanupPromise;
  };

  await app.whenReady();
  markStartupStage("whenReady");
  electronReady = true;

  // 将协议注册、运行时初始化、IPC 绑定延后至 app.whenReady() 之后，缩短 pre-ready 阻塞窗口
  registerEquaxisProtocol(rendererDistDir);
  registerMcpSandboxProtocol(protocol);
  installSessionPermissionHandlers(session?.defaultSession, {
    isPackaged,
    env: process.env,
    appScheme: APP_SCHEME,
    isVoiceMediaAllowed: () => Boolean(currentSettings.voice?.enabled),
    isManagedWebContents: (wc) => windowManager.isManagedWebContents(wc)
  });
  installWebContentsNavigationGuards(app, { isPackaged, env: process.env, appScheme: APP_SCHEME });

  const activeRuntime = new DesktopRuntime({
    ...e2eConfig.runtimeOptions,
    desktopRoot,
    startupTracer: defaultStartupTracer,
    autoStartSessionIndexWatcher: true,
    autoStartCompanionWorker: COWORK_ENABLED,
    updaterInstallDeps: { onQuitApp: () => quitLifecycle.onTrayQuit() },
    onSettingsChanged: (nextSettings) => { applySystemSettings(nextSettings); },
    isWindowFocused: () => windowManager.isAnyFocused(),
    showNativeNotification: ({ title, body }) => {
      if (!Notification.isSupported()) return false;
      const iconPath = resolveCachedNotificationIconPath();
      const fallbackIcon = !iconPath ? createAppIcon(currentDir) : null;
      const icon = iconPath ?? (fallbackIcon && !fallbackIcon.isEmpty() ? fallbackIcon : undefined);
      const n = new Notification({ title, body, ...(icon ? { icon } : {}), silent: true });
      trackAndShowNotification(activeNotifications, n, () => { void windowManager.showOrCreatePrimaryWindow(); });
      return true;
    },
    flashAttention: () => {
      windowManager.flashAttention();
    },
    pickDirectoryImpl: async () => {
      const targetWin =
        BrowserWindow.getFocusedWindow?.() ?? windowManager.getPrimaryWindow() ?? undefined;
      const opts = { properties: ["openDirectory" as const, "createDirectory" as const] };
      const result = targetWin ? await dialog.showOpenDialog(targetWin, opts) : await dialog.showOpenDialog(opts);
      return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
    }
  });
  runtime = activeRuntime;
  trayRefreshController = createTrayRefreshController({
    fetchSnapshot: async () => await activeRuntime.backgroundTasksSnapshot(),
    onSnapshot: (snapshot) => { renderTray(snapshot); },
    intervalMs: 3000,
    resolveIntervalMs: () =>
      resolveNetworkProfilePolicy(currentSettings.system.networkProfile).recommendedPollIntervalMs
  });
  unsubPtyData = activeRuntime.onPtyData((ev) =>
    windowManager.emitToRenderer("equaxis:event:pty.data", ev, extractPtyEventScope(ev))
  );
  unsubPtyExit = activeRuntime.onPtyExit((ev) =>
    windowManager.emitToRenderer("equaxis:event:pty.exit", ev, extractPtyEventScope(ev))
  );
  unsubAgent = activeRuntime.onAgentEvent((ev) => {
    if (ev.type === "status") {
      if (ev.isRunning) runningSessions.add(ev.sessionId);
      else runningSessions.delete(ev.sessionId);
      syncPowerSaveBlocker();
      if (trayEnabled) void trayRefreshController?.refreshNow();
    } else if (ev.type === "agent_end") {
      runningSessions.delete(ev.sessionId);
      syncPowerSaveBlocker();
      if (trayEnabled) void trayRefreshController?.refreshNow();
    } else if (trayEnabled && (ev.type === "approval_requested" || ev.type === "approval_resolved" || ev.type === "error")) {
      void trayRefreshController?.refreshNow();
    }
    windowManager.emitToRenderer("equaxis:event:agent.event", ev, extractAgentEventScope(ev));
  });
  unsubPreview = activeRuntime.onPreviewEvent((ev) =>
    windowManager.emitToRenderer("equaxis:event:preview.event", ev, extractPreviewEventScope(ev))
  );
  unsubPa = activeRuntime.onPaEvent((ev) =>
    windowManager.emitToRenderer("equaxis:event:pa.event", ev)
  );

  registerIpcHandlers(activeRuntime, windowManager, {
    mascot,
    quickEntry,
    onReload: async (params) => {
      const currentSignature = isPackaged ? "" : computeMainArtifactsSignature(desktopRoot);
      const action = decideSystemReloadAction({
        mode: params?.mode,
        isPackaged,
        bootSignature: bootMainSignature,
        currentSignature
      });
      if (action === "relaunch") {
        const strategy = resolveRelaunchStrategy(process.env);
        if (strategy === "supervisor-exit") {
          pendingExitCodeOverride = DEV_SUPERVISOR_RESTART_EXIT_CODE;
          pendingRelaunchOptions = null;
        } else {
          pendingExitCodeOverride = null;
          pendingRelaunchOptions = buildAppRelaunchOptions({
            execPath: process.execPath,
            argv: process.argv
          });
        }
        const timer = setTimeout(() => {
          quitLifecycle.onTrayQuit();
        }, 40);
        timer.unref?.();
        return { action: "relaunching" };
      }
      try {
        await session?.defaultSession?.clearCache?.();
      } catch {
        // catch-ok: 清理缓存非关键路径，后续仍执行 reloadIgnoringCache 强制重新加载资源
      }
      for (const win of windowManager.getManagedWindows()) {
        if (!win.isDestroyed?.()) {
          win.webContents?.reloadIgnoringCache?.();
        }
      }
      return { action: "reloaded" };
    }
  });
  applySystemSettings(await activeRuntime.settingsGet());
  markStartupStage("runtimeInit");

  let wasOpenedAsHidden = false;
  try {
    const loginItem = app.getLoginItemSettings?.() as { wasOpenedAsHidden?: boolean } | undefined;
    wasOpenedAsHidden = Boolean(loginItem?.wasOpenedAsHidden);
  } catch {
    wasOpenedAsHidden = false;
  }
  const startHidden = shouldStartWindowHidden(process.argv, wasOpenedAsHidden, trayEnabled && Boolean(tray));
  await windowManager.createPrimaryWindow({ startHidden });
  markStartupStage("windowReady");
  if (!isPackaged && process.env.EQUAXIS_DEV_UI_INSPECT === "1") {
    try {
      devUiInspector = await startDevUiInspector({
        isPackaged, userData: app.getPath("userData"), getWindow: () => windowManager.getPrimaryWindow()
      });
      if (cleanupPromise) devUiInspector?.close();
    } catch {
      console.warn("[Equaxis Main] Local UI inspection unavailable");
    }
  }
  if (!isE2e && pendingDeepLinkUrl) {
    const initialDeepLink = pendingDeepLinkUrl;
    pendingDeepLinkUrl = null;
    void handleDeepLinkUrl(initialDeepLink);
  }

  // 延后系统壳层元数据/Dock 图标设置至主窗口完成装载之后，避免阻塞首屏绘制
  if (process.platform === "win32" && !isE2e) {
    void registerWindowsAppUserModelMetadata({
      appUserModelId: winAppUserModelId,
      displayName: "Equaxis Desktop",
      iconPath: resolveCachedNotificationIconPath()
    });
  }
  if (process.platform === "darwin" && app.dock) {
    const dockIcon = createAppIcon(currentDir);
    if (!dockIcon.isEmpty()) app.dock.setIcon(dockIcon);
  }

  app.on("activate", () => {
    void windowManager.showOrCreatePrimaryWindow();
  });

  const onNativeThemeUpdated = () => {
    if (windowManager.getManagedWindows().length > 0) applySystemSettings(currentSettings);
  };
  nativeTheme.on?.("updated", onNativeThemeUpdated);
  app.on("before-quit", (event) => {
    nativeTheme.removeListener?.("updated", onNativeThemeUpdated);
    quitLifecycle.onBeforeQuit(event);
  });

  (app as unknown as NodeJS.EventEmitter).on("session-end", () => {
    void quitLifecycle.onSessionEnd();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });
}

if (!process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT) {
  installStartupWarningFilter({ tracer: defaultStartupTracer });
  installGlobalProcessErrorHandlers({
    notifyRenderer: (ev) => mainProcessErrorNotifier?.(ev)
  });
  void bootstrapElectronApp();
}
