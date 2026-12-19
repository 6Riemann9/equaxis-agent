import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withIsolatedHome } from "../../tests/helpers/isolated-home.mjs";

let suiteHome;
before(() => {
  suiteHome = withIsolatedHome(null, "equaxis-overhaul-home-");
});
after(async () => {
  await suiteHome?.restore();
});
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
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-overhaul-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: best-effort cleanup of process-local esbuild test cache
  }
});

let compiledPromise = null;
async function loadCompiledModules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
      const nodeOutDir = path.join(cacheDir, "node");
      const webOutFile = path.join(cacheDir, "renderer-overhaul.mjs");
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
            pathUtils: path.join(desktopRoot, "src", "shared", "path-utils.ts"),
            winHelpers: path.join(desktopRoot, "src", "main", "window-shell-helpers.ts"),
            configSig: path.join(desktopRoot, "src", "main", "agent-bridge", "config-signature.ts")
          },
          outdir: nodeOutDir,
          outExtension: { ".js": ".mjs" },
          bundle: true,
          splitting: false,
          platform: "node",
          format: "esm",
          target: "node22",
          alias: getProtocolEsbuildAlias(repoRoot),
          external: ["electron"],
          logLevel: "silent"
        }),
        build({
          stdin: {
            contents: [
              'export * from "./src/renderer/lib/useImeSafeEnter.ts";',
              'export * from "./src/renderer/store/slices/session-helpers.ts";',
              'export { SettingsModal } from "./src/renderer/components/SettingsModal.tsx";',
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

      const [pathUtils, winHelpers, configSig, webMod] = await Promise.all([
        import(pathToFileURL(path.join(nodeOutDir, "pathUtils.mjs")).href),
        import(pathToFileURL(path.join(nodeOutDir, "winHelpers.mjs")).href),
        import(pathToFileURL(path.join(nodeOutDir, "configSig.mjs")).href),
        import(pathToFileURL(webOutFile).href)
      ]);
      return { pathUtils, winHelpers, configSig, webMod };
    })();
  }
  return await compiledPromise;
}

const [{ pathUtils, winHelpers, configSig, webMod }, { testDesktopNotification }, { createDefaultDesktopSettings }] =
  await Promise.all([
    loadCompiledModules(),
    loadMainModule("notifications-service"),
    loadMainModule("desktop-settings")
  ]);

test("path-utils: Windows 盘符大小写与斜杠差异规范化与 POSIX 严格区分大小写", () => {
  assert.equal(
    pathUtils.isSameFsPath("D:\\Work\\MyApp/", "d:/work/myapp", "win32"),
    true
  );
  assert.equal(
    pathUtils.normalizeFsPath("C:\\\\", "win32"),
    "c:/"
  );
  assert.equal(
    pathUtils.isSameFsPath("/Users/Dev/App/", "/users/dev/app", "darwin"),
    false
  );
  assert.equal(pathUtils.isSameFsPath("", "D:/Work", "win32"), false);
});

test("window-shell-helpers: encodeRfc2047Header 与 sendNtfy 中文标题安全发送不抛 ByteString 异常", async () => {
  const encoded = winHelpers.encodeRfc2047Header("Equaxis Desktop · 测试通知\r\n");
  assert.match(encoded, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
  assert.equal(winHelpers.encodeRfc2047Header("Plain ASCII Title"), "Plain ASCII Title");

  let capturedTitle = "";
  const settings = createDefaultDesktopSettings();
  settings.notifications.enabled = true;
  settings.notifications.channels.ntfyUrl = "https://ntfy.example.test/equaxis-topic";

  const result = await testDesktopNotification("ntfy", settings, {
    fetchImpl: async (_url, init) => {
      // 使用真实 Fetch Headers 对象校验非 ASCII 头字符不会触发 ByteString TypeError
      const headers = new Headers(init?.headers);
      capturedTitle = headers.get("Title") ?? "";
      return new Response("ok", { status: 200 });
    }
  });

  assert.equal(result.channels.ntfy, true);
  assert.equal(result.errors.length, 0);
  assert.match(capturedTitle, /^=\?UTF-8\?B\?/);
  const b64 = capturedTitle.slice("=?UTF-8?B?".length, -"?=".length);
  assert.equal(Buffer.from(b64, "base64").toString("utf8"), "Equaxis Desktop · 测试通知");
});

test("useImeSafeEnter: 组合输入标志、keyCode 229、Process 与 80ms compositionend 宽限期准确生效", () => {
  assert.equal(webMod.isImeComposingKeyEvent({ isComposing: true, key: "Enter" }), true);
  assert.equal(webMod.isImeComposingKeyEvent({ keyCode: 229, key: "Enter" }), true);
  assert.equal(webMod.isImeComposingKeyEvent({ key: "Process" }), true);
  assert.equal(webMod.isImeComposingKeyEvent({ isComposing: false, key: "Enter" }), false);

  const baseNow = 10_000;
  assert.equal(
    webMod.isImeEventActive({ isComposing: false, key: "Enter" }, baseNow - 30, baseNow),
    true,
    "compositionend 后 80ms 内应拦截选词确认紧邻的 Enter"
  );
  assert.equal(
    webMod.isImeEventActive({ isComposing: false, key: "Enter" }, baseNow - 95, baseNow),
    false,
    "超过 80ms 宽限期后正常回车放行"
  );
});

test("handleTrayToggleWindow: 区分已销毁、最小化、未聚焦与已聚焦窗口切换行为", () => {
  assert.equal(winHelpers.handleTrayToggleWindow(null), "noop");
  assert.equal(
    winHelpers.handleTrayToggleWindow({
      isDestroyed: () => true,
      isVisible: () => true,
      isMinimized: () => false,
      isFocused: () => true,
      hide: () => {},
      restore: () => {},
      show: () => {},
      focus: () => {}
    }),
    "noop"
  );

  const events = [];
  const minimizedWin = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => true,
    isFocused: () => false,
    hide: () => events.push("hide"),
    restore: () => events.push("restore"),
    show: () => events.push("show"),
    focus: () => events.push("focus")
  };
  assert.equal(winHelpers.handleTrayToggleWindow(minimizedWin), "shown");
  assert.deepEqual(events, ["restore", "show", "focus"]);

  events.length = 0;
  const focusedWin = {
    ...minimizedWin,
    isMinimized: () => false,
    isFocused: () => true
  };
  assert.equal(winHelpers.handleTrayToggleWindow(focusedWin), "hidden");
  assert.deepEqual(events, ["hide"]);
});

test("computeRuntimeConfigSignature: 全局 auth.json / models.json 与工作区 auth.json 变更可被感知", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-cfg-sig-"));
  try {
    const cwd = path.join(tmpDir, "workspace");
    const piAgentHomeDir = path.join(tmpDir, "pi-home");
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.mkdirSync(piAgentHomeDir, { recursive: true });

    const baseParams = { cwd, piAgentHomeDir };
    const sig0 = configSig.computeRuntimeConfigSignature(baseParams);

    fs.writeFileSync(path.join(piAgentHomeDir, "auth.json"), '{"openai":{"apiKey":"sk-1"}}', "utf8");
    const sig1 = configSig.computeRuntimeConfigSignature(baseParams);
    assert.notEqual(sig1, sig0, "auth.json 写入应触发运行时签名变化");

    fs.writeFileSync(path.join(piAgentHomeDir, "models.json"), '{"models":["gpt-5"]}', "utf8");
    const sig2 = configSig.computeRuntimeConfigSignature(baseParams);
    assert.notEqual(sig2, sig1, "models.json 变更应触发运行时签名变化");

    fs.writeFileSync(path.join(cwd, ".pi", "auth.json"), '{"anthropic":{"apiKey":"ak-1"}}', "utf8");
    const sig3 = configSig.computeRuntimeConfigSignature(baseParams);
    assert.notEqual(sig3, sig2, "工作区 .pi/auth.json 变更应触发运行时签名变化");

    // 统一 piAgentHomeDir 为 <home> 语义：监听 <home>/.pi/agent/{auth,models}.json 与 <home>/.equaxis/magpie.json
    const stdAgentDir = path.join(piAgentHomeDir, ".pi", "agent");
    const stdEquaxisDir = path.join(piAgentHomeDir, ".equaxis");
    fs.mkdirSync(stdAgentDir, { recursive: true });
    fs.mkdirSync(stdEquaxisDir, { recursive: true });
    fs.writeFileSync(path.join(stdAgentDir, "models.json"), '{"providers":{"magpie":{"baseUrl":"http://127.0.0.1:1"}}}', "utf8");
    const sig4 = configSig.computeRuntimeConfigSignature(baseParams);
    assert.notEqual(sig4, sig3, "<home>/.pi/agent/models.json 变更应触发运行时签名变化");

    fs.writeFileSync(path.join(stdEquaxisDir, "magpie.json"), '{"baseUrl":"http://127.0.0.1:2","apiKey":"k"}', "utf8");
    const sig5 = configSig.computeRuntimeConfigSignature(baseParams);
    assert.notEqual(sig5, sig4, "<home>/.equaxis/magpie.json 变更应触发运行时签名变化");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SettingsModal SSR: open 从 false -> true -> false 连续切换无 Hooks 顺序报错", () => {
  webMod.useDesktopStore.setState({ settingsOpen: false });
  const closedHtml = renderToStaticMarkup(React.createElement(webMod.SettingsModal));
  assert.equal(closedHtml, "");

  webMod.useDesktopStore.setState({ settingsOpen: true, settingsActiveTab: "general" });
  const openHtml = renderToStaticMarkup(React.createElement(webMod.SettingsModal));
  assert.match(openHtml, /font-display-equaxis/);
  assert.doesNotMatch(openHtml, /backdrop-blur/);
  const nav = openHtml.match(/<nav\b[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? "";
  const tabs = [...nav.matchAll(/<button\b[^>]*data-testid="settings-tab-([^"]+)"[^>]*>([\s\S]*?)<\/button>/g)];
  assert.equal((nav.match(/aria-current="page"/g) ?? []).length, 1);
  for (const id of ["general", "appearance", "voice", "storage", "remote-control", "system"]) {
    assert.ok(tabs.some(([, tab]) => tab === id), id);
  }
  // 瘦身收敛为 4 组 16 项主导航（未注册项目时底部附加 1 个 projects 占位按钮，共 17 个）
  assert.equal(tabs.length, 17);
  for (const [, id, content] of tabs) {
    const svg = content.match(/<svg\b[^>]*>/)?.[0] ?? "";
    assert.match(svg, /width="18"/, id);
    assert.match(svg, /height="18"/, id);
    assert.match(svg, /stroke="currentColor"/, id);
    assert.match(svg, /aria-hidden="true"/, id);
  }

  webMod.useDesktopStore.setState({ settingsOpen: false });
  const closedAgainHtml = renderToStaticMarkup(React.createElement(webMod.SettingsModal));
  assert.equal(closedAgainHtml, "");
});

test("session-helpers: 工作区瞬态缓存清空、4 秒系统消息去重与按 sessionId 隔离审批", () => {
  const empty = webMod.emptyWorkspaceScopedCaches();
  assert.equal(empty.previewFile, null);
  assert.equal(empty.activeEditorPath, null);
  assert.deepEqual(empty.editorDrafts, {});
  assert.deepEqual(empty.approvals, []);
  assert.deepEqual(empty.reviewComments, []);

  const baseMsg = { id: "m1", role: "system", text: "连接超时", timestamp: 1000 };
  const afterDup = webMod.appendDeduplicatedSystemMessage([baseMsg], {
    id: "m2",
    role: "system",
    text: " 连接超时 ",
    timestamp: 3000
  });
  assert.equal(afterDup.length, 1);

  const afterExpired = webMod.appendDeduplicatedSystemMessage([baseMsg], {
    id: "m3",
    role: "system",
    text: "连接超时",
    timestamp: 6000
  });
  assert.equal(afterExpired.length, 2);

  const approvals = [
    { id: "a1", toolName: "bash", summary: "s1", risk: "medium", createdAt: "", status: "pending", sessionId: "s-a" },
    { id: "a2", toolName: "bash", summary: "s2", risk: "medium", createdAt: "", status: "pending", sessionId: "s-b" },
    { id: "a3", toolName: "bash", summary: "s3", risk: "low", createdAt: "", status: "pending" }
  ];
  const filtered = webMod.filterApprovalsForSession(approvals, "s-a");
  assert.deepEqual(
    filtered.map((a) => a.id),
    ["a1"]
  );
  assert.deepEqual(webMod.filterApprovalsForSession(approvals, null), []);
});
