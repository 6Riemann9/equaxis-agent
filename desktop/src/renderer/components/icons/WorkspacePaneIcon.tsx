/**
 * 工作区面板图标单一事实源：
 * 供 CodeWorkspace（标题栏/堆叠标签/拖拽幽灵/顶栏 Swarm 切换）、WorkspaceRightMenu 与 MiniPaneBadge 共用，
 * 保证同一面板在展开、菜单与最小化三种状态下图标形态、光学档位与字重严格一致。
 *
 * Swarm 双层语义规范：
 * - 功能导航与面板切换（本组件）：统一使用三联蜂巢 `<EqIcon name="swarm" />`。
 * - Agent 身份、头像与实时协作场景（SwarmHiveGraph / SwarmBoardFeed / SidebarSwarmBucket 等）：保留 PixelBeeAvatar。
 */
import React from "react";
import { StickyNote } from "lucide-react";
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
}

export const WorkspacePaneIcon: React.FC<WorkspacePaneIconProps> = ({
  pane,
  size = 14,
  active = false,
  className
}) => {
  const accentCls = active ? "text-[var(--accent-primary)]" : "";
  const merged = [className, accentCls].filter(Boolean).join(" ") || undefined;
  switch (pane) {
    case "diff":
    case "files":
    case "terminal":
    case "preview":
    case "chat":
    case "swarm":
      return <EqIcon name={pane} size={size} active={active} className={className} />;
    case "sidechat":
      return <StickyNote size={size} className={`shrink-0 ${merged ?? ""}`.trim()} aria-hidden="true" />;
    case "inspector":
      return <NerdInspectorLayersIcon className={`shrink-0 ${size <= 14 ? "h-3.5 w-3.5" : "h-4 w-4"} ${merged ?? ""}`.trim()} />;
  }
};
