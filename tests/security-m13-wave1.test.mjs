import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_EQUAXIS_CONFIG } from "../src/config/defaults.mjs";
import { tightenWindowsFileAcl } from "../src/hub-daemon/security-utils.mjs";
import { runDoctor } from "../src/runtime-doctor.mjs";

function makeTempDir(t, prefix = "equaxis-m13-w1-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("M13-7: tightenWindowsFileAcl 在 Windows 下调用 icacls 禁用继承并仅赋当前用户全权且强制 windowsHide", () => {
  const calls = [];
  const res = tightenWindowsFileAcl("C:\\Users\\alice\\.equaxis\\hub\\hub.token", {
    platform: "win32",
    username: "alice",
    spawnSyncImpl: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { status: 0, stdout: "", stderr: "" };
    }
  });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "icacls");
  assert.deepEqual(calls[0].args, [
    "C:\\Users\\alice\\.equaxis\\hub\\hub.token",
    "/inheritance:r",
    "/grant:r",
    "alice:(F)"
  ]);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.shell, false);

  const linuxSkip = tightenWindowsFileAcl("/tmp/hub.token", {
    platform: "linux",
    username: "alice",
    spawnSyncImpl: () => {
      throw new Error("should not invoke icacls on linux");
    }
  });
  assert.equal(linuxSkip.skipped, true);
});

test("M13-7: equaxis doctor project-auth-leak 探针拦截工作区内明文凭据并报高危迁移提示", (t) => {
  const root = makeTempDir(t);
  const homeDir = path.join(root, "home");
  const wsClean = path.join(root, "ws-clean");
  const wsLeaked = path.join(root, "ws-leaked");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsClean, { recursive: true });
  fs.mkdirSync(path.join(wsLeaked, ".pi"), { recursive: true });

  const cleanReport = runDoctor({ cwd: wsClean, projectRoot: wsClean, env: { HOME: homeDir, USERPROFILE: homeDir } });
  const cleanCheck = cleanReport.checks.find((c) => c.id === "project-auth-leak");
  assert.ok(cleanCheck);
  assert.equal(cleanCheck.ok, true);

  const fakeSk = ["sk", "leaked", "repo", "key"].join("-");
  fs.writeFileSync(
    path.join(wsLeaked, ".pi", "auth.json"),
    JSON.stringify({ openai: { type: "api_key", key: fakeSk } }),
    "utf8"
  );
  const leakedReport = runDoctor({ cwd: wsLeaked, projectRoot: wsLeaked, env: { HOME: homeDir, USERPROFILE: homeDir } });
  const leakedCheck = leakedReport.checks.find((c) => c.id === "project-auth-leak");
  assert.ok(leakedCheck);
  assert.equal(leakedCheck.ok, false);
  assert.match(leakedCheck.detail, /HIGH RISK: plaintext credential file in workspace/);
  assert.match(leakedCheck.detail, /\.pi\/auth\.json/);
});

test("M13-8: 默认安全策略基线采用 Prompt Injection block/high、Sandbox Fail-Closed 与收窄的外联白名单", () => {
  assert.deepEqual(DEFAULT_EQUAXIS_CONFIG.reliability.promptInjection, {
    enabled: true,
    mode: "block",
    minSeverity: "high"
  });
  assert.equal(DEFAULT_EQUAXIS_CONFIG.sandbox.fallbackAllowed, false);
  assert.equal(
    DEFAULT_EQUAXIS_CONFIG.sandbox.network.allowedHosts.some((h) => h === "raw.githubusercontent.com"),
    false,
    "通用 sandbox allowedHosts 默认不应敞开 raw.githubusercontent.com"
  );
});

test("M13-11: .github/dependabot.yml 覆盖 root/desktop npm、cargo 与 github-actions 四生态 weekly 检查", () => {
  const dependabotPath = path.resolve(import.meta.dirname, "..", ".github", "dependabot.yml");
  const raw = fs.readFileSync(dependabotPath, "utf8");
  assert.match(raw, /^version:\s*2/m);
  for (const needle of [
    'package-ecosystem: "npm"',
    'directory: "/"',
    'directory: "/desktop"',
    'package-ecosystem: "cargo"',
    'directory: "/crates/equaxis-native"',
    'package-ecosystem: "github-actions"',
    'interval: "weekly"',
    "open-pull-requests-limit: 0"
  ]) {
    assert.ok(raw.includes(needle), `dependabot.yml missing required directive: ${needle}`);
  }
});
