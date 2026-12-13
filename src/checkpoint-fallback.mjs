import fs from "node:fs";
import path from "node:path";
import {
  assertPathInsideProjectOrRuntime,
  listProjectRuntimeCandidateDirs,
  resolveProjectRuntimeDir
} from "#protocol/equaxis-paths";
import { assertSafePathSegments } from "#protocol/path-safety";
import { ShadowCheckpointError } from "#sandbox/shadow-checkpoint";
import { assertPathInside, assertSafeCheckpointId, checkpointEntries, listCheckpoints, restoreCheckpoint } from "#sandbox/workspace-guard";

export const DEFAULT_TRACE_DIR = ".equaxis/runtime";
export const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
const FALLBACK_EXCLUDED_DIRS = new Set([".git", "node_modules", "target", "dist", "build", ".next"]);

/** 扫描工作区常规文件列表并跳过超大文件与内部运行时目录。 */
export function collectWorkspaceFiles(rootDir, maxFileBytes = DEFAULT_MAX_FILE_BYTES) {
  const files = [];
  let skippedLargeFiles = 0;
  const walk = (dir, relBase) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // catch-ok: 跳过不可读目录，避免遍历中断
      return;
    }
    for (const entry of entries) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (
        FALLBACK_EXCLUDED_DIRS.has(entry.name) ||
        rel === ".pi/runtime" ||
        rel.startsWith(".pi/runtime/") ||
        rel === ".equaxis/runtime" ||
        rel.startsWith(".equaxis/runtime/")
      ) {
        continue;
      }
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) {
        try {
          if (fs.statSync(abs).size > maxFileBytes) skippedLargeFiles += 1;
          else files.push(abs);
        } catch {
          // catch-ok: 跳过 stat 失败的瞬态文件
        }
      }
    }
  };
  walk(rootDir, "");
  return { files, skippedLargeFiles };
}

/** 安全读取目标普通文件内容为 Buffer，不存在或读取异常时返回 null。 */
export function readBufferSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return fs.statSync(filePath).isFile() ? fs.readFileSync(filePath) : null;
  } catch {
    // catch-ok: 读取工作区对比文件失败时视作不存在
    return null;
  }
}

function splitLinesForDiff(buf) {
  if (!buf) return [];
  const text = buf.toString("utf8");
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * 基于公共前后缀裁剪 + LCS 生成真实行级编辑脚本（支持大文件自动降级防 O(N^2) 爆内存）。
 */
function computeLineDiffOps(beforeLines, afterLines) {
  let prefix = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) prefix += 1;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aMid = beforeLines.slice(prefix, beforeLines.length - suffix);
  const bMid = afterLines.slice(prefix, afterLines.length - suffix);
  const ops = [];
  for (let i = 0; i < prefix; i += 1) ops.push({ type: " ", text: beforeLines[i] });

  const m = aMid.length;
  const n = bMid.length;
  if (m === 0 && n === 0) {
    for (let i = beforeLines.length - suffix; i < beforeLines.length; i += 1) ops.push({ type: " ", text: beforeLines[i] });
    return ops;
  }

  // 控制 DP 表上限为 2500x2500（约 6M 格），超大变更段直接用首尾裁剪后的整段替换避免卡顿
  if (m * n <= 6_250_000) {
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      const row = dp[i];
      const nextRow = dp[i + 1];
      const ai = aMid[i];
      for (let j = n - 1; j >= 0; j -= 1) {
        row[j] = ai === bMid[j] ? nextRow[j + 1] + 1 : Math.max(nextRow[j], row[j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        ops.push({ type: " ", text: aMid[i] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: "-", text: aMid[i] });
        i += 1;
      } else {
        ops.push({ type: "+", text: bMid[j] });
        j += 1;
      }
    }
    while (i < m) ops.push({ type: "-", text: aMid[i++] });
    while (j < n) ops.push({ type: "+", text: bMid[j++] });
  } else {
    for (const line of aMid) ops.push({ type: "-", text: line });
    for (const line of bMid) ops.push({ type: "+", text: line });
  }

  for (let i = beforeLines.length - suffix; i < beforeLines.length; i += 1) ops.push({ type: " ", text: beforeLines[i] });
  return ops;
}

/** 将行级编辑脚本折叠为标准 3 行上下文 Unified Diff Hunks。 */
function formatUnifiedPatch(relPath, beforeExists, afterExists, ops, contextLines = 3) {
  const changeIndices = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i].type !== " ") changeIndices.push(i);
  }
  if (changeIndices.length === 0) return "";

  const ranges = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) prev.end = Math.max(prev.end, end);
    else ranges.push({ start, end });
  }

  // 预计算每个 op 对应的 1-based 旧/新行号
  const oldLineAt = new Array(ops.length);
  const newLineAt = new Array(ops.length);
  let oldLn = 1;
  let newLn = 1;
  for (let i = 0; i < ops.length; i += 1) {
    oldLineAt[i] = oldLn;
    newLineAt[i] = newLn;
    if (ops[i].type !== "+") oldLn += 1;
    if (ops[i].type !== "-") newLn += 1;
  }

  const out = [
    `--- ${beforeExists ? `a/${relPath}` : "/dev/null"}`,
    `+++ ${afterExists ? `b/${relPath}` : "/dev/null"}`
  ];
  for (const r of ranges) {
    let oldCount = 0;
    let newCount = 0;
    const body = [];
    for (let i = r.start; i <= r.end; i += 1) {
      const op = ops[i];
      if (op.type !== "+") oldCount += 1;
      if (op.type !== "-") newCount += 1;
      body.push(`${op.type}${op.text}`);
    }
    const oldStart = oldCount === 0 ? Math.max(0, oldLineAt[r.start] - 1) : oldLineAt[r.start];
    const newStart = newCount === 0 ? Math.max(0, newLineAt[r.start] - 1) : newLineAt[r.start];
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
  }
  return out.join("\n") + "\n";
}

/** 对比前后两份文件内容 Buffer 并生成真实 3 行上下文 Unified Diff 与精确增删行数。 */
export function diffBuffersSimple(relPath, beforeBuf, afterBuf) {
  if (!beforeBuf && !afterBuf) return null;
  if (beforeBuf?.includes(0) || afterBuf?.includes(0)) {
    const changed = Boolean(beforeBuf) !== Boolean(afterBuf) || (beforeBuf && afterBuf && !beforeBuf.equals(afterBuf));
    const status = beforeBuf ? (afterBuf ? "modified" : "deleted") : "added";
    return changed ? { file: { path: relPath, status, added: 0, removed: 0, binary: true }, patch: "" } : null;
  }
  const beforeLines = splitLinesForDiff(beforeBuf);
  const afterLines = splitLinesForDiff(afterBuf);
  if (beforeBuf && afterBuf && beforeLines.length === afterLines.length && beforeLines.every((l, i) => l === afterLines[i])) {
    return null;
  }
  const status = !beforeBuf ? "added" : !afterBuf ? "deleted" : "modified";
  const ops = computeLineDiffOps(beforeLines, afterLines);
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.type === "+") added += 1;
    else if (op.type === "-") removed += 1;
  }
  const patch = formatUnifiedPatch(relPath, Boolean(beforeBuf), Boolean(afterBuf), ops, 3);
  return { file: { path: relPath, status, added, removed, binary: false }, patch };
}

/** 计算 workspace-guard 降级快照目录与 meta.json 路径。 */
export function getFallbackMetaPath(cwd, id, traceDir = DEFAULT_TRACE_DIR) {
  const safeId = assertSafeCheckpointId(id);
  const resolvedRoot = path.resolve(cwd ?? process.cwd());
  if (typeof traceDir === "string" && traceDir.trim()) {
    assertSafePathSegments(traceDir, { allowEmpty: false, allowAbsolute: true });
  }
  const targetBase = resolveProjectRuntimeDir(resolvedRoot, {
    rawDir: traceDir,
    defaultSubdir: "checkpoints"
  });
  const { absPath: baseDir } = assertPathInsideProjectOrRuntime(targetBase, resolvedRoot, {
    baseDirForRelative: resolvedRoot
  });
  const { absPath: chkDir } = assertPathInside(safeId, baseDir);
  return { chkDir, metaPath: path.join(chkDir, "meta.json") };
}

/** 判断指定 ID 是否存在对应的 workspace-guard 降级快照（兼容工作区遗留目录）。 */
export function hasFallbackCheckpoint(cwd, id, traceDir = DEFAULT_TRACE_DIR) {
  if (typeof id !== "string" || !id.trim()) return false;
  try {
    const safeId = assertSafeCheckpointId(id.trim());
    const resolvedRoot = path.resolve(cwd ?? process.cwd());
    for (const baseDir of listProjectRuntimeCandidateDirs(resolvedRoot, {
      rawDir: traceDir,
      defaultSubdir: "checkpoints"
    })) {
      const { absPath: chkDir } = assertPathInsideProjectOrRuntime(
        path.join(baseDir, safeId),
        resolvedRoot,
        { baseDirForRelative: resolvedRoot }
      );
      if (fs.existsSync(path.join(chkDir, "meta.json"))) return true;
    }
    return false;
  } catch {
    // catch-ok: 非法或越界 ID 视为不存在对应的 workspace-guard 快照
    return false;
  }
}

/** 读取并解析 workspace-guard 降级快照元数据（兼容工作区遗留目录）。 */
export function loadFallbackMeta(cwd, id, traceDir = DEFAULT_TRACE_DIR) {
  const safeId = assertSafeCheckpointId(id);
  const resolvedRoot = path.resolve(cwd ?? process.cwd());
  for (const baseDir of listProjectRuntimeCandidateDirs(resolvedRoot, {
    rawDir: traceDir,
    defaultSubdir: "checkpoints"
  })) {
    const { absPath: chkDir } = assertPathInsideProjectOrRuntime(
      path.join(baseDir, safeId),
      resolvedRoot,
      { baseDirForRelative: resolvedRoot }
    );
    const metaPath = path.join(chkDir, "meta.json");
    if (fs.existsSync(metaPath)) {
      return { chkDir, meta: JSON.parse(fs.readFileSync(metaPath, "utf8")) };
    }
  }
  throw new ShadowCheckpointError("RPC_ERROR", `Checkpoint not found: ${id}`);
}

/** 将 workspace-guard 降级快照列表格式化为统一响应结构。 */
export function listFallbackCheckpointsFormatted({ cwd, traceDir, limit = 25, start = performance.now() }) {
  const checkpoints = listCheckpoints({ projectRoot: cwd, traceDir, limit }).map((item) => ({
    id: item.id,
    commit: item.id,
    label: item.reason || item.summary || item.id,
    createdAt: item.createdAt,
    fileCount: item.files?.length ?? 0,
    changedCount: item.files?.length ?? 0,
    skippedLargeFiles: 0
  }));
  return {
    backend: "workspace-guard",
    shadowDir: null,
    elapsedMs: Number((performance.now() - start).toFixed(2)),
    checkpoints
  };
}

/** 计算 workspace-guard 降级快照与工作区或目标快照之间的差异。 */
export function diffFallbackCheckpoint({ cwd, traceDir, fromId, toId, maxDiffBytes, start }) {
  if (typeof fromId !== "string" || !fromId.trim()) {
    throw new ShadowCheckpointError("INVALID_PARAMS", 'Invalid "from": non-empty string is required');
  }
  const fromSnap = loadFallbackMeta(cwd, fromId.trim(), traceDir);
  const toSnap = toId ? loadFallbackMeta(cwd, String(toId).trim(), traceDir) : null;
  const toByPath = new Map((toSnap?.meta.files ?? []).map((item) => [item.relPath, item]));
  const files = [];
  let added = 0;
  let removed = 0;
  let unifiedDiff = "";
  let truncated = false;
  const entries = toSnap ? fromSnap.meta.files ?? [] : checkpointEntries({ projectRoot: cwd, ...fromSnap });
  for (const entry of entries) {
    const beforeBuf =
      entry.existed && entry.backupRel
        ? readBufferSafe(assertPathInside(entry.backupRel, fromSnap.chkDir).absPath)
        : null;
    const toEntry = toByPath.get(entry.relPath);
    const afterBuf = toSnap
      ? (toEntry?.existed && toEntry?.backupRel
          ? readBufferSafe(assertPathInside(toEntry.backupRel, toSnap.chkDir).absPath)
          : null)
      : readBufferSafe(assertPathInside(entry.relPath, cwd).absPath);
    const diffed = diffBuffersSimple(entry.relPath, beforeBuf, afterBuf);
    if (!diffed) continue;
    files.push(diffed.file);
    added += diffed.file.added;
    removed += diffed.file.removed;
    if (!truncated && diffed.patch) {
      const next = unifiedDiff + diffed.patch;
      if (Buffer.byteLength(next, "utf8") <= maxDiffBytes) unifiedDiff = next;
      else truncated = true;
    }
  }
  return {
    backend: "workspace-guard",
    from: fromSnap.meta.id,
    to: toSnap ? toSnap.meta.id : null,
    files,
    added,
    removed,
    unifiedDiff,
    truncated,
    shadowDir: null,
    elapsedMs: Number((performance.now() - start).toFixed(2))
  };
}

/** 恢复或预览恢复指定 workspace-guard 降级快照。 */
export function restoreFallbackCheckpoint({ cwd, traceDir, targetId, dryRun, previewHash, start }) {
  if (typeof targetId !== "string" || !targetId.trim()) {
    throw new ShadowCheckpointError("INVALID_PARAMS", 'Invalid "id": non-empty string is required');
  }
  const cleanId = targetId.trim();
  const restoredFiles = [];
  const deletedFiles = [];
  const result = restoreCheckpoint({ projectRoot: cwd, id: cleanId, traceDir, dryRun, previewHash });
  for (const item of result.restored) {
    if (item.action === "deleted") deletedFiles.push(item.relPath);
    else restoredFiles.push(item.relPath);
  }
  return {
    ok: true,
    backend: "workspace-guard",
    id: cleanId,
    commit: cleanId,
    dryRun,
    restoredFiles,
    deletedFiles,
    retainedFiles: result.retained,
    previewHash: result.previewHash,
    restoredCount: restoredFiles.length,
    deletedCount: deletedFiles.length,
    skippedLargeFiles: 0,
    shadowDir: null,
    elapsedMs: Number((performance.now() - start).toFixed(2))
  };
}
