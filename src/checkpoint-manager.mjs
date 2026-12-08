import fs from "node:fs";
import path from "node:path";
import { spawnTracked } from "#sandbox/process-tree";
import {
  ShadowCheckpointError,
  createShadowCheckpoint,
  diffShadowCheckpoint,
  isShadowCheckpointAvailable,
  listShadowCheckpoints,
  restoreShadowCheckpoint
} from "#sandbox/shadow-checkpoint";
import { assertPathInside, checkpointIdFor, createCheckpoint, listCheckpoints, restoreCheckpoint } from "#sandbox/workspace-guard";

export const SHADOW_GC_INTERVAL = 50;
const DEFAULT_TRACE_DIR = ".pi/runtime";
const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_DIFF_BYTES = 1024 * 1024;
const FALLBACK_EXCLUDED_DIRS = new Set([".git", "node_modules", "target", "dist", "build", ".next"]);
const snapshotCountByRepo = new Map();

/** 重置内存快照计数器（仅供单元测试验证 GC 触发门控）。 */
export function resetCheckpointGcCounters() {
  snapshotCountByRepo.clear();
}

function resolveWorkspaceCwd(rawCwd) {
  if (typeof rawCwd !== "string" || !rawCwd.trim() || rawCwd.includes("\0")) {
    throw new ShadowCheckpointError("INVALID_PARAMS", 'Invalid "cwd": non-empty string is required');
  }
  return path.resolve(rawCwd);
}

function pickDefined(source, keys) {
  const out = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

function isValidShadowGitDir(shadowDir) {
  if (typeof shadowDir !== "string" || !shadowDir.trim()) return false;
  try {
    return fs.existsSync(shadowDir) && fs.statSync(shadowDir).isDirectory() &&
      fs.existsSync(path.join(shadowDir, "HEAD")) && fs.existsSync(path.join(shadowDir, "objects"));
  } catch {
    // catch-ok: 读取 shadowDir 状态失败时安全视作非合法 Git 仓库
    return false;
  }
}

/** 每累计 50 次快照后异步执行 `git gc --auto --prune=7.days.ago`，绝不阻塞主链路。 */
function maybeScheduleShadowGc(shadowDir, cwd, runtimeOpts = {}) {
  if (runtimeOpts.disableAutoGc === true || typeof shadowDir !== "string" || !shadowDir.trim()) return false;
  const gcEvery = Number.isInteger(runtimeOpts.gcEvery) && runtimeOpts.gcEvery > 0 ? runtimeOpts.gcEvery : SHADOW_GC_INTERVAL;
  const key = path.resolve(shadowDir);
  const nextCount = (snapshotCountByRepo.get(key) ?? 0) + 1;
  snapshotCountByRepo.set(key, nextCount);
  if (nextCount % gcEvery !== 0 || !isValidShadowGitDir(key)) return false;
  try {
    const child = spawnTracked({
      command: runtimeOpts.gitCommand || "git",
      args: ["--git-dir", key, "gc", "--auto", "--prune=7.days.ago"],
      options: { cwd, windowsHide: true, stdio: "ignore" },
      label: "shadow-checkpoint-gc",
      ...(typeof runtimeOpts.gcSpawnImpl === "function" ? { spawnImpl: runtimeOpts.gcSpawnImpl } : {})
    });
    child?.on?.("error", () => {
      // catch-ok: 后台异步 git gc 子进程异常不影响主快照链路
    });
    child?.unref?.();
    return true;
  } catch {
    // catch-ok: 后台异步 git gc 启动失败时静默降级
    return false;
  }
}

async function invokeNativeClientMethod(nc, method, params) {
  const fn = {
    "checkpoint.snapshot": nc.checkpointSnapshot,
    "checkpoint.list": nc.checkpointList,
    "checkpoint.diff": nc.checkpointDiff,
    "checkpoint.restore": nc.checkpointRestore
  }[method];
  if (typeof fn === "function") return await fn.call(nc, params);
  if (typeof nc.request === "function") return await nc.request(method, params);
  throw new ShadowCheckpointError("NATIVE_UNAVAILABLE", "NativeClient does not support checkpoint RPC");
}

function resolveShadowRuntime(runtimeOpts = {}) {
  if (runtimeOpts.forceFallback === true) return { available: false, runtime: runtimeOpts };
  const nc = runtimeOpts.nativeClient;
  if (!nc) return { available: isShadowCheckpointAvailable(runtimeOpts), runtime: runtimeOpts };
  const hasResolutionFn = typeof nc.getBinaryResolution === "function";
  const resolution = hasResolutionFn ? nc.getBinaryResolution() : null;
  const isRunning = typeof nc.isRunning === "function" ? nc.isRunning() : false;
  const hasMock = !hasResolutionFn &&
    ["checkpointSnapshot", "checkpointList", "checkpointDiff", "checkpointRestore", "request"].some((k) => typeof nc[k] === "function");
  if (resolution?.path || isRunning || hasMock) {
    return { available: true, runtime: { ...runtimeOpts, rpcImpl: (m, p) => invokeNativeClientMethod(nc, m, p) } };
  }
  return { available: false, runtime: runtimeOpts };
}

function isNativeUnavailableError(err) {
  if (err instanceof ShadowCheckpointError && err.code === "NATIVE_UNAVAILABLE") return true;
  return /equaxis-native binary not found|equaxis-native.*unavailable/i.test(String(err?.message ?? err ?? ""));
}

async function runWithShadowFallback(runtimeOpts, shadowTask, fallbackTask) {
  const { available, runtime } = resolveShadowRuntime(runtimeOpts);
  if (!available) return await fallbackTask();
  try {
    return await shadowTask(runtime);
  } catch (err) {
    if (isNativeUnavailableError(err)) return await fallbackTask();
    throw err;
  }
}

function collectWorkspaceFiles(rootDir, maxFileBytes = DEFAULT_MAX_FILE_BYTES) {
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
      if (FALLBACK_EXCLUDED_DIRS.has(entry.name) || rel === ".pi/runtime" || rel.startsWith(".pi/runtime/")) continue;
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

function readBufferSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return fs.statSync(filePath).isFile() ? fs.readFileSync(filePath) : null;
  } catch {
    // catch-ok: 读取工作区对比文件失败时视作不存在
    return null;
  }
}

function diffBuffersSimple(relPath, beforeBuf, afterBuf) {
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

function getFallbackMetaPath(cwd, id, traceDir = DEFAULT_TRACE_DIR) {
  const { absPath: baseDir } = assertPathInside(path.join(traceDir, "checkpoints"), cwd);
  const chkDir = path.join(baseDir, String(id));
  return { chkDir, metaPath: path.join(chkDir, "meta.json") };
}

function hasFallbackCheckpoint(cwd, id, traceDir = DEFAULT_TRACE_DIR) {
  if (typeof id !== "string" || !id.trim()) return false;
  try {
    const { metaPath } = getFallbackMetaPath(cwd, id.trim(), traceDir);
    return fs.existsSync(metaPath);
  } catch {
    // 非法或越界 ID 视为不存在对应的 workspace-guard 快照
    return false;
  }
}

function loadFallbackMeta(cwd, id, traceDir = DEFAULT_TRACE_DIR) {
  const { chkDir, metaPath } = getFallbackMetaPath(cwd, id, traceDir);
  if (!fs.existsSync(metaPath)) throw new ShadowCheckpointError("RPC_ERROR", `Checkpoint not found: ${id}`);
  return { chkDir, meta: JSON.parse(fs.readFileSync(metaPath, "utf8")) };
}

function listFallbackCheckpointsFormatted({ cwd, traceDir, limit = 25, start = performance.now() }) {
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

function diffFallbackCheckpoint({ cwd, traceDir, fromId, toId, maxDiffBytes, start }) {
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
    const beforeBuf = entry.existed && entry.backupRel ? readBufferSafe(path.join(fromSnap.chkDir, entry.backupRel)) : null;
    const toEntry = toByPath.get(entry.relPath);
    const afterBuf = toSnap
      ? (toEntry?.existed && toEntry?.backupRel ? readBufferSafe(path.join(toSnap.chkDir, toEntry.backupRel)) : null)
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

function restoreFallbackCheckpoint({ cwd, traceDir, targetId, dryRun, start }) {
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
        const backupBuf = readBufferSafe(path.join(chkDir, entry.backupRel));
        const liveBuf = readBufferSafe(absPath);
        if (!liveBuf || (backupBuf && !backupBuf.equals(liveBuf))) restoredFiles.push(relPath);
      } else if (!entry.existed && fs.existsSync(absPath)) {
        deletedFiles.push(relPath);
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

/** 创建回合级工作区快照（优先 Rust Shadow Git，不可用时自动降级至 workspace-guard）。 */
export async function createTurnCheckpoint(params = {}, runtimeOpts = {}) {
  const start = performance.now();
  const cwd = resolveWorkspaceCwd(params.cwd);
  const traceDir = params.traceDir ?? runtimeOpts.traceDir ?? DEFAULT_TRACE_DIR;
  const maxFileBytes = params.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  if (Boolean(params.dryRun ?? runtimeOpts.dryRun)) {
    const { available } = resolveShadowRuntime(runtimeOpts);
    const { files, skippedLargeFiles } = collectWorkspaceFiles(cwd, maxFileBytes);
    return {
      ok: true, dryRun: true, backend: available ? "shadow-git" : "workspace-guard",
      id: "dry-run", commit: "", label: String(params.label ?? ""), createdAt: new Date().toISOString(),
      fileCount: files.length, changedCount: 0, skippedLargeFiles, shadowDir: null,
      elapsedMs: Number((performance.now() - start).toFixed(2))
    };
  }
  return await runWithShadowFallback(
    runtimeOpts,
    async (runtime) => {
      const res = await createShadowCheckpoint({ cwd, ...pickDefined(params, ["shadowDir", "label", "maxFileBytes"]) }, runtime);
      const gcScheduled = maybeScheduleShadowGc(res.shadowDir, cwd, runtimeOpts);
      return { ...res, backend: "shadow-git", ...(gcScheduled ? { gcScheduled: true } : {}) };
    },
    async () => {
      const scanned = Array.isArray(params.files) ? { files: params.files, skippedLargeFiles: 0 } : collectWorkspaceFiles(cwd, maxFileBytes);
      const meta = createCheckpoint({
        projectRoot: cwd, id: params.id || checkpointIdFor(`${Date.now()}_${Math.random()}`),
        files: scanned.files, traceDir, reason: params.label ?? "turn-checkpoint", summary: params.summary ?? ""
      });
      return {
        id: meta.id, commit: meta.id, label: meta.reason || "", createdAt: meta.createdAt,
        fileCount: meta.files.length, changedCount: meta.files.length, skippedLargeFiles: scanned.skippedLargeFiles,
        shadowDir: null, elapsedMs: Number((performance.now() - start).toFixed(2)), backend: "workspace-guard"
      };
    }
  );
}

/** 按时间倒序列出当前工作区的所有回合快照。 */
export async function listTurnCheckpoints(params = {}, runtimeOpts = {}) {
  const start = performance.now();
  const cwd = resolveWorkspaceCwd(params.cwd);
  const traceDir = params.traceDir ?? runtimeOpts.traceDir ?? DEFAULT_TRACE_DIR;
  const limit = Number.isFinite(params.limit) && params.limit > 0 ? Math.floor(params.limit) : 25;
  return await runWithShadowFallback(
    runtimeOpts,
    async (runtime) => {
      const shadowRes = await listShadowCheckpoints({ cwd, ...pickDefined(params, ["shadowDir", "limit"]) }, runtime);
      const shadowList = Array.isArray(shadowRes.checkpoints) ? shadowRes.checkpoints : [];
      const fallbackRes = listFallbackCheckpointsFormatted({ cwd, traceDir, limit, start });
      if (fallbackRes.checkpoints.length === 0) {
        return { ...shadowRes, backend: "shadow-git" };
      }
      const seenIds = new Set(shadowList.map((item) => item.id));
      const merged = [...shadowList, ...fallbackRes.checkpoints.filter((item) => !seenIds.has(item.id))];
      merged.sort((a, b) => (Date.parse(b?.createdAt ?? "") || 0) - (Date.parse(a?.createdAt ?? "") || 0));
      return {
        ...shadowRes,
        checkpoints: merged.slice(0, limit),
        backend: shadowList.length > 0 ? "shadow-git" : "workspace-guard"
      };
    },
    async () => listFallbackCheckpointsFormatted({ cwd, traceDir, limit, start })
  );
}

/** 对比快照与当前工作区或另一快照之间的文件变更及统一 Diff。 */
export async function diffTurnCheckpoint(params = {}, runtimeOpts = {}) {
  const start = performance.now();
  const cwd = resolveWorkspaceCwd(params.cwd);
  const traceDir = params.traceDir ?? runtimeOpts.traceDir ?? DEFAULT_TRACE_DIR;
  const fromId = params.from ?? params.base ?? params.baseId ?? params.id ?? params.checkpointId;
  const toId = params.to ?? params.target ?? params.targetId;
  const maxDiffBytes = params.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  if (
    hasFallbackCheckpoint(cwd, fromId, traceDir) &&
    (toId === undefined || hasFallbackCheckpoint(cwd, toId, traceDir))
  ) {
    return diffFallbackCheckpoint({ cwd, traceDir, fromId, toId, maxDiffBytes, start });
  }
  return await runWithShadowFallback(
    runtimeOpts,
    async (runtime) => ({
      ...(await diffShadowCheckpoint({ cwd, from: fromId, ...(toId !== undefined ? { to: toId } : {}), ...pickDefined(params, ["shadowDir", "maxDiffBytes", "maxFileBytes"]) }, runtime)),
      backend: "shadow-git"
    }),
    async () => diffFallbackCheckpoint({ cwd, traceDir, fromId, toId, maxDiffBytes, start })
  );
}

/** 原子恢复工作区至指定快照（支持 `dryRun` 预览且兼容降级快照）。 */
export async function restoreTurnCheckpoint(params = {}, runtimeOpts = {}) {
  const start = performance.now();
  const cwd = resolveWorkspaceCwd(params.cwd);
  const traceDir = params.traceDir ?? runtimeOpts.traceDir ?? DEFAULT_TRACE_DIR;
  const targetId = params.id ?? params.checkpointId ?? params.commit;
  const dryRun = Boolean(params.dryRun);
  if (hasFallbackCheckpoint(cwd, targetId, traceDir)) {
    return restoreFallbackCheckpoint({ cwd, traceDir, targetId, dryRun, start });
  }
  return await runWithShadowFallback(
    runtimeOpts,
    async (runtime) => ({
      ...(await restoreShadowCheckpoint({ cwd, id: targetId, dryRun, ...pickDefined(params, ["shadowDir", "maxFileBytes"]) }, runtime)),
      backend: "shadow-git"
    }),
    async () => restoreFallbackCheckpoint({ cwd, traceDir, targetId, dryRun, start })
  );
}
