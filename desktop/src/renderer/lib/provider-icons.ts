/**
 * 模型服务商与具体模型的厂商矢量图标识别、双主题配色与默认主模型推荐工具。
 */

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
  | "deepexi"
  | "router"
  | "huggingface"
  | "fireworks"
  | "cerebras"
  | "azure"
  | "bedrock"
  | "gateway";

export interface ProviderIconMeta {
  kind: ProviderIconKind;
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
  deepexi: {
    colorClass: "text-[#2563EB] dark:text-[#60A5FA]",
    bgClass: "bg-[#3B82F6]/12 dark:bg-[#3B82F6]/18"
  },
  router: {
    colorClass: "text-[var(--accent-primary)]",
    bgClass: "bg-[var(--accent-soft)]"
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
  pattern: RegExp;
};

// 具体模型的真实厂商匹配规则（用于识别聚合网关/中转下不同模型的底层归属厂商）
const MODEL_VENDOR_MATCH_RULES: readonly VendorMatchRule[] = [
  { kind: "deepseek", pattern: /deepseek/i },
  { kind: "anthropic", pattern: /anthropic|claude/i },
  { kind: "google", pattern: /google|gemini|gemma/i },
  { kind: "openai", pattern: /openai|\bgpt(?:[-_.\s]?\d|\b)|chatgpt|\bo[134](?:[-_.]|$)|\bcodex\b/i },
  { kind: "zhipu", pattern: /zhipu|chatglm|\bglm(?:[-_.\s]?\d|\b)|bigmodel|(?:^|[^a-z0-9])z[-.]?ai(?:$|[^a-z0-9])/i },
  { kind: "moonshot", pattern: /moonshot|\bkimi(?:[-_.\s]?[k\d]|\b)/i },
  { kind: "qwen", pattern: /qwen|qwq|tongyi|dashscope/i },
  { kind: "minimax", pattern: /minimax|\babab/i },
  { kind: "xai", pattern: /(?:^|[^a-z0-9])xai(?:$|[^a-z0-9])|\bgrok(?:[-_.\s]?\d|\b)/i },
  { kind: "mistral", pattern: /mistral|codestral|mixtral|pixtral|ministral|devstral/i },
  { kind: "meta", pattern: /meta-llama|\bllama(?:[-_.\s]?\d|\b)/i },
  { kind: "doubao", pattern: /doubao|bytedance|volces|\bseed[-_.\s]?\d/i },
  { kind: "stepfun", pattern: /stepfun|\bstep[-_.\s]?\d/i },
  { kind: "cohere", pattern: /cohere|command-[ra]/i },
  { kind: "perplexity", pattern: /perplexity|\bsonar\b/i },
  { kind: "router", pattern: /(?:^|\/|\s)auto(?=\s*·|\s|$)/i },
  { kind: "deepexi", pattern: /deepexi/i }
];

// 服务商级别匹配规则（保持对自有/第三方网关的准确识别）
const PROVIDER_MATCH_RULES: readonly VendorMatchRule[] = [
  { kind: "deepseek", pattern: /deepseek/i },
  { kind: "anthropic", pattern: /anthropic|claude/i },
  { kind: "google", pattern: /google|gemini|generativelanguage/i },
  { kind: "openrouter", pattern: /openrouter/i },
  { kind: "groq", pattern: /\bgroq\b|api\.groq\.com/i },
  { kind: "azure", pattern: /azure/i },
  { kind: "openai", pattern: /openai/i },
  { kind: "xai", pattern: /(?:^|[^a-z])xai(?:$|[^a-z])|x\.ai|grok/i },
  { kind: "mistral", pattern: /mistral|codestral/i },
  { kind: "ollama", pattern: /ollama|:11434\b/i },
  { kind: "moonshot", pattern: /moonshot|kimi/i },
  { kind: "zhipu", pattern: /zhipu|chatglm|\bglm(?:[-_.\s]?\d|\b)|bigmodel/i },
  { kind: "qwen", pattern: /qwen|dashscope|tongyi/i },
  { kind: "minimax", pattern: /minimax/i },
  { kind: "meta", pattern: /meta-llama|\bllama\b/i },
  { kind: "doubao", pattern: /doubao|volces|bytedance/i },
  { kind: "stepfun", pattern: /stepfun/i },
  { kind: "cohere", pattern: /cohere/i },
  { kind: "perplexity", pattern: /perplexity/i },
  { kind: "deepexi", pattern: /deepexi/i },
  { kind: "huggingface", pattern: /huggingface|\bhf\.co\b/i },
  { kind: "fireworks", pattern: /fireworks/i },
  { kind: "cerebras", pattern: /cerebras/i },
  { kind: "bedrock", pattern: /bedrock|amazonaws/i }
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

/**
 * 解析模型或服务商的图标类型、配色方案及回退首字母。
 * 传入 modelId / modelName 时优先匹配具体模型的底层厂商（如聚合网关下的 GLM、DeepSeek、Claude、GPT 等）。
 */
export function resolveProviderIconMeta(
  providerId: string,
  hints?: { name?: string; api?: string; baseUrl?: string; modelId?: string; modelName?: string }
): ProviderIconMeta {
  const monogram = buildProviderMonogram(providerId, hints?.name);
  const modelHaystack = [hints?.modelId ?? "", hints?.modelName ?? ""].join(" ").trim();

  if (modelHaystack) {
    for (const rule of MODEL_VENDOR_MATCH_RULES) {
      if (rule.pattern.test(modelHaystack)) {
        const palette = KIND_PALETTES[rule.kind];
        return {
          kind: rule.kind,
          colorClass: palette.colorClass,
          bgClass: palette.bgClass,
          monogram
        };
      }
    }
  }

  const haystack = [providerId, hints?.name ?? "", hints?.baseUrl ?? ""].join(" ").trim();
  for (const rule of PROVIDER_MATCH_RULES) {
    if (rule.pattern.test(haystack)) {
      const palette = KIND_PALETTES[rule.kind];
      return {
        kind: rule.kind,
        colorClass: palette.colorClass,
        bgClass: palette.bgClass,
        monogram
      };
    }
  }

  // 名称与地址均未命中时，仅对专属私有协议做次级回退，OpenAI 兼容接口保持聚合网关徽标
  if (hints?.api === "anthropic-messages") {
    const palette = KIND_PALETTES.anthropic;
    return { kind: "anthropic", ...palette, monogram };
  }
  if (hints?.api === "google-generative-ai") {
    const palette = KIND_PALETTES.google;
    return { kind: "google", ...palette, monogram };
  }

  const gatewayPalette = hashGatewayPalette(providerId || hints?.name || "gateway");
  return {
    kind: "gateway",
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
