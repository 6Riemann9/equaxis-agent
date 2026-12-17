import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { desktopRoot, loadRendererLibModule } from "./load-main.mjs";

const {
  buildProviderMonogram,
  pickRecommendedDefaultModel,
  resolveProviderIconMeta
} = await loadRendererLibModule("provider-icons");

const { PROVIDER_ICON_SVGS } = await loadRendererLibModule("provider-icon-svgs");

const cacheBaseDir = path.join(desktopRoot, "node_modules", ".cache");
fs.mkdirSync(cacheBaseDir, { recursive: true });
const ssrCacheDir = fs.mkdtempSync(path.join(cacheBaseDir, `equaxis-provider-icon-${process.pid}-`));

after(() => {
  try {
    fs.rmSync(ssrCacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // catch-ok: 清理测试临时编译缓存目录失败时静默忽略
  }
});

let providerIconModPromise = null;
async function loadProviderIconComponent() {
  if (!providerIconModPromise) {
    providerIconModPromise = (async () => {
      const outfile = path.join(ssrCacheDir, "provider-icon.mjs");
      await build({
        entryPoints: [path.join(desktopRoot, "src", "renderer", "components", "ProviderIcon.tsx")],
        outfile,
        bundle: true,
        splitting: false,
        platform: "browser",
        format: "esm",
        target: "es2022",
        tsconfig: path.join(desktopRoot, "tsconfig.json"),
        external: ["react", "react/*"],
        logLevel: "silent"
      });
      return await import(pathToFileURL(outfile).href);
    })();
  }
  return await providerIconModPromise;
}

test("resolveProviderIconMeta 准确匹配主流厂商、自定义中转与协议次级回退", () => {
  assert.equal(resolveProviderIconMeta("deepseek").kind, "deepseek");
  assert.equal(resolveProviderIconMeta("openai").kind, "openai");
  assert.equal(resolveProviderIconMeta("openai-inprior").kind, "openai");
  assert.equal(resolveProviderIconMeta("anthropic").kind, "anthropic");
  assert.equal(resolveProviderIconMeta("google").kind, "google");
  assert.equal(resolveProviderIconMeta("openrouter").kind, "openrouter");
  assert.equal(resolveProviderIconMeta("groq").kind, "groq");
  assert.equal(resolveProviderIconMeta("xai").kind, "xai");
  assert.equal(resolveProviderIconMeta("mistral").kind, "mistral");
  assert.equal(resolveProviderIconMeta("ollama").kind, "ollama");
  assert.equal(resolveProviderIconMeta("azure-openai-responses").kind, "azure");
  assert.equal(resolveProviderIconMeta("kimi-coding").kind, "moonshot");
  assert.equal(resolveProviderIconMeta("minimax-cn").kind, "minimax");

  // 第三方聚合网关（使用 OpenAI 兼容协议）应保留 gateway 与合理首字母
  const magpieMeta = resolveProviderIconMeta("magpie", {
    name: "magpie",
    api: "openai-completions",
    baseUrl: "https://magpie.example/v1"
  });
  assert.equal(magpieMeta.kind, "gateway");
  assert.equal(magpieMeta.iconKey, null);
  assert.equal(magpieMeta.monogram, "MA");

  const opencodeMeta = resolveProviderIconMeta("opencode-go", {
    name: "opencode-go",
    api: "openai-completions"
  });
  assert.equal(opencodeMeta.kind, "gateway");
  assert.equal(opencodeMeta.iconKey, null);
  assert.equal(opencodeMeta.monogram, "OG");

  // 私有协议次级回退
  assert.equal(
    resolveProviderIconMeta("my-claude-relay", { api: "anthropic-messages" }).kind,
    "anthropic"
  );
  assert.equal(
    resolveProviderIconMeta("my-gemini-proxy", { api: "google-generative-ai" }).kind,
    "google"
  );

  // 本地 Ollama 地址探测
  assert.equal(
    resolveProviderIconMeta("local-box", { baseUrl: "http://127.0.0.1:11434/v1" }).kind,
    "ollama"
  );

  assert.equal(buildProviderMonogram("custom-acme-ai"), "AA");
});

test("pickRecommendedDefaultModel 优先挑选主力对话模型并支持兜底", () => {
  assert.equal(
    pickRecommendedDefaultModel("deepseek", [
      { id: "deepseek-reasoner" },
      { id: "deepseek-chat" }
    ]),
    "deepseek-chat"
  );

  assert.equal(
    pickRecommendedDefaultModel("openai", [
      { id: "gpt-4o-mini" },
      { id: "gpt-4o" }
    ]),
    "gpt-4o"
  );

  assert.equal(
    pickRecommendedDefaultModel("anthropic", [
      { id: "claude-3-5-haiku" },
      { id: "claude-sonnet-4-5" }
    ]),
    "claude-sonnet-4-5"
  );

  assert.equal(
    pickRecommendedDefaultModel("google", [
      { id: "gemini-2.0-flash-lite" },
      { id: "gemini-2.5-pro" }
    ]),
    "gemini-2.5-pro"
  );

  // 未知服务商避开轻量/向量小模型
  assert.equal(
    pickRecommendedDefaultModel("magpie", [
      { id: "text-embedding-3-small" },
      { id: "auto/deepseek-v4-pro" }
    ]),
    "auto/deepseek-v4-pro"
  );

  assert.equal(pickRecommendedDefaultModel("deepseek", []), null);
});

test("resolveProviderIconMeta 支持按具体 modelId / modelName 识别聚合网关底层真实厂商", () => {
  const cases = [
    { modelId: "auto/glm-5.3-flash", modelName: "GLM-5.3-Flash · routing group", expected: "zhipu" },
    { modelId: "upstream-a/GLM-5.3", modelName: "GLM-5.3 · upstream-a", expected: "zhipu" },
    { modelId: "auto/deepseek-v4-pro", modelName: "DeepSeek V4 Pro · routing group", expected: "deepseek" },
    { modelId: "deepseek/deepseek-flash", modelName: "DeepSeek-V4.1-Flash · DeepSeek", expected: "deepseek" },
    { modelId: "auto/kimi-k3", modelName: "Kimi K3 · routing group", expected: "moonshot" },
    { modelId: "auto/kimi-k3.1-pro", modelName: "Kimi K3.1 Pro · routing group", expected: "moonshot" },
    { modelId: "auto/claude-opus-5", modelName: "Claude Opus 5 · routing group", expected: "anthropic" },
    { modelId: "relay-a/claude-fable-5", modelName: "Claude Fable 5 · relay-a", expected: "anthropic" },
    { modelId: "relay-b/gpt-6.2-astra", modelName: "GPT-6.2 Astra · relay-b", expected: "openai" },
    { modelId: "codex/gpt-6-luna", modelName: "GPT-6-Luna · ChatGPT", expected: "openai" },
    { modelId: "relay-b/gemini-4-argon", modelName: "Gemini 4 Argon · relay-b", expected: "google" },
    { modelId: "upstream-a/Qwen-3.8-Max", modelName: "Qwen-3.8-Max · upstream-a", expected: "qwen" },
    { modelId: "upstream-a/Custom-Model-2.0", modelName: "Custom-Model-2.0 · upstream-a", expected: "gateway" },
    { modelId: "upstream-a/Auto", modelName: "Auto · upstream-a", expected: "router" },
    { modelId: "meta-llama/llama-3.3-70b", modelName: "Llama 3.3 70B", expected: "meta" },
    { modelId: "doubao-1-5-pro", modelName: "Doubao 1.5 Pro", expected: "doubao" },
    { modelId: "step-2-16k", modelName: "Step 2 16K", expected: "stepfun" }
  ];

  for (const c of cases) {
    const meta = resolveProviderIconMeta("magpie", {
      modelId: c.modelId,
      modelName: c.modelName
    });
    assert.equal(meta.kind, c.expected, `期望 ${c.modelId} 识别为 ${c.expected}，实际 ${meta.kind}`);
  }

  // 不传具体模型信息时，magpie 服务商本身依然保持 gateway 徽标
  assert.equal(resolveProviderIconMeta("magpie").kind, "gateway");
  assert.equal(resolveProviderIconMeta("magpie").monogram, "MA");
});

test("resolveProviderIconMeta 精确区分厂商头像与具体模型头像", () => {
  const iconCases = [
    { providerId: "anthropic", hints: undefined, expectedKey: "anthropic" },
    { providerId: "anthropic", hints: { modelId: "claude-opus-5" }, expectedKey: "claude" },
    { providerId: "google", hints: { name: "Google Gemini" }, expectedKey: "google" },
    { providerId: "google-vertex", hints: undefined, expectedKey: "vertexai" },
    { providerId: "google", hints: { modelId: "gemini-4-argon" }, expectedKey: "gemini" },
    { providerId: "google", hints: { modelId: "gemma-3-27b" }, expectedKey: "gemma" },
    { providerId: "xai", hints: { name: "xAI (Grok)" }, expectedKey: "xai" },
    { providerId: "xai", hints: { modelId: "grok-3" }, expectedKey: "grok" },
    { providerId: "moonshotai", hints: undefined, expectedKey: "moonshot" },
    { providerId: "kimi-coding", hints: undefined, expectedKey: "kimi" },
    { providerId: "magpie", hints: { modelId: "auto/kimi-k3.1-pro" }, expectedKey: "kimi" },
    { providerId: "zhipu", hints: undefined, expectedKey: "zhipu" },
    { providerId: "zai-coding-cn", hints: undefined, expectedKey: "zai" },
    { providerId: "magpie", hints: { modelId: "auto/glm-5.3-flash" }, expectedKey: "chatglm" },
    { providerId: "magpie", hints: { modelId: "auto/qwen-3-8-max" }, expectedKey: "qwen" },
    { providerId: "custom-gw", hints: { modelId: "gpt-image-2" }, expectedKey: "openai" },
    { providerId: "magpie", hints: { modelId: "auto/gpt-6-astra" }, expectedKey: "openai" },
    {
      providerId: "acme-gateway",
      hints: { baseUrl: "https://gateway.example/v1" },
      expectedKey: null
    },
    {
      providerId: "magpie",
      hints: { modelId: "upstream-a/DeepSeek-V4-Pro" },
      expectedKey: "deepseek"
    },
    { providerId: "volcengine", hints: undefined, expectedKey: "volcengine" },
    { providerId: "volcengine", hints: { modelId: "doubao-1-5-pro" }, expectedKey: "doubao" },
    { providerId: "together", hints: undefined, expectedKey: "together" },
    { providerId: "nvidia", hints: undefined, expectedKey: "nvidia" },
    { providerId: "cloudflare-ai-gateway", hints: undefined, expectedKey: "cloudflare" },
    { providerId: "vercel-ai-gateway", hints: undefined, expectedKey: "vercel" },
    { providerId: "github-copilot", hints: undefined, expectedKey: "githubcopilot" },
    { providerId: "xiaomi", hints: undefined, expectedKey: "xiaomimimo" },
    { providerId: "xiaomi", hints: { modelId: "mimo-v2" }, expectedKey: "xiaomimimo" },
    { providerId: "ant-ling", hints: undefined, expectedKey: "ling" },
    { providerId: "acme-gateway", hints: { modelId: "upstream-a/Custom-Image-1.0" }, expectedKey: null },
    { providerId: "magpie", hints: { modelId: "upstream-a/Auto" }, expectedKey: "router" }
  ];

  for (const item of iconCases) {
    const meta = resolveProviderIconMeta(item.providerId, item.hints);
    assert.equal(
      meta.iconKey,
      item.expectedKey,
      `${item.providerId} (${JSON.stringify(item.hints)}) 应解析为 ${item.expectedKey}，实际 ${meta.iconKey}`
    );
    if (meta.iconKey !== null) {
      assert.ok(
        Object.hasOwn(PROVIDER_ICON_SVGS, meta.iconKey),
        `iconKey "${meta.iconKey}" 必须在 PROVIDER_ICON_SVGS 中存在`
      );
    } else {
      assert.equal(meta.kind, "gateway");
    }
  }
});

test("PROVIDER_ICON_SVGS 满足 SVG 规范、安全卫生与双主题配色约束", () => {
  const entries = Object.entries(PROVIDER_ICON_SVGS);
  assert.ok(entries.length >= 50, `应包含完整原版厂商与模型 SVG 资源，实际 ${entries.length}`);

  for (const [key, asset] of entries) {
    assert.ok(asset && typeof asset.svg === "string" && asset.svg.length > 0, `${key} SVG 不得为空`);
    assert.ok(asset.svg.includes('viewBox="0 0 24 24"'), `${key} 必须包含 viewBox="0 0 24 24"`);
    assert.equal(/<script\b|<foreignObject\b|\bon[a-z]+\s*=|<title\b/i.test(asset.svg), false, `${key} 不得包含脚本/事件/标题标签`);
    if (asset.tone === "mono") {
      assert.equal(/currentColor/i.test(asset.svg), false, `mono 图标 ${key} 不得残留 currentColor`);
    } else if (asset.tone === "mixed") {
      assert.ok(/currentColor/.test(asset.svg), `mixed 图标 ${key} 必须保留 currentColor 占位`);
    }
  }
});

test("ProviderIcon SSR 渲染原版 SVG img 头像、深浅双态与网关首字母回退", async () => {
  const { ProviderIcon, preloadProviderIcons } = await loadProviderIconComponent();
  const loaded = await preloadProviderIcons();
  assert.ok(loaded, "preloadProviderIcons 应成功加载内嵌 SVG 资源");

  const deepseekHtml = renderToStaticMarkup(
    React.createElement(ProviderIcon, {
      providerId: "magpie",
      modelId: "auto/deepseek-v4.1-flash",
      showBadgeFrame: true
    })
  );
  assert.ok(deepseekHtml.includes('data-icon-key="deepseek"'));
  assert.ok(deepseekHtml.includes("<img"));
  assert.ok(deepseekHtml.includes("data:image/svg+xml;charset=utf-8,"));

  const geminiHtml = renderToStaticMarkup(
    React.createElement(ProviderIcon, {
      providerId: "google",
      modelId: "gemini-2.5-pro",
      showBadgeFrame: true
    })
  );
  assert.ok(geminiHtml.includes('data-icon-key="gemini"'));
  assert.ok(geminiHtml.includes("linearGradient"));

  const openaiHtml = renderToStaticMarkup(
    React.createElement(ProviderIcon, {
      providerId: "openai",
      showBadgeFrame: true
    })
  );
  assert.ok(openaiHtml.includes('data-icon-key="openai"'));
  assert.ok(openaiHtml.includes("dark:invert"));

  const kimiHtml = renderToStaticMarkup(
    React.createElement(ProviderIcon, {
      providerId: "magpie",
      modelId: "auto/kimi-k3.1-pro",
      showBadgeFrame: true
    })
  );
  assert.ok(kimiHtml.includes('data-icon-key="kimi"'));
  assert.equal((kimiHtml.match(/<img\b/g) ?? []).length, 2, "mixed 图标应渲染浅/深双 img");
  assert.ok(kimiHtml.includes("dark:hidden"));
  assert.ok(kimiHtml.includes("hidden"));
  assert.ok(kimiHtml.includes("dark:block"));
  assert.ok(kimiHtml.includes("%231783FF"));

  const qwenHtml = renderToStaticMarkup(
    React.createElement(ProviderIcon, {
      providerId: "magpie",
      modelId: "auto/qwen-3-8-max",
      showBadgeFrame: true
    })
  );
  assert.ok(qwenHtml.includes('data-icon-key="qwen"'));
  assert.ok(qwenHtml.includes("dark:bg-white/92"));

  const magpieHtml = renderToStaticMarkup(
    React.createElement(ProviderIcon, {
      providerId: "magpie",
      name: "magpie",
      api: "openai-completions",
      showBadgeFrame: true
    })
  );
  assert.ok(magpieHtml.includes('data-icon-key="monogram"'));
  assert.equal(magpieHtml.includes("<img"), false);
  assert.ok(magpieHtml.includes(">MA<"));
});

