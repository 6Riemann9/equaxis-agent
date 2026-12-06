#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultDesktopRoot = path.resolve(__dirname, "..");

const SUPPORTED_PLATFORMS = new Set(["win", "linux"]);
const SUPPORTED_TARGET_ARCHES = new Set(["x64", "arm64"]);

/**
 * 解析并校验单架构 electron-builder 打包脚本的命令行参数。
 * @param {string[]} argv
 */
export function parsePackageArchArgs(argv = []) {
  let platform = "win";
  let arch = null;
  let dryRun = false;

  const readVal = (idx, flag) => {
    const val = argv[idx + 1];
    if (!val || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val.trim();
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--platform") {
      platform = readVal(i, "--platform").toLowerCase();
      i += 1;
    } else if (arg.startsWith("--platform=")) {
      platform = arg.slice("--platform=".length).trim().toLowerCase();
    } else if (arg === "--arch") {
      arch = readVal(i, "--arch").toLowerCase();
      i += 1;
    } else if (arg.startsWith("--arch=")) {
      arch = arg.slice("--arch=".length).trim().toLowerCase();
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!SUPPORTED_PLATFORMS.has(platform)) {
    throw new Error(`Unsupported --platform "${platform}" (expected win | linux)`);
  }
  if (!arch || !SUPPORTED_TARGET_ARCHES.has(arch)) {
    throw new Error(`Unsupported or missing --arch "${arch ?? ""}" (expected x64 | arm64)`);
  }

  return { platform, arch, dryRun };
}

/**
 * 深拷贝 desktop/package.json 中的 build 配置并精确裁剪为单一目标架构，
 * 避免 electron-builder 仍按 build.win.target 全量架构混打造成产物碰撞。
 * @param {Record<string, any>} desktopPkg
 * @param {{ platform?: string; arch: string }} options
 */
export function buildSingleArchElectronConfig(desktopPkg, { platform = "win", arch }) {
  if (!desktopPkg || typeof desktopPkg !== "object" || !desktopPkg.build || typeof desktopPkg.build !== "object") {
    throw new Error("desktop/package.json 缺少有效的 build 配置对象");
  }
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    throw new Error(`Unsupported platform "${platform}"`);
  }
  if (!SUPPORTED_TARGET_ARCHES.has(arch)) {
    throw new Error(`Unsupported ${platform} arch "${arch}"`);
  }

  const config = structuredClone(desktopPkg.build);
  if (platform === "linux") {
    const rawTargets = Array.isArray(config.linux?.target) ? config.linux.target : ["AppImage", "deb", "rpm"];
    const targetNames = rawTargets
      .map((entry) => (typeof entry === "string" ? entry : entry?.target))
      .filter((name) => typeof name === "string" && name.trim().length > 0);
    const resolvedTargets = targetNames.length > 0 ? [...new Set(targetNames)] : ["AppImage", "deb", "rpm"];
    config.linux = {
      ...(config.linux || {}),
      target: resolvedTargets.map((target) => ({ target, arch: [arch] }))
    };
    return config;
  }

  config.win = {
    ...(config.win || {}),
    target: [
      { target: "nsis", arch: [arch] },
      { target: "zip", arch: [arch] }
    ]
  };
  return config;
}

/**
 * 使用裁剪后的单架构临时配置文件驱动本地 electron-builder 执行打包。
 */
export function runPackageArch({
  desktopRoot = defaultDesktopRoot,
  platform = "win",
  arch,
  dryRun = false
}) {
  const pkgPath = path.join(desktopRoot, "package.json");
  const desktopPkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const singleConfig = buildSingleArchElectronConfig(desktopPkg, { platform, arch });

  if (dryRun) {
    return { ok: true, dryRun: true, platform, arch, config: singleConfig };
  }

  const cliPath = path.resolve(desktopRoot, "node_modules", "electron-builder", "cli.js");
  if (!fs.existsSync(cliPath)) {
    throw new Error(`未找到 electron-builder CLI 入口: ${cliPath}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `equaxis-eb-${platform}-${arch}-`));
  const tmpConfigPath = path.join(tmpDir, "electron-builder.json");

  try {
    fs.writeFileSync(tmpConfigPath, JSON.stringify(singleConfig, null, 2), "utf8");
    const platformFlag = platform === "linux" ? "--linux" : "--win";
    const ebArgs = [cliPath, platformFlag, `--${arch}`, "--publish", "never", "--config", tmpConfigPath];
    const result = spawnSync(process.execPath, ebArgs, {
      cwd: desktopRoot,
      stdio: "inherit",
      windowsHide: true
    });
    if (result.error) {
      throw result.error;
    }
    if (typeof result.status === "number" && result.status !== 0) {
      return { ok: false, status: result.status, platform, arch };
    }
    return { ok: true, status: 0, platform, arch };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  try {
    const opts = parsePackageArchArgs(process.argv.slice(2));
    const outcome = runPackageArch(opts);
    if (opts.dryRun) {
      console.log(JSON.stringify(outcome, null, 2));
    } else if (!outcome.ok) {
      process.exitCode = outcome.status ?? 1;
    }
  } catch (err) {
    console.error(`package-arch: FAILED - ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
