import type * as P from "../shared/protocol.js";
import {
  isDesktopRpcMethod,
  type DesktopRpcApi,
  type DesktopRpcMethod
} from "../shared/rpc/registry.js";
import { AgentBridge } from "./agent-bridge.js";
import { BrowserManager } from "./browser-manager.js";
import { CompanionWorkerManager } from "./companion-worker-manager.js";
import * as backgroundOps from "./desktop-runtime/background-tasks.js";
import * as checkpointOps from "./desktop-runtime/checkpoint-ops.js";
import * as fsReadOps from "./desktop-runtime/fs-read-ops.js";
import * as marketplaceOps from "./desktop-runtime/marketplace-ops.js";
import { AgentNotificationDispatcher } from "./desktop-runtime/notification-helpers.js";
import * as projectOps from "./desktop-runtime/project-session-handlers.js";
import { createDesktopRpcHandlers } from "./desktop-runtime/rpc-handlers.js";
import { createDesktopContextBuilders, createRuntimePrService, createRuntimeScheduleRunner, resolveRuntimePaths, type ResolvedRuntimePaths } from "./desktop-runtime/runtime-factories.js";
import * as settingsOps from "./desktop-runtime/settings-ops.js";
import * as swarmOps from "./desktop-runtime/swarm-ops.js";
import * as tasksOps from "./desktop-runtime/tasks-ops.js";
import type { DesktopRuntimeOptions, EquaxisAutoUpdaterOptions } from "./desktop-runtime/types.js";
import { DesktopUpdateController, readDesktopPackageVersion } from "./desktop-runtime/updater-controller.js";
import { WorkspaceAuthManager } from "./desktop-runtime/workspace-auth.js";
import * as workspaceOps from "./desktop-runtime/workspace-ops.js";
import { EquaxisServices } from "./equaxis-services.js";
import { readGitImageDiff } from "./git-image-diff.js";
import { readEvalBenchSnapshot, runMultiModelCompare, type EvalBenchLiveRunner, type ModelCompareRunner } from "./model-eval-service.js";
import { getDesktopWorkspaceTrustStatus, setDesktopWorkspaceTrust } from "./workspace-trust-service.js";
import { NativeClient } from "./native-client.js";
import type { NotificationTestTarget } from "./notifications-service.js";
import { PreviewManager } from "./preview-manager.js";
import type { PrService } from "./pr-service.js";
import type { DesktopScheduleRunner } from "./schedule-runner.js";
import { SessionIndexService } from "./session-index-service.js";
import { defaultStartupTracer, type StartupTracer } from "./startup-trace.js";
import { SshWorkspaceManager } from "./ssh-workspace-manager.js";
import { TeleportService } from "./teleport-service.js";

export type { DesktopRpcMethod, DesktopRuntimeOptions, EquaxisAutoUpdaterOptions };

/**
 * 统一桌面运行时核心：聚合 NativeClient、EquaxisServices、AgentBridge 与 PreviewManager，
 * 供 Electron IPC 与本地 HTTP/WS Bridge Server 共用，避免重复分发逻辑。
 */
export class DesktopRuntime implements DesktopRpcApi {
  readonly desktopRoot: string;
  readonly repoRoot: string;
  readonly defaultCwd: string;
  readonly nativeClient: NativeClient;
  readonly services: EquaxisServices;
  readonly agentBridge: AgentBridge;
  readonly sessionIndexService: SessionIndexService;
  readonly previewManager: PreviewManager;
  readonly browserManager: BrowserManager;
  readonly scheduleRunner: DesktopScheduleRunner;
  readonly prService: PrService;
  readonly teleportService: TeleportService;
  readonly sshWorkspaceManager: SshWorkspaceManager;
  readonly companionWorkerManager: CompanionWorkerManager;

  private readonly paths: ResolvedRuntimePaths;
  private readonly autoStartCompanionWorker: boolean;
  private readonly workspaceAuth: WorkspaceAuthManager;
  private readonly updateController: DesktopUpdateController;
  private readonly notificationDispatcher = new AgentNotificationDispatcher();
  private readonly swarmClientPool: swarmOps.SwarmOpsContext["clientPool"] = new Map();
  private readonly pickDirectoryImpl?: () => Promise<string | null>;
  private readonly modelCompareRunner?: ModelCompareRunner;
  private readonly evalBenchLiveRunner?: EvalBenchLiveRunner;
  private readonly agentEventUnsubscribe: () => void;
  private readonly startupTracer: StartupTracer;
  private readonly contexts: ReturnType<typeof createDesktopContextBuilders>;
  private readonly rpcHandlers: DesktopRpcApi &
    Record<DesktopRpcMethod, (params: any) => Promise<unknown>>;

  constructor(options: DesktopRuntimeOptions = {}) {
    this.paths = resolveRuntimePaths(options);
    this.desktopRoot = this.paths.desktopRoot;
    this.repoRoot = this.paths.repoRoot;
    this.defaultCwd = this.paths.defaultCwd;
    this.pickDirectoryImpl = options.pickDirectoryImpl;
    this.modelCompareRunner = options.modelCompareRunner;
    this.evalBenchLiveRunner = options.evalBenchLiveRunner;
    this.startupTracer = options.startupTracer ?? defaultStartupTracer;
    this.teleportService =
      options.teleportService ??
      new TeleportService({
        stateDir: this.paths.teleportStateDir,
        repoRoot: this.paths.repoRoot
      });

    const appVersion = options.appVersion || readDesktopPackageVersion(this.desktopRoot);
    const notificationDeps = {
      isWindowFocused: options.isWindowFocused,
      showNativeNotification: options.showNativeNotification,
      flashAttention: options.flashAttention,
      fetchImpl: options.notificationFetchImpl
    };

    this.workspaceAuth = new WorkspaceAuthManager({
      defaultCwd: this.defaultCwd,
      projectsFile: this.paths.projectsFile,
      scratchSessionsDir: this.paths.scratchSessionsDir,
      repoRoot: this.repoRoot
    });
    this.updateController = new DesktopUpdateController({
      appVersion,
      settingsFile: this.paths.settingsFile,
      autoUpdaterOptions: options.autoUpdaterOptions,
      legacyFetchImpl: options.notificationFetchImpl,
      updaterInstallDeps: options.updaterInstallDeps
    });
    this.sshWorkspaceManager = new SshWorkspaceManager({ sshConfigFile: this.paths.sshConfigFile, transport: options.sshWorkspaceTransport, repoRoot: this.repoRoot });

    this.nativeClient = new NativeClient({ desktopRoot: this.desktopRoot, repoRoot: this.repoRoot });
    this.services = new EquaxisServices({ repoRoot: this.repoRoot });
    this.autoStartCompanionWorker = Boolean(options.autoStartCompanionWorker);
    this.companionWorkerManager = new CompanionWorkerManager({ repoRoot: this.repoRoot, ...(options.piAgentHomeDir ? { piAgentHomeDir: options.piAgentHomeDir } : {}), ...(options.companionWorkerOptions ?? {}) });
    this.sessionIndexService = new SessionIndexService({
      dbPath: this.paths.sessionIndexDbPath,
      piAgentHomeDir: options.piAgentHomeDir,
      sqliteLoader: options.sessionIndexSqliteLoader,
      workerScriptPath: options.sessionIndexWorkerPath,
      desktopRoot: this.desktopRoot
    });
    if (options.autoStartSessionIndexWatcher) {
      void this.sessionIndexService.startBackgroundWatch().catch((err) => {
        console.warn("[desktop-runtime] background session watch failed:", err instanceof Error ? err.message : String(err));
      });
    }
    this.agentBridge = new AgentBridge({
      repoRoot: this.repoRoot,
      nativeClient: this.nativeClient,
      services: this.services,
      connectorPoliciesFile: this.paths.connectorPoliciesFile,
      settingsFile: this.paths.settingsFile,
      ...(options.piAgentHomeDir ? { piAgentHomeDir: options.piAgentHomeDir } : {}),
      cliPath: options.agentCliPath,
      ...(options.hubClient ? { hubClient: options.hubClient } : {}),
      ...(options.eventBufferSize ? { eventBufferSize: options.eventBufferSize } : {}),
      resolveManagedHubOptions: () => {
        const sys = settingsOps.readCurrentSettings(this.paths.settingsFile).system;
        return { enabled: Boolean(sys.hubDaemonManaged), detachOnQuit: sys.detachOnQuit !== false };
      }
    });
    this.agentEventUnsubscribe = this.agentBridge.onAgentEvent((event) => {
      fsReadOps.registerReadOnlyPathsFromEvent(this.workspaceAuth, event);
      void this.notificationDispatcher.handleEvent(event, (input) => this.notificationsDispatch(input));
    });
    this.previewManager = new PreviewManager({ repoRoot: this.repoRoot });
    this.browserManager = new BrowserManager({ repoRoot: this.repoRoot, settingsFile: this.paths.settingsFile, controllerOptions: options.browserControllerOptions });
    this.prService = createRuntimePrService({ options, nativeClient: this.nativeClient, services: this.services, workspaceAuth: this.workspaceAuth });

    this.workspaceAuth.restoreSavedProjectsOnStartup();
    this.workspaceAuth.authorizeWorkspace(this.defaultCwd);
    this.workspaceAuth.authorizeDirectoryOnly(this.paths.scratchSessionsDir);
    this.workspaceAuth.authorizeCoworkFoldersFromSettings(
      settingsOps.readCurrentSettings(this.paths.settingsFile)
    );

    this.scheduleRunner = createRuntimeScheduleRunner({
      options,
      schedulesFile: this.paths.schedulesFile,
      scheduleRunsFile: this.paths.scheduleRunsFile,
      services: this.services,
      nativeClient: this.nativeClient,
      agentBridge: this.agentBridge,
      workspaceAuth: this.workspaceAuth,
      notificationsDispatch: (input) => this.notificationsDispatch(input)
    });
    if (options.autoStartScheduleRunner !== false) {
      this.scheduleRunner.start();
    }
    this.contexts = createDesktopContextBuilders({
      repoRoot: this.repoRoot,
      paths: this.paths,
      piAgentHomeDir: options.piAgentHomeDir,
      pickDirectoryImpl: this.pickDirectoryImpl,
      workspaceAuth: this.workspaceAuth,
      agentBridge: this.agentBridge,
      sessionIndexService: this.sessionIndexService,
      nativeClient: this.nativeClient,
      services: this.services,
      browserManager: this.browserManager,
      teleportService: this.teleportService,
      scheduleRunner: this.scheduleRunner,
      onSettingsChanged: options.onSettingsChanged,
      notificationDeps,
      voiceSttDeps: options.voiceSttDeps,
      voiceTranscribeImpl: options.voiceTranscribeImpl,
      sideChatCliRunner: options.sideChatCliRunner
    });
    this.rpcHandlers = createDesktopRpcHandlers(this);
  }

  getAuthorizedWorkspaceRoots(): string[] {
    return this.workspaceAuth.getAuthorizedWorkspaceRoots();
  }

  assertAuthorizedWorkspace(cwd: string | undefined, label: string = "cwd"): string {
    return this.workspaceAuth.assertAuthorizedWorkspace(cwd, label);
  }

  async switchWorkspace(params: { cwd: string }): Promise<{ ok: boolean; cwd: string }> {
    return this.workspaceAuth.switchWorkspace(params);
  }

  recordWorkspace(cwd: string | undefined): void {
    this.workspaceAuth.recordWorkspace(cwd);
  }

  async getBootstrap(): Promise<P.BootstrapPayload> {
    const [engineHealth, versions] = await Promise.all([
      this.nativeClient.health(),
      Promise.resolve(this.services.getVersions())
    ]);
    return {
      defaultCwd: this.defaultCwd,
      equaxisVersion: versions.equaxisVersion,
      piVersion: versions.piVersion,
      sandboxed: this.services.isSandboxed(),
      engineHealth,
      recentWorkspaces: [...this.workspaceAuth.recentWorkspaces]
    };
  }

  async pickDirectory(): Promise<string | null> {
    if (!this.pickDirectoryImpl) return null;
    const selected = await this.pickDirectoryImpl();
    if (selected) this.workspaceAuth.authorizeWorkspace(selected);
    return selected;
  }

  async fsTree(params: { root: string; relPath?: string; depth?: number; includeAll?: boolean }): Promise<P.FileTreeNode[]> {
    return await fsReadOps.readWorkspaceOrExternalTree(this.workspaceAuth, this.nativeClient, params);
  }

  async fsSearch(params: { root: string; query: string; limit?: number }): Promise<P.FileSearchResult> {
    return await this.nativeClient.fsSearch({ ...params, root: this.assertAuthorizedWorkspace(params.root, "root") });
  }

  isAuthorizedReadPath(targetPath: string): boolean { return this.workspaceAuth.isReadOnlyPreviewPath(targetPath); }

  async fsRead(params: { root: string; relPath: string; absPath?: string; maxBytes?: number }): Promise<P.FileReadResult> {
    return await fsReadOps.readWorkspaceOrExternalFile(this.workspaceAuth, this.nativeClient, params);
  }

  async fsAuthorizeReadOnly(params: { targetPath: string }): Promise<{ ok: boolean; authorizedPath: string | null }> {
    return fsReadOps.authorizeReadOnlyTarget(this.workspaceAuth, params?.targetPath ?? "");
  }

  async fsWrite(params: { root: string; relPath: string; content: string }): Promise<P.FileWriteResult> {
    return await this.nativeClient.fsWrite({ ...params, root: this.assertAuthorizedWorkspace(params.root, "root") });
  }

  async gitStatus(params: { cwd: string }): Promise<P.GitStatusResult> {
    return await this.nativeClient.gitStatus({ cwd: this.assertAuthorizedWorkspace(params.cwd) });
  }

  async gitDiff(params: { cwd: string; filePath?: string; staged?: boolean }): Promise<P.GitDiffResult> {
    return await this.nativeClient.gitDiff({ ...params, cwd: this.assertAuthorizedWorkspace(params.cwd) });
  }
  async gitImageDiff(params: { cwd: string; filePath: string; oldPath?: string }): Promise<P.GitImageDiffResult> {
    return readGitImageDiff({ ...params, cwd: this.assertAuthorizedWorkspace(params.cwd) });
  }

  async gitWorktrees(params: { cwd: string }): Promise<P.GitWorktreeInfo[]> {
    return await workspaceOps.gitWorktreesOperation(this.contexts.getWorkspaceOpsContext(), params);
  }

  async gitWorktreeCreate(params: { cwd: string; branch: string; dirName?: string; includeSync?: boolean }): Promise<P.GitWorktreeCreateResult> {
    return await workspaceOps.gitWorktreeCreateOperation(this.contexts.getWorkspaceOpsContext(), params);
  }

  async gitWorktreeRemove(params: { cwd: string; worktreePath: string; force?: boolean }): Promise<{ ok: boolean }> {
    return await this.nativeClient.gitWorktreeRemove({ ...params, cwd: this.assertAuthorizedWorkspace(params.cwd) });
  }

  async gitDiscard(params: { cwd: string; filePath: string }): Promise<{ ok: boolean }> {
    return await this.nativeClient.gitDiscard({ ...params, cwd: this.assertAuthorizedWorkspace(params.cwd) });
  }

  async gitDiscardHunk(params: { cwd: string; filePath: string; hunkIndex: number; oldStart?: number; newStart?: number; staged?: boolean }): Promise<{ ok: boolean }> {
    return await this.nativeClient.gitDiscardHunk({ ...params, cwd: this.assertAuthorizedWorkspace(params.cwd) });
  }

  async prStatus(params: { cwd: string }): Promise<P.PrStatusSnapshot> {
    return await this.prService.getPrStatus({ cwd: this.assertAuthorizedWorkspace(params.cwd) });
  }

  async prAutofix(params: P.PrAutofixInput): Promise<P.PrAutofixResult> {
    return await this.prService.runAutofix({ ...params, cwd: this.assertAuthorizedWorkspace(params.cwd) });
  }

  async prAutoMerge(params: P.PrAutoMergeInput): Promise<P.PrAutoMergeResult> {
    return await this.prService.autoMerge({ ...params, cwd: this.assertAuthorizedWorkspace(params.cwd) });
  }

  async ptySpawn(params: { cwd: string; cols: number; rows: number; shell?: string }): Promise<P.PtySpawnResult> {
    return await this.nativeClient.ptySpawn({ ...params, cwd: this.assertAuthorizedWorkspace(params.cwd) });
  }

  async ptyWrite(params: { id: string; dataBase64: string }): Promise<void> {
    await this.nativeClient.ptyWrite(params);
  }

  async ptyResize(params: { id: string; cols: number; rows: number }): Promise<void> {
    await this.nativeClient.ptyResize(params);
  }

  async ptyKill(params: { id: string }): Promise<void> {
    await this.nativeClient.ptyKill(params);
  }

  onPtyData(listener: (event: P.PtyDataEvent) => void): () => void {
    return this.nativeClient.onPtyData(listener);
  }

  onPtyExit(listener: (event: P.PtyExitEvent) => void): () => void {
    return this.nativeClient.onPtyExit(listener);
  }

  async setPermissionMode(params: { sessionId: string; cwd: string; mode: P.PermissionMode }): Promise<P.PermissionCheckResult> {
    const res = await this.agentBridge.setPermissionMode({ ...params, cwd: this.assertAuthorizedWorkspace(params.cwd) });
    this.workspaceAuth.setSessionZenMode(params.sessionId, params.mode === "zen");
    return res;
  }

  /** 拉取工作区或全项目会话列表（全量模式跳过 git 分支探测以避免阻塞） */
  async sessionsList(params?: { cwd?: string }): Promise<P.DesktopSessionInfo[]> {
    if (params?.cwd) {
      return await this.agentBridge.sessionsList({ cwd: this.assertAuthorizedWorkspace(params.cwd) });
    }
    return await this.agentBridge.sessionsList({ includeBranch: false, includeHub: true });
  }

  async sessionsRead(params: { sessionPath: string; permissionMode?: P.PermissionMode }): Promise<P.SessionDetailPayload> {
    const detail = await this.agentBridge.sessionsRead(params);
    if (detail?.session?.cwd) this.workspaceAuth.authorizeWorkspace(detail.session.cwd);
    fsReadOps.registerReadOnlyPathsFromMessages(this.workspaceAuth, detail?.messages);
    return detail;
  }

  /** 按索引或回溯游标分段读取会话历史消息 */
  async sessionsReadRange(params: P.SessionReadRangeParams): Promise<P.SessionReadRangeResult> {
    const result = await this.agentBridge.sessionsReadRange(params);
    fsReadOps.registerReadOnlyPathsFromSessionRange(this.workspaceAuth, result);
    return result;
  }

  /** 持久化回滚指定会话历史并同步会话索引与工作区授权 */
  async sessionRewind(params: P.SessionRewindParams): Promise<P.SessionRewindResult> {
    const normalizedParams = params?.cwd?.trim()
      ? { ...params, cwd: this.assertAuthorizedWorkspace(params.cwd) }
      : params;
    const result = await this.agentBridge.sessionRewind(normalizedParams);
    if (result.sessionPath) {
      this.sessionIndexService.getStore().syncSessionFile(result.sessionPath);
    }
    if (result.detail?.session?.cwd) {
      this.workspaceAuth.authorizeWorkspace(result.detail.session.cwd);
    }
    fsReadOps.registerReadOnlyPathsFromMessages(this.workspaceAuth, result.detail?.messages);
    return result;
  }

  /** 从指定会话节点分叉创建独立新会话并同步索引与工作区授权 */
  async sessionFork(params: P.SessionForkParams): Promise<P.SessionForkResult> {
    const normalizedParams = params?.cwd?.trim()
      ? { ...params, cwd: this.assertAuthorizedWorkspace(params.cwd) }
      : params;
    const result = await this.agentBridge.sessionFork(normalizedParams);
    if (result.session?.path) {
      this.sessionIndexService.getStore().syncSessionFile(result.session.path);
    }
    if (result.session?.cwd) {
      this.workspaceAuth.authorizeWorkspace(result.session.cwd);
    }
    return result;
  }

  async sessionsCreate(params: { cwd: string; isolatedWorktree?: boolean; branchName?: string; permissionMode?: P.PermissionMode; executionEnv?: P.ExecutionEnv; sshHost?: string }): Promise<P.SessionDetailPayload> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    const detail = await this.agentBridge.sessionsCreate({ ...params, cwd });
    if (detail?.session?.cwd) this.workspaceAuth.authorizeWorkspace(detail.session.cwd);
    return detail;
  }

  async agentSend(params: { sessionId: string; cwd: string; sessionFile?: string; message: string; permissionMode: P.PermissionMode; reviewComments?: P.InlineReviewComment[]; images?: P.PromptImageAttachment[]; streamingBehavior?: "steer" | "followUp"; model?: { provider: string; modelId: string }; thinkingLevel?: string; executionEnv?: P.ExecutionEnv; sshHost?: string }): Promise<{ accepted: boolean; disposition?: string }> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    this.workspaceAuth.setSessionZenMode(params.sessionId, params.permissionMode === "zen");
    const lock = await this.teleportService.getStatusSafe(params.sessionId);
    if (lock?.locked && lock.holder && lock.holder !== "desktop") {
      throw new Error(
        `TELEPORT_LOCK_HELD: Session "${params.sessionId}" is locked by "${lock.holder}" (seq=${lock.seq}). Release or teleport back to desktop before sending.`
      );
    }
    return await this.agentBridge.agentSend({ ...params, cwd });
  }

  async agentAbort(params: { sessionId: string }): Promise<void> {
    await this.agentBridge.agentAbort(params);
  }

  async agentCompact(params: { sessionId: string; customInstructions?: string }): Promise<void> {
    await this.agentBridge.agentCompact(params);
  }

  async agentSetModel(params: { sessionId: string; provider: string; modelId: string }): Promise<void> {
    await this.agentBridge.agentSetModel(params);
  }

  async agentSetThinkingLevel(params: { sessionId: string; level: string }): Promise<void> {
    await this.agentBridge.agentSetThinkingLevel(params);
  }

  async modelsList(): Promise<P.ModelDescriptor[]> {
    return await this.agentBridge.modelsList({ cwd: this.workspaceAuth.getActiveWorkspaceCwd() });
  }

  async commandsList(params: { cwd: string }): Promise<P.SlashCommandItem[]> {
    return await this.agentBridge.commandsList({ cwd: this.assertAuthorizedWorkspace(params.cwd) });
  }

  onAgentEvent(listener: (event: P.AgentStreamEvent) => void): () => void {
    return this.agentBridge.onAgentEvent(listener);
  }

  async harnessSnapshot(params: { cwd: string }): Promise<P.HarnessSnapshotData> {
    return await this.services.harnessSnapshot(this.assertAuthorizedWorkspace(params.cwd));
  }

  async memoryStats(params: { cwd: string }): Promise<P.MemoryStatsData> {
    return await this.services.memoryStats(this.assertAuthorizedWorkspace(params.cwd));
  }

  async memorySearch(params: { cwd: string; query: string; limit?: number }): Promise<P.MemorySearchItem[]> {
    return await this.services.memorySearch(this.assertAuthorizedWorkspace(params.cwd), params.query, params.limit);
  }

  async memoryGraph(params: { cwd: string; limit?: number }): Promise<P.MemoryGraphData> {
    return await this.services.memoryGraph(this.assertAuthorizedWorkspace(params.cwd), params.limit);
  }

  async memoryEntity(params: { cwd: string; entity: string }): Promise<P.MemoryEntityDetail> {
    return await this.services.memoryEntity(this.assertAuthorizedWorkspace(params.cwd), params.entity);
  }

  async approvalsList(params: { cwd: string }): Promise<P.ApprovalItem[]> {
    return await backgroundOps.approvalsListOperation(
      { workspaceAuth: this.workspaceAuth, services: this.services, agentBridge: this.agentBridge },
      params
    );
  }

  async approvalsResolve(params: { cwd: string; id: string; decision: P.ApprovalDecision; sessionId?: string; responseValue?: string }): Promise<{ ok: boolean; rememberedRule?: P.SessionApprovalRuleItem }> {
    return await backgroundOps.approvalsResolveOperation(
      { workspaceAuth: this.workspaceAuth, services: this.services, agentBridge: this.agentBridge },
      params
    );
  }

  async sessionApprovalRulesList(params: { sessionId?: string; cwd?: string }): Promise<P.SessionApprovalRuleItem[]> {
    const cwd = params.cwd?.trim() ? this.assertAuthorizedWorkspace(params.cwd) : undefined;
    return await this.agentBridge.listSessionApprovalRulesAsync(params.sessionId, cwd);
  }

  async sessionApprovalRulesRevoke(params: { sessionId?: string; cwd?: string; id?: string; signature?: string }): Promise<{ ok: boolean; removed: number; rules: P.SessionApprovalRuleItem[] }> {
    const cwd = params.cwd?.trim() ? this.assertAuthorizedWorkspace(params.cwd) : undefined;
    return await this.agentBridge.revokeSessionApprovalRule({ ...params, cwd });
  }

  async backgroundTasksSnapshot(params?: { cwd?: string }): Promise<P.BackgroundTasksSnapshot> {
    return await backgroundOps.backgroundTasksSnapshotOperation(
      { workspaceAuth: this.workspaceAuth, defaultCwd: this.defaultCwd, uiStateFile: this.paths.uiStateFile, services: this.services, agentBridge: this.agentBridge },
      params
    );
  }

  async backgroundApprovalResolve(params: P.BackgroundApprovalResolveInput): Promise<P.BackgroundApprovalResolveResult> {
    return await backgroundOps.backgroundApprovalResolveOperation(
      { workspaceAuth: this.workspaceAuth, defaultCwd: this.defaultCwd, services: this.services, agentBridge: this.agentBridge },
      params
    );
  }

  async agentEventsDelta(params?: { since?: number; sessionId?: string; limit?: number }): Promise<P.AgentEventsDeltaPayload> {
    return backgroundOps.agentEventsDeltaOperation(this.agentBridge, params);
  }

  async previewState(params: { cwd: string }): Promise<P.PreviewServerState> {
    return this.previewManager.getState(this.assertAuthorizedWorkspace(params.cwd));
  }

  async previewStart(params: { cwd: string; scriptName?: string }): Promise<P.PreviewServerState> {
    return await this.previewManager.start(this.assertAuthorizedWorkspace(params.cwd), params.scriptName);
  }

  async previewStop(params: { cwd: string }): Promise<P.PreviewServerState> {
    return await this.previewManager.stop(this.assertAuthorizedWorkspace(params.cwd));
  }

  async previewOpenTarget(params: { cwd: string; target: string }): Promise<P.PreviewServerState> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.previewManager.openTarget(cwd, String(params?.target ?? ""), {
      isPathAllowed: (candidate) => this.workspaceAuth.isAuthorizedPath(candidate)
    });
  }

  onPreviewEvent(listener: (state: P.PreviewServerState) => void): () => void {
    return this.previewManager.onPreviewEvent(listener);
  }

  async sessionMetaList(): Promise<Record<string, P.SessionMetaOverride>> {
    return workspaceOps.sessionMetaListOperation(this.contexts.getWorkspaceOpsContext());
  }

  async sessionMetaUpdate(params: { sessionId: string; patch: P.SessionMetaOverride }): Promise<Record<string, P.SessionMetaOverride>> {
    return workspaceOps.sessionMetaUpdateOperation(this.contexts.getWorkspaceOpsContext(), params);
  }

  async sessionTeleport(params: P.TeleportSessionInput): Promise<P.TeleportSessionResult> {
    return await workspaceOps.sessionTeleportOperation(this.contexts.getWorkspaceOpsContext(), params);
  }

  async sessionTeleportStatus(params: { sessionId: string }): Promise<P.TeleportLockState> {
    return await this.teleportService.getStatus(params?.sessionId);
  }

  async sessionTeleportRelease(params: { sessionId: string; expectedSeq?: number; holderId?: string; force?: boolean }): Promise<P.TeleportReleaseResult> {
    return await this.teleportService.releaseSession(params);
  }

  async sshHostsList(): Promise<P.SshHostEntry[]> {
    return workspaceOps.sshHostsListOperation(this.contexts.getWorkspaceOpsContext());
  }
  sshWorkspaceConnect = (params: P.SshWorkspaceConnectParams) => this.sshWorkspaceManager.connect(params);
  sshWorkspaceDisconnect = (params?: { reason?: string }) => this.sshWorkspaceManager.disconnect(params);
  sshWorkspaceStatus = (params?: { checkHealth?: boolean }) => this.sshWorkspaceManager.getStatus(params);
  sshWorkspaceListFiles = (params?: P.SshWorkspaceListFilesParams) => this.sshWorkspaceManager.listRemoteFiles(params);

  async scheduledList(params: { cwd: string }): Promise<P.ScheduledTaskItem[]> {
    return await workspaceOps.scheduledListOperation(this.contexts.getWorkspaceOpsContext(), params);
  }

  async scheduledUpsert(params: { cwd: string; task: Omit<P.ScheduledTaskItem, "source"> }): Promise<P.ScheduledTaskItem[]> {
    return await workspaceOps.scheduledUpsertOperation(this.contexts.getWorkspaceOpsContext(), params);
  }

  async scheduledDelete(params: { cwd: string; id: string }): Promise<P.ScheduledTaskItem[]> {
    return await workspaceOps.scheduledDeleteOperation(this.contexts.getWorkspaceOpsContext(), params);
  }

  async schedulesRunNow(params: { cwd: string; id: string }): Promise<{ ok: boolean; task: P.ScheduledTaskItem; tasks: P.ScheduledTaskItem[] }> {
    return await workspaceOps.schedulesRunNowOperation(this.contexts.getWorkspaceOpsContext(), params);
  }

  async scheduledRunHistory(params: { cwd: string; taskId?: string; limit?: number }): Promise<P.ScheduledRunHistoryResult> {
    return await workspaceOps.scheduledRunHistoryOperation(this.contexts.getWorkspaceOpsContext(), params);
  }

  companionOverview = (params: { cwd: string }): Promise<P.CompanionOverviewData> =>
    this.companionWorkerManager.buildOverview(this.services, this.assertAuthorizedWorkspace(params.cwd));

  companionSubmitTask = (params: { cwd: string; teammate: string; instruction: string; priority?: number }): Promise<{ ok: boolean; task: P.CompanionTaskSummary; overview: P.CompanionOverviewData }> =>
    this.companionWorkerManager.submitTaskAndAutoStart(this.services, this.assertAuthorizedWorkspace(params.cwd), params, this.autoStartCompanionWorker);

  companionWorkerStart = (params: { cwd: string }): Promise<{ ok: boolean; worker: P.CompanionWorkerStatus; overview: P.CompanionOverviewData }> =>
    this.companionWorkerManager.startAndOverview(this.services, this.assertAuthorizedWorkspace(params.cwd));

  companionWorkerStop = (params: { cwd: string }): Promise<{ ok: boolean; worker: P.CompanionWorkerStatus; overview: P.CompanionOverviewData }> =>
    this.companionWorkerManager.stopAndOverview(this.services, this.assertAuthorizedWorkspace(params.cwd));

  async connectorPoliciesGet(): Promise<P.ConnectorPolicyMap> {
    return workspaceOps.connectorPoliciesGetOperation(this.contexts.getWorkspaceOpsContext());
  }

  async connectorPoliciesSet(params: { policies: P.ConnectorPolicyMap }): Promise<P.ConnectorPolicyMap> {
    return workspaceOps.connectorPoliciesSetOperation(this.contexts.getWorkspaceOpsContext(), params);
  }

  async hooksGet(params: { cwd: string }): Promise<P.HooksConfigData> {
    return await settingsOps.hooksGetOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async hooksSave(params: { cwd: string; hooks: P.HookRuleRecord[]; scope?: P.HookRuleScope }): Promise<P.HooksConfigData> {
    return await settingsOps.hooksSaveOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async sideChatAsk(params: { cwd: string; question: string; mainContextSummary: string }): Promise<{ reply: string; degraded?: boolean; reason?: string }> {
    return await workspaceOps.sideChatAskOperation(this.contexts.getWorkspaceOpsContext(), params);
  }

  async settingsGet(): Promise<P.DesktopSettings> {
    return settingsOps.readCurrentSettings(this.paths.settingsFile);
  }

  async settingsUpdate(params: { patch: P.DesktopSettingsPatch }): Promise<P.DesktopSettings> {
    return settingsOps.settingsUpdateOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async privacyOverview(params: { cwd: string }): Promise<P.PrivacyOverviewData> {
    return await settingsOps.privacyOverviewOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async usageSummary(params: { cwd: string; days?: 7 | 30 | 90 }): Promise<P.UsageSummaryData> {
    return await settingsOps.usageSummaryOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async storageStats(params: { cwd: string }): Promise<P.StorageStatsData> {
    return await settingsOps.storageStatsOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async storageClearCache(params: { cwd: string; target: "logs" | "cache" }): Promise<P.StorageStatsData> {
    return await settingsOps.storageClearCacheOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async mcpServersGet(params: { cwd: string }): Promise<P.McpConfigData> {
    return await settingsOps.mcpServersGetOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async mcpServersSave(params: { cwd: string; servers: P.McpServerEntry[]; rawJson?: string }): Promise<P.McpConfigData> {
    return await settingsOps.mcpServersSaveOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async skillsList(params: { cwd: string }): Promise<P.SkillItem[]> {
    return await settingsOps.skillsListOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async skillsUpsert(params: { cwd: string; skill: P.SkillUpsertInput }): Promise<P.SkillItem[]> {
    return await settingsOps.skillsUpsertOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async skillsDelete(params: { cwd: string; filePath: string }): Promise<P.SkillItem[]> {
    return await settingsOps.skillsDeleteOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async extensionsList(params: { cwd: string }): Promise<P.ExtensionsListData> {
    return await settingsOps.extensionsListOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async extensionsUpdate(params: { cwd: string; profile?: "raw" | "minimal" | "full"; extensionId?: string; enabled?: boolean }): Promise<P.ExtensionsListData> {
    return await settingsOps.extensionsUpdateOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async settingsExport(params: { cwd: string; includeSessions?: boolean }): Promise<P.SettingsExportBundle> {
    return await settingsOps.settingsExportOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async settingsImport(params: { cwd: string; bundle: unknown }): Promise<P.SettingsImportResult> {
    return settingsOps.settingsImportOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async settingsVoiceTranscribe(params: P.VoiceTranscribeInput): Promise<P.VoiceTranscribeResult> {
    return await settingsOps.settingsVoiceTranscribeOperation(this.contexts.getSettingsOpsContext(), params);
  }

  modelsConfigGet = (params: { cwd: string }) => settingsOps.modelsConfigGetOperation(this.contexts.getSettingsOpsContext(), params);
  modelsProviderUpsert = (params: { cwd: string; provider: P.ModelProviderUpsertInput }) => settingsOps.modelsProviderUpsertOperation(this.contexts.getSettingsOpsContext(), params);
  modelsProviderDelete = (params: { cwd: string; providerId: string }) => settingsOps.modelsProviderDeleteOperation(this.contexts.getSettingsOpsContext(), params);
  modelsSlotUpdate = (params: { cwd: string; slotId: P.ModelSlotId; provider?: string; model?: string; clear?: boolean }) => settingsOps.modelsSlotUpdateOperation(this.contexts.getSettingsOpsContext(), params);
  modelsProviderTest = (params: P.ModelConnectionTestInput) => settingsOps.modelsProviderTestOperation(this.contexts.getSettingsOpsContext(), params);

  async modelsCompare(params: P.MultiModelCompareInput): Promise<P.MultiModelCompareResult> {
    const cwd = this.assertAuthorizedWorkspace(params?.cwd);
    return await runMultiModelCompare({ ...params, cwd }, { repoRoot: this.repoRoot, piAgentHomeDir: this.sessionIndexService.piAgentHomeDir, modelRunner: this.modelCompareRunner });
  }

  async evalBenchSnapshot(params?: { cwd?: string; runLive?: boolean }): Promise<P.EvalBenchSnapshotResult> {
    const cwd = params?.cwd?.trim() ? this.assertAuthorizedWorkspace(params.cwd) : this.defaultCwd;
    return await readEvalBenchSnapshot({ cwd, repoRoot: this.repoRoot, runLive: Boolean(params?.runLive), runLiveImpl: this.evalBenchLiveRunner });
  }

  async projectsList(): Promise<P.RegisteredProjectItem[]> {
    return await projectOps.projectsListOperation(this.contexts.getProjectSessionContext());
  }

  async projectsAdd(params?: { path?: string; name?: string; createIfMissing?: boolean }): Promise<{ project: P.RegisteredProjectItem | null; projects: P.RegisteredProjectItem[]; canceled?: boolean }> {
    return await projectOps.projectsAddOperation(this.contexts.getProjectSessionContext(), params);
  }

  async projectsUpdate(params: { projectPath: string; name?: string; pinned?: boolean }): Promise<P.RegisteredProjectItem[]> {
    return await projectOps.projectsUpdateOperation(this.contexts.getProjectSessionContext(), params);
  }

  async projectsRemove(params: { projectPath?: string; projectPaths?: string[]; pruneMissing?: boolean }): Promise<P.RegisteredProjectItem[]> {
    return await projectOps.projectsRemoveOperation(this.contexts.getProjectSessionContext(), params);
  }

  async projectConfigGet(params: { projectPath: string }): Promise<P.ProjectConfigData> {
    return await projectOps.projectConfigGetOperation(this.contexts.getProjectSessionContext(), params);
  }

  async projectConfigUpdate(params: { projectPath: string; patch: P.ProjectConfigPatch }): Promise<P.ProjectConfigData> {
    return await projectOps.projectConfigUpdateOperation(this.contexts.getProjectSessionContext(), params);
  }

  async sessionsListAll(params?: { query?: string; filter?: "all" | "unassigned" | "archived" }): Promise<P.GlobalSessionEntry[]> {
    return await projectOps.sessionsListAllOperation(this.contexts.getProjectSessionContext(), params);
  }

  async sessionsSearch(params: P.SessionSearchParams): Promise<P.SessionSearchResult> {
    return await projectOps.sessionsSearchOperation(this.contexts.getProjectSessionContext(), params);
  }

  async sessionsDelete(params: { sessionIds: string[] }): Promise<{ ok: boolean; deletedIds: string[]; errors: Array<{ sessionId: string; error: string }> }> {
    return await projectOps.sessionsDeleteOperation(this.contexts.getProjectSessionContext(), params);
  }

  async sessionsReassign(params: { sessionId: string; targetCwd: string }): Promise<{ ok: boolean; session: P.GlobalSessionEntry }> {
    return await projectOps.sessionsReassignOperation(this.contexts.getProjectSessionContext(), params);
  }

  async sessionsExport(params: { sessionId: string; format: "json" | "markdown" | "html"; saveToDisk?: boolean }): Promise<P.SessionExportResult> {
    return await projectOps.sessionsExportOperation(this.contexts.getProjectSessionContext(), params);
  }

  async sessionsCreateUnassigned(params?: { permissionMode?: P.PermissionMode; executionEnv?: P.ExecutionEnv; sshHost?: string }): Promise<P.SessionDetailPayload> {
    return await projectOps.sessionsCreateUnassignedOperation(this.contexts.getProjectSessionContext(), params);
  }

  async notificationsDispatch(params: P.NotificationDispatchInput): Promise<P.NotificationDispatchResult> {
    return await settingsOps.notificationsDispatchOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async notificationsTest(params?: { channel?: NotificationTestTarget }): Promise<P.NotificationDispatchResult> {
    return await settingsOps.notificationsTestOperation(this.contexts.getSettingsOpsContext(), params);
  }

  async systemCheckUpdates(params?: { channel?: "stable" | "beta" }): Promise<P.UpdateCheckResult> {
    return await this.updateController.checkUpdates(params);
  }

  async systemDownloadUpdate(params?: { channel?: "stable" | "beta"; requireSha256?: boolean; baseFilePath?: string }): Promise<P.UpdateDownloadResult> {
    return await this.updateController.downloadUpdate(params);
  }

  async systemInstallUpdate(params?: { channel?: "stable" | "beta" }): Promise<P.UpdateInstallResult> {
    return await this.updateController.installUpdate(params);
  }

  async workspaceTrustStatus(params?: { cwd?: string }): Promise<P.WorkspaceTrustStatus> {
    const target = params?.cwd ? this.workspaceAuth.assertAuthorizedWorkspace(params.cwd) : this.workspaceAuth.getActiveWorkspaceCwd();
    return getDesktopWorkspaceTrustStatus(target, { settingsFile: this.paths.settingsFile });
  }

  async workspaceTrustSet(params: { cwd: string; trusted: boolean }): Promise<P.WorkspaceTrustStatus> {
    const target = this.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
    return setDesktopWorkspaceTrust(target, Boolean(params.trusted), { settingsFile: this.paths.settingsFile });
  }

  async systemDiagnostics(): Promise<P.SystemDiagnosticsSnapshot> {
    return {
      startupTrace: this.startupTracer.snapshot(),
      platform: process.platform,
      nodeVersion: process.version,
      electronVersion: process.versions.electron ?? null,
      uptimeMs: Math.round(process.uptime() * 1000)
    };
  }

  async startupMarkRendererFirstPaint(
    _params?: { paintedAtMs?: number }
  ): Promise<{ recorded: boolean; startupTrace: P.StartupTraceSnapshot }> {
    return { recorded: this.startupTracer.mark("rendererFirstPaint"), startupTrace: this.startupTracer.snapshot() };
  }

  async diagnosticsExportBundle(params?: P.DiagnosticBundleExportInput): Promise<P.DiagnosticBundleExportResult> {
    const extra = { desktopRoot: this.desktopRoot, startupTrace: this.startupTracer.snapshot() };
    return await settingsOps.diagnosticsExportBundleOperation(this.contexts.getSettingsOpsContext(), params, extra);
  }

  async invokeRpc(method: string, params: unknown): Promise<unknown> {
    if (!isDesktopRpcMethod(method)) {
      throw new Error(`Unknown RPC method: ${method}`);
    }
    const normalizedParams = params && typeof params === "object" && !Array.isArray(params) ? params : {};
    return await this.rpcHandlers[method](normalizedParams);
  }

  browserStatus = (): Promise<P.BrowserRuntimeStatus> => this.browserManager.getStatus();
  browserDetect = (): Promise<P.DetectedBrowserEntry[]> => this.browserManager.detectBrowsers();
  browserTestConnection = (params?: { override?: Partial<P.DesktopBrowserSettings> }): Promise<P.BrowserConnectionTestResult> =>
    this.browserManager.testConnection(params?.override);
  browserLaunch = (): Promise<P.BrowserRuntimeStatus> => this.browserManager.launch();
  browserStop = (): Promise<P.BrowserRuntimeStatus> => this.browserManager.stop();
  browserNavigate = (params: { url: string }): Promise<P.BrowserNavigateResult> =>
    this.browserManager.navigate(String(params?.url ?? ""));
  browserScreenshot = (params?: { fullPage?: boolean }): Promise<P.BrowserScreenshotResult> =>
    this.browserManager.screenshot(Boolean(params?.fullPage));
  browserClearProfile = (): Promise<{ cleared: boolean; profileDir: string }> =>
    this.browserManager.clearProfile();

  private getTasksOpsContext(): tasksOps.TasksOpsContext {
    return { repoRoot: this.repoRoot, defaultCwd: this.defaultCwd, workspaceAuth: this.workspaceAuth };
  }

  tasksGet = (params: Parameters<DesktopRpcApi["tasksGet"]>[0]) => tasksOps.tasksGetOperation(this.getTasksOpsContext(), params);
  tasksUpdate = (params: Parameters<DesktopRpcApi["tasksUpdate"]>[0]) => tasksOps.tasksUpdateOperation(this.getTasksOpsContext(), params);
  tasksClear = (params: Parameters<DesktopRpcApi["tasksClear"]>[0]) => tasksOps.tasksClearOperation(this.getTasksOpsContext(), params);
  marketplaceCatalog = (params: Parameters<DesktopRpcApi["marketplaceCatalog"]>[0]) => marketplaceOps.marketplaceCatalogOperation({ repoRoot: this.repoRoot, defaultCwd: this.defaultCwd, workspaceAuth: this.workspaceAuth }, params);
  marketplaceReview = (params: Parameters<DesktopRpcApi["marketplaceReview"]>[0]) => marketplaceOps.marketplaceReviewOperation({ repoRoot: this.repoRoot, defaultCwd: this.defaultCwd, workspaceAuth: this.workspaceAuth }, params);
  marketplaceInstall = (params: Parameters<DesktopRpcApi["marketplaceInstall"]>[0]) => marketplaceOps.marketplaceInstallOperation({ repoRoot: this.repoRoot, defaultCwd: this.defaultCwd, workspaceAuth: this.workspaceAuth }, params);
  marketplaceRollback = (params: Parameters<DesktopRpcApi["marketplaceRollback"]>[0]) => marketplaceOps.marketplaceRollbackOperation({ repoRoot: this.repoRoot, defaultCwd: this.defaultCwd, workspaceAuth: this.workspaceAuth }, params);

  private getCheckpointOpsContext(): checkpointOps.CheckpointOpsContext {
    return { repoRoot: this.repoRoot, nativeClient: this.nativeClient, workspaceAuth: this.workspaceAuth };
  }

  checkpointList = (params: Parameters<DesktopRpcApi["checkpointList"]>[0]) =>
    checkpointOps.checkpointListOperation(this.getCheckpointOpsContext(), params);
  checkpointDiff = (params: Parameters<DesktopRpcApi["checkpointDiff"]>[0]) =>
    checkpointOps.checkpointDiffOperation(this.getCheckpointOpsContext(), params);
  checkpointRestore = (params: Parameters<DesktopRpcApi["checkpointRestore"]>[0]) =>
    checkpointOps.checkpointRestoreOperation(this.getCheckpointOpsContext(), params);

  private getSwarmOpsContext(): swarmOps.SwarmOpsContext {
    return { repoRoot: this.repoRoot, defaultCwd: this.defaultCwd, nativeClient: this.nativeClient, workspaceAuth: this.workspaceAuth, clientPool: this.swarmClientPool };
  }

  swarmList = (params?: Parameters<DesktopRpcApi["swarmList"]>[0]) =>
    swarmOps.swarmListOperation(this.getSwarmOpsContext(), params);
  swarmOverview = (params: Parameters<DesktopRpcApi["swarmOverview"]>[0]) =>
    swarmOps.swarmOverviewOperation(this.getSwarmOpsContext(), params);
  swarmBoardRead = (params: Parameters<DesktopRpcApi["swarmBoardRead"]>[0]) =>
    swarmOps.swarmBoardReadOperation(this.getSwarmOpsContext(), params);
  swarmPost = (params: Parameters<DesktopRpcApi["swarmPost"]>[0]) =>
    swarmOps.swarmPostOperation(this.getSwarmOpsContext(), params);
  swarmSwitchModel = (params: Parameters<DesktopRpcApi["swarmSwitchModel"]>[0]) =>
    swarmOps.swarmSwitchModelOperation(this.getSwarmOpsContext(), params);
  swarmKillWorker = (params: Parameters<DesktopRpcApi["swarmKillWorker"]>[0]) =>
    swarmOps.swarmKillWorkerOperation(this.getSwarmOpsContext(), params);
  swarmWorktreeDiff = (params: Parameters<DesktopRpcApi["swarmWorktreeDiff"]>[0]) =>
    swarmOps.swarmWorktreeDiffOperation(this.getSwarmOpsContext(), params);
  swarmWorktreeMerge = (params: Parameters<DesktopRpcApi["swarmWorktreeMerge"]>[0]) =>
    swarmOps.swarmWorktreeMergeOperation(this.getSwarmOpsContext(), params);

  async dispose(): Promise<void> {
    this.agentEventUnsubscribe();
    await this.scheduleRunner.stop().catch(() => false);
    const detachOnly = settingsOps.readCurrentSettings(this.paths.settingsFile).system.detachOnQuit !== false;
    await Promise.allSettled([
      swarmOps.disposeSwarmClients(this.swarmClientPool),
      this.companionWorkerManager.dispose(),
      this.agentBridge.dispose({ detachOnly }),
      this.previewManager.dispose(),
      this.browserManager.dispose(),
      this.sshWorkspaceManager.dispose(),
      this.sessionIndexService.dispose(),
      this.nativeClient.dispose()
    ]);
  }
}
