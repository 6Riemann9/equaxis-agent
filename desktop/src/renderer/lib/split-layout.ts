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

export function clampRatio(ratio: number, min = 0.12, max = 0.88): number {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return 0.5;
  const clamped = Math.min(max, Math.max(min, ratio));
  return Math.round(clamped * 10000) / 10000;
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
    if (VALID_PANES.has(pane) && !unique.includes(pane)) {
      unique.push(pane);
    }
  }
  if (unique.length === 0) {
    return createDefaultLayout();
  }
  unique.sort((a, b) => CANONICAL_PANE_ORDER.indexOf(a) - CANONICAL_PANE_ORDER.indexOf(b));
  let layout: SplitLayoutNode = createLeaf(unique[0]);
  for (let i = 1; i < unique.length; i += 1) {
    layout = insertPane(layout, unique[i]);
  }
  return layout;
}

export function validateAndNormalizeLayout(raw: unknown): SplitLayoutNode {
  const seen = new Set<WorkspacePaneId>();

  const walk = (node: unknown): SplitLayoutNode | null => {
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      return null;
    }
    const rec = node as Record<string, unknown>;
    if (rec.type === "leaf") {
      const pane = rec.pane;
      if (typeof pane !== "string" || !VALID_PANES.has(pane)) {
        return null;
      }
      const typedPane = pane as WorkspacePaneId;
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
