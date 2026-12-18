/** 工作区面板与窗口控制图标（5 枚） */
import { EQ_COMPACT_PATHS, EQ_PATHS } from "./geometry";
import { ACTIVE_WASH, dual, r3 } from "./IconBase";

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
