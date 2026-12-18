/**
 * Equaxis 原创精密图标体系（Batch 1 · 28 枚）：
 * - 画布 24×24，光学活区 20×20（外留 2px 安全裁切区），四类 Keyline 面积误差 ≤ ±1.5%。
 * - 外轮廓严格采用精确 G2 连续曲率（κ(0)=0, κ(1)=1/r, s=0.60），端点统一平切（butt），
 *   呼应 EquaxisMark A6 的温润拱弧与平切基座。
 * - 全套 6 档字重（thin / light / regular / medium / semibold / bold），
 *   内置横竖错觉补偿（sw_h = 0.92 × sw_v，次级斜笔 sw_d = 0.90 × sw_v）。
 * - 激活态严格跟随 DESIGN_SYSTEM.md 主题变量（--accent-primary / --accent-soft），
 *   绝不硬编码单一强调色。
 */
import React from "react";
import { EQ_PATHS, type EquaxisIconWeight, resolveStrokeMetrics } from "./geometry";

export type { EquaxisIconWeight };

export interface EquaxisIconProps {
  className?: string;
  /** 激活态切换为主题权威强调色描边与柔和底衬（--accent-primary / --accent-soft） */
  active?: boolean;
  /** 全套 6 档光学补偿字重，默认 regular（24px 画布下 1.50，16px 实渲染恰好 ≈ 1.00px） */
  weight?: EquaxisIconWeight;
}

const ACTIVE_WASH = "var(--accent-soft, color-mix(in srgb, var(--accent-primary) 12%, transparent))";
const ACTIVE_STYLE: React.CSSProperties = { color: "var(--accent-primary)" };
const wash = (active?: boolean): string => (active ? ACTIVE_WASH : "none");

const EqSvg: React.FC<{
  className?: string;
  active?: boolean;
  strokeWidth: number;
  children: React.ReactNode;
}> = ({ className = "h-4 w-4", active, strokeWidth, children }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={strokeWidth}
    strokeLinecap="butt"
    strokeLinejoin="round"
    aria-hidden="true"
    style={active ? ACTIVE_STYLE : undefined}
    className={`shrink-0 ${className}`}
  >
    {children}
  </svg>
);

// =============================================================================
// 一、核心导航与工作区（12 枚，完整兼容既有导出名）
// =============================================================================

/** 对话模式（Chat · 素笺气泡） */
export const EqChatIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.chat} fill={wash(active)} />
      <line x1="7.0" y1="8.4" x2="17.0" y2="8.4" strokeWidth={m.h} />
      <line x1="7.0" y1="12.2" x2="13.8" y2="12.2" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 代码工作区（Code · 20×16 G2 视窗） */
export const EqCodeIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectH20x16} fill={wash(active)} />
      <path d="M 9.6 8.8 L 6.4 12 L 9.6 15.2" />
      <path d="M 14.4 8.8 L 17.6 12 L 14.4 15.2" />
    </EqSvg>
  );
};

/** 任务中心（Tasks · 18×18 G2 清单方笺，双行左齐避免小尺寸误读） */
export const EqTasksIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  const bullet = Number(Math.max(1.25, m.h * 0.95).toFixed(2));
  const bulletY = Number((15.0 - bullet / 2).toFixed(2));
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectS18} fill={wash(active)} />
      <path d="M 6.6 9.0 L 8.1 10.5 L 10.8 7.6" strokeWidth={m.d} />
      <line x1="12.6" y1="9.0" x2="17.4" y2="9.0" strokeWidth={m.h} />
      <rect x="7.4" y={bulletY} width={bullet} height={bullet} rx={0.15} fill="currentColor" stroke="none" />
      <line x1="12.6" y1="15.0" x2="17.4" y2="15.0" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 可观测性（Observability · 中心对称脉波，开放轮廓不加虚浮底圆） */
export const EqObservabilityIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d="M 2.4 12 H 6.6 L 9.2 5.4 L 14.8 18.6 L 17.4 12 H 21.6" />
    </EqSvg>
  );
};

/** 自定义（Customize · 断轨平衡滑尺） */
export const EqCustomizeIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <line x1="3.0" y1="7.5" x2="12.7" y2="7.5" strokeWidth={m.h} />
      <line x1="18.3" y1="7.5" x2="21.0" y2="7.5" strokeWidth={m.h} />
      <circle cx="15.5" cy="7.5" r="2.8" fill={wash(active)} />
      <line x1="3.0" y1="16.5" x2="5.7" y2="16.5" strokeWidth={m.h} />
      <line x1="11.3" y1="16.5" x2="21.0" y2="16.5" strokeWidth={m.h} />
      <circle cx="8.5" cy="16.5" r="2.8" fill={wash(active)} />
    </EqSvg>
  );
};

/** 文件树 / 项目目录（Files · 《营造法式》侧脚书函） */
export const EqFilesIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.folder} fill={wash(active)} />
    </EqSvg>
  );
};

/** 代码变更（Diff · 18×18 G2 双符） */
export const EqDiffIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectS18} fill={wash(active)} />
      <line x1="12" y1="6.8" x2="12" y2="12.8" />
      <line x1="9.0" y1="9.8" x2="15.0" y2="9.8" strokeWidth={m.h} />
      <line x1="9.0" y1="16.2" x2="15.0" y2="16.2" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 终端面板（Terminal · 20×16 G2 视窗） */
export const EqTerminalIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectH20x16} fill={wash(active)} />
      <path d="M 6.8 9.2 L 9.6 12 L 6.8 14.8" />
      <line x1="11.8" y1="14.8" x2="16.6" y2="14.8" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 应用预览（Preview · 20×16 G2 镜窗） */
export const EqPreviewIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectH20x16} fill={wash(active)} />
      <line x1="2.2" y1="8.2" x2="21.8" y2="8.2" strokeWidth={m.h} />
      <path d="M 10.1 11.3 L 15.5 14.1 L 10.1 16.9 Z" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 蜂群协作（Swarm · 精确正六边形拓扑，内棱精确收于外框内缘无叠色溢出） */
export const EqSwarmIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  const hubR = Number(Math.max(1.25, m.v * 0.72).toFixed(2));
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.hexagon} fill={wash(active)} />
      <line x1="12" y1="12" x2="12" y2="3.5" strokeWidth={m.d} opacity={0.52} />
      <line x1="12" y1="12" x2="19.361" y2="16.25" strokeWidth={m.d} opacity={0.52} />
      <line x1="12" y1="12" x2="4.639" y2="16.25" strokeWidth={m.d} opacity={0.52} />
      <circle cx="12" cy="12" r={hubR} fill="currentColor" stroke="none" />
    </EqSvg>
  );
};

/** 沙箱安全（Sandbox · 16×20 玉圭护盾） */
export const EqSandboxIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.shield} fill={wash(active)} />
      <path d="M 8.8 11.9 L 11.0 14.1 L 15.4 9.5" />
    </EqSvg>
  );
};

/** 新建或打开项目（New Project · 开口书函 + 平切加号） */
export const EqNewProjectIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      {active && <path d={EQ_PATHS.folder} fill={ACTIVE_WASH} stroke="none" />}
      <path d={EQ_PATHS.folderOpen} />
      <line x1="18.2" y1="13.8" x2="18.2" y2="20.6" />
      <line x1="14.8" y1="17.2" x2="21.6" y2="17.2" strokeWidth={m.h} />
    </EqSvg>
  );
};

// =============================================================================
// 二、设置面板核心（12 枚）
// =============================================================================

/** 通用设置（Settings · 6 等分极坐标花轮） */
export const EqSettingsIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.gear6} fill={wash(active)} />
      <circle cx="12" cy="12" r="2.75" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 外观主题（Sun · 日晷长短芒） */
export const EqSunIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <circle cx="12" cy="12" r="3.9" fill={wash(active)} />
      <path d="M 12 2.2 V 5.1 M 12 18.9 V 21.8" />
      <path d="M 2.2 12 H 5.1 M 18.9 12 H 21.8" strokeWidth={m.h} />
      <path
        d="M 6.767 6.767 L 5.282 5.282 M 17.233 17.233 L 18.718 18.718 M 17.233 6.767 L 18.718 5.282 M 6.767 17.233 L 5.282 18.718"
        strokeWidth={m.d}
        opacity={0.9}
      />
    </EqSvg>
  );
};

/** 灵韵 / AI 能力（Sparkles · 精确四芒星 + 纤细辅星） */
export const EqSparklesIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  const sparkSw = Number((m.v * 0.8).toFixed(3));
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.sparklesMain} fill={wash(active)} />
      <line x1="18.2" y1="2.8" x2="18.2" y2="8.0" strokeWidth={sparkSw} />
      <line x1="15.6" y1="5.4" x2="20.8" y2="5.4" strokeWidth={sparkSw} />
    </EqSvg>
  );
};

/** 消息通知（Bell · 《营造法式》举折檐铃） */
export const EqBellIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.bell} fill={wash(active)} />
      <path d="M 9.6 19.0 A 2.5 2.5 0 0 0 14.4 19.0" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 语音输入（Mic · 拾音胶囊） */
export const EqMicIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectMicCapsule} fill={wash(active)} />
      <path d="M 5.2 10.0 A 6.8 6.8 0 0 0 18.8 10.0" />
      <line x1="12" y1="16.8" x2="12" y2="20.8" />
      <line x1="8.2" y1="20.8" x2="15.8" y2="20.8" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 快捷键（Keyboard · 20×14 G2 极简键面） */
export const EqKeyboardIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectH20x14} fill={wash(active)} />
      <path d="M 5.3 9.8 H 7.1 M 9.1 9.8 H 10.9 M 13.1 9.8 H 14.9 M 16.9 9.8 H 18.7" strokeWidth={m.h} />
      <line x1="7.4" y1="14.4" x2="16.6" y2="14.4" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 显示与窗口（Monitor · 20×13 G2 屏框） */
export const EqMonitorIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectH20x13} fill={wash(active)} />
      <line x1="12" y1="17.0" x2="12" y2="20.6" />
      <line x1="7.6" y1="20.6" x2="16.4" y2="20.6" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 模型与算力（Cpu · 8 引脚清透芯片） */
export const EqCpuIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectS13} fill={wash(active)} />
      <path d={EQ_PATHS.rectCpuCore} strokeWidth={m.h} />
      <path d="M 9.2 2.2 V 5.5 M 14.8 2.2 V 5.5 M 9.2 18.5 V 21.8 M 14.8 18.5 V 21.8" />
      <path d="M 2.2 9.2 H 5.5 M 2.2 14.8 H 5.5 M 18.5 9.2 H 21.8 M 18.5 14.8 H 21.8" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 用量与配额（Gauge · 240° 浑天仪表弧） */
export const EqGaugeIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  const pivotR = Number(Math.max(1.1, m.v * 0.62).toFixed(2));
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      {active && <path d="M 4.725 18.2 A 8.4 8.4 0 1 1 19.275 18.2 Z" fill={ACTIVE_WASH} stroke="none" />}
      <path d="M 4.725 18.2 A 8.4 8.4 0 1 1 19.275 18.2" />
      <line x1="12" y1="14.0" x2="15.818" y2="10.182" />
      <circle cx="12" cy="14.0" r={pivotR} fill="currentColor" stroke="none" />
    </EqSvg>
  );
};

/** 历史回溯（History · 70° 垂直对称气口时晷） */
export const EqHistoryIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      {active && <circle cx="12" cy="12" r="8.2" fill={ACTIVE_WASH} stroke="none" />}
      <path d="M 5.283 7.297 A 8.2 8.2 0 1 1 5.283 16.703" />
      <path d="M 5.283 3.9 V 7.297 H 8.68" />
      <path d="M 12 7.8 V 12 L 15.118 13.8" />
    </EqSvg>
  );
};

/** 本地存储（Hard Drive · 梯形倾顶盘体） */
export const EqHardDriveIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  const led = Number(Math.max(1.2, m.h * 0.92).toFixed(2));
  const ledY = Number((16.2 - led / 2).toFixed(2));
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.hardDrive} fill={wash(active)} />
      <line x1="2.4" y1="12.8" x2="21.6" y2="12.8" strokeWidth={m.h} />
      <rect x="6.2" y={ledY} width={led} height={led} rx={0.15} fill="currentColor" stroke="none" />
      <rect x="10.2" y={ledY} width={led} height={led} rx={0.15} fill="currentColor" stroke="none" />
    </EqSvg>
  );
};

/** 更新与下载（Download · 45° 箭矢 + 平切托盘） */
export const EqDownloadIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <line x1="12" y1="3.8" x2="12" y2="14.8" />
      <path d="M 7.8 10.6 L 12 14.8 L 16.2 10.6" />
      <path d="M 4.0 14.8 V 17.2 C 4.0 19.0, 5.0 20.0, 6.8 20.0 H 17.2 C 19.0 20.0, 20.0 19.0, 20.0 17.2 V 14.8" />
    </EqSvg>
  );
};

// =============================================================================
// 三、高频操作与信息（4 枚）
// =============================================================================

/** 全局搜索（Search · 光学偏移 (10.5, 10.5) + 45° 切交镜柄） */
export const EqSearchIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <circle cx="10.5" cy="10.5" r="6.5" fill={wash(active)} />
      <line x1="15.096" y1="15.096" x2="20.4" y2="20.4" strokeWidth={Number((m.v * 1.04).toFixed(3))} />
    </EqSvg>
  );
};

/** 复制内容（Copy · 叠压双笺） */
export const EqCopyIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectCopyFront} fill={wash(active)} />
      <path d="M 5.6 15.8 C 4.2 15.4, 3.6 14.5, 3.6 12.8 V 6.6 C 3.6 4.4, 4.6 3.4, 6.8 3.4 H 12.8 C 14.5 3.4, 15.4 4.0, 15.8 5.4" />
    </EqSvg>
  );
};

/** 分支对话（Fork · 对称三节点分叉） */
export const EqForkIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <circle cx="6.5" cy="6.2" r="2.25" fill={wash(active)} />
      <circle cx="17.5" cy="6.2" r="2.25" fill={wash(active)} />
      <circle cx="12" cy="18.0" r="2.25" fill={wash(active)} />
      <path d="M 6.5 8.45 V 10.2 C 6.5 11.9, 7.6 12.6, 9.6 12.6 H 14.4 C 16.4 12.6, 17.5 11.9, 17.5 10.2 V 8.45" />
      <line x1="12" y1="12.6" x2="12" y2="15.75" />
    </EqSvg>
  );
};

/** 元信息 / 说明（Info · Ø18 正圆 + 平切矩点） */
export const EqInfoIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  const dot = Number(Math.max(1.25, m.v * 0.96).toFixed(2));
  const dotPos = Number((12 - dot / 2).toFixed(2));
  const dotY = Number((8.0 - dot / 2).toFixed(2));
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <circle cx="12" cy="12" r="9.0" fill={wash(active)} />
      <rect x={dotPos} y={dotY} width={dot} height={dot} rx={0.15} fill="currentColor" stroke="none" />
      <line x1="12" y1="11.0" x2="12" y2="16.8" />
    </EqSvg>
  );
};

export interface EquaxisIconMeta {
  id: string;
  name: string;
  label: string;
  category: "workspace" | "settings" | "action";
  keyline: string;
  component: React.FC<EquaxisIconProps>;
}

/** Batch 1 全部 28 枚图标单一事实源清单（供印张自检与图鉴工具复用） */
export const EQUAXIS_ICON_LIST: readonly EquaxisIconMeta[] = [
  { id: "chat", name: "EqChatIcon", label: "对话", category: "workspace", keyline: "20×16", component: EqChatIcon },
  { id: "code", name: "EqCodeIcon", label: "代码", category: "workspace", keyline: "20×16", component: EqCodeIcon },
  { id: "tasks", name: "EqTasksIcon", label: "任务中心", category: "workspace", keyline: "18×18", component: EqTasksIcon },
  { id: "observability", name: "EqObservabilityIcon", label: "可观测性", category: "workspace", keyline: "Ø20", component: EqObservabilityIcon },
  { id: "customize", name: "EqCustomizeIcon", label: "自定义", category: "workspace", keyline: "18×18", component: EqCustomizeIcon },
  { id: "files", name: "EqFilesIcon", label: "文件目录", category: "workspace", keyline: "20×16", component: EqFilesIcon },
  { id: "diff", name: "EqDiffIcon", label: "代码变更", category: "workspace", keyline: "18×18", component: EqDiffIcon },
  { id: "terminal", name: "EqTerminalIcon", label: "终端面板", category: "workspace", keyline: "20×16", component: EqTerminalIcon },
  { id: "preview", name: "EqPreviewIcon", label: "应用预览", category: "workspace", keyline: "20×16", component: EqPreviewIcon },
  { id: "swarm", name: "EqSwarmIcon", label: "蜂群协作", category: "workspace", keyline: "Ø19", component: EqSwarmIcon },
  { id: "sandbox", name: "EqSandboxIcon", label: "沙箱安全", category: "workspace", keyline: "16×20", component: EqSandboxIcon },
  { id: "new-project", name: "EqNewProjectIcon", label: "新建项目", category: "workspace", keyline: "20×16", component: EqNewProjectIcon },
  { id: "settings", name: "EqSettingsIcon", label: "通用设置", category: "settings", keyline: "Ø19", component: EqSettingsIcon },
  { id: "sun", name: "EqSunIcon", label: "外观主题", category: "settings", keyline: "Ø20", component: EqSunIcon },
  { id: "sparkles", name: "EqSparklesIcon", label: "灵韵 AI", category: "settings", keyline: "18×18", component: EqSparklesIcon },
  { id: "bell", name: "EqBellIcon", label: "消息通知", category: "settings", keyline: "16×20", component: EqBellIcon },
  { id: "mic", name: "EqMicIcon", label: "语音输入", category: "settings", keyline: "16×20", component: EqMicIcon },
  { id: "keyboard", name: "EqKeyboardIcon", label: "快捷键", category: "settings", keyline: "20×14", component: EqKeyboardIcon },
  { id: "monitor", name: "EqMonitorIcon", label: "显示窗口", category: "settings", keyline: "20×16", component: EqMonitorIcon },
  { id: "cpu", name: "EqCpuIcon", label: "模型算力", category: "settings", keyline: "18×18", component: EqCpuIcon },
  { id: "gauge", name: "EqGaugeIcon", label: "用量配额", category: "settings", keyline: "Ø20", component: EqGaugeIcon },
  { id: "history", name: "EqHistoryIcon", label: "历史回溯", category: "settings", keyline: "Ø20", component: EqHistoryIcon },
  { id: "hard-drive", name: "EqHardDriveIcon", label: "本地存储", category: "settings", keyline: "20×16", component: EqHardDriveIcon },
  { id: "download", name: "EqDownloadIcon", label: "下载更新", category: "settings", keyline: "18×18", component: EqDownloadIcon },
  { id: "search", name: "EqSearchIcon", label: "全局搜索", category: "action", keyline: "Ø20", component: EqSearchIcon },
  { id: "copy", name: "EqCopyIcon", label: "复制内容", category: "action", keyline: "18×18", component: EqCopyIcon },
  { id: "fork", name: "EqForkIcon", label: "分支对话", category: "action", keyline: "18×18", component: EqForkIcon },
  { id: "info", name: "EqInfoIcon", label: "元信息", category: "action", keyline: "Ø18", component: EqInfoIcon }
] as const;
