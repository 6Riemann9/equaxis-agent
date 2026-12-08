import path from "node:path";
import { killProcessTree } from "#sandbox/process-tree";
import { createDefaultPiRpcSessionBackend } from "./pi-rpc-backend.mjs";
import {
  createHubError,
  isPidAlive,
  normalizeFsPathForCompare,
  nowIso,
  pauseAsyncMs,
  sanitizeIdentifier,
  scrubValueSecrets
} from "./security-utils.mjs";
import {
  extractBackendPid,
  isBackendAlive,
  listManagedApprovalsFromRegistry,
  normalizeExecutionEnv,
  normalizePermissionMode,
  normalizeSshHost,
  resolveManagedApprovalInRegistry,
  syncSessionPendingApprovals
} from "./session-approvals.mjs";

/**
 * 创建 Hub 托管会话注册表与全生命周期调度器。
 */
export function createManagedSessionRegistry({
  platform,
  cliPathOverride,
  spawnImpl,
  sessionBackendFactory,
  isSandboxed,
  eventBuffer,
  runtimeState,
  storage,
  token, onSessionEvent, onSessionExit, subscriberLock = null
}) {
  const managedSessions = new Map();
  const startingSessions = new Map();
  const trackedChildPids = new Set();

  const assertWriteLock = (sessionId, rawParams = {}) => {
    if (!subscriberLock) return;
    subscriberLock.assertWriteAllowed(sessionId, rawParams?.clientId, {
      expectedLockEpoch: rawParams?.expectedLockEpoch ?? rawParams?.lockEpoch
    });
  };

  const summarizeManagedSession = (entry) => {
    syncSessionPendingApprovals(entry, storage, token);
    const pendingApprovals = [...entry.pendingApprovals.values()].map((item) => ({
      ...scrubValueSecrets(item, token),
      sessionId: entry.sessionId,
      cwd: entry.cwd
    }));
    const livePid = entry.pid ?? extractBackendPid(entry.backend);
    if (livePid && isPidAlive(livePid)) {
      entry.pid = livePid;
      trackedChildPids.add(livePid);
    } else if (entry.pid && !isPidAlive(entry.pid)) {
      trackedChildPids.delete(entry.pid);
      entry.pid = null;
    }
    const elapsedMs = entry.isRunning
      ? Math.max(0, Date.now() - (entry.runStartedAtMs ?? entry.startedAtMs))
      : entry.lastRunElapsedMs > 0
        ? entry.lastRunElapsedMs
        : Math.max(0, Date.now() - entry.startedAtMs);
    const statusLabel =
      entry.status === "stopped" || entry.status === "exited" || entry.status === "error"
        ? entry.status
        : pendingApprovals.length > 0
          ? "waiting_approval"
          : entry.isRunning
            ? "running"
            : "idle";
    return {
      sessionId: entry.sessionId,
      cwd: entry.cwd,
      ...(entry.sessionFile ? { sessionFile: entry.sessionFile } : {}),
      status: statusLabel,
      isRunning: Boolean(entry.isRunning),
      startedAt: entry.startedAt,
      elapsedMs,
      lastCursor: entry.lastCursor,
      pendingApprovals,
      pendingApprovalCount: pendingApprovals.length,
      detached: Boolean(entry.detached),
      permissionMode: entry.permissionMode,
      executionEnv: entry.executionEnv,
      ...(entry.sshHost ? { sshHost: entry.sshHost } : {}),
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.modelLabel ? { modelLabel: entry.modelLabel } : {}),
      ...(entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : {}),
      pid: entry.pid ?? null,
      ...(entry.error ? { error: scrubValueSecrets(entry.error, token) } : {})
    };
  };

  const handleSessionEvent = (entry, rawEvent) => {
    if (!rawEvent || typeof rawEvent !== "object") return;
    const ev = {
      ...rawEvent,
      sessionId: sanitizeIdentifier(rawEvent.sessionId, entry.sessionId) || entry.sessionId
    };

    if (ev.type === "status") {
      const nextRunning = Boolean(ev.isRunning);
      if (nextRunning && !entry.isRunning) {
        entry.runStartedAtMs = Date.now();
      } else if (!nextRunning) {
        if (entry.isRunning && entry.runStartedAtMs) {
          entry.lastRunElapsedMs = Math.max(0, Date.now() - entry.runStartedAtMs);
        }
        entry.runStartedAtMs = null;
        entry.sawTerminalInPrompt = true;
      }
      entry.isRunning = nextRunning;
    } else if (ev.type === "agent_end") {
      entry.sawAgentEndInPrompt = true;
    } else if (ev.type === "message_start" && ev.modelLabel) {
      const label = String(ev.modelLabel).trim();
      entry.modelLabel = label;
      const slashIdx = label.indexOf("/");
      if (slashIdx > 0 && slashIdx < label.length - 1) {
        entry.model = {
          provider: label.slice(0, slashIdx),
          modelId: label.slice(slashIdx + 1)
        };
      }
    } else if (ev.type === "thinking_level_changed" && typeof ev.level === "string" && ev.level.trim()) {
      entry.thinkingLevel = ev.level.trim();
    } else if (ev.type === "error" && ev.message) {
      entry.error = String(ev.message);
    } else if (ev.type === "approval_requested" && ev.approval) {
      const aid = sanitizeIdentifier(ev.approval.id ?? ev.approval.approvalId);
      if (aid) {
        entry.pendingApprovals.set(aid, {
          ...ev.approval,
          id: aid,
          status: "pending",
          createdAt:
            typeof ev.approval.createdAt === "string" && ev.approval.createdAt
              ? ev.approval.createdAt
              : nowIso()
        });
      }
    } else if (ev.type === "approval_resolved" && ev.id) {
      entry.pendingApprovals.delete(sanitizeIdentifier(ev.id));
    }

    if (entry.status !== "stopped" && entry.status !== "exited" && entry.status !== "error") {
      entry.status =
        entry.pendingApprovals.size > 0
          ? "waiting_approval"
          : entry.isRunning
            ? "running"
            : "idle";
    }

    const recorded = eventBuffer.push(ev);
    entry.lastCursor = recorded.cursor;
    onSessionEvent?.(recorded);
  };

  const handleSessionExit = (entry, info = {}) => {
    const pid = entry.pid;
    if (pid) {
      trackedChildPids.delete(pid);
      entry.pid = null;
    }
    const wasRunning = entry.isRunning;
    entry.isRunning = false;
    if (entry.runStartedAtMs) {
      entry.lastRunElapsedMs = Math.max(0, Date.now() - entry.runStartedAtMs);
      entry.runStartedAtMs = null;
    }
    entry.status = entry.stopping
      ? "stopped"
      : info && typeof info.code === "number" && info.code !== 0
        ? "error"
        : "exited";

    for (const [aid] of entry.pendingApprovals.entries()) {
      entry.pendingApprovals.delete(aid);
      const resRec = eventBuffer.push({
        sessionId: entry.sessionId,
        type: "approval_resolved",
        id: aid,
        decision: "deny"
      });
      entry.lastCursor = resRec.cursor;
    }

    if (wasRunning) {
      const statusRec = eventBuffer.push({
        sessionId: entry.sessionId,
        type: "status",
        isRunning: false
      });
      entry.lastCursor = statusRec.cursor;
    }
    onSessionExit?.(entry.sessionId, info);
  };

  const stopManagedSessionEntry = async (entry, { forget = true } = {}) => {
    if (!entry) return false;
    entry.stopping = true;
    entry.unsubscribeEvent?.();
    entry.unsubscribeExit?.();
    const candidatePid = entry.pid ?? extractBackendPid(entry.backend);

    try {
      await Promise.race([
        Promise.resolve(entry.backend?.stop?.()),
        pauseAsyncMs(2000)
      ]);
    } catch (err) {
      storage.appendLog(
        "warn",
        "managed_session_stop_error",
        {
          sessionId: entry.sessionId,
          error: err instanceof Error ? err.message : String(err)
        },
        token
      );
    }

    if (candidatePid && isPidAlive(candidatePid)) {
      await killProcessTree(candidatePid, {
        platform,
        signal: "SIGKILL",
        timeoutMs: 2500
      }).catch(() => false);
    }
    if (candidatePid) {
      trackedChildPids.delete(candidatePid);
    }
    entry.pid = null;
    entry.isRunning = false;
    entry.status = "stopped";
    entry.pendingApprovals.clear();

    if (forget) {
      managedSessions.delete(entry.sessionId);
      runtimeState.detachedSessions = runtimeState.detachedSessions.filter(
        (item) => item?.sessionId !== entry.sessionId
      );
    }
    return true;
  };

  const stopAllManagedSessions = async () => {
    const inFlight = [...startingSessions.values()];
    startingSessions.clear();
    for (const promise of inFlight) {
      try {
        const res = await Promise.race([promise, pauseAsyncMs(1000).then(() => null)]);
        if (res?.session?.sessionId && managedSessions.has(res.session.sessionId)) {
          await stopManagedSessionEntry(managedSessions.get(res.session.sessionId), {
            forget: true
          });
        }
      } catch (err) {
        storage.appendLog(
          "warn",
          "inflight_session_cleanup_error",
          { error: err instanceof Error ? err.message : String(err) },
          token
        );
      }
    }

    const activeEntries = [...managedSessions.values()];
    await Promise.all(activeEntries.map((entry) => stopManagedSessionEntry(entry, { forget: true })));

    for (const pid of [...trackedChildPids]) {
      trackedChildPids.delete(pid);
      if (isPidAlive(pid)) {
        await killProcessTree(pid, { platform, signal: "SIGKILL", timeoutMs: 2500 }).catch(
          () => false
        );
      }
    }
  };

  const ensureManagedSession = async (rawParams = {}) => {
    const sessionId = sanitizeIdentifier(rawParams.sessionId);
    if (!sessionId) {
      throw createHubError("sessionId is required", "EINVAL", { statusCode: 400 });
    }

    while (startingSessions.has(sessionId)) {
      await startingSessions.get(sessionId).catch(() => null);
    }

    const runEnsure = async () => {
      const existing = managedSessions.get(sessionId);
      const requestedCwd =
        typeof rawParams.cwd === "string" && rawParams.cwd.trim()
          ? path.resolve(rawParams.cwd.trim())
          : existing?.cwd ?? process.cwd();
      const permissionMode = normalizePermissionMode(
        rawParams.permissionMode,
        existing?.permissionMode ?? "default",
        isSandboxed
      );
      const executionEnv = normalizeExecutionEnv(
        rawParams.executionEnv,
        existing?.executionEnv ?? "local"
      );
      const sshHost =
        rawParams.sshHost !== undefined
          ? normalizeSshHost(rawParams.sshHost)
          : existing?.sshHost;
      const effectiveSshHost = executionEnv === "ssh" ? sshHost : undefined;

      const canReuse =
        existing &&
        isBackendAlive(existing) &&
        normalizeFsPathForCompare(existing.cwd, platform) === normalizeFsPathForCompare(requestedCwd, platform) &&
        existing.executionEnv === executionEnv &&
        (existing.sshHost ?? undefined) === effectiveSshHost;

      if (canReuse) {
        existing.detached = false;
        if (rawParams.permissionMode && permissionMode !== existing.permissionMode) {
          const modeResult = await existing.backend.setMode?.(permissionMode);
          if (modeResult !== false) {
            existing.permissionMode = permissionMode;
          }
        }
        if (rawParams.model?.provider && rawParams.model?.modelId) {
          const nextProvider = String(rawParams.model.provider).trim();
          const nextModelId = String(rawParams.model.modelId).trim();
          const nextModelLabel = `${nextProvider}/${nextModelId}`;
          const isSameModel =
            (existing.model?.provider === nextProvider &&
              existing.model?.modelId === nextModelId) ||
            (!existing.model && existing.modelLabel === nextModelLabel);
          if (nextProvider && nextModelId && !isSameModel) {
            if (typeof existing.backend?.setModel !== "function") {
              throw createHubError(
                "Managed session backend does not support setModel",
                "ENOTSUP",
                { statusCode: 501 }
              );
            }
            await existing.backend.setModel(nextProvider, nextModelId);
            existing.model = {
              provider: nextProvider,
              modelId: nextModelId
            };
            existing.modelLabel = nextModelLabel;
          }
        }
        if (typeof rawParams.thinkingLevel === "string" && rawParams.thinkingLevel.trim()) {
          const nextThinkingLevel = rawParams.thinkingLevel.trim();
          if (existing.thinkingLevel !== nextThinkingLevel) {
            if (typeof existing.backend?.setThinkingLevel !== "function") {
              throw createHubError(
                "Managed session backend does not support setThinkingLevel",
                "ENOTSUP",
                { statusCode: 501 }
              );
            }
            const prevThinkingLevel = existing.thinkingLevel;
            const appliedLevel = await existing.backend.setThinkingLevel(nextThinkingLevel);
            existing.thinkingLevel =
              (typeof appliedLevel === "string" && appliedLevel.trim()) ||
              (existing.thinkingLevel !== prevThinkingLevel ? existing.thinkingLevel : undefined) ||
              nextThinkingLevel;
          }
        }
        return {
          ok: true,
          reused: true,
          created: false,
          session: summarizeManagedSession(existing),
          latestCursor: eventBuffer.getLatestCursor()
        };
      }

      if (existing) {
        await stopManagedSessionEntry(existing, { forget: true });
      }

      const sessionFile =
        typeof rawParams.sessionFile === "string" && rawParams.sessionFile.trim()
          ? path.resolve(rawParams.sessionFile.trim())
          : undefined;
      const model =
        rawParams.model?.provider && rawParams.model?.modelId
          ? {
              provider: String(rawParams.model.provider),
              modelId: String(rawParams.model.modelId)
            }
          : undefined;
      const thinkingLevel =
        typeof rawParams.thinkingLevel === "string" && rawParams.thinkingLevel.trim()
          ? rawParams.thinkingLevel.trim()
          : undefined;

      const entry = {
        sessionId,
        cwd: requestedCwd,
        sessionFile,
        permissionMode,
        executionEnv,
        sshHost: effectiveSshHost,
        model,
        modelLabel: model ? `${model.provider}/${model.modelId}` : undefined,
        thinkingLevel,
        startedAt: nowIso(),
        startedAtMs: Date.now(),
        runStartedAtMs: null,
        lastRunElapsedMs: 0,
        status: "idle",
        isRunning: false,
        detached: false,
        stopping: false,
        lastCursor: 0,
        pid: null,
        error: null,
        pendingApprovals: new Map(),
        backend: null,
        unsubscribeEvent: null,
        unsubscribeExit: null
      };

      const context = {
        sessionId,
        cwd: requestedCwd,
        sessionFile,
        permissionMode,
        model,
        thinkingLevel,
        executionEnv,
        sshHost: effectiveSshHost,
        cliPath: cliPathOverride,
        isSandboxed
      };

      const backend = sessionBackendFactory
        ? await sessionBackendFactory(context)
        : createDefaultPiRpcSessionBackend({
            cliPath: cliPathOverride,
            platform,
            spawnImpl,
            isSandboxed,
            onChildPid: (pid) => {
              entry.pid = pid;
              trackedChildPids.add(pid);
            }
          });

      entry.backend = backend;
      entry.unsubscribeEvent = backend.onEvent?.((ev) => handleSessionEvent(entry, ev)) ?? null;
      entry.unsubscribeExit = backend.onExit?.((info) => handleSessionExit(entry, info)) ?? null;

      try {
        await backend.start?.({
          sessionId,
          cwd: requestedCwd,
          sessionFile,
          permissionMode,
          model,
          thinkingLevel,
          executionEnv,
          sshHost: effectiveSshHost,
          env: rawParams.env && typeof rawParams.env === "object" ? rawParams.env : undefined,
          args: Array.isArray(rawParams.args) ? rawParams.args : undefined
        });
      } catch (err) {
        entry.unsubscribeEvent?.();
        entry.unsubscribeExit?.();
        const failedPid = entry.pid ?? extractBackendPid(backend);
        if (failedPid && isPidAlive(failedPid)) {
          await killProcessTree(failedPid, {
            platform,
            signal: "SIGKILL",
            timeoutMs: 2000
          }).catch(() => false);
        }
        if (failedPid) trackedChildPids.delete(failedPid);
        throw err;
      }

      const pid = entry.pid ?? extractBackendPid(backend);
      if (pid) {
        entry.pid = pid;
        trackedChildPids.add(pid);
      }

      managedSessions.set(sessionId, entry);
      storage.appendLog(
        "info",
        "managed_session_started",
        {
          sessionId,
          cwd: requestedCwd,
          pid: entry.pid,
          permissionMode
        },
        token
      );

      return {
        ok: true,
        reused: false,
        created: true,
        session: summarizeManagedSession(entry),
        latestCursor: eventBuffer.getLatestCursor()
      };
    };

    const ensurePromise = runEnsure();
    startingSessions.set(sessionId, ensurePromise);
    try {
      return await ensurePromise;
    } finally {
      if (startingSessions.get(sessionId) === ensurePromise) {
        startingSessions.delete(sessionId);
      }
    }
  };

  const listManagedSessions = ({ sessionId = "", cwd = "" } = {}) => {
    const resolvedCwdKey = cwd ? normalizeFsPathForCompare(cwd, platform) : "";
    const out = [];
    for (const entry of managedSessions.values()) {
      if (sessionId && entry.sessionId !== sessionId) continue;
      if (resolvedCwdKey && normalizeFsPathForCompare(entry.cwd, platform) !== resolvedCwdKey) continue;
      out.push(summarizeManagedSession(entry));
    }
    return out;
  };

  const promptManagedSession = async (rawParams = {}) => {
    const sessionId = sanitizeIdentifier(rawParams.sessionId);
    if (!sessionId) {
      throw createHubError("sessionId is required", "EINVAL", { statusCode: 400 });
    }
    if (typeof rawParams.message !== "string") {
      throw createHubError("message must be a string", "EINVAL", { statusCode: 400 });
    }
    assertWriteLock(sessionId, rawParams);
    let entry = managedSessions.get(sessionId);
    if (!entry && rawParams.autoEnsure === true) {
      await ensureManagedSession(rawParams);
      entry = managedSessions.get(sessionId);
    }
    if (!entry) {
      throw createHubError(`Managed session not found: ${sessionId}`, "ESESSIONNOTFOUND", {
        statusCode: 404
      });
    }
    if (!isBackendAlive(entry)) {
      throw createHubError(`Managed session is not alive: ${sessionId}`, "ESESSIONDEAD", {
        statusCode: 409
      });
    }

    entry.sawTerminalInPrompt = false;
    entry.sawAgentEndInPrompt = false;
    if (!entry.isRunning) {
      entry.runStartedAtMs = Date.now();
    }
    const streamingBehavior =
      rawParams.streamingBehavior || (entry.isRunning ? "steer" : undefined);
    const promptResult = await entry.backend.prompt({
      message: rawParams.message,
      ...(Array.isArray(rawParams.images) && rawParams.images.length > 0
        ? { images: rawParams.images }
        : {}),
      ...(streamingBehavior ? { streamingBehavior } : {})
    });
    const disposition =
      typeof promptResult === "string"
        ? promptResult
        : String(promptResult?.disposition ?? "started");
    if (!entry.sawTerminalInPrompt && disposition !== "handled" && !entry.isRunning) {
      entry.isRunning = true;
      if (entry.status !== "stopped" && entry.status !== "exited") {
        entry.status = entry.pendingApprovals.size > 0 ? "waiting_approval" : "running";
      }
    }
    return {
      ok: true,
      accepted: true,
      sessionId,
      disposition,
      ...(promptResult && typeof promptResult === "object" && promptResult.stopReason
        ? { stopReason: promptResult.stopReason }
        : {}),
      session: summarizeManagedSession(entry)
    };
  };

  const requireManagedEntry = (rawSessionId, rawParams = {}) => {
    const sessionId = sanitizeIdentifier(rawSessionId);
    if (!sessionId) throw createHubError("sessionId is required", "EINVAL", { statusCode: 400 });
    assertWriteLock(sessionId, rawParams);
    const entry = managedSessions.get(sessionId);
    if (!entry) throw createHubError(`Managed session not found: ${sessionId}`, "ESESSIONNOTFOUND", { statusCode: 404 });
    return { sessionId, entry };
  };

  const abortManagedSession = async (rawParams = {}) => {
    const { sessionId, entry } = requireManagedEntry(rawParams.sessionId, rawParams);
    await entry.backend.abort?.();
    if (entry.isRunning) handleSessionEvent(entry, { sessionId, type: "status", isRunning: false });
    return { ok: true, sessionId, session: summarizeManagedSession(entry) };
  };

  const setManagedSessionMode = async (rawParams = {}) => {
    const { sessionId, entry } = requireManagedEntry(rawParams.sessionId, rawParams);
    const mode = normalizePermissionMode(rawParams.mode ?? rawParams.permissionMode, "", isSandboxed);
    if (!mode) throw createHubError("mode is required", "EINVAL", { statusCode: 400 });
    const modeResult = await entry.backend.setMode?.(mode);
    if (modeResult === false) {
      return {
        ok: false,
        sessionId,
        mode: entry.permissionMode,
        error: "Failed to switch permission mode on backend",
        session: summarizeManagedSession(entry)
      };
    }
    entry.permissionMode = mode;
    return { ok: true, sessionId, mode, session: summarizeManagedSession(entry) };
  };

  const setManagedSessionModel = async (rawParams = {}) => {
    const { sessionId, entry } = requireManagedEntry(rawParams.sessionId, rawParams);
    const provider = typeof rawParams.provider === "string" ? rawParams.provider.trim() : "";
    const modelId = typeof rawParams.modelId === "string" ? rawParams.modelId.trim() : "";
    if (!provider || !modelId) {
      throw createHubError("provider and modelId are required", "EINVAL", { statusCode: 400 });
    }
    if (typeof entry.backend?.setModel !== "function") {
      throw createHubError("Managed session backend does not support setModel", "ENOTSUP", {
        statusCode: 501
      });
    }
    const data = await entry.backend.setModel(provider, modelId);
    entry.model = { provider, modelId };
    entry.modelLabel = `${provider}/${modelId}`;
    return {
      ok: true,
      sessionId,
      model: entry.model,
      modelLabel: entry.modelLabel,
      ...(data !== undefined ? { data } : {}),
      session: summarizeManagedSession(entry)
    };
  };

  const setManagedSessionThinkingLevel = async (rawParams = {}) => {
    const { sessionId, entry } = requireManagedEntry(rawParams.sessionId, rawParams);
    const rawLevel = rawParams.level ?? rawParams.thinkingLevel;
    const level = typeof rawLevel === "string" ? rawLevel.trim() : "";
    if (!level) {
      throw createHubError("thinking level is required", "EINVAL", { statusCode: 400 });
    }
    if (typeof entry.backend?.setThinkingLevel !== "function") {
      throw createHubError(
        "Managed session backend does not support setThinkingLevel",
        "ENOTSUP",
        { statusCode: 501 }
      );
    }
    const prevThinkingLevel = entry.thinkingLevel;
    const applied = await entry.backend.setThinkingLevel(level);
    const actualLevel =
      (typeof applied === "string" && applied.trim()) ||
      (entry.thinkingLevel !== prevThinkingLevel ? entry.thinkingLevel : undefined) ||
      level;
    entry.thinkingLevel = actualLevel;
    return {
      ok: true,
      sessionId,
      thinkingLevel: actualLevel,
      session: summarizeManagedSession(entry)
    };
  };

  const compactManagedSession = async (rawParams = {}) => {
    const { sessionId, entry } = requireManagedEntry(rawParams.sessionId, rawParams);
    if (typeof entry.backend?.compact !== "function") {
      throw createHubError("Managed session backend does not support compact", "ENOTSUP", {
        statusCode: 501
      });
    }
    const customInstructions =
      typeof rawParams.customInstructions === "string" && rawParams.customInstructions.trim()
        ? rawParams.customInstructions.trim()
        : undefined;
    const data = await entry.backend.compact(customInstructions);
    return {
      ok: true,
      sessionId,
      ...(data !== undefined ? { data } : {}),
      session: summarizeManagedSession(entry)
    };
  };

  const stopManagedSession = async (rawParams = {}) => {
    const sessionId = sanitizeIdentifier(rawParams.sessionId);
    if (!sessionId) {
      throw createHubError("sessionId is required", "EINVAL", { statusCode: 400 });
    }
    assertWriteLock(sessionId, rawParams);
    const entry = managedSessions.get(sessionId);
    if (!entry) {
      return {
        ok: true,
        stopped: false,
        alreadyStopped: true,
        sessionId
      };
    }
    await stopManagedSessionEntry(entry, { forget: true });
    subscriberLock?.clearSessionLock(sessionId);
    storage.appendLog("info", "managed_session_stopped", { sessionId }, token);
    return {
      ok: true,
      stopped: true,
      sessionId
    };
  };

  const listManagedApprovals = (filter = {}) =>
    listManagedApprovalsFromRegistry({
      managedSessions,
      storage,
      token,
      ...filter
    });

  const resolveManagedApproval = async (rawParams = {}) =>
    await resolveManagedApprovalInRegistry({
      managedSessions,
      storage,
      token,
      handleSessionEvent,
      rawParams
    });

  const markDetachedForClients = (explicitlyDetachedIds, noActiveClients) => {
    for (const entry of managedSessions.values()) {
      if (explicitlyDetachedIds.has(entry.sessionId) || noActiveClients) {
        entry.detached = true;
      }
    }
  };

  const clearDetachedForAttach = (targetIds) => {
    for (const entry of managedSessions.values()) {
      if (!targetIds || targetIds.has(entry.sessionId)) {
        entry.detached = false;
      }
    }
  };

  return {
    stopAllManagedSessions,
    ensureManagedSession,
    listManagedSessions,
    promptManagedSession,
    abortManagedSession,
    setManagedSessionMode,
    setManagedSessionModel,
    setManagedSessionThinkingLevel,
    compactManagedSession,
    stopManagedSession,
    listManagedApprovals,
    resolveManagedApproval,
    markDetachedForClients,
    clearDetachedForAttach,
    getManagedSessionCount: () => managedSessions.size
  };
}
