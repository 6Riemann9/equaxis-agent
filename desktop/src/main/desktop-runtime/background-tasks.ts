import fs from "node:fs";
import path from "node:path";
import type {
  AgentEventsDeltaPayload,
  ApprovalDecision,
  ApprovalItem,
  BackgroundApprovalItem,
  BackgroundApprovalResolveInput,
  BackgroundApprovalResolveResult,
  BackgroundSessionTaskItem,
  BackgroundTasksSnapshot,
  SessionApprovalRuleItem,
  SessionMetaOverride
} from "../../shared/protocol.js";
import type { AgentBridge } from "../agent-bridge.js";
import { isSameFsPath } from "../../shared/path-utils.js";
import { listSessionMeta } from "../desktop-extras.js";
import type { EquaxisServices } from "../equaxis-services.js";
import { listDesktopProjectCompanionCandidateDirs } from "../settings/shared.js";
import type { WorkspaceAuthManager } from "./workspace-auth.js";

export function collectAuthorizedApprovalWorkspaces(
  workspaceAuth: WorkspaceAuthManager,
  defaultCwd: string,
  explicitCwd?: string,
  extraCwds: readonly string[] = []
): string[] {
  const roots = new Set<string>();
  if (explicitCwd && explicitCwd.trim()) {
    roots.add(workspaceAuth.assertAuthorizedWorkspace(explicitCwd));
  } else {
    roots.add(defaultCwd);
    for (const root of workspaceAuth.registeredWorkspaceRoots) {
      roots.add(root);
    }
  }
  for (const candidate of extraCwds) {
    if (candidate && candidate.trim() && workspaceAuth.isAuthorizedPath(candidate)) {
      roots.add(path.resolve(candidate));
    }
  }
  return [...roots];
}

export async function approvalsListOperation(
  ctx: {
    workspaceAuth: WorkspaceAuthManager;
    services: EquaxisServices;
    agentBridge: AgentBridge;
  },
  params: { cwd: string }
): Promise<ApprovalItem[]> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  const [queued, liveDialogs] = await Promise.all([
    ctx.services.approvalsList(cwd),
    Promise.resolve(ctx.agentBridge.getPendingApprovals(cwd))
  ]);
  const byId = new Map<string, ApprovalItem>();
  // 优先保留内存态结构化审批元数据（真实 risk / reason / ruleId / allowHint / timeoutMs），再由文件队列补齐孤立或守护进程条目
  for (const item of liveDialogs) {
    byId.set(item.id, item);
  }
  for (const item of queued) {
    if (!byId.has(item.id)) {
      byId.set(item.id, item);
    }
  }
  return [...byId.values()];
}

export async function approvalsResolveOperation(
  ctx: {
    workspaceAuth: WorkspaceAuthManager;
    services: EquaxisServices;
    agentBridge: AgentBridge;
  },
  params: {
    cwd: string;
    id: string;
    decision: ApprovalDecision;
    sessionId?: string;
    responseValue?: string;
  }
): Promise<{ ok: boolean; rememberedRule?: SessionApprovalRuleItem }> {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd);
  // 优先走实时 RPC/Hub 通道裁决，防止先写文件队列导致 waitForWebApproval 抢跑竞态（吞掉 approve_session 与触发 Hub 404）
  let bridgeHandled = false;
  if (typeof ctx.agentBridge.resolveBackgroundApproval === "function") {
    try {
      const bridgeRes = await ctx.agentBridge.resolveBackgroundApproval(
        params.id,
        params.decision,
        params.sessionId,
        params.responseValue
      );
      bridgeHandled = Boolean(bridgeRes?.ok);
    } catch {
      bridgeHandled = false;
    }
  }
  const res = bridgeHandled
    ? (ctx.services.clearHarnessCache?.(cwd), { ok: true })
    : await ctx.services.approvalsResolve(
        cwd,
        params.id,
        params.decision,
        params.responseValue,
        { emitCallback: false }
      );
  const allRules =
    params.decision === "approve_session"
      ? typeof ctx.agentBridge.listSessionApprovalRulesAsync === "function"
        ? await ctx.agentBridge.listSessionApprovalRulesAsync(params.sessionId, cwd)
        : ctx.agentBridge.listSessionApprovalRules(params.sessionId, cwd)
      : [];
  const rememberedRule = allRules.at(-1);
  return { ok: res.ok, ...(rememberedRule ? { rememberedRule } : {}) };
}

/**
 * 聚合 AgentBridge 运行中/Hub 托管会话及各授权工作区队列/Companion 待审批请求快照。
 */
export async function backgroundTasksSnapshotOperation(
  ctx: {
    workspaceAuth: WorkspaceAuthManager;
    defaultCwd: string;
    uiStateFile: string;
    services: EquaxisServices;
    agentBridge: AgentBridge;
  },
  params?: { cwd?: string }
): Promise<BackgroundTasksSnapshot> {
  const bridgeSnap = await ctx.agentBridge.getBackgroundTasksSnapshot();
  let sessionMeta: Record<string, SessionMetaOverride> = {};
  try {
    sessionMeta = listSessionMeta(ctx.uiStateFile);
  } catch (err) {
    console.warn(
      "[desktop-runtime] listSessionMeta failed:",
      err instanceof Error ? err.message : String(err)
    );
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

  const candidateCwds = collectAuthorizedApprovalWorkspaces(
    ctx.workspaceAuth,
    ctx.defaultCwd,
    params?.cwd,
    sessions.map((s) => s.cwd)
  );
  const queuedResults = await Promise.allSettled(
    candidateCwds.map(async (targetCwd) => ({
      cwd: targetCwd,
      items: await ctx.services.approvalsList(targetCwd)
    }))
  );

  for (const settled of queuedResults) {
    if (settled.status !== "fulfilled") continue;
    const { cwd: targetCwd, items } = settled.value;
    const hasCompanionDir = listDesktopProjectCompanionCandidateDirs(targetCwd).some((dir) =>
      fs.existsSync(dir)
    );
    const matchingSessions = sessions.filter(
      (s) => s.cwd && isSameFsPath(s.cwd, targetCwd)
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
export async function backgroundApprovalResolveOperation(
  ctx: {
    workspaceAuth: WorkspaceAuthManager;
    defaultCwd: string;
    services: EquaxisServices;
    agentBridge: AgentBridge;
  },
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
      ? ctx.workspaceAuth.assertAuthorizedWorkspace(params.cwd)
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
    const bridgeRes = await ctx.agentBridge.resolveBackgroundApproval(
      approvalId,
      decision,
      cleanSessionId
    );
    if (bridgeRes.ok) {
      bridgeResolved = true;
      resolvedSessionId = bridgeRes.sessionId ?? resolvedSessionId;
    }
  } catch (err) {
    console.warn(
      "[desktop-runtime] bridge background approval resolve fallback to queue:",
      err instanceof Error ? err.message : String(err)
    );
  }

  let queueResolved = false;
  const bridgeCwds =
    (await ctx.agentBridge.getBackgroundTasksSnapshot().catch(() => null))?.sessions.map(
      (s) => s.cwd
    ) ?? [];
  const candidateCwds = collectAuthorizedApprovalWorkspaces(
    ctx.workspaceAuth,
    ctx.defaultCwd,
    explicitCwd,
    bridgeCwds
  );
  for (const targetCwd of candidateCwds) {
    try {
      const queued = await ctx.services.approvalsList(targetCwd);
      if (queued.some((item) => item.id === approvalId)) {
        const res = await ctx.services.approvalsResolve(targetCwd, approvalId, decision, undefined, {
          emitCallback: false
        });
        if (res.ok) {
          queueResolved = true;
        }
      }
    } catch (err) {
      console.warn(
        "[desktop-runtime] queue approval check skipped for",
        targetCwd,
        err instanceof Error ? err.message : String(err)
      );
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

export function agentEventsDeltaOperation(
  agentBridge: AgentBridge,
  params?: {
    since?: number;
    sessionId?: string;
    limit?: number;
  }
): AgentEventsDeltaPayload {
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
  return agentBridge.getEventsSince(since, sessionId, limit);
}
