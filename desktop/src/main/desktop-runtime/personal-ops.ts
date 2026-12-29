import { resolvePersonalWorkspaceDir } from "#protocol/equaxis-paths";
import type * as P from "../../shared/protocol.js";
import type { DesktopRpcApi } from "../../shared/rpc/registry.js";
import { importRepoModule } from "../paths.js";
import { resolveRuntimePaHomeDir } from "./pa-ops.js";
import type { DesktopRuntimeOptions } from "./types.js";
import type { WorkspaceAuthManager } from "./workspace-auth.js";

interface PersonalRepoModule {
  ensurePersonalHomeLayout: (opts?: { homeDir?: string }) => {
    personalHome: string;
    workspaceDir: string;
    memoryDir: string;
  };
  readPersonalProfile: (opts?: { homeDir?: string }) => P.PaPersonalProfile;
  updatePersonalProfile: (
    opts: { homeDir?: string },
    patch: Record<string, unknown>
  ) => Promise<P.PaPersonalProfile>;
  listPersonalTodos: (
    opts: { homeDir?: string },
    filter?: { includeClosed?: boolean }
  ) => P.PaPersonalTodoItem[];
  createPersonalTodo: (
    opts: { homeDir?: string },
    input: Record<string, unknown>
  ) => Promise<P.PaPersonalTodoItem>;
  updatePersonalTodo: (
    opts: { homeDir?: string },
    input: Record<string, unknown>
  ) => Promise<P.PaPersonalTodoItem>;
  deletePersonalTodo: (
    opts: { homeDir?: string },
    input: { id?: string }
  ) => Promise<{ id?: string; deleted: boolean }>;
  listReminders: (
    opts: { homeDir?: string },
    filter?: { includeCompleted?: boolean }
  ) => P.PaPersonalReminderItem[];
  createReminder: (
    opts: { homeDir?: string },
    input: Record<string, unknown>
  ) => Promise<P.PaPersonalReminderItem>;
  snoozeReminder: (
    opts: { homeDir?: string },
    input: { id?: string; delay?: string }
  ) => Promise<P.PaPersonalReminderItem>;
  ackReminder: (
    opts: { homeDir?: string },
    input: { id?: string }
  ) => Promise<P.PaPersonalReminderItem>;
  cancelReminder: (
    opts: { homeDir?: string },
    input: { id?: string }
  ) => Promise<P.PaPersonalReminderItem>;
  listInboxItems: (
    opts: { homeDir?: string },
    filter?: { unreadOnly?: boolean; limit?: number }
  ) => P.PaPersonalInboxItem[];
  markInboxRead: (
    opts: { homeDir?: string },
    input: { id?: string; all?: boolean }
  ) => Promise<{ updated: number }>;
  listStandingGrants: (
    opts: { homeDir?: string },
    filter?: { includeRevoked?: boolean }
  ) => P.PaStandingGrantItem[];
  revokeStandingGrant: (
    opts: { homeDir?: string },
    input: { id?: string; taskId?: string; reason?: string }
  ) => Promise<{ revoked: number }>;
  executePersonalEcosystemAction: (
    opts: { homeDir?: string },
    params: Record<string, unknown>
  ) => Promise<Record<string, unknown>>;
}

export interface PersonalOpsContext {
  readonly repoRoot: string;
  readonly homeDir?: string;
  readonly workspaceAuth: WorkspaceAuthManager;
}

/** 构建 Personal Home 运行上下文并预授权默认非 Git 个人工作区目录。 */
export function createPersonalOpsContext(input: {
  repoRoot: string;
  options: DesktopRuntimeOptions;
  workspaceAuth: WorkspaceAuthManager;
}): PersonalOpsContext {
  const homeDir = resolveRuntimePaHomeDir(input.options);
  input.workspaceAuth.authorizeDirectoryOnly(resolvePersonalWorkspaceDir(homeDir));
  return { repoRoot: input.repoRoot, homeDir, workspaceAuth: input.workspaceAuth };
}

async function loadPersonalModule(repoRoot: string): Promise<PersonalRepoModule> {
  return await importRepoModule<PersonalRepoModule>("src/personal/index.mjs", repoRoot);
}

/** 获取 Personal Home 全量快照，并幂等授权个人默认工作区以供桌面无缝开启非 Git 会话。 */
export async function paPersonalSnapshotOperation(
  ctx: PersonalOpsContext,
  params?: Parameters<DesktopRpcApi["paPersonalSnapshot"]>[0]
): Promise<P.PaPersonalSnapshot> {
  const mod = await loadPersonalModule(ctx.repoRoot);
  const opts = ctx.homeDir ? { homeDir: ctx.homeDir } : {};
  const layout = mod.ensurePersonalHomeLayout(opts);
  ctx.workspaceAuth.authorizeDirectoryOnly(layout.workspaceDir);
  return {
    profile: mod.readPersonalProfile(opts),
    layout,
    todos: mod.listPersonalTodos(opts, { includeClosed: params?.includeClosedTodos === true }),
    reminders: mod.listReminders(opts, { includeCompleted: params?.includeCompletedReminders === true }),
    inbox: mod.listInboxItems(opts, { unreadOnly: params?.unreadInboxOnly === true, limit: 80 }),
    standingGrants: mod.listStandingGrants(opts, { includeRevoked: params?.includeRevokedGrants === true })
  };
}

/** 更新个人身份、节点角色与隐私边界配置。 */
export async function paPersonalProfileUpdateOperation(
  ctx: PersonalOpsContext,
  params: Parameters<DesktopRpcApi["paPersonalProfileUpdate"]>[0]
): Promise<{ profile: P.PaPersonalProfile }> {
  const mod = await loadPersonalModule(ctx.repoRoot);
  const opts = ctx.homeDir ? { homeDir: ctx.homeDir } : {};
  const profile = await mod.updatePersonalProfile(opts, params ?? {});
  return { profile };
}

/** 执行跨会话个人待办增改删操作。 */
export async function paPersonalTodoActionOperation(
  ctx: PersonalOpsContext,
  params: Parameters<DesktopRpcApi["paPersonalTodoAction"]>[0]
): Promise<{ ok: boolean; todo?: P.PaPersonalTodoItem; deleted?: boolean }> {
  const mod = await loadPersonalModule(ctx.repoRoot);
  const opts = ctx.homeDir ? { homeDir: ctx.homeDir } : {};
  if (params.action === "create") {
    const todo = await mod.createPersonalTodo(opts, params);
    return { ok: true, todo };
  }
  if (params.action === "update") {
    const todo = await mod.updatePersonalTodo(opts, params);
    return { ok: true, todo };
  }
  if (params.action === "delete") {
    const res = await mod.deletePersonalTodo(opts, { id: params.id });
    return { ok: true, deleted: res.deleted };
  }
  throw new Error(`Unsupported personal todo action: ${String(params?.action ?? "")}`);
}

/** 执行零 LLM 独立提醒创建/推迟/确认/取消操作。 */
export async function paPersonalReminderActionOperation(
  ctx: PersonalOpsContext,
  params: Parameters<DesktopRpcApi["paPersonalReminderAction"]>[0]
): Promise<{ ok: boolean; reminder: P.PaPersonalReminderItem }> {
  const mod = await loadPersonalModule(ctx.repoRoot);
  const opts = ctx.homeDir ? { homeDir: ctx.homeDir } : {};
  if (params.action === "create") {
    return { ok: true, reminder: await mod.createReminder(opts, params) };
  }
  if (params.action === "snooze") {
    return { ok: true, reminder: await mod.snoozeReminder(opts, { id: params.id, delay: params.delay ?? "in 15m" }) };
  }
  if (params.action === "ack") {
    return { ok: true, reminder: await mod.ackReminder(opts, { id: params.id }) };
  }
  if (params.action === "cancel") {
    return { ok: true, reminder: await mod.cancelReminder(opts, { id: params.id }) };
  }
  throw new Error(`Unsupported personal reminder action: ${String(params?.action ?? "")}`);
}

/** 标记 PA 收件箱条目为已读。 */
export async function paPersonalInboxActionOperation(
  ctx: PersonalOpsContext,
  params: Parameters<DesktopRpcApi["paPersonalInboxAction"]>[0]
): Promise<{ ok: boolean; updated: number }> {
  const mod = await loadPersonalModule(ctx.repoRoot);
  const opts = ctx.homeDir ? { homeDir: ctx.homeDir } : {};
  const res = await mod.markInboxRead(opts, { id: params.id, all: params.all === true });
  return { ok: true, updated: res.updated };
}

/** 一键吊销常驻自动化授权（Standing Grant）。 */
export async function paPersonalGrantRevokeOperation(
  ctx: PersonalOpsContext,
  params: Parameters<DesktopRpcApi["paPersonalGrantRevoke"]>[0]
): Promise<{ ok: boolean; revoked: number }> {
  const mod = await loadPersonalModule(ctx.repoRoot);
  const opts = ctx.homeDir ? { homeDir: ctx.homeDir } : {};
  const res = await mod.revokeStandingGrant(opts, params ?? {});
  return { ok: true, revoked: res.revoked };
}

/** 统一调度 M32–M34 生态配置操作（E2E 同步密钥、IM 渠道绑定、多邮箱、Watcher、早晚简报与主节点加密备份迁移）。 */
export async function paPersonalEcosystemActionOperation(
  ctx: PersonalOpsContext,
  params: Parameters<DesktopRpcApi["paPersonalEcosystemAction"]>[0]
): Promise<Record<string, unknown>> {
  const mod = await loadPersonalModule(ctx.repoRoot);
  const opts = ctx.homeDir ? { homeDir: ctx.homeDir } : {};
  return await mod.executePersonalEcosystemAction(opts, params ?? {});
}
