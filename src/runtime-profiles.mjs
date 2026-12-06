// 运行时 Profile 扩展选择策略（遵循 docs/ARCHITECTURE_REDUCTION_DIRECTIVE.md）。
// Profile 仅决定加载哪些扩展，不重复实现治理策略：
//
//   raw      - 0 个 Equaxis 扩展（纯 Pi 基线）
//   minimal  - 仅治理核心（policy/approval/trace/budgets 位于 fatal 扩展）
//   standard - 开箱满血核心编码集（沙箱/记忆/技能/AST/目录/代码图谱/Todos/代码智能/上下文卫生/Swarm）
//   full     - 加载契约清单内全部扩展（含 tool-scheduler、protocol-tools 等可选扩展）
//
// 用户仍可通过 extensions.enabled / extensions.disabled 精确覆盖增删扩展。

export const RUNTIME_PROFILES = Object.freeze({
  raw: { label: "raw", extensionIds: [] },
  minimal: {
    label: "minimal",
    extensionIds: ["harness-panel", "dashboard-command"]
  },
  standard: {
    label: "standard",
    extensionIds: [
      "sandbox",
      "harness-panel",
      "equaxis-tui",
      "settings-panel",
      "dashboard-command",
      "ast-tools",
      "tool-catalog",
      "memory",
      "skills",
      "code-graph",
      "task-todos",
      "code-intelligence",
      "context-hygiene",
      "swarm"
    ]
  },
  // null 表示加载 manifest 中声明的全部契约扩展（仍受 enabled/disabled 控制）。
  full: { label: "full", extensionIds: null }
});

export function isRuntimeProfile(value) {
  return value === "raw" || value === "minimal" || value === "standard" || value === "full";
}

/**
 * Resolve the extension selection for a runtime profile.
 *
 * Returns:
 *   - null                     for raw (no Equaxis extensions at all)
 *   - { enabled: string[] }    otherwise; empty array means "every manifest
 *                              contract" (full). Fatal contracts are always
 *                              loaded by extensionPaths regardless of the list.
 *
 * Individual extensions.enabled entries are merged in, and
 * extensions.disabled entries are always removed (explicit wins over profile).
 */
export function profileExtensionSelection(profile, selection = {}) {
  if (!isRuntimeProfile(profile)) {
    throw new Error("unknown runtime profile: " + String(profile));
  }
  if (profile === "raw") return null;
  const definition = RUNTIME_PROFILES[profile];
  const extra = new Set(Array.isArray(selection.enabled) ? selection.enabled : []);
  const excluded = new Set(Array.isArray(selection.disabled) ? selection.disabled : []);
  if (definition.extensionIds === null) {
    return { enabled: [...extra].filter((id) => !excluded.has(id)) };
  }
  const enabled = [...new Set([...definition.extensionIds, ...extra])]
    .filter((id) => !excluded.has(id));
  return { enabled };
}
