import React, { useEffect, useSyncExternalStore } from "react";
import type { ProviderIconAssetKey, ProviderIconSvgAsset } from "../lib/provider-icon-svgs";
import { resolveProviderIconMeta } from "../lib/provider-icons";

export interface ProviderIconProps {
  providerId: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  modelId?: string;
  modelName?: string;
  size?: "xs" | "sm" | "md" | "lg";
  showBadgeFrame?: boolean;
  statusDot?: "ok" | "configured" | "idle";
  className?: string;
}

type SvgAssetsMap = Record<ProviderIconAssetKey, ProviderIconSvgAsset>;

let svgAssetsCache: SvgAssetsMap | null = null;
let svgAssetsPromise: Promise<SvgAssetsMap | null> | null = null;
const assetListeners = new Set<() => void>();
const encodedUriCache = new Map<string, string>();

const MIXED_LIGHT_HEX = "#111317";
const MIXED_DARK_HEX = "#F1F3F6";

function subscribeProviderIcons(listener: () => void): () => void {
  assetListeners.add(listener);
  return () => {
    assetListeners.delete(listener);
  };
}

function getProviderIconsSnapshot(): SvgAssetsMap | null {
  return svgAssetsCache;
}

/**
 * 预加载或按需拉取原版品牌 SVG 图标资源分包（单飞去重）。
 */
export function preloadProviderIcons(): Promise<SvgAssetsMap | null> {
  if (svgAssetsCache) {
    return Promise.resolve(svgAssetsCache);
  }
  if (!svgAssetsPromise) {
    svgAssetsPromise = import("../lib/provider-icon-svgs")
      .then((mod) => {
        svgAssetsCache = mod.PROVIDER_ICON_SVGS;
        for (const listener of assetListeners) {
          listener();
        }
        return svgAssetsCache;
      })
      .catch(() => {
        // catch-ok: 图标资源 chunk 偶发加载失败时回退至首字母徽标并允许后续重试
        svgAssetsPromise = null;
        return null;
      });
  }
  return svgAssetsPromise;
}

function getSvgDataUri(
  key: ProviderIconAssetKey,
  asset: ProviderIconSvgAsset,
  variant: "default" | "light" | "dark" = "default"
): string {
  const cacheKey = variant === "default" ? key : `${key}:${variant}`;
  const cached = encodedUriCache.get(cacheKey);
  if (cached) return cached;

  let rawSvg = asset.svg;
  if (variant === "light") {
    rawSvg = rawSvg.replace(/currentColor/g, MIXED_LIGHT_HEX);
  } else if (variant === "dark") {
    rawSvg = rawSvg.replace(/currentColor/g, MIXED_DARK_HEX);
  }

  const uri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}`;
  encodedUriCache.set(cacheKey, uri);
  return uri;
}

const FRAME_SIZE_CLASSES: Record<NonNullable<ProviderIconProps["size"]>, string> = {
  xs: "h-4 w-4 rounded-[4px]",
  sm: "h-6 w-6 rounded-[6px]",
  md: "h-7 w-7 rounded-[6px]",
  lg: "h-8 w-8 rounded-[6px]"
};

const ICON_SIZE_CLASSES: Record<NonNullable<ProviderIconProps["size"]>, string> = {
  xs: "h-3 w-3",
  sm: "h-4 w-4",
  md: "h-[18px] w-[18px]",
  lg: "h-5 w-5"
};

const MONOGRAM_SIZE_CLASSES: Record<NonNullable<ProviderIconProps["size"]>, string> = {
  xs: "text-[8px]",
  sm: "text-[9.5px]",
  md: "text-[10px]",
  lg: "text-[11px]"
};

function renderBrandAsset(
  iconKey: ProviderIconAssetKey,
  asset: ProviderIconSvgAsset,
  iconClass: string,
  showBadgeFrame: boolean
) {
  const baseImgClass = `shrink-0 object-contain select-none ${iconClass}`;

  if (asset.tone === "mixed") {
    return (
      <>
        <img
          src={getSvgDataUri(iconKey, asset, "light")}
          alt=""
          aria-hidden="true"
          draggable={false}
          decoding="async"
          className={`${baseImgClass} dark:hidden`}
        />
        <img
          src={getSvgDataUri(iconKey, asset, "dark")}
          alt=""
          aria-hidden="true"
          draggable={false}
          decoding="async"
          className={`hidden ${baseImgClass} dark:block`}
        />
      </>
    );
  }

  const toneClass =
    asset.tone === "mono"
      ? " dark:invert"
      : !showBadgeFrame && asset.needsLightTile
        ? " dark:brightness-125"
        : "";

  return (
    <img
      src={getSvgDataUri(iconKey, asset)}
      alt=""
      aria-hidden="true"
      draggable={false}
      decoding="async"
      className={`${baseImgClass}${toneClass}`}
    />
  );
}

/**
 * 模型与服务商统一品牌头像组件：按需加载原版厂商与模型 SVG 标志，自定义网关回退为首字母徽标。
 */
export const ProviderIcon: React.FC<ProviderIconProps> = ({
  providerId,
  name,
  api,
  baseUrl,
  modelId,
  modelName,
  size = "sm",
  showBadgeFrame = false,
  statusDot,
  className = ""
}) => {
  const meta = resolveProviderIconMeta(providerId, { name, api, baseUrl, modelId, modelName });
  const assets = useSyncExternalStore(
    subscribeProviderIcons,
    getProviderIconsSnapshot,
    getProviderIconsSnapshot
  );

  useEffect(() => {
    if (meta.iconKey && !assets) {
      void preloadProviderIcons();
    }
  }, [meta.iconKey, assets]);

  const asset = meta.iconKey && assets ? assets[meta.iconKey] : null;
  const iconClass = ICON_SIZE_CLASSES[size];

  const glyph =
    meta.iconKey && asset ? (
      renderBrandAsset(meta.iconKey, asset, iconClass, showBadgeFrame)
    ) : (
      <span
        aria-hidden="true"
        className={`font-mono leading-none font-semibold tracking-tight select-none ${MONOGRAM_SIZE_CLASSES[size]}`}
      >
        {meta.monogram}
      </span>
    );

  if (!showBadgeFrame) {
    return (
      <span
        data-vendor-kind={meta.kind}
        data-icon-key={meta.iconKey ?? "monogram"}
        className={`inline-flex shrink-0 items-center justify-center ${meta.colorClass} ${className}`}
      >
        {glyph}
      </span>
    );
  }

  const frameToneClass = asset
    ? asset.needsLightTile
      ? "bg-white ring-1 ring-inset ring-[var(--border-subtle)] dark:bg-white/92 dark:ring-white/20"
      : "bg-white ring-1 ring-inset ring-[var(--border-subtle)] dark:bg-[#2A2E37] dark:ring-white/10"
    : `${meta.bgClass} ${meta.colorClass} ring-1 ring-inset ring-current/18`;

  const statusColorClass =
    statusDot === "ok"
      ? "bg-[var(--status-ok)]"
      : statusDot === "configured"
        ? "bg-[var(--accent-primary)]"
        : "bg-[var(--text-muted)]/55";

  return (
    <span
      data-vendor-kind={meta.kind}
      data-icon-key={meta.iconKey ?? "monogram"}
      className={`relative inline-flex shrink-0 items-center justify-center ${FRAME_SIZE_CLASSES[size]} ${frameToneClass} ${className}`}
    >
      {glyph}
      {statusDot && (
        <span
          aria-hidden="true"
          className={`absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-2 ring-[var(--bg-surface)] ${statusColorClass}`}
        />
      )}
    </span>
  );
};
