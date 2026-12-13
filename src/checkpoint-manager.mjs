import fs from "node:fs";
import path from "node:path";
import { spawnTracked } from "#sandbox/process-tree";
import {
  ShadowCheckpointError,
  createShadowCheckpoint,
  diffShadowCheckpoint,
  isShadowCheckpointAvailable,
  isShadowPreviewHash,
  listShadowCheckpoints,
  restoreShadowCheckpoint
} from "#sandbox/shadow-checkpoint";
import { checkpointIdFor, createCheckpoint } from "#sandbox/workspace-guard";
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_TRACE_DIR,
  collectWorkspaceFiles,
  diffFallbackCheckpoint,
  hasFallbackCheckpoint,
  listFallbackCheckpointsFormatted,
  restoreFallbackCheckpoint
} from "./checkpoint-fallback.mjs";

export const SHADOW_GC_INTERVAL = 50;
const DEFAULT_MAX_DIFF_BYTES = 1024 * 1024;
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
        files: scanned.files, workspaceSnapshot: !Array.isArray(params.files),
        traceDir, reason: params.label ?? "turn-checkpoint", summary: params.summary ?? ""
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
  const restoreNative = async (runtime) => ({
    ...(await restoreShadowCheckpoint({
      cwd, id: targetId, dryRun, ...pickDefined(params, ["shadowDir", "maxFileBytes", "previewHash"])
    }, runtime)),
    backend: "shadow-git"
  });
  // 预览后锁定后端，即使出现同名兼容快照或原生引擎下线，也不能让另一套后端执行。
  if (isShadowPreviewHash(params.previewHash)) {
    const { available, runtime } = resolveShadowRuntime(runtimeOpts);
    if (!available) throw new ShadowCheckpointError("NATIVE_UNAVAILABLE", "CHECKPOINT_PREVIEW_UNSUPPORTED");
    return await restoreNative(runtime);
  }
  if (params.previewHash !== undefined && (typeof params.previewHash !== "string" || !/^[a-f0-9]{64}$/.test(params.previewHash))) {
    throw new ShadowCheckpointError("INVALID_PARAMS", "Invalid checkpoint previewHash");
  }
  if (params.previewHash !== undefined || hasFallbackCheckpoint(cwd, targetId, traceDir)) {
    return restoreFallbackCheckpoint({ cwd, traceDir, targetId, dryRun, previewHash: params.previewHash, start });
  }
  return await runWithShadowFallback(
    runtimeOpts,
    restoreNative,
    async () => restoreFallbackCheckpoint({ cwd, traceDir, targetId, dryRun, start })
  );
}
