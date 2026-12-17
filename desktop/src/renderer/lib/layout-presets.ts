import type {
  DesktopLayoutPresetsSettings,
  WorkspaceLayoutPreset,
  WorkspacePaneId,
  WorkspaceSplitLayoutNode
} from "../../shared/protocol";
import {
  collectPanes,
  createDefaultLayout,
  createLeaf,
  createSplit,
  validateAndNormalizeLayout,
  type SplitLayoutNode
} from "./split-layout";

export const LAYOUT_PRESETS_STORAGE_KEY = "equaxis.desktop.layoutPresets.v1";
export const MAX_CUSTOM_LAYOUT_PRESETS = 32;

const SAFE_PRESET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VALID_SECONDARY_PANES = new Set<string>([
  "diff",
  "files",
  "terminal",
  "preview",
  "sidechat",
  "inspector",
  "swarm"
]);

/** 内置多项目工作区布局预设集合 */
export const BUILTIN_LAYOUT_PRESETS: readonly WorkspaceLayoutPreset[] = [
  {
    id: "focus-chat",
    name: "Focus Chat",
    nameZh: "聚焦对话",
    description: "Single centered conversation pane without distractions",
    descriptionZh: "单栏沉浸对话主视角，适合深度思考与方案讨论",
    builtin: true,
    layout: createDefaultLayout()
  },
  {
    id: "code-review",
    name: "Code Review Split",
    nameZh: "双栏代码审查",
    description: "Conversation alongside Git Changes diff review",
    descriptionZh: "对话与代码变更 Diff 并排对照，适合快速审阅与行内批注",
    builtin: true,
    layout: createSplit("horizontal", 0.52, createLeaf("chat"), createLeaf("diff"))
  },
  {
    id: "fullstack-workbench",
    name: "Fullstack Tri-Pane",
    nameZh: "三栏全栈工作台",
    description: "Files explorer, Chat, and integrated Terminal side-by-side",
    descriptionZh: "左侧文件代码编辑 + 中间对话 + 右侧集成终端的三栏联动布局",
    builtin: true,
    layout: createSplit(
      "horizontal",
      0.26,
      createLeaf("files"),
      createSplit("horizontal", 0.58, createLeaf("chat"), createLeaf("terminal"))
    )
  },
  {
    id: "preview-debug",
    name: "Preview & Terminal Debug",
    nameZh: "预览 + 终端调试",
    description: "Chat on left with live App Preview above Terminal on right",
    descriptionZh: "左侧对话、右上实时应用预览、右下原生终端调试的上下分栏工作台",
    builtin: true,
    layout: createSplit(
      "horizontal",
      0.46,
      createLeaf("chat"),
      createSplit("vertical", 0.62, createLeaf("preview"), createLeaf("terminal"))
    )
  },
  {
    id: "editor-assistant",
    name: "Editor + Assistant",
    nameZh: "代码编辑 + 对话",
    description: "Balanced split between conversation and file editor",
    descriptionZh: "对话主区与代码文件编辑器均衡分屏，适合边改边问",
    builtin: true,
    layout: createSplit("horizontal", 0.48, createLeaf("chat"), createLeaf("files"))
  }
];

const BUILTIN_PRESET_ID_SET = new Set(BUILTIN_LAYOUT_PRESETS.map((p) => p.id));

/**
 * 规范化项目路径作为预设绑定 Map 的稳定键（兼容 Windows 盘符大小写与正反斜杠差异）。
 */
export function normalizeProjectPathKey(rawPath: string | undefined | null): string {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim().slice(0, 512);
  if (!trimmed || trimmed.includes("\0")) return "";
  let norm = trimmed.replace(/\\/g, "/");
  if (norm.length > 1 && !/^[A-Za-z]:\/$/.test(norm)) {
    norm = norm.replace(/\/+$/, "");
  }
  if (/^[A-Za-z]:(?:\/|$)/.test(norm)) {
    norm = norm.toLowerCase();
  }
  return norm;
}

export function createDefaultLayoutPresetsState(): DesktopLayoutPresetsSettings {
  return {
    customPresets: [],
    projectBindings: {},
    activePresetId: ""
  };
}

function slugifyPresetId(name: string, existingIds: readonly string[]): string {
  const existing = new Set(existingIds);
  const rawBase = String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-.]+$/g, "")
    .slice(0, 44);
  const base = rawBase && SAFE_PRESET_ID_RE.test(rawBase) ? `custom-${rawBase}` : "custom-layout";
  if (!existing.has(base) && !BUILTIN_PRESET_ID_SET.has(base)) {
    return base;
  }
  let seq = 2;
  while (existing.has(`${base}-${seq}`) || BUILTIN_PRESET_ID_SET.has(`${base}-${seq}`)) {
    seq += 1;
  }
  return `${base}-${seq}`;
}

function sanitizeCustomPresetList(rawList: unknown): WorkspaceLayoutPreset[] {
  if (!Array.isArray(rawList)) return [];
  const out: WorkspaceLayoutPreset[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (out.length >= MAX_CUSTOM_LAYOUT_PRESETS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id || id.includes("..") || !SAFE_PRESET_ID_RE.test(id) || BUILTIN_PRESET_ID_SET.has(id)) {
      continue;
    }
    if (seen.has(id)) continue;
    const name =
      typeof rec.name === "string" ? rec.name.replace(/[\0\r\n]+/g, " ").trim().slice(0, 64) : "";
    if (!name) continue;
    const layout = validateAndNormalizeLayout(rec.layout) as WorkspaceSplitLayoutNode;
    const openSet = new Set(collectPanes(layout as SplitLayoutNode));
    const minimizedPanes = Array.isArray(rec.minimizedPanes)
      ? rec.minimizedPanes.filter(
          (p): p is Exclude<WorkspacePaneId, "chat"> =>
            typeof p === "string" && VALID_SECONDARY_PANES.has(p) && !openSet.has(p as WorkspacePaneId)
        )
      : undefined;
    seen.add(id);
    out.push({
      id,
      name,
      ...(typeof rec.description === "string" && rec.description.trim()
        ? { description: rec.description.trim().slice(0, 200) }
        : {}),
      builtin: false,
      layout,
      ...(minimizedPanes && minimizedPanes.length > 0 ? { minimizedPanes } : {}),
      ...(typeof rec.updatedAt === "string" && rec.updatedAt.trim()
        ? { updatedAt: rec.updatedAt.trim().slice(0, 64) }
        : {})
    });
  }
  return out;
}

/**
 * 规范化任意来源的工作区布局预设状态对象。
 */
export function normalizeLayoutPresetsState(raw: unknown): DesktopLayoutPresetsSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createDefaultLayoutPresetsState();
  }
  const rec = raw as Record<string, unknown>;
  const customPresets = sanitizeCustomPresetList(rec.customPresets);
  const validIds = new Set<string>([
    ...BUILTIN_LAYOUT_PRESETS.map((p) => p.id),
    ...customPresets.map((p) => p.id)
  ]);

  const projectBindings: Record<string, string> = {};
  if (rec.projectBindings && typeof rec.projectBindings === "object" && !Array.isArray(rec.projectBindings)) {
    for (const [k, v] of Object.entries(rec.projectBindings as Record<string, unknown>)) {
      const normKey = normalizeProjectPathKey(k);
      if (!normKey || typeof v !== "string") continue;
      const presetId = v.trim();
      if (presetId && validIds.has(presetId)) {
        projectBindings[normKey] = presetId;
      }
    }
  }

  const rawActive = typeof rec.activePresetId === "string" ? rec.activePresetId.trim() : "";
  const activePresetId = rawActive && validIds.has(rawActive) ? rawActive : "";

  return {
    customPresets,
    projectBindings,
    activePresetId
  };
}

/**
 * 返回全部可用预设（内置预设在前，自定义预设在后）。
 */
export function listAllLayoutPresets(
  customPresets: readonly WorkspaceLayoutPreset[] = []
): WorkspaceLayoutPreset[] {
  return [...BUILTIN_LAYOUT_PRESETS, ...sanitizeCustomPresetList(customPresets)];
}

/**
 * 按 ID 查找预设。
 */
export function findLayoutPresetById(
  state: DesktopLayoutPresetsSettings,
  presetId: string | undefined | null
): WorkspaceLayoutPreset | null {
  const id = typeof presetId === "string" ? presetId.trim() : "";
  if (!id) return null;
  return (
    listAllLayoutPresets(state.customPresets).find((item) => item.id === id) ?? null
  );
}

/**
 * 保存当前工作区布局为自定义预设（支持新建或覆盖更新指定自定义 ID）。
 */
export function saveCustomLayoutPreset(
  state: DesktopLayoutPresetsSettings,
  input: {
    name: string;
    layout: SplitLayoutNode | WorkspaceSplitLayoutNode;
    minimizedPanes?: Exclude<WorkspacePaneId, "chat">[];
    presetId?: string;
    description?: string;
  }
): { state: DesktopLayoutPresetsSettings; preset: WorkspaceLayoutPreset } | null {
  const cleanName = String(input.name ?? "")
    .replace(/[\0\r\n]+/g, " ")
    .trim()
    .slice(0, 64);
  if (!cleanName) return null;

  const normalizedLayout = validateAndNormalizeLayout(input.layout) as WorkspaceSplitLayoutNode;
  const openSet = new Set(collectPanes(normalizedLayout as SplitLayoutNode));
  const cleanMinimized = (input.minimizedPanes ?? []).filter(
    (p) => VALID_SECONDARY_PANES.has(p) && !openSet.has(p)
  );

  const existingIds = state.customPresets.map((p) => p.id);
  const requestedId = typeof input.presetId === "string" ? input.presetId.trim() : "";
  const canOverwrite =
    requestedId &&
    !BUILTIN_PRESET_ID_SET.has(requestedId) &&
    state.customPresets.some((p) => p.id === requestedId);

  const id = canOverwrite ? requestedId : slugifyPresetId(cleanName, existingIds);
  const nextPreset: WorkspaceLayoutPreset = {
    id,
    name: cleanName,
    ...(input.description?.trim() ? { description: input.description.trim().slice(0, 200) } : {}),
    builtin: false,
    layout: normalizedLayout,
    ...(cleanMinimized.length > 0 ? { minimizedPanes: cleanMinimized } : {}),
    updatedAt: new Date().toISOString()
  };

  const nextCustom = canOverwrite
    ? state.customPresets.map((p) => (p.id === id ? nextPreset : p))
    : [...state.customPresets, nextPreset].slice(-MAX_CUSTOM_LAYOUT_PRESETS);

  return {
    preset: nextPreset,
    state: {
      ...state,
      customPresets: nextCustom,
      activePresetId: id
    }
  };
}

/**
 * 重命名自定义布局预设（内置预设不可重命名）。
 */
export function renameCustomLayoutPreset(
  state: DesktopLayoutPresetsSettings,
  presetId: string,
  newName: string
): DesktopLayoutPresetsSettings | null {
  const id = presetId.trim();
  const cleanName = String(newName ?? "")
    .replace(/[\0\r\n]+/g, " ")
    .trim()
    .slice(0, 64);
  if (!id || !cleanName || BUILTIN_PRESET_ID_SET.has(id)) return null;
  if (!state.customPresets.some((p) => p.id === id)) return null;

  return {
    ...state,
    customPresets: state.customPresets.map((p) =>
      p.id === id ? { ...p, name: cleanName, updatedAt: new Date().toISOString() } : p
    )
  };
}

/**
 * 删除自定义布局预设，并同步清理关联的项目默认绑定与激活态。
 */
export function deleteCustomLayoutPreset(
  state: DesktopLayoutPresetsSettings,
  presetId: string
): DesktopLayoutPresetsSettings {
  const id = presetId.trim();
  if (!id || BUILTIN_PRESET_ID_SET.has(id)) return state;
  const nextCustom = state.customPresets.filter((p) => p.id !== id);
  const nextBindings: Record<string, string> = {};
  for (const [projKey, boundId] of Object.entries(state.projectBindings)) {
    if (boundId !== id) {
      nextBindings[projKey] = boundId;
    }
  }
  return {
    customPresets: nextCustom,
    projectBindings: nextBindings,
    activePresetId: state.activePresetId === id ? "" : state.activePresetId
  };
}

/**
 * 为指定项目路径绑定或解绑默认工作区布局预设。
 */
export function bindLayoutPresetToProject(
  state: DesktopLayoutPresetsSettings,
  projectPath: string,
  presetId: string | null
): DesktopLayoutPresetsSettings {
  const key = normalizeProjectPathKey(projectPath);
  if (!key) return state;

  const nextBindings = { ...state.projectBindings };
  const cleanId = typeof presetId === "string" ? presetId.trim() : "";
  if (!cleanId) {
    delete nextBindings[key];
    return { ...state, projectBindings: nextBindings };
  }
  const found = findLayoutPresetById(state, cleanId);
  if (!found) return state;

  nextBindings[key] = found.id;
  return {
    ...state,
    projectBindings: nextBindings
  };
}

/**
 * 解析指定项目路径当前绑定的默认工作区布局预设。
 */
export function resolveLayoutPresetForProject(
  state: DesktopLayoutPresetsSettings,
  projectPath: string | undefined | null
): WorkspaceLayoutPreset | null {
  const key = normalizeProjectPathKey(projectPath);
  if (!key) return null;
  const boundId = state.projectBindings[key];
  if (!boundId) return null;
  return findLayoutPresetById(state, boundId);
}

/**
 * 重置项目绑定或全部预设状态。
 */
export function resetLayoutPresetsState(
  state: DesktopLayoutPresetsSettings,
  options: { projectPath?: string; clearCustomPresets?: boolean } = {}
): DesktopLayoutPresetsSettings {
  if (options.clearCustomPresets) {
    return createDefaultLayoutPresetsState();
  }
  if (options.projectPath) {
    const key = normalizeProjectPathKey(options.projectPath);
    const nextBindings = { ...state.projectBindings };
    if (key) delete nextBindings[key];
    return {
      ...state,
      projectBindings: nextBindings,
      activePresetId: "focus-chat"
    };
  }
  return {
    ...state,
    projectBindings: {},
    activePresetId: "focus-chat"
  };
}

export function readLayoutPresetsFromStorage(): DesktopLayoutPresetsSettings {
  try {
    if (typeof localStorage === "undefined") {
      return createDefaultLayoutPresetsState();
    }
    const raw = localStorage.getItem(LAYOUT_PRESETS_STORAGE_KEY);
    if (!raw) return createDefaultLayoutPresetsState();
    return normalizeLayoutPresetsState(JSON.parse(raw));
  } catch {
    return createDefaultLayoutPresetsState();
  }
}

export function writeLayoutPresetsToStorage(state: DesktopLayoutPresetsSettings): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(
      LAYOUT_PRESETS_STORAGE_KEY,
      JSON.stringify(normalizeLayoutPresetsState(state))
    );
  } catch {
    // catch-ok: 忽略无痕模式或 localStorage 存储配额异常
  }
}

/**
 * 合并服务端 DesktopSettings 与本地 localStorage 中的布局预设状态（以服务端已存在数据优先）。
 */
export function mergeLayoutPresetsState(
  localState: DesktopLayoutPresetsSettings,
  serverState: DesktopLayoutPresetsSettings | undefined
): DesktopLayoutPresetsSettings {
  if (!serverState) return normalizeLayoutPresetsState(localState);
  const normServer = normalizeLayoutPresetsState(serverState);
  const normLocal = normalizeLayoutPresetsState(localState);

  const byId = new Map<string, WorkspaceLayoutPreset>();
  for (const p of normLocal.customPresets) byId.set(p.id, p);
  for (const p of normServer.customPresets) byId.set(p.id, p);

  const mergedCustom = [...byId.values()].slice(-MAX_CUSTOM_LAYOUT_PRESETS);
  const mergedBindings: Record<string, string> = {
    ...normLocal.projectBindings,
    ...normServer.projectBindings
  };

  return normalizeLayoutPresetsState({
    customPresets: mergedCustom,
    projectBindings: mergedBindings,
    activePresetId: normServer.activePresetId || normLocal.activePresetId || ""
  });
}

/**
 * 提取布局预设中包含的面板列表摘要，用于 UI 预览。
 */
export function getPresetPaneSummary(preset: WorkspaceLayoutPreset): WorkspacePaneId[] {
  return collectPanes(validateAndNormalizeLayout(preset.layout));
}
