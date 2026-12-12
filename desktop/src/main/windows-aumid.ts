import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** 允许注册的 Windows AppUserModelId 字符白名单，防止注册表路径与命令参数注入 */
export const AUMID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** 生产打包态固定使用的 Windows AUMID */
export const PACKAGED_WINDOWS_AUMID = "dev.equaxis.desktop";
/** 品牌化开发二进制（如 equaxis-desktop.exe）使用的隔离开发态 AUMID */
export const BRANDED_DEV_WINDOWS_AUMID = "dev.equaxis.desktop.dev";
/** 回退使用裸 electron.exe 时保留的隔离 AUMID，防止反向污染品牌化开发态图标缓存 */
export const FALLBACK_DEV_WINDOWS_AUMID = "dev.equaxis.desktop.live";

/**
 * 解析当前桌面端实例应使用的 Windows AppUserModelId：
 * - 生产打包态固定返回 `dev.equaxis.desktop`；
 * - 未打包且可执行文件名非裸 `electron(.exe)`（即已品牌化副本 `equaxis-desktop.exe`）时
 *   返回全新隔离的 `dev.equaxis.desktop.dev`，与被历史裸 `electron.exe` 污染的缓存彻底解耦；
 * - 若退回裸 `electron.exe` 运行，仅使用 `dev.equaxis.desktop.live`，防止再次污染开发态主 AUMID。
 */
export function resolveWindowsAppUserModelId(params: {
  isPackaged: boolean;
  execPath?: string;
}): string {
  if (params.isPackaged) {
    return PACKAGED_WINDOWS_AUMID;
  }
  const baseName = typeof params.execPath === "string" ? path.win32.basename(params.execPath.trim()).toLowerCase() : "";
  if (baseName && baseName !== "electron.exe" && baseName !== "electron") {
    return BRANDED_DEV_WINDOWS_AUMID;
  }
  return FALLBACK_DEV_WINDOWS_AUMID;
}

export type RegExecFileFn = (
  file: string,
  args: string[],
  options: { windowsHide: boolean; timeout: number }
) => Promise<unknown>;

function defaultRegExecFile(
  file: string,
  args: string[],
  options: { windowsHide: boolean; timeout: number }
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/**
 * 构造向当前用户注册表 `HKCU\Software\Classes\AppUserModelId\<AUMID>` 写入
 * 显示名称与通知图标所需的 `reg.exe` 参数列表（无 shell 解析）。
 */
export function buildWindowsAumidRegistryCommands(params: {
  appUserModelId: string;
  displayName: string;
  iconPath?: string | null;
}): string[][] {
  const appUserModelId = typeof params?.appUserModelId === "string" ? params.appUserModelId : "";
  if (!AUMID_RE.test(appUserModelId)) {
    throw new Error(`Invalid Windows AppUserModelId: "${appUserModelId}"`);
  }

  const displayName = typeof params?.displayName === "string" ? params.displayName.trim() : "";
  if (!displayName) {
    throw new Error("Windows AppUserModelId displayName must not be empty");
  }

  const keyPath = `HKCU\\Software\\Classes\\AppUserModelId\\${appUserModelId}`;
  const commands: string[][] = [
    ["add", keyPath, "/v", "DisplayName", "/t", "REG_SZ", "/d", displayName, "/f"]
  ];

  const iconPath = typeof params?.iconPath === "string" ? params.iconPath.trim() : "";
  if (iconPath) {
    commands.push(
      ["add", keyPath, "/v", "IconUri", "/t", "REG_SZ", "/d", iconPath, "/f"],
      ["add", keyPath, "/v", "IconBackgroundColor", "/t", "REG_SZ", "/d", "0", "/f"]
    );
  }

  return commands;
}

/**
 * 解析写入 Windows `win.setAppDetails({ relaunchCommand })` 的重启动指令，
 * 使任务栏右键 Jump List 与「固定到任务栏」可靠绑定品牌图标与展示名称。
 */
export function resolveWindowsRelaunchCommand(params: {
  envCommand?: string;
  isPackaged: boolean;
  execPath: string;
  mainEntryPath: string;
}): string {
  const override = typeof params?.envCommand === "string" ? params.envCommand.trim() : "";
  if (override) {
    return override;
  }
  if (params.isPackaged) {
    return `"${params.execPath}"`;
  }
  return `"${params.execPath}" "${params.mainEntryPath}"`;
}

/**
 * 清理 Windows 开始菜单残留的同 AUMID 默认 `Electron.lnk`（指向 `electron.exe` 且未绑定 `icon.ico`），
 * 防止任务栏优先使用 `.lnk` 内的默认原子图标覆盖应用自身的品牌图标。
 */
export function cleanupStaleElectronAumidShortcut(params: {
  appUserModelId: string;
  startMenuProgramsDir?: string;
  fsImpl?: Pick<typeof fs, "existsSync" | "readFileSync" | "unlinkSync">;
}): boolean {
  const appUserModelId = typeof params?.appUserModelId === "string" ? params.appUserModelId.trim() : "";
  if (!appUserModelId || !AUMID_RE.test(appUserModelId)) {
    return false;
  }
  const dir =
    typeof params.startMenuProgramsDir === "string" && params.startMenuProgramsDir.trim()
      ? params.startMenuProgramsDir.trim()
      : process.env.APPDATA
        ? path.join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs")
        : "";
  if (!dir) {
    return false;
  }
  const fsOps = params.fsImpl ?? fs;
  const targetPath = path.join(dir, "Electron.lnk");
  try {
    if (!fsOps.existsSync(targetPath)) {
      return false;
    }
    const buf = fsOps.readFileSync(targetPath);
    if (!Buffer.isBuffer(buf) || buf.length < 4) {
      return false;
    }
    const evenText = buf.toString("utf16le");
    const oddText = buf.length > 1 ? buf.subarray(1).toString("utf16le") : "";
    const combinedLower = `${evenText}\n${oddText}`.toLowerCase();
    const hasElectronExe = combinedLower.includes("electron.exe");
    const hasMatchingAumid = combinedLower.includes(appUserModelId.toLowerCase());
    const hasCustomIco = combinedLower.includes("icon.ico");
    if (hasElectronExe && hasMatchingAumid && !hasCustomIco) {
      fsOps.unlinkSync(targetPath);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 在 Windows 当前用户注册表下幂等注册 AUMID 的显示名称与图标，
 * 让系统通知弹窗及操作中心正常显示应用名称与品牌图标（无需管理员权限）。
 */
export async function registerWindowsAppUserModelMetadata(params: {
  appUserModelId: string;
  displayName: string;
  iconPath?: string | null;
  execFileImpl?: RegExecFileFn;
  startMenuProgramsDir?: string;
}): Promise<boolean> {
  if (!params.execFileImpl && process.platform !== "win32") {
    return false;
  }

  let commands: string[][];
  try {
    commands = buildWindowsAumidRegistryCommands(params);
  } catch {
    return false;
  }

  if (!params.execFileImpl || params.startMenuProgramsDir) {
    cleanupStaleElectronAumidShortcut({
      appUserModelId: params.appUserModelId,
      ...(params.startMenuProgramsDir ? { startMenuProgramsDir: params.startMenuProgramsDir } : {})
    });
  }

  const runner = params.execFileImpl ?? defaultRegExecFile;
  try {
    for (const args of commands) {
      await runner("reg.exe", args, { windowsHide: true, timeout: 4000 });
    }
    return true;
  } catch {
    return false;
  }
}
