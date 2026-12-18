/**
 * Equaxis 原创精密图标体系（Batch 1 + 2 + 3A + 3B · 72 枚）：
 * - 统一入口推荐使用 `<EqIcon name="terminal" size={14} active={selected} />`，组件内部按尺寸自动选择
 *   光学档位与字重（≤14px → compact/medium，15–18px → compact/regular，≥19px → standard/regular）。
 * - 标准画布 24×24（描边中心线约束在 20×20 活区，Bold 2.25 外沿 ≥ 0.875px）；35 枚细节密集或强语义图标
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
  type EquaxisStrokeMetrics,
  g2RectPath,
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

type IconBody = (m: EquaxisStrokeMetrics, w: string, props: EquaxisIconProps) => React.ReactNode;
const r2 = (n: number): number => Number(n.toFixed(2));
const r3 = (n: number): number => Number(n.toFixed(3));

const EqSvg: React.FC<{
  p: EquaxisIconProps;
  sw: number;
  vb?: "0 0 24 24" | "0 0 16 16";
  children: React.ReactNode;
}> = ({ p, sw, vb = "0 0 24 24", children }) => (
  <svg
    viewBox={vb}
    width={p.size}
    height={p.size}
    fill="none"
    stroke="currentColor"
    strokeWidth={sw}
    strokeLinecap="butt"
    strokeLinejoin="round"
    aria-hidden="true"
    style={p.active ? ACTIVE_STYLE : undefined}
    className={p.className ? `shrink-0 ${p.className}` : p.size ? "shrink-0" : "shrink-0 h-4 w-4"}
  >
    {children}
  </svg>
);

const std = (body: IconBody): React.FC<EquaxisIconProps> => (p) => {
  const m = resolveStrokeMetrics(resolveIconPresentation(p.size, p.weight, p.optical).weight);
  return <EqSvg p={p} sw={m.v}>{body(m, wash(p.active), p)}</EqSvg>;
};

const dual = (stdBody: IconBody, cmpBody: IconBody): React.FC<EquaxisIconProps> => (p) => {
  const { weight, optical } = resolveIconPresentation(p.size, p.weight, p.optical);
  const isCmp = optical === "compact";
  const m = isCmp ? resolveCompactStrokeMetrics(weight) : resolveStrokeMetrics(weight);
  return <EqSvg p={p} sw={m.v} vb={isCmp ? "0 0 16 16" : undefined}>{(isCmp ? cmpBody : stdBody)(m, wash(p.active), p)}</EqSvg>;
};

// =============================================================================
// 一、核心导航与工作区（12 枚，完整兼容既有导出名）
// =============================================================================

/** 对话模式（Chat · 素笺气泡） */
export const EqChatIcon = std((m, w) => (
  <>
    <path d={EQ_PATHS.chat} fill={w} />
    <line x1="7.0" y1="8.4" x2="17.0" y2="8.4" strokeWidth={m.h} />
    <line x1="7.0" y1="12.2" x2="13.8" y2="12.2" strokeWidth={m.h} />
  </>
));

/** 代码工作区（Code · 放大饱满的平切 </>，施加 1.12× 光学补偿与对话气泡势均力敌） */
export const EqCodeIcon = std((m) => {
  const boosted = r3(m.v * 1.12);
  const slash = r3(m.v * 1.04);
  return (
    <>
    <path d="M 8.2 5.4 L 2.4 12 L 8.2 18.6" strokeWidth={boosted} />
    <path d="M 15.8 5.4 L 21.6 12 L 15.8 18.6" strokeWidth={boosted} />
    <line x1="14.2" y1="4.6" x2="9.8" y2="19.4" strokeWidth={slash} />
  </>
  );
});

/** 任务中心（Tasks · G2 清单方笺，提供 16×16 compact 简化版） */
export const EqTasksIcon = dual(
  (m, w) => {
    const bullet = Number(Math.max(1.3, m.h * 0.98).toFixed(2));
    const bulletY = r2(15.0 - bullet / 2);
    return (
      <>
      <path d={EQ_PATHS.rectS18} fill={w} />
      <path d="M 6.6 9.0 L 8.1 10.5 L 10.8 7.6" strokeWidth={m.d} />
      <line x1="12.6" y1="9.0" x2="17.4" y2="9.0" strokeWidth={m.h} />
      <rect x="7.4" y={bulletY} width={bullet} height={bullet} rx={0.15} fill="currentColor" stroke="none" />
      <line x1="12.6" y1="15.0" x2="17.4" y2="15.0" strokeWidth={m.h} />
    </>
    );
  },
  (m, w) => {
    const dot = Number(Math.min(1.85, Math.max(1.4, m.v * 1.32)).toFixed(2));
      const dotPos = r2(5.2 - dot / 2);
      const dotY = r2(10.5 - dot / 2);
    return (
      <>
      <path d={EQ_COMPACT_PATHS.rectS13} fill={w} />
      <path d="M 3.9 5.5 L 5.1 6.7 L 7.3 4.3" strokeWidth={m.d} />
      <line x1="8.6" y1="5.5" x2="12.2" y2="5.5" strokeWidth={m.h} />
      <rect x={dotPos} y={dotY} width={dot} height={dot} rx={0.15} fill="currentColor" stroke="none" />
      <line x1="8.6" y1="10.5" x2="12.2" y2="10.5" strokeWidth={m.h} />
    </>
    );
  }
);

/** 可观测性（Observability · 中心对称脉波，极疏单笔施加 1.18× 光学加粗补偿） */
export const EqObservabilityIcon = std((m) => {
  const boosted = r3(m.v * 1.18);
  return (
    <path d="M 2.0 12 H 6.2 L 9.0 3.8 L 15.0 20.2 L 17.8 12 H 22.0" strokeWidth={boosted} />
  );
});

/** 自定义（Customize · 断轨平衡滑尺） */
export const EqCustomizeIcon = std((m, w) => (
  <>
    <line x1="3.0" y1="7.5" x2="12.7" y2="7.5" strokeWidth={m.h} />
    <line x1="18.3" y1="7.5" x2="21.0" y2="7.5" strokeWidth={m.h} />
    <circle cx="15.5" cy="7.5" r="2.8" fill={w} />
    <line x1="3.0" y1="16.5" x2="5.7" y2="16.5" strokeWidth={m.h} />
    <line x1="11.3" y1="16.5" x2="21.0" y2="16.5" strokeWidth={m.h} />
    <circle cx="8.5" cy="16.5" r="2.8" fill={w} />
  </>
));

/** 文件树 / 项目目录（Files · 《营造法式》对称侧脚书函） */
export const EqFilesIcon = std((m, w) => (
  <path d={EQ_PATHS.folder} fill={w} />
));

/** 代码变更（Diff · 竖向折角文档 + 增删双符，告别细碎半透明线与计算器 ± 误读） */
export const EqDiffIcon = dual(
  (m, w) => (
    <>
      <path d={EQ_PATHS.fileDiff} fill={w} />
      <path d={EQ_PATHS.fileDiffFold} strokeWidth={m.h} />
      <line x1="12" y1="9.2" x2="12" y2="14.4" />
      <line x1="9.4" y1="11.8" x2="14.6" y2="11.8" strokeWidth={m.h} />
      <line x1="9.4" y1="17.4" x2="14.6" y2="17.4" strokeWidth={m.h} />
    </>
  ),
  (m, w, props) => {
    // 16px 下 y=11.5 对齐第 11 行中心；14px 下 12.0×14/16=10.5 对齐第 10 行中心，消除发灰
      const minusY = typeof props.size === "number" && props.size <= 14 ? 12.0 : 11.5;
    return (
      <>
      <path d={EQ_COMPACT_PATHS.fileDiff} fill={w} />
      <path d={EQ_COMPACT_PATHS.fileDiffFold} strokeWidth={m.h} />
      <line x1="7.5" y1="5.0" x2="7.5" y2="10.0" />
      <line x1="5.0" y1="7.5" x2="10.0" y2="7.5" strokeWidth={m.h} />
      <line x1="5.0" y1={minusY} x2="10.0" y2={minusY} strokeWidth={m.h} />
    </>
    );
  }
);

/** 终端面板（Terminal · 20×16 精确 G2 视窗，compact 档与 preview 共享 16×16 像素对齐外框） */
export const EqTerminalIcon = dual(
  (m, w) => (
    <>
      <path d={EQ_PATHS.rectH20x16} fill={w} />
      <path d="M 6.8 9.2 L 9.6 12 L 6.8 14.8" />
      <line x1="11.8" y1="14.8" x2="16.6" y2="14.8" strokeWidth={m.h} />
    </>
  ),
  (m, w) => (
    <>
      <path d={EQ_COMPACT_PATHS.rectH13x11} fill={w} />
      <path d="M 4.4 6.0 L 6.5 8.0 L 4.4 10.0" />
      <line x1="8.0" y1="10.0" x2="11.4" y2="10.0" strokeWidth={m.h} />
    </>
  )
);

/** 应用预览（Preview · 右下破角 G2 视窗 + 实心播放三角，呼应 new-project 并消除小尺寸糊洞） */
export const EqPreviewIcon = dual(
  (m, w, props) => (
    <>
      {props.active && <path d={EQ_PATHS.rectH20x16} fill={ACTIVE_WASH} stroke="none" />}
      <path d={EQ_PATHS.previewOpen} />
      <line x1="2.2" y1="8.4" x2="21.8" y2="8.4" strokeWidth={m.h} />
      <path d="M 14.8 13.6 L 20.6 16.9 L 14.8 20.2 Z" fill="currentColor" stroke="currentColor" strokeWidth={0.45} />
    </>
  ),
  (m, w, props) => (
    <>
      {props.active && <path d={EQ_COMPACT_PATHS.rectH13x11} fill={ACTIVE_WASH} stroke="none" />}
      <path d={EQ_COMPACT_PATHS.previewOpen} />
      <line x1="1.5" y1="5.5" x2="14.5" y2="5.5" strokeWidth={m.h} />
      <path d="M 10.0 8.8 L 14.2 11.2 L 10.0 13.6 Z" fill="currentColor" stroke="currentColor" strokeWidth={0.35} />
    </>
  )
);

/** 蜂群协作（Swarm · 三联共边蜂巢 + 三岔实心协调枢核，告别立方体与 fork 三圆点撞脸） */
export const EqSwarmIcon = dual(
  (m, w) => {
    const hub = Number(Math.min(2.1, Math.max(1.3, m.v * 0.95)).toFixed(2));
    return (
      <>
      <path d={EQ_PATHS.swarmHexTop} fill={w} />
      <path d={EQ_PATHS.swarmHexBL} fill={w} />
      <path d={EQ_PATHS.swarmHexBR} fill={w} />
      <circle cx="12" cy="13.1" r={hub} fill="currentColor" stroke="none" />
    </>
    );
  },
  (m, w) => {
    const hub = Number(Math.min(1.5, Math.max(1.0, m.v * 0.95)).toFixed(2));
    return (
      <>
      <path d={EQ_COMPACT_PATHS.swarmHexTop} fill={w} />
      <path d={EQ_COMPACT_PATHS.swarmHexBL} fill={w} />
      <path d={EQ_COMPACT_PATHS.swarmHexBR} fill={w} />
      <circle cx="8" cy="8.8" r={hub} fill="currentColor" stroke="none" />
    </>
    );
  }
);

/** 沙箱安全（Sandbox · 16×20 玉圭护盾） */
export const EqSandboxIcon = std((m, w) => (
  <>
    <path d={EQ_PATHS.shield} fill={w} />
    <path d="M 8.8 11.9 L 11.0 14.1 L 15.4 9.5" />
  </>
));

/** 新建或打开项目（New Project · 开口书函 + 平切加号） */
export const EqNewProjectIcon = std((m, w, props) => (
  <>
    {props.active && <path d={EQ_PATHS.folder} fill={ACTIVE_WASH} stroke="none" />}
    <path d={EQ_PATHS.folderOpen} />
    <line x1="18.2" y1="13.8" x2="18.2" y2="20.6" />
    <line x1="14.8" y1="17.2" x2="21.6" y2="17.2" strokeWidth={m.h} />
  </>
));

/** 从列表移除项目（Folder Minus · 开口书函 + 平切减号，与永久删除 trash 区分） */
export const EqFolderMinusIcon = std((m, w, props) => (
  <>
    {props.active && <path d={EQ_PATHS.folder} fill={ACTIVE_WASH} stroke="none" />}
    <path d={EQ_PATHS.folderOpen} />
    <line x1="14.8" y1="17.2" x2="21.6" y2="17.2" strokeWidth={m.h} />
  </>
));

// =============================================================================
// 二、设置面板核心（12 枚）
// =============================================================================

/** 通用设置（Settings · 6 等分极坐标花轮） */
export const EqSettingsIcon = std((m, w) => (
  <>
    <path d={EQ_PATHS.gear6} fill={w} />
    <circle cx="12" cy="12" r="2.75" strokeWidth={m.h} />
  </>
));

/** 外观主题（Sun · 日晷长短芒） */
export const EqSunIcon = std((m, w) => (
  <>
    <circle cx="12" cy="12" r="3.9" fill={w} />
    <path d="M 12 2.2 V 5.1 M 12 18.9 V 21.8" />
    <path d="M 2.2 12 H 5.1 M 18.9 12 H 21.8" strokeWidth={m.h} />
    <path
    d="M 6.767 6.767 L 5.282 5.282 M 17.233 17.233 L 18.718 18.718 M 17.233 6.767 L 18.718 5.282 M 6.767 17.233 L 5.282 18.718"
    strokeWidth={m.d}
    opacity={0.9}
    />
  </>
));

/** 灵韵 / AI 能力（Sparkles · 四芒星 + 纤细辅星） */
export const EqSparklesIcon = std((m, w) => {
  const sparkSw = r3(m.v * 0.8);
  return (
    <>
    <path d={EQ_PATHS.sparklesMain} fill={w} />
    <line x1="18.2" y1="2.8" x2="18.2" y2="8.0" strokeWidth={sparkSw} />
    <line x1="15.6" y1="5.4" x2="20.8" y2="5.4" strokeWidth={sparkSw} />
  </>
  );
});

/** 消息通知（Bell · 《营造法式》举折檐铃） */
export const EqBellIcon = std((m, w) => (
  <>
    <path d={EQ_PATHS.bell} fill={w} />
    <path d="M 9.6 19.0 A 2.5 2.5 0 0 0 14.4 19.0" strokeWidth={m.h} />
  </>
));

/** 语音输入（Mic · 拾音胶囊） */
export const EqMicIcon = std((m, w) => (
  <>
    <path d={EQ_PATHS.rectMicCapsule} fill={w} />
    <path d="M 5.2 10.0 A 6.8 6.8 0 0 0 18.8 10.0" />
    <line x1="12" y1="16.8" x2="12" y2="20.8" />
    <line x1="8.2" y1="20.8" x2="15.8" y2="20.8" strokeWidth={m.h} />
  </>
));

/** 快捷键（Keyboard · 20×14 G2 键面；compact 档采用 3 扁键 + 修饰键/空格/修饰键，避免像人脸） */
export const EqKeyboardIcon = dual(
  (m, w) => (
    <>
      <path d={EQ_PATHS.rectH20x14} fill={w} />
      <path d="M 5.3 9.8 H 7.1 M 9.1 9.8 H 10.9 M 13.1 9.8 H 14.9 M 16.9 9.8 H 18.7" strokeWidth={m.h} />
      <line x1="7.4" y1="14.4" x2="16.6" y2="14.4" strokeWidth={m.h} />
    </>
  ),
  (m, w) => (
    <>
      <path d={EQ_COMPACT_PATHS.rectH13x9} fill={w} />
      <path d="M 3.3 6.5 H 5.1 M 7.1 6.5 H 8.9 M 10.9 6.5 H 12.7" strokeWidth={m.h} />
      <path d="M 3.3 9.5 H 4.5 M 5.9 9.5 H 10.1 M 11.5 9.5 H 12.7" strokeWidth={m.h} />
    </>
  )
);

/** 显示与窗口（Monitor · 20×13 G2 屏框） */
export const EqMonitorIcon = std((m, w) => (
  <>
    <path d={EQ_PATHS.rectH20x13} fill={w} />
    <line x1="12" y1="17.0" x2="12" y2="20.6" />
    <line x1="7.6" y1="20.6" x2="16.4" y2="20.6" strokeWidth={m.h} />
  </>
));

/** 模型与算力（Cpu · 8 引脚芯片，compact 档内核改为实心矩块防糊洞） */
export const EqCpuIcon = dual(
  (m, w) => (
    <>
      <path d={EQ_PATHS.rectS13} fill={w} />
      <path d={EQ_PATHS.rectCpuCore} strokeWidth={m.h} />
      <path d="M 9.2 2.2 V 5.5 M 14.8 2.2 V 5.5 M 9.2 18.5 V 21.8 M 14.8 18.5 V 21.8" />
      <path d="M 2.2 9.2 H 5.5 M 2.2 14.8 H 5.5 M 18.5 9.2 H 21.8 M 18.5 14.8 H 21.8" strokeWidth={m.h} />
    </>
  ),
  (m, w) => (
    <>
      <path d={EQ_COMPACT_PATHS.rectCpu9} fill={w} />
      <rect x="6.2" y="6.2" width="3.6" height="3.6" rx={0.45} fill="currentColor" stroke="none" />
      <path d="M 6.0 1.4 V 3.5 M 10.0 1.4 V 3.5 M 6.0 12.5 V 14.6 M 10.0 12.5 V 14.6" />
      <path d="M 1.4 6.0 H 3.5 M 1.4 10.0 H 3.5 M 12.5 6.0 H 14.6 M 12.5 10.0 H 14.6" strokeWidth={m.h} />
    </>
  )
);

/** 用量与配额（Gauge · 240° 浑天仪表弧） */
export const EqGaugeIcon = std((m, w, props) => {
  const pivotR = Number(Math.max(1.1, m.v * 0.62).toFixed(2));
  return (
    <>
    {props.active && <path d="M 4.725 18.2 A 8.4 8.4 0 1 1 19.275 18.2 Z" fill={ACTIVE_WASH} stroke="none" />}
    <path d="M 4.725 18.2 A 8.4 8.4 0 1 1 19.275 18.2" />
    <line x1="12" y1="14.0" x2="15.818" y2="10.182" />
    <circle cx="12" cy="14.0" r={pivotR} fill="currentColor" stroke="none" />
  </>
  );
});

/** 历史回溯（History · 70° 垂直对称气口时晷，提供 16×16 compact 档） */
export const EqHistoryIcon = dual(
  (m, w, props) => (
    <>
      {props.active && <circle cx="12" cy="12" r="8.2" fill={ACTIVE_WASH} stroke="none" />}
      <path d="M 5.283 7.297 A 8.2 8.2 0 1 1 5.283 16.703" />
      <path d="M 5.283 3.9 V 7.297 H 8.68" />
      <path d="M 12 7.8 V 12 L 15.118 13.8" />
    </>
  ),
  (m, w, props) => (
    <>
      {props.active && <circle cx="8" cy="8" r="5.5" fill={ACTIVE_WASH} stroke="none" />}
      <path d="M 3.495 4.845 A 5.5 5.5 0 1 1 3.495 11.155" />
      <path d="M 3.495 2.4 V 4.845 H 5.95" />
      <path d="M 8 5.0 V 8 L 10.2 9.3" />
    </>
  )
);

/** 本地存储（Hard Drive · 梯形倾顶盘体，compact 档放大指示灯防弱化） */
export const EqHardDriveIcon = dual(
  (m, w) => {
    const led = Number(Math.max(1.3, m.h * 0.96).toFixed(2));
    const ledY = r2(16.2 - led / 2);
    return (
      <>
      <path d={EQ_PATHS.hardDrive} fill={w} />
      <line x1="2.4" y1="12.8" x2="21.6" y2="12.8" strokeWidth={m.h} />
      <rect x="6.2" y={ledY} width={led} height={led} rx={0.15} fill="currentColor" stroke="none" />
      <rect x="10.2" y={ledY} width={led} height={led} rx={0.15} fill="currentColor" stroke="none" />
    </>
    );
  },
  (m, w) => {
    const led = Number(Math.min(1.85, Math.max(1.4, m.v * 1.32)).toFixed(2));
      const ledY = r2(11.0 - led / 2);
    return (
      <>
      <path d={EQ_COMPACT_PATHS.hardDrive} fill={w} />
      <line x1="1.5" y1="8.5" x2="14.5" y2="8.5" strokeWidth={m.h} />
      <rect x="3.8" y={ledY} width={led} height={led} rx={0.15} fill="currentColor" stroke="none" />
      <rect x="7.0" y={ledY} width={led} height={led} rx={0.15} fill="currentColor" stroke="none" />
    </>
    );
  }
);

/** 更新与下载（Download · 45° 箭矢 + 平切托盘） */
export const EqDownloadIcon = std(() => (
  <>
    <line x1="12" y1="3.8" x2="12" y2="14.8" />
    <path d="M 7.8 10.6 L 12 14.8 L 16.2 10.6" />
    <path d="M 4.0 14.8 V 17.2 C 4.0 19.0, 5.0 20.0, 6.8 20.0 H 17.2 C 19.0 20.0, 20.0 19.0, 20.0 17.2 V 14.8" />
  </>
));

// =============================================================================
// 三、高频操作与信息（4 枚）
// =============================================================================

const lensStd = (m: EquaxisStrokeMetrics, w: string) => (
  <>
    <circle cx="10.5" cy="10.5" r="6.5" fill={w} />
    <line x1="15.096" y1="15.096" x2="20.4" y2="20.4" strokeWidth={r3(m.v * 1.04)} />
  </>
);

/** 全局搜索（Search · 光学偏移 (10.5, 10.5) + 45° 切交镜柄） */
export const EqSearchIcon = std(lensStd);

/** 复制内容（Copy · 叠压双笺） */
export const EqCopyIcon = std((m, w) => (
  <>
    <path d={EQ_PATHS.rectCopyFront} fill={w} />
    <path d="M 5.6 15.8 C 4.2 15.4, 3.6 14.5, 3.6 12.8 V 6.6 C 3.6 4.4, 4.6 3.4, 6.8 3.4 H 12.8 C 14.5 3.4, 15.4 4.0, 15.8 5.4" />
  </>
));

/** 分支对话（Fork · 对称三节点分叉） */
export const EqForkIcon = std((m, w) => (
  <>
    <circle cx="6.5" cy="6.2" r="2.25" fill={w} />
    <circle cx="17.5" cy="6.2" r="2.25" fill={w} />
    <circle cx="12" cy="18.0" r="2.25" fill={w} />
    <path d="M 6.5 8.45 V 10.2 C 6.5 11.9, 7.6 12.6, 9.6 12.6 H 14.4 C 16.4 12.6, 17.5 11.9, 17.5 10.2 V 8.45" />
    <line x1="12" y1="12.6" x2="12" y2="15.75" />
  </>
));

/** 元信息 / 说明（Info · Ø18 正圆 + 平切矩点） */
export const EqInfoIcon = std((m, w) => {
  const dot = Number(Math.max(1.25, m.v * 0.96).toFixed(2));
  const dotPos = r2(12 - dot / 2);
  const dotY = r2(8.0 - dot / 2);
  return (
    <>
    <circle cx="12" cy="12" r="9.0" fill={w} />
    <rect x={dotPos} y={dotY} width={dot} height={dot} rx={0.15} fill="currentColor" stroke="none" />
    <line x1="12" y1="11.0" x2="12" y2="16.8" />
  </>
  );
});

// =============================================================================
// 四、Batch 2A：设置导航补全（7 枚）
// =============================================================================

/** 浏览器（Globe · Ø18 正圆 + 单经线椭圆 + 单纬线） */
export const EqGlobeIcon = std((m, w) => (
  <>
    <circle cx="12" cy="12" r="9.0" fill={w} />
    <ellipse cx="12" cy="12" rx="3.9" ry="9.0" strokeWidth={m.d} />
    <line x1="3.0" y1="12" x2="21.0" y2="12" strokeWidth={m.h} />
  </>
));

/** 技能 / 文档（Book Open · 对称双页书卷） */
export const EqBookOpenIcon = std((m, w) => (
  <>
    <path d={EQ_PATHS.bookOpen} fill={w} />
    <line x1="12" y1="7.8" x2="12" y2="19.6" />
  </>
));

/** 连接器（Plug · 竖直平切双插脚 + 温润插头体） */
export const EqPlugIcon = std((m, w) => (
  <>
    <line x1="8.6" y1="2.8" x2="8.6" y2="8.0" />
    <line x1="15.4" y1="2.8" x2="15.4" y2="8.0" />
    <path d={EQ_PATHS.plugBody} fill={w} />
    <line x1="12" y1="17.4" x2="12" y2="21.4" />
  </>
));

/** 插件（Puzzle · 上/右外凸榫 + 底内凹半圆，提供 16×16 compact 简化版） */
export const EqPuzzleIcon = dual(
  (m, w) => <path d={EQ_PATHS.puzzle} fill={w} />,
  (m, w) => <path d={EQ_COMPACT_PATHS.puzzle} fill={w} />
);

/** 钩子 / 工作流（Workflow · 双 G2 节点 + 圆润折线相连） */
export const EqWorkflowIcon = std((m, w) => (
  <>
    <path d={EQ_PATHS.rectNodeTL} fill={w} />
    <path d={EQ_PATHS.rectNodeBR} fill={w} />
    <path d="M 6.0 9.75 V 15.3 C 6.0 17.0, 7.0 18.0, 8.7 18.0 H 14.25" />
  </>
));

/** SSH 远程 / 服务器（Server · 双层 G2 机箱，0.91× 光学减重并提供 16×16 compact 版） */
export const EqServerIcon = dual(
  (m, w) => {
    const sw = r3(m.v * 0.91);
    const led = r2(Math.max(1.2, m.h * 0.88));
    return (
      <>
        <path d={EQ_PATHS.rectServerTop} fill={w} strokeWidth={sw} />
        <path d={EQ_PATHS.rectServerBot} fill={w} strokeWidth={sw} />
        <rect x="6.2" y={r2(6.4 - led / 2)} width={led} height={led} rx={0.15} fill="currentColor" stroke="none" />
        <rect x="6.2" y={r2(17.6 - led / 2)} width={led} height={led} rx={0.15} fill="currentColor" stroke="none" />
      </>
    );
  },
  (m, w) => {
    const sw = m.v >= 1 ? Math.max(1, r3(m.v * 0.91)) : r3(m.v * 0.91);
    const led = r2(Math.min(1.18, Math.max(1, m.v * 0.88)));
    return (
      <>
        <path d={EQ_COMPACT_PATHS.rectServerTop} fill={w} strokeWidth={sw} />
        <path d={EQ_COMPACT_PATHS.rectServerBot} fill={w} strokeWidth={sw} />
        <rect x="4" y={r2(4.5 - led / 2)} width={led} height={led} rx={0.15} fill="currentColor" stroke="none" />
        <rect x="4" y={r2(11.5 - led / 2)} width={led} height={led} rx={0.15} fill="currentColor" stroke="none" />
      </>
    );
  }
);

/** 远程控制 / 移动端（Smartphone · 修长竖向 G2 机身 + 平切底杠） */
export const EqSmartphoneIcon = std((m, w) => (
  <>
    <path d={EQ_PATHS.rectPhone} fill={w} />
    <line x1="9.9" y1="18.7" x2="14.1" y2="18.7" strokeWidth={m.h} />
  </>
));

// =============================================================================
// 五、Batch 2A：消息操作（5 枚）与状态反馈（2 枚）
// =============================================================================

/** 置顶 / 收藏（Pin · 竖直平切图钉，14px 像素清晰） */
export const EqPinIcon = std((m, w) => (
  <>
    <line x1="7.4" y1="3.2" x2="16.6" y2="3.2" strokeWidth={m.h} />
    <path d={EQ_PATHS.pinBody} fill={w} />
    <line x1="12" y1="13.6" x2="12" y2="21.4" />
  </>
));

/** 编辑（Pencil · 45° 精工笔杆 + 平切笔尾） */
export const EqPencilIcon = std((m, w) => (
  <>
    <path d="M 16.8 3.6 L 20.4 7.2 L 9.2 18.4 L 4.0 20.0 L 5.6 14.8 Z" fill={w} />
    <line x1="14.4" y1="6.0" x2="18.0" y2="9.6" strokeWidth={m.d} />
  </>
));

/** 重试 / 逆时针回退（Rotate CCW · 92° 左下大开口弧 + 强化 L 箭镞，与 history 拉开轮廓区分） */
export const EqRotateCcwIcon = dual(
  (m) => {
    const boosted = r3(m.v * 1.06);
    return (
      <>
        <path d="M 4.87 8.37 A 8 8 0 1 1 8.62 19.25" strokeWidth={boosted} />
        <path d="M 4.87 3.3 V 8.37 H 9.95" strokeWidth={boosted} />
      </>
    );
  },
  (m) => {
    const boosted = r3(m.v * 1.06);
    return (
      <>
        <path d="M 3.1 5.5 A 5.5 5.5 0 1 1 5.68 12.98" strokeWidth={boosted} />
        <path d="M 3.1 2 V 5.5 H 6.6" strokeWidth={boosted} />
      </>
    );
  }
);

/** 朗读 / 音量（Volume · 平切喇叭椎体 + 双声波弧，提供 compact 档） */
export const EqVolumeIcon = dual(
  (m, w) => (
    <>
      <path d="M 3.0 9.2 H 7.2 L 12.2 5.0 V 19.0 L 7.2 14.8 H 3.0 Z" fill={w} />
      <path d="M 15.6 9.0 A 4.0 4.0 0 0 1 15.6 15.0" strokeWidth={m.d} />
      <path d="M 18.4 6.2 A 7.8 7.8 0 0 1 18.4 17.8" strokeWidth={m.d} />
    </>
  ),
  (m, w) => (
    <>
      <path d="M 2.0 6.0 H 4.8 L 8.2 3.2 V 12.8 L 4.8 10.0 H 2.0 Z" fill={w} />
      <path d="M 10.6 5.9 A 2.8 2.8 0 0 1 10.6 10.1" strokeWidth={m.d} />
      <path d="M 12.6 4.0 A 5.4 5.4 0 0 1 12.6 12.0" strokeWidth={m.d} />
    </>
  )
);

/** 发送（Send · 45° 对称纸飞机） */
export const EqSendIcon = std((m, w) => (
  <>
    <path d="M 20.6 3.4 L 14.2 20.6 L 10.6 13.4 L 3.4 9.8 Z" fill={w} />
    <line x1="20.6" y1="3.4" x2="10.6" y2="13.4" strokeWidth={m.d} />
  </>
));

/** 完成 / 已复制（Check · 45° 平切对勾，1.24× 光学加粗以保证 12px 清晰度） */
export const EqCheckIcon = std((m) => {
  const boosted = r3(m.v * 1.24);
  return (
    <path d="M 4.0 12.2 L 9.5 17.7 L 20.0 7.2" strokeWidth={boosted} />
  );
});

/** 停止（Stop · 实心 G2 圆角方块，用于停止生成/停止朗读） */
export const EqStopIcon = std(() => (
  <path d={EQ_PATHS.rectStop} fill="currentColor" stroke="none" />
));

// =============================================================================
// 六、Batch 2B：高频操作图标（13 枚，含 v0.5.1 缩放 3 枚）
// =============================================================================

const chevron = (d: string) => std((m) => <path d={d} strokeWidth={r3(m.v * 1.24)} />);

/** 新建 / 添加（Plus · 平切正十字，1.22× 光学补偿） */
export const EqPlusIcon = std((m) => (
  <>
    <line x1="12" y1="4" x2="12" y2="20" strokeWidth={r3(m.v * 1.22)} />
    <line x1="4" y1="12" x2="20" y2="12" strokeWidth={r3(m.h * 1.22)} />
  </>
));

/** 关闭 / 取消（X · 45° 平切叉号，与 plus 视觉重量一致） */
export const EqXIcon = std((m) => (
  <path d="M 6 6 L 18 18 M 18 6 L 6 18" strokeWidth={r3(m.d * 1.1)} />
));

/** 展开 / 向下折角箭头（Chevron Down · 90° 平切，1.24× 补偿 + 0.25 光学居中） */
export const EqChevronDownIcon = chevron("M 5.5 9 L 12 15.5 L 18.5 9");
/** 前进 / 向右折角箭头（Chevron Right） */
export const EqChevronRightIcon = chevron("M 9 5.5 L 15.5 12 L 9 18.5");
/** 收起 / 向上折角箭头（Chevron Up） */
export const EqChevronUpIcon = chevron("M 5.5 15 L 12 8.5 L 18.5 15");

/** 运行 / 播放（Play · 线性微圆角空心三角，光学右移居中，避免与 stop 过重） */
export const EqPlayIcon = std((m, w) => (
  <path d="M 6.75 4.4 L 19.75 12 L 6.75 19.6 Z" fill={w} />
));

/** 关闭麦克风（Mic Off · 复用 mic 轮廓 + 45° 平切斜杠断线防粘连，含 16×16 compact 版） */
export const EqMicOffIcon = dual(
  (m, w, props) => (
    <>
      {props.active && <path d={EQ_PATHS.rectMicCapsule} fill={ACTIVE_WASH} stroke="none" />}
      <path d="M 9.15 4.49 A 3.1 3.1 0 0 1 15.1 5.7 V 9.9" />
      <path d="M 5.2 10 A 6.8 6.8 0 0 0 13.3 16.68 M 17.89 13.4 A 6.8 6.8 0 0 0 18.8 10" />
      <line x1="12" y1="16.8" x2="12" y2="20.8" />
      <line x1="8.2" y1="20.8" x2="15.8" y2="20.8" strokeWidth={m.h} />
      <line x1="3.2" y1="2.4" x2="21.2" y2="20.4" strokeWidth={r3(m.d * 1.04)} />
    </>
  ),
  (m, w, props) => (
    <>
      {props.active && <path d="M 6 3.5 A 2 2 0 0 1 10 3.5 V 6.5 A 2 2 0 0 1 6 6.5 Z" fill={ACTIVE_WASH} stroke="none" />}
      <path d="M 6.34 2.38 A 2 2 0 0 1 10 3.5 V 5.4" />
      <path d="M 3 6.5 A 5 5 0 0 0 8.61 11.46 M 12.64 8.37 A 5 5 0 0 0 13 6.5" />
      <line x1="8" y1="11.5" x2="8" y2="14.5" />
      <line x1="5.5" y1="14.5" x2="10.5" y2="14.5" strokeWidth={m.h} />
      <line x1="2.2" y1="1.5" x2="14.4" y2="13.7" strokeWidth={r3(m.d * 1.04)} />
    </>
  )
);

/** 静音 / 关闭朗读（Volume X · 复用 volume 喇叭椎体 + 右侧平切 ×，含 16×16 compact 版） */
export const EqVolumeXIcon = dual(
  (m, w) => (
    <>
      <path d="M 3.0 9.2 H 7.2 L 12.2 5.0 V 19.0 L 7.2 14.8 H 3.0 Z" fill={w} />
      <path d="M 15.4 9.2 L 21.0 14.8 M 21.0 9.2 L 15.4 14.8" strokeWidth={r3(m.d * 1.04)} />
    </>
  ),
  (m, w) => (
    <>
      <path d="M 2.0 6.0 H 4.8 L 8.2 3.2 V 12.8 L 4.8 10.0 H 2.0 Z" fill={w} />
      <path d="M 10.4 6.2 L 14.0 9.8 M 14.0 6.2 L 10.4 9.8" strokeWidth={r3(m.v * 0.96)} />
    </>
  )
);

/** 更多操作（More Horizontal · 三枚平切微圆方点，水平居中） */
export const EqMoreHorizontalIcon = std((m) => {
  const d = r2(Math.min(3.9, m.v * 1.85));
  const y = r2(12 - d / 2);
  return (
    <>
      {[5, 12, 19].map((cx) => (
        <rect key={cx} x={r2(cx - d / 2)} y={y} width={d} height={d} rx={0.3} fill="currentColor" stroke="none" />
      ))}
    </>
  );
});

/** 删除（Trash · 梯形桶身 + 平切盖檐 + 双竖纹，含 16×16 compact 版） */
export const EqTrashIcon = dual(
  (m, w) => (
    <>
      <path d="M 9 6.2 V 4.2 A 1.4 1.4 0 0 1 10.4 2.8 H 13.6 A 1.4 1.4 0 0 1 15 4.2 V 6.2" />
      <line x1="3.4" y1="6.2" x2="20.6" y2="6.2" strokeWidth={m.h} />
      <path d="M 5.4 6.2 L 6.4 18.8 C 6.5 20 7.3 20.8 8.5 20.8 H 15.5 C 16.7 20.8 17.5 20 17.6 18.8 L 18.6 6.2" fill={w} />
      <path d="M 9.8 10 V 17 M 14.2 10 V 17" strokeWidth={m.d} />
    </>
  ),
  (m, w) => (
    <>
      <path d="M 5.5 4.5 V 2 H 10.5 V 4.5" />
      <line x1="2" y1="4.5" x2="14" y2="4.5" strokeWidth={m.h} />
      <path d="M 3.5 4.5 L 4.3 13 C 4.4 13.9 5 14.5 5.9 14.5 H 10.1 C 11 14.5 11.6 13.9 11.7 13 L 12.5 4.5" fill={w} />
      <path d="M 6.5 7.2 V 11.8 M 9.5 7.2 V 11.8" strokeWidth={m.d} />
    </>
  )
);

const zoom = (
  stdInner: (m: EquaxisStrokeMetrics) => React.ReactNode,
  cmpInner: (m: EquaxisStrokeMetrics) => React.ReactNode
) =>
  dual(
    (m, w) => <>{lensStd(m, w)}{stdInner(m)}</>,
    (m, w) => (
      <>
        <circle cx="6.5" cy="6.5" r="5" fill={w} />
        <line x1="10.036" y1="10.036" x2="14.2" y2="14.2" strokeWidth={r3(m.v * 1.04)} />
        {cmpInner(m)}
      </>
    )
  );

/** 放大（Zoom In · 同源放大镜 + 平切加号，含 16×16 compact 版） */
export const EqZoomInIcon = zoom(
  (m) => (
    <>
      <line x1="10.5" y1="7.5" x2="10.5" y2="13.5" />
      <line x1="7.5" y1="10.5" x2="13.5" y2="10.5" strokeWidth={m.h} />
    </>
  ),
  (m) => (
    <>
      <line x1="6.5" y1="4" x2="6.5" y2="9" />
      <line x1="4" y1="6.5" x2="9" y2="6.5" strokeWidth={m.h} />
    </>
  )
);

/** 缩小（Zoom Out · 同源放大镜 + 平切减号，含 16×16 compact 版） */
export const EqZoomOutIcon = zoom(
  (m) => <line x1="7.5" y1="10.5" x2="13.5" y2="10.5" strokeWidth={m.h} />,
  (m) => <line x1="4" y1="6.5" x2="9" y2="6.5" strokeWidth={m.h} />
);

/** 重置缩放（Zoom Reset · 同源放大镜 + 平切微圆方点，含 16×16 compact 版） */
export const EqZoomResetIcon = zoom(
  (m) => {
    const d = r2(2.1 + m.v * 0.6);
    const p = r3(10.5 - d / 2);
    return <rect x={p} y={p} width={d} height={d} rx={0.3} fill="currentColor" stroke="none" />;
  },
  (m) => {
    const d = r2(1.5 + m.v * 0.72);
    const p = r3(6.5 - d / 2);
    return <rect x={p} y={p} width={d} height={d} rx={0.2} fill="currentColor" stroke="none" />;
  }
);

// =============================================================================
// 七、Batch 3A：高频入口与菜单（8 枚，全部提供 16×16 compact 专版）
// =============================================================================

const B3A_ARCHIVE_LID = g2RectPath(2.4, 3.8, 19.2, 4.8, 1.4, 0.6);
const B3A_ARCHIVE_LID_C = g2RectPath(1.5, 2.5, 13.0, 3.0, 0.9, 0.6);
const B3A_EXT_WASH = g2RectPath(3.4, 5.6, 15.0, 15.0, 2.6, 0.6);
const B3A_EXT_WASH_C = g2RectPath(2.5, 3.5, 10.0, 10.0, 1.8, 0.6);

/** 刷新（Refresh CW · 严格 C2 中心对称双弧顺时针循环，旋转中心锁定 (12,12)/(8,8) 零抖动） */
export const EqRefreshCwIcon = dual(
  (m) => {
    const sw = r3(m.v * 1.02);
    return (
      <>
        <path d="M 4.392 9.528 A 8 8 0 0 1 18.784 7.761" strokeWidth={sw} />
        <path d="M 18.784 3.561 V 7.761 H 14.584" strokeWidth={sw} />
        <path d="M 19.608 14.472 A 8 8 0 0 1 5.216 16.239" strokeWidth={sw} />
        <path d="M 5.216 20.439 V 16.239 H 9.416" strokeWidth={sw} />
      </>
    );
  },
  (m) => {
    const sw = r3(m.v * 1.02);
    return (
      <>
        <path d="M 2.856 6.329 A 5.408 5.408 0 0 1 12.5 5" strokeWidth={sw} />
        <path d="M 12.5 2 V 5 H 9.5" strokeWidth={sw} />
        <path d="M 13.144 9.671 A 5.408 5.408 0 0 1 3.5 11" strokeWidth={sw} />
        <path d="M 3.5 14 V 11 H 6.5" strokeWidth={sw} />
      </>
    );
  }
);

/** 打开目录（Folder Open · 承袭书函侧脚肩线 + 前倾翻盖，含 16×16 compact 版） */
export const EqFolderOpenIcon = dual(
  (m, w) => (
    <>
      <path d="M 2.6 17.6 V 6.6 C 2.6 5.0, 3.6 4.2, 5.4 4.2 H 8.8 C 9.45 4.2, 10.0 4.45, 10.45 4.9 L 12.15 6.6 H 17.6 C 19.1 6.6, 20.0 7.4, 20.0 8.9 V 10.0" />
      <path
        d="M 4.1 19.8 C 2.9 19.8, 2.2 18.9, 2.5 17.7 L 4.3 11.4 C 4.6 10.4, 5.3 10.0, 6.4 10.0 H 20.0 C 21.2 10.0, 21.9 10.8, 21.6 12.0 L 19.9 18.3 C 19.6 19.3, 18.9 19.8, 17.8 19.8 Z"
        fill={w}
      />
    </>
  ),
  (m, w) => (
    <>
      <path d="M 1.5 12.0 V 4.0 C 1.5 3.1, 2.1 2.5, 3.1 2.5 H 5.6 C 6.1 2.5, 6.5 2.7, 6.8 3.0 L 8.0 4.5 H 11.9 C 12.9 4.5, 13.5 5.1, 13.5 6.0 V 6.5" />
      <path
        d="M 2.7 13.5 C 1.8 13.5, 1.3 12.9, 1.6 12.0 L 2.8 7.6 C 3.0 6.9, 3.5 6.5, 4.3 6.5 H 13.3 C 14.2 6.5, 14.7 7.1, 14.4 8.0 L 13.2 12.4 C 13.0 13.1, 12.5 13.5, 11.7 13.5 Z"
        fill={w}
      />
    </>
  )
);

/** 外部打开（External Link · 右上破角温润方框 + 45° 平切出射箭头，含 16×16 compact 版） */
export const EqExternalLinkIcon = dual(
  (m, _w, props) => (
    <>
      {props.active && <path d={B3A_EXT_WASH} fill={ACTIVE_WASH} stroke="none" />}
      <path d="M 18.4 12.0 V 17.8 C 18.4 19.6, 17.4 20.6, 15.6 20.6 H 6.2 C 4.4 20.6, 3.4 19.6, 3.4 17.8 V 8.4 C 3.4 6.6, 4.4 5.6, 6.2 5.6 H 12.0" />
      <path d="M 14.2 3.4 H 20.6 V 9.8" />
      <line x1="20.6" y1="3.4" x2="11.4" y2="12.6" strokeWidth={r3(m.d * 1.04)} />
    </>
  ),
  (m, _w, props) => (
    <>
      {props.active && <path d={B3A_EXT_WASH_C} fill={ACTIVE_WASH} stroke="none" />}
      <path d="M 12.5 7.8 V 11.7 C 12.5 12.9, 11.9 13.5, 10.7 13.5 H 4.3 C 3.1 13.5, 2.5 12.9, 2.5 11.7 V 5.3 C 2.5 4.1, 3.1 3.5, 4.3 3.5 H 8.2" />
      <path d="M 9.5 2.5 H 13.5 V 6.5" />
      <line x1="13.5" y1="2.5" x2="7.8" y2="8.2" strokeWidth={r3(m.d * 1.04)} />
    </>
  )
);

/** Git 分支（Git Branch · 左侧主干双节点 + 右上分叉汇入，与对称三岔 fork 拉开区分） */
export const EqGitBranchIcon = dual(
  (m, w) => (
    <>
      <circle cx="6.6" cy="6.0" r="2.3" fill={w} />
      <circle cx="6.6" cy="18.0" r="2.3" fill={w} />
      <circle cx="17.4" cy="6.0" r="2.3" fill={w} />
      <line x1="6.6" y1="8.3" x2="6.6" y2="15.7" />
      <path d="M 17.4 8.3 V 9.2 C 17.4 11.8, 15.6 12.8, 12.2 12.8 C 8.6 12.8, 6.6 13.7, 6.6 15.7" />
    </>
  ),
  (m, w) => (
    <>
      <circle cx="4.5" cy="3.8" r="1.75" fill={w} />
      <circle cx="4.5" cy="12.2" r="1.75" fill={w} />
      <circle cx="11.5" cy="3.8" r="1.75" fill={w} />
      <line x1="4.5" y1="5.55" x2="4.5" y2="10.45" />
      <path d="M 11.5 5.55 V 6.2 C 11.5 8.1, 10.1 8.8, 7.8 8.8 C 5.6 8.8, 4.5 9.5, 4.5 10.45" />
    </>
  )
);

/** 代码文件（File Code · 复用 diff 折角文档外廓 + 居中平切 <> 尖括号，含 16×16 compact 版） */
export const EqFileCodeIcon = dual(
  (m, w) => (
    <>
      <path d={EQ_PATHS.fileDiff} fill={w} />
      <path d={EQ_PATHS.fileDiffFold} strokeWidth={m.h} />
      <path d="M 9.8 11.6 L 7.4 14.0 L 9.8 16.4" strokeWidth={m.d} />
      <path d="M 14.2 11.6 L 16.6 14.0 L 14.2 16.4" strokeWidth={m.d} />
    </>
  ),
  (m, w) => (
    <>
      <path d={EQ_COMPACT_PATHS.fileDiff} fill={w} />
      <path d={EQ_COMPACT_PATHS.fileDiffFold} strokeWidth={m.h} />
      <path d="M 6.5 7.5 L 4.5 9.5 L 6.5 11.5" />
      <path d="M 9.5 7.5 L 11.5 9.5 L 9.5 11.5" />
    </>
  )
);

/** 归档（Archive · G2 平切盒盖 + 温润箱体 + 居中拉槽，含 16×16 compact 版） */
export const EqArchiveIcon = dual(
  (m, w) => (
    <>
      <path d={B3A_ARCHIVE_LID} />
      <path d="M 4.2 8.6 V 17.6 C 4.2 19.2, 5.2 20.2, 6.8 20.2 H 17.2 C 18.8 20.2, 19.8 19.2, 19.8 17.6 V 8.6" fill={w} />
      <line x1="9.6" y1="13.4" x2="14.4" y2="13.4" strokeWidth={m.h} />
    </>
  ),
  (m, w) => (
    <>
      <path d={B3A_ARCHIVE_LID_C} />
      <path d="M 2.5 5.5 V 11.9 C 2.5 12.9, 3.1 13.5, 4.1 13.5 H 11.9 C 12.9 13.5, 13.5 12.9, 13.5 11.9 V 5.5" fill={w} />
      <line x1="6.0" y1="9.5" x2="10.0" y2="9.5" strokeWidth={m.h} />
    </>
  )
);

/** 取消置顶（Pin Off · 复用 pin 轮廓 + 与 mic-off 同源的 45° 平切斜杠断线防粘连，含 16×16 compact 版） */
export const EqPinOffIcon = dual(
  (m, _w, props) => (
    <>
      {props.active && <path d={EQ_PATHS.pinBody} fill={ACTIVE_WASH} stroke="none" />}
      <line x1="7.4" y1="3.2" x2="16.6" y2="3.2" strokeWidth={m.h} />
      <path d="M 9.2 5.6 V 3.2 H 14.8 V 9.4 C 14.8 10.9, 15.9 12.1, 17.2 13.0" />
      <path d="M 8.4 10.9 C 7.7 12.0, 6.8 12.9, 5.8 13.6 H 12.0" />
      <line x1="12" y1="13.6" x2="12" y2="21.4" />
      <line x1="3.2" y1="2.4" x2="21.2" y2="20.4" strokeWidth={r3(m.d * 1.04)} />
    </>
  ),
  (m, _w, props) => (
    <>
      {props.active && (
        <path d="M 6.0 2.5 V 6.2 C 6.0 7.4, 4.9 8.5, 3.6 9.5 H 12.4 C 11.1 8.5, 10.0 7.4, 10.0 6.2 V 2.5 Z" fill={ACTIVE_WASH} stroke="none" />
      )}
      <line x1="4.8" y1="2.5" x2="11.2" y2="2.5" strokeWidth={m.h} />
      <path d="M 6.0 3.8 V 2.5 H 10.0 V 6.2 C 10.0 7.2, 10.8 8.0, 11.8 8.6" />
      <path d="M 5.4 7.3 C 4.8 8.0, 4.2 8.6, 3.6 9.5 H 8.0" />
      <line x1="8.0" y1="9.5" x2="8.0" y2="14.2" />
      <line x1="2.2" y1="1.5" x2="14.4" y2="13.7" strokeWidth={r3(m.d * 1.04)} />
    </>
  )
);

/** 左右分屏（Split Horizontal · 双侧开放中口括框 + 居中贯通平切隔线，含 16×16 compact 版） */
export const EqSplitHorizontalIcon = dual(
  (m, w) => (
    <>
      <path d="M 8.6 5.0 H 5.2 C 3.5 5.0, 2.6 5.9, 2.6 7.6 V 16.4 C 2.6 18.1, 3.5 19.0, 5.2 19.0 H 8.6" fill={w} />
      <path d="M 15.4 5.0 H 18.8 C 20.5 5.0, 21.4 5.9, 21.4 7.6 V 16.4 C 21.4 18.1, 20.5 19.0, 18.8 19.0 H 15.4" fill={w} />
      <line x1="12" y1="3.0" x2="12" y2="21.0" strokeWidth={m.v} />
    </>
  ),
  (m, w) => (
    <>
      <path d="M 5.5 3.5 H 3.1 C 2.1 3.5, 1.5 4.1, 1.5 5.1 V 10.9 C 1.5 11.9, 2.1 12.5, 3.1 12.5 H 5.5" fill={w} />
      <path d="M 10.5 3.5 H 12.9 C 13.9 3.5, 14.5 4.1, 14.5 5.1 V 10.9 C 14.5 11.9, 13.9 12.5, 12.9 12.5 H 10.5" fill={w} />
      <line x1="8" y1="1.5" x2="8" y2="14.5" strokeWidth={m.v} />
    </>
  )
);

// =============================================================================
// 八、Batch 3B：文件、Git 与窗口控制（8 枚，全部提供 16×16 compact 专版）
// =============================================================================

const B3B_LOCK_BODY = g2RectPath(4.2, 10.8, 15.6, 10.4, 2.4, 0.6);
const B3B_LOCK_BODY_C = g2RectPath(2.5, 7.5, 11.0, 7.0, 1.6, 0.6);
const B3B_EYE = "M 2.2 12 C 4.8 6.8, 8.2 4.8, 12 4.8 C 15.8 4.8, 19.2 6.8, 21.8 12 C 19.2 17.2, 15.8 19.2, 12 19.2 C 8.2 19.2, 4.8 17.2, 2.2 12 Z";
const B3B_EYE_C = "M 1.5 8 C 3.3 4.5, 5.5 3.5, 8 3.5 C 10.5 3.5, 12.7 4.5, 14.5 8 C 12.7 11.5, 10.5 12.5, 8 12.5 C 5.5 12.5, 3.3 11.5, 1.5 8 Z";

/** 文本文档（File Text · 复用 diff/file-code 折角文档外廓，compact 档精简为两行 .5 对齐不等长横线） */
export const EqFileTextIcon = dual(
  (m, w) => (
    <>
      <path d={EQ_PATHS.fileDiff} fill={w} />
      <path d={EQ_PATHS.fileDiffFold} strokeWidth={m.h} />
      <line x1="7.8" y1="9.8" x2="12.4" y2="9.8" strokeWidth={m.h} />
      <line x1="7.8" y1="13.4" x2="16.2" y2="13.4" strokeWidth={m.h} />
      <line x1="7.8" y1="17.0" x2="14.4" y2="17.0" strokeWidth={m.h} />
    </>
  ),
  (m, w) => (
    <>
      <path d={EQ_COMPACT_PATHS.fileDiff} fill={w} />
      <path d={EQ_COMPACT_PATHS.fileDiffFold} strokeWidth={m.h} />
      <line x1="5.0" y1="7.5" x2="11.0" y2="7.5" strokeWidth={m.h} />
      <line x1="5.0" y1="10.5" x2="9.0" y2="10.5" strokeWidth={m.h} />
    </>
  )
);

const diagPair = (stdHeads: string, cmpHeads: string) =>
  dual(
    (m) => {
      const sw = r3(m.v * 1.04);
      return (
        <>
          <path d={stdHeads} strokeWidth={sw} />
          <path d="M 20 4 L 14 10 M 4 20 L 10 14" strokeWidth={sw} />
        </>
      );
    },
    (m) => {
      const sw = r3(m.v * 1.04);
      return (
        <>
          <path d={cmpHeads} strokeWidth={sw} />
          <path d="M 13.5 2.5 L 9.5 6.5 M 2.5 13.5 L 6.5 9.5" strokeWidth={sw} />
        </>
      );
    }
  );

/** 最大化（Maximize 2 · 与 minimize-2 共享 45° 对角线与 C2 中心，向外平切箭头） */
export const EqMaximize2Icon = diagPair(
  "M 14 4 H 20 V 10 M 10 20 H 4 V 14",
  "M 9.5 2.5 H 13.5 V 6.5 M 6.5 13.5 H 2.5 V 9.5"
);

/** 还原 / 最小化（Minimize 2 · 与 maximize-2 共享 45° 对角线与 C2 中心，向内平切箭头） */
export const EqMinimize2Icon = diagPair(
  "M 14 4 V 10 H 20 M 10 20 V 14 H 4",
  "M 9.5 2.5 V 6.5 H 13.5 M 6.5 13.5 V 9.5 H 2.5"
);

/** 显示 / 查看（Eye · 温润对称杏眼外廓 + 居中圆瞳，含 16×16 compact 版） */
export const EqEyeIcon = dual(
  (m, w) => (
    <>
      <path d={B3B_EYE} fill={w} />
      <circle cx="12" cy="12" r="3.0" />
    </>
  ),
  (m, w) => (
    <>
      <path d={B3B_EYE_C} fill={w} />
      <circle cx="8" cy="8" r="2.1" />
    </>
  )
);

/** 隐藏（Eye Off · 复用 eye 精确 Bézier 断线轮廓 + 45° 平切对角斜杠，双侧法向净距 ≥ 2.1 / 1.5px） */
export const EqEyeOffIcon = dual(
  (m, _w, props) => (
    <>
      {props.active && <path d={B3B_EYE} fill={ACTIVE_WASH} stroke="none" />}
      <path d="M 8.44 5.47 C 9.58 5.01, 10.77 4.8, 12 4.8 C 15.8 4.8, 19.2 6.8, 21.8 12 C 20.96 13.68, 20.04 15.02, 19.05 16.08" />
      <path d="M 15.56 18.53 C 14.42 18.99, 13.23 19.2, 12 19.2 C 8.2 19.2, 4.8 17.2, 2.2 12 C 3.04 10.32, 3.96 8.98, 4.95 7.92" />
      <path d="M 12 9 A 3 3 0 0 1 15 12 M 12 15 A 3 3 0 0 1 9 12" />
      <line x1="3.2" y1="3.2" x2="20.8" y2="20.8" strokeWidth={r3(m.d * 1.04)} />
    </>
  ),
  (m, _w, props) => (
    <>
      {props.active && <path d={B3B_EYE_C} fill={ACTIVE_WASH} stroke="none" />}
      <path d="M 5.91 3.79 C 6.58 3.58, 7.28 3.5, 8 3.5 C 10.5 3.5, 12.7 4.5, 14.5 8 C 13.94 9.09, 13.34 9.94, 12.71 10.59" />
      <path d="M 10.09 12.21 C 9.42 12.42, 8.72 12.5, 8 12.5 C 5.5 12.5, 3.3 11.5, 1.5 8 C 2.06 6.91, 2.66 6.06, 3.29 5.41" />
      <path d="M 8 5.9 A 2.1 2.1 0 0 1 10.1 8 M 8 10.1 A 2.1 2.1 0 0 1 5.9 8" />
      <line x1="2.0" y1="2.0" x2="14.0" y2="14.0" strokeWidth={r3(m.d * 1.04)} />
    </>
  )
);

/** 锁定 / 只读（Lock · G2 锁体 + 充裕负空间圆拱锁梁 + 平切锁孔竖槽，含 16×16 compact 版） */
export const EqLockIcon = dual(
  (m, w) => (
    <>
      <path d="M 7.8 10.8 V 7.2 A 4.2 4.2 0 0 1 16.2 7.2 V 10.8" />
      <path d={B3B_LOCK_BODY} fill={w} />
      <line x1="12" y1="14.4" x2="12" y2="17.4" />
    </>
  ),
  (m, w) => (
    <>
      <path d="M 5.0 7.5 V 4.8 A 3.0 3.0 0 0 1 11.0 4.8 V 7.5" />
      <path d={B3B_LOCK_BODY_C} fill={w} />
      <line x1="8" y1="9.8" x2="8" y2="12.2" />
    </>
  )
);

/** 拉取请求（Git Pull Request · 与 git-branch 共用 r=2.3/1.75 节点与左主干，右上折入箭镞） */
export const EqGitPullRequestIcon = dual(
  (m, w) => (
    <>
      <circle cx="6.6" cy="6.0" r="2.3" fill={w} />
      <circle cx="6.6" cy="18.0" r="2.3" fill={w} />
      <circle cx="17.4" cy="18.0" r="2.3" fill={w} />
      <line x1="6.6" y1="8.3" x2="6.6" y2="15.7" />
      <path d="M 17.4 15.7 V 8.8 C 17.4 7.0, 16.4 6.0, 14.6 6.0 H 12.0" />
      <path d="M 14.2 3.8 L 12.0 6.0 L 14.2 8.2" />
    </>
  ),
  (m, w) => (
    <>
      <circle cx="4.5" cy="3.8" r="1.75" fill={w} />
      <circle cx="4.5" cy="12.2" r="1.75" fill={w} />
      <circle cx="11.5" cy="12.2" r="1.75" fill={w} />
      <line x1="4.5" y1="5.55" x2="4.5" y2="10.45" />
      <path d="M 11.5 10.45 V 5.6 C 11.5 4.4, 10.9 3.8, 9.7 3.8 H 8.2" />
      <path d="M 9.8 2.2 L 8.2 3.8 L 9.8 5.4" />
    </>
  )
);

/** 合并分支（Git Merge · 与 git-branch 共用节点直径，双节点 + 贯通主干 + 平滑弯弧汇入右下） */
export const EqGitMergeIcon = dual(
  (m, w) => (
    <>
      <circle cx="6.6" cy="6.0" r="2.3" fill={w} />
      <circle cx="17.4" cy="18.0" r="2.3" fill={w} />
      <line x1="6.6" y1="8.3" x2="6.6" y2="20.4" />
      <path d="M 6.6 8.3 C 6.6 14.6, 9.8 18.0, 15.1 18.0" />
    </>
  ),
  (m, w) => (
    <>
      <circle cx="4.5" cy="3.8" r="1.75" fill={w} />
      <circle cx="11.5" cy="12.2" r="1.75" fill={w} />
      <line x1="4.5" y1="5.55" x2="4.5" y2="14.0" />
      <path d="M 4.5 5.55 C 4.5 10.0, 6.5 12.2, 9.75 12.2" />
    </>
  )
);

// =============================================================================
// 九、单一事实源清单与统一 <EqIcon /> 调用入口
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
  "folder-minus": EqFolderMinusIcon,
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
  info: EqInfoIcon,
  globe: EqGlobeIcon,
  "book-open": EqBookOpenIcon,
  plug: EqPlugIcon,
  puzzle: EqPuzzleIcon,
  workflow: EqWorkflowIcon,
  server: EqServerIcon,
  smartphone: EqSmartphoneIcon,
  pin: EqPinIcon,
  pencil: EqPencilIcon,
  "rotate-ccw": EqRotateCcwIcon,
  volume: EqVolumeIcon,
  send: EqSendIcon,
  check: EqCheckIcon,
  stop: EqStopIcon,
  plus: EqPlusIcon,
  x: EqXIcon,
  "chevron-down": EqChevronDownIcon,
  "chevron-right": EqChevronRightIcon,
  "chevron-up": EqChevronUpIcon,
  play: EqPlayIcon,
  "mic-off": EqMicOffIcon,
  "volume-x": EqVolumeXIcon,
  "more-horizontal": EqMoreHorizontalIcon,
  trash: EqTrashIcon,
  "zoom-in": EqZoomInIcon,
  "zoom-out": EqZoomOutIcon,
  "zoom-reset": EqZoomResetIcon,
  "refresh-cw": EqRefreshCwIcon,
  "folder-open": EqFolderOpenIcon,
  "external-link": EqExternalLinkIcon,
  "git-branch": EqGitBranchIcon,
  "file-code": EqFileCodeIcon,
  archive: EqArchiveIcon,
  "pin-off": EqPinOffIcon,
  "split-horizontal": EqSplitHorizontalIcon,
  "file-text": EqFileTextIcon,
  "maximize-2": EqMaximize2Icon,
  "minimize-2": EqMinimize2Icon,
  eye: EqEyeIcon,
  "eye-off": EqEyeOffIcon,
  lock: EqLockIcon,
  "git-pull-request": EqGitPullRequestIcon,
  "git-merge": EqGitMergeIcon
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

/** 全部 72 枚图标单一事实源清单（Batch 1 28 + 2A 14 + 2B 14 + 3A 8 + 3B 8，供印张自检、图鉴与资产打包复用） */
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
  { id: "folder-minus", name: "EqFolderMinusIcon", label: "移除项目", category: "workspace", keyline: "20×16", hasCompact: false, component: EqFolderMinusIcon },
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
  { id: "info", name: "EqInfoIcon", label: "元信息", category: "action", keyline: "Ø18", hasCompact: false, component: EqInfoIcon },
  { id: "globe", name: "EqGlobeIcon", label: "浏览器", category: "settings", keyline: "Ø18", hasCompact: false, component: EqGlobeIcon },
  { id: "book-open", name: "EqBookOpenIcon", label: "技能文档", category: "settings", keyline: "20×16", hasCompact: false, component: EqBookOpenIcon },
  { id: "plug", name: "EqPlugIcon", label: "连接器", category: "settings", keyline: "16×20", hasCompact: false, component: EqPlugIcon },
  { id: "puzzle", name: "EqPuzzleIcon", label: "插件扩展", category: "settings", keyline: "16×16", hasCompact: true, component: EqPuzzleIcon },
  { id: "workflow", name: "EqWorkflowIcon", label: "钩子流程", category: "settings", keyline: "18×18", hasCompact: false, component: EqWorkflowIcon },
  { id: "server", name: "EqServerIcon", label: "远程服务", category: "settings", keyline: "18×18", hasCompact: true, component: EqServerIcon },
  { id: "smartphone", name: "EqSmartphoneIcon", label: "远程控制", category: "settings", keyline: "12×20", hasCompact: false, component: EqSmartphoneIcon },
  { id: "pin", name: "EqPinIcon", label: "置顶消息", category: "action", keyline: "14×18", hasCompact: false, component: EqPinIcon },
  { id: "pencil", name: "EqPencilIcon", label: "编辑内容", category: "action", keyline: "16×16", hasCompact: false, component: EqPencilIcon },
  { id: "rotate-ccw", name: "EqRotateCcwIcon", label: "重试回退", category: "action", keyline: "Ø20", hasCompact: true, component: EqRotateCcwIcon },
  { id: "volume", name: "EqVolumeIcon", label: "语音朗读", category: "action", keyline: "16×14", hasCompact: true, component: EqVolumeIcon },
  { id: "send", name: "EqSendIcon", label: "发送消息", category: "action", keyline: "17×17", hasCompact: false, component: EqSendIcon },
  { id: "check", name: "EqCheckIcon", label: "完成确认", category: "action", keyline: "16×12", hasCompact: false, component: EqCheckIcon },
  { id: "stop", name: "EqStopIcon", label: "停止操作", category: "action", keyline: "14×14", hasCompact: false, component: EqStopIcon },
  { id: "plus", name: "EqPlusIcon", label: "新建添加", category: "action", keyline: "16×16", hasCompact: false, component: EqPlusIcon },
  { id: "x", name: "EqXIcon", label: "关闭取消", category: "action", keyline: "12×12", hasCompact: false, component: EqXIcon },
  { id: "chevron-down", name: "EqChevronDownIcon", label: "向下展开", category: "action", keyline: "13×6.5", hasCompact: false, component: EqChevronDownIcon },
  { id: "chevron-right", name: "EqChevronRightIcon", label: "向右展开", category: "action", keyline: "6.5×13", hasCompact: false, component: EqChevronRightIcon },
  { id: "chevron-up", name: "EqChevronUpIcon", label: "向上收起", category: "action", keyline: "13×6.5", hasCompact: false, component: EqChevronUpIcon },
  { id: "play", name: "EqPlayIcon", label: "运行播放", category: "action", keyline: "13×15", hasCompact: false, component: EqPlayIcon },
  { id: "mic-off", name: "EqMicOffIcon", label: "关闭麦克风", category: "action", keyline: "16×20", hasCompact: true, component: EqMicOffIcon },
  { id: "volume-x", name: "EqVolumeXIcon", label: "静音关闭", category: "action", keyline: "18×14", hasCompact: true, component: EqVolumeXIcon },
  { id: "more-horizontal", name: "EqMoreHorizontalIcon", label: "更多操作", category: "action", keyline: "17×3", hasCompact: false, component: EqMoreHorizontalIcon },
  { id: "trash", name: "EqTrashIcon", label: "删除", category: "action", keyline: "17×18", hasCompact: true, component: EqTrashIcon },
  { id: "zoom-in", name: "EqZoomInIcon", label: "放大", category: "action", keyline: "Ø20", hasCompact: true, component: EqZoomInIcon },
  { id: "zoom-out", name: "EqZoomOutIcon", label: "缩小", category: "action", keyline: "Ø20", hasCompact: true, component: EqZoomOutIcon },
  { id: "zoom-reset", name: "EqZoomResetIcon", label: "重置缩放", category: "action", keyline: "Ø20", hasCompact: true, component: EqZoomResetIcon },
  { id: "refresh-cw", name: "EqRefreshCwIcon", label: "刷新同步", category: "action", keyline: "Ø20", hasCompact: true, component: EqRefreshCwIcon },
  { id: "folder-open", name: "EqFolderOpenIcon", label: "打开目录", category: "workspace", keyline: "20×16", hasCompact: true, component: EqFolderOpenIcon },
  { id: "external-link", name: "EqExternalLinkIcon", label: "外部打开", category: "action", keyline: "18×18", hasCompact: true, component: EqExternalLinkIcon },
  { id: "git-branch", name: "EqGitBranchIcon", label: "代码分支", category: "workspace", keyline: "16×18", hasCompact: true, component: EqGitBranchIcon },
  { id: "file-code", name: "EqFileCodeIcon", label: "代码文件", category: "workspace", keyline: "16×20", hasCompact: true, component: EqFileCodeIcon },
  { id: "archive", name: "EqArchiveIcon", label: "归档", category: "action", keyline: "20×16", hasCompact: true, component: EqArchiveIcon },
  { id: "pin-off", name: "EqPinOffIcon", label: "取消置顶", category: "action", keyline: "14×18", hasCompact: true, component: EqPinOffIcon },
  { id: "split-horizontal", name: "EqSplitHorizontalIcon", label: "左右分屏", category: "workspace", keyline: "18×18", hasCompact: true, component: EqSplitHorizontalIcon },
  { id: "file-text", name: "EqFileTextIcon", label: "文本文档", category: "workspace", keyline: "16×20", hasCompact: true, component: EqFileTextIcon },
  { id: "maximize-2", name: "EqMaximize2Icon", label: "最大化", category: "action", keyline: "16×16", hasCompact: true, component: EqMaximize2Icon },
  { id: "minimize-2", name: "EqMinimize2Icon", label: "还原窗口", category: "action", keyline: "16×16", hasCompact: true, component: EqMinimize2Icon },
  { id: "eye", name: "EqEyeIcon", label: "显示查看", category: "action", keyline: "20×14", hasCompact: true, component: EqEyeIcon },
  { id: "eye-off", name: "EqEyeOffIcon", label: "隐藏内容", category: "action", keyline: "20×18", hasCompact: true, component: EqEyeOffIcon },
  { id: "lock", name: "EqLockIcon", label: "锁定只读", category: "action", keyline: "16×18", hasCompact: true, component: EqLockIcon },
  { id: "git-pull-request", name: "EqGitPullRequestIcon", label: "拉取请求", category: "workspace", keyline: "16×18", hasCompact: true, component: EqGitPullRequestIcon },
  { id: "git-merge", name: "EqGitMergeIcon", label: "合并分支", category: "workspace", keyline: "16×18", hasCompact: true, component: EqGitMergeIcon }
] as const;
