/**
 * 窗格单行标题栏槽位上下文：
 * 允许 `FilesEditorPane` / `ChangesPane` 等面板将其顶栏操作直接 Portal 进 `CodeWorkspace`
 * 外层 `pane-header` 的同一行，彻底消除双层标题栏与重复的 `...` 菜单。
 * 独立渲染或 SSR 时无槽位，自动回退为面板内联顶栏。
 */

import React, { createContext, useContext } from "react";

export const PaneHeaderSlotContext = createContext<HTMLDivElement | null>(null);

export function usePaneHeaderSlot(): HTMLDivElement | null {
  return useContext(PaneHeaderSlotContext);
}
