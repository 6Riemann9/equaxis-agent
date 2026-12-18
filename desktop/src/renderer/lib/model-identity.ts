import type { ProjectConfigData } from "../../shared/protocol";

export interface ModelRef {
  provider: string;
  id: string;
}

/**
 * 按首个 `/` 解析完整的模型标识字符串（例如 `"magpie/auto/glm-5.3-flash"`
 * 解析为 `{ provider: "magpie", id: "auto/glm-5.3-flash" }`），
 * 避免带斜杠的路由组模型 ID 被按最后一个 `/` 截断。
 */
export function parseModelLabel(label?: string | null): ModelRef | null {
  if (typeof label !== "string") return null;
  const trimmed = label.trim();
  if (!trimmed) return null;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= trimmed.length - 1) return null;
  const provider = trimmed.slice(0, slashIdx).trim();
  const id = trimmed.slice(slashIdx + 1).trim();
  if (!provider || !id) return null;
  return { provider, id };
}

/**
 * 解析项目生效默认模型：优先使用后端计算后的 `effectiveDefaultProvider/Model`
 *（包含项目覆盖与继承全局默认），并兼容未升级返回的旧字段 `defaultProvider/Model`。
 */
export function resolveEffectiveProjectDefault(
  projCfg?: Partial<
    Pick<
      ProjectConfigData,
      "defaultProvider" | "defaultModel" | "effectiveDefaultProvider" | "effectiveDefaultModel"
    >
  > | null
): ModelRef | null {
  if (!projCfg) return null;
  const effProvider =
    typeof projCfg.effectiveDefaultProvider === "string"
      ? projCfg.effectiveDefaultProvider.trim()
      : "";
  const effModel =
    typeof projCfg.effectiveDefaultModel === "string" ? projCfg.effectiveDefaultModel.trim() : "";
  if (effProvider && effModel) {
    return { provider: effProvider, id: effModel };
  }
  const ownProvider =
    typeof projCfg.defaultProvider === "string" ? projCfg.defaultProvider.trim() : "";
  const ownModel = typeof projCfg.defaultModel === "string" ? projCfg.defaultModel.trim() : "";
  if (ownProvider && ownModel) {
    return { provider: ownProvider, id: ownModel };
  }
  return null;
}

export function resolveSyncedActiveModel(
  current: ModelRef | null,
  isActiveSession: boolean,
  modelLabel?: string | null
): ModelRef | null {
  if (!isActiveSession) return current;
  const parsed = parseModelLabel(modelLabel);
  if (!parsed) return current;
  if (current?.provider === parsed.provider && current?.id === parsed.id) {
    return current;
  }
  return parsed;
}

export function formatModelLabel(provider?: string | null, id?: string | null): string {
  const p = typeof provider === "string" ? provider.trim() : "";
  const m = typeof id === "string" ? id.trim() : "";
  return p && m ? `${p}/${m}` : "";
}

/** Magpie appends redundant routing information to auto group names. Keep the actual ID intact. */
export function modelDisplayName(model: ModelRef & { name?: string }): string {
  const name = model.name?.trim() || model.id;
  return model.provider.toLowerCase() === "magpie" && model.id.startsWith("auto/")
    ? name.replace(/\s*·\s*routing group$/i, "") || model.id
    : name;
}

/**
 * 将原始 `modelLabel`（如 `magpie/auto/deepseek-v4.1-flash`）转换为适合消息头展示的可读短名：
 * 优先复用模型目录中的显示名；未命中时仅剥离路由前缀，完整原始值保留给调用方 `title` 提示。
 */
export function formatReadableModelLabel(
  label?: string | null,
  models?: readonly (ModelRef & { name?: string })[]
): string {
  if (typeof label !== "string") return "";
  const trimmed = label.trim();
  if (!trimmed) return "";
  const parsed = parseModelLabel(trimmed);
  if (!parsed) return trimmed;
  const matched = models?.find(
    (m) => m.provider === parsed.provider && m.id === parsed.id
  );
  if (matched) return modelDisplayName(matched);
  if (parsed.provider.toLowerCase() === "magpie" && parsed.id.startsWith("auto/")) {
    return parsed.id.slice("auto/".length) || parsed.id;
  }
  return parsed.id;
}

/** Filter only the models the caller already allowed for this network profile. */
export function listPickerModels<T extends ModelRef & { name?: string }>(
  models: readonly T[], pins: readonly string[], query: string
): T[] {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const keys = new Set(pins);
  const pinned: T[] = [];
  const others: T[] = [];
  for (const model of models) {
    const key = formatModelLabel(model.provider, model.id);
    const searchable = (key + " " + (model.name ?? "")).toLowerCase();
    if (words.every(word => searchable.includes(word))) {
      (keys.has(key) ? pinned : others).push(model);
    }
  }
  return [...pinned, ...others];
}

const MODEL_PINS = "equaxis.pinned-models.v1";
let temporaryPins: string[] | undefined;
export function readPinnedModels(): string[] {
  if (temporaryPins) return [...temporaryPins];
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(MODEL_PINS) || "[]");
    return Array.isArray(ids) ? ids.filter(id => typeof id === "string" && parseModelLabel(id)) : [];
  } catch {
    return [];
  }
}

export function writePinnedModels(pins: readonly string[]): void {
  try {
    localStorage.setItem(MODEL_PINS, JSON.stringify(pins));
    temporaryPins = undefined;
  } catch {
    temporaryPins = [...pins];
  }
}
