/**
 * 模型描述、Provider 配置、槽位映射与斜杠命令协议类型。
 */

import type { ThinkingLevel } from "../thinking-levels.js";

export type { ThinkingLevel };

export type ModelInputModality = "text" | "image";

export interface ModelDescriptor {
  provider: string;
  id: string;
  name: string;
  contextWindow?: number;
  reasoning?: boolean;
  thinkingLevels?: ThinkingLevel[];
  input?: ModelInputModality[];
  api?: string;
  baseUrl?: string;
  isRelay?: boolean;
}

/** 规范化模型显式声明的输入模态列表（仅保留 `"text" | "image"`；未知或空配置返回 `undefined` 以免误伤旧配置）。 */
export function normalizeModelInputModalities(raw: unknown): ModelInputModality[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ModelInputModality[] = [];
  for (const item of raw) {
    if ((item === "text" || item === "image") && !out.includes(item)) {
      out.push(item);
    }
  }
  return out.length > 0 ? out : undefined;
}

/** 仅当模型显式声明支持模态且不含 `"image"` 时判定为纯文本模型（未声明模态时返回 `false`）。 */
export function isExplicitTextOnlyModel(input: unknown): boolean {
  const modalities = normalizeModelInputModalities(input);
  return Boolean(modalities && modalities.length > 0 && !modalities.includes("image"));
}

/** 构造纯文本模型拒绝图片附件的统一能力边界说明。 */
export function formatUnsupportedImageModelError(provider?: string | null, modelId?: string | null): string {
  const label = provider && modelId ? `${provider}/${modelId}` : modelId || provider || "current model";
  return `Model "${label}" is text-only (input: ["text"]) and does not support image attachments. Remove the image(s) or switch to a vision-capable model.`;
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

export type ModelSlotId = "main" | "dream" | "advisor" | "planner" | "worker" | "critic" | "challenge";

/** A personal, opt-in alternative for a single otherwise unbound review role. */
export interface DynamicReviewRule {
  enabled: boolean;
  metric: "files" | "lines";
  threshold: number;
  provider: string;
  model: string;
}

export interface ModelSlotUpdateInput {
  slotId: ModelSlotId;
  scope?: "user" | "project";
  provider?: string;
  model?: string;
  clear?: boolean;
  /** Omit for a fixed slot update. Null removes only the optional rule. */
  reviewRule?: DynamicReviewRule | null;
}

export interface ModelSlotSummary {
  slot: ModelSlotId;
  reviewRule?: DynamicReviewRule;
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

export interface ModelAssignment {
  slotId: ModelSlotId;
  provider: string;
  model: string;
}

export interface ModelsConfigSnapshot {
  mainSource?: "project" | "magpie" | "user" | "none";
  personalMain?: { provider: string; model: string };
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
  /** Explicit, billable generation check. Uses the saved configuration only. */
  replyCheck?: { model: string; cwd: string };
  providerId?: string;
  api?: ModelApiProtocol | string;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

export interface ModelConnectionTestResult {
  reply?: { firstMs?: number | null; outputTokens?: number; reason?: "offline" | "auth" | "timeout" | "other" };
  ok: boolean;
  latencyMs: number;
  statusCode?: number;
  endpoint: string;
  message: string;
  discoveredModels: string[];
}

export interface MultiModelCompareTarget {
  provider: string;
  model: string;
  label?: string;
  thinkingLevels?: readonly string[];
}

export interface MultiModelCompareInput {
  cwd: string;
  prompt: string;
  targets: MultiModelCompareTarget[];
  systemPrompt?: string;
  timeoutMs?: number;
}

export interface ModelCompareBaselineDiff {
  baselineKey: string;
  wordOverlapPct: number;
  lineOverlapPct: number;
  firstDiffSnippet: string | null;
  identical: boolean;
}

export interface ModelCompareEntryResult {
  provider: string;
  model: string;
  targetKey: string;
  ok: boolean;
  ttftMs: number | null;
  totalMs: number;
  outputTokens: number;
  tokensPerSec: number;
  estimatedUsd: number;
  output: string;
  error?: string;
  diffFromBaseline?: ModelCompareBaselineDiff;
}

export interface ModelComparePairDiff {
  leftKey: string;
  rightKey: string;
  wordOverlapPct: number;
  lineOverlapPct: number;
  identical: boolean;
  firstDiffSnippet: string | null;
}

export interface MultiModelCompareDiffSummary {
  baselineKey: string | null;
  allIdentical: boolean;
  avgWordOverlapPct: number;
  avgLineOverlapPct: number;
  firstDiffSnippet: string | null;
  pairs: ModelComparePairDiff[];
}

export interface MultiModelCompareResult {
  ok: boolean;
  prompt: string;
  startedAt: string;
  totalDurationMs: number;
  results: ModelCompareEntryResult[];
  diffSummary: MultiModelCompareDiffSummary;
  diffMatrix: ModelComparePairDiff[];
}

export interface EvalBenchSuiteMetrics {
  suite: string;
  caseCount: number;
  passed: number;
  failed: number;
  FP: number;
  FN: number;
  precision: number;
  recall: number;
  passRatePct: number;
  durationMs?: number;
  ok?: boolean;
}

export interface EvalBenchSummary {
  totalSuites: number;
  passedSuites: number;
  totalChecks: number;
  passedChecks: number;
  score: number;
}

export interface EvalBenchLiveReport {
  ok: boolean;
  generatedAt: string;
  durationMs: number;
  summary: EvalBenchSummary;
  suites: EvalBenchSuiteMetrics[];
  error?: string;
}

export interface EvalBenchSnapshotResult {
  ok: boolean;
  baselinePath: string;
  generatedAt: string | null;
  summary: EvalBenchSummary;
  suites: EvalBenchSuiteMetrics[];
  liveReport?: EvalBenchLiveReport | null;
  error?: string;
}
