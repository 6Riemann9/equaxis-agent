import {
  MINI_RAIL_STATE_STORAGE_KEY,
  type MiniPaneId,
  type MiniPaneRailSide,
  type MiniRailState
} from "../../lib/mini-pane-layout";

export const VALID_MINI_PANE_IDS = new Set<MiniPaneId>([
  "diff",
  "files",
  "terminal",
  "preview",
  "sidechat",
  "inspector",
  "swarm"
]);

export function loadMiniRailState(): MiniRailState {
  const fallback: MiniRailState = { sides: {}, order: [] };
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(MINI_RAIL_STATE_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return fallback;
    const obj = parsed as { sides?: unknown; order?: unknown };
    const sides: Partial<Record<MiniPaneId, MiniPaneRailSide>> = {};
    if (obj.sides && typeof obj.sides === "object") {
      for (const [k, v] of Object.entries(obj.sides)) {
        if (VALID_MINI_PANE_IDS.has(k as MiniPaneId) && (v === "left" || v === "right")) {
          sides[k as MiniPaneId] = v;
        }
      }
    }
    const order: MiniPaneId[] = [];
    if (Array.isArray(obj.order)) {
      for (const item of obj.order) {
        if (typeof item === "string" && VALID_MINI_PANE_IDS.has(item as MiniPaneId)) {
          order.push(item as MiniPaneId);
        }
      }
    }
    return { sides, order };
  } catch {
    return fallback;
  }
}

export function persistMiniRailState(state: MiniRailState): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(MINI_RAIL_STATE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // catch-ok: localStorage 写入超限或受限环境下静默跳过持久化
  }
}
