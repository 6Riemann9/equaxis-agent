import fs from "node:fs";
import path from "node:path";
import type {
  AgentStreamEvent,
  ApprovalItem,
  BootstrapPayload,
  CompanionOverviewData,
  CompanionTaskSummary,
  ConnectorPolicyMap,
  DesktopSessionInfo,
  ExecutionEnv,
  FileReadResult,
  FileSearchResult,
  FileTreeNode,
  FileWriteResult,
  GitDiffResult,
  GitStatusResult,
  GitWorktreeCreateResult,
  GitWorktreeInfo,
  HarnessSnapshotData,
  InlineReviewComment,
  MemoryEntityDetail,
  MemoryGraphData,
  MemorySearchItem,
  MemoryStatsData,
  ModelDescriptor,
  PermissionCheckResult,
  PermissionMode,
  PreviewServerState,
  PtyDataEvent,
  PtyExitEvent,
  PtySpawnResult,
  ScheduledTaskItem,
  SessionDetailPayload,
  SessionMetaOverride,
  SlashCommandItem,
  SshHostEntry
} from "../shared/protocol.js";
import { AgentBridge } from "./agent-bridge.js";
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
  type SideChatCliRunner,
  updateSessionMeta,
  upsertScheduledTask,
  writeConnectorPolicies
} from "./desktop-extras.js";
import { EquaxisServices } from "./equaxis-services.js";
import { NativeClient } from "./native-client.js";
import { resolveDesktopRoot, resolveRepoRoot } from "./paths.js";
import { PreviewManager } from "./preview-manager.js";
import {
  DesktopScheduleRunner,
  type ScheduleExecutionContext
} from "./schedule-runner.js";

export type DesktopRpcMethod =
  | "getBootstrap"
  | "pickDirectory"
  | "switchWorkspace"
  | "fsTree"
  | "fsSearch"
  | "fsRead"
  | "fsWrite"
  | "gitStatus"
  | "gitDiff"
  | "gitWorktrees"
  | "gitWorktreeCreate"
  | "gitWorktreeRemove"
  | "gitDiscard"
  | "ptySpawn"
  | "ptyWrite"
  | "ptyResize"
  | "ptyKill"
  | "setPermissionMode"
  | "sessionsList"
  | "sessionsRead"
  | "sessionsCreate"
  | "agentSend"
  | "agentAbort"
  | "agentCompact"
  | "agentSetModel"
  | "agentSetThinkingLevel"
  | "modelsList"
  | "commandsList"
  | "harnessSnapshot"
  | "memoryStats"
  | "memorySearch"
  | "memoryGraph"
  | "memoryEntity"
  | "approvalsList"
  | "approvalsResolve"
  | "previewState"
  | "previewStart"
  | "previewStop"
  | "sessionMetaList"
  | "sessionMetaUpdate"
  | "sshHostsList"
  | "scheduledList"
  | "scheduledUpsert"
  | "scheduledDelete"
  | "schedulesRunNow"
  | "companionOverview"
  | "companionSubmitTask"
  | "connectorPoliciesGet"
  | "connectorPoliciesSet"
  | "sideChatAsk";

export interface DesktopRuntimeOptions {
  desktopRoot?: string;
  repoRoot?: string;
  defaultCwd?: string;
  pickDirectoryImpl?: () => Promise<string | null>;
  uiStateFile?: string;
  sshConfigFile?: string;
  schedulesFile?: string;
  connectorPoliciesFile?: string;
  agentCliPath?: string;
  sideChatCliRunner?: SideChatCliRunner;
  scheduleRunnerExecutor?: (context: ScheduleExecutionContext) => Promise<void>;
  autoStartScheduleRunner?: boolean;
}

/**
 * 统一桌面运行时核心：聚合 NativeClient、EquaxisServices、AgentBridge 与 PreviewManager，
 * 供 Electron IPC 与本地 HTTP/WS Bridge Server 共用，避免重复分发逻辑。
 */
export class DesktopRuntime {
  readonly desktopRoot: string;
  readonly repoRoot: string;
  readonly defaultCwd: string;
  readonly nativeClient: NativeClient;
  readonly services: EquaxisServices;
  readonly agentBridge: AgentBridge;
  readonly previewManager: PreviewManager;
  readonly scheduleRunner: DesktopScheduleRunner;

  private readonly recentWorkspaces: string[] = [];
  private readonly authorizedWorkspaces = new Set<string>();
  private readonly registeredWorkspaceRoots = new Set<string>();
  private readonly pickDirectoryImpl?: () => Promise<string | null>;
  private readonly uiStateFile: string;
  private readonly sshConfigFile: string;
  private readonly schedulesFile: string;
  private readonly connectorPoliciesFile: string;
  private readonly sideChatCliRunner?: SideChatCliRunner;

  constructor(options: DesktopRuntimeOptions = {}) {
    this.desktopRoot = options.desktopRoot ?? resolveDesktopRoot();
    this.repoRoot = options.repoRoot ?? resolveRepoRoot();
    this.defaultCwd = path.resolve(
      options.defaultCwd ??
        process.env.EQUAXIS_DESKTOP_CWD?.trim() ??
        process.env.EQUAXIS_PROJECT_ROOT?.trim() ??
        this.repoRoot
    );
    this.pickDirectoryImpl = options.pickDirectoryImpl;
    this.uiStateFile = options.uiStateFile ?? defaultUiStatePath();
    this.sshConfigFile = options.sshConfigFile ?? defaultSshConfigPath();
    this.schedulesFile = options.schedulesFile ?? defaultSchedulesPath();
    this.connectorPoliciesFile = options.connectorPoliciesFile ?? defaultConnectorPoliciesPath();
    this.sideChatCliRunner = options.sideChatCliRunner;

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
      cliPath: options.agentCliPath
    });
    this.previewManager = new PreviewManager({ repoRoot: this.repoRoot });

    this.authorizeWorkspace(this.defaultCwd);

    this.scheduleRunner = new DesktopScheduleRunner({
      services: this.services,
      schedulesFile: this.schedulesFile,
      getWorkspaces: () => [...this.registeredWorkspaceRoots],
      createWorktree: async ({ cwd, branch, includeSync }) => {
        const res = await this.nativeClient.gitWorktreeCreate({ cwd, branch, includeSync });
        return { ok: res.ok, path: res.path, branch: res.branch };
      },
      executor:
        options.scheduleRunnerExecutor ??
        (async ({ task, runCwd }) => {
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
        })
    });
    if (options.autoStartScheduleRunner !== false) {
      this.scheduleRunner.start();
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

  private authorizeWorkspace(cwd: string | undefined): string | null {
    if (!cwd) return null;
    const resolved = path.resolve(cwd);
    const canonical = this.resolveCanonicalOrAbs(resolved);
    this.authorizedWorkspaces.add(resolved);
    this.authorizedWorkspaces.add(canonical);
    this.registeredWorkspaceRoots.add(resolved);
    this.recordWorkspace(resolved);
    return resolved;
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
    return { ok: true, cwd: resolved };
  }

  recordWorkspace(cwd: string | undefined): void {
    if (!cwd) return;
    const resolved = path.resolve(cwd);
    if (!fs.existsSync(resolved)) return;
    const idx = this.recentWorkspaces.indexOf(resolved);
    if (idx !== -1) this.recentWorkspaces.splice(idx, 1);
    this.recentWorkspaces.unshift(resolved);
    if (this.recentWorkspaces.length > 8) {
      this.recentWorkspaces.length = 8;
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

  async sessionsList(params?: { cwd?: string }): Promise<DesktopSessionInfo[]> {
    if (params?.cwd) {
      const cwd = this.assertAuthorizedWorkspace(params.cwd);
      return await this.agentBridge.sessionsList({ cwd });
    }
    return await this.agentBridge.sessionsList(undefined);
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
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
  }): Promise<{ accepted: boolean; disposition?: string }> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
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
    return await this.agentBridge.modelsList();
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
    decision: "approve" | "deny";
  }): Promise<{ ok: boolean }> {
    const cwd = this.assertAuthorizedWorkspace(params.cwd);
    return await this.services.approvalsResolve(cwd, params.id, params.decision);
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

  async invokeRpc(method: string, params: unknown): Promise<unknown> {
    const p = (params && typeof params === "object" ? params : {}) as Record<string, any>;
    switch (method as DesktopRpcMethod) {
      case "getBootstrap":
        return await this.getBootstrap();
      case "pickDirectory":
        return await this.pickDirectory();
      case "switchWorkspace":
        return await this.switchWorkspace(p as { cwd: string });
      case "fsTree":
        return await this.fsTree(p as { root: string; relPath?: string; depth?: number });
      case "fsSearch":
        return await this.fsSearch(p as { root: string; query: string; limit?: number });
      case "fsRead":
        return await this.fsRead(p as { root: string; relPath: string; maxBytes?: number });
      case "fsWrite":
        return await this.fsWrite(p as { root: string; relPath: string; content: string });
      case "gitStatus":
        return await this.gitStatus(p as { cwd: string });
      case "gitDiff":
        return await this.gitDiff(p as { cwd: string; filePath?: string; staged?: boolean });
      case "gitWorktrees":
        return await this.gitWorktrees(p as { cwd: string });
      case "gitWorktreeCreate":
        return await this.gitWorktreeCreate(
          p as { cwd: string; branch: string; dirName?: string; includeSync?: boolean }
        );
      case "gitWorktreeRemove":
        return await this.gitWorktreeRemove(
          p as { cwd: string; worktreePath: string; force?: boolean }
        );
      case "gitDiscard":
        return await this.gitDiscard(p as { cwd: string; filePath: string });
      case "ptySpawn":
        return await this.ptySpawn(p as { cwd: string; cols: number; rows: number; shell?: string });
      case "ptyWrite":
        return await this.ptyWrite(p as { id: string; dataBase64: string });
      case "ptyResize":
        return await this.ptyResize(p as { id: string; cols: number; rows: number });
      case "ptyKill":
        return await this.ptyKill(p as { id: string });
      case "setPermissionMode":
        return await this.setPermissionMode(
          p as { sessionId: string; cwd: string; mode: PermissionMode }
        );
      case "sessionsList":
        return await this.sessionsList(params ? (p as { cwd?: string }) : undefined);
      case "sessionsRead":
        return await this.sessionsRead(
          p as { sessionPath: string; permissionMode?: PermissionMode }
        );
      case "sessionsCreate":
        return await this.sessionsCreate(
          p as {
            cwd: string;
            isolatedWorktree?: boolean;
            branchName?: string;
            permissionMode?: PermissionMode;
            executionEnv?: ExecutionEnv;
            sshHost?: string;
          }
        );
      case "agentSend":
        return await this.agentSend(
          p as {
            sessionId: string;
            cwd: string;
            sessionFile?: string;
            message: string;
            permissionMode: PermissionMode;
            reviewComments?: InlineReviewComment[];
            model?: { provider: string; modelId: string };
            thinkingLevel?: string;
            executionEnv?: ExecutionEnv;
            sshHost?: string;
          }
        );
      case "agentAbort":
        return await this.agentAbort(p as { sessionId: string });
      case "agentCompact":
        return await this.agentCompact(p as { sessionId: string; customInstructions?: string });
      case "agentSetModel":
        return await this.agentSetModel(
          p as { sessionId: string; provider: string; modelId: string }
        );
      case "agentSetThinkingLevel":
        return await this.agentSetThinkingLevel(p as { sessionId: string; level: string });
      case "modelsList":
        return await this.modelsList();
      case "commandsList":
        return await this.commandsList(p as { cwd: string });
      case "harnessSnapshot":
        return await this.harnessSnapshot(p as { cwd: string });
      case "memoryStats":
        return await this.memoryStats(p as { cwd: string });
      case "memorySearch":
        return await this.memorySearch(p as { cwd: string; query: string; limit?: number });
      case "memoryGraph":
        return await this.memoryGraph(p as { cwd: string; limit?: number });
      case "memoryEntity":
        return await this.memoryEntity(p as { cwd: string; entity: string });
      case "approvalsList":
        return await this.approvalsList(p as { cwd: string });
      case "approvalsResolve":
        return await this.approvalsResolve(
          p as { cwd: string; id: string; decision: "approve" | "deny" }
        );
      case "previewState":
        return await this.previewState(p as { cwd: string });
      case "previewStart":
        return await this.previewStart(p as { cwd: string; scriptName?: string });
      case "previewStop":
        return await this.previewStop(p as { cwd: string });
      case "sessionMetaList":
        return await this.sessionMetaList();
      case "sessionMetaUpdate":
        return await this.sessionMetaUpdate(
          p as { sessionId: string; patch: SessionMetaOverride }
        );
      case "sshHostsList":
        return await this.sshHostsList();
      case "scheduledList":
        return await this.scheduledList(p as { cwd: string });
      case "scheduledUpsert":
        return await this.scheduledUpsert(
          p as { cwd: string; task: Omit<ScheduledTaskItem, "source"> }
        );
      case "scheduledDelete":
        return await this.scheduledDelete(p as { cwd: string; id: string });
      case "schedulesRunNow":
        return await this.schedulesRunNow(p as { cwd: string; id: string });
      case "companionOverview":
        return await this.companionOverview(p as { cwd: string });
      case "companionSubmitTask":
        return await this.companionSubmitTask(
          p as { cwd: string; teammate: string; instruction: string; priority?: number }
        );
      case "connectorPoliciesGet":
        return await this.connectorPoliciesGet();
      case "connectorPoliciesSet":
        return await this.connectorPoliciesSet(p as { policies: ConnectorPolicyMap });
      case "sideChatAsk":
        return await this.sideChatAsk(
          p as { cwd: string; question: string; mainContextSummary: string }
        );
      default:
        throw new Error(`Unknown RPC method: ${method}`);
    }
  }

  async dispose(): Promise<void> {
    await this.scheduleRunner.stop().catch(() => {});
    await Promise.allSettled([
      this.agentBridge.dispose(),
      this.previewManager.dispose(),
      this.nativeClient.dispose()
    ]);
  }
}
