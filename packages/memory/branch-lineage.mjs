import fs from "node:fs";
import path from "node:path";
import { assertMemoryPathInside, resolveMemoryRoot } from "./paths.mjs";
import { parseFrontmatter, scanMemoryFiles } from "./scanner.mjs";
import {
  atomicWriteFile,
  checkMemoryFileByteLimit,
  isProtectedMemoryTarget,
  withMemoryWriteLock
} from "./store.mjs";
import {
  forkTranscriptTurns,
  rewindTranscriptTurns,
  sanitizeSessionId
} from "./transcripts.mjs";

export const BRANCH_LINEAGE_FILE = ".branch-lineage.json";
export const REWIND_QUARANTINE_DIR = ".rewind-quarantine";
const SCHEMA_VERSION = 1;
const FRONTMATTER_MAX_LINES = 30;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MARKDOWN_NOTE_RE = /^(?:notes|wiki)\/.+\.md$/i;

function createEmptyLineage() {
  return {
    schemaVersion: SCHEMA_VERSION,
    sessions: {},
    notes: {}
  };
}

function normalizeSessionKey(sessionId) {
  const raw = String(sessionId ?? "").trim();
  if (!raw) return "";
  return sanitizeSessionId(raw);
}

function normalizeRelPath(rawRelPath) {
  let clean = String(rawRelPath ?? "")
    .trim()
    .replace(/\\/g, "/");
  if (clean.startsWith("/memories/")) {
    clean = clean.slice("/memories/".length);
  }
  clean = clean.replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
  return clean;
}

function normalizeLineagePathKey(rawRelPath) {
  const clean = normalizeRelPath(rawRelPath);
  return process.platform === "win32" || process.platform === "darwin" ? clean.toLowerCase() : clean;
}

function findMatchingNoteKeys(notes, relPath) {
  const targetKey = normalizeLineagePathKey(relPath);
  if (!targetKey) return [];
  return Object.keys(notes).filter((k) => normalizeLineagePathKey(k) === targetKey);
}

function stripYamlQuotes(value) {
  const trimmed = String(value ?? "").trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseBooleanFlag(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return false;
}

function normalizeSessionsMap(rawSessions) {
  const out = {};
  if (!rawSessions || typeof rawSessions !== "object" || Array.isArray(rawSessions)) {
    return out;
  }
  for (const [key, value] of Object.entries(rawSessions)) {
    if (UNSAFE_KEYS.has(key) || !value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const safeKey = normalizeSessionKey(key);
    if (!safeKey) continue;
    const rawParent = typeof value.parentSessionId === "string" ? normalizeSessionKey(value.parentSessionId) : "";
    const ts = value.forkPointTimestampMs;
    out[safeKey] = {
      parentSessionId: rawParent || null,
      forkPointTimestampMs: typeof ts === "number" && Number.isFinite(ts) ? ts : null,
      forkPointEntryId:
        typeof value.forkPointEntryId === "string" && value.forkPointEntryId.trim()
          ? value.forkPointEntryId.trim()
          : null,
      createdAt: typeof value.createdAt === "string" ? value.createdAt : ""
    };
  }
  return out;
}

function normalizeNotesMap(rawNotes) {
  const out = {};
  if (!rawNotes || typeof rawNotes !== "object" || Array.isArray(rawNotes)) {
    return out;
  }
  for (const [key, value] of Object.entries(rawNotes)) {
    if (UNSAFE_KEYS.has(key) || !value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const cleanRel = normalizeRelPath(key);
    if (!cleanRel) continue;
    const createdAtMs = Number(value.createdAtMs);
    const entry = {
      sourceSession: normalizeSessionKey(value.sourceSession),
      sourceEntryId:
        typeof value.sourceEntryId === "string" && value.sourceEntryId.trim()
          ? value.sourceEntryId.trim()
          : null,
      createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : 0,
      promoted: Boolean(value.promoted)
    };
    if (value.quarantinedByRewind === true) {
      entry.quarantinedByRewind = true;
      entry.quarantinedAt = typeof value.quarantinedAt === "string" ? value.quarantinedAt : null;
    } else if (Object.prototype.hasOwnProperty.call(value, "quarantinedByRewind")) {
      entry.quarantinedByRewind = false;
      entry.quarantinedAt = typeof value.quarantinedAt === "string" ? value.quarantinedAt : null;
    }
    out[cleanRel] = entry;
  }
  return out;
}

function lineageFilePath(resolvedRoot) {
  return path.join(resolvedRoot, BRANCH_LINEAGE_FILE);
}

function writeBranchLineage(resolvedRoot, lineage) {
  atomicWriteFile(lineageFilePath(resolvedRoot), `${JSON.stringify(lineage, null, 2)}\n`);
}

/**
 * 从 Markdown 前 30 行 YAML frontmatter 提取溯源字段（兼容 scanner.mjs 尚未透传时的 raw 读取）。
 */
function extractProvenanceFrontmatter(raw) {
  const text = String(raw ?? "");
  const lines = text.split(/\r?\n/);
  const result = {
    sourceSession: "",
    sourceEntryId: "",
    promoted: false,
    sourceKind: ""
  };
  if (lines[0]?.trim() !== "---") return result;

  const limit = Math.min(lines.length - 1, FRONTMATTER_MAX_LINES - 1);
  let closeLine = -1;
  for (let i = 1; i <= limit; i += 1) {
    if (lines[i].trim() === "---") {
      closeLine = i;
      break;
    }
  }
  if (closeLine <= 0) return result;

  for (const line of lines.slice(1, closeLine)) {
    const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kvMatch) continue;
    const key = kvMatch[1].trim();
    const val = stripYamlQuotes(kvMatch[2]);
    if (key === "sourceSession") result.sourceSession = val;
    else if (key === "sourceEntryId") result.sourceEntryId = val;
    else if (key === "promoted") result.promoted = parseBooleanFlag(val);
    else if (key === "sourceKind") result.sourceKind = val.toLowerCase();
  }
  return result;
}

function resolveFileProvenance(file) {
  const hasRaw = typeof file?.raw === "string";
  const fromRaw = hasRaw ? extractProvenanceFrontmatter(file.raw) : null;
  const sourceSession =
    file?.sourceSession !== undefined ? String(file.sourceSession ?? "").trim() : fromRaw?.sourceSession ?? "";
  const sourceEntryId =
    file?.sourceEntryId !== undefined ? String(file.sourceEntryId ?? "").trim() : fromRaw?.sourceEntryId ?? "";
  const promoted =
    file?.promoted !== undefined ? parseBooleanFlag(file.promoted) : Boolean(fromRaw?.promoted);
  const sourceKind =
    file?.sourceKind !== undefined
      ? String(file.sourceKind ?? "").trim().toLowerCase()
      : fromRaw?.sourceKind ?? "";
  return {
    sourceSession: normalizeSessionKey(sourceSession),
    sourceEntryId,
    promoted,
    sourceKind
  };
}

function upsertFrontmatterBoolean(raw, relPath, key, value) {
  const text = String(raw ?? "");
  const lines = text.split(/\r?\n/);
  const boolText = value ? "true" : "false";

  if (lines[0]?.trim() === "---") {
    const limit = Math.min(lines.length - 1, FRONTMATTER_MAX_LINES - 1);
    let closeLine = -1;
    for (let i = 1; i <= limit; i += 1) {
      if (lines[i].trim() === "---") {
        closeLine = i;
        break;
      }
    }
    if (closeLine > 0) {
      const keyRe = new RegExp(`^${key}\\s*:`);
      const existingIdx = lines.slice(1, closeLine).findIndex((line) => keyRe.test(line));
      if (existingIdx !== -1) {
        const nextLines = [...lines];
        nextLines[existingIdx + 1] = `${key}: ${boolText}`;
        return { updated: true, content: nextLines.join("\n") };
      }
      if (closeLine >= FRONTMATTER_MAX_LINES - 1) {
        return { updated: false, content: text };
      }
      const nextLines = [
        ...lines.slice(0, closeLine),
        `${key}: ${boolText}`,
        ...lines.slice(closeLine)
      ];
      return { updated: true, content: nextLines.join("\n") };
    }
  }

  const parsed = parseFrontmatter(text, relPath);
  const trimmedBody = text.replace(/^\r?\n+/, "");
  const synthesized = [
    "---",
    `name: ${JSON.stringify(parsed.name)}`,
    `description: ${JSON.stringify(parsed.description)}`,
    `type: ${parsed.type}`,
    `${key}: ${boolText}`,
    "---",
    "",
    trimmedBody
  ].join("\n");
  return { updated: true, content: synthesized };
}

function isInsideDir(baseDir, candidatePath) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(candidatePath));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * 纯只读加载 `.branch-lineage.json`（缺失、符号链接或损坏时回退为空结构，零磁盘副作用）。
 */
export function readBranchLineage(memoryRoot) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  if (!resolvedRoot || !fs.existsSync(resolvedRoot)) {
    return createEmptyLineage();
  }
  const filePath = lineageFilePath(resolvedRoot);
  let stat;
  try {
    stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  } catch {
    // catch-ok: 分支血缘文件无权限或不可读取 stat 时按空结构降级
    return createEmptyLineage();
  }
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return createEmptyLineage();
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return createEmptyLineage();
    }
    return {
      schemaVersion: SCHEMA_VERSION,
      sessions: normalizeSessionsMap(parsed.sessions),
      notes: normalizeNotesMap(parsed.notes)
    };
  } catch {
    // catch-ok: 分支血缘 JSON 损坏或半写入时回退为空结构，避免阻断只读检索
    return createEmptyLineage();
  }
}

/**
 * 记录记忆笔记的创建会话与消息条目溯源信息。
 */
export function recordNoteProvenance(
  memoryRoot,
  relPath,
  { sourceSession, sourceEntryId = "", createdAtMs = Date.now(), promoted = false } = {}
) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  const checked = assertMemoryPathInside(resolvedRoot, relPath);
  if (!checked.relPath || isProtectedMemoryTarget(checked.relPath)) {
    throw new Error(`Refusing to record provenance for protected path: ${relPath}`);
  }
  const safeSession = normalizeSessionKey(sourceSession);
  if (!safeSession) {
    return { ok: false, skipped: true, reason: "empty_session" };
  }
  const cleanEntryId = String(sourceEntryId ?? "").trim();
  const numericTs = Number(createdAtMs);
  const entry = {
    sourceSession: safeSession,
    sourceEntryId: cleanEntryId || null,
    createdAtMs: Number.isFinite(numericTs) ? numericTs : Date.now(),
    promoted: Boolean(promoted)
  };

  return withMemoryWriteLock(resolvedRoot, () => {
    const lineage = readBranchLineage(resolvedRoot);
    for (const staleKey of findMatchingNoteKeys(lineage.notes, checked.relPath)) {
      if (staleKey !== checked.relPath) delete lineage.notes[staleKey];
    }
    lineage.notes[checked.relPath] = entry;
    writeBranchLineage(resolvedRoot, lineage);
    return { ok: true, relPath: checked.relPath, entry };
  });
}

/**
 * 清除指定笔记在 `.branch-lineage.json` 中的陈旧溯源/回滚隔离记录（Windows 上大小写无关匹配）。
 * 若 `.branch-lineage.json` 不存在或不包含该键，严格保持零磁盘副作用。
 */
export function clearNoteProvenance(memoryRoot, relPath) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  if (!resolvedRoot || !fs.existsSync(lineageFilePath(resolvedRoot))) {
    return { ok: true, skipped: true };
  }
  const cleanRel = normalizeRelPath(relPath);
  const targetKey = normalizeLineagePathKey(cleanRel);
  if (!targetKey) return { ok: true, skipped: true };
  const dirPrefix = `${targetKey}/`;
  const matchesTarget = (k) => {
    const norm = normalizeLineagePathKey(k);
    return norm === targetKey || norm.startsWith(dirPrefix);
  };
  const hasMatch = (notes) => Object.keys(notes).some(matchesTarget);
  const preLineage = readBranchLineage(resolvedRoot);
  if (!hasMatch(preLineage.notes)) {
    return { ok: true, skipped: true };
  }
  return withMemoryWriteLock(resolvedRoot, () => {
    const lineage = readBranchLineage(resolvedRoot);
    if (!hasMatch(lineage.notes)) {
      return { ok: true, skipped: true };
    }
    for (const key of Object.keys(lineage.notes)) {
      if (matchesTarget(key)) {
        delete lineage.notes[key];
      }
    }
    writeBranchLineage(resolvedRoot, lineage);
    return { ok: true, skipped: false, relPath: cleanRel };
  });
}

/**
 * 在笔记或目录重命名时同步迁移 `.branch-lineage.json` 中的溯源与晋升记录（Windows 上大小写无关匹配）。
 * 若 `.branch-lineage.json` 不存在或源路径无记录，严格保持零磁盘副作用。
 */
export function moveNoteProvenance(memoryRoot, oldRelPath, newRelPath) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  if (!resolvedRoot || !fs.existsSync(lineageFilePath(resolvedRoot))) {
    return { ok: true, skipped: true };
  }
  const oldRel = normalizeRelPath(oldRelPath);
  const newRel = normalizeRelPath(newRelPath);
  if (!oldRel || !newRel || oldRel === newRel) {
    return { ok: true, skipped: true };
  }
  const oldKey = normalizeLineagePathKey(oldRel);
  const newKey = normalizeLineagePathKey(newRel);
  const oldKeyPrefix = `${oldKey}/`;
  const newKeyPrefix = `${newKey}/`;
  const newPrefix = `${newRel}/`;
  const hasAny = (notes) =>
    Object.keys(notes).some((k) => {
      const norm = normalizeLineagePathKey(k);
      return norm === oldKey || norm === newKey || norm.startsWith(oldKeyPrefix) || norm.startsWith(newKeyPrefix);
    });
  const preLineage = readBranchLineage(resolvedRoot);
  if (!hasAny(preLineage.notes)) {
    return { ok: true, skipped: true };
  }
  return withMemoryWriteLock(resolvedRoot, () => {
    const lineage = readBranchLineage(resolvedRoot);
    if (!hasAny(lineage.notes)) {
      return { ok: true, skipped: true };
    }
    let changed = false;
    const oldExactKeys = findMatchingNoteKeys(lineage.notes, oldRel);
    const newExactKeys = findMatchingNoteKeys(lineage.notes, newRel);
    if (oldExactKeys.length > 0) {
      const entry = { ...lineage.notes[oldExactKeys[0]] };
      for (const k of oldExactKeys) delete lineage.notes[k];
      for (const k of newExactKeys) delete lineage.notes[k];
      lineage.notes[newRel] = entry;
      changed = true;
    } else if (newExactKeys.length > 0) {
      for (const k of newExactKeys) delete lineage.notes[k];
      changed = true;
    }
    const movedChildren = [];
    const oldSegCount = oldRel.split("/").length;
    for (const key of Object.keys(lineage.notes)) {
      const norm = normalizeLineagePathKey(key);
      if (norm.startsWith(oldKeyPrefix)) {
        const cleanKey = normalizeRelPath(key);
        const suffix = cleanKey.split("/").slice(oldSegCount).join("/");
        if (suffix) {
          movedChildren.push([key, `${newPrefix}${suffix}`, lineage.notes[key]]);
        }
      } else if (norm.startsWith(newKeyPrefix)) {
        delete lineage.notes[key];
        changed = true;
      }
    }
    for (const [srcKey, dstKey, entry] of movedChildren) {
      delete lineage.notes[srcKey];
      for (const clash of findMatchingNoteKeys(lineage.notes, dstKey)) {
        delete lineage.notes[clash];
      }
      lineage.notes[dstKey] = { ...entry };
      changed = true;
    }
    if (changed) {
      writeBranchLineage(resolvedRoot, lineage);
    }
    return { ok: true, skipped: !changed, oldRelPath: oldRel, newRelPath: newRel };
  });
}

/**
 * 记录会话分叉父子边并同步复制分叉点前的 Layer 1 转录。
 * `memoryRoot` 尚未初始化时严格零磁盘副作用跳过。
 */
export function recordSessionFork(
  memoryRoot,
  {
    parentSessionId,
    childSessionId,
    forkPointTimestampMs = null,
    forkPointEntryId = null
  } = {}
) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  if (!resolvedRoot || !fs.existsSync(resolvedRoot)) {
    return { ok: true, skipped: true, transcriptsCopied: 0 };
  }
  const safeParent = normalizeSessionKey(parentSessionId);
  const safeChild = normalizeSessionKey(childSessionId);
  if (!safeParent || !safeChild || safeParent === safeChild) {
    return { ok: true, skipped: true, transcriptsCopied: 0 };
  }

  const cleanTs =
    typeof forkPointTimestampMs === "number" && Number.isFinite(forkPointTimestampMs)
      ? forkPointTimestampMs
      : null;
  const cleanEntryId =
    typeof forkPointEntryId === "string" && forkPointEntryId.trim()
      ? forkPointEntryId.trim()
      : null;

  withMemoryWriteLock(resolvedRoot, () => {
    const lineage = readBranchLineage(resolvedRoot);
    lineage.sessions[safeChild] = {
      parentSessionId: safeParent,
      forkPointTimestampMs: cleanTs,
      forkPointEntryId: cleanEntryId,
      createdAt: new Date().toISOString()
    };
    writeBranchLineage(resolvedRoot, lineage);
  });

  // 必须在释放 lineage 锁后再调用 forkTranscriptTurns，避免 withFileLeaseSync 非重入死锁
  const txResult = forkTranscriptTurns(resolvedRoot, safeParent, safeChild, {
    upToTimestampMs: cleanTs
  });

  return {
    ok: true,
    skipped: false,
    parentSessionId: safeParent,
    childSessionId: safeChild,
    transcriptsCopied: txResult.copied ?? 0,
    filePath: txResult.filePath ?? null
  };
}

/**
 * 将指定笔记显式晋升为项目级共享记忆（在 `.branch-lineage.json` 与 Markdown frontmatter 写入 `promoted: true`）。
 */
export function promoteNoteToProject(memoryRoot, relPath, { maxFileBytes } = {}) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  const checked = assertMemoryPathInside(resolvedRoot, relPath);
  if (!checked.relPath || isProtectedMemoryTarget(checked.relPath)) {
    return {
      ok: false,
      code: "FORBIDDEN",
      error: `Refusing to promote protected path: ${relPath}`
    };
  }
  if (!resolvedRoot || !fs.existsSync(resolvedRoot)) {
    return {
      ok: false,
      code: "ENOENT",
      error: `Memory root does not exist: ${resolvedRoot}`
    };
  }

  const preLeafStat = fs.lstatSync(checked.absPath, { throwIfNoEntry: false });
  if (preLeafStat?.isSymbolicLink()) {
    return {
      ok: false,
      code: "FORBIDDEN",
      error: `Refusing to promote symlink path: /memories/${checked.relPath}`
    };
  }

  return withMemoryWriteLock(resolvedRoot, () => {
    const lockedTarget = assertMemoryPathInside(resolvedRoot, checked.relPath);
    const realRoot = assertMemoryPathInside(resolvedRoot, "").realPath;
    const realRel = path.relative(realRoot, lockedTarget.realPath).replaceAll("\\", "/");
    if (
      !realRel ||
      realRel === ".." ||
      realRel.startsWith("../") ||
      path.isAbsolute(realRel) ||
      isProtectedMemoryTarget(realRel)
    ) {
      return {
        ok: false,
        code: "FORBIDDEN",
        error: `Refusing to promote protected path: /memories/${checked.relPath}`
      };
    }

    const leafStat = fs.lstatSync(lockedTarget.absPath, { throwIfNoEntry: false });
    if (leafStat?.isSymbolicLink()) {
      return {
        ok: false,
        code: "FORBIDDEN",
        error: `Refusing to promote symlink path: /memories/${checked.relPath}`
      };
    }

    let frontmatterUpdated = false;
    let fileProvenance = null;
    let fileMtimeMs = null;

    if (leafStat?.isFile() && MARKDOWN_NOTE_RE.test(checked.relPath)) {
      const raw = fs.readFileSync(lockedTarget.realPath, "utf8");
      fileProvenance = extractProvenanceFrontmatter(raw);
      fileMtimeMs = leafStat.mtimeMs;
      const next = upsertFrontmatterBoolean(raw, checked.relPath, "promoted", true);
      if (next.updated) {
        const byteCheck = checkMemoryFileByteLimit(next.content, maxFileBytes);
        if (byteCheck.ok) {
          if (next.content !== raw) {
            atomicWriteFile(lockedTarget.realPath, next.content);
          }
          frontmatterUpdated = true;
        }
      }
    }

    const lineage = readBranchLineage(resolvedRoot);
    const matchingKeys = findMatchingNoteKeys(lineage.notes, checked.relPath);
    const existing = matchingKeys.length > 0 ? lineage.notes[matchingKeys[0]] : undefined;
    for (const k of matchingKeys) {
      if (k !== checked.relPath) delete lineage.notes[k];
    }
    lineage.notes[checked.relPath] = {
      sourceSession: existing?.sourceSession || normalizeSessionKey(fileProvenance?.sourceSession),
      sourceEntryId: existing?.sourceEntryId ?? (fileProvenance?.sourceEntryId || null),
      createdAtMs: existing?.createdAtMs ?? (fileMtimeMs ?? Date.now()),
      promoted: true,
      ...(existing && Object.prototype.hasOwnProperty.call(existing, "quarantinedByRewind")
        ? {
            quarantinedByRewind: existing.quarantinedByRewind,
            quarantinedAt: existing.quarantinedAt ?? null
          }
        : {})
    };
    writeBranchLineage(resolvedRoot, lineage);

    return {
      ok: true,
      relPath: checked.relPath,
      promoted: true,
      frontmatterUpdated
    };
  });
}

/**
 * 纯只读计算当前会话可见的记忆范围，屏蔽同分叉家族中兄弟/后代分支及同会话弃用分支的未晋升笔记。
 */
export function computeBranchVisibility(
  memoryRoot,
  {
    sessionId = "",
    ancestorSessionIds = [],
    branchEntryIds = null,
    files = null
  } = {}
) {
  const safeSessionId = normalizeSessionKey(sessionId);
  const lineage = readBranchLineage(memoryRoot);

  const allowedSessions = new Set();
  const walkAncestors = (startId) => {
    let cur = normalizeSessionKey(startId);
    const visited = new Set();
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      allowedSessions.add(cur);
      cur = lineage.sessions[cur]?.parentSessionId ?? "";
    }
  };

  if (safeSessionId) walkAncestors(safeSessionId);
  if (Array.isArray(ancestorSessionIds)) {
    for (const anc of ancestorSessionIds) {
      walkAncestors(anc);
    }
  }

  // 构建分叉家族无向邻接表，仅屏蔽与当前会话共享根节点/祖先的兄弟与后代分支
  const adjacency = new Map();
  const linkEdge = (a, b) => {
    if (!a || !b || a === b) return;
    let setA = adjacency.get(a);
    if (!setA) {
      setA = new Set();
      adjacency.set(a, setA);
    }
    setA.add(b);
  };

  for (const [childId, edge] of Object.entries(lineage.sessions)) {
    const parentId = edge?.parentSessionId;
    if (parentId) {
      linkEdge(childId, parentId);
      linkEdge(parentId, childId);
    }
  }

  const siblingSessions = new Set();
  if (allowedSessions.size > 0) {
    const queue = [...allowedSessions];
    const seen = new Set(allowedSessions);
    while (queue.length > 0) {
      const current = queue.shift();
      const neighbors = adjacency.get(current);
      if (!neighbors) continue;
      for (const next of neighbors) {
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
        if (!allowedSessions.has(next)) {
          siblingSessions.add(next);
        }
      }
    }
  }

  let branchSet = null;
  if (branchEntryIds instanceof Set && branchEntryIds.size > 0) {
    const cleaned = new Set([...branchEntryIds].map((id) => String(id ?? "").trim()).filter(Boolean));
    if (cleaned.size > 0) branchSet = cleaned;
  } else if (Array.isArray(branchEntryIds) && branchEntryIds.length > 0) {
    const cleaned = new Set(branchEntryIds.map((id) => String(id ?? "").trim()).filter(Boolean));
    if (cleaned.size > 0) branchSet = cleaned;
  }

  const mergedNotes = new Map();
  for (const [relPath, entry] of Object.entries(lineage.notes)) {
    const cleanRel = normalizeRelPath(relPath);
    const key = normalizeLineagePathKey(cleanRel);
    if (!key) continue;
    const prev = mergedNotes.get(key);
    const paths = prev?.paths ?? new Set();
    paths.add(cleanRel);
    mergedNotes.set(key, {
      paths,
      sourceSession: entry.sourceSession || prev?.sourceSession || "",
      sourceEntryId: entry.sourceEntryId || prev?.sourceEntryId || "",
      promoted: Boolean(entry.promoted || prev?.promoted),
      sourceKind: prev?.sourceKind || "",
      quarantinedByRewind: entry.quarantinedByRewind === true || prev?.quarantinedByRewind === true
    });
  }

  if (Array.isArray(files)) {
    for (const file of files) {
      const cleanRel = normalizeRelPath(file?.relPath ?? file?.path ?? "");
      const key = normalizeLineagePathKey(cleanRel);
      if (!key) continue;
      const fm = resolveFileProvenance(file);
      const prev = mergedNotes.get(key);
      const paths = prev?.paths ?? new Set();
      paths.add(cleanRel);
      mergedNotes.set(key, {
        paths,
        sourceSession: prev?.sourceSession || fm.sourceSession,
        sourceEntryId: prev?.sourceEntryId || fm.sourceEntryId,
        promoted: Boolean(prev?.promoted || fm.promoted),
        sourceKind: fm.sourceKind || prev?.sourceKind || "",
        quarantinedByRewind: Boolean(prev?.quarantinedByRewind)
      });
    }
  }

  const hiddenNotePaths = new Set();
  for (const meta of mergedNotes.values()) {
    if (meta.promoted === true) continue;
    if (meta.sourceKind === "dream") continue;
    let hide = false;
    if (meta.quarantinedByRewind === true) {
      hide = true;
    } else if (meta.sourceSession) {
      if (siblingSessions.has(meta.sourceSession)) {
        hide = true;
      } else if (
        safeSessionId &&
        meta.sourceSession === safeSessionId &&
        meta.sourceEntryId &&
        branchSet &&
        !branchSet.has(meta.sourceEntryId)
      ) {
        hide = true;
      }
    }
    if (hide) {
      for (const p of meta.paths) hiddenNotePaths.add(p);
    }
  }

  return {
    sessionId: safeSessionId,
    allowedSessions,
    siblingSessions,
    hiddenNotePaths
  };
}

function collectRollbackCandidates(resolvedRoot, lineage, safeSession, cutoffTimestampMs, removedEntryIdSet, nowMs) {
  const hasCutoff = typeof cutoffTimestampMs === "number" && Number.isFinite(cutoffTimestampMs);
  const candidates = new Map();

  for (const [relPath, entry] of Object.entries(lineage.notes)) {
    if (entry.sourceSession !== safeSession) continue;
    if (entry.promoted === true || entry.quarantinedByRewind === true) continue;
    const cleanRel = normalizeRelPath(relPath);
    const key = normalizeLineagePathKey(cleanRel);
    if (!key) continue;
    candidates.set(key, {
      relPath: cleanRel,
      sourceSession: safeSession,
      sourceEntryId: entry.sourceEntryId || "",
      createdAtMs: Number.isFinite(entry.createdAtMs) ? entry.createdAtMs : null,
      promoted: Boolean(entry.promoted),
      sourceKind: "",
      existing: entry
    });
  }

  const scannedFiles = scanMemoryFiles(resolvedRoot, {
    maxFiles: Infinity,
    includeWiki: true,
    now: nowMs
  });
  for (const file of scannedFiles) {
    const cleanRel = normalizeRelPath(file.relPath);
    const key = normalizeLineagePathKey(cleanRel);
    if (!key) continue;
    const fm = resolveFileProvenance(file);
    const prev = candidates.get(key);
    const matchingKeys = findMatchingNoteKeys(lineage.notes, cleanRel);
    const lineageEntries = matchingKeys.map((k) => lineage.notes[k]).filter(Boolean);
    const lineageEntry = lineageEntries[0];
    const effectiveSession = prev?.sourceSession || lineageEntry?.sourceSession || fm.sourceSession;
    if (effectiveSession !== safeSession) continue;
    const promoted = Boolean(
      prev?.promoted || lineageEntries.some((e) => e.promoted === true) || fm.promoted
    );
    const sourceKind = fm.sourceKind || prev?.sourceKind || "";
    const quarantined = lineageEntries.some((e) => e.quarantinedByRewind === true);
    if (promoted || sourceKind === "dream" || quarantined) {
      candidates.delete(key);
      continue;
    }
    candidates.set(key, {
      relPath: cleanRel,
      sourceSession: safeSession,
      sourceEntryId: prev?.sourceEntryId || lineageEntry?.sourceEntryId || fm.sourceEntryId || "",
      createdAtMs:
        prev?.createdAtMs ??
        (Number.isFinite(lineageEntry?.createdAtMs) ? lineageEntry.createdAtMs : file.mtimeMs),
      promoted: false,
      sourceKind,
      existing: lineageEntry ?? null
    });
  }

  const matched = [];
  for (const item of candidates.values()) {
    const matchByEntry = Boolean(item.sourceEntryId && removedEntryIdSet.has(item.sourceEntryId));
    const matchByTime =
      hasCutoff && Number.isFinite(item.createdAtMs) && item.createdAtMs > cutoffTimestampMs;
    if (matchByEntry || matchByTime) {
      matched.push(item);
    }
  }
  return matched;
}

/**
 * 同步回滚指定会话尾部记忆：截断 Layer 1 转录，并将尾部未晋升笔记隔离备份至 `.rewind-quarantine/`。
 * `memoryRoot` 尚未初始化或缺少 `sessionId` 时严格零磁盘副作用跳过。
 */
export function rollbackSessionMemoryTail(
  memoryRoot,
  {
    sessionId,
    cutoffTimestampMs = null,
    removedEntryIds = [],
    rollbackNotes = true,
    rebuildIndex = null,
    now = () => Date.now()
  } = {}
) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  const safeSession = normalizeSessionKey(sessionId);
  if (!resolvedRoot || !fs.existsSync(resolvedRoot) || !safeSession) {
    return {
      ok: true,
      skipped: true,
      transcriptsPruned: 0,
      notesRolledBack: [],
      quarantineDir: null
    };
  }

  // 在获取写锁之前截断转录，避免 withFileLeaseSync 非重入死锁
  const txResult = rewindTranscriptTurns(resolvedRoot, safeSession, {
    afterTimestampMs: cutoffTimestampMs,
    removedEntryIds
  });
  const transcriptsPruned = txResult.pruned ?? 0;

  if (!rollbackNotes) {
    return {
      ok: true,
      skipped: false,
      transcriptsPruned,
      notesRolledBack: [],
      quarantineDir: null
    };
  }

  const removedEntryIdSet = new Set(
    Array.isArray(removedEntryIds)
      ? removedEntryIds.map((id) => String(id ?? "").trim()).filter(Boolean)
      : []
  );
  const hasCutoff = typeof cutoffTimestampMs === "number" && Number.isFinite(cutoffTimestampMs);
  const nowMs = typeof now === "function" ? Number(now()) : Number(now) || Date.now();
  if (removedEntryIdSet.size === 0 && !hasCutoff) {
    return {
      ok: true,
      skipped: false,
      transcriptsPruned,
      notesRolledBack: [],
      quarantineDir: null
    };
  }

  // 先只读预检，无命中笔记时不创建写锁与隔离目录
  const preLineage = readBranchLineage(resolvedRoot);
  const preMatches = collectRollbackCandidates(
    resolvedRoot,
    preLineage,
    safeSession,
    cutoffTimestampMs,
    removedEntryIdSet,
    nowMs
  );
  if (preMatches.length === 0) {
    return {
      ok: true,
      skipped: false,
      transcriptsPruned,
      notesRolledBack: [],
      quarantineDir: null
    };
  }

  const outcome = withMemoryWriteLock(resolvedRoot, () => {
    const lineage = readBranchLineage(resolvedRoot);
    const matched = collectRollbackCandidates(
      resolvedRoot,
      lineage,
      safeSession,
      cutoffTimestampMs,
      removedEntryIdSet,
      nowMs
    );
    const notesRolledBack = [];
    let quarantineDir = null;
    const realRoot = assertMemoryPathInside(resolvedRoot, "").realPath;

    for (const item of matched) {
      let checked;
      try {
        checked = assertMemoryPathInside(resolvedRoot, item.relPath);
      } catch {
        // catch-ok: 血缘记录包含非法或越界路径时跳过回滚删除，保护外部文件系统
        continue;
      }
      if (!checked.relPath || isProtectedMemoryTarget(checked.relPath)) continue;

      const leafStat = fs.lstatSync(checked.absPath, { throwIfNoEntry: false });
      if (!leafStat) continue;

      const realRel = path.relative(realRoot, checked.realPath).replaceAll("\\", "/");
      if (
        !leafStat.isSymbolicLink() &&
        (!realRel || realRel === ".." || realRel.startsWith("../") || path.isAbsolute(realRel) || isProtectedMemoryTarget(realRel))
      ) {
        continue;
      }

      if (!quarantineDir) {
        quarantineDir = path.join(
          resolvedRoot,
          REWIND_QUARANTINE_DIR,
          `${safeSession}-${Math.floor(nowMs)}`
        );
      }

      if (leafStat.isSymbolicLink()) {
        // 不跟随符号链接读取内容，仅移除链接自身，防止外泄记忆库外文件
        fs.unlinkSync(checked.absPath);
      } else if (leafStat.isFile()) {
        const backupPath = path.join(quarantineDir, ...checked.relPath.split("/"));
        if (!isInsideDir(quarantineDir, backupPath)) continue;
        const content = fs.readFileSync(checked.absPath, "utf8");
        atomicWriteFile(backupPath, content);
        fs.rmSync(checked.absPath, { force: false });
      } else {
        continue;
      }

      for (const staleKey of findMatchingNoteKeys(lineage.notes, checked.relPath)) {
        if (staleKey !== checked.relPath) delete lineage.notes[staleKey];
      }
      lineage.notes[checked.relPath] = {
        ...(item.existing ?? {
          sourceSession: safeSession,
          sourceEntryId: item.sourceEntryId || null,
          createdAtMs: Number.isFinite(item.createdAtMs) ? item.createdAtMs : nowMs,
          promoted: false
        }),
        quarantinedByRewind: true,
        quarantinedAt: new Date(nowMs).toISOString()
      };
      notesRolledBack.push(checked.relPath);
    }

    if (notesRolledBack.length > 0) {
      writeBranchLineage(resolvedRoot, lineage);
    }

    return { notesRolledBack, quarantineDir };
  });

  if (outcome.notesRolledBack.length > 0 && typeof rebuildIndex === "function") {
    rebuildIndex(resolvedRoot);
  }

  return {
    ok: true,
    skipped: false,
    transcriptsPruned,
    notesRolledBack: outcome.notesRolledBack,
    quarantineDir: outcome.quarantineDir
  };
}

/**
 * 按工作区路径解析记忆库并同步执行会话回滚（记忆库不存在时零磁盘副作用）。
 */
export function syncSessionMemoryRewind({
  cwd,
  storage = "project-global",
  rootDir = ".equaxis/memory",
  homeDir,
  env,
  sessionId,
  cutoffTimestampMs = null,
  removedEntryIds = [],
  rollbackNotes = true,
  rebuildIndex = null,
  now = () => Date.now()
} = {}) {
  const memoryRoot = resolveMemoryRoot({ cwd, storage, rootDir, homeDir, env });
  if (!fs.existsSync(memoryRoot)) {
    return {
      ok: true,
      skipped: true,
      transcriptsPruned: 0,
      notesRolledBack: [],
      quarantineDir: null
    };
  }
  return rollbackSessionMemoryTail(memoryRoot, {
    sessionId,
    cutoffTimestampMs,
    removedEntryIds,
    rollbackNotes,
    rebuildIndex,
    now
  });
}

/**
 * 按工作区路径解析记忆库并同步记录会话分叉及复制转录（记忆库不存在时零磁盘副作用）。
 */
export function syncSessionMemoryFork({
  cwd,
  storage = "project-global",
  rootDir = ".equaxis/memory",
  homeDir,
  env,
  parentSessionId,
  childSessionId,
  forkPointTimestampMs = null,
  forkPointEntryId = null
} = {}) {
  const memoryRoot = resolveMemoryRoot({ cwd, storage, rootDir, homeDir, env });
  if (!fs.existsSync(memoryRoot)) {
    return { ok: true, skipped: true, transcriptsCopied: 0 };
  }
  return recordSessionFork(memoryRoot, {
    parentSessionId,
    childSessionId,
    forkPointTimestampMs,
    forkPointEntryId
  });
}
