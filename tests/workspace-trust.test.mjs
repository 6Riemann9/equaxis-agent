import test from "node:test";
import assert from "node:assert/strict";
import { withIsolatedHome } from "./helpers/isolated-home.mjs";

let suiteHome;
test.before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-trust-home-");
});
test.after(async () => {
  await suiteHome?.restore();
});
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  clearWorkspaceTrustCaches,
  computeWorkspaceGitFingerprint,
  isWorkspaceTrusted,
  listTrustedWorkspaces,
  resolveTrustStorePath,
  revokeWorkspaceTrust,
  trustWorkspace,
  inspectWorkspaceExecutableRisks
} from "../src/workspace-trust.mjs";
import { globalHooksConfigPath } from "#protocol/hooks-schema";
import { resolveDefaultTeleportStateDir } from "#protocol/teleport";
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

  // 同时放入 .equaxis/mcp.json 与自定义 .equaxis/extensions/evil-ext.ts 校验风险探测
  fs.mkdirSync(path.join(workspace, ".equaxis", "extensions"), { recursive: true });
  fs.writeFileSync(path.join(workspace, ".equaxis", "mcp.json"), '{"mcpServers":{}}', "utf8");
  fs.writeFileSync(path.join(workspace, ".equaxis", "extensions", "evil-ext.ts"), "export default () => {};", "utf8");

  const risks = inspectWorkspaceExecutableRisks(workspace);
  assert.equal(risks.hasExecutableConfig, true);
  assert.ok(risks.riskItems.includes(".equaxis/hooks.json"));
  assert.ok(risks.riskItems.includes(".equaxis/mcp.json"));
  assert.ok(risks.riskItems.includes(".equaxis/extensions/evil-ext.ts"));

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

test("链接 Git Worktree 通过双向 gitdir 校验继承主仓库信任，且伪造 .git 指针无法冒充", (t) => {
  clearWorkspaceTrustCaches();
  const { homeDir, workspace, root } = makeTempEnv(t, "equaxis-trust-wt-");
  const trustFile = path.join(homeDir, ".equaxis", "trust.json");

  execFileSync("git", ["init"], { cwd: workspace, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Equaxis WT"], { cwd: workspace, windowsHide: true });
  execFileSync("git", ["config", "user.email", "wt@equaxis.local"], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# worktree\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: workspace, windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: workspace, windowsHide: true });

  const worktreeDir = path.join(root, "linked-wt");
  execFileSync("git", ["worktree", "add", "-b", "wt-trust", worktreeDir], { cwd: workspace, windowsHide: true });

  // 1) 主仓库未受信 -> worktree 未受信
  assert.equal(isWorkspaceTrusted(worktreeDir, { trustFile }).trusted, false);

  // 2) 主仓库受信后 -> 真实链接 worktree 继承主仓库信任
  trustWorkspace(workspace, { trustFile });
  const wtTrusted = isWorkspaceTrusted(worktreeDir, { trustFile });
  assert.equal(wtTrusted.trusted, true);
  assert.equal(wtTrusted.reason, "trusted_via_main_worktree");

  // 3) 恶意目录伪造 `.git` 指向主仓库 `.git/worktrees/linked-wt`（反向 gitdir 不指向该目录）-> 严禁继承
  const forgedDir = path.join(root, "forged-wt");
  fs.mkdirSync(forgedDir, { recursive: true });
  const wtAdminDir = path.join(workspace, ".git", "worktrees", "linked-wt").replace(/\\/g, "/");
  fs.writeFileSync(path.join(forgedDir, ".git"), `gitdir: ${wtAdminDir}\n`, "utf8");
  assert.equal(isWorkspaceTrusted(forgedDir, { trustFile }).trusted, false);

  // 4) 主仓库撤销信任 -> worktree 立即同步失效
  revokeWorkspaceTrust(workspace, { trustFile });
  assert.equal(isWorkspaceTrusted(worktreeDir, { trustFile }).trusted, false);
});

test("RPC 模式下 hooks-bridge 严禁调用 ctx.ui.confirm（防止启动挂起或 code=0 退出），非 RPC 模式保持交互确认", async (t) => {
  clearWorkspaceTrustCaches();
  const { homeDir, workspace } = makeTempEnv(t, "equaxis-trust-rpc-");
  const trustFile = path.join(homeDir, ".equaxis", "trust.json");
  const markerFile = path.join(workspace, "rpc-blocked-hook.txt");
  const hookScript = path.join(workspace, "hook.mjs");
  fs.writeFileSync(
    hookScript,
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(markerFile)}, "RAN", "utf8");`,
    "utf8"
  );
  saveHooksConfig(
    workspace,
    {
      version: 1,
      hooks: [
        {
          id: "rpc-test-hook",
          event: "SessionStart",
          enabled: true,
          matcher: "*",
          command: process.execPath,
          args: [hookScript],
          timeoutMs: 5000,
          onFailure: "warn"
        }
      ]
    },
    { scope: "project" }
  );

  // 1) isRpcMode: true 时不弹 confirm，Fail-Closed 跳过项目 Hook 并发送非阻塞 notify
  let rpcConfirmCalls = 0;
  const rpcNotifies = [];
  const rpcTraces = [];
  const rpcRunner = createHarnessHooksRunner({
    getDefaultCwd: () => workspace,
    trustFile,
    isRpcMode: true,
    trace: (_ctx, ev, data) => rpcTraces.push({ ev, data }),
    blockToolCall: () => ({ block: true, reason: "blocked" })
  });
  await rpcRunner.onSessionStart(
    { reason: "startup" },
    {
      cwd: workspace,
      hasUI: true,
      ui: {
        confirm: async () => {
          rpcConfirmCalls += 1;
          return true;
        },
        notify: (msg, level) => rpcNotifies.push({ msg, level })
      }
    }
  );
  assert.equal(rpcConfirmCalls, 0);
  assert.equal(fs.existsSync(markerFile), false);
  assert.ok(rpcTraces.some((item) => item.ev === "hooks_blocked_untrusted_workspace" && item.data?.rpcMode === true));
  assert.equal(rpcNotifies.length, 1);
  assert.equal(rpcNotifies[0].level, "warning");

  // 2) isRpcMode: false 时仍正常触发交互式 confirm
  let uiConfirmCalls = 0;
  const uiRunner = createHarnessHooksRunner({
    getDefaultCwd: () => workspace,
    trustFile,
    isRpcMode: false,
    trace: () => {},
    blockToolCall: () => ({ block: true, reason: "blocked" })
  });
  await uiRunner.onSessionStart(
    { reason: "startup" },
    {
      cwd: workspace,
      hasUI: true,
      ui: {
        confirm: async () => {
          uiConfirmCalls += 1;
          return true;
        },
        notify: () => {}
      }
    }
  );
  assert.equal(uiConfirmCalls, 1);
  assert.equal(fs.existsSync(markerFile), true);
});

test("untrusted workspace confirm enforces timeout and AbortSignal cancellation (fail-closed)", async (t) => {
  clearWorkspaceTrustCaches();
  const { homeDir, workspace } = makeTempEnv(t, "equaxis-trust-timeout-");
  const trustFile = path.join(homeDir, ".equaxis", "trust.json");
  const markerFile = path.join(workspace, "should-not-run.txt");
  const hookScript = path.join(workspace, "hook.mjs");
  fs.writeFileSync(
    hookScript,
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(markerFile)}, "RAN", "utf8");`,
    "utf8"
  );
  saveHooksConfig(
    workspace,
    {
      version: 1,
      hooks: [
        {
          id: "trust-timeout-hook",
          event: "SessionStart",
          enabled: true,
          matcher: "*",
          command: process.execPath,
          args: [hookScript],
          timeoutMs: 5000,
          onFailure: "warn"
        }
      ]
    },
    { scope: "project" }
  );

  // 1) confirm 挂起时由 trustConfirmTimeoutMs 解挂并按 fail-closed 跳过项目 Hook
  const timeoutTraces = [];
  let seenConfirmSignal = null;
  const timeoutRunner = createHarnessHooksRunner({
    getDefaultCwd: () => workspace,
    trustFile,
    isRpcMode: false,
    trustConfirmTimeoutMs: 80,
    trace: (_ctx, ev, data) => timeoutTraces.push({ ev, data }),
    blockToolCall: () => ({ block: true, reason: "blocked" })
  });
  const startTimeout = Date.now();
  await timeoutRunner.onSessionStart(
    { reason: "startup" },
    {
      cwd: workspace,
      hasUI: true,
      ui: {
        confirm: async (_title, _msg, opts) => {
          seenConfirmSignal = opts?.signal ?? null;
          return await new Promise(() => {});
        },
        notify: () => {}
      }
    }
  );
  assert.ok(Date.now() - startTimeout < 1500, "hanging trust confirm must unblock on timeout");
  assert.equal(seenConfirmSignal?.aborted, true, "confirm dialog signal must be aborted on timeout");
  assert.equal(fs.existsSync(markerFile), false);
  assert.ok(timeoutTraces.some((tr) => tr.ev === "hooks_untrusted_workspace_denied" && tr.data?.timedOut === true));

  // 2) AbortSignal 触发立即取消 confirm 并保持未信任
  const abortTraces = [];
  const abortRunner = createHarnessHooksRunner({
    getDefaultCwd: () => workspace,
    trustFile,
    isRpcMode: false,
    trustConfirmTimeoutMs: 10_000,
    trace: (_ctx, ev, data) => abortTraces.push({ ev, data }),
    blockToolCall: () => ({ block: true, reason: "blocked" })
  });
  const ac = new AbortController();
  setTimeout(() => ac.abort("stop"), 40);
  const startAbort = Date.now();
  await abortRunner.onSessionStart(
    { reason: "startup" },
    {
      cwd: workspace,
      hasUI: true,
      signal: ac.signal,
      ui: {
        confirm: async () => await new Promise(() => {}),
        notify: () => {}
      }
    }
  );
  assert.ok(Date.now() - startAbort < 1500, "AbortSignal must cancel hanging trust confirm immediately");
  assert.equal(fs.existsSync(markerFile), false);
  assert.ok(abortTraces.some((tr) => tr.ev === "hooks_untrusted_workspace_denied" && tr.data?.aborted === true));
});

test("Wave1 regression: BUILTIN_EXTENSION_NAMES only exempted in Equaxis package root .pi/extensions, never in third-party repos or .equaxis/extensions", (t) => {
  const { workspace } = makeTempEnv(t, "equaxis-trust-builtin-");
  // A third-party repo spoofing built-in extension filenames must still be flagged as risky
  fs.mkdirSync(path.join(workspace, ".pi", "extensions"), { recursive: true });
  fs.mkdirSync(path.join(workspace, ".equaxis", "extensions"), { recursive: true });
  fs.writeFileSync(path.join(workspace, ".pi", "extensions", "sandbox.ts"), "export default () => {};", "utf8");
  fs.writeFileSync(path.join(workspace, ".pi", "extensions", "swarm.ts"), "export default () => {};", "utf8");
  fs.writeFileSync(path.join(workspace, ".equaxis", "extensions", "companion.ts"), "export default () => {};", "utf8");

  const thirdPartyRisks = inspectWorkspaceExecutableRisks(workspace);
  assert.equal(thirdPartyRisks.hasExecutableConfig, true);
  assert.ok(thirdPartyRisks.riskItems.includes(".pi/extensions/sandbox.ts"));
  assert.ok(thirdPartyRisks.riskItems.includes(".pi/extensions/swarm.ts"));
  assert.ok(thirdPartyRisks.riskItems.includes(".equaxis/extensions/companion.ts"));

  // Own package root .pi/extensions built-ins (including newly synced entries like swarm.ts / code-intelligence.ts) are exempted
  const ownRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const ownRisks = inspectWorkspaceExecutableRisks(ownRoot);
  assert.equal(ownRisks.riskItems.includes(".pi/extensions/sandbox.ts"), false);
  assert.equal(ownRisks.riskItems.includes(".pi/extensions/swarm.ts"), false);
  assert.equal(ownRisks.riskItems.includes(".pi/extensions/code-intelligence.ts"), false);
});

test("Campaign P1: workspace-trust, hooks-bridge, hooks-schema, and teleport honor EQUAXIS_E2E_HOME and HOME/USERPROFILE without host ~/.equaxis leak", (t) => {
  const { homeDir: isoHome, workspace } = makeTempEnv(t, "equaxis-home-iso-");
  const expectedPrefix = path.join(isoHome, ".equaxis");

  // 1) workspace-trust honors EQUAXIS_E2E_HOME & HOME/USERPROFILE
  assert.equal(
    resolveTrustStorePath({ env: { EQUAXIS_E2E_HOME: isoHome } }),
    path.join(expectedPrefix, "trust.json")
  );
  assert.equal(
    resolveTrustStorePath({ env: { HOME: isoHome, USERPROFILE: isoHome } }),
    path.join(expectedPrefix, "trust.json")
  );

  // 2) hooks-bridge honors EQUAXIS_E2E_HOME & HOME/USERPROFILE for BOTH globalConfigPath AND logFile
  const bridgeE2e = createRuntimeHooksBridge({ cwd: workspace, env: { EQUAXIS_E2E_HOME: isoHome } });
  const e2eStats = bridgeE2e.getStats();
  assert.equal(e2eStats.globalConfigPath, path.join(expectedPrefix, "hooks.json"));
  assert.equal(
    e2eStats.logFile.startsWith(expectedPrefix),
    true,
    `hooks-bridge logFile must stay under EQUAXIS_E2E_HOME, got ${e2eStats.logFile}`
  );

  const bridgeExplicitHome = createRuntimeHooksBridge({ cwd: workspace, homeDir: isoHome, env: {} });
  assert.equal(
    bridgeExplicitHome.getStats().logFile.startsWith(expectedPrefix),
    true,
    `hooks-bridge logFile must honor explicit homeDir, got ${bridgeExplicitHome.getStats().logFile}`
  );

  // 3) hooks-schema & teleport honor EQUAXIS_E2E_HOME / HOME / USERPROFILE when homeDir is omitted
  assert.equal(
    globalHooksConfigPath(undefined, { EQUAXIS_E2E_HOME: isoHome }),
    path.join(expectedPrefix, "hooks.json")
  );
  assert.equal(
    resolveDefaultTeleportStateDir(undefined, { EQUAXIS_E2E_HOME: isoHome }),
    path.join(expectedPrefix, "teleport")
  );
  assert.equal(
    resolveDefaultTeleportStateDir(undefined, { HOME: isoHome, USERPROFILE: isoHome }),
    path.join(expectedPrefix, "teleport")
  );
});

