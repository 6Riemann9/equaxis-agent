import fs from "node:fs";
import path from "node:path";
import type {
  AgentStreamEvent,
  ApprovalItem,
  DesktopSessionInfo,
  ExecutionEnv,
  InlineReviewComment,
  ModelDescriptor,
  PermissionMode,
  PromptImageAttachment,
  SessionApprovalRuleItem,
  SessionDetailPayload,
  SlashCommandItem
} from "../shared/protocol.js";
import { AcpAdapter } from "./acp-adapter.js";
import {
  formatToolOutput,
  type AgentBackend,
  type AgentBackendFactory,
  type AgentBackendFactoryContext,
  type AgentBackendKind
} from "./agent-backend.js";
import {
  getBackgroundTasksSnapshotOperation,
  resolveBackgroundApprovalOperation
} from "./agent-bridge/background-tasks.js";
import { commandsListOperation, modelsListOperation } from "./agent-bridge/catalog-helpers.js";
import {
  buildRuntimeSnapshotForCwd,
  computeRuntimeConfigSignature,
  validateExecutionEnv,
  validateSshHost
} from "./agent-bridge/config-signature.js";
import {
  mapSessionMessagesToChat,
  sanitizePromptImages
} from "./agent-bridge/message-mapper.js";
import {
  agentSendOperation,
  getPendingApprovalsOperation,
  listSessionApprovalRulesOperation,
  revokeSessionApprovalRuleOperation,
  setPermissionModeOperation
} from "./agent-bridge/prompt-runner.js";
import {
  disposeRuntimesOperation,
  ensureRuntimeOperation,
  schedulePendingRestartTeardown,
  stopSessionRuntimeOperation,
  type RuntimeCoordinatorContext
} from "./agent-bridge/runtime-coordinator.js";
import {
  sessionsCreateOperation,
  sessionsListOperation,
  sessionsReadOperation
} from "./agent-bridge/session-helpers.js";
import type {
  AgentBridgeOptions,
  BackgroundApprovalItem,
  BackgroundTaskSessionSummary,
  BackgroundTasksSnapshot,
  InMemorySessionRecord,
  ManagedSessionRuntime,
  PiCodingAgentWithSessions
} from "./agent-bridge/types.js";
import { defaultConnectorPoliciesPath } from "./desktop-extras.js";
import { defaultSettingsPath, readDesktopSettings } from "./desktop-settings.js";
import type { EquaxisServices } from "./equaxis-services.js";
import {
  EventCursorRingBuffer,
  HubDaemonBackend,
  HubDaemonClient,
  type CursoredAgentEvent,
  type EventCursorQueryResult
} from "./hub-daemon-client.js";
import type { NativeClient } from "./native-client.js";
import { importRepoModule, resolveRepoRoot } from "./paths.js";
import { PiRpcAdapter, stopRpcClientSafe } from "./pi-rpc-adapter.js";
import {
  defaultHooksConfigPath,
  defaultMcpServersPath,
  defaultUserSkillsDir
} from "./settings/shared.js";

export {
  computeRuntimeConfigSignature,
  formatToolOutput,
  mapSessionMessagesToChat,
  sanitizePromptImages,
  stopRpcClientSafe,
  validateExecutionEnv,
  validateSshHost,
  type AgentBackend,
  type AgentBackendFactory,
  type AgentBackendFactoryContext,
  type AgentBackendKind,
  type AgentBridgeOptions,
  type BackgroundApprovalItem,
  type BackgroundTaskSessionSummary,
  type BackgroundTasksSnapshot,
  type CursoredAgentEvent,
  type EventCursorQueryResult
};

const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypass"
]);

/**
 * 桌面端 Agent 会话桥接层：基于 `AgentBackend` 统一边界，默认经 `PiRpcAdapter`
 * 对接 `@earendil-works/pi-coding-agent` 与 `scripts/equaxis.mjs --mode rpc`，
 * 同时支持注册并调度 `AcpAdapter`、`HubDaemonBackend` 等后端。
 */
export class AgentBridge {
  private readonly repoRoot: string;
  private readonly nativeClient: NativeClient;
  private readonly services: EquaxisServices;
  private readonly runtimes = new Map<string, ManagedSessionRuntime>();
  private readonly startingRuntimes = new Map<string, Promise<ManagedSessionRuntime>>();
  private readonly stoppingRuntimes = new Map<string, Promise<void>>();
  private readonly inMemorySessions = new Map<string, InMemorySessionRecord>();
  private readonly authorizedSessionPaths = new Set<string>();
  private readonly sessionModes = new Map<string, PermissionMode>();
  private readonly sessionModels = new Map<string, { provider: string; modelId: string }>();
  private readonly sessionThinkingLevels = new Map<string, string>();
  private readonly sessionExecutionEnvs = new Map<string, ExecutionEnv>();
  private readonly sessionSshHosts = new Map<string, string | undefined>();
  private readonly sessionBackendKinds = new Map<string, string>();
  private readonly connectorPoliciesFile: string;
  private readonly settingsFile: string;
  private readonly mcpServersFile: string;
  private readonly hooksGlobalFile: string;
  private readonly userSkillsDir: string;
  private readonly piAgentHomeDir?: string;
  private readonly cliPathOverride?: string;
  private readonly defaultBackendKind: string;
  private readonly defaultBackendKindExplicit: boolean;
  private readonly backendFactoryOverride?: AgentBackendFactory;
  private readonly backendFactories = new Map<string, AgentBackendFactory>();
  private readonly resolveBackendKindHook?: (
    sessionId: string
  ) => AgentBackendKind | string | undefined;
  private readonly managedHubModeDefault: boolean;
  private readonly detachOnDisposeDefault: boolean;
  private readonly resolveManagedHubOptionsHook?: () => {
    enabled: boolean;
    detachOnQuit: boolean;
  };
  private hubClientInstance?: HubDaemonClient;
  private readonly eventBuffer: EventCursorRingBuffer;
  private readonly listeners = new Set<(event: AgentStreamEvent) => void>();
  private piModulePromise: Promise<PiCodingAgentWithSessions> | null = null;

  constructor(options: AgentBridgeOptions) {
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
    this.nativeClient = options.nativeClient;
    this.services = options.services;
    this.connectorPoliciesFile = options.connectorPoliciesFile ?? defaultConnectorPoliciesPath();
    this.settingsFile = options.settingsFile ?? defaultSettingsPath();
    this.mcpServersFile = options.mcpServersFile ?? defaultMcpServersPath();
    this.hooksGlobalFile =
      options.hooksGlobalFile ??
      (options.settingsFile
        ? path.join(path.dirname(path.resolve(options.settingsFile)), "hooks.json")
        : defaultHooksConfigPath());
    this.userSkillsDir = options.userSkillsDir ?? defaultUserSkillsDir();
    this.piAgentHomeDir = options.piAgentHomeDir;
    this.cliPathOverride = options.cliPath;
    this.defaultBackendKindExplicit = options.defaultBackendKind !== undefined;
    this.defaultBackendKind = options.defaultBackendKind ?? "pi";
    this.backendFactoryOverride = options.backendFactory;
    this.resolveBackendKindHook = options.resolveBackendKind;
    this.managedHubModeDefault = Boolean(options.managedHubMode);
    this.detachOnDisposeDefault = options.detachOnDispose ?? true;
    this.resolveManagedHubOptionsHook = options.resolveManagedHubOptions;
    this.hubClientInstance = options.hubClient;
    this.eventBuffer = new EventCursorRingBuffer(options.eventBufferSize);

    if (options.backendFactories) {
      for (const [kind, factory] of Object.entries(options.backendFactories)) {
        if (factory) {
          this.backendFactories.set(kind, factory);
        }
      }
    }

    this.services.onApprovalResolved(({ id, decision }) => {
      for (const runtime of this.runtimes.values()) {
        runtime.backend.resolveApprovalDialog?.(id, decision);
      }
    });
  }

  private resolveManagedHubConfig(): { enabled: boolean; detachOnQuit: boolean } {
    let dynamic: { enabled: boolean; detachOnQuit: boolean } | undefined;
    if (this.resolveManagedHubOptionsHook) {
      try {
        dynamic = this.resolveManagedHubOptionsHook();
      } catch {
        dynamic = undefined;
      }
    }
    return {
      enabled: dynamic?.enabled ?? this.managedHubModeDefault,
      detachOnQuit: dynamic?.detachOnQuit ?? this.detachOnDisposeDefault
    };
  }

  private getOrCreateHubClient(): HubDaemonClient {
    if (!this.hubClientInstance) {
      this.hubClientInstance = new HubDaemonClient({
        repoRoot: this.repoRoot,
        autoStart: true
      });
    }
    return this.hubClientInstance;
  }

  private getRuntimeCoordinatorContext(): RuntimeCoordinatorContext {
    return {
      runtimes: this.runtimes,
      startingRuntimes: this.startingRuntimes,
      stoppingRuntimes: this.stoppingRuntimes,
      inMemorySessions: this.inMemorySessions,
      authorizedSessionPaths: this.authorizedSessionPaths,
      sessionModels: this.sessionModels,
      sessionThinkingLevels: this.sessionThinkingLevels,
      emit: (event) => this.emit(event),
      createBackendForSession: (kind, ctx) => this.createBackendForSession(kind, ctx),
      repoRoot: this.repoRoot,
      isSandboxed: () => this.services.isSandboxed(),
      cliPathOverride: this.cliPathOverride,
      resolveManagedHubConfig: () => this.resolveManagedHubConfig(),
      getHubClientIfCreated: () => this.hubClientInstance,
      hasHubClient: () => Boolean(this.hubClientInstance),
      getOrCreateHubClient: () => this.getOrCreateHubClient()
    };
  }

  registerBackendFactory(kind: string, factory: AgentBackendFactory): void {
    this.backendFactories.set(kind, factory);
  }

  setSessionBackendKind(sessionId: string, kind: string): void {
    this.sessionBackendKinds.set(sessionId, kind);
  }

  getSessionBackendKind(sessionId: string): string {
    const explicit = this.sessionBackendKinds.get(sessionId);
    if (explicit) return explicit;
    const hookKind = this.resolveBackendKindHook?.(sessionId);
    if (hookKind) return hookKind;
    if (this.defaultBackendKindExplicit) return this.defaultBackendKind;
    if (this.resolveManagedHubConfig().enabled) return "hub";
    return this.defaultBackendKind;
  }

  private async loadPiModule(): Promise<PiCodingAgentWithSessions> {
    if (!this.piModulePromise) {
      this.piModulePromise = importRepoModule<PiCodingAgentWithSessions>(
        "node_modules/@earendil-works/pi-coding-agent/dist/index.js",
        this.repoRoot
      );
    }
    return this.piModulePromise;
  }

  private async createBackendForSession(
    backendKind: string,
    context: AgentBackendFactoryContext
  ): Promise<AgentBackend> {
    const registered = this.backendFactories.get(backendKind);
    if (registered) {
      return await registered(context);
    }
    if (this.backendFactoryOverride && backendKind === this.defaultBackendKind) {
      return await this.backendFactoryOverride(context);
    }
    if (backendKind === "hub") {
      return new HubDaemonBackend({
        client: this.getOrCreateHubClient()
      });
    }
    if (backendKind === "acp") {
      return new AcpAdapter({
        repoRoot: this.repoRoot,
        cwd: context.cwd,
        command: this.cliPathOverride ? process.execPath : undefined,
        args: this.cliPathOverride ? [this.cliPathOverride, "--acp"] : undefined,
        isSandboxed: () => this.services.isSandboxed()
      });
    }
    return new PiRpcAdapter({
      repoRoot: this.repoRoot,
      cliPath: this.cliPathOverride,
      isSandboxed: () => this.services.isSandboxed()
    });
  }

  onAgentEvent(listener: (event: AgentStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getEventsSince(
    sinceCursor: number = 0,
    sessionId?: string,
    limit?: number
  ): EventCursorQueryResult {
    return this.eventBuffer.getSince(sinceCursor, sessionId, limit);
  }

  getLatestEventCursor(): number {
    return this.eventBuffer.getLatestCursor();
  }

  private emit(event: AgentStreamEvent): void {
    this.eventBuffer.push(event);
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (err) {
        console.warn(
          "[agent-bridge] listener error:",
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  }

  resolveDefaultPermissionMode(cwd?: string, cache?: Map<string, PermissionMode>): PermissionMode {
    const cacheKey = cwd ? path.resolve(cwd) : undefined;
    if (cacheKey && cache?.has(cacheKey)) {
      return cache.get(cacheKey)!;
    }
    const settings = readDesktopSettings(this.settingsFile);
    const allowBypass = this.services.isSandboxed() && Boolean(settings.code.allowBypassInSandbox);
    const isAllowed = (val: unknown): val is PermissionMode =>
      typeof val === "string" &&
      VALID_PERMISSION_MODES.has(val as PermissionMode) &&
      (val !== "bypass" || allowBypass);

    let resolved: PermissionMode | undefined;
    if (cacheKey) {
      const cfgPath = path.join(cacheKey, ".pi", "equaxis.json");
      if (fs.existsSync(cfgPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as { desktop?: { defaultPermissionMode?: unknown } };
          const projMode = parsed?.desktop?.defaultPermissionMode;
          if (isAllowed(projMode)) resolved = projMode;
        } catch (err) {
          console.warn("[agent-bridge] invalid .pi/equaxis.json permission config:", err instanceof Error ? err.message : String(err));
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

  getSessionPermissionMode(sessionId: string, cwd?: string, cache?: Map<string, PermissionMode>): PermissionMode {
    if (sessionId && this.sessionModes.has(sessionId)) {
      return this.sessionModes.get(sessionId)!;
    }
    return this.resolveDefaultPermissionMode(cwd, cache);
  }

  async setPermissionMode(params: { sessionId: string; cwd: string; mode: PermissionMode }) {
    return await setPermissionModeOperation(
      {
        repoRoot: this.repoRoot,
        settingsFile: this.settingsFile,
        services: this.services,
        runtimes: this.runtimes,
        inMemorySessions: this.inMemorySessions,
        sessionModes: this.sessionModes,
        getSessionPermissionMode: (id) => this.getSessionPermissionMode(id)
      },
      params
    );
  }

  async sessionsList(params?: {
    cwd?: string;
    includeBranch?: boolean;
    includeHub?: boolean;
  }): Promise<DesktopSessionInfo[]> {
    return await sessionsListOperation(
      {
        loadPiModule: () => this.loadPiModule(),
        nativeClient: this.nativeClient,
        runtimes: this.runtimes,
        inMemorySessions: this.inMemorySessions,
        authorizedSessionPaths: this.authorizedSessionPaths,
        getSessionPermissionMode: (id, cwd, cache) => this.getSessionPermissionMode(id, cwd, cache),
        resolveManagedHubConfig: () => this.resolveManagedHubConfig(),
        hasHubClient: () => Boolean(this.hubClientInstance),
        getOrCreateHubClient: () => this.getOrCreateHubClient()
      },
      params
    );
  }

  async sessionsRead(params: {
    sessionPath: string;
    permissionMode?: PermissionMode;
  }): Promise<SessionDetailPayload> {
    return await sessionsReadOperation(
      {
        loadPiModule: () => this.loadPiModule(),
        nativeClient: this.nativeClient,
        runtimes: this.runtimes,
        inMemorySessions: this.inMemorySessions,
        authorizedSessionPaths: this.authorizedSessionPaths,
        sessionModels: this.sessionModels,
        getSessionPermissionMode: (id, cwd, cache) => this.getSessionPermissionMode(id, cwd, cache),
        setPermissionMode: (p) => this.setPermissionMode(p)
      },
      params
    );
  }

  async sessionsCreate(params: {
    cwd: string;
    isolatedWorktree?: boolean;
    branchName?: string;
    permissionMode?: PermissionMode;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
    backendKind?: AgentBackendKind | string;
  }): Promise<SessionDetailPayload> {
    return await sessionsCreateOperation(
      {
        repoRoot: this.repoRoot,
        piAgentHomeDir: this.piAgentHomeDir,
        nativeClient: this.nativeClient,
        services: this.services,
        loadPiModule: () => this.loadPiModule(),
        inMemorySessions: this.inMemorySessions,
        authorizedSessionPaths: this.authorizedSessionPaths,
        sessionModes: this.sessionModes,
        sessionModels: this.sessionModels,
        sessionExecutionEnvs: this.sessionExecutionEnvs,
        sessionSshHosts: this.sessionSshHosts,
        sessionBackendKinds: this.sessionBackendKinds,
        resolveDefaultPermissionMode: (cwd) => this.resolveDefaultPermissionMode(cwd)
      },
      params
    );
  }

  getPendingApprovals(cwd?: string): ApprovalItem[] {
    return getPendingApprovalsOperation(this.runtimes, cwd);
  }

  listSessionApprovalRules(sessionId?: string, cwd?: string): SessionApprovalRuleItem[] {
    return listSessionApprovalRulesOperation(this.runtimes, sessionId, cwd);
  }

  async revokeSessionApprovalRule(params: {
    sessionId?: string;
    cwd?: string;
    id?: string;
    signature?: string;
  }): Promise<{ ok: boolean; removed: number; rules: SessionApprovalRuleItem[] }> {
    return await revokeSessionApprovalRuleOperation(this.runtimes, params);
  }

  async agentSend(params: {
    sessionId: string;
    cwd: string;
    sessionFile?: string;
    message: string;
    permissionMode: PermissionMode;
    reviewComments?: InlineReviewComment[];
    images?: PromptImageAttachment[];
    streamingBehavior?: "steer" | "followUp";
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
    backendKind?: AgentBackendKind | string;
  }): Promise<{ accepted: boolean; disposition?: string }> {
    return await agentSendOperation(
      {
        nativeClient: this.nativeClient,
        runtimes: this.runtimes,
        sessionModels: this.sessionModels,
        sessionThinkingLevels: this.sessionThinkingLevels,
        sessionExecutionEnvs: this.sessionExecutionEnvs,
        sessionSshHosts: this.sessionSshHosts,
        sessionBackendKinds: this.sessionBackendKinds,
        connectorPoliciesFile: this.connectorPoliciesFile,
        settingsFile: this.settingsFile,
        mcpServersFile: this.mcpServersFile,
        hooksGlobalFile: this.hooksGlobalFile,
        userSkillsDir: this.userSkillsDir,
        piAgentHomeDir: this.piAgentHomeDir,
        getSessionBackendKind: (id) => this.getSessionBackendKind(id),
        setPermissionMode: (p) => this.setPermissionMode(p),
        emit: (ev) => this.emit(ev),
        getRuntimeCoordinatorContext: () => this.getRuntimeCoordinatorContext()
      },
      params
    );
  }

  /**
   * 重新挂载/接管一个已在 Hub Daemon 运行的托管会话并开始从单调游标续订事件流。
   */
  async reattachManagedSession(params: {
    sessionId: string;
    cwd: string;
    sessionFile?: string;
    permissionMode?: PermissionMode;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
  }): Promise<void> {
    const executionEnv =
      params.executionEnv !== undefined
        ? validateExecutionEnv(params.executionEnv)
        : (this.sessionExecutionEnvs.get(params.sessionId) ?? "local");
    const sshHost =
      params.sshHost !== undefined
        ? validateSshHost(params.sshHost)
        : this.sessionSshHosts.get(params.sessionId);
    const permissionMode =
      params.permissionMode ?? this.getSessionPermissionMode(params.sessionId, params.cwd);

    const {
      policySnapshot,
      projectOverrides,
      proxySnapshot,
      browserSnapshot,
      runtimeConfigSignature
    } = buildRuntimeSnapshotForCwd({
      cwd: params.cwd,
      connectorPoliciesFile: this.connectorPoliciesFile,
      settingsFile: this.settingsFile,
      mcpServersFile: this.mcpServersFile,
      hooksGlobalFile: this.hooksGlobalFile,
      userSkillsDir: this.userSkillsDir,
      piAgentHomeDir: this.piAgentHomeDir
    });

    await ensureRuntimeOperation(this.getRuntimeCoordinatorContext(), {
      sessionId: params.sessionId,
      cwd: params.cwd,
      sessionFile: params.sessionFile,
      backendKind: "hub",
      permissionMode,
      executionEnv,
      sshHost: executionEnv === "ssh" ? sshHost : undefined,
      connectorPolicySignature: policySnapshot.signature,
      connectorPoliciesJson: policySnapshot.json,
      projectEnvSignature: projectOverrides.envSignature,
      projectEnv: projectOverrides.env,
      proxySignature: proxySnapshot.signature,
      proxyConfig: proxySnapshot.config,
      browserConfigSignature: browserSnapshot.signature,
      browserConfigJson: browserSnapshot.json,
      runtimeConfigSignature
    });
  }

  async agentAbort(params: { sessionId: string }): Promise<void> {
    const runtime = this.runtimes.get(params.sessionId);
    if (runtime) {
      await runtime.backend.abort();
      return;
    }
    if (this.resolveManagedHubConfig().enabled || this.hubClientInstance) {
      try {
        const client = this.getOrCreateHubClient();
        if (this.hubClientInstance || (await client.isRunning())) {
          await client.abortSession(params.sessionId);
        }
      } catch {
        return;
      }
    }
  }

  async agentCompact(params: { sessionId: string; customInstructions?: string }): Promise<void> {
    const runtime = this.runtimes.get(params.sessionId);
    if (!runtime) {
      throw new Error("Session has no active agent process to compact");
    }
    if (!runtime.backend.compact) {
      throw new Error(`Agent backend "${runtime.backendKind}" does not support compaction`);
    }
    await runtime.backend.compact(params.customInstructions);
  }

  async agentSetModel(params: {
    sessionId: string;
    provider: string;
    modelId: string;
  }): Promise<void> {
    const prevModel = this.sessionModels.get(params.sessionId);
    const runtime = this.runtimes.get(params.sessionId);
    if (runtime) {
      if (!runtime.backend.setModel) {
        if (runtime.backend.isAlive()) {
          throw new Error(
            `当前运行后端 (${runtime.backend.kind}) 不支持会话内热切换模型，请新建会话以应用新模型`
          );
        }
      } else {
        try {
          await runtime.backend.setModel(params.provider, params.modelId);
          runtime.currentModelLabel = `${params.provider}/${params.modelId}`;
        } catch (err) {
          if (prevModel) {
            this.sessionModels.set(params.sessionId, prevModel);
          } else {
            this.sessionModels.delete(params.sessionId);
          }
          throw err;
        }
      }
    }
    this.sessionModels.set(params.sessionId, {
      provider: params.provider,
      modelId: params.modelId
    });
  }

  async agentSetThinkingLevel(params: { sessionId: string; level: string }): Promise<void> {
    const prevLevel = this.sessionThinkingLevels.get(params.sessionId);
    const runtime = this.runtimes.get(params.sessionId);
    if (runtime) {
      if (!runtime.backend.setThinkingLevel) {
        if (runtime.backend.isAlive()) {
          throw new Error(
            `当前运行后端 (${runtime.backend.kind}) 不支持会话内热切换思考深度，请新建会话以应用新设置`
          );
        }
      } else {
        try {
          await runtime.backend.setThinkingLevel(params.level);
          runtime.thinkingLevel = params.level;
        } catch (err) {
          if (prevLevel !== undefined) {
            this.sessionThinkingLevels.set(params.sessionId, prevLevel);
          } else {
            this.sessionThinkingLevels.delete(params.sessionId);
          }
          throw err;
        }
      }
    }
    this.sessionThinkingLevels.set(params.sessionId, params.level);
  }

  async modelsList(opts?: { cwd?: string }): Promise<ModelDescriptor[]> {
    return await modelsListOperation(
      {
        repoRoot: this.repoRoot,
        piAgentHomeDir: this.piAgentHomeDir,
        runtimes: this.runtimes
      },
      opts
    );
  }

  async commandsList(params: { cwd: string }): Promise<SlashCommandItem[]> {
    return await commandsListOperation(
      {
        repoRoot: this.repoRoot,
        services: this.services,
        runtimes: this.runtimes
      },
      params
    );
  }

  invalidateIdleRuntimes(): void {
    const coordinatorCtx = this.getRuntimeCoordinatorContext();
    for (const runtime of [...this.runtimes.values()]) {
      if (runtime.isRunning || runtime.inFlightPrompts > 0) {
        runtime.pendingRestart = true;
      } else {
        schedulePendingRestartTeardown(coordinatorCtx, runtime);
      }
    }
  }

  async stopSessionRuntime(sessionId: string): Promise<void> {
    await stopSessionRuntimeOperation(this.getRuntimeCoordinatorContext(), sessionId);
  }

  async stopAndForgetSession(sessionId: string): Promise<void> {
    await this.stopSessionRuntime(sessionId);

    const inMem = this.inMemorySessions.get(sessionId);
    if (inMem) {
      this.authorizedSessionPaths.delete(path.resolve(inMem.path));
      this.inMemorySessions.delete(sessionId);
    }

    this.sessionModes.delete(sessionId);
    this.sessionModels.delete(sessionId);
    this.sessionThinkingLevels.delete(sessionId);
    this.sessionExecutionEnvs.delete(sessionId);
    this.sessionSshHosts.delete(sessionId);
    this.sessionBackendKinds.delete(sessionId);
  }

  updateSessionPathAndCwd(
    sessionId: string,
    oldPath: string,
    newPath: string,
    newCwd: string
  ): void {
    if (oldPath) {
      this.authorizedSessionPaths.delete(path.resolve(oldPath));
    }
    this.authorizedSessionPaths.add(path.resolve(newPath));
    const inMem = this.inMemorySessions.get(sessionId);
    if (inMem) {
      inMem.path = path.resolve(newPath);
      inMem.cwd = path.resolve(newCwd);
      inMem.updatedAt = new Date().toISOString();
    }
  }

  async getBackgroundTasksSnapshot(): Promise<BackgroundTasksSnapshot> {
    return await getBackgroundTasksSnapshotOperation({
      runtimes: this.runtimes,
      eventBuffer: this.eventBuffer,
      resolveManagedHubConfig: () => this.resolveManagedHubConfig(),
      hasHubClient: () => Boolean(this.hubClientInstance),
      getOrCreateHubClient: () => this.getOrCreateHubClient()
    });
  }

  async resolveBackgroundApproval(
    approvalId: string,
    decision: "approve" | "deny",
    sessionId?: string
  ): Promise<{
    ok: boolean;
    approvalId: string;
    decision: "approve" | "deny";
    sessionId?: string;
  }> {
    return await resolveBackgroundApprovalOperation(
      {
        runtimes: this.runtimes,
        resolveManagedHubConfig: () => this.resolveManagedHubConfig(),
        hasHubClient: () => Boolean(this.hubClientInstance),
        getOrCreateHubClient: () => this.getOrCreateHubClient()
      },
      approvalId,
      decision,
      sessionId
    );
  }

  async dispose(options?: { detachOnly?: boolean }): Promise<void> {
    await disposeRuntimesOperation(this.getRuntimeCoordinatorContext(), options);
  }
}
