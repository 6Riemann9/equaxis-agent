#!/usr/bin/env node

/**
 * One-command Equaxis onboarding: checks the Node.js toolchain, installs missing
 * JS dependencies (root, vendored extensions, and Desktop), verifies the Desktop /
 * Rust native status, validates the unified config, and runs the doctor.
 * Idempotent and non-destructive.
 *
 * Usage: node scripts/setup.mjs [--json]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSyncManaged } from "#sandbox/spawn-managed";
import { loadEquaxisConfig } from "../src/equaxis-config.mjs";
import { resolvePiEntry, resolvePiPackage } from "../src/extension-compat.mjs";
import { formatDoctorReport, runDoctor } from "../src/runtime-doctor.mjs";

const defaultProjectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function checkNodeVersion(version = process.versions.node) {
  const [majorRaw, minorRaw] = String(version).split(".");
  const major = Number(majorRaw);
  const minor = Number(minorRaw);
  return { ok: major > 22 || (major === 22 && minor >= 19), version: String(version) };
}

/**
 * 执行 Equaxis 一键初始化检查与缺省依赖补装。
 *
 * @param {{
 *   projectRoot?: string;
 *   json?: boolean;
 *   env?: NodeJS.ProcessEnv;
 *   platform?: string;
 *   nodeVersion?: string;
 *   spawnSyncImpl?: typeof import("node:child_process").spawnSync;
 *   stdout?: (line: string) => void;
 * }} [options]
 */
export function runSetup(options = {}) {
  const projectRoot = path.resolve(options.projectRoot ?? defaultProjectRoot);
  const json = Boolean(options.json);
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const spawnSyncImpl = options.spawnSyncImpl;
  const stdout = options.stdout ?? ((line) => console.log(line));
  const steps = [];

  const step = (name, ok, detail) => {
    steps.push({ name, ok, detail });
  };

  const run = (command, args, runOptions = {}) => {
    try {
      const result = spawnSyncManaged(command, args, {
        encoding: "utf8",
        stdio: "pipe",
        windowsHide: true,
        env,
        platform,
        ...(spawnSyncImpl ? { spawnSyncImpl } : {}),
        ...runOptions
      });
      return {
        ok: result.status === 0 && !result.error,
        stdout: String(result.stdout ?? "").trim(),
        stderr: String(result.stderr ?? result.error?.message ?? "").trim()
      };
    } catch (error) {
      return {
        ok: false,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error)
      };
    }
  };

  const hasNodeModules = Boolean(resolvePiEntry({ runtimeRoot: projectRoot, packageRoot: projectRoot }));
  const vendorRoot = path.join(projectRoot, ".pi", "extensions", "vendor", "my-pi-setup");
  const vendorInstalled =
    fs.existsSync(path.join(vendorRoot, "node_modules")) ||
    (Boolean(resolvePiPackage("effect", [projectRoot])) &&
      Boolean(resolvePiPackage("typebox", [projectRoot])));
  const desktopDir = path.join(projectRoot, "desktop");
  const desktopDistBuilt = fs.existsSync(path.join(desktopDir, "dist", "main", "index.mjs"));
  const nativeExe = platform === "win32" ? "equaxis-native.exe" : "equaxis-native";
  const nativeBinaryBuilt =
    fs.existsSync(path.join(projectRoot, "crates", "equaxis-native", "target", "release", nativeExe)) ||
    fs.existsSync(path.join(projectRoot, "crates", "equaxis-native", "target", "debug", nativeExe));

  // 1. Toolchain
  const node = checkNodeVersion(nodeVersion);
  step("Node.js", node.ok, node.ok ? `v${node.version} (>=22.19.0)` : `v${node.version} (requires >=22.19.0)`);

  // 2. Dependencies (install only when missing; never touch existing state)
  if (!hasNodeModules) {
    const install = run("npm", ["install"], { cwd: projectRoot });
    step("npm install", install.ok, install.ok ? "installed" : install.stderr.slice(0, 300));
  } else {
    step("npm install", true, "already installed");
  }

  // 2a. Vendored extension tree (my-pi-setup)
  if (fs.existsSync(path.join(vendorRoot, "package.json"))) {
    if (!vendorInstalled) {
      const vendorInstall = run("npm", ["install", "--no-audit", "--no-fund"], { cwd: vendorRoot });
      step(
        "Vendored extensions",
        vendorInstall.ok,
        vendorInstall.ok ? "installed" : (vendorInstall.stderr || "install failed").slice(0, 200)
      );
    } else {
      step("Vendored extensions", true, "dependencies available");
    }
  }

  // 2b. Desktop dependencies + Rust native status (optional GUI surface; CLI works independently)
  if (fs.existsSync(path.join(desktopDir, "package.json"))) {
    const hasDesktopDeps =
      fs.existsSync(path.join(desktopDir, "node_modules", "react", "package.json")) &&
      fs.existsSync(path.join(desktopDir, "node_modules", "esbuild", "package.json"));
    if (!hasDesktopDeps) {
      const desktopInstall = run("npm", ["install", "--no-audit", "--no-fund"], { cwd: desktopDir });
      step(
        "Desktop dependencies",
        desktopInstall.ok,
        desktopInstall.ok ? "installed" : (desktopInstall.stderr || "install failed").slice(0, 200)
      );
    } else {
      step("Desktop dependencies", true, "dependencies available");
    }
    const desktopNote = desktopDistBuilt ? "dist built" : "not built (run: npm run desktop:build)";
    const nativeNote = nativeBinaryBuilt ? "equaxis-native ready" : "equaxis-native not built";
    step("Equaxis Desktop", true, `${desktopNote}; ${nativeNote}`);
  }

  // 3. Config + doctor
  let configOk = true;
  let configDetail = "ok";
  try {
    loadEquaxisConfig(projectRoot);
  } catch (error) {
    configOk = false;
    configDetail = error instanceof Error ? error.message : String(error);
  }
  step("Unified config (.equaxis/equaxis.json)", configOk, configDetail);

  const doctor = runDoctor({ projectRoot, cwd: projectRoot, env, spawnSyncImpl, nodeVersion });
  const failing = (doctor.checks ?? []).filter((check) => !(check.ok ?? check.status));
  step(
    "Doctor",
    doctor.ok,
    doctor.ok ? `${doctor.checks.length} checks passed` : `failing: ${failing.map((check) => check.name).join(", ")}`
  );

  const ok = steps.every((item) => item.ok) && Boolean(doctor.ok);

  if (json) {
    stdout(
      JSON.stringify(
        {
          ok,
          steps,
          doctor: doctor.ok ? undefined : failing.map((check) => ({ name: check.name, detail: check.detail }))
        },
        null,
        2
      )
    );
  } else {
    for (const item of steps) stdout(`${item.ok ? "✓" : "✗"} ${item.name} — ${item.detail}`);
    stdout(formatDoctorReport(doctor));
    stdout("\nNext steps:");
    stdout("  1. Add a provider key: run /login, ~/.equaxis/agent/auth.json, or OPENAI_API_KEY / DEEPSEEK_API_KEY (see docs/PROVIDER.md)");
    stdout("  2. Launch CLI agent:  npm run equaxis -- --approve");
    stdout("  3. Launch Desktop:    npm run desktop  (run `npm run desktop:build` first if unbuilt)");
  }

  return { ok, steps, doctor };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isMainModule()) {
  const res = runSetup({ json: process.argv.includes("--json") });
  process.exit(res.ok ? 0 : 1);
}
