/**
 * Equaxis 科学图标几何引擎（24×24 画布，20×20 光学活区）：
 * - 严格基于 DESIGN_SYSTEM.md 与 EquaxisMark A6 视觉基因（外柔 G2 连续曲率、内平切端点）。
 * - 所有圆角通过精确微分几何解算 κ(0) = 0 且 κ(1) = 1/r 的三次贝塞尔过渡段，消除 G1 折痕。
 * - 全套 6 档字重均内置水平-垂直错觉补偿（sw_h = 0.92 × sw_v，次级斜笔 sw_d = 0.90 × sw_v）。
 */

export type EquaxisIconWeight = "thin" | "light" | "regular" | "medium" | "semibold" | "bold";

export interface EquaxisStrokeMetrics {
  /** 竖笔与主轮廓线宽 */
  v: number;
  /** 横笔线宽（0.92× 补偿水平线显粗的视觉错觉） */
  h: number;
  /** 次级斜笔线宽（0.90× 补偿对角线视觉膨胀） */
  d: number;
}

const fmt = (n: number): string => String(Number(n.toFixed(3)));

export const EQUAXIS_WEIGHT_SCALE: Record<EquaxisIconWeight, number> = {
  thin: 1.0,
  light: 1.25,
  regular: 1.5,
  medium: 1.75,
  semibold: 2.0,
  bold: 2.25
};

export function resolveStrokeMetrics(weight: EquaxisIconWeight = "regular"): EquaxisStrokeMetrics {
  const v = EQUAXIS_WEIGHT_SCALE[weight] ?? EQUAXIS_WEIGHT_SCALE.regular;
  return {
    v,
    h: Number((v * 0.92).toFixed(3)),
    d: Number((v * 0.9).toFixed(3))
  };
}

interface G2CornerParams {
  r: number;
  s: number;
  p: number;
  a: number;
  b: number;
  c: number;
  d: number;
}

/**
 * 求解单个 90° 转角的精确 G2 连续曲率三次贝塞尔参数：
 * 起点三点共线保证 κ(0) = 0；终点由 κ(1) = (2/3)·(b·d)/L23³ = 1/r 反解 b，
 * 确保直边 → 过渡段 → 圆弧全程曲率连续无跳变。
 */
export function solveExactG2Corner(r: number, s: number, maxP: number): G2CornerParams {
  if (s <= 0.001 || r <= 0.01) {
    const cr = Math.min(r, maxP);
    return { r: cr, s: 0, p: cr, a: 0, b: 0, c: 0, d: 0 };
  }
  const alpha = (Math.PI / 4) * s;
  const beta = (Math.PI / 2) * (1 - s);
  const l23 = r * Math.tan(alpha / 2);
  const circular = Math.sin(beta / 2) * r * Math.SQRT2;
  const c = l23 * Math.cos(alpha);
  const d = l23 * Math.sin(alpha);
  const b = (1.5 * Math.pow(l23, 3)) / (r * d);
  const a = 1.6 * b;
  const rawP = a + b + c + d + circular;
  if (rawP > maxP) {
    const scale = maxP / rawP;
    return {
      r: r * scale,
      s,
      p: maxP,
      a: a * scale,
      b: b * scale,
      c: c * scale,
      d: d * scale
    };
  }
  return { r, s, p: rawP, a, b, c, d };
}

/** 生成四角严格 G2 连续曲率的闭合矩形路径（默认 smoothing = 0.60） */
export function g2RectPath(
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  s = 0.6
): string {
  const k = solveExactG2Corner(r, s, Math.min(w, h) / 2);
  const x1 = x + w;
  const y1 = y + h;
  if (k.s === 0) {
    const rr = k.r;
    return [
      `M ${fmt(x + rr)} ${fmt(y)}`,
      `H ${fmt(x1 - rr)} A ${fmt(rr)} ${fmt(rr)} 0 0 1 ${fmt(x1)} ${fmt(y + rr)}`,
      `V ${fmt(y1 - rr)} A ${fmt(rr)} ${fmt(rr)} 0 0 1 ${fmt(x1 - rr)} ${fmt(y1)}`,
      `H ${fmt(x + rr)} A ${fmt(rr)} ${fmt(rr)} 0 0 1 ${fmt(x)} ${fmt(y1 - rr)}`,
      `V ${fmt(y + rr)} A ${fmt(rr)} ${fmt(rr)} 0 0 1 ${fmt(x + rr)} ${fmt(y)} Z`
    ].join(" ");
  }
  const { p, a, b, c, d, r: rr } = k;
  const ab = a + b;
  const abc = ab + c;
  return [
    `M ${fmt(x1 - p)} ${fmt(y)}`,
    `C ${fmt(x1 - (p - a))} ${fmt(y)}, ${fmt(x1 - (p - ab))} ${fmt(y)}, ${fmt(x1 - (p - abc))} ${fmt(y + d)}`,
    `A ${fmt(rr)} ${fmt(rr)} 0 0 1 ${fmt(x1 - d)} ${fmt(y + (p - abc))}`,
    `C ${fmt(x1)} ${fmt(y + (p - ab))}, ${fmt(x1)} ${fmt(y + (p - a))}, ${fmt(x1)} ${fmt(y + p)}`,
    `L ${fmt(x1)} ${fmt(y1 - p)}`,
    `C ${fmt(x1)} ${fmt(y1 - (p - a))}, ${fmt(x1)} ${fmt(y1 - (p - ab))}, ${fmt(x1 - d)} ${fmt(y1 - (p - abc))}`,
    `A ${fmt(rr)} ${fmt(rr)} 0 0 1 ${fmt(x1 - (p - abc))} ${fmt(y1 - d)}`,
    `C ${fmt(x1 - (p - ab))} ${fmt(y1)}, ${fmt(x1 - (p - a))} ${fmt(y1)}, ${fmt(x1 - p)} ${fmt(y1)}`,
    `L ${fmt(x + p)} ${fmt(y1)}`,
    `C ${fmt(x + (p - a))} ${fmt(y1)}, ${fmt(x + (p - ab))} ${fmt(y1)}, ${fmt(x + (p - abc))} ${fmt(y1 - d)}`,
    `A ${fmt(rr)} ${fmt(rr)} 0 0 1 ${fmt(x + d)} ${fmt(y1 - (p - abc))}`,
    `C ${fmt(x)} ${fmt(y1 - (p - ab))}, ${fmt(x)} ${fmt(y1 - (p - a))}, ${fmt(x)} ${fmt(y1 - p)}`,
    `L ${fmt(x)} ${fmt(y + p)}`,
    `C ${fmt(x)} ${fmt(y + (p - a))}, ${fmt(x)} ${fmt(y + (p - ab))}, ${fmt(x + d)} ${fmt(y + (p - abc))}`,
    `A ${fmt(rr)} ${fmt(rr)} 0 0 1 ${fmt(x + (p - abc))} ${fmt(y + d)}`,
    `C ${fmt(x + (p - ab))} ${fmt(y)}, ${fmt(x + (p - a))} ${fmt(y)}, ${fmt(x + p)} ${fmt(y)} Z`
  ].join(" ");
}

/** 极坐标生成严格 n 等分中心旋转对称的温润花轮路径 */
export function radialGearPath(
  cx: number,
  cy: number,
  teeth: number,
  rOut: number,
  rIn: number,
  toothHalfRad = 0.175,
  valleyHalfRad = 0.17,
  crownBulge = 0.42
): string {
  const pt = (r: number, a: number) =>
    `${fmt(cx + r * Math.cos(a))} ${fmt(cy + r * Math.sin(a))}`;
  const segs: string[] = [];
  for (let i = 0; i < teeth; i += 1) {
    const aMid = (i * 2 * Math.PI) / teeth - Math.PI / 2;
    const aNext = ((i + 1) * 2 * Math.PI) / teeth - Math.PI / 2;
    const aVal = (aMid + aNext) / 2;
    segs.push(i === 0 ? `M ${pt(rOut, aMid - toothHalfRad)}` : `L ${pt(rOut, aMid - toothHalfRad)}`);
    segs.push(`Q ${pt(rOut + crownBulge, aMid)} ${pt(rOut, aMid + toothHalfRad)}`);
    segs.push(`L ${pt(rIn, aVal - valleyHalfRad)}`);
    segs.push(`Q ${pt(rIn - crownBulge * 0.52, aVal)} ${pt(rIn, aVal + valleyHalfRad)}`);
  }
  return `${segs.join(" ")} Z`;
}

/** 极坐标生成精确四芒星（内凹三次贝塞尔，4 等分镜像对称） */
function fourPointStarPath(cx: number, cy: number, r: number, pull = 0.095): string {
  const k = r * pull;
  const c = r * 0.68;
  return [
    `M ${fmt(cx)} ${fmt(cy - r)}`,
    `C ${fmt(cx + k)} ${fmt(cy - r + c)}, ${fmt(cx + r - c)} ${fmt(cy - k)}, ${fmt(cx + r)} ${fmt(cy)}`,
    `C ${fmt(cx + r - c)} ${fmt(cy + k)}, ${fmt(cx + k)} ${fmt(cy + r - c)}, ${fmt(cx)} ${fmt(cy + r)}`,
    `C ${fmt(cx - k)} ${fmt(cy + r - c)}, ${fmt(cx - r + c)} ${fmt(cy + k)}, ${fmt(cx - r)} ${fmt(cy)}`,
    `C ${fmt(cx - r + c)} ${fmt(cy - k)}, ${fmt(cx - k)} ${fmt(cy - r + c)}, ${fmt(cx)} ${fmt(cy - r)} Z`
  ].join(" ");
}

/** 预计算的常用精确静态路径（避免每次渲染重复三角函数求解） */
export const EQ_PATHS = {
  rectH20x16: g2RectPath(2.0, 4.0, 20.0, 16.0, 3.0, 0.6),
  rectH20x14: g2RectPath(2.0, 5.0, 20.0, 14.0, 2.8, 0.6),
  rectH20x13: g2RectPath(2.0, 4.0, 20.0, 13.0, 2.8, 0.6),
  rectS18: g2RectPath(3.0, 3.0, 18.0, 18.0, 3.0, 0.6),
  rectS13: g2RectPath(5.5, 5.5, 13.0, 13.0, 2.4, 0.6),
  rectCpuCore: g2RectPath(9.2, 9.2, 5.6, 5.6, 1.1, 0.6),
  rectMicCapsule: g2RectPath(8.9, 2.6, 6.2, 10.4, 3.1, 0.0),
  rectCopyFront: g2RectPath(8.6, 8.2, 11.8, 12.6, 2.4, 0.6),
  gear6: radialGearPath(12, 12, 6, 8.8, 6.65, 0.175, 0.17, 0.38),
  /** 书函目录（20×16 横矩，借鉴《营造法式》对称侧脚 Δx≈0.26/6.8 ≈ 2.18°） */
  folder:
    "M 2.35 7.4 C 2.43 5.1, 3.45 4.2, 5.4 4.2 H 8.8 C 9.45 4.2, 10.0 4.45, 10.45 4.9 L 12.15 6.6 H 18.6 C 20.55 6.6, 21.6 7.5, 21.74 9.8 L 22.0 16.6 C 22.08 18.7, 21.0 19.8, 18.9 19.8 H 5.1 C 3.0 19.8, 1.92 18.7, 2.0 16.6 Z",
  /** 新建目录开口轮廓（右下角自然留出平切气口让位给加号） */
  folderOpen:
    "M 12.2 19.8 H 5.1 C 3.0 19.8, 1.92 18.7, 2.0 16.6 L 2.35 7.4 C 2.43 5.1, 3.45 4.2, 5.4 4.2 H 8.8 C 9.45 4.2, 10.0 4.45, 10.45 4.9 L 12.15 6.6 H 18.6 C 20.55 6.6, 21.6 7.5, 21.74 9.8 L 21.81 11.6",
  /** 檐铃（借鉴《营造法式》举折微凹悬链弧，顶部 r=4.5 半圆拱，底缘平切收稳） */
  bell:
    "M 7.5 7.9 A 4.5 4.5 0 0 1 16.5 7.9 C 16.5 11.7, 17.6 14.1, 19.6 15.8 H 4.4 C 6.4 14.1, 7.5 11.7, 7.5 7.9 Z",
  /** 玉圭护盾（16×20 竖矩，底尖过冲至 y=21.6） */
  shield:
    "M 12 2.4 C 14.5 3.65, 17.2 4.4, 19.6 4.7 V 10.5 C 19.6 15.4, 16.7 19.2, 12 21.6 C 7.3 19.2, 4.4 15.4, 4.4 10.5 V 4.7 C 6.8 4.4, 9.5 3.65, 12 2.4 Z",
  /** 素笺对话气泡（G2 外廓 + 底部 45° 克制左尾，严格无回折） */
  chat:
    "M 2.4 6.8 C 2.4 4.5, 3.6 3.4, 6.0 3.4 H 18.0 C 20.4 3.4, 21.6 4.5, 21.6 6.8 V 13.8 C 21.6 16.1, 20.4 17.2, 18.0 17.2 H 9.8 L 6.2 20.8 V 17.2 H 6.0 C 3.6 17.2, 2.4 16.1, 2.4 13.8 Z",
  /** 主四芒星（轻微左下光学偏移以平衡右上辅星） */
  sparklesMain: fourPointStarPath(10.4, 13.0, 7.4, 0.085),
  /** 蜂群正六边形（外接圆 r=9.2） */
  hexagon:
    "M 12 2.8 L 19.967 7.4 V 16.6 L 12 21.2 L 4.033 16.6 V 7.4 Z",
  /** 存储盘体（等腰梯形倾顶 + G2 底托） */
  hardDrive:
    "M 2.4 12.8 L 5.8 6.0 C 6.2 5.2, 6.9 4.8, 7.8 4.8 H 16.2 C 17.1 4.8, 17.8 5.2, 18.2 6.0 L 21.6 12.8 V 16.8 C 21.6 18.6, 20.6 19.6, 18.8 19.6 H 5.2 C 3.4 19.6, 2.4 18.6, 2.4 16.8 Z"
} as const;
