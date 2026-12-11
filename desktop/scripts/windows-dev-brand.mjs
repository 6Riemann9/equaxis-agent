import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const DEFAULT_PRODUCT_NAME = "Equaxis Desktop";
const DEFAULT_EXE_NAME = "equaxis-desktop.exe";
const DEFAULT_COMPANY_NAME = "Equaxis Contributors";
const STAMP_FILE_NAME = ".equaxis-dev-brand-stamp.json";

/** 构建用于判断开发二进制品牌缓存是否有效的指纹对象。 */
export function buildDevBrandStamp({ electronStat, iconStat, productName, version }) {
  return {
    electronSize: Number(electronStat?.size ?? 0),
    electronMtimeMs: Math.trunc(Number(electronStat?.mtimeMs ?? 0)),
    iconSize: Number(iconStat?.size ?? 0),
    iconMtimeMs: Math.trunc(Number(iconStat?.mtimeMs ?? 0)),
    productName: String(productName || DEFAULT_PRODUCT_NAME),
    version: String(version || "1.5.0")
  };
}

function stampsEqual(a, b) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return (
    a.electronSize === b.electronSize &&
    a.electronMtimeMs === b.electronMtimeMs &&
    a.iconSize === b.iconSize &&
    a.iconMtimeMs === b.iconMtimeMs &&
    a.productName === b.productName &&
    a.version === b.version
  );
}

function readPackageVersion(desktopRoot, fsImpl) {
  try {
    const raw = fsImpl.readFileSync(path.join(desktopRoot, "package.json"), "utf8");
    const parsed = JSON.parse(raw);
    const v = typeof parsed?.version === "string" ? parsed.version.trim() : "";
    return v || "1.5.0";
  } catch (err) {
    console.warn(`[dev] 读取 desktop/package.json 版本失败，回退默认版本号: ${err?.message || err}`);
    return "1.5.0";
  }
}

function execFileAsync(file, args, options, execFileImpl = execFile) {
  return new Promise((resolve, reject) => {
    execFileImpl(file, args, options, (error, stdout, stderr) => {
      if (error) {
        const msg = String(stderr || stdout || error.message || error).trim();
        reject(new Error(msg || `execFile ${file} failed`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/**
 * 使用内置 rcedit.exe（优先）或 app-builder-lib/resEdit 为 Windows 开发二进制注入品牌图标与 PE 版本信息。
 */
export async function patchWindowsExeBrand({
  exePath,
  iconPath,
  productName = DEFAULT_PRODUCT_NAME,
  exeName = DEFAULT_EXE_NAME,
  version = "1.5.0",
  desktopRoot,
  execFileImpl = execFile
}) {
  const versionStrings = {
    CompanyName: DEFAULT_COMPANY_NAME,
    FileDescription: productName,
    InternalName: productName,
    OriginalFilename: exeName,
    ProductName: productName
  };

  const rceditPath = path.join(desktopRoot, "node_modules", "electron-winstaller", "vendor", "rcedit.exe");
  if (fs.existsSync(rceditPath)) {
    try {
      await execFileAsync(
        rceditPath,
        [
          exePath,
          "--set-icon",
          iconPath,
          "--set-version-string",
          "FileDescription",
          versionStrings.FileDescription,
          "--set-version-string",
          "ProductName",
          versionStrings.ProductName,
          "--set-version-string",
          "InternalName",
          versionStrings.InternalName,
          "--set-version-string",
          "OriginalFilename",
          versionStrings.OriginalFilename,
          "--set-version-string",
          "CompanyName",
          versionStrings.CompanyName,
          "--set-file-version",
          version,
          "--set-product-version",
          version
        ],
        { windowsHide: true, timeout: 60_000 },
        execFileImpl
      );
      return;
    } catch (err) {
      console.warn(`[dev] rcedit 注入品牌资源失败，尝试 resEdit 回退: ${err?.message || err}`);
    }
  }

  const { editWindowsResources } = require(path.join(
    desktopRoot,
    "node_modules",
    "app-builder-lib",
    "out",
    "util",
    "resEdit.js"
  ));
  await editWindowsResources({
    file: exePath,
    iconPath,
    fileVersion: version,
    productVersion: version,
    versionStrings
  });
}

/**
 * 在 Windows 开发模式下按指纹缓存生成并复用带 Equaxis 品牌图标与 PE 元数据的独立可执行文件副本，
 * 避免污染原始 electron.exe，同时让任务管理器、托盘与任务栏显示「Equaxis Desktop」。
 */
export async function ensureBrandedWindowsDevElectron({
  desktopRoot,
  productName = DEFAULT_PRODUCT_NAME,
  exeName = DEFAULT_EXE_NAME,
  platform = process.platform,
  fsImpl = fs,
  patchImpl = patchWindowsExeBrand
}) {
  if (platform !== "win32") return null;

  const distDir = path.join(desktopRoot, "node_modules", "electron", "dist");
  const electronExe = path.join(distDir, "electron.exe");
  const iconPath = path.join(desktopRoot, "build", "icon.ico");
  if (!fsImpl.existsSync(electronExe) || !fsImpl.existsSync(iconPath)) {
    return null;
  }

  const brandedExe = path.join(distDir, exeName);
  const stampPath = path.join(distDir, STAMP_FILE_NAME);
  const version = readPackageVersion(desktopRoot, fsImpl);
  const expectedStamp = buildDevBrandStamp({
    electronStat: fsImpl.statSync(electronExe),
    iconStat: fsImpl.statSync(iconPath),
    productName,
    version
  });

  if (fsImpl.existsSync(brandedExe) && fsImpl.existsSync(stampPath)) {
    try {
      const currentStamp = JSON.parse(fsImpl.readFileSync(stampPath, "utf8"));
      if (stampsEqual(currentStamp, expectedStamp)) {
        return brandedExe;
      }
    } catch (err) {
      console.warn(`[dev] 开发二进制品牌指纹读取失败，将重建: ${err?.message || err}`);
    }
  }

  const tmpExe = path.join(distDir, `${exeName}.tmp-${process.pid}`);
  try {
    console.log(`[dev] 正在生成带 Equaxis 品牌标识的开发桌面端二进制 ${exeName}...`);
    fsImpl.copyFileSync(electronExe, tmpExe);
    await patchImpl({
      exePath: tmpExe,
      iconPath,
      productName,
      exeName,
      version,
      desktopRoot
    });

    try {
      fsImpl.renameSync(tmpExe, brandedExe);
    } catch (err) {
      const code = err?.code;
      if ((code === "EBUSY" || code === "EPERM" || code === "EACCES") && fsImpl.existsSync(brandedExe)) {
        console.warn(`[dev] ${exeName} 正被旧进程占用 (${code})，继续复用现有已品牌化二进制。`);
        return brandedExe;
      }
      throw err;
    }

    fsImpl.writeFileSync(stampPath, JSON.stringify(expectedStamp, null, 2), "utf8");
    return brandedExe;
  } catch (err) {
    console.warn(`[dev] 生成品牌化开发二进制失败，回退默认 electron.exe: ${err?.message || err}`);
    return fsImpl.existsSync(brandedExe) ? brandedExe : null;
  } finally {
    try {
      if (fsImpl.existsSync(tmpExe)) {
        fsImpl.unlinkSync(tmpExe);
      }
    } catch (err) {
      console.warn(`[dev] 清理临时二进制失败 (${tmpExe}): ${err?.message || err}`);
    }
  }
}
