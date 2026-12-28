import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertPathInsideBase } from "#protocol/path-safety";
import { redactSecretText } from "#protocol/secrets";
import { isSameFsPath, normalizeFsPath } from "../../shared/path-utils.js";
import type {
  ApprovalDecision,
  ApprovalItem,
  BackgroundTasksSnapshot,
  DesktopSessionInfo,
  PaEventPayload,
  PaNodeApprovalSnapshot,
  PaNodeSessionSnapshot,
  PaRemoteDiffFileEntry,
  PaRemoteDiffFileResult,
  PaRemoteDiffOverview,
  PaRemoteHistoryResult,
  PaRemoteModelDescriptor,
  PaRemoteModelsResult,
  PaRemoteSessionSummary,
  PermissionMode
} from "../../shared/protocol.js";
import { resolveEquaxisUserHomeDir, resolvePiAgentDir } from "../settings/shared.js";
import type { DesktopPrewarmManager } from "./desktop-prewarm.js";
import type { DispatchDedupLedger, SessionStreamRingBuffer } from "./dispatch-dedup.js";
import { listWorkspaceFilesSafe, readWorkspaceFileSafe } from "./node-files.js";
import {
  MAX_CMD_RESULT_BYTES,
  MAX_DIFF_FILE_BYTES,
  type PaFleetRuntimeHost,
  type PaRelayProtocolModule,
  VALID_PERMISSION_MODES,
  buildEffectivePaEnv,
  execFileAsync,
  fitHistoryWithinBudget,
  isFilesystemRootPath,
  isPathWithinRoot,
  readRegisteredProjectsCached,
  resolveNearestCanonicalPath,
  sanitizeErrorText,
  scrubValueSecrets,
  truncateChatMessageForRemote,
  truncateUtf8Bytes
} from "./shared.js";

export interface NodeDownlinkContext {
  readonly host: PaFleetRuntimeHost;
  readonly activeNodeId: string;
  readonly activeToken: string;
  readonly activeApprovalSecret?: string;
  readonly paHomeDir?: string;
  readonly piAgentHomeDir?: string;
  readonly knownSessionIds: Set<string>;
  readonly dedup: DispatchDedupLedger;
  readonly streamBuffer: SessionStreamRingBuffer;
  readonly prewarm: DesktopPrewarmManager;
  readonly loadProtocolModule: () => Promise<PaRelayProtocolModule>;
  readonly sendNodeFrame: (frame: Record<string, unknown>) => boolean;
  readonly emitEvent: (payload: PaEventPayload) => void;
  readonly pushSnapshotNow: (force?: boolean) => Promise<void>;
}

const EMPTY_BG_SNAPSHOT = (): BackgroundTasksSnapshot => ({
  managedByHub: false,
  sessions: [],
  pendingApprovals: [],
  pendingApprovalCount: 0,
  totalRunning: 0,
  totalPendingApprovals: 0,
  latestCursor: 0,
  updatedAt: new Date().toISOString()
});

async function collectAllAuthorizedWorkspaces(host: PaFleetRuntimeHost): Promise<string[]> {
  const roots: string[] = [];
  const seen = new Set<string>();
  const addRoot = (raw: string | undefined) => {
    if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) return;
    const resolved = path.resolve(raw.trim());
    if (isFilesystemRootPath(resolved)) return;
    const key = normalizeFsPath(resolved);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(resolved);
  };
  addRoot(host.defaultCwd);
  for (const r of host.getAuthorizedWorkspaceRoots()) addRoot(r);
  const registered = await readRegisteredProjectsCached(host);
  for (const p of registered) addRoot(p.path);
  return roots;
}

async function validateAuthorizedCwd(host: PaFleetRuntimeHost, rawCwd: unknown): Promise<string> {
  const registered = await readRegisteredProjectsCached(host);
  const defaultCandidate = registered.find((p) => p.exists !== false)?.path || host.defaultCwd;
  const raw = typeof rawCwd === "string" && rawCwd.trim() ? rawCwd.trim() : defaultCandidate;
  if (!raw || raw.includes("\0")) throw new Error("Invalid workspace cwd");
  const resolved = path.resolve(raw);
  const canonical = resolveNearestCanonicalPath(resolved);
  if (isFilesystemRootPath(resolved) || isFilesystemRootPath(canonical)) {
    throw new Error(`Refusing filesystem root cwd: ${raw}`);
  }
  if (!fs.existsSync(canonical) || !fs.statSync(canonical).isDirectory()) {
    throw new Error(`Workspace directory does not exist: ${raw}`);
  }
  const allowedRoots = await collectAllAuthorizedWorkspaces(host);
  const matched = allowedRoots.some((root) =>
    isPathWithinRoot(resolveNearestCanonicalPath(root), canonical)
  );
  if (!matched) throw new Error(`Unauthorized workspace cwd: ${raw}`);
  host.assertAuthorizedWorkspace(resolved, "cwd");
  return resolved;
}

function resolveAuthorizedSessionRoots(ctx: NodeDownlinkContext): string[] {
  const env = buildEffectivePaEnv(ctx.paHomeDir, ctx.piAgentHomeDir);
  const primary = path.join(resolvePiAgentDir(ctx.piAgentHomeDir, env), "sessions");
  const roots = [resolveNearestCanonicalPath(primary)];
  const hasExplicitOverride =
    Boolean(ctx.piAgentHomeDir?.trim()) ||
    Boolean(env.EQUAXIS_AGENT_DIR?.trim() || env.PI_CODING_AGENT_DIR?.trim());
  if (!hasExplicitOverride) {
    const legacy = resolveNearestCanonicalPath(
      path.join(resolveEquaxisUserHomeDir(ctx.piAgentHomeDir, env), ".pi", "agent", "sessions")
    );
    if (!roots.some((r) => isSameFsPath(r, legacy))) roots.push(legacy);
  }
  return roots;
}

function assertAuthorizedSessionFile(ctx: NodeDownlinkContext, rawSessionFile: string): string {
  const trimmed = typeof rawSessionFile === "string" ? rawSessionFile.trim() : "";
  if (!trimmed || trimmed.includes("\0")) throw new Error("sessionFile is required");
  const resolved = path.resolve(trimmed);
  if (path.extname(resolved).toLowerCase() !== ".jsonl") {
    throw new Error("sessionFile must have .jsonl extension");
  }
  if (!fs.existsSync(resolved)) throw new Error(`Session file does not exist: ${rawSessionFile}`);
  const realTarget = fs.realpathSync.native(resolved);
  const roots = resolveAuthorizedSessionRoots(ctx);
  if (!roots.some((root) => isPathWithinRoot(root, realTarget))) {
    throw new Error(`Refusing access to sessionFile outside authorized storage: ${rawSessionFile}`);
  }
  return resolved;
}

async function collectAllPendingApprovals(
  ctx: NodeDownlinkContext,
  bgSnap: BackgroundTasksSnapshot
): Promise<PaNodeApprovalSnapshot[]> {
  const byKey = new Map<string, PaNodeApprovalSnapshot>();
  const pushItem = (item: ApprovalItem, fallbackCwd = "") => {
    const id = String(item.id ?? "").trim();
    const sessionId = String(item.sessionId ?? "").trim();
    if (!id) return;
    const key = `${sessionId}::${id}`;
    if (byKey.has(key)) return;
    const scrubbed = scrubValueSecrets(
      {
        id,
        sessionId,
        cwd: String(item.cwd ?? fallbackCwd ?? ""),
        toolName: String(item.toolName ?? "tool"),
        risk: String(item.risk ?? "medium"),
        summary: String(item.summary ?? "").slice(0, 320),
        createdAt: String(item.createdAt ?? new Date().toISOString()),
        ...(item.interactionKind ? { interactionKind: item.interactionKind } : {}),
        ...(item.dialogMethod ? { dialogMethod: item.dialogMethod } : {}),
        ...(Array.isArray(item.options) ? { options: item.options.map(String) } : {}),
        ...(item.placeholder ? { placeholder: String(item.placeholder) } : {}),
        ...(item.reason ? { reason: String(item.reason) } : {}),
        ...(item.timeoutMs !== undefined ? { timeoutMs: Number(item.timeoutMs) } : {})
      },
      ctx.activeToken
    ) as PaNodeApprovalSnapshot;
    byKey.set(key, scrubbed);
  };

  for (const item of ctx.host.getPendingApprovalsLive?.() ?? []) {
    pushItem(item, item.cwd ?? ctx.host.defaultCwd);
  }
  for (const item of bgSnap.pendingApprovals ?? []) {
    pushItem(item, item.cwd);
  }
  const workspaces = await collectAllAuthorizedWorkspaces(ctx.host);
  const listResults = await Promise.allSettled(
    workspaces.map(async (cwd) => ({ cwd, items: await ctx.host.approvalsList({ cwd }) }))
  );
  for (const settled of listResults) {
    if (settled.status !== "fulfilled") continue;
    for (const item of settled.value.items) pushItem(item, settled.value.cwd);
  }
  return [...byKey.values()];
}

export async function buildNodeSnapshotData(ctx: NodeDownlinkContext): Promise<{
  snapshot: Record<string, unknown>;
  digest: string;
}> {
  const protocolMod = await ctx.loadProtocolModule();
  const [bgSnap, desktopSessions] = await Promise.all([
    ctx.host.backgroundTasksSnapshot().catch(EMPTY_BG_SNAPSHOT),
    ctx.host.sessionsList().catch(() => [] as DesktopSessionInfo[])
  ]);
  const desktopById = new Map(desktopSessions.map((s) => [s.id, s]));
  for (const s of desktopSessions) ctx.knownSessionIds.add(s.id);
  for (const s of bgSnap.sessions) ctx.knownSessionIds.add(s.sessionId);

  const pendingApprovals = await collectAllPendingApprovals(ctx, bgSnap);
  const approvalCountBySession = new Map<string, number>();
  for (const ap of pendingApprovals) {
    approvalCountBySession.set(ap.sessionId, (approvalCountBySession.get(ap.sessionId) ?? 0) + 1);
  }

  const sessions: PaNodeSessionSnapshot[] = bgSnap.sessions.map((s) => {
    const meta = desktopById.get(s.sessionId);
    const pendingCount = approvalCountBySession.get(s.sessionId) ?? s.pendingApprovalCount ?? 0;
    return {
      sessionId: s.sessionId,
      cwd: s.cwd,
      status: pendingCount > 0 ? "waiting_approval" : s.status,
      isRunning: Boolean(s.isRunning),
      elapsedMs: Number(s.elapsedMs ?? 0),
      pendingApprovalCount: pendingCount,
      ...(meta?.path ? { sessionFile: meta.path } : {}),
      ...(meta?.permissionMode ? { permissionMode: meta.permissionMode } : {}),
      ...(s.startedAt ? { startedAt: s.startedAt } : {})
    };
  });

  const warmPool = ctx.prewarm.getStatus();
  const snapshot = protocolMod.normalizeNodeSnapshot({
    nodeId: ctx.activeNodeId,
    sessions,
    pendingApprovals,
    warmPool
  });
  const digest = JSON.stringify({
    s: sessions.map((x) => [x.sessionId, x.status, x.isRunning, x.pendingApprovalCount]),
    a: pendingApprovals.map((x) => [x.id, x.toolName, x.interactionKind ?? ""]),
    w: [warmPool.ready, warmPool.warming, warmPool.hits, warmPool.misses, warmPool.cwd ?? ""]
  });
  return { snapshot, digest };
}

async function resolveSessionCwdForControl(
  host: PaFleetRuntimeHost,
  sessionId: string,
  rawCwd: unknown
): Promise<string> {
  if (typeof rawCwd === "string" && rawCwd.trim()) return validateAuthorizedCwd(host, rawCwd);
  const bgSnap = await host.backgroundTasksSnapshot().catch(() => null);
  const active = bgSnap?.sessions.find((s) => s.sessionId === sessionId);
  if (active?.cwd) return validateAuthorizedCwd(host, active.cwd);
  const list = await host.sessionsList().catch(() => [] as DesktopSessionInfo[]);
  const listed = list.find((s) => s.id === sessionId);
  if (listed?.cwd) return validateAuthorizedCwd(host, listed.cwd);
  return host.defaultCwd;
}

async function handleNodeListSessions(
  ctx: NodeDownlinkContext,
  payload: Record<string, unknown>
): Promise<{ sessions: PaRemoteSessionSummary[]; total: number }> {
  const query = typeof payload.query === "string" ? payload.query.trim() : undefined;
  const rawLimit = Number(payload.limit ?? 30);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 50) : 30;
  const rawOffset = Number(payload.offset ?? 0);
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
  const cwdFilter =
    typeof payload.cwd === "string" && payload.cwd.trim()
      ? await validateAuthorizedCwd(ctx.host, payload.cwd)
      : undefined;

  const [allSessions, bgSnap] = await Promise.all([
    ctx.host.sessionsListAll(query ? { query } : {}),
    ctx.host.backgroundTasksSnapshot().catch(() => null)
  ]);
  const bgById = new Map((bgSnap?.sessions ?? []).map((s) => [s.sessionId, s]));
  const filtered = allSessions.filter(
    (item) =>
      !item.archived &&
      !ctx.prewarm.isReserved(item.id) &&
      (!cwdFilter || isSameFsPath(item.cwd, cwdFilter))
  );

  const mapped: PaRemoteSessionSummary[] = filtered.slice(offset, offset + limit).map((item) => {
    const live = bgById.get(item.id);
    const isRunning = Boolean(live?.isRunning ?? item.isRunning);
    return scrubValueSecrets(
      {
        sessionId: item.id,
        sessionFile: item.path,
        cwd: item.cwd,
        title: String(item.customName?.trim() || item.name || item.id),
        preview: String(item.firstMessage || "").slice(0, 240),
        messageCount: item.messageCount ?? 0,
        updatedAt: item.updatedAt,
        isRunning,
        status: live?.status ?? (isRunning ? "running" : "idle"),
        permissionMode: item.permissionMode
      },
      ctx.activeToken
    ) as PaRemoteSessionSummary;
  });

  while (
    mapped.length > 1 &&
    Buffer.byteLength(JSON.stringify({ sessions: mapped, total: filtered.length }), "utf8") >
      MAX_CMD_RESULT_BYTES
  ) {
    mapped.pop();
  }
  return { sessions: mapped, total: filtered.length };
}

async function handleNodeReadHistory(
  ctx: NodeDownlinkContext,
  payload: Record<string, unknown>
): Promise<PaRemoteHistoryResult> {
  const rawLimit = Number(payload.limit ?? 40);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 100) : 40;
  const rawBefore =
    payload.beforeIndex !== undefined && payload.beforeIndex !== null
      ? Number(payload.beforeIndex)
      : undefined;
  const beforeIndex =
    rawBefore !== undefined && Number.isFinite(rawBefore)
      ? Math.max(0, Math.floor(rawBefore))
      : Number.MAX_SAFE_INTEGER;

  const rawSessionFile = typeof payload.sessionFile === "string" ? payload.sessionFile.trim() : "";
  const rawSessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
  const validatedSessionFile = rawSessionFile
    ? assertAuthorizedSessionFile(ctx, rawSessionFile)
    : undefined;
  if (!validatedSessionFile && !rawSessionId) {
    throw new Error("sessionFile or sessionId is required");
  }

  const range = await ctx.host.sessionsReadRange({
    ...(rawSessionId ? { sessionId: rawSessionId } : {}),
    ...(validatedSessionFile ? { sessionPath: validatedSessionFile } : {}),
    limit,
    beforeIndex
  });
  const detail = await ctx.host.sessionsRead({ sessionPath: range.sessionPath }).catch(() => null);
  const remoteMessages = range.messages.map((m) =>
    truncateChatMessageForRemote(m, ctx.activeToken)
  );
  const envelope: Omit<PaRemoteHistoryResult, "messages"> = {
    sessionId: range.sessionId,
    sessionFile: range.sessionPath,
    cwd: detail?.session?.cwd ?? "",
    total: range.totalMessages,
    hasMore: range.hasMoreBefore,
    ...(detail?.model ? { model: detail.model } : {}),
    ...(detail?.thinkingLevel ? { thinkingLevel: detail.thinkingLevel } : {}),
    ...(detail?.session?.permissionMode
      ? { permissionMode: detail.session.permissionMode }
      : {})
  };
  return fitHistoryWithinBudget(envelope, remoteMessages);
}

async function handleNodeGetModels(
  ctx: NodeDownlinkContext,
  payload: Record<string, unknown>
): Promise<PaRemoteModelsResult> {
  const targetCwd = payload.cwd
    ? await validateAuthorizedCwd(ctx.host, payload.cwd)
    : ctx.host.defaultCwd;
  const rawModels = await ctx.host.modelsList({ cwd: targetCwd });
  const models: PaRemoteModelDescriptor[] = rawModels.slice(0, 200).map((m) => ({
    provider: m.provider,
    id: m.id,
    name: m.name,
    ...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
    ...(Array.isArray(m.thinkingLevels) ? { thinkingLevels: [...m.thinkingLevels] } : {}),
    ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
    configured: true
  }));
  const first = models[0];
  return {
    models,
    ...(first ? { defaultProvider: first.provider, defaultModel: first.id } : {})
  };
}

async function handleNodeDispatchTask(
  ctx: NodeDownlinkContext,
  payload: Record<string, unknown>,
  meta?: { cmdId?: string; requestClientId?: string; requestDeviceId?: string }
): Promise<{
  sessionId: string;
  sessionFile: string;
  cwd: string;
  warmHit: boolean;
  reused: boolean;
  accepted: boolean;
  disposition?: string;
  deduplicated?: boolean;
}> {
  const prompt = String(payload.prompt ?? payload.message ?? "").trim();
  if (!prompt) throw new Error("prompt is required");

  let targetCwd = await validateAuthorizedCwd(ctx.host, payload.cwd);
  const rawMode = typeof payload.permissionMode === "string" ? payload.permissionMode.trim() : "";
  if (rawMode && !VALID_PERMISSION_MODES.has(rawMode as PermissionMode)) {
    throw new Error(`Invalid permissionMode: ${rawMode}`);
  }
  const requestedMode = rawMode ? (rawMode as PermissionMode) : undefined;
  const rawSessionFile = typeof payload.sessionFile === "string" ? payload.sessionFile.trim() : "";
  const rawSessionId = typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";

  const modelObj =
    payload.model && typeof payload.model === "object"
      ? {
          provider: String((payload.model as { provider?: unknown }).provider ?? "").trim(),
          modelId: String((payload.model as { modelId?: unknown }).modelId ?? "").trim()
        }
      : undefined;
  const validModel = modelObj && modelObj.provider && modelObj.modelId ? modelObj : undefined;
  const thinkingLevel =
    typeof payload.thinkingLevel === "string" && payload.thinkingLevel.trim()
      ? payload.thinkingLevel.trim()
      : undefined;
  const streamingBehavior =
    payload.streamingBehavior === "steer" || payload.streamingBehavior === "followUp"
      ? payload.streamingBehavior
      : undefined;
  const executionEnv = typeof payload.executionEnv === "string" ? payload.executionEnv.trim() : "";
  const modelKey = validModel ? `${validModel.provider}/${validModel.modelId}` : "";

  const cmdId = String(meta?.cmdId ?? payload.cmdId ?? "").trim();
  const requestClientId =
    typeof meta?.requestClientId === "string" && meta.requestClientId.trim()
      ? meta.requestClientId.trim()
      : undefined;
  const requestDeviceId =
    typeof meta?.requestDeviceId === "string" && meta.requestDeviceId.trim()
      ? meta.requestDeviceId.trim()
      : undefined;
  const routingTarget = {
    ...(requestClientId ? { requestClientId } : {}),
    ...(requestDeviceId ? { requestDeviceId } : {})
  };
  const protocolMod = await ctx.loadProtocolModule();
  const payloadHash = protocolMod.computeDispatchPayloadHash
    ? protocolMod.computeDispatchPayloadHash("dispatch_task", {
        prompt,
        cwd: targetCwd,
        sessionId: rawSessionId,
        sessionFile: rawSessionFile,
        permissionMode: rawMode,
        model: validModel ?? null,
        thinkingLevel: thinkingLevel ?? "",
        streamingBehavior: streamingBehavior ?? ""
      })
    : "";

  if (cmdId) {
    const began = ctx.dedup.begin(cmdId, payloadHash);
    if (began.kind === "conflict") {
      throw new Error(`Conflicting dispatch payload for duplicate cmdId: ${cmdId}`);
    }
    if (began.kind === "duplicate") {
      if (began.record.status === "completed" && began.record.result) {
        return {
          sessionId: began.record.result.sessionId ?? began.record.sessionId ?? "",
          sessionFile: began.record.result.sessionFile ?? began.record.sessionFile ?? "",
          cwd: began.record.result.cwd ?? began.record.cwd ?? targetCwd,
          warmHit: Boolean(began.record.result.warmHit),
          reused: Boolean(began.record.result.reused),
          accepted: true,
          deduplicated: true
        };
      }
      if (began.record.status === "failed") {
        throw new Error(began.record.error || `Dispatch ${cmdId} previously failed`);
      }
      return {
        sessionId: began.record.sessionId ?? rawSessionId,
        sessionFile: began.record.sessionFile ?? rawSessionFile,
        cwd: began.record.cwd ?? targetCwd,
        warmHit: false,
        reused: true,
        accepted: true,
        deduplicated: true
      };
    }
    ctx.sendNodeFrame({
      type: "dispatch_ack",
      cmdId,
      nodeId: ctx.activeNodeId,
      stage: "received",
      ...routingTarget,
      timestamp: new Date().toISOString()
    });
  }

  let sessionId = "";
  let sessionFile = "";
  let permissionMode: PermissionMode = requestedMode ?? "default";
  let reused = false;
  let warmHit = false;

  try {
    if (rawSessionFile) {
      const safeFile = assertAuthorizedSessionFile(ctx, rawSessionFile);
      const detail = await ctx.host.sessionsRead({ sessionPath: safeFile });
      sessionId = rawSessionId || detail.session.id;
      sessionFile = detail.session.path;
      if (!payload.cwd && detail.session.cwd) {
        targetCwd = await validateAuthorizedCwd(ctx.host, detail.session.cwd);
      }
      permissionMode = requestedMode ?? detail.session.permissionMode ?? "default";
      reused = true;
    } else if (rawSessionId) {
      const existingList = await ctx.host
        .sessionsList({ cwd: targetCwd })
        .catch(() => [] as DesktopSessionInfo[]);
      const matchedLocal = existingList.find((s) => s.id === rawSessionId);
      if (matchedLocal) {
        sessionId = matchedLocal.id;
        sessionFile = matchedLocal.path;
        if (!payload.cwd && matchedLocal.cwd) {
          targetCwd = await validateAuthorizedCwd(ctx.host, matchedLocal.cwd);
        }
        permissionMode = requestedMode ?? matchedLocal.permissionMode ?? "default";
        reused = true;
      } else {
        const allList = await ctx.host.sessionsListAll({}).catch(() => []);
        const matchedGlobal = allList.find((s) => s.id === rawSessionId);
        if (matchedGlobal) {
          sessionId = matchedGlobal.id;
          sessionFile = matchedGlobal.path;
          if (!payload.cwd && matchedGlobal.cwd) {
            targetCwd = await validateAuthorizedCwd(ctx.host, matchedGlobal.cwd);
          }
          permissionMode = requestedMode ?? matchedGlobal.permissionMode ?? "default";
          reused = true;
        }
      }
    }

    if (!sessionId) {
      const claimed = ctx.prewarm.claim({
        cwd: targetCwd,
        permissionMode,
        ...(executionEnv ? { executionEnv } : {}),
        ...(modelKey ? { modelKey } : {})
      });
      if (claimed) {
        sessionId = claimed.sessionId;
        sessionFile = claimed.sessionFile;
        if (!requestedMode) {
          permissionMode = claimed.permissionMode;
        }
        warmHit = true;
        reused = false;
      } else {
        if (cmdId) {
          ctx.dedup.updateStage(cmdId, { status: "preparing_runtime", cwd: targetCwd });
          ctx.sendNodeFrame({
            type: "dispatch_ack",
            cmdId,
            nodeId: ctx.activeNodeId,
            stage: "preparing_runtime",
            ...routingTarget,
            timestamp: new Date().toISOString()
          });
        }
        const created = await ctx.host.sessionsCreate({ cwd: targetCwd, permissionMode });
        sessionId = created.session.id;
        sessionFile = created.session.path;
        if (!requestedMode && created.session.permissionMode) {
          permissionMode = created.session.permissionMode;
        }
        reused = false;
      }
    }

    ctx.knownSessionIds.add(sessionId);

    const turnId = `turn_${crypto.randomBytes(6).toString("hex")}`;
    if (cmdId) {
      ctx.dedup.updateStage(cmdId, {
        status: "running",
        sessionId,
        sessionFile,
        cwd: targetCwd,
        turnId
      });
      ctx.sendNodeFrame({
        type: "turn_bound",
        cmdId,
        nodeId: ctx.activeNodeId,
        sessionId,
        turnId,
        ...(sessionFile ? { sessionFile } : {}),
        cwd: targetCwd,
        ...routingTarget
      });
    }

    const sendRes = await ctx.host.agentSend({
      sessionId,
      cwd: targetCwd,
      ...(sessionFile ? { sessionFile } : {}),
      message: prompt,
      permissionMode,
      ...(validModel ? { model: validModel } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(streamingBehavior ? { streamingBehavior } : {})
    });

    ctx.emitEvent({
      type: "local_sessions_changed",
      reason: "pa_dispatch",
      sessionId,
      cwd: targetCwd,
      timestamp: new Date().toISOString()
    });
    void ctx.pushSnapshotNow(true);

    const out = {
      sessionId,
      sessionFile,
      cwd: targetCwd,
      warmHit,
      reused,
      accepted: Boolean(sendRes?.accepted),
      ...(sendRes?.disposition ? { disposition: sendRes.disposition } : {})
    };
    if (cmdId) {
      ctx.dedup.complete(cmdId, { ok: true, ...out });
    }
    return out;
  } catch (err) {
    if (cmdId) {
      ctx.dedup.fail(
        cmdId,
        sanitizeErrorText(err, [ctx.activeToken, ctx.activeApprovalSecret ?? ""])
      );
    }
    throw err;
  }
}

async function handleNodeResolveApproval(
  ctx: NodeDownlinkContext,
  payload: Record<string, unknown>
): Promise<{ ok: boolean }> {
  const protocolMod = await ctx.loadProtocolModule();
  const sessionId = String(payload.sessionId ?? "").trim();
  const approvalId = String(payload.approvalId ?? "").trim();
  const decision = String(payload.decision ?? "").trim();
  const responseValue = typeof payload.responseValue === "string" ? payload.responseValue : undefined;

  const verifySecret = ctx.activeApprovalSecret || ctx.activeToken;
  const verified = protocolMod.verifyApprovalAction(verifySecret, {
    nodeId: ctx.activeNodeId,
    sessionId,
    approvalId,
    decision,
    ...(responseValue !== undefined ? { responseValue } : {}),
    exp: payload.exp,
    sig: payload.sig
  });
  if (!verified.ok) {
    throw new Error(`Approval signature rejected: ${verified.reason ?? "invalid"}`);
  }

  const bgSnap = await ctx.host.backgroundTasksSnapshot().catch(EMPTY_BG_SNAPSHOT);
  const allPending = await collectAllPendingApprovals(ctx, bgSnap);
  const matched = allPending.find(
    (a) => a.id === approvalId && (!sessionId || a.sessionId === sessionId)
  );
  const targetCwd = matched?.cwd
    ? await validateAuthorizedCwd(ctx.host, matched.cwd)
    : await resolveSessionCwdForControl(ctx.host, sessionId, payload.cwd);

  const res = await ctx.host.approvalsResolve({
    cwd: targetCwd,
    id: approvalId,
    decision: decision as ApprovalDecision,
    sessionId,
    ...(responseValue !== undefined ? { responseValue } : {})
  });
  if (!res.ok) {
    throw new Error(`Approval "${approvalId}" not found or could not be resolved`);
  }
  void ctx.pushSnapshotNow(true);
  return { ok: true };
}

function normalizeGitShortStatus(xy: string): string {
  const clean = xy.trim().toUpperCase();
  if (clean === "??") return "??";
  if (clean.includes("D")) return "D";
  if (clean.includes("R")) return "R";
  if (clean.includes("A") || clean.includes("C")) return "A";
  return "M";
}

function countUntrackedFileLinesSafe(cwd: string, relPosix: string): number {
  try {
    const checked = assertPathInsideBase(relPosix, cwd, { allowAbsolute: false });
    const st = fs.statSync(checked.realPath);
    if (!st.isFile() || st.size > 256 * 1024) return 0;
    const buf = fs.readFileSync(checked.realPath);
    if (buf.subarray(0, 8192).includes(0)) return 0;
    const txt = buf.toString("utf8").replace(/\r?\n$/, "");
    return txt.length === 0 ? 0 : txt.split(/\r?\n/).length;
  } catch {
    // catch-ok: 未跟踪文件行数统计失败时回退 0，不阻断 Diff 概览返回
    return 0;
  }
}

async function handleNodeGetDiff(
  ctx: NodeDownlinkContext,
  payload: Record<string, unknown>
): Promise<PaRemoteDiffOverview> {
  const targetCwd = await validateAuthorizedCwd(ctx.host, payload.cwd);
  try {
    const gitOpts = {
      cwd: targetCwd,
      timeout: 4000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024
    };
    const [branchOut, statusOut, unstagedNum, stagedNum, diffStatOut, cachedDiffStatOut] =
      await Promise.all([
        execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], gitOpts).catch(() => ({
          stdout: ""
        })),
        execFileAsync("git", ["-c", "core.quotepath=false", "status", "--short"], gitOpts),
        execFileAsync("git", ["-c", "core.quotepath=false", "diff", "--numstat"], gitOpts).catch(
          () => ({ stdout: "" })
        ),
        execFileAsync(
          "git",
          ["-c", "core.quotepath=false", "diff", "--cached", "--numstat"],
          gitOpts
        ).catch(() => ({ stdout: "" })),
        execFileAsync("git", ["-c", "core.quotepath=false", "diff", "--stat"], gitOpts).catch(
          () => ({ stdout: "" })
        ),
        execFileAsync(
          "git",
          ["-c", "core.quotepath=false", "diff", "--cached", "--stat"],
          gitOpts
        ).catch(() => ({ stdout: "" }))
      ]);

    const statsByPath = new Map<string, { added: number; removed: number }>();
    const parseNumstat = (raw: string) => {
      for (const line of raw.split(/\r?\n/)) {
        const parts = line.split("\t");
        if (parts.length < 3) continue;
        const filePath = parts
          .slice(2)
          .join("\t")
          .replace(/^"|"$/g, "")
          .replace(/\\/g, "/")
          .trim();
        if (!filePath) continue;
        const add = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
        const del = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
        const prev = statsByPath.get(filePath) ?? { added: 0, removed: 0 };
        statsByPath.set(filePath, { added: prev.added + add, removed: prev.removed + del });
      }
    };
    parseNumstat(unstagedNum.stdout);
    parseNumstat(stagedNum.stdout);

    const files: PaRemoteDiffFileEntry[] = [];
    const seen = new Set<string>();
    for (const line of statusOut.stdout.split(/\r?\n/)) {
      if (line.length < 4 || !line.trim()) continue;
      const status = normalizeGitShortStatus(line.slice(0, 2));
      let filePath = line.slice(3).trim();
      if (filePath.includes(" -> ")) filePath = filePath.split(" -> ").pop()!.trim();
      filePath = filePath.replace(/^"|"$/g, "").replace(/\\/g, "/");
      if (!filePath || seen.has(filePath)) continue;
      seen.add(filePath);
      const counts = statsByPath.get(filePath);
      const added =
        counts?.added ?? (status === "??" ? countUntrackedFileLinesSafe(targetCwd, filePath) : 0);
      const removed = counts?.removed ?? 0;
      files.push({ path: filePath, status, added, removed });
      if (files.length >= 200) break;
    }

    for (const [filePath, counts] of statsByPath.entries()) {
      if (files.length >= 200) break;
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      files.push({ path: filePath, status: "M", added: counts.added, removed: counts.removed });
    }

    const combinedDiffStat = [diffStatOut.stdout.trim(), cachedDiffStatOut.stdout.trim()]
      .filter(Boolean)
      .join("\n");
    const branch = branchOut.stdout.trim();
    return {
      ok: true,
      ...(branch && branch !== "HEAD" ? { branch } : {}),
      status: redactSecretText(statusOut.stdout.trimEnd(), { mode: "full" }).slice(0, 64_000),
      diffStat: redactSecretText(combinedDiffStat, { mode: "full" }).slice(0, 64_000),
      files
    };
  } catch (err) {
    return {
      ok: false,
      status: "",
      diffStat: "",
      files: [],
      error: sanitizeErrorText(err, ctx.activeToken)
    };
  }
}

async function handleNodeGetDiffFile(
  ctx: NodeDownlinkContext,
  payload: Record<string, unknown>
): Promise<PaRemoteDiffFileResult> {
  const targetCwd = await validateAuthorizedCwd(ctx.host, payload.cwd);
  const rawFilePath = typeof payload.filePath === "string" ? payload.filePath.trim() : "";
  if (!rawFilePath || rawFilePath.includes("\0")) throw new Error("filePath is required");

  const realRoot = resolveNearestCanonicalPath(targetCwd);
  let checked: { realPath: string; relPath: string };
  try {
    checked = assertPathInsideBase(rawFilePath, realRoot, { allowAbsolute: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Refusing filePath outside workspace root: ${rawFilePath} (${msg})`);
  }
  const realTarget = checked.realPath;
  if (!isPathWithinRoot(realRoot, realTarget) || isSameFsPath(realRoot, realTarget)) {
    throw new Error(`Refusing filePath outside workspace root: ${rawFilePath}`);
  }
  const relPosix = checked.relPath.replace(/\\/g, "/");
  if (!relPosix || relPosix === "." || relPosix === ".." || relPosix.startsWith("../")) {
    throw new Error(`Invalid relative filePath: ${rawFilePath}`);
  }

  const staged = Boolean(payload.staged);
  const args = [
    "-c",
    "core.quotepath=false",
    "diff",
    "--no-color",
    ...(staged ? ["--cached"] : []),
    "--",
    relPosix
  ];
  const { stdout } = await execFileAsync("git", args, {
    cwd: realRoot,
    timeout: 5000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024
  });

  let rawPatch = stdout;
  if (!rawPatch && !staged && fs.existsSync(realTarget)) {
    const stat = fs.statSync(realTarget);
    if (stat.isFile() && stat.size <= MAX_DIFF_FILE_BYTES * 2) {
      const statusRes = await execFileAsync(
        "git",
        ["-c", "core.quotepath=false", "status", "--porcelain", "--", relPosix],
        {
          cwd: realRoot,
          timeout: 3000,
          windowsHide: true
        }
      ).catch(() => ({ stdout: "" }));
      if (statusRes.stdout.trim().startsWith("??")) {
        const contentBuf = fs.readFileSync(realTarget);
        if (!contentBuf.includes(0)) {
          const lines = contentBuf.toString("utf8").split(/\r?\n/).map((l) => `+${l}`);
          rawPatch = `--- /dev/null\n+++ b/${relPosix}\n@@ -0,0 +1,${lines.length} @@\n${lines.join("\n")}\n`;
        }
      }
    }
  }

  const scrubbed = redactSecretText(rawPatch, { mode: "full" });
  const bounded = truncateUtf8Bytes(scrubbed, MAX_DIFF_FILE_BYTES);
  return {
    ok: true,
    filePath: relPosix,
    patch: bounded.value,
    truncated: bounded.truncated,
    totalBytes: bounded.totalBytes
  };
}

export async function executeNodeDownlinkCommand(
  ctx: NodeDownlinkContext,
  frame: Record<string, unknown>
): Promise<void> {
  const cmdId = String(frame.cmdId ?? "");
  const action = String(frame.action ?? "");
  const payload =
    frame.payload && typeof frame.payload === "object"
      ? (frame.payload as Record<string, unknown>)
      : {};
  const hasRequestClientId = frame.requestClientId !== undefined;
  const hasRequestDeviceId =
    typeof frame.requestDeviceId === "string" && frame.requestDeviceId.trim().length > 0;
  const requestDeviceId = hasRequestDeviceId ? String(frame.requestDeviceId).trim() : undefined;

  const reply = (ok: boolean, data?: unknown, error?: unknown) => {
    ctx.sendNodeFrame({
      type: "cmd_result",
      nodeId: ctx.activeNodeId,
      cmdId,
      action,
      ...(hasRequestClientId ? { requestClientId: frame.requestClientId } : {}),
      ...(requestDeviceId ? { requestDeviceId } : {}),
      ok,
      ...(data !== undefined ? { data } : {}),
      ...(error !== undefined
        ? { error: sanitizeErrorText(error, [ctx.activeToken, ctx.activeApprovalSecret ?? ""]) }
        : {})
    });
  };

  try {
    if (action === "get_status") {
      await ctx.pushSnapshotNow(true);
      reply(true, { ok: true });
      return;
    }
    if (action === "prewarm") {
      const targetCwd = await validateAuthorizedCwd(ctx.host, payload.cwd);
      const rawMode = typeof payload.permissionMode === "string" ? payload.permissionMode.trim() : "";
      if (rawMode && !VALID_PERMISSION_MODES.has(rawMode as PermissionMode)) {
        return reply(false, undefined, `Invalid permissionMode: ${rawMode}`);
      }
      const modelObj =
        payload.model && typeof payload.model === "object"
          ? {
              provider: String((payload.model as { provider?: unknown }).provider ?? "").trim(),
              modelId: String((payload.model as { modelId?: unknown }).modelId ?? "").trim()
            }
          : undefined;
      const modelKey =
        modelObj && modelObj.provider && modelObj.modelId
          ? `${modelObj.provider}/${modelObj.modelId}`
          : typeof payload.modelKey === "string"
            ? payload.modelKey.trim()
            : "";
      const executionEnv = typeof payload.executionEnv === "string" ? payload.executionEnv.trim() : "";
      const warmRes = await ctx.prewarm.prewarm({
        cwd: targetCwd,
        ...(rawMode ? { permissionMode: rawMode as PermissionMode } : {}),
        ...(executionEnv ? { executionEnv } : {}),
        ...(modelKey ? { modelKey } : {})
      });
      void ctx.pushSnapshotNow();
      reply(warmRes.ok, warmRes, warmRes.error);
      return;
    }
    if (action === "list_sessions") {
      reply(true, await handleNodeListSessions(ctx, payload));
      return;
    }
    if (action === "get_session_history") {
      reply(true, await handleNodeReadHistory(ctx, payload));
      return;
    }
    if (action === "get_models") {
      reply(true, await handleNodeGetModels(ctx, payload));
      return;
    }
    if (action === "dispatch_status") {
      const targetCmdId = String(payload.cmdId ?? "").trim();
      if (!targetCmdId) return reply(false, undefined, "cmdId is required");
      reply(true, ctx.dedup.getStatus(targetCmdId));
      return;
    }
    if (action === "resume_session") {
      const sessionId = String(payload.sessionId ?? "").trim();
      if (!sessionId) return reply(false, undefined, "sessionId is required");
      const streamId = typeof payload.streamId === "string" ? payload.streamId.trim() : undefined;
      const lastSeq = typeof payload.lastSeq === "number" ? payload.lastSeq : 0;
      reply(true, ctx.streamBuffer.resume(sessionId, streamId, lastSeq));
      return;
    }
    if (action === "dispatch_task" || action === "send_prompt") {
      reply(
        true,
        await handleNodeDispatchTask(ctx, payload, {
          cmdId,
          ...(hasRequestClientId ? { requestClientId: String(frame.requestClientId) } : {}),
          ...(requestDeviceId ? { requestDeviceId } : {})
        })
      );
      return;
    }
    if (action === "abort_session") {
      const sessionId = String(payload.sessionId ?? "").trim();
      if (!sessionId) return reply(false, undefined, "sessionId is required");
      await ctx.host.agentAbort({ sessionId });
      void ctx.pushSnapshotNow(true);
      reply(true, { ok: true });
      return;
    }
    if (action === "set_mode") {
      const sessionId = String(payload.sessionId ?? "").trim();
      const mode = String(payload.permissionMode ?? payload.mode ?? "").trim() as PermissionMode;
      if (!sessionId) return reply(false, undefined, "sessionId is required");
      if (!VALID_PERMISSION_MODES.has(mode)) {
        return reply(false, undefined, `Invalid permissionMode: ${mode}`);
      }
      const sessionCwd = await resolveSessionCwdForControl(ctx.host, sessionId, payload.cwd);
      const res = await ctx.host.setPermissionMode({ sessionId, cwd: sessionCwd, mode });
      if (!res.ok) return reply(false, undefined, res.reason ?? `Permission mode "${mode}" rejected`);
      void ctx.pushSnapshotNow(true);
      reply(true, { ok: true, permissionMode: res.mode });
      return;
    }
    if (action === "set_model") {
      const sessionId = String(payload.sessionId ?? "").trim();
      const provider = String(payload.provider ?? "").trim();
      const modelId = String(payload.modelId ?? "").trim();
      if (!sessionId || !provider || !modelId) {
        return reply(false, undefined, "sessionId, provider and modelId are required");
      }
      await ctx.host.agentSetModel({ sessionId, provider, modelId });
      void ctx.pushSnapshotNow(true);
      reply(true, { ok: true, provider, modelId });
      return;
    }
    if (action === "set_thinking") {
      const sessionId = String(payload.sessionId ?? "").trim();
      const thinkingLevel = String(payload.thinkingLevel ?? payload.level ?? "").trim();
      if (!sessionId || !thinkingLevel) {
        return reply(false, undefined, "sessionId and thinkingLevel are required");
      }
      await ctx.host.agentSetThinkingLevel({ sessionId, level: thinkingLevel });
      void ctx.pushSnapshotNow(true);
      reply(true, { ok: true, thinkingLevel });
      return;
    }
    if (action === "resolve_approval") {
      reply(true, await handleNodeResolveApproval(ctx, payload));
      return;
    }
    if (action === "get_diff") {
      const diff = await handleNodeGetDiff(ctx, payload);
      reply(diff.ok, diff, diff.error);
      return;
    }
    if (action === "get_diff_file") {
      const fileDiff = await handleNodeGetDiffFile(ctx, payload);
      reply(fileDiff.ok, fileDiff, fileDiff.error);
      return;
    }
    if (action === "list_files") {
      const targetCwd = await validateAuthorizedCwd(ctx.host, payload.cwd);
      const filesRes = listWorkspaceFilesSafe(targetCwd, {
        dirPath: typeof payload.dirPath === "string" ? payload.dirPath : undefined,
        maxDepth: typeof payload.maxDepth === "number" ? payload.maxDepth : undefined
      });
      reply(filesRes.ok, filesRes, filesRes.error);
      return;
    }
    if (action === "read_file") {
      const targetCwd = await validateAuthorizedCwd(ctx.host, payload.cwd);
      const fileRes = readWorkspaceFileSafe(targetCwd, String(payload.filePath ?? ""));
      reply(fileRes.ok, fileRes, fileRes.error);
      return;
    }
    reply(false, undefined, `Unsupported action: ${action}`);
  } catch (err) {
    reply(false, undefined, err);
  }
}
