import fs from "node:fs";
import path from "node:path";
import type {
  AgentEventsDeltaPayload,
  AgentStreamEvent,
  ApprovalDecision,
  ApprovalItem,
  BackgroundApprovalItem,
  BackgroundApprovalResolveInput,
  BackgroundApprovalResolveResult,
  BackgroundSessionTaskItem,
  BackgroundTasksSnapshot,
  BootstrapPayload,
  BrowserConnectionTestResult,
  BrowserNavigateResult,
  BrowserRuntimeStatus,
  BrowserScreenshotResult,
  CompanionOverviewData,
  CompanionTaskSummary,
  ConnectorPolicyMap,
  DesktopBrowserSettings,
  DesktopSessionInfo,
  DesktopSettings,
  DesktopSettingsPatch,
  DetectedBrowserEntry,
  ExecutionEnv,
  ExtensionsListData,
  FileReadResult,
  FileSearchResult,
  FileTreeNode,
  FileWriteResult,
  GitDiffResult,
  GitStatusResult,
  GitWorktreeCreateResult,
  GitWorktreeInfo,
  GlobalSessionEntry,
  HarnessSnapshotData,
  HookRuleRecord,
  HookRuleScope,
  HooksConfigData,
  InlineReviewComment,
  McpConfigData,
  McpServerEntry,
  MemoryEntityDetail,
  MemoryGraphData,
  MemorySearchItem,
  MemoryStatsData,
  ModelConnectionTestInput,
  ModelConnectionTestResult,
  ModelDescriptor,
  ModelProviderUpsertInput,
  ModelsConfigSnapshot,
  ModelSlotId,
  NotificationDispatchInput,
  NotificationDispatchResult,
  PermissionCheckResult,
  PermissionMode,
  PrAutoMergeInput,
  PrAutoMergeResult,
  PrAutofixInput,
  PrAutofixResult,
  PreviewServerState,
  PrivacyOverviewData,
  ProjectConfigData,
  ProjectConfigPatch,
  PromptImageAttachment,
  PrStatusSnapshot,
  PtyDataEvent,
  PtyExitEvent,
  PtySpawnResult,
  RegisteredProjectItem,
  ScheduledRunHistoryResult,
  ScheduledTaskItem,
  SessionApprovalRuleItem,
  SessionDetailPayload,
  SessionExportResult,
  SessionMetaOverride,
  SettingsExportBundle,
  SettingsImportResult,
  SkillItem,
  SkillUpsertInput,
  SlashCommandItem,
  SshHostEntry,
  StorageStatsData,
  TeleportLockState,
  TeleportReleaseResult,
  TeleportSessionInput,
  TeleportSessionResult,
  UpdateCheckResult,
  UpdateDownloadResult,
  UsageSummaryData,
  VoiceTranscribeInput,
  VoiceTranscribeResult
} from "../shared/protocol.js";
import {
  isDesktopRpcMethod,
  type DesktopRpcApi,
  type DesktopRpcMethod
} from "../shared/rpc/registry.js";
import { AgentBridge } from "./agent-bridge.js";
import type { HubDaemonClient } from "./hub-daemon-client.js";
import { BrowserManager } from "./browser-manager.js";
import {
  askSideChat,
  defaultConnectorPoliciesPath,
  defaultSchedulesPath,
  defaultSshConfigPath,
  defaultUiStatePath,
  deleteScheduledTask,
  listScheduledTasks,
  listSessionMeta,
  listSshHosts,
  readConnectorPolicies,
  removeSessionMetaEntries,
  type SideChatCliRunner,
  updateSessionMeta,
  upsertScheduledTask,
  writeConnectorPolicies
} from "./desktop-extras.js";
import {
  clearStorageTarget,
  defaultHooksConfigPath,
  defaultMcpServersPath,
  defaultSettingsPath,
  defaultUserSkillsDir,
  deleteDesktopSkill,
  exportSettingsBundle,
  getPrivacyOverview,
  getStorageStats,
  getUsageSummary,
  importSettingsBundle,
  listDesktopSkills,
  listExtensionsAndProfile,
  readDesktopHooksConfig,
  readDesktopSettings,
  readMcpConfig,
  saveDesktopHooksConfig,
  saveMcpServers,
  updateDesktopSettings,
  updateExtensionsOrProfile,
  upsertDesktopSkill
} from "./desktop-settings.js";
import {
  AutoUpdaterError,
  DEFAULT_GITHUB_OWNER,
  DEFAULT_GITHUB_REPO,
  EquaxisAutoUpdater,
  normalizeUpdateChannel,
  type AutoUpdaterOptions,
  type UpdateChannel,
  type UpdateCheckResult as AutoUpdaterCheckResult
} from "./auto-updater.js";
import { EquaxisServices } from "./equaxis-services.js";
import {
  deleteModelProvider,
  getModelsConfigSnapshot,
  testModelProviderConnection,
  updateModelSlot,
  upsertModelProvider
} from "./model-config-service.js";
import { NativeClient } from "./native-client.js";
import {
  checkDesktopUpdates,
  dispatchDesktopNotification,
  testDesktopNotification,
  type NotificationDispatchDeps,
  type NotificationTestTarget
} from "./notifications-service.js";
import { resolveDesktopRoot, resolveRepoRoot } from "./paths.js";
import { PreviewManager } from "./preview-manager.js";
import { PrService, type PrExecImpl } from "./pr-service.js";
import { TeleportService } from "./teleport-service.js";
import { transcribeVoiceAudio, type VoiceSttDeps } from "./voice-stt-service.js";
import {
  defaultScheduleRunsPath,
  queryScheduledRunHistory
} from "./schedule-history.js";
import {
  captureGitWorktreePatch,
  type CaptureWorktreePatchHook,
  DesktopScheduleRunner,
  type ScheduleExecutionContext,
  type ScheduleExecutionResult
} from "./schedule-runner.js";
import {
  buildGlobalSessionEntries,
  defaultProjectsFilePath,
  defaultScratchSessionsDir,
  deleteSessionFileSafe,
  enrichRegisteredProjects,
  formatSessionExport,
  getPiEncodedSessionDir,
  getProjectConfig,
  isExistingDirectory,
  isRootFilesystemPath,
  normalizePathForCompare,
  readProjectRegistry,
  reassignSessionFileSafe,
  removeProjectsFromRegistry,
  updateProjectConfig,
  updateProjectInRegistry,
  upsertProjectInRegistry
} from "./projects-service.js";

export type { DesktopRpcMethod };
export type EquaxisAutoUpdaterOptions = AutoUpdaterOptions;

export interface DesktopRuntimeOptions {
  desktopRoot?: string;
  repoRoot?: string;
  defaultCwd?: string;
  pickDirectoryImpl?: () => Promise<string | null>;
  uiStateFile?: string;
  sshConfigFile?: string;
  schedulesFile?: string;
  scheduleRunsFile?: string;
  connectorPoliciesFile?: string;
  settingsFile?: string;
  hooksGlobalFile?: string;
  mcpServersFile?: string;
  userSkillsDir?: string;
  piAgentHomeDir?: string;
  projectsFile?: string;
  scratchSessionsDir?: string;
  onSettingsChanged?: (settings: DesktopSettings) => void;
  isWindowFocused?: () => boolean;
  showNativeNotification?: NotificationDispatchDeps["showNativeNotification"];
  flashAttention?: () => void;
  notificationFetchImpl?: typeof fetch;
  voiceSttDeps?: VoiceSttDeps;
  voiceTranscribeImpl?: (
    input: VoiceTranscribeInput,
    voiceSettings: NonNullable<DesktopSettings["voice"]>
  ) => Promise<VoiceTranscribeResult>;
  appVersion?: string;
  agentCliPath?: string;
  hubClient?: HubDaemonClient;
  eventBufferSize?: number;
  browserControllerOptions?: Record<string, unknown>;
  sideChatCliRunner?: SideChatCliRunner;
  scheduleRunnerExecutor?: (
    context: ScheduleExecutionContext
  ) => Promise<void | ScheduleExecutionResult>;
  scheduleCaptureWorktreePatch?: CaptureWorktreePatchHook;
  autoStartScheduleRunner?: boolean;
  prExecImpl?: PrExecImpl;
  prService?: PrService;
  teleportStateDir?: string;
  teleportService?: TeleportService;
  autoUpdaterOptions?: Partial<EquaxisAutoUpdaterOptions>;
}

/**
 * 统一桌面运行时核心：聚合 NativeClient、EquaxisServices、AgentBridge 与 PreviewManager，
 * 供 Electron IPC 与本地 HTTP/WS Bridge Server 共用，避免重复分发逻辑。
 */
export class DesktopRuntime {
  readonly desktopRoot: string;
  readonly repoRoot: string;
  readonly defaultCwd: string;
  private activeWorkspaceCwd: string;
  readonly nativeClient: NativeClient;
  readonly services: EquaxisServices;
  readonly agentBridge: AgentBridge;
  readonly previewManager: PreviewManager;
  readonly browserManager: BrowserManager;
  readonly scheduleRunner: DesktopScheduleRunner;
  readonly prService: PrService;
  readonly teleportService: TeleportService;

  private readonly recentWorkspaces: string[] = [];
  private readonly authorizedWorkspaces = new Set<string>();
  private readonly registeredWorkspaceRoots = new Set<string>();
  private readonly pickDirectoryImpl?: () => Promise<string | null>;
  private readonly uiStateFile: string;
  private readonly sshConfigFile: string;
  private readonly schedulesFile: string;
  private readonly scheduleRunsFile: string;
  private readonly connectorPoliciesFile: string;
  private readonly settingsFile: string;
  private readonly hooksGlobalFile: string;
  private readonly mcpServersFile: string;
  private readonly userSkillsDir: string;
  private readonly piAgentHomeDir?: string;
  private readonly projectsFile: string;
  private readonly scratchSessionsDir: string;
  private readonly onSettingsChanged?: (settings: DesktopSettings) => void;
  private readonly notificationDeps: NotificationDispatchDeps;
  private readonly voiceSttDeps?: VoiceSttDeps;
  private readonly voiceTranscribeImpl?: DesktopRuntimeOptions["voiceTranscribeImpl"];
  private readonly appVersion: string;
  private readonly recentNotifiedErrors = new Map<string, number>();
  private readonly agentEventUnsubscribe: () => void;
  private readonly sideChatCliRunner?: SideChatCliRunner;
  private readonly autoUpdaterOptions?: Partial<EquaxisAutoUpdaterOptions>;
  private readonly autoUpdaters = new Map<UpdateChannel, EquaxisAutoUpdater>();
  private readonly cachedUpdateChecks = new Map<UpdateChannel, AutoUpdaterCheckResult>();
  private lastCheckedUpdateChannel: UpdateChannel = "stable";

  constructor(options: DesktopRuntimeOptions = {}) {
    this.desktopRoot = options.desktopRoot ?? resolveDesktopRoot();
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
    this.defaultCwd = path.resolve(
      options.defaultCwd ??
        process.env.EQUAXIS_DESKTOP_CWD?.trim() ??
        process.env.EQUAXIS_PROJECT_ROOT?.trim() ??
        this.repoRoot
    );
    this.activeWorkspaceCwd = this.defaultCwd;
    this.pickDirectoryImpl = options.pickDirectoryImpl;
    this.uiStateFile = options.uiStateFile ?? defaultUiStatePath();
    this.sshConfigFile = options.sshConfigFile ?? defaultSshConfigPath();
    this.schedulesFile = options.schedulesFile ?? defaultSchedulesPath();
    this.connectorPoliciesFile = options.connectorPoliciesFile ?? defaultConnectorPoliciesPath();
    this.settingsFile = options.settingsFile ?? defaultSettingsPath();
    this.mcpServersFile = options.mcpServersFile ?? defaultMcpServersPath();
    this.userSkillsDir = options.userSkillsDir ?? defaultUserSkillsDir();
    this.piAgentHomeDir = options.piAgentHomeDir;
    const customStateAnchor =
      options.uiStateFile ??
      options.settingsFile ??
      options.schedulesFile ??
      options.connectorPoliciesFile ??
      options.hooksGlobalFile ??
      options.mcpServersFile ??
      options.scheduleRunsFile;
    const customStateRoot = customStateAnchor
      ? path.dirname(path.resolve(customStateAnchor))
      : null;
    this.hooksGlobalFile =
      options.hooksGlobalFile ??
      (customStateRoot ? path.join(customStateRoot, "hooks.json") : defaultHooksConfigPath());
    this.voiceSttDeps = options.voiceSttDeps;
    this.voiceTranscribeImpl = options.voiceTranscribeImpl;
    this.scheduleRunsFile =
      options.scheduleRunsFile ??
      (customStateRoot
        ? path.join(customStateRoot, "desktop-schedule-runs.json")
        : defaultScheduleRunsPath());
    this.projectsFile =
      options.projectsFile ??
      (customStateRoot
        ? path.join(customStateRoot, "desktop-projects.json")
        : defaultProjectsFilePath());
    this.scratchSessionsDir = path.resolve(
      options.scratchSessionsDir ??
        (customStateRoot
          ? path.join(customStateRoot, "scratch-sessions")
          : defaultScratchSessionsDir())
    );
    const resolvedTeleportStateDir =
      options.teleportStateDir ??
      (customStateRoot ? path.join(customStateRoot, "teleport") : undefined);
    this.teleportService =
      options.teleportService ??
      new TeleportService({ stateDir: resolvedTeleportStateDir });
    this.onSettingsChanged = options.onSettingsChanged;
    this.notificationDeps = {
      isWindowFocused: options.isWindowFocused,
      showNativeNotification: options.showNativeNotification,
      flashAttention: options.flashAttention,
      fetchImpl: options.notificationFetchImpl
    };
    this.sideChatCliRunner = options.sideChatCliRunner;
    this.autoUpdaterOptions = options.autoUpdaterOptions;
    if (options.autoUpdaterOptions?.channel !== undefined) {
      try {
        this.lastCheckedUpdateChannel = normalizeUpdateChannel(options.autoUpdaterOptions.channel);
      } catch {
        this.lastCheckedUpdateChannel = "stable";
      }
    }

    this.nativeClient = new NativeClient({
      desktopRoot: this.desktopRoot,
      repoRoot: this.repoRoot
    });
    this.services = new EquaxisServices({ repoRoot: this.repoRoot });
    this.agentBridge = new AgentBridge({
      repoRoot: this.repoRoot,
      nativeClient: this.nativeClient,
      services: this.services,
      connectorPoliciesFile: this.connectorPoliciesFile,
      settingsFile: this.settingsFile,
      ...(this.piAgentHomeDir ? { piAgentHomeDir: this.piAgentHomeDir } : {}),
      cliPath: options.agentCliPath,
      ...(options.hubClient ? { hubClient: options.hubClient } : {}),
      ...(options.eventBufferSize ? { eventBufferSize: options.eventBufferSize } : {}),
      resolveManagedHubOptions: () => {
        const sys = this.readCurrentSettings().system;
        return {
          enabled: Boolean(sys.hubDaemonManaged),
          detachOnQuit: sys.detachOnQuit !== false
        };
      }
    });
    this.appVersion = options.appVersion || this.readPackageVersion(this.desktopRoot);
    this.agentEventUnsubscribe = this.agentBridge.onAgentEvent((event) => {
      void this.handleAgentNotificationEvent(event);
    });
    this.previewManager = new PreviewManager({ repoRoot: this.repoRoot });
    this.browserManager = new BrowserManager({
      repoRoot: this.repoRoot,
      settingsFile: this.settingsFile,
      controllerOptions: options.browserControllerOptions
    });
    this.prService =
      options.prService ??
      new PrService({
        execImpl: options.prExecImpl,
        createWorktreeImpl: async ({ cwd, branch }) => {
          try {
            const res = await this.nativeClient.gitWorktreeCreate({
              cwd,
              branch,
              includeSync: true
            });
            if (res.ok && res.path) {
              this.authorizeWorkspace(res.path);
            }
            return { ok: res.ok, path: res.path };
          } catch (err) {
            return {
              ok: false,
              error: err instanceof Error ? err.message : String(err)
            };
          }
        },
        resolveEquaxisGateImpl: async (cwd) => {
          try {
            const snap = await this.services.harnessSnapshot(cwd);
            return Boolean(snap.ok && snap.doctor?.ok);
          } catch {
            return false;
          }
        }
      });

    this.restoreSavedProjectsOnStartup();
    this.authorizeWorkspace(this.defaultCwd);
    this.authorizeDirectoryOnly(this.scratchSessionsDir);
    this.authorizeCoworkFoldersFromSettings(readDesktopSettings(this.settingsFile));

    this.scheduleRunner = new DesktopScheduleRunner({
      services: this.services,
      schedulesFile: this.schedulesFile,
      historyFile: this.scheduleRunsFile,
      getWorkspaces: () => [...this.registeredWorkspaceRoots],
      createWorktree: async ({ cwd, branch, includeSync }) => {
        const res = await this.nativeClient.gitWorktreeCreate({ cwd, branch, includeSync });
        if (res.ok && res.path) {
          this.authorizeWorkspace(res.path);
        }
        return { ok: res.ok, path: res.path, branch: res.branch };
      },
      captureWorktreePatch:
        options.scheduleCaptureWorktreePatch ??
        (async ({ runCwd, maxPatchBytes }) =>
          await captureGitWorktreePatch(runCwd, maxPatchBytes)),
      onRunRecorded: (record) => {
        if (record.status === "budget_exceeded") {
          void this.notificationsDispatch({
            event: "agentError",
            title: `定时任务预算超限 · ${record.taskName}`,
            body:
              record.error ??
              `费用 $${record.costUsd.toFixed(4)} 超出预算上限`
          }).catch(() => undefined);
        }
      },
      executor: async (context) => {
        const runExecutor =
          options.scheduleRunnerExecutor ??
          (async ({ task, runCwd }: ScheduleExecutionContext): Promise<ScheduleExecutionResult> => {
            const created = await this.agentBridge.sessionsCreate({
              cwd: runCwd,
              permissionMode: "default"
            });
            await this.agentBridge.agentSend({
              sessionId: created.session.id,
              cwd: runCwd,
              sessionFile: created.session.path,
              message: task.prompt,
              permissionMode: "default"
            });
            return this.readSessionUsageMetricsSafe(created.session.path);
          });
        try {
          const result = await runExecutor(context);
          const budgetLimit =
            typeof context.task.maxBudgetUsd === "number" &&
            Number.isFinite(context.task.maxBudgetUsd)
              ? context.task.maxBudgetUsd
              : undefined;
          const costUsd =
            result && typeof result === "object" && typeof result.costUsd === "number"
              ? result.costUsd
              : 0;
          if (budgetLimit === undefined || costUsd <= budgetLimit) {
            await this.notificationsDispatch({
              event: "scheduleCompleted",
              title: `定时任务完成 · ${context.task.name}`,
              body: context.runCwd
            }).catch(() => undefined);
          }
          return result;
        } catch (err) {
          await this.notificationsDispatch({
            event: "agentError",
            title: `定时任务失败 · ${context.task.name}`,
            body: err instanceof Error ? err.message : String(err)
          }).catch(() => undefined);
          throw err;
        }
      }
    });
    if (options.autoStartScheduleRunner !== false) {
      this.scheduleRunner.start();
    }
  }

  private readSessionUsageMetricsSafe(sessionPath?: string): ScheduleExecutionResult {
    if (!sessionPath || !fs.existsSync(sessionPath)) {
      return { costUsd: 0 };
    }
    try {
      const st = fs.statSync(sessionPath);
      if (!st.isFile() || st.size > 8 * 1024 * 1024) {
        return { costUsd: 0 };
      }
      const lines = fs.readFileSync(sessionPath, "utf8").split(/\r?\n/);
      let costUsd = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as Record<string, any>;
          const msg = rec.type === "message" && rec.message ? rec.message : rec;
          if (!msg || msg.role !== "assistant" || !msg.usage) continue;
          const u = msg.usage as Record<string, any>;
          costUsd += Math.max(0, Number(u.cost?.total ?? 0) || 0);
          inputTokens += Math.max(0, Number(u.inputTokens ?? u.input ?? 0) || 0);
          outputTokens += Math.max(0, Number(u.outputTokens ?? u.output ?? 0) || 0);
        } catch {
          // 忽略单行解析异常
        }
      }
      return {
        costUsd: Number(costUsd.toFixed(6)),
        ...(inputTokens > 0 ? { inputTokens: Math.floor(inputTokens) } : {}),
        ...(outputTokens > 0 ? { outputTokens: Math.floor(outputTokens) } : {})
      };
    } catch {
      return { costUsd: 0 };
    }
  }

  private resolveCanonicalOrAbs(targetDir: string): string {
    const resolved = path.resolve(targetDir);
    try {
      return fs.realpathSync.native(resolved);
    } catch {
      return resolved;
    }
  }

  private isInsideAuthorizedRoot(authRoot: string, target: string): boolean {
    const rel = path.relative(authRoot, target);
    if (rel === "") return true;
    return !rel.startsWith("..") && !path.isAbsolute(rel);
  }

  private isScratchWorkspace(cwd: string | undefined): boolean {
    if (!cwd) return false;
    return (
      normalizePathForCompare(cwd) === normalizePathForCompare(this.scratchSessionsDir)
    );
  }

  private authorizeDirectoryOnly(cwd: string | undefined): string | null {
    if (!cwd) return null;
    const resolved = path.resolve(cwd);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    this.authorizedWorkspaces.add(resolved);
    this.authorizedWorkspaces.add(canonical);
    return resolved;
  }

  private restoreSavedProjectsOnStartup(): void {
    const saved = readProjectRegistry(this.projectsFile);
    for (const project of saved) {
      if (!isExistingDirectory(project.path) || isRootFilesystemPath(project.path)) {
        continue;
      }
      const resolved = path.resolve(project.path);
      const canonical = this.resolveCanonicalOrAbs(resolved);
      this.authorizedWorkspaces.add(resolved);
      this.authorizedWorkspaces.add(canonical);
      this.registeredWorkspaceRoots.add(resolved);
      if (
        this.recentWorkspaces.length < 8 &&
        !this.recentWorkspaces.includes(resolved)
      ) {
        this.recentWorkspaces.push(resolved);
      }
    }
  }

  private authorizeWorkspace(cwd: string | undefined): string | null {
    if (!cwd) return null;
    if (this.isScratchWorkspace(cwd)) {
      return this.authorizeDirectoryOnly(cwd);
    }
    const resolved = path.resolve(cwd);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    this.authorizedWorkspaces.add(resolved);
    this.authorizedWorkspaces.add(canonical);
    if (isExistingDirectory(resolved) && !isRootFilesystemPath(resolved)) {
      this.registeredWorkspaceRoots.add(resolved);
    }
    this.recordWorkspace(resolved);
    return resolved;
  }

  private authorizeNonRootDirectoryIfExists(rawDir: string | undefined): void {
    const trimmed = typeof rawDir === "string" ? rawDir.trim() : "";
    if (!trimmed || trimmed.includes("\0")) return;
    const resolved = path.resolve(trimmed);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    if (path.dirname(canonical) === canonical) return;
    try {
      if (!fs.existsSync(canonical) || !fs.statSync(canonical).isDirectory()) return;
      this.authorizedWorkspaces.add(resolved);
      this.authorizedWorkspaces.add(canonical);
    } catch {
      // ignore unreadable directory
    }
  }

  private authorizeCoworkFoldersFromSettings(settings: DesktopSettings): void {
    this.authorizeNonRootDirectoryIfExists(settings.cowork.artifactsDir);
    for (const folder of settings.cowork.trustedFolders) {
      this.authorizeNonRootDirectoryIfExists(folder);
    }
  }

  getAuthorizedWorkspaceRoots(): string[] {
    return [...this.authorizedWorkspaces];
  }

  private isAuthorizedPath(candidatePath: string): boolean {
    const resolved = path.resolve(candidatePath);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    for (const root of this.authorizedWorkspaces) {
      if (this.isInsideAuthorizedRoot(root, resolved) || this.isInsideAuthorizedRoot(root, canonical)) {
        return true;
      }
    }
    return false;
  }

  assertAuthorizedWorkspace(cwd: string | undefined, label: string = "cwd"): string {
    const raw = typeof cwd === "string" ? cwd.trim() : "";
    if (!raw) {
      throw new Error(`Missing workspace ${label}`);
    }
    const resolved = path.resolve(raw);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    for (const root of this.authorizedWorkspaces) {
      if (this.isInsideAuthorizedRoot(root, resolved) || this.isInsideAuthorizedRoot(root, canonical)) {
        return resolved;
      }
    }
    throw new Error(
      `Unauthorized workspace ${label}: ${raw} (must belong to defaultCwd or an explicitly switched workspace)`
    );
  }

  async switchWorkspace(params: { cwd: string }): Promise<{ ok: boolean; cwd: string }> {
    const raw = typeof params?.cwd === "string" ? params.cwd.trim() : "";
    if (!raw) {
      throw new Error("Workspace cwd is required");
    }
    const resolved = path.resolve(raw);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    if (!fs.existsSync(canonical) || !fs.statSync(canonical).isDirectory()) {
      throw new Error(`Workspace directory does not exist: ${raw}`);
    }
    if (path.dirname(canonical) === canonical) {
      throw new Error(`Refusing to authorize filesystem root as workspace: ${raw}`);
    }
    this.authorizeWorkspace(resolved);
    this.activeWorkspaceCwd = resolved;
    return { ok: true, cwd: resolved };
  }

  recordWorkspace(cwd: string | undefined): void {
    if (!cwd) return;
    const resolved = path.resolve(cwd);
    if (
      this.isScratchWorkspace(resolved) ||
      isRootFilesystemPath(resolved) ||
      !isExistingDirectory(resolved)
    ) {
      return;
    }
    const idx = this.recentWorkspaces.indexOf(resolved);
    if (idx !== -1) this.recentWorkspaces.splice(idx, 1);
    this.recentWorkspaces.unshift(resolved);
    if (this.recentWorkspaces.length > 8) {
      this.recentWorkspaces.length = 8;
    }
    try {
      upsertProjectInRegistry({
        projectPath: resolved,
        touchLastOpened: true,
        requireExistingDir: true,
        projectsFile: this.projectsFile
      });
    } catch {
      // ignore registry persistence error for transient paths
    }
  }

  async getBootstrap(): Promise<BootstrapPayload> {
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
      recentWorkspaces: [...this.recentWorkspaces]
    };
  }

  async pickDirectory(): Promise<string | null> {
    if (this.pickDirectoryImpl) {
      const selected = await this.pickDirectoryImpl();
      if (selected) this.authorizeWorkspace(selected);
      return selected;
    }
    return null;
  }

  async fsTree(params: { root: string; relPath?: string; depth?: number }): Promise<FileTreeNode[]> {
    const root = this.assertAuthorizedWorkspace(params.root, "root");
    return await this.nativeClient.fsTree({ ...params, root });
  }

  async fsSearch(params: { root: string; query: string; limit?: number }): Promise<FileSearchResult> {
    const root = this.assertAuthorizedWorkspace(params.root, "root");
    return await this.nativeClient.fsSearch({ ...params, root });
  }

  async fsRead(params: { root: string; relPath: string; maxBytes?: number }): Promise<FileReadResult> {
    const root = this.assertAuthorizedWorkspace(params.root, "root");
    return await this.nativeClient.fsRead({ ...params, root });
  }

  async fsWrite(params: { root: string; relPath: string; content: string }): Promise<FileWriteResult> {
    const root = this.assertAuthorizedWorkspace(params.root, "root");
    return await this.nativeClient.fsWrite({ ...params, root });
  }

  async gitStatus(params: { cwd: string }): Promise<GitStatusResult> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.nativeClient.gitStatus({ cwd });
  }

  async gitDiff(params: { cwd: string; filePath?: string; staged?: boolean }): Promise<GitDiffResult> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.nativeClient.gitDiff({ ...params, cwd });
  }

  async gitWorktrees(params: { cwd: string }): Promise<GitWorktreeInfo[]> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    const list = await this.nativeClient.gitWorktrees({ cwd });
    for (const wt of list) {
      if (wt.path) this.authorizeWorkspace(wt.path);
    }
    return list;
  }

  async gitWorktreeCreate(params: {
    cwd: string;
    branch: string;
    dirName?: string;
    includeSync?: boolean;
  }): Promise<GitWorktreeCreateResult> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    const result = await this.nativeClient.gitWorktreeCreate({ ...params, cwd });
    if (result.ok && result.path) {
      this.authorizeWorkspace(result.path);
    }
    return result;
  }

  async gitWorktreeRemove(params: {
    cwd: string;
    worktreePath: string;
    force?: boolean;
  }): Promise<{ ok: boolean }> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.nativeClient.gitWorktreeRemove({ ...params, cwd });
  }

  async gitDiscard(params: { cwd: string; filePath: string }): Promise<{ ok: boolean }> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.nativeClient.gitDiscard({ ...params, cwd });
  }

  async gitDiscardHunk(params: {
    cwd: string;
    filePath: string;
    hunkIndex: number;
    oldStart?: number;
    newStart?: number;
    staged?: boolean;
  }): Promise<{ ok: boolean }> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.nativeClient.gitDiscardHunk({ ...params, cwd });
  }

  async prStatus(params: { cwd: string }): Promise<PrStatusSnapshot> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.prService.getPrStatus({ cwd });
  }

  async prAutofix(params: PrAutofixInput): Promise<PrAutofixResult> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.prService.runAutofix({ ...params, cwd });
  }

  async prAutoMerge(params: PrAutoMergeInput): Promise<PrAutoMergeResult> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.prService.autoMerge({ ...params, cwd });
  }

  async ptySpawn(params: {
    cwd: string;
    cols: number;
    rows: number;
    shell?: string;
  }): Promise<PtySpawnResult> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.nativeClient.ptySpawn({ ...params, cwd });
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

  onPtyData(listener: (event: PtyDataEvent) => void): () => void {
    return this.nativeClient.onPtyData(listener);
  }

  onPtyExit(listener: (event: PtyExitEvent) => void): () => void {
    return this.nativeClient.onPtyExit(listener);
  }

  async setPermissionMode(params: {
    sessionId: string;
    cwd: string;
    mode: PermissionMode;
  }): Promise<PermissionCheckResult> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.agentBridge.setPermissionMode({ ...params, cwd });
  }

  /** 拉取工作区或全项目会话列表（全量模式跳过 git 分支探测以避免阻塞） */
  async sessionsList(params?: { cwd?: string }): Promise<DesktopSessionInfo[]> {
    if (params?.cwd) {
      const cwd = this.assertAuthorizedWorkspace(params.cwd);
      return await this.agentBridge.sessionsList({ cwd });
    }
    return await this.agentBridge.sessionsList({ includeBranch: false, includeHub: true });
  }

  async sessionsRead(params: {
    sessionPath: string;
    permissionMode?: PermissionMode;
  }): Promise<SessionDetailPayload> {
    const detail = await this.agentBridge.sessionsRead(params);
    if (detail?.session?.cwd) {
      this.authorizeWorkspace(detail.session.cwd);
    }
    return detail;
  }

  async sessionsCreate(params: {
    cwd: string;
    isolatedWorktree?: boolean;
    branchName?: string;
    permissionMode?: PermissionMode;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
  }): Promise<SessionDetailPayload> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    const detail = await this.agentBridge.sessionsCreate({ ...params, cwd });
    if (detail?.session?.cwd) {
      this.authorizeWorkspace(detail.session.cwd);
    }
    return detail;
  }

  async agentSend(params: {
    sessionId: string;
    cwd: string;
    sessionFile?: string;
    message: string;
    permissionMode: PermissionMode;
    reviewComments?: InlineReviewComment[];
    images?: PromptImageAttachment[];
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
  }): Promise<{ accepted: boolean; disposition?: string }> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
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

  async agentSetModel(params: {
    sessionId: string;
    provider: string;
    modelId: string;
  }): Promise<void> {
    await this.agentBridge.agentSetModel(params);
  }

  async agentSetThinkingLevel(params: { sessionId: string; level: string }): Promise<void> {
    await this.agentBridge.agentSetThinkingLevel(params);
  }

  async modelsList(): Promise<ModelDescriptor[]> {
    return await this.agentBridge.modelsList({ cwd: this.activeWorkspaceCwd });
  }

  async commandsList(params: { cwd: string }): Promise<SlashCommandItem[]> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.agentBridge.commandsList({ cwd });
  }

  onAgentEvent(listener: (event: AgentStreamEvent) => void): () => void {
    return this.agentBridge.onAgentEvent(listener);
  }

  async harnessSnapshot(params: { cwd: string }): Promise<HarnessSnapshotData> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.services.harnessSnapshot(cwd);
  }

  async memoryStats(params: { cwd: string }): Promise<MemoryStatsData> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.services.memoryStats(cwd);
  }

  async memorySearch(params: {
    cwd: string;
    query: string;
    limit?: number;
  }): Promise<MemorySearchItem[]> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.services.memorySearch(cwd, params.query, params.limit);
  }

  async memoryGraph(params: { cwd: string; limit?: number }): Promise<MemoryGraphData> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.services.memoryGraph(cwd, params.limit);
  }

  async memoryEntity(params: { cwd: string; entity: string }): Promise<MemoryEntityDetail> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.services.memoryEntity(cwd, params.entity);
  }

  async approvalsList(params: { cwd: string }): Promise<ApprovalItem[]> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    const [queued, liveDialogs] = await Promise.all([
      this.services.approvalsList(cwd),
      Promise.resolve(this.agentBridge.getPendingApprovals(cwd))
    ]);
    const byId = new Map<string, ApprovalItem>();
    for (const item of queued) {
      byId.set(item.id, item);
    }
    for (const item of liveDialogs) {
      if (!byId.has(item.id)) {
        byId.set(item.id, item);
      }
    }
    return [...byId.values()];
  }

  async approvalsResolve(params: {
    cwd: string;
    id: string;
    decision: ApprovalDecision;
    sessionId?: string;
  }): Promise<{ ok: boolean; rememberedRule?: SessionApprovalRuleItem }> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    const res = await this.services.approvalsResolve(cwd, params.id, params.decision);
    const rememberedRule =
      params.decision === "approve_session"
        ? this.agentBridge.listSessionApprovalRules(params.sessionId, cwd).at(-1)
        : undefined;
    return { ok: res.ok, ...(rememberedRule ? { rememberedRule } : {}) };
  }

  async sessionApprovalRulesList(params: {
    sessionId?: string;
    cwd?: string;
  }): Promise<SessionApprovalRuleItem[]> {
    const cwd = params.cwd?.trim() ? this.assertAuthorizedWorkspace(params.cwd) : undefined;
    return this.agentBridge.listSessionApprovalRules(params.sessionId, cwd);
  }

  async sessionApprovalRulesRevoke(params: {
    sessionId?: string;
    cwd?: string;
    id?: string;
    signature?: string;
  }): Promise<{ ok: boolean; removed: number; rules: SessionApprovalRuleItem[] }> {
    const cwd = params.cwd?.trim() ? this.assertAuthorizedWorkspace(params.cwd) : undefined;
    return await this.agentBridge.revokeSessionApprovalRule({
      sessionId: params.sessionId,
      cwd,
      id: params.id,
      signature: params.signature
    });
  }

  private readCurrentSettings(): DesktopSettings {
    return readDesktopSettings(this.settingsFile);
  }

  private collectAuthorizedApprovalWorkspaces(
    explicitCwd?: string,
    extraCwds: readonly string[] = []
  ): string[] {
    const roots = new Set<string>();
    if (explicitCwd && explicitCwd.trim()) {
      roots.add(this.assertAuthorizedWorkspace(explicitCwd));
    } else {
      roots.add(this.defaultCwd);
      for (const root of this.registeredWorkspaceRoots) {
        roots.add(root);
      }
    }
    for (const candidate of extraCwds) {
      if (candidate && candidate.trim() && this.isAuthorizedPath(candidate)) {
        roots.add(path.resolve(candidate));
      }
    }
    return [...roots];
  }

  /**
   * 聚合 AgentBridge 运行中/Hub 托管会话及各授权工作区队列/Companion 待审批请求快照。
   */
  async backgroundTasksSnapshot(params?: { cwd?: string }): Promise<BackgroundTasksSnapshot> {
    const bridgeSnap = await this.agentBridge.getBackgroundTasksSnapshot();
    let sessionMeta: Record<string, SessionMetaOverride> = {};
    try {
      sessionMeta = listSessionMeta(this.uiStateFile);
    } catch {
      sessionMeta = {};
    }

    const sessions: BackgroundSessionTaskItem[] = bridgeSnap.sessions.map((sess) => {
      const customName = sessionMeta[sess.sessionId]?.customName?.trim();
      return {
        ...sess,
        ...(customName ? { name: customName } : {}),
        pendingApprovals: sess.pendingApprovals.map((item) => ({
          ...item,
          source: "session" as const
        }))
      };
    });

    const pendingApprovals: BackgroundApprovalItem[] = [];
    const seenApprovalIds = new Set<string>();
    for (const sess of sessions) {
      for (const item of sess.pendingApprovals) {
        if (item.id && !seenApprovalIds.has(item.id)) {
          seenApprovalIds.add(item.id);
          pendingApprovals.push(item);
        }
      }
    }
    for (const item of bridgeSnap.pendingApprovals) {
      if (item.id && !seenApprovalIds.has(item.id)) {
        seenApprovalIds.add(item.id);
        pendingApprovals.push({ ...item, source: "session" });
      }
    }

    const candidateCwds = this.collectAuthorizedApprovalWorkspaces(
      params?.cwd,
      sessions.map((s) => s.cwd)
    );
    const queuedResults = await Promise.allSettled(
      candidateCwds.map(async (targetCwd) => ({
        cwd: targetCwd,
        items: await this.services.approvalsList(targetCwd)
      }))
    );

    for (const settled of queuedResults) {
      if (settled.status !== "fulfilled") continue;
      const { cwd: targetCwd, items } = settled.value;
      const hasCompanionDir = fs.existsSync(path.join(targetCwd, ".pi", "companion"));
      const matchingSessions = sessions.filter(
        (s) => s.cwd && path.resolve(s.cwd) === path.resolve(targetCwd)
      );
      const soleSession = matchingSessions.length === 1 ? matchingSessions[0] : undefined;

      for (const item of items) {
        if (!item.id || seenApprovalIds.has(item.id)) continue;
        seenApprovalIds.add(item.id);
        const queuedItem: BackgroundApprovalItem = {
          ...item,
          sessionId: soleSession?.sessionId ?? "",
          cwd: targetCwd,
          source: hasCompanionDir ? "companion" : "queue"
        };
        pendingApprovals.push(queuedItem);
        if (soleSession) {
          soleSession.pendingApprovals.push(queuedItem);
          soleSession.pendingApprovalCount = soleSession.pendingApprovals.length;
        }
      }
    }

    return {
      managedByHub: bridgeSnap.managedByHub,
      sessions,
      pendingApprovals,
      pendingApprovalCount: pendingApprovals.length,
      totalRunning: sessions.filter((s) => s.isRunning).length,
      totalPendingApprovals: pendingApprovals.length,
      latestCursor: bridgeSnap.latestCursor,
      updatedAt: new Date().toISOString()
    };
  }

  /**
   * 免开窗快捷处理后台审批：优先尝试 AgentBridge，同时联动工作区文件/Companion 审批队列。
   */
  async backgroundApprovalResolve(
    params: BackgroundApprovalResolveInput
  ): Promise<BackgroundApprovalResolveResult> {
    const legacyId = (params as { id?: string } | undefined)?.id;
    const approvalId = String(params?.approvalId ?? legacyId ?? "").trim();
    const decision = params?.decision;
    if (decision !== "approve" && decision !== "deny") {
      throw new Error("decision must be approve or deny");
    }
    if (!approvalId) {
      return { ok: false, approvalId, decision };
    }

    const explicitCwd =
      typeof params?.cwd === "string" && params.cwd.trim()
        ? this.assertAuthorizedWorkspace(params.cwd)
        : undefined;
    const rawSessionId =
      typeof params?.sessionId === "string" && params.sessionId.trim()
        ? params.sessionId.trim()
        : undefined;
    const cleanSessionId =
      rawSessionId && !rawSessionId.startsWith("queue:") ? rawSessionId : undefined;

    let bridgeResolved = false;
    let resolvedSessionId = cleanSessionId;
    try {
      const bridgeRes = await this.agentBridge.resolveBackgroundApproval(
        approvalId,
        decision,
        cleanSessionId
      );
      if (bridgeRes.ok) {
        bridgeResolved = true;
        resolvedSessionId = bridgeRes.sessionId ?? resolvedSessionId;
      }
    } catch {
      // Hub/Bridge 远端异常时继续尝试本地审批队列联动
    }

    let queueResolved = false;
    const bridgeCwds =
      (await this.agentBridge.getBackgroundTasksSnapshot().catch(() => null))?.sessions.map(
        (s) => s.cwd
      ) ?? [];
    const candidateCwds = this.collectAuthorizedApprovalWorkspaces(explicitCwd, bridgeCwds);
    for (const targetCwd of candidateCwds) {
      try {
        const queued = await this.services.approvalsList(targetCwd);
        if (queued.some((item) => item.id === approvalId)) {
          const res = await this.services.approvalsResolve(targetCwd, approvalId, decision);
          if (res.ok) {
            queueResolved = true;
          }
        }
      } catch {
        // 忽略单个工作区审批队列检查异常
      }
    }

    return {
      ok: bridgeResolved || queueResolved,
      approvalId,
      decision,
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(bridgeResolved
        ? { source: "bridge" as const }
        : queueResolved
          ? { source: "queue" as const }
          : {})
    };
  }

  /**
   * 按单调游标增量拉取 AgentStreamEvent（供 WS resume 与 HTTP delta 回退使用）。
   */
  async agentEventsDelta(params?: {
    since?: number;
    sessionId?: string;
    limit?: number;
  }): Promise<AgentEventsDeltaPayload> {
    const rawSince = params?.since;
    const since =
      typeof rawSince === "number" && Number.isFinite(rawSince) && rawSince >= 0
        ? Math.floor(rawSince)
        : 0;
    const sessionId =
      typeof params?.sessionId === "string" && params.sessionId.trim()
        ? params.sessionId.trim()
        : undefined;
    const limit =
      typeof params?.limit === "number" && Number.isInteger(params.limit) && params.limit > 0
        ? params.limit
        : undefined;
    return this.agentBridge.getEventsSince(since, sessionId, limit);
  }

  async previewState(params: { cwd: string }): Promise<PreviewServerState> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return this.previewManager.getState(cwd);
  }

  async previewStart(params: { cwd: string; scriptName?: string }): Promise<PreviewServerState> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.previewManager.start(cwd, params.scriptName);
  }

  async previewStop(params: { cwd: string }): Promise<PreviewServerState> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.previewManager.stop(cwd);
  }

  async previewOpenTarget(params: {
    cwd: string;
    target: string;
  }): Promise<PreviewServerState> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.previewManager.openTarget(cwd, String(params?.target ?? ""), {
      isPathAllowed: (candidate) => this.isAuthorizedPath(candidate)
    });
  }

  onPreviewEvent(listener: (state: PreviewServerState) => void): () => void {
    return this.previewManager.onPreviewEvent(listener);
  }

  async sessionMetaList(): Promise<Record<string, SessionMetaOverride>> {
    return listSessionMeta(this.uiStateFile);
  }

  async sessionMetaUpdate(params: {
    sessionId: string;
    patch: SessionMetaOverride;
  }): Promise<Record<string, SessionMetaOverride>> {
    return updateSessionMeta(params, this.uiStateFile);
  }

  async sessionTeleport(params: TeleportSessionInput): Promise<TeleportSessionResult> {
    const authorizedCwd =
      typeof params?.cwd === "string" && params.cwd.trim()
        ? this.assertAuthorizedWorkspace(params.cwd)
        : undefined;
    const result = await this.teleportService.teleportSession({
      ...params,
      ...(authorizedCwd ? { cwd: authorizedCwd } : {}),
      pid: params?.target === "desktop" ? process.pid : null
    });
    if (result.ok && result.target !== "desktop") {
      await this.agentBridge.stopSessionRuntime(result.sessionId).catch(() => {});
    }
    return result;
  }

  async sessionTeleportStatus(params: { sessionId: string }): Promise<TeleportLockState> {
    return await this.teleportService.getStatus(params?.sessionId);
  }

  async sessionTeleportRelease(params: {
    sessionId: string;
    expectedSeq?: number;
    holderId?: string;
    force?: boolean;
  }): Promise<TeleportReleaseResult> {
    return await this.teleportService.releaseSession(params);
  }

  async sshHostsList(): Promise<SshHostEntry[]> {
    return listSshHosts(this.sshConfigFile);
  }

  async scheduledList(params: { cwd: string }): Promise<ScheduledTaskItem[]> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await listScheduledTasks({ cwd }, this.services, this.schedulesFile);
  }

  async scheduledUpsert(params: {
    cwd: string;
    task: Omit<ScheduledTaskItem, "source">;
  }): Promise<ScheduledTaskItem[]> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await upsertScheduledTask({ ...params, cwd }, this.services, this.schedulesFile);
  }

  async scheduledDelete(params: { cwd: string; id: string }): Promise<ScheduledTaskItem[]> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await deleteScheduledTask({ ...params, cwd }, this.services, this.schedulesFile);
  }

  async schedulesRunNow(params: {
    cwd: string;
    id: string;
  }): Promise<{ ok: boolean; task: ScheduledTaskItem; tasks: ScheduledTaskItem[] }> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.scheduleRunner.runTaskNow(cwd, String(params?.id ?? ""));
  }

  async scheduledRunHistory(params: {
    cwd: string;
    taskId?: string;
    limit?: number;
  }): Promise<ScheduledRunHistoryResult> {
    const cwd = this.assertAuthorizedWorkspace(params?.cwd);
    const taskId =
      typeof params?.taskId === "string" && params.taskId.trim()
        ? params.taskId.trim()
        : undefined;
    const limit =
      typeof params?.limit === "number" && Number.isFinite(params.limit)
        ? params.limit
        : undefined;
    return queryScheduledRunHistory(
      { cwd, taskId, limit },
      { historyFile: this.scheduleRunsFile }
    );
  }

  async companionOverview(params: { cwd: string }): Promise<CompanionOverviewData> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.services.companionOverview(cwd);
  }

  async companionSubmitTask(params: {
    cwd: string;
    teammate: string;
    instruction: string;
    priority?: number;
  }): Promise<{ ok: boolean; task: CompanionTaskSummary; overview: CompanionOverviewData }> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.services.companionSubmitTask(cwd, params);
  }

  async connectorPoliciesGet(): Promise<ConnectorPolicyMap> {
    return readConnectorPolicies(this.connectorPoliciesFile);
  }

  async connectorPoliciesSet(params: {
    policies: ConnectorPolicyMap;
  }): Promise<ConnectorPolicyMap> {
    return writeConnectorPolicies(params?.policies, this.connectorPoliciesFile);
  }

  async hooksGet(params: { cwd: string }): Promise<HooksConfigData> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return readDesktopHooksConfig(cwd, { globalHooksFile: this.hooksGlobalFile });
  }

  async hooksSave(params: {
    cwd: string;
    hooks: HookRuleRecord[];
    scope?: HookRuleScope;
  }): Promise<HooksConfigData> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return saveDesktopHooksConfig(cwd, params.hooks, {
      scope: params.scope,
      globalHooksFile: this.hooksGlobalFile
    });
  }

  async sideChatAsk(params: {
    cwd: string;
    question: string;
    mainContextSummary: string;
  }): Promise<{ reply: string; degraded?: boolean; reason?: string }> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await askSideChat(
      { ...params, cwd },
      {
        repoRoot: this.repoRoot,
        nativeClient: this.nativeClient,
        services: this.services,
        cliRunner: this.sideChatCliRunner
      }
    );
  }

  async settingsGet(): Promise<DesktopSettings> {
    return readDesktopSettings(this.settingsFile);
  }

  async settingsUpdate(params: { patch: DesktopSettingsPatch }): Promise<DesktopSettings> {
    const patch = params?.patch;
    if (patch?.cowork?.trustedFolders) {
      for (const folder of patch.cowork.trustedFolders) {
        const canonical = this.resolveCanonicalOrAbs(path.resolve(folder));
        if (path.dirname(canonical) === canonical) {
          throw new Error(`Refusing to trust filesystem root directory: ${folder}`);
        }
      }
    }
    const updated = updateDesktopSettings(patch, this.settingsFile);
    this.authorizeCoworkFoldersFromSettings(updated);
    this.browserManager.syncFromSettings(updated);
    this.onSettingsChanged?.(updated);
    return updated;
  }

  async privacyOverview(params: { cwd: string }): Promise<PrivacyOverviewData> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await getPrivacyOverview(cwd, this.services, { repoRoot: this.repoRoot });
  }

  async usageSummary(params: { cwd: string; days?: 7 | 30 | 90 }): Promise<UsageSummaryData> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await getUsageSummary(cwd, params?.days, this.services, { repoRoot: this.repoRoot });
  }

  async storageStats(params: { cwd: string }): Promise<StorageStatsData> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await getStorageStats(cwd, this.services, {
      settingsFile: this.settingsFile,
      userSkillsDir: this.userSkillsDir
    });
  }

  async storageClearCache(params: {
    cwd: string;
    target: "logs" | "cache";
  }): Promise<StorageStatsData> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await clearStorageTarget(cwd, params.target, this.services, {
      settingsFile: this.settingsFile,
      userSkillsDir: this.userSkillsDir
    });
  }

  async mcpServersGet(params: { cwd: string }): Promise<McpConfigData> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return readMcpConfig(cwd, this.mcpServersFile);
  }

  async mcpServersSave(params: {
    cwd: string;
    servers: McpServerEntry[];
    rawJson?: string;
  }): Promise<McpConfigData> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return saveMcpServers(cwd, params, this.mcpServersFile);
  }

  async skillsList(params: { cwd: string }): Promise<SkillItem[]> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await listDesktopSkills(cwd, this.repoRoot, this.userSkillsDir);
  }

  async skillsUpsert(params: { cwd: string; skill: SkillUpsertInput }): Promise<SkillItem[]> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await upsertDesktopSkill(cwd, params.skill, this.repoRoot, this.userSkillsDir);
  }

  async skillsDelete(params: { cwd: string; filePath: string }): Promise<SkillItem[]> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await deleteDesktopSkill(cwd, params.filePath, this.repoRoot, this.userSkillsDir);
  }

  async extensionsList(params: { cwd: string }): Promise<ExtensionsListData> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await listExtensionsAndProfile(cwd, this.services, { repoRoot: this.repoRoot });
  }

  async extensionsUpdate(params: {
    cwd: string;
    profile?: "raw" | "minimal" | "standard" | "full";
    extensionId?: string;
    enabled?: boolean;
  }): Promise<ExtensionsListData> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await updateExtensionsOrProfile(cwd, params, this.services, { repoRoot: this.repoRoot });
  }

  async settingsExport(params: {
    cwd: string;
    includeSessions?: boolean;
  }): Promise<SettingsExportBundle> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await exportSettingsBundle(cwd, {
      includeSessions: params.includeSessions,
      settingsFile: this.settingsFile,
      connectorPoliciesFile: this.connectorPoliciesFile,
      listSessionsImpl: async () => await this.agentBridge.sessionsList({ cwd })
    });
  }

  async settingsImport(params: { cwd: string; bundle: unknown }): Promise<SettingsImportResult> {
    this.assertAuthorizedWorkspace(params.cwd);
    const result = importSettingsBundle(params?.bundle, {
      settingsFile: this.settingsFile,
      connectorPoliciesFile: this.connectorPoliciesFile
    });
    this.authorizeCoworkFoldersFromSettings(result.importedSettings);
    this.browserManager.syncFromSettings(result.importedSettings);
    this.onSettingsChanged?.(result.importedSettings);
    return result;
  }

  async settingsVoiceTranscribe(params: VoiceTranscribeInput): Promise<VoiceTranscribeResult> {
    const settings = readDesktopSettings(this.settingsFile);
    const voiceSettings = settings.voice!;
    if (this.voiceTranscribeImpl) {
      return await this.voiceTranscribeImpl(params, voiceSettings);
    }
    return await transcribeVoiceAudio(params, voiceSettings, this.voiceSttDeps);
  }

  private getModelServiceOptions() {
    return {
      homeDir: this.piAgentHomeDir,
      repoRoot: this.repoRoot,
      settingsFile: this.settingsFile
    };
  }

  async modelsConfigGet(params: { cwd: string }): Promise<ModelsConfigSnapshot> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await getModelsConfigSnapshot(cwd, this.getModelServiceOptions());
  }

  async modelsProviderUpsert(params: {
    cwd: string;
    provider: ModelProviderUpsertInput;
  }): Promise<ModelsConfigSnapshot> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await upsertModelProvider(cwd, params.provider, this.getModelServiceOptions());
  }

  async modelsProviderDelete(params: {
    cwd: string;
    providerId: string;
  }): Promise<ModelsConfigSnapshot> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await deleteModelProvider(cwd, params.providerId, this.getModelServiceOptions());
  }

  async modelsSlotUpdate(params: {
    cwd: string;
    slotId: ModelSlotId;
    provider?: string;
    model?: string;
    clear?: boolean;
  }): Promise<ModelsConfigSnapshot> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await updateModelSlot(cwd, params, this.getModelServiceOptions());
  }

  async modelsProviderTest(params: ModelConnectionTestInput): Promise<ModelConnectionTestResult> {
    return await testModelProviderConnection(params, this.getModelServiceOptions());
  }

  async projectsList(): Promise<RegisteredProjectItem[]> {
    const saved = readProjectRegistry(this.projectsFile);
    const sessions = await this.agentBridge.sessionsList({
      includeBranch: false,
      includeHub: false
    });
    return enrichRegisteredProjects(saved, sessions);
  }

  async projectsAdd(params?: {
    path?: string;
    name?: string;
    createIfMissing?: boolean;
  }): Promise<{
    project: RegisteredProjectItem | null;
    projects: RegisteredProjectItem[];
    canceled?: boolean;
  }> {
    let targetPath = params?.path?.trim() ?? "";
    if (!targetPath) {
      if (!this.pickDirectoryImpl) {
        throw new Error("Project path is required when directory picker is unavailable");
      }
      const picked = await this.pickDirectoryImpl();
      if (!picked) {
        return { project: null, projects: await this.projectsList(), canceled: true };
      }
      targetPath = picked;
    }

    if (targetPath.includes("\0")) {
      throw new Error("Invalid project path containing NUL character");
    }

    const resolved = path.resolve(targetPath);
    if (this.isScratchWorkspace(resolved)) {
      throw new Error("Scratch sessions directory cannot be registered as a project");
    }
    if (isRootFilesystemPath(resolved)) {
      throw new Error("Filesystem root directory cannot be registered as a project");
    }

    if (fs.existsSync(resolved)) {
      if (!fs.statSync(resolved).isDirectory()) {
        throw new Error(`Target path already exists as a file: ${resolved}`);
      }
    } else if (params?.createIfMissing === true) {
      const rootDir = path.parse(resolved).root;
      if (rootDir && !fs.existsSync(rootDir)) {
        throw new Error(`Target drive or root does not exist: ${rootDir}`);
      }
      fs.mkdirSync(resolved, { recursive: true });
    }

    const { record } = upsertProjectInRegistry({
      projectPath: resolved,
      name: params?.name,
      touchLastOpened: true,
      requireExistingDir: true,
      projectsFile: this.projectsFile
    });
    this.authorizeWorkspace(resolved);
    const list = await this.projectsList();
    const key = normalizePathForCompare(record.path);
    const enriched =
      list.find((item) => normalizePathForCompare(item.path) === key) ?? null;
    return { project: enriched, projects: list };
  }

  async projectsUpdate(params: {
    projectPath: string;
    name?: string;
    pinned?: boolean;
  }): Promise<RegisteredProjectItem[]> {
    updateProjectInRegistry({
      projectPath: params.projectPath,
      name: params.name,
      pinned: params.pinned,
      projectsFile: this.projectsFile
    });
    return await this.projectsList();
  }

  async projectsRemove(params: {
    projectPath?: string;
    projectPaths?: string[];
    pruneMissing?: boolean;
  }): Promise<RegisteredProjectItem[]> {
    const { removedPaths } = removeProjectsFromRegistry(params ?? {}, this.projectsFile);
    if (removedPaths.length > 0) {
      const removedKeys = new Set(
        removedPaths.map((p) => normalizePathForCompare(path.resolve(p)))
      );
      for (let i = this.recentWorkspaces.length - 1; i >= 0; i -= 1) {
        if (removedKeys.has(normalizePathForCompare(this.recentWorkspaces[i]))) {
          this.recentWorkspaces.splice(i, 1);
        }
      }
    }
    return await this.projectsList();
  }

  async projectConfigGet(params: { projectPath: string }): Promise<ProjectConfigData> {
    const resolved = path.resolve(params.projectPath);
    const targetKey = normalizePathForCompare(resolved);
    const isRegistered = readProjectRegistry(this.projectsFile).some(
      (item) => normalizePathForCompare(item.path) === targetKey
    );
    if (!isRegistered) {
      this.assertAuthorizedWorkspace(resolved, "projectPath");
    }
    const availableModels = await this.agentBridge.modelsList({ cwd: resolved });
    return await getProjectConfig({
      projectPath: resolved,
      repoRoot: this.repoRoot,
      availableModels
    });
  }

  async projectConfigUpdate(params: {
    projectPath: string;
    patch: ProjectConfigPatch;
  }): Promise<ProjectConfigData> {
    const projectPath = this.assertAuthorizedWorkspace(params.projectPath, "projectPath");
    const availableModels = await this.agentBridge.modelsList({ cwd: projectPath });
    return await updateProjectConfig({
      projectPath,
      patch: params.patch,
      repoRoot: this.repoRoot,
      availableModels
    });
  }

  async sessionsListAll(params?: {
    query?: string;
    filter?: "all" | "unassigned" | "archived";
  }): Promise<GlobalSessionEntry[]> {
    const sessions = await this.agentBridge.sessionsList({
      includeBranch: false,
      includeHub: false
    });
    const registeredProjects = readProjectRegistry(this.projectsFile);
    const sessionMeta = listSessionMeta(this.uiStateFile);
    let entries = buildGlobalSessionEntries({
      sessions,
      registeredProjects,
      sessionMeta,
      scratchSessionsDir: this.scratchSessionsDir
    });

    if (params?.filter === "unassigned") {
      entries = entries.filter((item) => item.isUnassigned);
    } else if (params?.filter === "archived") {
      entries = entries.filter((item) => Boolean(item.archived));
    }

    const q = params?.query?.trim().toLowerCase();
    if (q) {
      entries = entries.filter((item) =>
        `${item.name} ${item.firstMessage} ${item.cwd} ${item.registeredProjectName ?? ""} ${item.id}`
          .toLowerCase()
          .includes(q)
      );
    }

    return entries;
  }

  async sessionsDelete(params: { sessionIds: string[] }): Promise<{
    ok: boolean;
    deletedIds: string[];
    errors: Array<{ sessionId: string; error: string }>;
  }> {
    const uniqueIds = [
      ...new Set(
        (Array.isArray(params?.sessionIds) ? params.sessionIds : [])
          .map((id) => (typeof id === "string" ? id.trim() : ""))
          .filter(Boolean)
      )
    ];
    if (uniqueIds.length === 0) {
      throw new Error("At least one sessionId is required");
    }

    const allSessions = await this.agentBridge.sessionsList({
      includeBranch: false,
      includeHub: false
    });
    const byId = new Map(allSessions.map((item) => [item.id, item]));
    const deletedIds: string[] = [];
    const errors: Array<{ sessionId: string; error: string }> = [];

    for (const sid of uniqueIds) {
      try {
        await this.agentBridge.stopAndForgetSession(sid);
        const info = byId.get(sid);
        if (info?.path && fs.existsSync(info.path)) {
          deleteSessionFileSafe(info.path, this.piAgentHomeDir);
        } else if (!info) {
          errors.push({ sessionId: sid, error: "Session not found" });
          continue;
        }
        deletedIds.push(sid);
      } catch (err) {
        errors.push({
          sessionId: sid,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    if (deletedIds.length > 0) {
      removeSessionMetaEntries(deletedIds, this.uiStateFile);
    }

    return {
      ok: errors.length === 0,
      deletedIds,
      errors
    };
  }

  async sessionsReassign(params: {
    sessionId: string;
    targetCwd: string;
  }): Promise<{ ok: boolean; session: GlobalSessionEntry }> {
    const sessionId = typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
    if (!sessionId) {
      throw new Error("sessionId is required");
    }
    const targetCwd = this.assertAuthorizedWorkspace(params.targetCwd, "targetCwd");
    if (this.isScratchWorkspace(targetCwd)) {
      throw new Error("Cannot reassign session back to scratch folder as a target project");
    }

    const allSessions = await this.agentBridge.sessionsList({
      includeBranch: false,
      includeHub: false
    });
    const existing = allSessions.find((item) => item.id === sessionId);
    if (!existing) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    await this.agentBridge.stopSessionRuntime(sessionId);
    let newPath: string;
    let newCwd: string;
    if (existing.path && fs.existsSync(existing.path)) {
      const moved = reassignSessionFileSafe({
        sessionPath: existing.path,
        targetCwd,
        piAgentHomeDir: this.piAgentHomeDir
      });
      newPath = moved.newPath;
      newCwd = moved.newCwd;
    } else {
      const destDir = getPiEncodedSessionDir(targetCwd, this.piAgentHomeDir);
      fs.mkdirSync(destDir, { recursive: true });
      const fileName = existing.path ? path.basename(existing.path) : `${sessionId}.jsonl`;
      newPath = path.join(destDir, fileName);
      newCwd = targetCwd;
      fs.writeFileSync(
        newPath,
        `${JSON.stringify({
          type: "session",
          version: 3,
          id: existing.id,
          timestamp: existing.createdAt,
          cwd: targetCwd
        })}\n`,
        "utf8"
      );
    }
    this.agentBridge.updateSessionPathAndCwd(sessionId, existing.path, newPath, newCwd);
    this.recordWorkspace(newCwd);

    const refreshed = await this.sessionsListAll();
    const updated = refreshed.find((item) => item.id === sessionId);
    if (!updated) {
      throw new Error(`Reassigned session could not be reloaded: ${sessionId}`);
    }
    return { ok: true, session: updated };
  }

  async sessionsExport(params: {
    sessionId: string;
    format: "json" | "markdown";
    saveToDisk?: boolean;
  }): Promise<SessionExportResult> {
    const sessionId = typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
    if (!sessionId) {
      throw new Error("sessionId is required");
    }
    const format = params.format === "json" ? "json" : "markdown";
    const allSessions = await this.agentBridge.sessionsList({
      includeBranch: false,
      includeHub: false
    });
    const found = allSessions.find((item) => item.id === sessionId);
    if (!found) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const detail = await this.agentBridge.sessionsRead({ sessionPath: found.path });
    const exported = formatSessionExport(detail, format);
    if (params.saveToDisk) {
      const exportsDir = path.join(path.dirname(this.projectsFile), "exports");
      fs.mkdirSync(exportsDir, { recursive: true });
      const targetPath = path.join(exportsDir, exported.fileName);
      fs.writeFileSync(targetPath, exported.content, "utf8");
      exported.savedPath = targetPath;
    }
    return exported;
  }

  async sessionsCreateUnassigned(params?: {
    permissionMode?: PermissionMode;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
  }): Promise<SessionDetailPayload> {
    fs.mkdirSync(this.scratchSessionsDir, { recursive: true });
    this.authorizeDirectoryOnly(this.scratchSessionsDir);
    return await this.agentBridge.sessionsCreate({
      cwd: this.scratchSessionsDir,
      permissionMode: params?.permissionMode,
      executionEnv: params?.executionEnv,
      sshHost: params?.sshHost
    });
  }

  async notificationsDispatch(params: NotificationDispatchInput): Promise<NotificationDispatchResult> {
    const settings = readDesktopSettings(this.settingsFile);
    return await dispatchDesktopNotification(params, settings, this.notificationDeps);
  }

  async notificationsTest(params?: {
    channel?: NotificationTestTarget;
  }): Promise<NotificationDispatchResult> {
    const settings = readDesktopSettings(this.settingsFile);
    return await testDesktopNotification(
      params?.channel ?? "all",
      settings,
      this.notificationDeps
    );
  }

  private getAutoUpdater(channel: UpdateChannel): EquaxisAutoUpdater {
    const existing = this.autoUpdaters.get(channel);
    if (existing) return existing;
    const opts = this.autoUpdaterOptions ?? {};
    const defaultDownloadDir = path.join(path.dirname(this.settingsFile), "updates");
    const updater = new EquaxisAutoUpdater({
      ...opts,
      currentVersion: opts.currentVersion ?? this.appVersion,
      channel,
      downloadDir: opts.downloadDir ?? defaultDownloadDir
    });
    this.autoUpdaters.set(channel, updater);
    return updater;
  }

  private formatAutoUpdaterError(err: unknown): string {
    if (err instanceof AutoUpdaterError) {
      return `[${err.code}] ${err.message}`;
    }
    return err instanceof Error ? err.message : String(err);
  }

  async systemCheckUpdates(params?: {
    channel?: "stable" | "beta";
  }): Promise<UpdateCheckResult> {
    // 兼容仅注入 notificationFetchImpl 返回旧式 GitHub /releases/latest JSON Mock 的测试场景
    const useLegacyCheckOnly =
      !params?.channel &&
      !this.autoUpdaterOptions?.channel &&
      !this.autoUpdaterOptions?.fetchImpl &&
      Boolean(this.notificationDeps.fetchImpl);

    if (useLegacyCheckOnly) {
      return await checkDesktopUpdates({
        currentVersion: this.appVersion,
        fetchImpl: this.notificationDeps.fetchImpl
      });
    }

    const nowFn = this.autoUpdaterOptions?.now ?? (() => new Date());
    const checkedAt = nowFn().toISOString();
    let channel: UpdateChannel = this.lastCheckedUpdateChannel;
    try {
      channel = normalizeUpdateChannel(
        params?.channel ?? this.autoUpdaterOptions?.channel ?? "stable"
      );
      const updater = this.getAutoUpdater(channel);
      const result = await updater.checkForUpdates();
      this.cachedUpdateChecks.set(channel, result);
      this.lastCheckedUpdateChannel = channel;

      const owner = this.autoUpdaterOptions?.owner ?? DEFAULT_GITHUB_OWNER;
      const repo = this.autoUpdaterOptions?.repo ?? DEFAULT_GITHUB_REPO;
      const tag = result.latestVersion.startsWith("v")
        ? result.latestVersion
        : `v${result.latestVersion}`;

      return {
        ok: true,
        currentVersion: result.currentVersion,
        latestVersion: result.latestVersion,
        hasUpdate: result.updateAvailable,
        releaseUrl: `https://github.com/${owner}/${repo}/releases/tag/${tag}`,
        ...(result.releaseDate
          ? { publishedAt: result.releaseDate, releaseDate: result.releaseDate }
          : {}),
        checkedAt,
        channel: result.channel,
        artifactUrl: result.artifactUrl,
        artifactName: result.artifact.url,
        blockmapAvailable: Boolean(result.blockmapUrl),
        expectedSha512Base64: result.expectedSha512Base64,
        ...(result.expectedSha256Hex
          ? { expectedSha256Hex: result.expectedSha256Hex }
          : {})
      };
    } catch (err) {
      this.cachedUpdateChecks.delete(channel);
      return {
        ok: false,
        currentVersion: this.autoUpdaterOptions?.currentVersion ?? this.appVersion,
        hasUpdate: false,
        channel,
        checkedAt,
        error: this.formatAutoUpdaterError(err)
      };
    }
  }

  async systemDownloadUpdate(params?: {
    channel?: "stable" | "beta";
    requireSha256?: boolean;
    baseFilePath?: string;
  }): Promise<UpdateDownloadResult> {
    let channel: UpdateChannel = this.lastCheckedUpdateChannel;
    let latestVersion = "";
    try {
      channel = normalizeUpdateChannel(
        params?.channel ??
          this.autoUpdaterOptions?.channel ??
          this.lastCheckedUpdateChannel ??
          "stable"
      );
      const updater = this.getAutoUpdater(channel);
      let checkResult = this.cachedUpdateChecks.get(channel);
      if (!checkResult) {
        checkResult = await updater.checkForUpdates();
        this.cachedUpdateChecks.set(channel, checkResult);
      }
      this.lastCheckedUpdateChannel = channel;
      latestVersion = checkResult.latestVersion;

      const downloaded = await updater.downloadAndVerifyUpdate(checkResult, {
        ...(params?.baseFilePath ? { baseFilePath: params.baseFilePath } : {}),
        ...(params?.requireSha256 !== undefined ? { requireSha256: params.requireSha256 } : {})
      });
      return {
        ok: true,
        version: downloaded.version,
        channel: downloaded.channel,
        filePath: downloaded.filePath,
        byteLength: downloaded.byteLength,
        sha256Hex: downloaded.sha256Hex,
        sha512Base64: downloaded.sha512Base64,
        differentialUsed: downloaded.differentialUsed,
        reusedBytes: downloaded.reusedBytes,
        downloadedBytes: downloaded.downloadedBytes
      };
    } catch (err) {
      return {
        ok: false,
        version: latestVersion,
        channel,
        filePath: "",
        byteLength: 0,
        sha256Hex: "",
        sha512Base64: "",
        differentialUsed: false,
        reusedBytes: 0,
        downloadedBytes: 0,
        error: this.formatAutoUpdaterError(err)
      };
    }
  }

  private readPackageVersion(desktopRoot: string): string {
    try {
      const pkgPath = path.join(desktopRoot, "package.json");
      if (fs.existsSync(pkgPath)) {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
        if (typeof parsed.version === "string" && parsed.version.trim()) {
          return parsed.version.trim();
        }
      }
    } catch {
      // ignore invalid package.json
    }
    return "1.0.0";
  }

  private async handleAgentNotificationEvent(event: AgentStreamEvent): Promise<void> {
    try {
      if (event.type === "agent_end") {
        await this.notificationsDispatch({
          event: "agentCompleted",
          title: "Equaxis · 任务已完成",
          body: `会话 ${event.sessionId.slice(0, 8)} 已完成当前回复`,
          sessionId: event.sessionId
        });
        return;
      }
      if (event.type === "approval_requested") {
        const toolName = event.approval?.toolName || "工具调用";
        const summary = event.approval?.summary || "需要你的审批确认";
        await this.notificationsDispatch({
          event: "approvalRequested",
          title: `Equaxis · 等待审批 (${toolName})`,
          body: summary,
          sessionId: event.sessionId
        });
        return;
      }
      if (event.type === "error") {
        const msg = String(event.message ?? "执行异常").trim() || "执行异常";
        const dedupKey = `${event.sessionId}:${msg.slice(0, 120)}`;
        const now = Date.now();
        const prevAt = this.recentNotifiedErrors.get(dedupKey) ?? 0;
        if (now - prevAt < 5000) return;
        this.recentNotifiedErrors.set(dedupKey, now);
        if (this.recentNotifiedErrors.size > 64) {
          for (const [k, ts] of this.recentNotifiedErrors) {
            if (now - ts > 60_000) this.recentNotifiedErrors.delete(k);
          }
        }
        await this.notificationsDispatch({
          event: "agentError",
          title: "Equaxis · 执行失败",
          body: msg,
          sessionId: event.sessionId
        });
      }
    } catch {
      // best-effort notifications must never disrupt runtime event loop
    }
  }

  /**
   * 强类型 RPC 处理器映射表：由 DesktopRpcApi 与 Record<DesktopRpcMethod, ...> 联合约束，
   * 在编译期同时保障方法全量 100% 覆盖与参数/返回值契约精确匹配。
   */
  private readonly rpcHandlers: DesktopRpcApi &
    Record<DesktopRpcMethod, (params: any) => Promise<unknown>> = {
    getBootstrap: () => this.getBootstrap(),
    pickDirectory: () => this.pickDirectory(),
    switchWorkspace: (params) => this.switchWorkspace(params),
    fsTree: (params) => this.fsTree(params),
    fsSearch: (params) => this.fsSearch(params),
    fsRead: (params) => this.fsRead(params),
    fsWrite: (params) => this.fsWrite(params),
    gitStatus: (params) => this.gitStatus(params),
    gitDiff: (params) => this.gitDiff(params),
    gitWorktrees: (params) => this.gitWorktrees(params),
    gitWorktreeCreate: (params) => this.gitWorktreeCreate(params),
    gitWorktreeRemove: (params) => this.gitWorktreeRemove(params),
    gitDiscard: (params) => this.gitDiscard(params),
    gitDiscardHunk: (params) => this.gitDiscardHunk(params),
    prStatus: (params) => this.prStatus(params),
    prAutofix: (params) => this.prAutofix(params),
    prAutoMerge: (params) => this.prAutoMerge(params),
    ptySpawn: (params) => this.ptySpawn(params),
    ptyWrite: (params) => this.ptyWrite(params),
    ptyResize: (params) => this.ptyResize(params),
    ptyKill: (params) => this.ptyKill(params),
    setPermissionMode: (params) => this.setPermissionMode(params),
    sessionsList: (params) => this.sessionsList(params),
    sessionsRead: (params) => this.sessionsRead(params),
    sessionsCreate: (params) => this.sessionsCreate(params),
    sessionsListAll: (params) => this.sessionsListAll(params),
    sessionsDelete: (params) => this.sessionsDelete(params),
    sessionsReassign: (params) => this.sessionsReassign(params),
    sessionsExport: (params) => this.sessionsExport(params),
    sessionsCreateUnassigned: (params) => this.sessionsCreateUnassigned(params),
    sessionMetaList: () => this.sessionMetaList(),
    sessionMetaUpdate: (params) => this.sessionMetaUpdate(params),
    sessionTeleport: (params) => this.sessionTeleport(params),
    sessionTeleportStatus: (params) => this.sessionTeleportStatus(params),
    sessionTeleportRelease: (params) => this.sessionTeleportRelease(params),
    agentSend: (params) => this.agentSend(params),
    agentAbort: (params) => this.agentAbort(params),
    agentCompact: (params) => this.agentCompact(params),
    agentSetModel: (params) => this.agentSetModel(params),
    agentSetThinkingLevel: (params) => this.agentSetThinkingLevel(params),
    commandsList: (params) => this.commandsList(params),
    sideChatAsk: (params) => this.sideChatAsk(params),
    harnessSnapshot: (params) => this.harnessSnapshot(params),
    memoryStats: (params) => this.memoryStats(params),
    memorySearch: (params) => this.memorySearch(params),
    memoryGraph: (params) => this.memoryGraph(params),
    memoryEntity: (params) => this.memoryEntity(params),
    approvalsList: (params) => this.approvalsList(params),
    approvalsResolve: (params) => this.approvalsResolve(params),
    sessionApprovalRulesList: (params) => this.sessionApprovalRulesList(params),
    sessionApprovalRulesRevoke: (params) => this.sessionApprovalRulesRevoke(params),
    previewState: (params) => this.previewState(params),
    previewStart: (params) => this.previewStart(params),
    previewStop: (params) => this.previewStop(params),
    previewOpenTarget: (params) => this.previewOpenTarget(params),
    sshHostsList: () => this.sshHostsList(),
    scheduledList: (params) => this.scheduledList(params),
    scheduledUpsert: (params) => this.scheduledUpsert(params),
    scheduledDelete: (params) => this.scheduledDelete(params),
    schedulesRunNow: (params) => this.schedulesRunNow(params),
    scheduledRunHistory: (params) => this.scheduledRunHistory(params),
    companionOverview: (params) => this.companionOverview(params),
    companionSubmitTask: (params) => this.companionSubmitTask(params),
    connectorPoliciesGet: () => this.connectorPoliciesGet(),
    connectorPoliciesSet: (params) => this.connectorPoliciesSet(params),
    hooksGet: (params) => this.hooksGet(params),
    hooksSave: (params) => this.hooksSave(params),
    settingsGet: () => this.settingsGet(),
    settingsUpdate: (params) => this.settingsUpdate(params),
    privacyOverview: (params) => this.privacyOverview(params),
    usageSummary: (params) => this.usageSummary(params),
    storageStats: (params) => this.storageStats(params),
    storageClearCache: (params) => this.storageClearCache(params),
    mcpServersGet: (params) => this.mcpServersGet(params),
    mcpServersSave: (params) => this.mcpServersSave(params),
    skillsList: (params) => this.skillsList(params),
    skillsUpsert: (params) => this.skillsUpsert(params),
    skillsDelete: (params) => this.skillsDelete(params),
    extensionsList: (params) => this.extensionsList(params),
    extensionsUpdate: (params) => this.extensionsUpdate(params),
    settingsExport: (params) => this.settingsExport(params),
    settingsImport: (params) => this.settingsImport(params),
    settingsVoiceTranscribe: (params) => this.settingsVoiceTranscribe(params),
    modelsList: () => this.modelsList(),
    modelsConfigGet: (params) => this.modelsConfigGet(params),
    modelsProviderUpsert: (params) => this.modelsProviderUpsert(params),
    modelsProviderDelete: (params) => this.modelsProviderDelete(params),
    modelsSlotUpdate: (params) => this.modelsSlotUpdate(params),
    modelsProviderTest: (params) => this.modelsProviderTest(params),
    projectsList: () => this.projectsList(),
    projectsAdd: (params) => this.projectsAdd(params),
    projectsUpdate: (params) => this.projectsUpdate(params),
    projectsRemove: (params) => this.projectsRemove(params),
    projectConfigGet: (params) => this.projectConfigGet(params),
    projectConfigUpdate: (params) => this.projectConfigUpdate(params),
    notificationsDispatch: (params) => this.notificationsDispatch(params),
    notificationsTest: (params) => this.notificationsTest(params),
    systemCheckUpdates: (params) => this.systemCheckUpdates(params),
    systemDownloadUpdate: (params) => this.systemDownloadUpdate(params),
    backgroundTasksSnapshot: (params) => this.backgroundTasksSnapshot(params),
    backgroundApprovalResolve: (params) => this.backgroundApprovalResolve(params),
    agentEventsDelta: (params) => this.agentEventsDelta(params),
    browserStatus: () => this.browserStatus(),
    browserDetect: () => this.browserDetect(),
    browserTestConnection: (params) => this.browserTestConnection(params),
    browserLaunch: () => this.browserLaunch(),
    browserStop: () => this.browserStop(),
    browserNavigate: (params) => this.browserNavigate(params),
    browserScreenshot: (params) => this.browserScreenshot(params),
    browserClearProfile: () => this.browserClearProfile()
  };

  async invokeRpc(method: string, params: unknown): Promise<unknown> {
    if (!isDesktopRpcMethod(method)) {
      throw new Error(`Unknown RPC method: ${method}`);
    }
    const normalizedParams =
      params && typeof params === "object" && !Array.isArray(params) ? params : {};
    return await this.rpcHandlers[method](normalizedParams);
  }

  async browserStatus(): Promise<BrowserRuntimeStatus> {
    return await this.browserManager.getStatus();
  }

  async browserDetect(): Promise<DetectedBrowserEntry[]> {
    return await this.browserManager.detectBrowsers();
  }

  async browserTestConnection(params?: {
    override?: Partial<DesktopBrowserSettings>;
  }): Promise<BrowserConnectionTestResult> {
    return await this.browserManager.testConnection(params?.override);
  }

  async browserLaunch(): Promise<BrowserRuntimeStatus> {
    return await this.browserManager.launch();
  }

  async browserStop(): Promise<BrowserRuntimeStatus> {
    return await this.browserManager.stop();
  }

  async browserNavigate(params: { url: string }): Promise<BrowserNavigateResult> {
    return await this.browserManager.navigate(String(params?.url ?? ""));
  }

  async browserScreenshot(params?: { fullPage?: boolean }): Promise<BrowserScreenshotResult> {
    return await this.browserManager.screenshot(Boolean(params?.fullPage));
  }

  async browserClearProfile(): Promise<{ cleared: boolean; profileDir: string }> {
    return await this.browserManager.clearProfile();
  }

  async dispose(): Promise<void> {
    this.agentEventUnsubscribe();
    await this.scheduleRunner.stop().catch(() => {});
    const detachOnly = this.readCurrentSettings().system.detachOnQuit !== false;
    await Promise.allSettled([
      this.agentBridge.dispose({ detachOnly }),
      this.previewManager.dispose(),
      this.browserManager.dispose(),
      this.nativeClient.dispose()
    ]);
  }
}
