import fs from "node:fs";
import path from "node:path";
import type { SkillItem, SkillUpsertInput } from "../../shared/protocol.js";
import { resolveRepoRoot } from "../paths.js";
import {
  defaultUserSkillsDir,
  isSameOrInsidePath,
  resolveRealPathBestEffort
} from "./shared.js";

const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function parseSkillMarkdownLocal(
  content: string,
  filePath: string,
  scope: "user" | "project"
): SkillItem | null {
  const text = String(content ?? "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  const fallbackName = path.basename(path.dirname(filePath)) || "untitled";
  let updatedAt = new Date().toISOString();
  try {
    updatedAt = fs.statSync(filePath).mtime.toISOString();
  } catch {
    // catch-ok: 读取技能文件 mtime 失败时回退当前时间戳
  }

  if (!match) {
    return {
      name: fallbackName,
      description: "",
      triggers: [],
      category: "",
      scope,
      filePath,
      updatedAt,
      body: text.trim()
    };
  }

  const meta: Record<string, unknown> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const sep = line.indexOf(":");
    if (sep === -1) continue;
    const key = line.slice(0, sep).trim().toLowerCase();
    const val = line.slice(sep + 1).trim();
    if (key === "triggers") {
      meta[key] = val
        .replace(/^\[|\]$/g, "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (key === "retired") {
      meta[key] = val.toLowerCase() === "true";
    } else {
      meta[key] = val;
    }
  }
  if (meta.retired === true) return null;

  return {
    name: typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : fallbackName,
    description: typeof meta.description === "string" ? meta.description : "",
    triggers: Array.isArray(meta.triggers) ? (meta.triggers as string[]) : [],
    category: typeof meta.category === "string" ? meta.category : "",
    scope,
    filePath,
    updatedAt,
    body: (match[2] ?? "").trim()
  };
}

function loadSkillsFromDirectoryLocal(dir: string, scope: "user" | "project"): SkillItem[] {
  if (!dir || !fs.existsSync(dir)) return [];
  const items: SkillItem[] = [];
  const walk = (current: string, depth: number): void => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase() === "skill.md") {
        try {
          const parsed = parseSkillMarkdownLocal(fs.readFileSync(full, "utf8"), full, scope);
          if (parsed) items.push(parsed);
        } catch {
          // catch-ok: 扫描期间忽略不可读或并发删除的 SKILL.md 文件
        }
      }
    }
  };
  walk(dir, 0);
  return items;
}

/** 扫描并合并用户级与项目级 `SKILL.md` 技能列表（按名称排序）。 */
export async function listDesktopSkills(
  cwd: string,
  _repoRoot: string = resolveRepoRoot(),
  userSkillsDir: string = defaultUserSkillsDir()
): Promise<SkillItem[]> {
  const userItems = loadSkillsFromDirectoryLocal(userSkillsDir, "user");
  const trimmedCwd = String(cwd ?? "").trim();
  if (!trimmedCwd) {
    return [...userItems].sort((a, b) => a.name.localeCompare(b.name));
  }
  const projectSkillsDir = path.join(path.resolve(trimmedCwd), ".pi", "skills");
  const projectItems =
    resolveRealPathBestEffort(projectSkillsDir) !== resolveRealPathBestEffort(userSkillsDir)
      ? loadSkillsFromDirectoryLocal(projectSkillsDir, "project")
      : [];

  return [...userItems, ...projectItems].sort((a, b) => a.name.localeCompare(b.name));
}

/** 新增或更新用户级/项目级 Skill Markdown 文档，内置路径越界守卫。 */
export async function upsertDesktopSkill(
  cwd: string,
  skill: SkillUpsertInput,
  repoRoot: string = resolveRepoRoot(),
  userSkillsDir: string = defaultUserSkillsDir()
): Promise<SkillItem[]> {
  const name = String(skill?.name ?? "").trim();
  if (!SKILL_SLUG_RE.test(name)) {
    throw new Error(
      `Invalid skill name "${name}": expected lowercase slug matching ^[a-z0-9][a-z0-9_-]{0,63}$`
    );
  }
  const body = String(skill?.body ?? "").trim();
  if (!body) {
    throw new Error("Skill body content cannot be empty");
  }

  const scope: "user" | "project" = skill.scope === "project" ? "project" : "user";
  const trimmedCwd = String(cwd ?? "").trim();
  if (scope === "project" && !trimmedCwd) {
    throw new Error("Workspace cwd is required for project-scoped skill");
  }
  const baseDir =
    scope === "project"
      ? path.join(path.resolve(trimmedCwd), ".pi", "skills")
      : path.resolve(userSkillsDir);
  fs.mkdirSync(baseDir, { recursive: true });

  const targetDir = path.join(baseDir, name);
  const realBase = resolveRealPathBestEffort(baseDir);
  const realTargetDir = resolveRealPathBestEffort(targetDir);
  if (!isSameOrInsidePath(realBase, realTargetDir) || realTargetDir === realBase) {
    throw new Error(`Unsafe skill directory rejected: ${targetDir}`);
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const targetFile = path.join(targetDir, "SKILL.md");

  const description = String(skill.description ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 400);
  const category = String(skill.category ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 80);
  const triggers = Array.isArray(skill.triggers)
    ? skill.triggers.map((t) => String(t).replace(/[\r\n,]+/g, "").trim()).filter(Boolean)
    : [];

  const frontmatter = [
    "---",
    `name: ${name}`,
    `description: ${description || `${name} procedural skill`}`,
    ...(category ? [`category: ${category}`] : []),
    ...(triggers.length > 0 ? [`triggers: [${triggers.join(", ")}]`] : []),
    "---"
  ].join("\n");

  const content = `${frontmatter}\n\n${body}\n`;
  fs.writeFileSync(targetFile, content, "utf8");

  return await listDesktopSkills(trimmedCwd, repoRoot, userSkillsDir);
}

/** 安全删除允许目录内的 `SKILL.md` 文件并清理空目录。 */
export async function deleteDesktopSkill(
  cwd: string,
  filePath: string,
  repoRoot: string = resolveRepoRoot(),
  userSkillsDir: string = defaultUserSkillsDir()
): Promise<SkillItem[]> {
  const raw = String(filePath ?? "").trim();
  if (!raw || raw.includes("\0")) {
    throw new Error("Skill filePath is required");
  }
  const abs = path.resolve(raw);
  if (path.basename(abs).toLowerCase() !== "skill.md") {
    throw new Error(`Refusing to delete non-SKILL.md file: ${raw}`);
  }

  const trimmedCwd = String(cwd ?? "").trim();
  const allowedRoots = [resolveRealPathBestEffort(userSkillsDir)];
  if (trimmedCwd) {
    allowedRoots.push(resolveRealPathBestEffort(path.join(path.resolve(trimmedCwd), ".pi", "skills")));
  }
  const realTarget = resolveRealPathBestEffort(abs);
  const matchedRoot = allowedRoots.find(
    (root) => realTarget !== root && isSameOrInsidePath(root, realTarget)
  );
  if (!matchedRoot) {
    throw new Error(`Refusing to delete skill outside allowed skill directories: ${raw}`);
  }

  if (fs.existsSync(abs)) {
    fs.unlinkSync(abs);
    const parent = path.dirname(abs);
    const realParent = resolveRealPathBestEffort(parent);
    if (realParent !== matchedRoot && isSameOrInsidePath(matchedRoot, realParent)) {
      try {
        if (fs.readdirSync(parent).length === 0) {
          fs.rmdirSync(parent);
        }
      } catch {
        // catch-ok: 尝试回收空技能父目录时忽略非空或并发竞争失败
      }
    }
  }

  return await listDesktopSkills(trimmedCwd, repoRoot, userSkillsDir);
}
