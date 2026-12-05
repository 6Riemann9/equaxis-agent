import React from "react";
import { resolveProviderIconMeta, type ProviderIconKind } from "../lib/provider-icons";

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

const FRAME_SIZE_CLASSES: Record<NonNullable<ProviderIconProps["size"]>, string> = {
  xs: "h-4 w-4 rounded-[5px]",
  sm: "h-6 w-6 rounded-[6px]",
  md: "h-7 w-7 rounded-[7px]",
  lg: "h-8 w-8 rounded-[8px]"
};

const SVG_SIZE_CLASSES: Record<NonNullable<ProviderIconProps["size"]>, string> = {
  xs: "h-3 w-3",
  sm: "h-3.5 w-3.5",
  md: "h-4 w-4",
  lg: "h-5 w-5"
};

const MONOGRAM_SIZE_CLASSES: Record<NonNullable<ProviderIconProps["size"]>, string> = {
  xs: "text-[8px]",
  sm: "text-[9.5px]",
  md: "text-[10px]",
  lg: "text-[11px]"
};

/**
 * 渲染 24x24 现代品牌几何矢量图标。
 */
function renderVendorGlyph(kind: Exclude<ProviderIconKind, "gateway">, svgClass: string) {
  switch (kind) {
    case "deepseek":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M14.2 5.2c3.5 0 6.3 2.3 6.8 5.8.2 1.2-.2 2.2-.9 2.7-.8.5-1.5.5-2.1 1.4-1.3 1.9-3.6 3.7-6.9 3.7-3.4 0-6-1.9-6.6-4.7-.7.4-1.6.6-2.5.4.5-.9.9-1.9.7-3-.3-1.4-.9-2.4-1.6-3.2 1.5.2 2.9 1.1 3.7 2.4C6.2 7.2 9.7 5.2 14.2 5.2Zm1.4 3.6a1.15 1.15 0 1 0 0 2.3 1.15 1.15 0 0 0 0-2.3Z"
          />
        </svg>
      );
    case "openai":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.7}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={svgClass}
        >
          <polygon points="12,9.7 14,10.85 14,13.15 12,14.3 10,13.15 10,10.85" />
          {[0, 60, 120, 180, 240, 300].map((deg) => (
            <g key={deg} transform={`rotate(${deg} 12 12)`}>
              <path d="M10 13.15V6.6a3.45 3.45 0 0 1 5.18-2.99l2.62 1.51" />
            </g>
          ))}
        </svg>
      );
    case "anthropic":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <path d="M8.1 4.5h2.55L15 19.5h-2.58l-.92-3.35H7.25L6.33 19.5H3.75L8.1 4.5Zm-.15 9.25h2.85L9.38 8.55l-1.43 5.2Z" />
          <path d="M13.85 4.5h2.6l4.4 15h-2.6l-4.4-15Z" />
        </svg>
      );
    case "google":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <path d="M12 2.2c.78 5.38 4.42 9.02 9.8 9.8-5.38.78-9.02 4.42-9.8 9.8-.78-5.38-4.42-9.02-9.8-9.8 5.38-.78 9.02-4.42 9.8-9.8Z" />
        </svg>
      );
    case "zhipu":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <path d="M4.5 4.5h15v3.2L10.3 16.3h9.2v3.2h-15v-3.2l9.2-8.6H4.5V4.5Z" />
        </svg>
      );
    case "moonshot":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <path d="M13.5 3.1a8.9 8.9 0 1 0 7.4 13.8 7.3 7.3 0 0 1-7.4-13.8Z" />
          <path d="M17.4 4.2c.42 1.88 1.52 2.98 3.4 3.4-1.88.42-2.98 1.52-3.4 3.4-.42-1.88-1.52-2.98-3.4-3.4 1.88-.42 2.98-1.52 3.4-3.4Z" />
        </svg>
      );
    case "qwen":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M12 2.4c1.38 0 2.5 1.12 2.5 2.5v1.58l1.37-.79a2.5 2.5 0 1 1 2.5 4.33l-1.37.79 1.37.79a2.5 2.5 0 1 1-2.5 4.33l-1.37-.79v1.58a2.5 2.5 0 1 1-5 0v-1.58l-1.37.79a2.5 2.5 0 1 1-2.5-4.33l1.37-.79-1.37-.79a2.5 2.5 0 1 1 2.5-4.33l1.37.79V4.9c0-1.38 1.12-2.5 2.5-2.5Zm0 6.85a2.75 2.75 0 1 0 0 5.5 2.75 2.75 0 0 0 0-5.5Z"
          />
        </svg>
      );
    case "minimax":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <rect x="3" y="8" width="2.2" height="8" rx="1.1" />
          <rect x="6.95" y="5" width="2.2" height="14" rx="1.1" />
          <rect x="10.9" y="3" width="2.2" height="18" rx="1.1" />
          <rect x="14.85" y="5" width="2.2" height="14" rx="1.1" />
          <rect x="18.8" y="8" width="2.2" height="8" rx="1.1" />
        </svg>
      );
    case "meta":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2.25}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={svgClass}
        >
          <path d="M7.1 7.6C4.4 7.6 2.8 9.6 2.8 12.1c0 2.5 1.6 4.3 4.1 4.3 2.4 0 3.9-2.2 5.1-4.4 1.2-2.2 2.7-4.4 5.1-4.4 2.5 0 4.1 1.8 4.1 4.3 0 2.5-1.6 4.5-4.3 4.5-2.4 0-3.9-2.1-4.9-4.1-1-2-2.5-4.7-4.9-4.7Z" />
        </svg>
      );
    case "doubao":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M12 2.8c4.97 0 9 3.85 9 8.6 0 4.75-4.03 8.6-9 8.6-1.45 0-2.82-.33-4.03-.92L4.2 20.6l1.08-3.44A8.35 8.35 0 0 1 3 11.4C3 6.65 7.03 2.8 12 2.8Zm0 3.7c-.56 2.72-2.18 4.34-4.9 4.9 2.72.56 4.34 2.18 4.9 4.9.56-2.72 2.18-4.34 4.9-4.9-2.72-.56-4.34-2.18-4.9-4.9Z"
          />
        </svg>
      );
    case "xai":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <path d="M4.2 4.2h3.55l4.2 6.02L16.35 4.2h3.3l-5.82 7.82L19.8 19.8h-3.55l-4.55-6.48-4.75 6.48h-3.3l6.2-8.22L4.2 4.2Z" />
        </svg>
      );
    case "mistral":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <rect x="3" y="4" width="3.4" height="3.2" rx="0.4" />
          <rect x="17.6" y="4" width="3.4" height="3.2" rx="0.4" />
          <rect x="3" y="7.2" width="6.8" height="3.2" rx="0.4" />
          <rect x="14.2" y="7.2" width="6.8" height="3.2" rx="0.4" />
          <rect x="3" y="10.4" width="18" height="3.2" rx="0.4" />
          <rect x="3" y="13.6" width="3.4" height="6.4" rx="0.4" />
          <rect x="10.3" y="13.6" width="3.4" height="3.4" rx="0.4" />
          <rect x="17.6" y="13.6" width="3.4" height="6.4" rx="0.4" />
        </svg>
      );
    case "ollama":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M7.6 6.4V3.9c0-.85 1-.12 1.7-.72l1.65 1.42h2.1L14.7 3.2c.7-.6 1.7-.33 1.7.72v2.48a5.2 5.2 0 0 1 1.35 3.65v5.15a4.2 4.2 0 0 1-4.2 4.2h-3.1a4.2 4.2 0 0 1-4.2-4.2v-5.15A5.2 5.2 0 0 1 7.6 6.4Zm2.05 4.2a1.05 1.05 0 1 0 0 2.1 1.05 1.05 0 0 0 0-2.1Zm4.7 0a1.05 1.05 0 1 0 0 2.1 1.05 1.05 0 0 0 0-2.1Zm-3.65 4.15a.7.7 0 0 0 .2.97c.7.46 1.5.46 2.2 0a.7.7 0 1 0-.77-1.17c-.22.15-.44.15-.66 0a.7.7 0 0 0-.97.2Z"
          />
        </svg>
      );
    case "openrouter":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.9}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={svgClass}
        >
          <circle cx="4.8" cy="12" r="2.1" fill="currentColor" stroke="none" />
          <circle cx="19" cy="5.5" r="2" fill="currentColor" stroke="none" />
          <circle cx="19" cy="12" r="2" fill="currentColor" stroke="none" />
          <circle cx="19" cy="18.5" r="2" fill="currentColor" stroke="none" />
          <path d="M6.8 12h10.2M6.7 11.1c3.5-1.2 4.4-5.1 10.3-5.6M6.7 12.9c3.5 1.2 4.4 5.1 10.3 5.6" />
        </svg>
      );
    case "groq":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M12 2.4 20.4 7.2v9.6L12 21.6 3.6 16.8V7.2L12 2.4Zm1.15 4.3-4.15 6h3.25l-1.15 4.6 4.15-6.05H12l1.15-4.55Z"
          />
        </svg>
      );
    case "azure":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <path d="M10.4 4.2 3.2 18.6h4.2l4.8-10.3-1.8-4.1Zm2.6.8-3.4 9.5 6.4 4.1H20.8L13 5Z" />
        </svg>
      );
    case "bedrock":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.85}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={svgClass}
        >
          <path d="M12 2.8 20 7.4v9.2l-8 4.6-8-4.6V7.4l8-4.6Z" />
          <path d="m4 7.4 8 4.6 8-4.6M12 12v9.2" />
        </svg>
      );
    case "huggingface":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.8}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={svgClass}
        >
          <circle cx="12" cy="12" r="8.2" />
          <circle cx="9.2" cy="10.2" r="1.05" fill="currentColor" stroke="none" />
          <circle cx="14.8" cy="10.2" r="1.05" fill="currentColor" stroke="none" />
          <path d="M8.5 14.3c.9 1.6 2.1 2.3 3.5 2.3s2.6-.7 3.5-2.3" />
        </svg>
      );
    case "fireworks":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          aria-hidden="true"
          className={svgClass}
        >
          <path d="M12 3v3.8M12 17.2V21M3 12h3.8M17.2 12H21M5.6 5.6l2.7 2.7M15.7 15.7l2.7 2.7M18.4 5.6l-2.7 2.7M8.3 15.7l-2.7 2.7" />
          <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
        </svg>
      );
    case "cerebras":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.85}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={svgClass}
        >
          <rect x="6" y="6" width="12" height="12" rx="2.2" />
          <path d="M9.2 3v3M14.8 3v3M9.2 18v3M14.8 18v3M3 9.2h3M3 14.8h3M18 9.2h3M18 14.8h3" />
          <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
        </svg>
      );
    case "stepfun":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <rect x="3.5" y="14.5" width="5.2" height="5.5" rx="1.2" />
          <rect x="9.4" y="9.5" width="5.2" height="10.5" rx="1.2" />
          <rect x="15.3" y="4.2" width="5.2" height="15.8" rx="1.2" />
        </svg>
      );
    case "cohere":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <circle cx="8.5" cy="9" r="4.2" />
          <circle cx="16.2" cy="10.2" r="3.4" />
          <rect x="5" y="14.2" width="14" height="5.2" rx="2.6" />
        </svg>
      );
    case "perplexity":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.85}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={svgClass}
        >
          <path d="M12 3v18M4.5 7.5l7.5 4.5 7.5-4.5M4.5 16.5l7.5-4.5 7.5 4.5" />
          <path d="M7.5 4.2v15.6M16.5 4.2v15.6" />
        </svg>
      );
    case "deepexi":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={svgClass}>
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M4.8 4.8h7.4c4.3 0 7.2 2.9 7.2 7.2s-2.9 7.2-7.2 7.2H4.8V4.8Zm3.1 2.9v8.6h4.2c2.55 0 4.1-1.68 4.1-4.3s-1.55-4.3-4.1-4.3H7.9Z"
          />
        </svg>
      );
    case "router":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.9}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={svgClass}
        >
          <circle cx="12" cy="12" r="8.2" />
          <path d="M12 6.8c.55 2.75 2.45 4.65 5.2 5.2-2.75.55-4.65 2.45-5.2 5.2-.55-2.75-2.45-4.65-5.2-5.2 2.75-.55 4.65-2.45 5.2-5.2Z" fill="currentColor" stroke="none" />
        </svg>
      );
  }
}

/**
 * 模型与服务商统一矢量图标组件：内置 25 种主流 AI 厂商/模型几何标志与自定义网关首字母徽章。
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
      data-vendor-kind={meta.kind}
      className={`relative inline-flex shrink-0 items-center justify-center ${FRAME_SIZE_CLASSES[size]} ${meta.bgClass} ${meta.colorClass} ring-1 ring-inset ring-current/18 ${className}`}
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
