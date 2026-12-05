import React from "react";
import { resolveProviderIconMeta, type ProviderIconKind } from "../lib/provider-icons";

export interface ProviderIconProps {
  providerId: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  size?: "xs" | "sm" | "md" | "lg";
  showBadgeFrame?: boolean;
  statusDot?: "ok" | "configured" | "idle";
  className?: string;
}

const FRAME_SIZE_CLASSES: Record<NonNullable<ProviderIconProps["size"]>, string> = {
  xs: "h-4 w-4 rounded-[4px]",
  sm: "h-5 w-5 rounded-[5px]",
  md: "h-7 w-7 rounded-[7px]",
  lg: "h-8 w-8 rounded-[8px]"
};

const SVG_SIZE_CLASSES: Record<NonNullable<ProviderIconProps["size"]>, string> = {
  xs: "h-3 w-3",
  sm: "h-3.5 w-3.5",
  md: "h-4 w-4",
  lg: "h-4.5 w-4.5"
};

const MONOGRAM_SIZE_CLASSES: Record<NonNullable<ProviderIconProps["size"]>, string> = {
  xs: "text-[8px]",
  sm: "text-[9px]",
  md: "text-[10px]",
  lg: "text-[11px]"
};

function renderVendorGlyph(kind: Exclude<ProviderIconKind, "gateway">, svgClass: string) {
  switch (kind) {
    case "deepseek":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.45} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={svgClass}>
          <path d="M2.5 9.2c0-3.1 2.4-5.4 5.8-5.4 2.6 0 4.3 1.4 5.2 3.3-1.2.1-2 .7-2.6 1.7-.7 1.3-2 2.9-4.7 2.9-2.2 0-3.7-1.1-3.7-2.5Z" />
          <path d="M2.5 9.2c-.6-1-.8-2-.5-3 .9.5 1.5 1.1 1.9 1.7" />
          <circle cx="9.6" cy="6.9" r="0.75" fill="currentColor" stroke="none" />
        </svg>
      );
    case "openai":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={svgClass}>
          <circle cx="8" cy="8" r="1.9" />
          <path d="M8 2.2a2.6 2.6 0 0 1 2.5 1.9l2 1.1a2.6 2.6 0 0 1 .9 3.6l-.9 1.6a2.6 2.6 0 0 1-3.1 1.2l-1.4.8a2.6 2.6 0 0 1-3.5-.9l-.9-1.6a2.6 2.6 0 0 1 0-2.6L4.5 5.7A2.6 2.6 0 0 1 8 2.2Z" />
          <path d="M8 6.1V2.4M9.6 7.1l3.2-1.8M9.6 8.9l3.2 1.8M8 9.9v3.7M6.4 8.9l-3.2 1.8M6.4 7.1 3.2 5.3" />
        </svg>
      );
    case "anthropic":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={svgClass}>
          <path d="M3.1 12.5 6.8 3.5l3.7 9" />
          <path d="M4.6 9.5h4.4" />
          <path d="m10.4 3.5 3.1 9" />
        </svg>
      );
    case "google":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={svgClass}>
          <path d="M8 1.9c.7 3.3 2.8 5.4 6.1 6.1-3.3.7-5.4 2.8-6.1 6.1-.7-3.3-2.8-5.4-6.1-6.1 3.3-.7 5.4-2.8 6.1-6.1Z" />
        </svg>
      );
    case "openrouter":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.45} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={svgClass}>
          <circle cx="3.2" cy="8" r="1.4" />
          <circle cx="12.5" cy="4.2" r="1.35" />
          <circle cx="12.5" cy="8" r="1.35" />
          <circle cx="12.5" cy="11.8" r="1.35" />
          <path d="M4.6 8h6.5M4.4 7.3 11.2 4.5M4.4 8.7l6.8 2.8" />
        </svg>
      );
    case "groq":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.45} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={svgClass}>
          <path d="M8 2 13 4.9v6.2L8 14 3 11.1V4.9L8 2Z" />
          <path d="m8.7 4.7-2.4 3.5h2.1l-.8 3.1 2.4-3.6H7.9l.8-3Z" />
        </svg>
      );
    case "xai":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={svgClass}>
          <path d="m3.2 3.2 9.6 9.6M10.4 3.2 3.2 12.8M12.8 3.2v9.6" />
        </svg>
      );
    case "mistral":
      return (
        <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className={svgClass}>
          <rect x="2.2" y="3.2" width="2.5" height="9.6" rx="0.5" />
          <rect x="11.3" y="3.2" width="2.5" height="9.6" rx="0.5" />
          <rect x="4.9" y="5.6" width="2.4" height="2.4" rx="0.4" />
          <rect x="8.7" y="5.6" width="2.4" height="2.4" rx="0.4" />
          <rect x="6.8" y="8" width="2.4" height="2.6" rx="0.4" />
        </svg>
      );
    case "ollama":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={svgClass}>
          <path d="M5.2 4.6V2.8c0-.5.6-.7 1-.4L7.5 3.6h1l1.3-1.2c.4-.3 1-.1 1 .4v1.8a3.6 3.6 0 0 1 .9 2.4v3.4a2.8 2.8 0 0 1-2.8 2.8H7.1a2.8 2.8 0 0 1-2.8-2.8V7a3.6 3.6 0 0 1 .9-2.4Z" />
          <circle cx="6.5" cy="7.6" r="0.7" fill="currentColor" stroke="none" />
          <circle cx="9.5" cy="7.6" r="0.7" fill="currentColor" stroke="none" />
          <path d="M6.8 10c.7.5 1.7.5 2.4 0" />
        </svg>
      );
    case "moonshot":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.45} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={svgClass}>
          <path d="M10.9 2.7a5.4 5.4 0 1 0 2.4 9.7 4.7 4.7 0 0 1-2.4-9.7Z" />
          <circle cx="11.6" cy="5.2" r="0.85" fill="currentColor" stroke="none" />
        </svg>
      );
    case "zhipu":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.45} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={svgClass}>
          <path d="M8 2 13.5 8 8 14 2.5 8 8 2Z" />
          <path d="M5.7 6h4.6L5.7 10h4.6" />
        </svg>
      );
    case "qwen":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={svgClass}>
          <circle cx="8" cy="4.4" r="2.1" />
          <circle cx="8" cy="11.6" r="2.1" />
          <circle cx="4.4" cy="8" r="2.1" />
          <circle cx="11.6" cy="8" r="2.1" />
        </svg>
      );
    case "minimax":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" aria-hidden="true" className={svgClass}>
          <path d="M3 10.5V5.5M5.5 12V4M8 13V3M10.5 12V4M13 10.5V5.5" />
        </svg>
      );
    case "azure":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.45} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={svgClass}>
          <path d="M3 12.2 6.8 3.5l2.5 4.8-2.6 2.5h6.3L9.4 3.5" />
        </svg>
      );
    case "huggingface":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={svgClass}>
          <circle cx="8" cy="8" r="5.5" />
          <circle cx="6.2" cy="6.8" r="0.7" fill="currentColor" stroke="none" />
          <circle cx="9.8" cy="6.8" r="0.7" fill="currentColor" stroke="none" />
          <path d="M5.6 9.5c.6 1.1 1.4 1.6 2.4 1.6s1.8-.5 2.4-1.6" />
        </svg>
      );
    case "fireworks":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.45} strokeLinecap="round" aria-hidden="true" className={svgClass}>
          <path d="M8 2.2v2.4M8 11.4v2.4M2.2 8h2.4M11.4 8h2.4M3.9 3.9l1.7 1.7M10.4 10.4l1.7 1.7M12.1 3.9l-1.7 1.7M5.6 10.4l-1.7 1.7" />
          <circle cx="8" cy="8" r="1.3" fill="currentColor" stroke="none" />
        </svg>
      );
    case "cerebras":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.45} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={svgClass}>
          <rect x="4" y="4" width="8" height="8" rx="1.5" />
          <path d="M6.2 2.3V4M9.8 2.3V4M6.2 12v1.7M9.8 12v1.7M2.3 6.2H4M2.3 9.8H4M12 6.2h1.7M12 9.8h1.7" />
          <circle cx="8" cy="8" r="1.25" fill="currentColor" stroke="none" />
        </svg>
      );
    case "bedrock":
      return (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.45} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={svgClass}>
          <path d="M8 2.2 13 5v6l-5 2.8L3 11V5l5-2.8Z" />
          <path d="M3 5l5 2.9L13 5M8 7.9v5.9" />
        </svg>
      );
  }
}

/**
 * 模型服务商统一矢量图标组件：内置 18 种主流 AI 厂商标志与自定义网关首字母徽章。
 */
export const ProviderIcon: React.FC<ProviderIconProps> = ({
  providerId,
  name,
  api,
  baseUrl,
  size = "sm",
  showBadgeFrame = false,
  statusDot,
  className = ""
}) => {
  const meta = resolveProviderIconMeta(providerId, { name, api, baseUrl });
  const svgClass = `shrink-0 ${SVG_SIZE_CLASSES[size]}`;

  const glyph =
    meta.kind === "gateway" ? (
      <span
        aria-hidden="true"
        className={`font-mono leading-none font-semibold tracking-tight select-none ${MONOGRAM_SIZE_CLASSES[size]}`}
      >
        {meta.monogram}
      </span>
    ) : (
      renderVendorGlyph(meta.kind, svgClass)
    );

  if (!showBadgeFrame) {
    return (
      <span className={`inline-flex shrink-0 items-center justify-center ${meta.colorClass} ${className}`}>
        {glyph}
      </span>
    );
  }

  const statusColorClass =
    statusDot === "ok"
      ? "bg-[var(--status-ok)]"
      : statusDot === "configured"
        ? "bg-[var(--accent-primary)]"
        : "bg-[var(--text-muted)]/55";

  return (
    <span
      className={`relative inline-flex shrink-0 items-center justify-center ${FRAME_SIZE_CLASSES[size]} ${meta.bgClass} ${meta.colorClass} ring-1 ring-inset ring-current/15 ${className}`}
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
