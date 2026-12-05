import fs from "node:fs";
import path from "node:path";
import { nativeImage, type NativeImage } from "electron";

const APP_ASAR_SEGMENT_RE = /(^|[\\/])app\.asar(?=[\\/]|$)/i;
const ASAR_ARCHIVE_SEGMENT_RE = /(?:^|[\\/])[^\\/]+\.asar(?:[\\/]|$)/i;

/**
 * 将 Electron ASAR 虚拟路径（`.../app.asar/...`）映射为 `electron-builder` 解包后的物理磁盘路径
 * （`.../app.asar.unpacked/...`）；若路径不含 `app.asar` 段或已处于 `.unpacked` 目录则原样返回。
 */
export function mapAsarPathToUnpacked(candidate: string): string {
  if (typeof candidate !== "string" || !candidate) {
    return candidate;
  }
  return candidate.replace(APP_ASAR_SEGMENT_RE, "$1app.asar.unpacked");
}

function isInsideAsarArchive(filePath: string): boolean {
  return ASAR_ARCHIVE_SEGMENT_RE.test(filePath);
}

/**
 * 解析桌面端运行期图标文件路径，优先读取构建拷贝产物 `dist/main/assets/`
 * （打包 ASAR 环境下自动优先定位 `app.asar.unpacked` 对应物理路径），
 * 开发直连或源码测试场景下回退至 `desktop/build/`。
 */
export function resolveDesktopIconPath(filename: string, mainDir: string): string {
  const candidates = [
    path.resolve(mainDir, "assets", filename),
    path.resolve(mainDir, "../../build", filename)
  ];
  for (const candidate of candidates) {
    const unpacked = mapAsarPathToUnpacked(candidate);
    if (unpacked !== candidate && fs.existsSync(unpacked)) {
      return unpacked;
    }
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  const fallbackUnpacked = mapAsarPathToUnpacked(candidates[0]);
  return fallbackUnpacked !== candidates[0] && fs.existsSync(fallbackUnpacked)
    ? fallbackUnpacked
    : candidates[0];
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
    if (isInsideAsarArchive(icoPath) || !fs.existsSync(icoPath)) {
      return null;
    }
    return icoPath;
  } catch {
    return null;
  }
}

/**
 * 解析物理磁盘上的高分辨率 PNG 通知图标路径，供系统 Toast 通知与 AUMID 元数据使用。
 * ASAR 包内虚拟路径无法被系统通知服务直接读取，优先命中 `app.asar.unpacked`，否则幂等提取至 fallbackExtractDir。
 */
export function resolveNotificationIconPath(
  mainDir: string,
  fallbackExtractDir?: string
): string | null {
  try {
    const pngPath = resolveDesktopIconPath("icon-256.png", mainDir);
    if (fs.existsSync(pngPath) && !isInsideAsarArchive(pngPath)) {
      return pngPath;
    }
    if (!fallbackExtractDir) {
      return null;
    }
    const buf = readIconBufferSafe("icon-256.png", mainDir);
    if (!buf) {
      return null;
    }
    const extractedPath = path.join(fallbackExtractDir, "equaxis-notification-icon.png");
    let needsWrite = true;
    try {
      if (fs.existsSync(extractedPath) && fs.statSync(extractedPath).size === buf.length) {
        needsWrite = false;
      }
    } catch {
      needsWrite = true;
    }
    if (needsWrite) {
      fs.mkdirSync(fallbackExtractDir, { recursive: true });
      fs.writeFileSync(extractedPath, buf);
    }
    return extractedPath;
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
 * - Windows 优先加载物理多分辨率 `.ico` 包（含 `app.asar.unpacked` 解包产物），回退高分辨率 PNG buffer；
 * - macOS / Linux 使用 1x 16x16 + 2x 32x32 多倍率 PNG 位图。
 */
export function createTrayIcon(mainDir: string): NativeImage {
  if (process.platform === "win32") {
    const winIco = loadNativeIcoIfUnpacked(mainDir);
    if (winIco) {
      return winIco;
    }
    const winBuf =
      readIconBufferSafe("icon-256.png", mainDir) ??
      readIconBufferSafe("tray-icon-32.png", mainDir) ??
      readIconBufferSafe("tray-icon-16.png", mainDir);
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
