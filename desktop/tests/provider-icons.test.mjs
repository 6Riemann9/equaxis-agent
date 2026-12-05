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
