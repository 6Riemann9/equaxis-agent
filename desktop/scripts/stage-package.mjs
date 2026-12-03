#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

function parseArgs(argv) {
  let outDir = path.join(desktopRoot, "build-resources");
  let skipNpmInstall = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out-dir") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --out-dir");
      outDir = path.resolve(next);
      i += 1;
    } else if (arg === "--skip-npm-install") {
      skipNpmInstall = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { outDir, skipNpmInstall };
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

function stageDesktopResources({ outDir, skipNpmInstall } = parseArgs(process.argv.slice(2))) {
  const exeName = process.platform === "win32" ? "equaxis-native.exe" : "equaxis-native";
  const nativeSrc = path.join(repoRoot, "crates", "equaxis-native", "target", "release", exeName);
  if (!fs.existsSync(nativeSrc)) {
    throw new Error(
      `Missing compiled Rust release binary at ${nativeSrc}. Run "cargo build --release --manifest-path crates/equaxis-native/Cargo.toml" first.`
    );
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  const nativeOutDir = path.join(outDir, "native");
  const runtimeOutDir = path.join(outDir, "runtime");
  fs.mkdirSync(nativeOutDir, { recursive: true });
  fs.mkdirSync(runtimeOutDir, { recursive: true });

  // 1. 暂存 Rust 原生引擎二进制
  const nativeDst = path.join(nativeOutDir, exeName);
  fs.copyFileSync(nativeSrc, nativeDst);
  if (process.platform !== "win32") {
    fs.chmodSync(nativeDst, 0o755);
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
    copyTree(path.join(repoRoot, rel), path.join(runtimeOutDir, rel));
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
    `Staged desktop packaging resources in ${outDir} (native=${exeName}, runtime=${runtimeOutDir})`
  );
}

stageDesktopResources();
