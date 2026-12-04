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
 * 创建主窗口与 macOS Dock 使用的高清品牌图标（256x256 PNG 位图）。
 */
export function createAppIcon(mainDir: string): NativeImage {
  const buf = readIconBufferSafe("icon-256.png", mainDir);
  if (!buf) {
    return nativeImage.createEmpty();
  }
  return nativeImage.createFromBuffer(buf);
}

/**
 * 创建系统托盘使用的多倍率 PNG 位图图标（1x 16x16 + 2x 32x32），
 * 避免 Windows Electron 下 SVG data URL 返回空白图标。
 */
export function createTrayIcon(mainDir: string): NativeImage {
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
