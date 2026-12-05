import fs from "node:fs";
import path from "node:path";
import { nativeImage, type NativeImage } from "electron";

/**
 * 解析桌面端运行期图标文件路径，优先读取构建拷贝产物 `dist/main/assets/`，
 * 开发直连或源码测试场景下回退至 `desktop/build/`。
 */
export function resolveDesktopIconPath(filename: string, mainDir: string): string {
  const candidates = [
    path.resolve(mainDir, "assets", filename),
    path.resolve(mainDir, "../../build", filename)
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

function readIconBufferSafe(filename: string, mainDir: string): Buffer | null {
  try {
    const target = resolveDesktopIconPath(filename, mainDir);
    if (!fs.existsSync(target)) return null;
    const buf = fs.readFileSync(target);
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

/**
 * 解析 Windows 非 ASAR 路径下的多帧 `.ico` 绝对路径，供 BrowserWindow 与任务栏 AppDetails 直接加载。
 * ASAR 包内文件因 Win32 API 无法穿透虚拟文件系统而返回 null，改由缓冲 PNG 兜底。
 */
export function resolveAppIconFilePath(mainDir: string): string | null {
  if (process.platform !== "win32") {
    return null;
  }
  try {
    const icoPath = resolveDesktopIconPath("icon.ico", mainDir);
    if (icoPath.toLowerCase().includes(".asar") || !fs.existsSync(icoPath)) {
      return null;
    }
    return icoPath;
  } catch {
    return null;
  }
}

function loadNativeIcoIfUnpacked(mainDir: string): NativeImage | null {
  const icoPath = resolveAppIconFilePath(mainDir);
  if (!icoPath) {
    return null;
  }
  try {
    const image = nativeImage.createFromPath(icoPath);
    return image.isEmpty() ? null : image;
  } catch {
    return null;
  }
}

/**
 * 创建主窗口与 macOS Dock 使用的高清品牌图标（Windows 优先多帧 ICO，回退 256x256 PNG 位图）。
 */
export function createAppIcon(mainDir: string): NativeImage {
  const winIco = loadNativeIcoIfUnpacked(mainDir);
  if (winIco) {
    return winIco;
  }
  const buf = readIconBufferSafe("icon-256.png", mainDir);
  if (!buf) {
    return nativeImage.createEmpty();
  }
  return nativeImage.createFromBuffer(buf);
}

/**
 * 创建系统托盘图标：
 * - Windows 非 ASAR 环境优先加载多帧 `.ico`，否则使用单缓冲 PNG 兜底；
 * - macOS / Linux 使用 1x 16x16 + 2x 32x32 多倍率 PNG 位图。
 */
export function createTrayIcon(mainDir: string): NativeImage {
  if (process.platform === "win32") {
    const winIco = loadNativeIcoIfUnpacked(mainDir);
    if (winIco) {
      return winIco;
    }
    const winBuf = readIconBufferSafe("tray-icon-32.png", mainDir) ?? readIconBufferSafe("tray-icon-16.png", mainDir);
    if (winBuf) {
      return nativeImage.createFromBuffer(winBuf);
    }
    return createAppIcon(mainDir);
  }

  const buf16 = readIconBufferSafe("tray-icon-16.png", mainDir);
  const buf32 = readIconBufferSafe("tray-icon-32.png", mainDir);
  if (!buf16 && !buf32) {
    return createAppIcon(mainDir);
  }

  const image = nativeImage.createEmpty();
  if (buf16) {
    image.addRepresentation({ scaleFactor: 1, width: 16, height: 16, buffer: buf16 });
  }
  if (buf32) {
    image.addRepresentation({ scaleFactor: 2, width: 32, height: 32, buffer: buf32 });
  }
  return image;
}
