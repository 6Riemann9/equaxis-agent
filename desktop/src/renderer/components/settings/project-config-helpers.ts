import type { ProjectConfigData, ProjectEnvEntry, PermissionMode, ReliabilityMode, RuntimeProfileId, WorktreeLocationMode } from "@shared/protocol";

export interface ProjectDraft {
  instructions: string;
  modelKey: string;
  defaultPermissionMode: PermissionMode | "";
  runtimeProfile: RuntimeProfileId;
  reliabilityMode: ReliabilityMode;
  worktreeEnabled: boolean;
  worktreeLocation: WorktreeLocationMode;
  env: ProjectEnvEntry[];
}

export function encodeModelKey(provider: string, modelId: string): string {
  return provider && modelId ? `${provider}\u0000${modelId}` : "";
}

export function decodeModelKey(key: string): { provider: string; model: string } {
  if (!key) return { provider: "", model: "" };
  const sep = key.indexOf("\u0000");
  if (sep === -1) return { provider: "", model: "" };
  return { provider: key.slice(0, sep), model: key.slice(sep + 1) };
}

export function normalizeWorkspacePathKey(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function isSameWorkspacePath(a: string, b: string): boolean {
  const ka = normalizeWorkspacePathKey(a);
  const kb = normalizeWorkspacePathKey(b);
  return Boolean(ka && kb && ka === kb);
}

export function configToDraft(cfg: ProjectConfigData): ProjectDraft {
  return {
    instructions: cfg.instructions,
    modelKey: encodeModelKey(cfg.defaultProvider, cfg.defaultModel),
    defaultPermissionMode: cfg.defaultPermissionMode,
    runtimeProfile: cfg.runtimeProfile,
    reliabilityMode: cfg.reliabilityMode,
    worktreeEnabled: cfg.worktreeEnabled,
    worktreeLocation: cfg.worktreeLocation,
    env: cfg.env.map((item) => ({ ...item }))
  };
}

export function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 构建项目默认模型下拉选项，当未显式指定项目模型时显示当前实际继承的全局默认模型标识。
 */
export function buildProjectModelOptions(
  config: ProjectConfigData | null,
  draftModelKey: string | undefined,
  isZh: boolean
): Array<{ value: string; label: string }> {
  const effectiveLabel =
    config?.effectiveDefaultProvider && config?.effectiveDefaultModel
      ? `${config.effectiveDefaultProvider} / ${config.effectiveDefaultModel}`
      : "";
  const followLabel = effectiveLabel
    ? isZh
      ? `跟随全局默认 (${effectiveLabel})`
      : `Follow global default (${effectiveLabel})`
    : isZh
      ? "跟随全局默认模型"
      : "Follow global default";

  const opts: Array<{ value: string; label: string }> = [{ value: "", label: followLabel }];
  for (const m of config?.availableModels ?? []) {
    opts.push({
      value: encodeModelKey(m.provider, m.id),
      label: `${m.provider} / ${m.name || m.id}`
    });
  }
  if (draftModelKey && !opts.some((o) => o.value === draftModelKey)) {
    const { provider, model } = decodeModelKey(draftModelKey);
    opts.push({
      value: draftModelKey,
      label: `${provider} / ${model} (${isZh ? "已配置" : "configured"})`
    });
  }
  return opts;
}

/**
 * 生成项目默认模型配置行的说明文案，显式提示继承关系或 `.pi/settings.json` 覆盖位置。
 */
export function describeProjectModelSetting(
  config: ProjectConfigData | null,
  draftModelKey: string | undefined,
  isZh: boolean
): string {
  if (!draftModelKey && config?.effectiveDefaultProvider && config?.effectiveDefaultModel) {
    const label = `${config.effectiveDefaultProvider} / ${config.effectiveDefaultModel}`;
    return isZh
      ? `当前继承全局默认 (${label})；选择具体模型将写入 .pi/settings.json`
      : `Inheriting global default (${label}); selecting a model writes .pi/settings.json`;
  }
  return isZh ? "写入 .pi/settings.json (defaultProvider / defaultModel)" : "Written to .pi/settings.json";
}
