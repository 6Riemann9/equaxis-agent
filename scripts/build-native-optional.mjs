#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSyncManaged } from "#sandbox/spawn-managed";

const defaultProjectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NATIVE_MANIFEST_PATH = "crates/equaxis-native/Cargo.toml";

function writeOutput(target, fallbackStream, message) {
  if (typeof target === "function") {
    target(message);
    return;
  }
  if (target && typeof target.write === "function") {
    target.write(`${message}\n`);
    return;
  }
  fallbackStream.write(`${message}\n`);
}

/**
 * 构造缺失 Cargo 工具链时的降级提示与平台安装指引。
 *
 * @param {{ platform?: string; strict?: boolean }} [options]
 * @returns {string}
 */
export function formatMissingCargoGuidance({ platform = process.platform, strict = false } = {}) {
  const header = strict
    ? "[desktop:native] ERROR (--strict): Rust `cargo` toolchain not found; native build is required."
    : "[desktop:native] WARNING: Rust `cargo` toolchain not found; skipping optional native build (equaxis-native). Desktop UI build will continue in degraded mode without native PTY/sandbox acceleration.";

  const lines = [header, ""];
  if (platform === "win32") {
    lines.push("Windows installation instructions:");
    lines.push("  1. Install Rust via rustup: https://rustup.rs (e.g. `winget install Rustlang.Rustup`).");
    lines.push('  2. Install Visual Studio C++ Build Tools (select the "Desktop development with C++" workload for MSVC linker & Windows SDK).');
    lines.push("  3. Open a new terminal and run `npm run desktop:native`.");
  } else {
    lines.push("Installation instructions:");
    lines.push("  1. Install Rust via rustup: https://rustup.rs");
    lines.push("  2. Ensure a platform C compiler/linker is installed (e.g. `build-essential` on Linux, Xcode Command Line Tools on macOS, or Visual Studio C++ Build Tools on Windows).");
    lines.push("  3. Open a new terminal and run `npm run desktop:native`.");
  }
  return lines.join("\n");
}

/**
 * 探测 `cargo --version` 并在可用时编译 crates/equaxis-native；
 * 缺失 Cargo 且非 strict 模式时打印明确降级提示与安装指引并返回 0（不中断 desktop:build）。
 *
 * @param {{
 *   projectRoot?: string;
 *   spawnSyncImpl?: typeof import("node:child_process").spawnSync;
 *   platform?: string;
 *   strict?: boolean;
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
 *   stdio?: import("node:child_process").StdioOptions;
 *   stdout?: ((msg: string) => void) | { write: (chunk: string) => unknown };
 *   stderr?: ((msg: string) => void) | { write: (chunk: string) => unknown };
 * }} [options]
 */
export function buildNativeOptional(options = {}) {
  const resolvedRoot = path.resolve(options?.projectRoot ?? defaultProjectRoot);
  const platform = options?.platform ?? process.platform;
  const strict = Boolean(options?.strict);
  const env = options?.env ?? process.env;
  const stdio = options?.stdio ?? "inherit";
  const spawnSyncImpl = typeof options?.spawnSyncImpl === "function" ? options.spawnSyncImpl : undefined;

  const probeOptions = {
    cwd: resolvedRoot,
    env,
    platform,
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true
  };
  if (spawnSyncImpl) {
    probeOptions.spawnSyncImpl = spawnSyncImpl;
  }

  const probe = spawnSyncManaged("cargo", ["--version"], probeOptions);
  const cargoAvailable = !probe?.error && probe?.status === 0;

  if (!cargoAvailable) {
    const guidance = formatMissingCargoGuidance({ platform, strict });
    if (strict) {
      writeOutput(options?.stderr, process.stderr, guidance);
      return {
        ok: false,
        status: 1,
        built: false,
        degraded: false,
        cargoAvailable: false,
        reason: "cargo-missing",
        error: probe?.error?.message ?? null
      };
    }
    writeOutput(options?.stdout, process.stdout, guidance);
    return {
      ok: true,
      status: 0,
      built: false,
      degraded: true,
      cargoAvailable: false,
      reason: "cargo-missing",
      error: null
    };
  }

  const cargoVersion = String(probe.stdout ?? "").trim();
  writeOutput(
    options?.stdout,
    process.stdout,
    `[desktop:native] Detected ${cargoVersion || "cargo"}; building ${NATIVE_MANIFEST_PATH}...`
  );

  const buildOptions = {
    cwd: resolvedRoot,
    env,
    platform,
    stdio,
    windowsHide: true
  };
  if (spawnSyncImpl) {
    buildOptions.spawnSyncImpl = spawnSyncImpl;
  }

  const buildResult = spawnSyncManaged(
    "cargo",
    ["build", "--release", "--manifest-path", NATIVE_MANIFEST_PATH],
    buildOptions
  );

  const rawStatus = buildResult?.status;
  const status = buildResult?.error
    ? (typeof rawStatus === "number" && rawStatus !== 0 ? rawStatus : 1)
    : (typeof rawStatus === "number" ? rawStatus : 1);
  const ok = !buildResult?.error && status === 0;
  const error = buildResult?.error ? buildResult.error.message : null;

  if (!ok) {
    writeOutput(
      options?.stderr,
      process.stderr,
      `[desktop:native] Cargo release build failed (status=${status}${error ? `: ${error}` : ""}).`
    );
  }

  return {
    ok,
    status: ok ? 0 : (status || 1),
    built: ok,
    degraded: false,
    cargoAvailable: true,
    cargoVersion,
    reason: ok ? "built" : "cargo-build-failed",
    error
  };
}

/**
 * 解析 build-native-optional CLI 参数。
 * @param {string[]} [argv]
 */
export function parseBuildNativeArgs(argv = []) {
  let strict = false;
  let projectRoot = defaultProjectRoot;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--strict") {
      strict = true;
    } else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --root");
      }
      projectRoot = path.resolve(next);
      i += 1;
    } else if (arg.startsWith("--root=")) {
      const val = arg.slice("--root=".length).trim();
      if (!val) throw new Error("Missing value for --root");
      projectRoot = path.resolve(val);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { strict, projectRoot };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(fileURLToPath(import.meta.url)) ===
      fs.realpathSync(path.resolve(process.argv[1]))
    );
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isMainModule()) {
  try {
    const cliOpts = parseBuildNativeArgs(process.argv.slice(2));
    const outcome = buildNativeOptional(cliOpts);
    process.exitCode = outcome.status;
  } catch (err) {
    console.error(`[desktop:native] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
