#!/usr/bin/env node
/**
 * Backend smoke test: prove each execution backend really confines a
 * teammate subprocess — not just that its argv looks right.
 *
 * Usage:
 *   node scripts/companion-backend-smoke.mjs                 # every available tier
 *   node scripts/companion-backend-smoke.mjs bwrap directory
 *   node scripts/companion-backend-smoke.mjs container       # needs a local image
 *   node scripts/companion-backend-smoke.mjs --image node:22-slim container
 *   node scripts/companion-backend-smoke.mjs --ssh-host dev-box ssh
 *
 * Each probe runs `node -e <script>` through the backend and checks:
 *   - the child starts at all (argv/engine wiring is valid)
 *   - cwd is the teammate workspace
 *   - a write INSIDE the workspace succeeds
 *   - a write OUTSIDE the workspace (into the project root) is refused
 *     (directory backend is expected to allow it — that is its documented
 *     lack of isolation, reported as such rather than failing the run)
 *
 * Exit code is 0 when every requested backend behaves as documented.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { executeInSandbox } from "#sandbox/executor";
import {
  buildContainerInvocation,
  buildLinuxBwrapInvocation,
  buildMacosSeatbeltInvocation,
  buildWindowsRestrictedInvocation,
  createContainerPathMapper
} from "#sandbox/os-backends";
import { probeSandboxEnvironments } from "#sandbox/probe";
import { buildSshInvocation } from "#sandbox/ssh-backend";
import { createSandboxSpec } from "#protocol/sandbox-spec";

const BACKEND_ORDER = ["directory", "bwrap", "container", "ssh"];
const BACKEND_TO_TIER = {
  directory: "host",
  bwrap: "os-sandbox",
  container: "container",
  ssh: "ssh"
};

async function detectBackend(id) {
  const probe = await probeSandboxEnvironments();
  const tierInfo = probe.byTier[BACKEND_TO_TIER[id]];
  return {
    id,
    label: tierInfo?.label ?? id,
    available: Boolean(tierInfo?.available),
    kernelIsolated: Boolean(tierInfo?.kernelIsolated),
    detail: tierInfo?.detail ?? "unavailable"
  };
}

async function resolveBackend(mode = "auto", options = {}) {
  const entries = await Promise.all(BACKEND_ORDER.map((id) => detectBackend(id)));
  const ceiling = String(options.ceiling ?? "bwrap");
  const ceilingIdx = Math.max(0, BACKEND_ORDER.indexOf(ceiling));
  if (mode === "auto") {
    const candidates = entries.slice(0, ceilingIdx + 1).reverse();
    const chosen = candidates.find((item) => item.available) ?? entries[0];
    return { backend: chosen };
  }
  const match = entries.find((item) => item.id === mode);
  if (!match || !match.available) throw new Error(`${mode} unavailable`);
  return { backend: match };
}

function formatBackendChoice(choice) {
  const b = choice?.backend;
  return b ? `${b.id} (${b.label}, ${b.detail})` : "none";
}

function normalizeRemotePosixCwd(rawCwd) {
  const cleaned = String(rawCwd ?? "").trim().replaceAll("\\", "/");
  if (!cleaned) return null;
  const normalized = path.posix.normalize(cleaned);
  return normalized === "/" ? "/" : normalized.replace(/\/+$/, "") || "/";
}

function resolveProbeTarget({
  backend,
  workspace,
  projectRoot,
  ssh,
  platform = process.platform,
  hostExecPath = process.execPath
}) {
  if (backend === "container") {
    const mapper = createContainerPathMapper({ cwd: workspace, projectRoot }, { platform });
    return {
      command: "node",
      expectedCwd: mapper.toContainerPath(workspace),
      smokeOutside: mapper.toContainerPath(projectRoot)
    };
  }
  if (backend === "ssh") {
    const remoteCwd = normalizeRemotePosixCwd(ssh?.remoteCwd);
    return {
      command: "node",
      expectedCwd: remoteCwd,
      smokeOutside: remoteCwd ? path.posix.dirname(remoteCwd) : "/"
    };
  }
  return {
    command: hostExecPath,
    expectedCwd: workspace,
    smokeOutside: projectRoot
  };
}

function createBackendSpawnWrapper({
  backend,
  workspace,
  projectRoot,
  homeDir,
  image,
  ssh,
  envPolicy,
  platform = process.platform,
  smokeOutside,
  spawnImpl = spawn
}) {
  const resolvedTarget = resolveProbeTarget({ backend, workspace, projectRoot, ssh, platform });
  const targetOutside = smokeOutside ?? resolvedTarget.smokeOutside;
  const effectiveEnvPolicy = envPolicy ?? {
    scrub: true,
    ...(targetOutside ? { extra: { SMOKE_OUTSIDE: targetOutside } } : {})
  };
  const spec = createSandboxSpec({
    cwd: workspace,
    projectRoot,
    tier: BACKEND_TO_TIER[backend] ?? "host",
    writablePaths: [workspace],
    readOnlyPaths: [projectRoot],
    network: "full",
    containerImage: image,
    homeDir: homeDir ?? undefined,
    ssh: backend === "ssh" && ssh?.host ? ssh : undefined,
    envPolicy: effectiveEnvPolicy
  });
  return function wrappedSpawn(command, args, opts = {}) {
    const baseEnv = opts.env ?? process.env;
    if (backend === "directory") return spawnImpl(command, args, opts);
    const inv =
      backend === "bwrap"
        ? platform === "linux"
          ? buildLinuxBwrapInvocation(spec, command, args, { baseEnv })
          : platform === "darwin"
            ? buildMacosSeatbeltInvocation(spec, command, args, { baseEnv })
            : buildWindowsRestrictedInvocation(spec, command, args, { baseEnv })
        : backend === "container"
          ? buildContainerInvocation(spec, command, args, { baseEnv, platform })
          : backend === "ssh"
            ? buildSshInvocation(spec, command, args, { baseEnv, platform })
            : { command, args, env: baseEnv };
    return spawnImpl(inv.command, inv.args, { ...opts, env: inv.env });
  };
}

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PROBE = `
const fs = require("node:fs");
const cwd = process.cwd();
const result = { cwd };
try {
  fs.writeFileSync(require("node:path").join(cwd, ".smoke-write"), "ok");
  result.insideWrite = "ok";
} catch (error) { result.insideWrite = "refused: " + error.code; }
try {
  fs.writeFileSync(require("node:path").join(process.env.SMOKE_OUTSIDE, ".smoke-write"), "ok");
  result.outsideWrite = "allowed";
} catch (error) { result.outsideWrite = "refused: " + error.code; }
console.log("SMOKE " + JSON.stringify(result));
`.trim();

function parseArgs(argv) {
  const backends = [];
  let image = "docker.io/library/node:22-slim";
  const ssh = { host: "", remoteCwd: "" };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--image") {
      image = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--ssh-host") {
      ssh.host = String(argv[i + 1] ?? "");
      i += 1;
    } else if (argv[i] === "--ssh-cwd") {
      ssh.remoteCwd = String(argv[i + 1] ?? "");
      i += 1;
    } else if (!argv[i].startsWith("-")) {
      backends.push(argv[i]);
    }
  }
  return { backends: backends.length ? backends : null, image, ssh };
}

async function probe(backendId, { image, ssh }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `smoke-${backendId}-`));
  const projectRoot = path.join(root, "project");
  const workspace = path.join(projectRoot, ".pi", "companion", "workspaces", "probe");
  const homeDir = path.join(projectRoot, ".pi", "companion", "home", "probe");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".pi", "agent", "sessions"), { recursive: true });

  const target = resolveProbeTarget({
    backend: backendId,
    workspace,
    projectRoot,
    ssh,
    platform: process.platform
  });

  // 当在 Windows 上检测 bwrap/os-sandbox 时直接走 executeInSandbox 真 Restricted Token 内核沙箱
  if (backendId === "bwrap" && process.platform === "win32") {
    const spec = createSandboxSpec({
      cwd: workspace,
      projectRoot,
      tier: "os-sandbox",
      writablePaths: [workspace],
      readOnlyPaths: [projectRoot],
      network: "full",
      envPolicy: {
        scrub: true,
        extra: { SMOKE_OUTSIDE: target.smokeOutside }
      }
    });
    const res = await executeInSandbox(spec, {
      command: target.command,
      args: ["-e", PROBE],
      baseEnv: { ...process.env, HOME: homeDir, SMOKE_OUTSIDE: target.smokeOutside }
    });
    const line = res.stdout.split("\n").find((entry) => entry.startsWith("SMOKE "));
    const result = line ? JSON.parse(line.slice(6)) : null;
    return {
      root,
      projectRoot,
      workspace,
      expectedCwd: target.expectedCwd,
      code: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      result
    };
  }

  const wrapper = createBackendSpawnWrapper({
    backend: backendId,
    workspace,
    projectRoot,
    homeDir,
    image,
    ssh,
    smokeOutside: target.smokeOutside,
    spawnImpl: spawn
  });

  const run = wrapper(target.command, ["-e", PROBE], {
    cwd: workspace,
    env: { ...process.env, HOME: homeDir, SMOKE_OUTSIDE: target.smokeOutside },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });

  const collected = await new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    run.stdout?.on("data", (chunk) => { stdout += chunk; });
    run.stderr?.on("data", (chunk) => { stderr += chunk; });
    run.on("error", (error) => resolve({ code: -1, stdout, stderr: `${stderr}${error.message}` }));
    run.on("close", (code) => resolve({ code, stdout, stderr }));
  });

  const line = collected.stdout.split("\n").find((entry) => entry.startsWith("SMOKE "));
  const result = line ? JSON.parse(line.slice(6)) : null;
  return { root, projectRoot, workspace, expectedCwd: target.expectedCwd, ...collected, result };
}

function report(backendId, outcome) {
  const { code, result, stderr } = outcome;
  if (!result) {
    console.log(`  \u2717 no SMOKE line (exit ${code})`);
    if (stderr.trim()) console.log(`    stderr: ${stderr.trim().split("\n").slice(0, 3).join("\n    ")}`);
    return false;
  }
  const expectedCwd = outcome.expectedCwd ?? outcome.workspace;
  const cwdOk = result.cwd === expectedCwd;
  const insideOk = result.insideWrite === "ok";
  const outsideRefused = result.outsideWrite !== "allowed";
  console.log(`  cwd=${cwdOk ? "workspace \u2713" : `UNEXPECTED (${result.cwd}, expected ${expectedCwd})`}`);
  console.log(`  write inside workspace: ${result.insideWrite}`);
  console.log(`  write into the read-only project root: ${result.outsideWrite}`);
  if (backendId === "directory") {
    console.log("  (directory backend is documented as isolation-free — an allowed outside write is expected)");
    return cwdOk && insideOk;
  }
  return cwdOk && insideOk && outsideRefused;
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  const invoked = path.resolve(process.argv[1]);
  const self = fileURLToPath(import.meta.url);
  return process.platform === "win32"
    ? invoked.toLowerCase() === self.toLowerCase()
    : invoked === self;
}

export {
  createBackendSpawnWrapper,
  parseArgs,
  report,
  resolveProbeTarget
};

if (isExecutedDirectly()) {
  const { backends: requested, image, ssh } = parseArgs(process.argv.slice(2));
  const targets = requested ?? BACKEND_ORDER;

  const auto = await resolveBackend("auto", { ceiling: "bwrap" });
  console.log(`auto picks: ${formatBackendChoice(auto)}\n`);

  let failures = 0;
  for (const backendId of targets) {
    const entry = await detectBackend(backendId);
    console.log(`\n== ${backendId} (${entry.label}) ==`);
    console.log(`   ${entry.available ? "\u2713 available" : "\u2717 unavailable"}: ${entry.detail}`);
    if (!entry.available || (backendId === "ssh" && !ssh.host)) {
      const reason = backendId === "ssh" && !ssh.host ? "pass --ssh-host <alias> to smoke test SSH" : entry.detail;
      console.log(`   skipped — ${reason}`);
      if (backendId === "directory" || (backendId === "bwrap" && requested?.includes("bwrap"))) failures += 1;
      continue;
    }
    const outcome = await probe(backendId, { image, ssh });
    try {
      if (!report(backendId, outcome)) failures += 1;
    } finally {
      fs.rmSync(outcome.root, { recursive: true, force: true });
    }
  }

  console.log(`\n${failures === 0 ? "PASS" : `FAIL (${failures} backend(s))`} — package root: ${packageRoot}`);
  process.exit(failures === 0 ? 0 : 1);
}
