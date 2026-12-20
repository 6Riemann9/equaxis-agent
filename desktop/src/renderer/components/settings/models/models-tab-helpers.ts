import type {
  ModelDescriptor,
  ModelEntryConfig,
  ModelProviderSummary,
  ModelSlotId,
  ModelSlotSummary
} from "@shared/protocol";
import { modelDisplayName } from "../../../lib/model-identity";
import type { I18nKey, TranslatorFn } from "../../../lib/i18n";
import type { ProviderDraft } from "../ModelProviderEditor";
import type { ProviderPreset } from "../model-presets";

const SLOT_LABEL_KEYS: Record<ModelSlotId, { titleKey: I18nKey; descKey: I18nKey }> = {
  main: { titleKey: "sx.models.slot.main.title", descKey: "sx.models.slot.main.desc" },
  dream: { titleKey: "sx.models.slot.dream.title", descKey: "sx.models.slot.dream.desc" },
  advisor: { titleKey: "sx.models.slot.advisor.title", descKey: "sx.models.slot.advisor.desc" },
  planner: { titleKey: "sx.models.slot.planner.title", descKey: "sx.models.slot.planner.desc" },
  worker: { titleKey: "sx.models.slot.worker.title", descKey: "sx.models.slot.worker.desc" },
  critic: { titleKey: "sx.models.slot.critic.title", descKey: "sx.models.slot.critic.desc" },
  challenge: { titleKey: "sx.models.slot.challenge.title", descKey: "sx.models.slot.challenge.desc" }
};

export function personalReviewSlot(slot: ModelSlotId): boolean {
  return slot === "critic" || slot === "challenge";
}

export function getSlotTitle(slot: ModelSlotId, t: TranslatorFn): string {
  const entry = SLOT_LABEL_KEYS[slot];
  return entry ? t(entry.titleKey) : slot;
}

export function getSlotDesc(slot: ModelSlotId, t: TranslatorFn): string {
  const entry = SLOT_LABEL_KEYS[slot];
  return entry ? t(entry.descKey) : "";
}

const REASONING_MODEL_FALLBACK_RE =
  /(?:deepseek-flash|deepseek-v4|deepseek-v3\.2|deepseek-reasoner|reason|r1|o1|o3|o4|thinking|sonnet|opus|pro|gpt-5|gemini-2\.5|gemini-3|qwen3|glm-4\.5|glm-5|kimi-k)/i;
const IMAGE_INPUT_FALLBACK_RE = /vision|vl|gpt-4o|gpt-5|claude|gemini/i;

function stripModelGroupPrefix(modelId: string): { prefix: string; afterFirst: string; bareId: string } {
  const trimmed = modelId.trim();
  const firstSlash = trimmed.indexOf("/");
  if (firstSlash < 0) {
    return { prefix: "", afterFirst: trimmed, bareId: trimmed };
  }
  const lastSlash = trimmed.lastIndexOf("/");
  return {
    prefix: trimmed.slice(0, firstSlash),
    afterFirst: trimmed.slice(firstSlash + 1),
    bareId: trimmed.slice(lastSlash + 1)
  };
}

function sameModelToken(a: string, b: string): boolean {
  return a === b || a.toLowerCase() === b.toLowerCase();
}

function findBuiltinDescriptorMatch(
  modelId: string,
  providerId: string,
  availableModels: readonly ModelDescriptor[]
): ModelDescriptor | undefined {
  if (!availableModels.length) return undefined;
  const cleanId = modelId.trim();
  const cleanProvider = providerId.trim();
  const { prefix, afterFirst, bareId } = stripModelGroupPrefix(cleanId);

  const pickBest = (pred: (m: ModelDescriptor) => boolean): ModelDescriptor | undefined => {
    const matches = availableModels.filter(pred);
    if (matches.length === 0) return undefined;
    return (
      matches.find((m) => !m.isRelay && typeof m.reasoning === "boolean" && typeof m.contextWindow === "number") ??
      matches.find((m) => typeof m.reasoning === "boolean" && typeof m.contextWindow === "number") ??
      matches.find((m) => !m.isRelay && typeof m.reasoning === "boolean") ??
      matches.find((m) => typeof m.reasoning === "boolean") ??
      matches[0]
    );
  };

  if (cleanProvider) {
    const sameExact = pickBest((m) => m.provider === cleanProvider && sameModelToken(m.id, cleanId));
    if (sameExact) return sameExact;
    const sameStripped = pickBest(
      (m) =>
        m.provider === cleanProvider &&
        (sameModelToken(m.id, afterFirst) ||
          sameModelToken(m.id, bareId) ||
          sameModelToken(stripModelGroupPrefix(m.id).bareId, bareId))
    );
    if (sameStripped) return sameStripped;
  }

  if (prefix) {
    const prefixedMatch = pickBest(
      (m) => sameModelToken(m.provider, prefix) && (sameModelToken(m.id, afterFirst) || sameModelToken(m.id, bareId))
    );
    if (prefixedMatch) return prefixedMatch;
  }

  const crossExact = pickBest(
    (m) => sameModelToken(m.id, cleanId) || sameModelToken(m.id, afterFirst) || sameModelToken(m.id, bareId)
  );
  if (crossExact) return crossExact;

  return pickBest((m) => sameModelToken(stripModelGroupPrefix(m.id).bareId, bareId));
}

/**
 * 构造导入或手动添加的模型条目：优先从可用内置目录继承 `reasoning` 与 `contextWindow`，未命中时走现代推理模型兜底匹配。
 */
export function buildImportedModelEntry(
  modelId: string,
  providerId: string,
  availableModels: readonly ModelDescriptor[]
): ModelEntryConfig {
  const cleanId = modelId.trim();
  const matched = findBuiltinDescriptorMatch(cleanId, providerId, availableModels);
  const reasoning =
    typeof matched?.reasoning === "boolean"
      ? matched.reasoning
      : REASONING_MODEL_FALLBACK_RE.test(cleanId);
  const contextWindow =
    typeof matched?.contextWindow === "number" && matched.contextWindow > 0
      ? Math.round(matched.contextWindow)
      : undefined;
  return {
    id: cleanId,
    name: cleanId,
    reasoning,
    input: IMAGE_INPUT_FALLBACK_RE.test(cleanId) ? ["text", "image"] : ["text"],
    ...(contextWindow ? { contextWindow } : {})
  };
}

export function buildAvailableOptionsByProvider(
  availableModels: readonly ModelDescriptor[]
): Array<[string, Array<{ value: string; label: string }>]> {
  const groups = new Map<string, Array<{ value: string; label: string }>>();
  for (const m of availableModels) {
    const list = groups.get(m.provider) ?? [];
    list.push({
      value: `${m.provider}/${m.id}`,
      label:
        m.provider === "magpie" && m.id.startsWith("auto/")
          ? modelDisplayName(m)
          : m.name && m.name !== m.id
            ? `${m.name} (${m.id})`
            : m.id
    });
    groups.set(m.provider, list);
  }
  return [...groups.entries()];
}

export function filterProvidersList(
  providers: readonly ModelProviderSummary[],
  query: string
): ModelProviderSummary[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...providers];
  return providers.filter(
    (p) => p.id.toLowerCase().includes(q) || (p.name && p.name.toLowerCase().includes(q))
  );
}

export function collectTrimmedHeaders(headers: ReadonlyArray<{ key: string; value: string }>): Record<string, string> {
  const headersObj: Record<string, string> = {};
  for (const h of headers) {
    const k = h.key.trim();
    const v = h.value.trim();
    if (k) headersObj[k] = v;
  }
  return headersObj;
}

export function resolveNextProviderId(
  providers: readonly ModelProviderSummary[],
  slots: readonly ModelSlotSummary[],
  preferredProviderId: string | undefined,
  currentSelectedId: string
): string {
  return (
    (preferredProviderId && providers.some((p) => p.id === preferredProviderId) ? preferredProviderId : null) ??
    (providers.some((p) => p.id === currentSelectedId) ? currentSelectedId : null) ??
    slots.find((slot) => slot.slot === "main" && providers.some((p) => p.id === slot.provider))?.provider ??
    providers[0]?.id ??
    ""
  );
}

export function buildPresetProviderDraft(
  preset: ProviderPreset,
  existingIds: ReadonlySet<string>
): ProviderDraft {
  let candidateId = preset.id;
  let suffix = 2;
  if (preset.id !== "ollama") {
    while (existingIds.has(candidateId)) {
      candidateId = `${preset.id}-${suffix}`;
      suffix += 1;
    }
  }
  return {
    id: candidateId,
    isNewCustom: preset.id !== "ollama",
    name: preset.name,
    api: preset.api,
    baseUrl: preset.baseUrl,
    apiKeyInput: "",
    clearApiKey: false,
    headers: [],
    models: [
      {
        id: preset.sampleModelId,
        name: preset.sampleModelId,
        reasoning: true,
        input: ["text"]
      }
    ]
  };
}
