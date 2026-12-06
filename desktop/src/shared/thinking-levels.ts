/**
 * 思考强度档位定义、标准化中英文标签与分模型支持度解析工具。
 * 与底层 @earendil-works/pi-ai 的 getSupportedThinkingLevels / clampThinkingLevel 保持严格一致。
 */

export const ALL_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
] as const;

export type ThinkingLevel = (typeof ALL_THINKING_LEVELS)[number];

export const DEFAULT_REASONING_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high"
];

export interface ThinkingLevelMeta {
  zh: string;
  en: string;
  shortZh: string;
  shortEn: string;
  descZh: string;
  descEn: string;
}

export const THINKING_LEVEL_META: Record<ThinkingLevel, ThinkingLevelMeta> = {
  off: {
    zh: "关闭",
    en: "Off",
    shortZh: "关闭",
    shortEn: "Off",
    descZh: "直接输出回答，不进行内部思考，响应最快",
    descEn: "Direct answer without internal reasoning; fastest response"
  },
  minimal: {
    zh: "极低",
    en: "Minimal",
    shortZh: "极低",
    shortEn: "Min",
    descZh: "极短思路校验，几乎不增加等待时间",
    descEn: "Brief sanity check with near-zero added latency"
  },
  low: {
    zh: "低",
    en: "Low",
    shortZh: "低",
    shortEn: "Low",
    descZh: "轻度思考，适合日常问答与简单修改",
    descEn: "Light reasoning for everyday Q&A and quick edits"
  },
  medium: {
    zh: "中",
    en: "Medium",
    shortZh: "中",
    shortEn: "Med",
    descZh: "均衡思考深度与速度，适合多数开发任务",
    descEn: "Balanced depth and speed for most coding tasks"
  },
  high: {
    zh: "高",
    en: "High",
    shortZh: "高",
    shortEn: "High",
    descZh: "深度拆解与验证，适合复杂逻辑与问题排查",
    descEn: "Deep analysis and verification for complex debugging"
  },
  xhigh: {
    zh: "极高",
    en: "Extra High",
    shortZh: "极高",
    shortEn: "XHigh",
    descZh: "扩展深度推理，适合架构设计与高难攻坚",
    descEn: "Extended deep reasoning for architecture and tough problems"
  },
  max: {
    zh: "最高",
    en: "Max",
    shortZh: "最高",
    shortEn: "Max",
    descZh: "全力深度思考，不设保留，耗时与消耗最高",
    descEn: "Maximum reasoning budget with highest latency and token cost"
  }
};

export interface ModelThinkingCapabilities {
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null | undefined> | null;
  thinkingLevels?: readonly string[] | null;
}

const VALID_LEVEL_SET = new Set<string>(ALL_THINKING_LEVELS);

/**
 * 规范化思考强度字符串，无法识别时返回 null。
 */
export function normalizeThinkingLevel(raw: string | null | undefined): ThinkingLevel | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  return VALID_LEVEL_SET.has(normalized) ? (normalized as ThinkingLevel) : null;
}

/**
 * 解析指定模型实际支持的有序思考强度档位列表。
 */
export function resolveSupportedThinkingLevels(
  model?: ModelThinkingCapabilities | null
): ThinkingLevel[] {
  if (Array.isArray(model?.thinkingLevels) && model.thinkingLevels.length > 0) {
    const allowed = new Set<ThinkingLevel>();
    for (const raw of model.thinkingLevels) {
      const normalized = normalizeThinkingLevel(raw);
      if (normalized) allowed.add(normalized);
    }
    const ordered = ALL_THINKING_LEVELS.filter((lv) => allowed.has(lv));
    if (ordered.length > 0) return ordered;
  }

  if (model?.reasoning === false) {
    return ["off"];
  }

  if (model?.thinkingLevelMap && typeof model.thinkingLevelMap === "object") {
    const map = model.thinkingLevelMap;
    const supported = ALL_THINKING_LEVELS.filter((level) => {
      const mapped = map[level];
      if (mapped === null) return false;
      if (level === "xhigh" || level === "max") return mapped !== undefined;
      return true;
    });
    return supported.length > 0 ? supported : ["off"];
  }

  return [...DEFAULT_REASONING_THINKING_LEVELS];
}

/**
 * 判断模型是否支持在多个思考强度档位之间调节。
 */
export function supportsThinkingAdjustment(model?: ModelThinkingCapabilities | null): boolean {
  return resolveSupportedThinkingLevels(model).length > 1;
}

/**
 * 将请求档位夹取到目标模型支持的最近可用档位（优先向上升级，找不到再降级）。
 */
export function clampThinkingLevelForModel(
  model: ModelThinkingCapabilities | null | undefined,
  requestedLevel: string | null | undefined
): ThinkingLevel {
  const available = resolveSupportedThinkingLevels(model);
  const normalized = normalizeThinkingLevel(requestedLevel);
  if (normalized && available.includes(normalized)) {
    return normalized;
  }
  const idx = normalized ? ALL_THINKING_LEVELS.indexOf(normalized) : -1;
  if (idx === -1) {
    return available[0] ?? "off";
  }
  for (let i = idx; i < ALL_THINKING_LEVELS.length; i += 1) {
    const candidate = ALL_THINKING_LEVELS[i];
    if (available.includes(candidate)) return candidate;
  }
  for (let i = idx - 1; i >= 0; i -= 1) {
    const candidate = ALL_THINKING_LEVELS[i];
    if (available.includes(candidate)) return candidate;
  }
  return available[0] ?? "off";
}

/**
 * 获取指定思考强度档位的标准中英文名称与说明文案。
 */
export function getThinkingLevelMeta(level: string | null | undefined): ThinkingLevelMeta {
  const normalized = normalizeThinkingLevel(level);
  if (normalized) {
    return THINKING_LEVEL_META[normalized];
  }
  const fallback = typeof level === "string" && level.trim() ? level.trim() : "medium";
  return {
    zh: fallback,
    en: fallback,
    shortZh: fallback,
    shortEn: fallback,
    descZh: `当前思考强度：${fallback}`,
    descEn: `Current thinking level: ${fallback}`
  };
}
