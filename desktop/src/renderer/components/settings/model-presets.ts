import type { ModelApiProtocol } from "@shared/protocol";

export interface ProviderPreset {
  presetId: string;
  label: string;
  id: string;
  name: string;
  api: ModelApiProtocol;
  baseUrl: string;
  sampleModelId: string;
}

export const NEW_PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    presetId: "openai-compat",
    label: "OpenAI 兼容中转站",
    id: "custom-openai",
    name: "Custom OpenAI Gateway",
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    sampleModelId: "gpt-4o"
  },
  {
    presetId: "anthropic-compat",
    label: "Anthropic Claude 接口",
    id: "custom-anthropic",
    name: "Custom Anthropic Gateway",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    sampleModelId: "claude-sonnet-4-5"
  },
  {
    presetId: "deepseek-compat",
    label: "DeepSeek 兼容接口",
    id: "custom-deepseek",
    name: "Custom DeepSeek",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com",
    sampleModelId: "deepseek-chat"
  },
  {
    presetId: "gemini-compat",
    label: "Google Gemini 接口",
    id: "custom-gemini",
    name: "Custom Gemini",
    api: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    sampleModelId: "gemini-2.5-pro"
  },
  {
    presetId: "ollama-local",
    label: "Ollama 本地模型",
    id: "ollama",
    name: "Ollama (Local)",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:11434/v1",
    sampleModelId: "qwen2.5-coder:32b"
  }
];

export const API_PROTOCOLS: Array<{ value: ModelApiProtocol; label: string }> = [
  { value: "openai-completions", label: "OpenAI Chat Completions (/chat/completions)" },
  { value: "openai-responses", label: "OpenAI Responses (/responses)" },
  { value: "anthropic-messages", label: "Anthropic Messages (/v1/messages)" },
  { value: "google-generative-ai", label: "Google Gemini (/models)" }
];
