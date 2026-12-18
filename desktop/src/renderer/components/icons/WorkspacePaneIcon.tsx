/**
 * 工作区面板图标单一事实源：
 * 供 CodeWorkspace（标题栏/堆叠标签/拖拽幽灵）、WorkspaceRightMenu 与 MiniPaneBadge 共用，
 * 保证同一面板在展开、菜单与最小化三种状态下图标形态、光学档位与字重严格一致。
 */
import React from "react";
import { StickyNote } from "lucide-react";
import { PixelBeeAvatar, type PixelBeeAvatarProps } from "../swarm/PixelBeeAvatar";
import { EqIcon } from "./EquaxisIcons";
import { NerdInspectorLayersIcon } from "./FileTypeIcons";

export type WorkspacePaneIconKind =
  | "chat"
  | "diff"
  | "files"
  | "terminal"
  | "preview"
  | "sidechat"
  | "inspector"
  | "swarm";

export interface WorkspacePaneIconProps {
  pane: WorkspacePaneIconKind;
  size?: number;
  active?: boolean;
  className?: string;
  swarmState?: PixelBeeAvatarProps["state"];
}

export const WorkspacePaneIcon: React.FC<WorkspacePaneIconProps> = ({
  pane,
  size = 14,
  active = false,
  className,
  swarmState
}) => {
  const accentCls = active ? "text-[var(--accent-primary)]" : "";
  const merged = [className, accentCls].filter(Boolean).join(" ") || undefined;
  switch (pane) {
    case "diff":
    case "files":
    case "terminal":
    case "preview":
    case "chat":
      return <EqIcon name={pane} size={size} active={active} className={className} />;
    case "sidechat":
      return <StickyNote size={size} className={`shrink-0 ${merged ?? ""}`.trim()} aria-hidden="true" />;
    case "inspector":
      return <NerdInspectorLayersIcon className={`shrink-0 ${size <= 14 ? "h-3.5 w-3.5" : "h-4 w-4"} ${merged ?? ""}`.trim()} />;
    case "swarm":
      return <PixelBeeAvatar name="coordinator" size={size} state={swarmState} />;
  }
};
