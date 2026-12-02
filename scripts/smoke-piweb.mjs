#!/usr/bin/env node
// Equaxis smoke chain (#10): start pi-web, verify home page, sessions API,
// memory API (+ audit), harness API, skills API, then shut down. No browser
// needed — HTTP probes only. Exit code 0 = all green.
//
// Usage: node scripts/smoke-piweb.mjs [--cwd <dir>] [--port <port>] [--timeout <ms>]
// Defaults: cwd = repo root, port = free ephemeral port, timeout = 60s.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { killProcessTree } from "../src/process-cleanup.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, "..");

export function parseSmokeArgs(argv = []) {
  let cwd = null;
  let port = null;
  let timeoutMs = 60_000;

  const takeValue = (index, flag) => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--cwd") {
      const value = takeValue(i, "--cwd").trim();
      if (!value) throw new Error("--cwd cannot be empty");
      cwd = path.resolve(value);
      i += 1;
    } else if (token === "--port") {
      const raw = takeValue(i, "--port");
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error(`Invalid --port: "${raw}" (must be integer 1..65535)`);
      }
      port = parsed;
      i += 1;
    } else if (token === "--timeout") {
      const raw = takeValue(i, "--timeout");
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --timeout: "${raw}" (must be positive milliseconds)`);
      }
      timeoutMs = Math.floor(parsed);
      i += 1;
    } else if (token.startsWith("-")) {
      throw new Error(`Unknown option: ${token}`);
    } else {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
  }

  return { cwd, port, timeoutMs };
}

export function resolvePiWebTarget({
  repoRoot = defaultRepoRoot,
  homedir = os.homedir(),
  existsSyncImpl = existsSync,
  readFileSyncImpl = readFileSync,
} = {}) {
  // Launcher target mirrors .pi/extensions/pi-web.ts precedence:
  // piWeb.home override (must be built), repo pi-web/, packaged copy, source-cache.
  const candidates = [];
  let overrideRoot = null;
  try {
    const configPath = path.join(homedir, ".equaxis", "config.json");
    const globalConfig = JSON.parse(readFileSyncImpl(configPath, "utf8"));
    const home = globalConfig?.piWeb?.home;
    if (typeof home === "string" && home.trim()) {
      const overrideDir = path.resolve(home.trim());
      candidates.push(overrideDir);
      // A dev override lives at <repo>/pi-web — probe the repo root by default,
      // because pi-web only serves trusted project roots (harness/skills APIs
      // reject arbitrary directories like /tmp with 400/403).
      overrideRoot = path.dirname(overrideDir);
    }
  } catch { /* no global config */ }

  candidates.push(
    path.join(repoRoot, "pi-web"),
    path.join(repoRoot, ".pi", "runtime", "source-cache", "agegr-pi-web"),
  );

  // A candidate only counts when its production build exists (same rule as the extension).
  const bin = candidates.map((dir) => ({
    bin: path.join(dir, "bin", "pi-web.js"),
    built: existsSyncImpl(path.join(dir, ".next", "BUILD_ID")),
  })).find((candidate) => candidate.built && existsSyncImpl(candidate.bin))?.bin ?? null;

  return { bin, overrideRoot, candidates };
}

export function isSessionsJsonResponse(res) {
  if (!res || res.status !== 200) return false;
  const trimmed = String(res.text ?? "").trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object";
  } catch {
    return false;
  }
}

export function isJsonObjectResponse(res) {
  if (!res || res.status !== 200) return false;
  const trimmed = String(res.text ?? "").trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

export function isAuditJsonResponse(res) {
  if (!isJsonObjectResponse(res)) return false;
  try {
    const parsed = JSON.parse(String(res.text).trim());
    return Array.isArray(parsed.entries) && typeof parsed.total === "number";
  } catch {
    return false;
  }
}

function waitForExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (exited) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
  });
}

export async function cleanupChildProcess(
  child,
  { platform = process.platform, killTreeImpl = killProcessTree, timeoutMs = 3000 } = {},
) {
  if (!child) return { killed: false, reason: "no-child" };
  if (child.exitCode !== null || child.signalCode !== null) {
    child.stdout?.destroy?.();
    child.stderr?.destroy?.();
    return { killed: true, reason: "already-exited" };
  }

  let outcome = { killed: false, reason: null };
  if (Number.isInteger(child.pid) && child.pid > 0) {
    if (platform === "win32") {
      // On Windows bin/pi-web.js spawns Next.js in a child process; taskkill /T /F
      // terminates the full process tree so no orphaned node server holds the port.
      outcome = await killTreeImpl(child.pid, { signal: "SIGKILL" });
      await waitForExit(child, timeoutMs);
    } else {
      outcome = await killTreeImpl(child.pid, { signal: "SIGTERM" });
      const exited = await waitForExit(child, Math.min(2000, timeoutMs));
      if (!exited) {
        outcome = await killTreeImpl(child.pid, { signal: "SIGKILL" });
        await waitForExit(child, Math.max(500, timeoutMs - 2000));
      }
    }
  } else if (typeof child.kill === "function") {
    child.kill("SIGTERM");
    await waitForExit(child, timeoutMs);
    outcome = { killed: true, reason: null };
  }

  child.stdout?.destroy?.();
  child.stderr?.destroy?.();
  return outcome;
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function request(url, { method = "GET", headers, body, timeoutMs = 10000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { method, headers, body, signal: controller.signal })
    .then(async (res) => ({ status: res.status, text: await res.text() }))
    .catch((err) => ({ status: 0, text: String(err?.cause ?? err?.message ?? err) }))
    .finally(() => clearTimeout(timer));
}

async function waitForReady(base, deadline) {
  while (Date.now() < deadline) {
    const res = await request(`${base}/api/home`, { timeoutMs: 5000 });
    if (res.status === 200) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseSmokeArgs(argv);
  const port = parsed.port ?? await findFreePort();
  const timeoutMs = parsed.timeoutMs;
  const base = `http://127.0.0.1:${port}`;

  const { bin, overrideRoot } = resolvePiWebTarget({ repoRoot: defaultRepoRoot });
  if (!bin) {
    console.error("FAIL no pi-web launcher found — build it first: cd pi-web && npm ci && npm run build");
    process.exit(2);
  }

  const cwd = path.resolve(parsed.cwd ?? overrideRoot ?? defaultRepoRoot);
  console.log(`smoke: launching ${bin} on ${port} (cwd probe: ${cwd})`);
  const child = spawn(process.execPath, [bin, "--port", String(port), "--no-open"], {
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      PI_WEB_NO_OPEN: "1",
      EQUAXIS_RUNTIME_HOME: process.env.EQUAXIS_RUNTIME_HOME || defaultRepoRoot,
    },
  });
  const output = [];
  child.stdout.on("data", (d) => output.push(d.toString()));
  child.stderr.on("data", (d) => output.push(d.toString()));

  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  };

  try {
    const ready = await waitForReady(base, Date.now() + timeoutMs);
    check("pi-web starts and /api/home responds", ready, ready ? "" : `last output: ${output.join("").slice(-500)}`);
    if (!ready) process.exit(1);

    const home = await request(`${base}/`, { timeoutMs: 10000 });
    check("home page / responds 200", home.status === 200, `status ${home.status}`);
    check("home page contains app shell", home.status === 200 && /<div id="__next"|<body/.test(home.text), "");

    const validate = await request(`${base}/api/cwd/validate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd }),
      timeoutMs: 10000,
    });
    check("cwd validate API responds 200", validate.status === 200, `status ${validate.status}`);

    const sessions = await request(`${base}/api/sessions?cwd=${encodeURIComponent(cwd)}`, { timeoutMs: 15000 });
    check("sessions API responds 200", sessions.status === 200, `status ${sessions.status}`);
    check("sessions API returns JSON array/object", isSessionsJsonResponse(sessions), "");

    const memory = await request(`${base}/api/memory?cwd=${encodeURIComponent(cwd)}`, { timeoutMs: 30000 });
    check("memory API responds 200", memory.status === 200, `status ${memory.status}`);
    check("memory API returns JSON", isJsonObjectResponse(memory), "");

    const memoryAudit = await request(`${base}/api/memory?cwd=${encodeURIComponent(cwd)}&audit=10`, { timeoutMs: 30000 });
    check("memory audit API responds 200", memoryAudit.status === 200, `status ${memoryAudit.status}`);
    check("memory audit API returns entries + total", isAuditJsonResponse(memoryAudit), "");

    const harness = await request(`${base}/api/harness?cwd=${encodeURIComponent(cwd)}`, { timeoutMs: 15000 });
    check("harness API responds 200", harness.status === 200, `status ${harness.status}`);

    const skills = await request(`${base}/api/skills?cwd=${encodeURIComponent(cwd)}`, { timeoutMs: 15000 });
    check("skills API responds 200", skills.status === 200, `status ${skills.status}`);
  } finally {
    await cleanupChildProcess(child);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nsmoke: ${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(process.argv[1]));
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  }
}

if (isMainModule()) {
  main().catch((err) => {
    console.error(`smoke: unexpected error: ${err?.stack ?? err}`);
    process.exit(1);
  });
}
