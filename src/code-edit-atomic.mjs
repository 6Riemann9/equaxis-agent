import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertSafePathSegments } from "#protocol/path-safety";
import { assertPathInside, renameSyncWithRetry } from "#sandbox/workspace-guard";

function hashBuffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function pathDedupKey(absPath, platform = process.platform) {
  return platform === "win32" ? String(absPath).toLowerCase() : String(absPath);
}

/** 多处原子编辑统一结构化异常，携带失败定位元数据。 */
export class MultiEditError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "MultiEditError";
    this.code = code;
    this.details = details;
  }
}

const fail = (code, message, details) => {
  throw new MultiEditError(code, message, details);
};

const normalizeNewlines = (text) => String(text).replace(/\r\n?/g, "\n");
const detectEol = (text) => (text.includes("\r\n") ? "\r\n" : "\n");

function lineNumberAtOffset(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function findAllExactOffsets(haystack, needle) {
  const offsets = [];
  if (!needle) return offsets;
  let fromIndex = 0;
  while (fromIndex <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, fromIndex);
    if (idx === -1) break;
    offsets.push(idx);
    fromIndex = idx + 1;
  }
  return offsets;
}

/** 去除每行尾随水平空白并保留到原文本字符偏移的精确映射，避免误伤缩进或其它行空白。 */
function stripTrailingWsWithIndexMap(text) {
  const lines = text.split("\n");
  const parts = [];
  const toOrigStart = [];
  const toOrigEnd = [];
  let origPos = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.replace(/[ \t]+$/g, "");
    for (let j = 0; j < trimmed.length; j += 1) {
      parts.push(trimmed[j]);
      toOrigStart.push(origPos + j);
      toOrigEnd.push(origPos + j + 1);
    }
    if (i < lines.length - 1) {
      parts.push("\n");
      toOrigStart.push(origPos + trimmed.length);
      toOrigEnd.push(origPos + line.length + 1);
    }
    origPos += line.length + (i < lines.length - 1 ? 1 : 0);
  }
  return { text: parts.join(""), toOrigStart, toOrigEnd };
}

function formatSnippetPreview(text, maxLen = 72) {
  const singleLine = String(text ?? "").replace(/\r?\n/g, "\\n");
  return singleLine.length > maxLen ? `${singleLine.slice(0, maxLen)}...` : singleLine;
}

/**
 * 严格唯一匹配替换片段：默认精确匹配（先做 CRLF 归一），开启 normalizeTrailingWhitespace
 * 且精确命中为 0 时回退尾空白归一匹配；命中 != 1 立即精准报错，拒绝盲目替换。
 */
function locateUniqueEditSpan(sourceText, rawOldText, opts) {
  const { relPath, fileIndex, editIndex, normalizeTrailingWhitespace, normalizeCrlf } = opts;
  const targetOld = normalizeCrlf ? normalizeNewlines(rawOldText) : rawOldText;
  const exactOffsets = findAllExactOffsets(sourceText, targetOld);

  if (exactOffsets.length === 1) {
    const start = exactOffsets[0];
    return { start, end: start + targetOld.length, line: lineNumberAtOffset(sourceText, start), matchMode: "exact" };
  }
  if (exactOffsets.length > 1) {
    const lines = exactOffsets.map((pos) => lineNumberAtOffset(sourceText, pos));
    fail("AMBIGUOUS_MATCH", `[${relPath}#edit[${editIndex}]] oldText matched ${exactOffsets.length} times (lines ${lines.join(", ")})`, {
      path: relPath, fileIndex, editIndex, occurrences: exactOffsets.length, lines, preview: formatSnippetPreview(rawOldText)
    });
  }

  if (normalizeTrailingWhitespace) {
    const strippedOld = targetOld.split("\n").map((line) => line.replace(/[ \t]+$/g, "")).join("\n");
    if (strippedOld.length > 0) {
      const mapped = stripTrailingWsWithIndexMap(sourceText);
      const uniqueSpans = [];
      const seen = new Set();
      for (const idx of findAllExactOffsets(mapped.text, strippedOld)) {
        const start = mapped.toOrigStart[idx];
        const end = mapped.toOrigEnd[idx + strippedOld.length - 1];
        const key = `${start}:${end}`;
        if (!seen.has(key)) {
          seen.add(key);
          uniqueSpans.push({ start, end });
        }
      }
      if (uniqueSpans.length === 1) {
        const { start, end } = uniqueSpans[0];
        return { start, end, line: lineNumberAtOffset(sourceText, start), matchMode: "trailing-whitespace" };
      }
      if (uniqueSpans.length > 1) {
        const lines = uniqueSpans.map((s) => lineNumberAtOffset(sourceText, s.start));
        fail("AMBIGUOUS_MATCH", `[${relPath}#edit[${editIndex}]] trailing-whitespace normalized match found ${uniqueSpans.length} times (lines ${lines.join(", ")})`, {
          path: relPath, fileIndex, editIndex, occurrences: uniqueSpans.length, lines
        });
      }
    }
  }

  fail("NOT_FOUND", `[${relPath}#edit[${editIndex}]] Could not find unique exact match for "${formatSnippetPreview(rawOldText)}"`, {
    path: relPath, fileIndex, editIndex, preview: formatSnippetPreview(rawOldText)
  });
}

/** 规范化单文件或多文件输入，并按工作区或授权根目录安全路径聚合同一文件的全部替换操作。 */
function resolveTargetAcrossRoots(targetPath, cwd, allowedRoots = []) {
  assertSafePathSegments(targetPath, { allowEmpty: false, allowAbsolute: true });
  const candidateRoots = [cwd];
  for (const rawRoot of Array.isArray(allowedRoots) ? allowedRoots : []) {
    if (typeof rawRoot !== "string" || !rawRoot.trim()) continue;
    candidateRoots.push(rawRoot.trim() === "<workspace>" ? cwd : path.resolve(cwd, rawRoot.trim()));
  }
  let primaryErr = null;
  for (let i = 0; i < candidateRoots.length; i += 1) {
    const root = candidateRoots[i];
    try {
      const targetInput = i === 0 ? targetPath : path.resolve(cwd, targetPath);
      const res = assertPathInside(targetInput, root);
      if (i > 0) {
        return { ...res, relPath: path.relative(cwd, res.absPath).replaceAll("\\", "/") || res.relPath };
      }
      return res;
    } catch (err) {
      if (!primaryErr) primaryErr = err;
    }
  }
  throw primaryErr ?? new Error(`Path escapes workspace: ${targetPath}`);
}

function normalizeFileGroups(input, cwd, platform = process.platform, allowedRoots = []) {
  const rawEntries = Array.isArray(input?.files) && input.files.length > 0
    ? input.files
    : (typeof input?.path === "string" && Array.isArray(input?.edits)
        ? [{ path: input.path, edits: input.edits, expectedSha256: input.expectedSha256 }]
        : null);
  if (!rawEntries) fail("INVALID_INPUT", "multi_edit requires a non-empty 'files' array (or 'path' + 'edits')", {});

  const byAbsPath = new Map();
  for (let fileIndex = 0; fileIndex < rawEntries.length; fileIndex += 1) {
    const entry = rawEntries[fileIndex];
    if (!entry || typeof entry.path !== "string" || !entry.path.trim()) {
      fail("INVALID_INPUT", `files[${fileIndex}].path must be a non-empty workspace path`, { fileIndex });
    }
    if (!Array.isArray(entry.edits) || entry.edits.length === 0) {
      fail("INVALID_INPUT", `[${entry.path}] edits must be a non-empty array`, { path: entry.path, fileIndex });
    }

    let resolved;
    try {
      resolved = resolveTargetAcrossRoots(entry.path, cwd, allowedRoots);
    } catch (err) {
      fail("PATH_OUTSIDE_WORKSPACE", `[${entry.path}] Path rejected: ${err instanceof Error ? err.message : String(err)}`, {
        path: entry.path, fileIndex
      });
    }

    const dedupKey = pathDedupKey(resolved.absPath, platform);
    let group = byAbsPath.get(dedupKey);
    if (!group) {
      group = { absPath: resolved.absPath, relPath: resolved.relPath, expectedSha256: entry.expectedSha256 ?? null, edits: [] };
      byAbsPath.set(dedupKey, group);
    } else if (entry.expectedSha256) {
      if (group.expectedSha256 && group.expectedSha256 !== entry.expectedSha256) {
        fail("INVALID_INPUT", `[${resolved.relPath}] Conflicting expectedSha256 for same file`, { path: resolved.relPath, fileIndex });
      }
      group.expectedSha256 = entry.expectedSha256;
    }

    for (let editIndex = 0; editIndex < entry.edits.length; editIndex += 1) {
      const edit = entry.edits[editIndex];
      if (!edit || typeof edit.oldText !== "string" || edit.oldText.length === 0) {
        fail("EMPTY_OLD_TEXT", `[${resolved.relPath}#edit[${editIndex}]] oldText must be a non-empty string`, {
          path: resolved.relPath, fileIndex, editIndex
        });
      }
      if (typeof edit.newText !== "string") {
        fail("INVALID_INPUT", `[${resolved.relPath}#edit[${editIndex}]] newText must be a string`, {
          path: resolved.relPath, fileIndex, editIndex
        });
      }
      group.edits.push({ fileIndex, editIndex, oldText: edit.oldText, newText: edit.newText });
    }
  }
  return [...byAbsPath.values()];
}

function writeBufferAtomically(absPath, buf, { renameSyncImpl } = {}) {
  const tempPath = path.join(path.dirname(absPath), `.multi-edit.${process.pid}.${crypto.randomUUID()}.tmp`);
  let mode;
  try {
    mode = fs.statSync(absPath).mode & 0o777;
  } catch {
    // catch-ok: target may not exist yet or stat may fail; fall back to default mode
  }
  try {
    fs.writeFileSync(tempPath, buf, mode !== undefined ? { mode } : undefined);
    if (mode !== undefined) {
      try {
        fs.chmodSync(tempPath, mode);
      } catch {
        // catch-ok: chmod may be unsupported on some filesystems; writeFileSync mode already applied
      }
    }
    renameSyncWithRetry(tempPath, absPath, renameSyncImpl ? { renameSyncImpl, baseDelayMs: 1 } : undefined);
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // catch-ok: 原子写入失败时最佳努力清理临时文件，主错误仍向上抛出
    }
    throw err;
  }
}

function buildResultPayload(plans, dryRun) {
  const editCount = plans.reduce((acc, p) => acc + p.editsApplied, 0);
  const filesChanged = plans.map((p) => p.relPath);
  return {
    ok: true,
    dryRun,
    filesChanged,
    editCount,
    editsPerFile: plans.map(({ relPath, absPath, editsApplied, sha256Before, sha256After, changed }) => ({
      path: relPath, absPath, editsApplied, sha256Before, sha256After, changed
    })),
    summary: dryRun
      ? `Dry-run validated ${plans.length} file(s), ${editCount} edit(s)`
      : `Applied ${editCount} atomic edit(s) across ${plans.length} file(s): ${filesChanged.join(", ")}`
  };
}

/** 格式化 multi_edit 结构化失败信息，便于精准定位出错文件与段落。 */
export function formatMultiEditFailure(err) {
  return err instanceof MultiEditError ? `[${err.code}] ${err.message}` : (err instanceof Error ? err.message : String(err));
}

/**
 * 执行跨文件/同文件多处严格原子编辑：
 * 全量内存预校验（路径安全 / 防陈旧写 / 严格唯一匹配 / 同文件重叠检查），全成或全败原子落盘与反向回滚。
 */
export function applyMultiEdit({
  cwd = process.cwd(),
  files,
  path: singlePath,
  edits: singleEdits,
  normalizeTrailingWhitespace = false,
  normalizeCrlf = true,
  staleGuard = null,
  allowedRoots = [],
  dryRun = false,
  onBeforeWriteFile = null,
  platform = process.platform,
  renameSyncImpl = null
} = {}) {
  const resolvedCwd = path.resolve(cwd);
  const groups = normalizeFileGroups({ files, path: singlePath, edits: singleEdits }, resolvedCwd, platform, allowedRoots);
  const plans = [];
  const validationErrors = [];

  for (const group of groups) {
    if (!fs.existsSync(group.absPath) || !fs.statSync(group.absPath).isFile()) {
      validationErrors.push(new MultiEditError("FILE_NOT_FOUND", `[${group.relPath}] File does not exist or is not a regular file`, { path: group.relPath }));
      continue;
    }
    if (staleGuard) {
      const staleErr = staleGuard.validateBeforeEdit("edit", { path: group.absPath }, { cwd: resolvedCwd, allowedRoots });
      if (staleErr) {
        validationErrors.push(new MultiEditError("STALE_EDIT", `[${group.relPath}] ${staleErr.message}`, { path: group.relPath, code: staleErr.code }));
        continue;
      }
    }

    const originalBuf = fs.readFileSync(group.absPath);
    const rawUtf8 = originalBuf.toString("utf8");
    const sha256Before = hashBuffer(originalBuf);
    if (group.expectedSha256 && sha256Before !== group.expectedSha256) {
      validationErrors.push(
        new MultiEditError("STALE_EDIT", `[${group.relPath}] File SHA-256 mismatch (expected ${group.expectedSha256}, actual ${sha256Before})`, {
          path: group.relPath, expectedSha256: group.expectedSha256, actualSha256: sha256Before
        })
      );
      continue;
    }

    const hasBom = rawUtf8.startsWith("\uFEFF");
    const body = hasBom ? rawUtf8.slice(1) : rawUtf8;
    const originalEol = detectEol(body);
    const sourceText = normalizeCrlf ? normalizeNewlines(body) : body;

    const spans = [];
    let fileFailed = false;
    for (const edit of group.edits) {
      try {
        const span = locateUniqueEditSpan(sourceText, edit.oldText, {
          relPath: group.relPath, fileIndex: edit.fileIndex, editIndex: edit.editIndex, normalizeTrailingWhitespace, normalizeCrlf
        });
        spans.push({ ...edit, ...span, replacement: normalizeCrlf ? normalizeNewlines(edit.newText) : edit.newText });
      } catch (err) {
        fileFailed = true;
        validationErrors.push(err instanceof MultiEditError ? err : new MultiEditError("MULTI_EDIT_ERROR", String(err), { path: group.relPath }));
      }
    }
    if (fileFailed) continue;

    // 同文件多处 edit 区间冲突检查：按 start 升序检查相邻片段是否重叠
    const sortedAsc = [...spans].sort((a, b) => (a.start - b.start) || (a.end - b.end));
    for (let i = 1; i < sortedAsc.length; i += 1) {
      const prev = sortedAsc[i - 1];
      const curr = sortedAsc[i];
      if (curr.start < prev.end) {
        fileFailed = true;
        validationErrors.push(
          new MultiEditError("OVERLAPPING_EDITS", `[${group.relPath}] edits[${prev.editIndex}] (line ${prev.line}) overlaps edits[${curr.editIndex}] (line ${curr.line})`, {
            path: group.relPath, firstEditIndex: prev.editIndex, secondEditIndex: curr.editIndex, firstLine: prev.line, secondLine: curr.line
          })
        );
      }
    }
    if (fileFailed) continue;

    let updatedBody = sourceText;
    for (let i = sortedAsc.length - 1; i >= 0; i -= 1) {
      updatedBody = updatedBody.slice(0, sortedAsc[i].start) + sortedAsc[i].replacement + updatedBody.slice(sortedAsc[i].end);
    }
    if (normalizeCrlf && originalEol === "\r\n") updatedBody = updatedBody.replace(/\n/g, "\r\n");

    const nextUtf8 = (hasBom ? "\uFEFF" : "") + updatedBody;
    const nextBuf = Buffer.from(nextUtf8, "utf8");
    plans.push({
      absPath: group.absPath,
      relPath: group.relPath,
      editsApplied: spans.length,
      originalBuf,
      nextBuf,
      sha256Before,
      sha256After: hashBuffer(nextBuf),
      changed: !originalBuf.equals(nextBuf)
    });
  }

  // 全量校验汇总：单错保留原码与消息，多错一次报告全部出错位置便于单轮修复
  if (validationErrors.length === 1) {
    throw validationErrors[0];
  }
  if (validationErrors.length > 1) {
    const primary = validationErrors[0];
    const summaryLines = validationErrors.map((e, idx) => `${idx + 1}. [${e.code}] ${e.message}`).join("\n");
    throw new MultiEditError(
      primary.code,
      `${validationErrors.length} edit validation errors across batch (no files modified):\n${summaryLines}`,
      {
        ...primary.details,
        failureCount: validationErrors.length,
        failures: validationErrors.map((e) => ({ code: e.code, message: e.message, details: e.details }))
      }
    );
  }

  if (dryRun) return buildResultPayload(plans, true);

  const writeOpts = renameSyncImpl ? { renameSyncImpl } : undefined;
  const committed = [];
  try {
    for (let i = 0; i < plans.length; i += 1) {
      const plan = plans[i];
      if (typeof onBeforeWriteFile === "function") onBeforeWriteFile({ absPath: plan.absPath, relPath: plan.relPath, index: i });
      if (!plan.changed) continue;
      writeBufferAtomically(plan.absPath, plan.nextBuf, writeOpts);
      committed.push(plan);
    }
  } catch (err) {
    const rollbackErrors = [];
    for (let i = committed.length - 1; i >= 0; i -= 1) {
      try {
        writeBufferAtomically(committed[i].absPath, committed[i].originalBuf, writeOpts);
      } catch (rbErr) {
        rollbackErrors.push({ path: committed[i].relPath, error: rbErr instanceof Error ? rbErr.message : String(rbErr) });
      }
    }
    fail("ATOMIC_ROLLBACK", `Atomic write failed (${err instanceof Error ? err.message : String(err)}); rolled back ${committed.length} file(s)`, {
      committedCount: committed.length, rollbackErrors, cause: err instanceof Error ? err.message : String(err)
    });
  }

  if (staleGuard) {
    for (const plan of plans) staleGuard.recordRead(plan.absPath, resolvedCwd, { allowedRoots });
  }
  return buildResultPayload(plans, false);
}
