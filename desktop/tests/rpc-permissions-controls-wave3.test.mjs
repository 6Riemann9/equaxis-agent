import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");

const tmpBuildDir = path.join(
  desktopRoot,
  "node_modules",
  ".cache",
  `equaxis-w3-desktop-tests-${process.pid}`
);
fs.mkdirSync(tmpBuildDir, { recursive: true });

after(() => {
  fs.rmSync(tmpBuildDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

await build({
  entryPoints: [
    "pi-rpc-transport.ts",
    "desktop-runtime.ts",
    "agent-bridge.ts",
    "agent-bridge/runtime-controls.ts",
    "agent-bridge/prompt-runner.ts",
    "equaxis-services.ts",
    "native-client.ts"
  ].map((file) => path.join(desktopRoot, "src", "main", file)),
  outdir: tmpBuildDir,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  splitting: false,
  platform: "node",
  format: "esm",
  target: "node22",
  alias: getProtocolEsbuildAlias(repoRoot),
  external: ["electron", "ws", "@earendil-works/*", "fsevents"],
  logLevel: "silent"
});

const loadBuilt = (name) => import(pathToFileURL(path.join(tmpBuildDir, `${name}.mjs`)).href);

const [
  { ManagedPiRpcClient },
  { DesktopRuntime },
  { AgentBridge },
  runtimeControls,
  promptRunner,
  { EquaxisServices },
  { NativeClient }
] = await Promise.all([
  loadBuilt("pi-rpc-transport"),
  loadBuilt("desktop-runtime"),
  loadBuilt("agent-bridge"),
  loadBuilt("agent-bridge/runtime-controls"),
  loadBuilt("agent-bridge/prompt-runner"),
  loadBuilt("equaxis-services"),
  loadBuilt("native-client")
]);

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    for (let i = 0; i < 25; i++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        return;
      } catch (err) {
        if (err?.code !== "EPERM" && err?.code !== "EBUSY") {
          throw err;
        }
        if (i === 24) {
          try {
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
          } catch (retryErr) {
            // catch-ok: Windows 并发测试下已终止孙进程的临时目录句柄释放偶发延迟
            console.warn(
              "[rpc-permissions-controls-wave3] temp cleanup warning:",
              retryErr?.code ?? String(retryErr)
            );
          }
          return;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  });
  return dir;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

test("P0-1: ManagedPiRpcClient POSIX 设 detached:true，stop() 先杀进程树再清理且能杀干净真实孙进程", async (t) => {
  // 1) 合约验证：POSIX detached:true、Windows detached:false，stop() 先调 killProcessTreeImpl 不先调 proc.kill
  for (const [plat, expectedDetached] of [
    ["linux", true],
    ["darwin", true],
    ["win32", false]
  ]) {
    const callOrder = [];
    let capturedOpts = null;
    const fakeProc = new EventEmitter();
    fakeProc.pid = 42424;
    fakeProc.exitCode = null;
    fakeProc.signalCode = null;
    fakeProc.stdout = new PassThrough();
    fakeProc.stderr = new PassThrough();
    fakeProc.stdin = {
      writable: true,
      destroyed: false,
      write: (chunk) => {
        const msg = JSON.parse(String(chunk).trim());
        queueMicrotask(() => {
          fakeProc.stdout.write(
            `${JSON.stringify({ id: msg.id, type: "response", command: msg.type, success: true, data: {} })}\n`
          );
        });
      },
      end: () => callOrder.push("stdin.end"),
      destroy: () => callOrder.push("stdin.destroy")
    };
    fakeProc.kill = (sig) => {
      callOrder.push(`proc.kill:${sig}`);
      fakeProc.exitCode = 0;
      return true;
    };

    const client = new ManagedPiRpcClient({
      repoRoot,
      cliPath: "/mock/cli.mjs",
      cwd: repoRoot,
      platform: plat,
      startupSettleMs: 0,
      spawnImpl: (_cmd, _args, opts) => {
        capturedOpts = opts;
        return fakeProc;
      },
      killProcessTreeImpl: async (pid) => {
        callOrder.push(`killProcessTree:${pid}:exitCode=${fakeProc.exitCode}`);
        fakeProc.exitCode = 0;
        return { pid, killed: true, reason: null };
      }
    });
    await client.start();
    assert.equal(capturedOpts.detached, expectedDetached, `${plat} 平台 detached 必须为 ${expectedDetached}`);

    await client.stop();
    assert.equal(
      callOrder.includes("killProcessTree:42424:exitCode=null"),
      true,
      "stop() 必须在父进程退出前先调用 killProcessTreeImpl"
    );
    assert.equal(
      callOrder.some((c) => c.startsWith("proc.kill:")),
      false,
      "killProcessTreeImpl 成功后不得先单杀父 PID 导致孤儿孙进程"
    );
  }

  // 2) 真实双层父子进程树测试：父脚本拉起孙进程睡眠，client.stop() 后父进程与孙进程必须全部终止
  const dir = makeTempDir(t, "eq-w3-grandchild-");
  const grandchildPidFile = path.join(dir, "grandchild.pid");
  const parentScript = path.join(dir, "parent-rpc.mjs");
  fs.writeFileSync(
    parentScript,
    `import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid), "utf8");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: req.id, type: "response", command: req.type, success: true, data: { sessionId: "gc-test" } }) + "\\n");
});
`,
    "utf8"
  );

  const realClient = new ManagedPiRpcClient({ repoRoot, cliPath: parentScript, cwd: dir });
  t.after(() => realClient.stop().catch(() => undefined));
  await realClient.start();
  const parentPid = realClient.process?.pid;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !fs.existsSync(grandchildPidFile)) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const grandchildPid = Number.parseInt(fs.readFileSync(grandchildPidFile, "utf8").trim(), 10);
  assert.equal(isPidAlive(parentPid), true);
  assert.equal(isPidAlive(grandchildPid), true);

  await realClient.stop();
  const killDeadline = Date.now() + 3000;
  while (Date.now() < killDeadline && (isPidAlive(parentPid) || isPidAlive(grandchildPid))) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(isPidAlive(parentPid), false, "父进程必须已被终止");
  assert.equal(isPidAlive(grandchildPid), false, "孙进程必须随进程树一起终止，不得泄漏孤儿");
});

test("P0-3: DesktopRuntime 权限校验失败不得开启 zenSessionIds，且 stopAndForgetSession 清理 zenSessionIds", async (t) => {
  const dir = makeTempDir(t, "eq-w3-zen-");
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });

  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: workDir,
    settingsFile: path.join(dir, "settings.json"),
    projectsFile: path.join(dir, "projects.json"),
    uiStateFile: path.join(dir, "ui-state.json"),
    schedulesFile: path.join(dir, "schedules.json"),
    connectorPoliciesFile: path.join(dir, "policies.json"),
    autoStartScheduleRunner: false
  });
  t.after(() => runtime.dispose());

  let disableZen = true;
  runtime.services.loadConfigSafe = async () => ({
    reliability: { permissionModeConstraints: { disableZen } }
  });

  // 1) setPermissionMode 拒绝 zen 时不得误设 zenSessionIds
  const denied = await runtime.setPermissionMode({ sessionId: "s-zen-1", cwd: workDir, mode: "zen" });
  assert.equal(denied.ok, false);
  assert.equal(runtime.workspaceAuth.isZenActive(), false, "权限校验拒绝 zen 时 zenSessionIds 必须保持关闭");

  // 2) agentSend 携带 zen 且权限校验拒绝时不得提前污染 zenSessionIds
  await assert.rejects(
    () =>
      runtime.agentSend({
        sessionId: "s-zen-1",
        cwd: workDir,
        message: "try zen",
        permissionMode: "zen"
      }),
    /zen|disabled|denied/i
  );
  assert.equal(runtime.workspaceAuth.isZenActive(), false, "agentSend 权限校验失败时不得误激活 zenSessionIds");

  // 3) 允许 zen 后再开启并调用 stopAndForgetSession，必须清理 zenSessionIds
  disableZen = false;
  const allowed = await runtime.setPermissionMode({ sessionId: "s-zen-2", cwd: workDir, mode: "zen" });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.mode, "zen");
  assert.equal(runtime.workspaceAuth.isZenActive(), true);

  await runtime.agentBridge.stopAndForgetSession("s-zen-2");
  assert.equal(runtime.workspaceAuth.isZenActive(), false, "stopAndForgetSession 必须清理 zenSessionIds");
});

test("P0-4 + P2-5: AgentBridge invalidateIdleRuntimes 允许销毁空闲 Hub 会话，且 reattachManagedSession 传递 allowedVaultProviders", async (t) => {
  const dir = makeTempDir(t, "eq-w3-bridge-");
  const workDir = path.join(dir, "workspace");
  const piHome = path.join(dir, "pi-home");
  const agentDir = path.join(piHome, ".equaxis", "agent");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  // 配置主模型仅使用 openai，验证 reattach 不会把无关 provider 混入 allowedVaultProviders
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-5" }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "settings.json"),
    JSON.stringify({
      system: { networkProfile: "offline", hubDaemonManaged: true },
      code: { fallbackProvider: "deepseek" }
    }),
    "utf8"
  );

  const stopCalls = [];
  const startCalls = [];
  const nativeClient = new NativeClient({ desktopRoot, repoRoot });
  const services = new EquaxisServices({ repoRoot });
  const bridge = new AgentBridge({
    repoRoot,
    nativeClient,
    services,
    settingsFile: path.join(dir, "settings.json"),
    connectorPoliciesFile: path.join(dir, "policies.json"),
    piAgentHomeDir: piHome,
    backendFactories: {
      hub: async () => ({
        kind: "hub",
        isAlive: () => true,
        onEvent: () => () => {},
        onExit: () => () => {},
        start: async (opts) => {
          startCalls.push(opts);
        },
        stop: async (opts) => {
          stopCalls.push(opts);
        },
        prompt: async () => ({ disposition: "started" }),
        abort: async () => {},
        getState: async () => ({ isRunning: false }),
        getPendingApprovals: () => []
      })
    }
  });
  t.after(async () => {
    await bridge.dispose({ detachOnly: false });
    await nativeClient.dispose();
  });

  // 1) reattachManagedSession 应传入 allowedVaultProviders 与 networkProfile
  await bridge.reattachManagedSession({
    sessionId: "sess-reattach-1",
    cwd: workDir,
    permissionMode: "default"
  });
  assert.equal(startCalls.length, 1);
  assert.equal(startCalls[0].env.EQUAXIS_NETWORK_PROFILE, "offline");
  const rt = bridge.runtimes.get("sess-reattach-1");
  assert.ok(rt?.injectedVaultProviders instanceof Set, "reattachManagedSession 必须传递 allowedVaultProviders");
  assert.equal(rt.injectedVaultProviders.has("openai"), true);
  assert.equal(rt.injectedVaultProviders.has("deepseek"), true);
  assert.equal(rt.injectedVaultProviders.has("anthropic"), false);

  // 2) invalidateIdleRuntimes 默认以 terminateRemote: true 销毁空闲 Hub 运行时
  bridge.invalidateIdleRuntimes();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(stopCalls.length, 1);
  assert.equal(stopCalls[0]?.terminateRemote, true, "凭据/配置失效时必须允许销毁空闲 Hub 会话");
});

test("P1-3 + P1-4: 死会话控制操作检查 isAlive()，准备期触发 agentAbort 阻断后续 backend.prompt() 发出", async (t) => {
  const dir = makeTempDir(t, "eq-w3-ctrl-");
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });

  // 1) P1-4: 死会话上 compact 报错、setModel / setThinkingLevel 不调用死后端 RPC 而仅记账并标记 pendingRestart
  const deadCalls = [];
  const deadRuntime = {
    sessionId: "s-dead",
    cwd: workDir,
    backendKind: "pi",
    backend: {
      kind: "pi",
      isAlive: () => false,
      compact: async () => {
        deadCalls.push("compact");
      },
      setModel: async () => {
        deadCalls.push("setModel");
        throw new Error("should not call dead setModel");
      },
      setThinkingLevel: async () => {
        deadCalls.push("setThinkingLevel");
        throw new Error("should not call dead setThinkingLevel");
      }
    },
    isRunning: false,
    pendingRestart: false,
    inFlightPrompts: 0,
    preparingPrompts: 0,
    lastActiveAtMs: 0
  };
  const runtimes = new Map([["s-dead", deadRuntime]]);
  const sessionModels = new Map();
  const sessionThinkingLevels = new Map();

  await assert.rejects(
    () => runtimeControls.agentCompactOperation({ runtimes, nowMs: () => 100 }, { sessionId: "s-dead" }),
    /no active agent process/i
  );
  await runtimeControls.agentSetModelOperation(
    { runtimes, sessionModels, nowMs: () => 100 },
    { sessionId: "s-dead", provider: "openai", modelId: "gpt-5" }
  );
  await runtimeControls.agentSetThinkingLevelOperation(
    { runtimes, sessionThinkingLevels, nowMs: () => 100 },
    { sessionId: "s-dead", level: "high" }
  );
  assert.deepEqual(deadCalls, [], "死会话控制操作不得向已退出后端发送 RPC");
  assert.deepEqual(sessionModels.get("s-dead"), { provider: "openai", modelId: "gpt-5" });
  assert.equal(sessionThinkingLevels.get("s-dead"), "high");
  assert.equal(deadRuntime.pendingRestart, true);

  // 2) P1-3: agentSend 准备阶段（冷启动 ensureRuntime）点 Stop 触发 agentAbort -> 绝不调用 backend.prompt()
  let promptCalls = 0;
  let releaseColdStart;
  const coldStartEntered = new Promise((resolve) => {
    releaseColdStart = resolve;
  });
  let finishColdStart;
  const nativeClient = new NativeClient({ desktopRoot, repoRoot });
  const services = new EquaxisServices({ repoRoot });
  const bridge = new AgentBridge({
    repoRoot,
    nativeClient,
    services,
    settingsFile: path.join(dir, "settings.json"),
    connectorPoliciesFile: path.join(dir, "policies.json"),
    backendFactory: async () => ({
      kind: "pi",
      isAlive: () => true,
      onEvent: () => () => {},
      onExit: () => () => {},
      start: async () => {
        releaseColdStart();
        await new Promise((r) => {
          finishColdStart = r;
        });
      },
      stop: async () => {},
      prompt: async () => {
        promptCalls += 1;
        return { disposition: "started" };
      },
      abort: async () => {},
      getState: async () => ({ isRunning: false }),
      getPendingApprovals: () => []
    })
  });
  t.after(async () => {
    await bridge.dispose();
    await nativeClient.dispose();
  });

  const sendPromise = bridge.agentSend({
    sessionId: "s-prepare-abort",
    cwd: workDir,
    message: "must be cancelled before prompt",
    permissionMode: "default",
    model: { provider: "openai", modelId: "gpt-5" }
  });
  await coldStartEntered;

  // 在冷启动进行中触发 agentAbort
  const abortPromise = bridge.agentAbort({ sessionId: "s-prepare-abort" });
  finishColdStart();
  const [sendResult] = await Promise.all([sendPromise, abortPromise]);

  assert.equal(sendResult.disposition, "aborted", "准备期点 Stop 后 agentSend 应返回 disposition: aborted");
  assert.equal(promptCalls, 0, "准备期点 Stop 必须彻底阻止 backend.prompt() 发出");
});
