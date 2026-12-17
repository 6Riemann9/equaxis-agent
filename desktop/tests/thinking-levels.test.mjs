import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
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
const tmpDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-thinking-test-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理临时目录失败时忽略
  }
});

let bundlePromise = null;
async function loadTestModules() {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      // esbuild resolves entry points through symlinks. Use the same canonical
      // file for the store import when node_modules is a worktree junction.
      const storeStubPath = path.join(fs.realpathSync(tmpDir), "store-stub.ts");
      fs.writeFileSync(
        storeStubPath,
        `
        export const mockStoreState: Record<string, any> = {
          locale: "zh",
          models: [],
          activeModel: null,
          projectDefaultModel: null,
          thinkingLevel: "medium",
          setModel: async () => {},
          setThinkingLevel: async () => {},
          openSettingsAt: () => {}
        };
        export function useDesktopStore(selector: (s: any) => any) {
          return selector(mockStoreState);
        }
        `,
        "utf8"
      );

      const storePath = path.resolve(desktopRoot, "src", "renderer", "store", "useDesktopStore.ts");
      await build({
        entryPoints: {
          thinkingLevels: path.join(desktopRoot, "src", "shared", "thinking-levels.ts"),
          composerModelControls: path.join(
            desktopRoot,
            "src",
            "renderer",
            "components",
            "composer",
            "ComposerModelControls.tsx"
          ),
          providerIcon: path.join(desktopRoot, "src", "renderer", "components", "ProviderIcon.tsx"),
          storeStub: storeStubPath
        },
        outdir: tmpDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: true,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react"],
        plugins: [
          {
            name: "mock-desktop-store",
            setup(pluginBuild) {
              pluginBuild.onResolve({ filter: /useDesktopStore$/ }, (args) => {
                if (args.importer && args.resolveDir) {
                  return { path: storeStubPath };
                }
                return { path: storePath };
              });
            }
          }
        ],
        logLevel: "silent"
      });

      const [thinkingMod, controlsMod, providerIconMod, stubMod] = await Promise.all([
        import(pathToFileURL(path.join(tmpDir, "thinkingLevels.mjs")).href),
        import(pathToFileURL(path.join(tmpDir, "composerModelControls.mjs")).href),
        import(pathToFileURL(path.join(tmpDir, "providerIcon.mjs")).href),
        import(pathToFileURL(path.join(tmpDir, "storeStub.mjs")).href)
      ]);
      return {
        thinkingMod,
        controlsMod,
        preloadProviderIcons: providerIconMod.preloadProviderIcons,
        mockStoreState: stubMod.mockStoreState
      };
    })();
  }
  return await bundlePromise;
}

test("resolveSupportedThinkingLevels 与 clampThinkingLevelForModel 准确映射各模型思考能力", async () => {
  const { thinkingMod } = await loadTestModules();
  const {
    ALL_THINKING_LEVELS,
    THINKING_LEVEL_META,
    clampThinkingLevelForModel,
    resolveSupportedThinkingLevels,
    supportsThinkingAdjustment
  } = thinkingMod;

  // 所有 7 档均拥有标准非空中英文名称与通俗说明
  const expectedZhNames = ["关闭", "极低", "低", "中", "高", "极高", "最高"];
  const expectedEnNames = ["Off", "Minimal", "Low", "Medium", "High", "Extra High", "Max"];
  assert.equal(ALL_THINKING_LEVELS.length, 7);
  ALL_THINKING_LEVELS.forEach((lv, idx) => {
    const meta = THINKING_LEVEL_META[lv];
    assert.equal(meta.zh, expectedZhNames[idx]);
    assert.equal(meta.en, expectedEnNames[idx]);
    assert.ok(meta.descZh.length >= 8);
    assert.ok(meta.descEn.length >= 10);
  });

  // 1. GLM / DeepSeek-V4-Pro / Kimi-K3 (low, high, max)
  const threeLevels = resolveSupportedThinkingLevels({
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" }
  });
  assert.deepEqual(threeLevels, ["low", "high", "max"]);
  assert.equal(supportsThinkingAdjustment({ thinkingLevels: threeLevels }), true);

  // 2. DeepSeek-Flash (off, low, high, max)
  assert.deepEqual(
    resolveSupportedThinkingLevels({
      reasoning: true,
      thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" }
    }),
    ["off", "low", "high", "max"]
  );

  // 3. Claude Opus 5 / GPT-6-Luna (low, medium, high, xhigh, max)
  assert.deepEqual(
    resolveSupportedThinkingLevels({
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" }
    }),
    ["low", "medium", "high", "xhigh", "max"]
  );

  // 4. GPT-5.6-Sol / Claude Opus 5.5 带 off (off, low, medium, high, xhigh, max)
  assert.deepEqual(
    resolveSupportedThinkingLevels({
      reasoning: true,
      thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" }
    }),
    ["off", "low", "medium", "high", "xhigh", "max"]
  );

  // 5. Gemini 4 Argon (low, medium, high)
  assert.deepEqual(
    resolveSupportedThinkingLevels({
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null }
    }),
    ["low", "medium", "high"]
  );

  // 6. 非推理模型仅 off
  assert.deepEqual(resolveSupportedThinkingLevels({ reasoning: false }), ["off"]);
  assert.equal(supportsThinkingAdjustment({ reasoning: false }), false);

  // 7. 无 map 的推理模型默认 5 档
  assert.deepEqual(resolveSupportedThinkingLevels({ reasoning: true }), [
    "off",
    "minimal",
    "low",
    "medium",
    "high"
  ]);

  // 夹取规则：优先向上升级，超上限则降级
  const glmModel = { thinkingLevels: ["low", "high", "max"] };
  assert.equal(clampThinkingLevelForModel(glmModel, "medium"), "high");
  assert.equal(clampThinkingLevelForModel(glmModel, "off"), "low");
  assert.equal(clampThinkingLevelForModel(glmModel, "xhigh"), "max");
  assert.equal(clampThinkingLevelForModel({ reasoning: false }, "high"), "off");
});

test("ComposerModelMenu 渲染按模型动态滑块、标准档位与真实厂商图标", async () => {
  const { controlsMod, preloadProviderIcons, mockStoreState } = await loadTestModules();
  const { ComposerModelMenu, ComposerModelButton } = controlsMod;
  await preloadProviderIcons();

  const glmModel = {
    provider: "magpie",
    id: "auto/glm-5.3",
    name: "GLM-5.3 · routing group",
    contextWindow: 1000000,
    reasoning: true,
    thinkingLevels: ["low", "high", "max"]
  };
  const deepseekModel = {
    provider: "magpie",
    id: "auto/deepseek-v4-pro",
    name: "DeepSeek V4 Pro · routing group",
    contextWindow: 1048576,
    reasoning: true,
    thinkingLevels: ["low", "high", "max"]
  };
  const kimiModel = {
    provider: "magpie",
    id: "auto/kimi-k3",
    name: "Kimi K3 · routing group",
    reasoning: true,
    thinkingLevels: ["low", "high", "max"]
  };
  const claudeModel = {
    provider: "magpie",
    id: "auto/claude-opus-5",
    name: "Claude Opus 5 · routing group",
    reasoning: true,
    thinkingLevels: ["low", "medium", "high", "xhigh", "max"]
  };
  const nonReasoningAuto = {
    provider: "magpie",
    id: "upstream-a/Auto",
    name: "Auto · upstream-a",
    reasoning: false,
    thinkingLevels: ["off"]
  };

  Object.assign(mockStoreState, {
    locale: "zh",
    models: [glmModel, deepseekModel, kimiModel, claudeModel, nonReasoningAuto],
    activeModel: { provider: "magpie", id: "auto/glm-5.3" },
    projectDefaultModel: { provider: "magpie", id: "auto/glm-5.3" },
    thinkingLevel: "medium"
  });

  // GLM-5.3 支持 3 档，medium 被夹取为 high（索引 1）
  const htmlGlm = renderToStaticMarkup(
    React.createElement(ComposerModelMenu, { open: true, onClose: () => {} })
  );
  assert.ok(htmlGlm.includes('data-testid="thinking-level-slider"'));
  assert.ok(htmlGlm.includes('min="0"') && htmlGlm.includes('max="2"') && htmlGlm.includes('value="1"'));
  assert.ok(htmlGlm.includes('data-testid="thinking-level-tick-low"'));
  assert.ok(htmlGlm.includes('data-testid="thinking-level-tick-high"'));
  assert.ok(htmlGlm.includes('data-testid="thinking-level-tick-max"'));
  assert.equal(htmlGlm.includes('data-testid="thinking-level-tick-medium"'), false);
  assert.equal(htmlGlm.includes('data-testid="thinking-level-tick-off"'), false);
  assert.match(htmlGlm, /data-testid="thinking-level-badge"[^>]*>高</);
  assert.ok(htmlGlm.includes('data-testid="thinking-level-desc"'));
  assert.ok(htmlGlm.includes("深度拆解与验证"));

  // 验证模型列表已替换为各模型真实厂商矢量图标而非 MA 字母徽章
  assert.ok(htmlGlm.includes('data-vendor-kind="zhipu"'));
  assert.ok(htmlGlm.includes('data-vendor-kind="deepseek"'));
  assert.ok(htmlGlm.includes('data-vendor-kind="moonshot"'));
  assert.ok(htmlGlm.includes('data-vendor-kind="anthropic"'));
  assert.ok(htmlGlm.includes('data-vendor-kind="router"'));
  assert.ok(htmlGlm.includes('data-icon-key="chatglm"'));
  assert.ok(htmlGlm.includes('data-icon-key="deepseek"'));
  assert.ok(htmlGlm.includes('data-icon-key="kimi"'));
  assert.ok(htmlGlm.includes('data-icon-key="claude"'));
  assert.ok(htmlGlm.includes('data-icon-key="router"'));
  assert.equal(htmlGlm.includes(">MA<"), false);

  // 非推理模型显示不可调节提示而非滑块
  mockStoreState.activeModel = { provider: "magpie", id: "upstream-a/Auto" };
  const htmlNonReasoning = renderToStaticMarkup(
    React.createElement(ComposerModelMenu, { open: true, onClose: () => {} })
  );
  assert.equal(htmlNonReasoning.includes('data-testid="thinking-level-slider"'), false);
  assert.ok(htmlNonReasoning.includes('data-testid="thinking-level-unsupported"'));

  const btnNonReasoning = renderToStaticMarkup(
    React.createElement(ComposerModelButton, { onToggle: () => {} })
  );
  assert.ok(btnNonReasoning.includes('data-vendor-kind="router"'));
  assert.equal(btnNonReasoning.includes("关闭"), false);
});
