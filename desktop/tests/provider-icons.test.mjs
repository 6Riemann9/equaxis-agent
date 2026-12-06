import assert from "node:assert/strict";
import test from "node:test";
import { loadRendererLibModule } from "./load-main.mjs";

const {
  buildProviderMonogram,
  pickRecommendedDefaultModel,
  resolveProviderIconMeta
} = await loadRendererLibModule("provider-icons");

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
  assert.equal(magpieMeta.monogram, "MA");

  const opencodeMeta = resolveProviderIconMeta("opencode-go", {
    name: "opencode-go",
    api: "openai-completions"
  });
  assert.equal(opencodeMeta.kind, "gateway");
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
    { modelId: "tokenhub-deepexios/GLM-5.3", modelName: "GLM-5.3 · 公司", expected: "zhipu" },
    { modelId: "auto/deepseek-v4-pro", modelName: "DeepSeek V4 Pro · routing group", expected: "deepseek" },
    { modelId: "deepseek/deepseek-flash", modelName: "DeepSeek-V4.1-Flash · DeepSeek", expected: "deepseek" },
    { modelId: "auto/kimi-k3", modelName: "Kimi K3 · routing group", expected: "moonshot" },
    { modelId: "auto/kimi-k3.1-pro", modelName: "Kimi K3.1 Pro · routing group", expected: "moonshot" },
    { modelId: "auto/claude-opus-5", modelName: "Claude Opus 5 · routing group", expected: "anthropic" },
    { modelId: "xindu/claude-fable-5", modelName: "Claude Fable 5 · xindu", expected: "anthropic" },
    { modelId: "mizurisu/gpt-6.2-astra", modelName: "GPT-6.2 Astra · mizurisu", expected: "openai" },
    { modelId: "codex/gpt-6-luna", modelName: "GPT-6-Luna · ChatGPT", expected: "openai" },
    { modelId: "mizurisu/gemini-4-argon", modelName: "Gemini 4 Argon · mizurisu", expected: "google" },
    { modelId: "tokenhub-deepexios/Qwen-3.8-Max", modelName: "Qwen-3.8-Max · 公司", expected: "qwen" },
    { modelId: "tokenhub-deepexios/Deepexi-E-Pro-2.0", modelName: "Deepexi-E-Pro-2.0 · 公司", expected: "deepexi" },
    { modelId: "tokenhub-deepexios/Auto", modelName: "Auto · 公司", expected: "router" },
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
