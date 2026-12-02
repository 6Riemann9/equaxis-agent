import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  cleanupChildProcess,
  isAuditJsonResponse,
  isJsonObjectResponse,
  isSessionsJsonResponse,
  parseSmokeArgs,
  resolvePiWebTarget,
} from "../scripts/smoke-piweb.mjs";

test("parseSmokeArgs parses valid options and rejects bad ports, timeouts, missing values, and unknown flags", () => {
  assert.deepEqual(parseSmokeArgs([]), { cwd: null, port: null, timeoutMs: 60_000 });

  const parsed = parseSmokeArgs(["--cwd", "./pi-web", "--port", "30141", "--timeout", "15000"]);
  assert.equal(parsed.cwd, path.resolve("./pi-web"));
  assert.equal(parsed.port, 30141);
  assert.equal(parsed.timeoutMs, 15000);

  assert.throws(() => parseSmokeArgs(["--port", "0"]), /Invalid --port/);
  assert.throws(() => parseSmokeArgs(["--port", "70000"]), /Invalid --port/);
  assert.throws(() => parseSmokeArgs(["--port", "abc"]), /Invalid --port/);
  assert.throws(() => parseSmokeArgs(["--port"]), /Missing value/);
  assert.throws(() => parseSmokeArgs(["--timeout", "-10"]), /Invalid --timeout/);
  assert.throws(() => parseSmokeArgs(["--cwd", "--port", "3000"]), /Missing value/);
  assert.throws(() => parseSmokeArgs(["--unknown"]), /Unknown option/);
});

test("resolvePiWebTarget uses homedir override instead of HOME env and checks BUILD_ID + bin", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-smoke-target-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeHome = path.join(root, "home");
  const repoRoot = path.join(root, "repo");
  const overrideDir = path.join(root, "override-piweb");

  fs.mkdirSync(path.join(fakeHome, ".equaxis"), { recursive: true });
  fs.mkdirSync(path.join(overrideDir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(overrideDir, ".next"), { recursive: true });
  fs.writeFileSync(path.join(overrideDir, "bin", "pi-web.js"), "// stub", "utf8");
  fs.writeFileSync(path.join(overrideDir, ".next", "BUILD_ID"), "build-override", "utf8");
  fs.writeFileSync(
    path.join(fakeHome, ".equaxis", "config.json"),
    JSON.stringify({ piWeb: { home: overrideDir } }),
    "utf8",
  );

  const resolvedOverride = resolvePiWebTarget({ repoRoot, homedir: fakeHome });
  assert.equal(resolvedOverride.bin, path.join(overrideDir, "bin", "pi-web.js"));
  assert.equal(resolvedOverride.overrideRoot, root);

  // Without BUILD_ID on override, falls back to built repo pi-web
  fs.rmSync(path.join(overrideDir, ".next", "BUILD_ID"));
  fs.mkdirSync(path.join(repoRoot, "pi-web", "bin"), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, "pi-web", ".next"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "pi-web", "bin", "pi-web.js"), "// stub", "utf8");
  fs.writeFileSync(path.join(repoRoot, "pi-web", ".next", "BUILD_ID"), "build-repo", "utf8");

  const fallbackRepo = resolvePiWebTarget({ repoRoot, homedir: fakeHome });
  assert.equal(fallbackRepo.bin, path.join(repoRoot, "pi-web", "bin", "pi-web.js"));
});

test("isSessionsJsonResponse fixes status && (object || array) precedence and rejects invalid JSON", () => {
  assert.equal(isSessionsJsonResponse({ status: 200, text: '{"sessions":[]}' }), true);
  assert.equal(isSessionsJsonResponse({ status: 200, text: '[{"id":"1"}]' }), true);
  // Regression for status === 200 && startsWith("{") || startsWith("[") precedence bug:
  assert.equal(isSessionsJsonResponse({ status: 500, text: "[]" }), false);
  assert.equal(isSessionsJsonResponse({ status: 0, text: "[not json" }), false);
  assert.equal(isSessionsJsonResponse({ status: 200, text: "[not json" }), false);
  assert.equal(isSessionsJsonResponse({ status: 200, text: "<html>error</html>" }), false);
});

test("isAuditJsonResponse and isJsonObjectResponse validate memory and audit probe payloads", () => {
  assert.equal(isJsonObjectResponse({ status: 200, text: '{"drawers":[]}' }), true);
  assert.equal(isJsonObjectResponse({ status: 200, text: "[]" }), false);
  assert.equal(isAuditJsonResponse({ status: 200, text: '{"entries":[],"total":0}' }), true);
  assert.equal(isAuditJsonResponse({ status: 200, text: '{"entries":[]}' }), false);
  assert.equal(isAuditJsonResponse({ status: 403, text: '{"entries":[],"total":0}' }), false);
});

test("cleanupChildProcess terminates process tree cleanly on win32 and POSIX", async () => {
  // Windows path: calls process-tree kill once and destroys stdio handles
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

  // POSIX path: sends SIGTERM first, escalates to SIGKILL when process refuses to exit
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
