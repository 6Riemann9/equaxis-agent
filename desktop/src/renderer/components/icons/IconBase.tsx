/**
 * Equaxis 图标通用渲染基座：统一 SVG 画布属性、平切端点、激活态主题洗色与 std/dual 光学档位工厂。
 */
import React from "react";
import {
  type EquaxisIconOptical,
  type EquaxisIconWeight,
  type EquaxisStrokeMetrics,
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

export const ACTIVE_WASH = "var(--accent-soft, color-mix(in srgb, var(--accent-primary) 12%, transparent))";
const ACTIVE_STYLE: React.CSSProperties = { color: "var(--accent-primary)" };
const wash = (active?: boolean): string => (active ? ACTIVE_WASH : "none");

type IconBody = (m: EquaxisStrokeMetrics, w: string, props: EquaxisIconProps) => React.ReactNode;
export const r2 = (n: number): number => Number(n.toFixed(2));
export const r3 = (n: number): number => Number(n.toFixed(3));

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

export const std = (body: IconBody): React.FC<EquaxisIconProps> => (p) => {
  const m = resolveStrokeMetrics(resolveIconPresentation(p.size, p.weight, p.optical).weight);
  return <EqSvg p={p} sw={m.v}>{body(m, wash(p.active), p)}</EqSvg>;
};

export const dual = (stdBody: IconBody, cmpBody: IconBody): React.FC<EquaxisIconProps> => (p) => {
  const { weight, optical } = resolveIconPresentation(p.size, p.weight, p.optical);
  const isCmp = optical === "compact";
  const m = isCmp ? resolveCompactStrokeMetrics(weight) : resolveStrokeMetrics(weight);
  return <EqSvg p={p} sw={m.v} vb={isCmp ? "0 0 16 16" : undefined}>{(isCmp ? cmpBody : stdBody)(m, wash(p.active), p)}</EqSvg>;
};
