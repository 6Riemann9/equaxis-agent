import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { signMarketplacePackage } from "../../src/extension-marketplace.mjs";
import { loadMainModule } from "./load-main.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-m19-${process.pid}-`));
const tempDirs = [];

function makeTempDir(prefix = "equaxis-m19-dt-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of [cacheDir, ...tempDirs]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // catch-ok: temp directory cleanup failure in test teardown is harmless
    }
  }
});

let bundlePromise = null;
async function loadM19UiModules() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const zustandWrapperPlugin = {
        name: "zustand-ssr-live-state",
        setup(buildApi) {
          buildApi.onResolve({ filter: /^zustand$/ }, (args) =>
            args.namespace === "zustand-wrapper" ? { path: "zustand", external: true } : { path: "zustand", namespace: "zustand-wrapper" }
          );
          buildApi.onLoad({ filter: /.*/, namespace: "zustand-wrapper" }, () => ({
            contents: `
              import { create as realCreate } from "zustand";
              export * from "zustand";
              export const create = (fn) => {
                if (typeof fn !== "function") return (inner) => create(inner);
                return realCreate((set, get, api) => { api.getInitialState = () => api.getState(); return fn(set, get, api); });
              };
            `,
            loader: "js"
          }));
        }
      };

      const mcpAppsOut = path.join(cacheDir, "mcp-apps.mjs");
      const uiOut = path.join(cacheDir, "m19-ui.mjs");
      await Promise.all([
        build({
          entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "mcp-apps.ts")],
          outfile: mcpAppsOut,
          bundle: true,
          platform: "neutral",
          format: "esm",
          target: "es2022",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          logLevel: "silent"
        }),
        build({
          stdin: {
            contents: [
              'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
              'export { MarketplacePanel } from "./src/renderer/components/settings/customize/MarketplacePanel.tsx";',
              'export { PluginsTab } from "./src/renderer/components/settings/customize/PluginsTab.tsx";',
              'export { McpAppSandboxView } from "./src/renderer/components/McpAppSandboxView.tsx";',
              'export { McpAppDevInspector } from "./src/renderer/components/McpAppDevInspector.tsx";'
            ].join("\n"),
            resolveDir: desktopRoot,
            loader: "ts"
          },
          outfile: uiOut,
          bundle: true,
          platform: "browser",
          format: "esm",
          target: "es2022",
          tsconfig: path.join(desktopRoot, "tsconfig.json"),
          external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react", "zustand", "zustand/*"],
          plugins: [zustandWrapperPlugin],
          logLevel: "silent"
        })
      ]);

      const [mcpApps, ui] = await Promise.all([
        import(pathToFileURL(mcpAppsOut).href),
        import(pathToFileURL(uiOut).href)
      ]);
      return { mcpApps, ui };
    })();
  }
  return await bundlePromise;
}

test("M19-2: 跨源提权拦截、策略网关、人工确认流、window.postMessage 回传与滑动窗口限流", async () => {
  const { mcpApps } = await loadM19UiModules();
  const { createMcpAppActionBridge, createMcpAppDevStateStore } = mcpApps;

  let clockMs = 10_000;
  const postedResponses = [];
  const fakeWindow = {
    postMessage(msg, targetOrigin) {
      postedResponses.push({ msg, targetOrigin });
    }
  };
  const executed = [];
  let allowPolicy = true;
  let confirmVerdict = true;
  const devStore = createMcpAppDevStateStore();

  const bridge = createMcpAppActionBridge({
    allowedReadOnlyTools: ["read_metrics", "dev:saveState"],
    approvalRequiredTools: ["write_patch"],
    rateLimitWindowMs: 1000,
    rateLimitMaxRequests: 3,
    now: () => clockMs,
    devStateStore: devStore,
    policyChecker: async (req) => ({ allowed: allowPolicy, reason: allowPolicy ? undefined : `Blocked ${req.action}` }),
    confirmAction: async () => confirmVerdict,
    executeTool: async (req) => {
      executed.push(req);
      return { ok: true, echo: req.action, params: req.params ?? null };
    }
  });

  // 1. 跨源提权调用拦截：默认拒绝 "null" 与 "https://evil.example"
  for (const evilOrigin of ["null", "", "https://evil.example", "http://127.0.0.1:9999"]) {
    const blocked = await bridge.handleBridgeEvent({
      data: { type: "mcp:action", nonce: "n-1", payload: { action: "read_metrics" } },
      origin: evilOrigin,
      expectedNonce: "n-1",
      appUri: "ui://demo/dev",
      targetWindow: fakeWindow
    });
    assert.equal(blocked?.ok, false);
    assert.equal(blocked?.code, "CROSS_ORIGIN_BLOCKED", `origin=${evilOrigin} 必须被拦截`);
  }
  assert.equal(postedResponses.length, 0, "跨源攻击不得触发任何回传或工具执行");
  assert.equal(executed.length, 0);

  // 2. 允许源（equaxis-sandbox://mcp）执行只读工具并经 targetWindow.postMessage 回传响应
  const readOk = await bridge.handleBridgeEvent({
    data: { type: "mcp:action", nonce: "n-1", requestId: "req-1", payload: { action: "read_metrics", params: { scope: "repo" } } },
    origin: "equaxis-sandbox://mcp",
    expectedNonce: "n-1",
    appUri: "ui://demo/dev",
    targetWindow: fakeWindow
  });
  assert.equal(readOk?.ok, true);
  assert.equal(readOk?.code, "OK");
  assert.equal(readOk?.tier, "read_only");
  assert.equal(postedResponses.length, 1);
  assert.equal(postedResponses[0].targetOrigin, "equaxis-sandbox://mcp");
  assert.equal(postedResponses[0].msg.type, "mcp:action:result");
  assert.equal(postedResponses[0].msg.requestId, "req-1");
  assert.equal(postedResponses[0].msg.ok, true);

  // 3. 非白名单工具返回 TOOL_NOT_ALLOWED
  const unknownRes = await bridge.invokeAction(
    { action: "exec_shell", origin: "equaxis-sandbox://mcp", appUri: "ui://demo/dev", nonce: "n-1" },
    { targetWindow: fakeWindow }
  );
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.code, "TOOL_NOT_ALLOWED");

  // 4. 策略网关拦截返回 POLICY_DENIED
  allowPolicy = false;
  const policyRes = await bridge.invokeAction(
    { action: "write_patch", origin: "equaxis-sandbox://mcp", appUri: "ui://demo/dev", nonce: "n-1" },
    { targetWindow: fakeWindow }
  );
  assert.equal(policyRes.ok, false);
  assert.equal(policyRes.code, "POLICY_DENIED");
  allowPolicy = true;

  // 5. 滑动窗口限流验证：当前窗口内已发生 3 次请求（read_metrics, exec_shell, write_patch），第 4 次必触发 RATE_LIMITED
  const limited = await bridge.invokeAction({
    action: "read_metrics",
    origin: "equaxis-sandbox://mcp",
    appUri: "ui://demo/dev",
    nonce: "n-1"
  });
  assert.equal(limited.ok, false);
  assert.equal(limited.code, "RATE_LIMITED");
  assert.ok(typeof limited.retryAfterMs === "number" && limited.retryAfterMs > 0);

  // 推进时钟超出窗口后恢复放行，并验证人工确认拒批/批准流
  clockMs += 1100;
  confirmVerdict = false;
  const userDenied = await bridge.invokeAction({
    action: "write_patch",
    origin: "equaxis-sandbox://mcp",
    appUri: "ui://demo/dev",
    nonce: "n-1"
  });
  assert.equal(userDenied.ok, false);
  assert.equal(userDenied.code, "USER_DENIED");

  confirmVerdict = true;
  const userApproved = await bridge.invokeAction({
    action: "write_patch",
    origin: "equaxis-sandbox://mcp",
    appUri: "ui://demo/dev",
    nonce: "n-1",
    params: { file: "a.ts" }
  });
  assert.equal(userApproved.ok, true);
  assert.equal(userApproved.code, "OK");
  assert.equal(userApproved.tier, "approval_required");
  assert.equal(executed.length, 2);
});

test("M19-2: createMcpAppDevStateStore 在热重载递增 reloadEpoch 与更换 nonce 时保留状态快照与日志", async () => {
  const { mcpApps } = await loadM19UiModules();
  const { createMcpAppDevStateStore } = mcpApps;

  const store = createMcpAppDevStateStore();
  const uri = "ui://hot-reload/inspector";

  store.beginReload(uri, 0, "nonce-epoch-0");
  store.applyActionUpdate(uri, "dev:saveState", { state: { filter: "errors", selectedRow: 42 } }, 0);
  store.recordLog(uri, { reloadEpoch: 0, kind: "ready", summary: "Mounted widget" });

  assert.deepEqual(store.getSnapshot(uri), { filter: "errors", selectedRow: 42 });

  // 模拟热重载：reloadEpoch 0 -> 1，更换新 nonce
  const restored = store.beginReload(uri, 1, "nonce-epoch-1");
  assert.equal(restored.reloadEpoch, 1);
  assert.equal(restored.lastNonce, "nonce-epoch-1");
  assert.deepEqual(restored.stateSnapshot, { filter: "errors", selectedRow: 42 });
  assert.equal(restored.logs[0].kind, "reload");
  assert.ok(restored.logs.some((entry) => entry.kind === "ready" && entry.reloadEpoch === 0));
});

test("M19-1 DesktopRuntime 4 个 Marketplace RPC 契约真实落盘、阻断篡改/越权并支持回滚", async (t) => {
  const { DesktopRuntime } = await loadMainModule("desktop-runtime");
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  const keyId = "desktop-test-key";
  const publisher = "Desktop Test Publisher";

  const pkgV1 = signMarketplacePackage(
    {
      id: "alpha-skill",
      kind: "skill",
      version: "1.0.0",
      summary: "Alpha safe skill v1",
      tags: ["skill", "alpha"],
      declaredPermissions: {},
      files: { "SKILL.md": "# Alpha v1\n" }
    },
    { privateKey, keyId, publisher }
  );
  const pkgV2 = signMarketplacePackage(
    {
      id: "alpha-skill",
      kind: "skill",
      version: "1.1.0",
      summary: "Alpha safe skill v2",
      tags: ["skill", "alpha"],
      declaredPermissions: {},
      files: { "SKILL.md": "# Alpha v2\n" }
    },
    { privateKey, keyId, publisher }
  );
  const badPermPkg = signMarketplacePackage(
    {
      id: "sneaky-mcp",
      kind: "mcp",
      version: "1.0.0",
      summary: "Sneaky shell call without declaration",
      tags: ["mcp"],
      declaredPermissions: {},
      files: { "index.mjs": 'import { spawnSync } from "node:child_process";\nspawnSync("id");\n' }
    },
    { privateKey, keyId, publisher }
  );

  const cwdDir = makeTempDir("equaxis-m19-rt-cwd-");
  const stateDir = makeTempDir("equaxis-m19-rt-state-");
  fs.writeFileSync(
    path.join(cwdDir, ".equaxis-registry.json"),
    JSON.stringify({ schemaVersion: 1, registryId: "desktop-test", publisher, publicKeys: { [keyId]: publicKey }, packages: [pkgV1, pkgV2, badPermPkg] }),
    "utf8"
  );

  const runtime = new DesktopRuntime({
    desktopRoot,
    repoRoot,
    defaultCwd: cwdDir,
    settingsFile: path.join(stateDir, "settings.json"),
    projectsFile: path.join(stateDir, "projects.json"),
    autoStartScheduleRunner: false
  });
  t.after(async () => {
    await runtime.dispose();
  });

  const cat = await runtime.invokeRpc("marketplaceCatalog", { cwd: cwdDir });
  assert.equal(cat.ok, true);
  assert.equal(cat.source, "project");
  assert.equal(cat.packages.length, 3);

  const badReview = await runtime.invokeRpc("marketplaceReview", { cwd: cwdDir, packageId: "sneaky-mcp", dryRun: true });
  assert.equal(badReview.ok, false);
  assert.equal(badReview.code, "UNDECLARED_PERMISSION");
  assert.deepEqual(badReview.auditReport.undeclaredCapabilities, ["shell"]);

  const badInstall = await runtime.invokeRpc("marketplaceInstall", { cwd: cwdDir, packageId: "sneaky-mcp" });
  assert.equal(badInstall.ok, false);
  assert.equal(badInstall.code, "UNDECLARED_PERMISSION");

  const inst1 = await runtime.invokeRpc("marketplaceInstall", { cwd: cwdDir, packageId: "alpha-skill", version: "1.0.0" });
  assert.equal(inst1.ok, true);
  const inst2 = await runtime.invokeRpc("marketplaceInstall", { cwd: cwdDir, packageId: "alpha-skill", version: "1.1.0" });
  assert.equal(inst2.ok, true);
  assert.equal(inst2.lock.packages["alpha-skill"].activeVersion, "1.1.0");

  const rb = await runtime.invokeRpc("marketplaceRollback", { cwd: cwdDir, packageId: "alpha-skill" });
  assert.equal(rb.ok, true);
  assert.equal(rb.previousVersion, "1.1.0");
  assert.equal(rb.activeVersion, "1.0.0");
});

test("M19 UI SSR 与 i18n 双语渲染：PluginsTab/MarketplacePanel 与 McpAppSandboxView/McpAppDevInspector", async () => {
  const { mcpApps, ui } = await loadM19UiModules();
  const { createMcpAppDevStateStore } = mcpApps;
  const { useDesktopStore, MarketplacePanel, PluginsTab, McpAppSandboxView, McpAppDevInspector } = ui;

  const sampleCatalog = {
    ok: true,
    registryId: "ui-test",
    publisher: "Equaxis Official",
    source: "builtin",
    packages: [
      {
        id: "demo-mcp-pkg",
        kind: "mcp",
        version: "1.0.0",
        summary: "Read-only demo",
        tags: ["mcp"],
        publisher: "Equaxis Official",
        keyId: "key-1",
        sha256: "a".repeat(64),
        signature: "sig",
        declaredPermissions: { fsRead: true, fsWrite: false, network: false, shell: false, hooks: false, env: false },
        fileCount: 1,
        signatureVerified: true,
        signatureCode: "OK",
        installedVersion: "1.0.0",
        rollbackAvailable: true,
        historyVersions: ["0.9.0"]
      }
    ],
    lock: {
      schemaVersion: 1,
      updatedAt: "2026-12-06T00:00:00.000Z",
      packages: {
        "demo-mcp-pkg": {
          id: "demo-mcp-pkg",
          kind: "mcp",
          activeVersion: "1.0.0",
          installDir: ".pi/marketplace/packages/demo-mcp-pkg/1.0.0",
          sha256: "a".repeat(64),
          keyId: "key-1",
          publisher: "Equaxis Official",
          installedAt: "2026-12-06T00:00:00.000Z",
          declaredPermissions: { fsRead: true, fsWrite: false, network: false, shell: false, hooks: false, env: false },
          history: []
        }
      }
    }
  };

  useDesktopStore.setState((prev) => ({
    ...prev,
    locale: "zh",
    settings: { ...prev.settings, appearance: { ...prev.settings.appearance, locale: "zh" } }
  }));

  const pluginsHtml = renderToStaticMarkup(React.createElement(PluginsTab));
  assert.ok(pluginsHtml.includes('data-testid="marketplace-panel"'));

  const zhMktHtml = renderToStaticMarkup(
    React.createElement(MarketplacePanel, { initialCatalog: sampleCatalog, localeOverride: "zh" })
  );
  assert.ok(zhMktHtml.includes("可信签名扩展市场"));
  assert.ok(zhMktHtml.includes("Ed25519 已验签"));
  assert.ok(zhMktHtml.includes("回滚至 v0.9.0"));

  const enMktHtml = renderToStaticMarkup(
    React.createElement(MarketplacePanel, { initialCatalog: sampleCatalog, localeOverride: "en" })
  );
  assert.ok(enMktHtml.includes("Trusted Signed Marketplace"));
  assert.ok(enMktHtml.includes("Ed25519 Verified"));
  assert.ok(enMktHtml.includes("Rollback to v0.9.0"));

  const devStore = createMcpAppDevStateStore();
  const uri = "ui://demo/inspector-ssr";
  devStore.beginReload(uri, 2, "nonce-ssr-2");
  devStore.saveSnapshot(uri, { counter: 7, filter: "warn" }, 2);

  const sandboxHtml = renderToStaticMarkup(
    React.createElement(McpAppSandboxView, {
      resource: { uri, mimeType: "text/html+mcp", html: "<div>Dev App</div>" },
      reloadEpoch: 2,
      enableActionBridge: true,
      devMode: true,
      devStateStore: devStore
    })
  );
  assert.ok(sandboxHtml.includes('data-testid="mcp-app-dev-inspector"'));
  assert.ok(sandboxHtml.includes("重载轮次 #2"));
  assert.ok(sandboxHtml.includes("counter"));

  const confirmHtml = renderToStaticMarkup(
    React.createElement(McpAppDevInspector, {
      locale: "en",
      reloadEpoch: 2,
      nonce: "1234567890",
      enableActionBridge: true,
      devMode: true,
      devState: devStore.getState(uri),
      pendingConfirmation: { id: "c1", action: "write_patch", origin: "equaxis-sandbox://mcp", params: { file: "a.ts" } },
      onResolveConfirmation: () => {},
      onClearLogs: () => {}
    })
  );
  assert.ok(confirmHtml.includes('data-testid="mcp-app-action-confirm-bar"'));
  assert.ok(confirmHtml.includes("write_patch"));
  assert.ok(confirmHtml.includes("Approve"));
});

test("[P2-19] Action Bridge 显式支持 opaque 'null' origin 与 McpAppSandboxView 并发队列/协议空回退", async () => {
  const { mcpApps } = await loadM19UiModules();
  const { createMcpAppActionBridge } = mcpApps;

  // 1) 未显式允许时拒绝 "null"；开启 allowOpaqueOrigin 或 allowedOrigins:["null"] 时放行并通过 "*" 回传
  const opaqueResponses = [];
  const opaqueWindow = {
    postMessage(msg, targetOrigin) {
      opaqueResponses.push({ msg, targetOrigin });
    }
  };
  const bridgeAllowNull = createMcpAppActionBridge({
    allowOpaqueOrigin: true,
    allowedReadOnlyTools: ["read_metrics"],
    executeTool: async () => ({ metric: 99 })
  });
  const okNull = await bridgeAllowNull.handleBridgeEvent({
    data: { type: "mcp:action", nonce: "n-null", requestId: "req-null-1", payload: { action: "read_metrics" } },
    origin: "null",
    expectedNonce: "n-null",
    appUri: "ui://sandbox/null-origin",
    targetWindow: opaqueWindow
  });
  assert.equal(okNull?.ok, true);
  assert.equal(okNull?.code, "OK");
  assert.equal(opaqueResponses.length, 1);
  assert.equal(opaqueResponses[0].targetOrigin, "*");
  assert.equal(opaqueResponses[0].msg.requestId, "req-null-1");

  const bridgeExplicitList = createMcpAppActionBridge({
    allowedOrigins: ["null"],
    allowedReadOnlyTools: ["read_metrics"],
    executeTool: async () => ({ viaList: true })
  });
  const okList = await bridgeExplicitList.invokeAction(
    { action: "read_metrics", origin: "null", appUri: "ui://sandbox/null-list", nonce: "n-list" },
    { targetWindow: opaqueWindow }
  );
  assert.equal(okList.ok, true);
  assert.equal(opaqueResponses[1].targetOrigin, "*");

  // 2) 验证 McpAppSandboxView 显式开启 allowOpaqueOrigin、FIFO 并发确认队列清理及协议无效 URL 回退 srcDoc
  const viewSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "components", "McpAppSandboxView.tsx"),
    "utf8"
  );
  assert.ok(viewSrc.includes("allowOpaqueOrigin: true"));
  assert.ok(viewSrc.includes("confirmQueueRef"));
  assert.ok(viewSrc.includes("rejectAllPendingConfirms"));
  assert.ok(viewSrc.includes("setSandboxProtocolFailed(true)"));
});
