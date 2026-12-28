#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveWindowsNativePosixShell } from "../../packages/sandbox/windows-shell-hints.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const SUPPORTED_ARCHES = new Set(["x64", "arm64", "universal"]);

/**
 * 规范化目标架构名称（兼容 Rust target 与 Node/electron-builder 命名）。
 * @param {string | undefined | null} rawArch
 * @returns {string | null}
 */
export function normalizeTargetArch(rawArch) {
  if (rawArch === undefined || rawArch === null) return null;
  const trimmed = String(rawArch).trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === "x86_64" || trimmed === "amd64" || trimmed === "x64") return "x64";
  if (trimmed === "aarch64" || trimmed === "arm64") return "arm64";
  if (trimmed === "universal" || trimmed === "fat") return "universal";
  throw new Error(`Unsupported --target-arch "${rawArch}" (expected x64 | arm64 | universal)`);
}

function readNextFlagValue(argv, index, flagName) {
  const next = argv[index + 1];
  if (!next || next.startsWith("--")) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return next;
}

/**
 * 解析打包资源暂存脚本参数，保持默认无参调用 100% 向后兼容。
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 */
export function parseArgs(argv = [], env = process.env) {
  let outDir = path.join(desktopRoot, "build-resources");
  let skipNpmInstall = false;
  let skipGitCheck = false;
  let targetArch = normalizeTargetArch(env.EQUAXIS_TARGET_ARCH ?? env.TARGET_ARCH ?? null);
  let nativeBin = env.EQUAXIS_NATIVE_BIN?.trim() || null;
  let targetPlatform = process.platform;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out-dir") {
      outDir = path.resolve(readNextFlagValue(argv, i, "--out-dir"));
      i += 1;
    } else if (arg.startsWith("--out-dir=")) {
      const value = arg.slice("--out-dir=".length).trim();
      if (!value) throw new Error("Missing value for --out-dir");
      outDir = path.resolve(value);
    } else if (arg === "--target-arch") {
      targetArch = normalizeTargetArch(readNextFlagValue(argv, i, "--target-arch"));
      i += 1;
    } else if (arg.startsWith("--target-arch=")) {
      targetArch = normalizeTargetArch(arg.slice("--target-arch=".length));
    } else if (arg === "--native-bin") {
      nativeBin = readNextFlagValue(argv, i, "--native-bin").trim();
      i += 1;
    } else if (arg.startsWith("--native-bin=")) {
      const value = arg.slice("--native-bin=".length).trim();
      if (!value) throw new Error("Missing value for --native-bin");
      nativeBin = value;
    } else if (arg === "--target-platform") {
      targetPlatform = readNextFlagValue(argv, i, "--target-platform").trim();
      i += 1;
    } else if (arg.startsWith("--target-platform=")) {
      const value = arg.slice("--target-platform=".length).trim();
      if (!value) throw new Error("Missing value for --target-platform");
      targetPlatform = value;
    } else if (arg === "--skip-npm-install") {
      skipNpmInstall = true;
    } else if (arg === "--skip-git-check") {
      skipGitCheck = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (targetArch && !SUPPORTED_ARCHES.has(targetArch)) {
    throw new Error(`Unsupported target arch: ${targetArch}`);
  }

  return { outDir, skipNpmInstall, skipGitCheck, targetArch, nativeBin, targetPlatform };
}

/**
 * 轻量读取 PE/Mach-O/ELF 二进制头以识别真实可执行架构，避免跨架构打包错配。
 * 若为非标准可执行占位文件（如单元测试桩文件）则返回 null。
 * @param {string} filePath
 * @returns {{ format: string; archs: string[] } | null}
 */
export function inspectNativeBinaryArch(filePath) {
  let fd;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 64) return null;
    const readLen = Math.min(stat.size, 4096);
    const buf = Buffer.alloc(readLen);
    fd = fs.openSync(filePath, "r");
    fs.readSync(fd, buf, 0, readLen, 0);

    // 1. Windows PE/COFF: "MZ" + e_lfanew -> "PE\0\0" + Machine (u16 LE)
    if (buf[0] === 0x4d && buf[1] === 0x5a) {
      const peOffset = buf.readUInt32LE(0x3c);
      if (peOffset + 6 <= readLen && buf.readUInt32LE(peOffset) === 0x00004550) {
        const machine = buf.readUInt16LE(peOffset + 4);
        if (machine === 0x8664) return { format: "pe", archs: ["x64"] };
        if (machine === 0xaa64) return { format: "pe", archs: ["arm64"] };
        return { format: "pe", archs: [`0x${machine.toString(16)}`] };
      }
    }

    // 2. macOS Fat / Universal Mach-O: 0xCAFEBABE (BE) or 0xCAFEBABF (64-bit fat)
    const magicBe = buf.readUInt32BE(0);
    if (magicBe === 0xcafebabe || magicBe === 0xcafebabf) {
      const nfat = buf.readUInt32BE(4);
      const entrySize = magicBe === 0xcafebabe ? 20 : 32;
      const archs = [];
      for (let i = 0; i < nfat && 8 + (i + 1) * entrySize <= readLen; i += 1) {
        const cputype = buf.readUInt32BE(8 + i * entrySize);
        if (cputype === 0x01000007) archs.push("x64");
        else if (cputype === 0x0100000c) archs.push("arm64");
        else archs.push(`0x${cputype.toString(16)}`);
      }
      return { format: "macho-fat", archs };
    }

    // 3. macOS Single-arch Mach-O 64-bit LE: 0xFEEDFACF -> cputype at offset 4 (LE)
    const magicLe = buf.readUInt32LE(0);
    if (magicLe === 0xfeedfacf) {
      const cputype = buf.readUInt32LE(4);
      if (cputype === 0x01000007) return { format: "macho", archs: ["x64"] };
      if (cputype === 0x0100000c) return { format: "macho", archs: ["arm64"] };
      return { format: "macho", archs: [`0x${cputype.toString(16)}`] };
    }

    // 4. Linux ELF: 0x7F "ELF", e_machine at offset 18 (u16 LE on little-endian)
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
      const eMachine = buf.readUInt16LE(18);
      if (eMachine === 62) return { format: "elf", archs: ["x64"] };
      if (eMachine === 183) return { format: "elf", archs: ["arm64"] };
      return { format: "elf", archs: [String(eMachine)] };
    }

    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭句柄异常
      }
    }
  }
}

function assertBinaryMatchesTargetArch(filePath, targetArch) {
  if (!targetArch) return;
  const detected = inspectNativeBinaryArch(filePath);
  if (!detected) return;
  if (targetArch === "universal") {
    if (!detected.archs.includes("x64") || !detected.archs.includes("arm64")) {
      throw new Error(
        `Native binary "${filePath}" (${detected.format}: [${detected.archs.join(", ")}]) is not a macOS universal binary containing both x64 and arm64 slices.`
      );
    }
    return;
  }
  if (!detected.archs.includes(targetArch)) {
    throw new Error(
      `Native binary architecture mismatch for "${filePath}": expected "${targetArch}", detected [${detected.archs.join(", ")}] (${detected.format}).`
    );
  }
}

function resolveExistingExplicitPath(rawPath, baseRepoRoot = repoRoot) {
  const candidates = path.isAbsolute(rawPath)
    ? [rawPath]
    : [
        path.resolve(process.cwd(), rawPath),
        path.resolve(baseRepoRoot, rawPath),
        path.resolve(desktopRoot, rawPath)
      ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

/**
 * 解析待暂存的 equaxis-native(.exe) 源路径，支持显式路径、跨架构交叉编译产物与默认本地构建回退。
 */
export function resolveNativeSource({
  targetArch = null,
  nativeBin = null,
  targetPlatform = process.platform,
  hostArch = process.arch,
  baseRepoRoot = repoRoot
} = {}) {
  const exeName = targetPlatform === "win32" ? "equaxis-native.exe" : "equaxis-native";
  const targetBaseDir = path.join(baseRepoRoot, "crates", "equaxis-native", "target");
  const defaultReleasePath = path.join(targetBaseDir, "release", exeName);

  if (nativeBin) {
    const resolved = resolveExistingExplicitPath(nativeBin, baseRepoRoot);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Specified --native-bin / EQUAXIS_NATIVE_BIN not found: ${resolved}`);
    }
    assertBinaryMatchesTargetArch(resolved, targetArch);
    return { nativeSrc: resolved, exeName };
  }

  if (!targetArch) {
    if (!fs.existsSync(defaultReleasePath)) {
      throw new Error(
        `Missing compiled Rust release binary at ${defaultReleasePath}. Run "cargo build --release --manifest-path crates/equaxis-native/Cargo.toml" first.`
      );
    }
    return { nativeSrc: defaultReleasePath, exeName };
  }

  const archCandidates = [];
  if (targetPlatform === "win32") {
    if (targetArch === "arm64") {
      archCandidates.push(
        path.join(targetBaseDir, "aarch64-pc-windows-msvc", "release", "equaxis-native.exe"),
        path.join(targetBaseDir, "release", "equaxis-native-windows-arm64.exe")
      );
    } else if (targetArch === "x64") {
      archCandidates.push(
        path.join(targetBaseDir, "x86_64-pc-windows-msvc", "release", "equaxis-native.exe"),
        path.join(targetBaseDir, "release", "equaxis-native-windows-x64.exe")
      );
    }
  } else if (targetPlatform === "darwin") {
    if (targetArch === "universal") {
      archCandidates.push(path.join(targetBaseDir, "release", "equaxis-native-macos-universal"));
    } else if (targetArch === "arm64") {
      archCandidates.push(
        path.join(targetBaseDir, "aarch64-apple-darwin", "release", "equaxis-native"),
        path.join(targetBaseDir, "release", "equaxis-native-macos-arm64")
      );
    } else if (targetArch === "x64") {
      archCandidates.push(
        path.join(targetBaseDir, "x86_64-apple-darwin", "release", "equaxis-native"),
        path.join(targetBaseDir, "release", "equaxis-native-macos-x64")
      );
    }
  } else {
    if (targetArch === "arm64") {
      archCandidates.push(
        path.join(targetBaseDir, "aarch64-unknown-linux-gnu", "release", "equaxis-native"),
        path.join(targetBaseDir, "release", "equaxis-native-linux-arm64")
      );
    } else if (targetArch === "x64") {
      archCandidates.push(
        path.join(targetBaseDir, "x86_64-unknown-linux-gnu", "release", "equaxis-native"),
        path.join(targetBaseDir, "release", "equaxis-native-linux-x64")
      );
    }
  }

  for (const candidate of archCandidates) {
    if (fs.existsSync(candidate)) {
      assertBinaryMatchesTargetArch(candidate, targetArch);
      return { nativeSrc: candidate, exeName };
    }
  }

  // 若默认路径存在且与目标架构一致（或非交叉编译同架构构建），允许直接回退使用
  if (fs.existsSync(defaultReleasePath)) {
    const detected = inspectNativeBinaryArch(defaultReleasePath);
    if (detected) {
      assertBinaryMatchesTargetArch(defaultReleasePath, targetArch);
      return { nativeSrc: defaultReleasePath, exeName };
    }
    if (targetArch === hostArch || targetArch === "universal") {
      return { nativeSrc: defaultReleasePath, exeName };
    }
  }

  throw new Error(
    `Missing compiled Rust release binary for target-arch="${targetArch}" (platform=${targetPlatform}). Checked: ${[...archCandidates, defaultReleasePath].join(", ")}`
  );
}

function shouldCopyRuntimePath(srcPath) {
  const normalized = srcPath.replace(/\\/g, "/");
  return !/(?:^|\/)(?:\.git|node_modules|\.pi\/runtime|\.pi\/companion)(?:\/|$)/.test(normalized);
}

function pruneNodeModulesDevFiles(dir) {
  let removedFiles = 0;
  let removedBytes = 0;
  if (!fs.existsSync(dir)) return { removedFiles, removedBytes };

  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (/\.(?:map|d\.ts|d\.mts|d\.cts|tsbuildinfo)$/i.test(entry.name)) {
        try {
          removedBytes += fs.statSync(fullPath).size;
          fs.unlinkSync(fullPath);
          removedFiles += 1;
        } catch {
          // 尽力清理源码映射与类型声明文件
        }
      }
    }
  }
  return { removedFiles, removedBytes };
}

function computePathByteSize(targetPath) {
  let total = 0;
  const stack = [targetPath];
  while (stack.length > 0) {
    const current = stack.pop();
    const stat = fs.lstatSync(current);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        stack.push(path.join(current, entry.name));
      }
    } else if (stat.isFile()) {
      total += stat.size;
    }
  }
  return total;
}

function collectPiTuiNativeDirs(nodeModulesDir) {
  const results = [];
  if (!fs.existsSync(nodeModulesDir)) return results;

  const stack = [nodeModulesDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      // catch-ok: 遍历时遇到不可读或失效目录跳过，避免中断整棵依赖树扫描。
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === ".bin") continue;
      const fullPath = path.join(current, entry.name);
      if (entry.name === "@earendil-works") {
        const piTuiNative = path.join(fullPath, "pi-tui", "native");
        if (fs.existsSync(piTuiNative)) {
          results.push(piTuiNative);
        }
        const nestedPiTui = path.join(fullPath, "pi-tui", "node_modules");
        if (fs.existsSync(nestedPiTui)) {
          stack.push(nestedPiTui);
        }
        const piCodingAgentDeps = path.join(fullPath, "pi-coding-agent", "node_modules");
        if (fs.existsSync(piCodingAgentDeps)) {
          stack.push(piCodingAgentDeps);
        }
        continue;
      }
      if (entry.name.startsWith("@")) {
        for (const scopedChild of fs.readdirSync(fullPath, { withFileTypes: true })) {
          if (!scopedChild.isDirectory()) continue;
          const nestedMods = path.join(fullPath, scopedChild.name, "node_modules");
          if (fs.existsSync(nestedMods)) {
            stack.push(nestedMods);
          }
        }
      } else {
        const nestedMods = path.join(fullPath, "node_modules");
        if (fs.existsSync(nestedMods)) {
          stack.push(nestedMods);
        }
        if (entry.name === "node_modules") {
          stack.push(fullPath);
        }
      }
    }
  }

  return results;
}

/**
 * 按目标平台与架构精确裁剪 `@earendil-works/pi-tui/native` 预编译目录及源码构建脚本，
 * 避免跨平台残留与 macOS universal 打包阶段 `@electron/universal` 原生插件碰撞。
 *
 * @param {string} nodeModulesDir
 * @param {{ targetPlatform?: string; targetArch?: string | null }} [options]
 */
export function pruneForeignNativePrebuilds(
  nodeModulesDir,
  { targetPlatform = process.platform, targetArch = process.arch } = {}
) {
  let removedEntries = 0;
  let removedBytes = 0;
  if (!fs.existsSync(nodeModulesDir)) {
    return { removedEntries, removedBytes };
  }

  const normalizedPlatform = String(targetPlatform || process.platform).trim().toLowerCase();
  const normalizedArch = normalizeTargetArch(targetArch) ?? process.arch;
  const nativeDirs = collectPiTuiNativeDirs(nodeModulesDir);

  const removeEntry = (entryPath) => {
    if (!fs.existsSync(entryPath)) return;
    removedBytes += computePathByteSize(entryPath);
    fs.rmSync(entryPath, { recursive: true, force: true });
    removedEntries += 1;
  };

  for (const nativeDir of nativeDirs) {
    for (const platEntry of fs.readdirSync(nativeDir, { withFileTypes: true })) {
      const platPath = path.join(nativeDir, platEntry.name);
      if (!platEntry.isDirectory()) continue;
      if (platEntry.name !== normalizedPlatform) {
        removeEntry(platPath);
        continue;
      }

      // 清理当前平台下的源码目录与编译脚本，仅保留运行时所需 prebuilds
      removeEntry(path.join(platPath, "src"));
      removeEntry(path.join(platPath, "build.mjs"));

      const prebuildsDir = path.join(platPath, "prebuilds");
      if (!fs.existsSync(prebuildsDir)) continue;

      for (const archEntry of fs.readdirSync(prebuildsDir, { withFileTypes: true })) {
        if (!archEntry.isDirectory()) continue;
        const archDirPath = path.join(prebuildsDir, archEntry.name);
        if (normalizedPlatform === "darwin" && normalizedArch === "universal") {
          if (archEntry.name !== "darwin-arm64" && archEntry.name !== "darwin-x64") {
            removeEntry(archDirPath);
          }
        } else {
          const expectedArchDir = `${normalizedPlatform}-${normalizedArch}`;
          if (archEntry.name !== expectedArchDir) {
            removeEntry(archDirPath);
          }
        }
      }
    }
  }

  return { removedEntries, removedBytes };
}

function copyTree(src, dst) {
  if (!fs.existsSync(src)) {
    throw new Error(`Required runtime source missing: ${src}`);
  }
  fs.cpSync(src, dst, {
    recursive: true,
    force: true,
    filter: shouldCopyRuntimePath
  });
}

const FORBIDDEN_BUNDLED_PI_SETTING_KEYS = ["defaultProvider", "defaultModel"];

/**
 * 校验 `.pi/` 目录在 git 下是否存在未提交改动（工作区或暂存区），非零退出即拦截打包。
 * @param {string} resolvedRoot
 * @param {string[]} gitArgs
 * @param {string} changeLabel
 */
function runPiGitDiffCheck(resolvedRoot, gitArgs, changeLabel) {
  try {
    execFileSync("git", gitArgs, {
      cwd: resolvedRoot,
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    });
  } catch (err) {
    const detail = String(err?.stderr || err?.stdout || err?.message || "").trim();
    const suffix = detail ? `\n${detail}` : "";
    throw new Error(
      `打包门禁失败：检测到 .pi/ 目录存在${changeLabel}（git ${gitArgs.join(" ")} 退出码非 0）。请先提交或还原 .pi/ 变更后再打包；如需只读调试请传入 --skip-git-check。${suffix}`
    );
  }
}

/**
 * 校验随安装包暂存的 `.pi/settings.json` 不含个人默认模型字段，且 `.pi/` 在 git 中无脏变更。
 * 依据基线约定保留 `defaultThinkingLevel: "off"`，仅严格拦截非空 `defaultProvider` 与 `defaultModel`。
 * @param {string} [targetRepoRoot]
 * @param {{ skipGitCheck?: boolean; allowMissingSettings?: boolean }} [options]
 */
export function assertCleanBundledPiSettings(targetRepoRoot = repoRoot, options = {}) {
  const resolvedRoot = path.resolve(targetRepoRoot || repoRoot);
  const settingsPath = path.join(resolvedRoot, ".pi", "settings.json");
  const allowMissingSettings = Boolean(options?.allowMissingSettings);
  const skipGitCheck = Boolean(options?.skipGitCheck);

  if (!fs.existsSync(settingsPath)) {
    if (!allowMissingSettings) {
      throw new Error(`打包门禁失败：缺少必要配置文件 ${settingsPath}`);
    }
  } else {
    let parsed;
    try {
      const raw = fs.readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, "");
      parsed = JSON.parse(raw);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`打包门禁失败：无法解析 ${settingsPath}（${reason}）`);
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`打包门禁失败：${settingsPath} 根节点必须为 JSON 对象`);
    }

    const dirtyFields = [];
    for (const key of FORBIDDEN_BUNDLED_PI_SETTING_KEYS) {
      const value = parsed[key];
      if (value !== undefined && value !== null && String(value).trim() !== "") {
        dirtyFields.push(`${key}=${JSON.stringify(value)}`);
      }
    }
    if (dirtyFields.length > 0) {
      throw new Error(
        `打包门禁失败：${settingsPath} 包含个人默认模型字段（${dirtyFields.join("、")}），禁止将私有配置随安装包打入用户机器。请移除上述字段（个人默认模型应写入 ~/.pi/agent/settings.json）。`
      );
    }
  }

  if (!skipGitCheck && fs.existsSync(path.join(resolvedRoot, ".git"))) {
    runPiGitDiffCheck(resolvedRoot, ["diff", "--exit-code", "--", ".pi/"], "未提交工作区变更");
    runPiGitDiffCheck(resolvedRoot, ["diff", "--cached", "--exit-code", "--", ".pi/"], "已暂存未提交变更");
  }
}

export function stageDesktopResources(options = {}) {
  const {
    outDir = path.join(desktopRoot, "build-resources"),
    skipNpmInstall = false,
    skipGitCheck = false,
    targetArch = null,
    nativeBin = null,
    busyboxBin = null,
    targetPlatform = process.platform,
    repoRoot: customRepoRoot = repoRoot
  } = options;

  const effectiveRepoRoot = path.resolve(customRepoRoot);

  // 暂存 copyEntries 前强制拦截个人默认模型及未提交 .pi/ 脏配置
  assertCleanBundledPiSettings(effectiveRepoRoot, { skipGitCheck: Boolean(skipGitCheck) });

  const { nativeSrc, exeName } = resolveNativeSource({
    targetArch,
    nativeBin,
    targetPlatform,
    baseRepoRoot: effectiveRepoRoot
  });

  fs.rmSync(outDir, { recursive: true, force: true });
  const nativeOutDir = path.join(outDir, "native");
  const runtimeOutDir = path.join(outDir, "runtime");
  fs.mkdirSync(nativeOutDir, { recursive: true });
  fs.mkdirSync(runtimeOutDir, { recursive: true });

  // 1. 暂存 Rust 原生引擎二进制，并在 Windows x64 包内顺带内置纯 Win32 busybox.exe（开箱即用，免首次联网拉取）
  const nativeDst = path.join(nativeOutDir, exeName);
  fs.copyFileSync(nativeSrc, nativeDst);
  if (targetPlatform !== "win32") {
    fs.chmodSync(nativeDst, 0o755);
  }
  let bundledBusyBox = null;
  if (targetPlatform === "win32" && targetArch !== "arm64") {
    const resolvedBb = busyboxBin
      ? resolveExistingExplicitPath(busyboxBin, effectiveRepoRoot)
      : resolveWindowsNativePosixShell({
          platform: "win32",
          env: process.env,
          repoRoot: effectiveRepoRoot
        })?.shell ?? null;
    if (resolvedBb && fs.existsSync(resolvedBb)) {
      const bbDst = path.join(nativeOutDir, "busybox.exe");
      fs.copyFileSync(resolvedBb, bbDst);
      bundledBusyBox = bbDst;
    }
  }

  // 2. 暂存打包态自包含 Equaxis 运行时文件
  const copyEntries = [
    "package.json",
    "package-lock.json",
    "packages",
    "src",
    "scripts",
    path.join(".pi", "equaxis.json"),
    path.join(".pi", "equaxis.schema.json"),
    path.join(".pi", "settings.json"),
    path.join(".pi", "extensions")
  ];
  for (const rel of copyEntries) {
    copyTree(path.join(effectiveRepoRoot, rel), path.join(runtimeOutDir, rel));
  }

  // 3. 在 runtime 目录内安装精简生产依赖并裁剪 *.map / *.d.ts 减小安装包体积
  if (!skipNpmInstall) {
    const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
    execFileSync(
      npmBin,
      ["ci", "--omit=dev", "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund"],
      {
        cwd: runtimeOutDir,
        stdio: "inherit",
        shell: process.platform === "win32"
      }
    );
    const pruned = pruneNodeModulesDevFiles(path.join(runtimeOutDir, "node_modules"));
    console.log(
      `Pruned ${pruned.removedFiles} source-map/type-declaration files (${(pruned.removedBytes / (1024 * 1024)).toFixed(2)} MB) from runtime/node_modules`
    );
    const effectiveNativeArch = targetArch ?? (targetPlatform === "darwin" ? "universal" : process.arch);
    const prunedPrebuilds = pruneForeignNativePrebuilds(path.join(runtimeOutDir, "node_modules"), {
      targetPlatform,
      targetArch: effectiveNativeArch
    });
    console.log(
      `Pruned ${prunedPrebuilds.removedEntries} foreign native prebuild/src entries (${(prunedPrebuilds.removedBytes / 1024).toFixed(1)} KB) for ${targetPlatform}/${effectiveNativeArch}`
    );
  }

  // 4. 关键运行入口完整性校验
  const requiredFiles = [
    nativeDst,
    path.join(runtimeOutDir, "scripts", "equaxis.mjs"),
    path.join(runtimeOutDir, "packages", "protocol", "index.mjs"),
    path.join(runtimeOutDir, "packages", "memory", "index.mjs"),
    path.join(runtimeOutDir, "packages", "observability", "index.mjs"),
    path.join(runtimeOutDir, "packages", "sandbox", "index.mjs"),
    ...(skipNpmInstall
      ? []
      : [
          path.join(runtimeOutDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"),
          path.join(runtimeOutDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js")
        ])
  ];
  for (const file of requiredFiles) {
    if (!fs.existsSync(file)) {
      throw new Error(`Staged desktop resource check failed: missing ${file}`);
    }
  }

  console.log(
    `Staged desktop packaging resources in ${outDir} (arch=${targetArch ?? "host"}, nativeSrc=${nativeSrc}, native=${exeName}, runtime=${runtimeOutDir})`
  );

  return {
    outDir,
    nativeSrc,
    nativeDst,
    exeName,
    targetArch: targetArch ?? "host",
    ...(bundledBusyBox ? { busyboxDst: bundledBusyBox } : {})
  };
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  stageDesktopResources(parseArgs(process.argv.slice(2)));
}
