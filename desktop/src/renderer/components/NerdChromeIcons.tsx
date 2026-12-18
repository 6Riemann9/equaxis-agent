import React from "react";

export interface IconSvgProps {
  className?: string;
}

export const SvgFrame: React.FC<{
  className?: string;
  children: React.ReactNode;
}> = ({ className = "h-3.5 w-3.5", children }) => (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.55}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    className={`shrink-0 ${className}`}
  >
    {children}
  </svg>
);

export const NerdChevronIcon: React.FC<{
  direction?: "up" | "down" | "left" | "right";
  className?: string;
}> = ({ direction = "down", className = "h-3.5 w-3.5" }) => {
  const rotateClass =
    direction === "up"
      ? "rotate-180"
      : direction === "left"
        ? "rotate-90"
        : direction === "right"
          ? "-rotate-90"
          : "";
  return (
    <SvgFrame className={`${className} ${rotateClass}`}>
      <path d="M4.25 6.25 8 10l3.75-3.75" />
    </SvgFrame>
  );
};

export const NerdPlainFolderIcon: React.FC<{
  open?: boolean;
  toneClass?: string;
  className?: string;
}> = ({ open = false, toneClass = "text-[var(--accent-primary)]", className = "h-3.5 w-3.5" }) => (
  <SvgFrame className={`${toneClass} ${className}`}>
    {open ? (
      <>
        <path d="M1.75 4.25A1.25 1.25 0 0 1 3 3h2.85l1.35 1.5h5.3a1.25 1.25 0 0 1 1.25 1.25v.75H3.5l-1.5 6" />
        <path d="M2.2 12.75h10.45a1 1 0 0 0 .97-.76l.9-3.75a1 1 0 0 0-.97-1.24H4.1a1 1 0 0 0-.97.76l-.93 3.99Z" />
      </>
    ) : (
      <path d="M2 4.25A1.25 1.25 0 0 1 3.25 3h2.8l1.35 1.5h5.35A1.25 1.25 0 0 1 14 5.75v6A1.25 1.25 0 0 1 12.75 13H3.25A1.25 1.25 0 0 1 2 11.75Z" />
    )}
  </SvgFrame>
);

export const NerdGitPrIcon: React.FC<IconSvgProps> = ({ className }) => (
  <SvgFrame className={className}>
    <circle cx="4.75" cy="4" r="1.45" />
    <circle cx="4.75" cy="12" r="1.45" />
    <circle cx="11.5" cy="12" r="1.45" />
    <path d="M4.75 5.5v5M9.5 4h.75a1.25 1.25 0 0 1 1.25 1.25v5.25" />
    <path d="m10.75 2.75-1.5 1.25 1.5 1.25" />
  </SvgFrame>
);

export const NerdCodeWorkspaceIcon: React.FC<IconSvgProps> = ({ className }) => (
  <SvgFrame className={className}>
    <path d="M5.5 5 2.5 8l3 3M10.5 5l3 3-3 3M8.9 3.75l-1.8 8.5" />
  </SvgFrame>
);

export const NerdChatStreamIcon: React.FC<IconSvgProps> = ({ className }) => (
  <SvgFrame className={className}>
    <path d="M2.5 4.25A1.75 1.75 0 0 1 4.25 2.5h7.5a1.75 1.75 0 0 1 1.75 1.75v5.5a1.75 1.75 0 0 1-1.75 1.75H6.6L3.25 13.75v-2.25A1.75 1.75 0 0 1 2.5 9.75Z" />
  </SvgFrame>
);

export const NerdCoworkMeshIcon: React.FC<IconSvgProps> = ({ className }) => (
  <SvgFrame className={className}>
    <circle cx="5.75" cy="5.5" r="2" />
    <path d="M2.5 12.75c0-1.8 1.45-3 3.25-3s3.25 1.2 3.25 3" />
    <circle cx="11.25" cy="6.25" r="1.5" />
    <path d="M10.25 9.75c1.55.15 2.85 1.2 2.85 2.75" />
  </SvgFrame>
);
