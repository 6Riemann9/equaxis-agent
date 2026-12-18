/**
 * Equaxis 原创精密图标体系（Batch 1 · v0.3 · 28 枚）：
 * - 统一入口推荐使用 `<EqIcon name="terminal" size={14} active={selected} />`，组件内部按尺寸自动选择
 *   光学档位与字重（≤14px → compact/medium，15–18px → compact/regular，≥19px → standard/regular）。
 * - 标准画布 24×24（描边中心线约束在 20×20 活区，Bold 2.25 外沿 ≥ 0.875px）；9 枚细节密集或强语义图标
 *   （tasks / diff / terminal / preview / swarm / keyboard / cpu / history / hard-drive）
 *   内置 16×16 `compact` 半像素对齐简化路径。
 * - 矩形类与文档外框采用精确 G2 连续曲率（κ(0)=0, κ(1)=1/r, s=0.60），有机轮廓（书函/檐铃/玉圭/气泡/盘体）
 *   采用手调三次贝塞尔，花轮采用极坐标二次贝塞尔；端点统一平切（butt），转折 round。
 * - 激活态严格跟随 DESIGN_SYSTEM.md 主题变量（--accent-primary / --accent-soft），不硬编码单一强调色。
 */
import React from "react";
import {
  EQ_COMPACT_PATHS,
  EQ_PATHS,
  type EquaxisIconOptical,
  type EquaxisIconWeight,
  resolveCompactStrokeMetrics,
  resolveIconPresentation,
  resolveStrokeMetrics
} from "./geometry";

export type { EquaxisIconOptical, EquaxisIconWeight };

export interface EquaxisIconProps {
  className?: string;
  /** 目标显示尺寸（px）；传入后自动推导光学档位与推荐字重，无需手记 compact/medium 组合 */
  size?: number;
  /** 激活态切换为主题权威强调色描边与柔和底衬（--accent-primary / --accent-soft） */
  active?: boolean;
  /** 显式覆盖字重（未传时随 size 自动推导，默认 regular） */
  weight?: EquaxisIconWeight;
  /** 显式覆盖光学档位（未传时 ≤18px 自动启用 compact） */
  optical?: EquaxisIconOptical;
}

const ACTIVE_WASH = "var(--accent-soft, color-mix(in srgb, var(--accent-primary) 12%, transparent))";
const ACTIVE_STYLE: React.CSSProperties = { color: "var(--accent-primary)" };
const wash = (active?: boolean): string => (active ? ACTIVE_WASH : "none");

function usePreset(props: EquaxisIconProps) {
  return resolveIconPresentation(props.size, props.weight, props.optical);
}

const EqSvg: React.FC<{
  className?: string;
  size?: number;
  active?: boolean;
  strokeWidth: number;
  viewBox?: "0 0 24 24" | "0 0 16 16";
  children: React.ReactNode;
}> = ({ className, size, active, strokeWidth, viewBox = "0 0 24 24", children }) => {
  const cls = className ? `shrink-0 ${className}` : size ? "shrink-0" : "shrink-0 h-4 w-4";
  return (
    <svg
      viewBox={viewBox}
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="butt"
      strokeLinejoin="round"
      aria-hidden="true"
      style={active ? ACTIVE_STYLE : undefined}
      className={cls}
    >
      {children}
    </svg>
  );
};

// =============================================================================
// 一、核心导航与工作区（12 枚，完整兼容既有导出名）
// =============================================================================

/** 对话模式（Chat · 素笺气泡） */
export const EqChatIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.chat} fill={wash(props.active)} />
      <line x1="7.0" y1="8.4" x2="17.0" y2="8.4" strokeWidth={m.h} />
      <line x1="7.0" y1="12.2" x2="13.8" y2="12.2" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 代码工作区（Code · 放大饱满的平切 </>，施加 1.12× 光学补偿与对话气泡势均力敌） */
export const EqCodeIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  const boosted = Number((m.v * 1.12).toFixed(3));
  const slash = Number((m.v * 1.04).toFixed(3));
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d="M 8.2 5.4 L 2.4 12 L 8.2 18.6" strokeWidth={boosted} />
      <path d="M 15.8 5.4 L 21.6 12 L 15.8 18.6" strokeWidth={boosted} />
      <line x1="14.2" y1="4.6" x2="9.8" y2="19.4" strokeWidth={slash} />
    </EqSvg>
  );
};

/** 任务中心（Tasks · G2 清单方笺，提供 16×16 compact 简化版） */
export const EqTasksIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight, optical } = usePreset(props);
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    const dot = Number(Math.min(1.85, Math.max(1.4, mc.v * 1.32)).toFixed(2));
    const dotPos = Number((5.2 - dot / 2).toFixed(2));
    const dotY = Number((10.5 - dot / 2).toFixed(2));
    return (
      <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={mc.v} viewBox="0 0 16 16">
        <path d={EQ_COMPACT_PATHS.rectS13} fill={wash(props.active)} />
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
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectS18} fill={wash(props.active)} />
      <path d="M 6.6 9.0 L 8.1 10.5 L 10.8 7.6" strokeWidth={m.d} />
      <line x1="12.6" y1="9.0" x2="17.4" y2="9.0" strokeWidth={m.h} />
      <rect x="7.4" y={bulletY} width={bullet} height={bullet} rx={0.15} fill="currentColor" stroke="none" />
      <line x1="12.6" y1="15.0" x2="17.4" y2="15.0" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 可观测性（Observability · 中心对称脉波，极疏单笔施加 1.18× 光学加粗补偿） */
export const EqObservabilityIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  const boosted = Number((m.v * 1.18).toFixed(3));
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d="M 2.0 12 H 6.2 L 9.0 3.8 L 15.0 20.2 L 17.8 12 H 22.0" strokeWidth={boosted} />
    </EqSvg>
  );
};

/** 自定义（Customize · 断轨平衡滑尺） */
export const EqCustomizeIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <line x1="3.0" y1="7.5" x2="12.7" y2="7.5" strokeWidth={m.h} />
      <line x1="18.3" y1="7.5" x2="21.0" y2="7.5" strokeWidth={m.h} />
      <circle cx="15.5" cy="7.5" r="2.8" fill={wash(props.active)} />
      <line x1="3.0" y1="16.5" x2="5.7" y2="16.5" strokeWidth={m.h} />
      <line x1="11.3" y1="16.5" x2="21.0" y2="16.5" strokeWidth={m.h} />
      <circle cx="8.5" cy="16.5" r="2.8" fill={wash(props.active)} />
    </EqSvg>
  );
};

/** 文件树 / 项目目录（Files · 《营造法式》对称侧脚书函） */
export const EqFilesIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.folder} fill={wash(props.active)} />
    </EqSvg>
  );
};

/** 代码变更（Diff · 竖向折角文档 + 增删双符，告别细碎半透明线与计算器 ± 误读） */
export const EqDiffIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight, optical } = usePreset(props);
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    // 16px 下 y=11.5 对齐第 11 行中心；14px 下 12.0×14/16=10.5 对齐第 10 行中心，消除发灰
    const minusY = typeof props.size === "number" && props.size <= 14 ? 12.0 : 11.5;
    return (
      <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={mc.v} viewBox="0 0 16 16">
        <path d={EQ_COMPACT_PATHS.fileDiff} fill={wash(props.active)} />
        <path d={EQ_COMPACT_PATHS.fileDiffFold} strokeWidth={mc.h} />
        <line x1="7.5" y1="5.0" x2="7.5" y2="10.0" />
        <line x1="5.0" y1="7.5" x2="10.0" y2="7.5" strokeWidth={mc.h} />
        <line x1="5.0" y1={minusY} x2="10.0" y2={minusY} strokeWidth={mc.h} />
      </EqSvg>
    );
  }
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.fileDiff} fill={wash(props.active)} />
      <path d={EQ_PATHS.fileDiffFold} strokeWidth={m.h} />
      <line x1="12" y1="9.2" x2="12" y2="14.4" />
      <line x1="9.4" y1="11.8" x2="14.6" y2="11.8" strokeWidth={m.h} />
      <line x1="9.4" y1="17.4" x2="14.6" y2="17.4" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 终端面板（Terminal · 20×16 精确 G2 视窗，compact 档与 preview 共享 16×16 像素对齐外框） */
export const EqTerminalIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight, optical } = usePreset(props);
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    return (
      <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={mc.v} viewBox="0 0 16 16">
        <path d={EQ_COMPACT_PATHS.rectH13x11} fill={wash(props.active)} />
        <path d="M 4.4 6.0 L 6.5 8.0 L 4.4 10.0" />
        <line x1="8.0" y1="10.0" x2="11.4" y2="10.0" strokeWidth={mc.h} />
      </EqSvg>
    );
  }
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectH20x16} fill={wash(props.active)} />
      <path d="M 6.8 9.2 L 9.6 12 L 6.8 14.8" />
      <line x1="11.8" y1="14.8" x2="16.6" y2="14.8" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 应用预览（Preview · 右下破角 G2 视窗 + 实心播放三角，呼应 new-project 并消除小尺寸糊洞） */
export const EqPreviewIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight, optical } = usePreset(props);
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    return (
      <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={mc.v} viewBox="0 0 16 16">
        {props.active && <path d={EQ_COMPACT_PATHS.rectH13x11} fill={ACTIVE_WASH} stroke="none" />}
        <path d={EQ_COMPACT_PATHS.previewOpen} />
        <line x1="1.5" y1="5.5" x2="14.5" y2="5.5" strokeWidth={mc.h} />
        <path d="M 10.0 8.8 L 14.2 11.2 L 10.0 13.6 Z" fill="currentColor" stroke="currentColor" strokeWidth={0.35} />
      </EqSvg>
    );
  }
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      {props.active && <path d={EQ_PATHS.rectH20x16} fill={ACTIVE_WASH} stroke="none" />}
      <path d={EQ_PATHS.previewOpen} />
      <line x1="2.2" y1="8.4" x2="21.8" y2="8.4" strokeWidth={m.h} />
      <path d="M 14.8 13.6 L 20.6 16.9 L 14.8 20.2 Z" fill="currentColor" stroke="currentColor" strokeWidth={0.45} />
    </EqSvg>
  );
};

/** 蜂群协作（Swarm · 三联共边蜂巢 + 三岔实心协调枢核，告别立方体与 fork 三圆点撞脸） */
export const EqSwarmIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight, optical } = usePreset(props);
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    const hub = Number(Math.min(1.5, Math.max(1.0, mc.v * 0.95)).toFixed(2));
    return (
      <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={mc.v} viewBox="0 0 16 16">
        <path d={EQ_COMPACT_PATHS.swarmHexTop} fill={wash(props.active)} />
        <path d={EQ_COMPACT_PATHS.swarmHexBL} fill={wash(props.active)} />
        <path d={EQ_COMPACT_PATHS.swarmHexBR} fill={wash(props.active)} />
        <circle cx="8" cy="8.8" r={hub} fill="currentColor" stroke="none" />
      </EqSvg>
    );
  }
  const m = resolveStrokeMetrics(weight);
  const hub = Number(Math.min(2.1, Math.max(1.3, m.v * 0.95)).toFixed(2));
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.swarmHexTop} fill={wash(props.active)} />
      <path d={EQ_PATHS.swarmHexBL} fill={wash(props.active)} />
      <path d={EQ_PATHS.swarmHexBR} fill={wash(props.active)} />
      <circle cx="12" cy="13.1" r={hub} fill="currentColor" stroke="none" />
    </EqSvg>
  );
};

/** 沙箱安全（Sandbox · 16×20 玉圭护盾） */
export const EqSandboxIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.shield} fill={wash(props.active)} />
      <path d="M 8.8 11.9 L 11.0 14.1 L 15.4 9.5" />
    </EqSvg>
  );
};

/** 新建或打开项目（New Project · 开口书函 + 平切加号） */
export const EqNewProjectIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      {props.active && <path d={EQ_PATHS.folder} fill={ACTIVE_WASH} stroke="none" />}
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
export const EqSettingsIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.gear6} fill={wash(props.active)} />
      <circle cx="12" cy="12" r="2.75" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 外观主题（Sun · 日晷长短芒） */
export const EqSunIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <circle cx="12" cy="12" r="3.9" fill={wash(props.active)} />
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
export const EqSparklesIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  const sparkSw = Number((m.v * 0.8).toFixed(3));
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.sparklesMain} fill={wash(props.active)} />
      <line x1="18.2" y1="2.8" x2="18.2" y2="8.0" strokeWidth={sparkSw} />
      <line x1="15.6" y1="5.4" x2="20.8" y2="5.4" strokeWidth={sparkSw} />
    </EqSvg>
  );
};

/** 消息通知（Bell · 《营造法式》举折檐铃） */
export const EqBellIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.bell} fill={wash(props.active)} />
      <path d="M 9.6 19.0 A 2.5 2.5 0 0 0 14.4 19.0" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 语音输入（Mic · 拾音胶囊） */
export const EqMicIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectMicCapsule} fill={wash(props.active)} />
      <path d="M 5.2 10.0 A 6.8 6.8 0 0 0 18.8 10.0" />
      <line x1="12" y1="16.8" x2="12" y2="20.8" />
      <line x1="8.2" y1="20.8" x2="15.8" y2="20.8" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 快捷键（Keyboard · 20×14 G2 键面；compact 档采用 3 扁键 + 修饰键/空格/修饰键，避免像人脸） */
export const EqKeyboardIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight, optical } = usePreset(props);
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    return (
      <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={mc.v} viewBox="0 0 16 16">
        <path d={EQ_COMPACT_PATHS.rectH13x9} fill={wash(props.active)} />
        <path d="M 3.3 6.5 H 5.1 M 7.1 6.5 H 8.9 M 10.9 6.5 H 12.7" strokeWidth={mc.h} />
        <path d="M 3.3 9.5 H 4.5 M 5.9 9.5 H 10.1 M 11.5 9.5 H 12.7" strokeWidth={mc.h} />
      </EqSvg>
    );
  }
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectH20x14} fill={wash(props.active)} />
      <path d="M 5.3 9.8 H 7.1 M 9.1 9.8 H 10.9 M 13.1 9.8 H 14.9 M 16.9 9.8 H 18.7" strokeWidth={m.h} />
      <line x1="7.4" y1="14.4" x2="16.6" y2="14.4" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 显示与窗口（Monitor · 20×13 G2 屏框） */
export const EqMonitorIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectH20x13} fill={wash(props.active)} />
      <line x1="12" y1="17.0" x2="12" y2="20.6" />
      <line x1="7.6" y1="20.6" x2="16.4" y2="20.6" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 模型与算力（Cpu · 8 引脚芯片，compact 档内核改为实心矩块防糊洞） */
export const EqCpuIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight, optical } = usePreset(props);
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    return (
      <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={mc.v} viewBox="0 0 16 16">
        <path d={EQ_COMPACT_PATHS.rectCpu9} fill={wash(props.active)} />
        <rect x="6.2" y="6.2" width="3.6" height="3.6" rx={0.45} fill="currentColor" stroke="none" />
        <path d="M 6.0 1.4 V 3.5 M 10.0 1.4 V 3.5 M 6.0 12.5 V 14.6 M 10.0 12.5 V 14.6" />
        <path d="M 1.4 6.0 H 3.5 M 1.4 10.0 H 3.5 M 12.5 6.0 H 14.6 M 12.5 10.0 H 14.6" strokeWidth={mc.h} />
      </EqSvg>
    );
  }
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectS13} fill={wash(props.active)} />
      <path d={EQ_PATHS.rectCpuCore} strokeWidth={m.h} />
      <path d="M 9.2 2.2 V 5.5 M 14.8 2.2 V 5.5 M 9.2 18.5 V 21.8 M 14.8 18.5 V 21.8" />
      <path d="M 2.2 9.2 H 5.5 M 2.2 14.8 H 5.5 M 18.5 9.2 H 21.8 M 18.5 14.8 H 21.8" strokeWidth={m.h} />
    </EqSvg>
  );
};

/** 用量与配额（Gauge · 240° 浑天仪表弧） */
export const EqGaugeIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  const pivotR = Number(Math.max(1.1, m.v * 0.62).toFixed(2));
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      {props.active && <path d="M 4.725 18.2 A 8.4 8.4 0 1 1 19.275 18.2 Z" fill={ACTIVE_WASH} stroke="none" />}
      <path d="M 4.725 18.2 A 8.4 8.4 0 1 1 19.275 18.2" />
      <line x1="12" y1="14.0" x2="15.818" y2="10.182" />
      <circle cx="12" cy="14.0" r={pivotR} fill="currentColor" stroke="none" />
    </EqSvg>
  );
};

/** 历史回溯（History · 70° 垂直对称气口时晷，提供 16×16 compact 档） */
export const EqHistoryIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight, optical } = usePreset(props);
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    return (
      <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={mc.v} viewBox="0 0 16 16">
        {props.active && <circle cx="8" cy="8" r="5.5" fill={ACTIVE_WASH} stroke="none" />}
        <path d="M 3.495 4.845 A 5.5 5.5 0 1 1 3.495 11.155" />
        <path d="M 3.495 2.4 V 4.845 H 5.95" />
        <path d="M 8 5.0 V 8 L 10.2 9.3" />
      </EqSvg>
    );
  }
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      {props.active && <circle cx="12" cy="12" r="8.2" fill={ACTIVE_WASH} stroke="none" />}
      <path d="M 5.283 7.297 A 8.2 8.2 0 1 1 5.283 16.703" />
      <path d="M 5.283 3.9 V 7.297 H 8.68" />
      <path d="M 12 7.8 V 12 L 15.118 13.8" />
    </EqSvg>
  );
};

/** 本地存储（Hard Drive · 梯形倾顶盘体，compact 档放大指示灯防弱化） */
export const EqHardDriveIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight, optical } = usePreset(props);
  if (optical === "compact") {
    const mc = resolveCompactStrokeMetrics(weight);
    const led = Number(Math.min(1.85, Math.max(1.4, mc.v * 1.32)).toFixed(2));
    const ledY = Number((11.0 - led / 2).toFixed(2));
    return (
      <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={mc.v} viewBox="0 0 16 16">
        <path d={EQ_COMPACT_PATHS.hardDrive} fill={wash(props.active)} />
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
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.hardDrive} fill={wash(props.active)} />
      <line x1="2.4" y1="12.8" x2="21.6" y2="12.8" strokeWidth={m.h} />
      <rect x="6.2" y={ledY} width={led} height={led} rx={0.15} fill="currentColor" stroke="none" />
      <rect x="10.2" y={ledY} width={led} height={led} rx={0.15} fill="currentColor" stroke="none" />
    </EqSvg>
  );
};

/** 更新与下载（Download · 45° 箭矢 + 平切托盘） */
export const EqDownloadIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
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
export const EqSearchIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <circle cx="10.5" cy="10.5" r="6.5" fill={wash(props.active)} />
      <line x1="15.096" y1="15.096" x2="20.4" y2="20.4" strokeWidth={Number((m.v * 1.04).toFixed(3))} />
    </EqSvg>
  );
};

/** 复制内容（Copy · 叠压双笺） */
export const EqCopyIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <path d={EQ_PATHS.rectCopyFront} fill={wash(props.active)} />
      <path d="M 5.6 15.8 C 4.2 15.4, 3.6 14.5, 3.6 12.8 V 6.6 C 3.6 4.4, 4.6 3.4, 6.8 3.4 H 12.8 C 14.5 3.4, 15.4 4.0, 15.8 5.4" />
    </EqSvg>
  );
};

/** 分支对话（Fork · 对称三节点分叉） */
export const EqForkIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <circle cx="6.5" cy="6.2" r="2.25" fill={wash(props.active)} />
      <circle cx="17.5" cy="6.2" r="2.25" fill={wash(props.active)} />
      <circle cx="12" cy="18.0" r="2.25" fill={wash(props.active)} />
      <path d="M 6.5 8.45 V 10.2 C 6.5 11.9, 7.6 12.6, 9.6 12.6 H 14.4 C 16.4 12.6, 17.5 11.9, 17.5 10.2 V 8.45" />
      <line x1="12" y1="12.6" x2="12" y2="15.75" />
    </EqSvg>
  );
};

/** 元信息 / 说明（Info · Ø18 正圆 + 平切矩点） */
export const EqInfoIcon: React.FC<EquaxisIconProps> = (props) => {
  const { weight } = usePreset(props);
  const m = resolveStrokeMetrics(weight);
  const dot = Number(Math.max(1.25, m.v * 0.96).toFixed(2));
  const dotPos = Number((12 - dot / 2).toFixed(2));
  const dotY = Number((8.0 - dot / 2).toFixed(2));
  return (
    <EqSvg className={props.className} size={props.size} active={props.active} strokeWidth={m.v}>
      <circle cx="12" cy="12" r="9.0" fill={wash(props.active)} />
      <rect x={dotPos} y={dotY} width={dot} height={dot} rx={0.15} fill="currentColor" stroke="none" />
      <line x1="12" y1="11.0" x2="12" y2="16.8" />
    </EqSvg>
  );
};

// =============================================================================
// 四、单一事实源清单与统一 <EqIcon /> 调用入口
// =============================================================================

export const EQUAXIS_ICON_MAP = {
  chat: EqChatIcon,
  code: EqCodeIcon,
  tasks: EqTasksIcon,
  observability: EqObservabilityIcon,
  customize: EqCustomizeIcon,
  files: EqFilesIcon,
  diff: EqDiffIcon,
  terminal: EqTerminalIcon,
  preview: EqPreviewIcon,
  swarm: EqSwarmIcon,
  sandbox: EqSandboxIcon,
  "new-project": EqNewProjectIcon,
  settings: EqSettingsIcon,
  sun: EqSunIcon,
  sparkles: EqSparklesIcon,
  bell: EqBellIcon,
  mic: EqMicIcon,
  keyboard: EqKeyboardIcon,
  monitor: EqMonitorIcon,
  cpu: EqCpuIcon,
  gauge: EqGaugeIcon,
  history: EqHistoryIcon,
  "hard-drive": EqHardDriveIcon,
  download: EqDownloadIcon,
  search: EqSearchIcon,
  copy: EqCopyIcon,
  fork: EqForkIcon,
  info: EqInfoIcon
} as const;

export type EquaxisIconName = keyof typeof EQUAXIS_ICON_MAP;

export interface EqIconProps extends EquaxisIconProps {
  name: EquaxisIconName;
}

/** 统一图标入口：按 size 自动匹配光学档位与推荐字重，消除各处手写漂移 */
export const EqIcon: React.FC<EqIconProps> = ({ name, ...rest }) => {
  const Component = EQUAXIS_ICON_MAP[name];
  return <Component {...rest} />;
};

export interface EquaxisIconMeta {
  id: EquaxisIconName;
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
  { id: "code", name: "EqCodeIcon", label: "代码", category: "workspace", keyline: "20×14", hasCompact: false, component: EqCodeIcon },
  { id: "tasks", name: "EqTasksIcon", label: "任务中心", category: "workspace", keyline: "18×18", hasCompact: true, component: EqTasksIcon },
  { id: "observability", name: "EqObservabilityIcon", label: "可观测性", category: "workspace", keyline: "20×16", hasCompact: false, component: EqObservabilityIcon },
  { id: "customize", name: "EqCustomizeIcon", label: "自定义", category: "workspace", keyline: "18×18", hasCompact: false, component: EqCustomizeIcon },
  { id: "files", name: "EqFilesIcon", label: "文件目录", category: "workspace", keyline: "20×16", hasCompact: false, component: EqFilesIcon },
  { id: "diff", name: "EqDiffIcon", label: "代码变更", category: "workspace", keyline: "16×20", hasCompact: true, component: EqDiffIcon },
  { id: "terminal", name: "EqTerminalIcon", label: "终端面板", category: "workspace", keyline: "20×16", hasCompact: true, component: EqTerminalIcon },
  { id: "preview", name: "EqPreviewIcon", label: "应用预览", category: "workspace", keyline: "20×16", hasCompact: true, component: EqPreviewIcon },
  { id: "swarm", name: "EqSwarmIcon", label: "蜂群协作", category: "workspace", keyline: "16×16", hasCompact: true, component: EqSwarmIcon },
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
