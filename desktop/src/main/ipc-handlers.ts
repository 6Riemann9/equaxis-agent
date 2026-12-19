/**
 * Desktop 主进程 IPC 通道注册与受限路径边界工具模块。
 * 统一校验发送方信任来源、暴露窗口/剪贴板/系统重载等主进程能力，并转发全部桌面 RPC 方法。
 */

import fs from "node:fs";
import path from "node:path";
import * as electronNs from "electron";
import { app, BrowserWindow, ipcMain, shell } from "electron";
import type { SystemReloadMode, SystemReloadResult } from "../shared/protocol.js";
import { DESKTOP_RPC_METHODS } from "../shared/rpc/registry.js";
import type { DesktopRuntime } from "./desktop-runtime.js";
import { defaultEquaxisHomeDir } from "./desktop-settings.js";
import type { MascotWindow } from "./mascot-window.js";
import { registerMcpSandboxDoc } from "./mcp-sandbox-protocol.js";
import type { QuickEntryBinding } from "./quick-entry.js";
import { detectQuickEntryApp } from "./quick-entry-windows.js";
import { assertTrustedIpcSender, resolveIsTrulyPackaged } from "./security-hardening.js";
import type { WindowManager } from "./window-manager.js";

export const APP_SCHEME = "equaxis";

/** 判断当前是否处于真实打包后的桌面应用环境 */
export function isTrulyPackagedApp(): boolean {
  return resolveIsTrulyPackaged({
    appIsPackaged: Boolean((app as { isPackaged?: boolean } | undefined)?.isPackaged),
    execPath: process.execPath,
    resourcesPath: (process as { resourcesPath?: string }).resourcesPath
  });
}

/** 解析目标路径的规范化真实路径；若末级目录尚不存在，则沿父链回溯最近存在目录后再拼接 */
export function resolveCanonicalNearestPath(targetPath: string): string {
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

/** 判断规范化后的目标路径是否落在指定根目录边界内 */
export function isPathWithinRoot(rootDir: string, targetPath: string): boolean {
  const normRoot = process.platform === "win32" ? rootDir.toLowerCase() : rootDir;
  const normTarget = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
  const rel = path.relative(normRoot, normTarget);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export type IpcWindowProvider = WindowManager | (() => BrowserWindow | null);

export interface RegisterIpcHandlersOptions {
  mascot?: Pick<MascotWindow, "gesture" | "remark" | "resetPosition">;
  quickEntry?: QuickEntryBinding;
  onReload?: (params?: { mode?: SystemReloadMode }) => Promise<SystemReloadResult>;
}

/**
 * 向 Electron `ipcMain` 注册全部受信任的桌面通道，确保所有调用方均通过来源校验后再路由至运行时或窗口管理器。
 */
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
  handleTrusted("equaxis:openPath", async (_event, rawTargetPath: string, openOptions?: { mode?: "reveal" | "open" }) => {
    const raw = typeof rawTargetPath === "string" ? rawTargetPath.trim() : "";
    if (!raw || raw.includes("\0")) throw new Error("Target path is required");
    // 相对路径优先基于当前活动工作区解析，而非 Electron 主进程 process.cwd()
    const baseCwd =
      (typeof runtime.getActiveWorkspaceCwd === "function" ? runtime.getActiveWorkspaceCwd() : "") ||
      runtime.defaultCwd;
    const target = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseCwd, raw);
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
      if (openOptions?.mode === "open") {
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
