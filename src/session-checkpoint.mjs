import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { redactSecretText } from "#protocol/secrets";
import {
  assertPathInside,
  checkpointIdFor,
  createCheckpoint,
  confirmCheckpointMutation,
  hashFileBytes,
  hashText,
  listCheckpoints,
  pruneCheckpoints,
  readIsolatedBackup,
  renameSyncWithRetry,
  verifyCheckpointIdentity
} from "#sandbox/workspace-guard";
import { matchesProtectedPath } from "./policy/path-protection.mjs";
import { diffBuffersSimple } from "./checkpoint-fallback.mjs";

const DEFAULT_UNDO_CHECKPOINT_KEEP = 100;
const refuse = (code, extra = {}) => ({ ok: false, code, ...extra });
const defaults = [".git", ".env", "*.key", "*.pem", "node_modules", ".pi/runtime", ".equaxis/runtime"];

function relPathKey(relPath, platform = process.platform) {
  const norm = String(relPath ?? "").replaceAll("\\", "/");
  return platform === "win32" ? norm.toLowerCase() : norm;
}

function findPostWriteEntry(postWriteFiles, relPath, platform = process.platform) {
  if (!postWriteFiles || typeof postWriteFiles !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(postWriteFiles, relPath)) return postWriteFiles[relPath];
  if (platform === "win32") {
    const targetKey = relPathKey(relPath, platform);
    for (const [k, v] of Object.entries(postWriteFiles)) {
      if (relPathKey(k, platform) === targetKey) return v;
    }
  }
  return undefined;
}

function hashBuffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function uniqueUndoAuditId(sessionId) {
  const sessTag = sessionId
    ? createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 8)
    : "session";
  return checkpointIdFor(`undo_${sessTag}_${Date.now()}_${randomUUID().slice(0, 8)}`);
}

function pruneCheckpointsBestEffort(projectRoot, traceDir, keepOpt) {
  const keep = Number.isInteger(keepOpt) && keepOpt > 0 ? keepOpt : DEFAULT_UNDO_CHECKPOINT_KEEP;
  try {
    pruneCheckpoints({ projectRoot, traceDir, keep });
  } catch {
    // catch-ok: best-effort checkpoint pruning must not fail completed undo
  }
}

export function safeMutationTarget(root, file, protectPaths = []) {
  if (!file || file.split(/[\\/]/).includes("..")) throw new Error("Unsafe path");
  const target = assertPathInside(file, root);
  if (matchesProtectedPath(target.relPath, [...defaults, ...(protectPaths ?? [])])) throw new Error("Protected path");
  let cursor = path.resolve(root);
  for (const part of target.relPath.split(/[\\/]/)) {
    cursor = path.join(cursor, part);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() || (stat && !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) {
      throw new Error("Linked or special paths cannot be restored");
    }
  }
  return target;
}

function history(opts) {
  const { projectRoot, path: file, sessionId, protectPaths, platform = process.platform } = opts;
  const filter = file && safeMutationTarget(projectRoot, file, protectPaths).relPath;
  const filterKey = filter ? relPathKey(filter, platform) : null;
  const byFile = new Map();
  if (!sessionId) return byFile;
  for (const meta of listCheckpoints({ ...opts, limit: Infinity, isolatedOnly: true })) {
    if (
      meta.sessionId !== sessionId ||
      meta.scope === "workspace" ||
      !["write", "edit", "multi_edit", "ast_rename", "checkpoint_undo"].includes(meta.toolName)
    ) {
      continue;
    }
    for (const entry of meta.files ?? []) {
      const { relPath } = entry;
      const key = relPathKey(relPath, platform);
      if (filterKey && filterKey !== key) continue;
      const post = findPostWriteEntry(meta.postWriteFiles, relPath, platform);
      if (!post || (!post.afterHash && post.deleted !== true)) continue;
      if (!filter) {
        try {
          safeMutationTarget(projectRoot, relPath, protectPaths);
        } catch {
          continue; // catch-ok: protected files are never included in a bulk report.
        }
      } else if (relPath !== filter) {
        safeMutationTarget(projectRoot, relPath, protectPaths);
      }
      if (!byFile.has(key)) byFile.set(key, { relPath, rows: [] });
      byFile.get(key).rows.push({ meta, entry, post });
    }
  }
  return byFile;
}

function describe(root, rel, rows) {
  const file = path.resolve(root, rel);
  const currentHash = fs.existsSync(file) ? hashFileBytes(file) : null;
  const latestPost = rows[0].post;
  const latestAfterHash = latestPost.deleted ? null : latestPost.afterHash;
  return {
    path: rel,
    baselineCheckpointId: rows.at(-1).meta.id,
    latestCheckpointId: rows[0].meta.id,
    beforeHash: rows.at(-1).entry.beforeHash ?? null,
    latestAfterHash,
    userEditedAfterAgent: latestAfterHash !== currentHash
  };
}

export function listSessionEditedFiles(opts) {
  return [...history({ ...opts, path: undefined }).values()].map(({ relPath, rows }) =>
    describe(opts.projectRoot, relPath, rows)
  );
}

function select(rows, id, last) {
  return id ? rows.find((r) => r.meta.id === id) : last ? rows[0] : rows.at(-1);
}

function interrupted(rows, target) {
  return rows.slice(0, rows.indexOf(target)).some(({ entry }, i) => {
    const prevPost = rows[i + 1].post;
    const expected = prevPost.deleted ? null : prevPost.afterHash;
    return (entry.beforeHash ?? null) !== expected;
  });
}

export function diffSessionCheckpoint(opts) {
  const files = [];
  let unifiedDiff = "";
  let truncated = false;
  let totalAdded = 0;
  let totalRemoved = 0;
  const summaryOnly = Boolean(opts.summaryOnly);
  const limit = Math.min(65536, Math.max(1, Number(opts.maxDiffBytes ?? 65536)));

  for (const { relPath: rel, rows } of history(opts).values()) {
    const target = select(rows, opts.checkpointId, opts.scope === "last");
    if (!target) continue;
    const info = describe(opts.projectRoot, rel, rows);
    files.push(info);
    if (info.userEditedAfterAgent || interrupted(rows, target)) {
      info.conflict = "USER_MODIFICATION_CONFLICT";
      continue;
    }
    const before = readIsolatedBackup(opts.projectRoot, target.meta, target.entry, opts.traceDir);
    const absFile = path.resolve(opts.projectRoot, rel);
    const after = fs.existsSync(absFile) ? fs.readFileSync(absFile) : null;
    const diff = diffBuffersSimple(rel, before, after);
    if (!diff) {
      info.status = "unchanged";
      info.added = 0;
      info.removed = 0;
      continue;
    }
    info.status = diff.file.status;
    info.added = diff.file.added;
    info.removed = diff.file.removed;
    info.binary = diff.file.binary;
    totalAdded += diff.file.added;
    totalRemoved += diff.file.removed;
    if (!summaryOnly && diff.patch) {
      const patch = redactSecretText(diff.patch, { mode: "full" });
      if (Buffer.byteLength(unifiedDiff + patch) > limit) truncated = true;
      else unifiedDiff += patch;
    }
  }

  return files.length || (!opts.path && !opts.checkpointId)
    ? { ok: true, files, added: totalAdded, removed: totalRemoved, unifiedDiff, truncated, ...(summaryOnly ? { summaryOnly: true } : {}) }
    : refuse("NOT_MODIFIED_IN_SESSION");
}

function planSingleUndo({ projectRoot, traceDir, sessionId, protectPaths, targetOpt, checkpointId, file, allHistory, platform = process.platform }) {
  const { relPath } = safeMutationTarget(projectRoot, file, protectPaths);
  const historyBucket = allHistory.get(relPathKey(relPath, platform));
  const rows = historyBucket?.rows;
  const target = rows && select(rows, checkpointId, targetOpt !== "session_baseline");
  if (!target) return { ok: false, code: "NOT_MODIFIED_IN_SESSION", path: relPath };
  // 大小写不敏感平台（如传入 platform: "win32"）在区分大小写宿主机上必须使用历史记录中的规范路径落盘与校验
  const canonicalRel = historyBucket.relPath;
  const { absPath: canonicalAbs } = safeMutationTarget(projectRoot, canonicalRel, protectPaths);
  const latest = rows[0];
  const expectedAfterHash = latest.post.deleted ? null : latest.post.afterHash;
  const matches = () => {
    safeMutationTarget(projectRoot, canonicalRel, protectPaths);
    if (expectedAfterHash === null) {
      return !fs.existsSync(canonicalAbs);
    }
    return (
      fs.existsSync(canonicalAbs) &&
      hashFileBytes(canonicalAbs) === expectedAfterHash &&
      (target.entry.existed || verifyCheckpointIdentity(projectRoot, latest.meta, canonicalRel))
    );
  };
  if (interrupted(rows, target) || !matches()) {
    return { ok: false, code: "USER_MODIFICATION_CONFLICT", path: canonicalRel };
  }
  const bytes = readIsolatedBackup(projectRoot, target.meta, target.entry, traceDir);
  const action = bytes ? "restore" : "delete";
  const hash = hashText(
    JSON.stringify([sessionId, target.meta.id, canonicalRel, action, expectedAfterHash, target.entry.beforeHash ?? null])
  );
  return {
    ok: true,
    absPath: canonicalAbs,
    relPath: canonicalRel,
    rows,
    target,
    latest,
    expectedAfterHash,
    matches,
    bytes,
    action,
    checkpointId: target.meta.id,
    previewHash: hash
  };
}

function writeTempAtomic(absPath, bytes) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const mode = fs.existsSync(absPath) ? fs.statSync(absPath).mode & 0o777 : 0o644;
  const tmp = absPath + "." + randomUUID() + ".tmp";
  fs.writeFileSync(tmp, bytes, { flag: "wx", mode });
  try {
    renameSyncWithRetry(tmp, absPath);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // catch-ok: best-effort cleanup of temp undo file
    }
  }
}

/**
 * 批量原子撤销多个文件或整批 checkpointId 改动：
 * Phase 1 全量安全与冲突预检 + 统一 previewHash；Phase 2 逐文件落盘并在异常时反向回滚已改动文件。
 */
export function undoSessionBatch(opts) {
  const {
    projectRoot,
    traceDir,
    sessionId,
    previewHash,
    dryRun,
    protectPaths,
    checkpointId,
    target: targetOpt,
    platform = process.platform,
    onBeforeWriteFile,
    onBeforeRollbackFile
  } = opts;
  const allHistory = history({ ...opts, path: undefined });

  let rawPaths = [];
  if (Array.isArray(opts.paths) && opts.paths.length > 0) {
    rawPaths = opts.paths;
  } else if (typeof opts.path === "string" && opts.path.trim()) {
    rawPaths = [opts.path.trim()];
  } else if (checkpointId) {
    for (const { relPath, rows } of allHistory.values()) {
      if (rows.some((r) => r.meta.id === checkpointId)) rawPaths.push(relPath);
    }
  }
  if (rawPaths.length === 0) return refuse("NOT_MODIFIED_IN_SESSION");

  const plans = [];
  const seen = new Set();
  for (const raw of rawPaths) {
    const plan = planSingleUndo({
      projectRoot,
      traceDir,
      sessionId,
      protectPaths,
      targetOpt,
      checkpointId,
      file: raw,
      allHistory,
      platform
    });
    if (!plan.ok) return refuse(plan.code, { path: plan.path });
    const dedupKey = relPathKey(plan.relPath, platform);
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    plans.push(plan);
  }

  const batchPreviewHash =
    plans.length === 1
      ? plans[0].previewHash
      : hashText(JSON.stringify(plans.map((p) => p.previewHash)));
  const summaryFiles = plans.map((p) => ({ path: p.relPath, action: p.action, checkpointId: p.checkpointId }));

  if (previewHash !== undefined && previewHash !== batchPreviewHash) {
    return refuse("PREVIEW_MISMATCH");
  }
  if (dryRun) {
    return { ok: true, dryRun: true, batch: true, files: summaryFiles, previewHash: batchPreviewHash };
  }

  const audit = createCheckpoint({
    projectRoot,
    traceDir,
    id: uniqueUndoAuditId(sessionId),
    files: plans.map((p) => p.relPath),
    sessionId,
    reason: `agent-undo batch (${plans.length} files)`,
    toolName: "checkpoint_undo",
    toolCallId: opts.toolCallId
  });

  // 写前再核对审计快照与预期 hash 一致
  for (const plan of plans) {
    const planKey = relPathKey(plan.relPath, platform);
    const auditEntry = audit.files.find((f) => relPathKey(f.relPath, platform) === planKey);
    if ((auditEntry?.beforeHash ?? null) !== plan.expectedAfterHash) {
      return refuse("USER_MODIFICATION_CONFLICT", { path: plan.relPath });
    }
  }

  const originals = plans.map((p) => ({
    plan: p,
    existed: fs.existsSync(p.absPath),
    buf: fs.existsSync(p.absPath) ? fs.readFileSync(p.absPath) : null
  }));
  const committed = [];

  try {
    for (let i = 0; i < originals.length; i += 1) {
      const orig = originals[i];
      const { plan } = orig;
      if (typeof onBeforeWriteFile === "function") {
        onBeforeWriteFile({ absPath: plan.absPath, relPath: plan.relPath, index: i, action: plan.action });
      }
      if (!plan.matches()) {
        throw Object.assign(new Error(`USER_MODIFICATION_CONFLICT: ${plan.relPath}`), { code: "USER_MODIFICATION_CONFLICT", path: plan.relPath });
      }
      if (plan.bytes) {
        writeTempAtomic(plan.absPath, plan.bytes);
      } else if (fs.existsSync(plan.absPath)) {
        fs.unlinkSync(plan.absPath);
      }
      committed.push(orig);
    }
  } catch (err) {
    const rollbackErrors = [];
    for (let i = committed.length - 1; i >= 0; i -= 1) {
      const orig = committed[i];
      try {
        if (typeof onBeforeRollbackFile === "function") {
          onBeforeRollbackFile({ absPath: orig.plan.absPath, relPath: orig.plan.relPath, index: i });
        }
        if (orig.existed && orig.buf) writeTempAtomic(orig.plan.absPath, orig.buf);
        else if (!orig.existed && fs.existsSync(orig.plan.absPath)) fs.unlinkSync(orig.plan.absPath);
      } catch (rbErr) {
        rollbackErrors.push({
          path: orig.plan.relPath,
          error: rbErr instanceof Error ? rbErr.message : String(rbErr)
        });
      }
    }
    if (rollbackErrors.length > 0) {
      const detail = rollbackErrors.map((item) => `${item.path}: ${item.error}`).join("; ");
      const primaryMsg = err instanceof Error ? err.message : String(err);
      throw Object.assign(
        new Error(
          `Undo batch rollback incomplete after "${primaryMsg}"; failed to restore ${rollbackErrors.length} file(s): ${detail}`
        ),
        { code: "UNDO_ROLLBACK_FAILED", rollbackErrors, cause: err }
      );
    }
    if (err?.code === "USER_MODIFICATION_CONFLICT") {
      return refuse("USER_MODIFICATION_CONFLICT", { path: err.path });
    }
    throw err;
  }

  const expectedFiles = Object.create(null);
  for (const plan of plans) {
    if (plan.bytes) {
      expectedFiles[plan.relPath] = {
        expectedHash: plan.target.entry.beforeHash ?? hashBuffer(plan.bytes),
        expectedSize: plan.bytes.length
      };
    }
  }
  const singleRestored = plans.length === 1 && plans[0].bytes ? expectedFiles[plans[0].relPath] : null;
  confirmCheckpointMutation({
    projectRoot,
    traceDir,
    meta: audit,
    allowDeleted: true,
    expectedFiles,
    ...(singleRestored ?? {})
  });
  pruneCheckpointsBestEffort(projectRoot, traceDir, opts.keepCheckpoints);
  return { ok: true, batch: true, files: summaryFiles, previewHash: batchPreviewHash, auditId: audit.id };
}

export function undoSessionFile(opts) {
  if ((Array.isArray(opts.paths) && opts.paths.length > 0) || (!opts.path && opts.checkpointId)) {
    return undoSessionBatch(opts);
  }
  const { projectRoot, traceDir, sessionId, previewHash, dryRun, platform = process.platform } = opts;
  const allHistory = history(opts);
  const plan = planSingleUndo({
    projectRoot,
    traceDir,
    sessionId,
    protectPaths: opts.protectPaths,
    targetOpt: opts.target,
    checkpointId: opts.checkpointId,
    file: opts.path,
    allHistory,
    platform
  });
  if (!plan.ok) return refuse(plan.code);

  const result = {
    ok: true,
    action: plan.action,
    path: plan.relPath,
    checkpointId: plan.checkpointId,
    previewHash: plan.previewHash
  };
  if (previewHash !== undefined && previewHash !== plan.previewHash) return refuse("PREVIEW_MISMATCH");
  if (dryRun) return { ...result, dryRun: true };

  const audit = createCheckpoint({
    projectRoot,
    traceDir,
    id: uniqueUndoAuditId(sessionId),
    files: [plan.relPath],
    sessionId,
    reason: "agent-undo " + plan.relPath,
    toolName: "checkpoint_undo",
    toolCallId: opts.toolCallId
  });
  if ((audit.files[0]?.beforeHash ?? null) !== plan.expectedAfterHash) return refuse("USER_MODIFICATION_CONFLICT");

  if (plan.bytes) {
    if (!plan.matches()) return refuse("USER_MODIFICATION_CONFLICT");
    writeTempAtomic(plan.absPath, plan.bytes);
    confirmCheckpointMutation({
      projectRoot,
      traceDir,
      meta: audit,
      expectedHash: plan.target.entry.beforeHash ?? hashBuffer(plan.bytes),
      expectedSize: plan.bytes.length
    });
  } else {
    if (!plan.matches()) return refuse("USER_MODIFICATION_CONFLICT");
    fs.unlinkSync(plan.absPath);
    // 记录已确认删除态，避免后续 checkpoint_diff / 再次检查会话历史时误报状态异常
    confirmCheckpointMutation({ projectRoot, traceDir, meta: audit, allowDeleted: true });
  }
  pruneCheckpointsBestEffort(projectRoot, traceDir, opts.keepCheckpoints);
  return { ...result, auditId: audit.id };
}
