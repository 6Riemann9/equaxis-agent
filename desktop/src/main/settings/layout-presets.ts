import type {
  DesktopLayoutPresetsSettings,
  WorkspaceLayoutPreset,
  WorkspacePaneId,
  WorkspaceSplitLayoutNode
} from "../../shared/protocol.js";

const VALID_WORKSPACE_PANES = new Set<WorkspacePaneId>([
  "chat",
  "diff",
  "files",
  "terminal",
  "preview",
  "sidechat",
  "inspector",
  "swarm"
]);

const BUILTIN_LAYOUT_PRESET_IDS = new Set([
  "focus-chat",
  "code-review",
  "fullstack-workbench",
  "preview-debug",
  "editor-assistant"
]);

const SAFE_PRESET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** 生成桌面端分屏布局预设默认配置。 */
export function createDefaultLayoutPresetsSettings(): DesktopLayoutPresetsSettings {
  return {
    customPresets: [],
    projectBindings: {},
    activePresetId: ""
  };
}

function normalizeProjectPathKeyLocal(rawPath: string): string {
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

function collectSplitNodePanes(node: WorkspaceSplitLayoutNode): WorkspacePaneId[] {
  if (node.type === "leaf") return [node.pane];
  return [...collectSplitNodePanes(node.first), ...collectSplitNodePanes(node.second)];
}

function sanitizeSplitLayoutTree(raw: unknown): WorkspaceSplitLayoutNode | null {
  const seen = new Set<WorkspacePaneId>();
  const walk = (node: unknown): WorkspaceSplitLayoutNode | null => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return null;
    const rec = node as Record<string, unknown>;
    if (rec.type === "leaf") {
      if (typeof rec.pane !== "string" || !VALID_WORKSPACE_PANES.has(rec.pane as WorkspacePaneId)) {
        return null;
      }
      const pane = rec.pane as WorkspacePaneId;
      if (seen.has(pane)) return null;
      seen.add(pane);
      return {
        type: "leaf",
        id: `leaf:${pane}`,
        pane
      };
    }
    if (rec.type === "split") {
      const direction = rec.direction === "vertical" ? "vertical" : "horizontal";
      const ratioNum = typeof rec.ratio === "number" && Number.isFinite(rec.ratio) ? rec.ratio : 0.5;
      const ratio = Math.round(Math.min(0.88, Math.max(0.12, ratioNum)) * 10000) / 10000;
      const first = walk(rec.first);
      const second = walk(rec.second);
      if (first && second) {
        const id = `split:${direction}:${collectSplitNodePanes(first).join("+")}__${collectSplitNodePanes(second).join("+")}`;
        return { type: "split", id, direction, ratio, first, second };
      }
      return first ?? second;
    }
    return null;
  };
  return walk(raw);
}

function sanitizeCustomLayoutPresets(
  rawList: unknown,
  strict: boolean,
  fallback: WorkspaceLayoutPreset[]
): WorkspaceLayoutPreset[] {
  if (!Array.isArray(rawList)) {
    if (strict) throw new Error("layoutPresets.customPresets must be an array");
    return fallback;
  }
  const out: WorkspaceLayoutPreset[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawList.length && out.length < 32; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      if (strict) throw new Error(`layoutPresets.customPresets[${i}] must be an object`);
      continue;
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id || id.includes("..") || !SAFE_PRESET_ID_RE.test(id) || BUILTIN_LAYOUT_PRESET_IDS.has(id)) {
      if (strict) throw new Error(`Invalid custom layout preset id: "${id}"`);
      continue;
    }
    if (seen.has(id)) {
      if (strict) throw new Error(`Duplicate custom layout preset id: "${id}"`);
      continue;
    }
    const name = typeof rec.name === "string" ? rec.name.replace(/[\0\r\n]+/g, " ").trim().slice(0, 64) : "";
    if (!name) {
      if (strict) throw new Error(`Custom layout preset "${id}" requires a non-empty name`);
      continue;
    }
    const layout = sanitizeSplitLayoutTree(rec.layout);
    if (!layout) {
      if (strict) throw new Error(`Custom layout preset "${id}" has an invalid split layout`);
      continue;
    }
    const openSet = new Set(collectSplitNodePanes(layout));
    const minimizedPanes = Array.isArray(rec.minimizedPanes)
      ? rec.minimizedPanes.filter(
          (p): p is Exclude<WorkspacePaneId, "chat"> =>
            typeof p === "string" &&
            p !== "chat" &&
            VALID_WORKSPACE_PANES.has(p as WorkspacePaneId) &&
            !openSet.has(p as WorkspacePaneId)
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

/** 校验并清洗自定义分屏布局预设、项目绑定关系与当前激活预设 ID。 */
export function sanitizeLayoutPresetsSettings(
  rawLayoutPresets: unknown,
  baseLayoutPresets: DesktopLayoutPresetsSettings | undefined,
  strict: boolean
): DesktopLayoutPresetsSettings {
  const out: DesktopLayoutPresetsSettings = baseLayoutPresets
    ? {
        customPresets: baseLayoutPresets.customPresets.map((p) => ({ ...p })),
        projectBindings: { ...baseLayoutPresets.projectBindings },
        activePresetId: baseLayoutPresets.activePresetId ?? ""
      }
    : createDefaultLayoutPresetsSettings();

  if (!rawLayoutPresets || typeof rawLayoutPresets !== "object" || Array.isArray(rawLayoutPresets)) {
    return out;
  }

  const lp = rawLayoutPresets as Record<string, unknown>;
  if ("customPresets" in lp) {
    out.customPresets = sanitizeCustomLayoutPresets(lp.customPresets, strict, out.customPresets);
  }

  const validPresetIds = new Set<string>([
    ...BUILTIN_LAYOUT_PRESET_IDS,
    ...out.customPresets.map((p) => p.id)
  ]);

  if (lp.projectBindings && typeof lp.projectBindings === "object" && !Array.isArray(lp.projectBindings)) {
    const nextBindings: Record<string, string> = {};
    for (const [rawKey, rawVal] of Object.entries(lp.projectBindings as Record<string, unknown>)) {
      if (Object.keys(nextBindings).length >= 200) break;
      const normKey = normalizeProjectPathKeyLocal(rawKey);
      if (!normKey) continue;
      if (typeof rawVal !== "string") continue;
      const presetId = rawVal.trim();
      if (!presetId) continue;
      if (!validPresetIds.has(presetId)) {
        if (strict) {
          throw new Error(`Unknown layout preset id in projectBindings: "${presetId}"`);
        }
        continue;
      }
      nextBindings[normKey] = presetId;
    }
    out.projectBindings = nextBindings;
  }

  if ("activePresetId" in lp) {
    if (typeof lp.activePresetId === "string") {
      const cleanId = lp.activePresetId.trim();
      if (!cleanId) {
        out.activePresetId = "";
      } else if (validPresetIds.has(cleanId)) {
        out.activePresetId = cleanId;
      } else if (strict) {
        throw new Error(`Unknown activePresetId: "${cleanId}"`);
      }
    }
  }

  return out;
}
