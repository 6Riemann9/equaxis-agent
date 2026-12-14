import path from "node:path";
import type * as P from "../../shared/protocol.js";
import type { AgentBridge } from "../agent-bridge.js";
import { PaFleetManager } from "../pa-fleet-manager.js";
import type { SessionIndexService } from "../session-index-service.js";
import { resolveEquaxisUserHomeDir } from "../settings/shared.js";
import type { ResolvedRuntimePaths } from "./runtime-factories.js";
import type { DesktopRuntimeOptions } from "./types.js";

export interface PaRuntimeDeps {
  readonly defaultCwd: string;
  readonly repoRoot: string;
  readonly agentBridge: AgentBridge;
  readonly sessionIndexService: SessionIndexService;
  assertAuthorizedWorkspace: (cwd: string | undefined, label?: string) => string;
  getAuthorizedWorkspaceRoots: () => string[];
  projectsList: () => Promise<P.RegisteredProjectItem[]>;
  sessionsList: (p?: { cwd?: string }) => Promise<P.DesktopSessionInfo[]>;
  sessionsListAll: (p?: {
    query?: string;
    filter?: "all" | "unassigned" | "archived";
  }) => Promise<P.GlobalSessionEntry[]>;
  sessionsRead: (p: {
    sessionPath: string;
    permissionMode?: P.PermissionMode;
  }) => Promise<P.SessionDetailPayload>;
  sessionsReadRange: (p: P.SessionReadRangeParams) => Promise<P.SessionReadRangeResult>;
  sessionsCreate: (p: {
    cwd: string;
    permissionMode?: P.PermissionMode;
  }) => Promise<P.SessionDetailPayload>;
  agentSend: (p: {
    sessionId: string;
    cwd: string;
    sessionFile?: string;
    message: string;
    permissionMode: P.PermissionMode;
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
    streamingBehavior?: "steer" | "followUp";
  }) => Promise<{ accepted: boolean; disposition?: string }>;
  agentAbort: (p: { sessionId: string }) => Promise<void>;
  agentSetModel: (p: { sessionId: string; provider: string; modelId: string }) => Promise<void>;
  agentSetThinkingLevel: (p: { sessionId: string; level: string }) => Promise<void>;
  setPermissionMode: (p: {
    sessionId: string;
    cwd: string;
    mode: P.PermissionMode;
  }) => Promise<P.PermissionCheckResult>;
  approvalsList: (p: { cwd: string }) => Promise<P.ApprovalItem[]>;
  approvalsResolve: (p: {
    cwd: string;
    id: string;
    decision: P.ApprovalDecision;
    sessionId?: string;
    responseValue?: string;
  }) => Promise<{ ok: boolean }>;
  backgroundTasksSnapshot: (p?: { cwd?: string }) => Promise<P.BackgroundTasksSnapshot>;
  settingsGet: () => Promise<P.DesktopSettings>;
  onAgentEvent: (listener: (event: P.AgentStreamEvent) => void) => () => void;
}

export function resolveRuntimePaHomeDir(options: DesktopRuntimeOptions): string | undefined {
  if (options.paHomeDir) return options.paHomeDir;
  if (options.piAgentHomeDir) return resolveEquaxisUserHomeDir(options.piAgentHomeDir);
  const customFile = options.settingsFile ?? options.uiStateFile ?? options.projectsFile;
  if (!customFile) return undefined;
  const dir = path.dirname(path.resolve(customFile));
  return path.basename(dir) === ".equaxis" ? path.dirname(dir) : dir;
}

export function createRuntimePaFleetManager(
  runtime: PaRuntimeDeps,
  options: DesktopRuntimeOptions,
  _paths: ResolvedRuntimePaths,
  appVersion: string
): PaFleetManager {
  const resolvedPaHomeDir = resolveRuntimePaHomeDir(options);
  const manager = new PaFleetManager({
    repoRoot: runtime.repoRoot,
    paHomeDir: resolvedPaHomeDir,
    piAgentHomeDir: options.piAgentHomeDir,
    hubVersion: appVersion,
    host: {
      defaultCwd: runtime.defaultCwd,
      repoRoot: runtime.repoRoot,
      paHomeDir: resolvedPaHomeDir,
      piAgentHomeDir: options.piAgentHomeDir,
      assertAuthorizedWorkspace: (cwd, label) => runtime.assertAuthorizedWorkspace(cwd, label),
      getAuthorizedWorkspaceRoots: () => runtime.getAuthorizedWorkspaceRoots(),
      projectsList: () => runtime.projectsList(),
      sessionsList: (p) =>
        runtime.agentBridge.sessionsList({
          includeBranch: false,
          includeHub: false,
          ...(p?.cwd ? { cwd: runtime.assertAuthorizedWorkspace(p.cwd) } : {})
        }),
      sessionsListAll: (p) => runtime.sessionsListAll(p),
      sessionsRead: (p) => runtime.sessionsRead(p),
      sessionsReadRange: (p) => runtime.sessionsReadRange(p),
      sessionsCreate: (p) => runtime.sessionsCreate(p),
      agentSend: (p) => runtime.agentSend(p),
      agentAbort: (p) => runtime.agentAbort(p),
      agentSetModel: (p) => runtime.agentSetModel(p),
      agentSetThinkingLevel: (p) => runtime.agentSetThinkingLevel(p),
      setPermissionMode: (p) => runtime.setPermissionMode(p),
      modelsList: (opts) => runtime.agentBridge.modelsList(opts),
      approvalsList: (p) => runtime.approvalsList(p),
      approvalsResolve: (p) => runtime.approvalsResolve(p),
      backgroundTasksSnapshot: (p) => runtime.backgroundTasksSnapshot(p),
      settingsGet: () => runtime.settingsGet(),
      onAgentEvent: (listener) => runtime.onAgentEvent(listener),
      onSessionIndexSynced: (listener) => runtime.sessionIndexService.onSynced(listener),
      getPendingApprovalsLive: () => runtime.agentBridge.getPendingApprovals()
    }
  });
  const shouldAutoStartPa =
    options.autoStartPaFleet === true ||
    (options.autoStartPaFleet !== false &&
      process.env.NODE_ENV !== "test" &&
      !process.env.NODE_TEST_CONTEXT &&
      (!process.env.EQUAXIS_E2E_HOME?.trim() || process.env.EQUAXIS_E2E_ENABLE_PA === "1"));
  if (shouldAutoStartPa) {
    void manager.autoStartIfConfigured();
  }
  return manager;
}
