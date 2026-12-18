/**
 * Equaxis 图标几何引擎：
 * - 标准画布 24×24，描边中心线约束在 20×20 活区（Regular 1.50 外沿距画布边界 ≥ 1.25px，
 *   Bold 2.25 外沿 ≥ 0.875px，无裁切）；紧凑光学档（compact）使用 16×16 像素对齐网格（.5 中心线）。
 * - 矩形类外框（g2RectPath / g2OpenRectBRPath / g2FileDocPath）通过精确微分几何解算 κ(0) = 0
 *   且 κ(1) = 1/r 的三次贝塞尔过渡段；书函、檐铃、玉圭护盾、对话气泡、盘体为手调三次贝塞尔，
 *   花轮为极坐标二次贝塞尔。
 * - 四套 Keyline 辅助几何框（Ø20 圆、18×18 方、20×16 矩、16×20 矩）面积误差 ≤ ±1.5%
 *   （衡量几何模数，不等同于实际落墨像素面积；极疏开放图形 code / observability 另施加光学加粗补偿）。
 * - 紧凑档线宽经 1× DPI 标定：16px regular (1.08) 与 24×24 regular (1.00) 视觉粗细基本一致，
 *   14px medium (1.09) 与 24×24 medium (1.02) 基本一致，消除同排轻重断层。
 */

export type EquaxisIconWeight = "thin" | "light" | "regular" | "medium" | "semibold" | "bold";
export type EquaxisIconOptical = "standard" | "compact";

export interface EquaxisStrokeMetrics {
  /** 竖笔与主轮廓线宽 */
  v: number;
  /** 横笔线宽（补偿水平线显粗的视觉错觉） */
  h: number;
  /** 次级斜笔线宽（补偿对角线视觉膨胀） */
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

/** 16×16 紧凑光学档线宽表（按 1× DPI 物理像素与 24×24 标准档对齐） */
export const COMPACT_WEIGHT_SCALE: Record<EquaxisIconWeight, number> = {
  thin: 0.8,
  light: 0.95,
  regular: 1.08,
  medium: 1.25,
  semibold: 1.45,
  bold: 1.65
};

export function resolveStrokeMetrics(weight: EquaxisIconWeight = "regular"): EquaxisStrokeMetrics {
  const v = EQUAXIS_WEIGHT_SCALE[weight] ?? EQUAXIS_WEIGHT_SCALE.regular;
  return {
    v,
    h: Number((v * 0.92).toFixed(3)),
    d: Number((v * 0.9).toFixed(3))
  };
}

/**
 * 解析 16×16 紧凑光学档（compact）线宽：
 * 当主线宽 ≥ 1.0 时横笔下限锁在 1.0，避免在 1× DPI 普通屏被压成亚像素灰线。
 */
export function resolveCompactStrokeMetrics(
  weight: EquaxisIconWeight = "regular"
): EquaxisStrokeMetrics {
  const v = COMPACT_WEIGHT_SCALE[weight] ?? COMPACT_WEIGHT_SCALE.regular;
  const rawH = Number((v * 0.94).toFixed(3));
  return {
    v,
    h: v >= 1.0 ? Math.max(1.0, rawH) : rawH,
    d: Number((v * 0.92).toFixed(3))
  };
}

/**
 * 根据目标渲染像素尺寸统一推导推荐的光学档位与字重（调用方显式传参优先）：
 * - ≤ 14px：compact + medium（1× DPI 下约 1.09px 实描边）
 * - 15–18px：compact + regular（1× DPI 下约 1.08px 实描边，锐利且不过重）
 * - ≥ 19px：standard + regular
 */
export function resolveIconPresentation(
  size?: number,
  weight?: EquaxisIconWeight,
  optical?: EquaxisIconOptical
): { weight: EquaxisIconWeight; optical: EquaxisIconOptical } {
  if (typeof size !== "number" || !Number.isFinite(size)) {
    return { weight: weight ?? "regular", optical: optical ?? "standard" };
  }
  const autoOptical: EquaxisIconOptical = size <= 18 ? "compact" : "standard";
  const autoWeight: EquaxisIconWeight = size <= 14 ? "medium" : "regular";
  return {
    weight: weight ?? autoWeight,
    optical: optical ?? autoOptical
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

/** 生成四角精确 G2 连续曲率的闭合矩形路径（默认 smoothing = 0.60） */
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

/** 生成右下角主动断开、其余三角保持精确 G2 连续曲率的开放矩形路径 */
export function g2OpenRectBRPath(
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  stopBottomX: number,
  stopRightY: number,
  s = 0.6
): string {
  const k = solveExactG2Corner(r, s, Math.min(w, h) / 2);
  const x1 = x + w;
  const y1 = y + h;
  const { p, a, b, c, d, r: rr } = k;
  const ab = a + b;
  const abc = ab + c;
  return [
    `M ${fmt(stopBottomX)} ${fmt(y1)}`,
    `L ${fmt(x + p)} ${fmt(y1)}`,
    `C ${fmt(x + (p - a))} ${fmt(y1)}, ${fmt(x + (p - ab))} ${fmt(y1)}, ${fmt(x + (p - abc))} ${fmt(y1 - d)}`,
    `A ${fmt(rr)} ${fmt(rr)} 0 0 1 ${fmt(x + d)} ${fmt(y1 - (p - abc))}`,
    `C ${fmt(x)} ${fmt(y1 - (p - ab))}, ${fmt(x)} ${fmt(y1 - (p - a))}, ${fmt(x)} ${fmt(y1 - p)}`,
    `L ${fmt(x)} ${fmt(y + p)}`,
    `C ${fmt(x)} ${fmt(y + (p - a))}, ${fmt(x)} ${fmt(y + (p - ab))}, ${fmt(x + d)} ${fmt(y + (p - abc))}`,
    `A ${fmt(rr)} ${fmt(rr)} 0 0 1 ${fmt(x + (p - abc))} ${fmt(y + d)}`,
    `C ${fmt(x + (p - ab))} ${fmt(y)}, ${fmt(x + (p - a))} ${fmt(y)}, ${fmt(x + p)} ${fmt(y)}`,
    `L ${fmt(x1 - p)} ${fmt(y)}`,
    `C ${fmt(x1 - (p - a))} ${fmt(y)}, ${fmt(x1 - (p - ab))} ${fmt(y)}, ${fmt(x1 - (p - abc))} ${fmt(y + d)}`,
    `A ${fmt(rr)} ${fmt(rr)} 0 0 1 ${fmt(x1 - d)} ${fmt(y + (p - abc))}`,
    `C ${fmt(x1)} ${fmt(y + (p - ab))}, ${fmt(x1)} ${fmt(y + (p - a))}, ${fmt(x1)} ${fmt(y + p)}`,
    `L ${fmt(x1)} ${fmt(stopRightY)}`
  ].join(" ");
}

/** 生成右上 45° 折角、其余三角精确 G2 连续曲率的竖向文档路径（用于 FileDiff） */
export function g2FileDocPath(
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fold: number,
  s = 0.6
): string {
  const k = solveExactG2Corner(r, s, Math.min(w - fold, h - fold) / 2);
  const x1 = x + w;
  const y1 = y + h;
  const { p, a, b, c, d, r: rr } = k;
  const ab = a + b;
  const abc = ab + c;
  return [
    `M ${fmt(x1 - fold)} ${fmt(y)}`,
    `L ${fmt(x1)} ${fmt(y + fold)}`,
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

/** 极坐标生成严格 n 等分中心旋转对称的温润花轮路径（二次贝塞尔齿顶/齿谷） */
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

/** 生成精确尖顶正六边形闭合路径（用于蜂群三联蜂巢） */
function hexCellPath(cx: number, cy: number, r: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const a = (i * Math.PI) / 3 - Math.PI / 2;
    pts.push(`${fmt(cx + r * Math.cos(a))} ${fmt(cy + r * Math.sin(a))}`);
  }
  return `M ${pts[0]} L ${pts.slice(1).join(" L ")} Z`;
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

const SWARM_R = 4.65;
const SWARM_DX = SWARM_R * Math.sqrt(3) * 0.5;
const SWARM_DY = SWARM_R * 1.5;
const SWARM_TOP_Y = 8.45;

/** 预计算的常用静态路径（避免每次渲染重复三角函数求解） */
export const EQ_PATHS = {
  rectH20x16: g2RectPath(2.0, 4.0, 20.0, 16.0, 3.0, 0.6),
  rectH20x14: g2RectPath(2.0, 5.0, 20.0, 14.0, 2.8, 0.6),
  rectH20x13: g2RectPath(2.0, 4.0, 20.0, 13.0, 2.8, 0.6),
  rectS18: g2RectPath(3.0, 3.0, 18.0, 18.0, 3.0, 0.6),
  rectS13: g2RectPath(5.5, 5.5, 13.0, 13.0, 2.4, 0.6),
  rectCpuCore: g2RectPath(9.2, 9.2, 5.6, 5.6, 1.1, 0.6),
  rectMicCapsule: g2RectPath(8.9, 2.6, 6.2, 10.4, 3.1, 0.0),
  rectCopyFront: g2RectPath(8.6, 8.2, 11.8, 12.6, 2.4, 0.6),
  /** 应用预览右下破角 G2 视窗（与 terminal 剪影彻底拉开） */
  previewOpen: g2OpenRectBRPath(2.0, 4.0, 20.0, 16.0, 3.0, 11.8, 11.2, 0.6),
  /** 代码变更竖向折角文档（16×20 竖矩，与 terminal 剪影与计算器 ± 彻底区分） */
  fileDiff: g2FileDocPath(4.2, 2.4, 15.6, 19.2, 2.4, 5.0, 0.6),
  fileDiffFold: "M 14.8 2.4 V 7.4 H 19.8",
  /** 蜂群协作三联共边蜂巢（告别立方体与 fork 三圆点撞脸） */
  swarmHexTop: hexCellPath(12, SWARM_TOP_Y, SWARM_R),
  swarmHexBL: hexCellPath(12 - SWARM_DX, SWARM_TOP_Y + SWARM_DY, SWARM_R),
  swarmHexBR: hexCellPath(12 + SWARM_DX, SWARM_TOP_Y + SWARM_DY, SWARM_R),
  gear6: radialGearPath(12, 12, 6, 8.8, 6.65, 0.175, 0.17, 0.38),
  /** 书函目录（手调三次贝塞尔，借鉴《营造法式》对称侧脚 Δx≈0.26/6.8 ≈ 2.18°） */
  folder:
    "M 2.35 7.4 C 2.43 5.1, 3.45 4.2, 5.4 4.2 H 8.8 C 9.45 4.2, 10.0 4.45, 10.45 4.9 L 12.15 6.6 H 18.6 C 20.55 6.6, 21.6 7.5, 21.74 9.8 L 22.0 16.6 C 22.08 18.7, 21.0 19.8, 18.9 19.8 H 5.1 C 3.0 19.8, 1.92 18.7, 2.0 16.6 Z",
  /** 新建目录开口轮廓（右下角自然留出平切气口让位给加号） */
  folderOpen:
    "M 12.2 19.8 H 5.1 C 3.0 19.8, 1.92 18.7, 2.0 16.6 L 2.35 7.4 C 2.43 5.1, 3.45 4.2, 5.4 4.2 H 8.8 C 9.45 4.2, 10.0 4.45, 10.45 4.9 L 12.15 6.6 H 18.6 C 20.55 6.6, 21.6 7.5, 21.74 9.8 L 21.81 11.6",
  /** 檐铃（手调三次贝塞尔，借鉴《营造法式》举折微凹悬链弧，顶部 r=4.5 半圆拱） */
  bell:
    "M 7.5 7.9 A 4.5 4.5 0 0 1 16.5 7.9 C 16.5 11.7, 17.6 14.1, 19.6 15.8 H 4.4 C 6.4 14.1, 7.5 11.7, 7.5 7.9 Z",
  /** 玉圭护盾（手调三次贝塞尔，底尖过冲至 y=21.6） */
  shield:
    "M 12 2.4 C 14.5 3.65, 17.2 4.4, 19.6 4.7 V 10.5 C 19.6 15.4, 16.7 19.2, 12 21.6 C 7.3 19.2, 4.4 15.4, 4.4 10.5 V 4.7 C 6.8 4.4, 9.5 3.65, 12 2.4 Z",
  /** 素笺对话气泡（手调三次贝塞尔外廓 + 底部 45° 左尾，无回折） */
  chat:
    "M 2.4 6.8 C 2.4 4.5, 3.6 3.4, 6.0 3.4 H 18.0 C 20.4 3.4, 21.6 4.5, 21.6 6.8 V 13.8 C 21.6 16.1, 20.4 17.2, 18.0 17.2 H 9.8 L 6.2 20.8 V 17.2 H 6.0 C 3.6 17.2, 2.4 16.1, 2.4 13.8 Z",
  /** 主四芒星（轻微左下光学偏移以平衡右上辅星） */
  sparklesMain: fourPointStarPath(10.4, 13.0, 7.4, 0.085),
  /** 存储盘体（手调三次贝塞尔等腰梯形倾顶 + 圆润底托） */
  hardDrive:
    "M 2.4 12.8 L 5.8 6.0 C 6.2 5.2, 6.9 4.8, 7.8 4.8 H 16.2 C 17.1 4.8, 17.8 5.2, 18.2 6.0 L 21.6 12.8 V 16.8 C 21.6 18.6, 20.6 19.6, 18.8 19.6 H 5.2 C 3.4 19.6, 2.4 18.6, 2.4 16.8 Z",
  /** Batch 2A：书卷（手调对称双页三次贝塞尔） */
  bookOpen:
    "M 12 7.8 C 12 5.9, 10.2 4.8, 7.8 4.8 H 3.8 C 3.0 4.8, 2.4 5.4, 2.4 6.2 V 16.4 C 2.4 17.2, 3.0 17.8, 3.8 17.8 H 8.2 C 10.4 17.8, 12 18.6, 12 19.6 C 12 18.6, 13.6 17.8, 15.8 17.8 H 20.2 C 21.0 17.8, 21.6 17.2, 21.6 16.4 V 6.2 C 21.6 5.4, 21.0 4.8, 20.2 4.8 H 16.2 C 13.8 4.8, 12 5.9, 12 7.8 Z",
  /** Batch 2A：插头主体（平切顶肩 + 温润 U 底） */
  plugBody:
    "M 5.4 8.0 H 18.6 V 11.4 C 18.6 14.9, 15.7 17.4, 12.0 17.4 C 8.3 17.4, 5.4 14.9, 5.4 11.4 Z",
  /** Batch 2A：单块拼图（上/右外凸榫 + 底内凹半圆，外直边对齐 16px .5 像素中心） */
  puzzle:
    "M 5.75 6.75 H 8.5 A 2.15 2.15 0 1 1 12.5 6.75 H 15.25 C 16.35 6.75, 17.25 7.65, 17.25 8.75 V 11.5 A 2.15 2.15 0 1 1 17.25 15.5 V 18.25 C 17.25 19.35, 16.35 20.25, 15.25 20.25 H 12.7 A 2.25 2.25 0 0 0 8.3 20.25 H 5.75 C 4.65 20.25, 3.75 19.35, 3.75 18.25 V 8.75 C 3.75 7.65, 4.65 6.75, 5.75 6.75 Z",
  /** Batch 2A：工作流节点与双层服务器、移动端、停止块（复用精确 g2RectPath） */
  rectNodeTL: g2RectPath(2.25, 2.25, 7.5, 7.5, 1.8, 0.6),
  rectNodeBR: g2RectPath(14.25, 14.25, 7.5, 7.5, 1.8, 0.6),
  rectServerTop: g2RectPath(3.2, 3.0, 17.6, 6.8, 1.8, 0.6),
  rectServerBot: g2RectPath(3.2, 14.2, 17.6, 6.8, 1.8, 0.6),
  rectPhone: g2RectPath(6.2, 2.1, 11.6, 19.8, 2.4, 0.6),
  rectStop: g2RectPath(5.0, 5.0, 14.0, 14.0, 2.4, 0.6),
  /** Batch 2A：竖直图钉身（微凹收腰） */
  pinBody:
    "M 9.2 3.2 V 9.4 C 9.2 11.2, 7.6 12.6, 5.8 13.6 H 18.2 C 16.4 12.6, 14.8 11.2, 14.8 9.4 V 3.2 Z"
} as const;

const SWARM_CR = 3.15;
const SWARM_CDX = SWARM_CR * Math.sqrt(3) * 0.5;
const SWARM_CDY = SWARM_CR * 1.5;
const SWARM_CTOP_Y = 5.65;

/** 16×16 紧凑光学档专用路径（.5 半像素中心线对齐，针对 12–16px 1× DPI 屏简化） */
export const EQ_COMPACT_PATHS = {
  rectS13: g2RectPath(1.5, 1.5, 13.0, 13.0, 2.2, 0.6),
  rectH13x9: g2RectPath(1.5, 3.5, 13.0, 9.0, 2.0, 0.6),
  rectH13x11: g2RectPath(1.5, 2.5, 13.0, 11.0, 2.0, 0.6),
  rectCpu9: g2RectPath(3.5, 3.5, 9.0, 9.0, 1.6, 0.6),
  previewOpen: g2OpenRectBRPath(1.5, 2.5, 13.0, 11.0, 2.0, 7.6, 7.0, 0.6),
  fileDiff: g2FileDocPath(2.5, 1.5, 11.0, 13.0, 1.6, 3.0, 0.6),
  fileDiffFold: "M 10.5 1.5 V 4.5 H 13.5",
  swarmHexTop: hexCellPath(8, SWARM_CTOP_Y, SWARM_CR),
  swarmHexBL: hexCellPath(8 - SWARM_CDX, SWARM_CTOP_Y + SWARM_CDY, SWARM_CR),
  swarmHexBR: hexCellPath(8 + SWARM_CDX, SWARM_CTOP_Y + SWARM_CDY, SWARM_CR),
  hardDrive:
    "M 1.5 8.5 L 3.8 4.0 C 4.1 3.4, 4.6 3.0, 5.4 3.0 H 10.6 C 11.4 3.0, 11.9 3.4, 12.2 4.0 L 14.5 8.5 V 11.4 C 14.5 12.6, 13.8 13.5, 12.5 13.5 H 3.5 C 2.2 13.5, 1.5 12.6, 1.5 11.4 Z",
  rectServerTop: g2RectPath(2.5, 2.5, 11.0, 4.0, 1.1, 0.6),
  rectServerBot: g2RectPath(2.5, 9.5, 11.0, 4.0, 1.1, 0.6),
  puzzle:
    "M 2.7 4.5 H 4.8 A 1.9 1.9 0 1 1 8.2 4.5 H 10.3 A 1.2 1.2 0 0 1 11.5 5.7 V 7.8 A 1.9 1.9 0 1 1 11.5 11.2 V 13.3 A 1.2 1.2 0 0 1 10.3 14.5 H 8.5 A 2 2 0 0 0 4.5 14.5 H 2.7 A 1.2 1.2 0 0 1 1.5 13.3 V 5.7 A 1.2 1.2 0 0 1 2.7 4.5 Z"
} as const;
