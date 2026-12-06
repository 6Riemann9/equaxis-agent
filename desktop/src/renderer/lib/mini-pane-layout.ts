/**
 * 左右双侧单列自动整理悬浮轨的纯函数布局与辅助工具（零 DOM/React 依赖）。
 */

export type MiniPaneId = "diff" | "files" | "terminal" | "preview" | "sidechat" | "inspector" | "swarm";
export type MiniPaneRailSide = "left" | "right";

export interface MiniRailState {
  sides: Partial<Record<MiniPaneId, MiniPaneRailSide>>;
  order: MiniPaneId[];
}

export const MINI_RAIL_STATE_STORAGE_KEY = "equaxis.desktop.miniRailState.v1";

export const MINI_RAIL_WIDTH = 304;
export const MINI_RAIL_MARGIN = 10;
export const MINI_RAIL_GAP = 8;
export const MINI_PANE_HEADER_HEIGHT = 32;
export const MINI_RAIL_TOOLBAR_HEIGHT = 28;

/**
 * 根据可用工作区宽度与是否同时存在左右双轨，计算每侧悬浮轨的自适应宽度（像素）。
 */
export function computeRailWidth(containerWidth: number, dualActive: boolean): number {
  const safeW = Math.max(240, Math.round(containerWidth));
  if (!dualActive) {
    return Math.min(MINI_RAIL_WIDTH, Math.max(220, safeW - MINI_RAIL_MARGIN * 2));
  }
  return Math.min(MINI_RAIL_WIDTH, Math.max(180, Math.floor((safeW - MINI_RAIL_MARGIN * 2 - 16) / 2)));
}

/**
 * 按停靠侧（左/右）与保存的顺序对当前最小化面板列表进行分区，未指定侧默认归入右侧。
 */
export function partitionMiniPanesBySide(
  minimizedPanes: readonly MiniPaneId[],
  state: MiniRailState
): { left: MiniPaneId[]; right: MiniPaneId[] } {
  const activeSet = new Set<MiniPaneId>(minimizedPanes);
  const seen = new Set<MiniPaneId>();
  const ordered: MiniPaneId[] = [];

  for (const id of state.order) {
    if (activeSet.has(id) && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  for (const id of minimizedPanes) {
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }

  const left: MiniPaneId[] = [];
  const right: MiniPaneId[] = [];
  for (const id of ordered) {
    if (state.sides[id] === "left") {
      left.push(id);
    } else {
      right.push(id);
    }
  }
  return { left, right };
}

/**
 * 将指定悬浮小窗移动到目标侧（left/right）与指定插入下标，返回更新后的双轨状态。
 */
export function moveMiniPaneInRails(
  minimizedPanes: readonly MiniPaneId[],
  state: MiniRailState,
  paneId: MiniPaneId,
  targetSide: MiniPaneRailSide,
  targetIndex?: number
): MiniRailState {
  const { left, right } = partitionMiniPanesBySide(minimizedPanes, state);
  const nextLeft = left.filter((id) => id !== paneId);
  const nextRight = right.filter((id) => id !== paneId);
  const targetList = targetSide === "left" ? nextLeft : nextRight;
  const insertAt =
    targetIndex === undefined
      ? targetList.length
      : Math.max(0, Math.min(targetList.length, targetIndex));
  targetList.splice(insertAt, 0, paneId);

  return {
    sides: {
      ...state.sides,
      [paneId]: targetSide
    },
    order: [...nextLeft, ...nextRight]
  };
}

/**
 * 根据拖拽指针位置计算目标磁吸轨道侧与插入位置下标（忽略正在拖拽的自身卡片）。
 */
export function resolveMiniDragTarget(
  pointerX: number,
  pointerY: number,
  containerRect: { left: number; top: number; width: number; height: number },
  railCardBounds: Record<MiniPaneRailSide, ReadonlyArray<{ id: MiniPaneId; top: number; bottom: number }>>,
  draggedId: MiniPaneId
): { side: MiniPaneRailSide; index: number } {
  const side: MiniPaneRailSide =
    pointerX < containerRect.left + containerRect.width / 2 ? "left" : "right";
  const candidates = (railCardBounds[side] ?? []).filter((card) => card.id !== draggedId);
  let index = 0;
  for (const card of candidates) {
    if ((card.top + card.bottom) / 2 < pointerY) {
      index += 1;
    }
  }
  return { side, index };
}

/**
 * 返回指定小窗处于展开状态时的标准高度（像素）。
 */
export function getMiniPaneExpandedHeight(
  pane: MiniPaneId,
  options?: { previewRunning?: boolean; diffExpanded?: boolean; filePeeking?: boolean }
): number {
  switch (pane) {
    case "diff":
      return options?.diffExpanded ? 248 : 176;
    case "terminal":
      return 192;
    case "inspector":
      return 154;
    case "preview":
      return options?.previewRunning ? 202 : 124;
    case "sidechat":
      return 184;
    case "files":
      return options?.filePeeking ? 212 : 172;
    case "swarm":
      return 192;
  }
}

/**
 * 根据可用容器高度与用户手动折叠偏好，自动计算各小窗的折叠状态：
 * - 用户在 manualCollapsed 中显式指定的展开/折叠状态始终优先尊重；
 * - 未手动设置的小窗按从上到下顺序在可用视口高度内尽量展开（在常规高度 >= 460px 下至少展开前 2 个），
 *   超出预算的后序小窗自动默认折叠为 32px 状态条，避免溢出视口或出现拥挤滚动。
 */
export function computeAutoRailCollapseMap(
  panes: readonly MiniPaneId[],
  containerHeight: number,
  manualCollapsed: Partial<Record<MiniPaneId, boolean>>,
  options?: { previewRunning?: boolean; diffExpanded?: boolean; filePeeking?: boolean }
): Partial<Record<MiniPaneId, boolean>> {
  const safeH = Math.max(200, Math.round(containerHeight));
  const toolbarAllowance = panes.length >= 2 ? MINI_RAIL_TOOLBAR_HEIGHT + MINI_RAIL_GAP : 0;
  const availableH = Math.max(200, safeH - MINI_RAIL_MARGIN * 2 - toolbarAllowance);

  // 先预留所有卡片的最少占位（手动展开卡按展开高，其余按 32px 标题条高）
  let usedH = 0;
  for (let i = 0; i < panes.length; i += 1) {
    const pane = panes[i];
    if (i > 0) usedH += MINI_RAIL_GAP;
    if (manualCollapsed[pane] === false) {
      usedH += getMiniPaneExpandedHeight(pane, options);
    } else {
      usedH += MINI_PANE_HEADER_HEIGHT;
    }
  }

  const result: Partial<Record<MiniPaneId, boolean>> = {};
  let autoExpandedCount = 0;
  const minAutoExpanded = safeH >= 460 ? 2 : 1;

  for (const pane of panes) {
    const manual = manualCollapsed[pane];
    if (manual !== undefined) {
      result[pane] = manual;
      continue;
    }
    const expandedH = getMiniPaneExpandedHeight(pane, options);
    const delta = expandedH - MINI_PANE_HEADER_HEIGHT;
    if (usedH + delta <= availableH || autoExpandedCount < minAutoExpanded) {
      result[pane] = false;
      usedH += delta;
      autoExpandedCount += 1;
    } else {
      result[pane] = true;
    }
  }

  return result;
}

const DEV_SCRIPT_NAME_RE = /^(dev|dev:.+|start|serve|preview|storybook|web|app)$/i;
const NON_DEV_SCRIPT_NAME_RE = /(test|check|lint|typecheck|verify|format|fmt|clean|build|stage|dist)/i;
const DEV_SCRIPT_CMD_RE =
  /\b(vite|next|nuxt|webpack|astro|remix|react-scripts|dev-server|bridge-server)\b/i;

/**
 * 从 package.json 脚本中筛选适合应用预览的开发服务脚本，过滤掉 check/test/lint/build 等非服务脚本。
 */
export function pickPreviewDevScripts<T extends { name: string; command: string }>(
  scripts: readonly T[]
): T[] {
  const primary: T[] = [];
  const secondary: T[] = [];
  for (const script of scripts) {
    const name = String(script?.name ?? "").trim();
    const command = String(script?.command ?? "").trim();
    if (!name || NON_DEV_SCRIPT_NAME_RE.test(name)) {
      continue;
    }
    if (DEV_SCRIPT_NAME_RE.test(name)) {
      primary.push(script);
    } else if (DEV_SCRIPT_CMD_RE.test(command)) {
      secondary.push(script);
    }
  }
  return [...primary, ...secondary];
}

/**
 * 将相对路径拆分为文件名（basename）与父目录，确保窄卡片中优先显示文件名而不是被长前缀截断。
 */
export function splitPathDisplay(filePath: string): { name: string; dir: string } {
  const normalized = String(filePath ?? "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  if (!normalized) return { name: "", dir: "" };
  const idx = normalized.lastIndexOf("/");
  if (idx === -1) return { name: normalized, dir: "" };
  return {
    name: normalized.slice(idx + 1),
    dir: normalized.slice(0, idx)
  };
}

const LOW_PRIORITY_FILE_NAMES = new Set([
  "node_modules",
  "dist",
  "target",
  "build",
  "out",
  "coverage"
]);

/**
 * 将隐藏目录（.git/.github/.pi）与构建产物目录排到末尾，优先呈现核心源码目录与文件。
 */
export function sortMiniFileNodes<
  T extends { name: string; kind: "file" | "dir"; relPath: string }
>(nodes: readonly T[]): T[] {
  const priorityOf = (node: T): number => {
    const name = node.name ?? "";
    const lower = name.toLowerCase();
    if (name.startsWith(".") || LOW_PRIORITY_FILE_NAMES.has(lower)) {
      return 2;
    }
    return node.kind === "dir" ? 0 : 1;
  };
  return [...nodes].sort((a, b) => {
    const pa = priorityOf(a);
    const pb = priorityOf(b);
    if (pa !== pb) return pa - pb;
    return a.name.localeCompare(b.name);
  });
}
