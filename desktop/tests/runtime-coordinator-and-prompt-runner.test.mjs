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
        sessionFileFromState: path.join(tmpDir, "s-1.jsonl")
      });
      createdBackends.push(b);
      return b;
    },
    repoRoot: tmpDir,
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
  assert.equal(ctx.sessionFiles.get("s-1"), path.join(tmpDir, "s-1.jsonl"));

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
  await mods.agentSendOperation(sendCtx, {
    sessionId: "s-run",
    cwd: tmpDir,
    message: "follow up",
    permissionMode: "auto",
    model: { provider: "anthropic", modelId: "claude-sonnet" },
    thinkingLevel: "high"
  });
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
