import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import util from "node:util";
import { build } from "esbuild";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { desktopRoot, loadMainModule, repoRoot } from "./load-main.mjs";

const { DesktopRuntime } = await loadMainModule("desktop-runtime");

const EXPECTED_DOMAINS = [
  "system",
  "fs",
  "git",
  "pty",
  "session",
  "governance",
  "preview",
  "settings",
  "models",
  "projects",
  "browser",
  "tasks",
  "swarm",
  "pa"
];

const ELECTRON_LOCAL_CHANNELS = [
  "equaxis:mascotGesture",
  "equaxis:mascotRemark",
  "equaxis:resetMascotPosition",
  "equaxis:windowAction",
  "equaxis:windowOpenSession",
  "equaxis:windowSetScope",
  "equaxis:windowList",
  "equaxis:quickEntryStatus",
  "equaxis:quickEntryDetect",
  "equaxis:openExternal",
  "equaxis:openPath",
  "equaxis:systemFlashAttention",
  "equaxis:systemReload",
  "equaxis:clipboardReadText",
  "equaxis:clipboardWriteText",
  "equaxis:registerMcpSandboxDoc"
];

const NON_RPC_API_MEMBERS = [
  "mascotGesture",
  "mascotRemark",
  "resetMascotPosition",
  "isElectron",
  "platform",
  "onPtyData",
  "onPtyExit",
  "onAgentEvent",
  "onPreviewEvent",
  "onPaEvent",
  "onAppAction",
  "onDeepLink",
  "windowOpenSession",
  "windowSetScope",
  "windowList",
  "quickEntryStatus",
  "quickEntryDetect",
  "windowAction",
  "getZoomFactor",
  "setZoomFactor",
  "openExternal",
  "openPath",
  "getPathForFile",
  "systemFlashAttention",
  "systemReload",
  "clipboardReadText",
  "clipboardWriteText",
  "registerMcpSandboxDoc"
];

const rpcCacheRoot = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(rpcCacheRoot, { recursive: true });
const tmpBuildDir = fs.mkdtempSync(path.join(rpcCacheRoot, `equaxis-rpc-registry-${process.pid}-`));
process.on("exit", () => {
  try {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true });
  } catch {
    // 清理临时编译目录失败时忽略
  }
});

function createElectronMockPlugin(globalKey, format) {
  return {
    name: `mock-electron-${globalKey}`,
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^electron$/ }, () => ({
        path: "electron",
        namespace: "mock-electron"
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "mock-electron" }, () => {
        if (format === "cjs") {
          return {
            contents: `module.exports = globalThis[${JSON.stringify(globalKey)}];`,
            loader: "js"
          };
        }
        return {
          contents: `
            const target = () => globalThis[${JSON.stringify(globalKey)}];
            export const app = new Proxy({}, { get: (_t, k) => target().app?.[k] });
            export const BrowserWindow = new Proxy(function () {}, { get: (_t, k) => target().BrowserWindow?.[k] });
            export const dialog = new Proxy({}, { get: (_t, k) => target().dialog?.[k] });
            export const globalShortcut = new Proxy({}, { get: (_t, k) => target().globalShortcut?.[k] });
            export const ipcMain = new Proxy({}, { get: (_t, k) => target().ipcMain?.[k] });
            export const Menu = new Proxy({}, { get: (_t, k) => target().Menu?.[k] });
            export const nativeImage = new Proxy({}, { get: (_t, k) => target().nativeImage?.[k] });
            export const nativeTheme = new Proxy({}, { get: (_t, k) => target().nativeTheme?.[k] });
            export const Notification = new Proxy(function () {}, { get: (_t, k) => target().Notification?.[k] });
            export const powerSaveBlocker = new Proxy({}, { get: (_t, k) => target().powerSaveBlocker?.[k] });
            export const protocol = new Proxy({}, { get: (_t, k) => target().protocol?.[k] });
            export const session = new Proxy({}, { get: (_t, k) => target().session?.[k] });
            export const shell = new Proxy({}, { get: (_t, k) => target().shell?.[k] });
            export const Tray = new Proxy(function () {}, { get: (_t, k) => target().Tray?.[k] });
          `,
          loader: "js"
        };
      });
    }
  };
}

async function compileTestArtifacts() {
  const registryOut = path.join(tmpBuildDir, "registry.mjs");
  const mainIndexOut = path.join(tmpBuildDir, "main-index.mjs");
  const preloadOut = path.join(tmpBuildDir, "preload-index.cjs");
  const clientOut = path.join(tmpBuildDir, "renderer-client.mjs");

  await Promise.all([
    build({
      entryPoints: [path.join(desktopRoot, "src", "shared", "rpc", "registry.ts")],
      outfile: registryOut,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      logLevel: "silent"
    }),
    build({
      entryPoints: [path.join(desktopRoot, "src", "main", "index.ts")],
      outfile: mainIndexOut,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      alias: getProtocolEsbuildAlias(repoRoot),
      external: ["ws", "@earendil-works/*", "fsevents"],
      plugins: [createElectronMockPlugin("__EQUAXIS_TEST_MAIN_ELECTRON__", "esm")],
      logLevel: "silent"
    }),
    build({
      entryPoints: [path.join(desktopRoot, "src", "preload", "index.ts")],
      outfile: preloadOut,
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      plugins: [createElectronMockPlugin("__EQUAXIS_TEST_PRELOAD_ELECTRON__", "cjs")],
      logLevel: "silent"
    }),
    build({
      entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "client.ts")],
      outfile: clientOut,
      bundle: true,
      platform: "neutral",
      format: "esm",
      target: "es2022",
      tsconfig: path.join(desktopRoot, "tsconfig.json"),
      logLevel: "silent"
    })
  ]);

  const registry = await import(pathToFileURL(registryOut).href);
  return { registry, mainIndexOut, preloadOut, clientOut };
}

const { registry, mainIndexOut, preloadOut, clientOut } = await compileTestArtifacts();
const { DESKTOP_RPC_DOMAINS, DESKTOP_RPC_METHODS, isDesktopRpcMethod } = registry;

test("单源 RPC 注册表分域聚合完整、无重复且运行期校验准确", () => {
  assert.deepEqual(Object.keys(DESKTOP_RPC_DOMAINS), EXPECTED_DOMAINS);

  const flattened = [];
  for (const domain of EXPECTED_DOMAINS) {
    const methods = DESKTOP_RPC_DOMAINS[domain];
    assert.ok(Array.isArray(methods) && methods.length > 0, `领域 ${domain} 方法列表不能为空`);
    assert.equal(
      new Set(methods).size,
      methods.length,
      `领域 ${domain} 内部存在重复 RPC 方法`
    );
    flattened.push(...methods);
  }

  assert.deepEqual([...DESKTOP_RPC_METHODS], flattened);
  assert.equal(
    new Set(DESKTOP_RPC_METHODS).size,
    DESKTOP_RPC_METHODS.length,
    "DESKTOP_RPC_METHODS 跨领域存在重复方法名"
  );
  assert.ok(DESKTOP_RPC_METHODS.includes("switchWorkspace"), "必须包含 switchWorkspace");

  for (const method of DESKTOP_RPC_METHODS) {
    assert.equal(isDesktopRpcMethod(method), true, `合法方法 ${method} 应通过校验`);
  }

  const invalidCandidates = [
    "",
    "unknownRpc",
    "__proto__",
    "constructor",
    "toString",
    "valueOf",
    "hasOwnProperty",
    null,
    undefined,
    123,
    {},
    ...NON_RPC_API_MEMBERS
  ];
  for (const invalid of invalidCandidates) {
    assert.equal(
      isDesktopRpcMethod(invalid),
      false,
      `非 RPC 名称 ${String(invalid)} 不应被识别为合法 RPC 方法`
    );
  }
});

test("DesktopRuntime 路由处理器表与 DESKTOP_RPC_METHODS 1:1 匹配且未知方法拒绝对齐", async (t) => {
  const tempStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-rpc-rt-"));
  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: repoRoot,
    uiStateFile: path.join(tempStateDir, "ui-state.json"),
    schedulesFile: path.join(tempStateDir, "schedules.json"),
    connectorPoliciesFile: path.join(tempStateDir, "connector-policies.json"),
    settingsFile: path.join(tempStateDir, "settings.json"),
    mcpServersFile: path.join(tempStateDir, "mcp-servers.json"),
    userSkillsDir: path.join(tempStateDir, "skills"),
    projectsFile: path.join(tempStateDir, "projects.json"),
    scratchSessionsDir: path.join(tempStateDir, "scratch-sessions"),
    autoStartScheduleRunner: false
  });
  t.after(async () => {
    await runtime.dispose();
    fs.rmSync(tempStateDir, { recursive: true, force: true });
  });

  // 校验 DesktopRuntime 内部强类型处理器映射表与 DESKTOP_RPC_METHODS 1:1 精确对齐
  const handlerKeys = Object.keys(runtime.rpcHandlers);
  assert.deepEqual([...handlerKeys].sort(), [...DESKTOP_RPC_METHODS].sort());
  for (const method of DESKTOP_RPC_METHODS) {
    assert.equal(typeof runtime.rpcHandlers[method], "function");
  }

  // 跨领域真实路由抽样验证
  const bootstrap = await runtime.invokeRpc("getBootstrap", undefined);
  assert.equal(bootstrap.defaultCwd, repoRoot);

  const switched = await runtime.invokeRpc("switchWorkspace", { cwd: repoRoot });
  assert.deepEqual(switched, { ok: true, cwd: path.resolve(repoRoot) });

  const settings = await runtime.invokeRpc("settingsGet", undefined);
  assert.equal(settings.version, 1);

  const policies = await runtime.invokeRpc("connectorPoliciesGet", undefined);
  assert.equal(typeof policies, "object");

  const browserStatus = await runtime.invokeRpc("browserStatus", undefined);
  assert.equal(typeof browserStatus.running, "boolean");

  // 未知方法与原型链保留字均严格抛出 Unknown RPC method
  for (const badMethod of [
    "nonExistentRpc",
    "",
    "toString",
    "constructor",
    "__proto__",
    "windowAction"
  ]) {
    await assert.rejects(
      () => runtime.invokeRpc(badMethod, {}),
      (err) => err instanceof Error && err.message === `Unknown RPC method: ${badMethod}`
    );
  }
});

test("main/index.ts registerIpcHandlers 注册通道与 DESKTOP_RPC_METHODS 1:1 一致", async (t) => {
  const prevSkip = process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT;
  const prevElectron = globalThis.__EQUAXIS_TEST_MAIN_ELECTRON__;
  process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT = "1";

  const registeredHandlers = new Map();
  globalThis.__EQUAXIS_TEST_MAIN_ELECTRON__ = {
    ipcMain: {
      handle(channel, listener) {
        registeredHandlers.set(channel, listener);
      }
    },
    shell: { openExternal: async () => {}, openPath: async () => "", showItemInFolder: () => {} }
  };

  t.after(() => {
    if (prevSkip === undefined) delete process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT;
    else process.env.EQUAXIS_MAIN_SKIP_AUTOBOOT = prevSkip;
    if (prevElectron === undefined) delete globalThis.__EQUAXIS_TEST_MAIN_ELECTRON__;
    else globalThis.__EQUAXIS_TEST_MAIN_ELECTRON__ = prevElectron;
  });

  const mainModule = await import(pathToFileURL(mainIndexOut).href);
  const invocations = [];
  const fakeRuntime = {
    async invokeRpc(method, params) {
      invocations.push({ method, params });
      return { handledMethod: method, params };
    },
    async settingsGet() {
      return { cowork: { artifactsDir: "" } };
    },
    getAuthorizedWorkspaceRoots() {
      return [];
    },
    defaultCwd: repoRoot
  };

  const trustedFrame = { url: "equaxis://app/index.html" };
  let activeMainWindow = { isDestroyed: () => false, webContents: { mainFrame: trustedFrame } };
  mainModule.registerIpcHandlers(fakeRuntime, () => activeMainWindow);

  const expectedChannels = new Set([
    ...DESKTOP_RPC_METHODS.map((m) => `equaxis:${m}`),
    ...ELECTRON_LOCAL_CHANNELS
  ]);
  assert.deepEqual([...registeredHandlers.keys()].sort(), [...expectedChannels].sort());

  // 逐个验证可信主源 senderFrame 调用所有注册通道均可正确路由回 runtime.invokeRpc
  const trustedEvent = { sender: activeMainWindow.webContents, senderFrame: trustedFrame };
  for (const method of DESKTOP_RPC_METHODS) {
    const handler = registeredHandlers.get(`equaxis:${method}`);
    assert.equal(typeof handler, "function");
    const sampleParams = { sampleFor: method };
    const result = await handler(trustedEvent, sampleParams);
    assert.deepEqual(result, { handledMethod: method, params: sampleParams });
  }
  assert.equal(invocations.length, DESKTOP_RPC_METHODS.length);
  assert.deepEqual(await registeredHandlers.get("equaxis:quickEntryStatus")(trustedEvent), { state: "unsupported" });
  assert.equal(await registeredHandlers.get("equaxis:quickEntryDetect")(trustedEvent), null);

  // M13-5: 伪造跨源 / 预览源 / MCP 沙箱 / 空 senderFrame / 子帧调用 equaxis:fsWrite 必须被拒绝
  const fsWriteHandler = registeredHandlers.get("equaxis:fsWrite");
  for (const badEvent of [
    {},
    { senderFrame: null },
    { senderFrame: { url: "https://evil.test/" } },
    { senderFrame: { url: "http://127.0.0.1:9999/preview" } },
    { senderFrame: { url: "equaxis-sandbox://doc/1" } }
  ]) {
    await assert.rejects(() => fsWriteHandler(badEvent, { path: "evil.txt", content: "x" }), /Untrusted IPC sender blocked/);
    for (const name of ["equaxis:quickEntryStatus", "equaxis:quickEntryDetect"]) {
      await assert.rejects(() => registeredHandlers.get(name)(badEvent), /Untrusted IPC sender blocked/);
    }
  }

  // 无活跃托管窗口时 Fail-Closed 拦截
  activeMainWindow = null;
  await assert.rejects(
    () => fsWriteHandler(trustedEvent, { path: "evil.txt", content: "x" }),
    /Untrusted IPC sender blocked: no active managed window/
  );
});

test("preload/index.ts CJS 打包产物与 DESKTOP_RPC_METHODS 一致且兼容 Electron contextBridge", async (t) => {
  const prevElectron = globalThis.__EQUAXIS_TEST_PRELOAD_ELECTRON__;
  const invokeCalls = [];
  const listenerMap = new Map();
  let exposedKey = null;
  let exposedApi = null;

  let mockZoomFactor = 1;
  globalThis.__EQUAXIS_TEST_PRELOAD_ELECTRON__ = {
    contextBridge: {
      exposeInMainWorld(key, api) {
        exposedKey = key;
        exposedApi = api;
      }
    },
    ipcRenderer: {
      async invoke(channel, ...args) {
        invokeCalls.push({ channel, args });
        return { channel, args };
      },
      on(channel, listener) {
        if (!listenerMap.has(channel)) listenerMap.set(channel, new Set());
        listenerMap.get(channel).add(listener);
      },
      removeListener(channel, listener) {
        listenerMap.get(channel)?.delete(listener);
      }
    },
    webFrame: {
      getZoomFactor() {
        return mockZoomFactor;
      },
      setZoomFactor(factor) {
        mockZoomFactor = factor;
      }
    },
    webUtils: {
      getPathForFile(file) {
        return file?.mockPath ?? "";
      }
    }
  };

  t.after(() => {
    if (prevElectron === undefined) delete globalThis.__EQUAXIS_TEST_PRELOAD_ELECTRON__;
    else globalThis.__EQUAXIS_TEST_PRELOAD_ELECTRON__ = prevElectron;
  });

  const require = createRequire(import.meta.url);
  delete require.cache[preloadOut];
  require(preloadOut);

  assert.equal(exposedKey, "equaxis");
  assert.ok(exposedApi && typeof exposedApi === "object");
  assert.equal(util.types.isProxy(exposedApi), false, "contextBridge 暴露对象不能是 Proxy");
  assert.equal(Object.getPrototypeOf(exposedApi), Object.prototype);
  assert.equal(exposedApi.isElectron, true);
  assert.equal(exposedApi.platform, process.platform);

  // 验证自有可枚举属性与全量 RPC + 事件/本地方法一致
  const expectedOwnKeys = new Set([...DESKTOP_RPC_METHODS, ...NON_RPC_API_MEMBERS]);
  assert.deepEqual(Object.keys(exposedApi).sort(), [...expectedOwnKeys].sort());

  // 无参调用不附带多余 undefined 参数
  await exposedApi.getBootstrap();
  assert.deepEqual(invokeCalls[0], { channel: "equaxis:getBootstrap", args: [] });

  // 有参调用原样透传参数
  for (const method of DESKTOP_RPC_METHODS) {
    assert.equal(Object.hasOwn(exposedApi, method), true);
    assert.equal(typeof exposedApi[method], "function");
    const payload = { probe: method };
    const res = await exposedApi[method](payload);
    assert.deepEqual(res, { channel: `equaxis:${method}`, args: [payload] });
  }

  // 验证事件订阅/退订及本地方法
  const receivedEvents = [];
  const unsub = exposedApi.onPtyData((ev) => receivedEvents.push(ev));
  assert.equal(listenerMap.get("equaxis:event:pty.data")?.size, 1);
  for (const fn of listenerMap.get("equaxis:event:pty.data")) {
    fn({}, { id: "pty-1", dataBase64: "YQ==" });
  }
  assert.deepEqual(receivedEvents, [{ id: "pty-1", dataBase64: "YQ==" }]);
  unsub();
  assert.equal(listenerMap.get("equaxis:event:pty.data")?.size, 0);

  const receivedPaEvents = [];
  const unsubPa = exposedApi.onPaEvent((ev) => receivedPaEvents.push(ev));
  assert.equal(listenerMap.get("equaxis:event:pa.event")?.size, 1);
  for (const fn of listenerMap.get("equaxis:event:pa.event")) {
    fn({}, { type: "state_changed" });
  }
  assert.deepEqual(receivedPaEvents, [{ type: "state_changed" }]);
  unsubPa();
  assert.equal(listenerMap.get("equaxis:event:pa.event")?.size, 0);

  assert.equal(exposedApi.getPathForFile({ mockPath: "  /tmp/demo.txt  " }), "/tmp/demo.txt");
  assert.equal(exposedApi.getPathForFile({ mockPath: "   " }), null);

  assert.equal(exposedApi.getZoomFactor(), 1);
  assert.equal(exposedApi.setZoomFactor(1.25), 1.25);
  assert.equal(exposedApi.setZoomFactor(9), 2);
  assert.equal(exposedApi.setZoomFactor(0.1), 0.6);
});

test("renderer/lib/client.ts HTTP Bridge 与 DESKTOP_RPC_METHODS 一致且保留 Electron 优先分支", async (t) => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevFetch = globalThis.fetch;

  const clientModule = await import(pathToFileURL(clientOut).href);
  const { disposeDesktopClient, getDesktopClient } = clientModule;

  t.after(() => {
    disposeDesktopClient();
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = prevFetch;
  });

  const rpcRequests = [];
  let openedUrl = null;
  globalThis.window = {
    __EQUAXIS_BRIDGE_TOKEN__: "test-bridge-token",
    location: { protocol: "http:", host: "127.0.0.1:30142" },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    dispatchEvent: () => true,
    open: (url) => {
      openedUrl = url;
      return null;
    }
  };
  globalThis.document = {
    querySelector: () => null
  };
  globalThis.fetch = async (url, init) => {
    const parsed = JSON.parse(String(init?.body ?? "{}"));
    rpcRequests.push({
      url,
      token: init?.headers?.["X-Equaxis-Token"],
      method: parsed.method,
      params: parsed.params
    });
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, result: { echoedMethod: parsed.method, echoedParams: parsed.params } };
      }
    };
  };

  disposeDesktopClient();
  const bridgeClient = getDesktopClient();
  assert.equal(bridgeClient.isElectron, false);
  assert.ok(["win32", "darwin", "linux"].includes(bridgeClient.platform));

  for (const method of DESKTOP_RPC_METHODS) {
    assert.equal(typeof bridgeClient[method], "function", `client 缺少方法 ${method}`);
    const payload = { via: "http-bridge", method };
    const result = await bridgeClient[method](payload);
    assert.deepEqual(result, { echoedMethod: method, echoedParams: payload });
  }

  assert.equal(rpcRequests.length, DESKTOP_RPC_METHODS.length);
  assert.equal(rpcRequests[0].url, "/api/rpc");
  assert.equal(rpcRequests[0].token, "test-bridge-token");

  const OPTIONAL_ELECTRON_ONLY_MEMBERS = new Set([
    "mascotGesture",
    "mascotRemark",
    "resetMascotPosition",
    "windowAction",
    "getZoomFactor",
    "setZoomFactor",
    "onDeepLink",
    "windowOpenSession",
    "windowSetScope",
    "windowList",
    "quickEntryStatus",
    "quickEntryDetect"
  ]);
  for (const member of NON_RPC_API_MEMBERS) {
    if (OPTIONAL_ELECTRON_ONLY_MEMBERS.has(member)) continue;
    assert.ok(member in bridgeClient, `client 缺少非 RPC 成员 ${member}`);
  }

  await bridgeClient.openExternal("https://example.com");
  assert.equal(openedUrl, "https://example.com");
  assert.equal(bridgeClient.getPathForFile({ path: " /tmp/a.txt " }), "/tmp/a.txt");

  // Electron 注入 window.equaxis 时必须优先返回 Electron 代理
  const fakeElectronApi = { isElectron: true, platform: "win32" };
  globalThis.window.equaxis = fakeElectronApi;
  assert.equal(getDesktopClient(), fakeElectronApi);
});
