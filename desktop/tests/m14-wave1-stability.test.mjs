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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-m14-w1-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 测试临时编译缓存尽最大努力清理
  }
});

let compiledPromise = null;

async function loadM14Wave1Modules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      const nodeOutDir = path.join(cacheDir, "node");
      const webOutFile = path.join(cacheDir, "renderer-m14.mjs");
      fs.mkdirSync(nodeOutDir, { recursive: true });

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

      const xtermStubPlugin = {
        name: "xterm-ssr-stub",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^@xterm\// }, (args) => ({
            path: args.path,
            namespace: "xterm-ssr-stub"
          }));
          buildApi.onLoad({ filter: /.*/, namespace: "xterm-ssr-stub" }, () => ({
            contents: "export class Terminal {} export class FitAddon {} export class WebglAddon {} export class SearchAddon {} export class WebLinksAddon {}",
            loader: "js"
          }));
        }
      };

      const [nodeRes, webRes] = await Promise.all([
        build({
          entryPoints: {
            hubTypes: path.join(desktopRoot, "src", "main", "hub-daemon-types.ts"),
            hubClient: path.join(desktopRoot, "src", "main", "hub-daemon-client.ts"),
            agentBridge: path.join(desktopRoot, "src", "main", "agent-bridge.ts"),
            equaxisServices: path.join(desktopRoot, "src", "main", "equaxis-services.ts"),
            nativeClient: path.join(desktopRoot, "src", "main", "native-client.ts")
          },
          outdir: nodeOutDir,
          outExtension: { ".js": ".mjs" },
          bundle: true,
          splitting: false,
          platform: "node",
          format: "esm",
          target: "node22",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: getProtocolEsbuildAlias(repoRoot),
          external: ["electron", "@earendil-works/pi-coding-agent", "ws"],
          logLevel: "silent"
        }),
        build({
          stdin: {
            contents: [
              'export * from "./src/renderer/components/ui/PaneErrorBoundary.tsx";',
              'export * from "./src/renderer/lib/client.ts";',
              'export { BrandAppMenu } from "./src/renderer/components/BrandAppMenu.tsx";',
              'export { CoworkTab } from "./src/renderer/components/settings/PreferencesTabs.tsx";',
              'export { DeveloperTab } from "./src/renderer/components/settings/SystemAndDevTabs.tsx";',
              'export { SystemUpdateSection } from "./src/renderer/components/settings/SystemUpdateSection.tsx";',
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: webOutFile,
          bundle: true,
          splitting: false,
          platform: "browser",
          format: "esm",
          target: "es2022",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          alias: getProtocolEsbuildAlias(repoRoot),
          external: [
            "react",
            "react/*",
            "react-dom",
            "react-dom/*",
            "lucide-react",
            "zustand",
            "zustand/*",
            "react-markdown",
            "remark-gfm",
            "shiki",
            "@tanstack/react-virtual"
          ],
          loader: { ".css": "empty" },
          plugins: [zustandWrapperPlugin, xtermStubPlugin],
          logLevel: "silent"
        })
      ]);

      assert.equal(nodeRes.errors.length, 0);
      assert.equal(webRes.errors.length, 0);

      const [hubTypes, hubClient, agentBridgeMod, equaxisServicesMod, nativeClientMod, webMod] =
        await Promise.all([
          import(pathToFileURL(path.join(nodeOutDir, "hubTypes.mjs")).href),
          import(pathToFileURL(path.join(nodeOutDir, "hubClient.mjs")).href),
          import(pathToFileURL(path.join(nodeOutDir, "agentBridge.mjs")).href),
          import(pathToFileURL(path.join(nodeOutDir, "equaxisServices.mjs")).href),
          import(pathToFileURL(path.join(nodeOutDir, "nativeClient.mjs")).href),
          import(pathToFileURL(webOutFile).href)
        ]);

      return {
        hubTypes,
        hubClient,
        AgentBridge: agentBridgeMod.AgentBridge,
        EquaxisServices: equaxisServicesMod.EquaxisServices,
        NativeClient: nativeClientMod.NativeClient,
        webMod
      };
    })();
  }
  return await compiledPromise;
}

test("M14-7 EventCursorRingBuffer partitions by sessionId so A bursts never evict B and handles exact gap edge", async () => {
  const { hubTypes } = await loadM14Wave1Modules();
  const { EventCursorRingBuffer } = hubTypes;

  const ring = new EventCursorRingBuffer(128, { maxTotalEntries: 1024 });

  const bEvents = [];
  for (let i = 1; i <= 3; i += 1) {
    bEvents.push(ring.push({ sessionId: "sess-B", type: "text_delta", text: `B-${i}` }));
  }

  for (let i = 1; i <= 5000; i += 1) {
    ring.push({ sessionId: "sess-A", type: "text_delta", text: `A-${i}` });
  }

  // 会话 B 未丢失任何事件，且连续消费 gap === false
  const bAfter1 = ring.getSince(bEvents[0].cursor, "sess-B", 20);
  assert.equal(bAfter1.gap, false);
  assert.deepEqual(
    bAfter1.events.map((ev) => ev.text),
    ["B-2", "B-3"]
  );

  // 总缓冲条数不超过 maxTotalEntries（A 被淘汰至约配额）
  assert.ok(ring.size <= 1024, `总缓冲条目 (${ring.size}) 必须受到全局配额约束`);

  // 会话 A 自身被环形淘汰的游标区间应触发 gap === true，且边界 evictedMaxCursor 不误报 gap
  const aFull = ring.getSince(0, "sess-A", 200);
  assert.equal(aFull.events.length, 128);
  const aStale = ring.getSince(bEvents[2].cursor + 1, "sess-A", 50);
  assert.equal(aStale.gap, true);
  const aBoundary = ring.getSince(aFull.oldestCursor - 1, "sess-A", 200);
  assert.equal(aBoundary.gap, false);
  assert.equal(aBoundary.events.length, 128);
});

test("M14-8 AdaptivePollBackoff limits idle polling under 60 requests in 60s and wakePoll resets immediately", async (t) => {
  const { hubTypes, hubClient } = await loadM14Wave1Modules();
  const { AdaptivePollBackoff } = hubTypes;
  const { HubDaemonBackend } = hubClient;

  // 1. 纯退避序列验证（100 -> 200 -> 400 -> 800 -> 1600 -> 2000ms），60 秒空闲窗触发次数 < 60
  const backoff = new AdaptivePollBackoff({ minIntervalMs: 100, maxIntervalMs: 2000, factor: 2 });
  assert.equal(backoff.currentDelayMs(), 100);

  let elapsedMs = 0;
  let pollCount = 0;
  while (elapsedMs < 60_000) {
    pollCount += 1;
    const waitMs = backoff.onPollResult({ active: false });
    elapsedMs += waitMs;
  }
  assert.equal(backoff.currentDelayMs(), 2000);
  assert.ok(pollCount < 60, `60s 空闲周期轮询次数 (${pollCount}) 应显著低于 60 次`);

  // 活动事件/reset 时立即恢复 100ms
  assert.equal(backoff.onPollResult({ active: true }), 100);
  assert.equal(backoff.currentDelayMs(), 100);
  backoff.onPollResult({ active: false });
  assert.equal(backoff.reset(), 100);

  // 2. HubDaemonSessionAdapter 真实集成：空闲后退避，prompt/wakePoll 瞬间复位
  let getEventsCalls = 0;
  const mockHub = {
    async attach() {
      return { ok: true };
    },
    async listSessions() {
      return [];
    },
    async ensureSession() {
      return {
        session: {
          sessionId: "sess-backoff",
          cwd: process.cwd(),
          isRunning: false,
          pendingApprovals: []
        }
      };
    },
    async getEvents() {
      getEventsCalls += 1;
      return { events: [], latestCursor: 0, gap: false, hasMore: false };
    },
    async getSessionState() {
      return { isRunning: false };
    },
    async promptSession() {
      return { ok: true, accepted: true, disposition: "started" };
    },
    async abortSession() {},
    async detach() {}
  };

  const adapter = new HubDaemonBackend({
    client: mockHub,
    pollIntervalMs: 15,
    maxPollIntervalMs: 120
  });
  t.after(async () => {
    await adapter.detach();
  });

  await adapter.start({ sessionId: "sess-backoff", cwd: process.cwd() });
  assert.equal(adapter.getCurrentPollIntervalMs(), 15);

  // 等待若干轮空闲轮询完成退避至 120ms（最多等 600ms）
  const deadline = Date.now() + 800;
  while (adapter.getCurrentPollIntervalMs() < 120 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(adapter.getCurrentPollIntervalMs(), 120);
  assert.ok(getEventsCalls >= 3);

  // 交互发送立即唤醒并复位间隔至 minIntervalMs (15ms)
  await adapter.prompt({ message: "ping" });
  assert.equal(adapter.getCurrentPollIntervalMs(), 15);
});

test("M14-9 AgentBridge LRU evicts oldest idle runtimes, protects busy/viewed sessions, and hot-restarts with sessionFile", async (t) => {
  const { AgentBridge, EquaxisServices, NativeClient } = await loadM14Wave1Modules();

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-m14-lru-"));
  const policiesFile = path.join(tempDir, "connector-policies.json");
  fs.writeFileSync(policiesFile, "{}", "utf8");
  const sessionFileS1 = path.join(tempDir, "sess-1.jsonl");

  let virtualNowMs = 1_000_000;
  const startHistory = [];
  const stopHistory = [];
  const backends = new Map();

  const nativeClient = new NativeClient({
    desktopRoot,
    repoRoot,
    binaryPath: path.join(tempDir, "nonexistent-native.exe")
  });
  const services = new EquaxisServices({ repoRoot });

  const bridge = new AgentBridge({
    repoRoot,
    nativeClient,
    services,
    connectorPoliciesFile: policiesFile,
    mcpServersFile: path.join(tempDir, "mcp-servers.json"),
    hooksGlobalFile: path.join(tempDir, "hooks.json"),
    userSkillsDir: path.join(tempDir, "skills"),
    maxActiveRuntimes: 6,
    idleTtlMs: 15 * 60_000,
    runtimeSweepIntervalMs: 0,
    nowImpl: () => virtualNowMs,
    backendFactory: (ctx) => {
      const listeners = new Set();
      let alive = true;
      let running = false;
      let approvals = [];
      const backend = {
        kind: "pi",
        async start(opts) {
          startHistory.push({ sessionId: opts.sessionId, sessionFile: opts.sessionFile });
        },
        async stop(opts) {
          stopHistory.push({ sessionId: ctx.sessionId, terminateRemote: Boolean(opts?.terminateRemote) });
          alive = false;
        },
        isAlive: () => alive,
        async prompt() {
          return { disposition: "started" };
        },
        async abort() {},
        async getState() {
          return { isRunning: running };
        },
        getPendingApprovals: () => approvals,
        onEvent(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        // 测试辅助方法
        setTestRunning(val) {
          running = val;
          for (const fn of listeners) fn({ sessionId: ctx.sessionId, type: "status", isRunning: val });
        },
        setTestApprovals(items) {
          approvals = items;
        }
      };
      backends.set(ctx.sessionId, backend);
      return backend;
    }
  });

  t.after(async () => {
    await bridge.dispose();
    await nativeClient.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 1. 依次向 10 个会话发消息（每个推进 1,000ms），并发总数始终控制在 <= 6，且最久未活跃的 s1..s4 被淘汰
  for (let i = 1; i <= 10; i += 1) {
    virtualNowMs += 1_000;
    const sessionId = `sess-${i}`;
    await bridge.agentSend({
      sessionId,
      cwd: tempDir,
      ...(i === 1 ? { sessionFile: sessionFileS1 } : {}),
      message: `hello-${i}`,
      permissionMode: "default"
    });
    assert.ok(
      bridge.getActiveRuntimeCount() <= 6,
      `第 ${i} 个会话后活跃 Runtime 数 (${bridge.getActiveRuntimeCount()}) 必须 <= 6`
    );
  }

  assert.equal(bridge.getActiveRuntimeCount(), 6);
  assert.deepEqual(
    bridge.getActiveRuntimeIds(),
    ["sess-5", "sess-6", "sess-7", "sess-8", "sess-9", "sess-10"]
  );
  assert.deepEqual(
    stopHistory.map((s) => s.sessionId),
    ["sess-1", "sess-2", "sess-3", "sess-4"]
  );
  assert.ok(stopHistory.every((s) => s.terminateRemote === false));

  // 2. 验证保护机制：运行中 (sess-5)、待审批 (sess-6)、显式保护 (sess-7) 与当前视图活跃 (viewed) 不被回收
  backends.get("sess-5").setTestRunning(true);
  backends.get("sess-6").setTestApprovals([{ id: "appr-hold", toolName: "bash", summary: "run", riskLevel: "medium" }]);
  bridge.setProtectedSessionIds(["sess-7"]);

  const viewedDetail = await bridge.sessionsCreate({ cwd: tempDir });
  const viewedSessionId = viewedDetail.session.id;
  virtualNowMs += 1_000;
  await bridge.agentSend({
    sessionId: viewedSessionId,
    cwd: tempDir,
    sessionFile: viewedDetail.session.path,
    message: "viewed",
    permissionMode: "default"
  });
  await bridge.sessionsRead({ sessionPath: viewedDetail.session.path });

  // 启动第 7 个会话时即已触发容量 LRU：跳过运行中(sess-5)、待审批(sess-6)、受保护(sess-7)，自动逐出 sess-8
  assert.equal(bridge.getActiveRuntimeCount(), 6);
  assert.equal(bridge.getActiveRuntimeIds().includes("sess-8"), false, "sess-8 应在容量超限 LRU 时优先被回收");
  assert.ok(stopHistory.some((s) => s.sessionId === "sess-8" && s.terminateRemote === false));

  // 时间推进超过 idleTtlMs (15 分钟)，触发 TTL 清理剩余未受保护空闲会话 sess-9 / sess-10
  virtualNowMs += 20 * 60_000;
  const ttlEvicted = await bridge.evictIdleRuntimes({ reason: "ttl" });
  assert.ok(ttlEvicted.includes("sess-9"));
  assert.ok(ttlEvicted.includes("sess-10"));
  assert.equal(ttlEvicted.includes("sess-5"), false, "运行中会话不得被回收");
  assert.equal(ttlEvicted.includes("sess-6"), false, "存在待审批会话不得被回收");
  assert.equal(ttlEvicted.includes("sess-7"), false, "受保护会话不得被回收");
  assert.equal(ttlEvicted.includes(viewedSessionId), false, "当前视图查看中的会话不得被回收");

  // 3. 再次向已淘汰的 sess-1 发送消息（不显式传 sessionFile），应自动回填历史 sessionFile 热拉起
  const beforeRestartCount = startHistory.filter((h) => h.sessionId === "sess-1").length;
  await bridge.agentSend({
    sessionId: "sess-1",
    cwd: tempDir,
    message: "resume-after-evict",
    permissionMode: "default"
  });
  const s1Starts = startHistory.filter((h) => h.sessionId === "sess-1");
  assert.equal(s1Starts.length, beforeRestartCount + 1);
  assert.equal(s1Starts[s1Starts.length - 1].sessionFile, sessionFileS1);
});

test("M14-10 PaneErrorBoundary sanitizes secrets, isolates pane failure from healthy siblings, and recovers on retry/resetKey", async () => {
  const { webMod } = await loadM14Wave1Modules();
  const { PaneErrorBoundary, sanitizePaneErrorMessage } = webMod;

  // 1. 敏感信息脱敏与超长错误文本截取
  const rawErr = new Error(
    "Failed chunk https://user:superSecretPwd@cdn.local/chunk.js Bearer top_secret_jwt_123456 sk-liveKeyABCDEFGH ghp_1234567890abcdef"
  );
  const sanitized = sanitizePaneErrorMessage(rawErr);
  assert.equal(sanitized.includes("superSecretPwd"), false);
  assert.equal(sanitized.includes("top_secret_jwt_123456"), false);
  assert.equal(sanitized.includes("sk-liveKeyABCDEFGH"), false);
  assert.equal(sanitized.includes("ghp_1234567890abcdef"), false);
  assert.ok(sanitized.includes("[REDACTED]"));
  assert.ok(sanitizePaneErrorMessage("x".repeat(400)).length <= 240);

  // 2. React 类组件实例：异常捕获 -> 局部降级渲染（兄弟正常） -> 重试与 resetKey 恢复
  const capturedCallbacks = [];
  const boundary = new PaneErrorBoundary({
    paneId: "diff",
    paneTitle: "变更对比",
    isZh: true,
    resetKey: "diff:sess-1",
    children: React.createElement("div", { "data-testid": "diff-ok-child" }, "Healthy Diff View"),
    onError: (err) => capturedCallbacks.push(err.message)
  });

  // 正常状态下直接渲染子树
  const healthyHtml = renderToStaticMarkup(boundary.render());
  assert.ok(healthyHtml.includes('data-testid="diff-ok-child"'));

  // 模拟子组件抛错触发 getDerivedStateFromError + componentDidCatch
  const nextState = PaneErrorBoundary.getDerivedStateFromError(rawErr);
  boundary.state = { ...boundary.state, ...nextState };
  boundary.componentDidCatch(rawErr, { componentStack: "<ChangesPane>" });
  assert.equal(capturedCallbacks.length, 1);

  // 降级卡片与健康兄弟窗格同屏并列渲染，确认互不影响且带重试与复制按钮
  const isolatedHtml = renderToStaticMarkup(
    React.createElement(
      "div",
      { "data-testid": "workspace-split" },
      React.createElement("div", { "data-testid": "healthy-chat-sibling" }, "Chat Remains Live"),
      boundary.render()
    )
  );
  assert.ok(isolatedHtml.includes('data-testid="healthy-chat-sibling"'));
  assert.ok(isolatedHtml.includes("Chat Remains Live"));
  assert.ok(isolatedHtml.includes('role="alert"'));
  assert.ok(isolatedHtml.includes('data-testid="pane-error-boundary-diff"'));
  assert.ok(isolatedHtml.includes('data-testid="pane-error-retry-diff"'));
  assert.ok(isolatedHtml.includes('data-testid="pane-error-copy-diff"'));
  assert.equal(isolatedHtml.includes("superSecretPwd"), false);

  // 触发 retry 复原（mock setState 同构同步更新）
  boundary.setState = (updater) => {
    const patch = typeof updater === "function" ? updater(boundary.state, boundary.props) : updater;
    boundary.state = { ...boundary.state, ...patch };
  };
  boundary.handleRetry();
  assert.equal(boundary.state.hasError, false);
  const recoveredByRetryHtml = renderToStaticMarkup(boundary.render());
  assert.ok(recoveredByRetryHtml.includes('data-testid="diff-ok-child"'));

  // 再次报错后变更 resetKey 自动复位
  boundary.state = { ...boundary.state, ...PaneErrorBoundary.getDerivedStateFromError(new Error("Boom")) };
  boundary.props = { ...boundary.props, resetKey: "diff:sess-2" };
  boundary.componentDidUpdate({ ...boundary.props, resetKey: "diff:sess-1" });
  assert.equal(boundary.state.hasError, false);

  // 3. 源码接线覆盖检查（CodeWorkspace / MiniPaneRail / ChatMessageShared / AppPreviewPane）
  for (const relPath of [
    "src/renderer/components/CodeWorkspace.tsx",
    "src/renderer/components/MiniPaneRail.tsx",
    "src/renderer/components/chat/ChatMessageShared.tsx",
    "src/renderer/components/AppPreviewPane.tsx"
  ]) {
    const src = fs.readFileSync(path.join(desktopRoot, relPath), "utf8");
    assert.ok(src.includes("<PaneErrorBoundary"), `${relPath} 必须包裹 <PaneErrorBoundary>`);
  }
});

test("M14-11 Web Bridge client explicitly rejects openPath and hides local open buttons when isElectron is false", async (t) => {
  const { webMod } = await loadM14Wave1Modules();
  const {
    WEB_BRIDGE_UNSUPPORTED_CODE,
    createHttpBridgeClient,
    disposeDesktopClient,
    getDesktopClient,
    BrandAppMenu,
    CoworkTab,
    DeveloperTab,
    SystemUpdateSection,
    useDesktopStore
  } = webMod;

  const prevWindow = globalThis.window;
  const prevEquaxis = prevWindow?.equaxis;

  t.after(() => {
    disposeDesktopClient();
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
      if (prevEquaxis !== undefined) globalThis.window.equaxis = prevEquaxis;
    }
  });

  // 1. 无 window.equaxis 时走 Web Bridge 模式，调用 openPath 明确抛出 WEB_BRIDGE_UNSUPPORTED 错误
  globalThis.window = { location: { protocol: "http:", host: "127.0.0.1:30142" } };
  disposeDesktopClient();

  const webClient = getDesktopClient();
  assert.equal(webClient.isElectron, false);
  await assert.rejects(
    () => webClient.openPath("D:/test/project"),
    (err) => err?.code === WEB_BRIDGE_UNSUPPORTED_CODE && /Electron/i.test(err.message)
  );
  await assert.rejects(
    () => createHttpBridgeClient().openPath("/tmp"),
    (err) => err?.code === WEB_BRIDGE_UNSUPPORTED_CODE
  );

  // 准备 store 基础状态用于 SSR 验证 Web Bridge vs Electron 界面门控
  const curState = useDesktopStore.getState();
  useDesktopStore.setState({
    cwd: "D:/test/project",
    locale: "zh",
    settings: {
      ...curState.settings,
      cowork: {
        ...curState.settings.cowork,
        artifactsDir: "D:/test/artifacts",
        trustedFolders: ["D:/test/trusted-a"]
      }
    }
  });

  // 2. Web Bridge 模式 (isElectron === false) 下本地目录打开按钮全部隐藏
  const webBrandMenuHtml = renderToStaticMarkup(React.createElement(BrandAppMenu, { defaultOpen: true }));
  assert.equal(webBrandMenuHtml.includes('data-testid="brand-menu-open-folder"'), false);

  const webCoworkHtml = renderToStaticMarkup(React.createElement(CoworkTab));
  assert.ok(webCoworkHtml.includes("D:/test/artifacts"), "路径文本应保留只读显示");
  assert.equal(webCoworkHtml.includes(">打开<"), false);
  assert.equal(webCoworkHtml.includes('title="打开目录"'), false);

  const webDevHtml = renderToStaticMarkup(React.createElement(DeveloperTab));
  assert.equal(webDevHtml.includes("<span>~/.equaxis</span>"), false);

  const webUpdateHtml = renderToStaticMarkup(
    React.createElement(SystemUpdateSection, {
      isZh: true,
      updateStatus: { ok: true, currentVersion: "1.5.0", latestVersion: "1.5.1", hasUpdate: true, checkedAt: "" },
      downloadResult: {
        ok: true,
        version: "1.5.1",
        channel: "stable",
        filePath: "D:/test/Equaxis-Setup.exe",
        sha256Hex: "abcd",
        differentialUsed: false,
        resumedFromBytes: 0,
        bytesDownloaded: 100,
        totalBytes: 100
      },
      installResult: null,
      downloadingUpdate: false,
      installingUpdate: false,
      canOpenExternal: true,
      canOpenPath: false,
      formatBytes: (n) => `${n} B`,
      onDownloadUpdate: () => {},
      onInstallUpdate: () => {},
      onOpenExternal: () => {},
      onOpenPath: () => {}
    })
  );
  assert.equal(webUpdateHtml.includes("打开暂存文件"), false);

  // 3. Electron 模式 (isElectron === true) 下正常渲染打开按钮
  disposeDesktopClient();
  globalThis.window = {
    location: { protocol: "http:", host: "127.0.0.1:30142" },
    equaxis: {
      isElectron: true,
      platform: "win32",
      openPath: async () => {},
      openExternal: async () => {}
    }
  };
  const electronBrandMenuHtml = renderToStaticMarkup(React.createElement(BrandAppMenu, { defaultOpen: true }));
  assert.ok(electronBrandMenuHtml.includes('data-testid="brand-menu-open-folder"'));

  const electronCoworkHtml = renderToStaticMarkup(React.createElement(CoworkTab));
  assert.ok(electronCoworkHtml.includes(">打开<"));
  assert.ok(electronCoworkHtml.includes('title="打开目录"'));

  const electronDevHtml = renderToStaticMarkup(React.createElement(DeveloperTab));
  assert.ok(electronDevHtml.includes("<span>~/.equaxis</span>"));
});
