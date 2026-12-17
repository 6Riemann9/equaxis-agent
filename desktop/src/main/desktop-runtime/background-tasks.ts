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
import { isSameFsPath, normalizeFsPath } from "../../shared/path-utils.js";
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
      byId.set(item.id, { ...item, cwd });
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
  const matches = ctx.agentBridge.getPendingApprovals(cwd)
    .filter(item => item.id === params.id && (!params.sessionId || item.sessionId === params.sessionId));
  const target = matches[0];
  if (matches.length !== 1 || !target?.sessionId) {
    if (params.sessionId || matches.length) return { ok: false };
    return ctx.services.approvalsResolve(cwd, params.id, params.decision, params.responseValue, {
      emitCallback: false
    });
  }
  if (!isPendingDecisionAllowed(target, params.decision)) return { ok: false };
  const res = await ctx.agentBridge.resolveBackgroundApproval(
    params.id, params.decision, target.sessionId, params.responseValue
  );
  if (!res.ok) return { ok: false };
  ctx.services.clearHarnessCache(cwd);
  const allRules =
    params.decision === "approve_session"
      ? typeof ctx.agentBridge.listSessionApprovalRulesAsync === "function"
        ? await ctx.agentBridge.listSessionApprovalRulesAsync(target.sessionId, cwd)
        : ctx.agentBridge.listSessionApprovalRules(target.sessionId, cwd)
      : [];
  const rememberedRule = allRules.at(-1);
  return { ok: res.ok, ...(rememberedRule ? { rememberedRule } : {}) };
}

function isPendingDecisionAllowed(item: ApprovalItem, decision: ApprovalDecision): boolean {
  if (item.status && item.status !== "pending") return false;
  if (decision !== "deny" && item.risk?.trim().toLowerCase() === "blocked") return false;
  return !item.timeoutMs || item.timeoutMs <= 0 || Date.parse(item.createdAt) + item.timeoutMs > Date.now();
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
  const seenSessionApprovals = new Set<string>();
  const seenQueueApprovals = new Set<string>();
  const approvalKey = (cwd: string, id: string) => JSON.stringify([normalizeFsPath(cwd), id]);
  const addLive = (item: BackgroundApprovalItem) => {
    const key = JSON.stringify([item.sessionId, item.id]);
    if (!item.id || seenSessionApprovals.has(key)) return;
    seenSessionApprovals.add(key);
    seenQueueApprovals.add(approvalKey(item.cwd, item.id));
    pendingApprovals.push({ ...item, source: "session" });
  };
  for (const sess of sessions) {
    for (const item of sess.pendingApprovals) addLive(item);
  }
  for (const item of bridgeSnap.pendingApprovals) addLive(item);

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
    for (const item of items) {
      const key = approvalKey(targetCwd, item.id);
      if (!item.id || seenQueueApprovals.has(key)) continue;
      seenQueueApprovals.add(key);
      const originalSessionId =
        typeof item.sessionId === "string" ? item.sessionId.trim() : "";
      const owner =
        originalSessionId &&
        sessions.find(
          (s) => s.sessionId === originalSessionId && isSameFsPath(s.cwd, targetCwd)
        );
      const queuedItem: BackgroundApprovalItem = {
        ...item,
        sessionId: owner ? owner.sessionId : originalSessionId,
        cwd: targetCwd,
        source: hasCompanionDir ? "companion" : "queue"
      };
      pendingApprovals.push(queuedItem);
      if (owner) {
        owner.pendingApprovals.push(queuedItem);
        owner.pendingApprovalCount = owner.pendingApprovals.length;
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
 * 后台审批仅交给所属通道。实时请求由 harness 同步文件，不能在会话失效后退回文件审批。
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

  const canResolve = (item: ApprovalItem) =>
    item.id === approvalId &&
    item.interactionKind !== "ask_user" && item.toolName !== "ask_user" &&
    isPendingDecisionAllowed(item, decision);
  const rejected = { ok: false, approvalId, decision };
  if (cleanSessionId || !explicitCwd) {
    const snapshot = await ctx.agentBridge.getBackgroundTasksSnapshot();
    const candidates = snapshot.sessions.filter(s =>
      (!cleanSessionId || s.sessionId === cleanSessionId) &&
      (!explicitCwd || isSameFsPath(s.cwd, explicitCwd)) &&
      s.pendingApprovals.some(item => item.id === approvalId)
    );
    if (candidates.length !== 1) return rejected;
    const session = candidates[0];
    const live = session.pendingApprovals.find(item => item.id === approvalId);
    if (!live || !canResolve(live) || !isSameFsPath(live.cwd, session.cwd) ||
        live.sessionId !== session.sessionId) return rejected;
    // An explicit target is mandatory even for older callers that only provided an ID.
    const result = await ctx.agentBridge.resolveBackgroundApproval(
      approvalId, decision, session.sessionId
    );
    if (!result.ok || (result.sessionId && result.sessionId !== session.sessionId)) return rejected;
    ctx.services.clearHarnessCache(session.cwd);
    return { ok: true, approvalId, decision, sessionId: session.sessionId, source: "bridge" };
  }

  // File-only approvals have no reliable session owner and require a workspace.
  const pending = await ctx.services.approvalsList(explicitCwd);
  if (!pending.some(canResolve)) return rejected;
  const result = await ctx.services.approvalsResolve(explicitCwd, approvalId, decision, undefined, {
    emitCallback: false
  });
  return result.ok ? { ok: true, approvalId, decision, source: "queue" } : rejected;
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
