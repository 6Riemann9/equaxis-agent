import { readSchedules } from "../scheduled-tasks-store.mjs";
import { startDigestLoop } from "../personal/digest-runner.mjs";
import {
  PERSONAL_GET_ROUTES,
  PERSONAL_POST_ROUTES,
  createHubChannelRuntime
} from "./channel-runtime.mjs";
import { startReminderLoop } from "./reminder-dispatcher.mjs";
import { startScheduleLoop } from "./schedule-loop.mjs";
import { startWatcherLoop } from "./watcher-pool.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createManagedEventBuffer } from "./event-buffer.mjs";
import {
  buildHubUrl,
  normalizeClientInfo,
  normalizeDetachedSession,
  parseUrlSafe,
  readJsonBody,
  safeHubHttpErrorMessage,
  sendJsonResponse
} from "./http-utils.mjs";
import { createManagedSessionRegistry } from "./managed-sessions.mjs";
import { createSessionSubscriberLockManager, resolveRequestClientId } from "./subscriber-lock.mjs";
import { ALL_SWARM_ROUTES, SWARM_GET_ROUTES, SWARM_POST_ROUTES, createSwarmRoutes } from "./swarm-routes.mjs";
import { DEFAULT_MAX_SYNC_BUNDLE_BYTES, readHubSyncBundle, writeHubSyncBundle } from "../sync-vault.mjs";
import {
  DEFAULT_HUB_PORT,
  MAX_CONTROL_BODY_BYTES,
  MAX_PROMPT_BODY_BYTES,
  VALID_PERMISSION_MODES,
  atomicWriteText,
  createHubError,
  detectContainerEnvironment,
  isLoopbackHost,
  nowIso,
  readPidFile,
  runWithFsRetry,
  sanitizeIdentifier,
  scrubValueSecrets,
  timingSafeTokenEqual,
  validateLoopbackRequestHeaders,
  validateNonLoopbackRequestHeaders
} from "./security-utils.mjs";

const MAX_EVENTS_QUERY_LIMIT = 1000;

function readTrimmedHeader(headers, key) {
  const raw = headers?.[key];
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (Array.isArray(raw) && typeof raw[0] === "string" && raw[0].trim()) return raw[0].trim();
  return undefined;
}

function extractRequestTraceContext(headers, body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const tc = b.traceContext && typeof b.traceContext === "object" && !Array.isArray(b.traceContext) ? b.traceContext : {};
  const traceId =
    readTrimmedHeader(headers, "x-equaxis-trace-id") ||
    (typeof tc.traceId === "string" && tc.traceId.trim()) ||
    (typeof b.traceId === "string" && b.traceId.trim()) ||
    undefined;
  const parentSpanId =
    readTrimmedHeader(headers, "x-equaxis-parent-span-id") ||
    (typeof tc.parentSpanId === "string" && tc.parentSpanId.trim()) ||
    (typeof tc.spanId === "string" && tc.spanId.trim()) ||
    (typeof b.parentSpanId === "string" && b.parentSpanId.trim()) ||
    undefined;
  if (!traceId && !parentSpanId) return undefined;
  return {
    ...(traceId ? { traceId } : {}),
    ...(parentSpanId ? { parentSpanId } : {})
  };
}

const KNOWN_ROUTES = new Set([
  "/status",
  "/attach",
  "/detach",
  "/stop",
  "/sessions",
  "/sessions/ensure",
  "/sessions/prompt",
  "/sessions/abort",
  "/sessions/mode",
  "/sessions/model",
  "/sessions/thinking",
  "/sessions/compact",
  "/sessions/stop",
  "/sessions/events",
  "/sessions/subscribers",
  "/sessions/subscribe",
  "/sessions/unsubscribe",
  "/sessions/lock/claim",
  "/sessions/lock/release",
  "/sessions/lock/handover",
  "/sync/bundle",
  "/events",
  "/approvals",
  "/approvals/resolve",
  "/approvals/rules",
  "/approvals/rules/revoke",
  "/schedules",
  "/warm-pool/status",
  "/warm-pool/prewarm",
  ...PERSONAL_GET_ROUTES,
  ...PERSONAL_POST_ROUTES,
  ...ALL_SWARM_ROUTES
]);

/**
 * 在当前进程启动并运行 Hub HTTP 控制面（供 `inProcess: true`、`--foreground` 或 detached 子进程使用）。
 */
export async function startHubControlPlane(
  {
    files,
    effectiveHost,
    allowNonLoopback = false,
    containerBridge = false,
    allowedOrigins,
    allowDevOrigin = false,
    parsedPort,
    version,
    maxEventBufferSize,
    maxSyncBundleBytes: rawMaxSyncBundleBytes,
    cliPathOverride,
    platform,
    spawnImpl,
    sessionBackendFactory,
    personalHomeDir,
    channelAdapterFactories,
    enablePersonalLoops = false,
    isSandboxed,
    storage,
    getOwnedServer,
    setOwnedServer
  },
  { launchToken = null, handleSignals = false } = {}
) {
  if (getOwnedServer()) {
    throw createHubError(
      "This manager instance already owns a running Hub server",
      "EALREADYRUNNING",
      { pid: process.pid }
    );
  }
  if (containerBridge) {
    if (!detectContainerEnvironment({ platform }) && !allowNonLoopback) {
      throw createHubError(
        "containerBridge is only permitted inside a verified container environment unless allowNonLoopback is true",
        "EFORBIDDENHOST"
      );
    }
  } else if (!isLoopbackHost(effectiveHost) && !allowNonLoopback) {
    throw createHubError(
      `Refusing non-loopback hub control plane host "${effectiveHost}" without allowNonLoopback`,
      "EFORBIDDENHOST"
    );
  }
  const effectiveAllowDevOrigin =
    allowDevOrigin === true || process.env.EQUAXIS_ALLOW_DEV_ORIGIN === "1";

  const daemonLockToken = crypto.randomUUID();
  if (launchToken) {
    storage.handoffLockToCurrentProcess(launchToken, daemonLockToken, parsedPort);
  } else {
    storage.acquireLock({ mode: "running", lockToken: daemonLockToken, port: parsedPort });
  }

  const token = storage.ensureToken();
  const priorState = storage.readStateSafe();
  const startedAt = nowIso();
  const startedMs = Date.now();

  const runtimeState = {
    pid: process.pid,
    host: effectiveHost,
    port: parsedPort,
    status: "running",
    startedAt,
    updatedAt: startedAt,
    activeClients: [],
    detachedSessions: Array.isArray(priorState?.detachedSessions)
      ? priorState.detachedSessions
          .map((s) => normalizeDetachedSession(s, s?.clientId ?? "restored", token))
          .filter(Boolean)
      : [],
    version
  };

  let boundPort = parsedPort;
  let stopping = false;
  let stopPromise = null;

  const eventBuffer = createManagedEventBuffer(maxEventBufferSize, () => token);
  const subscriberLock = createSessionSubscriberLockManager({ eventBuffer, token });
  const syncBundleFile =
    files.syncBundleFile ?? path.join(path.dirname(files.stateFile), "sync-bundle.json");
  const maxSyncBundleBytes =
    Number.isInteger(rawMaxSyncBundleBytes) && rawMaxSyncBundleBytes > 0
      ? rawMaxSyncBundleBytes
      : DEFAULT_MAX_SYNC_BUNDLE_BYTES;
  let swarmRoutes = null;
  let channelRuntime = null;
  const sessions = createManagedSessionRegistry({
    platform,
    cliPathOverride,
    spawnImpl,
    sessionBackendFactory,
    isSandboxed,
    eventBuffer,
    runtimeState,
    storage,
    token,
    subscriberLock,
    onSessionEvent: (ev) => {
      swarmRoutes?.onSessionEvent(ev);
      channelRuntime?.onSessionEvent(ev);
    },
    onSessionExit: (sessionId, info) => swarmRoutes?.onSessionExit(sessionId, info)
  });
  swarmRoutes = createSwarmRoutes({
    sessions,
    eventBuffer,
    stateDir: path.dirname(files.pidFile),
    token
  });
  channelRuntime = createHubChannelRuntime({
    homeDir: personalHomeDir,
    sessions,
    storage,
    token,
    adapterFactories: channelAdapterFactories
  });

  const persistState = () => {
    runtimeState.port = boundPort;
    runtimeState.updatedAt = nowIso();
    storage.writeStateFile(runtimeState);
  };

  const buildPublicHealth = () => {
    const list = sessions.listManagedSessions();
    return {
      ok: true,
      status: runtimeState.status,
      service: "equaxis-hub",
      version: runtimeState.version,
      pid: runtimeState.pid,
      host: runtimeState.host,
      port: boundPort,
      startedAt: runtimeState.startedAt,
      uptimeMs: Math.max(0, Date.now() - startedMs),
      activeClientCount: runtimeState.activeClients.length,
      detachedSessionCount: runtimeState.detachedSessions.length,
      managedSessionCount: list.length,
      runningSessionCount: list.filter((s) => s.isRunning).length,
      pendingApprovalCount: list.reduce((sum, s) => sum + s.pendingApprovalCount, 0),
      supportedPermissionModes: [...VALID_PERMISSION_MODES]
    };
  };

  const buildFullStatus = () => ({
    ok: true,
    running: !stopping && runtimeState.status === "running",
    pid: runtimeState.pid,
    host: runtimeState.host,
    port: boundPort,
    url: buildHubUrl(runtimeState.host, boundPort),
    startedAt: runtimeState.startedAt,
    updatedAt: runtimeState.updatedAt,
    uptimeMs: Math.max(0, Date.now() - startedMs),
    activeClients: runtimeState.activeClients,
    detachedSessions: runtimeState.detachedSessions,
    managedSessions: sessions.listManagedSessions(),
    warmPool: sessions.getWarmPoolStatus(),
    latestCursor: eventBuffer.getLatestCursor(),
    version: runtimeState.version,
    supportedPermissionModes: [...VALID_PERMISSION_MODES]
  });

  const applyAttach = (rawClientInfo = {}) => {
    const client = normalizeClientInfo(rawClientInfo, token);
    const idx = runtimeState.activeClients.findIndex((c) => c.clientId === client.clientId);
    if (idx >= 0) {
      runtimeState.activeClients[idx] = {
        ...runtimeState.activeClients[idx],
        ...client,
        attachedAt: runtimeState.activeClients[idx].attachedAt
      };
    } else {
      runtimeState.activeClients.push(client);
    }

    const claimDetached =
      rawClientInfo?.claimDetached === true || rawClientInfo?.claimSessions === true;
    const restoredSessions = runtimeState.detachedSessions.map((item) => ({ ...item }));
    if (claimDetached && restoredSessions.length > 0) {
      runtimeState.detachedSessions = [];
    }
    const targetIds = Array.isArray(rawClientInfo?.sessionIds)
      ? new Set(rawClientInfo.sessionIds.map((id) => sanitizeIdentifier(id)).filter(Boolean))
      : null;
    sessions.clearDetachedForAttach(targetIds);
    persistState();
    storage.appendLog(
      "info",
      "client_attached",
      {
        clientId: client.clientId,
        clientType: client.clientType,
        activeClients: runtimeState.activeClients.length,
        restoredSessions: restoredSessions.length
      },
      token
    );

    return {
      ok: true,
      client,
      activeClients: runtimeState.activeClients,
      detachedSessions: runtimeState.detachedSessions,
      restoredSessions,
      managedSessions: sessions.listManagedSessions(),
      latestCursor: eventBuffer.getLatestCursor(),
      state: buildFullStatus()
    };
  };

  const applyDetach = (clientIdRaw, sessionsRaw = []) => {
    const clientId = sanitizeIdentifier(clientIdRaw);
    if (!clientId) {
      throw createHubError("detach requires a non-empty clientId", "EINVAL");
    }
    runtimeState.activeClients = runtimeState.activeClients.filter((c) => c.clientId !== clientId);

    const incoming = Array.isArray(sessionsRaw) ? sessionsRaw : [];
    const mergedMap = new Map();
    for (const existing of runtimeState.detachedSessions) {
      if (existing?.sessionId) mergedMap.set(existing.sessionId, existing);
    }
    const explicitlyDetachedIds = new Set();
    for (const rawSess of incoming) {
      const normalized = normalizeDetachedSession(rawSess, clientId, token);
      if (!normalized) continue;
      explicitlyDetachedIds.add(normalized.sessionId);
      const prev = mergedMap.get(normalized.sessionId);
      mergedMap.set(
        normalized.sessionId,
        prev ? { ...prev, ...normalized, detachedAt: prev.detachedAt ?? normalized.detachedAt } : normalized
      );
    }
    // 严禁终止任何托管会话子进程，仅将其标记为 detached 状态以供后续重连恢复
    sessions.markDetachedForClients(explicitlyDetachedIds, runtimeState.activeClients.length === 0);
    runtimeState.detachedSessions = [...mergedMap.values()];
    persistState();
    storage.appendLog(
      "info",
      "client_detached",
      {
        clientId,
        savedSessions: incoming.length,
        detachedSessions: runtimeState.detachedSessions.length,
        activeClients: runtimeState.activeClients.length,
        managedSessions: sessions.getManagedSessionCount()
      },
      token
    );

    return {
      ok: true,
      clientId,
      activeClients: runtimeState.activeClients,
      detachedSessions: runtimeState.detachedSessions,
      managedSessions: sessions.listManagedSessions(),
      latestCursor: eventBuffer.getLatestCursor(),
      state: buildFullStatus()
    };
  };

  let stopSchedules;
  let stopReminders;
  let stopWatchers;
  let stopDigests;
  const shutdown = async ({ exitProcess = false } = {}) => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      stopping = true;
      await Promise.allSettled([
        stopSchedules?.(),
        stopReminders?.(),
        stopWatchers?.(),
        stopDigests?.(),
        channelRuntime?.stop?.()
      ]);
      await swarmRoutes.dispose();
      await sessions.stopAllManagedSessions();
      runtimeState.status = "stopped";
      runtimeState.pid = null;
      runtimeState.activeClients = [];
      runtimeState.stoppedAt = nowIso();
      runtimeState.updatedAt = runtimeState.stoppedAt;
      try {
        storage.writeStateFile(runtimeState);
      } catch (err) {
        storage.appendLog(
          "warn",
          "shutdown_write_state_failed",
          { error: err instanceof Error ? err.message : String(err) },
          token
        );
      }
      try {
        const curPid = readPidFile(files.pidFile);
        if (!curPid || curPid === process.pid) {
          runWithFsRetry(() => fs.rmSync(files.pidFile, { force: true }));
        }
      } catch (err) {
        storage.appendLog(
          "warn",
          "shutdown_pid_cleanup_failed",
          { error: err instanceof Error ? err.message : String(err) },
          token
        );
      }
      storage.releaseLock(daemonLockToken);
      storage.appendLog("info", "daemon_stopped", { port: boundPort }, token);

      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const timer = setTimeout(finish, 1500);
        timer.unref?.();
        try {
          server.closeAllConnections?.();
          server.close(() => {
            clearTimeout(timer);
            finish();
          });
        } catch {
          clearTimeout(timer);
          finish();
        }
      });

      if (getOwnedServer()?.server === server) {
        setOwnedServer(null);
      }
      if (handleSignals) {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
      if (exitProcess) {
        process.exit(0);
      }
    })();
    return stopPromise;
  };

  const onSignal = () => {
    void shutdown({ exitProcess: true });
  };

  const ensureJsonContentType = (req, res) => {
    const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
    const hasTransferEncoding = Boolean(req.headers["transfer-encoding"]);
    if (contentType && !contentType.includes("application/json")) {
      sendJsonResponse(res, 415, { ok: false, error: "Content-Type must be application/json" });
      return false;
    }
    if (!contentType && (Number(req.headers["content-length"] ?? 0) > 0 || hasTransferEncoding)) {
      sendJsonResponse(res, 415, { ok: false, error: "Content-Type must be application/json" });
      return false;
    }
    return true;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const headerCheck =
        allowNonLoopback || containerBridge
          ? validateNonLoopbackRequestHeaders(req.headers, { allowedOrigins })
          : validateLoopbackRequestHeaders(req.headers, {
              allowedPorts: [boundPort, DEFAULT_HUB_PORT, 30142],
              allowDevOrigin: effectiveAllowDevOrigin
            });
      if (!headerCheck.ok) {
        sendJsonResponse(res, 403, { ok: false, error: headerCheck.reason });
        return;
      }

      const parsedUrl = parseUrlSafe(req.url);
      if (!parsedUrl) {
        sendJsonResponse(res, 400, { ok: false, error: "Malformed request URL" });
        return;
      }

      // 严禁通过 URL query 传递 token
      if (parsedUrl.searchParams.has("token") || parsedUrl.searchParams.has("access_token")) {
        sendJsonResponse(res, 400, {
          ok: false,
          error: "Token must not be passed in URL query parameters; use X-Equaxis-Token header"
        });
        return;
      }

      const pathname = parsedUrl.pathname;
      const method = String(req.method || "GET").toUpperCase();

      // /healthz 公开只读探针：仅返回非敏感状态
      if (pathname === "/healthz") {
        if (method !== "GET" && method !== "HEAD") {
          sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
          return;
        }
        if (method === "HEAD") {
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff"
          });
          res.end();
          return;
        }
        sendJsonResponse(res, 200, buildPublicHealth());
        return;
      }

      const isPersonalWebhookRoute = pathname.startsWith("/personal/channels/webhook/");
      if (!KNOWN_ROUTES.has(pathname) && !isPersonalWebhookRoute) {
        sendJsonResponse(res, 404, { ok: false, error: "Not Found" });
        return;
      }

      // 其余控制面端点全部强制校验 X-Equaxis-Token
      const rawHeaderToken = req.headers["x-equaxis-token"];
      const candidateToken = typeof rawHeaderToken === "string" ? rawHeaderToken : "";
      if (!timingSafeTokenEqual(candidateToken, token)) {
        sendJsonResponse(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }

      if (pathname === "/status") {
        if (method !== "GET") {
          sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
          return;
        }
        sendJsonResponse(res, 200, buildFullStatus());
        return;
      }

      if (pathname === "/sessions") {
        if (method !== "GET") {
          sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
          return;
        }
        const sessionId = sanitizeIdentifier(parsedUrl.searchParams.get("sessionId") ?? "");
        const cwd = parsedUrl.searchParams.get("cwd") ?? "";
        sendJsonResponse(res, 200, {
          ok: true,
          sessions: sessions.listManagedSessions({ sessionId, cwd }),
          latestCursor: eventBuffer.getLatestCursor()
        });
        return;
      }

      if (pathname === "/sessions/events" || pathname === "/events") {
        if (method !== "GET") {
          sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
          return;
        }
        const rawSince = parsedUrl.searchParams.get("since");
        let since = 0;
        if (rawSince !== null && rawSince !== "") {
          if (!/^\d+$/.test(rawSince)) {
            sendJsonResponse(res, 400, {
              ok: false,
              error: "since must be a non-negative integer"
            });
            return;
          }
          since = Number.parseInt(rawSince, 10);
        }
        const rawLimit = parsedUrl.searchParams.get("limit");
        let limit = 200;
        if (rawLimit !== null && rawLimit !== "") {
          if (!/^[1-9]\d*$/.test(rawLimit)) {
            sendJsonResponse(res, 400, {
              ok: false,
              error: "limit must be a positive integer"
            });
            return;
          }
          const parsedLimit = Number(rawLimit);
          limit = Number.isSafeInteger(parsedLimit)
            ? Math.min(parsedLimit, MAX_EVENTS_QUERY_LIMIT)
            : MAX_EVENTS_QUERY_LIMIT;
        }
        const sessionId = sanitizeIdentifier(parsedUrl.searchParams.get("sessionId") ?? "");
        sendJsonResponse(res, 200, eventBuffer.query({ sessionId, since, limit }));
        return;
      }

      if (pathname === "/approvals") {
        if (method !== "GET") {
          sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
          return;
        }
        const sessionId = sanitizeIdentifier(parsedUrl.searchParams.get("sessionId") ?? "");
        const cwd = parsedUrl.searchParams.get("cwd") ?? "";
        const approvals = sessions.listManagedApprovals({ sessionId, cwd });
        sendJsonResponse(res, 200, {
          ok: true,
          approvals,
          count: approvals.length,
          latestCursor: eventBuffer.getLatestCursor()
        });
        return;
      }

      if (pathname === "/approvals/rules") {
        if (method !== "GET") {
          sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
          return;
        }
        const sessionId = sanitizeIdentifier(parsedUrl.searchParams.get("sessionId") ?? "");
        const cwd = parsedUrl.searchParams.get("cwd") ?? "";
        const rules = sessions.listManagedApprovalRules({ sessionId, cwd });
        sendJsonResponse(res, 200, {
          ok: true,
          rules,
          count: rules.length,
          latestCursor: eventBuffer.getLatestCursor()
        });
        return;
      }

      if (pathname === "/schedules") {
        if (method !== "GET") return sendJsonResponse(res,405,{ok:false,error:"Method Not Allowed"});
        return sendJsonResponse(res,200,{ok:true,tasks:readSchedules().tasks.map(({prompt,...task})=>task)});
      }

      if (pathname === "/warm-pool/status") {
        if (method !== "GET") {
          sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
          return;
        }
        sendJsonResponse(res, 200, { ok: true, warmPool: sessions.getWarmPoolStatus() });
        return;
      }

      if (pathname === "/sessions/subscribers") {
        if (method !== "GET") {
          sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
          return;
        }
        const rawSid = parsedUrl.searchParams.get("sessionId") ?? "";
        sendJsonResponse(res, 200, subscriberLock.listSubscribers(rawSid));
        return;
      }

      if (pathname === "/sync/bundle") {
        if (method === "GET") {
          sendJsonResponse(res, 200, readHubSyncBundle(syncBundleFile));
          return;
        }
        if (method === "PUT") {
          if (!ensureJsonContentType(req, res)) return;
          const body = await readJsonBody(req, maxSyncBundleBytes);
          sendJsonResponse(
            res,
            200,
            writeHubSyncBundle(syncBundleFile, body, { maxBytes: maxSyncBundleBytes, storage, token })
          );
          return;
        }
        sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
        return;
      }

      if (PERSONAL_GET_ROUTES.has(pathname)) {
        if (method !== "GET") {
          sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
          return;
        }
        sendJsonResponse(res, 200, await channelRuntime.handleGet(pathname, parsedUrl));
        return;
      }

      if (SWARM_GET_ROUTES.has(pathname)) {
        if (method === "GET") {
          sendJsonResponse(res, 200, await swarmRoutes.handleGet(pathname, parsedUrl));
          return;
        }
        if (!SWARM_POST_ROUTES.has(pathname)) {
          sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
          return;
        }
      }

      if (method !== "POST") {
        sendJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" });
        return;
      }

      if (!ensureJsonContentType(req, res)) return;

      const needsLargeBody =
        pathname === "/sessions/prompt" ||
        pathname === "/swarms/add" ||
        pathname === "/swarms/post" ||
        pathname === "/swarms/title";
      const body = await readJsonBody(
        req,
        needsLargeBody ? MAX_PROMPT_BODY_BYTES : MAX_CONTROL_BODY_BYTES
      );

      if (pathname === "/attach") {
        sendJsonResponse(res, 200, applyAttach(body));
        return;
      }

      if (pathname === "/detach") {
        const clientId = body.clientId ?? body.id;
        const detachedList = Array.isArray(body.sessionIds)
          ? body.sessionIds
          : Array.isArray(body.sessions)
            ? body.sessions
            : [];
        if (!sanitizeIdentifier(clientId)) {
          sendJsonResponse(res, 400, { ok: false, error: "clientId is required" });
          return;
        }
        sendJsonResponse(res, 200, applyDetach(clientId, detachedList));
        return;
      }

      if (pathname === "/sessions/lock/handover") {
        if (body.force === true) {
          sendJsonResponse(res, 403, {
            ok: false,
            code: "EFORBIDDEN",
            error: "External requests cannot force write-lock handover"
          });
          return;
        }
        const headerId = typeof req.headers["x-equaxis-client-id"] === "string"
          ? sanitizeIdentifier(req.headers["x-equaxis-client-id"])
          : "";
        const handoverParams =
          headerId && !body.toClientId && !body.targetClientId && !body.nextClientId && !body.clientId
            ? { ...body, toClientId: headerId }
            : body;
        sendJsonResponse(res, 200, subscriberLock.handoverWriteLock(handoverParams));
        return;
      }

      if (pathname === "/sessions/lock/release" && body.force === true) {
        sendJsonResponse(res, 403, {
          ok: false,
          code: "EFORBIDDEN",
          error: "External requests cannot force write-lock release"
        });
        return;
      }

      const SESSION_POST_HANDLERS = {
        "/sessions/ensure": (b) => sessions.ensureManagedSession(b),
        "/sessions/subscribe": (b) => subscriberLock.subscribe(b),
        "/sessions/unsubscribe": (b) => subscriberLock.unsubscribe(b),
        "/sessions/lock/claim": (b) => subscriberLock.claimWriteLock(b),
        "/sessions/lock/release": (b) => subscriberLock.releaseWriteLock(b),
        "/sessions/prompt": (b) => sessions.promptManagedSession(b),
        "/sessions/abort": (b) => sessions.abortManagedSession(b),
        "/sessions/mode": (b) => sessions.setManagedSessionMode(b),
        "/sessions/model": (b) => sessions.setManagedSessionModel(b),
        "/sessions/thinking": (b) => sessions.setManagedSessionThinkingLevel(b),
        "/sessions/compact": (b) => sessions.compactManagedSession(b),
        "/sessions/stop": (b) => sessions.stopManagedSession(b),
        "/approvals/rules/revoke": (b) => sessions.revokeManagedApprovalRule(b)
      };

      if (Object.hasOwn(SESSION_POST_HANDLERS, pathname)) {
        const reqClientId = resolveRequestClientId(req.headers, body);
        const reqTraceContext = extractRequestTraceContext(req.headers, body);
        const withClientId =
          reqClientId || reqTraceContext
            ? {
                ...body,
                ...(reqClientId ? { clientId: reqClientId } : {}),
                ...(reqTraceContext ? { traceContext: reqTraceContext } : {})
              }
            : body;
        sendJsonResponse(res, 200, await SESSION_POST_HANDLERS[pathname](withClientId));
        return;
      }

      if (pathname === "/approvals/resolve") {
        const reqClientId = resolveRequestClientId(req.headers, body);
        const reqTraceContext = extractRequestTraceContext(req.headers, body);
        const withClientId =
          reqClientId || reqTraceContext
            ? {
                ...body,
                ...(reqClientId ? { clientId: reqClientId } : {}),
                ...(reqTraceContext ? { traceContext: reqTraceContext } : {})
              }
            : body;
        sendJsonResponse(res, 200, await sessions.resolveManagedApproval(withClientId));
        return;
      }

      if (PERSONAL_POST_ROUTES.has(pathname) || isPersonalWebhookRoute) {
        sendJsonResponse(res, 200, await channelRuntime.handlePost(pathname, body));
        return;
      }

      if (SWARM_POST_ROUTES.has(pathname)) {
        const reqTraceContext = extractRequestTraceContext(req.headers, body);
        const payload = reqTraceContext ? { ...body, traceContext: reqTraceContext } : body;
        const ac = pathname === "/swarms/wait" ? new AbortController() : null;
        if (ac) {
          res.once("close", () => {
            if (!res.writableEnded) ac.abort();
          });
        }
        sendJsonResponse(res, 200, await swarmRoutes.handlePost(pathname, payload, { signal: ac?.signal }));
        return;
      }

      if (pathname === "/warm-pool/prewarm") {
        const warmed = await sessions.prewarmSession(body);
        sendJsonResponse(res, 200, { ok: true, warmed, warmPool: sessions.getWarmPoolStatus() });
        return;
      }

      if (pathname === "/stop") {
        const exitOnStop = Boolean(launchToken || handleSignals);
        res.once("finish", () => {
          void shutdown({ exitProcess: exitOnStop });
        });
        sendJsonResponse(res, 200, { ok: true, stopping: true, pid: process.pid });
      }
    } catch (error) {
      const code = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      const errCode = typeof error?.code === "string" && error.code ? error.code : undefined;
      const reqTraceContext = extractRequestTraceContext(req?.headers);
      storage.appendLog(
        "warn",
        "http_request_failed",
        {
          method: req?.method ?? "",
          path: req?.url ?? "",
          statusCode: code,
          ...(errCode ? { code: errCode } : {}),
          ...(reqTraceContext?.traceId ? { traceId: reqTraceContext.traceId } : {}),
          ...(reqTraceContext?.parentSpanId ? { parentSpanId: reqTraceContext.parentSpanId } : {}),
          error: error instanceof Error ? error.message : String(error)
        },
        token
      );
      sendJsonResponse(res, code, {
        ok: false,
        ...(errCode ? { code: errCode } : {}),
        error: safeHubHttpErrorMessage(code, errCode, error, token),
        ...(error?.code === "EOWNERSHIPCONFLICT" ? { conflicts: scrubValueSecrets(error.conflicts, token) } : {}),
        ...(error?.diagnostic && typeof error.diagnostic === "object"
          ? { diagnostic: scrubValueSecrets(error.diagnostic, token) }
          : {}),
        ...(error?.sessionId ? { sessionId: error.sessionId } : {}),
        ...(error?.holder !== undefined ? { holder: error.holder } : {}),
        ...(error?.holderClientId ? { holderClientId: error.holderClientId } : {}),
        ...(error?.holderClientType ? { holderClientType: error.holderClientType } : {}),
        ...(error?.lockEpoch !== undefined ? { lockEpoch: error.lockEpoch } : {}),
        ...(error?.expectedLockEpoch !== undefined ? { expectedLockEpoch: error.expectedLockEpoch } : {}),
        ...(error?.seq !== undefined ? { seq: error.seq } : {})
      });
    }
  });

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(parsedPort, effectiveHost, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    storage.appendLog(
      "error",
      "daemon_listen_failed",
      {
        host: effectiveHost,
        port: parsedPort,
        code: error?.code ?? "ELISTENFAILED",
        message: error instanceof Error ? error.message : String(error)
      },
      token
    );
    storage.releaseLock(daemonLockToken);
    throw error;
  }

  const address = server.address();
  boundPort = address && typeof address === "object" ? address.port : parsedPort;

  atomicWriteText(files.pidFile, `${process.pid}\n`, { mode: 0o600, platform });
  if (launchToken) {
    storage.handoffLockToCurrentProcess(daemonLockToken, daemonLockToken, boundPort);
  } else {
    const lockPayload = JSON.stringify({
      pid: process.pid,
      lockToken: daemonLockToken,
      mode: "running",
      host: effectiveHost,
      port: boundPort,
      startedAt,
      startedMs
    });
    atomicWriteText(files.lockFile, `${lockPayload}\n`, { mode: 0o600, platform });
  }
  persistState();
  storage.appendLog(
    "info",
    "daemon_started",
    {
      pid: process.pid,
      host: effectiveHost,
      port: boundPort,
      mode: launchToken ? "detached" : handleSignals ? "foreground" : "in-process"
    },
    token
  );

  if (handleSignals || launchToken || enablePersonalLoops) {
    if (handleSignals || launchToken) {
      stopSchedules = startScheduleLoop();
    }
    stopReminders = startReminderLoop({ homeDir: personalHomeDir });
    stopWatchers = startWatcherLoop({ homeDir: personalHomeDir });
    stopDigests = startDigestLoop({
      homeDir: personalHomeDir,
      deliver: true,
      onDigestGenerated: (digest) => channelRuntime.broadcastDigest(digest)
    });
    await channelRuntime.start();
  }
  if (handleSignals) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  setOwnedServer({
    server,
    shutdown,
    applyAttach,
    applyDetach,
    buildFullStatus,
    ensureManagedSession: sessions.ensureManagedSession,
    listManagedSessions: sessions.listManagedSessions,
    promptManagedSession: sessions.promptManagedSession,
    abortManagedSession: sessions.abortManagedSession,
    setManagedSessionMode: sessions.setManagedSessionMode,
    setManagedSessionModel: sessions.setManagedSessionModel,
    setManagedSessionThinkingLevel: sessions.setManagedSessionThinkingLevel,
    compactManagedSession: sessions.compactManagedSession,
    stopManagedSession: sessions.stopManagedSession,
    getEventsSince: (opts) => eventBuffer.query(opts),
    listManagedApprovals: sessions.listManagedApprovals,
    resolveManagedApproval: sessions.resolveManagedApproval,
    listManagedApprovalRules: sessions.listManagedApprovalRules,
    revokeManagedApprovalRule: sessions.revokeManagedApprovalRule,
    listSessionSubscribers: subscriberLock.listSubscribers,
    subscribeSession: subscriberLock.subscribe,
    unsubscribeSession: subscriberLock.unsubscribe,
    claimSessionWriteLock: subscriberLock.claimWriteLock,
    releaseSessionWriteLock: subscriberLock.releaseWriteLock,
    handoverSessionWriteLock: subscriberLock.handoverWriteLock,
    getSyncBundle: () => readHubSyncBundle(syncBundleFile),
    putSyncBundle: (b) => writeHubSyncBundle(syncBundleFile, b, { maxBytes: maxSyncBundleBytes, storage, token }),
    swarm: swarmRoutes.dispatch,
    personalChannels: channelRuntime,
    getPort: () => boundPort
  });

  return buildFullStatus();
}
