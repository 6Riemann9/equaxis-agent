import { isMemoryExpired } from "#memory";

const PREFERENCE_CATEGORIES = new Set(["preference", "preferences", "style", "workflow", "formatting", "locale"]);

/**
 * 按多设备节点角色（`primary` / `executor`）与隐私可见度（`none` / `preferences_only` / `full`）
 * 过滤个人记忆条目，确保办公电脑默认零读取主人的私密个人记忆，同时自动剔除已过期条目。
 */
export function filterPersonalMemoryForNode(
  entries = [],
  { nodeRole = "executor", memoryVisibility = "none", now = new Date() } = {}
) {
  const list = Array.isArray(entries) ? entries : [];
  const role = String(nodeRole ?? "executor").trim().toLowerCase();
  const visibility = String(memoryVisibility ?? "none").trim().toLowerCase();

  const effectiveVisibility =
    role === "primary" && !memoryVisibility ? "full" : visibility;

  if (effectiveVisibility === "none") {
    return [];
  }

  const fresh = list.filter((entry) => entry && typeof entry === "object" && !isMemoryExpired(entry, now));

  if (effectiveVisibility === "full") {
    return fresh;
  }

  if (effectiveVisibility === "preferences_only") {
    return fresh.filter((entry) => {
      const category = String(entry.category ?? entry.kind ?? "").trim().toLowerCase();
      const assertionKind = String(entry.assertionKind ?? "").trim().toLowerCase();
      const scope = String(entry.scope ?? "").trim().toLowerCase();
      if (scope === "private" || entry.private === true) return false;
      return PREFERENCE_CATEGORIES.has(category) || assertionKind === "user_explicit";
    });
  }

  return [];
}
