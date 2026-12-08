import type { ModelApiProtocol } from "@shared/protocol";
import type { I18nKey } from "../../lib/i18n";

export interface ProviderPreset {
  presetId: string;
  labelKey: I18nKey;
  id: string;
  name: string;
  api: ModelApiProtocol;
  baseUrl: string;
  sampleModelId: string;
}

export const NEW_PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    presetId: "openai-compat",
    labelKey: "sx.models.preset.openaiCompat",
    id: "custom-openai",
    name: "Custom OpenAI Gateway",
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    sampleModelId: "gpt-4o"
  },
  {
    presetId: "anthropic-compat",
    labelKey: "sx.models.preset.anthropicCompat",
    id: "custom-anthropic",
    name: "Custom Anthropic Gateway",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    sampleModelId: "claude-sonnet-4-5"
  },
  {
    presetId: "deepseek-compat",
    labelKey: "sx.models.preset.deepseekCompat",
    id: "custom-deepseek",
    name: "Custom DeepSeek",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com",
    sampleModelId: "deepseek-chat"
  },
  {
    presetId: "gemini-compat",
    labelKey: "sx.models.preset.geminiCompat",
    id: "custom-gemini",
    name: "Custom Gemini",
    api: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    sampleModelId: "gemini-2.5-pro"
  },
  {
    presetId: "ollama-local",
    labelKey: "sx.models.preset.ollamaLocal",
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
