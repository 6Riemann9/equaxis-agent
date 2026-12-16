import type { WorkspacePaneId } from "../../shared/protocol";

export type SplitDirection = "horizontal" | "vertical";

export type PaneDropZone =
  | "left"
  | "right"
  | "top"
  | "bottom"
  | "center"
  | "root-left"
  | "root-right"
  | "root-top"
  | "root-bottom";

export interface SplitLayoutLeaf {
  type: "leaf";
  id: string;
  pane: WorkspacePaneId;
}

export interface SplitLayoutBranch {
  type: "split";
  id: string;
  direction: SplitDirection;
  ratio: number;
  first: SplitLayoutNode;
  second: SplitLayoutNode;
}

export type SplitLayoutNode = SplitLayoutLeaf | SplitLayoutBranch;

const VALID_PANES: ReadonlySet<string> = new Set<WorkspacePaneId>([
  "chat",
  "diff",
  "files",
  "terminal",
  "preview",
  "sidechat",
  "inspector",
  "swarm"
]);

const CANONICAL_PANE_ORDER: readonly WorkspacePaneId[] = [
  "chat",
  "diff",
  "files",
  "terminal",
  "preview",
  "sidechat",
  "inspector",
  "swarm"
];

export const SESSION_PANE_PREFIX = "session:";

export function isSessionPaneId(pane: string): pane is `session:${string}` {
  return pane.startsWith(SESSION_PANE_PREFIX) && pane.length > SESSION_PANE_PREFIX.length;
}

export function makeSessionPaneId(sessionId: string): WorkspacePaneId {
  return `${SESSION_PANE_PREFIX}${sessionId}` as WorkspacePaneId;
}

export function extractSessionPaneId(pane: WorkspacePaneId): string | null {
  return isSessionPaneId(pane) ? pane.slice(SESSION_PANE_PREFIX.length) : null;
}

export function isValidWorkspacePane(pane: string): pane is WorkspacePaneId {
  return VALID_PANES.has(pane) || isSessionPaneId(pane);
}

export function collectOpenSessionIds(root: SplitLayoutNode | null | undefined): string[] {
  if (!root) return [];
  const out: string[] = [];
  for (const pane of collectPanes(root)) {
    const sid = extractSessionPaneId(pane);
    if (sid) out.push(sid);
  }
  return out;
}

export const MIN_CHAT_PANE_WIDTH = 340;
export const MIN_AUX_PANE_WIDTH = 240;
export const MIN_AUX_PANE_HEIGHT = 160;
const SPLITTER_GAP_PX = 6;

export function clampRatio(ratio: number, min = 0.12, max = 0.88): number {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return 0.5;
  const clamped = Math.min(max, Math.max(min, ratio));
  return Math.round(clamped * 10000) / 10000;
}

/** 结合容器像素尺寸与子窗格最小可用宽度/高度钳制分屏比例，避免拖出极窄纸片窗格 */
export function clampSplitRatioForSize(
  rawRatio: number,
  containerPx: number,
  minFirstPx = MIN_AUX_PANE_WIDTH,
  minSecondPx = MIN_AUX_PANE_WIDTH
): number {
  if (typeof containerPx !== "number" || !Number.isFinite(containerPx) || containerPx <= 0) {
    return clampRatio(rawRatio);
  }
  const avail = Math.max(1, containerPx - SPLITTER_GAP_PX);
  const totalMin = minFirstPx + minSecondPx;
  if (avail <= totalMin) {
    const proportional = totalMin > 0 ? minFirstPx / totalMin : 0.5;
    return clampRatio(proportional, 0.12, 0.88);
  }
  const minR = Math.max(0.12, Math.min(0.85, minFirstPx / avail));
  const maxR = Math.min(0.88, Math.max(minR, 1 - minSecondPx / avail));
  return clampRatio(rawRatio, minR, maxR);
}

/** 统一基于 Math.round 与 [0, 100] 钳制计算分割线 aria-valuemin / aria-valuemax 百分比边界，确保与 aria-valuenow 单调一致 */
export function computeSplitAriaBounds(
  minRatio: number,
  maxRatio: number
): { min: number; max: number } {
  const safeMin = typeof minRatio === "number" && Number.isFinite(minRatio) ? minRatio : 0.12;
  const safeMax = typeof maxRatio === "number" && Number.isFinite(maxRatio) ? maxRatio : 0.88;
  const low = Math.min(safeMin, safeMax);
  const high = Math.max(safeMin, safeMax);
  const minPct = Math.max(0, Math.min(100, Math.round(low * 100)));
  const maxPct = Math.max(minPct, Math.min(100, Math.round(high * 100)));
  return { min: minPct, max: maxPct };
}

function countLeaves(node: SplitLayoutNode): number {
  return node.type === "leaf" ? 1 : countLeaves(node.first) + countLeaves(node.second);
}

export function collectPanes(root: SplitLayoutNode): WorkspacePaneId[] {
  if (root.type === "leaf") {
    return [root.pane];
  }
  return [...collectPanes(root.first), ...collectPanes(root.second)];
}

export function containsPane(root: SplitLayoutNode, pane: WorkspacePaneId): boolean {
  if (root.type === "leaf") {
    return root.pane === pane;
  }
  return containsPane(root.first, pane) || containsPane(root.second, pane);
}

export function createLeaf(pane: WorkspacePaneId): SplitLayoutLeaf {
  return {
    type: "leaf",
    id: `leaf:${pane}`,
    pane
  };
}

function makeSplitId(
  direction: SplitDirection,
  first: SplitLayoutNode,
  second: SplitLayoutNode
): string {
  return `split:${direction}:${collectPanes(first).join("+")}__${collectPanes(second).join("+")}`;
}

export function createSplit(
  direction: SplitDirection,
  ratio: number,
  first: SplitLayoutNode,
  second: SplitLayoutNode
): SplitLayoutBranch {
  return {
    type: "split",
    id: makeSplitId(direction, first, second),
    direction,
    ratio: clampRatio(ratio),
    first,
    second
  };
}

export function createDefaultLayout(): SplitLayoutNode {
  return createLeaf("chat");
}

function replaceLeaf(
  node: SplitLayoutNode,
  targetPane: WorkspacePaneId,
  replacement: SplitLayoutNode
): SplitLayoutNode {
  if (node.type === "leaf") {
    return node.pane === targetPane ? replacement : node;
  }
  const nextFirst = replaceLeaf(node.first, targetPane, replacement);
  const nextSecond = replaceLeaf(node.second, targetPane, replacement);
  if (nextFirst === node.first && nextSecond === node.second) {
    return node;
  }
  return createSplit(node.direction, node.ratio, nextFirst, nextSecond);
}

function removeLeaf(node: SplitLayoutNode, pane: WorkspacePaneId): SplitLayoutNode | null {
  if (node.type === "leaf") {
    return node.pane === pane ? null : node;
  }
  const nextFirst = removeLeaf(node.first, pane);
  const nextSecond = removeLeaf(node.second, pane);
  if (!nextFirst) return nextSecond;
  if (!nextSecond) return nextFirst;
  if (nextFirst === node.first && nextSecond === node.second) {
    return node;
  }
  return createSplit(node.direction, node.ratio, nextFirst, nextSecond);
}

/** 在不重建分屏分支 id 的前提下裁剪渲染树中的指定叶子，确保折叠视图分隔条仍能命中持久化分支 */
function pruneLeafPreservingIds(node: SplitLayoutNode, pane: WorkspacePaneId): SplitLayoutNode | null {
  if (node.type === "leaf") {
    return node.pane === pane ? null : node;
  }
  const nextFirst = pruneLeafPreservingIds(node.first, pane);
  const nextSecond = pruneLeafPreservingIds(node.second, pane);
  if (!nextFirst) return nextSecond;
  if (!nextSecond) return nextFirst;
  if (nextFirst === node.first && nextSecond === node.second) {
    return node;
  }
  return {
    ...node,
    first: nextFirst,
    second: nextSecond
  };
}

function swapLeafPanes(
  node: SplitLayoutNode,
  paneA: WorkspacePaneId,
  paneB: WorkspacePaneId
): SplitLayoutNode {
  if (node.type === "leaf") {
    if (node.pane === paneA) return createLeaf(paneB);
    if (node.pane === paneB) return createLeaf(paneA);
    return node;
  }
  const nextFirst = swapLeafPanes(node.first, paneA, paneB);
  const nextSecond = swapLeafPanes(node.second, paneA, paneB);
  if (nextFirst === node.first && nextSecond === node.second) {
    return node;
  }
  return createSplit(node.direction, node.ratio, nextFirst, nextSecond);
}

function insertAdaptive(
  node: SplitLayoutNode,
  pane: WorkspacePaneId,
  parentDir: SplitDirection,
  ratioOverride?: number
): SplitLayoutNode {
  if (node.type === "leaf") {
    const nextDir: SplitDirection = parentDir === "vertical" ? "horizontal" : "vertical";
    return createSplit(nextDir, ratioOverride ?? 0.52, node, createLeaf(pane));
  }
  // 辅助区出现多叶子嵌套时，优先切分叶子更少（空间更充裕）的一侧，避免单边持续递归切出极窄条带
  const firstLeaves = countLeaves(node.first);
  const secondLeaves = countLeaves(node.second);
  if (firstLeaves < secondLeaves) {
    const nextFirst = insertAdaptive(node.first, pane, node.direction, ratioOverride);
    return createSplit(node.direction, node.ratio, nextFirst, node.second);
  }
  const nextSecond = insertAdaptive(node.second, pane, node.direction, ratioOverride);
  return createSplit(node.direction, node.ratio, node.first, nextSecond);
}

export function insertPane(
  root: SplitLayoutNode,
  pane: WorkspacePaneId,
  opts?: {
    direction?: SplitDirection;
    position?: "first" | "second";
    ratio?: number;
    targetPane?: WorkspacePaneId;
  }
): SplitLayoutNode {
  if (containsPane(root, pane)) {
    return root;
  }

  const leaf = createLeaf(pane);

  if (opts?.targetPane && containsPane(root, opts.targetPane)) {
    const dir = opts.direction ?? "horizontal";
    const ratio = opts.ratio ?? 0.5;
    const replacement =
      opts.position === "first"
        ? createSplit(dir, ratio, leaf, createLeaf(opts.targetPane))
        : createSplit(dir, ratio, createLeaf(opts.targetPane), leaf);
    return replaceLeaf(root, opts.targetPane, replacement);
  }

  if (opts?.direction) {
    const ratio = opts.ratio ?? 0.5;
    return opts.position === "first"
      ? createSplit(opts.direction, ratio, leaf, root)
      : createSplit(opts.direction, ratio, root, leaf);
  }

  if (root.type === "leaf") {
    return createSplit("horizontal", opts?.ratio ?? 0.56, root, leaf);
  }

  if (root.direction === "horizontal") {
    const nextSecond = insertAdaptive(root.second, pane, "horizontal", opts?.ratio ?? 0.52);
    return createSplit("horizontal", root.ratio, root.first, nextSecond);
  }

  // 当根部是上下切分（例如底部停靠了终端）时，优先在上方主区做水平切分
  const nextFirst =
    root.first.type === "leaf"
      ? createSplit("horizontal", opts?.ratio ?? 0.56, root.first, leaf)
      : insertPane(root.first, pane, opts);
  return createSplit(root.direction, root.ratio, nextFirst, root.second);
}

export function removePane(root: SplitLayoutNode, pane: WorkspacePaneId): SplitLayoutNode {
  return removeLeaf(root, pane) ?? createDefaultLayout();
}

export function setSplitRatio(
  root: SplitLayoutNode,
  splitId: string,
  ratio: number
): SplitLayoutNode {
  if (root.type === "leaf") {
    return root;
  }
  if (root.id === splitId) {
    const clamped = clampRatio(ratio);
    if (clamped === root.ratio) return root;
    return {
      ...root,
      ratio: clamped
    };
  }
  const nextFirst = setSplitRatio(root.first, splitId, ratio);
  const nextSecond = setSplitRatio(root.second, splitId, ratio);
  if (nextFirst === root.first && nextSecond === root.second) {
    return root;
  }
  return {
    ...root,
    first: nextFirst,
    second: nextSecond
  };
}

export function movePane(
  root: SplitLayoutNode,
  sourcePane: WorkspacePaneId,
  targetPane: WorkspacePaneId | null,
  zone: PaneDropZone
): SplitLayoutNode {
  if (!containsPane(root, sourcePane)) {
    return root;
  }

  if (zone === "center") {
    if (!targetPane || sourcePane === targetPane || !containsPane(root, targetPane)) {
      return root;
    }
    return swapLeafPanes(root, sourcePane, targetPane);
  }

  const withoutSource = removeLeaf(root, sourcePane);
  if (!withoutSource) {
    return createLeaf(sourcePane);
  }

  const sourceLeaf = createLeaf(sourcePane);

  switch (zone) {
    case "root-left":
      return createSplit("horizontal", 0.38, sourceLeaf, withoutSource);
    case "root-right":
      return createSplit("horizontal", 0.62, withoutSource, sourceLeaf);
    case "root-top":
      return createSplit("vertical", 0.35, sourceLeaf, withoutSource);
    case "root-bottom":
      return createSplit("vertical", 0.65, withoutSource, sourceLeaf);
  }

  if (!targetPane || sourcePane === targetPane || !containsPane(withoutSource, targetPane)) {
    return root;
  }

  const targetLeaf = createLeaf(targetPane);
  let replacement: SplitLayoutNode;
  switch (zone) {
    case "left":
      replacement = createSplit("horizontal", 0.5, sourceLeaf, targetLeaf);
      break;
    case "right":
      replacement = createSplit("horizontal", 0.5, targetLeaf, sourceLeaf);
      break;
    case "top":
      replacement = createSplit("vertical", 0.5, sourceLeaf, targetLeaf);
      break;
    case "bottom":
      replacement = createSplit("vertical", 0.5, targetLeaf, sourceLeaf);
      break;
  }

  return replaceLeaf(withoutSource, targetPane, replacement);
}

export function toggleParentSplitDirection(
  root: SplitLayoutNode,
  pane: WorkspacePaneId
): SplitLayoutNode {
  if (root.type === "leaf") {
    return root;
  }
  const hasDirectChild =
    (root.first.type === "leaf" && root.first.pane === pane) ||
    (root.second.type === "leaf" && root.second.pane === pane);

  if (hasDirectChild) {
    const nextDir: SplitDirection = root.direction === "horizontal" ? "vertical" : "horizontal";
    return createSplit(nextDir, root.ratio, root.first, root.second);
  }

  const nextFirst = toggleParentSplitDirection(root.first, pane);
  const nextSecond = toggleParentSplitDirection(root.second, pane);
  if (nextFirst === root.first && nextSecond === root.second) {
    return root;
  }
  return createSplit(root.direction, root.ratio, nextFirst, nextSecond);
}

export function resetPaneLayout(openPanes: WorkspacePaneId[]): SplitLayoutNode {
  const unique: WorkspacePaneId[] = [];
  for (const pane of openPanes) {
    if (isValidWorkspacePane(pane) && !unique.includes(pane)) {
      unique.push(pane);
    }
  }
  if (unique.length === 0) {
    return createDefaultLayout();
  }
  const rank = (p: WorkspacePaneId): number => {
    const idx = CANONICAL_PANE_ORDER.indexOf(p);
    return idx === -1 ? 0.5 : idx;
  };
  unique.sort((a, b) => rank(a) - rank(b));
  let layout: SplitLayoutNode = createLeaf(unique[0]);
  for (let i = 1; i < unique.length; i += 1) {
    layout = insertPane(layout, unique[i]);
  }
  return layout;
}

/** 将窗格插入（或若已存在则移动）到指定目标窗格与停靠方位，支持任意数量会话窗格平铺 */
export function insertPaneAtZone(
  root: SplitLayoutNode,
  pane: WorkspacePaneId,
  targetPane: WorkspacePaneId | null,
  zone: PaneDropZone
): SplitLayoutNode {
  if (containsPane(root, pane)) {
    return movePane(root, pane, targetPane, zone);
  }

  const incomingLeaf = createLeaf(pane);

  if (zone === "center") {
    if (targetPane && containsPane(root, targetPane)) {
      return replaceLeaf(root, targetPane, incomingLeaf);
    }
    return root.type === "leaf" ? incomingLeaf : root;
  }

  switch (zone) {
    case "root-left":
      return createSplit("horizontal", 0.5, incomingLeaf, root);
    case "root-right":
      return createSplit("horizontal", 0.5, root, incomingLeaf);
    case "root-top":
      return createSplit("vertical", 0.5, incomingLeaf, root);
    case "root-bottom":
      return createSplit("vertical", 0.5, root, incomingLeaf);
  }

  const effTarget =
    targetPane && containsPane(root, targetPane)
      ? targetPane
      : root.type === "leaf"
        ? root.pane
        : null;

  if (!effTarget) {
    return createSplit(
      zone === "top" || zone === "bottom" ? "vertical" : "horizontal",
      0.5,
      zone === "left" || zone === "top" ? incomingLeaf : root,
      zone === "left" || zone === "top" ? root : incomingLeaf
    );
  }

  const targetLeaf = createLeaf(effTarget);
  let replacement: SplitLayoutNode;
  switch (zone) {
    case "left":
      replacement = createSplit("horizontal", 0.5, incomingLeaf, targetLeaf);
      break;
    case "right":
      replacement = createSplit("horizontal", 0.5, targetLeaf, incomingLeaf);
      break;
    case "top":
      replacement = createSplit("vertical", 0.5, incomingLeaf, targetLeaf);
      break;
    case "bottom":
      replacement = createSplit("vertical", 0.5, targetLeaf, incomingLeaf);
      break;
  }
  return replaceLeaf(root, effTarget, replacement);
}

/** 切换主会话焦点时将原主槽位与已打开的分屏会话槽位原地互换，保证画面各框体位置不变且不重复 */
export function swapSessionLeafWithPrimary(
  root: SplitLayoutNode,
  nextActiveSessionId: string,
  prevActiveSessionId: string | null
): SplitLayoutNode {
  const nextLeafPane = makeSessionPaneId(nextActiveSessionId);
  if (!containsPane(root, nextLeafPane)) {
    return root;
  }
  const hasPrimary = containsPane(root, "chat");
  const canMovePrevToLeaf = Boolean(
    hasPrimary &&
      prevActiveSessionId &&
      prevActiveSessionId !== nextActiveSessionId &&
      !containsPane(root, makeSessionPaneId(prevActiveSessionId))
  );
  const replacementForPrimary =
    canMovePrevToLeaf && prevActiveSessionId
      ? createLeaf(makeSessionPaneId(prevActiveSessionId))
      : null;

  const mapNode = (node: SplitLayoutNode): SplitLayoutNode => {
    if (node.type === "leaf") {
      if (node.pane === nextLeafPane) return createLeaf("chat");
      if (node.pane === "chat" && replacementForPrimary) return replacementForPrimary;
      return node;
    }
    const nextFirst = mapNode(node.first);
    const nextSecond = mapNode(node.second);
    if (nextFirst === node.first && nextSecond === node.second) return node;
    return createSplit(node.direction, node.ratio, nextFirst, nextSecond);
  };

  if (hasPrimary && !replacementForPrimary) {
    const withoutDup = removeLeaf(root, nextLeafPane);
    return withoutDup ?? createDefaultLayout();
  }
  return mapNode(root);
}

export function validateAndNormalizeLayout(
  raw: unknown,
  opts?: { stripSessionPanes?: boolean }
): SplitLayoutNode {
  const seen = new Set<WorkspacePaneId>();
  const stripSessions = Boolean(opts?.stripSessionPanes);

  const walk = (node: unknown): SplitLayoutNode | null => {
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      return null;
    }
    const rec = node as Record<string, unknown>;
    if (rec.type === "leaf") {
      const pane = rec.pane;
      if (typeof pane !== "string" || !isValidWorkspacePane(pane)) {
        return null;
      }
      if (stripSessions && isSessionPaneId(pane)) {
        return null;
      }
      const typedPane = pane;
      if (seen.has(typedPane)) {
        return null;
      }
      seen.add(typedPane);
      return createLeaf(typedPane);
    }

    if (rec.type === "split") {
      const dir: SplitDirection = rec.direction === "vertical" ? "vertical" : "horizontal";
      const ratio = typeof rec.ratio === "number" ? clampRatio(rec.ratio) : 0.5;
      const first = walk(rec.first);
      const second = walk(rec.second);
      if (first && second) {
        return createSplit(dir, ratio, first, second);
      }
      return first ?? second;
    }

    return null;
  };

  return walk(raw) ?? createDefaultLayout();
}

/**
 * 关闭目标窗格；若关闭 `"chat"` 且布局中仍有分屏会话窗格 `session:*`，
 * 将首个剩余会话原地晋升为主 `"chat"` 锚点，避免退化后再次拖入会话导致幽灵复活。
 */
export function promoteSessionToPrimary(
  root: SplitLayoutNode,
  closedPane: WorkspacePaneId = "chat"
): { layout: SplitLayoutNode; promotedSessionId: string | null } {
  const withoutClosed = removeLeaf(root, closedPane);
  if (!withoutClosed) {
    return { layout: createDefaultLayout(), promotedSessionId: null };
  }
  if (closedPane === "chat") {
    const remainingSessionIds = collectOpenSessionIds(withoutClosed);
    const promotedSessionId = remainingSessionIds[0] ?? null;
    if (promotedSessionId) {
      const promotedLeaf = makeSessionPaneId(promotedSessionId);
      return {
        layout: replaceLeaf(withoutClosed, promotedLeaf, createLeaf("chat")),
        promotedSessionId
      };
    }
  }
  return { layout: withoutClosed, promotedSessionId: null };
}

/**
 * 从布局树中清理不在有效会话集合内的 `session:*` 窗格，防止跨项目或已删会话残留。
 */
export function pruneInvalidSessionPanes(
  root: SplitLayoutNode,
  validSessionIds: ReadonlySet<string>
): SplitLayoutNode {
  const walk = (node: SplitLayoutNode): SplitLayoutNode | null => {
    if (node.type === "leaf") {
      const sid = extractSessionPaneId(node.pane);
      if (sid && !validSessionIds.has(sid)) {
        return null;
      }
      return node;
    }
    const nextFirst = walk(node.first);
    const nextSecond = walk(node.second);
    if (!nextFirst) return nextSecond;
    if (!nextSecond) return nextFirst;
    if (nextFirst === node.first && nextSecond === node.second) return node;
    return createSplit(node.direction, node.ratio, nextFirst, nextSecond);
  };
  return walk(root) ?? createDefaultLayout();
}

export type DockSide = "left" | "right" | "top" | "bottom";

export function getPaneDockSide(
  root: SplitLayoutNode,
  pane: WorkspacePaneId
): DockSide | null {
  if (root.type === "leaf") {
    return null;
  }
  if (root.first.type === "leaf" && root.first.pane === pane) {
    return root.direction === "horizontal" ? "left" : "top";
  }
  if (root.second.type === "leaf" && root.second.pane === pane) {
    return root.direction === "horizontal" ? "right" : "bottom";
  }
  return getPaneDockSide(root.first, pane) ?? getPaneDockSide(root.second, pane);
}

export interface EstimatedPaneRect {
  width: number;
  height: number;
}

/** 估算给定容器像素尺寸下，当前分屏树每个叶子窗格的实际渲染宽高 */
export function estimatePaneRects(
  root: SplitLayoutNode,
  width: number,
  height: number
): Map<WorkspacePaneId, EstimatedPaneRect> {
  const out = new Map<WorkspacePaneId, EstimatedPaneRect>();
  const walk = (node: SplitLayoutNode, w: number, h: number) => {
    if (node.type === "leaf") {
      out.set(node.pane, { width: Math.round(w), height: Math.round(h) });
      return;
    }
    if (node.direction === "horizontal") {
      const avail = Math.max(0, w - SPLITTER_GAP_PX);
      const w1 = avail * node.ratio;
      const w2 = avail - w1;
      walk(node.first, w1, h);
      walk(node.second, w2, h);
    } else {
      const avail = Math.max(0, h - SPLITTER_GAP_PX);
      const h1 = avail * node.ratio;
      const h2 = avail - h1;
      walk(node.first, w, h1);
      walk(node.second, w, h2);
    }
  };
  walk(root, Math.max(0, width), Math.max(0, height));
  return out;
}

export interface AdaptiveWorkspaceView {
  layout: SplitLayoutNode;
  hostPane: WorkspacePaneId | null;
  stackedPanes: WorkspacePaneId[];
  activeStackedPane: WorkspacePaneId | null;
}

const FOLD_PRIORITY_ORDER: readonly WorkspacePaneId[] = [
  "swarm",
  "inspector",
  "preview",
  "sidechat",
  "diff",
  "files",
  "terminal"
];

function foldPriorityScore(pane: WorkspacePaneId): number {
  const idx = FOLD_PRIORITY_ORDER.indexOf(pane);
  return idx !== -1 ? idx : 10;
}

/** 计算分屏子树沿指定方向所需保证的最小像素尺寸（含分隔条间距） */
export function minAxisPxForSubtree(node: SplitLayoutNode, direction: SplitDirection): number {
  if (node.type === "leaf") {
    if (direction === "horizontal") {
      return node.pane === "chat" ? MIN_CHAT_PANE_WIDTH : MIN_AUX_PANE_WIDTH;
    }
    return MIN_AUX_PANE_HEIGHT;
  }
  const firstMin = minAxisPxForSubtree(node.first, direction);
  const secondMin = minAxisPxForSubtree(node.second, direction);
  if (node.direction === direction) {
    return firstMin + secondMin + SPLITTER_GAP_PX;
  }
  return Math.max(firstMin, secondMin);
}

/** 仅在渲染视图层按容器像素尺寸钳制各分支比例（保留原分支 id，不回写持久化布局） */
export function clampLayoutRatiosForSize(
  node: SplitLayoutNode,
  width: number,
  height: number
): SplitLayoutNode {
  if (node.type === "leaf" || width <= 0 || height <= 0) {
    return node;
  }
  const axisPx = node.direction === "horizontal" ? width : height;
  const minFirst = minAxisPxForSubtree(node.first, node.direction);
  const minSecond = minAxisPxForSubtree(node.second, node.direction);
  const clampedRatio = clampSplitRatioForSize(node.ratio, axisPx, minFirst, minSecond);
  const avail = Math.max(0, axisPx - SPLITTER_GAP_PX);
  const firstPx = avail * clampedRatio;
  const secondPx = avail - firstPx;
  const nextFirst =
    node.direction === "horizontal"
      ? clampLayoutRatiosForSize(node.first, firstPx, height)
      : clampLayoutRatiosForSize(node.first, width, firstPx);
  const nextSecond =
    node.direction === "horizontal"
      ? clampLayoutRatiosForSize(node.second, secondPx, height)
      : clampLayoutRatiosForSize(node.second, width, secondPx);
  if (clampedRatio === node.ratio && nextFirst === node.first && nextSecond === node.second) {
    return node;
  }
  return {
    ...node,
    ratio: clampedRatio,
    first: nextFirst,
    second: nextSecond
  };
}

/**
 * 自适应工作区视图保护：宽屏与少量窗格完全保持自由分屏；当容器不足以容纳所有窗格达到最小可用尺寸
 * （对话区 >= 340px、辅助区 >= 240×160px）时，仅在渲染层将溢出辅助窗格归并入共享标签槽，绝不覆盖持久化布局。
 */
export function resolveAdaptiveWorkspaceView(
  root: SplitLayoutNode,
  width: number,
  height: number,
  preferredStackedPane?: WorkspacePaneId | null
): AdaptiveWorkspaceView {
  const initialPanes = collectPanes(root);
  if (root.type === "leaf" || initialPanes.length <= 1 || width <= 0 || height <= 0) {
    return { layout: root, hostPane: null, stackedPanes: [], activeStackedPane: null };
  }

  let current: SplitLayoutNode = root;
  const folded: WorkspacePaneId[] = [];
  let lastFoldParentSibling: WorkspacePaneId | null = null;

  const findNearestSiblingLeaf = (node: SplitLayoutNode, victim: WorkspacePaneId): WorkspacePaneId | null => {
    if (node.type === "leaf") return null;
    const inFirst = containsPane(node.first, victim);
    const inSecond = containsPane(node.second, victim);
    if (inFirst && !inSecond) {
      const deeper = findNearestSiblingLeaf(node.first, victim);
      if (deeper) return deeper;
      const siblings = collectPanes(node.second).filter((p) => p !== "chat");
      return siblings[siblings.length - 1] ?? null;
    }
    if (inSecond && !inFirst) {
      const deeper = findNearestSiblingLeaf(node.second, victim);
      if (deeper) return deeper;
      const siblings = collectPanes(node.first).filter((p) => p !== "chat");
      return siblings[siblings.length - 1] ?? null;
    }
    return null;
  };

  while (true) {
    const fitted = clampLayoutRatiosForSize(current, width, height);
    const rects = estimatePaneRects(fitted, width, height);
    const leaves = [...rects.entries()];
    const hasUndersized = leaves.some(([pane, rect]) => {
      const minW = pane === "chat" ? Math.min(MIN_CHAT_PANE_WIDTH, width) : Math.min(MIN_AUX_PANE_WIDTH, width);
      const minH = Math.min(MIN_AUX_PANE_HEIGHT, height);
      return rect.width < minW || rect.height < minH;
    });
    if (!hasUndersized) break;

    const auxLeaves = leaves.filter(([pane]) => pane !== "chat");
    if (auxLeaves.length <= 1) break;

    // 优先选择面积最小（其次最小边最窄、其次优先级最低）且移除后不让唯一辅助位消失的叶子
    auxLeaves.sort(([pa, ra], [pb, rb]) => {
      const minA = Math.min(ra.width, ra.height);
      const minB = Math.min(rb.width, rb.height);
      const underA = ra.width < MIN_AUX_PANE_WIDTH || ra.height < MIN_AUX_PANE_HEIGHT ? 0 : 1;
      const underB = rb.width < MIN_AUX_PANE_WIDTH || rb.height < MIN_AUX_PANE_HEIGHT ? 0 : 1;
      if (underA !== underB) return underA - underB;
      if (minA !== minB) return minA - minB;
      const areaA = ra.width * ra.height;
      const areaB = rb.width * rb.height;
      if (areaA !== areaB) return areaA - areaB;
      return foldPriorityScore(pa) - foldPriorityScore(pb);
    });

    const victim = auxLeaves[0]![0];
    const sibling = findNearestSiblingLeaf(current, victim);
    if (sibling) lastFoldParentSibling = sibling;
    const pruned = pruneLeafPreservingIds(current, victim);
    if (!pruned) break;
    current = pruned;
    folded.push(victim);
  }

  if (folded.length === 0) {
    return {
      layout: clampLayoutRatiosForSize(current, width, height),
      hostPane: null,
      stackedPanes: [],
      activeStackedPane: null
    };
  }

  const remainingAux: WorkspacePaneId[] = collectPanes(current).filter((p) => p !== "chat");
  const hostPane =
    (lastFoldParentSibling && remainingAux.includes(lastFoldParentSibling)
      ? lastFoldParentSibling
      : null) ??
    remainingAux[remainingAux.length - 1] ??
    collectPanes(current)[collectPanes(current).length - 1] ??
    null;

  if (!hostPane) {
    return {
      layout: clampLayoutRatiosForSize(root, width, height),
      hostPane: null,
      stackedPanes: [],
      activeStackedPane: null
    };
  }

  // 按原本面板顺序组织标签页，保证标签顺手稳定
  const stackedSet = new Set<WorkspacePaneId>([hostPane, ...folded]);
  const stackedPanes = initialPanes.filter((p) => stackedSet.has(p));
  const activeStackedPane =
    preferredStackedPane && stackedPanes.includes(preferredStackedPane)
      ? preferredStackedPane
      : stackedPanes[0] ?? hostPane;

  return {
    layout: clampLayoutRatiosForSize(current, width, height),
    hostPane,
    stackedPanes,
    activeStackedPane
  };
}
