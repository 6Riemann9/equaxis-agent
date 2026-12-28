import path from "node:path";
import type {
  AgentStreamEvent,
  ApprovalDecision,
  ApprovalItem,
  DesktopSessionInfo,
  ExecutionEnv,
  InlineReviewComment,
  ModelDescriptor,
  PermissionMode,
  PromptImageAttachment,
  SessionApprovalRuleItem,
  SessionDetailPayload,
  SessionForkParams,
  SessionForkResult,
  SessionReadRangeParams,
  SessionReadRangeResult,
  SessionRewindParams,
  SessionRewindResult,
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
  listSessionApprovalRulesAsyncOperation,
  listSessionApprovalRulesOperation,
  revokeSessionApprovalRuleOperation,
  setPermissionModeOperation
} from "./agent-bridge/prompt-runner.js";
import {
  agentAbortOperation,
  agentCompactOperation,
  agentSetModelOperation,
  agentSetThinkingLevelOperation,
  resolveDefaultPermissionModeOperation
} from "./agent-bridge/runtime-controls.js";
import {
  disposeRuntimesOperation,
  ensureRuntimeOperation,
  evictIdleRuntimesOperation,
  schedulePendingRestartTeardown,
  stopSessionRuntimeOperation,
  type EvictIdleRuntimesOptions,
  type RuntimeCoordinatorContext
} from "./agent-bridge/runtime-coordinator.js";
import {
  sessionsCreateOperation,
  sessionsListOperation,
  sessionsReadOperation
} from "./agent-bridge/session-helpers.js";
import {
  clearSessionReadRangeCache,
  extractEntryTimestampMs,
  extractProjectionMessagesWithEntryId,
  parseSessionJsonlContent,
  parseSessionJsonlFile,
  repairParentChain,
  resolveAuthorizedSessionTarget,
  sessionForkOperation,
  sessionRewindOperation,
  sessionsReadRangeOperation,
  truncateEntriesAfterIndex,
  truncateEntriesByTimestamp,
  type SessionRewindForkContext
} from "./agent-bridge/session-rewind-fork.js";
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
import { defaultSettingsPath } from "./desktop-settings.js";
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
import { collectAllowedVaultProviders } from "./project-model-guard.js";
import {
  defaultHooksConfigPath,
  defaultMcpServersPath,
  defaultUserSkillsDir
} from "./settings/shared.js";

export {
  clearSessionReadRangeCache,
  computeRuntimeConfigSignature,
  extractEntryTimestampMs,
  extractProjectionMessagesWithEntryId,
  formatToolOutput,
  mapSessionMessagesToChat,
  parseSessionJsonlContent,
  parseSessionJsonlFile,
  repairParentChain,
  resolveAuthorizedSessionTarget,
  sanitizePromptImages,
  stopRpcClientSafe,
  truncateEntriesAfterIndex,
  truncateEntriesByTimestamp,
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
  private readonly sessionFiles = new Map<string, string>();
  private readonly sessionAbortEpochs = new Map<string, number>();
  private readonly protectedSessionIds = new Set<string>();
  private readonly sessionForgottenListeners = new Set<(sessionId: string) => void>();
  private readonly permissionModeListeners = new Set<
    (sessionId: string, result: { ok: boolean; mode: PermissionMode }) => void
  >();
  private activeViewedSessionId: string | null = null;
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
  private readonly idleTtlMs: number;
  private readonly maxActiveRuntimes: number;
  private readonly runtimeSweepIntervalMs: number;
  private readonly isSessionProtectedHook?: (sessionId: string) => boolean;
  private readonly nowImpl: () => number;
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null;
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
    this.idleTtlMs = options.idleTtlMs ?? 15 * 60_000;
    this.maxActiveRuntimes = options.maxActiveRuntimes ?? 6;
    this.runtimeSweepIntervalMs = options.runtimeSweepIntervalMs ?? 60_000;
    this.isSessionProtectedHook = options.isSessionProtected;
    this.nowImpl = options.nowImpl ?? (() => Date.now());

    if (
      this.runtimeSweepIntervalMs > 0 &&
      (this.idleTtlMs > 0 || this.maxActiveRuntimes > 0)
    ) {
      this.idleSweepTimer = setInterval(() => {
        void this.evictIdleRuntimes().catch((err) => {
          console.warn(
            "[agent-bridge] periodic idle runtime sweep failed:",
            err instanceof Error ? err.message : String(err)
          );
        });
      }, this.runtimeSweepIntervalMs);
      this.idleSweepTimer.unref?.();
    }

    if (options.backendFactories) {
      for (const [kind, factory] of Object.entries(options.backendFactories)) {
        if (factory) {
          this.backendFactories.set(kind, factory);
        }
      }
    }

    this.services.onApprovalResolved(({ id, decision, responseValue }) => {
      for (const runtime of this.runtimes.values()) {
        runtime.backend.resolveApprovalDialog?.(id, decision, responseValue);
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
      sessionFiles: this.sessionFiles,
      emit: (event) => this.emit(event),
      createBackendForSession: (kind, ctx) => this.createBackendForSession(kind, ctx),
      repoRoot: this.repoRoot,
      piAgentHomeDir: this.piAgentHomeDir,
      isSandboxed: () => this.services.isSandboxed(),
      cliPathOverride: this.cliPathOverride,
      resolveManagedHubConfig: () => this.resolveManagedHubConfig(),
      getHubClientIfCreated: () => this.hubClientInstance,
      hasHubClient: () => Boolean(this.hubClientInstance),
      getOrCreateHubClient: () => this.getOrCreateHubClient(),
      nowMs: () => this.nowImpl(),
      isSessionProtected: (sessionId) => this.isSessionProtected(sessionId),
      onApprovalsCancelled: (cwd, approvalIds, reason) => {
        void this.services.dismissQueuedApprovals(cwd, approvalIds, reason).catch(() => undefined);
      },
      maxActiveRuntimes: this.maxActiveRuntimes,
      idleTtlMs: this.idleTtlMs
    };
  }

  private isSessionProtected(sessionId: string): boolean {
    if (sessionId && sessionId === this.activeViewedSessionId) return true;
    if (this.protectedSessionIds.has(sessionId)) return true;
    if (this.isSessionProtectedHook?.(sessionId)) return true;
    return false;
  }

  private recordActiveSessionView(detail: SessionDetailPayload | undefined): void {
    const sid = detail?.session?.id;
    if (!sid) return;
    this.activeViewedSessionId = sid;
    if (detail.session.path) {
      this.sessionFiles.set(sid, detail.session.path);
    }
    const runtime = this.runtimes.get(sid);
    if (runtime) {
      runtime.lastActiveAtMs = this.nowImpl();
    }
  }

  /** 设置当前显式受保护（例如分屏/视图驻留）的会话 ID 集合，防止空闲回收误杀 */
  setProtectedSessionIds(sessionIds: Iterable<string>): void {
    this.protectedSessionIds.clear();
    for (const id of sessionIds) {
      if (id) this.protectedSessionIds.add(id);
    }
  }

  /** 手动执行一次空闲 Runtime 清理（按 idleTtlMs 与 maxActiveRuntimes LRU 策略） */
  async evictIdleRuntimes(options?: EvictIdleRuntimesOptions): Promise<string[]> {
    return await evictIdleRuntimesOperation(this.getRuntimeCoordinatorContext(), options);
  }

  /** 返回当前驻留的活跃 Runtime 数量 */
  getActiveRuntimeCount(): number {
    return this.runtimes.size;
  }

  /** 返回当前驻留的活跃会话 ID 列表 */
  getActiveRuntimeIds(): string[] {
    return [...this.runtimes.keys()];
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
        client: this.getOrCreateHubClient(),
        onGapDetected: ({ sessionId }) => {
          // 事件流断层时失效该会话的 JSONL 分片缓存，确保渲染层拉取到磁盘最新状态
          const rt = this.runtimes.get(sessionId);
          if (rt?.sessionFile) clearSessionReadRangeCache(rt.sessionFile);
        }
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

  onSessionForgotten(listener: (sessionId: string) => void): () => void {
    this.sessionForgottenListeners.add(listener);
    return () => {
      this.sessionForgottenListeners.delete(listener);
    };
  }

  onPermissionModeChanged(
    listener: (sessionId: string, result: { ok: boolean; mode: PermissionMode }) => void
  ): () => void {
    this.permissionModeListeners.add(listener);
    return () => {
      this.permissionModeListeners.delete(listener);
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
    return resolveDefaultPermissionModeOperation(
      { settingsFile: this.settingsFile, services: this.services },
      cwd,
      cache
    );
  }

  getSessionPermissionMode(sessionId: string, cwd?: string, cache?: Map<string, PermissionMode>): PermissionMode {
    if (sessionId && this.sessionModes.has(sessionId)) {
      return this.sessionModes.get(sessionId)!;
    }
    return this.resolveDefaultPermissionMode(cwd, cache);
  }

  async setPermissionMode(params: { sessionId: string; cwd: string; mode: PermissionMode }) {
    const result = await setPermissionModeOperation(
      {
        repoRoot: this.repoRoot,
        settingsFile: this.settingsFile,
        services: this.services,
        runtimes: this.runtimes,
        inMemorySessions: this.inMemorySessions,
        sessionModes: this.sessionModes,
        getSessionPermissionMode: (id) => this.getSessionPermissionMode(id, params.cwd)
      },
      params
    );
    for (const listener of [...this.permissionModeListeners]) {
      try {
        listener(params.sessionId, result);
      } catch {
        // catch-ok: 隔离权限模式订阅者异常，避免阻断权限切换返回
      }
    }
    return result;
  }

  async sessionsList(params?: {
    cwd?: string;
    includeBranch?: boolean;
    includeHub?: boolean;
  }): Promise<DesktopSessionInfo[]> {
    return await sessionsListOperation(
      {
        loadPiModule: () => this.loadPiModule(),
        piAgentHomeDir: this.piAgentHomeDir,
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
    const detail = await sessionsReadOperation(
      {
        loadPiModule: () => this.loadPiModule(),
        piAgentHomeDir: this.piAgentHomeDir,
        nativeClient: this.nativeClient,
        runtimes: this.runtimes,
        inMemorySessions: this.inMemorySessions,
        authorizedSessionPaths: this.authorizedSessionPaths,
        sessionModels: this.sessionModels,
        sessionThinkingLevels: this.sessionThinkingLevels,
        getSessionPermissionMode: (id, cwd, cache) => this.getSessionPermissionMode(id, cwd, cache),
        setPermissionMode: (p) => this.setPermissionMode(p)
      },
      params
    );
    this.recordActiveSessionView(detail);
    return detail;
  }

  private getSessionRewindForkContext(): SessionRewindForkContext {
    return {
      repoRoot: this.repoRoot,
      settingsFile: this.settingsFile,
      services: this.services,
      loadPiModule: () => this.loadPiModule(),
      piAgentHomeDir: this.piAgentHomeDir,
      inMemorySessions: this.inMemorySessions,
      authorizedSessionPaths: this.authorizedSessionPaths,
      sessionFiles: this.sessionFiles,
      sessionModes: this.sessionModes,
      getSessionPermissionMode: (id, cwd, cache) => this.getSessionPermissionMode(id, cwd, cache),
      stopSessionRuntime: (sessionId) => this.stopSessionRuntime(sessionId),
      sessionsRead: (params) => this.sessionsRead(params)
    };
  }

  /** 按索引或回溯游标分段读取会话历史消息 */
  async sessionsReadRange(params: SessionReadRangeParams): Promise<SessionReadRangeResult> {
    return await sessionsReadRangeOperation(this.getSessionRewindForkContext(), params);
  }

  /** 将指定会话 `.jsonl` 历史持久化回滚到目标消息或时间戳之前 */
  async sessionRewind(params: SessionRewindParams): Promise<SessionRewindResult> {
    return await sessionRewindOperation(this.getSessionRewindForkContext(), params);
  }

  /** 从源会话当前有效分支或指定节点分叉创建独立新会话 */
  async sessionFork(params: SessionForkParams): Promise<SessionForkResult> {
    return await sessionForkOperation(this.getSessionRewindForkContext(), params);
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
    const detail = await sessionsCreateOperation(
      {
        repoRoot: this.repoRoot,
        piAgentHomeDir: this.piAgentHomeDir,
        settingsFile: this.settingsFile,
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
    this.recordActiveSessionView(detail);
    return detail;
  }

  getPendingApprovals(cwd?: string): ApprovalItem[] {
    return getPendingApprovalsOperation(this.runtimes, cwd);
  }

  listSessionApprovalRules(sessionId?: string, cwd?: string): SessionApprovalRuleItem[] {
    return listSessionApprovalRulesOperation(this.runtimes, sessionId, cwd);
  }

  async listSessionApprovalRulesAsync(
    sessionId?: string,
    cwd?: string
  ): Promise<SessionApprovalRuleItem[]> {
    return await listSessionApprovalRulesAsyncOperation(
      {
        runtimes: this.runtimes,
        resolveManagedHubConfig: () => this.resolveManagedHubConfig(),
        hasHubClient: () => Boolean(this.hubClientInstance),
        getOrCreateHubClient: () => this.getOrCreateHubClient()
      },
      sessionId,
      cwd
    );
  }

  async revokeSessionApprovalRule(params: {
    sessionId?: string;
    cwd?: string;
    id?: string;
    signature?: string;
  }): Promise<{ ok: boolean; removed: number; rules: SessionApprovalRuleItem[] }> {
    return await revokeSessionApprovalRuleOperation(this.runtimes, params, {
      resolveManagedHubConfig: () => this.resolveManagedHubConfig(),
      hasHubClient: () => Boolean(this.hubClientInstance),
      getOrCreateHubClient: () => this.getOrCreateHubClient()
    });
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
        sessionAbortEpochs: this.sessionAbortEpochs,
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
      desktopSettings,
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
    const allowedVaultProviders = collectAllowedVaultProviders({
      cwd: params.cwd,
      piAgentHomeDir: this.piAgentHomeDir,
      settingsFile: this.settingsFile,
      sessionProvider: this.sessionModels.get(params.sessionId)?.provider,
      fallbackProvider: desktopSettings.code.fallbackProvider
    });

    await ensureRuntimeOperation(this.getRuntimeCoordinatorContext(), {
      sessionId: params.sessionId,
      cwd: params.cwd,
      sessionFile: params.sessionFile ?? this.sessionFiles.get(params.sessionId),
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
      runtimeConfigSignature,
      networkProfile: desktopSettings.system.networkProfile,
      allowedVaultProviders
    });
  }

  async agentAbort(params: { sessionId: string; expectedRunStartedAtMs?: number }): Promise<void> {
    await agentAbortOperation(
      {
        runtimes: this.runtimes,
        startingRuntimes: this.startingRuntimes,
        sessionAbortEpochs: this.sessionAbortEpochs,
        nowMs: () => this.nowImpl(),
        resolveManagedHubConfig: () => this.resolveManagedHubConfig(),
        hasHubClient: () => Boolean(this.hubClientInstance),
        getOrCreateHubClient: () => this.getOrCreateHubClient()
      },
      params
    );
  }

  async agentCompact(params: { sessionId: string; customInstructions?: string }): Promise<void> {
    await agentCompactOperation({ runtimes: this.runtimes, nowMs: () => this.nowImpl() }, params);
  }

  async agentSetModel(params: {
    sessionId: string;
    provider: string;
    modelId: string;
  }): Promise<void> {
    await agentSetModelOperation(
      {
        runtimes: this.runtimes,
        sessionModels: this.sessionModels,
        piAgentHomeDir: this.piAgentHomeDir,
        nowMs: () => this.nowImpl()
      },
      params
    );
  }

  async agentSetThinkingLevel(params: { sessionId: string; level: string }): Promise<void> {
    await agentSetThinkingLevelOperation(
      {
        runtimes: this.runtimes,
        sessionThinkingLevels: this.sessionThinkingLevels,
        nowMs: () => this.nowImpl()
      },
      params
    );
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

  invalidateIdleRuntimes(options?: { terminateRemoteHub?: boolean }): void {
    const coordinatorCtx = this.getRuntimeCoordinatorContext();
    const terminateHub = options?.terminateRemoteHub ?? true;
    for (const runtime of [...this.runtimes.values()]) {
      if (runtime.isRunning || runtime.inFlightPrompts > 0 || runtime.preparingPrompts > 0) {
        runtime.pendingRestart = true;
      } else {
        // 凭据/配置变更时允许销毁空闲 Hub 会话以重建子进程环境（仅当调用方显式传 terminateRemoteHub: false 时降级为仅本地解绑）
        schedulePendingRestartTeardown(
          coordinatorCtx,
          runtime,
          runtime.backend.kind !== "hub" || terminateHub
        );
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
    this.sessionFiles.delete(sessionId);
    this.sessionAbortEpochs.delete(sessionId);
    this.protectedSessionIds.delete(sessionId);
    if (this.activeViewedSessionId === sessionId) {
      this.activeViewedSessionId = null;
    }
    for (const listener of [...this.sessionForgottenListeners]) {
      try {
        listener(sessionId);
      } catch {
        // catch-ok: 隔离会话遗忘回调异常，避免影响主清理流程
      }
    }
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
    const resolvedNewPath = path.resolve(newPath);
    this.authorizedSessionPaths.add(resolvedNewPath);
    this.sessionFiles.set(sessionId, resolvedNewPath);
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

  async resolveBackgroundApproval<D extends ApprovalDecision = "approve" | "deny">(
    approvalId: string,
    decision: D,
    sessionId?: string,
    responseValue?: string
  ): Promise<{
    ok: boolean;
    approvalId: string;
    decision: D;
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
      sessionId,
      responseValue
    );
  }

  async dispose(options?: { detachOnly?: boolean }): Promise<void> {
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
    await disposeRuntimesOperation(this.getRuntimeCoordinatorContext(), options);
  }
}
