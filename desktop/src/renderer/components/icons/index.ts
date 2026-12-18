/**
 * Equaxis 桌面端 SVG 矢量图标统一入口：
 * - EquaxisMark: 品牌主标识
 * - EquaxisIcons: 原创 G2 连续曲率精密图标体系（全套 6 档字重）
 * - geometry: 图标几何引擎与字重度量类型
 * - FileTypeIcons: 文件类型、目录、Git 与工具图标
 * - ExternalAppIcons: 外部 IDE 与终端应用品牌图标
 * - ChromeMotionIcons: 顶栏与工作区面板动态布局图标
 */
export * from "./EquaxisMark";
export * from "./EquaxisIcons";
export {
  EQUAXIS_WEIGHT_SCALE,
  type EquaxisStrokeMetrics,
  resolveStrokeMetrics
} from "./geometry";
export * from "./FileTypeIcons";
export * from "./ExternalAppIcons";
export * from "./ChromeMotionIcons";
