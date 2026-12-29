import { cleanAnchors } from "./drift.mjs";
import fs from "node:fs";
import path from "node:path";
import { MEMORY_LIMITS, isValidMemoryType } from "#protocol/memory-port";
import { MEMORY_ASSERTION_KINDS } from "#protocol/personal-space";

const ONE_DAY_MS = 86_400_000;

function stripQuotes(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseListValue(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed) return [];
  const inner = trimmed.startsWith("[") && trimmed.endsWith("]")
    ? trimmed.slice(1, -1)
    : trimmed;
  return inner
    .split(",")
    .map((item) => stripQuotes(item))
    .map((item) => item.trim())
    .filter(Boolean);
}

function firstHeadingOrStem(body, relPath) {
  const headingMatch = String(body ?? "").match(/^\s{0,3}#+\s+(.+)$/m);
  if (headingMatch?.[1]) return headingMatch[1].trim().slice(0, 120);
  const stem = path.posix.basename(String(relPath || "note.md"), path.posix.extname(String(relPath || "note.md")));
  return stem || "note";
}

function joinWrappedParagraphLines(prev, next) {
  if (!prev) return next;
  const prevTail = prev[prev.length - 1];
  const nextHead = next[0];
  const needsSpace =
    /[A-Za-z0-9`*_)\]}.,:;!?]/.test(prevTail) && /[A-Za-z0-9`*_(\[{]/.test(nextHead);
  return needsSpace ? `${prev} ${next}` : `${prev}${next}`;
}

function firstSummaryLine(body) {
  let inFence = false;
  let summary = "";
  let started = false;

  for (const line of String(body ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      if (started) break;
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!trimmed) {
      if (started) break;
      continue;
    }
    if (trimmed.startsWith("#") || /^-{3,}$/.test(trimmed)) {
      if (started) break;
      continue;
    }
    if (started && /^(?:[-*+]\s|\d+\.\s|>\s|\|)/.test(trimmed)) {
      break;
    }
    summary = joinWrappedParagraphLines(summary, trimmed);
    started = true;
    if (summary.length >= 160) break;
  }
  return summary.slice(0, 160).trim();
}

/**
 * 解析记忆笔记前 FRONTMATTER_MAX_LINES（30）行内的 YAML frontmatter。
 */
export function parseFrontmatter(raw, relPath = "") {
  const text = String(raw ?? "");
  const lines = text.split(/\r?\n/);
  let meta = {};
  let body = text;
  let hasFrontmatter = false;

  if (lines[0]?.trim() === "---") {
    const searchLimit = Math.min(lines.length - 1, MEMORY_LIMITS.FRONTMATTER_MAX_LINES - 1);
    let closeLine = -1;
    for (let i = 1; i <= searchLimit; i += 1) {
      if (lines[i].trim() === "---") {
        closeLine = i;
        break;
      }
    }
    if (closeLine > 0) {
      hasFrontmatter = true;
      let currentArrayKey = null;
      for (const line of lines.slice(1, closeLine)) {
        const listItemMatch = line.match(/^\s*-\s+(.+)$/);
        if (listItemMatch && currentArrayKey) {
          const prev = Array.isArray(meta[currentArrayKey]) ? meta[currentArrayKey] : [];
          prev.push(stripQuotes(listItemMatch[1]));
          meta[currentArrayKey] = prev;
          continue;
        }
        const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
        if (!kvMatch) {
          currentArrayKey = null;
          continue;
        }
        const key = kvMatch[1].trim();
        const val = kvMatch[2].trim();
        const listKeys = ["tags", "links", "relatedFiles", "related_files", "sourceSessions"];
        if (!val && listKeys.includes(key)) {
          meta[key] = [];
          currentArrayKey = key;
        } else if (listKeys.includes(key)) {
          if (key === "relatedFiles" || key === "related_files" || key === "sourceSessions") {
            try { meta[key] = JSON.parse(val); }
            catch {
              // catch-ok: 非严格 JSON 数组时回退到宽松 YAML 列表分割解析
              meta[key] = parseListValue(val);
            }
          } else meta[key] = parseListValue(val);
          currentArrayKey = null;
        } else {
          meta[key] = stripQuotes(val);
          currentArrayKey = null;
        }
      }
      body = lines.slice(closeLine + 1).join("\n").replace(/^\r?\n/, "");
    }
  }

  const rawType = typeof meta.type === "string" ? meta.type.trim().toLowerCase() : "";
  const validType = isValidMemoryType(rawType);
  const type = validType ? rawType : "project";
  const name = typeof meta.name === "string" && meta.name.trim()
    ? meta.name.trim()
    : firstHeadingOrStem(body, relPath);
  const description = typeof meta.description === "string" && meta.description.trim()
    ? meta.description.trim()
    : firstSummaryLine(body);
  const updatedAt = typeof meta.updatedAt === "string" && meta.updatedAt.trim()
    ? meta.updatedAt.trim()
    : "";
  const tags = Array.isArray(meta.tags) ? meta.tags : [];
  const links = Array.isArray(meta.links) ? meta.links : [];
  const lineageMeta = extractOptionalLineageFields(meta);

  return {
    hasFrontmatter,
    ...cleanAnchors(meta),
    ...lineageMeta,
    name,
    description,
    type,
    validType,
    rawType,
    updatedAt,
    tags,
    links,
    body
  };
}

function parseStrictBoolean(value) {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const lower = value.trim().toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  return undefined;
}

function parsePositiveInt(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function extractOptionalLineageFields(meta) {
  const out = {};
  if (typeof meta?.sourceSession === "string" && meta.sourceSession.trim()) {
    out.sourceSession = meta.sourceSession.trim();
  }
  if (typeof meta?.sourceEntryId === "string" && meta.sourceEntryId.trim()) {
    out.sourceEntryId = meta.sourceEntryId.trim();
  }
  if (typeof meta?.sourceKind === "string" && meta.sourceKind.trim()) {
    out.sourceKind = meta.sourceKind.trim();
  }
  if (Array.isArray(meta?.sourceSessions)) {
    const cleaned = meta.sourceSessions
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean);
    if (cleaned.length > 0) out.sourceSessions = cleaned;
  }
  const dreamCycle = parsePositiveInt(meta?.dreamCycle);
  if (dreamCycle !== undefined) out.dreamCycle = dreamCycle;
  const dreamVerified = parseStrictBoolean(meta?.dreamVerified);
  if (dreamVerified !== undefined) out.dreamVerified = dreamVerified;
  const promoted = parseStrictBoolean(meta?.promoted);
  if (promoted !== undefined) out.promoted = promoted;
  const pinned = parseStrictBoolean(meta?.pinned);
  if (pinned !== undefined) out.pinned = pinned;
  if (typeof meta?.assertionKind === "string") {
    const cleanAssertion = meta.assertionKind.trim().toLowerCase();
    if (MEMORY_ASSERTION_KINDS.includes(cleanAssertion)) {
      out.assertionKind = cleanAssertion;
    }
  }
  if (typeof meta?.expiresAt === "string" && meta.expiresAt.trim()) {
    const expMs = Date.parse(meta.expiresAt.trim());
    if (Number.isFinite(expMs)) {
      out.expiresAt = new Date(expMs).toISOString();
    }
  }
  return out;
}

/** 判断带 `expiresAt` 的记忆条目在给定时刻是否已过期（`pinned: true` 永不自动过期）。 */
export function isMemoryExpired(meta, now = Date.now()) {
  if (!meta || typeof meta !== "object" || meta.pinned === true) return false;
  if (typeof meta.expiresAt !== "string" || !meta.expiresAt.trim()) return false;
  const expMs = Date.parse(meta.expiresAt);
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  return Number.isFinite(expMs) && Number.isFinite(nowMs) && nowMs >= expMs;
}

/**
 * 计算 Anthropic `memoryAge` 相对鲜度描述与陈旧警告。
 */
export function describeMemoryAge(mtimeMs, now = Date.now()) {
  const ts = Number.isFinite(mtimeMs) ? mtimeMs : now;
  const elapsedMs = Math.max(0, Number(now) - ts);
  const days = Math.floor(elapsedMs / ONE_DAY_MS);
  if (days === 0) {
    return { days: 0, label: "today", stale: false, warning: "" };
  }
  if (days === 1) {
    return { days: 1, label: "yesterday", stale: false, warning: "" };
  }
  return {
    days,
    label: `${days} days ago`,
    stale: true,
    warning: `Memory is ${days} days old — treat as a hint and verify against live code/git state before relying on it.`
  };
}

/**
 * 纯只读加载 `MEMORY.md` 索引并执行 200 行 / 25 KB 双重硬截断。
 */
export function readMemoryIndex(
  memoryRoot,
  { maxLines = MEMORY_LIMITS.MAX_INDEX_LINES, maxBytes = MEMORY_LIMITS.MAX_INDEX_BYTES } = {}
) {
  const indexPath = path.join(path.resolve(String(memoryRoot || "")), "MEMORY.md");
  let stat;
  try {
    stat = fs.lstatSync(indexPath, { throwIfNoEntry: false });
  } catch {
    // catch-ok: MEMORY.md 无权限读取 stat 时按不存在降级，保持只读安全
    stat = null;
  }
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return {
      exists: false,
      path: indexPath,
      content: "",
      rawLines: 0,
      rawBytes: 0,
      truncated: false,
      truncatedBy: null,
      warning: ""
    };
  }

  const raw = fs.readFileSync(indexPath, "utf8");
  const lines = raw.split(/\r?\n/);
  const rawLines = lines.length;
  const rawBytes = Buffer.byteLength(raw, "utf8");

  const lineLimited = rawLines > maxLines;
  const byteLimited = rawBytes > maxBytes;
  if (!lineLimited && !byteLimited) {
    return {
      exists: true,
      path: indexPath,
      content: raw,
      rawLines,
      rawBytes,
      truncated: false,
      truncatedBy: null,
      warning: ""
    };
  }

  const kept = [];
  let usedBytes = 0;
  let stoppedByBytes = false;
  const lineCap = Math.min(rawLines, maxLines);

  for (let i = 0; i < lineCap; i += 1) {
    const candidateLine = lines[i];
    const lineBytes = Buffer.byteLength(candidateLine, "utf8") + (kept.length > 0 ? 1 : 0);
    if (usedBytes + lineBytes > maxBytes) {
      stoppedByBytes = true;
      if (kept.length === 0) {
        // 单行即超过字节上限时按 UTF-8 切片保留安全前缀
        const budget = Math.max(0, maxBytes);
        kept.push(Buffer.from(candidateLine, "utf8").subarray(0, budget).toString("utf8"));
      }
      break;
    }
    kept.push(candidateLine);
    usedBytes += lineBytes;
  }

  const truncatedBy = lineLimited && (byteLimited || stoppedByBytes)
    ? "both"
    : lineLimited
      ? "lines"
      : "bytes";

  const warning = `WARNING: MEMORY.md exceeded limit (${rawLines} lines / ${rawBytes} bytes; cap ${maxLines} lines / ${maxBytes} bytes) and was truncated. Run /memory-dream or prune MEMORY.md into focused notes.`;
  return {
    exists: true,
    path: indexPath,
    content: kept.join("\n"),
    rawLines,
    rawBytes,
    truncated: true,
    truncatedBy,
    warning
  };
}

function areaOfRelPath(relPath) {
  const first = relPath.split("/")[0];
  if (first === "wiki") return "wiki";
  if (first === "notes") return "notes";
  return first && relPath.includes("/") ? first : "notes";
}

function collectMarkdownFiles(rootDir, { includeWiki = true } = {}) {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;

  const walk = (absDir, relPrefix) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name === "transcripts") continue;
        if (!includeWiki && rel === "wiki") continue;
        walk(path.join(absDir, entry.name), rel);
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        if (rel === "MEMORY.md") continue;
        results.push({ absPath: path.join(absDir, entry.name), relPath: rel });
      }
    }
  };

  walk(rootDir, "");
  return results;
}

/**
 * 纯只读扫描记忆根目录下的全部 Markdown 笔记与 Wiki 页，按 mtime 降序排列；
 * 当传入有限正整数 maxFiles 时按需截断，传 Infinity / null 则返回全量快照。
 */
export function scanMemoryFiles(
  memoryRoot,
  { maxFiles = MEMORY_LIMITS.MAX_MEMORY_FILES, includeWiki = true, now = Date.now() } = {}
) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  if (!resolvedRoot || !fs.existsSync(resolvedRoot)) return [];

  const collected = collectMarkdownFiles(resolvedRoot, { includeWiki });
  const items = [];

  for (const { absPath, relPath } of collected) {
    let stat;
    let raw;
    try {
      stat = fs.statSync(absPath);
      if (!stat.isFile()) continue;
      raw = fs.readFileSync(absPath, "utf8");
    } catch {
      continue;
    }

    const parsed = parseFrontmatter(raw, relPath);
    const updatedAt = parsed.updatedAt || new Date(stat.mtimeMs).toISOString();
    const age = describeMemoryAge(stat.mtimeMs, now);
    items.push({
      relPath,
      absPath,
      area: areaOfRelPath(relPath),
      hasFrontmatter: parsed.hasFrontmatter,
      ...cleanAnchors(parsed),
      ...extractOptionalLineageFields(parsed),
      name: parsed.name,
      description: parsed.description,
      type: parsed.type,
      validType: parsed.validType,
      tags: parsed.tags,
      links: parsed.links,
      updatedAt,
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.size,
      age,
      body: parsed.body,
      raw
    });
  }

  items.sort((left, right) => right.mtimeMs - left.mtimeMs || left.relPath.localeCompare(right.relPath));
  if (maxFiles === null || maxFiles === Infinity) {
    return items;
  }
  const numericCap = Number(maxFiles);
  if (Number.isFinite(numericCap) && numericCap > 0) {
    return items.slice(0, numericCap);
  }
  return items;
}
