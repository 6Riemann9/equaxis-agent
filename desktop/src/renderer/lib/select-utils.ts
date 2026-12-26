export interface SelectOptionItem<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  keywords?: string;
  disabled?: boolean;
}

export interface SelectOptionGroup<T extends string = string> {
  label: string;
  options: readonly SelectOptionItem<T>[];
}

export interface NormalizedSelectSection<T extends string = string> {
  groupLabel: string | null;
  options: SelectOptionItem<T>[];
}

export interface TriggerRectLike {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface ViewportLike {
  width: number;
  height: number;
}

export interface DropdownPlacementResult {
  top: number;
  left: number;
  minWidth: number;
  maxWidth: number;
  maxHeight: number;
  placement: "bottom" | "top";
}

/**
 * 将平铺选项与分组选项归一化为有序分区列表，保持稳定展示顺序。
 */
export function normalizeSelectSections<T extends string>(
  options: readonly SelectOptionItem<T>[] = [],
  groups: readonly SelectOptionGroup<T>[] = []
): NormalizedSelectSection<T>[] {
  const sections: NormalizedSelectSection<T>[] = [];
  if (options.length > 0) {
    sections.push({
      groupLabel: null,
      options: [...options]
    });
  }
  for (const group of groups) {
    if (group.options.length > 0) {
      sections.push({
        groupLabel: group.label,
        options: [...group.options]
      });
    }
  }
  return sections;
}

/**
 * 按关键字过滤归一化后的选项分区（同时匹配标题、描述、值与所属分组名）。
 */
export function filterSelectSections<T extends string>(
  sections: readonly NormalizedSelectSection<T>[],
  query: string
): NormalizedSelectSection<T>[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return sections.map((sec) => ({
      groupLabel: sec.groupLabel,
      options: [...sec.options]
    }));
  }

  const filtered: NormalizedSelectSection<T>[] = [];
  const words = q.split(/\s+/);
  for (const sec of sections) {
    const matchedOptions = sec.options.filter((opt) => {
      const haystack = [sec.groupLabel, opt.label, opt.value, opt.description, opt.keywords].join(" ").toLowerCase();
      return words.every((word) => haystack.includes(word));
    });
    if (matchedOptions.length > 0) {
      filtered.push({
        groupLabel: sec.groupLabel,
        options: matchedOptions
      });
    }
  }
  return filtered;
}

/**
 * 将分组结构展开为平铺选项列表，便于键盘索引导航与当前值查找。
 */
export function flattenSelectSections<T extends string>(
  sections: readonly NormalizedSelectSection<T>[]
): SelectOptionItem<T>[] {
  const flat: SelectOptionItem<T>[] = [];
  for (const sec of sections) {
    for (const opt of sec.options) {
      flat.push(opt);
    }
  }
  return flat;
}

/** Track focus by value, since an asynchronously loaded group can move a row. */
export function resolveSelectActiveIndex<T extends string>(
  items: readonly SelectOptionItem<T>[],
  activeValue: T | null,
  query: string
): number {
  const active = items.findIndex((item) => !item.disabled && item.value === activeValue);
  if (active >= 0) return active;
  const exact = query.trim().toLowerCase();
  if (exact) {
    const match = items.findIndex((item) => !item.disabled && item.label.toLowerCase() === exact);
    if (match >= 0) return match;
  }
  return items.findIndex((item) => !item.disabled);
}

/**
 * 在过滤后的平铺选项中计算下一个可用（非 disabled）索引，支持循环步进与首尾跳转。
 */
export function stepEnabledOptionIndex<T extends string>(
  items: readonly SelectOptionItem<T>[],
  currentIndex: number,
  action: number | "first" | "last"
): number {
  if (items.length === 0) return -1;
  const enabledIndices: number[] = [];
  for (let i = 0; i < items.length; i += 1) {
    if (!items[i].disabled) enabledIndices.push(i);
  }
  if (enabledIndices.length === 0) return -1;

  if (action === "first") return enabledIndices[0];
  if (action === "last") return enabledIndices[enabledIndices.length - 1];

  const pos = enabledIndices.indexOf(currentIndex);
  if (pos === -1) {
    return action >= 0 ? enabledIndices[0] : enabledIndices[enabledIndices.length - 1];
  }
  const nextPos = (pos + action + enabledIndices.length) % enabledIndices.length;
  return enabledIndices[nextPos];
}

/**
 * 根据触发器位置和视口尺寸计算 Portal 下拉面板的最佳位置与最大高度，防止越界或被外层容器裁切。
 */
export function computeDropdownPlacement(
  triggerRect: TriggerRectLike,
  viewport: ViewportLike,
  preferredMaxHeight = 296,
  gap = 6,
  edgePadding = 10,
  preferredWidth?: number
): DropdownPlacementResult {
  const safeViewportH = Math.max(0, viewport.height);
  const effectiveEdgeY = Math.min(edgePadding, Math.floor(safeViewportH / 2));
  const minY = effectiveEdgeY;
  const maxY = Math.max(minY, safeViewportH - effectiveEdgeY);
  const maxViewportBudget = Math.max(0, maxY - minY);

  const clampedDownAnchor = Math.max(minY, Math.min(maxY, triggerRect.bottom + gap));
  const clampedUpAnchor = Math.max(minY, Math.min(maxY, triggerRect.top - gap));
  const spaceBelow = Math.max(0, maxY - (triggerRect.bottom + gap));
  const spaceAbove = Math.max(0, triggerRect.top - gap - minY);
  const openUp = spaceBelow < (preferredWidth ? preferredMaxHeight : 180) && spaceAbove > spaceBelow;
  const availableSpace = openUp ? spaceAbove : spaceBelow;

  let top: number;
  let maxHeight: number;
  if (openUp) {
    if (availableSpace > 0) {
      top = clampedUpAnchor;
      maxHeight = Math.min(preferredMaxHeight, Math.max(0, top - minY));
    } else {
      maxHeight = Math.min(preferredMaxHeight, maxViewportBudget);
      top = Math.min(maxY, Math.max(minY + maxHeight, clampedUpAnchor));
    }
  } else if (availableSpace > 0) {
    top = clampedDownAnchor;
    maxHeight = Math.min(preferredMaxHeight, Math.max(0, maxY - top));
  } else {
    maxHeight = Math.min(preferredMaxHeight, maxViewportBudget);
    top = Math.max(minY, Math.min(maxY - maxHeight, clampedDownAnchor));
  }

  const minWidth = preferredWidth
    ? Math.min(preferredWidth, viewport.width - 2 * edgePadding)
    : Math.max(140, Math.round(triggerRect.width));
  const maxWidth = Math.max(minWidth, Math.min(420, viewport.width - edgePadding * 2));
  const left = Math.max(
    edgePadding,
    Math.min(preferredWidth ? triggerRect.right - minWidth : triggerRect.left,
      Math.max(edgePadding, viewport.width - minWidth - edgePadding))
  );

  return {
    top,
    left,
    minWidth,
    maxWidth,
    maxHeight,
    placement: openUp ? "top" : "bottom"
  };
}
