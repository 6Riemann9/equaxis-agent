import fs from "node:fs";
import path from "node:path";
import {
  defaultUserSkillsDir,
  resolveEquaxisAgentDir,
  resolveUserHomeDir
} from "#protocol/equaxis-paths";
import { selectWithinBudget } from "./context-budget.mjs";

/**
 * Skill store: load, score, and select procedural skills (SKILL.md).
 *
 * Mirrors the tool-catalog scoring style and reuses context-budget's budget
 * selection so skills are injected into context only when relevant and under a
 * hard token budget. Skill bodies are treated as untrusted reference material,
 * not executable instructions.
 */

/** A minimal MCP server declaration: stdio (command) or HTTP (url), with a
 * valid server name. Same shape as an mcpServers entry in mcp.json. */
function isValidMcpDeclaration(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const name = String(entry.name ?? "").trim();
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return false;
  if (typeof entry.command === "string" && entry.command.trim()) return true;
  if (typeof entry.url === "string" && /^https?:\/\//.test(entry.url.trim())) return true;
  return false;
}

/**
 * 解析 YAML 折叠/字面量块标量（`>` / `>-` / `|` / `|-`），返回拼接后文本与结束行索引。
 */
function readYamlBlockScalar(lines, startIndex, style) {
  const blockLines = [];
  let cursor = startIndex + 1;
  while (cursor < lines.length) {
    const nextLine = lines[cursor];
    if (nextLine.trim() === "" || /^[ \t]+/.test(nextLine)) {
      blockLines.push(nextLine);
      cursor += 1;
    } else {
      break;
    }
  }

  let minIndent = Infinity;
  for (const bLine of blockLines) {
    if (bLine.trim() === "") continue;
    const indentMatch = /^[ \t]+/.exec(bLine);
    const indentLen = indentMatch ? indentMatch[0].length : 0;
    if (indentLen < minIndent) minIndent = indentLen;
  }

  const dedented = Number.isFinite(minIndent)
    ? blockLines.map((bLine) => (bLine.trim() === "" ? "" : bLine.slice(minIndent)))
    : [];

  if (style === "|") {
    return { value: dedented.join("\n").trim(), endIndex: cursor - 1 };
  }

  const paragraphs = [];
  let current = [];
  for (const dLine of dedented) {
    const trimmed = dLine.trim();
    if (!trimmed) {
      if (current.length > 0) {
        paragraphs.push(current.join(" "));
        current = [];
      }
    } else {
      current.push(trimmed);
    }
  }
  if (current.length > 0) paragraphs.push(current.join(" "));
  return { value: paragraphs.join("\n").trim(), endIndex: cursor - 1 };
}

/** Parse frontmatter (---\n...\n---) + body from a SKILL.md or standalone .md file. */
export function parseSkillFile(content, filePath = "") {
  const text = String(content ?? "");
  const baseFile = path.basename(filePath);
  const fallbackName =
    baseFile && baseFile.toLowerCase() !== "skill.md"
      ? baseFile.replace(/\.md$/i, "")
      : (path.basename(path.dirname(filePath)) || "untitled");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) {
    return {
      name: fallbackName,
      description: "",
      triggers: [],
      body: text.trim(),
      filePath,
      baseDir: path.dirname(filePath),
      mcpServers: []
    };
  }
  const rawFrontmatter = match[1];
  const body = (match[2] ?? "").trim();
  const meta = {};
  const lines = rawFrontmatter.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^[ \t]/.test(line)) continue;
    const sep = line.indexOf(":");
    if (sep === -1) continue;
    const key = line.slice(0, sep).trim().toLowerCase();
    let value = line.slice(sep + 1).trim();
    const scalarMatch = /^([>|])[+-]?$/.exec(value);
    if (scalarMatch) {
      const parsedBlock = readYamlBlockScalar(lines, i, scalarMatch[1]);
      value = parsedBlock.value;
      i = parsedBlock.endIndex;
    }
    if (key === "triggers" || key === "evidence" || key === "related") {
      meta[key] = value.replace(/^\[|\]$/g, "").split(",").map((s) => s.trim()).filter(Boolean);
    } else if (key === "retired") {
      meta[key] = value.toLowerCase() === "true";
    } else {
      meta[key] = value;
    }
  }
  // Skill-embedded MCP: `mcp: <json-array>` declares servers the skill
  // needs. Parsed defensively — a malformed declaration must never break
  // loading the skill itself.
  let mcpServers = [];
  if (typeof meta.mcp === "string" && meta.mcp.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(meta.mcp);
      if (Array.isArray(parsed)) mcpServers = parsed.filter(isValidMcpDeclaration);
    } catch { /* catch-ok: 技能前置声明中的非 JSON 数组字段按空 MCP 列表忽略 */ }
  }
  return {
    name: meta.name || fallbackName,
    description: meta.description ?? "",
    triggers: meta.triggers ?? [],
    evidence: meta.evidence ?? [],
    // Google Agent Skills metadata: category for registry-style filtering,
    // dontUse for explicit negative space ("DON'T use this skill for X"),
    // related for cross-links to sibling skills (agentskills.io standard).
    category: meta.category ?? "",
    dontUse: meta.dontuse ?? "",
    related: meta.related ?? [],
    source: meta.source ?? "",
    created: meta.created ?? "",
    mcpServers,
    retired: meta.retired ?? false,
    retiredReason: meta.retiredreason ?? "",
    body,
    filePath,
    baseDir: path.dirname(filePath)
  };
}

const IGNORED_STANDALONE_SKILL_FILES = new Set([
  "readme.md",
  "changelog.md",
  "license.md",
  "contributing.md",
  "agents.md",
  "claude.md"
]);

function normalizePathKey(target, platform = process.platform) {
  const resolved = path.resolve(String(target ?? ""));
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function realpathSafe(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    // catch-ok: 目标路径可能尚不存在或无符号链接解析权限，安全回退 path.resolve
    return path.resolve(target);
  }
}

/**
 * 递归加载目录下所有技能文件：
 * - 任意层级（默认最大深度 6）中的 `SKILL.md`（大小写不敏感）；
 * - 根目录下的独立 `*.md` 单文件技能（仅当包含 YAML frontmatter 且非 README 等文档文件时加载，兼容非标准单文件结构）。
 */
export function loadSkillsFromDirectory(dir, options = {}) {
  const readFile = options.readFile ?? ((file) => fs.readFileSync(file, "utf-8"));
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : 6;
  if (!dir || !fs.existsSync(dir)) return [];
  const skills = [];
  const visitedDirs = new Set();

  const walk = (current, depth) => {
    if (depth > maxDepth) return;
    const realDirKey = normalizePathKey(realpathSafe(current));
    if (visitedDirs.has(realDirKey)) return;
    visitedDirs.add(realDirKey);

    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      // catch-ok: 跳过无权限或已失效的目录，避免影响其他技能加载
      return;
    }
    // 确定性排序，避免不同文件系统枚举顺序导致同名技能结果漂移
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(current, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const stat = fs.statSync(full);
          isDir = stat.isDirectory();
          isFile = stat.isFile();
        } catch {
          // catch-ok: 悬空符号链接安全跳过
          continue;
        }
      }
      if (isDir) {
        walk(full, depth + 1);
      } else if (isFile) {
        const lower = entry.name.toLowerCase();
        if (lower === "skill.md") {
          try {
            skills.push(parseSkillFile(readFile(full), full));
          } catch {
            // catch-ok: 跳过格式损坏或不可读的单个技能文件以免影响全局装载
          }
        } else if (depth === 0 && lower.endsWith(".md") && !IGNORED_STANDALONE_SKILL_FILES.has(lower)) {
          try {
            const raw = readFile(full);
            if (/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(String(raw ?? ""))) {
              skills.push(parseSkillFile(raw, full));
            }
          } catch {
            // catch-ok: 跳过不可读的根目录独立技能文件
          }
        }
      }
    }
  };

  walk(dir, 0);
  return skills;
}

/**
 * 统一解析 Equaxis 与上游 Pi 共享的全部技能搜索目录（按优先级去重）：
 * 1. `~/.equaxis/skills`（用户级 Equaxis 目录，保持与桌面目录最高优先级一致）
 * 2. `<workspace>/.equaxis/skills`（或自定义 `workspaceSkillsDir`）
 * 3. `<workspace>/.pi/skills`
 * 4. `<workspace>/.agents/skills`
 * 5. `<agentDir>/skills`（默认 `~/.equaxis/agent/skills`）
 * 6. `<home>/.agents/skills`
 */
export function resolveSkillSearchDirectories({
  workspaceDir = "",
  workspaceSkillsDir = "",
  env = process.env,
  platform = process.platform
} = {}) {
  const candidates = [];
  const push = (dir, scope) => {
    if (!dir || typeof dir !== "string" || !dir.trim()) return;
    candidates.push({ dir: path.resolve(dir), scope });
  };

  push(defaultUserSkillsDir(undefined, env, platform), "user-equaxis");
  if (workspaceSkillsDir) {
    push(workspaceSkillsDir, "project-equaxis");
  } else if (workspaceDir) {
    push(path.join(workspaceDir, ".equaxis", "skills"), "project-equaxis");
  }
  if (workspaceDir) {
    push(path.join(workspaceDir, ".pi", "skills"), "project-pi");
    push(path.join(workspaceDir, ".agents", "skills"), "project-agents");
  }
  const agentDir = resolveEquaxisAgentDir(undefined, env, platform);
  if (agentDir) {
    push(path.join(agentDir, "skills"), "user-agent");
  }
  const homeDir = resolveUserHomeDir(undefined, env, platform);
  if (homeDir) {
    push(path.join(homeDir, ".agents", "skills"), "user-agents");
  }

  const seen = new Set();
  const unique = [];
  for (const item of candidates) {
    const logicalKey = normalizePathKey(item.dir, platform);
    const physicalKey = fs.existsSync(item.dir) ? normalizePathKey(realpathSafe(item.dir), platform) : logicalKey;
    if (seen.has(logicalKey) || seen.has(physicalKey)) continue;
    seen.add(logicalKey);
    seen.add(physicalKey);
    unique.push(item);
  }
  return unique;
}

/**
 * 跨全部统一技能目录扫描并按优先级去重合并。
 * - 同名冲突：高优先级目录先命中者胜出，并记录 `collisions`。
 * - 已停用遮蔽（tombstone）：高优先级目录中标记 `retired: true` 的同名技能会阻断低优先级同名副本复活。
 */
export function loadUnifiedSearchableSkills(options = {}) {
  const directories = resolveSkillSearchDirectories(options);
  const byName = new Map();
  const seenFiles = new Set();
  const retiredNames = new Set();
  const collisions = [];

  for (const { dir, scope } of directories) {
    const loaded = loadSkillsFromDirectory(dir, options);
    for (const skill of loaded) {
      const fileKey = skill.filePath
        ? normalizePathKey(realpathSafe(skill.filePath), options.platform ?? process.platform)
        : "";
      if (fileKey && seenFiles.has(fileKey)) continue;
      if (fileKey) seenFiles.add(fileKey);

      const nameKey = String(skill.name ?? "").trim();
      if (!nameKey) continue;

      const existing = byName.get(nameKey);
      if (existing) {
        collisions.push({
          name: nameKey,
          winnerPath: existing.filePath,
          winnerScope: existing.sourceScope,
          winnerRetired: existing.retired === true,
          loserPath: skill.filePath,
          loserScope: scope
        });
        continue;
      }

      const enriched = { ...skill, sourceScope: scope, sourceDir: dir };
      byName.set(nameKey, enriched);
      if (enriched.retired === true) {
        retiredNames.add(nameKey);
      }
    }
  }

  return {
    skills: [...byName.values()],
    retiredNames,
    collisions,
    directories
  };
}

/**
 * 容错获取当前工作区与全局统一技能目录中被标记为 `retired: true` 的技能名集合。
 */
export function resolveRetiredSkillNamesForWorkspace(workspaceDir, rootDir = ".equaxis/skills") {
  try {
    const ws = String(workspaceDir ?? "");
    const rel = String(rootDir || ".equaxis/skills");
    return loadUnifiedSearchableSkills({
      workspaceDir: ws,
      workspaceSkillsDir: ws ? path.join(ws, rel) : ""
    }).retiredNames;
  } catch {
    // catch-ok: 已停用技能缓存刷新失败时保留空集合，避免阻塞会话启动
    return new Set();
  }
}

/** Only leading /skill: tokens are invocations. Ignore quoted examples and file contents. */
export function requestedSkillNames(prompt) {
  let rest = String(prompt ?? "").trimStart();
  while (rest.startsWith("<attached_")) {
    const header = /^<attached_(?:file|folder)\s+[^>]*>/.exec(rest);
    if (!header) break;
    let end = header[0].length;
    if (!header[0].endsWith("/>")) {
      const close = rest.indexOf("</attached_file>", end);
      if (close < 0) break;
      end = close + "</attached_file>".length;
    }
    rest = rest.slice(end).trimStart();
  }
  const names = new Set();
  while (rest.startsWith("/")) {
    const token = /^\/([a-zA-Z][a-zA-Z0-9_.:-]*)(?=\s|$)/.exec(rest);
    if (!token) break;
    if (token[1].startsWith("skill:") && token[1].length > 6) names.add(token[1].slice(6));
    rest = rest.slice(token[0].length).trimStart();
  }
  return names;
}

const tokenize = (value) => String(value ?? "").toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(Boolean);

const STOPWORDS = new Set([
  "a", "an", "the", "to", "of", "in", "on", "for", "with", "at", "by", "from",
  "is", "are", "was", "were", "be", "and", "or", "but", "not", "how", "what",
  "when", "why", "which", "this", "that", "it", "do", "does", "use", "using"
]);

/** Query tokens with common stopwords removed so substring scoring is not noise-dominated. */
function queryTokensFor(value) {
  return tokenize(value).filter((token) => !STOPWORDS.has(token));
}

/** Score a skill against query tokens. Name > triggers > description. */
export function scoreSkill(skill, queryTokens) {
  const nameTokens = tokenize(skill.name.replaceAll("-", " ").replaceAll("_", " "));
  const triggerTokens = tokenize((skill.triggers ?? []).join(" "));
  const descriptionTokens = tokenize(skill.description);
  const nameSet = new Set(nameTokens);
  let score = 0;
  for (const token of queryTokens) {
    if (nameSet.has(token)) score += 5;
    else if (triggerTokens.includes(token)) score += 3;
    else if (descriptionTokens.includes(token)) score += 2;
    else if (nameTokens.some((candidate) => candidate.includes(token) || token.includes(candidate))) score += 1;
  }
  return score;
}

/**
 * Negative-space tokens (Google Agent Skills "DON'T use for X"): skills
 * whose dontUse text matches the query are excluded from injection so
 * wrong-skill context never surfaces.
 */
export function negativeSpaceTokens(skill) {
  return new Set(tokenize(skill.dontUse));
}

/**
 * Select the most relevant skills under a token budget.
 * Returns selected (with estimatedTokens) and omitted lists.
 */
export function selectRelevantSkills(skills, query, options = {}) {
  const maxTokens = Math.max(1, Math.floor(Number(options.maxTokens ?? 3000)));
  const queryTokens = queryTokensFor(query);
  const requiredSet = new Set(
    Array.isArray(options.requiredNames)
      ? options.requiredNames
      : options.requiredNames instanceof Set
        ? options.requiredNames
        : []
  );
  const excludeSet = new Set(
    Array.isArray(options.excludeNames)
      ? options.excludeNames
      : options.excludeNames instanceof Set
        ? options.excludeNames
        : []
  );
  // Retired skills are excluded from injection: they failed evidence-driven
  // retirement (PracticeUnsafe 2608.12851) and must not resurface in context.
  const active = skills.filter((skill) => skill.retired !== true && !excludeSet.has(skill.name));
  const scored = [];
  const omitted = [];
  for (const skill of active) {
    const isRequired = requiredSet.has(skill.name);
    // Explicit names outrank fuzzy matches, while respecting exclusions and the same token budget.
    const score = options.requestedNames?.has(skill.name)
      ? 5 * queryTokens.length + 1
      : scoreSkill(skill, queryTokens);
    // requiredNames 必须在零分过滤前优先保留，确保始终进入预算筛选与强制保留阶段
    if (!isRequired && score <= 0 && queryTokens.length > 0) continue;
    if (!isRequired) {
      const negativeTokens = negativeSpaceTokens(skill);
      const negativeHit = queryTokens.some((token) => negativeTokens.has(token));
      if (negativeHit) {
        omitted.push({
          name: skill.name,
          reason: "negative_space",
          estimatedTokens: 0,
          filePath: skill.filePath ?? "",
          description: skill.description ?? "",
          score: 0
        });
        continue;
      }
    }
    scored.push({ skill, score });
  }
  scored.sort((left, right) => right.score - left.score || left.skill.name.localeCompare(right.skill.name));
  const items = scored.map(({ skill, score }) => ({
    name: skill.name,
    score,
    content: `${skill.description ? `${skill.description}\n` : ""}${skill.body}`,
    skill
  }));
  // Related-skill expansion (agentskills.io "Related Skills"): a selected
  // skill's declared related skills are pulled in at the anchor's score so
  // composite workflows reuse atomic skills without separate queries.
  if (options.followRelated !== false) {
    const byName = new Map(active.map((skill) => [skill.name, skill]));
    const selectedNames = new Set(items.map((item) => item.name));
    const relatedItems = [];
    for (const item of items) {
      for (const relatedName of item.skill.related ?? []) {
        const related = byName.get(relatedName);
        if (!related || selectedNames.has(relatedName)) continue;
        selectedNames.add(relatedName);
        const relatedScore = Math.max(item.score, scoreSkill(related, queryTokens));
        relatedItems.push({
          name: related.name,
          score: relatedScore,
          content: `${related.description ? `${related.description}\n` : ""}${related.body}`,
          skill: related,
          viaRelated: item.name
        });
      }
    }
    items.push(...relatedItems);
  }
  const { selected, omitted: budgetOmitted, usedTokens } = selectWithinBudget(items, { maxTokens, requiredNames: options.requiredNames });
  const itemByName = new Map(items.map((item) => [item.name, item]));
  return {
    selected: selected.map((item) => ({ ...item.skill, score: item.score, estimatedTokens: item.estimatedTokens, viaRelated: item.viaRelated ?? null })),
    omitted: [
      ...omitted,
      ...budgetOmitted.map((item) => {
        const source = itemByName.get(item.name);
        return {
          name: item.name,
          reason: item.reason,
          estimatedTokens: item.estimatedTokens,
          filePath: source?.skill?.filePath ?? "",
          description: source?.skill?.description ?? "",
          score: source?.score ?? 0
        };
      })
    ],
    usedTokens,
    maxTokens
  };
}

/**
 * 渲染因 Token 预算被省略的匹配技能摘要（含绝对路径与原因），便于模型用 `read` 分段读取或提高 `maxTokens`。
 */
export function renderBudgetOmittedSkills(omitted, options = {}) {
  const budgetItems = (Array.isArray(omitted) ? omitted : []).filter(
    (entry) => entry && entry.reason === "context_budget"
  );
  if (budgetItems.length === 0) return "";
  const maxTokens = Number.isFinite(Number(options.maxTokens)) ? Number(options.maxTokens) : null;
  const header = maxTokens
    ? `Matched skills omitted due to token budget (maxTokens=${maxTokens}); inspect with \`read\` (offset/limit) or call \`skill_search\` with a larger \`maxTokens\`:`
    : "Matched skills omitted due to token budget; inspect with `read` (offset/limit) or call `skill_search` with a larger `maxTokens`:";
  const lines = [header];
  for (const item of budgetItems) {
    const desc = String(item.description ?? "").replace(/\s+/g, " ").trim();
    const compactDesc = desc.length > 160 ? `${desc.slice(0, 157)}...` : desc;
    const tokNote = Number.isFinite(Number(item.estimatedTokens)) && Number(item.estimatedTokens) > 0
      ? ` (~${item.estimatedTokens} tokens)`
      : "";
    lines.push(`- ${item.name}${tokNote}${compactDesc ? ` — ${compactDesc}` : ""}`);
    if (item.filePath) {
      lines.push(`  Path: ${item.filePath}`);
    }
  }
  return lines.join("\n");
}

/** Render a skill as an injected block, matching Pi's <skill> reference format. */
export function renderSkillBlock(skill) {
  const body = String(skill.body ?? "").trim();
  const name = String(skill.name ?? "untitled");
  const location = String(skill.filePath ?? "");
  const lines = [];
  if (skill.description) lines.push(`> ${skill.description}`);
  lines.push(`<skill name="${name}"${location ? ` location="${location}"` : ""}>`);
  if (skill.baseDir) lines.push(`References are relative to ${skill.baseDir}.`);
  lines.push(body);
  lines.push(`</skill>`);
  return lines.join("\n");
}

const LESSON_TRIGGERS = {
  tool_failure: ["tool", "failure", "retry", "error"],
  result_incomplete: ["result", "contract", "validation"],
  repeated_error: ["retry", "loop", "clarify", "ask"]
};

/** Slugify a lesson type into a stable skill name fragment. */
function slugifyLessonType(type) {
  return String(type ?? "").replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "lesson";
}

/**
 * Deterministically derive a skill draft from an evidence-backed run reflection.
 * Returns null when the run has no promotable lessons (no evidence), so an empty
 * run never invents a procedure. The lesson body is copied verbatim from the
 * reflection; no model is involved in this derivation.
 */
export function deriveSkillFromRun(run) {
  const lessons = (run?.lessons ?? []).filter((lesson) => (lesson.evidence?.length ?? 0) > 0);
  if (!lessons.length) return null;
  const primary = lessons[0];
  const evidenceIds = lessons.flatMap((lesson) => lesson.evidence ?? []);
  const slug = slugifyLessonType(primary.type);
  const body = lessons.map((lesson) => `- ${lesson.lesson}`).join("\n");
  return {
    name: `reliability-${slug}`,
    description: `Evidence-backed procedure derived from a failed run (goal: ${String(run.goal ?? "").slice(0, 80)}).`,
    triggers: LESSON_TRIGGERS[primary.type] ?? ["failure"],
    body: `## When to apply\n\nA run failed with evidence from: ${evidenceIds.join(", ")}.\n\n## Procedure\n\n${body}`,
    evidence: evidenceIds,
    sourceRun: run.goal
  };
}

/** Serialize a skill back to SKILL.md so learn/manage can persist it. */
export function serializeSkill(skill) {
  // Sanitize frontmatter values: newlines/line-separators and `---` delimiters
  // would forge top-level metadata lines (e.g. `mcp:`) or close frontmatter early.
  const oneLine = (value) =>
    String(value ?? "")
      .replace(/[\r\n\0\u2028\u2029:]+/g, " ")
      .replace(/---+/g, " ")
      .trim();
  const oneLinePreserveColon = (value) =>
    String(value ?? "")
      .replace(/[\r\n\0\u2028\u2029]+/g, " ")
      .replace(/---+/g, " ")
      .trim();
  const sanitizeListItem = (value) =>
    String(value ?? "")
      .replace(/[\r\n\0\u2028\u2029]+/g, " ")
      .replace(/[\[\],]+/g, " ")
      .replace(/---+/g, " ")
      .trim();
  const sanitizeList = (list) => (Array.isArray(list) ? list.map(sanitizeListItem).filter(Boolean) : []);
  const frontmatter = ["---", `name: ${oneLine(skill.name)}`];
  if (skill.description) frontmatter.push(`description: ${oneLine(skill.description)}`);
  const triggers = sanitizeList(skill.triggers);
  if (triggers.length) frontmatter.push(`triggers: [${triggers.join(", ")}]`);
  if (skill.category) frontmatter.push(`category: ${oneLine(skill.category)}`);
  if (skill.dontUse) frontmatter.push(`dontUse: ${oneLine(skill.dontUse)}`);
  const related = sanitizeList(skill.related);
  if (related.length) frontmatter.push(`related: [${related.join(", ")}]`);
  if (skill.mcpServers?.length) {
    frontmatter.push(`mcp: ${JSON.stringify(skill.mcpServers).replace(/[\r\n\0\u2028\u2029]+/g, " ").replace(/---+/g, "\\u002d\\u002d\\u002d")}`);
  }
  // Provenance (血缘): evidence-backed skills stay auditable after deploy.
  // PracticeUnsafe (2608.12851) shows unsafe successes harden into skills and
  // get reused across sessions; persisting source+evidence makes every skill
  // traceable to the run that produced it.
  const evidence = sanitizeList(skill.evidence);
  if (evidence.length) frontmatter.push(`evidence: [${evidence.join(", ")}]`);
  if (skill.source) frontmatter.push(`source: ${oneLinePreserveColon(skill.source)}`);
  if (!skill.created && (evidence.length || skill.source)) frontmatter.push(`created: ${new Date().toISOString()}`);
  if (skill.created) frontmatter.push(`created: ${oneLinePreserveColon(skill.created)}`);
  if (skill.retired === true) {
    frontmatter.push("retired: true");
    if (skill.retiredReason) frontmatter.push(`retiredReason: ${oneLinePreserveColon(skill.retiredReason)}`);
  }
  frontmatter.push("---");
  return `${frontmatter.join("\n")}\n\n${String(skill.body ?? "").trim()}\n`;
}

/** Write a skill as SKILL.md under dir (returns the file path). */
export function writeSkillFile(dir, skill, options = {}) {
  const writeFile = options.writeFile ?? fs.writeFileSync;
  fs.mkdirSync(dir, { recursive: true });
  const name = String(skill.name ?? "").trim().replace(/[^a-z0-9-]+/gi, "-").toLowerCase();
  if (!name) throw new Error("skill name is required");
  const skillDir = path.join(dir, name);
  fs.mkdirSync(skillDir, { recursive: true });
  const filePath = path.join(skillDir, "SKILL.md");
  writeFile(filePath, serializeSkill(skill), "utf-8");
  return filePath;
}
