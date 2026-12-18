/** 显隐与锁定状态图标（3 枚） */
import { g2RectPath } from "./geometry";
import { ACTIVE_WASH, dual, r3 } from "./IconBase";

const B3B_LOCK_BODY = g2RectPath(4.2, 10.8, 15.6, 10.4, 2.4, 0.6);
const B3B_LOCK_BODY_C = g2RectPath(2.5, 7.5, 11.0, 7.0, 1.6, 0.6);
const B3B_EYE = "M 2.2 12 C 4.8 6.8, 8.2 4.8, 12 4.8 C 15.8 4.8, 19.2 6.8, 21.8 12 C 19.2 17.2, 15.8 19.2, 12 19.2 C 8.2 19.2, 4.8 17.2, 2.2 12 Z";
const B3B_EYE_C = "M 1.5 8 C 3.3 4.5, 5.5 3.5, 8 3.5 C 10.5 3.5, 12.7 4.5, 14.5 8 C 12.7 11.5, 10.5 12.5, 8 12.5 C 5.5 12.5, 3.3 11.5, 1.5 8 Z";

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

/**
 * 隐藏（Eye Off · 复用 eye 精确 Bézier 断线轮廓 + 45° 平切对角斜杠）：
 * - 标准档（24×24）：保留 90° 瞳孔残弧；中心线法向间距 2.1（外廓）/ 2.12（瞳孔），
 *   24px regular 扣除描边半宽后实际边到边净距约 1.107px（外廓）/ 0.889px（瞳孔）。
 * - 紧凑档（16×16，≤18px 自动启用）：省略小尺寸易糊的瞳孔残弧并将外廓中心线间距扩至 1.85，
 *   扣除描边半宽后实际边到边净距为 0.692px（12px）/ 0.807px（14px）/ 1.048px（16px）/ 1.179px（18px）。
 */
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
      <path d="M 6.3 3.68 C 6.85 3.55, 7.42 3.5, 8 3.5 C 10.5 3.5, 12.7 4.5, 14.5 8 C 14.01 8.95, 13.49 9.72, 12.95 10.33" />
      <path d="M 9.7 12.32 C 9.15 12.45, 8.58 12.5, 8 12.5 C 5.5 12.5, 3.3 11.5, 1.5 8 C 1.99 7.05, 2.51 6.28, 3.05 5.67" />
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
