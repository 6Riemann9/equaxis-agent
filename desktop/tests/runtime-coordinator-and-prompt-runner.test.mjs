import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheDir = path.join(
  desktopRoot,
  "node_modules",
  ".cache",
  `rc-pr-test-${process.pid}-${Date.now()}`
);

let loadedPromise = null;
async function loadModules() {
  if (!loadedPromise) {
    loadedPromise = (async () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      const outfile = path.join(cacheDir, "bundle.mjs");
      await build({
        stdin: {
          contents: [
            'export * from "./src/main/agent-bridge/runtime-coordinator.ts";',
            'export * from "./src/main/agent-bridge/prompt-runner.ts";',
            'export { HubDaemonClientError } from "./src/main/hub-daemon-client.ts";',
            'export { sessionsCreateOperation } from "./src/main/agent-bridge/session-helpers.ts";',
            'export { agentSetModelOperation } from "./src/main/agent-bridge/runtime-controls.ts";',
            'export { collectAllowedVaultProviders } from "./src/main/project-model-guard.ts";',
            'export { encodeEncryptedApiKeyEntry, VAULT_STORAGE_TAG, vaultEnvVarNameForProvider } from "./src/main/credential-vault.ts";',
            'export { EquaxisServices } from "./src/main/equaxis-services.ts";',
            'export { updateDesktopSettings } from "./src/main/desktop-settings.ts";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile,
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node20",
        alias: getProtocolEsbuildAlias(repoRoot),
        packages: "external",
        logLevel: "silent"
      });
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return loadedPromise;
}

test.after(() => {
  fs.rmSync(cacheDir, { recursive: true, force: true });
});

function createFakeBackend(kind = "pi_rpc", opts = {}) {
  const eventListeners = new Set();
  const exitListeners = new Set();
  const calls = [];
  let alive = false;
  let running = false;
  let modeSynced = opts.modeSynced ?? true;
  const approvals = [...(opts.initialApprovals ?? [])];
  const rules = [...(opts.initialRules ?? [])];

  return {
    kind,
    calls,
    emit(ev) {
      for (const fn of eventListeners) fn(ev);
    },
    emitExit(info) {
      alive = false;
      for (const fn of exitListeners) fn(info);
    },
    async start(startOpts) {
      calls.push({ op: "start", startOpts });
      alive = true;
    },
    async stop(stopOpts) {
      calls.push({ op: "stop", stopOpts });
      alive = false;
      running = false;
    },
    async detach() {
      calls.push({ op: "detach" });
      alive = false;
    },
    async prompt(params) {
      calls.push({ op: "prompt", params });
      if (opts.promptHandler) {
        return await opts.promptHandler(params, calls);
      }
      return { disposition: "started" };
    },
    async abort() {
      calls.push({ op: "abort" });
      running = false;
    },
    async setMode(mode) {
      calls.push({ op: "setMode", mode });
      if (opts.setModeError) throw new Error(opts.setModeError);
      return modeSynced;
    },
    async setModel(provider, modelId) {
      calls.push({ op: "setModel", provider, modelId });
      if (opts.setModelError) throw new Error(opts.setModelError);
      return { provider, id: modelId };
    },
    async setThinkingLevel(level) {
      calls.push({ op: "setThinkingLevel", level });
    },
    async getState() {
      return {
        isRunning: running,
        sessionFile: opts.sessionFileFromState,
        thinkingLevel: "medium"
      };
    },
    getPendingApprovals() {
      return approvals;
    },
    listSessionApprovalRules() {
      return rules;
    },
    async revokeSessionApprovalRule(key) {
      calls.push({ op: "revokeRule", key });
      const idx = rules.findIndex((r) => r.id === key || r.signature === key);
      if (idx >= 0) {
        rules.splice(idx, 1);
        return 1;
      }
      if (!key) {
        const len = rules.length;
        rules.length = 0;
        return len;
      }
      return 0;
    },
    isAlive: () => alive,
    isRunning: () => running,
    isPermissionModeSynced: () => modeSynced,
    onEvent(fn) {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    onExit(fn) {
      exitListeners.add(fn);
      return () => exitListeners.delete(fn);
    }
  };
}

function createBaseEnsureParams(cwd, overrides = {}) {
  return {
    sessionId: "s-1",
    cwd,
    backendKind: "pi_rpc",
    permissionMode: "default",
    executionEnv: "local",
    connectorPolicySignature: "cp-1",
    connectorPoliciesJson: "{}",
    projectEnvSignature: "pe-1",
    projectEnv: { CUSTOM_ENV: "val1" },
    proxySignature: "px-1",
    proxyConfig: { mode: "system", proxyUrl: "", noProxy: "" },
    browserConfigSignature: "br-1",
    browserConfigJson: "{}",
    runtimeConfigSignature: "rc-1",
    ...overrides
  };
}

test("runtime-coordinator 环境构建、启动复用、LRU/TTL 回收、挂起重启与停机分离", async (t) => {
  const mods = await loadModules();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rc-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. buildBackendEnv（custom 代理 vs direct 清空）
  const customEnv = mods.buildBackendEnv(
    createBaseEnsureParams(tmpDir, {
      proxyConfig: { mode: "custom", proxyUrl: "http://127.0.0.1:8888", noProxy: "localhost" },
      executionEnv: "ssh",
      sshHost: "dev@box"
    })
  );
  assert.equal(customEnv.HTTPS_PROXY, "http://127.0.0.1:8888");
  assert.equal(customEnv.NO_PROXY, "localhost");
  assert.equal(customEnv.CUSTOM_ENV, "val1");

  const directEnv = mods.buildBackendEnv(
    createBaseEnsureParams(tmpDir, {
      proxyConfig: { mode: "direct", proxyUrl: "", noProxy: "" }
    })
  );
  assert.equal(directEnv.HTTP_PROXY, undefined);
  assert.equal(directEnv.NO_PROXY, undefined);

  // 2. ensureRuntimeOperation + 事件转发 + 复用 + 配置变更重建 + 并发互斥
  let now = 1_000_000;
  const emitted = [];
  const createdBackends = [];
  const detachedHubCalls = [];
  let hubDetach = false;

  const safeSessionFile = path.join(tmpDir, ".pi", "agent", "sessions", "s-1.jsonl");
  fs.mkdirSync(path.dirname(safeSessionFile), { recursive: true });
  const ctx = {
    runtimes: new Map(),
    startingRuntimes: new Map(),
    stoppingRuntimes: new Map(),
    inMemorySessions: new Map(),
    authorizedSessionPaths: new Set(),
    sessionModels: new Map(),
    sessionThinkingLevels: new Map(),
    sessionFiles: new Map(),
    emit: (ev) => emitted.push(ev),
    createBackendForSession: async (kind) => {
      const b = createFakeBackend(kind, {
        sessionFileFromState: safeSessionFile
      });
      createdBackends.push(b);
      return b;
    },
    repoRoot: tmpDir,
    piAgentHomeDir: tmpDir,
    isSandboxed: () => false,
    resolveManagedHubConfig: () => ({ enabled: hubDetach, detachOnQuit: hubDetach }),
    getHubClientIfCreated: () => ({ detach: async (ids) => detachedHubCalls.push(ids) }),
    hasHubClient: () => false,
    getOrCreateHubClient: () => {
      throw new Error("no hub client expected");
    },
    nowMs: () => now,
    isSessionProtected: (sid) => sid === "s-protected",
    maxActiveRuntimes: 2,
    idleTtlMs: 10_000
  };

  // 并发两次调用同 sessionId 只会创建并保有一个最终 runtime
  const [rtA, rtB] = await Promise.all([
    mods.ensureRuntimeOperation(ctx, createBaseEnsureParams(tmpDir, { sessionId: "s-1" })),
    mods.ensureRuntimeOperation(ctx, createBaseEnsureParams(tmpDir, { sessionId: "s-1" }))
  ]);
  assert.equal(rtA, rtB);
  assert.equal(createdBackends.length, 1);

  // 同签名再调用直接复用
  const rtReuse = await mods.ensureRuntimeOperation(
    ctx,
    createBaseEnsureParams(tmpDir, { sessionId: "s-1" })
  );
  assert.equal(rtReuse, rtA);
  assert.equal(createdBackends.length, 1);

  // status 事件与 sessionFile 延迟回填
  createdBackends[0].emit({ sessionId: "s-1", type: "status", isRunning: true });
  assert.equal(rtA.isRunning, true);
  now += 500;
  createdBackends[0].emit({ sessionId: "s-1", type: "status", isRunning: false });
  assert.equal(rtA.isRunning, false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctx.sessionFiles.get("s-1"), safeSessionFile);
  assert.equal(ctx.authorizedSessionPaths.has(path.resolve(safeSessionFile)), true);

  // 运行时签名变化应重建并停止旧后端
  const rtRebuilt = await mods.ensureRuntimeOperation(
    ctx,
    createBaseEnsureParams(tmpDir, { sessionId: "s-1", runtimeConfigSignature: "rc-2" })
  );
  assert.notEqual(rtRebuilt, rtA);
  assert.equal(createdBackends[0].calls.some((c) => c.op === "stop"), true);

  // 3. evictIdleRuntimesOperation：保护 s-protected，超容时 createRuntimeInternal 自动触发 LRU 淘汰
  await mods.ensureRuntimeOperation(ctx, createBaseEnsureParams(tmpDir, { sessionId: "s-protected" }));
  assert.equal(ctx.runtimes.size, 2);
  now += 2_000;
  await mods.ensureRuntimeOperation(ctx, createBaseEnsureParams(tmpDir, { sessionId: "s-lru-old" }));
  assert.equal(ctx.runtimes.has("s-1"), false);
  assert.equal(ctx.runtimes.has("s-protected"), true);
  assert.equal(ctx.runtimes.has("s-lru-old"), true);

  now += 2_000;
  await mods.ensureRuntimeOperation(ctx, createBaseEnsureParams(tmpDir, { sessionId: "s-lru-new" }));
  assert.equal(ctx.runtimes.has("s-lru-old"), false);
  assert.equal(ctx.runtimes.has("s-protected"), true);
  assert.equal(ctx.runtimes.has("s-lru-new"), true);

  // 手动降低保护条件测试显式容量淘汰与 TTL 淘汰
  ctx.maxActiveRuntimes = 5;
  await mods.ensureRuntimeOperation(ctx, createBaseEnsureParams(tmpDir, { sessionId: "s-lru-old" }));
  now += 20_000;
  const evictedTtl = await mods.evictIdleRuntimesOperation(ctx, {
    reason: "ttl",
    excludeSessionIds: ["s-lru-new"]
  });
  assert.equal(evictedTtl.includes("s-lru-old"), true);
  assert.equal(evictedTtl.includes("s-lru-new"), false);
  assert.equal(evictedTtl.includes("s-protected"), false);

  // 4. schedulePendingRestartTeardown & stopSessionRuntimeOperation & disposeRuntimesOperation
  const sNewRt = ctx.runtimes.get("s-lru-new");
  sNewRt.pendingRestart = true;
  mods.schedulePendingRestartTeardown(ctx, sNewRt);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctx.runtimes.has("s-lru-new"), false);

  hubDetach = true;
  await mods.ensureRuntimeOperation(
    ctx,
    createBaseEnsureParams(tmpDir, { sessionId: "s-hub", backendKind: "hub" })
  );
  await mods.disposeRuntimesOperation(ctx, { detachOnly: true });
  assert.equal(ctx.runtimes.size, 0);
  assert.equal(createdBackends.at(-1).calls.some((c) => c.op === "detach"), true);

  await mods.stopSessionRuntimeOperation(ctx, "missing-session");
});

test("prompt-runner 权限模式校验、消息发送、auto-steer、热切模型容错与审批规则", async (t) => {
  const mods = await loadModules();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pr-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const settingsFile = path.join(tmpDir, "settings.json");
  const mcpServersFile = path.join(tmpDir, "mcp.json");
  const hooksGlobalFile = path.join(tmpDir, "hooks.json");
  const connectorPoliciesFile = path.join(tmpDir, "policies.json");
  const userSkillsDir = path.join(tmpDir, "skills");
  const equaxisDir = path.join(tmpDir, ".equaxis");
  fs.mkdirSync(equaxisDir, { recursive: true });
  fs.writeFileSync(
    path.join(equaxisDir, "config.json"),
    JSON.stringify({ permissions: { allowBypassInSandbox: true } }),
    "utf8"
  );

  mods.updateDesktopSettings({ code: { allowBypassInSandbox: false } }, settingsFile);
  const realServices = new mods.EquaxisServices({
    repoRoot,
    defaultCwd: tmpDir,
    nativeClient: { isAvailable: () => false }
  });
  const services = {
    loadConfigSafe: (cwd) => realServices.loadConfigSafe(cwd),
    isSandboxed: () => true
  };

  const emitted = [];
  let backendInstance = null;
  let forceAutoSteerOnce = true;

  const runtimes = new Map();
  const startingRuntimes = new Map();
  const stoppingRuntimes = new Map();
  const inMemorySessions = new Map();
  const sessionModes = new Map();
  const sessionModels = new Map();
  const sessionThinkingLevels = new Map();
  const sessionExecutionEnvs = new Map();
  const sessionSshHosts = new Map();
  const sessionBackendKinds = new Map();

  const coordinatorCtx = {
    runtimes,
    startingRuntimes,
    stoppingRuntimes,
    inMemorySessions,
    authorizedSessionPaths: new Set(),
    sessionModels,
    sessionThinkingLevels,
    sessionFiles: new Map(),
    emit: (ev) => emitted.push(ev),
    createBackendForSession: async () => {
      backendInstance = createFakeBackend("pi_rpc", {
        initialApprovals: [{ id: "ap-1", toolName: "bash", summary: "ls", risk: "high", createdAt: new Date().toISOString(), status: "pending" }],
        initialRules: [
          { id: "r1", sessionId: "s-run", signature: "bash:ls", toolName: "bash", createdAt: new Date().toISOString() }
        ],
        promptHandler: async (p) => {
          if (forceAutoSteerOnce && !p.streamingBehavior) {
            forceAutoSteerOnce = false;
            throw new Error("Agent is already processing a turn");
          }
          return { disposition: p.streamingBehavior ? "steered" : "started" };
        }
      });
      return backendInstance;
    },
    repoRoot: tmpDir,
    isSandboxed: () => true,
    resolveManagedHubConfig: () => ({ enabled: false, detachOnQuit: false }),
    getHubClientIfCreated: () => undefined,
    hasHubClient: () => false,
    getOrCreateHubClient: () => {
      throw new Error("unused");
    },
    nowMs: () => Date.now(),
    isSessionProtected: () => false,
    maxActiveRuntimes: 4,
    idleTtlMs: 60_000
  };

  const getSessionPermissionMode = (sid) => sessionModes.get(sid) ?? "default";
  const permCtx = {
    repoRoot,
    settingsFile,
    services,
    runtimes,
    inMemorySessions,
    sessionModes,
    getSessionPermissionMode
  };

  // allowBypassInSandbox = false 时拒绝切换 bypass
  const deniedBypass = await mods.setPermissionModeOperation(permCtx, {
    sessionId: "s-run",
    cwd: tmpDir,
    mode: "bypass"
  });
  assert.equal(deniedBypass.ok, false);
  assert.match(deniedBypass.reason, /allowBypassInSandbox/);

  // 打开配置并切换 bypass 成功
  mods.updateDesktopSettings({ code: { allowBypassInSandbox: true } }, settingsFile);
  const allowedBypass = await mods.setPermissionModeOperation(permCtx, {
    sessionId: "s-run",
    cwd: tmpDir,
    mode: "bypass"
  });
  assert.equal(allowedBypass.ok, true);
  assert.equal(allowedBypass.mode, "bypass");

  const sendCtx = {
    nativeClient: { isAvailable: () => false },
    runtimes,
    sessionModels,
    sessionThinkingLevels,
    sessionExecutionEnvs,
    sessionSshHosts,
    sessionBackendKinds,
    connectorPoliciesFile,
    settingsFile,
    mcpServersFile,
    hooksGlobalFile,
    userSkillsDir,
    getSessionBackendKind: (sid) => sessionBackendKinds.get(sid) ?? "pi_rpc",
    setPermissionMode: (p) => mods.setPermissionModeOperation(permCtx, p),
    emit: (ev) => emitted.push(ev),
    getRuntimeCoordinatorContext: () => coordinatorCtx
  };

  // 第一次发送触发启动与 auto-steer 自动降级重试
  const res1 = await mods.agentSendOperation(sendCtx, {
    sessionId: "s-run",
    cwd: tmpDir,
    message: "analyze repo",
    permissionMode: "auto",
    model: { provider: "openai", modelId: "gpt-5" },
    thinkingLevel: "medium",
    reviewComments: [
      { id: "c1", filePath: "app.ts", side: "new", line: 10, body: "fix null check", codeSnippet: "x.y" }
    ]
  });
  assert.equal(res1.accepted, true);
  assert.equal(res1.disposition, "steered");
  const promptCall = backendInstance.calls.find((c) => c.op === "prompt" && c.params.streamingBehavior === "steer");
  assert.match(promptCall.params.message, /fix null check/);

  // 复用到同 runtime 并热切模型 + 思考等级；同时覆盖 setModel 异常回退发出 warn notice
  backendInstance.setModel = async () => {
    throw new Error("model quota");
  };
  const before = backendInstance.calls.filter(c => c.op === "prompt").length;
  await assert.rejects(mods.agentSendOperation(sendCtx, {
    sessionId: "s-run",
    cwd: tmpDir,
    message: "follow up",
    permissionMode: "auto",
    model: { provider: "anthropic", modelId: "claude-sonnet" },
    thinkingLevel: "high"
  }), /Model switch failed.*not sent/);
  assert.equal(backendInstance.calls.filter(c => c.op === "prompt").length, before);
  assert.equal(emitted.some((e) => e.type === "system_notice" && /Failed to switch model/.test(e.message)), true);
  assert.deepEqual(sessionModels.get("s-run"), { provider: "openai", modelId: "gpt-5" });

  // 非法 sshHost / bypass 被拦截
  mods.updateDesktopSettings({ code: { allowBypassInSandbox: false } }, settingsFile);
  await assert.rejects(
    () =>
      mods.agentSendOperation(sendCtx, {
        sessionId: "s-run",
        cwd: tmpDir,
        message: "blocked",
        permissionMode: "bypass"
      }),
    /allowBypassInSandbox/
  );
  await assert.rejects(
    () =>
      mods.agentSendOperation(sendCtx, {
        sessionId: "s-run",
        cwd: tmpDir,
        message: "bad ssh",
        permissionMode: "default",
        executionEnv: "ssh",
        sshHost: "-evilHost"
      }),
    /sshHost|Invalid/i
  );

  // 审批查询与规则列表/吊销
  assert.equal(mods.getPendingApprovalsOperation(runtimes, tmpDir).length, 1);
  assert.equal(mods.listSessionApprovalRulesOperation(runtimes, "s-run", tmpDir).length, 1);
  const rev = await mods.revokeSessionApprovalRuleOperation(runtimes, {
    sessionId: "s-run",
    cwd: tmpDir,
    id: "r1"
  });
  assert.equal(rev.removed, 1);
  assert.equal(rev.rules.length, 0);

  await mods.disposeRuntimesOperation(coordinatorCtx, { detachOnly: false });
});

test("sessionsCreateOperation blocks bypass when allowBypassInSandbox=false and runtime-coordinator stops orphan/failed/stale backends cleanly", async (t) => {
  const mods = await loadModules();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rc-sec-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const settingsFile = path.join(tmpDir, "settings.json");
  mods.updateDesktopSettings({ code: { allowBypassInSandbox: false } }, settingsFile);

  const realServices = new mods.EquaxisServices({
    repoRoot,
    defaultCwd: tmpDir,
    nativeClient: { isAvailable: () => false }
  });
  const services = {
    loadConfigSafe: (cwd) => realServices.loadConfigSafe(cwd),
    isSandboxed: () => true
  };

  // 1. 即使在 sandbox 内，只要 allowBypassInSandbox = false，sessionsCreateOperation 必须拒绝 bypass
  await assert.rejects(
    () =>
      mods.sessionsCreateOperation(
        {
          repoRoot,
          settingsFile,
          nativeClient: { isAvailable: () => false },
          services,
          loadPiModule: async () => ({
            SessionManager: {
              create: () => {
                throw new Error("should not reach session creation");
              }
            }
          }),
          inMemorySessions: new Map(),
          authorizedSessionPaths: new Set(),
          sessionModes: new Map(),
          sessionModels: new Map(),
          sessionExecutionEnvs: new Map(),
          sessionSshHosts: new Map(),
          sessionBackendKinds: new Map()
        },
        { cwd: tmpDir, permissionMode: "bypass" }
      ),
    /allowBypassInSandbox/
  );

  // 2. 启动失败时必须调用 backend.stop() 清理子进程，不残留孤儿；启动中途被停机丢弃并停止；并发 stopSessionRuntimeOperation 去重
  const emitted = [];
  const created = [];
  let resolveSlowStart = null;
  let mode = "fail_start";
  const ctx = {
    runtimes: new Map(),
    startingRuntimes: new Map(),
    stoppingRuntimes: new Map(),
    inMemorySessions: new Map(),
    authorizedSessionPaths: new Set(),
    sessionModels: new Map(),
    sessionThinkingLevels: new Map(),
    sessionFiles: new Map(),
    piAgentHomeDir: path.join(tmpDir, "pi-home"),
    emit: (ev) => emitted.push(ev),
    createBackendForSession: async (kind) => {
      const b = createFakeBackend(kind);
      if (mode === "fail_start") {
        b.start = async () => {
          b.calls.push({ op: "start" });
          throw new Error("spawn failed");
        };
      } else if (mode === "slow_abort") {
        b.start = async () => {
          b.calls.push({ op: "start" });
          await new Promise((resolve) => {
            resolveSlowStart = resolve;
          });
        };
      }
      created.push(b);
      return b;
    },
    repoRoot: tmpDir,
    isSandboxed: () => false,
    resolveManagedHubConfig: () => ({ enabled: false, detachOnQuit: false }),
    getHubClientIfCreated: () => undefined,
    hasHubClient: () => false,
    getOrCreateHubClient: () => {
      throw new Error("no hub client");
    },
    nowMs: () => 1_000_000,
    isSessionProtected: () => false,
    maxActiveRuntimes: 4,
    idleTtlMs: 0
  };

  await assert.rejects(
    () => mods.ensureRuntimeOperation(ctx, createBaseEnsureParams(tmpDir, { sessionId: "s-fail" })),
    /spawn failed/
  );
  assert.equal(created[0].calls.some((c) => c.op === "stop"), true, "start failure must stop orphan backend");

  // 3. 启动未完成时并发调用 stopSessionRuntimeOperation，不挂入 ctx.runtimes 且停机只清理一次
  mode = "slow_abort";
  const slowStartPromise = mods
    .ensureRuntimeOperation(ctx, createBaseEnsureParams(tmpDir, { sessionId: "s-race" }))
    .catch((err) => err);
  await new Promise((r) => setTimeout(r, 10));
  const stopPromiseA = mods.stopSessionRuntimeOperation(ctx, "s-race");
  const stopPromiseB = mods.stopSessionRuntimeOperation(ctx, "s-race");
  resolveSlowStart?.();
  const [raceErr] = await Promise.all([slowStartPromise, stopPromiseA, stopPromiseB]);
  assert.ok(raceErr instanceof Error);
  assert.equal(ctx.runtimes.has("s-race"), false);
  const stopCalls = created[1].calls.filter((c) => c.op === "stop").length;
  assert.equal(stopCalls, 1, "stale startup abort should stop backend cleanly once");

  // 4. 正常启动并停机后，陈旧后端再 emit 事件将被彻底忽略，不再透传给上层 UI
  mode = "normal";
  await mods.ensureRuntimeOperation(ctx, createBaseEnsureParams(tmpDir, { sessionId: "s-stale-ev" }));
  const normalBackend = created[2];
  await Promise.all([
    mods.stopSessionRuntimeOperation(ctx, "s-stale-ev"),
    mods.stopSessionRuntimeOperation(ctx, "s-stale-ev")
  ]);
  assert.equal(normalBackend.calls.filter((c) => c.op === "stop").length, 1, "concurrent stopSessionRuntimeOperation must deduplicate");
  const countBefore = emitted.length;
  normalBackend.emit({ sessionId: "s-stale-ev", type: "text_delta", delta: "ghost" });
  assert.equal(emitted.length, countBefore, "events after stop must be ignored");
});

test("Stage 3 runtime hardening: st.sessionFile bounds, preparingPrompts eviction guard, running config defer, offline zero-side-effect, composite approvals", async (t) => {
  const mods = await loadModules();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rc-stage3-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const outsideFile = path.join(tmpDir, "outside-escape.jsonl");
  const emitted = [];
  const created = [];
  const ctx = {
    runtimes: new Map(),
    startingRuntimes: new Map(),
    stoppingRuntimes: new Map(),
    inMemorySessions: new Map(),
    authorizedSessionPaths: new Set(),
    sessionModels: new Map(),
    sessionThinkingLevels: new Map(),
    sessionFiles: new Map(),
    emit: (ev) => emitted.push(ev),
    createBackendForSession: async (kind, factoryCtx) => {
      const idx = created.length;
      const b = createFakeBackend(kind, {
        sessionFileFromState: idx === 0 ? outsideFile : undefined,
        initialApprovals: [
          {
            id: "shared-ap-1",
            toolName: "bash",
            summary: `cmd-${factoryCtx.sessionId}`,
            risk: "high",
            createdAt: new Date().toISOString(),
            status: "pending"
          }
        ]
      });
      created.push(b);
      return b;
    },
    repoRoot: tmpDir,
    piAgentHomeDir: tmpDir,
    isSandboxed: () => true,
    resolveManagedHubConfig: () => ({ enabled: false, detachOnQuit: false }),
    getHubClientIfCreated: () => undefined,
    hasHubClient: () => false,
    getOrCreateHubClient: () => {
      throw new Error("unused");
    },
    nowMs: () => 1_000_000,
    isSessionProtected: () => false,
    maxActiveRuntimes: 4,
    idleTtlMs: 1_000
  };

  // 1. 越界 st.sessionFile 绝不放行进 sessionFiles / authorizedSessionPaths
  const rtOutside = await mods.ensureRuntimeOperation(
    ctx,
    createBaseEnsureParams(tmpDir, { sessionId: "s-bad-file" })
  );
  created[0].emit({ sessionId: "s-bad-file", type: "status", isRunning: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctx.sessionFiles.has("s-bad-file"), false);
  assert.equal(ctx.authorizedSessionPaths.has(path.resolve(outsideFile)), false);

  // 2. preparingPrompts > 0 时阻断空闲回收与配置变更中途强杀，改为标记 pendingRestart
  rtOutside.preparingPrompts = 1;
  rtOutside.lastActiveAtMs = 0;
  const evictedDuringPrepare = await mods.evictIdleRuntimesOperation(ctx, { reason: "ttl" });
  assert.deepEqual(evictedDuringPrepare, []);

  const deferred = await mods.ensureRuntimeOperation(
    ctx,
    createBaseEnsureParams(tmpDir, {
      sessionId: "s-bad-file",
      runtimeConfigSignature: "rc-changed-while-preparing"
    })
  );
  assert.equal(deferred, rtOutside);
  assert.equal(rtOutside.pendingRestart, true);
  assert.equal(emitted.some((e) => e.type === "system_notice" && /will restart after/.test(e.message)), true);
  rtOutside.preparingPrompts = 0;

  // 3. 多会话共享相同 approval id 时采用 sessionId::id 复合键，不得互吞
  await mods.ensureRuntimeOperation(ctx, createBaseEnsureParams(tmpDir, { sessionId: "s-peer-ap" }));
  const allPending = mods.getPendingApprovalsOperation(ctx.runtimes, tmpDir);
  assert.equal(allPending.length, 2);
  assert.deepEqual(
    allPending.map((a) => a.sessionId).sort(),
    ["s-bad-file", "s-peer-ap"]
  );

  // 4. offline 模式前置拦截云端模型且保持零副作用（不写入 sessionModes / sessionModels）
  const settingsFile = path.join(tmpDir, "settings.json");
  mods.updateDesktopSettings({ system: { networkProfile: "offline" } }, settingsFile);
  const sessionModes = new Map();
  const sessionModels = new Map();
  const sessionThinkingLevels = new Map();
  const sessionExecutionEnvs = new Map();
  const sessionSshHosts = new Map();
  const sessionBackendKinds = new Map();
  await assert.rejects(
    () =>
      mods.agentSendOperation(
        {
          nativeClient: { isAvailable: () => false },
          runtimes: ctx.runtimes,
          sessionModels,
          sessionThinkingLevels,
          sessionExecutionEnvs,
          sessionSshHosts,
          sessionBackendKinds,
          connectorPoliciesFile: path.join(tmpDir, "policies.json"),
          settingsFile,
          mcpServersFile: path.join(tmpDir, "mcp.json"),
          hooksGlobalFile: path.join(tmpDir, "hooks.json"),
          userSkillsDir: path.join(tmpDir, "skills"),
          piAgentHomeDir: tmpDir,
          getSessionBackendKind: () => "pi_rpc",
          setPermissionMode: async (p) => {
            sessionModes.set(p.sessionId, p.mode);
            return { ok: true, mode: p.mode };
          },
          emit: () => {},
          getRuntimeCoordinatorContext: () => ctx
        },
        {
          sessionId: "s-offline-clean",
          cwd: tmpDir,
          message: "hello",
          permissionMode: "auto",
          model: { provider: "openai", modelId: "gpt-5" }
        }
      ),
    /ERR_OFFLINE_PROFILE/
  );
  assert.equal(sessionModes.has("s-offline-clean"), false);
  assert.equal(sessionModels.has("s-offline-clean"), false);
  assert.equal(sessionExecutionEnvs.has("s-offline-clean"), false);

  await mods.disposeRuntimesOperation(ctx, { detachOnly: false });
});

test("Stage 1 回归: 跨 Vault provider 热切跳过旧进程 setModel 防回滚，空配置不清空 Vault 凭据，且纳入 fallbackProvider", async (t) => {
  const mods = await loadModules();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-vault-hot-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const piAgentDir = path.join(tmpDir, ".pi", "agent");
  fs.mkdirSync(piAgentDir, { recursive: true });
  const authPath = path.join(piAgentDir, "auth.json");
  fs.writeFileSync(
    authPath,
    JSON.stringify({
      openai: {
        type: "api_key",
        key: `\${${mods.vaultEnvVarNameForProvider("openai")}}`,
        storage: mods.VAULT_STORAGE_TAG,
        encryptedKey: Buffer.from("sk-openai-mock").toString("base64")
      },
      anthropic: {
        type: "api_key",
        key: `\${${mods.vaultEnvVarNameForProvider("anthropic")}}`,
        storage: mods.VAULT_STORAGE_TAG,
        encryptedKey: Buffer.from("sk-ant-mock").toString("base64")
      }
    }),
    "utf8"
  );

  // 1) 未显式锁定任何模型/槽位时返回 undefined，不可返回空数组把全部 Vault Key 清空
  assert.equal(mods.collectAllowedVaultProviders({ cwd: tmpDir, piAgentHomeDir: tmpDir }), undefined);
  assert.deepEqual(
    mods.collectAllowedVaultProviders({
      cwd: tmpDir,
      piAgentHomeDir: tmpDir,
      requestedProvider: "openai",
      fallbackProvider: "anthropic"
    })?.sort(),
    ["anthropic", "openai"]
  );

  // 2) agentSetModelOperation 切向未注入当前子进程的 Vault 加密 provider 时不得调用旧进程 setModel 导致抛错回滚
  let oldProcessSetModelCalls = 0;
  const runtimes = new Map();
  const sessionModels = new Map([["s-vault", { provider: "openai", modelId: "gpt-5" }]]);
  runtimes.set("s-vault", {
    sessionId: "s-vault",
    cwd: tmpDir,
    backendKind: "pi_rpc",
    backend: {
      kind: "pi_rpc",
      isAlive: () => true,
      setModel: async () => {
        oldProcessSetModelCalls += 1;
        throw new Error("No API key for anthropic");
      }
    },
    isRunning: false,
    pendingRestart: false,
    inFlightPrompts: 0,
    preparingPrompts: 0,
    injectedVaultProviders: new Set(["openai"]),
    lastActiveAtMs: 0
  });

  await mods.agentSetModelOperation(
    {
      runtimes,
      sessionModels,
      piAgentHomeDir: tmpDir,
      nowMs: () => 1234
    },
    { sessionId: "s-vault", provider: "anthropic", modelId: "claude-sonnet" }
  );
  assert.equal(oldProcessSetModelCalls, 0);
  assert.equal(runtimes.get("s-vault").pendingRestart, true);
  assert.deepEqual(sessionModels.get("s-vault"), { provider: "anthropic", modelId: "claude-sonnet" });
});

test("P1-1: list/revokeSessionApprovalRule 对非缺失 Hub 错误显式暴露并脱敏，仅对 404/缺失 Hub 降级", async (t) => {
  const mods = await loadModules();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-pr-p1-"));
  const origWarn = console.warn;
  const warnLogs = [];
  console.warn = (...args) => {
    warnLogs.push(args.map((a) => String(a)).join(" "));
  };
  t.after(() => {
    console.warn = origWarn;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeLocalRuntimes = () =>
    new Map([
      [
        "s-local",
        {
          sessionId: "s-local",
          cwd: tmpDir,
          backendKind: "pi_rpc",
          backend: {
            kind: "pi_rpc",
            listSessionApprovalRules: () => [
              { id: "r-local", signature: "bash:echo", createdAt: "2026-12-17T00:00:00.000Z" }
            ],
            revokeSessionApprovalRule: async () => 0
          }
        }
      ]
    ]);

  const makeHubCtx = (errFactory) => ({
    resolveManagedHubConfig: () => ({ enabled: true, detachOnQuit: false }),
    hasHubClient: () => true,
    getOrCreateHubClient: () => ({
      isRunning: async () => true,
      listApprovalRules: async () => {
        throw errFactory();
      },
      revokeApprovalRule: async () => {
        throw errFactory();
      }
    })
  });

  // 1) HubDaemonClientError 500 含敏感凭据：revoke 必 reject、保留类型/code/status、且内外全量脱敏
  warnLogs.length = 0;
  await assert.rejects(
    () =>
      mods.revokeSessionApprovalRuleOperation(
        makeLocalRuntimes(),
        { sessionId: "s-local", cwd: tmpDir, id: "r-local" },
        makeHubCtx(
          () =>
            new mods.HubDaemonClientError(
              "HTTP 500 sk-secret-token-123456 Bearer abcdef123456",
              "ECONTROLFAILED",
              500
            )
        )
      ),
    (err) => {
      assert.ok(err instanceof mods.HubDaemonClientError, "应保留 HubDaemonClientError 实例原型");
      assert.equal(err.code, "ECONTROLFAILED");
      assert.equal(err.status, 500);
      assert.equal(err.message.includes("sk-secret-token-123456"), false);
      assert.equal(err.message.includes("abcdef123456"), false);
      assert.ok(err.message.includes("[REDACTED]"));
      return true;
    }
  );
  assert.ok(
    warnLogs.some((line) => line.includes("revokeApprovalRule failed") && line.includes("[REDACTED]")),
    "revokeSessionApprovalRuleOperation 失败时必须输出脱敏 warn 日志"
  );
  assert.equal(
    warnLogs.some((line) => line.includes("sk-secret-token-123456") || line.includes("abcdef123456")),
    false,
    "warn 日志不得泄露明文密钥"
  );

  // 2) ETIMEDOUT 含秘钥：revoke 必 reject 并保留 code；list 降级返回本地规则并记录脱敏 warn
  warnLogs.length = 0;
  await assert.rejects(
    () =>
      mods.revokeSessionApprovalRuleOperation(
        makeLocalRuntimes(),
        { sessionId: "s-local", cwd: tmpDir, id: "r-local" },
        makeHubCtx(() =>
          Object.assign(new Error("connect ETIMEDOUT token=supersecret999"), { code: "ETIMEDOUT" })
        )
      ),
    (err) => {
      assert.equal(err.code, "ETIMEDOUT");
      assert.equal(err.message.includes("supersecret999"), false);
      return true;
    }
  );

  warnLogs.length = 0;
  const listedOnTimeout = await mods.listSessionApprovalRulesAsyncOperation(
    {
      runtimes: makeLocalRuntimes(),
      ...makeHubCtx(() =>
        Object.assign(new Error("list ETIMEDOUT sk-list-secret-987654"), { code: "ETIMEDOUT" })
      )
    },
    "s-local",
    tmpDir
  );
  assert.deepEqual(
    listedOnTimeout.map((r) => r.id),
    ["r-local"]
  );
  assert.ok(
    warnLogs.some((line) => line.includes("listApprovalRules failed") && line.includes("[REDACTED]")),
    "listSessionApprovalRulesAsyncOperation 对非缺失 Hub 错误必须输出脱敏 warn"
  );
  assert.equal(
    warnLogs.some((line) => line.includes("sk-list-secret-987654")),
    false
  );

  // 3) 404 / ECONNREFUSED / ENO_ACTIVE_HUB / ENOTRUNNING / cause.ENO_ACTIVE_HUB 预期未命中：不 reject 且不刷 warn
  const expectedMissingCases = [
    () => new mods.HubDaemonClientError("Not found", "ECONTROLFAILED", 404),
    () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    () => Object.assign(new Error("no hub"), { code: "ENO_ACTIVE_HUB" }),
    () => Object.assign(new Error("not running"), { code: "ENOTRUNNING" }),
    () =>
      Object.assign(new Error("wrapped missing hub"), {
        cause: Object.assign(new Error("inner"), { code: "ENO_ACTIVE_HUB" })
      })
  ];
  for (const errFactory of expectedMissingCases) {
    warnLogs.length = 0;
    const rev = await mods.revokeSessionApprovalRuleOperation(
      makeLocalRuntimes(),
      { sessionId: "s-local", cwd: tmpDir, id: "r-local" },
      makeHubCtx(errFactory)
    );
    assert.equal(rev.ok, true);
    assert.equal(rev.removed, 0);
    assert.deepEqual(
      rev.rules.map((r) => r.id),
      ["r-local"]
    );
    assert.equal(warnLogs.length, 0, "预期缺失 Hub/404 降级分支不应产生错误告警");
  }
});
