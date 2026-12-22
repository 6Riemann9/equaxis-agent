import crypto from "node:crypto";
import path from "node:path";
import { ensureGitInfoExcludeRules } from "#protocol/equaxis-paths";
import { killProcessTree } from "#sandbox/process-tree";
import { createDefaultPiRpcSessionBackend } from "./pi-rpc-backend.mjs";
import { validateSafePiRpcSpawnArgs } from "./rpc-helpers.mjs";
import { createWarmStandbyPool } from "./warm-pool.mjs";
import {
  REPO_ROOT,
  createHubError,
  isPidAlive,
  normalizeFsPathForCompare,
  nowIso,
  pauseAsyncMs,
  sanitizeDiagnosticSummary,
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

const DANGEROUS_SPAWN_ENV_KEYS = new Set([
  "PATH", "PATHEXT", "NODE_OPTIONS", "LD_PRELOAD", "LD_LIBRARY_PATH", "ELECTRON_RUN_AS_NODE",
  "COMSPEC", "SHELL", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PI_CODING_AGENT_DIR",
  "TEMP", "TMP", "TMPDIR", "EQUAXIS_SANDBOXED", "EQUAXIS_SANDBOX_BACKEND",
  "EQUAXIS_HUB_TOKEN", "EQUAXIS_BRIDGE_TOKEN", "IFS",
  "PYTHONSTARTUP", "PYTHONPATH", "RUBYOPT", "PERL5OPT"
]);
const DANGEROUS_SPAWN_ENV_PREFIXES = ["DYLD_", "LD_", "BASH_FUNC_"];

/**
 * 过滤 Hub 拉起子进程时由外部参数注入的危险环境变量（防 DLL/LD_PRELOAD/NODE_OPTIONS/沙箱伪造等提权）。
 */
export function sanitizeSpawnEnv(rawEnv) {
  if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) return undefined;
  const out = {};
  for (const [key, val] of Object.entries(rawEnv)) {
    if (typeof key !== "string" || !key || key.includes("\0") || key.includes("=")) continue;
    if (typeof val !== "string" && val !== undefined) continue;
    if (typeof val === "string" && val.includes("\0")) continue;
    const upperKey = key.toUpperCase();
    if (DANGEROUS_SPAWN_ENV_KEYS.has(upperKey)) continue;
    if (DANGEROUS_SPAWN_ENV_PREFIXES.some((prefix) => upperKey.startsWith(prefix))) continue;
    out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const CRITICAL_UNSET_ENV_KEYS = new Set([
  ...DANGEROUS_SPAWN_ENV_KEYS,
  "SYSTEMROOT",
  "WINDIR",
  "HOMEDRIVE",
  "HOMEPATH",
  "USERDOMAIN",
  "EQUAXIS_DESKTOP_PERMISSION_MODE",
  "EQUAXIS_DESKTOP_EXECUTION_ENV"
]);

/**
 * 过滤外部传入的环境变量删除键列表（仅用于代理清除等安全场景，禁止删除 PATH/系统/沙箱关键键）。
 */
export function sanitizeUnsetEnvKeys(rawKeys) {
  if (!Array.isArray(rawKeys)) return undefined;
  const out = [];
  const seen = new Set();
  for (const key of rawKeys) {
    if (typeof key !== "string") continue;
    const trimmed = key.trim();
    if (!trimmed || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) continue;
    const upper = trimmed.toUpperCase();
    if (CRITICAL_UNSET_ENV_KEYS.has(upper)) continue;
    if (DANGEROUS_SPAWN_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    if (seen.has(upper)) continue;
    seen.add(upper);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * 校验并返回白名单化的子进程 `args`，非法参数直接抛 400 EINVAL。
 */
export function sanitizeSpawnArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return undefined;
  const safe = validateSafePiRpcSpawnArgs(rawArgs);
  return safe.length > 0 ? safe : undefined;
}

const DYNAMIC_RUNTIME_ENV_KEYS = new Set([
  "EQUAXIS_DESKTOP_PERMISSION_MODE",
  "EQUAXIS_DESKTOP_EXECUTION_ENV",
  "EQUAXIS_DESKTOP_SSH_HOST"
]);

function computeEnvFingerprint(sanitizedEnv) {
  const entries =
    sanitizedEnv && typeof sanitizedEnv === "object"
      ? Object.entries(sanitizedEnv)
          .filter(([k]) => !DYNAMIC_RUNTIME_ENV_KEYS.has(k.toUpperCase()))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, v === undefined ? null : v])
      : [];
  return crypto.createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function computeUnsetEnvFingerprint(sanitizedUnsetEnv) {
  const keys = Array.isArray(sanitizedUnsetEnv)
    ? [...new Set(sanitizedUnsetEnv.map((k) => k.toUpperCase()))].sort()
    : [];
  return crypto.createHash("sha256").update(JSON.stringify(keys)).digest("hex");
}

function computeArgsFingerprint(sanitizedArgs) {
  const list = Array.isArray(sanitizedArgs) ? sanitizedArgs : [];
  return crypto.createHash("sha256").update(JSON.stringify(list)).digest("hex");
}

/**
 * 将托管会话后端抛出的原始错误收敛为带安全状态码与脱敏摘要的可观测 Hub 错误。
 */
function wrapManagedSessionBackendError(error, defaultCode, defaultMessage, activeToken = "") {
  if (
    error &&
    typeof error === "object" &&
    ((typeof error.publicMessage === "string" && error.publicMessage.trim()) ||
      Number.isInteger(error.statusCode))
  ) {
    return error;
  }
  const rawMsg = error instanceof Error ? error.message : String(error ?? "");
  const summary = sanitizeDiagnosticSummary(rawMsg, { maxLength: 400, activeToken });
  const finalMsg = summary || defaultMessage;

  let mappedCode = defaultCode;
  let statusCode = 500;
  if (
    /No API key found for|No model selected|Authentication failed|Invalid API key|\b401\b|Unauthorized/i.test(
      rawMsg
    )
  ) {
    mappedCode = "EAUTHREQUIRED";
    statusCode = 400;
  } else if (/Unknown provider|Unknown model|Model not found/i.test(rawMsg)) {
    mappedCode = "EMODELFAILED";
    statusCode = 400;
  } else if (/context length|maximum context|too many tokens|prompt is too long/i.test(rawMsg)) {
    mappedCode = "ECONTEXTLENGTH";
    statusCode = 400;
  } else if (/\b429\b|rate[\s_-]?limit|quota exceeded|insufficient[\s_-]?quota/i.test(rawMsg)) {
    mappedCode = "ERATELIMIT";
    statusCode = 429;
  } else if (/already processing|specify streamingBehavior/i.test(rawMsg)) {
    mappedCode = "EBUSY";
    statusCode = 409;
  } else if (/timed?\s*out/i.test(rawMsg)) {
    mappedCode = "ETIMEOUT";
    statusCode = 504;
  } else if (/(?:Pi|Equaxis|Agent)?\s*RPC process exited|code=\d+/i.test(rawMsg)) {
    mappedCode = "ERPCEXIT";
    statusCode = 500;
  } else if (/ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed|connect ECONN/i.test(rawMsg)) {
    mappedCode = "EUPSTREAMUNREACHABLE";
    statusCode = 502;
  } else if (/\b(?:ENOENT|EACCES|EPERM)\b/i.test(rawMsg)) {
    mappedCode = "EFSERROR";
    statusCode = /\b(?:EACCES|EPERM)\b/i.test(rawMsg) ? 403 : 400;
  }

  return createHubError(finalMsg, mappedCode, {
    statusCode,
    publicMessage: finalMsg
  });
}

async function invokeBackendCall(fn, defaultCode, defaultMessage, activeToken = "") {
  try {
    return await fn();
  } catch (error) {
    throw wrapManagedSessionBackendError(error, defaultCode, defaultMessage, activeToken);
  }
}

function resolveSessionTraceContext(rawParams = {}) {
  if (!rawParams || typeof rawParams !== "object") return undefined;
  const clean = (val) => (typeof val === "string" && val.trim() ? val.trim() : undefined);
  const tc =
    rawParams.traceContext && typeof rawParams.traceContext === "object" && !Array.isArray(rawParams.traceContext)
      ? rawParams.traceContext
      : {};
  const traceId = clean(tc.traceId) ?? clean(rawParams.traceId) ?? clean(rawParams.env?.EQUAXIS_TRACE_ID);
  const parentSpanId =
    clean(tc.parentSpanId) ??
    clean(tc.spanId) ??
    clean(rawParams.parentSpanId) ??
    clean(rawParams.env?.EQUAXIS_PARENT_SPAN_ID);
  if (!traceId && !parentSpanId) return undefined;
  return {
    ...(traceId ? { traceId } : {}),
    ...(parentSpanId ? { parentSpanId } : {})
  };
}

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

  // 单机预热池：仅由外部显式预热激活，命中后自动异步补热，默认零副作用
  const warmPool = createWarmStandbyPool({
    platform,
    onLog: (level, event, details) => storage.appendLog(level, event, details, token),
    createBackend: (warmCtx) => {
      if (sessionBackendFactory) {
        return sessionBackendFactory({
          ...warmCtx,
          cliPath: cliPathOverride,
          isSandboxed
        });
      }
      return createDefaultPiRpcSessionBackend({
        cliPath: cliPathOverride,
        platform,
        spawnImpl,
        isSandboxed,
        activeToken: token,
        onChildPid: (pid) => {
          warmCtx.onChildPid?.(pid);
          trackedChildPids.add(pid);
        }
      });
    }
  });

  const assertWriteLock = (sessionId, rawParams = {}) => {
    if (!subscriberLock) return;
    subscriberLock.assertWriteAllowed(sessionId, rawParams?.clientId, {
      expectedLockEpoch: rawParams?.expectedLockEpoch ?? rawParams?.lockEpoch
    });
  };

  const listEntryApprovalRules = (entry) => {
    if (typeof entry?.backend?.listSessionApprovalRules !== "function") return [];
    try {
      const list = entry.backend.listSessionApprovalRules();
      return Array.isArray(list) ? list.map((rule) => scrubValueSecrets(rule, token)) : [];
    } catch {
      return [];
    }
  };

  const summarizeManagedSession = (entry) => {
    syncSessionPendingApprovals(entry, storage, token);
    const pendingApprovals = [...entry.pendingApprovals.values()].map((item) => ({
      ...scrubValueSecrets(item, token),
      sessionId: entry.sessionId,
      cwd: entry.cwd
    }));
    const sessionApprovalRules = listEntryApprovalRules(entry);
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
      sessionApprovalRules,
      detached: Boolean(entry.detached),
      permissionMode: entry.permissionMode,
      executionEnv: entry.executionEnv,
      ...(entry.sshHost ? { sshHost: entry.sshHost } : {}),
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.modelLabel ? { modelLabel: entry.modelLabel } : {}),
      ...(entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : {}),
      ...(entry.traceId ? { traceId: entry.traceId } : {}),
      ...(entry.parentSpanId ? { parentSpanId: entry.parentSpanId } : {}),
      pid: entry.pid ?? null,
      ...(entry.error ? { error: scrubValueSecrets(entry.error, token) } : {})
    };
  };

  const handleSessionEvent = (entry, rawEvent) => {
    if (!rawEvent || typeof rawEvent !== "object") return;
    const ev = {
      ...rawEvent,
      sessionId: entry.sessionId,
      ...(rawEvent.approval && typeof rawEvent.approval === "object"
        ? { approval: { ...rawEvent.approval, sessionId: entry.sessionId } }
        : {})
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
    // 推送明确的退出终态事件，确保订阅轮询端立即感知后端退出并触发重建，不滞留在僵尸 alive=true 状态
    const exitRec = eventBuffer.push({
      sessionId: entry.sessionId,
      type: "session_exit",
      status: entry.status,
      code: info && typeof info.code === "number" ? info.code : null,
      signal: info && typeof info.signal === "string" ? info.signal : null
    });
    entry.lastCursor = exitRec.cursor;
    if (!entry.exitNotified) {
      entry.exitNotified = true;
      onSessionExit?.(entry.sessionId, info);
    }
  };

  const stopManagedSessionEntry = async (entry, { forget = true } = {}) => {
    if (!entry) return false;
    entry.stopping = true;
    syncSessionPendingApprovals(entry, storage, token);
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
    for (const [aid] of entry.pendingApprovals.entries()) {
      entry.pendingApprovals.delete(aid);
      const resRec = eventBuffer.push({
        sessionId: entry.sessionId,
        type: "approval_resolved",
        id: aid,
        decision: "deny",
        outcome: "cancelled",
        reason: "Managed session stopped"
      });
      entry.lastCursor = resRec.cursor;
    }

    if (forget) {
      managedSessions.delete(entry.sessionId);
      runtimeState.detachedSessions = runtimeState.detachedSessions.filter(
        (item) => item?.sessionId !== entry.sessionId
      );
    }
    if (!entry.exitNotified) {
      entry.exitNotified = true;
      onSessionExit?.(entry.sessionId, { reason: "stopped" });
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
    await warmPool.dispose();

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
    const sanitizedArgs = sanitizeSpawnArgs(rawParams.args);
    const sanitizedUnsetEnv = sanitizeUnsetEnvKeys(rawParams.unsetEnv);
    const sanitizedEnv = sanitizeSpawnEnv(rawParams.env);
    const requestedEnvFingerprint = computeEnvFingerprint(sanitizedEnv);
    const requestedUnsetEnvFingerprint = computeUnsetEnvFingerprint(sanitizedUnsetEnv);
    const requestedArgsFingerprint = computeArgsFingerprint(sanitizedArgs);
    const hasExplicitEnvInput = rawParams.env !== undefined || rawParams.unsetEnv !== undefined;
    assertWriteLock(sessionId, rawParams);

    while (startingSessions.has(sessionId)) {
      await startingSessions.get(sessionId).catch(() => null);
    }
    assertWriteLock(sessionId, rawParams);

    const runEnsure = async () => {
      const existing = managedSessions.get(sessionId);
      const reqTrace = resolveSessionTraceContext(rawParams);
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
      const requestedSessionFile =
        typeof rawParams.sessionFile === "string" && rawParams.sessionFile.trim()
          ? path.resolve(rawParams.sessionFile.trim())
          : undefined;
      const existingSessionFile =
        (typeof existing?.sessionFile === "string" && existing.sessionFile.trim()) ||
        (typeof existing?.backend?.getSessionFile === "function"
          ? existing.backend.getSessionFile()
          : "") ||
        "";
      const sessionFileMatches =
        !requestedSessionFile ||
        (Boolean(existingSessionFile) &&
          normalizeFsPathForCompare(existingSessionFile, platform) ===
            normalizeFsPathForCompare(requestedSessionFile, platform));

      const envMatches =
        !hasExplicitEnvInput ||
        (existing?.envFingerprint === requestedEnvFingerprint &&
          existing?.unsetEnvFingerprint === requestedUnsetEnvFingerprint);
      const argsMatches =
        rawParams.args === undefined || existing?.argsFingerprint === requestedArgsFingerprint;

      const canReuse =
        existing &&
        isBackendAlive(existing) &&
        normalizeFsPathForCompare(existing.cwd, platform) === normalizeFsPathForCompare(requestedCwd, platform) &&
        existing.executionEnv === executionEnv &&
        (existing.sshHost ?? undefined) === effectiveSshHost &&
        sessionFileMatches &&
        envMatches &&
        argsMatches;

      if (canReuse) {
        existing.detached = false;
        if (reqTrace?.traceId) existing.traceId = reqTrace.traceId;
        if (reqTrace?.parentSpanId) existing.parentSpanId = reqTrace.parentSpanId;
        if (!existing.sessionFile && typeof existingSessionFile === "string" && existingSessionFile.trim()) {
          existing.sessionFile = existingSessionFile.trim();
        }
        if (rawParams.permissionMode && permissionMode !== existing.permissionMode) {
          const modeResult = await invokeBackendCall(
            () => existing.backend.setMode?.(permissionMode),
            "EMODEFAILED",
            "Failed to switch managed session permission mode",
            token
          );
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
            await invokeBackendCall(
              () => existing.backend.setModel(nextProvider, nextModelId),
              "EMODELFAILED",
              "Failed to switch managed session model",
              token
            );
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
            const appliedLevel = await invokeBackendCall(
              () => existing.backend.setThinkingLevel(nextThinkingLevel),
              "ETHINKINGFAILED",
              "Failed to update managed session thinking level",
              token
            );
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
          startCursor: existing.startCursor,
          latestCursor: eventBuffer.getLatestCursor()
        };
      }

      if (existing) {
        await stopManagedSessionEntry(existing, { forget: true });
      }

      const sessionFile = requestedSessionFile;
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

      try {
        ensureGitInfoExcludeRules(requestedCwd, { ownPackageRoot: REPO_ROOT });
      } catch (err) {
        storage.appendLog(
          "warn",
          "git_info_exclude_failed",
          {
            sessionId,
            error: err instanceof Error ? err.message : String(err)
          },
          token
        );
      }
      const startCursor = eventBuffer.getLatestCursor();
      const entry = {
        sessionId,
        cwd: requestedCwd,
        sessionFile,
        permissionMode,
        executionEnv,
        sshHost: effectiveSshHost,
        envFingerprint: requestedEnvFingerprint,
        unsetEnvFingerprint: requestedUnsetEnvFingerprint,
        argsFingerprint: requestedArgsFingerprint,
        model,
        modelLabel: model ? `${model.provider}/${model.modelId}` : undefined,
        thinkingLevel,
        ...(reqTrace?.traceId ? { traceId: reqTrace.traceId } : {}),
        ...(reqTrace?.parentSpanId ? { parentSpanId: reqTrace.parentSpanId } : {}),
        startedAt: nowIso(),
        startedAtMs: Date.now(),
        runStartedAtMs: null,
        lastRunElapsedMs: 0,
        status: "idle",
        isRunning: false,
        detached: false,
        stopping: false,
        exitNotified: false,
        startCursor,
        lastCursor: startCursor,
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
        ...(reqTrace ? { traceContext: reqTrace } : {}),
        cliPath: cliPathOverride,
        isSandboxed
      };

      const claimedWarm = warmPool.claim({
        sessionId,
        cwd: requestedCwd,
        executionEnv,
        sshHost: effectiveSshHost,
        sessionFile,
        args: sanitizedArgs,
        env: sanitizedEnv,
        unsetEnv: sanitizedUnsetEnv,
        permissionMode,
        model,
        thinkingLevel
      });

      let warmHit = false;
      if (claimedWarm) {
        warmHit = true;
        entry.backend = claimedWarm.backend;
        const warmSessionFile = claimedWarm.backend?.getSessionFile?.();
        if (typeof warmSessionFile === "string" && warmSessionFile.trim()) {
          entry.sessionFile = warmSessionFile.trim();
        }
        if (claimedWarm.pid) {
          entry.pid = claimedWarm.pid;
          trackedChildPids.add(claimedWarm.pid);
        }
        entry.unsubscribeEvent =
          claimedWarm.backend.onEvent?.((ev) => handleSessionEvent(entry, ev)) ?? null;
        entry.unsubscribeExit =
          claimedWarm.backend.onExit?.((info) => handleSessionExit(entry, info)) ?? null;

        try {
          if (typeof claimedWarm.backend.setSessionId === "function") {
            await Promise.resolve(claimedWarm.backend.setSessionId(sessionId));
          } else if (typeof claimedWarm.backend.rebindSessionId === "function") {
            await Promise.resolve(claimedWarm.backend.rebindSessionId(sessionId));
          }
          if (reqTrace?.traceId && typeof claimedWarm.backend.setTraceContext === "function") {
            await Promise.resolve(claimedWarm.backend.setTraceContext(reqTrace)).catch((err) => {
              console.warn(
                "[hub-daemon] warm session traceContext sync warning:",
                err instanceof Error ? err.message : String(err)
              );
            });
          }
          // 无论调用方是否省略 permissionMode，只要目标模式与预热槽位不一致就必须强制同步，杜绝槽位权限越级
          if (permissionMode !== claimedWarm.permissionMode) {
            if (typeof claimedWarm.backend.setMode !== "function") {
              throw createHubError(
                "Warm session backend does not support setMode",
                "EMODEFAILED",
                { statusCode: 500 }
              );
            }
            const modeResult = await invokeBackendCall(
              () => claimedWarm.backend.setMode(permissionMode),
              "EMODEFAILED",
              "Failed to sync permission mode on warm session",
              token
            );
            if (modeResult === false) {
              throw createHubError(
                "Failed to sync permission mode on warm session",
                "EMODEFAILED",
                { statusCode: 500 }
              );
            }
            entry.permissionMode = permissionMode;
          }
          if (
            model?.provider &&
            model?.modelId &&
            (claimedWarm.model?.provider !== model.provider || claimedWarm.model?.modelId !== model.modelId)
          ) {
            await invokeBackendCall(
              () => claimedWarm.backend.setModel?.(model.provider, model.modelId),
              "EMODELFAILED",
              "Failed to switch model on warm session",
              token
            );
          }
          if (thinkingLevel && claimedWarm.thinkingLevel !== thinkingLevel) {
            await invokeBackendCall(
              () => claimedWarm.backend.setThinkingLevel?.(thinkingLevel),
              "ETHINKINGFAILED",
              "Failed to switch thinking level on warm session",
              token
            );
          }
        } catch (err) {
          entry.unsubscribeEvent?.();
          entry.unsubscribeExit?.();
          await Promise.resolve(claimedWarm.backend?.stop?.()).catch(() => null);
          const failedPid = entry.pid ?? extractBackendPid(claimedWarm.backend);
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
      } else {
        const backend = sessionBackendFactory
          ? await invokeBackendCall(
              () => sessionBackendFactory(context),
              "EBACKENDSTART",
              "Failed to start managed session backend",
              token
            )
          : createDefaultPiRpcSessionBackend({
              cliPath: cliPathOverride,
              platform,
              spawnImpl,
              isSandboxed,
              activeToken: token,
              onChildPid: (pid) => {
                entry.pid = pid;
                trackedChildPids.add(pid);
              }
            });

        entry.backend = backend;
        entry.unsubscribeEvent = backend.onEvent?.((ev) => handleSessionEvent(entry, ev)) ?? null;
        entry.unsubscribeExit = backend.onExit?.((info) => handleSessionExit(entry, info)) ?? null;

        const startEnv = reqTrace
          ? {
              ...(sanitizedEnv ?? {}),
              ...(reqTrace.traceId && !sanitizedEnv?.EQUAXIS_TRACE_ID ? { EQUAXIS_TRACE_ID: reqTrace.traceId } : {}),
              ...(reqTrace.parentSpanId && !sanitizedEnv?.EQUAXIS_PARENT_SPAN_ID
                ? { EQUAXIS_PARENT_SPAN_ID: reqTrace.parentSpanId }
                : {})
            }
          : sanitizedEnv;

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
            env: startEnv,
            ...(reqTrace ? { traceContext: reqTrace } : {}),
            ...(sanitizedUnsetEnv ? { unsetEnv: sanitizedUnsetEnv } : {}),
            ...(sanitizedArgs ? { args: sanitizedArgs } : {})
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
          throw wrapManagedSessionBackendError(
            err,
            "EBACKENDSTART",
            "Failed to start managed session backend",
            token
          );
        }

        const startedSessionFile = backend.getSessionFile?.();
        if (typeof startedSessionFile === "string" && startedSessionFile.trim()) {
          entry.sessionFile = startedSessionFile.trim();
        }
      }

      const pid = entry.pid ?? extractBackendPid(entry.backend);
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
          permissionMode,
          warmHit,
          ...(entry.traceId ? { traceId: entry.traceId } : {}),
          ...(entry.parentSpanId ? { parentSpanId: entry.parentSpanId } : {})
        },
        token
      );

      return {
        ok: true,
        reused: false,
        created: true,
        warmHit,
        session: summarizeManagedSession(entry),
        startCursor,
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
    const promptTrace = resolveSessionTraceContext(rawParams);
    if (promptTrace?.traceId) entry.traceId = promptTrace.traceId;
    if (promptTrace?.parentSpanId) entry.parentSpanId = promptTrace.parentSpanId;

    const streamingBehavior =
      rawParams.streamingBehavior || (entry.isRunning ? "steer" : undefined);
    const promptResult = await invokeBackendCall(
      () =>
        entry.backend.prompt({
          message: rawParams.message,
          ...(Array.isArray(rawParams.images) && rawParams.images.length > 0
            ? { images: rawParams.images }
            : {}),
          ...(streamingBehavior ? { streamingBehavior } : {}),
          ...(promptTrace ? { traceContext: promptTrace } : {})
        }),
      "EPROMPTFAILED",
      "Managed session prompt failed",
      token
    );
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
    await invokeBackendCall(
      () => entry.backend.abort?.(),
      "EABORTFAILED",
      "Failed to abort managed session",
      token
    );
    if (entry.isRunning) handleSessionEvent(entry, { sessionId, type: "status", isRunning: false });
    return { ok: true, sessionId, session: summarizeManagedSession(entry) };
  };

  const setManagedSessionMode = async (rawParams = {}) => {
    const { sessionId, entry } = requireManagedEntry(rawParams.sessionId, rawParams);
    const mode = normalizePermissionMode(rawParams.mode ?? rawParams.permissionMode, "", isSandboxed);
    if (!mode) throw createHubError("mode is required", "EINVAL", { statusCode: 400 });
    const modeResult = await invokeBackendCall(
      () => entry.backend.setMode?.(mode),
      "EMODEFAILED",
      "Failed to switch managed session permission mode",
      token
    );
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
    const data = await invokeBackendCall(
      () => entry.backend.setModel(provider, modelId),
      "EMODELFAILED",
      "Failed to switch managed session model",
      token
    );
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
    const applied = await invokeBackendCall(
      () => entry.backend.setThinkingLevel(level),
      "ETHINKINGFAILED",
      "Failed to update managed session thinking level",
      token
    );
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
    const data = await invokeBackendCall(
      () => entry.backend.compact(customInstructions),
      "ECOMPACTFAILED",
      "Failed to compact managed session",
      token
    );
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
      assertWriteLock,
      rawParams
    });

  const listManagedApprovalRules = ({ sessionId = "", cwd = "" } = {}) => {
    const cleanSessionId = sanitizeIdentifier(sessionId);
    const resolvedCwdKey = cwd ? normalizeFsPathForCompare(cwd, platform) : "";
    const rules = [];
    for (const entry of managedSessions.values()) {
      if (cleanSessionId && entry.sessionId !== cleanSessionId) continue;
      if (resolvedCwdKey && normalizeFsPathForCompare(entry.cwd, platform) !== resolvedCwdKey) {
        continue;
      }
      rules.push(...listEntryApprovalRules(entry));
    }
    return rules;
  };

  const revokeManagedApprovalRule = async (rawParams = {}) => {
    const targetSessionId = sanitizeIdentifier(rawParams.sessionId);
    const filterCwdKey =
      !targetSessionId && typeof rawParams.cwd === "string" && rawParams.cwd.trim()
        ? normalizeFsPathForCompare(rawParams.cwd, platform)
        : "";
    // 兼容 Desktop/UI/CLI 传入的 id、idOrSignature、ruleId、signature 四种规则标识字段
    const hasExplicitRuleKey =
      rawParams.idOrSignature !== undefined ||
      rawParams.ruleId !== undefined ||
      rawParams.id !== undefined ||
      rawParams.signature !== undefined;
    const rawRuleKey =
      rawParams.idOrSignature ?? rawParams.ruleId ?? rawParams.id ?? rawParams.signature;
    const idOrSignature = typeof rawRuleKey === "string" ? rawRuleKey.trim() : undefined;
    if (hasExplicitRuleKey && !idOrSignature) {
      throw createHubError("Invalid rule identifier for /approvals/rules/revoke", "EINVAL", {
        statusCode: 400
      });
    }
    if (targetSessionId) {
      assertWriteLock(targetSessionId, rawParams);
    }
    const candidates = targetSessionId
      ? [managedSessions.get(targetSessionId)].filter(Boolean)
      : [...managedSessions.values()].filter(
          (entry) => !filterCwdKey || normalizeFsPathForCompare(entry.cwd, platform) === filterCwdKey
        );
    if (candidates.length === 0) {
      return { ok: true, removed: 0, rules: [] };
    }

    let removed = 0;
    const unsupported = [];
    let blockedLockErr = null;
    for (const entry of candidates) {
      if (!targetSessionId) {
        try {
          assertWriteLock(entry.sessionId, rawParams);
        } catch (err) {
          blockedLockErr = blockedLockErr ?? err;
          continue;
        }
      }
      if (typeof entry.backend?.revokeSessionApprovalRule !== "function") {
        unsupported.push(entry.sessionId);
        continue;
      }
      const count = await invokeBackendCall(
        () => entry.backend.revokeSessionApprovalRule(idOrSignature),
        "EAPPROVALFAILED",
        "Failed to revoke managed session approval rule",
        token
      );
      if (typeof count === "number" && Number.isFinite(count) && count > 0) {
        removed += count;
      }
    }
    if (blockedLockErr && removed === 0 && unsupported.length === 0) {
      throw blockedLockErr;
    }
    if (unsupported.length > 0 && targetSessionId) {
      throw createHubError(
        `Managed session backend does not support revoking approval rules (${unsupported.join(", ")})`,
        "ENOTSUP",
        { statusCode: 501 }
      );
    }
    const rules = listManagedApprovalRules({
      sessionId: targetSessionId,
      cwd: typeof rawParams.cwd === "string" ? rawParams.cwd : ""
    });
    return {
      ok: unsupported.length === 0,
      removed,
      rules
    };
  };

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
    listManagedApprovalRules,
    revokeManagedApprovalRule,
    markDetachedForClients,
    clearDetachedForAttach,
    prewarmSession: async (opts = {}) => {
      if (typeof opts?.cwd !== "string" || !opts.cwd.trim()) {
        throw createHubError("cwd must be a non-empty string", "EINVAL", {
          statusCode: 400,
          publicMessage: "cwd must be a non-empty string"
        });
      }
      const executionEnv = normalizeExecutionEnv(opts.executionEnv, "local");
      const permissionMode = normalizePermissionMode(opts.permissionMode, "default", isSandboxed);
      return await warmPool.prewarm({
        ...opts,
        cwd: opts.cwd.trim(),
        executionEnv,
        permissionMode
      });
    },
    getWarmPoolStatus: () => warmPool.status(),
    getManagedSessionCount: () => managedSessions.size
  };
}
