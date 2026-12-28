import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getProtocolEsbuildAlias } from "../scripts/protocol-alias.mjs";
import { loadMainModule } from "./load-main.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-m18-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 清理临时缓存目录失败时不阻断退出
  }
});

let compiledBundlePromise = null;
async function loadM18Modules() {
  if (!compiledBundlePromise) {
    compiledBundlePromise = (async () => {
      const zustandWrapperPlugin = {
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
      };

      const mainOut = path.join(cacheDir, "ssh-manager.mjs");
      const helpersOut = path.join(cacheDir, "ssh-helpers.mjs");
      const netOut = path.join(cacheDir, "shared-net.mjs");
      const trayOut = path.join(cacheDir, "tray-controller.mjs");
      const uiOut = path.join(cacheDir, "ui-bundle.mjs");

      const [r1, r2, r3, r4, r5] = await Promise.all([
        build({
          entryPoints: [path.join(desktopRoot, "src", "main", "ssh-workspace-manager.ts")],
          outfile: mainOut,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node22",
          alias: getProtocolEsbuildAlias(repoRoot),
          external: ["electron"],
          logLevel: "silent"
        }),
        build({
          entryPoints: [path.join(desktopRoot, "src", "main", "ssh-workspace-helpers.ts")],
          outfile: helpersOut,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node22",
          alias: getProtocolEsbuildAlias(repoRoot),
          external: ["electron"],
          logLevel: "silent"
        }),
        build({
          entryPoints: [path.join(desktopRoot, "src", "shared", "network-profile.ts")],
          outfile: netOut,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node22",
          logLevel: "silent"
        }),
        build({
          entryPoints: [path.join(desktopRoot, "src", "main", "tray-controller.ts")],
          outfile: trayOut,
          bundle: true,
          platform: "node",
          format: "esm",
          target: "node22",
          external: ["electron"],
          logLevel: "silent"
        }),
        build({
          stdin: {
            contents: [
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
              'export * as rendererNet from "./src/renderer/lib/network-profile.ts";',
              'export { NetworkProfileBadge, NetworkProfileBadgeView } from "./src/renderer/components/NetworkProfileBadge.tsx";',
              'export { ComposerModelMenu, ComposerModelButton } from "./src/renderer/components/composer/ComposerModelControls.tsx";',
              'export { SystemTab } from "./src/renderer/components/settings/system/SystemTab.tsx";',
              'export { SshWorkspaceConsoleView, parseSshPortInput } from "./src/renderer/components/settings/system/SshWorkspaceConsole.tsx";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: uiOut,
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
          plugins: [zustandWrapperPlugin],
          logLevel: "silent"
        })
      ]);

      for (const res of [r1, r2, r3, r4, r5]) {
        assert.equal(res.errors.length, 0, "esbuild 应零错误编译");
      }

      const [sshMod, sshHelpersMod, netMod, trayMod, uiMod] = await Promise.all([
        import(pathToFileURL(mainOut).href),
        import(pathToFileURL(helpersOut).href),
        import(pathToFileURL(netOut).href),
        import(pathToFileURL(trayOut).href),
        import(pathToFileURL(uiOut).href)
      ]);
      return { sshMod, sshHelpersMod, netMod, trayMod, uiMod };
    })();
  }
  return await compiledBundlePromise;
}

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeSshTransport(overrides = {}) {
  const execCalls = [];
  const tunnelSpawns = [];
  const closedHandles = [];
  let tunnelHealthy = overrides.tunnelHealthy ?? true;
  let bootstrapNativeOk = overrides.bootstrapNativeOk ?? true;
  let execFailCount = overrides.execFailCount ?? 0;

  const transport = {
    async execSsh(req) {
      execCalls.push(req);
      if (req.remoteCommand.includes("__EQX_SSH_OK__") && execFailCount > 0) {
        execFailCount -= 1;
        throw new Error("ssh: connect to host port 22: Connection refused");
      }
      if (overrides.onExecSsh) {
        return await overrides.onExecSsh(req);
      }
      if (req.remoteCommand.includes("__EQUAXIS_WS_BOOTSTRAP_BEGIN__")) {
        return {
          stdout: JSON.stringify({
            os: "linux",
            arch: "x86_64",
            remoteDir: "/home/dev/repo",
            remoteShell: "/bin/bash",
            nodeVersion: "v22.12.0",
            nodeOk: true,
            equaxisOk: true,
            equaxisVersion: "1.5.0",
            nativeOk: bootstrapNativeOk,
            nativeAction: bootstrapNativeOk ? "present" : "missing",
            nativeBinary: bootstrapNativeOk ? "/usr/local/bin/equaxis-native" : null
          }),
          stderr: "",
          exitCode: 0
        };
      }
      if (req.remoteCommand.includes("__EQX_LS_ENTRY__")) {
        return {
          stdout: [
            "__EQX_LS_PATH__:/home/dev/repo",
            "__EQX_LS_ENTRY__\tdirectory\t0\tsrc",
            "__EQX_LS_ENTRY__\tfile\t128\tREADME.md"
          ].join("\n"),
          stderr: "",
          exitCode: 0
        };
      }
      return { stdout: "__EQX_SSH_OK__\n", stderr: "", exitCode: 0 };
    },
    async openTunnelProcess(req) {
      tunnelSpawns.push(req);
      const handle = {
        pid: 41000 + tunnelSpawns.length,
        exitCode: null,
        killed: false,
        kill() {
          this.killed = true;
          this.exitCode = 0;
          return true;
        }
      };
      return handle;
    },
    async probeLoopbackPort(req) {
      if (overrides.onProbePort) {
        return await overrides.onProbePort(req);
      }
      return {
        ok: tunnelHealthy,
        latencyMs: tunnelHealthy ? 4 : null,
        detail: tunnelHealthy ? "tcp_connected" : "connection_reset"
      };
    },
    async closeTunnelProcess(handle) {
      closedHandles.push(handle);
      handle.kill?.("SIGTERM");
    }
  };

  return {
    transport,
    execCalls,
    tunnelSpawns,
    closedHandles,
    setTunnelHealthy(v) {
      tunnelHealthy = v;
    },
    setNativeOk(v) {
      bootstrapNativeOk = v;
    }
  };
}

test("M18-4 SshWorkspaceManager 覆盖完整生命周期、loopback 隧道健康、指数退避重连与文件浏览", async () => {
  const { sshMod } = await loadM18Modules();
  const { SshWorkspaceManager } = sshMod;

  const tmpDir = createTempDir("eqx-ssh-cfg-");
  const sshConfig = path.join(tmpDir, "config");
  fs.writeFileSync(
    sshConfig,
    "Host prod-box\n  HostName 10.10.0.22\n  User alice\n  Port 2222\n",
    "utf8"
  );

  const mock = createFakeSshTransport();
  const sleepDelays = [];
  const manager = new SshWorkspaceManager({
    sshConfigFile: sshConfig,
    transport: mock.transport,
    maxReconnectAttempts: 3,
    baseReconnectDelayMs: 500,
    maxReconnectDelayMs: 1200,
    sleep: async (ms) => {
      sleepDelays.push(ms);
    }
  });

  // 1. 安全拦截：禁止注入非法主机别名与越权远端路径
  await assert.rejects(
    () => manager.connect({ host: "-oProxyCommand=calc" }),
    /Unsafe|Invalid|Host/i
  );
  await assert.rejects(
    () => manager.listRemoteFiles({ path: "foo; rm -rf /" }),
    /Invalid|Unsafe|path/i
  );

  // 2. 正常连接完整状态机流转
  const connected = await manager.connect({
    host: "prod-box",
    remoteDir: "~/repo",
    autoReconnect: false
  });
  assert.equal(connected.state, "connected");
  assert.equal(connected.host, "prod-box");
  assert.equal(connected.user, "alice");
  assert.equal(connected.port, 2222);
  assert.equal(connected.tunnelHealthy, true);
  assert.ok(connected.tunnels.length >= 2);
  for (const t of connected.tunnels) {
    assert.equal(t.localHost, "127.0.0.1");
    assert.equal(t.remoteHost, "127.0.0.1");
    assert.equal(t.healthy, true);
  }
  // 验证传入 ssh 的隧道 args 均强制绑定 127.0.0.1
  assert.ok(
    mock.tunnelSpawns.every((spawnReq) =>
      spawnReq.args.some((arg) => arg.startsWith("127.0.0.1:") && arg.includes(":127.0.0.1:"))
    )
  );
  assert.equal(connected.ptySync.available, true);
  assert.equal(connected.ptySync.transport, "tunnel");
  assert.equal(connected.ptySync.supportsResize, true);
  assert.deepEqual(
    connected.transitionHistory.map((item) => item.to),
    ["connecting", "tunneling", "bootstrapping", "connected"]
  );

  // 3. 原生连接下列出远端目录文件（目录优先、source === "native-tunnel"）
  const files = await manager.listRemoteFiles({ path: "~/repo" });
  assert.equal(files.ok, true);
  assert.equal(files.source, "native-tunnel");
  assert.equal(files.path, "/home/dev/repo");
  assert.deepEqual(
    files.entries.map((e) => `${e.type}:${e.name}`),
    ["directory:src", "file:README.md"]
  );

  // 4. loopback 隧道突发异常 -> checkTunnelHealth 探测降级且记录故障点
  mock.setTunnelHealthy(false);
  const unhealthy = await manager.checkTunnelHealth({ autoTriggerReconnect: false });
  assert.equal(unhealthy.tunnelHealthy, false);
  assert.equal(unhealthy.ptySync.transport, "ssh-exec");
  assert.equal(unhealthy.ptySync.supportsResize, false);
  assert.match(unhealthy.lastError ?? "", /Loopback tunnel unhealthy/i);

  // 5. 有界指数退避重连：第 1、2 次失败分别等待 500ms、1000ms，第 3 次（超过上限 1200ms 封顶）成功恢复
  mock.setTunnelHealthy(true);
  const failingTransport = createFakeSshTransport({ execFailCount: 2 });
  const backoffDelays = [];
  const backoffManager = new SshWorkspaceManager({
    sshConfigFile: sshConfig,
    transport: failingTransport.transport,
    maxReconnectAttempts: 3,
    baseReconnectDelayMs: 500,
    maxReconnectDelayMs: 1200,
    sleep: async (ms) => {
      backoffDelays.push(ms);
    }
  });
  // 先建立一次失败连接以记录 lastConnectParams
  const errInit = await backoffManager.connect({ host: "prod-box", autoReconnect: false });
  assert.equal(errInit.state, "error");
  // 第 1 次重连仍失败（execFailCount 耗尽前） -> delay 500ms, next 1000ms
  const r1 = await backoffManager.reconnect();
  assert.equal(r1.state, "error");
  assert.equal(r1.reconnectAttempts, 1);
  assert.equal(r1.nextReconnectDelayMs, 1000);
  // 第 2 次重连成功 -> delay 1000ms
  const r2 = await backoffManager.reconnect();
  assert.equal(r2.state, "connected");
  assert.equal(r2.reconnectAttempts, 0);
  assert.deepEqual(backoffDelays, [500, 1000]);

  // 验证达到 maxReconnectAttempts 封顶抛 exhausted 错误
  const alwaysFail = createFakeSshTransport({ execFailCount: 99 });
  const capDelays = [];
  const cappedManager = new SshWorkspaceManager({
    sshConfigFile: sshConfig,
    transport: alwaysFail.transport,
    maxReconnectAttempts: 3,
    baseReconnectDelayMs: 500,
    maxReconnectDelayMs: 1200,
    sleep: async (ms) => {
      capDelays.push(ms);
    }
  });
  await cappedManager.connect({ host: "prod-box", autoReconnect: false });
  await cappedManager.reconnect(); // 500ms
  await cappedManager.reconnect(); // 1000ms
  await cappedManager.reconnect(); // capped at 1200ms
  const exhausted = await cappedManager.reconnect();
  assert.equal(exhausted.state, "error");
  assert.match(exhausted.lastError ?? "", /Max reconnect attempts/i);
  assert.deepEqual(capDelays, [500, 1000, 1200]);

  // 6. 断开连接并清理隧道
  const disconnected = await manager.disconnect({ reason: "test_done" });
  assert.equal(disconnected.state, "disconnected");
  assert.equal(disconnected.tunnels.length, 0);
  assert.ok(mock.closedHandles.length >= 2);
});

test("M18-4 缺 equaxis-native 准确降级至 degraded_no_native 并接入 DesktopRuntime RPC", async () => {
  const { DesktopRuntime } = await loadMainModule("desktop-runtime");
  const rootDir = createTempDir("eqx-m18-rt-");
  const sshCfg = path.join(rootDir, "ssh_config");
  fs.writeFileSync(sshCfg, "Host gpu-dev\n  HostName 10.0.1.9\n  User dev\n", "utf8");

  const mock = createFakeSshTransport({ bootstrapNativeOk: false });
  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: rootDir,
    settingsFile: path.join(rootDir, "settings.json"),
    projectsFile: path.join(rootDir, "projects.json"),
    sshConfigFile: sshCfg,
    sshWorkspaceTransport: mock.transport
  });

  try {
    const status = await runtime.sshWorkspaceConnect({
      host: "gpu-dev",
      remoteDir: "~/workspace"
    });
    assert.equal(status.state, "degraded_no_native");
    assert.equal(status.degradedReason, "missing_equaxis_native");
    assert.equal(status.bootstrap?.nativeOk, false);
    assert.ok(status.bootstrap?.missingRequirements.includes("equaxis-native"));
    assert.match(status.diagnosticHint ?? "", /equaxis-native/i);
    assert.equal(status.ptySync.transport, "ssh-exec");

    // 降级状态下依然支持浏览远端文件，来源准确降级为 ssh-ls
    const listed = await runtime.sshWorkspaceListFiles({ path: "~/workspace" });
    assert.equal(listed.ok, true);
    assert.equal(listed.source, "ssh-ls");
    assert.equal(listed.entries.length, 2);

    const checked = await runtime.sshWorkspaceStatus({ checkHealth: true });
    assert.equal(checked.state, "degraded_no_native");

    const dis = await runtime.sshWorkspaceDisconnect({ reason: "done" });
    assert.equal(dis.state, "disconnected");
  } finally {
    await runtime.dispose();
  }
});

test("M18-5 system.networkProfile 校验归一化、离线零超时短路、本地模型过滤与动态轮询放大", async () => {
  const { netMod, trayMod, uiMod } = await loadM18Modules();
  const { rendererNet } = uiMod;
  const { DesktopRuntime } = await loadMainModule("desktop-runtime");
  const { checkDesktopUpdates } = await loadMainModule("notifications-service");
  const { probeRemoteMcpServers, readDesktopSettings, updateDesktopSettings } =
    await loadMainModule("desktop-settings");

  // 1. 设置默认值、strict 校验与归一化
  const rootDir = createTempDir("eqx-m18-net-");
  const settingsFile = path.join(rootDir, "settings.json");
  const initial = readDesktopSettings(settingsFile);
  assert.equal(initial.system.networkProfile, "online");

  const updatedLow = updateDesktopSettings(
    { system: { networkProfile: "low-bandwidth" } },
    settingsFile
  );
  assert.equal(updatedLow.system.networkProfile, "low-bandwidth");
  assert.throws(
    () => updateDesktopSettings({ system: { networkProfile: "cellular-unknown" } }, settingsFile),
    /system\.networkProfile/
  );

  // 2. 本地服务商判别（Ollama / LM Studio / vLLM / loopback vs 云端 / 伪装远程 baseUrl）
  for (const fn of [netMod.isLocalModelProvider, rendererNet.isLocalModelProvider]) {
    assert.equal(fn("ollama"), true);
    assert.equal(fn("LM-Studio"), true);
    assert.equal(fn("vllm-local"), true);
    assert.equal(fn({ provider: "custom-a", baseUrl: "http://127.0.0.1:1234/v1" }), true);
    assert.equal(fn({ provider: "custom-b", baseUrl: "http://localhost:11434/v1" }), true);
    assert.equal(fn({ provider: "custom-c", baseUrl: "http://[::1]:8000/v1" }), true);
    assert.equal(fn("anthropic"), false);
    assert.equal(fn("openai"), false);
    assert.equal(
      fn({ provider: "ollama", baseUrl: "https://cloud-proxy.example.com/v1" }),
      false,
      "显式非回环 baseUrl 时必须判为远程模型（fail-closed）"
    );
  }

  const mixedModels = [
    { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet" },
    { provider: "openai", id: "gpt-4o", name: "GPT-4o" },
    { provider: "ollama", id: "qwen2.5:14b", name: "Qwen 2.5 Local" },
    { provider: "custom-lm", id: "llama3.1", name: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1" }
  ];
  assert.equal(rendererNet.filterModelsForNetworkProfile(mixedModels, "online").length, 4);
  const offlineModels = rendererNet.filterModelsForNetworkProfile(mixedModels, "offline");
  assert.deepEqual(
    offlineModels.map((m) => m.provider),
    ["ollama", "custom-lm"]
  );

  // 3. 策略倍率与零超时配置
  const offlinePolicy = rendererNet.resolveNetworkProfilePolicy("offline");
  assert.equal(offlinePolicy.allowAutoUpdateCheck, false);
  assert.equal(offlinePolicy.allowRemoteMcpProbe, false);
  assert.equal(offlinePolicy.localModelsOnly, true);
  assert.equal(offlinePolicy.remoteProbeTimeoutMs, 0);
  assert.equal(offlinePolicy.recommendedPollIntervalMs, 30_000);
  assert.equal(rendererNet.scalePollIntervalMs(3000, "low-bandwidth"), 12_000);
  assert.equal(rendererNet.scalePollIntervalMs(3000, "offline"), 30_000);

  // 4. 主进程零超时短路：checkDesktopUpdates / DesktopRuntime.systemCheckUpdates / probeRemoteMcpServers
  let updateFetchCalls = 0;
  const offlineFetchMock = async () => {
    updateFetchCalls += 1;
    throw new Error("Should NEVER perform network fetch in offline profile");
  };
  const directCheck = await checkDesktopUpdates({
    currentVersion: "1.5.0",
    networkProfile: "offline",
    fetchImpl: offlineFetchMock
  });
  assert.equal(directCheck.ok, false);
  assert.match(directCheck.error ?? "", /ERR_OFFLINE_PROFILE/);
  assert.equal(updateFetchCalls, 0);

  let mcpFetchCalls = 0;
  const mcpResults = await probeRemoteMcpServers(
    [
      { name: "remote-github", scope: "user", transport: "http", url: "https://mcp.github.com/sse", enabled: true },
      { name: "local-loopback", scope: "user", transport: "http", url: "http://127.0.0.1:8787/mcp", enabled: true },
      { name: "local-stdio", scope: "user", transport: "stdio", command: "npx", enabled: true }
    ],
    {
      networkProfile: "offline",
      fetchImpl: async (url) => {
        mcpFetchCalls += 1;
        assert.match(String(url), /^http:\/\/127\.0\.0\.1:/);
        return new Response("", { status: 200 });
      }
    }
  );
  const remoteRes = mcpResults.find((item) => item.name === "remote-github");
  const localHttpRes = mcpResults.find((item) => item.name === "local-loopback");
  const stdioRes = mcpResults.find((item) => item.name === "local-stdio");
  assert.equal(remoteRes?.skipped, true);
  assert.equal(remoteRes?.reason, "offline_profile");
  assert.equal(remoteRes?.latencyMs, 0);
  assert.equal(localHttpRes?.ok, true);
  assert.equal(stdioRes?.ok, true);
  assert.equal(mcpFetchCalls, 1, "offline 仅放行本机回环 HTTP MCP，绝不请求远程 MCP");

  // DesktopRuntime 离线检查更新 & 远程模型测试拦截 & agentSend 本地路由验证
  updateDesktopSettings({ system: { networkProfile: "offline" } }, settingsFile);
  const piHome = path.join(rootDir, "pi-home");
  fs.mkdirSync(path.join(piHome, ".pi", "agent"), { recursive: true });
  fs.writeFileSync(
    path.join(piHome, ".pi", "agent", "models.json"),
    JSON.stringify({
      providers: {
        "local-vllm": {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:8000/v1",
          models: [{ id: "qwen2.5", name: "Qwen Local" }]
        }
      }
    }),
    "utf8"
  );

  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: rootDir,
    settingsFile,
    projectsFile: path.join(rootDir, "projects.json"),
    piAgentHomeDir: piHome,
    notificationFetchImpl: offlineFetchMock
  });
  try {
    const t0 = Date.now();
    const updRes = await runtime.systemCheckUpdates();
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(updRes.ok, false);
    assert.match(updRes.error ?? "", /ERR_OFFLINE_PROFILE/);
    assert.equal(updateFetchCalls, 0);

    const remoteTestRes = await runtime.modelsProviderTest({
      providerId: "openai",
      baseUrl: "https://api.openai.com/v1"
    });
    assert.equal(remoteTestRes.ok, false);
    assert.equal(remoteTestRes.latencyMs, 0);
    assert.match(remoteTestRes.message, /ERR_OFFLINE_PROFILE/);

    await assert.rejects(
      () =>
        runtime.agentSend({
          sessionId: "s-offline",
          cwd: rootDir,
          message: "hi",
          permissionMode: "default",
          model: { provider: "anthropic", modelId: "claude-sonnet-4-5" }
        }),
      /ERR_OFFLINE_PROFILE/
    );

    const listedModels = await runtime.modelsList({ cwd: rootDir });
    const vllm = listedModels.find((m) => m.provider === "local-vllm");
    assert.equal(vllm?.baseUrl, "http://127.0.0.1:8000/v1");
  } finally {
    await runtime.dispose();
  }

  // 5. trayRefreshController 随 resolveIntervalMs 动态切换刷新周期且不泄漏定时器
  let curInterval = 3000;
  const activeSnap = {
    totalRunning: 1,
    totalPendingApprovals: 0,
    sessions: [],
    approvals: []
  };
  const trayCtrl = trayMod.createTrayRefreshController({
    fetchSnapshot: async () => activeSnap,
    onSnapshot: () => {},
    resolveIntervalMs: () => curInterval
  });
  trayCtrl.syncActiveState(activeSnap);
  assert.equal(trayCtrl.isTimerActive(), true);
  curInterval = 30000;
  trayCtrl.syncActiveState(activeSnap);
  assert.equal(trayCtrl.isTimerActive(), true);
  trayCtrl.dispose();
  assert.equal(trayCtrl.isTimerActive(), false);
});

test("M18-4 / M18-5 UI 渲染验证：NetworkProfileBadge、Composer 离线模型过滤与 SSH 工作区降级控台", async () => {
  const { uiMod } = await loadM18Modules();
  const {
    useDesktopStore,
    NetworkProfileBadgeView,
    ComposerModelMenu,
    ComposerModelButton,
    SystemTab,
    SshWorkspaceConsoleView,
    parseSshPortInput
  } = uiMod;

  // 1. NetworkProfileBadgeView 在 online 隐藏，在 low-bandwidth 与 offline 展示
  assert.equal(
    renderToStaticMarkup(
      React.createElement(NetworkProfileBadgeView, { profile: "online", locale: "zh" })
    ),
    ""
  );
  const lowBadgeHtml = renderToStaticMarkup(
    React.createElement(NetworkProfileBadgeView, { profile: "low-bandwidth", locale: "en" })
  );
  assert.ok(lowBadgeHtml.includes('data-network-profile="low-bandwidth"'));
  assert.ok(lowBadgeHtml.includes("Low Bandwidth"));

  const offlineBadgeHtml = renderToStaticMarkup(
    React.createElement(NetworkProfileBadgeView, { profile: "offline", locale: "zh" })
  );
  assert.ok(offlineBadgeHtml.includes('data-network-profile="offline"'));
  assert.ok(offlineBadgeHtml.includes("离线"));

  // 2. ComposerModelMenu 与 SystemTab 在 offline 下仅渲染本地模型并呈现策略面板
  const prevState = useDesktopStore.getState();
  useDesktopStore.setState({
    locale: "zh",
    models: [
      { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet" },
      { provider: "ollama", id: "qwen2.5:14b", name: "Qwen2.5 Local", baseUrl: "http://127.0.0.1:11434/v1" },
      { provider: "ollama", id: "unknown", name: "Unverified endpoint" }
    ],
    activeModel: { provider: "anthropic", id: "claude-sonnet-4-5" },
    projectDefaultModel: { provider: "anthropic", id: "claude-sonnet-4-5" },
    settings: {
      ...prevState.settings,
      appearance: { ...prevState.settings.appearance, locale: "zh" },
      system: { ...prevState.settings.system, networkProfile: "offline" }
    }
  });

  const menuHtml = renderToStaticMarkup(
    React.createElement(ComposerModelMenu, { open: true, onClose: () => {} })
  );
  assert.ok(menuHtml.includes('data-testid="composer-offline-banner"'));
  assert.ok(menuHtml.includes("Qwen2.5 Local"), "offline 应展示 Ollama 本地模型");
  assert.equal(menuHtml.includes("Unverified endpoint"), false);
  assert.equal(menuHtml.includes("Claude Sonnet"), false, "offline 严禁渲染云端模型");

  const btnHtml = renderToStaticMarkup(
    React.createElement(ComposerModelButton, { onToggle: () => {} })
  );
  assert.ok(btnHtml.includes('data-testid="composer-offline-tag"'));

  const systemTabHtml = renderToStaticMarkup(React.createElement(SystemTab));
  assert.ok(systemTabHtml.includes('data-testid="network-profile-policy-summary"'));
  assert.ok(systemTabHtml.includes("30000 ms"));

  // 当离线且仅有云端模型时，应显示离线空态指导提示而非云端模型
  useDesktopStore.setState({
    models: [{ provider: "openai", id: "gpt-4o", name: "GPT-4o" }],
    activeModel: { provider: "openai", id: "gpt-4o" },
    projectDefaultModel: null
  });
  const offlineEmptyHtml = renderToStaticMarkup(
    React.createElement(ComposerModelMenu, { open: true, onClose: () => {} })
  );
  assert.equal(offlineEmptyHtml.includes("GPT-4o"), false);
  assert.ok(offlineEmptyHtml.includes("Ollama"));

  // 3. SshWorkspaceConsoleView 渲染缺 native 降级诊断卡与远端文件浏览列表
  const degradedHtml = renderToStaticMarkup(
    React.createElement(SshWorkspaceConsoleView, {
      locale: "zh",
      sshHosts: [{ alias: "gpu-dev", hostName: "10.0.1.9", user: "dev", port: 22 }],
      status: {
        state: "degraded_no_native",
        host: "gpu-dev",
        user: "dev",
        port: 22,
        remoteDir: "~/workspace",
        connectedAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:00:01.000Z",
        lastHealthCheckAt: "2026-12-07T00:00:01.000Z",
        tunnelHealthy: true,
        tunnels: [
          {
            id: "pty-19881",
            channel: "pty",
            label: "Remote PTY Stream",
            localHost: "127.0.0.1",
            localPort: 19881,
            remoteHost: "127.0.0.1",
            remotePort: 19881,
            status: "active",
            healthy: true,
            latencyMs: 6
          }
        ],
        bootstrap: {
          os: "linux",
          arch: "x86_64",
          nodeVersion: "v22.12.0",
          nodeOk: true,
          equaxisOk: true,
          equaxisVersion: "1.5.0",
          nativeOk: false,
          nativeAction: "missing",
          nativeBinary: null,
          missingRequirements: ["equaxis-native"],
          diagnosticHint: "Remote node missing equaxis-native"
        },
        ptySync: {
          available: true,
          transport: "ssh-exec",
          localEndpoint: "127.0.0.1:19881",
          remoteShell: "/bin/bash",
          supportsResize: false,
          sessionCount: 0,
          syncedAt: "2026-12-07T00:00:01.000Z"
        },
        reconnectAttempts: 1,
        maxReconnectAttempts: 5,
        nextReconnectDelayMs: 2000,
        autoReconnect: true,
        degradedReason: "missing_equaxis_native",
        diagnosticHint: "Remote node missing equaxis-native",
        lastError: null,
        transitionHistory: []
      },
      filesResult: {
        ok: true,
        host: "gpu-dev",
        path: "/home/dev/workspace",
        entries: [
          { name: "src", path: "/home/dev/workspace/src", relPath: "src", type: "directory" },
          { name: "main.ts", path: "/home/dev/workspace/main.ts", relPath: "main.ts", type: "file" }
        ],
        truncated: false,
        source: "ssh-ls"
      },
      busyAction: null,
      onConnect: () => {},
      onReconnect: () => {},
      onDisconnect: () => {},
      onHealthCheck: () => {},
      onBrowseFiles: () => {}
    })
  );
  assert.ok(degradedHtml.includes('data-testid="ssh-workspace-console"'));
  assert.ok(degradedHtml.includes('data-state="degraded_no_native"'));
  assert.ok(degradedHtml.includes('data-testid="ssh-degraded-native-card"'));
  assert.ok(degradedHtml.includes("127.0.0.1:19881"));
  assert.ok(degradedHtml.includes("ssh-ls"));
  assert.ok(degradedHtml.includes("src/"));
  assert.ok(degradedHtml.includes("main.ts"));

  assert.deepEqual(parseSshPortInput(""), { ok: true, port: undefined });
  assert.deepEqual(parseSshPortInput("2222"), { ok: true, port: 2222 });
  assert.deepEqual(parseSshPortInput("0"), { ok: false });
  assert.deepEqual(parseSshPortInput("65536"), { ok: false });
  assert.deepEqual(parseSshPortInput("22abc"), { ok: false });
});

test("B-P1-7: openWorkspaceTunnels 失败回滚前序隧道、启动探测轮询就绪且 autoReconnect 续连恢复", async (t) => {
  const { sshMod, sshHelpersMod } = await loadM18Modules();
  const { SshWorkspaceManager } = sshMod;
  const { openWorkspaceTunnels } = sshHelpersMod;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ssh-bp17-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sshConfig = path.join(root, "ssh_config");
  fs.writeFileSync(sshConfig, "Host gpu-node\n  HostName 10.10.0.5\n", "utf8");

  // 1) openWorkspaceTunnels 第 2 条隧道失败时，立即回滚关闭第 1 条已打开的隧道
  const openedHandles = [];
  const closedOnRollback = [];
  let openCalls = 0;
  await assert.rejects(
    () =>
      openWorkspaceTunnels({
        transport: {
          async execSsh() {
            return { stdout: "", stderr: "", exitCode: 0 };
          },
          async openTunnelProcess(params) {
            openCalls += 1;
            if (openCalls === 2) {
              throw new Error("second tunnel bind failed");
            }
            const handle = { channel: params.channel, killed: false, kill() { this.killed = true; } };
            openedHandles.push(handle);
            return handle;
          },
          async probeLoopbackPort() {
            return { ok: true, latencyMs: 1 };
          },
          async closeTunnelProcess(handle) {
            closedOnRollback.push(handle);
          }
        },
        host: "gpu-node",
        connectTimeoutSec: 5,
        defaultConnectTimeoutSec: 5
      }),
    /second tunnel bind failed/
  );
  assert.equal(openedHandles.length, 1);
  assert.equal(closedOnRollback.length, 1, "第 2 条隧道开启失败必须回收前面已开启的隧道");
  assert.equal(closedOnRollback[0], openedHandles[0]);

  // 2) 启动期前 2 次 probeLoopbackPort 未就绪，第 3 次返回 ok: true -> 成功建链
  let connectProbeCalls = 0;
  const delayedMock = createFakeSshTransport();
  const delayedTransport = {
    ...delayedMock.transport,
    async probeLoopbackPort() {
      connectProbeCalls += 1;
      if (connectProbeCalls <= 4) {
        return { ok: false, latencyMs: null, detail: "tunnel_starting" };
      }
      return { ok: true, latencyMs: 3, detail: "tcp_connected" };
    }
  };
  const readyMgr = new SshWorkspaceManager({
    sshConfigFile: sshConfig,
    transport: delayedTransport,
    tunnelReadyMaxAttempts: 5,
    tunnelReadyIntervalMs: 5
  });
  const readySnap = await readyMgr.connect({ host: "gpu-node", autoReconnect: false });
  assert.equal(readySnap.state, "connected");
  assert.equal(readySnap.tunnelHealthy, true);
  assert.ok(connectProbeCalls >= 5, "应在启动阶段轮询直至隧道就绪");
  await readyMgr.dispose();

  // 3) autoReconnect: true 时首次 reconnect() 失败应自动调度后续续连直至恢复 connected
  const autoMock = createFakeSshTransport({ execFailCount: 2 });
  const autoMgr = new SshWorkspaceManager({
    sshConfigFile: sshConfig,
    transport: autoMock.transport,
    maxReconnectAttempts: 3,
    baseReconnectDelayMs: 10,
    maxReconnectDelayMs: 20,
    tunnelReadyMaxAttempts: 2,
    tunnelReadyIntervalMs: 5
  });
  const errInit = await autoMgr.connect({ host: "gpu-node", autoReconnect: true });
  assert.equal(errInit.state, "error");

  const firstAttempt = await autoMgr.reconnect({ immediate: true });
  assert.equal(firstAttempt.state, "error");
  assert.equal(firstAttempt.reconnectAttempts, 1);
  assert.ok(firstAttempt.nextReconnectDelayMs !== null, "autoReconnect=true 时必须自动预约下一次重连");

  for (let i = 0; i < 20; i += 1) {
    if (autoMgr.getStatusSnapshot().state === "connected") break;
    await new Promise((r) => setTimeout(r, 15));
  }
  const recovered = autoMgr.getStatusSnapshot();
  assert.equal(recovered.state, "connected");
  assert.equal(recovered.reconnectAttempts, 0);
  await autoMgr.dispose();
});

test("SSH 远端工作区加固：reconnect 切换主机重解 ssh_config、跨主机 listRemoteFiles 不串用旧凭据、启动探测可立即中断与隧道 stdout 排空", async (t) => {
  const { sshMod } = await loadM18Modules();
  const { SshWorkspaceManager } = sshMod;
  const { createSshTunnelManager } = await import(
    new URL("../../src/ssh-remote-workspace.mjs", import.meta.url).href
  );
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ssh-p5-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sshConfig = path.join(root, "ssh_config");
  fs.writeFileSync(
    sshConfig,
    [
      "Host box-a",
      "  HostName 10.0.0.1",
      "  User alice",
      "  Port 2201",
      "",
      "Host box-b",
      "  HostName 10.0.0.2",
      "  User bob",
      "  Port 2222",
      ""
    ].join("\n"),
    "utf8"
  );

  // 1) reconnect({ host: "box-b" }) 必须重新解析 box-b 的 user/port 并更新快照，不得沿用 box-a 的 alice:2201
  const execCalls = [];
  const fake = createFakeSshTransport();
  const spyTransport = {
    ...fake.transport,
    async execSsh(params) {
      execCalls.push({ host: params.host, user: params.user, port: params.port, cmd: params.remoteCommand });
      return await fake.transport.execSsh(params);
    }
  };
  const mgr = new SshWorkspaceManager({
    sshConfigFile: sshConfig,
    transport: spyTransport,
    tunnelReadyMaxAttempts: 2,
    tunnelReadyIntervalMs: 5
  });
  t.after(() => mgr.dispose());

  const snapA = await mgr.connect({ host: "box-a", remoteDir: "/srv/box-a-only", autoReconnect: false });
  assert.equal(snapA.state, "connected");
  assert.equal(snapA.host, "box-a");
  assert.equal(snapA.user, "alice");
  assert.equal(snapA.port, 2201);

  // 2) listRemoteFiles 指定不同 host 时不得携带 box-a 的 alice/2201
  const beforeLs = execCalls.length;
  await mgr.listRemoteFiles({ host: "box-b", path: "~/work" });
  const lsCall = execCalls.slice(beforeLs)[0];
  assert.equal(lsCall?.host, "box-b");
  assert.equal(lsCall?.user, undefined, "cross-host listRemoteFiles must not reuse currentHost user");
  assert.equal(lsCall?.port, undefined, "cross-host listRemoteFiles must not reuse currentHost port");

  // 切换到 box-b 重连：不得继承 box-a 的 remoteDir (/srv/box-a-only)
  const beforeRec = execCalls.length;
  const snapB = await mgr.reconnect({ host: "box-b", immediate: true, resetAttempts: true });
  assert.equal(snapB.state, "connected");
  assert.equal(snapB.host, "box-b", "reconnect({ host }) must update manager host");
  assert.equal(snapB.user, "bob", "reconnect({ host }) must resolve new host user from ssh_config");
  assert.equal(snapB.port, 2222, "reconnect({ host }) must resolve new host port from ssh_config");
  assert.notEqual(snapB.remoteDir, "/srv/box-a-only", "cross-host reconnect must not inherit previous host remoteDir");
  const recCalls = execCalls.slice(beforeRec);
  assert.ok(recCalls.length > 0 && recCalls.every((c) => c.host === "box-b" && c.user === "bob" && c.port === 2222));
  assert.equal(recCalls.some((c) => c.cmd.includes("/srv/box-a-only")), false, "cross-host reconnect bootstrap must not target old host remoteDir");

  // 2b) 当 reconnectAttempts >= maxReconnectAttempts 时调用 reconnect({ host: "box-b" }) 必须先拒绝且绝不篡改当前 host-a 状态
  let failExhExec = false;
  const exhFake = createFakeSshTransport();
  const exhMgr = new SshWorkspaceManager({
    sshConfigFile: sshConfig,
    transport: {
      ...exhFake.transport,
      async execSsh(params) {
        if (failExhExec) throw new Error("network unreachable");
        return await exhFake.transport.execSsh(params);
      }
    },
    maxReconnectAttempts: 1,
    baseReconnectDelayMs: 5,
    maxReconnectDelayMs: 10,
    tunnelReadyMaxAttempts: 2,
    tunnelReadyIntervalMs: 5
  });
  t.after(() => exhMgr.dispose());
  const exhInit = await exhMgr.connect({ host: "box-a", remoteDir: "/srv/box-a-only", autoReconnect: false });
  assert.equal(exhInit.state, "connected");
  failExhExec = true;
  const firstFail = await exhMgr.reconnect({ immediate: true });
  assert.equal(firstFail.state, "error");
  assert.equal(firstFail.reconnectAttempts, 1);
  // 此时已耗尽 1/1 次重连额度，再传 host: "box-b" (未 resetAttempts) 必须拒收且保留 box-a 元数据
  const exhausted = await exhMgr.reconnect({ host: "box-b", immediate: true });
  assert.equal(exhausted.state, "error");
  assert.match(exhausted.lastError ?? "", /Max reconnect attempts/);
  assert.equal(exhausted.host, "box-a", "exhausted reconnect({ host }) must not mutate host before attempt guard");
  assert.equal(exhausted.user, "alice", "exhausted reconnect({ host }) must not mutate user before attempt guard");
  assert.equal(exhausted.port, 2201, "exhausted reconnect({ host }) must not mutate port before attempt guard");
  assert.equal(exhausted.remoteDir, exhInit.remoteDir, "exhausted reconnect({ host }) must not mutate remoteDir before attempt guard");

  // 3) 启动探测等待期间调用 disconnect() 必须立即中止，不得死等完整 tunnelReadyIntervalMs
  let probeAttempt = 0;
  let probeEnteredResolve;
  const probeEntered = new Promise((resolve) => { probeEnteredResolve = resolve; });
  const slowProbeFake = createFakeSshTransport();
  const slowMgr = new SshWorkspaceManager({
    sshConfigFile: sshConfig,
    transport: {
      ...slowProbeFake.transport,
      async probeLoopbackPort() {
        probeAttempt += 1;
        if (probeAttempt === 1) probeEnteredResolve();
        return { ok: false, latencyMs: null, detail: "not_ready" };
      }
    },
    tunnelReadyMaxAttempts: 3,
    tunnelReadyIntervalMs: 5_000
  });
  t.after(() => slowMgr.dispose());

  const connectPromise = slowMgr.connect({ host: "box-a", autoReconnect: false });
  await probeEntered;
  await new Promise((r) => setTimeout(r, 30));
  const tDisconnect = Date.now();
  await slowMgr.disconnect({ reason: "abort_slow_startup" });
  await connectPromise;
  const abortElapsedMs = Date.now() - tDisconnect;
  assert.ok(abortElapsedMs < 500, `disconnect during startup tunnel probe must abort immediately, got ${abortElapsedMs}ms`);

  // 4) src/ssh-remote-workspace/tunnels.mjs 必须排空 child.stdout 防止长期 ssh -N 隧道写满管道阻塞
  let stdoutResumed = false;
  const tunnelMgr = createSshTunnelManager({
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 61234;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = new PassThrough();
      const origResume = child.stdout.resume.bind(child.stdout);
      child.stdout.resume = () => {
        stdoutResumed = true;
        return origResume();
      };
      child.stderr = new PassThrough();
      child.kill = () => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
        return true;
      };
      return child;
    },
    probeImpl: async () => ({ ok: true, latencyMs: 1 })
  });
  t.after(() => tunnelMgr.stopAll());

  await tunnelMgr.openTunnel({ channel: "file", host: "box-a", localPort: 45123, remotePort: 30241 });
  assert.equal(stdoutResumed, true, "tunnels.mjs must drain child.stdout via resume()");
});

test("AT-OPS-05: SshWorkspaceManager 与 createDefaultSshTransport 将自定义 sshConfigFile 通过 -F 透传至 execSsh 与隧道", async (t) => {
  const net = await import("node:net");
  const { sshMod, sshHelpersMod } = await loadM18Modules();
  const { SshWorkspaceManager } = sshMod;
  const { createDefaultSshTransport, openWorkspaceTunnels } = sshHelpersMod;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ssh-at-ops05-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const closedPort = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));

  const customCfg = path.join(root, "custom ssh config");
  fs.writeFileSync(
    customCfg,
    [
      "Host equaxis-ssh-lab",
      "  HostName 127.0.0.1",
      `  Port ${closedPort}`,
      "  User labuser"
    ].join("\n"),
    "utf8"
  );

  // 1) 拒绝以 "-" 开头或含控制字符的 sshConfigFile
  assert.throws(() => createDefaultSshTransport({ sshConfigFile: "-oProxyCommand=calc" }), /Invalid|Unsafe/i);
  assert.throws(() => new SshWorkspaceManager({ sshConfigFile: "/tmp/cfg\nid" }), /Invalid|Unsafe/i);

  // 2) SshWorkspaceManager 将自定义 sshConfigFile 透传至 openWorkspaceTunnels 与隧道 args（置于 -- 之前）
  const mock = createFakeSshTransport();
  const mgr = new SshWorkspaceManager({
    sshConfigFile: customCfg,
    transport: mock.transport,
    tunnelReadyMaxAttempts: 2,
    tunnelReadyIntervalMs: 5
  });
  t.after(() => mgr.dispose());
  const snap = await mgr.connect({ host: "equaxis-ssh-lab", autoReconnect: false });
  assert.equal(snap.state, "connected");
  assert.ok(mock.tunnelSpawns.length >= 2);
  for (const spawnReq of mock.tunnelSpawns) {
    const fIdx = spawnReq.args.indexOf("-F");
    assert.notEqual(fIdx, -1, "tunnel spawn args must include -F <customCfg>");
    assert.equal(spawnReq.args[fIdx + 1], customCfg);
    assert.ok(fIdx < spawnReq.args.indexOf("--"));
  }

  // 3) openWorkspaceTunnels 直接调用也透传 sshConfigFile -> -F
  const directSpawns = [];
  const opened = await openWorkspaceTunnels({
    transport: {
      async execSsh() {
        return { stdout: "", stderr: "", exitCode: 0 };
      },
      async openTunnelProcess(req) {
        directSpawns.push(req);
        return { killed: false, kill() { this.killed = true; } };
      },
      async probeLoopbackPort() {
        return { ok: true, latencyMs: 1 };
      }
    },
    host: "equaxis-ssh-lab",
    sshConfigFile: customCfg,
    connectTimeoutSec: 5,
    defaultConnectTimeoutSec: 5
  });
  assert.ok(opened.size >= 2);
  assert.ok(directSpawns.every((req) => req.args[req.args.indexOf("-F") + 1] === customCfg));

  // 4) 真实 createDefaultSshTransport 调用 OpenSSH execSsh：必须通过 -F 读取 customCfg，不得报 Could not resolve hostname
  const realTransport = createDefaultSshTransport({ sshConfigFile: customCfg });
  let realErr = "";
  try {
    await realTransport.execSsh({
      host: "equaxis-ssh-lab",
      connectTimeoutSec: 4,
      remoteCommand: "printf ok",
      timeoutMs: 8000
    });
  } catch (err) {
    realErr = `${err?.message ?? ""}\n${err?.stderr ?? ""}`;
  }
  assert.ok(realErr.length > 0, "expected connection attempt to closed loopback port to fail");
  if (!/not recognized|ENOENT|not found/i.test(realErr)) {
    assert.equal(
      /Could not resolve hostname equaxis-ssh-lab/i.test(realErr),
      false,
      `createDefaultSshTransport must forward -F customCfg to ssh: ${realErr}`
    );
    assert.match(
      realErr,
      new RegExp(`127\\.0\\.0\\.1|port ${closedPort}|Connection refused|timed out`, "i"),
      `expected ssh to read HostName/Port from customCfg via -F, got: ${realErr}`
    );
  }

  // 5) 默认 ~/.ssh/config 在构造 SshWorkspaceManager 之后才创建时，connect() 仍须动态透传 -F（兼容 Windows USERPROFILE 隔离）
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const deferredHome = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-ssh-deferred-"));
  const defaultCfg = path.join(deferredHome, ".ssh", "config");
  process.env.HOME = deferredHome;
  process.env.USERPROFILE = deferredHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    fs.rmSync(deferredHome, { recursive: true, force: true });
  });

  const deferredMgr = new SshWorkspaceManager({ sshConfigFile: defaultCfg });
  t.after(() => deferredMgr.dispose());
  fs.mkdirSync(path.dirname(defaultCfg), { recursive: true });
  fs.writeFileSync(
    defaultCfg,
    [
      "Host equaxis-deferred-lab",
      "  HostName 127.0.0.1",
      `  Port ${closedPort}`,
      "  User labuser"
    ].join("\n"),
    "utf8"
  );
  const deferredSnap = await deferredMgr.connect({ host: "equaxis-deferred-lab", autoReconnect: false });
  assert.equal(deferredSnap.state, "error");
  const deferredErr = `${deferredSnap.lastError ?? ""}\n${deferredSnap.diagnosticHint ?? ""}`;
  if (!/not recognized|ENOENT|not found/i.test(deferredErr)) {
    assert.equal(
      /Could not resolve hostname equaxis-deferred-lab/i.test(deferredErr),
      false,
      `deferred default ssh config created after constructor must still forward -F: ${deferredErr}`
    );
    assert.match(
      deferredErr,
      new RegExp(`127\\.0\\.0\\.1|port ${closedPort}|Connection refused|timed out`, "i"),
      `expected deferred ssh connect to honor defaultCfg HostName/Port via -F, got: ${deferredErr}`
    );
  }
});
