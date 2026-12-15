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
