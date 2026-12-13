import { isLocalModelProvider } from "@shared/network-profile";
import type { ModelApiProtocol, ModelSlotId } from "@shared/protocol";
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

export type SlotScenePresetId = "balanced" | "flagship" | "local";

export interface SlotScenePresetMeta {
  id: SlotScenePresetId;
  titleKey: I18nKey;
  descKey: I18nKey;
}

export const SLOT_SCENE_PRESETS: readonly SlotScenePresetMeta[] = [
  {
    id: "balanced",
    titleKey: "sx.models.scenePreset.balanced.title",
    descKey: "sx.models.scenePreset.balanced.desc"
  },
  {
    id: "flagship",
    titleKey: "sx.models.scenePreset.flagship.title",
    descKey: "sx.models.scenePreset.flagship.desc"
  },
  {
    id: "local",
    titleKey: "sx.models.scenePreset.local.title",
    descKey: "sx.models.scenePreset.local.desc"
  }
];

export interface AvailableModelCandidate {
  isRelay?: boolean;
  provider: string;
  id: string;
  name?: string;
  baseUrl?: string;
}

const LOCAL_PROVIDER_RE = /^(?:ollama|lmstudio|vllm|local|llama\.?cpp|jan|mlx)/i;
const FLAGSHIP_MODEL_RE = /(?:opus|gpt-5|o3|o4|sonnet-4|reasoner|r1|gemini-2\.5-pro|gemini-3|pro-preview|codex)/i;
const FAST_CHEAP_MODEL_RE = /(?:flash|mini|haiku|nano|lite|fast|deepseek-chat|deepseek-v\d+(?:\.\d+)?-flash|qwen.*(?:7b|14b|coder))/i;

function scoreModelForRole(model: AvailableModelCandidate, role: "flagship" | "fast"): number {
  const key = `${model.provider}/${model.id}`;
  let score = 0;
  if (role === "flagship") {
    if (FLAGSHIP_MODEL_RE.test(key)) score += 60;
    if (/opus|gpt-5|sonnet-4|gemini-2\.5-pro|deepseek-reasoner/i.test(key)) score += 30;
    if (FAST_CHEAP_MODEL_RE.test(key)) score -= 15;
  } else {
    if (FAST_CHEAP_MODEL_RE.test(key)) score += 60;
    if (/flash|mini|haiku|deepseek-chat/i.test(key)) score += 25;
    if (/opus|o1-pro/i.test(key)) score -= 20;
  }
  if (LOCAL_PROVIDER_RE.test(model.provider)) score -= 10;
  return score;
}

/**
 * 基于用户当前已配置凭据的可用模型，按场景预设推导 5 组槽位（main/planner/advisor/worker/dream）映射。
 */
export function resolveSlotScenePreset(
  presetId: SlotScenePresetId,
  availableModels: readonly AvailableModelCandidate[],
  options: { hasWorkspace?: boolean; currentMain?: string } = {}
): {
  assignments: Array<{ slotId: ModelSlotId; provider: string; model: string }>;
  reasonKey?: I18nKey;
} {
  if (!availableModels.length) {
    return { assignments: [], reasonKey: "sx.models.presetNoModel" };
  }

  let pool = [...availableModels];
  if (presetId === "local") {
    pool = pool.filter(m => m.baseUrl && isLocalModelProvider(m));
    if (pool.length === 0) {
      return { assignments: [], reasonKey: "sx.models.presetNoLocalModel" };
    }
  }

  const pickBest = (role: "flagship" | "fast"): AvailableModelCandidate => {
    const sorted = [...pool].sort((a, b) => scoreModelForRole(b, role) - scoreModelForRole(a, role));
    return sorted[0];
  };

  const flagship = pickBest("flagship");
  const fast = pickBest("fast");
  const mainPick =
    presetId === "balanced" && options.currentMain
      ? pool.find((m) => `${m.provider}/${m.id}` === options.currentMain) ?? flagship
      : flagship;

  const assignments: Array<{ slotId: ModelSlotId; provider: string; model: string }> = [
    { slotId: "main", provider: mainPick.provider, model: mainPick.id }
  ];

  if (options.hasWorkspace !== false) {
    if (presetId === "balanced") {
      assignments.push(
        { slotId: "planner", provider: flagship.provider, model: flagship.id },
        { slotId: "advisor", provider: flagship.provider, model: flagship.id },
        { slotId: "worker", provider: fast.provider, model: fast.id },
        { slotId: "dream", provider: fast.provider, model: fast.id }
      );
    } else {
      assignments.push(
        { slotId: "planner", provider: flagship.provider, model: flagship.id },
        { slotId: "advisor", provider: flagship.provider, model: flagship.id },
        { slotId: "worker", provider: flagship.provider, model: flagship.id },
        { slotId: "dream", provider: flagship.provider, model: flagship.id }
      );
    }
  }

  return { assignments };
}
