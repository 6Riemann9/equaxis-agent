import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-desktop-smoke-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import {
  cleanupChildProcess,
  isBootstrapJsonResponse,
  isDesktopHtmlResponse,
  isFsSearchJsonResponse,
  isGitStatusJsonResponse,
  isHarnessJsonResponse,
  isHealthJsonResponse,
  isMemoryStatsJsonResponse,
  isSessionsJsonResponse,
  parseDesktopSmokeArgs,
  resolveDesktopTarget,
} from "../scripts/smoke-desktop.mjs";

function seedDesktopDir(dir, { bridge = true, renderer = true, nativeRelease = false, nativeDebug = false, platform = process.platform } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@equaxis/desktop" }), "utf8");
  if (bridge) {
    fs.mkdirSync(path.join(dir, "dist", "main"), { recursive: true });
    fs.writeFileSync(path.join(dir, "dist", "main", "bridge-server.mjs"), "// bridge\n", "utf8");
  }
  if (renderer) {
    fs.mkdirSync(path.join(dir, "dist", "renderer"), { recursive: true });
    fs.writeFileSync(path.join(dir, "dist", "renderer", "index.html"), "<html><body><div id=\"root\"></div></body></html>", "utf8");
  }
  const binName = platform === "win32" ? "equaxis-native.exe" : "equaxis-native";
  if (nativeRelease) {
    fs.mkdirSync(path.join(dir, "native", "target", "release"), { recursive: true });
    fs.writeFileSync(path.join(dir, "native", "target", "release", binName), "stub", "utf8");
  }
  if (nativeDebug) {
    fs.mkdirSync(path.join(dir, "native", "target", "debug"), { recursive: true });
    fs.writeFileSync(path.join(dir, "native", "target", "debug", binName), "stub", "utf8");
  }
}

test("parseDesktopSmokeArgs parses valid flags and rejects invalid inputs", () => {
  assert.deepEqual(parseDesktopSmokeArgs([]), { cwd: null, port: null, timeoutMs: 60_000 });

  const parsed = parseDesktopSmokeArgs(["--cwd", "./desktop", "--port", "30142", "--timeout", "15000"]);
  assert.equal(parsed.cwd, path.resolve("./desktop"));
  assert.equal(parsed.port, 30142);
  assert.equal(parsed.timeoutMs, 15000);

  assert.throws(() => parseDesktopSmokeArgs(["--cwd", "   "]), /--cwd cannot be empty/);
  assert.throws(() => parseDesktopSmokeArgs(["--port", "0"]), /Invalid --port/);
  assert.throws(() => parseDesktopSmokeArgs(["--port", "70000"]), /Invalid --port/);
  assert.throws(() => parseDesktopSmokeArgs(["--port", "abc"]), /Invalid --port/);
  assert.throws(() => parseDesktopSmokeArgs(["--port"]), /Missing value/);
  assert.throws(() => parseDesktopSmokeArgs(["--timeout", "-10"]), /Invalid --timeout/);
  assert.throws(() => parseDesktopSmokeArgs(["--timeout", "NaN"]), /Invalid --timeout/);
  assert.throws(() => parseDesktopSmokeArgs(["--cwd", "--port", "3000"]), /Missing value/);
  assert.throws(() => parseDesktopSmokeArgs(["--unknown"]), /Unknown option/);
  assert.throws(() => parseDesktopSmokeArgs(["positional"]), /Unexpected positional argument/);
});

test("resolveDesktopTarget respects EQUAXIS_DESKTOP_HOME, global config override, repo fallback, and native binary profile", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-desktop-smoke-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeHome = path.join(root, "home");
  const repoRoot = path.join(root, "repo");
  const envOverrideDir = path.join(root, "env-desktop");
  const cfgOverrideDir = path.join(root, "cfg-desktop");

  seedDesktopDir(envOverrideDir, { nativeRelease: true, platform: "win32" });
  seedDesktopDir(cfgOverrideDir, { nativeDebug: true, platform: "win32" });
  seedDesktopDir(path.join(repoRoot, "desktop"), { nativeRelease: true, platform: "win32" });

  fs.mkdirSync(path.join(fakeHome, ".equaxis"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".equaxis", "config.json"),
    JSON.stringify({ desktop: { home: cfgOverrideDir } }),
    "utf8",
  );

  // 1. Env override wins over config and repo
  const fromEnv = resolveDesktopTarget({
    repoRoot,
    homedir: fakeHome,
    platform: "win32",
    env: { EQUAXIS_DESKTOP_HOME: envOverrideDir },
  });
  assert.equal(fromEnv.desktopDir, envOverrideDir);
  assert.equal(fromEnv.bridgeEntry, path.join(envOverrideDir, "dist", "main", "bridge-server.mjs"));
  assert.equal(fromEnv.rendererIndex, path.join(envOverrideDir, "dist", "renderer", "index.html"));
  assert.equal(fromEnv.nativeProfile, "release");
  assert.equal(fromEnv.nativeBinary, path.join(envOverrideDir, "native", "target", "release", "equaxis-native.exe"));
  assert.equal(fromEnv.overrideRoot, root);

  // 2. Global config override falls back to debug native binary when release absent
  const fromConfig = resolveDesktopTarget({
    repoRoot,
    homedir: fakeHome,
    platform: "win32",
    env: {},
  });
  assert.equal(fromConfig.desktopDir, cfgOverrideDir);
  assert.equal(fromConfig.nativeProfile, "debug");
  assert.equal(fromConfig.nativeBinary, path.join(cfgOverrideDir, "native", "target", "debug", "equaxis-native.exe"));

  // 3. Unbuilt override falls back to built repo desktop/
  fs.rmSync(path.join(cfgOverrideDir, "dist", "renderer", "index.html"));
  const fallbackRepo = resolveDesktopTarget({
    repoRoot,
    homedir: fakeHome,
    platform: "win32",
    env: {},
  });
  assert.equal(fallbackRepo.desktopDir, path.join(repoRoot, "desktop"));
  assert.equal(fallbackRepo.nativeProfile, "release");
  assert.equal(fallbackRepo.missing.length, 0);

  // 4. Reports missing artifacts cleanly on POSIX when nothing is built
  const unbuiltRepo = path.join(root, "unbuilt-repo");
  seedDesktopDir(path.join(unbuiltRepo, "desktop"), { bridge: false, renderer: false, nativeRelease: false, platform: "linux" });
  const missingTarget = resolveDesktopTarget({
    repoRoot: unbuiltRepo,
    homedir: path.join(root, "empty-home"),
    platform: "linux",
    env: {},
  });
  assert.equal(missingTarget.bridgeEntry, null);
  assert.equal(missingTarget.rendererIndex, null);
  assert.equal(missingTarget.nativeBinary, null);
  assert.equal(missingTarget.nativeProfile, "missing");
  assert.deepEqual(missingTarget.missing, [
    "dist/main/bridge-server.mjs",
    "dist/renderer/index.html",
    "crates/equaxis-native/target/release/equaxis-native",
  ]);
});

test("response validators enforce expected desktop bridge schemas", () => {
  assert.equal(isHealthJsonResponse({ status: 200, text: '{"ok":true}' }), true);
  assert.equal(isHealthJsonResponse({ status: 500, text: '{"ok":true}' }), false);
  assert.equal(isHealthJsonResponse({ status: 200, text: '{"ok":false}' }), false);

  assert.equal(
    isBootstrapJsonResponse({
      status: 200,
      text: JSON.stringify({ defaultCwd: "/repo", engineHealth: { ok: true, engine: "rust" } }),
    }),
    true,
  );
  assert.equal(
    isBootstrapJsonResponse({
      status: 200,
      text: JSON.stringify({ defaultCwd: "/repo", engineHealth: { ok: false, engine: "unavailable" } }),
    }),
    false,
  );
  assert.equal(
    isBootstrapJsonResponse(
      {
        status: 200,
        text: JSON.stringify({ defaultCwd: "/repo", engineHealth: { ok: false, engine: "unavailable" } }),
      },
      { requireNative: false },
    ),
    true,
  );

  assert.equal(
    isGitStatusJsonResponse({ status: 200, text: '{"isRepo":true,"branch":"main","files":[]}' }),
    true,
  );
  assert.equal(isGitStatusJsonResponse({ status: 200, text: '{"isRepo":true}' }), false);

  assert.equal(
    isFsSearchJsonResponse({ status: 200, text: '{"engine":"rust","matches":[],"totalScanned":42}' }),
    true,
  );
  assert.equal(isFsSearchJsonResponse({ status: 200, text: '{"engine":"js","matches":[],"totalScanned":0}' }), false);

  assert.equal(isSessionsJsonResponse({ status: 200, text: "[]" }), true);
  assert.equal(isSessionsJsonResponse({ status: 200, text: '{"sessions":[]}' }), true);
  assert.equal(isSessionsJsonResponse({ status: 500, text: "[]" }), false);

  assert.equal(isHarnessJsonResponse({ status: 200, text: '{"ok":true,"profile":"full"}' }), true);
  assert.equal(isMemoryStatsJsonResponse({ status: 200, text: '{"ok":true,"backend":"native"}' }), true);

  assert.equal(isDesktopHtmlResponse({ status: 200, text: '<html><body><div id="root"></div></body></html>' }), true);
  assert.equal(isDesktopHtmlResponse({ status: 200, text: '{"error":"not html"}' }), false);
});

test("cleanupChildProcess terminates process tree cleanly on win32 and POSIX", async () => {
  const winCalls = [];
  const winChild = new EventEmitter();
  winChild.pid = 43210;
  winChild.exitCode = null;
  winChild.signalCode = null;
  let winStdoutDestroyed = false;
  winChild.stdout = { destroy() { winStdoutDestroyed = true; } };
  winChild.stderr = { destroy() {} };

  const winResult = await cleanupChildProcess(winChild, {
    platform: "win32",
    timeoutMs: 50,
    killTreeImpl: async (pid, opts) => {
      winCalls.push({ pid, opts });
      winChild.exitCode = 0;
      winChild.emit("exit", 0);
      return { pid, killed: true, reason: null };
    },
  });
  assert.equal(winResult.killed, true);
  assert.deepEqual(winCalls, [{ pid: 43210, opts: { signal: "SIGKILL" } }]);
  assert.equal(winStdoutDestroyed, true);

  const posixCalls = [];
  const posixChild = new EventEmitter();
  posixChild.pid = 54321;
  posixChild.exitCode = null;
  posixChild.signalCode = null;
  posixChild.stdout = { destroy() {} };
  posixChild.stderr = { destroy() {} };

  const posixResult = await cleanupChildProcess(posixChild, {
    platform: "linux",
    timeoutMs: 40,
    killTreeImpl: async (pid, opts) => {
      posixCalls.push({ pid, opts });
      if (opts.signal === "SIGKILL") {
        posixChild.exitCode = 137;
        posixChild.emit("exit", 137);
      }
      return { pid, killed: true, reason: null };
    },
  });
  assert.equal(posixResult.killed, true);
  assert.deepEqual(posixCalls.map((c) => c.opts.signal), ["SIGTERM", "SIGKILL"]);
});
