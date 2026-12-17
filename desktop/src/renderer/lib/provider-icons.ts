/**
 * 模型服务商与具体模型的品牌图标识别、双主题配色与默认主模型推荐工具。
 */

import type { ProviderIconAssetKey } from "./provider-icon-svgs";

export type { ProviderIconAssetKey };

export type ProviderIconKind =
  | "deepseek"
  | "openai"
  | "anthropic"
  | "google"
  | "openrouter"
  | "groq"
  | "xai"
  | "mistral"
  | "ollama"
  | "moonshot"
  | "zhipu"
  | "qwen"
  | "minimax"
  | "meta"
  | "doubao"
  | "stepfun"
  | "cohere"
  | "perplexity"
  | "router"
  | "huggingface"
  | "fireworks"
  | "cerebras"
  | "azure"
  | "bedrock"
  | "together"
  | "nvidia"
  | "cloudflare"
  | "vercel"
  | "github-copilot"
  | "baseten"
  | "xiaomi"
  | "ant"
  | "siliconcloud"
  | "lmstudio"
  | "vllm"
  | "deepinfra"
  | "novita"
  | "hunyuan"
  | "yi"
  | "gateway";

export interface ProviderIconMeta {
  kind: ProviderIconKind;
  iconKey: ProviderIconAssetKey | null;
  colorClass: string;
  bgClass: string;
  monogram: string;
}

interface PaletteStyle {
  colorClass: string;
  bgClass: string;
}

const KIND_PALETTES: Record<Exclude<ProviderIconKind, "gateway">, PaletteStyle> = {
  deepseek: {
    colorClass: "text-[#4D6BFE] dark:text-[#6B8AFF]",
    bgClass: "bg-[#4D6BFE]/12 dark:bg-[#4D6BFE]/18"
  },
  openai: {
    colorClass: "text-[#0D9488] dark:text-[#10B981]",
    bgClass: "bg-[#10A37F]/12 dark:bg-[#10A37F]/18"
  },
  anthropic: {
    colorClass: "text-[#C8603C] dark:text-[#E28362]",
    bgClass: "bg-[#D97757]/12 dark:bg-[#D97757]/18"
  },
  google: {
    colorClass: "text-[#2563EB] dark:text-[#60A5FA]",
    bgClass: "bg-[#4285F4]/12 dark:bg-[#4285F4]/18"
  },
  zhipu: {
    colorClass: "text-[#2563EB] dark:text-[#38BDF8]",
    bgClass: "bg-[#38BDF8]/12 dark:bg-[#38BDF8]/18"
  },
  moonshot: {
    colorClass: "text-[#4F46E5] dark:text-[#818CF8]",
    bgClass: "bg-[#6366F1]/12 dark:bg-[#6366F1]/18"
  },
  qwen: {
    colorClass: "text-[#7C3AED] dark:text-[#A78BFA]",
    bgClass: "bg-[#7C3AED]/12 dark:bg-[#8B5CF6]/18"
  },
  minimax: {
    colorClass: "text-[#E11D48] dark:text-[#FB7185]",
    bgClass: "bg-[#F43F5E]/12 dark:bg-[#F43F5E]/18"
  },
  meta: {
    colorClass: "text-[#0668E1] dark:text-[#38BDF8]",
    bgClass: "bg-[#0668E1]/12 dark:bg-[#0668E1]/18"
  },
  doubao: {
    colorClass: "text-[#0284C7] dark:text-[#38BDF8]",
    bgClass: "bg-[#0EA5E9]/12 dark:bg-[#0EA5E9]/18"
  },
  xai: {
    colorClass: "text-[var(--text-primary)]",
    bgClass: "bg-[var(--bg-elevated)]"
  },
  mistral: {
    colorClass: "text-[#EA580C] dark:text-[#FB923C]",
    bgClass: "bg-[#F97316]/12 dark:bg-[#F97316]/18"
  },
  ollama: {
    colorClass: "text-[var(--text-primary)]",
    bgClass: "bg-[var(--bg-elevated)]"
  },
  openrouter: {
    colorClass: "text-[#6D28D9] dark:text-[#A78BFA]",
    bgClass: "bg-[#8B5CF6]/12 dark:bg-[#8B5CF6]/18"
  },
  groq: {
    colorClass: "text-[#EA580C] dark:text-[#FB923C]",
    bgClass: "bg-[#F55036]/12 dark:bg-[#F55036]/18"
  },
  azure: {
    colorClass: "text-[#0284C7] dark:text-[#38BDF8]",
    bgClass: "bg-[#0089D6]/12 dark:bg-[#0089D6]/18"
  },
  bedrock: {
    colorClass: "text-[#0891B2] dark:text-[#22D3EE]",
    bgClass: "bg-[#06B6D4]/12 dark:bg-[#06B6D4]/18"
  },
  huggingface: {
    colorClass: "text-[#CA8A04] dark:text-[#FACC15]",
    bgClass: "bg-[#EAB308]/12 dark:bg-[#EAB308]/18"
  },
  fireworks: {
    colorClass: "text-[#EA580C] dark:text-[#FB923C]",
    bgClass: "bg-[#F97316]/12 dark:bg-[#F97316]/18"
  },
  cerebras: {
    colorClass: "text-[#E11D48] dark:text-[#FB7185]",
    bgClass: "bg-[#F43F5E]/12 dark:bg-[#F43F5E]/18"
  },
  stepfun: {
    colorClass: "text-[#0D9488] dark:text-[#2DD4BF]",
    bgClass: "bg-[#14B8A6]/12 dark:bg-[#14B8A6]/18"
  },
  cohere: {
    colorClass: "text-[#3D5AFE] dark:text-[#818CF8]",
    bgClass: "bg-[#3D5AFE]/12 dark:bg-[#6366F1]/18"
  },
  perplexity: {
    colorClass: "text-[#0D9488] dark:text-[#2DD4BF]",
    bgClass: "bg-[#14B8A6]/12 dark:bg-[#14B8A6]/18"
  },
  router: {
    colorClass: "text-[var(--accent-primary)]",
    bgClass: "bg-[var(--accent-soft)]"
  },
  together: {
    colorClass: "text-[#DB2777] dark:text-[#F472B6]",
    bgClass: "bg-[#EC4899]/12 dark:bg-[#EC4899]/18"
  },
  nvidia: {
    colorClass: "text-[#65A30D] dark:text-[#84CC16]",
    bgClass: "bg-[#74B71B]/12 dark:bg-[#74B71B]/18"
  },
  cloudflare: {
    colorClass: "text-[#EA580C] dark:text-[#FB923C]",
    bgClass: "bg-[#F38020]/12 dark:bg-[#F38020]/18"
  },
  vercel: {
    colorClass: "text-[var(--text-primary)]",
    bgClass: "bg-[var(--bg-elevated)]"
  },
  "github-copilot": {
    colorClass: "text-[var(--text-primary)]",
    bgClass: "bg-[var(--bg-elevated)]"
  },
  baseten: {
    colorClass: "text-[var(--text-primary)]",
    bgClass: "bg-[var(--bg-elevated)]"
  },
  xiaomi: {
    colorClass: "text-[var(--text-primary)]",
    bgClass: "bg-[var(--bg-elevated)]"
  },
  ant: {
    colorClass: "text-[#144DFF] dark:text-[#60A5FA]",
    bgClass: "bg-[#144DFF]/12 dark:bg-[#144DFF]/18"
  },
  siliconcloud: {
    colorClass: "text-[#6E29F6] dark:text-[#A78BFA]",
    bgClass: "bg-[#6E29F6]/12 dark:bg-[#6E29F6]/18"
  },
  lmstudio: {
    colorClass: "text-[var(--text-primary)]",
    bgClass: "bg-[var(--bg-elevated)]"
  },
  vllm: {
    colorClass: "text-[#0284C7] dark:text-[#38BDF8]",
    bgClass: "bg-[#30A2FF]/12 dark:bg-[#30A2FF]/18"
  },
  deepinfra: {
    colorClass: "text-[#2A3275] dark:text-[#60A5FA]",
    bgClass: "bg-[#5699DB]/12 dark:bg-[#5699DB]/18"
  },
  novita: {
    colorClass: "text-[#059669] dark:text-[#34D399]",
    bgClass: "bg-[#23D57C]/12 dark:bg-[#23D57C]/18"
  },
  hunyuan: {
    colorClass: "text-[#0055E9] dark:text-[#60A5FA]",
    bgClass: "bg-[#0055E9]/12 dark:bg-[#0055E9]/18"
  },
  yi: {
    colorClass: "text-[#16A34A] dark:text-[#4ADE80]",
    bgClass: "bg-[#22C55E]/12 dark:bg-[#22C55E]/18"
  }
};

const GATEWAY_PALETTES: readonly PaletteStyle[] = [
  { colorClass: "text-[var(--accent-primary)]", bgClass: "bg-[var(--accent-soft)]" },
  { colorClass: "text-[#2563EB] dark:text-[#60A5FA]", bgClass: "bg-[#3B82F6]/12 dark:bg-[#3B82F6]/18" },
  { colorClass: "text-[#6D28D9] dark:text-[#A78BFA]", bgClass: "bg-[#8B5CF6]/12 dark:bg-[#8B5CF6]/18" },
  { colorClass: "text-[#C8603C] dark:text-[#E28362]", bgClass: "bg-[#D97757]/12 dark:bg-[#D97757]/18" },
  { colorClass: "text-[#0D9488] dark:text-[#2DD4BF]", bgClass: "bg-[#14B8A6]/12 dark:bg-[#14B8A6]/18" }
];

type VendorMatchRule = {
  kind: Exclude<ProviderIconKind, "gateway">;
  iconKey: ProviderIconAssetKey;
  pattern: RegExp;
};

// 具体模型的真实厂商与模型系列匹配规则（具体模型图标优先于母公司厂商图标）
const MODEL_VENDOR_MATCH_RULES: readonly VendorMatchRule[] = [
  { kind: "deepseek", iconKey: "deepseek", pattern: /deepseek/i },
  { kind: "anthropic", iconKey: "claude", pattern: /claude/i },
  { kind: "anthropic", iconKey: "anthropic", pattern: /anthropic/i },
  { kind: "google", iconKey: "gemini", pattern: /gemini/i },
  { kind: "google", iconKey: "gemma", pattern: /gemma/i },
  { kind: "google", iconKey: "google", pattern: /google/i },
  { kind: "openai", iconKey: "openai", pattern: /openai|\bgpt(?:[-_.\s]?\d|[-_.]?image|\b)|chatgpt|\bo[134](?:[-_.]|$)|\bcodex\b/i },
  { kind: "zhipu", iconKey: "chatglm", pattern: /chatglm|\bglm(?:[-_.\s]?\d|\b)/i },
  { kind: "zhipu", iconKey: "zai", pattern: /(?:^|[^a-z0-9])z[-.]?ai(?:$|[^a-z0-9])|\bzai\b/i },
  { kind: "zhipu", iconKey: "zhipu", pattern: /zhipu|bigmodel/i },
  { kind: "moonshot", iconKey: "kimi", pattern: /\bkimi(?:[-_.\s]?[k\d]|\b)/i },
  { kind: "moonshot", iconKey: "moonshot", pattern: /moonshot/i },
  { kind: "qwen", iconKey: "qwen", pattern: /qwen|qwq|tongyi|dashscope/i },
  { kind: "minimax", iconKey: "minimax", pattern: /minimax|\babab/i },
  { kind: "xai", iconKey: "grok", pattern: /\bgrok(?:[-_.\s]?\d|\b)/i },
  { kind: "xai", iconKey: "xai", pattern: /(?:^|[^a-z0-9])xai(?:$|[^a-z0-9])/i },
  { kind: "mistral", iconKey: "mistral", pattern: /mistral|codestral|mixtral|pixtral|ministral|devstral/i },
  { kind: "meta", iconKey: "meta", pattern: /meta-llama|\bllama(?:[-_.\s]?\d|\b)/i },
  { kind: "doubao", iconKey: "doubao", pattern: /doubao|\bseed[-_.\s]?\d/i },
  { kind: "doubao", iconKey: "bytedance", pattern: /bytedance|volces|volcengine/i },
  { kind: "stepfun", iconKey: "stepfun", pattern: /stepfun|\bstep[-_.\s]?\d/i },
  { kind: "cohere", iconKey: "cohere", pattern: /cohere|command-[ra]/i },
  { kind: "perplexity", iconKey: "perplexity", pattern: /perplexity|\bsonar\b/i },
  { kind: "hunyuan", iconKey: "hunyuan", pattern: /hunyuan/i },
  { kind: "yi", iconKey: "yi", pattern: /01-ai\/|\byi-(?:large|medium|vision|lightning|coder|spark|1\.5|34b|6b)\b/i },
  { kind: "xiaomi", iconKey: "xiaomimimo", pattern: /\bmimo(?:[-_.\s]?\d|\b)/i },
  { kind: "ant", iconKey: "ling", pattern: /\bling-(?:lite|plus|mini|flash|1t)\b|ant-ling/i },
  { kind: "nvidia", iconKey: "nvidia", pattern: /nemotron/i },
  { kind: "router", iconKey: "router", pattern: /(?:^|\/|\s)auto(?=\s*·|\s|$)/i }
];

// 服务商级别匹配规则（保持对自有/第三方网关的准确识别，厂商图标优先于单系列图标）
const PROVIDER_MATCH_RULES: readonly VendorMatchRule[] = [
  { kind: "deepseek", iconKey: "deepseek", pattern: /deepseek/i },
  { kind: "anthropic", iconKey: "anthropic", pattern: /anthropic/i },
  { kind: "anthropic", iconKey: "claude", pattern: /claude/i },
  { kind: "google", iconKey: "vertexai", pattern: /vertex/i },
  { kind: "google", iconKey: "google", pattern: /\bgoogle\b|generativelanguage/i },
  { kind: "google", iconKey: "gemini", pattern: /gemini/i },
  { kind: "openrouter", iconKey: "openrouter", pattern: /openrouter/i },
  { kind: "groq", iconKey: "groq", pattern: /\bgroq\b|api\.groq\.com/i },
  { kind: "azure", iconKey: "azure", pattern: /azure/i },
  { kind: "openai", iconKey: "openai", pattern: /openai/i },
  { kind: "xai", iconKey: "xai", pattern: /(?:^|[^a-z])xai(?:$|[^a-z])|x\.ai/i },
  { kind: "xai", iconKey: "grok", pattern: /grok/i },
  { kind: "mistral", iconKey: "mistral", pattern: /mistral|codestral/i },
  { kind: "ollama", iconKey: "ollama", pattern: /ollama|:11434\b/i },
  { kind: "moonshot", iconKey: "kimi", pattern: /kimi/i },
  { kind: "moonshot", iconKey: "moonshot", pattern: /moonshot/i },
  { kind: "zhipu", iconKey: "zai", pattern: /(?:^|[^a-z0-9])z[-.]?ai(?:$|[^a-z0-9])|\bzai\b/i },
  { kind: "zhipu", iconKey: "zhipu", pattern: /zhipu|bigmodel/i },
  { kind: "zhipu", iconKey: "chatglm", pattern: /chatglm|\bglm(?:[-_.\s]?\d|\b)/i },
  { kind: "qwen", iconKey: "qwen", pattern: /qwen|qwq|tongyi/i },
  { kind: "qwen", iconKey: "bailian", pattern: /dashscope|bailian/i },
  { kind: "qwen", iconKey: "alibaba", pattern: /alibaba|aliyun/i },
  { kind: "minimax", iconKey: "minimax", pattern: /minimax/i },
  { kind: "meta", iconKey: "meta", pattern: /meta-llama|\bllama\b/i },
  { kind: "doubao", iconKey: "volcengine", pattern: /volces|volcengine/i },
  { kind: "doubao", iconKey: "bytedance", pattern: /bytedance/i },
  { kind: "doubao", iconKey: "doubao", pattern: /doubao/i },
  { kind: "stepfun", iconKey: "stepfun", pattern: /stepfun/i },
  { kind: "cohere", iconKey: "cohere", pattern: /cohere/i },
  { kind: "perplexity", iconKey: "perplexity", pattern: /perplexity/i },
  { kind: "huggingface", iconKey: "huggingface", pattern: /huggingface|\bhf\.co\b/i },
  { kind: "fireworks", iconKey: "fireworks", pattern: /fireworks/i },
  { kind: "cerebras", iconKey: "cerebras", pattern: /cerebras/i },
  { kind: "bedrock", iconKey: "bedrock", pattern: /bedrock|amazonaws/i },
  { kind: "together", iconKey: "together", pattern: /together/i },
  { kind: "nvidia", iconKey: "nvidia", pattern: /nvidia/i },
  { kind: "cloudflare", iconKey: "cloudflare", pattern: /cloudflare/i },
  { kind: "vercel", iconKey: "vercel", pattern: /vercel/i },
  { kind: "github-copilot", iconKey: "githubcopilot", pattern: /github[-_]?copilot/i },
  { kind: "baseten", iconKey: "baseten", pattern: /baseten/i },
  { kind: "xiaomi", iconKey: "xiaomimimo", pattern: /xiaomi/i },
  { kind: "ant", iconKey: "ling", pattern: /ant[-_]?ling/i },
  { kind: "siliconcloud", iconKey: "siliconcloud", pattern: /silicon(?:flow|cloud)/i },
  { kind: "lmstudio", iconKey: "lmstudio", pattern: /lm[-_]?studio|:1234\b/i },
  { kind: "vllm", iconKey: "vllm", pattern: /\bvllm\b/i },
  { kind: "deepinfra", iconKey: "deepinfra", pattern: /deepinfra/i },
  { kind: "novita", iconKey: "novita", pattern: /novita/i },
  { kind: "hunyuan", iconKey: "hunyuan", pattern: /hunyuan/i },
  { kind: "yi", iconKey: "yi", pattern: /01\.ai|zeroone|lingyi/i }
];

const RECOMMENDED_MODEL_PATTERNS: Partial<Record<ProviderIconKind, readonly RegExp[]>> = {
  deepseek: [/^deepseek-v4/i, /^deepseek-chat$/i, /^deepseek-v3/i, /deepseek-reasoner/i, /chat/i],
  openai: [/^gpt-6/i, /^gpt-5/i, /^gpt-4o$/i, /^gpt-4\.1$/i, /^o3$/i, /gpt-4o/i, /^gpt-/i],
  anthropic: [/claude-sonnet-5/i, /claude-opus-5/i, /claude-sonnet-4/i, /claude-3-7-sonnet/i, /claude-3-5-sonnet/i, /sonnet/i, /opus/i],
  google: [
    /gemini-4/i,
    /^gemini-2\.5-pro$/i,
    /^gemini-2\.5-flash$/i,
    /gemini-2\.5-pro/i,
    /gemini-2\.5-flash/i,
    /gemini-.*pro/i
  ],
  openrouter: [/anthropic\/claude.*sonnet/i, /openai\/gpt-4o/i, /deepseek\/deepseek-chat/i],
  groq: [/llama-3\.3-70b/i, /qwen/i, /llama/i],
  xai: [/^grok-3$/i, /^grok-2$/i, /grok/i],
  mistral: [/mistral-large/i, /codestral/i, /mistral-medium/i],
  moonshot: [/kimi-k3/i, /kimi-k2/i, /moonshot/i, /kimi/i],
  zhipu: [/glm-5/i, /glm-4\.5/i, /glm-4/i, /glm/i],
  qwen: [/qwen3-coder/i, /qwen-3/i, /qwen-max/i, /qwen-plus/i, /qwen/i],
  minimax: [/minimax-m/i, /minimax/i]
};

/**
 * 基于服务商 ID 或显示名称生成 1-2 位大写首字母徽标文本。
 */
export function buildProviderMonogram(providerId: string, name?: string): string {
  const source = (providerId.trim() || name?.trim() || "AI").replace(/^custom[-_]?/i, "").trim() || providerId.trim() || "AI";
  const tokens = source
    .split(/[-_.\s/]+/)
    .map((t) => t.replace(/[^A-Za-z0-9\u4e00-\u9fff]/g, ""))
    .filter(Boolean);
  if (tokens.length >= 2) {
    return `${tokens[0].slice(0, 1)}${tokens[1].slice(0, 1)}`.toUpperCase();
  }
  const single = tokens[0] || source;
  return Array.from(single).slice(0, 2).join("").toUpperCase() || "AI";
}

function hashGatewayPalette(providerId: string): PaletteStyle {
  let hash = 2166136261;
  const normalized = providerId.trim().toLowerCase();
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const idx = Math.abs(hash) % GATEWAY_PALETTES.length;
  return GATEWAY_PALETTES[idx];
}

function matchVendorRules(
  haystack: string,
  rules: readonly VendorMatchRule[],
  monogram: string
): ProviderIconMeta | null {
  const clean = haystack.trim();
  if (!clean) return null;
  for (const rule of rules) {
    if (rule.pattern.test(clean)) {
      const palette = KIND_PALETTES[rule.kind];
      return {
        kind: rule.kind,
        iconKey: rule.iconKey,
        colorClass: palette.colorClass,
        bgClass: palette.bgClass,
        monogram
      };
    }
  }
  return null;
}

/**
 * 解析模型或服务商的图标类型、原版品牌图标键、配色方案及回退首字母。
 * 传入 modelId / modelName 时优先匹配具体模型的底层厂商（如聚合网关下的 GLM、DeepSeek、Claude、GPT 等），
 * 其中 modelId 优先级高于可能含网关描述前缀的 modelName。
 */
export function resolveProviderIconMeta(
  providerId: string,
  hints?: { name?: string; api?: string; baseUrl?: string; modelId?: string; modelName?: string }
): ProviderIconMeta {
  const monogram = buildProviderMonogram(providerId, hints?.name);

  const modelMatch =
    matchVendorRules(hints?.modelId ?? "", MODEL_VENDOR_MATCH_RULES, monogram) ??
    matchVendorRules(hints?.modelName ?? "", MODEL_VENDOR_MATCH_RULES, monogram);
  if (modelMatch) return modelMatch;

  const providerMatch = matchVendorRules(
    [providerId, hints?.name ?? "", hints?.baseUrl ?? ""].join(" "),
    PROVIDER_MATCH_RULES,
    monogram
  );
  if (providerMatch) return providerMatch;

  // 名称与地址均未命中时，仅对专属私有协议做次级回退，OpenAI 兼容接口保持聚合网关徽标
  if (hints?.api === "anthropic-messages") {
    const palette = KIND_PALETTES.anthropic;
    return { kind: "anthropic", iconKey: "anthropic", ...palette, monogram };
  }
  if (hints?.api === "google-generative-ai") {
    const palette = KIND_PALETTES.google;
    return { kind: "google", iconKey: "google", ...palette, monogram };
  }

  const gatewayPalette = hashGatewayPalette(providerId || hints?.name || "gateway");
  return {
    kind: "gateway",
    iconKey: null,
    colorClass: gatewayPalette.colorClass,
    bgClass: gatewayPalette.bgClass,
    monogram
  };
}

/**
 * 从服务商可用模型中挑选最适合设为默认主对话的模型 ID。
 */
export function pickRecommendedDefaultModel(
  providerId: string,
  models: readonly { id: string }[]
): string | null {
  if (!Array.isArray(models) || models.length === 0) {
    return null;
  }

  const kind = resolveProviderIconMeta(providerId).kind;
  const patterns = RECOMMENDED_MODEL_PATTERNS[kind];
  if (patterns) {
    for (const pattern of patterns) {
      const hit = models.find((m) => pattern.test(m.id));
      if (hit) return hit.id;
    }
  }

  // 通用优先选择主力通用模型，避开轻量小模型或向量/语音模型
  const primaryCandidate = models.find(
    (m) => !/(mini|nano|haiku|flash-lite|embed|tts|whisper|dall-e|imagen)/i.test(m.id)
  );
  return (primaryCandidate ?? models[0]).id;
}
