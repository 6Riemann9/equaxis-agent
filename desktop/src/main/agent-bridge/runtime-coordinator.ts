import crypto from "node:crypto";
import path from "node:path";
import { isSameFsPath } from "../../shared/path-utils.js";
import type {
  AgentStreamEvent,
  ExecutionEnv,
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
}

export function buildBackendEnv(params: EnsureRuntimeParams): Record<string, string | undefined> {
  const backendEnv: Record<string, string | undefined> = {
    ...process.env,
    ...buildDecryptedVaultEnv(),
    ...params.projectEnv,
    EQUAXIS_DESKTOP_PERMISSION_MODE: params.permissionMode,
    EQUAXIS_DESKTOP_EXECUTION_ENV: params.executionEnv,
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
  const wasRunning = runtime.isRunning;
  runtime.unsubscribeEvents();
  runtime.unsubscribeExit();
  runtime.isRunning = false;
  runtime.runStartedAtMs = null;
  try {
    await runtime.backend.stop({ terminateRemote });
  } finally {
    if (wasRunning) {
      ctx.emit({ sessionId: runtime.sessionId, type: "status", isRunning: false });
    }
  }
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

  const backendEnv = buildBackendEnv(params);
  const targetModel = params.model ?? ctx.sessionModels.get(params.sessionId);
  const targetThinking = params.thinkingLevel ?? ctx.sessionThinkingLevels.get(params.sessionId);

  const nowIsoStr = new Date().toISOString();
  const nowMs = Date.now();
  const runtime: ManagedSessionRuntime = {
    sessionId: params.sessionId,
    cwd: resolvedCwd,
    sessionFile: params.sessionFile,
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
    thinkingLevel: targetThinking
  };

  runtime.unsubscribeEvents = backend.onEvent((ev) => {
    if (ev.type === "status") {
      const nextRunning = Boolean(ev.isRunning);
      if (nextRunning && !runtime.isRunning) {
        runtime.runStartedAtMs = Date.now();
      } else if (!nextRunning && runtime.isRunning) {
        if (runtime.runStartedAtMs) {
          runtime.lastRunElapsedMs = Math.max(0, Date.now() - runtime.runStartedAtMs);
        }
        runtime.runStartedAtMs = null;
      }
      runtime.isRunning = nextRunning;
      if (!ev.isRunning && !runtime.sessionFile && backend.isAlive()) {
        void backend
          .getState()
          .then((st) => {
            if (ctx.runtimes.get(params.sessionId) !== runtime) return;
            if (st?.sessionFile) {
              runtime.sessionFile = st.sessionFile;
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
    } else if (ev.type === "message_start" && ev.modelLabel) {
      runtime.currentModelLabel = ev.modelLabel;
    }
    ctx.emit(ev);
    if (ev.type === "status" && !ev.isRunning && runtime.pendingRestart) {
      schedulePendingRestartTeardown(ctx, runtime);
    }
  });

  runtime.unsubscribeExit =
    backend.onExit?.(() => {
      if (ctx.runtimes.get(params.sessionId) !== runtime) return;
      runtime.unsubscribeEvents();
      runtime.unsubscribeExit();
      ctx.runtimes.delete(params.sessionId);
      if (runtime.isRunning) {
        runtime.isRunning = false;
        ctx.emit({ sessionId: params.sessionId, type: "status", isRunning: false });
      }
    }) ?? (() => {});

  try {
    await backend.start({
      sessionId: params.sessionId,
      cwd: resolvedCwd,
      sessionFile: params.sessionFile,
      permissionMode: params.permissionMode,
      model: targetModel,
      thinkingLevel: targetThinking,
      executionEnv: params.executionEnv,
      sshHost: params.executionEnv === "ssh" ? params.sshHost : undefined,
      env: backendEnv
    });
  } catch (err) {
    runtime.unsubscribeEvents();
    runtime.unsubscribeExit();
    throw err;
  }

  ctx.runtimes.set(params.sessionId, runtime);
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
