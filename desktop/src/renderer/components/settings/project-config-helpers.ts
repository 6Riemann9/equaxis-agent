import type {
  ExternalEditPolicy,
  ProjectConfigData,
  ProjectEnvEntry,
  PermissionMode,
  ReliabilityMode,
  RuntimeProfileId,
  SandboxNetworkPolicy,
  SandboxTunFakeIpPolicy,
  WorktreeLocationMode
} from "@shared/protocol";
import { createTranslator, type Locale } from "../../lib/i18n";

function resolveProjectHelperLocale(localeOrIsZh: Locale | boolean): Locale {
  if (localeOrIsZh === "zh" || localeOrIsZh === true) return "zh";
  return "en";
}

export interface ProjectDraft {
  instructions: string;
  modelKey: string;
  defaultPermissionMode: PermissionMode | "";
  runtimeProfile: RuntimeProfileId;
  reliabilityMode: ReliabilityMode;
  externalEditPolicy: ExternalEditPolicy;
  externalEditRoots: string[];
  sandboxNetworkPolicy: SandboxNetworkPolicy;
  sandboxNetworkAllowedHosts: string[];
  sandboxNetworkAllowTunFakeIp: SandboxTunFakeIpPolicy;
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

export function isSameWorkspacePath(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  if (!a || !b) return false;
  const ka = normalizeWorkspacePathKey(a);
  const kb = normalizeWorkspacePathKey(b);
  return Boolean(ka && kb && ka === kb);
}

export function configToDraft(cfg: ProjectConfigData): ProjectDraft {
  const policy = cfg.externalEditPolicy;
  const externalEditPolicy: ExternalEditPolicy =
    policy === "auto" || policy === "deny" ? policy : "prompt";
  const externalEditRoots = Array.isArray(cfg.externalEditRoots)
    ? cfg.externalEditRoots.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    : [];
  const rawNetPolicy = cfg.sandboxNetworkPolicy;
  const sandboxNetworkPolicy: SandboxNetworkPolicy =
    rawNetPolicy === "full" || rawNetPolicy === "allowlist" || rawNetPolicy === "loopback" || rawNetPolicy === "none"
      ? rawNetPolicy
      : cfg.workspaceTrusted
        ? "full"
        : "allowlist";
  const sandboxNetworkAllowedHosts = Array.isArray(cfg.sandboxNetworkAllowedHosts)
    ? cfg.sandboxNetworkAllowedHosts.filter((h): h is string => typeof h === "string" && h.trim().length > 0)
    : [];
  const rawFakeIp = cfg.sandboxNetworkAllowTunFakeIp;
  const sandboxNetworkAllowTunFakeIp: SandboxTunFakeIpPolicy =
    rawFakeIp === "off" || rawFakeIp === "all" ? rawFakeIp : "dns";
  return {
    instructions: cfg.instructions,
    modelKey: encodeModelKey(cfg.defaultProvider, cfg.defaultModel),
    defaultPermissionMode: cfg.defaultPermissionMode,
    runtimeProfile: cfg.runtimeProfile,
    reliabilityMode: cfg.reliabilityMode,
    externalEditPolicy,
    externalEditRoots,
    sandboxNetworkPolicy,
    sandboxNetworkAllowedHosts,
    sandboxNetworkAllowTunFakeIp,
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
  localeOrIsZh: Locale | boolean
): Array<{ value: string; label: string }> {
  const t = createTranslator(resolveProjectHelperLocale(localeOrIsZh));
  const effectiveLabel =
    config?.effectiveDefaultProvider && config?.effectiveDefaultModel
      ? `${config.effectiveDefaultProvider} / ${config.effectiveDefaultModel}`
      : "";
  const followLabel = effectiveLabel
    ? t("sx.project.followGlobalWithLabel", { label: effectiveLabel })
    : t("sx.project.followGlobal");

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
      label: t("sx.project.modelConfigured", { provider, model })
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
  localeOrIsZh: Locale | boolean
): string {
  const t = createTranslator(resolveProjectHelperLocale(localeOrIsZh));
  if (!draftModelKey && config?.effectiveDefaultProvider && config?.effectiveDefaultModel) {
    const label = `${config.effectiveDefaultProvider} / ${config.effectiveDefaultModel}`;
    return t("sx.project.descInheritGlobal", { label });
  }
  return t("sx.project.descWritten");
}

/** 根据当前可见条目过滤或修剪已勾选的会话 ID，避免隐藏项被误操作。 */
export function pruneSelectedIdsByVisible(
  selectedIds: ReadonlySet<string>,
  visibleIds: ReadonlySet<string>
): Set<string> {
  const next = new Set<string>();
  for (const id of selectedIds) {
    if (visibleIds.has(id)) next.add(id);
  }
  return next;
}

export function filterVisibleSelectedIds(
  selectedIds: ReadonlySet<string>,
  visibleEntries: ReadonlyArray<{ id: string }>
): string[] {
  if (selectedIds.size === 0 || visibleEntries.length === 0) return [];
  const visibleIds = new Set(visibleEntries.map((entry) => entry.id));
  return [...selectedIds].filter((id) => visibleIds.has(id));
}
