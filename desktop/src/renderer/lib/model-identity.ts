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
