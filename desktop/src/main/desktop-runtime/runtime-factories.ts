import path from "node:path";
import type * as P from "../../shared/protocol.js";
import type {
  NotificationDispatchInput,
  NotificationDispatchResult
} from "../../shared/protocol.js";
import type { AgentBridge } from "../agent-bridge.js";
import type { BrowserManager } from "../browser-manager.js";
import {
  defaultConnectorPoliciesPath,
  defaultSchedulesPath,
  defaultSshConfigPath,
  defaultUiStatePath,
  type SideChatCliRunner
} from "../desktop-extras.js";
import {
  defaultHooksConfigPath,
  defaultMcpServersPath,
  defaultSettingsPath,
  defaultUserSkillsDir
} from "../desktop-settings.js";
import type { EquaxisServices } from "../equaxis-services.js";
import type { NativeClient } from "../native-client.js";
import type { NotificationDispatchDeps } from "../notifications-service.js";
import { resolveDesktopRoot, resolveRepoRoot } from "../paths.js";
import { PrService } from "../pr-service.js";
import {
  defaultProjectsFilePath,
  defaultScratchSessionsDir,
  isExistingDirectory,
  isInternalWorktreePath,
  isRootFilesystemPath,
  readProjectRegistry
} from "../projects-service.js";
import { defaultScheduleRunsPath } from "../schedule-history.js";
import {
  captureGitWorktreePatch,
  DesktopScheduleRunner,
  type ScheduleExecutionContext,
  type ScheduleExecutionResult
} from "../schedule-runner.js";
import type { TeleportService } from "../teleport-service.js";
import type { SessionIndexService } from "../session-index-service.js";
import { defaultSessionIndexDbPath } from "../session-index.js";
import type { VoiceSttDeps } from "../voice-stt-service.js";
import { readSessionUsageMetricsSafe } from "./notification-helpers.js";
import type { DesktopRuntimeOptions } from "./types.js";
import type { WorkspaceAuthManager } from "./workspace-auth.js";

export interface ResolvedRuntimePaths {
  desktopRoot: string;
  repoRoot: string;
  defaultCwd: string;
  uiStateFile: string;
  sshConfigFile: string;
  schedulesFile: string;
  scheduleRunsFile: string;
  connectorPoliciesFile: string;
  settingsFile: string;
  hooksGlobalFile: string;
  mcpServersFile: string;
  userSkillsDir: string;
  projectsFile: string;
  scratchSessionsDir: string;
  sessionIndexDbPath: string;
  teleportStateDir?: string;
}

function resolveLastOpenedProjectCwd(projectsFile: string): string | null {
  try {
    const saved = readProjectRegistry(projectsFile);
    let bestPath: string | null = null;
    let bestTs = -1;
    for (const item of saved) {
      const raw = typeof item?.path === "string" ? item.path.trim() : "";
      if (
        !raw ||
        isRootFilesystemPath(raw) ||
        isInternalWorktreePath(raw) ||
        !isExistingDirectory(raw)
      ) {
        continue;
      }
      const ts =
        typeof item.lastOpenedAt === "number" && Number.isFinite(item.lastOpenedAt)
          ? item.lastOpenedAt
          : 0;
      if (bestPath === null || ts > bestTs) {
        bestPath = path.resolve(raw);
        bestTs = ts;
      }
    }
    return bestPath;
  } catch {
    return null;
  }
}

export function resolveRuntimePaths(options: DesktopRuntimeOptions): ResolvedRuntimePaths {
  const desktopRoot = options.desktopRoot ?? resolveDesktopRoot();
  const repoRoot = options.repoRoot ?? resolveRepoRoot();
  const customStateAnchor =
    options.uiStateFile ??
    options.settingsFile ??
    options.schedulesFile ??
    options.connectorPoliciesFile ??
    options.hooksGlobalFile ??
    options.mcpServersFile ??
    options.scheduleRunsFile;
  const customStateRoot = customStateAnchor ? path.dirname(path.resolve(customStateAnchor)) : null;
  const projectsFile =
    options.projectsFile ??
    (customStateRoot
      ? path.join(customStateRoot, "desktop-projects.json")
      : defaultProjectsFilePath());
  const explicitDefaultCwd =
    options.defaultCwd ??
    process.env.EQUAXIS_DESKTOP_CWD?.trim() ??
    process.env.EQUAXIS_PROJECT_ROOT?.trim();
  const defaultCwd = path.resolve(
    explicitDefaultCwd || resolveLastOpenedProjectCwd(projectsFile) || repoRoot
  );

  return {
    desktopRoot,
    repoRoot,
    defaultCwd,
    uiStateFile: options.uiStateFile ?? defaultUiStatePath(),
    sshConfigFile: options.sshConfigFile ?? defaultSshConfigPath(),
    schedulesFile: options.schedulesFile ?? defaultSchedulesPath(),
    connectorPoliciesFile: options.connectorPoliciesFile ?? defaultConnectorPoliciesPath(),
    settingsFile: options.settingsFile ?? defaultSettingsPath(),
    mcpServersFile: options.mcpServersFile ?? defaultMcpServersPath(),
    userSkillsDir: options.userSkillsDir ?? defaultUserSkillsDir(),
    hooksGlobalFile:
      options.hooksGlobalFile ??
      (customStateRoot ? path.join(customStateRoot, "hooks.json") : defaultHooksConfigPath()),
    scheduleRunsFile:
      options.scheduleRunsFile ??
      (customStateRoot
        ? path.join(customStateRoot, "desktop-schedule-runs.json")
        : defaultScheduleRunsPath()),
    projectsFile,
    scratchSessionsDir: path.resolve(
      options.scratchSessionsDir ??
        (customStateRoot
          ? path.join(customStateRoot, "scratch-sessions")
          : defaultScratchSessionsDir())
    ),
    sessionIndexDbPath:
      options.sessionIndexDbPath ??
      (customStateRoot
        ? path.join(customStateRoot, "session-index.sqlite")
        : defaultSessionIndexDbPath()),
    teleportStateDir:
      options.teleportStateDir ??
      (customStateRoot ? path.join(customStateRoot, "teleport") : undefined)
  };
}

export function createDesktopContextBuilders(deps: {
  repoRoot: string;
  paths: ResolvedRuntimePaths;
  piAgentHomeDir?: string;
  pickDirectoryImpl?: () => Promise<string | null>;
  workspaceAuth: WorkspaceAuthManager;
  agentBridge: AgentBridge;
  sessionIndexService: SessionIndexService;
  nativeClient: NativeClient;
  services: EquaxisServices;
  browserManager: BrowserManager;
  teleportService: TeleportService;
  scheduleRunner: DesktopScheduleRunner;
  onSettingsChanged?: (settings: P.DesktopSettings) => void;
  notificationDeps: NotificationDispatchDeps;
  voiceSttDeps?: VoiceSttDeps;
  voiceTranscribeImpl?: DesktopRuntimeOptions["voiceTranscribeImpl"];
  sideChatCliRunner?: SideChatCliRunner;
}) {
  return {
    getProjectSessionContext: () => ({
      repoRoot: deps.repoRoot,
      settingsFile: deps.paths.settingsFile,
      projectsFile: deps.paths.projectsFile,
      uiStateFile: deps.paths.uiStateFile,
      scratchSessionsDir: deps.paths.scratchSessionsDir,
      piAgentHomeDir: deps.piAgentHomeDir,
      pickDirectoryImpl: deps.pickDirectoryImpl,
      workspaceAuth: deps.workspaceAuth,
      agentBridge: deps.agentBridge,
      sessionIndexService: deps.sessionIndexService
    }),
    getSettingsOpsContext: () => ({
      nativeClient: deps.nativeClient,
      uiStateFile: deps.paths.uiStateFile,
      repoRoot: deps.repoRoot,
      settingsFile: deps.paths.settingsFile,
      hooksGlobalFile: deps.paths.hooksGlobalFile,
      mcpServersFile: deps.paths.mcpServersFile,
      userSkillsDir: deps.paths.userSkillsDir,
      connectorPoliciesFile: deps.paths.connectorPoliciesFile,
      piAgentHomeDir: deps.piAgentHomeDir,
      services: deps.services,
      agentBridge: deps.agentBridge,
      browserManager: deps.browserManager,
      workspaceAuth: deps.workspaceAuth,
      onSettingsChanged: deps.onSettingsChanged,
      notificationDeps: deps.notificationDeps,
      voiceSttDeps: deps.voiceSttDeps,
      voiceTranscribeImpl: deps.voiceTranscribeImpl
    }),
    getWorkspaceOpsContext: () => ({
      repoRoot: deps.repoRoot,
      settingsFile: deps.paths.settingsFile,
      uiStateFile: deps.paths.uiStateFile,
      sshConfigFile: deps.paths.sshConfigFile,
      schedulesFile: deps.paths.schedulesFile,
      scheduleRunsFile: deps.paths.scheduleRunsFile,
      connectorPoliciesFile: deps.paths.connectorPoliciesFile,
      piAgentHomeDir: deps.piAgentHomeDir,
      nativeClient: deps.nativeClient,
      services: deps.services,
      agentBridge: deps.agentBridge,
      teleportService: deps.teleportService,
      scheduleRunner: deps.scheduleRunner,
      workspaceAuth: deps.workspaceAuth,
      sideChatCliRunner: deps.sideChatCliRunner
    })
  };
}

export function createRuntimePrService(params: {
  options: DesktopRuntimeOptions;
  nativeClient: NativeClient;
  services: EquaxisServices;
  workspaceAuth: WorkspaceAuthManager;
}): PrService {
  if (params.options.prService) return params.options.prService;
  return new PrService({
    execImpl: params.options.prExecImpl,
    createWorktreeImpl: async ({ cwd, branch }) => {
      try {
        const res = await params.nativeClient.gitWorktreeCreate({
          cwd,
          branch,
          includeSync: true
        });
        if (res.ok && res.path) {
          params.workspaceAuth.authorizeWorkspace(res.path);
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
        const snap = await params.services.harnessSnapshot(cwd);
        return Boolean(snap.ok && snap.doctor?.ok);
      } catch {
        return false;
      }
    }
  });
}

const RETRYABLE_TRANSIENT_ERROR_RE =
  /\b(?:429|500|502|503|504|529)\b|rate[\s_-]?limit|too many requests|overloaded|temporarily unavailable|service unavailable|bad gateway|gateway timeout|econnreset|etimedout|epipe|socket hang up|fetch failed|network error|context[\s_-]?(?:length|window|overflow)|prompt is too long|maximum context/i;

function isRetryableTransientErrorMessage(message: string | undefined): boolean {
  return typeof message === "string" && RETRYABLE_TRANSIENT_ERROR_RE.test(message);
}

// The RPC prompt acknowledgement only means accepted. Keep the runner lease
// through the settled terminal event (ignoring intermediate willRetry agent_end
// cycles), run headlessly under dontAsk, and stop the temporary session runtime.
export async function runScheduledTurn(
  bridge: AgentBridge,
  { task, runCwd }: ScheduleExecutionContext
): Promise<ScheduleExecutionResult> {
  const { session } = await bridge.sessionsCreate({ cwd: runCwd, permissionMode: "dontAsk" });
  let settled = false;
  let settleResolve!: (error?: Error) => void;
  const finished = new Promise<Error | undefined>((resolve) => {
    settleResolve = resolve;
  });

  let sawRunning = false;
  let retryingOrCompacting = false;
  let pendingError: Error | null = null;
  let errorGraceTimer: ReturnType<typeof setTimeout> | null = null;
  let budgetAbortTriggered = false;
  let costUsd = 0;
  let inputTokens = 0;
  let outputTokens = 0;

  const clearErrorGraceTimer = () => {
    if (errorGraceTimer) {
      clearTimeout(errorGraceTimer);
      errorGraceTimer = null;
    }
  };

  const settle = (error?: Error) => {
    if (settled) return;
    settled = true;
    clearErrorGraceTimer();
    settleResolve(error);
  };

  const off = bridge.onAgentEvent((event) => {
    if (event.sessionId !== session.id) return;
    if (event.type === "status") {
      if (event.isRunning) {
        sawRunning = true;
        clearErrorGraceTimer();
      } else {
        settle(pendingError ?? undefined);
      }
      return;
    }
    if (event.type === "auto_retry_start" || event.type === "compaction_start") {
      retryingOrCompacting = true;
      clearErrorGraceTimer();
      pendingError = null;
      return;
    }
    if (event.type === "auto_retry_end") {
      retryingOrCompacting = false;
      if (!event.success) {
        pendingError = new Error(
          event.finalError || event.errorMessage || pendingError?.message || "Scheduled task auto-retry failed"
        );
      } else {
        pendingError = null;
      }
      return;
    }
    if (event.type === "compaction_end") {
      retryingOrCompacting = Boolean(event.willRetry);
      if (event.willRetry) {
        pendingError = null;
      } else if (event.aborted) {
        pendingError = new Error(event.errorMessage || "Scheduled task compaction aborted");
      }
      return;
    }
    if (event.type === "message_start") {
      clearErrorGraceTimer();
      pendingError = null;
      return;
    }
    if (event.type === "error") {
      const err = new Error(event.message || "Scheduled task error");
      pendingError = err;
      if (!sawRunning && !retryingOrCompacting && !isRetryableTransientErrorMessage(event.message)) {
        clearErrorGraceTimer();
        errorGraceTimer = setTimeout(() => {
          errorGraceTimer = null;
          if (!retryingOrCompacting && pendingError) {
            settle(pendingError);
          }
        }, 50);
        errorGraceTimer.unref?.();
      }
      return;
    }
    if (event.type === "message_end") {
      if (event.aborted) {
        settle(new Error("Scheduled task cancelled"));
        return;
      }
      costUsd += event.usage?.costUsd ?? 0;
      inputTokens += event.usage?.inputTokens ?? 0;
      outputTokens += event.usage?.outputTokens ?? 0;
      if (task.maxBudgetUsd && costUsd >= task.maxBudgetUsd && event.expectingTools && !budgetAbortTriggered) {
        budgetAbortTriggered = true;
        void bridge.agentAbort({ sessionId: session.id }).catch(() => undefined);
      }
      return;
    }
    if (event.type === "agent_end") {
      if (event.willRetry) {
        retryingOrCompacting = true;
        clearErrorGraceTimer();
        pendingError = null;
        return;
      }
      retryingOrCompacting = false;
      if (!sawRunning) {
        settle(pendingError ?? undefined);
      }
    }
  });

  const timer = setTimeout(() => settle(new Error("Scheduled task timed out")), 300_000);
  timer.unref?.();
  try {
    const sent = bridge
      .agentSend({
        sessionId: session.id,
        cwd: runCwd,
        sessionFile: session.path,
        message: task.prompt,
        permissionMode: "dontAsk"
      })
      .then((result) => {
        if (!result.accepted) throw new Error("Scheduled task was not accepted");
      });
    const error = await Promise.race([finished, sent.then(() => finished)]);
    if (error) {
      await bridge.agentAbort({ sessionId: session.id }).catch(() => undefined);
      if (!task.maxBudgetUsd || costUsd < task.maxBudgetUsd) throw error;
    }
    const recorded = readSessionUsageMetricsSafe(session.path);
    return {
      costUsd: Math.max(costUsd, recorded.costUsd ?? 0),
      inputTokens: Math.max(inputTokens, recorded.inputTokens ?? 0),
      outputTokens: Math.max(outputTokens, recorded.outputTokens ?? 0)
    };
  } finally {
    clearTimeout(timer);
    clearErrorGraceTimer();
    off();
    await bridge.stopSessionRuntime?.(session.id).catch(() => undefined);
  }
}

export function createRuntimeScheduleRunner(params: {
  options: DesktopRuntimeOptions;
  schedulesFile: string;
  scheduleRunsFile: string;
  services: EquaxisServices;
  nativeClient: NativeClient;
  agentBridge: AgentBridge;
  workspaceAuth: WorkspaceAuthManager;
  notificationsDispatch: (input: NotificationDispatchInput) => Promise<NotificationDispatchResult>;
}): DesktopScheduleRunner {
  return new DesktopScheduleRunner({
    services: params.services,
    schedulesFile: params.schedulesFile,
    historyFile: params.scheduleRunsFile,
    notifyPause: async (notice) => {
      await params.notificationsDispatch({ event: "scheduleCompleted", ...notice });
    },
    getWorkspaces: () => [...params.workspaceAuth.registeredWorkspaceRoots],
    listWorktrees: async ({ cwd }) => {
      const list = await params.nativeClient.gitWorktrees({ cwd });
      for (const wt of list) {
        if (wt.path) params.workspaceAuth.authorizeWorkspace(wt.path);
      }
      return list;
    },
    createWorktree: async ({ cwd, branch, includeSync }) => {
      const res = await params.nativeClient.gitWorktreeCreate({ cwd, branch, includeSync });
      if (res.ok && res.path) {
        params.workspaceAuth.authorizeWorkspace(res.path);
      }
      return { ok: res.ok, path: res.path, branch: res.branch };
    },
    removeWorktree: async ({ cwd, worktreePath, force }) => {
      return await params.nativeClient.gitWorktreeRemove({ cwd, worktreePath, force });
    },
    captureWorktreePatch:
      params.options.scheduleCaptureWorktreePatch ??
      (async ({ runCwd, maxPatchBytes }) => await captureGitWorktreePatch(runCwd, maxPatchBytes)),
    onRunRecorded: (record) => {
      if (record.status === "budget_exceeded") {
        void params
          .notificationsDispatch({
            event: "agentError",
            title: `定时任务预算超限 · ${record.taskName}`,
            body: record.error ?? `费用 $${record.costUsd.toFixed(4)} 超出预算上限`
          })
          .catch(() => undefined);
      }
    },
    executor: async (context) => {
      const runExecutor =
        params.options.scheduleRunnerExecutor ??
        ((context:ScheduleExecutionContext)=>runScheduledTurn(params.agentBridge,context));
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
          await params
            .notificationsDispatch({
              event: "scheduleCompleted",
              title: `定时任务完成 · ${context.task.name}`,
              body: context.runCwd
            })
            .catch(() => undefined);
        }
        return result;
      } catch (err) {
        await params
          .notificationsDispatch({
            event: "agentError",
            title: `定时任务失败 · ${context.task.name}`,
            body: err instanceof Error ? err.message : String(err)
          })
          .catch(() => undefined);
        throw err;
      }
    }
  });
}
