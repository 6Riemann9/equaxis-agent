import crypto from "node:crypto";
import type {
  PaDispatchStatusResult,
  PaFleetState,
  PaOfflineQueueItem,
  PaRemoteControlInput,
  PaRemoteControlResult,
  PaRemoteDiffFileResult,
  PaRemoteDiffOverview,
  PaRemoteDispatchResult,
  PaRemoteFilesListResult,
  PaRemoteHistoryResult,
  PaRemoteModelsResult,
  PaRemoteReadFileResult,
  PaRemoteResolveApprovalInput,
  PaRemoteSessionSummary,
  PaResumeSessionResult,
  PaStreamEvent,
  PermissionMode
} from "../../shared/protocol.js";
import type { OfflineWaiterEntry, PendingCommandEntry } from "./shared.js";

export type RemoteCommandSender = (
  nodeId: string,
  action: string,
  payload: Record<string, unknown>,
  frameBuilder?: (cmdId: string) => Record<string, unknown>
) => Promise<Record<string, unknown>>;

export async function remoteListSessionsOp(
  sendRemoteCommand: RemoteCommandSender,
  params: { nodeId: string; cwd?: string; limit?: number; offset?: number; query?: string }
): Promise<{ sessions: PaRemoteSessionSummary[]; total: number }> {
  const res = await sendRemoteCommand(params.nodeId, "list_sessions", {
    ...(params.cwd ? { cwd: params.cwd } : {}),
    ...(params.limit !== undefined ? { limit: params.limit } : {}),
    ...(params.offset !== undefined ? { offset: params.offset } : {}),
    ...(params.query ? { query: params.query } : {})
  });
  if (!res.ok) throw new Error(String(res.error ?? "Failed to list remote sessions"));
  const data = (res.data ?? {}) as { sessions?: PaRemoteSessionSummary[]; total?: number };
  const sessions = Array.isArray(data.sessions) ? data.sessions : [];
  return { sessions, total: typeof data.total === "number" ? data.total : sessions.length };
}

export async function remoteReadHistoryOp(
  sendRemoteCommand: RemoteCommandSender,
  params: {
    nodeId: string;
    sessionId?: string;
    sessionFile: string;
    limit?: number;
    beforeIndex?: number;
  }
): Promise<PaRemoteHistoryResult> {
  const res = await sendRemoteCommand(params.nodeId, "get_session_history", {
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    sessionFile: params.sessionFile,
    ...(params.limit !== undefined ? { limit: params.limit } : {}),
    ...(params.beforeIndex !== undefined ? { beforeIndex: params.beforeIndex } : {})
  });
  if (!res.ok) throw new Error(String(res.error ?? "Failed to read remote session history"));
  const data = (res.data ?? {}) as Partial<PaRemoteHistoryResult>;
  return {
    sessionId: String(data.sessionId ?? params.sessionId ?? ""),
    sessionFile: String(data.sessionFile ?? params.sessionFile),
    cwd: String(data.cwd ?? ""),
    messages: Array.isArray(data.messages) ? data.messages : [],
    total: typeof data.total === "number" ? data.total : 0,
    hasMore: Boolean(data.hasMore),
    ...(data.model ? { model: data.model } : {}),
    ...(data.thinkingLevel ? { thinkingLevel: data.thinkingLevel } : {}),
    ...(data.permissionMode ? { permissionMode: data.permissionMode } : {})
  };
}

export async function remoteGetModelsOp(
  sendRemoteCommand: RemoteCommandSender,
  params: { nodeId: string; cwd?: string }
): Promise<PaRemoteModelsResult> {
  const res = await sendRemoteCommand(params.nodeId, "get_models", {
    ...(params.cwd ? { cwd: params.cwd } : {})
  });
  if (!res.ok) throw new Error(String(res.error ?? "Failed to get remote models"));
  const data = (res.data ?? {}) as Partial<PaRemoteModelsResult>;
  return {
    models: Array.isArray(data.models) ? data.models : [],
    ...(data.defaultProvider ? { defaultProvider: data.defaultProvider } : {}),
    ...(data.defaultModel ? { defaultModel: data.defaultModel } : {})
  };
}

export async function remoteDispatchOp(
  sendRemoteCommand: RemoteCommandSender,
  params: {
    nodeId: string;
    prompt: string;
    cwd?: string;
    sessionId?: string;
    sessionFile?: string;
    permissionMode?: PermissionMode | string;
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
    streamingBehavior?: "steer" | "followUp";
  }
): Promise<PaRemoteDispatchResult> {
  const prompt = String(params.prompt ?? "").trim();
  if (!prompt) throw new Error("prompt is required");
  const res = await sendRemoteCommand(params.nodeId, "dispatch_task", {
    prompt,
    ...(params.cwd ? { cwd: params.cwd } : {}),
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    ...(params.sessionFile ? { sessionFile: params.sessionFile } : {}),
    ...(params.permissionMode ? { permissionMode: params.permissionMode } : {}),
    ...(params.model ? { model: params.model } : {}),
    ...(params.thinkingLevel ? { thinkingLevel: params.thinkingLevel } : {}),
    ...(params.streamingBehavior ? { streamingBehavior: params.streamingBehavior } : {})
  });
  if (res.queuedOffline) return { ok: true, queuedOffline: true };
  if (!res.ok) return { ok: false, error: String(res.error ?? "Remote dispatch failed") };
  const data = (res.data ?? {}) as Record<string, unknown>;
  return {
    ok: true,
    ...(typeof data.sessionId === "string" ? { sessionId: data.sessionId } : {}),
    ...(typeof data.sessionFile === "string" ? { sessionFile: data.sessionFile } : {}),
    ...(typeof data.cwd === "string" ? { cwd: data.cwd } : {}),
    ...(typeof data.warmHit === "boolean" ? { warmHit: data.warmHit } : {}),
    ...(typeof data.reused === "boolean" ? { reused: data.reused } : {})
  };
}

export async function remoteAbortOp(
  sendRemoteCommand: RemoteCommandSender,
  params: { nodeId: string; sessionId: string }
): Promise<{ ok: boolean }> {
  const res = await sendRemoteCommand(params.nodeId, "abort_session", {
    sessionId: params.sessionId
  });
  if (!res.ok) throw new Error(String(res.error ?? "Failed to abort remote session"));
  return { ok: true };
}

export async function remoteSetControlOp(
  sendRemoteCommand: RemoteCommandSender,
  params: PaRemoteControlInput
): Promise<PaRemoteControlResult> {
  let payload: Record<string, unknown>;
  if (params.action === "set_mode") {
    payload = { sessionId: params.sessionId, permissionMode: params.permissionMode };
  } else if (params.action === "set_model") {
    payload = { sessionId: params.sessionId, provider: params.provider, modelId: params.modelId };
  } else if (params.action === "set_thinking") {
    payload = { sessionId: params.sessionId, thinkingLevel: params.thinkingLevel };
  } else {
    throw new Error(`Unsupported PA control action: ${String(params.action)}`);
  }
  const res = await sendRemoteCommand(params.nodeId, params.action, payload);
  if (!res.ok) throw new Error(String(res.error ?? `Failed to execute ${params.action}`));
  const data = (res.data ?? {}) as Record<string, unknown>;
  return {
    ok: true,
    ...(typeof data.permissionMode === "string" ? { permissionMode: data.permissionMode } : {}),
    ...(typeof data.provider === "string" ? { provider: data.provider } : {}),
    ...(typeof data.modelId === "string" ? { modelId: data.modelId } : {}),
    ...(typeof data.thinkingLevel === "string" ? { thinkingLevel: data.thinkingLevel } : {})
  };
}

export async function remoteResolveApprovalOp(
  sendRemoteCommand: RemoteCommandSender,
  params: PaRemoteResolveApprovalInput
): Promise<{ ok: boolean; error?: string }> {
  const res = await sendRemoteCommand(params.nodeId, "resolve_approval", {}, (cmdId) => ({
    type: "approve_action",
    cmdId,
    nodeId: params.nodeId,
    sessionId: params.sessionId,
    approvalId: params.approvalId,
    decision: params.decision,
    ...(params.responseValue !== undefined ? { responseValue: params.responseValue } : {})
  }));
  if (!res.ok) return { ok: false, error: String(res.error ?? "Failed to resolve remote approval") };
  return { ok: true };
}

export async function remoteGetDiffOp(
  sendRemoteCommand: RemoteCommandSender,
  params: { nodeId: string; cwd?: string }
): Promise<PaRemoteDiffOverview> {
  const res = await sendRemoteCommand(params.nodeId, "get_diff", {
    ...(params.cwd ? { cwd: params.cwd } : {})
  });
  const data = (res.data ?? {}) as Partial<PaRemoteDiffOverview>;
  if (!res.ok) {
    return {
      ok: false,
      status: data.status ?? "",
      diffStat: data.diffStat ?? "",
      files: Array.isArray(data.files) ? data.files : [],
      error: String(res.error ?? data.error ?? "Failed to get remote diff")
    };
  }
  return {
    ok: data.ok !== false,
    ...(typeof data.branch === "string" ? { branch: data.branch } : {}),
    status: String(data.status ?? ""),
    diffStat: String(data.diffStat ?? ""),
    files: Array.isArray(data.files) ? data.files : []
  };
}

export async function remoteGetDiffFileOp(
  sendRemoteCommand: RemoteCommandSender,
  params: { nodeId: string; cwd?: string; filePath: string; staged?: boolean }
): Promise<PaRemoteDiffFileResult> {
  const res = await sendRemoteCommand(params.nodeId, "get_diff_file", {
    ...(params.cwd ? { cwd: params.cwd } : {}),
    filePath: params.filePath,
    ...(params.staged !== undefined ? { staged: Boolean(params.staged) } : {})
  });
  const data = (res.data ?? {}) as Partial<PaRemoteDiffFileResult>;
  if (!res.ok) {
    return {
      ok: false,
      filePath: String(data.filePath ?? params.filePath),
      patch: "",
      truncated: false,
      totalBytes: 0,
      error: String(res.error ?? data.error ?? "Failed to read remote file diff")
    };
  }
  return {
    ok: data.ok !== false,
    filePath: String(data.filePath ?? params.filePath),
    patch: String(data.patch ?? ""),
    truncated: Boolean(data.truncated),
    totalBytes: Number(data.totalBytes ?? 0)
  };
}

export async function remoteListFilesOp(
  sendRemoteCommand: RemoteCommandSender,
  params: { nodeId: string; cwd?: string; dirPath?: string; maxDepth?: number }
): Promise<PaRemoteFilesListResult> {
  const res = await sendRemoteCommand(params.nodeId, "list_files", {
    ...(params.cwd ? { cwd: params.cwd } : {}),
    ...(params.dirPath ? { dirPath: params.dirPath } : {}),
    ...(params.maxDepth !== undefined ? { maxDepth: params.maxDepth } : {})
  });
  const data = (res.data ?? {}) as Partial<PaRemoteFilesListResult>;
  if (!res.ok) {
    return {
      ok: false,
      dirPath: String(data.dirPath ?? params.dirPath ?? ""),
      nodes: Array.isArray(data.nodes) ? data.nodes : [],
      error: String(res.error ?? data.error ?? "Failed to list remote files")
    };
  }
  return {
    ok: data.ok !== false,
    ...(typeof data.root === "string" ? { root: data.root } : {}),
    dirPath: String(data.dirPath ?? params.dirPath ?? ""),
    nodes: Array.isArray(data.nodes) ? data.nodes : [],
    ...(typeof data.truncated === "boolean" ? { truncated: data.truncated } : {})
  };
}

export async function remoteReadFileOp(
  sendRemoteCommand: RemoteCommandSender,
  params: { nodeId: string; cwd?: string; filePath: string }
): Promise<PaRemoteReadFileResult> {
  const res = await sendRemoteCommand(params.nodeId, "read_file", {
    ...(params.cwd ? { cwd: params.cwd } : {}),
    filePath: params.filePath
  });
  const data = (res.data ?? {}) as Partial<PaRemoteReadFileResult>;
  if (!res.ok) {
    return {
      ok: false,
      error: String(res.error ?? data.error ?? "Failed to read remote file")
    };
  }
  return {
    ok: data.ok !== false,
    ...(data.file ? { file: data.file } : {})
  };
}

export async function remoteDispatchStatusOp(
  sendRemoteCommand: RemoteCommandSender,
  params: { nodeId: string; cmdId: string }
): Promise<PaDispatchStatusResult> {
  const cmdId = String(params.cmdId ?? "").trim();
  if (!cmdId) throw new Error("cmdId is required");
  const res = await sendRemoteCommand(params.nodeId, "dispatch_status", { cmdId });
  if (!res.ok) throw new Error(String(res.error ?? "Failed to query remote dispatch status"));
  const data = (res.data ?? {}) as Partial<PaDispatchStatusResult>;
  return {
    ok: true,
    cmdId: String(data.cmdId ?? cmdId),
    status: data.status ?? "unknown",
    ...(typeof data.sessionId === "string" ? { sessionId: data.sessionId } : {}),
    ...(typeof data.turnId === "string" ? { turnId: data.turnId } : {}),
    ...(data.result ? { result: data.result } : {}),
    ...(typeof data.error === "string" ? { error: data.error } : {}),
    ...(typeof data.updatedAt === "string" ? { updatedAt: data.updatedAt } : {})
  };
}

export async function remoteResumeSessionOp(
  sendRemoteCommand: RemoteCommandSender,
  params: { nodeId: string; sessionId: string; streamId?: string; lastSeq?: number }
): Promise<PaResumeSessionResult> {
  const sessionId = String(params.sessionId ?? "").trim();
  if (!sessionId) throw new Error("sessionId is required");
  const res = await sendRemoteCommand(params.nodeId, "resume_session", {
    sessionId,
    ...(params.streamId ? { streamId: params.streamId } : {}),
    ...(params.lastSeq !== undefined ? { lastSeq: Number(params.lastSeq) } : {})
  });
  if (!res.ok) throw new Error(String(res.error ?? "Failed to resume remote session stream"));
  const data = (res.data ?? {}) as Partial<PaResumeSessionResult>;
  return {
    ok: true,
    sessionId: String(data.sessionId ?? sessionId),
    streamId: String(data.streamId ?? params.streamId ?? ""),
    events: Array.isArray(data.events) ? (data.events as PaStreamEvent[]) : [],
    ...(typeof data.snapshotRequired === "boolean"
      ? { snapshotRequired: data.snapshotRequired }
      : {}),
    ...(typeof data.lastSeq === "number" ? { lastSeq: data.lastSeq } : {})
  };
}

export interface OfflineActionContext {
  isConnected: () => boolean;
  getOfflineQueue: () => PaOfflineQueueItem[];
  offlineWaiters: Set<OfflineWaiterEntry>;
  sendClientFrame: (frame: Record<string, unknown>) => boolean;
  getFleetStateSnapshot: () => PaFleetState;
}

export async function remoteOfflineActionOp(
  ctx: OfflineActionContext,
  params: { id: string; action: "flush" | "drop" }
): Promise<{ ok: boolean; fleet: PaFleetState }> {
  if (!ctx.isConnected()) {
    throw new Error("PA Fleet client is not connected");
  }
  const id = String(params.id ?? "").trim();
  if (!id) {
    throw new Error("Offline queue item id is required");
  }
  const frameType = params.action === "flush" ? "flush_offline_item" : "drop_offline_item";
  const matchedItem = ctx.getOfflineQueue().find((item) => item.id === id);
  const alreadyGone = !matchedItem;
  const waitPromise = alreadyGone
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          ctx.offlineWaiters.delete(waiter);
          resolve();
        }, 1200);
        timer.unref?.();
        const waiter: OfflineWaiterEntry = { itemId: id, resolve, timer };
        ctx.offlineWaiters.add(waiter);
      });
  const targetNodeId = matchedItem?.nodeId ? String(matchedItem.nodeId).trim() : "";
  if (!ctx.sendClientFrame({ type: frameType, id, ...(targetNodeId ? { nodeId: targetNodeId } : {}) })) {
    throw new Error("Failed to send offline queue action");
  }
  await waitPromise;
  return { ok: true, fleet: ctx.getFleetStateSnapshot() };
}

export function handleClientCmdResultOp(
  pendingCommands: Map<string, PendingCommandEntry>,
  frame: Record<string, unknown>
): void {
  const cmdId = typeof frame.cmdId === "string" ? frame.cmdId.trim() : "";
  let entry = cmdId ? pendingCommands.get(cmdId) : undefined;
  let resolvedKey = cmdId;
  // 优先按精确 cmdId 匹配；仅当兼容旧版中继重写为 app_*（或空 cmdId）时才按 nodeId 回退匹配 resolve_approval
  if (
    !entry &&
    frame.action === "resolve_approval" &&
    (!cmdId || cmdId.startsWith("app_"))
  ) {
    const nodeId = String(frame.nodeId ?? "");
    for (const [key, cand] of pendingCommands.entries()) {
      if (cand.action === "resolve_approval" && cand.nodeId === nodeId) {
        entry = cand;
        resolvedKey = key;
        break;
      }
    }
  }
  if (!entry) return;
  clearTimeout(entry.timer);
  pendingCommands.delete(resolvedKey);
  entry.resolve(frame);
}

export function rejectAllPendingCommandsOp(
  pendingCommands: Map<string, PendingCommandEntry>,
  err: Error
): void {
  for (const [cmdId, entry] of pendingCommands.entries()) {
    clearTimeout(entry.timer);
    pendingCommands.delete(cmdId);
    entry.reject(err);
  }
}

export function resolveMatchingOfflineWaitersOp(
  offlineWaiters: Set<OfflineWaiterEntry>,
  queue: PaOfflineQueueItem[]
): void {
  const remainingIds = new Set(queue.map((item) => item.id));
  for (const waiter of [...offlineWaiters]) {
    if (!remainingIds.has(waiter.itemId)) {
      clearTimeout(waiter.timer);
      offlineWaiters.delete(waiter);
      waiter.resolve();
    }
  }
}

export function sendRemoteCommandOp(params: {
  isConnected: () => boolean;
  pendingCommands: Map<string, PendingCommandEntry>;
  sendClientFrame: (frame: Record<string, unknown>) => boolean;
  timeoutMs: number;
  nodeId: string;
  action: string;
  payload: Record<string, unknown>;
  frameBuilder?: (cmdId: string) => Record<string, unknown>;
}): Promise<Record<string, unknown>> {
  if (!params.isConnected()) {
    return Promise.reject(new Error("PA Fleet client is not connected"));
  }
  const cleanNodeId = String(params.nodeId ?? "").trim();
  if (!cleanNodeId) {
    return Promise.reject(new Error("Target nodeId is required"));
  }
  const cmdId = `pa_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      params.pendingCommands.delete(cmdId);
      reject(new Error(`PA remote command "${params.action}" timed out after ${params.timeoutMs}ms`));
    }, params.timeoutMs);
    timer.unref?.();

    params.pendingCommands.set(cmdId, {
      action: params.action,
      nodeId: cleanNodeId,
      resolve,
      reject,
      timer
    });

    const outgoing = params.frameBuilder
      ? params.frameBuilder(cmdId)
      : { type: "client_cmd", cmdId, nodeId: cleanNodeId, action: params.action, payload: params.payload };
    if (!params.sendClientFrame(outgoing)) {
      clearTimeout(timer);
      params.pendingCommands.delete(cmdId);
      reject(new Error("Failed to send PA command over WebSocket"));
    }
  });
}
