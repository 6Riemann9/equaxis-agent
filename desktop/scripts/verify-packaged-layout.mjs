#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  inspectNativeBinaryArch,
  normalizeTargetArch,
  stageDesktopResources
} from "./stage-package.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultDesktopRoot = path.resolve(__dirname, "..");
const defaultRepoRoot = path.resolve(defaultDesktopRoot, "..");

export const REQUIRED_DESKTOP_ASSET_FILES = Object.freeze([
  "icon.ico",
  "icon-256.png",
  "tray-icon-16.png",
  "tray-icon-32.png"
]);

function readJsonObject(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing ${label}: ${filePath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse ${label} (${filePath}): ${reason}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid ${label}: expected JSON object at ${filePath}`);
  }
  return parsed;
}

function assertNonEmptyFile(filePath, label, hint = "") {
  if (!fs.existsSync(filePath)) {
    const suffix = hint ? ` — ${hint}` : "";
    throw new Error(`Missing required ${label}: ${filePath}${suffix}`);
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error(`Invalid ${label} (expected non-empty file): ${filePath}`);
  }
  return stat.size;
}

function assertCorePackagingFields(desktopPkg, pkgPath) {
  const build = desktopPkg.build;
  if (!build || typeof build !== "object" || Array.isArray(build)) {
    throw new Error(`Missing build config in ${pkgPath}`);
  }

  if (build.asar !== true) {
    throw new Error(`Expected build.asar === true in ${pkgPath} (got ${JSON.stringify(build.asar)})`);
  }

  if (!Array.isArray(build.asarUnpack) || !build.asarUnpack.includes("dist/main/assets/**/*")) {
    throw new Error(`Expected build.asarUnpack to include "dist/main/assets/**/*" in ${pkgPath}`);
  }

  if (
    !Array.isArray(build.files) ||
    !build.files.includes("dist/**/*") ||
    !build.files.includes("package.json")
  ) {
    throw new Error(
      `Expected build.files to include "dist/**/*" and "package.json" in ${pkgPath}`
    );
  }

  const extraResources = Array.isArray(build.extraResources) ? build.extraResources : [];
  const hasNativeMapping = extraResources.some(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      entry.to === "native" &&
      typeof entry.from === "string" &&
      entry.from.replace(/\\/g, "/").endsWith("native")
  );
  const hasRuntimeMapping = extraResources.some(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      entry.to === "runtime" &&
      typeof entry.from === "string" &&
      entry.from.replace(/\\/g, "/").endsWith("runtime")
  );
  if (!hasNativeMapping || !hasRuntimeMapping) {
    throw new Error(
      `Expected build.extraResources to map both "native" and "runtime" in ${pkgPath}`
    );
  }

  const nsisInclude = build.nsis?.include ?? build.win?.nsis?.include;
  if (nsisInclude !== "build/installer.nsh") {
    throw new Error(
      `Expected NSIS include === "build/installer.nsh" in ${pkgPath} (got ${JSON.stringify(nsisInclude)})`
    );
  }
}

function assertSingleArchWinDistScript(scripts, arch) {
  const key = `dist:win:${arch}`;
  const otherArch = arch === "x64" ? "arm64" : "x64";
  const cmd = scripts?.[key];
  if (typeof cmd !== "string" || !cmd.trim()) {
    throw new Error(`Missing desktop/package.json scripts["${key}"]`);
  }
  if (!cmd.startsWith("npm run build && ")) {
    throw new Error(
      `desktop/package.json scripts["${key}"] must run pre-build ("npm run build && ..."), got: ${cmd}`
    );
  }
  if (
    !cmd.includes(`stage-package.mjs --target-arch ${arch}`) ||
    !cmd.includes(`package-arch.mjs --platform win --arch ${arch}`)
  ) {
    throw new Error(
      `desktop/package.json scripts["${key}"] must stage and package single arch "${arch}", got: ${cmd}`
    );
  }
  if (
    cmd.includes(`--target-arch ${otherArch}`) ||
    cmd.includes(`--arch ${otherArch}`)
  ) {
    throw new Error(
      `desktop/package.json scripts["${key}"] must not mix "${otherArch}", got: ${cmd}`
    );
  }
}

/**
 * 静态校验桌面包 `desktop/package.json` 的 ASAR/解包/资源映射/单架构脚本及构建前后图标与 NSIS 脚本资产。
 * @param {string} [desktopRoot]
 * @param {{ skipDist?: boolean }} [options]
 */
export function verifyDesktopPackagedConfig(desktopRoot = defaultDesktopRoot, options = {}) {
  const resolvedDesktopRoot = path.resolve(desktopRoot);
  const skipDist = Boolean(options?.skipDist);
  const pkgPath = path.join(resolvedDesktopRoot, "package.json");
  const desktopPkg = readJsonObject(pkgPath, "desktop/package.json");

  assertCorePackagingFields(desktopPkg, pkgPath);
  assertSingleArchWinDistScript(desktopPkg.scripts, "x64");
  assertSingleArchWinDistScript(desktopPkg.scripts, "arm64");

  const buildAssets = [];
  for (const assetName of REQUIRED_DESKTOP_ASSET_FILES) {
    const assetPath = path.join(resolvedDesktopRoot, "build", assetName);
    assertNonEmptyFile(
      assetPath,
      `desktop/build asset "${assetName}"`,
      'Run "node desktop/scripts/generate-icons.mjs"'
    );
    buildAssets.push(assetPath);
  }

  const installerNshPath = path.join(resolvedDesktopRoot, "build", "installer.nsh");
  assertNonEmptyFile(installerNshPath, "NSIS installer script");
  const nshContent = fs.readFileSync(installerNshPath, "utf8");
  if (!/!macro\s+customUnInstall\b/.test(nshContent)) {
    throw new Error(`Expected customUnInstall macro in ${installerNshPath}`);
  }

  const distAssets = [];
  if (!skipDist) {
    for (const assetName of REQUIRED_DESKTOP_ASSET_FILES) {
      const distAssetPath = path.join(resolvedDesktopRoot, "dist", "main", "assets", assetName);
      assertNonEmptyFile(
        distAssetPath,
        `built desktop dist asset "dist/main/assets/${assetName}"`,
        'Run "npm --prefix desktop run build" first (or pass --skip-dist for static-only checks)'
      );
      distAssets.push(distAssetPath);
    }
  }

  return {
    ok: true,
    desktopRoot: resolvedDesktopRoot,
    version: typeof desktopPkg.version === "string" ? desktopPkg.version : null,
    skipDist,
    buildAssets,
    distAssets,
    installerNshPath
  };
}

function resolveExplicitBinaryForVerify(nativeBin, desktopRoot) {
  if (!nativeBin) return null;
  const repoRoot = path.resolve(desktopRoot, "..");
  const candidates = path.isAbsolute(nativeBin)
    ? [nativeBin]
    : [
        path.resolve(process.cwd(), nativeBin),
        path.resolve(repoRoot, nativeBin),
        path.resolve(desktopRoot, nativeBin)
      ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

/**
 * 校验 `stageDesktopResources` 产出的临时暂存目录布局与 `desktop/package.json` 打包配置一致。
 * @param {{
 *   desktopRoot?: string;
 *   outDir: string;
 *   targetArch?: string | null;
 *   nativeBin?: string | null;
 *   targetPlatform?: string;
 *   skipNpmInstall?: boolean;
 * }} options
 */
export function verifyStagedPackageLayout(options = {}) {
  const {
    desktopRoot = defaultDesktopRoot,
    outDir,
    targetArch = null,
    nativeBin = null,
    targetPlatform = process.platform,
    skipNpmInstall = true
  } = options;

  if (!outDir || typeof outDir !== "string") {
    throw new Error("verifyStagedPackageLayout requires a non-empty outDir");
  }

  const resolvedDesktopRoot = path.resolve(desktopRoot);
  const resolvedOutDir = path.resolve(outDir);
  if (!fs.existsSync(resolvedOutDir) || !fs.statSync(resolvedOutDir).isDirectory()) {
    throw new Error(`Staged outDir does not exist or is not a directory: ${resolvedOutDir}`);
  }

  const pkgPath = path.join(resolvedDesktopRoot, "package.json");
  const desktopPkg = readJsonObject(pkgPath, "desktop/package.json");
  assertCorePackagingFields(desktopPkg, pkgPath);

  const exeName = targetPlatform === "win32" ? "equaxis-native.exe" : "equaxis-native";
  const stagedNativePath = path.join(resolvedOutDir, "native", exeName);
  const stagedNativeSize = assertNonEmptyFile(stagedNativePath, `staged native binary (${exeName})`);

  if (nativeBin) {
    const resolvedExplicit = resolveExplicitBinaryForVerify(nativeBin, resolvedDesktopRoot);
    const srcSize = assertNonEmptyFile(resolvedExplicit, "source native binary");
    if (stagedNativeSize !== srcSize) {
      throw new Error(
        `Staged native binary size mismatch: expected ${srcSize} bytes from ${resolvedExplicit}, got ${stagedNativeSize} bytes at ${stagedNativePath}`
      );
    }
  }

  const normalizedArch = normalizeTargetArch(targetArch);
  if (normalizedArch) {
    const detected = inspectNativeBinaryArch(stagedNativePath);
    if (detected) {
      if (normalizedArch === "universal") {
        if (!detected.archs.includes("x64") || !detected.archs.includes("arm64")) {
          throw new Error(
            `Staged universal native binary missing x64/arm64 slices: [${detected.archs.join(", ")}]`
          );
        }
      } else if (!detected.archs.includes(normalizedArch)) {
        throw new Error(
          `Staged native binary architecture mismatch: expected "${normalizedArch}", detected [${detected.archs.join(", ")}]`
        );
      }
    }
  }

  const stagedRuntimeDir = path.join(resolvedOutDir, "runtime");
  const runtimePkgPath = path.join(stagedRuntimeDir, "package.json");
  const runtimePkg = readJsonObject(runtimePkgPath, "staged runtime/package.json");

  if (
    typeof desktopPkg.version === "string" &&
    typeof runtimePkg.version === "string" &&
    desktopPkg.version !== runtimePkg.version
  ) {
    throw new Error(
      `Staged runtime/package.json version (${runtimePkg.version}) does not match desktop/package.json (${desktopPkg.version})`
    );
  }

  const requiredRuntimeFiles = [
    path.join(stagedRuntimeDir, "scripts", "equaxis.mjs"),
    path.join(stagedRuntimeDir, "packages", "protocol", "index.mjs"),
    path.join(stagedRuntimeDir, "packages", "memory", "index.mjs"),
    path.join(stagedRuntimeDir, "packages", "observability", "index.mjs"),
    path.join(stagedRuntimeDir, "packages", "sandbox", "index.mjs"),
    path.join(stagedRuntimeDir, ".pi", "settings.json")
  ];
  for (const file of requiredRuntimeFiles) {
    assertNonEmptyFile(file, "staged runtime entry");
  }

  const bundledPiSettings = readJsonObject(
    path.join(stagedRuntimeDir, ".pi", "settings.json"),
    "staged runtime/.pi/settings.json"
  );
  for (const forbiddenKey of ["defaultProvider", "defaultModel"]) {
    const val = bundledPiSettings[forbiddenKey];
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      throw new Error(
        `Staged runtime/.pi/settings.json must not contain ${forbiddenKey} (found ${JSON.stringify(val)})`
      );
    }
  }

  if (!skipNpmInstall) {
    assertNonEmptyFile(
      path.join(stagedRuntimeDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"),
      "staged runtime pi-coding-agent entrypoint"
    );
  }

  return {
    ok: true,
    outDir: resolvedOutDir,
    nativeBinary: stagedNativePath,
    runtimePackageJson: runtimePkgPath,
    targetArch: normalizedArch ?? "host",
    targetPlatform
  };
}

/**
 * 校验 electron-builder 解包产物目录（如 `win-unpacked` / 安装目录）中的 ASAR 与解包资产布局。
 * @param {string} unpackedDir
 * @param {{ platform?: string }} [options]
 */
export function verifyUnpackedAppLayout(unpackedDir, options = {}) {
  if (!unpackedDir || typeof unpackedDir !== "string") {
    throw new Error("verifyUnpackedAppLayout requires a non-empty unpackedDir");
  }
  const resolvedUnpackedDir = path.resolve(unpackedDir);
  if (!fs.existsSync(resolvedUnpackedDir) || !fs.statSync(resolvedUnpackedDir).isDirectory()) {
    throw new Error(`Unpacked app directory does not exist: ${resolvedUnpackedDir}`);
  }

  const standardResources = path.join(resolvedUnpackedDir, "resources");
  const macResources = path.join(resolvedUnpackedDir, "Contents", "Resources");
  const resourcesDir = fs.existsSync(standardResources)
    ? standardResources
    : fs.existsSync(macResources)
      ? macResources
      : standardResources;

  if (!fs.existsSync(resourcesDir) || !fs.statSync(resourcesDir).isDirectory()) {
    throw new Error(`Missing resources directory in unpacked app: ${resourcesDir}`);
  }

  const appAsarPath = path.join(resourcesDir, "app.asar");
  assertNonEmptyFile(appAsarPath, "Electron ASAR archive (resources/app.asar)");

  const unpackedAssets = [];
  for (const assetName of REQUIRED_DESKTOP_ASSET_FILES) {
    const assetPath = path.join(
      resourcesDir,
      "app.asar.unpacked",
      "dist",
      "main",
      "assets",
      assetName
    );
    assertNonEmptyFile(
      assetPath,
      `ASAR unpacked desktop asset (resources/app.asar.unpacked/dist/main/assets/${assetName})`
    );
    unpackedAssets.push(assetPath);
  }

  const nativeDir = path.join(resourcesDir, "native");
  const explicitPlatform = options?.platform;
  let resolvedNativePath = null;

  if (explicitPlatform) {
    const expectedName = explicitPlatform === "win32" ? "equaxis-native.exe" : "equaxis-native";
    resolvedNativePath = path.join(nativeDir, expectedName);
    assertNonEmptyFile(resolvedNativePath, `unpacked native binary (resources/native/${expectedName})`);
  } else {
    const preferredOrder =
      process.platform === "win32"
        ? ["equaxis-native.exe", "equaxis-native"]
        : ["equaxis-native", "equaxis-native.exe"];
    for (const candidateName of preferredOrder) {
      const candidatePath = path.join(nativeDir, candidateName);
      if (fs.existsSync(candidatePath)) {
        assertNonEmptyFile(candidatePath, `unpacked native binary (resources/native/${candidateName})`);
        resolvedNativePath = candidatePath;
        break;
      }
    }
    if (!resolvedNativePath) {
      const expectedName = preferredOrder[0];
      throw new Error(
        `Missing required unpacked native binary (resources/native/${expectedName}): ${path.join(nativeDir, expectedName)}`
      );
    }
  }

  return {
    ok: true,
    unpackedDir: resolvedUnpackedDir,
    resourcesDir,
    appAsar: appAsarPath,
    unpackedAssets,
    nativeBinary: resolvedNativePath
  };
}

/**
 * 探测指定 PID 当前是否仍存活（同时兼容 Windows 与 POSIX）。
 * @param {number} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && typeof err === "object" && err.code === "EPERM") {
      return true;
    }
    return false;
  }
}

/**
 * 轮询断言给定 PID 列表在超时时间内全部退出，防止子进程树残留泄漏。
 * @param {number | Iterable<number | null | undefined>} pids
 * @param {{
 *   timeoutMs?: number;
 *   pollIntervalMs?: number;
 *   isPidAliveImpl?: (pid: number) => boolean | Promise<boolean>;
 * }} [options]
 */
export async function assertProcessesExited(pids, options = {}) {
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0
      ? options.timeoutMs
      : 5000;
  const pollIntervalMs =
    typeof options.pollIntervalMs === "number" &&
    Number.isFinite(options.pollIntervalMs) &&
    options.pollIntervalMs > 0
      ? options.pollIntervalMs
      : 50;
  const isPidAliveImpl = options.isPidAliveImpl ?? isPidAlive;

  const rawList =
    typeof pids === "number"
      ? [pids]
      : pids && typeof pids[Symbol.iterator] === "function"
        ? [...pids]
        : [];
  const checkedPids = [];
  const seen = new Set();
  for (const candidate of rawList) {
    if (Number.isInteger(candidate) && candidate > 1 && !seen.has(candidate)) {
      seen.add(candidate);
      checkedPids.push(candidate);
    }
  }

  if (checkedPids.length === 0) {
    return { ok: true, checkedPids: [], exitedPids: [], alivePids: [] };
  }

  const deadline = Date.now() + timeoutMs;
  let remainingAlive = [...checkedPids];

  while (true) {
    const nextAlive = [];
    for (const pid of remainingAlive) {
      if (await isPidAliveImpl(pid)) {
        nextAlive.push(pid);
      }
    }
    remainingAlive = nextAlive;
    if (remainingAlive.length === 0) {
      return {
        ok: true,
        checkedPids,
        exitedPids: checkedPids,
        alivePids: []
      };
    }

    const timeLeft = deadline - Date.now();
    if (timeLeft <= 0) {
      throw new Error(
        `Process exit assertion failed after ${timeoutMs}ms: still-alive PIDs [${remainingAlive.join(", ")}]`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, timeLeft)));
  }
}

/**
 * 在隔离临时目录执行暂存布局校验，并在 finally 中彻底清理临时目录（绝不写入 desktop/build-resources）。
 */
export function runIsolatedStageCheck({
  desktopRoot = defaultDesktopRoot,
  repoRoot = defaultRepoRoot,
  targetArch = null,
  nativeBin = null,
  targetPlatform = process.platform,
  skipDist = false,
  silentStageLog = false
} = {}) {
  const resolvedDesktopRoot = path.resolve(desktopRoot);
  const resolvedRepoRoot = path.resolve(repoRoot);
  const configCheck = verifyDesktopPackagedConfig(resolvedDesktopRoot, { skipDist });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-stage-check-"));
  const outDir = path.join(tmpDir, "build-resources");
  const originalLog = console.log;
  if (silentStageLog) {
    console.log = () => {};
  }
  try {
    const stageMeta = stageDesktopResources({
      outDir,
      skipNpmInstall: true,
      skipGitCheck: true,
      targetArch,
      nativeBin,
      targetPlatform,
      repoRoot: resolvedRepoRoot
    });
    const stagedCheck = verifyStagedPackageLayout({
      desktopRoot: resolvedDesktopRoot,
      outDir,
      targetArch,
      nativeBin: nativeBin ?? stageMeta.nativeSrc,
      targetPlatform,
      skipNpmInstall: true
    });
    return {
      ok: true,
      configCheck,
      stagedCheck
    };
  } finally {
    if (silentStageLog) {
      console.log = originalLog;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
}

function readNextArg(argv, index, flagName) {
  const next = argv[index + 1];
  if (!next || next.startsWith("--")) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return next;
}

export function parseVerifyLayoutArgs(argv = [], env = process.env) {
  let desktopRoot = defaultDesktopRoot;
  let stageCheck = false;
  let unpackedDir = null;
  let targetArch = normalizeTargetArch(env.EQUAXIS_TARGET_ARCH ?? env.TARGET_ARCH ?? null);
  let targetPlatform = process.platform;
  let nativeBin = env.EQUAXIS_NATIVE_BIN?.trim() || null;
  let skipDist = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--stage-check") {
      stageCheck = true;
    } else if (arg === "--skip-dist") {
      skipDist = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--unpacked-dir") {
      unpackedDir = path.resolve(readNextArg(argv, i, "--unpacked-dir"));
      i += 1;
    } else if (arg.startsWith("--unpacked-dir=")) {
      const val = arg.slice("--unpacked-dir=".length).trim();
      if (!val) throw new Error("Missing value for --unpacked-dir");
      unpackedDir = path.resolve(val);
    } else if (arg === "--desktop-root") {
      desktopRoot = path.resolve(readNextArg(argv, i, "--desktop-root"));
      i += 1;
    } else if (arg.startsWith("--desktop-root=")) {
      const val = arg.slice("--desktop-root=".length).trim();
      if (!val) throw new Error("Missing value for --desktop-root");
      desktopRoot = path.resolve(val);
    } else if (arg === "--target-arch") {
      targetArch = normalizeTargetArch(readNextArg(argv, i, "--target-arch"));
      i += 1;
    } else if (arg.startsWith("--target-arch=")) {
      targetArch = normalizeTargetArch(arg.slice("--target-arch=".length));
    } else if (arg === "--target-platform") {
      targetPlatform = readNextArg(argv, i, "--target-platform").trim();
      i += 1;
    } else if (arg.startsWith("--target-platform=")) {
      const val = arg.slice("--target-platform=".length).trim();
      if (!val) throw new Error("Missing value for --target-platform");
      targetPlatform = val;
    } else if (arg === "--native-bin") {
      nativeBin = readNextArg(argv, i, "--native-bin").trim();
      i += 1;
    } else if (arg.startsWith("--native-bin=")) {
      const val = arg.slice("--native-bin=".length).trim();
      if (!val) throw new Error("Missing value for --native-bin");
      nativeBin = val;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    desktopRoot,
    stageCheck,
    unpackedDir,
    targetArch,
    targetPlatform,
    nativeBin,
    skipDist,
    json
  };
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseVerifyLayoutArgs(argv, env);
  const report = {
    ok: true,
    desktopRoot: opts.desktopRoot,
    configCheck: null,
    stageCheck: null,
    unpackedCheck: null
  };

  if (opts.stageCheck) {
    const stageOutcome = runIsolatedStageCheck({
      desktopRoot: opts.desktopRoot,
      repoRoot: path.resolve(opts.desktopRoot, ".."),
      targetArch: opts.targetArch,
      nativeBin: opts.nativeBin,
      targetPlatform: opts.targetPlatform,
      skipDist: opts.skipDist,
      silentStageLog: opts.json
    });
    report.configCheck = stageOutcome.configCheck;
    report.stageCheck = stageOutcome.stagedCheck;
  } else if (!opts.unpackedDir) {
    report.configCheck = verifyDesktopPackagedConfig(opts.desktopRoot, {
      skipDist: opts.skipDist
    });
  }

  if (opts.unpackedDir) {
    report.unpackedCheck = verifyUnpackedAppLayout(opts.unpackedDir, {
      platform: opts.targetPlatform
    });
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const parts = [];
    if (report.configCheck) {
      parts.push(`config=OK(version=${report.configCheck.version ?? "unknown"})`);
    }
    if (report.stageCheck) {
      parts.push(`staged=OK(arch=${report.stageCheck.targetArch})`);
    }
    if (report.unpackedCheck) {
      parts.push(`unpacked=OK(${report.unpackedCheck.unpackedDir})`);
    }
    console.log(`verify-packaged-layout: ${parts.join(" ")}`);
  }
  return report;
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(fileURLToPath(import.meta.url)) ===
      fs.realpathSync(path.resolve(process.argv[1]))
    );
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    console.error(`verify-packaged-layout: FAIL - ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
