import React from "react";
import {
  resolveFileIconMeta,
  resolveFolderIconTone,
  resolveToolIconKind,
  type NerdFileIconKind
} from "../lib/nerd-icon-map";

interface IconSvgProps {
  className?: string;
}

const SvgFrame: React.FC<{
  className?: string;
  children: React.ReactNode;
}> = ({ className = "h-3.5 w-3.5", children }) => (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.4}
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

export const NerdFolderIcon: React.FC<{
  open?: boolean;
  name?: string;
  className?: string;
  useSemanticColor?: boolean;
}> = ({ open = false, name = "", className = "h-3.5 w-3.5", useSemanticColor = true }) => {
  const tone = !useSemanticColor
    ? ""
    : name
      ? resolveFolderIconTone(name)
      : "text-[var(--accent-primary)]";
  return (
    <SvgFrame className={`${tone} ${className}`}>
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
};

function renderFileGlyph(kind: NerdFileIconKind) {
  switch (kind) {
    case "typescript":
      return (
        <>
          <rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2" />
          <path d="M4.75 6.5h3.5M6.5 6.5v4.75" />
          <path d="M11.6 7.35c-.3-.45-.9-.6-1.4-.4-.55.2-.65.85-.15 1.15l1.1.6c.6.35.55 1.15-.1 1.4-.55.2-1.2.05-1.5-.4" />
        </>
      );
    case "javascript":
      return (
        <>
          <rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2" />
          <path d="M6.75 6.5v3.6c0 .75-.45 1.15-1.1 1.15-.45 0-.8-.2-1-.5" />
          <path d="M11.6 7.35c-.3-.45-.9-.6-1.4-.4-.55.2-.65.85-.15 1.15l1.1.6c.6.35.55 1.15-.1 1.4-.55.2-1.2.05-1.5-.4" />
        </>
      );
    case "react":
      return (
        <>
          <circle cx="8" cy="8" r="1.15" fill="currentColor" stroke="none" />
          <ellipse cx="8" cy="8" rx="6" ry="2.35" />
          <ellipse cx="8" cy="8" rx="6" ry="2.35" transform="rotate(60 8 8)" />
          <ellipse cx="8" cy="8" rx="6" ry="2.35" transform="rotate(120 8 8)" />
        </>
      );
    case "rust":
      return (
        <>
          <circle cx="8" cy="8" r="3.6" />
          <path d="M8 2v1.6M8 12.4V14M2 8h1.6M12.4 8H14M3.75 3.75l1.1 1.1M11.15 11.15l1.1 1.1M12.25 3.75l-1.1 1.1M4.85 11.15l-1.1 1.1" />
          <path d="M6.75 9.75V6.4h1.75c.65 0 1.05.35 1.05.9 0 .5-.35.85-.95.9l1 1.55" />
        </>
      );
    case "python":
      return (
        <>
          <path d="M8 2.25c-2.1 0-2.5.9-2.5 2v1.1H9v.7H4.75c-1.2 0-2 .85-2 2.2s.8 2.15 1.9 2.15h.9V9.1c0-1.1.85-1.95 2-1.95h3c.8 0 1.45-.65 1.45-1.45v-1.45c0-1.1-.85-2-2.5-2Z" />
          <path d="M8 13.75c2.1 0 2.5-.9 2.5-2v-1.1H7v-.7h4.25c1.2 0 2-.85 2-2.2s-.8-2.15-1.9-2.15h-.9v1.3c0 1.1-.85 1.95-2 1.95h-3c-.8 0-1.45.65-1.45 1.45v1.45c0 1.1.85 2 2.5 2Z" />
        </>
      );
    case "html":
      return (
        <>
          <path d="M5.75 4.75 2.5 8l3.25 3.25M10.25 4.75 13.5 8l-3.25 3.25M8.9 3.75l-1.8 8.5" />
        </>
      );
    case "css":
      return (
        <>
          <path d="M6 3.5 4.75 12.5M11.25 3.5 10 12.5M3.5 6.25h9.5M3 9.75h9.5" />
        </>
      );
    case "json":
      return (
        <>
          <path d="M5.75 3.25c-1 0-1.5.55-1.5 1.5v2c0 .65-.45 1.1-1.1 1.25.65.15 1.1.6 1.1 1.25v2c0 .95.5 1.5 1.5 1.5" />
          <path d="M10.25 3.25c1 0 1.5.55 1.5 1.5v2c0 .65.45 1.1 1.1 1.25-.65.15-1.1.6-1.1 1.25v2c0 .95-.5 1.5-1.5 1.5" />
          <circle cx="8" cy="8" r="0.85" fill="currentColor" stroke="none" />
        </>
      );
    case "markdown":
      return (
        <>
          <rect x="2" y="3.25" width="12" height="9.5" rx="1.75" />
          <path d="M4.25 10.25V5.75L6 7.9l1.75-2.15v4.5M10.75 5.75v4.3M9.35 8.85l1.4 1.45 1.4-1.45" />
        </>
      );
    case "shell":
      return (
        <>
          <rect x="2" y="2.75" width="12" height="10.5" rx="2" />
          <path d="M4.5 6.25 7 8.25l-2.5 2M8.25 10.25h3.25" />
        </>
      );
    case "git":
      return (
        <>
          <circle cx="5" cy="4" r="1.45" />
          <circle cx="11" cy="6" r="1.45" />
          <circle cx="5" cy="12" r="1.45" />
          <path d="M5 5.5v5M5 10.5c0-2.5 6-1.5 6-3.05" />
        </>
      );
    case "docker":
      return (
        <>
          <path d="M2.25 9.25h11.5c-.2 2.4-2.1 4-5.25 4-3.3 0-5.7-1.6-6.25-4Z" />
          <path d="M4.25 7.25h2v2M6.75 7.25h2v2M9.25 7.25h2v2M6.75 5h2v2.25" />
        </>
      );
    case "database":
      return (
        <>
          <ellipse cx="8" cy="4.25" rx="4.75" ry="1.75" />
          <path d="M3.25 4.25v7.5c0 .97 2.13 1.75 4.75 1.75s4.75-.78 4.75-1.75v-7.5" />
          <path d="M3.25 8c0 .97 2.13 1.75 4.75 1.75s4.75-.78 4.75-1.75" />
        </>
      );
    case "image":
      return (
        <>
          <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.75" />
          <circle cx="5.75" cy="6" r="1" fill="currentColor" stroke="none" />
          <path d="m3.5 11.5 3-3.1 2.1 2 1.85-1.95 2.05 3.05" />
        </>
      );
    case "lock":
      return (
        <>
          <rect x="3.5" y="7" width="9" height="6.25" rx="1.5" />
          <path d="M5.5 7V5.25a2.5 2.5 0 0 1 5 0V7" />
        </>
      );
    case "package":
      return (
        <>
          <path d="m8 2 5.25 2.85v6.3L8 14l-5.25-2.85v-6.3Z" />
          <path d="M2.75 4.85 8 7.7l5.25-2.85M8 7.7V14M5.4 3.4l5.25 2.85" />
        </>
      );
    case "config":
      return (
        <>
          <circle cx="8" cy="8" r="2.25" />
          <path d="M8 2.25v1.5M8 12.25v1.5M2.25 8h1.5M12.25 8h1.5M3.95 3.95l1.05 1.05M11 11l1.05 1.05M12.05 3.95 11 5M5 11l-1.05 1.05" />
        </>
      );
    default:
      return (
        <>
          <path d="M4 2.25h5.25L12.5 5.5v8.25H4Z" />
          <path d="M9.25 2.25v3.25h3.25" />
        </>
      );
  }
}

export const NerdFileIcon: React.FC<{
  fileName: string;
  className?: string;
  useSemanticColor?: boolean;
}> = ({ fileName, className = "h-3.5 w-3.5", useSemanticColor = true }) => {
  const meta = resolveFileIconMeta(fileName);
  return (
    <SvgFrame className={`${useSemanticColor ? meta.colorClass : ""} ${className}`}>
      {renderFileGlyph(meta.kind)}
    </SvgFrame>
  );
};

export const NerdTerminalIcon: React.FC<IconSvgProps> = ({ className }) => (
  <SvgFrame className={className}>{renderFileGlyph("shell")}</SvgFrame>
);

export const NerdGitBranchIcon: React.FC<IconSvgProps> = ({ className }) => (
  <SvgFrame className={className}>{renderFileGlyph("git")}</SvgFrame>
);

export const NerdGitWorktreeIcon: React.FC<IconSvgProps> = ({ className }) => (
  <SvgFrame className={className}>
    <circle cx="4.5" cy="4" r="1.4" />
    <circle cx="11.5" cy="4" r="1.4" />
    <circle cx="8" cy="12" r="1.4" />
    <path d="M4.5 5.4c0 2.1 3.5 2.1 3.5 5.2M11.5 5.4c0 2.1-3.5 2.1-3.5 5.2" />
  </SvgFrame>
);

export const NerdGitDiffIcon: React.FC<IconSvgProps> = ({ className }) => (
  <SvgFrame className={className}>
    <rect x="2.25" y="2.25" width="5" height="11.5" rx="1.2" />
    <rect x="8.75" y="2.25" width="5" height="11.5" rx="1.2" />
    <path d="M3.75 6h2M4.75 5v2M10.25 9.5h2" />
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

export const NerdPreviewGlobeIcon: React.FC<IconSvgProps> = ({ className }) => (
  <SvgFrame className={className}>
    <circle cx="8" cy="8" r="5.75" />
    <ellipse cx="8" cy="8" rx="2.45" ry="5.75" />
    <path d="M2.5 8h11M3.5 5.25h9M3.5 10.75h9" />
  </SvgFrame>
);

export const NerdSandboxShieldIcon: React.FC<IconSvgProps> = ({ className }) => (
  <SvgFrame className={className}>
    <path d="M8 2 13 4v3.8c0 3.1-2.1 5.2-5 6.2-2.9-1-5-3.1-5-6.2V4Z" />
    <path d="m5.8 8.2 1.5 1.55 2.95-3.1" />
  </SvgFrame>
);

export const NerdMcpPlugIcon: React.FC<IconSvgProps> = ({ className }) => (
  <SvgFrame className={className}>
    <path d="M6 2.75v2.5M10 2.75v2.5M4.25 5.25h7.5v2.2a3.75 3.75 0 0 1-7.5 0Z" />
    <path d="M8 11.25v2.5" />
  </SvgFrame>
);

export const NerdHooksBoltIcon: React.FC<IconSvgProps> = ({ className }) => (
  <SvgFrame className={className}>
    <path d="M8.85 2 4.25 8.65H8L7.15 14l4.6-6.65H8Z" />
  </SvgFrame>
);

export const NerdSkillBookIcon: React.FC<IconSvgProps> = ({ className }) => (
  <SvgFrame className={className}>
    <path d="M3 3.25h4a2 2 0 0 1 1 .3 2 2 0 0 1 1-.3h4v9H9a2 2 0 0 0-1 .3 2 2 0 0 0-1-.3H3Z" />
    <path d="M8 3.55v9" />
  </SvgFrame>
);

export const NerdModelChipIcon: React.FC<IconSvgProps> = ({ className }) => (
  <SvgFrame className={className}>
    <rect x="4.5" y="4.5" width="7" height="7" rx="1.2" />
    <path d="M6.5 2.25v2.25M9.5 2.25v2.25M6.5 11.5v2.25M9.5 11.5v2.25M2.25 6.5h2.25M2.25 9.5h2.25M11.5 6.5h2.25M11.5 9.5h2.25" />
  </SvgFrame>
);

export const NerdInspectorLayersIcon: React.FC<IconSvgProps> = ({ className }) => (
  <SvgFrame className={className}>
    <path d="m8 2.5 5.5 2.9L8 8.3 2.5 5.4Z" />
    <path d="M2.5 8.1 8 11l5.5-2.9M2.5 10.8 8 13.7l5.5-2.9" />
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

export const NerdToolIcon: React.FC<{
  toolName: string;
  className?: string;
}> = ({ toolName, className = "h-3.5 w-3.5" }) => {
  const kind = resolveToolIconKind(toolName);
  switch (kind) {
    case "terminal":
      return <NerdTerminalIcon className={className} />;
    case "git":
      return <NerdGitBranchIcon className={className} />;
    case "web":
      return <NerdPreviewGlobeIcon className={className} />;
    case "mcp":
      return <NerdMcpPlugIcon className={className} />;
    case "read":
      return (
        <SvgFrame className={className}>
          <path d="M4 2.25h5.25L12.5 5.5v8.25H4Z" />
          <path d="M5.75 7.5h4.5M5.75 10h3.5" />
        </SvgFrame>
      );
    case "edit":
      return (
        <SvgFrame className={className}>
          <path d="M9.75 3.25 12.75 6.25l-6.2 6.2H3.5v-3.05Z" />
          <path d="m8.25 4.75 3 3" />
        </SvgFrame>
      );
    case "search":
      return (
        <SvgFrame className={className}>
          <circle cx="7" cy="7" r="4" />
          <path d="m10 10 3.25 3.25" />
        </SvgFrame>
      );
    default:
      return <NerdHooksBoltIcon className={className} />;
  }
};
