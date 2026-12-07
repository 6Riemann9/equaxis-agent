/**
 * 模型描述、Provider 配置、槽位映射与斜杠命令协议类型。
 */

import type { ThinkingLevel } from "../thinking-levels.js";

export type { ThinkingLevel };

export interface ModelDescriptor {
  provider: string;
  id: string;
  name: string;
  contextWindow?: number;
  reasoning?: boolean;
  thinkingLevels?: ThinkingLevel[];
  api?: string;
}

export interface SlashCommandItem {
  name: string;
  description: string;
  source: "builtin" | "extension" | "prompt" | "skill";
}

export type ModelApiProtocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export interface ModelEntryConfig {
  id: string;
  name: string;
  reasoning: boolean;
  input: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
}

export interface ModelProviderSummary {
  id: string;
  name: string;
  kind: "builtin" | "custom";
  configured: boolean;
  api: string;
  baseUrl: string;
  defaultBaseUrl?: string;
  headers: Record<string, string>;
  authHeader?: boolean;
  hasApiKey: boolean;
  apiKeySource: "auth.json" | "models.json" | "env" | null;
  apiKeyMask: string | null;
  envVarName?: string;
  models: ModelEntryConfig[];
  builtinModelCount: number;
}

export type ModelSlotId = "main" | "dream" | "advisor" | "planner" | "worker";

export interface ModelSlotSummary {
  slot: ModelSlotId;
  label: string;
  fallback: string;
  configured: boolean;
  provider: string | null;
  model: string | null;
  resolved: string | null;
  known: boolean;
  unverified: boolean;
  error: string | null;
}

export interface ModelsConfigSnapshot {
  modelsJsonPath: string;
  authJsonPath: string;
  projectSettingsPath: string;
  projectConfigPath: string;
  providers: ModelProviderSummary[];
  slots: ModelSlotSummary[];
  fallbackProvider: string;
  fallbackModel: string;
  availableModels: ModelDescriptor[];
}

export interface ModelProviderUpsertInput {
  id: string;
  name?: string;
  api?: ModelApiProtocol | string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  headers?: Record<string, string>;
  authHeader?: boolean;
  models?: ModelEntryConfig[];
}

export interface ModelConnectionTestInput {
  providerId?: string;
  api?: ModelApiProtocol | string;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

export interface ModelConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  statusCode?: number;
  endpoint: string;
  message: string;
  discoveredModels: string[];
}
