/**
 * Equaxis 桌面端 SVG 矢量图标统一入口：
 * - EquaxisMark: 品牌主标识
 * - EquaxisIcons: 原创精密图标体系（24×24 标准档 + 16×16 compact 紧凑档，6 档字重）
 * - geometry: 图标几何引擎与字重度量类型
 * - FileTypeIcons: 文件类型、目录、Git 与工具图标
 * - ExternalAppIcons: 外部 IDE 与终端应用品牌图标
 * - ChromeMotionIcons: 顶栏与工作区面板动态布局图标
 */
export * from "./EquaxisMark";
export * from "./EquaxisIcons";
export * from "./WorkspacePaneIcon";
export {
  COMPACT_WEIGHT_SCALE,
  EQUAXIS_WEIGHT_SCALE,
  type EquaxisStrokeMetrics,
  resolveCompactStrokeMetrics,
  resolveIconPresentation,
  resolveStrokeMetrics
} from "./geometry";
export * from "./FileTypeIcons";
export * from "./ExternalAppIcons";
export * from "./ChromeMotionIcons";
