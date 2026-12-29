import { autoAnchor, detectMemoryDrift } from "./drift.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withFileLeaseSync } from "#protocol/file-lease";
import { MEMORY_LIMITS, validateMemoryCommandInput } from "#protocol/memory-port";
import { isSameOrInside } from "#protocol/path-safety";
import { assertMemoryPathInside } from "./paths.mjs";
import { containsSecretText } from "./secrets.mjs";
import { describeMemoryAge, parseFrontmatter, scanMemoryFiles } from "./scanner.mjs";
import {
  buildWikiGraph,
  collectFileTargetKeys,
  rewriteWikiLinksInContent
} from "./wiki-graph.mjs";

const RESERVED_AREA_DIRS = new Set(["notes", "wiki", "transcripts"]);
const MEMORY_WRITE_LOCK_FILE = ".memory-write.lock";
const WINDOWS_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EEXIST"]);
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function pauseSyncMs(ms) {
  try {
    Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
  } catch {
    // catch-ok: 禁用 SharedArrayBuffer 时降级跳过同步休眠，不阻断重试流程
  }
}

/**
 * 串行化同一记忆库下的交互写入与 Dream 索引重建，防止并发覆盖新增条目或 pinned 区块。
 */
export function withMemoryWriteLock(memoryRoot, fn, { timeoutMs = 5000, staleTtlMs = 30_000 } = {}) {
  const resolved = path.resolve(String(memoryRoot || ""));
  const lockPath = path.join(resolved, MEMORY_WRITE_LOCK_FILE);
  return withFileLeaseSync(lockPath, fn, { timeoutMs, staleTtlMs });
}

/**
 * 仅在写操作时惰性初始化记忆根目录与 notes/、wiki/、transcripts/ 子目录。
 */
export function ensureMemoryLayout(memoryRoot) {
  const resolved = path.resolve(String(memoryRoot || ""));
  fs.mkdirSync(resolved, { recursive: true });
  for (const sub of ["notes", "wiki", "transcripts"]) {
    fs.mkdirSync(path.join(resolved, sub), { recursive: true });
  }
  return resolved;
}

/**
 * 写同目录临时文件并原子替换目标文件（含 Windows EPERM/EBUSY 短暂重试）。
 */
export function atomicWriteFile(absPath, content) {
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    let lastErr = null;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        fs.renameSync(tmpPath, absPath);
        lastErr = null;
        break;
      } catch (renameErr) {
        if (renameErr && (renameErr.code === "EPERM" || renameErr.code === "EEXIST") && fs.existsSync(absPath)) {
          try {
            fs.unlinkSync(absPath);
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
        // catch-ok: 清理临时文件失败时安全忽略，不影响已落盘主文件
      }
    }
  }
}

function resolveNowMs(nowOpt) {
  if (typeof nowOpt === "function") return Number(nowOpt());
  if (nowOpt !== undefined) return Number(nowOpt);
  return Date.now();
}

function fail(code, error, details = {}) {
  return { ok: false, code, error, ...details };
}

/**
 * 判断相对路径是否命中受保护系统项（记忆根目录、notes/wiki/transcripts 顶级区自身、或 .dream* / 隐藏点路径）。
 */
export function isProtectedMemoryTarget(relPath) {
  const clean = String(relPath ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean) return true;
  if (RESERVED_AREA_DIRS.has(clean.toLowerCase())) return true;
  const segments = clean.split("/");
  return segments.some((seg) => seg.startsWith("."));
}

export function checkMemoryTargetSafety(resolvedRoot, target, { rejectSymlinkLeaf = true } = {}) {
  const realRoot = assertMemoryPathInside(resolvedRoot, "").realPath;
  const realRelPath = path.relative(realRoot, target.realPath).replaceAll("\\", "/");
  const leafStat = fs.lstatSync(target.absPath, { throwIfNoEntry: false });
  if (
    realRelPath === "" ||
    realRelPath === ".." ||
    realRelPath.startsWith("../") ||
    path.isAbsolute(realRelPath) ||
    isProtectedMemoryTarget(target.relPath) ||
    isProtectedMemoryTarget(realRelPath)
  ) {
    return { ok: false, code: "FORBIDDEN", reason: "protected", realRelPath, leafStat };
  }
  if (rejectSymlinkLeaf && leafStat?.isSymbolicLink()) {
    return { ok: false, code: "FORBIDDEN", reason: "symlink", realRelPath, leafStat };
  }
  return { ok: true, realRoot, realRelPath, leafStat };
}

/**
 * 判断相对路径是否计入记忆文件数配额（排除 MEMORY.md、隐藏文件与 transcripts/ 会话日志）。
 */
export function isCountedMemoryPath(relPath) {
  const clean = String(relPath ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean || clean === "MEMORY.md") return false;
  const segments = clean.split("/");
  if (segments.some((seg) => seg.startsWith("."))) return false;
  if (segments[0].toLowerCase() === "transcripts") return false;
  return true;
}

/**
 * 统计受配额管控的非隐藏、非 MEMORY.md、非 transcripts 记忆文件总数（涵盖全部扩展名防止绕过）。
 */
export function countMemoryFiles(rootDir) {
  if (!fs.existsSync(rootDir)) return 0;
  let count = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) {
        if (dir === rootDir && entry.name.toLowerCase() === "transcripts") continue;
        walk(path.join(dir, entry.name));
      } else if (entry.isFile() && !(dir === rootDir && entry.name === "MEMORY.md")) {
        count += 1;
      }
    }
  };
  walk(rootDir);
  return count;
}

/**
 * 校验单文件 UTF-8 字节数是否未超出硬上限，供全部写/改/插/重命名入口共用。
 */
export function checkMemoryFileByteLimit(content, maxFileBytes = MEMORY_LIMITS.MAX_FILE_BYTES) {
  const cap = Number.isInteger(maxFileBytes) && maxFileBytes > 0 ? maxFileBytes : MEMORY_LIMITS.MAX_FILE_BYTES;
  const bytes = Buffer.byteLength(String(content ?? ""), "utf8");
  if (bytes > cap) {
    return { ok: false, bytes, limit: cap };
  }
  return { ok: true, bytes, limit: cap };
}

function listDirectoryTwoLevels(rootDir, absTarget, relTarget) {
  if (!fs.existsSync(absTarget)) {
    return null;
  }
  const entries = [];
  const collect = (dir, relBase, depth) => {
    const items = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith("."))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const itemRel = relBase ? `${relBase}/${item.name}` : item.name;
      const itemAbs = path.join(dir, item.name);
      if (item.isDirectory()) {
        entries.push({ path: itemRel, kind: "directory", size: 0 });
        if (depth < 2) {
          collect(itemAbs, itemRel, depth + 1);
        }
      } else if (item.isFile()) {
        const stat = fs.statSync(itemAbs);
        entries.push({ path: itemRel, kind: "file", size: stat.size });
      }
    }
  };
  collect(absTarget, relTarget, 1);
  return entries;
}

function formatLineNumbered(lines, startLine, endLine) {
  const from = Math.max(1, startLine);
  const to = endLine === -1 ? lines.length : Math.min(lines.length, endLine);
  const formatted = [];
  for (let lineNo = from; lineNo <= to; lineNo += 1) {
    formatted.push(`${String(lineNo).padStart(4, " ")}\t${lines[lineNo - 1]}`);
  }
  return {
    from,
    to,
    text: formatted.join("\n")
  };
}

function findOccurrenceLines(content, needle) {
  const lines = [];
  let cursor = 0;
  while (true) {
    const idx = content.indexOf(needle, cursor);
    if (idx === -1) break;
    const lineNo = content.slice(0, idx).split("\n").length;
    lines.push(lineNo);
    cursor = idx + needle.length;
  }
  return lines;
}

/**
 * 执行 Anthropic `memory_20250818` 协议全部 6 个文件操作命令：
 * view / create / str_replace / insert / delete / rename。
 */
export function executeMemoryCommand(
  memoryRoot,
  input,
  {
    cwd,
    now = () => Date.now(),
    maxFiles = MEMORY_LIMITS.MAX_MEMORY_FILES,
    maxFileBytes = MEMORY_LIMITS.MAX_FILE_BYTES,
    overwrite = false,
    provenance = null
  } = {}
) {
  const validationError = validateMemoryCommandInput(input);
  if (validationError) {
    return fail(validationError.code, validationError.message, { field: validationError.field });
  }

  const resolvedRoot = path.resolve(String(memoryRoot || ""));
  const command = input.command;

  if (command === "view") {
    let target;
    try {
      target = assertMemoryPathInside(resolvedRoot, input.path ?? "");
    } catch (err) {
      return fail("INVALID_PATH", err instanceof Error ? err.message : String(err));
    }
    if (target.relPath && target.relPath.split("/").some((seg) => seg.startsWith("."))) {
      return fail("FORBIDDEN", `Accessing internal dot path /memories/${target.relPath} is forbidden.`);
    }
    const realRoot = assertMemoryPathInside(resolvedRoot, "").realPath;
    const realRelPath = path.relative(realRoot, target.realPath).replaceAll("\\", "/");
    if (
      realRelPath === ".." ||
      realRelPath.startsWith("../") ||
      path.isAbsolute(realRelPath) ||
      (realRelPath && realRelPath.split("/").some((seg) => seg.startsWith(".")))
    ) {
      return fail("FORBIDDEN", `Accessing internal dot path /memories/${target.relPath} is forbidden.`);
    }

    // 根目录尚未初始化时保持纯只读零副作用
    if (!fs.existsSync(target.realPath)) {
      if (target.relPath === "") {
        return {
          ok: true,
          command: "view",
          path: "/memories",
          kind: "directory",
          entries: [],
          output: "Directory /memories is empty (not initialized yet)."
        };
      }
      return fail("ENOENT", `The path /memories/${target.relPath} does not exist.`);
    }

    const stat = fs.statSync(target.realPath);
    if (stat.isDirectory()) {
      const entries = listDirectoryTwoLevels(resolvedRoot, target.realPath, target.relPath) ?? [];
      const label = target.relPath ? `/memories/${target.relPath}` : "/memories";
      const lines = entries.map((entry) =>
        entry.kind === "directory"
          ? `-\t/memories/${entry.path}/`
          : `${entry.size}B\t/memories/${entry.path}`
      );
      return {
        ok: true,
        command: "view",
        path: label,
        kind: "directory",
        entries,
        output: entries.length
          ? `Files and directories in ${label}:\n${lines.join("\n")}`
          : `Directory ${label} is empty.`
      };
    }

    const raw = fs.readFileSync(target.realPath, "utf8");
    const lines = raw.split(/\r?\n/);
    const [startLine, endLine] = input.view_range ?? [1, -1];
    if (startLine > lines.length && !(lines.length === 1 && lines[0] === "" && startLine === 1)) {
      return fail("INVALID_RANGE", `view_range start line ${startLine} exceeds file length (${lines.length}).`);
    }
    const rendered = formatLineNumbered(lines, startLine, endLine);
    const age = describeMemoryAge(stat.mtimeMs, resolveNowMs(now));
    const header = `File /memories/${target.relPath} (lines ${rendered.from}-${rendered.to} of ${lines.length}, updated ${age.label}):`;
    const parsed = parseFrontmatter(raw,target.relPath);
    const {drift} = detectMemoryDrift([{...parsed,age}],cwd)[0];
    const footer = (drift ? "\n["+drift.warning+"]" : age.stale ? "\n["+age.warning+"]" : "") +
      (parsed.rationale ? "\nRationale: "+parsed.rationale : "");
    return {
      ok: true,
      command: "view",
      path: `/memories/${target.relPath}`,
      relPath: target.relPath,
      kind: "file",
      totalLines: lines.length,
      age,
      ...(drift?{drift}:{}),
      content: raw,
      output: `${header}\n${rendered.text}${footer}`
    };
  }

  if (command === "create") {
    let target;
    try {
      target = assertMemoryPathInside(resolvedRoot, input.path);
    } catch (err) {
      return fail("INVALID_PATH", err instanceof Error ? err.message : String(err));
    }
    if (target.relPath === "") {
      return fail("INVALID_PATH", "Cannot overwrite memory root directory as a file.");
    }
    const targetSafety = checkMemoryTargetSafety(resolvedRoot, target, { rejectSymlinkLeaf: true });
    if (!targetSafety.ok) {
      return fail(
        "FORBIDDEN",
        targetSafety.reason === "symlink"
          ? `Refusing to write through symlink /memories/${target.relPath}.`
          : `Writing to protected memory path /memories/${target.relPath} is forbidden.`
      );
    }
    const byteCheck = checkMemoryFileByteLimit(input.file_text, maxFileBytes);
    if (!byteCheck.ok) {
      return fail(
        "LIMIT_EXCEEDED",
        `Memory file exceeds maxFileBytes (${byteCheck.bytes} > ${byteCheck.limit}).`
      );
    }
    if (containsSecretText(input.file_text)) {
      return fail("SECRET_DETECTED", "Refused to store plaintext credentials or secrets in memory.");
    }

    return withMemoryWriteLock(resolvedRoot, () => {
      const checked = assertMemoryPathInside(resolvedRoot, target.relPath);
      const checkedSafety = checkMemoryTargetSafety(resolvedRoot, checked, { rejectSymlinkLeaf: true });
      if (!checkedSafety.ok) {
        return fail(
          "FORBIDDEN",
          checkedSafety.reason === "symlink"
            ? `Refusing to write through symlink /memories/${target.relPath}.`
            : `Writing to protected memory path /memories/${target.relPath} is forbidden.`
        );
      }
      const alreadyExists = fs.existsSync(checked.realPath);
      if (alreadyExists) {
        if (fs.statSync(checked.realPath).isDirectory()) {
          return fail("EISDIR", `Path /memories/${target.relPath} is a directory.`);
        }
        if (!overwrite) {
          return fail(
            "EEXIST",
            `File /memories/${target.relPath} already exists. Use str_replace or insert to update it.`
          );
        }
      } else if (isCountedMemoryPath(target.relPath)) {
        const existingCount = countMemoryFiles(resolvedRoot);
        if (existingCount >= maxFiles) {
          return fail(
            "LIMIT_EXCEEDED",
            `Memory file limit (${maxFiles}) reached. Delete or consolidate older notes first.`
          );
        }
      }

      let effectiveText = input.file_text;
      let effectiveBytes = byteCheck.bytes;
      let frontmatterNormalized = false;
      if (/^(?:notes|wiki)\/.+\.md$/i.test(target.relPath)) {
        const parsed = parseFrontmatter(input.file_text, target.relPath);
        const provenanceObj =
          provenance && typeof provenance === "object" && !Array.isArray(provenance)
            ? provenance
            : null;
        const formatYamlScalar = (rawVal) => {
          const clean = String(rawVal ?? "").replace(/[\r\n]+/g, " ").trim();
          if (!clean) return "";
          return /^[A-Za-z0-9._-]+$/.test(clean) ? clean : JSON.stringify(clean);
        };
        const collectMissingProvenanceLines = (existingKeys) => {
          if (!provenanceObj) return [];
          const out = [];
          for (const key of ["sourceSession", "sourceEntryId", "sourceKind", "assertionKind", "expiresAt"]) {
            if (existingKeys.has(key.toLowerCase())) continue;
            if (typeof provenanceObj[key] !== "string") continue;
            const formatted = formatYamlScalar(provenanceObj[key]);
            if (formatted) out.push(`${key}: ${formatted}`);
          }
          if (!existingKeys.has("promoted") && typeof provenanceObj.promoted === "boolean") {
            out.push(`promoted: ${provenanceObj.promoted ? "true" : "false"}`);
          }
          if (!existingKeys.has("pinned") && typeof provenanceObj.pinned === "boolean") {
            out.push(`pinned: ${provenanceObj.pinned ? "true" : "false"}`);
          }
          return out;
        };

        if (!parsed.hasFrontmatter) {
          const nowIso = new Date(resolveNowMs(now)).toISOString().slice(0, 10);
          const trimmedBody = String(input.file_text ?? "").replace(/^\r?\n+/, "");
          const provLines = collectMissingProvenanceLines(new Set());
          const candidateText = [
            "---",
            `name: ${JSON.stringify(parsed.name)}`,
            `description: ${JSON.stringify(parsed.description)}`,
            "type: project",
            `updatedAt: ${nowIso}`,
            ...provLines,
            "---",
            "",
            trimmedBody
          ].join("\n");
          const candidateCheck = checkMemoryFileByteLimit(candidateText, maxFileBytes);
          if (candidateCheck.ok) {
            effectiveText = candidateText;
            effectiveBytes = candidateCheck.bytes;
            frontmatterNormalized = true;
          }
        } else {
          const lines = effectiveText.split(/\r?\n/);
          const searchLimit = Math.min(lines.length - 1, MEMORY_LIMITS.FRONTMATTER_MAX_LINES - 1);
          let closeLine = -1;
          for (let i = 1; i <= searchLimit; i += 1) {
            if (lines[i].trim() === "---") {
              closeLine = i;
              break;
            }
          }
          if (closeLine > 0) {
            const existingKeys = new Set();
            for (const line of lines.slice(1, closeLine)) {
              const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*:/);
              if (kvMatch) existingKeys.add(kvMatch[1].trim().toLowerCase());
            }
            const extraLines = [];
            if (cwd && parsed.relatedFiles?.length && !parsed.anchorCommit && !existingKeys.has("anchorcommit") && !existingKeys.has("anchor_commit")) {
              // 含 relatedFiles 但未写 anchorCommit 时自动锚定当前 Git HEAD，确保未来代码变更可被漂移检测捕获
              const sha = autoAnchor(cwd);
              if (sha) extraLines.push(`anchorCommit: ${sha}`);
            }
            extraLines.push(...collectMissingProvenanceLines(existingKeys));
            const availableLines = Math.max(0, MEMORY_LIMITS.FRONTMATTER_MAX_LINES - 1 - closeLine);
            const fittedLines = extraLines.slice(0, availableLines);
            if (fittedLines.length > 0) {
              const nextLines = [
                ...lines.slice(0, closeLine),
                ...fittedLines,
                ...lines.slice(closeLine)
              ];
              const candidateText = nextLines.join("\n");
              const candidateCheck = checkMemoryFileByteLimit(candidateText, maxFileBytes);
              if (candidateCheck.ok && candidateText !== effectiveText) {
                effectiveText = candidateText;
                effectiveBytes = candidateCheck.bytes;
                frontmatterNormalized = true;
              }
            }
          }
        }
      }

      ensureMemoryLayout(resolvedRoot);
      const finalTarget = assertMemoryPathInside(resolvedRoot, target.relPath);
      const finalSafety = checkMemoryTargetSafety(resolvedRoot, finalTarget, { rejectSymlinkLeaf: true });
      if (!finalSafety.ok) {
        return fail(
          "FORBIDDEN",
          finalSafety.reason === "symlink"
            ? `Refusing to write through symlink /memories/${target.relPath}.`
            : `Writing to protected memory path /memories/${target.relPath} is forbidden.`
        );
      }
      atomicWriteFile(finalTarget.realPath, effectiveText);
      return {
        ok: true,
        command: "create",
        path: `/memories/${target.relPath}`,
        relPath: target.relPath,
        bytes: effectiveBytes,
        frontmatterNormalized,
        output: `Created /memories/${target.relPath}.`
      };
    });
  }

  if (command === "str_replace") {
    let target;
    try {
      target = assertMemoryPathInside(resolvedRoot, input.path);
    } catch (err) {
      return fail("INVALID_PATH", err instanceof Error ? err.message : String(err));
    }
    const targetSafety = checkMemoryTargetSafety(resolvedRoot, target, { rejectSymlinkLeaf: true });
    if (!targetSafety.ok) {
      return fail(
        "FORBIDDEN",
        targetSafety.reason === "symlink"
          ? `Refusing to modify symlink /memories/${target.relPath}.`
          : `Modifying protected memory path /memories/${target.relPath} is forbidden.`
      );
    }
    if (!fs.existsSync(target.realPath) || !fs.statSync(target.realPath).isFile()) {
      return fail("ENOENT", `File /memories/${target.relPath} does not exist.`);
    }
    if (containsSecretText(input.new_str)) {
      return fail("SECRET_DETECTED", "Refused to write plaintext credentials or secrets into memory.");
    }

    return withMemoryWriteLock(resolvedRoot, () => {
      const lockedTarget = assertMemoryPathInside(resolvedRoot, target.relPath);
      const lockedSafety = checkMemoryTargetSafety(resolvedRoot, lockedTarget, { rejectSymlinkLeaf: true });
      if (!lockedSafety.ok) {
        return fail(
          "FORBIDDEN",
          lockedSafety.reason === "symlink"
            ? `Refusing to modify symlink /memories/${target.relPath}.`
            : `Modifying protected memory path /memories/${target.relPath} is forbidden.`
        );
      }
      if (!fs.existsSync(lockedTarget.realPath) || !fs.statSync(lockedTarget.realPath).isFile()) {
        return fail("ENOENT", `File /memories/${target.relPath} does not exist.`);
      }
      const content = fs.readFileSync(lockedTarget.realPath, "utf8");
      const occurrenceLines = findOccurrenceLines(content, input.old_str);
      if (occurrenceLines.length === 0) {
        return fail("NO_MATCH", `No occurrence of old_str found in /memories/${target.relPath}.`);
      }
      if (occurrenceLines.length > 1) {
        return fail(
          "MULTIPLE_MATCHES",
          `Multiple occurrences (${occurrenceLines.length}) of old_str found in /memories/${target.relPath} at lines ${occurrenceLines.join(", ")}. Make old_str more specific.`,
          { lines: occurrenceLines }
        );
      }

      const nextContent = content.replace(input.old_str, () => input.new_str);
      if (containsSecretText(nextContent)) {
        return fail("SECRET_DETECTED", "Refused to write plaintext credentials or secrets into memory.");
      }
      const byteCheck = checkMemoryFileByteLimit(nextContent, maxFileBytes);
      if (!byteCheck.ok) {
        return fail(
          "LIMIT_EXCEEDED",
          `Updated memory file exceeds maxFileBytes (${byteCheck.bytes} > ${byteCheck.limit}).`
        );
      }

      atomicWriteFile(lockedTarget.realPath, nextContent);
      return {
        ok: true,
        command: "str_replace",
        path: `/memories/${target.relPath}`,
        relPath: target.relPath,
        line: occurrenceLines[0],
        output: `Updated /memories/${target.relPath} at line ${occurrenceLines[0]}.`
      };
    });
  }

  if (command === "insert") {
    let target;
    try {
      target = assertMemoryPathInside(resolvedRoot, input.path);
    } catch (err) {
      return fail("INVALID_PATH", err instanceof Error ? err.message : String(err));
    }
    const targetSafety = checkMemoryTargetSafety(resolvedRoot, target, { rejectSymlinkLeaf: true });
    if (!targetSafety.ok) {
      return fail(
        "FORBIDDEN",
        targetSafety.reason === "symlink"
          ? `Refusing to modify symlink /memories/${target.relPath}.`
          : `Modifying protected memory path /memories/${target.relPath} is forbidden.`
      );
    }
    if (!fs.existsSync(target.realPath) || !fs.statSync(target.realPath).isFile()) {
      return fail("ENOENT", `File /memories/${target.relPath} does not exist.`);
    }
    if (containsSecretText(input.insert_text)) {
      return fail("SECRET_DETECTED", "Refused to insert plaintext credentials or secrets into memory.");
    }

    return withMemoryWriteLock(resolvedRoot, () => {
      const lockedTarget = assertMemoryPathInside(resolvedRoot, target.relPath);
      const lockedSafety = checkMemoryTargetSafety(resolvedRoot, lockedTarget, { rejectSymlinkLeaf: true });
      if (!lockedSafety.ok) {
        return fail(
          "FORBIDDEN",
          lockedSafety.reason === "symlink"
            ? `Refusing to modify symlink /memories/${target.relPath}.`
            : `Modifying protected memory path /memories/${target.relPath} is forbidden.`
        );
      }
      if (!fs.existsSync(lockedTarget.realPath) || !fs.statSync(lockedTarget.realPath).isFile()) {
        return fail("ENOENT", `File /memories/${target.relPath} does not exist.`);
      }
      const content = fs.readFileSync(lockedTarget.realPath, "utf8");
      const hasTrailingNewline = content.endsWith("\n");
      const lines = content === ""
        ? []
        : content.replace(/\r?\n$/, "").split(/\r?\n/);

      if (input.insert_line > lines.length) {
        return fail(
          "INVALID_LINE",
          `insert_line ${input.insert_line} exceeds file line count (${lines.length}).`
        );
      }

      const insertedLines = input.insert_text.replace(/\r?\n$/, "").split(/\r?\n/);
      lines.splice(input.insert_line, 0, ...insertedLines);
      const nextContent = lines.length ? `${lines.join("\n")}${hasTrailingNewline || content === "" ? "\n" : ""}` : "";
      if (containsSecretText(nextContent)) {
        return fail("SECRET_DETECTED", "Refused to insert plaintext credentials or secrets into memory.");
      }
      const byteCheck = checkMemoryFileByteLimit(nextContent, maxFileBytes);
      if (!byteCheck.ok) {
        return fail(
          "LIMIT_EXCEEDED",
          `Updated memory file exceeds maxFileBytes (${byteCheck.bytes} > ${byteCheck.limit}).`
        );
      }

      atomicWriteFile(lockedTarget.realPath, nextContent);
      return {
        ok: true,
        command: "insert",
        path: `/memories/${target.relPath}`,
        relPath: target.relPath,
        insertLine: input.insert_line,
        output: `Inserted ${insertedLines.length} line(s) into /memories/${target.relPath} at line ${input.insert_line}.`
      };
    });
  }

  if (command === "delete") {
    let target;
    try {
      target = assertMemoryPathInside(resolvedRoot, input.path);
    } catch (err) {
      return fail("INVALID_PATH", err instanceof Error ? err.message : String(err));
    }
    if (target.relPath === "") {
      return fail("FORBIDDEN", "Deleting the /memories root directory is forbidden.");
    }
    const targetSafety = checkMemoryTargetSafety(resolvedRoot, target, { rejectSymlinkLeaf: false });
    if (!targetSafety.ok) {
      return fail("FORBIDDEN", `Deleting protected memory path /memories/${target.relPath} is forbidden.`);
    }
    if (!targetSafety.leafStat && !fs.existsSync(target.realPath)) {
      return fail("ENOENT", `Path /memories/${target.relPath} does not exist.`);
    }
    return withMemoryWriteLock(resolvedRoot, () => {
      const lockedTarget = assertMemoryPathInside(resolvedRoot, target.relPath);
      const lockedSafety = checkMemoryTargetSafety(resolvedRoot, lockedTarget, { rejectSymlinkLeaf: false });
      if (!lockedSafety.ok) {
        return fail("FORBIDDEN", `Deleting protected memory path /memories/${target.relPath} is forbidden.`);
      }
      if (!lockedSafety.leafStat && !fs.existsSync(lockedTarget.realPath)) {
        return fail("ENOENT", `Path /memories/${target.relPath} does not exist.`);
      }
      if (lockedSafety.leafStat?.isSymbolicLink()) {
        fs.unlinkSync(lockedTarget.absPath);
        return {
          ok: true,
          command: "delete",
          path: `/memories/${target.relPath}`,
          relPath: target.relPath,
          affectedBacklinks: [],
          output: `Deleted symlink /memories/${target.relPath}.`
        };
      }
      const isMarkdownNote = /^(?:notes|wiki)\/.+\.md$/i.test(target.relPath) && fs.statSync(lockedTarget.realPath).isFile();
      let affectedBacklinks = [];
      if (isMarkdownNote) {
        const graph = buildWikiGraph(resolvedRoot, { limit: 1000, maxFiles: Infinity, now: resolveNowMs(now) });
        affectedBacklinks = [
          ...new Set(graph.edges.filter((edge) => edge.target === target.relPath).map((edge) => edge.source))
        ].sort();
      }
      fs.rmSync(lockedTarget.realPath, { recursive: true, force: false });
      const backlinkWarning =
        affectedBacklinks.length > 0
          ? ` Warning: remaining references found in: ${affectedBacklinks.join(", ")}.`
          : "";
      return {
        ok: true,
        command: "delete",
        path: `/memories/${target.relPath}`,
        relPath: target.relPath,
        affectedBacklinks,
        output: `Deleted /memories/${target.relPath}.${backlinkWarning}`
      };
    });
  }

  if (command === "rename") {
    let source;
    let destination;
    try {
      source = assertMemoryPathInside(resolvedRoot, input.old_path);
      destination = assertMemoryPathInside(resolvedRoot, input.new_path);
    } catch (err) {
      return fail("INVALID_PATH", err instanceof Error ? err.message : String(err));
    }
    if (source.relPath === "" || destination.relPath === "") {
      return fail("FORBIDDEN", "Cannot rename the /memories root directory.");
    }
    const sourceSafety = checkMemoryTargetSafety(resolvedRoot, source, { rejectSymlinkLeaf: true });
    const destSafety = checkMemoryTargetSafety(resolvedRoot, destination, { rejectSymlinkLeaf: true });
    if (!sourceSafety.ok || !destSafety.ok) {
      return fail(
        "FORBIDDEN",
        sourceSafety.reason === "symlink" || destSafety.reason === "symlink"
          ? "Refusing to rename through a symlink."
          : "Renaming protected memory directories or internal lock/state files is forbidden."
      );
    }
    if (!fs.existsSync(source.realPath)) {
      return fail("ENOENT", `Source path /memories/${source.relPath} does not exist.`);
    }
    if (fs.existsSync(destination.realPath)) {
      return fail("EEXIST", `Destination path /memories/${destination.relPath} already exists.`);
    }
    if (isSameOrInside(source.realPath, destination.realPath)) {
      return fail("FORBIDDEN", "Cannot rename a directory into itself.");
    }

    return withMemoryWriteLock(resolvedRoot, () => {
      const lockedSource = assertMemoryPathInside(resolvedRoot, source.relPath);
      const lockedDest = assertMemoryPathInside(resolvedRoot, destination.relPath);
      const lockedSourceSafety = checkMemoryTargetSafety(resolvedRoot, lockedSource, { rejectSymlinkLeaf: true });
      const lockedDestSafety = checkMemoryTargetSafety(resolvedRoot, lockedDest, { rejectSymlinkLeaf: true });
      if (!lockedSourceSafety.ok || !lockedDestSafety.ok) {
        return fail(
          "FORBIDDEN",
          lockedSourceSafety.reason === "symlink" || lockedDestSafety.reason === "symlink"
            ? "Refusing to rename through a symlink."
            : "Renaming protected memory directories or internal lock/state files is forbidden."
        );
      }
      if (!fs.existsSync(lockedSource.realPath)) {
        return fail("ENOENT", `Source path /memories/${source.relPath} does not exist.`);
      }
      if (fs.existsSync(lockedDest.realPath)) {
        return fail("EEXIST", `Destination path /memories/${destination.relPath} already exists.`);
      }
      const srcStat = fs.statSync(lockedSource.realPath);
      if (srcStat.isFile() && srcStat.size > maxFileBytes) {
        return fail(
          "LIMIT_EXCEEDED",
          `Source file exceeds maxFileBytes (${srcStat.size} > ${maxFileBytes}).`
        );
      }
      if (!isCountedMemoryPath(source.relPath) && isCountedMemoryPath(destination.relPath)) {
        const existingCount = countMemoryFiles(resolvedRoot);
        if (existingCount >= maxFiles) {
          return fail(
            "LIMIT_EXCEEDED",
            `Memory file limit (${maxFiles}) reached. Delete or consolidate older notes first.`
          );
        }
      }

      const isMarkdownMove =
        srcStat.isFile() &&
        /^(?:notes|wiki)\/.+\.md$/i.test(source.relPath) &&
        /^(?:notes|wiki)\/.+\.md$/i.test(destination.relPath);
      let oldKeys = null;
      let incomingSources = [];
      if (isMarkdownMove) {
        const oldRaw = fs.readFileSync(lockedSource.realPath, "utf8");
        const parsedOld = parseFrontmatter(oldRaw, source.relPath);
        const rawOldKeys = collectFileTargetKeys(source.relPath, parsedOld.name);
        const nowMs = resolveNowMs(now);
        const otherFiles = scanMemoryFiles(resolvedRoot, { maxFiles: Infinity, includeWiki: true, now: nowMs })
          .filter((file) => file.relPath !== source.relPath);
        const survivingTargetKeys = new Set();
        for (const other of otherFiles) {
          for (const key of collectFileTargetKeys(other.relPath, other.name)) {
            survivingTargetKeys.add(key);
          }
        }
        oldKeys = new Set([...rawOldKeys].filter((key) => !survivingTargetKeys.has(key)));
        const graph = buildWikiGraph(resolvedRoot, { limit: 1000, maxFiles: Infinity, now: nowMs });
        incomingSources = [
          ...new Set(
            graph.edges
              .filter((edge) => edge.target === source.relPath && edge.source !== source.relPath)
              .map((edge) => edge.source)
          )
        ].sort();
      }

      ensureMemoryLayout(resolvedRoot);
      const checkedDest = assertMemoryPathInside(resolvedRoot, destination.relPath);
      const checkedDestSafety = checkMemoryTargetSafety(resolvedRoot, checkedDest, { rejectSymlinkLeaf: true });
      if (!checkedDestSafety.ok) {
        return fail(
          "FORBIDDEN",
          checkedDestSafety.reason === "symlink"
            ? "Refusing to rename through a symlink."
            : "Renaming protected memory directories or internal lock/state files is forbidden."
        );
      }
      fs.mkdirSync(path.dirname(checkedDest.realPath), { recursive: true });
      fs.renameSync(lockedSource.realPath, checkedDest.realPath);

      const updatedBacklinks = [];
      if (isMarkdownMove && oldKeys && incomingSources.length > 0) {
        const newStem = path.posix.basename(destination.relPath).replace(/\.md$/i, "");
        for (const srcRel of incomingSources) {
          const srcChecked = assertMemoryPathInside(resolvedRoot, srcRel);
          if (!fs.existsSync(srcChecked.realPath)) continue;
          const srcRaw = fs.readFileSync(srcChecked.realPath, "utf8");
          const rewritten = rewriteWikiLinksInContent(srcRaw, oldKeys, newStem, {
            newRelPath: destination.relPath,
            sourceRelPath: srcRel
          });
          if (rewritten.changed && checkMemoryFileByteLimit(rewritten.content, maxFileBytes).ok) {
            atomicWriteFile(srcChecked.realPath, rewritten.content);
            updatedBacklinks.push(srcRel);
          }
        }
      }

      return {
        ok: true,
        command: "rename",
        oldPath: `/memories/${source.relPath}`,
        newPath: `/memories/${destination.relPath}`,
        updatedBacklinks,
        output: `Renamed /memories/${source.relPath} to /memories/${destination.relPath}.`
      };
    });
  }

  return fail("INVALID_ARGUMENT", `Unsupported memory command: ${command}`);
}
