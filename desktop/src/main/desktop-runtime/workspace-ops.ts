import type * as P from "../../shared/protocol.js";
import type { AgentBridge } from "../agent-bridge.js";
import {
  askSideChat,
  deleteScheduledTask,
  listScheduledTasks,
  listSessionMeta,
  listSshHosts,
  readConnectorPolicies,
  type SideChatCliRunner,
  updateSessionMeta,
  upsertScheduledTask,
  writeConnectorPolicies
} from "../desktop-extras.js";
import type { EquaxisServices } from "../equaxis-services.js";
import type { NativeClient } from "../native-client.js";
import { queryScheduledRunHistory } from "../schedule-history.js";
import type { DesktopScheduleRunner } from "../schedule-runner.js";
import type { TeleportService } from "../teleport-service.js";
import type { WorkspaceAuthManager } from "./workspace-auth.js";

export interface WorkspaceOpsContext {
  repoRoot: string;
  settingsFile: string;
  uiStateFile: string;
  sshConfigFile: string;
  schedulesFile: string;
  scheduleRunsFile: string;
  connectorPoliciesFile: string;
  piAgentHomeDir?: string;
  nativeClient: NativeClient;
  services: EquaxisServices;
  agentBridge: AgentBridge;
  teleportService: TeleportService;
  scheduleRunner: DesktopScheduleRunner;
  workspaceAuth: WorkspaceAuthManager;
  sideChatCliRunner?: SideChatCliRunner;
}

export async function gitWorktreesOperation(
  ctx: WorkspaceOpsContext,
  params: { cwd: string }
): Promise<P.GitWorktreeInfo[]> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  const list = await ctx.nativeClient.gitWorktrees({ cwd });
  for (const wt of list) {
    if (wt.path) ctx.workspaceAuth.authorizeWorkspace(wt.path);
  }
  return list;
}

export async function gitWorktreeCreateOperation(
  ctx: WorkspaceOpsContext,
  params: { cwd: string; branch: string; dirName?: string; includeSync?: boolean }
): Promise<P.GitWorktreeCreateResult> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  const result = await ctx.nativeClient.gitWorktreeCreate({ ...params, cwd });
  if (result.ok && result.path) {
    ctx.workspaceAuth.authorizeWorkspace(result.path);
  }
  return result;
}

export async function sessionTeleportOperation(
  ctx: WorkspaceOpsContext,
  params: P.TeleportSessionInput
): Promise<P.TeleportSessionResult> {
  const authorizedCwd =
    typeof params?.cwd === "string" && params.cwd.trim()
      ? ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd)
      : undefined;
  const result = await ctx.teleportService.teleportSession({
    ...params,
    ...(authorizedCwd ? { cwd: authorizedCwd } : {}),
    pid: params?.target === "desktop" ? process.pid : null
  });
  if (result.ok && result.target !== "desktop") {
    await ctx.agentBridge.stopSessionRuntime(result.sessionId).catch(() => false);
  }
  return result;
}

export function sessionMetaListOperation(ctx: WorkspaceOpsContext) {
  return listSessionMeta(ctx.uiStateFile);
}

export function sessionMetaUpdateOperation(
  ctx: WorkspaceOpsContext,
  params: { sessionId: string; patch: P.SessionMetaOverride }
) {
  return updateSessionMeta(params, ctx.uiStateFile);
}

export function sshHostsListOperation(ctx: WorkspaceOpsContext) {
  return listSshHosts(ctx.sshConfigFile);
}

export async function scheduledListOperation(
  ctx: WorkspaceOpsContext,
  params: { cwd: string }
): Promise<P.ScheduledTaskItem[]> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  return await listScheduledTasks({ cwd }, ctx.services, ctx.schedulesFile);
}

export async function scheduledUpsertOperation(
  ctx: WorkspaceOpsContext,
  params: { cwd: string; task: Omit<P.ScheduledTaskItem, "source"> }
): Promise<P.ScheduledTaskItem[]> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  return await upsertScheduledTask({ ...params, cwd }, ctx.services, ctx.schedulesFile);
}

export async function scheduledDeleteOperation(
  ctx: WorkspaceOpsContext,
  params: { cwd: string; id: string }
): Promise<P.ScheduledTaskItem[]> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  return await deleteScheduledTask({ ...params, cwd }, ctx.services, ctx.schedulesFile);
}

export async function schedulesRunNowOperation(
  ctx: WorkspaceOpsContext,
  params: { cwd: string; id: string }
) {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  return await ctx.scheduleRunner.runTaskNow(cwd, String(params?.id ?? ""));
}

export async function scheduledRunHistoryOperation(
  ctx: WorkspaceOpsContext,
  params: { cwd: string; taskId?: string; limit?: number }
): Promise<P.ScheduledRunHistoryResult> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params?.cwd);
  const taskId =
    typeof params?.taskId === "string" && params.taskId.trim() ? params.taskId.trim() : undefined;
  const limit =
    typeof params?.limit === "number" && Number.isFinite(params.limit) ? params.limit : undefined;
  return queryScheduledRunHistory({ cwd, taskId, limit }, { historyFile: ctx.scheduleRunsFile });
}

export function connectorPoliciesGetOperation(ctx: WorkspaceOpsContext) {
  return readConnectorPolicies(ctx.connectorPoliciesFile);
}

export function connectorPoliciesSetOperation(
  ctx: WorkspaceOpsContext,
  params: { policies: P.ConnectorPolicyMap }
) {
  return writeConnectorPolicies(params?.policies, ctx.connectorPoliciesFile);
}

export async function sideChatAskOperation(
  ctx: WorkspaceOpsContext,
  params: { cwd: string; question: string; mainContextSummary: string }
) {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  return await askSideChat(
    { ...params, cwd },
    {
      repoRoot: ctx.repoRoot,
      settingsFile: ctx.settingsFile,
      piAgentHomeDir: ctx.piAgentHomeDir,
      nativeClient: ctx.nativeClient,
      services: ctx.services,
      cliRunner: ctx.sideChatCliRunner
    }
  );
}
