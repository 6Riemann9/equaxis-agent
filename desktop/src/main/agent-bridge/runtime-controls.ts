import fs from "node:fs";
import path from "node:path";
import type { PermissionMode } from "../../shared/protocol.js";
import { isVaultEncryptedProvider } from "../credential-vault.js";
import { readDesktopSettings } from "../desktop-settings.js";
import type { EquaxisServices } from "../equaxis-services.js";
import type { HubDaemonClient } from "../hub-daemon-client.js";
import {
  resolveDesktopProjectConfigReadPath,
  resolveReadableAgentFile
} from "../settings/shared.js";
import { getDesktopWorkspaceTrustStatus } from "../workspace-trust-service.js";
import type { ManagedSessionRuntime } from "./types.js";

const VALID_DEFAULT_PERMISSION_MODES = new Set<PermissionMode>([
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypass"
]);

/** 解析工作区与桌面配置的默认权限模式 */
export function resolveDefaultPermissionModeOperation(
  ctx: {
    settingsFile: string;
    services: EquaxisServices;
    trustFile?: string;
  },
  cwd?: string,
  cache?: Map<string, PermissionMode>
): PermissionMode {
  const cacheKey = cwd ? path.resolve(cwd) : undefined;
  if (cacheKey && cache?.has(cacheKey)) {
    return cache.get(cacheKey)!;
  }
  const settings = readDesktopSettings(ctx.settingsFile);
  const allowBypass = ctx.services.isSandboxed() && Boolean(settings.code.allowBypassInSandbox);
  const isAllowed = (val: unknown): val is PermissionMode =>
    typeof val === "string" &&
    val !== "zen" &&
    VALID_DEFAULT_PERMISSION_MODES.has(val as PermissionMode) &&
    (val !== "bypass" || allowBypass);

  let resolved: PermissionMode | undefined;
  if (cacheKey) {
    const trusted = getDesktopWorkspaceTrustStatus(cacheKey, {
      settingsFile: ctx.settingsFile,
      trustFile: ctx.trustFile
    }).trusted;
    if (trusted) {
      const cfgPath = resolveDesktopProjectConfigReadPath(cacheKey, "equaxis.json");
      if (fs.existsSync(cfgPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as {
            desktop?: { defaultPermissionMode?: unknown };
          };
          const projMode = parsed?.desktop?.defaultPermissionMode;
          if (isAllowed(projMode)) resolved = projMode;
        } catch (err) {
          console.warn(
            "[agent-bridge] invalid project equaxis.json permission config:",
            err instanceof Error ? err.message : String(err)
          );
        }
      }
    }
  }
  if (!resolved && isAllowed(settings.code.defaultPermissionMode)) {
    resolved = settings.code.defaultPermissionMode;
  }
  const finalMode = resolved ?? "default";
  if (cacheKey && cache) cache.set(cacheKey, finalMode);
  return finalMode;
}

/** 中止正在运行中或尚在启动途中的本地/Hub 托管会话 */
export async function agentAbortOperation(
  ctx: {
    runtimes: Map<string, ManagedSessionRuntime>;
    startingRuntimes?: Map<string, Promise<ManagedSessionRuntime>>;
    sessionAbortEpochs?: Map<string, number>;
    nowMs: () => number;
    resolveManagedHubConfig: () => { enabled: boolean; detachOnQuit: boolean };
    hasHubClient: () => boolean;
    getOrCreateHubClient: () => HubDaemonClient;
  },
  params: { sessionId: string; expectedRunStartedAtMs?: number }
): Promise<void> {
  let runtime = ctx.runtimes.get(params.sessionId);
  // 侧栏确认与实际点击可能跨轮次。守卫请求不能等待新进程或退回 Hub 中止。
  const expected = params.expectedRunStartedAtMs;
  if (
    expected !== undefined &&
    (!Number.isSafeInteger(expected) || expected <= 0 || !runtime?.isRunning ||
      runtime.backendKind === "hub" || runtime.runStartedAtMs !== expected)
  ) {
    throw new Error("BACKGROUND_RUN_CHANGED");
  }
  // 立即递增会话中止代际，阻断冷启动或准备阶段（setPermissionMode/ensureRuntime/compose）的竞态 prompt 发出
  if (ctx.sessionAbortEpochs) {
    const nextEpoch = (ctx.sessionAbortEpochs.get(params.sessionId) ?? 0) + 1;
    ctx.sessionAbortEpochs.set(params.sessionId, nextEpoch);
  }
  if (!runtime && ctx.startingRuntimes?.has(params.sessionId)) {
    const startingPromise = ctx.startingRuntimes.get(params.sessionId);
    if (startingPromise) {
      runtime = await startingPromise.catch(() => undefined);
    }
  }
  if (runtime) {
    if (runtime.abortPromise) {
      return await runtime.abortPromise;
    }
    runtime.lastActiveAtMs = ctx.nowMs();
    const task = (async () => {
      let stopped = false;
      try {
        await runtime.backend.abort();
        stopped = true;
      } finally {
        if (expected === undefined || (stopped && runtime.runStartedAtMs === expected)) {
          runtime.isRunning = false;
          runtime.runStartedAtMs = null;
        }
      }
    })();
    runtime.abortPromise = task;
    try {
      await task;
    } finally {
      if (runtime.abortPromise === task) runtime.abortPromise = null;
    }
    return;
  }
  if (ctx.resolveManagedHubConfig().enabled || ctx.hasHubClient()) {
    try {
      const client = ctx.getOrCreateHubClient();
      if (ctx.hasHubClient() || (await client.isRunning())) {
        await client.abortSession(params.sessionId);
      }
    } catch {
      // catch-ok: Hub 未运行或中止失败时安全返回，不阻断上层中断流程
      return;
    }
  }
}

/** 触发当前活跃会话 Runtime 的上下文压缩 */
export async function agentCompactOperation(
  ctx: {
    runtimes: Map<string, ManagedSessionRuntime>;
    nowMs: () => number;
  },
  params: { sessionId: string; customInstructions?: string }
): Promise<void> {
  const runtime = ctx.runtimes.get(params.sessionId);
  if (!runtime || !runtime.backend.isAlive()) {
    throw new Error("Session has no active agent process to compact");
  }
  runtime.lastActiveAtMs = ctx.nowMs();
  if (!runtime.backend.compact) {
    throw new Error(`Agent backend "${runtime.backendKind}" does not support compaction`);
  }
  await runtime.backend.compact(params.customInstructions);
  runtime.lastInjectedPreferencesBlock = undefined;
}

/** 会话级模型热切换（不支持热切时保持与原有提示一致的失败隔离） */
export async function agentSetModelOperation(
  ctx: {
    runtimes: Map<string, ManagedSessionRuntime>;
    sessionModels: Map<string, { provider: string; modelId: string }>;
    piAgentHomeDir?: string;
    nowMs: () => number;
  },
  params: { sessionId: string; provider: string; modelId: string }
): Promise<void> {
  const prevModel = ctx.sessionModels.get(params.sessionId);
  const runtime = ctx.runtimes.get(params.sessionId);
  if (runtime && runtime.backend.isAlive()) {
    runtime.lastActiveAtMs = ctx.nowMs();
    const missingVaultProvider =
      Boolean(runtime.injectedVaultProviders) &&
      !runtime.injectedVaultProviders!.has(params.provider) &&
      isVaultEncryptedProvider(
        params.provider,
        resolveReadableAgentFile("auth.json", ctx.piAgentHomeDir)
      );
    if (missingVaultProvider) {
      // 目标 provider 使用 Vault 加密存储且未注入当前子进程 env：仅记录目标模型并标记重建，避免打旧进程报缺 Key 错后回滚
      runtime.pendingRestart = true;
      ctx.sessionModels.set(params.sessionId, {
        provider: params.provider,
        modelId: params.modelId
      });
      return;
    }
    if (!runtime.backend.setModel) {
      throw new Error(
        `当前运行后端 (${runtime.backend.kind}) 不支持会话内热切换模型，请新建会话以应用新模型`
      );
    }
    try {
      await runtime.backend.setModel(params.provider, params.modelId);
      runtime.currentModelLabel = `${params.provider}/${params.modelId}`;
    } catch (err) {
      if (prevModel) {
        ctx.sessionModels.set(params.sessionId, prevModel);
      } else {
        ctx.sessionModels.delete(params.sessionId);
      }
      throw err;
    }
  } else if (runtime) {
    // 后端进程已死亡：跳过死会话 RPC，仅记录模型选择并标记重建
    runtime.pendingRestart = true;
  }
  ctx.sessionModels.set(params.sessionId, {
    provider: params.provider,
    modelId: params.modelId
  });
}

/** 会话级思考深度热切换 */
export async function agentSetThinkingLevelOperation(
  ctx: {
    runtimes: Map<string, ManagedSessionRuntime>;
    sessionThinkingLevels: Map<string, string>;
    nowMs: () => number;
  },
  params: { sessionId: string; level: string }
): Promise<void> {
  const prevLevel = ctx.sessionThinkingLevels.get(params.sessionId);
  const runtime = ctx.runtimes.get(params.sessionId);
  let actualLevel = params.level;
  if (runtime && runtime.backend.isAlive()) {
    runtime.lastActiveAtMs = ctx.nowMs();
    if (!runtime.backend.setThinkingLevel) {
      throw new Error(
        `当前运行后端 (${runtime.backend.kind}) 不支持会话内热切换思考深度，请新建会话以应用新设置`
      );
    }
    try {
      const prevRuntimeThinking = runtime.thinkingLevel;
      const applied = await runtime.backend.setThinkingLevel(params.level);
      actualLevel =
        (typeof applied === "string" && applied.trim()) ||
        (runtime.thinkingLevel !== prevRuntimeThinking ? runtime.thinkingLevel : undefined) ||
        params.level;
      runtime.thinkingLevel = actualLevel;
    } catch (err) {
      if (prevLevel !== undefined) {
        ctx.sessionThinkingLevels.set(params.sessionId, prevLevel);
      } else {
        ctx.sessionThinkingLevels.delete(params.sessionId);
      }
      throw err;
    }
  } else if (runtime) {
    // 后端进程已死亡：跳过死会话 RPC，仅记录思考深度并标记重建
    runtime.pendingRestart = true;
  }
  ctx.sessionThinkingLevels.set(params.sessionId, actualLevel);
}
