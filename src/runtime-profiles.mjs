// 运行时 Profile 扩展选择策略（遵循 docs/ARCHITECTURE.md）。
// Profile 仅决定加载哪些扩展，不重复实现治理策略：
//
//   raw     - 0 个 Equaxis 扩展（纯 Pi 基线）
//   minimal - 仅治理核心（policy/approval/trace/budgets 位于 fatal 扩展）
//   full    - 默认生产模式：加载契约清单内全部扩展，低频/专科工具统一 defaultActive: false 按需懒加载激活
//
// 用户仍可通过 extensions.enabled / extensions.disabled 精确覆盖增删扩展。

export const RUNTIME_PROFILES = Object.freeze({
  raw: { label: "raw", extensionIds: [] },
  minimal: {
    label: "minimal",
    extensionIds: ["harness-panel", "dashboard-command"]
  },
  // null 表示加载 manifest 中声明的全部契约扩展（仍受 enabled/disabled 控制）。
  full: { label: "full", extensionIds: null }
});

export function isRuntimeProfile(value) {
  return value === "raw" || value === "minimal" || value === "full";
}

/**
 * Resolve the extension selection for a runtime profile.
 *
 * Returns:
 *   - null                                      for raw (no Equaxis extensions at all)
 *   - { enabled: string[], disabled?: string[] } otherwise; empty enabled array means
 *                                               "every manifest contract" (full). Fatal
 *                                               contracts and required extensions are
 *                                               always loaded by extensionPaths regardless.
 *
 * For minimal, extensions.enabled entries are merged in and extensions.disabled entries
 * are removed. For full, all manifest extensions are loaded except extensions.disabled
 * (stale extensions.enabled entries never narrow full into an exclusive allowlist).
 */
export function profileExtensionSelection(profile, selection = {}) {
  if (!isRuntimeProfile(profile)) {
    throw new Error("unknown runtime profile: " + String(profile));
  }
  if (profile === "raw") return null;
  const definition = RUNTIME_PROFILES[profile];
  const extra = new Set(Array.isArray(selection.enabled) ? selection.enabled : []);
  const excluded = new Set(Array.isArray(selection.disabled) ? selection.disabled : []);
  const disabled = [...excluded];
  if (definition.extensionIds === null) {
    return disabled.length > 0 ? { enabled: [], disabled } : { enabled: [] };
  }
  const enabled = [...new Set([...definition.extensionIds, ...extra])]
    .filter((id) => !excluded.has(id));
  return disabled.length > 0 ? { enabled, disabled } : { enabled };
}

/**
 * 可选轻量工程瘦身预设：由 `extensions.slim` 正式配置或 `EQUAXIS_SLIM_EXTENSIONS` 环境变量控制，
 * 在不破坏 ADR-0007 三档 Profile（raw / minimal / full）契约的前提下，
 * 默认关闭低频专科扩展以缩短冷启动并收窄工具面；显式写在 `extensions.enabled` 的扩展仍优先保留。
 */
export const SLIM_ENGINEERING_DISABLED_EXTENSIONS = Object.freeze([
  "companion",
  "protocol-tools",
  "doc-wiki",
  "refine",
  "automation-tools"
]);

const SLIM_ENV_TRUE = new Set(["1", "true", "yes", "on"]);
const SLIM_ENV_FALSE = new Set(["0", "false", "no", "off"]);

/**
 * 解析轻量扩展瘦身模式的生效状态与来源：
 * 1. 环境变量 `EQUAXIS_SLIM_EXTENSIONS` 显式设 1/true/yes/on 强制开、设 0/false/no/off 强制关；
 * 2. 环境变量未设置或为空时读取配置项 `Boolean(selection?.slim)`。
 */
export function resolveSlimExtensionsState(selection = {}, env = process.env) {
  const sourceEnv = env && typeof env === "object" ? env : {};
  const raw = typeof sourceEnv.EQUAXIS_SLIM_EXTENSIONS === "string"
    ? sourceEnv.EQUAXIS_SLIM_EXTENSIONS.trim().toLowerCase()
    : "";
  const configured = Boolean(selection && typeof selection === "object" && selection.slim === true);
  if (SLIM_ENV_TRUE.has(raw)) {
    return { enabled: true, configured, source: "env", envOverride: true };
  }
  if (SLIM_ENV_FALSE.has(raw)) {
    return { enabled: false, configured, source: "env", envOverride: false };
  }
  return {
    enabled: configured,
    configured,
    source: configured ? "config" : "default",
    envOverride: null
  };
}

/**
 * 判断轻量扩展瘦身模式是否生效（支持仅传 env 或同时传入 selection 配置）。
 */
export function isSlimExtensionsEnabled(env = process.env, selection = undefined) {
  return resolveSlimExtensionsState(selection, env).enabled;
}

/**
 * 结合运行时 Profile、用户显式 extensions 配置（含 `extensions.slim`）与 `EQUAXIS_SLIM_EXTENSIONS` 环境变量解析最终扩展选择。
 */
export function resolveEffectiveExtensionSelection(profile, selection = {}, env = process.env) {
  if (!resolveSlimExtensionsState(selection, env).enabled || profile === "raw") {
    return profileExtensionSelection(profile, selection);
  }
  const safeSelection = selection && typeof selection === "object" ? selection : {};
  const explicitEnabled = new Set(
    Array.isArray(safeSelection.enabled)
      ? safeSelection.enabled.filter((id) => typeof id === "string" && id.trim().length > 0)
      : []
  );
  const mergedDisabled = new Set(
    Array.isArray(safeSelection.disabled)
      ? safeSelection.disabled.filter((id) => typeof id === "string" && id.trim().length > 0)
      : []
  );
  for (const slimId of SLIM_ENGINEERING_DISABLED_EXTENSIONS) {
    if (!explicitEnabled.has(slimId)) {
      mergedDisabled.add(slimId);
    }
  }
  return profileExtensionSelection(profile, {
    enabled: [...explicitEnabled],
    disabled: [...mergedDisabled]
  });
}

/**
 * Resolve extension IDs that must be force-loaded from environment variables
 * (e.g. `EQUAXIS_REQUIRED_EXTENSIONS="swarm,..."` and Swarm worker `EQUAXIS_SWARM_AGENT`).
 */
export function resolveRequiredExtensionsFromEnv(env = process.env) {
  const sourceEnv = env && typeof env === "object" ? env : {};
  const required = new Set();
  if (typeof sourceEnv.EQUAXIS_REQUIRED_EXTENSIONS === "string") {
    for (const rawId of sourceEnv.EQUAXIS_REQUIRED_EXTENSIONS.split(",")) {
      const id = rawId.trim();
      if (id) required.add(id);
    }
  }
  if (typeof sourceEnv.EQUAXIS_SWARM_AGENT === "string" && sourceEnv.EQUAXIS_SWARM_AGENT.trim()) {
    required.add("swarm");
  }
  return [...required];
}
