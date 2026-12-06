import React from "react";
import type { SwarmWorkerState } from "@shared/protocol";

export type BeeAccessory =
  | "crown"
  | "goggles"
  | "antenna"
  | "visor"
  | "bow"
  | "helm"
  | "star";

export interface BeeVisualProfile {
  paletteId: string;
  bodyColor: string;
  bodyShade: string;
  stripeColor: string;
  wingColor: string;
  accentColor: string;
  cheekColor: string;
  accessory: BeeAccessory;
  isQueen: boolean;
}

const QUEEN_PROFILE: BeeVisualProfile = {
  paletteId: "queen",
  bodyColor: "#F6B93B",
  bodyShade: "#D98218",
  stripeColor: "#3D2314",
  wingColor: "#DDF2FF",
  accentColor: "#FFE066",
  cheekColor: "#F472B6",
  accessory: "crown",
  isQueen: true
};

const HUMAN_PROFILE: BeeVisualProfile = {
  paletteId: "human",
  bodyColor: "#34D399",
  bodyShade: "#059669",
  stripeColor: "#14532D",
  wingColor: "#E0F2FE",
  accentColor: "#A7F3D0",
  cheekColor: "#FB7185",
  accessory: "antenna",
  isQueen: false
};

const WORKER_PALETTES: ReadonlyArray<Omit<BeeVisualProfile, "accessory" | "isQueen">> = [
  {
    paletteId: "amber",
    bodyColor: "#F59E0B",
    bodyShade: "#B45309",
    stripeColor: "#29180D",
    wingColor: "#E0F2FE",
    accentColor: "#FDE68A",
    cheekColor: "#FB7185"
  },
  {
    paletteId: "sky",
    bodyColor: "#38BDF8",
    bodyShade: "#0284C7",
    stripeColor: "#0F2942",
    wingColor: "#F0F9FF",
    accentColor: "#BAE6FD",
    cheekColor: "#F472B6"
  },
  {
    paletteId: "mint",
    bodyColor: "#2DD4BF",
    bodyShade: "#0D9488",
    stripeColor: "#0F2F2C",
    wingColor: "#ECFEFF",
    accentColor: "#99F6E4",
    cheekColor: "#FDA4AF"
  },
  {
    paletteId: "violet",
    bodyColor: "#A78BFA",
    bodyShade: "#6D28D9",
    stripeColor: "#231446",
    wingColor: "#F5F3FF",
    accentColor: "#DDD6FE",
    cheekColor: "#F9A8D4"
  },
  {
    paletteId: "coral",
    bodyColor: "#FB7185",
    bodyShade: "#E11D48",
    stripeColor: "#3B0D1B",
    wingColor: "#FFF1F2",
    accentColor: "#FECDD3",
    cheekColor: "#FDE047"
  },
  {
    paletteId: "lime",
    bodyColor: "#A3E635",
    bodyShade: "#65A30D",
    stripeColor: "#1F3307",
    wingColor: "#F7FEE7",
    accentColor: "#D9F99D",
    cheekColor: "#FDA4AF"
  },
  {
    paletteId: "teal",
    bodyColor: "#22D3EE",
    bodyShade: "#0891B2",
    stripeColor: "#0D2B38",
    wingColor: "#ECFEFF",
    accentColor: "#A5F3FC",
    cheekColor: "#F472B6"
  },
  {
    paletteId: "tangerine",
    bodyColor: "#FB923C",
    bodyShade: "#C2410C",
    stripeColor: "#3B180A",
    wingColor: "#FFF7ED",
    accentColor: "#FED7AA",
    cheekColor: "#F472B6"
  }
];

const WORKER_ACCESSORIES: readonly BeeAccessory[] = [
  "goggles",
  "antenna",
  "visor",
  "bow",
  "helm",
  "star"
];

function fnv1aHash(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * 基于成员名称生成确定性像素小蜜蜂视觉档案：
 * - `coordinator` 恒为金色皇冠蜂王；
 * - 同前缀连号 Worker（如 `snake-engine-1` 与 `snake-engine-2`）通过质数步长混入索引，
 *   确保同一组内每只小蜜蜂配色与头饰均不相同。
 */
export function getBeeVisualProfile(name: string): BeeVisualProfile {
  const normalized = (name || "worker").trim().toLowerCase().replace(/^@+/, "");
  if (!normalized || normalized === "coordinator" || normalized === "queen") {
    return QUEEN_PROFILE;
  }
  if (normalized === "human" || normalized === "user") {
    return HUMAN_PROFILE;
  }

  const suffixMatch = /-(\d+)$/.exec(normalized);
  const baseName = suffixMatch ? normalized.slice(0, suffixMatch.index) : normalized;
  const suffixNum = suffixMatch ? Number.parseInt(suffixMatch[1] ?? "0", 10) : 0;
  const baseHash = fnv1aHash(baseName || normalized);

  const paletteIdx = (baseHash + suffixNum * 3) % WORKER_PALETTES.length;
  const accessoryIdx = ((baseHash >>> 4) + suffixNum * 2) % WORKER_ACCESSORIES.length;
  const palette = WORKER_PALETTES[paletteIdx] ?? WORKER_PALETTES[0];

  return {
    ...palette,
    accessory: WORKER_ACCESSORIES[accessoryIdx] ?? "antenna",
    isQueen: false
  };
}

function renderAccessoryPixels(profile: BeeVisualProfile): React.ReactNode {
  const { accessory, accentColor, stripeColor, bodyColor } = profile;
  switch (accessory) {
    case "crown":
      return (
        <g data-bee-part="crown">
          <rect x="4" y="1" width="1" height="2" fill="#FACC15" />
          <rect x="7" y="0" width="2" height="3" fill="#FDE047" />
          <rect x="11" y="1" width="1" height="2" fill="#FACC15" />
          <rect x="4" y="2" width="8" height="2" fill="#F59E0B" />
          <rect x="7" y="2" width="2" height="1" fill="#EF4444" />
        </g>
      );
    case "goggles":
      return (
        <g data-bee-part="goggles">
          <rect x="2" y="5" width="4" height="3" fill="#0F172A" />
          <rect x="7" y="5" width="4" height="3" fill="#0F172A" />
          <rect x="3" y="6" width="2" height="1" fill={accentColor} />
          <rect x="8" y="6" width="2" height="1" fill={accentColor} />
          <rect x="6" y="6" width="1" height="1" fill="#64748B" />
        </g>
      );
    case "visor":
      return (
        <g data-bee-part="visor">
          <rect x="2" y="6" width="8" height="2" fill="#0EA5E9" />
          <rect x="3" y="6" width="2" height="1" fill="#E0F2FE" />
          <rect x="7" y="6" width="2" height="1" fill="#38BDF8" />
        </g>
      );
    case "helm":
      return (
        <g data-bee-part="helm">
          <rect x="4" y="2" width="7" height="2" fill={accentColor} />
          <rect x="3" y="3" width="9" height="1" fill="#F8FAFC" opacity="0.85" />
          <rect x="7" y="1" width="2" height="1" fill={accentColor} />
        </g>
      );
    case "bow":
      return (
        <g data-bee-part="bow">
          <rect x="3" y="2" width="2" height="2" fill="#EC4899" />
          <rect x="5" y="3" width="1" height="1" fill="#FDF2F8" />
          <rect x="6" y="2" width="2" height="2" fill="#EC4899" />
        </g>
      );
    case "star":
      return (
        <g data-bee-part="star">
          <rect x="5" y="1" width="1" height="2" fill={accentColor} />
          <rect x="4" y="2" width="3" height="1" fill="#FEF08A" />
          <rect x="10" y="2" width="1" height="2" fill={stripeColor} />
          <rect x="10" y="1" width="1" height="1" fill={bodyColor} />
        </g>
      );
    case "antenna":
    default:
      return (
        <g data-bee-part="antenna">
          <rect x="4" y="1" width="1" height="1" fill={accentColor} />
          <rect x="5" y="2" width="1" height="2" fill={stripeColor} />
          <rect x="9" y="1" width="1" height="1" fill={accentColor} />
          <rect x="8" y="2" width="1" height="2" fill={stripeColor} />
        </g>
      );
  }
}

export interface PixelBeeAvatarProps {
  name: string;
  state?: SwarmWorkerState | "active" | "done";
  size?: number;
  framed?: boolean;
  className?: string;
}

/** 16×16 像素风小蜜蜂头像：支持成员独立配色/配饰、活跃悬浮振翅及完成态灰化 */
export const PixelBeeAvatar: React.FC<PixelBeeAvatarProps> = ({
  name,
  state = "active",
  size = 24,
  framed = false,
  className = ""
}) => {
  const profile = getBeeVisualProfile(name);
  const isActive = state === "working" || state === "active";
  const isMuted = state === "killed" || state === "stopped" || state === "done";

  const svgNode = (
    <svg
      data-testid={`pixel-bee-${name}`}
      data-bee-palette={profile.paletteId}
      data-bee-accessory={profile.accessory}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      shapeRendering="crispEdges"
      aria-hidden="true"
      className={`shrink-0 transition-[filter,opacity] duration-200 ${
        isActive ? "animate-eq-bee-hover" : ""
      } ${isMuted ? "grayscale opacity-55" : ""} ${!framed ? className : ""}`}
    >
      {/* 翅膀（高光像素 + 微弱振翅动画） */}
      <g className={isActive ? "animate-eq-bee-wing" : ""}>
        <rect x="8" y="2" width="4" height="2" fill={profile.wingColor} fillOpacity="0.92" />
        <rect x="9" y="3" width="4" height="3" fill={profile.wingColor} fillOpacity="0.72" />
        <rect x="11" y="4" width="2" height="2" fill="#FFFFFF" fillOpacity="0.55" />
      </g>

      {/* 小蜜蜂主体像素轮廓与条纹 */}
      <rect x="4" y="4" width="8" height="7" fill={profile.bodyColor} />
      <rect x="3" y="5" width="10" height="5" fill={profile.bodyColor} />
      <rect x="4" y="10" width="8" height="2" fill={profile.bodyShade} />
      <rect x="5" y="12" width="6" height="1" fill={profile.bodyShade} />

      {/* 黑褐条纹 + 尾巴尖刺 */}
      <rect x="7" y="5" width="2" height="6" fill={profile.stripeColor} />
      <rect x="10" y="5" width="2" height="6" fill={profile.stripeColor} />
      <rect x="13" y="7" width="2" height="2" fill={profile.stripeColor} />
      <rect x="14" y="8" width="1" height="1" fill="#0F172A" />

      {/* 脸部大眼睛与腮红 */}
      <rect x="3" y="6" width="2" height="2" fill="#0F172A" />
      <rect x="3" y="6" width="1" height="1" fill="#FFFFFF" />
      <rect x="6" y="6" width="1" height="2" fill="#0F172A" />
      <rect x="6" y="6" width="1" height="1" fill="#FFFFFF" />
      <rect x="3" y="9" width="2" height="1" fill={profile.cheekColor} fillOpacity="0.85" />

      {/* 小爪子 */}
      <rect x="5" y="13" width="1" height="1" fill={profile.stripeColor} />
      <rect x="8" y="13" width="1" height="1" fill={profile.stripeColor} />
      <rect x="10" y="13" width="1" height="1" fill={profile.stripeColor} />

      {/* 成员专属头部配饰 */}
      {renderAccessoryPixels(profile)}
    </svg>
  );

  if (!framed) return svgNode;

  const boxSize = Math.max(size + 10, 28);
  return (
    <span
      style={{ width: boxSize, height: boxSize }}
      className={`relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/90 ${
        isMuted ? "opacity-65" : ""
      } ${className}`}
    >
      {/* 极细蜂巢背景纹理 */}
      <svg
        viewBox="0 0 28 28"
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 h-full w-full opacity-20"
      >
        <polygon
          points="14,2 25,8 25,20 14,26 3,20 3,8"
          fill="none"
          stroke={profile.bodyColor}
          strokeWidth="1"
        />
      </svg>
      <span className="relative z-10 flex items-center justify-center">{svgNode}</span>
    </span>
  );
};
