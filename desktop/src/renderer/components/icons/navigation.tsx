/** 核心导航与产品级功能图标（7 枚） */
import { EQ_COMPACT_PATHS, EQ_PATHS } from "./geometry";
import { dual, r2, r3, std } from "./IconBase";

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
