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

/** 非交互批处理模式（--mode json / print）下可安全跳过的纯终端界面、命令面板与交互弹窗扩展，显著压低冷启动与无效提问轮次。 */
export const HEADLESS_UI_ONLY_EXTENSIONS = Object.freeze([
  "equaxis-tui",
  "dashboard-command",
  "desktop-command",
  "harness-panel",
  "ask-user"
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
export function resolveEffectiveExtensionSelection(profile, selection = {}, env = process.env, options = {}) {
  if (profile === "raw") {
    return profileExtensionSelection(profile, selection);
  }
  const slimEnabled = resolveSlimExtensionsState(selection, env).enabled;
  const headless = Boolean(options?.headless);
  if (!slimEnabled && !headless) {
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
  if (slimEnabled) {
    for (const slimId of SLIM_ENGINEERING_DISABLED_EXTENSIONS) {
      if (!explicitEnabled.has(slimId)) {
        mergedDisabled.add(slimId);
      }
    }
  }
  if (headless) {
    for (const uiId of HEADLESS_UI_ONLY_EXTENSIONS) {
      if (!explicitEnabled.has(uiId)) {
        mergedDisabled.add(uiId);
      }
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

/**
 * 解析当前生效的运行时 Profile（优先环境变量 `EQUAXIS_PROFILE`，否则回退配置值与默认 `full`）。
 */
export function resolveEffectiveProfile(configProfile = "full", env = process.env) {
  const sourceEnv = env && typeof env === "object" ? env : {};
  const envProfile =
    typeof sourceEnv.EQUAXIS_PROFILE === "string" ? sourceEnv.EQUAXIS_PROFILE.trim() : "";
  if (isRuntimeProfile(envProfile)) return envProfile;
  return isRuntimeProfile(configProfile) ? configProfile : "full";
}

/**
 * 统一计算契约清单中各扩展在指定 Profile、`extensions` 配置与环境变量下的生效状态（单一事实源）。
 *
 * 强制不变量：
 * 1. `profile === "raw"` 时严格为 0 扩展（连 `fatal` / `required` 扩展也不标 `active`）；
 * 2. `profile === "minimal"` 即使默认扩展被禁用导致 `enabledSet` 为空，也绝不退化放行全部扩展，仅保留 `fatal` 与 `required`；
 * 3. `disabled` 永远不得隐藏 `fatal` 或 `required` 扩展；
 * 4. `extensions.slim` / `EQUAXIS_SLIM_EXTENSIONS` 尊重显式 `extensions.enabled` 豁免。
 */
export function evaluateExtensionContractStates({
  profile = "full",
  extensionsConfig = {},
  contracts = [],
  env = process.env
} = {}) {
  const normalizedProfile = resolveEffectiveProfile(profile, env);
  const safeExtCfg =
    extensionsConfig && typeof extensionsConfig === "object" ? extensionsConfig : {};
  const slimState = resolveSlimExtensionsState(safeExtCfg, env);
  const slimExtensionIds = [...SLIM_ENGINEERING_DISABLED_EXTENSIONS];
  const slimIdsSet = new Set(slimExtensionIds);
  const selection = resolveEffectiveExtensionSelection(normalizedProfile, safeExtCfg, env);
  const requiredSet = new Set(
    normalizedProfile === "raw" ? [] : resolveRequiredExtensionsFromEnv(env)
  );
  const explicitEnabledSet = new Set(
    Array.isArray(safeExtCfg.enabled)
      ? safeExtCfg.enabled.filter((id) => typeof id === "string" && id.trim().length > 0)
      : []
  );
  const explicitDisabledSet = new Set(
    Array.isArray(safeExtCfg.disabled)
      ? safeExtCfg.disabled.filter((id) => typeof id === "string" && id.trim().length > 0)
      : []
  );
  const effectiveDisabledSet = new Set(
    Array.isArray(selection?.disabled)
      ? selection.disabled.map(String)
      : [...explicitDisabledSet]
  );
  const enabledSet = selection ? new Set(selection.enabled.map(String)) : null;

  const items = (Array.isArray(contracts) ? contracts : [])
    .filter((ext) => Boolean(ext && typeof ext === "object" && typeof ext.id === "string" && ext.id.trim()))
    .map((ext) => {
      const id = ext.id.trim();
      const fatal = ext.failureMode === "fatal";
      const required = requiredSet.has(id);
      const slimPresetManaged = slimIdsSet.has(id);
      const disabledBySlim =
        !fatal &&
        !required &&
        normalizedProfile !== "raw" &&
        slimState.enabled &&
        slimPresetManaged &&
        !explicitEnabledSet.has(id) &&
        !explicitDisabledSet.has(id);
      const effectivelyDisabled = !fatal && !required && effectiveDisabledSet.has(id);

      let active = false;
      if (normalizedProfile === "raw") {
        active = false;
      } else if (fatal || required) {
        active = true;
      } else if (effectivelyDisabled) {
        active = false;
      } else if (normalizedProfile === "full") {
        active = true;
      } else {
        active = enabledSet !== null && enabledSet.has(id);
      }

      return {
        contract: ext,
        id,
        fatal,
        required,
        slimPresetManaged,
        disabledBySlim,
        effectivelyDisabled,
        enabled: normalizedProfile === "raw" ? false : !effectivelyDisabled,
        active
      };
    });

  return {
    profile: normalizedProfile,
    slimState,
    slimExtensionIds,
    selection,
    requiredIds: [...requiredSet],
    items
  };
}
