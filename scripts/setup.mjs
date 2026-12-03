#!/usr/bin/env node

/**
 * One-command Equaxis onboarding: checks the Node.js toolchain, installs missing
 * JS dependencies, verifies the Desktop / Rust native status, validates the
 * unified config, and runs the doctor. Idempotent and non-destructive.
 *
 * Usage: node scripts/setup.mjs [--json]
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEquaxisConfig } from "../src/equaxis-config.mjs";
import { formatDoctorReport, runDoctor } from "../src/runtime-doctor.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const json = process.argv.includes("--json");
const steps = [];

function step(name, ok, detail) {
  steps.push({ name, ok, detail });
}

function run(command, args, options = {}) {
  try {
    const resolvedCmd =
      command === "npm" && process.platform === "win32" ? "npm.cmd" : command;
    const result = spawnSync(resolvedCmd, args, {
      encoding: "utf8",
      stdio: "pipe",
      shell: command === "npm" && process.platform === "win32",
      ...options
    });
    return { ok: result.status === 0, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
  } catch (error) {
    return { ok: false, stdout: "", stderr: String(error) };
  }
}

function nodeVersion() {
  const major = Number(process.versions.node.split(".")[0]);
  const minor = Number(process.versions.node.split(".")[1]);
  return { ok: major > 22 || (major === 22 && minor >= 19), version: process.versions.node };
}

const hasNodeModules = fs.existsSync(
  path.join(projectRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js")
);
const vendorRoot = path.join(projectRoot, ".pi", "extensions", "vendor", "my-pi-setup");
const vendorInstalled =
  fs.existsSync(path.join(vendorRoot, "node_modules")) ||
  (fs.existsSync(path.join(projectRoot, "node_modules", "effect")) &&
    fs.existsSync(path.join(projectRoot, "node_modules", "firecrawl")));
const desktopDir = path.join(projectRoot, "desktop");
const desktopDistBuilt = fs.existsSync(path.join(desktopDir, "dist", "main", "index.mjs"));
const nativeExe = process.platform === "win32" ? "equaxis-native.exe" : "equaxis-native";
const nativeBinaryBuilt =
  fs.existsSync(path.join(projectRoot, "crates", "equaxis-native", "target", "release", nativeExe)) ||
  fs.existsSync(path.join(projectRoot, "crates", "equaxis-native", "target", "debug", nativeExe));

// 1. Toolchain
const node = nodeVersion();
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

// 2b. Desktop + Rust native status (optional GUI surface; CLI works independently)
if (fs.existsSync(path.join(desktopDir, "package.json"))) {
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
step("Unified config (.pi/equaxis.json)", configOk, configDetail);

const doctor = runDoctor({ projectRoot, cwd: projectRoot, env: process.env });
const failing = (doctor.checks ?? []).filter((check) => !check.status);
step(
  "Doctor",
  doctor.ok,
  doctor.ok ? `${doctor.checks.length} checks passed` : `failing: ${failing.map((check) => check.name).join(", ")}`
);

const ok = steps.every((item) => item.ok);

if (json) {
  console.log(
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
  for (const item of steps) console.log(`${item.ok ? "✓" : "✗"} ${item.name} — ${item.detail}`);
  if (doctor.ok) console.log(formatDoctorReport(doctor));
  console.log("\nNext steps:");
  console.log("  1. Add a provider key: OPENAI_API_KEY, DEEPSEEK_API_KEY, or .pi/auth.json (see docs/PROVIDER.md)");
  console.log("  2. Launch CLI agent:  npm run equaxis -- --approve");
  console.log("  3. Launch Desktop:    npm run desktop  (run `npm run desktop:build` first if unbuilt)");
}

process.exit(ok && doctor.ok ? 0 : 1);
