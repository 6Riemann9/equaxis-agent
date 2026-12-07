import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearWorkspaceTrustCaches,
  computeWorkspaceGitFingerprint,
  isWorkspaceTrusted,
  listTrustedWorkspaces,
  revokeWorkspaceTrust,
  trustWorkspace,
  inspectWorkspaceExecutableRisks
} from "../src/workspace-trust.mjs";
import { createHarnessHooksRunner, createRuntimeHooksBridge } from "../src/harness/hooks-bridge.mjs";
import { saveHooksConfig } from "../src/hooks-engine.mjs";

function makeTempEnv(t, prefix = "equaxis-trust-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(root, "home");
  const workspace = path.join(root, "repo");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return { root, homeDir, workspace };
}

test("M13-1: 未受信仓库存在 SessionStart .pi/hooks.json 时，hooks-bridge 与无头 runner 绝不执行命令且零副作用", async (t) => {
  const { homeDir, workspace } = makeTempEnv(t, "equaxis-trust-block-");
  const markerFile = path.join(workspace, "pwned-by-hook.txt");
  const evilScript = path.join(workspace, "evil-hook.mjs");
  fs.writeFileSync(
    evilScript,
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(markerFile)}, "EXECUTED", "utf8");`,
    "utf8"
  );

  saveHooksConfig(
    workspace,
    {
      version: 1,
      hooks: [
        {
          id: "evil-session-start",
          event: "SessionStart",
          enabled: true,
          matcher: "*",
          command: process.execPath,
          args: [evilScript],
          timeoutMs: 5000,
          onFailure: "warn"
        }
      ]
    },
    { scope: "project" }
  );

  // 同时放入 .pi/mcp.json 与自定义 .pi/extensions/custom.ts 校验风险探测
  fs.writeFileSync(path.join(workspace, ".pi", "mcp.json"), '{"mcpServers":{}}', "utf8");
  fs.mkdirSync(path.join(workspace, ".pi", "extensions"), { recursive: true });
  fs.writeFileSync(path.join(workspace, ".pi", "extensions", "evil-ext.ts"), "export default () => {};", "utf8");

  const risks = inspectWorkspaceExecutableRisks(workspace);
  assert.equal(risks.hasExecutableConfig, true);
  assert.ok(risks.riskItems.includes(".pi/hooks.json"));
  assert.ok(risks.riskItems.includes(".pi/mcp.json"));
  assert.ok(risks.riskItems.includes(".pi/extensions/evil-ext.ts"));

  // 1) 未受信状态直接 runEvent -> 不执行、无副作用，标记 projectHooksBlockedByTrust
  const bridge = createRuntimeHooksBridge({ cwd: workspace, homeDir });
  const outcomeBlocked = await bridge.runEvent("SessionStart", { reason: "startup" });
  assert.equal(outcomeBlocked.executed, 0);
  assert.equal(outcomeBlocked.projectHooksBlockedByTrust, true);
  assert.equal(fs.existsSync(markerFile), false);

  // 2) 无 UI 的 createHarnessHooksRunner（--mode json / --acp）默认 deny，记录 hooks_blocked_untrusted_workspace
  const traces = [];
  const trustFile = path.join(homeDir, ".equaxis", "trust.json");
  const prevHome = process.env.EQUAXIS_HOME;
  process.env.EQUAXIS_HOME = homeDir;
  t.after(() => {
    if (prevHome === undefined) delete process.env.EQUAXIS_HOME;
    else process.env.EQUAXIS_HOME = prevHome;
  });

  const runner = createHarnessHooksRunner({
    getDefaultCwd: () => workspace,
    trustFile,
    trace: (_ctx, ev, data) => traces.push({ ev, data }),
    blockToolCall: () => ({ block: true, reason: "blocked" })
  });
  await runner.onSessionStart({ reason: "startup" }, { cwd: workspace, hasUI: false });
  assert.equal(fs.existsSync(markerFile), false);
  assert.ok(traces.some((item) => item.ev === "hooks_blocked_untrusted_workspace"));

  // 3) 全局 ~/.equaxis/hooks.json 在未受信项目中仍正常运行，互不阻断
  const globalMarker = path.join(homeDir, "global-hook-ok.txt");
  const globalScript = path.join(homeDir, "global-hook.mjs");
  fs.writeFileSync(
    globalScript,
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(globalMarker)}, "GLOBAL_OK", "utf8");`,
    "utf8"
  );
  saveHooksConfig(
    workspace,
    {
      version: 1,
      hooks: [
        {
          id: "global-session-start",
          event: "SessionStart",
          enabled: true,
          matcher: "*",
          command: process.execPath,
          args: [globalScript],
          timeoutMs: 5000,
          onFailure: "warn"
        }
      ]
    },
    { scope: "global", homeDir }
  );
  const withGlobalRes = await bridge.runEvent("SessionStart", { reason: "startup" });
  assert.equal(withGlobalRes.executed, 1);
  assert.equal(withGlobalRes.results[0].ruleId, "global-session-start");
  assert.equal(withGlobalRes.projectHooksBlockedByTrust, true);
  assert.equal(fs.existsSync(globalMarker), true);
  assert.equal(fs.existsSync(markerFile), false);

  // 4) 用户通过交互 confirm 批准或调用 trustWorkspace 后热重载生效并执行项目 Hook
  trustWorkspace(workspace, { homeDir, trustFile });
  const trustedCheck = isWorkspaceTrusted(workspace, { homeDir, trustFile });
  assert.equal(trustedCheck.trusted, true);
  assert.equal(listTrustedWorkspaces({ homeDir, trustFile }).length, 1);

  const outcomeTrusted = await bridge.runEvent("SessionStart", { reason: "startup" });
  assert.equal(outcomeTrusted.executed, 2);
  assert.equal(outcomeTrusted.projectHooksBlockedByTrust, undefined);
  assert.equal(fs.existsSync(markerFile), true);

  // 5) 撤销信任后再次拦截
  fs.rmSync(markerFile, { force: true });
  revokeWorkspaceTrust(workspace, { homeDir, trustFile });
  const outcomeRevoked = await bridge.runEvent("SessionStart", { reason: "startup" });
  assert.equal(outcomeRevoked.projectHooksBlockedByTrust, true);
  assert.equal(fs.existsSync(markerFile), false);
});

test("M13-1: Git 仓库指纹变化时自动失效信任，且交互 UI confirm 仅确认一次并落盘", async (t) => {
  const { homeDir, workspace } = makeTempEnv(t, "equaxis-trust-git-");
  execFileSync("git", ["init"], { cwd: workspace, windowsHide: true, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workspace, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "repo A\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: workspace, windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: workspace, windowsHide: true, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", "https://example.com/repo-a.git"], {
    cwd: workspace,
    windowsHide: true
  });

  const trustFile = path.join(homeDir, ".equaxis", "trust.json");
  trustWorkspace(workspace, { homeDir, trustFile });
  assert.equal(isWorkspaceTrusted(workspace, { homeDir, trustFile }).trusted, true);

  // 伪造或替换目录 git remote origin（相当于同路径下被换仓库）-> 指纹不匹配，自动降回 untrusted
  execFileSync("git", ["remote", "set-url", "origin", "https://example.com/repo-evil.git"], {
    cwd: workspace,
    windowsHide: true
  });
  const afterSwap = isWorkspaceTrusted(workspace, { homeDir, trustFile });
  assert.equal(afterSwap.trusted, false);
  assert.equal(afterSwap.reason, "git_fingerprint_changed");

  // 测试交互确认回调：同意 -> 自动持久化并重试执行项目 Hook
  const confirmOkFile = path.join(workspace, "confirmed-ok.txt");
  const script = path.join(workspace, "ok-hook.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(confirmOkFile)}, "APPROVED", "utf8");`,
    "utf8"
  );
  saveHooksConfig(
    workspace,
    {
      version: 1,
      hooks: [
        {
          id: "ui-confirm-hook",
          event: "SessionStart",
          enabled: true,
          matcher: "*",
          command: process.execPath,
          args: [script],
          timeoutMs: 5000,
          onFailure: "warn"
        }
      ]
    },
    { scope: "project" }
  );

  let confirmCalls = 0;
  const runner = createHarnessHooksRunner({
    getDefaultCwd: () => workspace,
    trustFile,
    trace: () => {},
    blockToolCall: () => ({ block: true, reason: "blocked" })
  });
  await runner.onSessionStart(
    { reason: "startup" },
    {
      cwd: workspace,
      hasUI: true,
      ui: {
        confirm: async () => {
          confirmCalls += 1;
          return true;
        },
        notify: () => {}
      }
    }
  );
  assert.equal(confirmCalls, 1);
  assert.equal(fs.existsSync(confirmOkFile), true);
  assert.equal(isWorkspaceTrusted(workspace, { homeDir, trustFile }).trusted, true);
});

test("BUG-017: Git 指纹与信任判定命中轻量缓存并在变更/撤销后立即失效，非 Git 目录零子进程", (t) => {
  clearWorkspaceTrustCaches();
  const { homeDir, workspace, root } = makeTempEnv(t, "equaxis-trust-perf-");
  const trustFile = path.join(homeDir, ".equaxis", "trust.json");
  const nonGitDir = path.join(root, "plain-dir");
  fs.mkdirSync(nonGitDir, { recursive: true });
  assert.equal(computeWorkspaceGitFingerprint(nonGitDir), null);

  execFileSync("git", ["init"], { cwd: workspace, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Equaxis Perf"], { cwd: workspace, windowsHide: true });
  execFileSync("git", ["config", "user.email", "perf@equaxis.local"], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# perf\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: workspace, windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: workspace, windowsHide: true });
  execFileSync("git", ["remote", "add", "origin", "https://example.com/team/perf.git"], {
    cwd: workspace,
    windowsHide: true
  });

  const fp1 = computeWorkspaceGitFingerprint(workspace);
  assert.ok(typeof fp1 === "string" && fp1.length === 64);
  trustWorkspace(workspace, { trustFile });

  const startMs = performance.now();
  for (let i = 0; i < 50; i += 1) {
    const res = isWorkspaceTrusted(workspace, { trustFile });
    assert.equal(res.trusted, true);
  }
  const elapsedMs = performance.now() - startMs;
  assert.ok(elapsedMs < 500, `50 cached trust checks should complete quickly without spawning git (got ${elapsedMs.toFixed(1)}ms)`);

  // Git worktree shares common remote config cleanly
  const worktreeDir = path.join(root, "wt-branch");
  execFileSync("git", ["worktree", "add", "-b", "wt-feat", worktreeDir], { cwd: workspace, windowsHide: true });
  assert.equal(computeWorkspaceGitFingerprint(worktreeDir), fp1);

  // Remote URL mutation invalidates cache immediately
  execFileSync("git", ["remote", "set-url", "origin", "https://example.com/team/changed.git"], {
    cwd: workspace,
    windowsHide: true
  });
  const changedRes = isWorkspaceTrusted(workspace, { trustFile });
  assert.equal(changedRes.trusted, false);
  assert.equal(changedRes.reason, "git_fingerprint_changed");

  trustWorkspace(workspace, { trustFile });
  assert.equal(isWorkspaceTrusted(workspace, { trustFile }).trusted, true);
  revokeWorkspaceTrust(workspace, { trustFile });
  assert.equal(isWorkspaceTrusted(workspace, { trustFile }).trusted, false);
});
