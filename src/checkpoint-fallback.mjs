import fs from "node:fs";
import path from "node:path";
import {
  assertPathInsideProjectOrRuntime,
  listProjectRuntimeCandidateDirs,
  resolveProjectRuntimeDir
} from "#protocol/equaxis-paths";
import { assertSafePathSegments } from "#protocol/path-safety";
import { ShadowCheckpointError } from "#sandbox/shadow-checkpoint";
import { assertPathInside, assertSafeCheckpointId, listCheckpoints, restoreCheckpoint } from "#sandbox/workspace-guard";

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

/** 对比前后两份文件内容 Buffer 并生成简化统一 Diff 摘要。 */
export function diffBuffersSimple(relPath, beforeBuf, afterBuf) {
  if (!beforeBuf && !afterBuf) return null;
  if (beforeBuf?.includes(0) || afterBuf?.includes(0)) {
    const changed = Boolean(beforeBuf) !== Boolean(afterBuf) || (beforeBuf && afterBuf && !beforeBuf.equals(afterBuf));
    const status = beforeBuf ? (afterBuf ? "modified" : "deleted") : "added";
    return changed ? { file: { path: relPath, status, added: 0, removed: 0, binary: true }, patch: "" } : null;
  }
  const beforeLines = beforeBuf ? beforeBuf.toString("utf8").split(/\r?\n/) : [];
  const afterLines = afterBuf ? afterBuf.toString("utf8").split(/\r?\n/) : [];
  if (beforeBuf && afterBuf && beforeLines.join("\n") === afterLines.join("\n")) return null;
  const status = !beforeBuf ? "added" : !afterBuf ? "deleted" : "modified";
  const added = !beforeBuf ? afterLines.length : !afterBuf ? 0 : Math.max(0, afterLines.length - beforeLines.length) + 1;
  const removed = !afterBuf ? beforeLines.length : !beforeBuf ? 0 : Math.max(0, beforeLines.length - afterLines.length) + 1;
  const patch = [
    `--- ${beforeBuf ? `a/${relPath}` : "/dev/null"}`, `+++ ${afterBuf ? `b/${relPath}` : "/dev/null"}`,
    `@@ -1,${beforeLines.length} +1,${afterLines.length} @@`,
    ...beforeLines.map((l) => `-${l}`), ...afterLines.map((l) => `+${l}`)
  ].join("\n") + "\n";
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
  for (const entry of fromSnap.meta.files ?? []) {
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
export function restoreFallbackCheckpoint({ cwd, traceDir, targetId, dryRun, start }) {
  if (typeof targetId !== "string" || !targetId.trim()) {
    throw new ShadowCheckpointError("INVALID_PARAMS", 'Invalid "id": non-empty string is required');
  }
  const cleanId = targetId.trim();
  const restoredFiles = [];
  const deletedFiles = [];
  if (dryRun) {
    const { chkDir, meta } = loadFallbackMeta(cwd, cleanId, traceDir);
    for (const entry of meta.files ?? []) {
      const { absPath, relPath } = assertPathInside(entry.relPath, cwd);
      if (entry.existed && entry.backupRel) {
        const backupBuf = readBufferSafe(assertPathInside(entry.backupRel, chkDir).absPath);
        const liveBuf = readBufferSafe(absPath);
        if (!liveBuf || (backupBuf && !backupBuf.equals(liveBuf))) restoredFiles.push(relPath);
      } else if (!entry.existed) {
        let targetStat = null;
        try {
          targetStat = fs.lstatSync(absPath);
        } catch (err) {
          if (err?.code !== "ENOENT") throw err;
        }
        if (targetStat) {
          deletedFiles.push(relPath);
        }
      }
    }
  } else {
    for (const item of restoreCheckpoint({ projectRoot: cwd, id: cleanId, traceDir }).restored ?? []) {
      if (item.action === "deleted") deletedFiles.push(item.relPath);
      else restoredFiles.push(item.relPath);
    }
  }
  return {
    ok: true,
    backend: "workspace-guard",
    id: cleanId,
    commit: cleanId,
    dryRun,
    restoredFiles,
    deletedFiles,
    restoredCount: restoredFiles.length,
    deletedCount: deletedFiles.length,
    skippedLargeFiles: 0,
    shadowDir: null,
    elapsedMs: Number((performance.now() - start).toFixed(2))
  };
}
