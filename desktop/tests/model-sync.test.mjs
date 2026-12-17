import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const cacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-model-sync-${process.pid}-`));

const outfile = path.join(cacheDir, "bundle.mjs");

let compiledPromise = null;
async function loadCompiledModules() {
  if (!compiledPromise) {
    compiledPromise = (async () => {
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

      const result = await build({
        stdin: {
          contents: [
            'export { useDesktopStore } from "./src/renderer/store/useDesktopStore.ts";',
            'export { ComposerModelButton, ComposerModelMenu } from "./src/renderer/components/composer/ComposerModelControls.tsx";',
            'export { preloadProviderIcons } from "./src/renderer/components/ProviderIcon.tsx";'
          ].join("\n"),
          resolveDir: desktopRoot,
          loader: "ts"
        },
        outfile,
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
      });
      assert.equal(result.errors.length, 0, "esbuild 编译应零错误");
      assert.equal(result.warnings.length, 0, "esbuild 编译应零告警");

      const bundleMod = await import(pathToFileURL(outfile).href);
      return { storeMod: bundleMod, controlsMod: bundleMod };
    })();
  }
  return await compiledPromise;
}

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // 清理临时目录失败时静默忽略
  }
});

test("syncProjectDefaultModel 同步更新 projectDefaultModel、activeModel 并通知活跃会话 agentSetModel", async () => {
  const { storeMod } = await loadCompiledModules();
  const { useDesktopStore } = storeMod;

  const prevWindow = globalThis.window;
  const setModelCalls = [];
  globalThis.window = {
    equaxis: {
      agentSetModel: async (params) => {
        setModelCalls.push(params);
      }
    }
  };

  try {
    useDesktopStore.setState({
      activeSessionId: "sess-default-sync",
      activeModel: { provider: "amazon-bedrock", id: "us.amazon.nova-2-lite-v1:0" },
      projectDefaultModel: null
    });

    await useDesktopStore
      .getState()
      .syncProjectDefaultModel(
        { provider: "magpie", id: "auto/deepseek-v4.1-flash" },
        { applyToActive: true }
      );

    const state = useDesktopStore.getState();
    assert.deepEqual(state.projectDefaultModel, {
      provider: "magpie",
      id: "auto/deepseek-v4.1-flash"
    });
    assert.deepEqual(state.activeModel, {
      provider: "magpie",
      id: "auto/deepseek-v4.1-flash"
    });
    assert.deepEqual(setModelCalls, [
      {
        sessionId: "sess-default-sync",
        provider: "magpie",
        modelId: "auto/deepseek-v4.1-flash"
      }
    ]);

    await useDesktopStore.getState().syncProjectDefaultModel(null, { applyToActive: false });
    assert.equal(useDesktopStore.getState().projectDefaultModel, null);
  } finally {
    globalThis.window = prevWindow;
  }
});

test("ComposerModelButton 与 ComposerModelMenu 正确渲染自定义及内置模型的服务商图标与默认标识", async () => {
  const { storeMod, controlsMod } = await loadCompiledModules();
  const { useDesktopStore } = storeMod;
  const { ComposerModelButton, ComposerModelMenu, preloadProviderIcons } = controlsMod;
  await preloadProviderIcons();

  // 1. 验证自定义网关模型（如 magpie/auto/deepseek-v4.1-flash）即使不在列表中也能兜底显示且展示「默认」胶囊
  useDesktopStore.setState({
    locale: "zh",
    thinkingLevel: "high",
    models: [{ provider: "amazon-bedrock", id: "nova-2-lite", name: "Nova 2 Lite" }],
    projectDefaultModel: { provider: "magpie", id: "auto/deepseek-v4.1-flash" },
    activeModel: { provider: "magpie", id: "auto/deepseek-v4.1-flash" }
  });

  const btnHtml = renderToStaticMarkup(
    React.createElement(ComposerModelButton, { onToggle: () => {} })
  );
  assert.ok(btnHtml.includes('data-testid="composer-model-btn"'));
  assert.ok(btnHtml.includes("auto/deepseek-v4.1-flash · magpie"));
  assert.ok(btnHtml.includes('data-vendor-kind="deepseek"'));
  assert.ok(btnHtml.includes('data-icon-key="deepseek"'));
  assert.ok(btnHtml.includes("<img"));
  assert.ok(btnHtml.includes("data:image/svg+xml;charset=utf-8,"));

  const menuHtml = renderToStaticMarkup(
    React.createElement(ComposerModelMenu, { open: true, onClose: () => {} })
  );
  assert.ok(menuHtml.includes('data-testid="composer-model-menu"'));
  assert.ok(menuHtml.includes("auto/deepseek-v4.1-flash"));
  assert.ok(menuHtml.includes("默认"));

  // 未命中具体厂商的自定义模型仍兜底展示服务商首字母徽章（MA）
  useDesktopStore.setState({
    activeModel: { provider: "magpie", id: "custom-route-x" }
  });
  const gatewayBtnHtml = renderToStaticMarkup(
    React.createElement(ComposerModelButton, { onToggle: () => {} })
  );
  assert.ok(gatewayBtnHtml.includes('data-vendor-kind="gateway"'));
  assert.ok(gatewayBtnHtml.includes("MA"));

  // 2. 验证内置矢量图标服务商（如 deepseek）渲染厂商 SVG 图标与模型名
  useDesktopStore.setState({
    locale: "zh",
    thinkingLevel: "high",
    models: [{ provider: "deepseek", id: "deepseek-chat", name: "DeepSeek Chat" }],
    projectDefaultModel: { provider: "deepseek", id: "deepseek-chat" },
    activeModel: { provider: "deepseek", id: "deepseek-chat" }
  });

  const deepseekBtnHtml = renderToStaticMarkup(
    React.createElement(ComposerModelButton, { onToggle: () => {} })
  );
  assert.ok(deepseekBtnHtml.includes('data-testid="composer-model-btn"'));
  assert.ok(deepseekBtnHtml.includes('data-icon-key="deepseek"'));
  assert.ok(deepseekBtnHtml.includes("<img"));
  assert.ok(deepseekBtnHtml.includes("data:image/svg+xml;charset=utf-8,"));
  assert.ok(deepseekBtnHtml.includes("DeepSeek Chat"));
});
