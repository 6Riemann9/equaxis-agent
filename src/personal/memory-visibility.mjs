import fs from "node:fs";
import path from "node:path";
import { isMemoryExpired } from "#memory";
import { resolvePersonalHomeDir } from "#protocol/equaxis-paths";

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

function parseSimpleFrontmatter(raw) {
  const text = String(raw ?? "").replace(/^\uFEFF/, "");
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: text.trim() };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const sep = line.indexOf(":");
    if (sep <= 0) continue;
    const key = line.slice(0, sep).trim();
    let val = line.slice(sep + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val === "true") meta[key] = true;
    else if (val === "false") meta[key] = false;
    else meta[key] = val;
  }
  return { meta, body: match[2].trim() };
}

/**
 * 从 `~/.equaxis/personal/memory/` 读取个人记忆条目，并强制按请求节点角色与隐私可见度过滤。
 * 非主节点未显式声明可见度时默认 fail-closed 为 `none`（返回空列表）。
 */
export function readFilteredPersonalMemory({
  homeDir,
  env = process.env,
  platform = process.platform,
  nodeRole = "executor",
  memoryVisibility,
  query = "",
  limit = 50,
  now = new Date()
} = {}) {
  const role = String(nodeRole ?? "executor").trim().toLowerCase();
  const effectiveVis =
    memoryVisibility !== undefined && memoryVisibility !== null && String(memoryVisibility).trim() !== ""
      ? String(memoryVisibility).trim().toLowerCase()
      : role === "primary"
        ? "full"
        : "none";

  if (effectiveVis === "none") {
    return {
      ok: true,
      nodeRole: role,
      memoryVisibility: "none",
      totalDiscovered: 0,
      entries: []
    };
  }

  const memoryDir = path.join(resolvePersonalHomeDir(homeDir, env, platform), "memory");
  if (!fs.existsSync(memoryDir)) {
    return { ok: true, nodeRole: role, memoryVisibility: effectiveVis, totalDiscovered: 0, entries: [] };
  }

  const rawEntries = [];
  const dirEntries = fs.readdirSync(memoryDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const de of dirEntries) {
    if (!de.isFile()) continue;
    const fullPath = path.join(memoryDir, de.name);
    if (de.name.endsWith(".json")) {
      try {
        const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8").replace(/^\uFEFF/, ""));
        const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : [parsed];
        for (const item of arr) {
          if (item && typeof item === "object") {
            rawEntries.push({ id: item.id ?? de.name, sourceFile: de.name, ...item });
          }
        }
      } catch {
        // catch-ok: skip corrupted memory json file without breaking remaining entries
      }
    } else if (de.name.endsWith(".md")) {
      try {
        const { meta, body } = parseSimpleFrontmatter(fs.readFileSync(fullPath, "utf8"));
        rawEntries.push({
          id: String(meta.id ?? de.name),
          sourceFile: de.name,
          category: String(meta.category ?? meta.kind ?? "note"),
          assertionKind: String(meta.assertionKind ?? ""),
          scope: String(meta.scope ?? ""),
          private: meta.private === true,
          ...(meta.expiresAt ? { expiresAt: String(meta.expiresAt) } : {}),
          title: String(meta.title ?? de.name.replace(/\.md$/i, "")),
          content: body
        });
      } catch {
        // catch-ok: skip unreadable memory markdown file
      }
    }
  }

  let filtered = filterPersonalMemoryForNode(rawEntries, {
    nodeRole: role,
    memoryVisibility: effectiveVis,
    now
  });

  const cleanQuery = String(query ?? "").trim().toLowerCase();
  if (cleanQuery) {
    filtered = filtered.filter((e) => {
      const hay = `${e.title ?? ""} ${e.content ?? ""} ${e.category ?? ""} ${e.id ?? ""}`.toLowerCase();
      return hay.includes(cleanQuery);
    });
  }

  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50;
  return {
    ok: true,
    nodeRole: role,
    memoryVisibility: effectiveVis,
    totalDiscovered: rawEntries.length,
    entries: filtered.slice(0, safeLimit)
  };
}
