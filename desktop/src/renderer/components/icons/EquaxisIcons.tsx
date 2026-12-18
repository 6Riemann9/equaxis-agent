/**
 * Equaxis 原创精密图标体系（Batch 1 + 2 + 3 · 72 枚，按语义拆分为子模块）：
 * - 统一入口推荐使用 `<EqIcon name="terminal" size={14} active={selected} />`，组件内部按尺寸自动选择
 *   光学档位与字重（≤14px → compact/medium，15–18px → compact/regular，≥19px → standard/regular）。
 * - 标准画布 24×24（描边中心线约束在 20×20 活区，Bold 2.25 外沿 ≥ 0.875px）；35 枚细节密集或强语义图标
 *   内置 16×16 `compact` 半像素对齐简化路径（仅 `diff` 在 ≤14px 另保留减号 `y=12.0` 特化对齐）。
 * - 本文件作为统一聚合出口，完整兼容既有导出名与类型签名。
 */
export type { EquaxisIconOptical, EquaxisIconProps, EquaxisIconWeight } from "./IconBase";
export * from "./navigation";
export * from "./settings";
export * from "./workspace";
export * from "./files";
export * from "./git";
export * from "./visibility";
export * from "./actions";
export {
  EQUAXIS_ICON_LIST,
  EQUAXIS_ICON_MAP,
  EqIcon,
  type EqIconProps,
  type EquaxisIconMeta,
  type EquaxisIconName
} from "./registry";
