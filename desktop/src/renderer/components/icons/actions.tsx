/** 通用操作、媒体、缩放与方向图标（26 枚） */
import type React from "react";
import { EQ_PATHS, type EquaxisStrokeMetrics, g2RectPath } from "./geometry";
import { ACTIVE_WASH, dual, r2, r3, std } from "./IconBase";

const lensStd = (m: EquaxisStrokeMetrics, w: string) => (
  <>
    <circle cx="10.5" cy="10.5" r="6.5" fill={w} />
    <line x1="15.096" y1="15.096" x2="20.4" y2="20.4" strokeWidth={r3(m.v * 1.04)} />
  </>
);
const chevron = (d: string) => std((m) => <path d={d} strokeWidth={r3(m.v * 1.24)} />);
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
const B3A_EXT_WASH = g2RectPath(3.4, 5.6, 15.0, 15.0, 2.6, 0.6);
const B3A_EXT_WASH_C = g2RectPath(2.5, 3.5, 10.0, 10.0, 1.8, 0.6);

/** 全局搜索（Search · 光学偏移 (10.5, 10.5) + 45° 切交镜柄） */
export const EqSearchIcon = std(lensStd);

/** 复制内容（Copy · 叠压双笺） */
export const EqCopyIcon = std((m, w) => (
  <>
    <path d={EQ_PATHS.rectCopyFront} fill={w} />
    <path d="M 5.6 15.8 C 4.2 15.4, 3.6 14.5, 3.6 12.8 V 6.6 C 3.6 4.4, 4.6 3.4, 6.8 3.4 H 12.8 C 14.5 3.4, 15.4 4.0, 15.8 5.4" />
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

/** 置顶 / 收藏（Pin · 竖直平切图钉，14px 像素清晰） */
export const EqPinIcon = std((m, w) => (
  <>
    <line x1="7.4" y1="3.2" x2="16.6" y2="3.2" strokeWidth={m.h} />
    <path d={EQ_PATHS.pinBody} fill={w} />
    <line x1="12" y1="13.6" x2="12" y2="21.4" />
  </>
));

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
