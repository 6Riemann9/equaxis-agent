/**
 * Equaxis 原创精密图标体系（Batch 1 · v0.2 · 28 枚）：
 * - 标准画布 24×24，描边中心线约束在 20×20 活区（Regular 1.50 外沿距画布边界 ≥ 1.25px，
 *   Bold 2.25 外沿 ≥ 0.875px）。四套 Keyline 辅助几何框面积误差 ≤ ±1.5%。
 * - 矩形类外框采用精确 G2 连续曲率（κ(0)=0, κ(1)=1/r, s=0.60），有机轮廓（书函/檐铃/玉圭/气泡/盘体）
 *   采用手调三次贝塞尔，花轮采用极坐标二次贝塞尔；端点统一平切（butt），转折 round。
 * - 全套 6 档字重（thin / light / regular / medium / semibold / bold），内置横竖与斜笔光学补偿。
 * - 针对 12–16px 尤其是 1× DPI 屏，为 7 枚细节密集图标（tasks / terminal / preview / keyboard / cpu /
 *   history / hard-drive）提供 `optical="compact"` 专用 16×16 半像素对齐简化路径。
 * - 激活态跟随 DESIGN_SYSTEM.md 主题变量（--accent-primary / --accent-soft），不硬编码单一强调色。
 */
import React from "react";
import {
  EQ_COMPACT_PATHS,
  EQ_PATHS,
  type EquaxisIconOptical,
  type EquaxisIconWeight,
  resolveCompactStrokeMetrics,
  resolveStrokeMetrics
} from "./geometry";

export type { EquaxisIconOptical, EquaxisIconWeight };

export interface EquaxisIconProps {
  className?: string;
  /** 激活态切换为主题权威强调色描边与柔和底衬（--accent-primary / --accent-soft） */
  active?: boolean;
  /** 全套 6 档光学补偿字重；20–24px 建议 regular，14–16px（尤其 1× DPI）建议 medium */
  weight?: EquaxisIconWeight;
  /** 光学尺寸档位：12–16px 密集场景传 compact，启用 16×16 半像素对齐简化路径 */
  optical?: EquaxisIconOptical;
}

const ACTIVE_WASH = "var(--accent-soft, color-mix(in srgb, var(--accent-primary) 12%, transparent))";
const ACTIVE_STYLE: React.CSSProperties = { color: "var(--accent-primary)" };
const wash = (active?: boolean): string => (active ? ACTIVE_WASH : "none");

const EqSvg: React.FC<{
  className?: string;
  active?: boolean;
  strokeWidth: number;
  viewBox?: "0 0 24 24" | "0 0 16 16";
  children: React.ReactNode;
}> = ({ className = "h-4 w-4", active, strokeWidth, viewBox = "0 0 24 24", children }) => (
  <svg
    viewBox={viewBox}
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

/** 代码工作区（Code · 去外框平切 </> ，45° 尖括 + 15° 斜杠，与终端剪影彻底区分） */
export const EqCodeIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d="M 7.8 7.6 L 3.4 12 L 7.8 16.4" />
      <path d="M 16.2 7.6 L 20.6 12 L 16.2 16.4" />
      <line x1="13.5" y1="6.4" x2="10.5" y2="17.6" strokeWidth={m.d} />
    </EqSvg>
  );
};

/** 任务中心（Tasks · G2 清单方笺，提供 16×16 compact 简化版） */
export const EqTasksIcon: React.FC<EquaxisIconProps> = ({ className, active, weight, optical }) => {
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    const dot = Number(Math.min(1.9, Math.max(1.45, mc.v * 1.25)).toFixed(2));
    const dotPos = Number((5.2 - dot / 2).toFixed(2));
    const dotY = Number((10.5 - dot / 2).toFixed(2));
    return (
      <EqSvg className={className} active={active} strokeWidth={mc.v} viewBox="0 0 16 16">
        <path d={EQ_COMPACT_PATHS.rectS13} fill={wash(active)} />
        <path d="M 3.9 5.5 L 5.1 6.7 L 7.3 4.3" strokeWidth={mc.d} />
        <line x1="8.6" y1="5.5" x2="12.2" y2="5.5" strokeWidth={mc.h} />
        <rect x={dotPos} y={dotY} width={dot} height={dot} rx={0.15} fill="currentColor" stroke="none" />
        <line x1="8.6" y1="10.5" x2="12.2" y2="10.5" strokeWidth={mc.h} />
      </EqSvg>
    );
  }
  const m = resolveStrokeMetrics(weight);
  const bullet = Number(Math.max(1.3, m.h * 0.98).toFixed(2));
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

/** 可观测性（Observability · 中心对称脉波，极疏单笔施加 1.08× 光学加粗补偿） */
export const EqObservabilityIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  const boosted = Number((m.v * 1.08).toFixed(3));
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d="M 2.2 12 H 6.4 L 9.1 4.8 L 14.9 19.2 L 17.6 12 H 21.8" strokeWidth={boosted} />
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

/** 文件树 / 项目目录（Files · 《营造法式》对称侧脚书函） */
export const EqFilesIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.folder} fill={wash(active)} />
    </EqSvg>
  );
};

/** 代码变更（Diff · 统一行级增删对比 + 纵栏沟槽，告别计算器 ± 误读） */
export const EqDiffIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  const gutter = Number((m.d * 0.82).toFixed(3));
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <line x1="6.0" y1="4.6" x2="6.0" y2="10.6" />
      <line x1="3.0" y1="7.6" x2="9.0" y2="7.6" strokeWidth={m.h} />
      <line x1="3.0" y1="16.4" x2="9.0" y2="16.4" strokeWidth={m.h} />
      <line x1="11.4" y1="4.4" x2="11.4" y2="19.6" strokeWidth={gutter} opacity={0.55} />
      <line x1="13.8" y1="7.6" x2="21.2" y2="7.6" strokeWidth={m.h} />
      <line x1="13.8" y1="12.0" x2="18.6" y2="12.0" strokeWidth={m.h} opacity={0.58} />
      <line x1="13.8" y1="16.4" x2="21.2" y2="16.4" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 终端面板（Terminal · 20×16 精确 G2 视窗，compact 档与 preview 共享 16×16 像素对齐外框） */
export const EqTerminalIcon: React.FC<EquaxisIconProps> = ({ className, active, weight, optical }) => {
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    return (
      <EqSvg className={className} active={active} strokeWidth={mc.v} viewBox="0 0 16 16">
        <path d={EQ_COMPACT_PATHS.rectH13x11} fill={wash(active)} />
        <path d="M 4.4 6.0 L 6.5 8.0 L 4.4 10.0" />
        <line x1="8.0" y1="10.0" x2="11.4" y2="10.0" strokeWidth={mc.h} />
      </EqSvg>
    );
  }
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectH20x16} fill={wash(active)} />
      <path d="M 6.8 9.2 L 9.6 12 L 6.8 14.8" />
      <line x1="11.8" y1="14.8" x2="16.6" y2="14.8" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 应用预览（Preview · 右下破角 G2 视窗 + 实心播放三角，呼应 new-project 并消除小尺寸糊洞） */
export const EqPreviewIcon: React.FC<EquaxisIconProps> = ({ className, active, weight, optical }) => {
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    return (
      <EqSvg className={className} active={active} strokeWidth={mc.v} viewBox="0 0 16 16">
        {active && <path d={EQ_COMPACT_PATHS.rectH13x11} fill={ACTIVE_WASH} stroke="none" />}
        <path d={EQ_COMPACT_PATHS.previewOpen} />
        <line x1="1.5" y1="5.5" x2="14.5" y2="5.5" strokeWidth={mc.h} />
        <path d="M 10.0 8.8 L 14.2 11.2 L 10.0 13.6 Z" fill="currentColor" stroke="currentColor" strokeWidth={0.35} />
      </EqSvg>
    );
  }
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      {active && <path d={EQ_PATHS.rectH20x16} fill={ACTIVE_WASH} stroke="none" />}
      <path d={EQ_PATHS.previewOpen} />
      <line x1="2.2" y1="8.4" x2="21.8" y2="8.4" strokeWidth={m.h} />
      <path d="M 14.8 13.6 L 20.6 16.9 L 14.8 20.2 Z" fill="currentColor" stroke="currentColor" strokeWidth={0.45} />
    </EqSvg>
  );
};

/** 蜂群协作（Swarm · 实心协调枢核 + 3 枚 120° 环绕协同节点，告别立方体误读） */
export const EqSwarmIcon: React.FC<EquaxisIconProps> = ({ className, active, weight }) => {
  const m = resolveStrokeMetrics(weight);
  const hubR = Number(Math.min(2.2, Math.max(1.5, m.v * 1.08)).toFixed(2));
  return (
    <EqSvg className={className} active={active} strokeWidth={m.v}>
      <line x1="12" y1="13.7" x2="12" y2="8.5" strokeWidth={m.d} />
      <line x1="12" y1="13.7" x2="7.497" y2="16.3" strokeWidth={m.d} />
      <line x1="12" y1="13.7" x2="16.503" y2="16.3" strokeWidth={m.d} />
      <circle cx="12" cy="6.2" r="2.3" fill={wash(active)} />
      <circle cx="5.505" cy="17.45" r="2.3" fill={wash(active)} />
      <circle cx="18.495" cy="17.45" r="2.3" fill={wash(active)} />
      <circle cx="12" cy="13.7" r={hubR} fill="currentColor" stroke="none" />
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

/** 灵韵 / AI 能力（Sparkles · 四芒星 + 纤细辅星） */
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

/** 快捷键（Keyboard · 20×14 G2 键面，compact 档简化为 3 键帽防 1× DPI 粘连） */
export const EqKeyboardIcon: React.FC<EquaxisIconProps> = ({ className, active, weight, optical }) => {
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    const keyH = Number(Math.min(1.8, Math.max(1.35, mc.v * 1.12)).toFixed(2));
    const keyY = Number((6.4 - keyH / 2).toFixed(2));
    return (
      <EqSvg className={className} active={active} strokeWidth={mc.v} viewBox="0 0 16 16">
        <path d={EQ_COMPACT_PATHS.rectH13x9} fill={wash(active)} />
        <rect x="3.5" y={keyY} width="1.8" height={keyH} rx={0.15} fill="currentColor" stroke="none" />
        <rect x="7.1" y={keyY} width="1.8" height={keyH} rx={0.15} fill="currentColor" stroke="none" />
        <rect x="10.7" y={keyY} width="1.8" height={keyH} rx={0.15} fill="currentColor" stroke="none" />
        <line x1="4.6" y1="9.6" x2="11.4" y2="9.6" strokeWidth={mc.h} />
      </EqSvg>
    );
  }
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

/** 模型与算力（Cpu · 8 引脚芯片，compact 档内核改为实心矩块防糊洞） */
export const EqCpuIcon: React.FC<EquaxisIconProps> = ({ className, active, weight, optical }) => {
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    return (
      <EqSvg className={className} active={active} strokeWidth={mc.v} viewBox="0 0 16 16">
        <path d={EQ_COMPACT_PATHS.rectCpu9} fill={wash(active)} />
        <rect x="6.2" y="6.2" width="3.6" height="3.6" rx={0.45} fill="currentColor" stroke="none" />
        <path d="M 6.0 1.4 V 3.5 M 10.0 1.4 V 3.5 M 6.0 12.5 V 14.6 M 10.0 12.5 V 14.6" />
        <path d="M 1.4 6.0 H 3.5 M 1.4 10.0 H 3.5 M 12.5 6.0 H 14.6 M 12.5 10.0 H 14.6" strokeWidth={mc.h} />
      </EqSvg>
    );
  }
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

/** 历史回溯（History · 70° 垂直对称气口时晷，提供 16×16 compact 档） */
export const EqHistoryIcon: React.FC<EquaxisIconProps> = ({ className, active, weight, optical }) => {
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    return (
      <EqSvg className={className} active={active} strokeWidth={mc.v} viewBox="0 0 16 16">
        {active && <circle cx="8" cy="8" r="5.5" fill={ACTIVE_WASH} stroke="none" />}
        <path d="M 3.495 4.845 A 5.5 5.5 0 1 1 3.495 11.155" />
        <path d="M 3.495 2.4 V 4.845 H 5.95" />
        <path d="M 8 5.0 V 8 L 10.2 9.3" />
      </EqSvg>
    );
  }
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

/** 本地存储（Hard Drive · 梯形倾顶盘体，compact 档放大指示灯防弱化） */
export const EqHardDriveIcon: React.FC<EquaxisIconProps> = ({ className, active, weight, optical }) => {
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    const led = Number(Math.min(1.85, Math.max(1.45, mc.v * 1.25)).toFixed(2));
    const ledY = Number((11.0 - led / 2).toFixed(2));
    return (
      <EqSvg className={className} active={active} strokeWidth={mc.v} viewBox="0 0 16 16">
        <path d={EQ_COMPACT_PATHS.hardDrive} fill={wash(active)} />
        <line x1="1.5" y1="8.5" x2="14.5" y2="8.5" strokeWidth={mc.h} />
        <rect x="3.8" y={ledY} width={led} height={led} rx={0.15} fill="currentColor" stroke="none" />
        <rect x="7.0" y={ledY} width={led} height={led} rx={0.15} fill="currentColor" stroke="none" />
      </EqSvg>
    );
  }
  const m = resolveStrokeMetrics(weight);
  const led = Number(Math.max(1.3, m.h * 0.96).toFixed(2));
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
  /** 是否提供独立的 16×16 compact 像素对齐简化路径 */
  hasCompact: boolean;
  component: React.FC<EquaxisIconProps>;
}

/** Batch 1 全部 28 枚图标单一事实源清单（供印张自检、图鉴与资产打包复用） */
export const EQUAXIS_ICON_LIST: readonly EquaxisIconMeta[] = [
  { id: "chat", name: "EqChatIcon", label: "对话", category: "workspace", keyline: "20×16", hasCompact: false, component: EqChatIcon },
  { id: "code", name: "EqCodeIcon", label: "代码", category: "workspace", keyline: "18×12", hasCompact: false, component: EqCodeIcon },
  { id: "tasks", name: "EqTasksIcon", label: "任务中心", category: "workspace", keyline: "18×18", hasCompact: true, component: EqTasksIcon },
  { id: "observability", name: "EqObservabilityIcon", label: "可观测性", category: "workspace", keyline: "20×14", hasCompact: false, component: EqObservabilityIcon },
  { id: "customize", name: "EqCustomizeIcon", label: "自定义", category: "workspace", keyline: "18×18", hasCompact: false, component: EqCustomizeIcon },
  { id: "files", name: "EqFilesIcon", label: "文件目录", category: "workspace", keyline: "20×16", hasCompact: false, component: EqFilesIcon },
  { id: "diff", name: "EqDiffIcon", label: "代码变更", category: "workspace", keyline: "18×16", hasCompact: false, component: EqDiffIcon },
  { id: "terminal", name: "EqTerminalIcon", label: "终端面板", category: "workspace", keyline: "20×16", hasCompact: true, component: EqTerminalIcon },
  { id: "preview", name: "EqPreviewIcon", label: "应用预览", category: "workspace", keyline: "20×16", hasCompact: true, component: EqPreviewIcon },
  { id: "swarm", name: "EqSwarmIcon", label: "蜂群协作", category: "workspace", keyline: "Ø19", hasCompact: false, component: EqSwarmIcon },
  { id: "sandbox", name: "EqSandboxIcon", label: "沙箱安全", category: "workspace", keyline: "16×20", hasCompact: false, component: EqSandboxIcon },
  { id: "new-project", name: "EqNewProjectIcon", label: "新建项目", category: "workspace", keyline: "20×16", hasCompact: false, component: EqNewProjectIcon },
  { id: "settings", name: "EqSettingsIcon", label: "通用设置", category: "settings", keyline: "Ø19", hasCompact: false, component: EqSettingsIcon },
  { id: "sun", name: "EqSunIcon", label: "外观主题", category: "settings", keyline: "Ø20", hasCompact: false, component: EqSunIcon },
  { id: "sparkles", name: "EqSparklesIcon", label: "灵韵 AI", category: "settings", keyline: "18×18", hasCompact: false, component: EqSparklesIcon },
  { id: "bell", name: "EqBellIcon", label: "消息通知", category: "settings", keyline: "16×20", hasCompact: false, component: EqBellIcon },
  { id: "mic", name: "EqMicIcon", label: "语音输入", category: "settings", keyline: "16×20", hasCompact: false, component: EqMicIcon },
  { id: "keyboard", name: "EqKeyboardIcon", label: "快捷键", category: "settings", keyline: "20×14", hasCompact: true, component: EqKeyboardIcon },
  { id: "monitor", name: "EqMonitorIcon", label: "显示窗口", category: "settings", keyline: "20×16", hasCompact: false, component: EqMonitorIcon },
  { id: "cpu", name: "EqCpuIcon", label: "模型算力", category: "settings", keyline: "18×18", hasCompact: true, component: EqCpuIcon },
  { id: "gauge", name: "EqGaugeIcon", label: "用量配额", category: "settings", keyline: "Ø20", hasCompact: false, component: EqGaugeIcon },
  { id: "history", name: "EqHistoryIcon", label: "历史回溯", category: "settings", keyline: "Ø20", hasCompact: true, component: EqHistoryIcon },
  { id: "hard-drive", name: "EqHardDriveIcon", label: "本地存储", category: "settings", keyline: "20×16", hasCompact: true, component: EqHardDriveIcon },
  { id: "download", name: "EqDownloadIcon", label: "下载更新", category: "settings", keyline: "18×18", hasCompact: false, component: EqDownloadIcon },
  { id: "search", name: "EqSearchIcon", label: "全局搜索", category: "action", keyline: "Ø20", hasCompact: false, component: EqSearchIcon },
  { id: "copy", name: "EqCopyIcon", label: "复制内容", category: "action", keyline: "18×18", hasCompact: false, component: EqCopyIcon },
  { id: "fork", name: "EqForkIcon", label: "分支对话", category: "action", keyline: "18×18", hasCompact: false, component: EqForkIcon },
  { id: "info", name: "EqInfoIcon", label: "元信息", category: "action", keyline: "Ø18", hasCompact: false, component: EqInfoIcon }
] as const;
