/** 设置面板与系统配置图标（19 枚） */
import { EQ_COMPACT_PATHS, EQ_PATHS } from "./geometry";
import { ACTIVE_WASH, dual, r2, r3, std } from "./IconBase";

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
