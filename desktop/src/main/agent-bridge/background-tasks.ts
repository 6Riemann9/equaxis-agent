import type { ApprovalDecision } from "../../shared/protocol.js";
import type { AgentBackend } from "../agent-backend.js";
import type {
  EventCursorRingBuffer,
  HubDaemonClient,
  HubSessionSummary
} from "../hub-daemon-client.js";
import type {
  BackgroundApprovalItem,
  BackgroundTaskSessionSummary,
  BackgroundTasksSnapshot,
  ManagedSessionRuntime
} from "./types.js";

function isAskUserInteraction(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const rec = item as { interactionKind?: unknown; toolName?: unknown };
  return rec.interactionKind === "ask_user" || rec.toolName === "ask_user";
}

async function listHubSessionsSafe(
  hubEnabled: boolean,
  hasHubClient: boolean,
  getOrCreateHubClient: () => HubDaemonClient
): Promise<HubSessionSummary[]> {
  if (!hubEnabled && !hasHubClient) return [];
  try {
    const client = getOrCreateHubClient();
    if (hasHubClient || (await client.isRunning())) {
      return await client.listSessions();
    }
    return [];
  } catch {
    return [];
  }
}

export async function getBackgroundTasksSnapshotOperation(ctx: {
  runtimes: Map<string, ManagedSessionRuntime>;
  eventBuffer: EventCursorRingBuffer;
  resolveManagedHubConfig: () => { enabled: boolean; detachOnQuit: boolean };
  hasHubClient: () => boolean;
  getOrCreateHubClient: () => HubDaemonClient;
}): Promise<BackgroundTasksSnapshot> {
  const hubConfig = ctx.resolveManagedHubConfig();
  const hubSessions = await listHubSessionsSafe(
    hubConfig.enabled,
    ctx.hasHubClient(),
    ctx.getOrCreateHubClient
  );

  const bySession = new Map<string, BackgroundTaskSessionSummary>();

  for (const hs of hubSessions) {
    const pendingApprovals: BackgroundApprovalItem[] = (hs.pendingApprovals ?? [])
      .filter((item) => !isAskUserInteraction(item))
      .map((item) => ({
        id: String(item.id || item.approvalId || ""),
        ...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
        toolName: String(item.toolName ?? "tool"),
        summary: String(item.summary ?? ""),
        risk: String(item.risk ?? "high"),
        ...(item.timeoutMs !== undefined ? { timeoutMs: item.timeoutMs } : {}),
        ...(item.reason ? { reason: item.reason } : {}),
        createdAt: String(item.createdAt ?? new Date().toISOString()),
        status: String(item.status ?? "pending"),
        sessionId: hs.sessionId,
        cwd: hs.cwd
      }));
    bySession.set(hs.sessionId, {
      sessionId: hs.sessionId,
      cwd: hs.cwd,
      status: hs.status,
      isRunning: Boolean(hs.isRunning),
      startedAt: hs.startedAt,
      elapsedMs: Math.max(0, Number(hs.elapsedMs ?? 0)),
      lastCursor: Number(hs.lastCursor ?? 0),
      managedByHub: true,
      detached: Boolean(hs.detached),
      pendingApprovals,
      pendingApprovalCount: pendingApprovals.length
    });
  }

  for (const runtime of ctx.runtimes.values()) {
    const localApprovals: BackgroundApprovalItem[] = (
      runtime.backend.getPendingApprovals?.() ?? []
    )
      .filter((item) => !isAskUserInteraction(item))
      .map((item) => ({
        ...item,
        sessionId: runtime.sessionId,
        cwd: runtime.cwd
      }));

    const existing = bySession.get(runtime.sessionId);
    if (existing) {
      const seenIds = new Set(existing.pendingApprovals.map((a) => a.id));
      for (const item of localApprovals) {
        if (!seenIds.has(item.id)) {
          seenIds.add(item.id);
          existing.pendingApprovals.push(item);
        }
      }
      existing.pendingApprovalCount = existing.pendingApprovals.length;
      const localCursor = runtime.backend.getLastCursor?.() ?? 0;
      if (localCursor > existing.lastCursor) {
        existing.lastCursor = localCursor;
      }
      continue;
    }

    const elapsedMs = runtime.isRunning
      ? Math.max(0, Date.now() - (runtime.runStartedAtMs ?? runtime.startedAtMs))
      : runtime.lastRunElapsedMs > 0
        ? runtime.lastRunElapsedMs
        : Math.max(0, Date.now() - runtime.startedAtMs);
    const managedByHub = runtime.backendKind === "hub";
    const status =
      localApprovals.length > 0
        ? "waiting_approval"
        : runtime.isRunning
          ? "running"
          : "idle";

    bySession.set(runtime.sessionId, {
      sessionId: runtime.sessionId,
      cwd: runtime.cwd,
      status,
      isRunning: runtime.isRunning,
      startedAt: runtime.startedAt,
      ...(!managedByHub && runtime.isRunning && runtime.runStartedAtMs != null
        ? { runStartedAtMs: runtime.runStartedAtMs }
        : {}),
      elapsedMs,
      lastCursor: runtime.backend.getLastCursor?.() ?? 0,
      managedByHub,
      detached: false,
      pendingApprovals: localApprovals,
      pendingApprovalCount: localApprovals.length
    });
  }

  const sessions = [...bySession.values()];
  const pendingApprovals: BackgroundApprovalItem[] = [];
  const seenApprovalKeys = new Set<string>();
  for (const sess of sessions) {
    for (const item of sess.pendingApprovals) {
      const key = `${item.sessionId}::${item.id}`;
      if (seenApprovalKeys.has(key)) continue;
      seenApprovalKeys.add(key);
      pendingApprovals.push(item);
    }
  }

  return {
    managedByHub: hubConfig.enabled || sessions.some((s) => s.managedByHub),
    sessions,
    pendingApprovals,
    pendingApprovalCount: pendingApprovals.length,
    totalRunning: sessions.filter((s) => s.isRunning).length,
    totalPendingApprovals: pendingApprovals.length,
    latestCursor: ctx.eventBuffer.getLatestCursor(),
    updatedAt: new Date().toISOString()
  };
}

export async function resolveBackgroundApprovalOperation<
  D extends ApprovalDecision = ApprovalDecision
>(
  ctx: {
    runtimes: Map<string, ManagedSessionRuntime>;
    resolveManagedHubConfig: () => { enabled: boolean; detachOnQuit: boolean };
    hasHubClient: () => boolean;
    getOrCreateHubClient: () => HubDaemonClient;
  },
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
  const cleanId = String(approvalId ?? "").trim();
  if (!cleanId) {
    return { ok: false, approvalId: cleanId, decision };
  }

  const targetRuntimes = sessionId
    ? [ctx.runtimes.get(sessionId)].filter((r): r is ManagedSessionRuntime => Boolean(r))
    : [...ctx.runtimes.values()];

  let attemptedRemoteSession = false;
  for (const runtime of targetRuntimes) {
    const backend = runtime.backend as AgentBackend & {
      resolveApprovalRemote?: (
        id: string,
        d: ApprovalDecision,
        rv?: string
      ) => Promise<boolean>;
    };
    const knownLocally =
      typeof backend.getPendingApprovals === "function"
        ? backend.getPendingApprovals().some((item) => item.id === cleanId)
        : false;
    if (typeof backend.resolveApprovalRemote === "function") {
      // 未指定单会话或已知不在当前后端挂起列表时，跳过逐会话 HTTP 探测，交由下方单次 Hub 请求统一检索
      if (!knownLocally && (!sessionId || targetRuntimes.length > 1)) {
        continue;
      }
      attemptedRemoteSession = true;
      const ok = await backend.resolveApprovalRemote(cleanId, decision, responseValue).catch(() => false);
      if (ok) {
        return { ok: true, approvalId: cleanId, decision, sessionId: runtime.sessionId };
      }
    } else if (runtime.backend.resolveApprovalDialog?.(cleanId, decision, responseValue)) {
      return { ok: true, approvalId: cleanId, decision, sessionId: runtime.sessionId };
    }
  }

  const hubConfig = ctx.resolveManagedHubConfig();
  if (
    (hubConfig.enabled || ctx.hasHubClient()) &&
    !(sessionId && attemptedRemoteSession)
  ) {
    try {
      const client = ctx.getOrCreateHubClient();
      if (ctx.hasHubClient() || (await client.isRunning())) {
        const res = await client.resolveApproval({
          approvalId: cleanId,
          decision,
          ...(sessionId ? { sessionId } : {}),
          ...(responseValue !== undefined ? { responseValue } : {})
        });
        return {
          ok: Boolean(res.ok),
          approvalId: cleanId,
          decision,
          sessionId: res.sessionId ?? sessionId
        };
      }
    } catch (err) {
      if ((err as { status?: number })?.status !== 404) {
        throw err;
      }
    }
  }

  return { ok: false, approvalId: cleanId, decision, ...(sessionId ? { sessionId } : {}) };
}
