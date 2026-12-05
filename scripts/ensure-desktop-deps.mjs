#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSyncManaged } from "#sandbox/spawn-managed";

const defaultProjectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function writeLine(target, fallbackStream, message) {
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
 * 检查 desktop/node_modules 中构建所需的最小 JS 依赖（react 与 esbuild）是否已就绪。
 * 刻意不检查或触碰 electron，以免在已有前端/主进程构建依赖时触发不必要的二进制下载。
 *
 * @param {string} [projectRoot]
 * @param {{ existsSyncImpl?: (targetPath: string) => boolean }} [options]
 * @returns {boolean}
 */
export function hasDesktopDeps(projectRoot = defaultProjectRoot, options = {}) {
  const resolvedRoot = path.resolve(projectRoot ?? defaultProjectRoot);
  const existsSyncImpl = options?.existsSyncImpl ?? fs.existsSync;
  const reactPkgPath = path.join(resolvedRoot, "desktop", "node_modules", "react", "package.json");
  const esbuildPkgPath = path.join(resolvedRoot, "desktop", "node_modules", "esbuild", "package.json");
  return Boolean(existsSyncImpl(reactPkgPath) && existsSyncImpl(esbuildPkgPath));
}

/**
 * 幂等检查并在缺失时通过受控子进程安装 desktop 依赖，避免 desktop:build 绕过安装步骤直接失败。
 *
 * @param {{
 *   projectRoot?: string;
 *   spawnSyncImpl?: typeof import("node:child_process").spawnSync;
 *   platform?: string;
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
 *   existsSyncImpl?: (targetPath: string) => boolean;
 *   stdio?: import("node:child_process").StdioOptions;
 *   stdout?: ((msg: string) => void) | { write: (chunk: string) => unknown };
 *   stderr?: ((msg: string) => void) | { write: (chunk: string) => unknown };
 * }} [options]
 */
export function ensureDesktopDeps(options = {}) {
  const resolvedRoot = path.resolve(options?.projectRoot ?? defaultProjectRoot);
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const existsSyncImpl = options?.existsSyncImpl ?? fs.existsSync;
  const stdio = options?.stdio ?? "inherit";

  if (hasDesktopDeps(resolvedRoot, { existsSyncImpl })) {
    writeLine(
      options?.stdout,
      process.stdout,
      "[desktop:deps] Desktop dependencies (react, esbuild) already installed; skipping."
    );
    return {
      ok: true,
      skipped: true,
      status: 0,
      reason: "already-installed",
      error: null
    };
  }

  writeLine(
    options?.stdout,
    process.stdout,
    "[desktop:deps] Desktop dependencies missing; running npm --prefix desktop install --no-audit --no-fund..."
  );

  const spawnOptions = {
    cwd: resolvedRoot,
    env,
    platform,
    stdio,
    windowsHide: true
  };
  if (typeof options?.spawnSyncImpl === "function") {
    spawnOptions.spawnSyncImpl = options.spawnSyncImpl;
  }

  const result = spawnSyncManaged(
    "npm",
    ["--prefix", "desktop", "install", "--no-audit", "--no-fund"],
    spawnOptions
  );

  const rawStatus = result?.status;
  const status = result?.error
    ? (typeof rawStatus === "number" && rawStatus !== 0 ? rawStatus : 1)
    : (typeof rawStatus === "number" ? rawStatus : 1);
  const ok = !result?.error && status === 0;
  const error = result?.error ? result.error.message : null;

  if (!ok) {
    writeLine(
      options?.stderr,
      process.stderr,
      `[desktop:deps] Failed to install desktop dependencies (status=${status}${error ? `: ${error}` : ""}).`
    );
  }

  return {
    ok,
    skipped: false,
    status,
    reason: ok ? "installed" : "install-failed",
    error
  };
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
  const outcome = ensureDesktopDeps();
  process.exitCode = outcome.ok ? 0 : (outcome.status || 1);
}
