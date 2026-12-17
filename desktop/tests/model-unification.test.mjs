import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { createHubDaemonManager } from "../../src/hub-daemon.mjs";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { loadMainModule, repoRoot } from "./load-main.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");

const RETRYABLE_RM_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

async function removeDirWithRetry(dirPath) {
  if (!dirPath) return;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      if (err?.code === "ENOENT") return;
      if (!RETRYABLE_RM_CODES.has(err?.code) || attempt === 11) return;
      await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
    }
  }
}

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const buildCacheDir = fs.mkdtempSync(
  path.join(cacheBaseDir, `equaxis-model-unify-${process.pid}-`)
);
const mainExtraOutDir = path.join(buildCacheDir, "main");
const rendererOutFile = path.join(buildCacheDir, "renderer.mjs");

after(async () => {
  await removeDirWithRetry(buildCacheDir);
});

let compiledExtraPromise = null;
async function loadExtraModules() {
  if (!compiledExtraPromise) {
    compiledExtraPromise = (async () => {
      fs.mkdirSync(mainExtraOutDir, { recursive: true });
      await Promise.all([
        build({
          entryPoints: [
            path.join(desktopRoot, "src", "main", "pi-cli-args.ts"),
            path.join(desktopRoot, "src", "main", "hub-daemon-client.ts")
          ],
          outdir: mainExtraOutDir,
          outExtension: { ".js": ".mjs" },
          bundle: true,
          splitting: false,
          platform: "node",
          format: "esm",
          target: "node22",
          alias: getProtocolEsbuildAlias(repoRoot),
          external: ["electron", "ws", "@earendil-works/*", "fsevents"],
          logLevel: "silent"
        }),
        build({
          stdin: {
            contents: [
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
              'export { parseModelLabel, resolveEffectiveProjectDefault, resolveSyncedActiveModel } from "./src/renderer/lib/model-identity.ts";',
              'export { buildProjectModelOptions, describeProjectModelSetting } from "./src/renderer/components/settings/project-config-helpers.ts";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: rendererOutFile,
          bundle: true,
          splitting: false,
          platform: "browser",
          format: "esm",
          target: "es2022",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          external: [
            "react",
            "react/*",
            "react-dom",
            "react-dom/*",
            "lucide-react",
            "zustand",
            "zustand/*"
          ],
          plugins: [
            {
              name: "zustand-ssr-live-state",
              setup(buildApi) {
                buildApi.onResolve({ filter: /^zustand$/ }, (args) => {
                  if (args.namespace === "zustand-wrapper") {
                    return { path: "zustand", external: true };
                  }
                  return { path: "zustand", namespace: "zustand-wrapper" };
                });
                buildApi.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
                  contents: `
                    import { create as realCreate } from "zustand";
                    export * from "zustand";
                    export const create = (fn) => {
                      if (typeof fn !== "function") {
                        return (inner) => create(inner);
                      }
                      return realCreate((set, get, api) => {
                        api.getInitialState = () => api.getState();
                        return fn(set, get, api);
                      });
                    };
                  `,
                  loader: "js"
                }));
              }
            }
          ],
          logLevel: "silent"
        })
      ]);

      const [piArgsMod, hubClientMod, rendererMod] = await Promise.all([
        import(pathToFileURL(path.join(mainExtraOutDir, "pi-cli-args.mjs")).href),
        import(pathToFileURL(path.join(mainExtraOutDir, "hub-daemon-client.mjs")).href),
        import(pathToFileURL(rendererOutFile).href)
      ]);
      return { piArgsMod, hubClientMod, rendererMod };
    })();
  }
  return await compiledExtraPromise;
}

function makeTempDir(t, prefix = "equaxis-model-unify-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await removeDirWithRetry(dir);
  });
  return dir;
}

test("buildPiRpcCliArgs 透传模型与思考等级、默认激活检索工具并避免重复参数", async () => {
  const { piArgsMod } = await loadExtraModules();
  const { buildPiRpcCliArgs } = piArgsMod;

  const args = buildPiRpcCliArgs({
    sessionId: "sess-cli-1",
    cwd: desktopRoot,
    permissionMode: "default",
    model: { provider: "magpie", modelId: "auto/glm-5.3-flash" },
    thinkingLevel: "xhigh"
  });
  assert.deepEqual(args, [
    "--no-banner",
    "--session-id",
    "sess-cli-1",
    "--provider",
    "magpie",
    "--model",
    "auto/glm-5.3-flash",
    "--thinking",
    "xhigh",
    "--tools",
    "+grep,+find,+ls",
    "--no-skills"
  ]);

  const deduped = buildPiRpcCliArgs({
    sessionId: "sess-cli-2",
    cwd: desktopRoot,
    permissionMode: "default",
    args: ["--provider", "custom", "--model", "custom/m1", "--thinking", "low", "--tools", "read,bash", "--no-skills"],
    model: { provider: "magpie", modelId: "auto/glm-5.3-flash" },
    thinkingLevel: "xhigh"
  });
  assert.equal(deduped.filter((item) => item === "--provider").length, 1);
  assert.equal(deduped.filter((item) => item === "--thinking").length, 1);
  assert.equal(deduped.filter((item) => item === "--tools").length, 1);
  assert.equal(deduped.filter((item) => item === "--no-skills").length, 1);
  assert.equal(deduped[deduped.indexOf("--provider") + 1], "custom");
  assert.equal(deduped[deduped.indexOf("--tools") + 1], "read,bash");
});

test("HubDaemonBackend 与控制面联调同步模型/思考等级/压缩，并验证老版 404 回退与缺失会话拒绝回退", async (t) => {
  const { hubClientMod } = await loadExtraModules();
  const { HubDaemonBackend, HubDaemonClient } = hubClientMod;

  const stateDir = makeTempDir(t, "equaxis-hub-be-");
  const workDir = path.join(stateDir, "work");
  fs.mkdirSync(workDir, { recursive: true });

  let lastInstance = null;
  const manager = createHubDaemonManager({
    stateDir,
    port: 0,
    sessionBackendFactory: async (ctx) => {
      const listeners = new Set();
      let alive = false;
      const rec = {
        setModelCalls: [],
        thinkingCalls: [],
        compactCalls: [],
        emit(ev) {
          for (const cb of [...listeners]) cb({ sessionId: ctx.sessionId, ...ev });
        }
      };
      lastInstance = rec;
      return {
        async start() {
          alive = true;
        },
        async stop() {
          alive = false;
        },
        isAlive: () => alive,
        onEvent(cb) {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        async prompt() {
          return { disposition: "started" };
        },
        async abort() {
          rec.emit({ type: "status", isRunning: false });
        },
        async setMode() {
          // 无需持久化模式
        },
        async setModel(provider, modelId) {
          rec.setModelCalls.push({ provider, modelId });
          return { provider, id: modelId };
        },
        async setThinkingLevel(level) {
          rec.thinkingCalls.push(level);
        },
        async compact(customInstructions) {
          rec.compactCalls.push(customInstructions ?? null);
          return { compacted: true };
        },
        getPendingApprovals: () => [],
        getState: () => ({ sessionId: ctx.sessionId, isRunning: false })
      };
    }
  });
  t.after(async () => {
    await manager.stop().catch((err) => {
      void err;
    });
  });

  const started = await manager.startDetached({ inProcess: true });
  const token = manager.readToken();
  const client = new HubDaemonClient({
    stateDir,
    host: "127.0.0.1",
    port: started.port,
    token,
    autoStart: false
  });
  const backend = new HubDaemonBackend({ client, pollIntervalMs: 30, terminateRemoteOnStop: true });
  t.after(async () => {
    await backend.stop({ terminateRemote: true }).catch((err) => {
      void err;
    });
  });

  await backend.start({
    sessionId: "sess-hub-unify",
    cwd: workDir,
    permissionMode: "default",
    model: { provider: "magpie", modelId: "auto/deepseek-v4.1-flash" },
    thinkingLevel: "medium"
  });

  const switched = await backend.setModel("magpie", "auto/glm-5.3-flash");
  assert.deepEqual(switched, { provider: "magpie", id: "auto/glm-5.3-flash" });
  assert.deepEqual(lastInstance.setModelCalls, [{ provider: "magpie", modelId: "auto/glm-5.3-flash" }]);

  await backend.setThinkingLevel("xhigh");
  assert.deepEqual(lastInstance.thinkingCalls, ["xhigh"]);

  const compactRes = await backend.compact("保留核心模型上下文");
  assert.deepEqual(compactRes, { compacted: true });
  assert.deepEqual(lastInstance.compactCalls, ["保留核心模型上下文"]);

  // 远端下发带斜杠的 message_start 后 pollOnce 自动校准 getState().model
  lastInstance.emit({
    type: "message_start",
    messageId: "m-calib",
    modelLabel: "magpie/auto/deepseek-v4.1-flash"
  });
  await backend.pollOnce();
  const stateAfterEvent = await backend.getState();
  assert.deepEqual(stateAfterEvent.model, {
    provider: "magpie",
    id: "auto/deepseek-v4.1-flash"
  });
  assert.equal(stateAfterEvent.thinkingLevel, "xhigh");

  // 模拟老版 Hub（无 /sessions/model 路由）与真实 404 ESESSIONNOTFOUND 的区分
  let mockMode = "legacy-route";
  let currentMockModel = { provider: "openai", modelId: "gpt-4.1" };
  let ensureCalls = 0;
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const urlPath = (req.url || "/").split("?")[0];
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      res.setHeader("Content-Type", "application/json");
      if (urlPath === "/attach" || urlPath === "/detach") {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (urlPath === "/sessions/events") {
        res.end(
          JSON.stringify({ ok: true, events: [], latestCursor: 1, oldestCursor: 1, gap: false, hasMore: false })
        );
        return;
      }
      if (urlPath === "/sessions") {
        res.end(JSON.stringify({ ok: true, sessions: [] }));
        return;
      }
      if (urlPath === "/sessions/ensure") {
        ensureCalls += 1;
        if (body.model?.provider && body.model?.modelId) {
          currentMockModel = { provider: body.model.provider, modelId: body.model.modelId };
        }
        res.end(
          JSON.stringify({
            ok: true,
            reused: ensureCalls > 1,
            created: ensureCalls === 1,
            latestCursor: 1,
            session: {
              sessionId: body.sessionId,
              cwd: body.cwd,
              status: "idle",
              isRunning: false,
              startedAt: new Date().toISOString(),
              elapsedMs: 0,
              lastCursor: 1,
              pendingApprovals: [],
              pendingApprovalCount: 0,
              detached: false,
              model: currentMockModel
            }
          })
        );
        return;
      }
      if (urlPath === "/sessions/model") {
        res.statusCode = 404;
        if (mockMode === "legacy-route") {
          res.end(JSON.stringify({ ok: false, code: "ENOTFOUND", error: "Route not found" }));
        } else {
          res.end(
            JSON.stringify({
              ok: false,
              code: "ESESSIONNOTFOUND",
              error: "Managed session not found: sess-legacy"
            })
          );
        }
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: "Route not found" }));
    });
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        mockServer.close(() => resolve());
      })
  );
  const mockAddr = mockServer.address();
  const legacyClient = new HubDaemonClient({
    stateDir: makeTempDir(t, "equaxis-legacy-hub-"),
    host: "127.0.0.1",
    port: mockAddr.port,
    token: "legacy-token",
    autoStart: false
  });
  const legacyBackend = new HubDaemonBackend({ client: legacyClient, pollIntervalMs: 500 });
  t.after(async () => {
    await legacyBackend.detach().catch((err) => {
      void err;
    });
  });

  await legacyBackend.start({
    sessionId: "sess-legacy",
    cwd: workDir,
    permissionMode: "default"
  });
  const fallbackSwitched = await legacyBackend.setModel("magpie", "auto/glm-5.3-flash");
  assert.deepEqual(fallbackSwitched, { provider: "magpie", id: "auto/glm-5.3-flash" });
  assert.equal(ensureCalls, 2);

  mockMode = "missing-session";
  await assert.rejects(
    () => legacyBackend.setModel("anthropic", "claude-sonnet-4-5"),
    /Managed session not found/
  );
  assert.equal(ensureCalls, 2);
});

test("AgentBridge 与 prompt-runner 拒绝存活但不支持热切后端的静默假成功", async (t) => {
  let prompts = 0;
  const [{ AgentBridge }, { EquaxisServices }, { NativeClient }] = await Promise.all([
    loadMainModule("agent-bridge"),
    loadMainModule("equaxis-services"),
    loadMainModule("native-client")
  ]);

  const tempDir = makeTempDir(t, "equaxis-bridge-nosup-");
  const policiesFile = path.join(tempDir, "connector-policies.json");
  fs.writeFileSync(policiesFile, "{}", "utf8");

  const startedModels = [];
  const nativeClient = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(os.tmpdir(), "nonexistent-native.exe")
  });
  const bridge = new AgentBridge({
    repoRoot,
    nativeClient,
    services: new EquaxisServices({ repoRoot }),
    connectorPoliciesFile: policiesFile,
    mcpServersFile: path.join(tempDir, "mcp-servers.json"),
    hooksGlobalFile: path.join(tempDir, "hooks.json"),
    userSkillsDir: path.join(tempDir, "skills"),
    backendFactory: () => {
      const listeners = new Set();
      return {
        kind: "acp",
        async start(opts) {
          startedModels.push(opts.model ?? null);
        },
        async stop() {
          // 测试用空停止
        },
        isAlive: () => true,
        async prompt() {
          prompts++;
          for (const fn of listeners) fn({ sessionId: "sess-nosup", type: "agent_end" });
          for (const fn of listeners) fn({ sessionId: "sess-nosup", type: "status", isRunning: false });
          return { disposition: "started" };
        },
        async abort() {
          // 测试用空终止
        },
        async getState() {
          return { isRunning: false };
        },
        onEvent(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        }
      };
    }
  });
  t.after(async () => {
    await bridge.dispose();
    await nativeClient.dispose();
  });

  const events = [];
  const off = bridge.onAgentEvent((ev) => events.push(ev));
  t.after(off);

  // 1. 尚无活跃进程时允许暂存，首次发送时透传到 backend.start(options.model)
  await bridge.agentSetModel({
    sessionId: "sess-nosup",
    provider: "magpie",
    modelId: "auto/deepseek-v4.1-flash"
  });
  await bridge.agentSend({
    sessionId: "sess-nosup",
    cwd: tempDir,
    message: "hello",
    permissionMode: "default"
  });
  assert.deepEqual(startedModels, [{ provider: "magpie", modelId: "auto/deepseek-v4.1-flash" }]);

  // 2. 运行中且不支持 setModel / setThinkingLevel 时必须显式抛错，不能静默假成功
  await assert.rejects(
    () =>
      bridge.agentSetModel({
        sessionId: "sess-nosup",
        provider: "magpie",
        modelId: "auto/glm-5.3-flash"
      }),
    /不支持会话内热切换模型/
  );
  await assert.rejects(
    () => bridge.agentSetThinkingLevel({ sessionId: "sess-nosup", level: "xhigh" }),
    /不支持会话内热切换思考深度/
  );

  // 3. 模型切换失败必须在原后端收到正文前中止。
  await assert.rejects(bridge.agentSend({
    sessionId: "sess-nosup",
    cwd: tempDir,
    message: "switch via send",
    permissionMode: "default",
    model: { provider: "magpie", modelId: "auto/glm-5.3-flash" },
    thinkingLevel: "xhigh"
  }), /Model switch unavailable.*not sent/);
  assert.equal(prompts, 1);
  await bridge.agentSend({
    sessionId: "sess-nosup", cwd: tempDir, message: "same model", permissionMode: "default", thinkingLevel: "xhigh"
  });
  const warnNotices = events.filter((ev) => ev.type === "system_notice" && ev.level === "warn");
  assert.equal(warnNotices.length, 2);
  assert.match(warnNotices[0].message, /does not support live model switch/i);
  assert.match(warnNotices[1].message, /does not support live thinking level switch/i);
});

test("projects-service.getProjectConfig 全局默认模型继承三态验证", async (t) => {
  const { getProjectConfig } = await loadMainModule("projects-service");
  const iso = withIsolatedHome(t, "equaxis-proj-inherit-");

  const globalSettingsFile = path.join(iso.piAgentDir, "settings.json");
  const emptyProjDir = path.join(iso.root, "empty-proj");
  const customProjDir = path.join(iso.root, "custom-proj");
  fs.mkdirSync(emptyProjDir, { recursive: true });
  fs.mkdirSync(path.join(customProjDir, ".pi"), { recursive: true });

  // 1. 无全局且无项目 -> none
  const noneCfg = await getProjectConfig({
    projectPath: emptyProjDir,
    repoRoot,
    availableModels: []
  });
  assert.equal(noneCfg.defaultProvider, "");
  assert.equal(noneCfg.defaultModel, "");
  assert.equal(noneCfg.effectiveDefaultProvider, "");
  assert.equal(noneCfg.effectiveDefaultModel, "");
  assert.equal(noneCfg.effectiveDefaultSource, "none");

  // 2. 写入全局默认模型后，空项目保持无项目覆盖但有效继承全局
  fs.writeFileSync(
    globalSettingsFile,
    JSON.stringify({ defaultProvider: "magpie", defaultModel: "auto/glm-5.3-flash" }),
    "utf8"
  );
  const globalInheritedCfg = await getProjectConfig({
    projectPath: emptyProjDir,
    repoRoot,
    availableModels: []
  });
  assert.equal(globalInheritedCfg.defaultProvider, "");
  assert.equal(globalInheritedCfg.defaultModel, "");
  assert.equal(globalInheritedCfg.effectiveDefaultProvider, "magpie");
  assert.equal(globalInheritedCfg.effectiveDefaultModel, "auto/glm-5.3-flash");
  assert.equal(globalInheritedCfg.effectiveDefaultSource, "global");

  // 3. 项目显式配置 .pi/settings.json 时优先项目自身
  fs.writeFileSync(
    path.join(customProjDir, ".pi", "settings.json"),
    JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-5" }),
    "utf8"
  );
  const projectOverrideCfg = await getProjectConfig({
    projectPath: customProjDir,
    repoRoot,
    availableModels: []
  });
  assert.equal(projectOverrideCfg.defaultProvider, "anthropic");
  assert.equal(projectOverrideCfg.defaultModel, "claude-sonnet-4-5");
  assert.equal(projectOverrideCfg.effectiveDefaultProvider, "anthropic");
  assert.equal(projectOverrideCfg.effectiveDefaultModel, "claude-sonnet-4-5");
  assert.equal(projectOverrideCfg.effectiveDefaultSource, "project");
});

test("前端模型识别、项目设置继承展示、switchWorkspace 与 message_start 底栏校准", async () => {
  const { rendererMod } = await loadExtraModules();
  const {
    useDesktopStore,
    parseModelLabel,
    buildProjectModelOptions,
    describeProjectModelSetting
  } = rendererMod;

  // 1. 按首个 `/` 解析带路由斜杠模型 ID
  assert.deepEqual(parseModelLabel("magpie/auto/glm-5.3-flash"), {
    provider: "magpie",
    id: "auto/glm-5.3-flash"
  });
  assert.equal(parseModelLabel("invalid-label"), null);

  // 2. 项目设置页文案显式展示继承全局默认模型
  const mockProjCfg = {
    projectPath: "D:\\work\\empty-proj",
    exists: true,
    equaxisConfigPath: "D:\\work\\empty-proj\\.pi\\equaxis.json",
    piSettingsPath: "D:\\work\\empty-proj\\.pi\\settings.json",
    hasEquaxisConfig: false,
    hasPiSettings: false,
    instructions: "",
    defaultProvider: "",
    defaultModel: "",
    effectiveDefaultProvider: "magpie",
    effectiveDefaultModel: "auto/glm-5.3-flash",
    effectiveDefaultSource: "global",
    defaultPermissionMode: "",
    runtimeProfile: "default",
    reliabilityMode: "standard",
    worktreeEnabled: false,
    worktreeLocation: "repo",
    env: [],
    availableModels: [{ provider: "magpie", id: "auto/glm-5.3-flash", name: "GLM-5.3-Flash" }]
  };
  const opts = buildProjectModelOptions(mockProjCfg, "", true);
  assert.equal(opts[0].value, "");
  assert.match(opts[0].label, /跟随全局默认 \(magpie \/ auto\/glm-5\.3-flash\)/);
  assert.match(
    describeProjectModelSetting(mockProjCfg, "", true),
    /当前继承全局默认 \(magpie \/ auto\/glm-5\.3-flash\)/
  );

  // 3. switchWorkspace 与 message_start 对底栏 activeModel 校准
  const prevWindow = globalThis.window;
  globalThis.window = {
    equaxis: {
      switchWorkspace: async ({ cwd }) => ({ ok: true, cwd }),
      projectConfigGet: async () => mockProjCfg,
      modelsList: async () => mockProjCfg.availableModels,
      projectsList: async () => [],
      fsTree: async () => [],
      gitStatus: async () => null,
      gitDiff: async () => ({ cwd: "", files: [], added: 0, removed: 0, elapsedMs: 1 }),
      gitWorktrees: async () => [],
      commandsList: async () => [],
      previewState: async () => null,
      sessionsList: async () => [],
      scheduledList: async () => [],
      harnessSnapshot: async () => null,
      memoryStats: async () => null,
      memoryGraph: async () => null,
      approvalsList: async () => [],
      companionOverview: async () => null
    }
  };

  try {
    useDesktopStore.setState({
      cwd: "D:\\work\\other",
      activeSessionId: "sess-ui-calib",
      activeModel: { provider: "openai", id: "gpt-4.1" },
      projectDefaultModel: null,
      messagesBySession: {},
      sessions: [{ id: "sess-ui-calib", cwd: "D:\\work\\empty-proj", isRunning: false }]
    });

    await useDesktopStore.getState().switchWorkspace("D:\\work\\empty-proj");
    assert.deepEqual(useDesktopStore.getState().projectDefaultModel, {
      provider: "magpie",
      id: "auto/glm-5.3-flash"
    });
    assert.deepEqual(useDesktopStore.getState().activeModel, {
      provider: "magpie",
      id: "auto/glm-5.3-flash"
    });

    // 切入该项目中的某条活跃会话后验证 message_start 校准逻辑
    useDesktopStore.setState({ activeSessionId: "sess-ui-calib" });

    // 非活跃会话的 message_start 不应更改当前活跃底栏模型
    useDesktopStore.getState().handleAgentEvent({
      sessionId: "sess-background",
      type: "message_start",
      messageId: "m-bg",
      modelLabel: "anthropic/claude-opus-4"
    });
    assert.deepEqual(useDesktopStore.getState().activeModel, {
      provider: "magpie",
      id: "auto/glm-5.3-flash"
    });

    // 活跃会话收到真实执行模型的 message_start 时，底栏立刻校准
    useDesktopStore.getState().handleAgentEvent({
      sessionId: "sess-ui-calib",
      type: "message_start",
      messageId: "m-real",
      modelLabel: "magpie/auto/deepseek-v4.1-flash"
    });
    assert.deepEqual(useDesktopStore.getState().activeModel, {
      provider: "magpie",
      id: "auto/deepseek-v4.1-flash"
    });
  } finally {
    globalThis.window = prevWindow;
  }
});
