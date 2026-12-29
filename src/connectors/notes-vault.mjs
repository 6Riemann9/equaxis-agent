import fs from "node:fs";
import path from "node:path";
import { atomicWriteText } from "../hub-daemon/security-utils.mjs";

const MAX_VAULT_FILES = 2000;
const MAX_VAULT_DEPTH = 10;
const MAX_NOTE_BYTES = 512 * 1024;

function resolveCanonicalVaultRoot(vaultDir) {
  const clean = String(vaultDir ?? "").trim();
  if (!clean) throw new Error("vaultDir is required");
  const abs = path.resolve(clean);
  if (!fs.existsSync(abs)) {
    throw new Error(`Notes vault directory does not exist: ${abs}`);
  }
  return fs.realpathSync(abs);
}

function isPathInsideRoot(rootReal, targetPath) {
  const rel = path.relative(rootReal, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 严格限制笔记读写在目标 Vault 真实根目录内，拦截 `..` 与符号链接越狱。 */
function resolveSafeNotePath(vaultDir, relPath, { mustExist = false } = {}) {
  const rootReal = resolveCanonicalVaultRoot(vaultDir);
  const rawRel = String(relPath ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!rawRel || rawRel.includes("\0")) {
    throw new Error("Invalid relative note path");
  }
  const withExt = rawRel.toLowerCase().endsWith(".md") ? rawRel : `${rawRel}.md`;
  const candidate = path.resolve(rootReal, withExt);
  if (!isPathInsideRoot(rootReal, candidate)) {
    throw new Error(`Path traversal blocked outside vault: ${relPath}`);
  }
  if (fs.existsSync(candidate)) {
    const realTarget = fs.realpathSync(candidate);
    if (!isPathInsideRoot(rootReal, realTarget)) {
      throw new Error(`Symlink escape blocked outside vault: ${relPath}`);
    }
    return { rootReal, absPath: realTarget, relPath: path.relative(rootReal, realTarget).replace(/\\/g, "/") };
  }
  if (mustExist) {
    throw new Error(`Note not found: ${withExt}`);
  }
  // 校验最近的已存在祖先目录真实路径未通过符号链接逃逸
  let cursor = path.dirname(candidate);
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (fs.existsSync(cursor)) {
    const ancestorReal = fs.realpathSync(cursor);
    if (!isPathInsideRoot(rootReal, ancestorReal)) {
      throw new Error(`Symlink parent directory escape blocked: ${relPath}`);
    }
  }
  return { rootReal, absPath: candidate, relPath: path.relative(rootReal, candidate).replace(/\\/g, "/") };
}

/** 解析 Markdown YAML Frontmatter、`[[wikilinks]]` 与 `#tags`（兼容 Obsidian 格式）。 */
export function parseMarkdownNote(rawText) {
  const text = String(rawText ?? "").replace(/\r\n/g, "\n");
  const frontmatter = {};
  let body = text;
  if (text.startsWith("---\n")) {
    const endIdx = text.indexOf("\n---\n", 4);
    if (endIdx > 0) {
      const fmRaw = text.slice(4, endIdx);
      body = text.slice(endIdx + 5);
      for (const line of fmRaw.split("\n")) {
        const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
        if (!m) continue;
        const val = m[2].trim();
        if (val.startsWith("[") && val.endsWith("]")) {
          frontmatter[m[1]] = val
            .slice(1, -1)
            .split(",")
            .map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
            .filter(Boolean);
        } else {
          frontmatter[m[1]] = val.replace(/^['"]|['"]$/g, "");
        }
      }
    }
  }

  const wikilinks = [];
  const wikiRe = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
  let wm;
  while ((wm = wikiRe.exec(body)) !== null) {
    const target = wm[1].trim();
    if (target && !wikilinks.includes(target)) wikilinks.push(target);
  }

  const tags = new Set(Array.isArray(frontmatter.tags) ? frontmatter.tags.map((t) => String(t).replace(/^#/, "")) : []);
  const tagRe = /(?:^|[\s(])#([\p{L}\p{N}_/-]{1,64})/gu;
  let tm;
  while ((tm = tagRe.exec(body)) !== null) {
    tags.add(tm[1]);
  }

  return {
    frontmatter,
    body,
    wikilinks,
    tags: [...tags]
  };
}

export function listVaultNotes(vaultDir, { limit = 200 } = {}) {
  const rootReal = resolveCanonicalVaultRoot(vaultDir);
  const results = [];
  const maxItems = Math.max(1, Math.min(Number(limit) || 200, MAX_VAULT_FILES));

  function walk(dir, depth) {
    if (depth > MAX_VAULT_DEPTH || results.length >= maxItems) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // catch-ok: skip unreadable subdirectories safely
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxItems) break;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        const stat = fs.statSync(full);
        results.push({
          relPath: path.relative(rootReal, full).replace(/\\/g, "/"),
          title: entry.name.replace(/\.md$/i, ""),
          sizeBytes: stat.size,
          updatedAt: stat.mtime.toISOString()
        });
      }
    }
  }

  walk(rootReal, 0);
  results.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return { ok: true, vaultDir: rootReal, notes: results };
}

export function readVaultNote(vaultDir, relPath) {
  const target = resolveSafeNotePath(vaultDir, relPath, { mustExist: true });
  const stat = fs.statSync(target.absPath);
  if (stat.size > MAX_NOTE_BYTES) {
    throw new Error(`Note exceeds ${MAX_NOTE_BYTES} byte limit`);
  }
  const raw = fs.readFileSync(target.absPath, "utf8");
  const parsed = parseMarkdownNote(raw);
  return {
    ok: true,
    relPath: target.relPath,
    title: path.basename(target.relPath, ".md"),
    updatedAt: stat.mtime.toISOString(),
    ...parsed,
    raw
  };
}

export function searchVaultNotes(vaultDir, { query = "", tag = "", limit = 20 } = {}) {
  const { notes } = listVaultNotes(vaultDir, { limit: MAX_VAULT_FILES });
  const q = String(query ?? "").trim().toLowerCase();
  const cleanTag = String(tag ?? "").trim().replace(/^#/, "").toLowerCase();
  const maxItems = Math.max(1, Math.min(Number(limit) || 20, 100));
  const matches = [];

  for (const item of notes) {
    if (matches.length >= maxItems) break;
    let note;
    try {
      note = readVaultNote(vaultDir, item.relPath);
    } catch {
      // catch-ok: skip oversized or vanished note during search scan
      continue;
    }
    if (cleanTag && !note.tags.some((t) => t.toLowerCase() === cleanTag)) continue;
    if (q) {
      const hay = `${note.title}\n${note.relPath}\n${note.body}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    matches.push({
      relPath: note.relPath,
      title: note.title,
      tags: note.tags,
      wikilinks: note.wikilinks,
      snippet: note.body.trim().slice(0, 240),
      updatedAt: note.updatedAt
    });
  }
  return { ok: true, query: q, tag: cleanTag, matches };
}

export function writeVaultNote(vaultDir, relPath, { content, tags = [], append = false } = {}) {
  const target = resolveSafeNotePath(vaultDir, relPath, { mustExist: false });
  fs.mkdirSync(path.dirname(target.absPath), { recursive: true });
  const body = String(content ?? "");
  let finalText;
  if (append && fs.existsSync(target.absPath)) {
    const prev = fs.readFileSync(target.absPath, "utf8");
    const sep = prev.endsWith("\n") ? "\n" : "\n\n";
    finalText = `${prev}${sep}${body}\n`;
  } else if (Array.isArray(tags) && tags.length > 0 && !body.startsWith("---\n")) {
    const tagList = tags.map((t) => String(t).trim().replace(/^#/, "")).filter(Boolean);
    finalText = `---\ntags: [${tagList.join(", ")}]\nupdatedAt: ${new Date().toISOString()}\n---\n\n${body}\n`;
  } else {
    finalText = body.endsWith("\n") ? body : `${body}\n`;
  }
  atomicWriteText(target.absPath, finalText, { mode: 0o600 });
  return { ok: true, relPath: target.relPath, bytes: Buffer.byteLength(finalText, "utf8") };
}

export function appendDailyVaultNote(vaultDir, { entry, date = new Date(), folder = "Daily" } = {}) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const relPath = folder ? `${folder}/${y}-${m}-${day}.md` : `${y}-${m}-${day}.md`;
  return writeVaultNote(vaultDir, relPath, { content: `- ${String(entry ?? "").trim()}`, append: true });
}
