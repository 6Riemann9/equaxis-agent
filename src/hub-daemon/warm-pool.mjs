import path from "node:path";
import { loadEquaxisConfig } from "../equaxis-config.mjs";
import { resolveEffectiveExtensionSelection } from "../runtime-profiles.mjs";
import { normalizeFsPathForCompare, nowIso } from "./security-utils.mjs";
import { extractBackendPid, isBackendAlive } from "./session-approvals.mjs";

const DEFAULT_MAX_IDLE_MS = 15 * 60_000;

export function computeExtensionConfigFingerprint(cwd, options = {}) {
  try {
    const env = options?.env ?? process.env;
    const cfg = loadEquaxisConfig(
      cwd,
      options?.globalConfigPath ? { globalConfigPath: options.globalConfigPath } : undefined
    );
    const profile = String(cfg?.runtime?.profile ?? "full");
    const selection = resolveEffectiveExtensionSelection(profile, cfg?.extensions ?? {}, env);
    return JSON.stringify({
      profile,
      slim: Boolean(cfg?.extensions?.slim),
      enabled: selection?.enabled ?? null,
      disabled: selection?.disabled ?? null
    });
  } catch {
    // catch-ok: 读取配置失败时不阻断预热池，按空指纹保守回退
    return "";
  }
}

/**
 * Hub Daemon 单机 Warm Standby 预热池：
 * 后台常驻 1 个已完成 spawn 与 RPC 握手的空闲后端槽位，
 * 手机或桌面端派活时毫秒级命中认领，认领后自动在后台异步补热下一槽位。
 */
export function createWarmStandbyPool({
  createBackend,
  platform = process.platform,
  maxIdleMs = DEFAULT_MAX_IDLE_MS,
  onLog = () => {}
} = {}) {
  let slot = null;
  let warmingPromise = null;
  let warmingCwd = null;
  let warmingExecutionEnv = null;
  let warmingPermissionMode = null;
  let warmingExtFingerprint = null;
  let disposed = false;
  let hits = 0;
  let misses = 0;

  const stopBackendQuietly = async (backend) => {
    try {
      await Promise.resolve(backend?.stop?.());
    } catch (err) {
      onLog("warn", "warm_pool_stop_error", {
        error: err instanceof Error ? err.message : String(err)
      });
    }
  };

  const isSlotAlive = (candidate) => {
    if (!candidate?.backend) return false;
    if (Date.now() - candidate.warmedAtMs > maxIdleMs) return false;
    return isBackendAlive({ backend: candidate.backend, pid: candidate.pid });
  };

  /** 在后台预热指定工作区的空闲会话后端（幂等并发合并） */
  const prewarm = async ({
    cwd,
    permissionMode = "default",
    executionEnv = "local",
    model,
    thinkingLevel
  } = {}) => {
    if (disposed || typeof createBackend !== "function") return false;
    const resolvedCwd = path.resolve(cwd || process.cwd());
    const extFingerprint = computeExtensionConfigFingerprint(resolvedCwd);

    if (
      slot &&
      isSlotAlive(slot) &&
      normalizeFsPathForCompare(slot.cwd, platform) === normalizeFsPathForCompare(resolvedCwd, platform) &&
      slot.executionEnv === executionEnv &&
      slot.permissionMode === permissionMode &&
      slot.extensionFingerprint === extFingerprint
    ) {
      return true;
    }

    // 用 while 循环串行化并发 prewarm，防止多个等待方同时穿透并覆写槽位造成子进程泄漏
    while (warmingPromise) {
      if (
        warmingCwd &&
        normalizeFsPathForCompare(warmingCwd, platform) === normalizeFsPathForCompare(resolvedCwd, platform) &&
        warmingExecutionEnv === executionEnv &&
        warmingPermissionMode === permissionMode &&
        warmingExtFingerprint === extFingerprint
      ) {
        return warmingPromise;
      }
      await warmingPromise.catch(() => false);
      if (disposed) return false;
      if (
        slot &&
        isSlotAlive(slot) &&
        normalizeFsPathForCompare(slot.cwd, platform) === normalizeFsPathForCompare(resolvedCwd, platform) &&
        slot.executionEnv === executionEnv &&
        slot.permissionMode === permissionMode &&
        slot.extensionFingerprint === extFingerprint
      ) {
        return true;
      }
    }

    if (slot) {
      const old = slot;
      slot = null;
      await stopBackendQuietly(old.backend);
    }

    warmingCwd = resolvedCwd;
    warmingExecutionEnv = executionEnv;
    warmingPermissionMode = permissionMode;
    warmingExtFingerprint = extFingerprint;
    const startedAt = Date.now();
    const task = (async () => {
      let capturedPid = null;
      const warmSessionId = `warm-${Date.now().toString(36)}`;
      let backend;
      try {
        backend = await createBackend({
          sessionId: warmSessionId,
          cwd: resolvedCwd,
          permissionMode,
          executionEnv,
          extensionFingerprint: extFingerprint,
          model,
          thinkingLevel,
          onChildPid: (childPid) => {
            capturedPid = childPid;
          }
        });
      } catch (err) {
        onLog("warn", "warm_pool_create_failed", {
          cwd: resolvedCwd,
          error: err instanceof Error ? err.message : String(err)
        });
        return false;
      }

      try {
        await backend.start?.({
          sessionId: warmSessionId,
          cwd: resolvedCwd,
          permissionMode,
          executionEnv,
          extensionFingerprint: extFingerprint,
          model,
          thinkingLevel
        });
        if (disposed) {
          await stopBackendQuietly(backend);
          return false;
        }
        if (slot && slot.backend !== backend) {
          const prev = slot;
          slot = null;
          await stopBackendQuietly(prev.backend);
        }
        const warmDurationMs = Math.max(1, Date.now() - startedAt);
        slot = {
          sessionId: warmSessionId,
          backend,
          cwd: resolvedCwd,
          permissionMode,
          executionEnv,
          extensionFingerprint: extFingerprint,
          model,
          thinkingLevel,
          pid: capturedPid ?? extractBackendPid(backend),
          warmedAt: nowIso(),
          warmedAtMs: Date.now(),
          warmDurationMs
        };
        backend.onExit?.(() => {
          if (slot?.backend === backend) slot = null;
        });
        onLog("info", "warm_pool_ready", { cwd: resolvedCwd, warmDurationMs });
        return true;
      } catch (err) {
        await stopBackendQuietly(backend);
        onLog("warn", "warm_pool_prewarm_failed", {
          cwd: resolvedCwd,
          error: err instanceof Error ? err.message : String(err)
        });
        return false;
      } finally {
        if (warmingPromise === task) {
          warmingPromise = null;
          warmingCwd = null;
          warmingExecutionEnv = null;
          warmingPermissionMode = null;
          warmingExtFingerprint = null;
        }
      }
    })();

    warmingPromise = task;
    return task;
  };

  /**
   * 尝试从热池毫秒级认领一个匹配当前工作区与运行环境的预热后端。
   * 涉及特定历史文件、SSH 或自定义 args/env 时安全跳过热池走冷启动。
   */
  const claim = ({
    sessionId,
    cwd,
    executionEnv = "local",
    sshHost,
    sessionFile,
    args,
    env,
    unsetEnv,
    autoRefill = true,
    model,
    thinkingLevel
  } = {}) => {
    if (
      disposed ||
      sessionFile ||
      sshHost ||
      executionEnv !== "local" ||
      (Array.isArray(args) && args.length > 0) ||
      (env && Object.keys(env).length > 0) ||
      (Array.isArray(unsetEnv) && unsetEnv.length > 0)
    ) {
      misses += 1;
      return null;
    }

    const resolvedCwd = path.resolve(cwd || process.cwd());
    const expectedExtFingerprint = computeExtensionConfigFingerprint(resolvedCwd);
    const extMatches = !slot?.extensionFingerprint || slot.extensionFingerprint === expectedExtFingerprint;
    if (
      !slot ||
      !isSlotAlive(slot) ||
      !extMatches ||
      normalizeFsPathForCompare(slot.cwd, platform) !== normalizeFsPathForCompare(resolvedCwd, platform)
    ) {
      if (slot && (!isSlotAlive(slot) || !extMatches)) {
        const stale = slot;
        slot = null;
        void stopBackendQuietly(stale.backend);
      }
      misses += 1;
      return null;
    }

    const claimed = {
      ...slot,
      ...(sessionId ? { sessionId } : {})
    };
    slot = null;
    hits += 1;

    // 自动补热始终使用安全默认 "default" 模式，绝不沿用上一会话的 "zen"/"bypass"
    if (autoRefill && !disposed) {
      queueMicrotask(() => {
        void prewarm({
          cwd: resolvedCwd,
          permissionMode: "default",
          executionEnv,
          model,
          thinkingLevel
        });
      });
    }
    return claimed;
  };

  const status = () => {
    const ready = Boolean(slot && isSlotAlive(slot));
    return {
      ready,
      warming: Boolean(warmingPromise),
      hits,
      misses,
      cwd: ready ? slot.cwd : warmingCwd,
      warmedAt: ready ? slot.warmedAt : null,
      warmDurationMs: ready ? slot.warmDurationMs : null
    };
  };

  const dispose = async () => {
    disposed = true;
    const current = slot;
    slot = null;
    if (current) {
      await stopBackendQuietly(current.backend);
    }
    if (warmingPromise) {
      await warmingPromise.catch(() => false);
      if (slot) {
        const leftover = slot;
        slot = null;
        await stopBackendQuietly(leftover.backend);
      }
    }
  };

  return { prewarm, claim, status, dispose };
}
