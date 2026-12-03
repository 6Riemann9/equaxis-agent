#!/usr/bin/env node
// Equaxis Desktop smoke chain: start desktop/dist/main/bridge-server.mjs
// backed by real equaxis-native(.exe), probe health, bootstrap, git status,
// fs search, sessions, harness, memory stats and home HTML, then shut down
// cleanly via killProcessTree. No browser needed — HTTP probes only.
//
// Usage: node scripts/smoke-desktop.mjs [--cwd <dir>] [--port <port>] [--timeout <ms>]
// Defaults: cwd = repo root, port = free ephemeral port, timeout = 60s.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { killProcessTree } from "#sandbox/process-tree";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, "..");

export function parseDesktopSmokeArgs(argv = []) {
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

function resolveNativeBinary(
  desktopDir,
  { repoRoot = null, platform = process.platform, existsSyncImpl = existsSync } = {}
) {
  const binName = platform === "win32" ? "equaxis-native.exe" : "equaxis-native";
  const roots = [
    path.join(path.dirname(desktopDir), "crates", "equaxis-native"),
    ...(repoRoot ? [path.join(repoRoot, "crates", "equaxis-native")] : []),
    path.join(desktopDir, "native")
  ];
  for (const base of roots) {
    const releasePath = path.join(base, "target", "release", binName);
    if (existsSyncImpl(releasePath)) {
      return { binary: releasePath, profile: "release" };
    }
  }
  for (const base of roots) {
    const debugPath = path.join(base, "target", "debug", binName);
    if (existsSyncImpl(debugPath)) {
      return { binary: debugPath, profile: "debug" };
    }
  }
  return { binary: null, profile: "missing" };
}

export function resolveDesktopTarget({
  repoRoot = defaultRepoRoot,
  homedir = os.homedir(),
  platform = process.platform,
  env = process.env,
  existsSyncImpl = existsSync,
  readFileSyncImpl = readFileSync,
} = {}) {
  const candidates = [];
  let overrideRoot = null;

  const envHome = typeof env?.EQUAXIS_DESKTOP_HOME === "string" ? env.EQUAXIS_DESKTOP_HOME.trim() : "";
  if (envHome) {
    const overrideDir = path.resolve(envHome);
    candidates.push(overrideDir);
    overrideRoot = path.dirname(overrideDir);
  } else {
    try {
      const configPath = path.join(homedir, ".equaxis", "config.json");
      const globalConfig = JSON.parse(readFileSyncImpl(configPath, "utf8"));
      const configuredHome = globalConfig?.desktop?.home;
      if (typeof configuredHome === "string" && configuredHome.trim()) {
        const overrideDir = path.resolve(configuredHome.trim());
        candidates.push(overrideDir);
        overrideRoot = path.dirname(overrideDir);
      }
    } catch {
      // No global config or unreadable
    }
  }

  const repoDesktopDir = path.join(repoRoot, "desktop");
  if (!candidates.some((dir) => path.resolve(dir) === path.resolve(repoDesktopDir))) {
    candidates.push(repoDesktopDir);
  }

  const inspectCandidate = (desktopDir) => {
    const bridgePath = path.join(desktopDir, "dist", "main", "bridge-server.mjs");
    const rendererPath = path.join(desktopDir, "dist", "renderer", "index.html");
    const mainPath = path.join(desktopDir, "dist", "main", "index.mjs");
    const bridgeBuilt = existsSyncImpl(bridgePath);
    const rendererBuilt = existsSyncImpl(rendererPath);
    const mainBuilt = existsSyncImpl(mainPath);
    const native = resolveNativeBinary(desktopDir, { repoRoot, platform, existsSyncImpl });
    const missing = [];
    if (!bridgeBuilt) missing.push("dist/main/bridge-server.mjs");
    if (!rendererBuilt) missing.push("dist/renderer/index.html");
    if (!native.binary) missing.push(`crates/equaxis-native/target/release/${platform === "win32" ? "equaxis-native.exe" : "equaxis-native"}`);
    return {
      desktopDir,
      bridgeEntry: bridgeBuilt && rendererBuilt ? bridgePath : null,
      rendererIndex: rendererBuilt ? rendererPath : null,
      mainEntry: mainBuilt ? mainPath : null,
      nativeBinary: native.binary,
      nativeProfile: native.profile,
      built: bridgeBuilt && rendererBuilt,
      missing,
    };
  };

  const inspected = candidates.map(inspectCandidate);
  const selected =
    inspected.find((item) => item.built && item.nativeBinary) ??
    inspected.find((item) => item.built) ??
    inspected.find((item) => existsSyncImpl(path.join(item.desktopDir, "package.json"))) ??
    inspected[0];

  return {
    desktopDir: selected.desktopDir,
    bridgeEntry: selected.bridgeEntry,
    rendererIndex: selected.rendererIndex,
    mainEntry: selected.mainEntry,
    nativeBinary: selected.nativeBinary,
    nativeProfile: selected.nativeProfile,
    overrideRoot,
    candidates,
    missing: selected.missing,
  };
}

export function parseJsonObject(res) {
  if (!res || res.status !== 200) return null;
  const trimmed = String(res.text ?? "").trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isHealthJsonResponse(res) {
  const parsed = parseJsonObject(res);
  return parsed?.ok === true;
}

export function isBootstrapJsonResponse(res, { requireNative = true } = {}) {
  const parsed = parseJsonObject(res);
  if (!parsed || typeof parsed.defaultCwd !== "string") return false;
  if (!parsed.engineHealth || typeof parsed.engineHealth !== "object") return false;
  if (requireNative) {
    return parsed.engineHealth.ok === true && parsed.engineHealth.engine === "rust";
  }
  return typeof parsed.engineHealth.ok === "boolean";
}

export function isGitStatusJsonResponse(res) {
  const parsed = parseJsonObject(res);
  return Boolean(
    parsed &&
      typeof parsed.isRepo === "boolean" &&
      typeof parsed.branch === "string" &&
      Array.isArray(parsed.files),
  );
}

export function isFsSearchJsonResponse(res) {
  const parsed = parseJsonObject(res);
  return Boolean(
    parsed &&
      parsed.engine === "rust" &&
      Array.isArray(parsed.matches) &&
      typeof parsed.totalScanned === "number",
  );
}

export function isSessionsJsonResponse(res) {
  if (!res || res.status !== 200) return false;
  const trimmed = String(res.text ?? "").trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) || Boolean(parsed && typeof parsed === "object" && Array.isArray(parsed.sessions));
  } catch {
    return false;
  }
}

export function isHarnessJsonResponse(res) {
  const parsed = parseJsonObject(res);
  return Boolean(parsed && typeof parsed.ok === "boolean" && typeof parsed.profile === "string");
}

export function isMemoryStatsJsonResponse(res) {
  const parsed = parseJsonObject(res);
  return Boolean(parsed && typeof parsed.ok === "boolean" && typeof parsed.backend === "string");
}

export function isDesktopHtmlResponse(res) {
  if (!res || res.status !== 200) return false;
  return /<div\s+id=["']root["']|<body/i.test(String(res.text ?? ""));
}

export function extractBridgeTokenFromHtml(html) {
  const match = /<meta\s+name=["']equaxis-bridge-token["']\s+content=["']([^"']*)["']/i.exec(
    String(html ?? "")
  );
  if (!match) return "";
  return match[1]
    .replace(/&quot;/g, "\"")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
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
    const res = await request(`${base}/api/health`, { timeoutMs: 5000 });
    if (isHealthJsonResponse(res)) return res;
    await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseDesktopSmokeArgs(argv);
  const port = parsed.port ?? (await findFreePort());
  const timeoutMs = parsed.timeoutMs;
  const base = `http://127.0.0.1:${port}`;

  const target = resolveDesktopTarget({ repoRoot: defaultRepoRoot });
  if (!target.bridgeEntry || !target.rendererIndex) {
    console.error(
      `FAIL Equaxis Desktop build artifacts missing (${target.missing.join(", ")}) — run: npm run desktop:build`,
    );
    process.exit(2);
  }
  if (!target.nativeBinary) {
    console.error(
      "FAIL equaxis-native binary missing — run: npm run desktop:native",
    );
    process.exit(2);
  }

  const cwd = path.resolve(parsed.cwd ?? target.overrideRoot ?? defaultRepoRoot);
  console.log(
    `smoke-desktop: launching ${target.bridgeEntry} on ${port} (cwd: ${cwd}, native: ${target.nativeBinary})`,
  );

  const child = spawn(
    process.execPath,
    [target.bridgeEntry, "--port", String(port), "--cwd", cwd],
    {
      cwd: target.desktopDir,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        EQUAXIS_DESKTOP_PORT: String(port),
        EQUAXIS_DESKTOP_CWD: cwd,
        EQUAXIS_PROJECT_ROOT: cwd,
        EQUAXIS_RUNTIME_HOME: process.env.EQUAXIS_RUNTIME_HOME || defaultRepoRoot,
        EQUAXIS_NATIVE_BIN: target.nativeBinary,
      },
    },
  );

  const output = [];
  child.stdout.on("data", (d) => output.push(d.toString()));
  child.stderr.on("data", (d) => output.push(d.toString()));

  const results = [];
  const check = (name, ok, detail = "") => {
    results.push({ name, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  };

  try {
    const health = await waitForReady(base, Date.now() + timeoutMs);
    check(
      "bridge-server starts and /api/health responds ok",
      Boolean(health),
      health ? "" : `last output: ${output.join("").slice(-500)}`,
    );
    if (!health) process.exit(1);

    const home = await request(`${base}/`, { timeoutMs: 10000 });
    check("home page / responds 200 with desktop root shell", isDesktopHtmlResponse(home), `status ${home.status}`);

    const authToken = extractBridgeTokenFromHtml(home.text) || String(process.env.EQUAXIS_DESKTOP_TOKEN ?? "").trim();
    check("home page embeds bridge auth token", Boolean(authToken));
    const authHeaders = authToken ? { "X-Equaxis-Token": authToken } : {};

    const unauthBoot = await request(`${base}/api/bootstrap?cwd=${encodeURIComponent(cwd)}`, {
      timeoutMs: 10000
    });
    check(
      "unauthenticated /api/bootstrap rejected with 401",
      unauthBoot.status === 401,
      `status ${unauthBoot.status}`
    );

    const wrongCtRpc = await request(`${base}/api/rpc`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "text/plain" },
      body: JSON.stringify({ method: "getBootstrap" }),
      timeoutMs: 10000
    });
    check(
      "POST /api/rpc rejects non-JSON Content-Type with 415",
      wrongCtRpc.status === 415,
      `status ${wrongCtRpc.status}`
    );

    const bootstrap = await request(`${base}/api/bootstrap?cwd=${encodeURIComponent(cwd)}`, {
      headers: authHeaders,
      timeoutMs: 15000
    });
    check(
      "/api/bootstrap returns rust native engineHealth",
      isBootstrapJsonResponse(bootstrap, { requireNative: true }),
      `status ${bootstrap.status}`,
    );

    const rpcBoot = await request(`${base}/api/rpc`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ method: "getBootstrap" }),
      timeoutMs: 15000
    });
    const rpcBootOk = rpcBoot.status === 200 && Boolean(parseJsonObject(rpcBoot)?.ok);
    check("POST /api/rpc getBootstrap succeeds with bridge token", rpcBootOk, `status ${rpcBoot.status}`);

    if (typeof globalThis.WebSocket === "function" && authToken) {
      const wsConnected = await new Promise((resolve) => {
        const ws = new globalThis.WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(authToken)}`);
        const timer = setTimeout(() => {
          try {
            ws.close();
          } catch {
            // ignore
          }
          resolve(false);
        }, 5000);
        ws.addEventListener("open", () => {
          clearTimeout(timer);
          ws.close();
          resolve(true);
        });
        ws.addEventListener("error", () => {
          clearTimeout(timer);
          resolve(false);
        });
      });
      check("WebSocket /ws?token=... connects cleanly", wsConnected);
    }

    const gitStatus = await request(`${base}/api/git/status?cwd=${encodeURIComponent(cwd)}`, {
      headers: authHeaders,
      timeoutMs: 15000
    });
    check("/api/git/status returns repo status", isGitStatusJsonResponse(gitStatus), `status ${gitStatus.status}`);

    const fsSearch = await request(
      `${base}/api/fs/search?root=${encodeURIComponent(cwd)}&cwd=${encodeURIComponent(cwd)}&query=package&q=package`,
      { headers: authHeaders, timeoutMs: 15000 },
    );
    check("/api/fs/search returns rust fuzzy matches", isFsSearchJsonResponse(fsSearch), `status ${fsSearch.status}`);

    const sessions = await request(`${base}/api/sessions?cwd=${encodeURIComponent(cwd)}`, {
      headers: authHeaders,
      timeoutMs: 15000
    });
    check("/api/sessions returns valid JSON", isSessionsJsonResponse(sessions), `status ${sessions.status}`);

    const harness = await request(`${base}/api/harness?cwd=${encodeURIComponent(cwd)}`, {
      headers: authHeaders,
      timeoutMs: 15000
    });
    check("/api/harness returns harness snapshot", isHarnessJsonResponse(harness), `status ${harness.status}`);

    const memoryStats = await request(`${base}/api/memory/stats?cwd=${encodeURIComponent(cwd)}`, {
      headers: authHeaders,
      timeoutMs: 30000
    });
    check("/api/memory/stats returns memory stats", isMemoryStatsJsonResponse(memoryStats), `status ${memoryStats.status}`);
  } finally {
    await cleanupChildProcess(child);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nsmoke-desktop: ${results.length - failed.length}/${results.length} checks passed`);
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
    console.error(`smoke-desktop: unexpected error: ${err?.stack ?? err}`);
    process.exit(1);
  });
}
