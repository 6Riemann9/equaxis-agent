import React from "react";

export interface EquaxisIconProps {
  className?: string;
  /** 激活态亮起主题双色底衬（accent-primary）与 EquaxisMark 同源翡翠锚点（mark-accent） */
  active?: boolean;
}

const ACCENT_ANCHOR = "var(--mark-accent, #10B981)";
const DUO_ACTIVE_FILL = "color-mix(in srgb, var(--accent-primary) 15%, transparent)";

const EqSvg: React.FC<{
  className?: string;
  children: React.ReactNode;
}> = ({ className = "h-4 w-4", children }) => (
  <svg
    viewBox="0 0 18 18"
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

function AnchorDot({ cx, cy, r = 1.35, active }: { cx: number; cy: number; r?: number; active?: boolean }) {
  return (
    <circle
      cx={cx}
      cy={cy}
      r={active ? r : r - 0.15}
      fill={active ? ACCENT_ANCHOR : "currentColor"}
      opacity={active ? 1 : 0.48}
      stroke="none"
    />
  );
}

function duoProps(active?: boolean) {
  return active
    ? { fill: DUO_ACTIVE_FILL, opacity: 1, stroke: "none" }
    : { fill: "currentColor", opacity: 0.06, stroke: "none" };
}

/** 对话模式（Chat） */
export const EqChatIcon: React.FC<EquaxisIconProps> = ({ className, active }) => (
  <EqSvg className={className}>
    <path
      d="M3 5.2A2.2 2.2 0 0 1 5.2 3h7.6A2.2 2.2 0 0 1 15 5.2v5.4a2.2 2.2 0 0 1-2.2 2.2H7.6L4.2 15.2v-2.4H5.2A2.2 2.2 0 0 1 3 10.6Z"
      {...duoProps(active)}
    />
    <path d="M3 5.2A2.2 2.2 0 0 1 5.2 3h7.6A2.2 2.2 0 0 1 15 5.2v5.4a2.2 2.2 0 0 1-2.2 2.2H7.6L4.2 15.2v-2.4A2.2 2.2 0 0 1 3 10.6Z" />
    <path d="M6.2 7.8h3.4" />
    <AnchorDot cx={12} cy={7.8} active={active} />
  </EqSvg>
);

/** 代码工作区（Code） */
export const EqCodeIcon: React.FC<EquaxisIconProps> = ({ className, active }) => (
  <EqSvg className={className}>
    <rect x="2.5" y="3.2" width="13" height="11.6" rx="2.4" {...duoProps(active)} />
    <rect x="2.5" y="3.2" width="13" height="11.6" rx="2.4" />
    <path d="M7.2 6.8 5 9l2.2 2.2M10.8 6.8 13 9l-2.2 2.2" />
    <AnchorDot cx={9} cy={9} r={1.15} active={active} />
  </EqSvg>
);

/** 任务中心（Scheduled / Task Center） */
export const EqTasksIcon: React.FC<EquaxisIconProps> = ({ className, active }) => (
  <EqSvg className={className}>
    <rect x="3" y="3" width="12" height="12" rx="2.4" {...duoProps(active)} />
    <rect x="3" y="3" width="12" height="12" rx="2.4" />
    <path d="M6.2 7h5.6M6.2 11h3.2" />
    <AnchorDot cx={11.8} cy={11} active={active} />
  </EqSvg>
);

/** 可观测性（Observability） */
export const EqObservabilityIcon: React.FC<EquaxisIconProps> = ({ className, active }) => (
  <EqSvg className={className}>
    <circle cx="9" cy="9" r="6.2" {...duoProps(active)} />
    <path d="M2.8 9h2.7l1.7-3.4 2.5 6.8 1.6-3.4h3.9" />
    <AnchorDot cx={14.2} cy={5.2} active={active} />
  </EqSvg>
);

/** 自定义（Customize） */
export const EqCustomizeIcon: React.FC<EquaxisIconProps> = ({ className, active }) => (
  <EqSvg className={className}>
    <rect x="2.8" y="3.5" width="12.4" height="11" rx="2.4" {...duoProps(active)} />
    <path d="M3 6.2h7.5M14.5 6.2H15M3 11.8h2.5M9.5 11.8H15" />
    <circle
      cx="12.5"
      cy="6.2"
      r="1.8"
      fill={active ? ACCENT_ANCHOR : "none"}
      stroke={active ? ACCENT_ANCHOR : "currentColor"}
    />
    <circle cx="7.5" cy="11.8" r="1.8" />
  </EqSvg>
);

/** 文件树 / 项目目录（Files） */
export const EqFilesIcon: React.FC<EquaxisIconProps> = ({ className, active }) => (
  <EqSvg className={className}>
    <path
      d="M2.6 5.2A1.8 1.8 0 0 1 4.4 3.4h3.1l1.5 1.6h4.6a1.8 1.8 0 0 1 1.8 1.8v6a1.8 1.8 0 0 1-1.8 1.8H4.4a1.8 1.8 0 0 1-1.8-1.8Z"
      {...duoProps(active)}
    />
    <path d="M2.6 5.2A1.8 1.8 0 0 1 4.4 3.4h3.1l1.5 1.6h4.6a1.8 1.8 0 0 1 1.8 1.8v6a1.8 1.8 0 0 1-1.8 1.8H4.4a1.8 1.8 0 0 1-1.8-1.8Z" />
    <AnchorDot cx={12.2} cy={11.2} active={active} />
  </EqSvg>
);

/** 代码变更（Changes / Diff） */
export const EqDiffIcon: React.FC<EquaxisIconProps> = ({ className, active }) => (
  <EqSvg className={className}>
    <rect x="2.8" y="2.8" width="12.4" height="12.4" rx="2.4" {...duoProps(active)} />
    <rect x="2.8" y="2.8" width="12.4" height="12.4" rx="2.4" />
    <path d="M9 5.5v4.2M6.9 7.6h4.2" stroke={active ? ACCENT_ANCHOR : "currentColor"} />
    <path d="M6.9 12.2h4.2" />
  </EqSvg>
);

/** 终端（Terminal） */
export const EqTerminalIcon: React.FC<EquaxisIconProps> = ({ className, active }) => (
  <EqSvg className={className}>
    <rect x="2.5" y="3.2" width="13" height="11.6" rx="2.4" {...duoProps(active)} />
    <rect x="2.5" y="3.2" width="13" height="11.6" rx="2.4" />
    <path d="M5.6 6.8 8 9l-2.4 2.2" />
    <path d="M9.6 11.2h2.8" stroke={active ? ACCENT_ANCHOR : "currentColor"} />
  </EqSvg>
);

/** 应用预览（Preview） */
export const EqPreviewIcon: React.FC<EquaxisIconProps> = ({ className, active }) => (
  <EqSvg className={className}>
    <rect x="2.5" y="3.2" width="13" height="11.6" rx="2.4" {...duoProps(active)} />
    <rect x="2.5" y="3.2" width="13" height="11.6" rx="2.4" />
    <path d="M2.8 6.8h12.4" />
    <AnchorDot cx={5.4} cy={5} r={0.9} active={active} />
    <path
      d="M7.8 9.2 11 10.9 7.8 12.6Z"
      fill={active ? ACCENT_ANCHOR : "none"}
      stroke={active ? ACCENT_ANCHOR : "currentColor"}
      strokeLinejoin="round"
    />
  </EqSvg>
);

/** 蜂群协作（Swarm） */
export const EqSwarmIcon: React.FC<EquaxisIconProps> = ({ className, active }) => (
  <EqSvg className={className}>
    <path d="M9 3.2 13.8 6v6L9 14.8 4.2 12V6Z" {...duoProps(active)} />
    <path d="M9 3.2 13.8 6v6L9 14.8 4.2 12V6Z" />
    <path d="M9 9V3.4M9 9l4.6 2.8M9 9l-4.6 2.8" opacity={0.45} />
    <AnchorDot cx={9} cy={9} r={1.7} active={active} />
  </EqSvg>
);

/** 沙箱安全（Sandbox） */
export const EqSandboxIcon: React.FC<EquaxisIconProps> = ({ className, active }) => (
  <EqSvg className={className}>
    <path
      d="M9 2.6 14.4 4.8v4.3c0 3.3-2.2 5.4-5.4 6.5-3.2-1.1-5.4-3.2-5.4-6.5V4.8Z"
      {...duoProps(active)}
    />
    <path d="M9 2.6 14.4 4.8v4.3c0 3.3-2.2 5.4-5.4 6.5-3.2-1.1-5.4-3.2-5.4-6.5V4.8Z" />
    <path d="M6.8 9.1 8.4 10.7 11.5 7.4" stroke={active ? ACCENT_ANCHOR : "currentColor"} />
  </EqSvg>
);

/** 新建或打开项目（New Project） */
export const EqNewProjectIcon: React.FC<EquaxisIconProps> = ({ className, active }) => (
  <EqSvg className={className}>
    <path
      d="M2.6 5.2A1.8 1.8 0 0 1 4.4 3.4h3l1.5 1.6h4.7a1.8 1.8 0 0 1 1.8 1.8v2.2H2.6Z"
      {...duoProps(active)}
    />
    <path d="M9.6 14.6H4.4a1.8 1.8 0 0 1-1.8-1.8V5.2A1.8 1.8 0 0 1 4.4 3.4h3l1.5 1.6h4.7a1.8 1.8 0 0 1 1.8 1.8v2.4" />
    <path d="M13 10.6v4.4M10.8 12.8h4.4" stroke={active ? ACCENT_ANCHOR : "currentColor"} />
  </EqSvg>
);
