/**
 * 模型服务商矢量图标类型、色彩配对与默认主模型推荐工具。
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
  deepseek: { colorClass: "text-sky-400", bgClass: "bg-sky-500/12" },
  openai: { colorClass: "text-emerald-400", bgClass: "bg-emerald-500/12" },
  anthropic: { colorClass: "text-amber-400", bgClass: "bg-amber-500/12" },
  google: { colorClass: "text-blue-400", bgClass: "bg-blue-500/12" },
  openrouter: { colorClass: "text-violet-400", bgClass: "bg-violet-500/12" },
  groq: { colorClass: "text-orange-400", bgClass: "bg-orange-500/12" },
  azure: { colorClass: "text-cyan-400", bgClass: "bg-cyan-500/12" },
  xai: { colorClass: "text-[var(--text-primary)]", bgClass: "bg-[var(--bg-elevated)]" },
  mistral: { colorClass: "text-amber-400", bgClass: "bg-amber-500/12" },
  ollama: { colorClass: "text-teal-400", bgClass: "bg-teal-500/12" },
  moonshot: { colorClass: "text-indigo-400", bgClass: "bg-indigo-500/12" },
  zhipu: { colorClass: "text-teal-400", bgClass: "bg-teal-500/12" },
  qwen: { colorClass: "text-purple-400", bgClass: "bg-purple-500/12" },
  minimax: { colorClass: "text-rose-400", bgClass: "bg-rose-500/12" },
  huggingface: { colorClass: "text-yellow-400", bgClass: "bg-yellow-500/12" },
  fireworks: { colorClass: "text-orange-400", bgClass: "bg-orange-500/12" },
  cerebras: { colorClass: "text-rose-400", bgClass: "bg-rose-500/12" },
  bedrock: { colorClass: "text-cyan-400", bgClass: "bg-cyan-500/12" }
};

const GATEWAY_PALETTES: readonly PaletteStyle[] = [
  { colorClass: "text-[var(--accent-primary)]", bgClass: "bg-[var(--accent-soft)]" },
  { colorClass: "text-sky-400", bgClass: "bg-sky-500/12" },
  { colorClass: "text-violet-400", bgClass: "bg-violet-500/12" },
  { colorClass: "text-amber-400", bgClass: "bg-amber-500/12" },
  { colorClass: "text-teal-400", bgClass: "bg-teal-500/12" }
];

const PROVIDER_MATCH_RULES: ReadonlyArray<{
  kind: Exclude<ProviderIconKind, "gateway">;
  pattern: RegExp;
}> = [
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
  { kind: "zhipu", pattern: /zhipu|\bglm\b|bigmodel/i },
  { kind: "qwen", pattern: /qwen|dashscope|tongyi/i },
  { kind: "minimax", pattern: /minimax/i },
  { kind: "huggingface", pattern: /huggingface|\bhf\.co\b/i },
  { kind: "fireworks", pattern: /fireworks/i },
  { kind: "cerebras", pattern: /cerebras/i },
  { kind: "bedrock", pattern: /bedrock|amazonaws/i }
];

const RECOMMENDED_MODEL_PATTERNS: Partial<Record<ProviderIconKind, readonly RegExp[]>> = {
  deepseek: [/^deepseek-chat$/i, /^deepseek-v3/i, /deepseek-reasoner/i, /chat/i],
  openai: [/^gpt-5/i, /^gpt-4o$/i, /^gpt-4\.1$/i, /^o3$/i, /gpt-4o/i, /^gpt-/i],
  anthropic: [/claude-sonnet-4/i, /claude-3-7-sonnet/i, /claude-3-5-sonnet/i, /sonnet/i, /opus/i],
  google: [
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
  moonshot: [/kimi-k2/i, /moonshot/i, /kimi/i],
  zhipu: [/glm-4\.5/i, /glm-4/i, /glm/i],
  qwen: [/qwen3-coder/i, /qwen-max/i, /qwen-plus/i, /qwen/i],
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
 * 解析模型服务商的图标类型、配色方案及回退首字母。
 */
export function resolveProviderIconMeta(
  providerId: string,
  hints?: { name?: string; api?: string; baseUrl?: string }
): ProviderIconMeta {
  const haystack = [providerId, hints?.name ?? "", hints?.baseUrl ?? ""].join(" ").trim();
  const monogram = buildProviderMonogram(providerId, hints?.name);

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
