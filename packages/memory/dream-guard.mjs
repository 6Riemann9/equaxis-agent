import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MEMORY_LIMITS } from "#protocol/memory-port";
import { assertSafePathSegments, isSameOrInside } from "#protocol/path-safety";
import { autoAnchor } from "./drift.mjs";
import { assertMemoryPathInside } from "./paths.mjs";
import { parseFrontmatter } from "./scanner.mjs";
import { isProtectedMemoryTarget, withMemoryWriteLock } from "./store.mjs";

export const DREAM_HISTORY_FILE = ".dream-history.jsonl";
export const DREAM_SNAPSHOTS_DIR = ".dream-snapshots";
export const MAX_DREAM_SNAPSHOTS = 10;
export const MIN_DREAM_NOTE_BODY_CHARS = 12;

const ALLOWED_DREAM_COMMANDS = new Set(["create", "str_replace", "insert", "delete", "rename"]);
const PROVENANCE_KEYS = new Set(["sourcekind", "dreamcycle", "sourcesessions", "dreamverified"]);
const PRIORITY_FRONTMATTER_KEYS = new Set([
  "name",
  "description",
  "type",
  "relatedfiles",
  "related_files",
  "anchorcommit",
  "anchor_commit",
  "pinned"
]);
const ARRAY_FRONTMATTER_KEYS = new Set(["tags", "links", "relatedFiles", "related_files", "sourceSessions"]);
const WINDOWS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EEXIST"]);
const CASE_INSENSITIVE_PLATFORM = process.platform === "win32" || process.platform === "darwin";
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function normalizeMemoryRelKey(relPath) {
  const clean = String(relPath ?? "").replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  return CASE_INSENSITIVE_PLATFORM ? clean.toLowerCase() : clean;
}

function findInFilesMap(existingFilesByPath, relPath) {
  if (!(existingFilesByPath instanceof Map)) return null;
  const direct = existingFilesByPath.get(relPath);
  if (direct !== undefined) return direct;
  if (!CASE_INSENSITIVE_PLATFORM) return null;
  const targetKey = normalizeMemoryRelKey(relPath);
  for (const [key, value] of existingFilesByPath.entries()) {
    if (normalizeMemoryRelKey(key) === targetKey) return value;
  }
  return null;
}

function pauseSyncMs(ms) {
  try {
    Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
  } catch {
    // catch-ok: SharedArrayBuffer unavailable; retry proceeds without sync sleep
  }
}

function stripQuotes(value) {
  const trimmed = String(value ?? "").trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseInlineList(rawValue) {
  const trimmed = String(rawValue ?? "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item ?? "").trim()).filter(Boolean);
      }
    } catch {
      // catch-ok: fall back to loose YAML flow-list splitting when value is not strict JSON
    }
    const inner = trimmed.slice(1, -1);
    if (!inner.trim()) return [];
    return inner
      .split(",")
      .map((item) => stripQuotes(item).trim())
      .filter(Boolean);
  }
  return trimmed
    .split(",")
    .map((item) => stripQuotes(item).trim())
    .filter(Boolean);
}

function extractFrontmatterBlock(raw) {
  const text = String(raw ?? "");
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") {
    return { hasFrontmatter: false, innerLines: [], fmText: "", body: text };
  }
  const searchLimit = Math.min(lines.length - 1, MEMORY_LIMITS.FRONTMATTER_MAX_LINES - 1);
  let closeLine = -1;
  for (let i = 1; i <= searchLimit; i += 1) {
    if (lines[i].trim() === "---") {
      closeLine = i;
      break;
    }
  }
  if (closeLine <= 0) {
    return { hasFrontmatter: false, innerLines: [], fmText: "", body: text };
  }
  const innerLines = lines.slice(1, closeLine);
  const body = lines.slice(closeLine + 1).join("\n").replace(/^\r?\n/, "");
  return { hasFrontmatter: true, innerLines, fmText: innerLines.join("\n"), body };
}

function parseFrontmatterEntries(innerLines) {
  const entries = [];
  for (const line of innerLines) {
    if (/^\s*-\s+/.test(line) && entries.length > 0 && entries[entries.length - 1].isListStart) {
      entries[entries.length - 1].lines.push(line);
      continue;
    }
    const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (kvMatch) {
      const key = kvMatch[1].trim();
      const val = kvMatch[2].trim();
      entries.push({
        key,
        keyLower: key.toLowerCase(),
        value: val,
        isListStart: !val && ARRAY_FRONTMATTER_KEYS.has(key),
        lines: [line]
      });
    } else {
      entries.push({
        key: "",
        keyLower: "",
        value: "",
        isListStart: false,
        lines: [line]
      });
    }
  }
  return entries;
}

function extractEntryListValues(entry) {
  if (!entry) return [];
  if (entry.lines.length > 1) {
    return entry.lines
      .slice(1)
      .map((line) => line.replace(/^\s*-\s+/, ""))
      .map((item) => stripQuotes(item).trim())
      .filter(Boolean);
  }
  return parseInlineList(entry.value);
}

function inspectRawNoteMeta(raw) {
  const { hasFrontmatter, innerLines, fmText } = extractFrontmatterBlock(raw);
  if (!hasFrontmatter) {
    return {
      pinned: false,
      sourceKind: "",
      sourceSessionsProvided: false,
      sourceSessions: [],
      rawRelatedFiles: []
    };
  }
  const pinned = /^\s*pinned\s*:\s*true\s*$/im.test(fmText);
  const kindMatch = fmText.match(/^\s*sourceKind\s*:\s*([^\r\n]+)/im);
  const sourceKind = kindMatch ? stripQuotes(kindMatch[1]).trim().toLowerCase() : "";

  const entries = parseFrontmatterEntries(innerLines);
  const sessionsEntry = entries.find((e) => e.keyLower === "sourcesessions") ?? null;
  const sourceSessionsProvided = sessionsEntry !== null;
  const sourceSessions = sessionsEntry ? extractEntryListValues(sessionsEntry) : [];

  const relatedEntry =
    entries.find((e) => e.keyLower === "relatedfiles") ??
    entries.find((e) => e.keyLower === "related_files") ??
    null;
  const rawRelatedFiles = relatedEntry ? extractEntryListValues(relatedEntry) : [];

  return {
    pinned,
    sourceKind,
    sourceSessionsProvided,
    sourceSessions,
    rawRelatedFiles
  };
}

function readExistingNoteRaw(resolvedRoot, relPath, existingFilesByPath) {
  const cached = findInFilesMap(existingFilesByPath, relPath);
  if (cached && typeof cached === "object" && typeof cached.raw === "string") {
    return cached.raw;
  }
  try {
    const target = assertMemoryPathInside(resolvedRoot, relPath);
    const leafStat = fs.lstatSync(target.absPath, { throwIfNoEntry: false });
    if (!leafStat || leafStat.isSymbolicLink() || !leafStat.isFile()) {
      return null;
    }
    return fs.readFileSync(target.absPath, "utf8");
  } catch {
    // catch-ok: unreadable or missing target yields null; store layer handles ENOENT/FORBIDDEN
    return null;
  }
}

function readExistingNoteMeta(resolvedRoot, relPath, existingFilesByPath) {
  const cached = findInFilesMap(existingFilesByPath, relPath);
  if (cached && typeof cached === "object") {
    if (typeof cached.raw === "string") {
      return inspectRawNoteMeta(cached.raw);
    }
    const pinned = Boolean(cached.pinned);
    const sourceKind = typeof cached.sourceKind === "string" ? cached.sourceKind.trim().toLowerCase() : "";
    if (pinned || sourceKind) {
      return { pinned, sourceKind, sourceSessionsProvided: false, sourceSessions: [], rawRelatedFiles: [] };
    }
  }

  const raw = readExistingNoteRaw(resolvedRoot, relPath, existingFilesByPath);
  if (typeof raw === "string") {
    return inspectRawNoteMeta(raw);
  }
  return { pinned: false, sourceKind: "", sourceSessionsProvided: false, sourceSessions: [], rawRelatedFiles: [] };
}

function inspectDirectoryTarget(resolvedRoot, target, existingFilesByPath) {
  const leafStat = fs.lstatSync(target.absPath, { throwIfNoEntry: false });
  const prefix = `${target.relPath.replaceAll("\\", "/").toLowerCase()}/`;
  let isDirectory = Boolean(leafStat?.isDirectory());
  let hasPinned = false;
  let hasHuman = false;

  const noteMetaCheck = (meta) => {
    if (meta.pinned) hasPinned = true;
    if (meta.sourceKind === "human") hasHuman = true;
  };

  if (existingFilesByPath instanceof Map) {
    for (const [key, entry] of existingFilesByPath.entries()) {
      const normKey = String(key ?? "").replaceAll("\\", "/").toLowerCase();
      if (!normKey.startsWith(prefix)) continue;
      isDirectory = true;
      if (entry && typeof entry === "object") {
        if (typeof entry.raw === "string") {
          noteMetaCheck(inspectRawNoteMeta(entry.raw));
        } else {
          if (entry.pinned) hasPinned = true;
          if (typeof entry.sourceKind === "string" && entry.sourceKind.trim().toLowerCase() === "human") {
            hasHuman = true;
          }
        }
      }
    }
  }

  if (leafStat?.isDirectory()) {
    const walk = (absDir) => {
      let entries;
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        // catch-ok: unreadable subdirectory during guard check fails closed via isDirectory
        return;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const absEntry = path.join(absDir, entry.name);
        if (entry.isDirectory()) {
          walk(absEntry);
        } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
          try {
            noteMetaCheck(inspectRawNoteMeta(fs.readFileSync(absEntry, "utf8")));
          } catch {
            // catch-ok: unreadable descendant file skipped while directory itself stays blocked
          }
        }
      }
    };
    walk(target.absPath);
  }

  if (!isDirectory) return { isDirectory: false, reason: null };
  if (hasPinned) return { isDirectory: true, reason: "protected_pinned_note" };
  if (hasHuman) return { isDirectory: true, reason: "protected_human_note" };
  return { isDirectory: true, reason: "forbidden_dream_target" };
}

function simulateEditText(raw, cmd) {
  if (typeof raw !== "string") return null;
  if (cmd.command === "str_replace") {
    if (typeof cmd.old_str !== "string" || typeof cmd.new_str !== "string" || !cmd.old_str) return null;
    if (!raw.includes(cmd.old_str)) return null;
    return raw.replace(cmd.old_str, () => cmd.new_str);
  }
  if (cmd.command === "insert") {
    if (!Number.isInteger(cmd.insert_line) || cmd.insert_line < 0 || typeof cmd.insert_text !== "string") {
      return null;
    }
    const hasTrailingNewline = raw.endsWith("\n");
    const lines = raw === "" ? [] : raw.replace(/\r?\n$/, "").split(/\r?\n/);
    if (cmd.insert_line > lines.length) return null;
    const insertedLines = cmd.insert_text.replace(/\r?\n$/, "").split(/\r?\n/);
    lines.splice(cmd.insert_line, 0, ...insertedLines);
    return lines.length ? `${lines.join("\n")}${hasTrailingNewline || raw === "" ? "\n" : ""}` : "";
  }
  return null;
}

function validateDreamEditCommand(
  cmd,
  target,
  resolvedRoot,
  normalizedCwd,
  existingFilesByPath,
  baselineFilesByPath = null
) {
  const meta = readExistingNoteMeta(resolvedRoot, target.relPath, existingFilesByPath);
  if (meta.pinned) {
    return {
      ok: false,
      reason: "protected_pinned_note",
      path: target.relPath,
      error: `Refused to ${cmd.command === "insert" ? "insert into" : "modify"} pinned note ${target.relPath}.`
    };
  }

  const raw = readExistingNoteRaw(resolvedRoot, target.relPath, existingFilesByPath);
  const simulated = simulateEditText(raw, cmd);

  if (meta.sourceKind === "human") {
    if (simulated !== null) {
      const nextRawMeta = inspectRawNoteMeta(simulated);
      const nextParsed = parseFrontmatter(simulated, target.relPath);
      if (nextRawMeta.sourceKind !== "human" || nextParsed.sourceKind !== "human") {
        return {
          ok: false,
          reason: "protected_human_note",
          path: target.relPath,
          error: `Refused to alter or strip sourceKind: human protection on ${target.relPath}.`
        };
      }
    } else if (
      (cmd.command === "str_replace" &&
        typeof cmd.old_str === "string" &&
        /^\s*sourceKind\s*:/im.test(cmd.old_str)) ||
      (cmd.command === "insert" &&
        typeof cmd.insert_text === "string" &&
        /^\s*sourceKind\s*:/im.test(cmd.insert_text))
    ) {
      return {
        ok: false,
        reason: "protected_human_note",
        path: target.relPath,
        error: `Refused to alter or shadow sourceKind: human protection on ${target.relPath}.`
      };
    }

    if (cmd.command === "str_replace" && typeof cmd.old_str === "string" && typeof cmd.new_str === "string") {
      const oldTrimLen = cmd.old_str.trim().length;
      const newTrimLen = cmd.new_str.trim().length;
      const oldCompactLen = cmd.old_str.replace(/\s+/g, "").length;
      const newCompactLen = cmd.new_str.replace(/\s+/g, "").length;
      const massShrink =
        (oldTrimLen > 80 &&
          (newTrimLen === 0 || newTrimLen < Math.max(20, Math.floor(oldTrimLen * 0.5)))) ||
        (oldCompactLen > 80 &&
          (newCompactLen === 0 || newCompactLen < Math.max(20, Math.floor(oldCompactLen * 0.5))));
      if (massShrink) {
        return {
          ok: false,
          reason: "protected_human_note_erasure",
          path: target.relPath,
          error: `Refused mass erasure (>80 chars) on human-authored note ${target.relPath}.`
        };
      }
      if (simulated !== null && raw !== null) {
        const baselineRaw =
          (baselineFilesByPath ? readExistingNoteRaw(resolvedRoot, target.relPath, baselineFilesByPath) : null) ??
          raw;
        const prevBodyLen = parseFrontmatter(raw, target.relPath).body.replace(/\s+/g, "").length;
        const baselineBodyLen = parseFrontmatter(baselineRaw, target.relPath).body.replace(/\s+/g, "").length;
        const refBodyLen = Math.max(prevBodyLen, baselineBodyLen);
        const nextBodyLen = parseFrontmatter(simulated, target.relPath).body.replace(/\s+/g, "").length;
        if (refBodyLen >= MIN_DREAM_NOTE_BODY_CHARS && nextBodyLen < MIN_DREAM_NOTE_BODY_CHARS) {
          return {
            ok: false,
            reason: "protected_human_note_erasure",
            path: target.relPath,
            error: `Refused body erasure below ${MIN_DREAM_NOTE_BODY_CHARS} chars on human-authored note ${target.relPath}.`
          };
        }
        if (refBodyLen > 80 && nextBodyLen < Math.max(20, Math.floor(refBodyLen * 0.5))) {
          return {
            ok: false,
            reason: "protected_human_note_erasure",
            path: target.relPath,
            error: `Refused cumulative erasure (>50% body loss) on human-authored note ${target.relPath}.`
          };
        }
      }
    }
  }

  if (simulated !== null && raw !== null) {
    const prevRawMeta = inspectRawNoteMeta(raw);
    const prevParsed = parseFrontmatter(raw, target.relPath);
    const nextRawMeta = inspectRawNoteMeta(simulated);
    const nextParsed = parseFrontmatter(simulated, target.relPath);

    const prevRelated = new Set(
      [...prevRawMeta.rawRelatedFiles, ...(prevParsed.relatedFiles ?? [])].map((item) => item.trim())
    );
    const nextRelated = [...new Set([...nextRawMeta.rawRelatedFiles, ...(nextParsed.relatedFiles ?? [])])];
    const addedRelated = nextRelated.filter((item) => !prevRelated.has(item.trim()));

    if (normalizedCwd && addedRelated.length > 0) {
      const missingFiles = verifyRelatedFilesInCwd(addedRelated, normalizedCwd);
      if (missingFiles.length > 0) {
        return {
          ok: false,
          reason: "hallucinated_related_file",
          path: target.relPath,
          missingFiles,
          error: `Dream edit introduces missing or invalid relatedFiles: ${missingFiles.join(", ")}.`
        };
      }
    }

    if (nextParsed.dreamVerified === true && prevParsed.dreamVerified !== true) {
      const validAnchored =
        Boolean(normalizedCwd) &&
        nextRelated.length > 0 &&
        verifyRelatedFilesInCwd(nextRelated, normalizedCwd).length === 0;
      if (!validAnchored) {
        return {
          ok: false,
          reason: "hallucinated_related_file",
          path: target.relPath,
          error: `Refused to set dreamVerified: true without verified relatedFiles on ${target.relPath}.`
        };
      }
    }
  }

  return { ok: true, command: { ...cmd }, relPath: target.relPath, dreamVerified: false };
}

function isForbiddenDreamRelPath(relPath) {
  const clean = String(relPath ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean || isProtectedMemoryTarget(clean)) return true;
  const lower = clean.toLowerCase();
  if (lower === "memory.md") return true;
  if (lower === "transcripts" || lower.startsWith("transcripts/")) return true;
  return false;
}

function verifyRelatedFilesInCwd(candidates, cwd) {
  const resolvedCwd = path.resolve(cwd);
  let realCwd = resolvedCwd;
  try {
    if (fs.existsSync(resolvedCwd)) {
      realCwd = fs.realpathSync.native(resolvedCwd);
    }
  } catch {
    // catch-ok: fall back to logical resolved cwd when realpath cannot be read
  }

  const missingFiles = [];
  for (const raw of candidates) {
    if (typeof raw !== "string") {
      missingFiles.push(String(raw ?? ""));
      continue;
    }
    const trimmed = raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
    if (!trimmed || trimmed === "." || /^[-:]/.test(trimmed)) {
      missingFiles.push(raw);
      continue;
    }
    try {
      assertSafePathSegments(trimmed, { allowAbsolute: false, rejectTraversal: true });
    } catch {
      // catch-ok: unsafe path segment counts as invalid/missing related file
      missingFiles.push(raw);
      continue;
    }
    const candidateAbs = path.resolve(resolvedCwd, trimmed);
    if (!isSameOrInside(resolvedCwd, candidateAbs) || !fs.existsSync(candidateAbs)) {
      missingFiles.push(trimmed);
      continue;
    }
    try {
      const leafStat = fs.lstatSync(candidateAbs);
      if (leafStat.isSymbolicLink()) {
        const realCandidate = fs.realpathSync.native(candidateAbs);
        if (!isSameOrInside(realCwd, realCandidate)) {
          missingFiles.push(trimmed);
        }
      }
    } catch {
      // catch-ok: broken symlink or unreadable file counts as missing
      missingFiles.push(trimmed);
    }
  }
  return missingFiles;
}

function buildProvenanceFileText({
  rawText,
  parsed,
  nowMs,
  cycleId,
  validatedSessions,
  dreamVerified,
  anchorCommit
}) {
  const block = extractFrontmatterBlock(rawText);
  const body = block.hasFrontmatter ? block.body : String(rawText ?? "").replace(/^\r?\n+/, "");
  const hasExistingAnchor = block.hasFrontmatter
    ? parseFrontmatterEntries(block.innerLines).some(
        (e) => e.keyLower === "anchorcommit" || e.keyLower === "anchor_commit"
      )
    : false;

  let entries;
  if (block.hasFrontmatter) {
    entries = parseFrontmatterEntries(block.innerLines).filter((entry) => {
      if (PROVENANCE_KEYS.has(entry.keyLower)) return false;
      if (anchorCommit && !hasExistingAnchor && (entry.keyLower === "anchorcommit" || entry.keyLower === "anchor_commit")) {
        return false;
      }
      return entry.lines.some((line) => line.trim().length > 0);
    });
  } else {
    const nowIso = new Date(nowMs).toISOString().slice(0, 10);
    entries = [
      { key: "name", keyLower: "name", value: JSON.stringify(parsed.name), isListStart: false, lines: [`name: ${JSON.stringify(parsed.name)}`] },
      { key: "description", keyLower: "description", value: JSON.stringify(parsed.description), isListStart: false, lines: [`description: ${JSON.stringify(parsed.description)}`] },
      { key: "type", keyLower: "type", value: parsed.type, isListStart: false, lines: [`type: ${parsed.type}`] },
      { key: "updatedAt", keyLower: "updatedat", value: nowIso, isListStart: false, lines: [`updatedAt: ${nowIso}`] }
    ];
  }

  const provenanceEntries = [
    { key: "sourceKind", keyLower: "sourcekind", lines: ["sourceKind: dream"], required: true },
    { key: "dreamCycle", keyLower: "dreamcycle", lines: [`dreamCycle: ${cycleId}`], required: true },
    { key: "sourceSessions", keyLower: "sourcesessions", lines: [`sourceSessions: ${JSON.stringify(validatedSessions)}`], required: true },
    { key: "dreamVerified", keyLower: "dreamverified", lines: [`dreamVerified: ${dreamVerified ? "true" : "false"}`], required: true }
  ];
  if (anchorCommit && !hasExistingAnchor) {
    provenanceEntries.push({
      key: "anchorCommit",
      keyLower: "anchorcommit",
      lines: [`anchorCommit: ${anchorCommit}`],
      required: true
    });
  }

  const maxInnerLines = MEMORY_LIMITS.FRONTMATTER_MAX_LINES - 2;
  const countLines = (list) => list.reduce((sum, item) => sum + item.lines.length, 0);

  // Compact multi-line YAML arrays into single-line JSON arrays if total would exceed 30-line cap
  if (countLines(entries) + countLines(provenanceEntries) > maxInnerLines) {
    entries = entries.map((entry) => {
      if (entry.lines.length > 1 && entry.key && ARRAY_FRONTMATTER_KEYS.has(entry.key)) {
        const values = extractEntryListValues(entry);
        return { ...entry, isListStart: false, lines: [`${entry.key}: ${JSON.stringify(values)}`] };
      }
      return entry;
    });
  }

  // Drop non-priority entries from the tail first, preserving core metadata and provenance tags
  while (entries.length > 0 && countLines(entries) + countLines(provenanceEntries) > maxInnerLines) {
    let dropIdx = -1;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (!PRIORITY_FRONTMATTER_KEYS.has(entries[i].keyLower)) {
        dropIdx = i;
        break;
      }
    }
    if (dropIdx === -1) {
      dropIdx = entries.length - 1;
    }
    entries.splice(dropIdx, 1);
  }

  const innerLines = [...entries, ...provenanceEntries].flatMap((entry) => entry.lines).slice(0, maxInnerLines);
  const bodyPart = body ? `\n\n${body}` : "\n";
  return `---\n${innerLines.join("\n")}\n---${bodyPart}`;
}

function atomicWriteBuffer(absPath, contentBuf) {
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(tmpPath, contentBuf);
    let lastErr = null;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        fs.renameSync(tmpPath, absPath);
        lastErr = null;
        break;
      } catch (renameErr) {
        if (renameErr && (renameErr.code === "EPERM" || renameErr.code === "EEXIST") && fs.existsSync(absPath)) {
          try {
            const existingStat = fs.lstatSync(absPath, { throwIfNoEntry: false });
            if (existingStat?.isSymbolicLink() || existingStat?.isFile()) {
              fs.unlinkSync(absPath);
            }
            fs.renameSync(tmpPath, absPath);
            lastErr = null;
            break;
          } catch (retryErr) {
            lastErr = retryErr;
          }
        } else {
          lastErr = renameErr;
        }
        if (!WINDOWS_RETRY_CODES.has(lastErr?.code) || attempt === 4) break;
        pauseSyncMs(8 * attempt);
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // catch-ok: best-effort temp cleanup after atomic write
      }
    }
  }
}

function readAllDreamHistoryEntries(resolvedRoot) {
  const historyPath = path.join(resolvedRoot, DREAM_HISTORY_FILE);
  const leafStat = fs.lstatSync(historyPath, { throwIfNoEntry: false });
  if (!leafStat || leafStat.isSymbolicLink() || !leafStat.isFile()) {
    return [];
  }
  let raw;
  try {
    raw = fs.readFileSync(historyPath, "utf8");
  } catch {
    // catch-ok: unreadable history file treated as empty without disk side effects
    return [];
  }
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        entries.push(parsed);
      }
    } catch {
      // catch-ok: skip corrupted JSONL lines without discarding valid history
    }
  }
  return entries;
}

function resolveSnapshotDirSafely(resolvedRoot, entry) {
  const snapshotsBase = path.join(resolvedRoot, DREAM_SNAPSHOTS_DIR);
  const baseStat = fs.lstatSync(snapshotsBase, { throwIfNoEntry: false });
  if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    return null;
  }

  let candidate = null;
  if (typeof entry?.snapshotId === "string" && entry.snapshotId.trim()) {
    const id = entry.snapshotId.trim();
    if (id.includes("\0") || id.includes("/") || id.includes("\\") || id === "." || id === "..") {
      return null;
    }
    candidate = path.join(snapshotsBase, id);
  } else if (typeof entry?.snapshotDir === "string" && entry.snapshotDir.trim()) {
    candidate = path.resolve(entry.snapshotDir.trim());
  }
  if (!candidate || !isSameOrInside(snapshotsBase, candidate) || path.resolve(candidate) === path.resolve(snapshotsBase)) {
    return null;
  }

  const dirStat = fs.lstatSync(candidate, { throwIfNoEntry: false });
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return null;
  }
  return candidate;
}

function readSnapshotManifest(snapshotDir) {
  const manifestPath = path.join(snapshotDir, "manifest.json");
  const stat = fs.lstatSync(manifestPath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.files)) {
      return null;
    }
    return parsed;
  } catch {
    // catch-ok: invalid manifest JSON fails rollback safely with ENOENT
    return null;
  }
}

function resolveNowMs(nowOpt) {
  if (typeof nowOpt === "function") return Number(nowOpt());
  if (nowOpt !== undefined) return Number(nowOpt);
  return Date.now();
}

/**
 * Validates and provenance-tags a single Dream consolidation command before execution.
 * Enforces target restrictions, pinned/human note protection, anti-hallucination file/session checks,
 * and mandatory `sourceKind: dream` provenance frontmatter on `create`.
 */
export function validateDreamCommand(
  cmd,
  {
    memoryRoot,
    cwd = "",
    cycleId = 1,
    allowedSessionIds = [],
    existingFilesByPath = new Map(),
    baselineFilesByPath = null,
    nowMs = Date.now()
  } = {}
) {
  if (!cmd || typeof cmd !== "object" || Array.isArray(cmd)) {
    return { ok: false, reason: "invalid_command", error: "Dream command must be an object." };
  }
  if (cmd.command === "view") {
    return { ok: false, reason: "forbidden_dream_command", error: "Dream command 'view' is not allowed during consolidation." };
  }
  if (typeof cmd.command !== "string" || !ALLOWED_DREAM_COMMANDS.has(cmd.command)) {
    return { ok: false, reason: "invalid_command", error: `Unsupported Dream command: ${String(cmd.command ?? "")}.` };
  }

  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  const normalizedCycleId = Number.isInteger(Number(cycleId)) && Number(cycleId) > 0 ? Number(cycleId) : 1;
  const normalizedCwd = typeof cwd === "string" && cwd.trim() ? path.resolve(cwd.trim()) : "";

  if (cmd.command === "rename") {
    if (typeof cmd.old_path !== "string" || !cmd.old_path.trim() || typeof cmd.new_path !== "string" || !cmd.new_path.trim()) {
      return { ok: false, reason: "invalid_path", error: "Dream rename requires non-empty old_path and new_path." };
    }
    let source;
    let dest;
    try {
      source = assertMemoryPathInside(resolvedRoot, cmd.old_path);
      dest = assertMemoryPathInside(resolvedRoot, cmd.new_path);
    } catch (err) {
      return { ok: false, reason: "invalid_path", error: err instanceof Error ? err.message : String(err) };
    }
    if (isForbiddenDreamRelPath(source.relPath) || isForbiddenDreamRelPath(dest.relPath)) {
      return {
        ok: false,
        reason: "forbidden_dream_target",
        path: isForbiddenDreamRelPath(source.relPath) ? source.relPath : dest.relPath,
        error: "Dream cannot rename protected targets, dot-paths, transcripts, or MEMORY.md."
      };
    }
    const sourceLeafStat = fs.lstatSync(source.absPath, { throwIfNoEntry: false });
    const destLeafStat = fs.lstatSync(dest.absPath, { throwIfNoEntry: false });
    if (sourceLeafStat?.isSymbolicLink() || destLeafStat?.isSymbolicLink()) {
      return {
        ok: false,
        reason: "forbidden_dream_target",
        path: sourceLeafStat?.isSymbolicLink() ? source.relPath : dest.relPath,
        error: "Dream cannot rename through a symlink."
      };
    }
    const dirCheck = inspectDirectoryTarget(resolvedRoot, source, existingFilesByPath);
    if (dirCheck.isDirectory) {
      return {
        ok: false,
        reason: dirCheck.reason,
        path: source.relPath,
        error: `Refused to rename directory /memories/${source.relPath} during Dreaming.`
      };
    }
    const sourceMeta = readExistingNoteMeta(resolvedRoot, source.relPath, existingFilesByPath);
    if (sourceMeta.pinned) {
      return { ok: false, reason: "protected_pinned_note", path: source.relPath, error: `Refused to rename pinned note ${source.relPath}.` };
    }
    if (sourceMeta.sourceKind === "human") {
      return { ok: false, reason: "protected_human_note", path: source.relPath, error: `Refused to rename human-authored note ${source.relPath}.` };
    }
    const destMeta = readExistingNoteMeta(resolvedRoot, dest.relPath, existingFilesByPath);
    if (destMeta.pinned) {
      return { ok: false, reason: "protected_pinned_note", path: dest.relPath, error: `Refused to overwrite pinned note ${dest.relPath}.` };
    }
    if (destMeta.sourceKind === "human") {
      return { ok: false, reason: "protected_human_note", path: dest.relPath, error: `Refused to overwrite human-authored note ${dest.relPath}.` };
    }
    return {
      ok: true,
      command: { ...cmd },
      relPath: dest.relPath,
      oldRelPath: source.relPath,
      dreamVerified: false
    };
  }

  if (typeof cmd.path !== "string" || !cmd.path.trim()) {
    return { ok: false, reason: "invalid_path", error: "Dream command requires a non-empty path." };
  }
  let target;
  try {
    target = assertMemoryPathInside(resolvedRoot, cmd.path);
  } catch (err) {
    return { ok: false, reason: "invalid_path", error: err instanceof Error ? err.message : String(err) };
  }
  if (isForbiddenDreamRelPath(target.relPath)) {
    return {
      ok: false,
      reason: "forbidden_dream_target",
      path: target.relPath,
      error: `Dream cannot write to forbidden target /memories/${target.relPath}.`
    };
  }
  const leafStat = fs.lstatSync(target.absPath, { throwIfNoEntry: false });
  if (leafStat?.isSymbolicLink()) {
    return {
      ok: false,
      reason: "forbidden_dream_target",
      path: target.relPath,
      error: `Dream cannot operate on symlink /memories/${target.relPath}.`
    };
  }

  if (cmd.command === "delete") {
    const dirCheck = inspectDirectoryTarget(resolvedRoot, target, existingFilesByPath);
    if (dirCheck.isDirectory) {
      return {
        ok: false,
        reason: dirCheck.reason,
        path: target.relPath,
        error: `Refused to delete directory /memories/${target.relPath} during Dreaming.`
      };
    }
    const meta = readExistingNoteMeta(resolvedRoot, target.relPath, existingFilesByPath);
    if (meta.pinned) {
      return { ok: false, reason: "protected_pinned_note", path: target.relPath, error: `Refused to delete pinned note ${target.relPath}.` };
    }
    if (meta.sourceKind === "human") {
      return { ok: false, reason: "protected_human_note", path: target.relPath, error: `Refused to delete human-authored note ${target.relPath}.` };
    }
    return { ok: true, command: { ...cmd }, relPath: target.relPath, dreamVerified: false };
  }

  if (cmd.command === "str_replace" || cmd.command === "insert") {
    return validateDreamEditCommand(
      cmd,
      target,
      resolvedRoot,
      normalizedCwd,
      existingFilesByPath,
      baselineFilesByPath
    );
  }

  // cmd.command === "create"
  if (typeof cmd.file_text !== "string") {
    return { ok: false, reason: "invalid_command", path: target.relPath, error: "Dream create requires string file_text." };
  }

  const existingCreateMeta = readExistingNoteMeta(resolvedRoot, target.relPath, existingFilesByPath);
  if (existingCreateMeta.pinned) {
    return { ok: false, reason: "protected_pinned_note", path: target.relPath, error: `Refused to overwrite pinned note ${target.relPath}.` };
  }
  if (existingCreateMeta.sourceKind === "human") {
    return { ok: false, reason: "protected_human_note", path: target.relPath, error: `Refused to overwrite human-authored note ${target.relPath}.` };
  }

  const parsed = parseFrontmatter(cmd.file_text, target.relPath);
  const compactBody = String(parsed.body ?? "").replace(/\s+/g, "");
  if (compactBody.length < MIN_DREAM_NOTE_BODY_CHARS) {
    return {
      ok: false,
      reason: "empty_or_trivial_body",
      path: target.relPath,
      bodyLength: compactBody.length,
      minChars: MIN_DREAM_NOTE_BODY_CHARS,
      error: `Dream note body must contain at least ${MIN_DREAM_NOTE_BODY_CHARS} non-whitespace characters.`
    };
  }

  const rawMeta = inspectRawNoteMeta(cmd.file_text);
  const relatedCandidates = [...new Set([...rawMeta.rawRelatedFiles, ...(parsed.relatedFiles ?? [])])];
  if (normalizedCwd && relatedCandidates.length > 0) {
    const missingFiles = verifyRelatedFilesInCwd(relatedCandidates, normalizedCwd);
    if (missingFiles.length > 0) {
      return {
        ok: false,
        reason: "hallucinated_related_file",
        path: target.relPath,
        missingFiles,
        error: `Dream note references missing or invalid relatedFiles: ${missingFiles.join(", ")}.`
      };
    }
  }

  const allowedClean = [
    ...new Set(
      (Array.isArray(allowedSessionIds) ? allowedSessionIds : [])
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean)
    )
  ];
  const allowedSet = new Set(allowedClean);
  let validatedSessions = [];
  if (rawMeta.sourceSessionsProvided && rawMeta.sourceSessions.length > 0) {
    if (allowedSet.size > 0) {
      const matched = [...new Set(rawMeta.sourceSessions.filter((id) => allowedSet.has(id)))];
      if (matched.length === 0) {
        return {
          ok: false,
          reason: "hallucinated_source_session",
          path: target.relPath,
          invalidSessions: rawMeta.sourceSessions,
          error: `Dream note references unknown sourceSessions: ${rawMeta.sourceSessions.join(", ")}.`
        };
      }
      validatedSessions = matched.slice(0, 5);
    }
  } else {
    validatedSessions = allowedClean.slice(0, 5);
  }

  const dreamVerified = Boolean(normalizedCwd && relatedCandidates.length > 0);
  const anchorCommit = dreamVerified && !parsed.anchorCommit ? autoAnchor(normalizedCwd) || "" : "";
  const effectiveFileText = buildProvenanceFileText({
    rawText: cmd.file_text,
    parsed,
    nowMs: resolveNowMs(nowMs),
    cycleId: normalizedCycleId,
    validatedSessions,
    dreamVerified,
    anchorCommit
  });

  if (Buffer.byteLength(effectiveFileText, "utf8") > MEMORY_LIMITS.MAX_FILE_BYTES) {
    return {
      ok: false,
      reason: "file_too_large",
      path: target.relPath,
      error: `Tagged Dream note exceeds MAX_FILE_BYTES (${MEMORY_LIMITS.MAX_FILE_BYTES}).`
    };
  }

  return {
    ok: true,
    command: { ...cmd, file_text: effectiveFileText },
    relPath: target.relPath,
    dreamVerified,
    sourceSessions: validatedSessions,
    ...(anchorCommit ? { anchorCommit } : {})
  };
}

/**
 * Captures a pre-Dream snapshot of `MEMORY.md` and all regular `.md` files under `notes/` and `wiki/`.
 * Symlinks are skipped. Oldest snapshots beyond `MAX_DREAM_SNAPSHOTS` are pruned.
 */
export function capturePreDreamSnapshot(memoryRoot, cycleId, { nowMs = Date.now() } = {}) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const normalizedCycleId = Number.isInteger(Number(cycleId)) && Number(cycleId) > 0 ? Number(cycleId) : 1;

  return withMemoryWriteLock(resolvedRoot, () => {
    const snapshotsBase = path.join(resolvedRoot, DREAM_SNAPSHOTS_DIR);
    const baseStat = fs.lstatSync(snapshotsBase, { throwIfNoEntry: false });
    if (baseStat?.isSymbolicLink()) {
      throw new Error(`Refusing to snapshot into symlink directory ${DREAM_SNAPSHOTS_DIR}.`);
    }
    fs.mkdirSync(snapshotsBase, { recursive: true });

    let snapshotId = `cycle-${normalizedCycleId}-${ts}`;
    let snapshotDir = path.join(snapshotsBase, snapshotId);
    if (fs.existsSync(snapshotDir)) {
      snapshotId = `cycle-${normalizedCycleId}-${ts}-${crypto.randomUUID().slice(0, 6)}`;
      snapshotDir = path.join(snapshotsBase, snapshotId);
    }
    const filesOutRoot = path.join(snapshotDir, "files");
    fs.mkdirSync(filesOutRoot, { recursive: true });

    const manifestFiles = [];
    const copyRegularFile = (absPath, relPath) => {
      const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) return;
      const buf = fs.readFileSync(absPath);
      const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
      const destPath = path.join(filesOutRoot, ...relPath.split("/"));
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, buf);
      manifestFiles.push({ relPath, sha256, bytes: buf.length });
    };

    copyRegularFile(path.join(resolvedRoot, "MEMORY.md"), "MEMORY.md");

    const walkArea = (area) => {
      const areaRoot = path.join(resolvedRoot, area);
      const areaStat = fs.lstatSync(areaRoot, { throwIfNoEntry: false });
      if (!areaStat || areaStat.isSymbolicLink() || !areaStat.isDirectory()) return;
      const walk = (absDir, relPrefix) => {
        let entries;
        try {
          entries = fs.readdirSync(absDir, { withFileTypes: true });
        } catch {
          // catch-ok: unreadable directory skipped during snapshot
          return;
        }
        for (const entry of entries) {
          if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
          const absEntry = path.join(absDir, entry.name);
          const relEntry = `${relPrefix}/${entry.name}`;
          if (entry.isDirectory()) {
            walk(absEntry, relEntry);
          } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
            copyRegularFile(absEntry, relEntry);
          }
        }
      };
      walk(areaRoot, area);
    };

    walkArea("notes");
    walkArea("wiki");
    manifestFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));

    const manifest = {
      schemaVersion: 1,
      cycleId: normalizedCycleId,
      snapshotId,
      createdAt: new Date(ts).toISOString(),
      createdMs: ts,
      indexExisted: manifestFiles.some((f) => normalizeMemoryRelKey(f.relPath) === normalizeMemoryRelKey("MEMORY.md")),
      files: manifestFiles
    };
    atomicWriteBuffer(
      path.join(snapshotDir, "manifest.json"),
      Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8")
    );

    // Prune oldest snapshot directories beyond MAX_DREAM_SNAPSHOTS (never deleting the just-created one)
    const dirEntries = fs.readdirSync(snapshotsBase, { withFileTypes: true });
    const snapshotDirs = [];
    for (const entry of dirEntries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const dirPath = path.join(snapshotsBase, entry.name);
      const entryManifest = readSnapshotManifest(dirPath);
      let sortMs = Number(entryManifest?.createdMs ?? 0);
      if (!sortMs) {
        try {
          sortMs = fs.lstatSync(dirPath).mtimeMs;
        } catch {
          // catch-ok: fallback sort key 0 for unreadable snapshot dir
          sortMs = 0;
        }
      }
      snapshotDirs.push({ name: entry.name, dirPath, sortMs });
    }
    if (snapshotDirs.length > MAX_DREAM_SNAPSHOTS) {
      const removable = snapshotDirs
        .filter((d) => d.name !== snapshotId)
        .sort((a, b) => a.sortMs - b.sortMs || a.name.localeCompare(b.name));
      const excess = snapshotDirs.length - MAX_DREAM_SNAPSHOTS;
      for (const stale of removable.slice(0, excess)) {
        fs.rmSync(stale.dirPath, { recursive: true, force: true });
      }
    }

    return { snapshotId, snapshotDir, fileCount: manifestFiles.length };
  });
}

function appendDreamHistoryUnlocked(resolvedRoot, entry) {
  fs.mkdirSync(resolvedRoot, { recursive: true });
  const historyPath = path.join(resolvedRoot, DREAM_HISTORY_FILE);
  const leafStat = fs.lstatSync(historyPath, { throwIfNoEntry: false });
  if (leafStat?.isSymbolicLink()) {
    throw new Error(`Refusing to append dream history through symlink ${DREAM_HISTORY_FILE}.`);
  }
  fs.appendFileSync(historyPath, `${JSON.stringify(entry)}\n`, "utf8");
}

/**
 * Appends a single JSONL record to `.dream-history.jsonl` under the memory write lock.
 */
export function appendDreamHistoryEntry(memoryRoot, entry) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  return withMemoryWriteLock(resolvedRoot, () => {
    appendDreamHistoryUnlocked(resolvedRoot, entry);
  });
}

/**
 * Pure read-only reader for `.dream-history.jsonl` (newest first).
 * Never creates directories or files when `memoryRoot` is uninitialized.
 */
export function listDreamHistory(memoryRoot, { limit = 20 } = {}) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  const entries = readAllDreamHistoryEntries(resolvedRoot);
  if (!entries.length) return [];
  const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 20;
  return entries.slice(-cap).reverse();
}

function selectRollbackCandidate(entries, cycleId) {
  const rolledBackIds = new Set();
  for (const item of entries) {
    if (item.kind === "dream_rollback") {
      const id = Number(item.rolledBackCycleId);
      if (Number.isFinite(id)) rolledBackIds.add(id);
    }
  }
  if (cycleId !== null && cycleId !== undefined) {
    const wanted = Number(cycleId);
    if (!Number.isFinite(wanted)) {
      return { entry: null, reason: "invalid_cycle_id" };
    }
    let matched = null;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const item = entries[i];
      if (item.kind === "dream_cycle" && Number(item.cycleId) === wanted) {
        matched = item;
        break;
      }
    }
    if (!matched) return { entry: null, reason: "not_found" };
    if (rolledBackIds.has(wanted)) return { entry: null, reason: "already_rolled_back" };
    return { entry: matched, reason: null };
  }

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i];
    if (item.kind === "dream_cycle" && !rolledBackIds.has(Number(item.cycleId))) {
      return { entry: item, reason: null };
    }
  }
  return { entry: null, reason: "not_found" };
}

/**
 * Rolls back a Dream cycle using its pre-Dream snapshot and recorded `createdPaths`.
 * Never follows symlinks when restoring or removing files, and has zero disk side effects on ENOENT.
 */
export function rollbackDreamCycle(memoryRoot, { cycleId = null, now = () => Date.now() } = {}) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  const initialEntries = readAllDreamHistoryEntries(resolvedRoot);
  if (!initialEntries.length) {
    return { ok: false, code: "ENOENT", error: "No dream history found to roll back." };
  }

  const initialPick = selectRollbackCandidate(initialEntries, cycleId);
  if (!initialPick.entry) {
    return {
      ok: false,
      code: "ENOENT",
      ...(initialPick.reason === "already_rolled_back" ? { reason: "already_rolled_back" } : {}),
      error:
        initialPick.reason === "already_rolled_back"
          ? `Dream cycle ${cycleId} has already been rolled back.`
          : cycleId !== null && cycleId !== undefined
            ? `Dream cycle ${cycleId} was not found in history.`
            : "No un-rolled-back dream cycle found in history."
    };
  }

  const initialSnapshotDir = resolveSnapshotDirSafely(resolvedRoot, initialPick.entry);
  if (!initialSnapshotDir) {
    return {
      ok: false,
      code: "ENOENT",
      error: `Snapshot directory for dream cycle ${initialPick.entry.cycleId} is missing or unsafe.`
    };
  }
  const initialManifest = readSnapshotManifest(initialSnapshotDir);
  if (!initialManifest) {
    return {
      ok: false,
      code: "ENOENT",
      error: `Snapshot manifest.json for dream cycle ${initialPick.entry.cycleId} is missing or invalid.`
    };
  }

  return withMemoryWriteLock(resolvedRoot, () => {
    const entries = readAllDreamHistoryEntries(resolvedRoot);
    const pick = selectRollbackCandidate(entries, initialPick.entry.cycleId);
    if (!pick.entry) {
      return {
        ok: false,
        code: "ENOENT",
        ...(pick.reason === "already_rolled_back" ? { reason: "already_rolled_back" } : {}),
        error: `Dream cycle ${initialPick.entry.cycleId} is no longer eligible for rollback.`
      };
    }

    const snapshotDir = resolveSnapshotDirSafely(resolvedRoot, pick.entry);
    const manifest = snapshotDir ? readSnapshotManifest(snapshotDir) : null;
    if (!snapshotDir || !manifest) {
      return {
        ok: false,
        code: "ENOENT",
        error: `Snapshot for dream cycle ${pick.entry.cycleId} is missing or invalid.`
      };
    }

    // Two-phase verify: ensure every backup file and target jail check passes before mutating disk
    const restored = restoreSnapshotFilesUnlocked(resolvedRoot, snapshotDir, manifest, pick.entry.createdPaths);
    if (!restored.ok) return restored;
    const { restoredFiles, removedFiles } = restored;

    const rolledBackCycleId = Number(pick.entry.cycleId);
    const timestamp = new Date(resolveNowMs(now)).toISOString();
    appendDreamHistoryUnlocked(resolvedRoot, {
      kind: "dream_rollback",
      rolledBackCycleId,
      timestamp,
      restoredFiles,
      removedFiles
    });

    return {
      ok: true,
      rolledBackCycleId,
      restoredFiles,
      removedFiles
    };
  });
}

function restoreSnapshotFilesUnlocked(resolvedRoot, snapshotDir, manifest, createdPaths) {
  const filesBackupRoot = path.join(snapshotDir, "files");
  const restorePlan = [];
  const manifestPaths = new Set();
  for (const item of manifest.files) {
    if (typeof item?.relPath !== "string" || !item.relPath.trim()) {
      return { ok: false, code: "ENOENT", error: "Snapshot manifest contains an invalid file entry." };
    }
    let target;
    try {
      target = assertMemoryPathInside(resolvedRoot, item.relPath);
    } catch (err) {
      return { ok: false, code: "FORBIDDEN", error: err instanceof Error ? err.message : String(err) };
    }
    const lower = target.relPath.toLowerCase();
    if (isProtectedMemoryTarget(target.relPath) || lower.startsWith("transcripts/")) {
      return { ok: false, code: "FORBIDDEN", error: `Snapshot entry targets forbidden path ${target.relPath}.` };
    }
    const backupPath = path.join(filesBackupRoot, ...target.relPath.split("/"));
    if (!isSameOrInside(filesBackupRoot, backupPath)) {
      return { ok: false, code: "FORBIDDEN", error: `Snapshot backup escapes snapshot directory for ${target.relPath}.` };
    }
    const backupStat = fs.lstatSync(backupPath, { throwIfNoEntry: false });
    if (!backupStat || backupStat.isSymbolicLink() || !backupStat.isFile()) {
      return { ok: false, code: "ENOENT", error: `Snapshot backup file missing for ${target.relPath}.` };
    }
    const buf = fs.readFileSync(backupPath);
    if (typeof item.sha256 === "string" && item.sha256) {
      const digest = crypto.createHash("sha256").update(buf).digest("hex");
      if (digest !== item.sha256) {
        return { ok: false, code: "INTEGRITY_ERROR", error: `Snapshot checksum mismatch for ${target.relPath}.` };
      }
    }
    restorePlan.push({ relPath: target.relPath, absPath: target.absPath, buf });
    manifestPaths.add(normalizeMemoryRelKey(target.relPath));
  }

  const restoredFiles = [];
  const restoredFileIds = new Set();
  for (const item of restorePlan) {
    const leafStat = fs.lstatSync(item.absPath, { throwIfNoEntry: false });
    if (leafStat?.isSymbolicLink()) {
      fs.unlinkSync(item.absPath);
    }
    atomicWriteBuffer(item.absPath, item.buf);
    const restoredStat = fs.lstatSync(item.absPath, { bigint: true, throwIfNoEntry: false });
    if (restoredStat && restoredStat.ino > 0n) {
      restoredFileIds.add(`${restoredStat.dev}:${restoredStat.ino}`);
    }
    restoredFiles.push(item.relPath);
  }

  const removedFiles = [];
  const createdList = Array.isArray(createdPaths) ? createdPaths : [];
  for (const createdRel of createdList) {
    if (typeof createdRel !== "string" || !createdRel.trim()) continue;
    let target;
    try {
      target = assertMemoryPathInside(resolvedRoot, createdRel);
    } catch {
      // catch-ok: skip unsafe or escaped createdPaths entries instead of escaping memoryRoot
      continue;
    }
    if (manifestPaths.has(normalizeMemoryRelKey(target.relPath)) || isForbiddenDreamRelPath(target.relPath)) {
      continue;
    }
    const leafStat = fs.lstatSync(target.absPath, { bigint: true, throwIfNoEntry: false });
    if (!leafStat) continue;
    if (leafStat.isSymbolicLink()) {
      fs.unlinkSync(target.absPath);
      removedFiles.push(target.relPath);
    } else if (leafStat.isFile()) {
      if (leafStat.ino > 0n && restoredFileIds.has(`${leafStat.dev}:${leafStat.ino}`)) {
        continue;
      }
      fs.rmSync(target.absPath, { force: false });
      removedFiles.push(target.relPath);
    }
  }

  // 若 Dream 运行前 MEMORY.md 不存在，则回滚时清理本轮 Phase 4 生成的 MEMORY.md，防止残留指向已删除笔记的幽灵索引
  const indexWasAbsent =
    manifest.indexExisted === false ||
    (!Object.prototype.hasOwnProperty.call(manifest, "indexExisted") &&
      !manifestPaths.has(normalizeMemoryRelKey("MEMORY.md")));
  if (indexWasAbsent) {
    const indexAbs = path.join(resolvedRoot, "MEMORY.md");
    const indexStat = fs.lstatSync(indexAbs, { throwIfNoEntry: false });
    if (indexStat) {
      if (indexStat.isSymbolicLink()) {
        fs.unlinkSync(indexAbs);
        removedFiles.push("MEMORY.md");
      } else if (indexStat.isFile()) {
        fs.rmSync(indexAbs, { force: false });
        removedFiles.push("MEMORY.md");
      }
    }
  }

  return { ok: true, restoredFiles, removedFiles };
}

/**
 * Restores a pre-Dream snapshot directly without recording a rollback history entry
 * (used for atomic recovery if a Dream cycle throws mid-consolidation).
 */
export function restorePreDreamSnapshot(memoryRoot, snapshotId, createdPaths = []) {
  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  return withMemoryWriteLock(resolvedRoot, () => {
    const snapshotDir = resolveSnapshotDirSafely(resolvedRoot, { snapshotId });
    const manifest = snapshotDir ? readSnapshotManifest(snapshotDir) : null;
    if (!snapshotDir || !manifest) {
      return { ok: false, code: "ENOENT", error: `Snapshot ${String(snapshotId ?? "")} is missing or invalid.` };
    }
    return restoreSnapshotFilesUnlocked(resolvedRoot, snapshotDir, manifest, createdPaths);
  });
}
