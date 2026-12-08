import crypto from "node:crypto";
import path from "node:path";
import { isSameFsPath } from "../../shared/path-utils.js";
import type {
  AgentStreamEvent,
  ExecutionEnv,
  NetworkProfile,
  PermissionMode
} from "../../shared/protocol.js";
import type { AgentBackend, AgentBackendFactoryContext } from "../agent-backend.js";
import type { HubDaemonClient } from "../hub-daemon-client.js";
import { buildDecryptedVaultEnv } from "../credential-vault.js";
import type {
  InMemorySessionRecord,
  ManagedSessionRuntime,
  ProxyRuntimeConfig
} from "./types.js";

export interface EnsureRuntimeParams {
  sessionId: string;
  cwd: string;
  sessionFile?: string;
  backendKind: string;
  permissionMode: PermissionMode;
  executionEnv: ExecutionEnv;
  sshHost?: string;
  connectorPolicySignature: string;
  connectorPoliciesJson: string;
  projectEnvSignature: string;
  projectEnv: Record<string, string>;
  proxySignature: string;
  proxyConfig: ProxyRuntimeConfig;
  browserConfigSignature: string;
  browserConfigJson: string;
  runtimeConfigSignature: string;
  networkProfile?: NetworkProfile;
  model?: { provider: string; modelId: string };
  thinkingLevel?: string;
}

export interface RuntimeCoordinatorContext {
  runtimes: Map<string, ManagedSessionRuntime>;
  startingRuntimes: Map<string, Promise<ManagedSessionRuntime>>;
  stoppingRuntimes: Map<string, Promise<void>>;
  inMemorySessions: Map<string, InMemorySessionRecord>;
  authorizedSessionPaths: Set<string>;
  sessionModels: Map<string, { provider: string; modelId: string }>;
  sessionThinkingLevels: Map<string, string>;
  sessionFiles: Map<string, string>;
  emit: (event: AgentStreamEvent) => void;
  createBackendForSession: (
    backendKind: string,
    context: AgentBackendFactoryContext
  ) => Promise<AgentBackend>;
  repoRoot: string;
  isSandboxed: () => boolean;
  cliPathOverride?: string;
  resolveManagedHubConfig: () => { enabled: boolean; detachOnQuit: boolean };
  getHubClientIfCreated: () => HubDaemonClient | undefined;
  hasHubClient: () => boolean;
  getOrCreateHubClient: () => HubDaemonClient;
  nowMs: () => number;
  isSessionProtected: (sessionId: string) => boolean;
  onApprovalsCancelled?: (cwd: string, approvalIds: readonly string[], reason: string) => void;
  maxActiveRuntimes: number;
  idleTtlMs: number;
}

export function buildBackendEnv(params: EnsureRuntimeParams): Record<string, string | undefined> {
  const backendEnv: Record<string, string | undefined> = {
    ...process.env,
    ...buildDecryptedVaultEnv(),
    ...params.projectEnv,
    EQUAXIS_DESKTOP_PERMISSION_MODE: params.permissionMode,
    EQUAXIS_DESKTOP_EXECUTION_ENV: params.executionEnv,
    EQUAXIS_NETWORK_PROFILE: params.networkProfile ?? "online",
    EQUAXIS_DESKTOP_CONNECTOR_POLICIES: params.connectorPoliciesJson,
    EQUAXIS_DESKTOP_BROWSER_CONFIG: params.browserConfigJson
  };
  if (params.proxyConfig.mode === "custom" && params.proxyConfig.proxyUrl) {
    backendEnv.HTTP_PROXY = params.proxyConfig.proxyUrl;
    backendEnv.HTTPS_PROXY = params.proxyConfig.proxyUrl;
    backendEnv.ALL_PROXY = params.proxyConfig.proxyUrl;
    backendEnv.http_proxy = params.proxyConfig.proxyUrl;
    backendEnv.https_proxy = params.proxyConfig.proxyUrl;
    backendEnv.all_proxy = params.proxyConfig.proxyUrl;
    if (params.proxyConfig.noProxy) {
      backendEnv.NO_PROXY = params.proxyConfig.noProxy;
      backendEnv.no_proxy = params.proxyConfig.noProxy;
    }
  } else if (params.proxyConfig.mode === "direct") {
    // 显式置 undefined 覆盖 process.env 中继承的代理环境变量
    backendEnv.HTTP_PROXY = undefined;
    backendEnv.HTTPS_PROXY = undefined;
    backendEnv.ALL_PROXY = undefined;
    backendEnv.http_proxy = undefined;
    backendEnv.https_proxy = undefined;
    backendEnv.all_proxy = undefined;
    backendEnv.NO_PROXY = undefined;
    backendEnv.no_proxy = undefined;
  }
  if (params.executionEnv === "ssh" && params.sshHost) {
    backendEnv.EQUAXIS_DESKTOP_SSH_HOST = params.sshHost;
  } else if (process.env.EQUAXIS_DESKTOP_SSH_HOST !== undefined) {
    backendEnv.EQUAXIS_DESKTOP_SSH_HOST = "";
  }
  return backendEnv;
}

export async function stopRuntimeEntry(
  ctx: RuntimeCoordinatorContext,
  runtime: ManagedSessionRuntime,
  terminateRemote: boolean = true
): Promise<void> {
  if (runtime.sessionFile) {
    ctx.sessionFiles.set(runtime.sessionId, runtime.sessionFile);
  }
  const wasRunning = runtime.isRunning;
  const pendingBeforeStop = runtime.backend.getPendingApprovals?.() ?? [];
  runtime.unsubscribeEvents();
  runtime.unsubscribeExit();
  runtime.isRunning = false;
  runtime.runStartedAtMs = null;
  try {
    await runtime.backend.stop({ terminateRemote });
  } finally {
    if (pendingBeforeStop.length > 0) {
      for (const item of pendingBeforeStop) {
        ctx.emit({
          sessionId: runtime.sessionId,
          type: "approval_resolved",
          id: item.id,
          decision: "deny",
          outcome: "cancelled",
          reason: "Runtime stopped"
        });
      }
      ctx.onApprovalsCancelled?.(
        runtime.cwd,
        pendingBeforeStop.map((item) => item.id),
        "Runtime stopped"
      );
    }
    if (wasRunning) {
      ctx.emit({ sessionId: runtime.sessionId, type: "status", isRunning: false });
    }
  }
}

export interface EvictIdleRuntimesOptions {
  excludeSessionIds?: Iterable<string>;
  reason?: "ttl" | "capacity" | "manual";
}

function isRuntimeEvictionProtected(
  ctx: RuntimeCoordinatorContext,
  runtime: ManagedSessionRuntime,
  excludeSet: Set<string>
): boolean {
  if (excludeSet.has(runtime.sessionId)) return true;
  if (runtime.isRunning || runtime.inFlightPrompts > 0) return true;
  if ((runtime.backend.getPendingApprovals?.() ?? []).length > 0) return true;
  if (ctx.isSessionProtected(runtime.sessionId)) return true;
  return false;
}

/**
 * 按 TTL 与 LRU 策略回收空闲会话 Runtime（跳过运行中、待审批与受保护活跃会话）。
 * 停机时使用 `terminateRemote = false`，仅回收本地子进程/订阅，不终结托管中的 Hub 远端会话。
 */
export async function evictIdleRuntimesOperation(
  ctx: RuntimeCoordinatorContext,
  options?: EvictIdleRuntimesOptions
): Promise<string[]> {
  const now = ctx.nowMs();
  const excludeSet = new Set(options?.excludeSessionIds ?? []);
  const toEvict = new Map<string, ManagedSessionRuntime>();

  if (ctx.idleTtlMs > 0) {
    for (const runtime of ctx.runtimes.values()) {
      if (
        now - runtime.lastActiveAtMs >= ctx.idleTtlMs &&
        !isRuntimeEvictionProtected(ctx, runtime, excludeSet)
      ) {
        toEvict.set(runtime.sessionId, runtime);
      }
    }
  }

  if (ctx.maxActiveRuntimes > 0) {
    const remainingCount = ctx.runtimes.size - toEvict.size;
    if (remainingCount > ctx.maxActiveRuntimes) {
      const candidates = [...ctx.runtimes.values()]
        .filter(
          (runtime) =>
            !toEvict.has(runtime.sessionId) && !isRuntimeEvictionProtected(ctx, runtime, excludeSet)
        )
        .sort((a, b) => a.lastActiveAtMs - b.lastActiveAtMs);
      const excess = remainingCount - ctx.maxActiveRuntimes;
      for (const candidate of candidates.slice(0, excess)) {
        toEvict.set(candidate.sessionId, candidate);
      }
    }
  }

  if (toEvict.size === 0) return [];

  const evictedIds: string[] = [];
  const stopTasks: Promise<void>[] = [];
  for (const [sessionId, runtime] of toEvict) {
    if (ctx.runtimes.get(sessionId) !== runtime) continue;
    ctx.runtimes.delete(sessionId);
    if (runtime.sessionFile) {
      ctx.sessionFiles.set(sessionId, runtime.sessionFile);
    }
    evictedIds.push(sessionId);

    const prevStop = ctx.stoppingRuntimes.get(sessionId);
    const stopPromise = (async () => {
      if (prevStop) {
        await prevStop.catch((err) => {
          console.warn(
            "[agent-bridge] previous stop promise failed before LRU eviction:",
            err instanceof Error ? err.message : String(err)
          );
        });
      }
      await stopRuntimeEntry(ctx, runtime, false).catch((err) => {
        console.warn(
          "[agent-bridge] idle runtime eviction stop failed:",
          err instanceof Error ? err.message : String(err)
        );
      });
    })();
    ctx.stoppingRuntimes.set(sessionId, stopPromise);
    stopTasks.push(
      stopPromise.finally(() => {
        if (ctx.stoppingRuntimes.get(sessionId) === stopPromise) {
          ctx.stoppingRuntimes.delete(sessionId);
        }
      })
    );
  }

  await Promise.all(stopTasks);
  return evictedIds;
}

export function schedulePendingRestartTeardown(
  ctx: RuntimeCoordinatorContext,
  runtime: ManagedSessionRuntime
): void {
  if (runtime.inFlightPrompts > 0 || runtime.isRunning) return;
  if (ctx.runtimes.get(runtime.sessionId) !== runtime) return;
  ctx.runtimes.delete(runtime.sessionId);
  const prevStop = ctx.stoppingRuntimes.get(runtime.sessionId);
  const stopPromise = (async () => {
    if (prevStop) {
      await prevStop.catch(() => undefined);
    }
    await stopRuntimeEntry(ctx, runtime, true).catch(() => undefined);
  })();
  ctx.stoppingRuntimes.set(runtime.sessionId, stopPromise);
  void stopPromise.finally(() => {
    if (ctx.stoppingRuntimes.get(runtime.sessionId) === stopPromise) {
      ctx.stoppingRuntimes.delete(runtime.sessionId);
    }
  });
}

async function createRuntimeInternal(
  ctx: RuntimeCoordinatorContext,
  params: EnsureRuntimeParams
): Promise<ManagedSessionRuntime> {
  const pendingStop = ctx.stoppingRuntimes.get(params.sessionId);
  if (pendingStop) {
    await pendingStop.catch(() => undefined);
  }

  const existing = ctx.runtimes.get(params.sessionId);
  if (existing) {
    ctx.runtimes.delete(params.sessionId);
    await stopRuntimeEntry(ctx, existing);
  }

  const resolvedCwd = path.resolve(params.cwd);
  const backend = await ctx.createBackendForSession(params.backendKind, {
    sessionId: params.sessionId,
    cwd: resolvedCwd,
    repoRoot: ctx.repoRoot,
    sandboxed: ctx.isSandboxed(),
    permissionMode: params.permissionMode,
    cliPath: ctx.cliPathOverride
  });

  const resolvedSessionFile =
    params.sessionFile ??
    ctx.sessionFiles.get(params.sessionId) ??
    ctx.inMemorySessions.get(params.sessionId)?.path;
  if (resolvedSessionFile) {
    ctx.sessionFiles.set(params.sessionId, resolvedSessionFile);
  }

  const backendEnv = buildBackendEnv(params);
  const targetModel = params.model ?? ctx.sessionModels.get(params.sessionId);
  const targetThinking = params.thinkingLevel ?? ctx.sessionThinkingLevels.get(params.sessionId);

  const nowMs = ctx.nowMs();
  const nowIsoStr = new Date(nowMs).toISOString();
  const runtime: ManagedSessionRuntime = {
    sessionId: params.sessionId,
    cwd: resolvedCwd,
    sessionFile: resolvedSessionFile,
    backendKind: params.backendKind,
    backend,
    unsubscribeEvents: () => {},
    unsubscribeExit: () => {},
    isRunning: false,
    startedAt: nowIsoStr,
    startedAtMs: nowMs,
    runStartedAtMs: null,
    lastRunElapsedMs: 0,
    permissionMode: params.permissionMode,
    permissionModeSynced: true,
    executionEnv: params.executionEnv,
    sshHost: params.executionEnv === "ssh" ? params.sshHost : undefined,
    connectorPolicySignature: params.connectorPolicySignature,
    projectEnvSignature: params.projectEnvSignature,
    proxySignature: params.proxySignature,
    browserConfigSignature: params.browserConfigSignature,
    runtimeConfigSignature: params.runtimeConfigSignature,
    pendingRestart: false,
    inFlightPrompts: 0,
    currentModelLabel:
      targetModel?.provider && targetModel?.modelId
        ? `${targetModel.provider}/${targetModel.modelId}`
        : undefined,
    thinkingLevel: targetThinking,
    lastActiveAtMs: nowMs
  };

  const settleRuntimeRun = () => {
    if (runtime.runStartedAtMs) {
      runtime.lastRunElapsedMs = Math.max(0, ctx.nowMs() - runtime.runStartedAtMs);
    }
    runtime.runStartedAtMs = null;
    runtime.isRunning = false;
  };

  runtime.unsubscribeEvents = backend.onEvent((ev) => {
    runtime.lastActiveAtMs = ctx.nowMs();
    if (ev.type === "status") {
      const nextRunning = Boolean(ev.isRunning);
      if (nextRunning && !runtime.isRunning) {
        runtime.runStartedAtMs = ctx.nowMs();
      } else if (!nextRunning && runtime.isRunning) {
        settleRuntimeRun();
      }
      runtime.isRunning = nextRunning;
      if (!ev.isRunning && !runtime.sessionFile && backend.isAlive()) {
        void backend
          .getState()
          .then((st) => {
            if (ctx.runtimes.get(params.sessionId) !== runtime) return;
            if (st?.sessionFile) {
              runtime.sessionFile = st.sessionFile;
              ctx.sessionFiles.set(params.sessionId, st.sessionFile);
              ctx.authorizedSessionPaths.add(path.resolve(st.sessionFile));
              const mem = ctx.inMemorySessions.get(params.sessionId);
              if (mem) {
                mem.path = st.sessionFile;
                mem.updatedAt = new Date().toISOString();
              }
            }
          })
          .catch(() => false);
      }
    } else if (ev.type === "agent_end") {
      // agent_end 早于 agent_settled(status:false) 到达时同步收敛 runtime.isRunning，防止 sessionsList() 倒灌复活运行态并阻塞出队
      if (runtime.isRunning) {
        settleRuntimeRun();
      }
    } else if (ev.type === "message_start" && ev.modelLabel) {
      runtime.currentModelLabel = ev.modelLabel;
    } else if (ev.type === "thinking_level_changed" && typeof ev.level === "string" && ev.level.trim()) {
      const actualLevel = ev.level.trim();
      runtime.thinkingLevel = actualLevel;
      ctx.sessionThinkingLevels.set(params.sessionId, actualLevel);
    }
    ctx.emit(ev);
    if (
      ev.type === "approval_resolved" &&
      (ev.outcome === "cancelled" || ev.outcome === "timeout")
    ) {
      ctx.onApprovalsCancelled?.(runtime.cwd, [ev.id], ev.reason || ev.outcome);
    }
    if (ev.type === "status" && !ev.isRunning && runtime.pendingRestart) {
      schedulePendingRestartTeardown(ctx, runtime);
    }
  });

  runtime.unsubscribeExit =
    backend.onExit?.(() => {
      if (ctx.runtimes.get(params.sessionId) !== runtime) return;
      const pendingOnExit = runtime.backend.getPendingApprovals?.() ?? [];
      runtime.unsubscribeEvents();
      runtime.unsubscribeExit();
      ctx.runtimes.delete(params.sessionId);
      if (pendingOnExit.length > 0) {
        for (const item of pendingOnExit) {
          ctx.emit({
            sessionId: params.sessionId,
            type: "approval_resolved",
            id: item.id,
            decision: "deny",
            outcome: "cancelled",
            reason: "Agent process exited"
          });
        }
        ctx.onApprovalsCancelled?.(
          runtime.cwd,
          pendingOnExit.map((item) => item.id),
          "Agent process exited"
        );
      }
      if (runtime.isRunning) {
        runtime.isRunning = false;
        ctx.emit({ sessionId: params.sessionId, type: "status", isRunning: false });
      }
    }) ?? (() => {});

  try {
    await backend.start({
      sessionId: params.sessionId,
      cwd: resolvedCwd,
      sessionFile: resolvedSessionFile,
      permissionMode: params.permissionMode,
      model: targetModel,
      thinkingLevel: targetThinking,
      executionEnv: params.executionEnv,
      sshHost: params.executionEnv === "ssh" ? params.sshHost : undefined,
      env: backendEnv
    });
    if (backend.isAlive()) {
      const st = await backend.getState().catch(() => null);
      if (typeof st?.thinkingLevel === "string" && st.thinkingLevel.trim()) {
        const clamped = st.thinkingLevel.trim();
        runtime.thinkingLevel = clamped;
        ctx.sessionThinkingLevels.set(params.sessionId, clamped);
      }
    }
  } catch (err) {
    runtime.unsubscribeEvents();
    runtime.unsubscribeExit();
    throw err;
  }

  ctx.runtimes.set(params.sessionId, runtime);
  await evictIdleRuntimesOperation(ctx, { excludeSessionIds: [params.sessionId], reason: "capacity" });
  return runtime;
}

export async function ensureRuntimeOperation(
  ctx: RuntimeCoordinatorContext,
  params: EnsureRuntimeParams
): Promise<ManagedSessionRuntime> {
  const matchesImmediateConfig = (rt: ManagedSessionRuntime) =>
    rt.backend.isAlive() &&
    isSameFsPath(rt.cwd, params.cwd) &&
    rt.backendKind === params.backendKind &&
    rt.executionEnv === params.executionEnv &&
    (rt.sshHost ?? undefined) === (params.sshHost ?? undefined) &&
    rt.connectorPolicySignature === params.connectorPolicySignature &&
    rt.proxySignature === params.proxySignature &&
    rt.browserConfigSignature === params.browserConfigSignature &&
    rt.permissionMode === params.permissionMode &&
    rt.permissionModeSynced;

  const matchesConfig = (rt: ManagedSessionRuntime) =>
    matchesImmediateConfig(rt) &&
    !rt.pendingRestart &&
    rt.projectEnvSignature === params.projectEnvSignature &&
    rt.runtimeConfigSignature === params.runtimeConfigSignature;

  while (ctx.startingRuntimes.has(params.sessionId)) {
    const inFlight = await ctx.startingRuntimes.get(params.sessionId)!;
    if (matchesConfig(inFlight)) {
      inFlight.permissionMode = params.permissionMode;
      inFlight.lastActiveAtMs = ctx.nowMs();
      return inFlight;
    }
    if (matchesImmediateConfig(inFlight) && inFlight.isRunning) {
      if (!inFlight.pendingRestart) {
        inFlight.pendingRestart = true;
        ctx.emit({
          sessionId: params.sessionId,
          type: "system_notice",
          level: "info",
          message:
            "Configuration changed while turn is running; runtime will restart after the current turn completes."
        });
      }
      return inFlight;
    }
  }

  const existing = ctx.runtimes.get(params.sessionId);
  if (existing && matchesConfig(existing)) {
    existing.permissionMode = params.permissionMode;
    existing.lastActiveAtMs = ctx.nowMs();
    return existing;
  }
  if (existing && matchesImmediateConfig(existing) && existing.isRunning) {
    if (!existing.pendingRestart) {
      existing.pendingRestart = true;
      ctx.emit({
        sessionId: params.sessionId,
        type: "system_notice",
        level: "info",
        message:
          "Configuration changed while turn is running; runtime will restart after the current turn completes."
      });
    }
    return existing;
  }

  const startPromise = createRuntimeInternal(ctx, params);
  ctx.startingRuntimes.set(params.sessionId, startPromise);
  try {
    return await startPromise;
  } finally {
    if (ctx.startingRuntimes.get(params.sessionId) === startPromise) {
      ctx.startingRuntimes.delete(params.sessionId);
    }
  }
}

export async function stopSessionRuntimeOperation(
  ctx: RuntimeCoordinatorContext,
  sessionId: string
): Promise<void> {
  const inFlightStop = ctx.stoppingRuntimes.get(sessionId);
  if (inFlightStop) {
    await inFlightStop.catch(() => undefined);
    return;
  }

  const stopPromise = (async () => {
    const starting = ctx.startingRuntimes.get(sessionId);
    if (starting) {
      ctx.startingRuntimes.delete(sessionId);
      try {
        const rt = await starting;
        await stopRuntimeEntry(ctx, rt);
      } catch (err) {
        console.warn(
          "[agent-bridge] startup cleanup failed during stopSessionRuntime:",
          err instanceof Error ? err.message : String(err)
        );
      }
    }

    const runtime = ctx.runtimes.get(sessionId);
    if (runtime) {
      ctx.runtimes.delete(sessionId);
      await stopRuntimeEntry(ctx, runtime, true);
      return;
    }

    if (ctx.resolveManagedHubConfig().enabled || ctx.hasHubClient()) {
      try {
        const client = ctx.getOrCreateHubClient();
        if (ctx.hasHubClient() || (await client.isRunning())) {
          await client.stopSession(sessionId);
        }
      } catch {
        // catch-ok: Hub Daemon 未运行时停机清理安全返回
        return;
      }
    }
  })();

  ctx.stoppingRuntimes.set(sessionId, stopPromise);
  try {
    await stopPromise;
  } finally {
    if (ctx.stoppingRuntimes.get(sessionId) === stopPromise) {
      ctx.stoppingRuntimes.delete(sessionId);
    }
  }
}

export async function disposeRuntimesOperation(
  ctx: RuntimeCoordinatorContext,
  options?: { detachOnly?: boolean }
): Promise<void> {
  const hubConfig = ctx.resolveManagedHubConfig();
  const shouldDetachOnly = hubConfig.enabled && (options?.detachOnly ?? hubConfig.detachOnQuit);

  const startingEntries = [...ctx.startingRuntimes.values()];
  ctx.startingRuntimes.clear();
  const stoppingEntries = [...ctx.stoppingRuntimes.values()];
  ctx.stoppingRuntimes.clear();
  const entries = [...ctx.runtimes.values()];
  ctx.runtimes.clear();

  const cleanupRuntime = async (runtime: ManagedSessionRuntime): Promise<void> => {
    runtime.unsubscribeEvents();
    runtime.unsubscribeExit();
    if (shouldDetachOnly) {
      if (typeof runtime.backend.detach === "function") {
        await runtime.backend.detach();
        return;
      }
      if (runtime.backendKind === "hub") {
        await runtime.backend.stop();
        return;
      }
    }
    await runtime.backend.stop({ terminateRemote: !shouldDetachOnly });
  };

  await Promise.all([
    ...stoppingEntries.map((p) => p.catch(() => undefined)),
    ...entries.map((runtime) => cleanupRuntime(runtime)),
    ...startingEntries.map(async (promise) => {
      try {
        const runtime = await promise;
        await cleanupRuntime(runtime);
      } catch (err) {
        console.warn(
          "[agent-bridge] starting runtime cleanup skipped during dispose:",
          err instanceof Error ? err.message : String(err)
        );
      }
    })
  ]);

  const hubClientInstance = ctx.getHubClientIfCreated();
  if (
    shouldDetachOnly &&
    hubClientInstance &&
    entries.every((r) => typeof r.backend.detach !== "function")
  ) {
    await hubClientInstance.detach([]).catch(() => false);
  }
}
