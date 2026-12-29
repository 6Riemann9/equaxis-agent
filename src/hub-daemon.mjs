import path from "node:path";
import { spawn } from "node:child_process";
import { startHubControlPlane } from "./hub-daemon/control-plane.mjs";
import { createDaemonLifecycleOps } from "./hub-daemon/daemon-lifecycle.mjs";
import { DEFAULT_PI_RPC_READY_TIMEOUT_MS } from "./hub-daemon/rpc-helpers.mjs";
import {
  DEFAULT_CLI_ENTRY,
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  DEFAULT_MAX_EVENT_BUFFER_SIZE,
  DEFAULT_MAX_LOG_BYTES,
  DEFAULT_MAX_LOG_FILES,
  HUB_DAEMON_VERSION,
  createHubError,
  detectContainerEnvironment,
  isLoopbackHost,
  isLoopbackHostHeader,
  isLoopbackOriginAllowed,
  isPidAlive,
  readHubLogTailSafe,
  resolveDefaultHubStateDir,
  sanitizeIdentifier,
  validateLoopbackRequestHeaders
} from "./hub-daemon/security-utils.mjs";
import { createHubStorage } from "./hub-daemon/state-storage.mjs";

/** `/sessions/ensure` 默认 HTTP 超时（ms），须高于服务端 45s 就绪握手超时并留出模型同步余量。 */
export const DEFAULT_ENSURE_SESSION_TIMEOUT_MS = 60_000;

/**
 * 计算 `/sessions/ensure` 控制面请求超时（ms），若设置 `EQUAXIS_PI_RPC_READY_TIMEOUT_MS` 则自动追加 15s 缓冲。
 */
export function resolveEnsureSessionTimeoutMs(env = process.env) {
  const rawReadyMs = Number(env?.EQUAXIS_PI_RPC_READY_TIMEOUT_MS);
  const envFloorMs =
    Number.isFinite(rawReadyMs) && rawReadyMs > 0 ? Math.floor(rawReadyMs) + 15_000 : 0;
  return Math.max(DEFAULT_ENSURE_SESSION_TIMEOUT_MS, envFloorMs);
}

export {
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  DEFAULT_MAX_EVENT_BUFFER_SIZE,
  DEFAULT_MAX_LOG_BYTES,
  DEFAULT_MAX_LOG_FILES,
  DEFAULT_PI_RPC_READY_TIMEOUT_MS,
  HUB_DAEMON_VERSION,
  detectContainerEnvironment,
  isLoopbackHost,
  isLoopbackHostHeader,
  isLoopbackOriginAllowed,
  isPidAlive,
  readHubLogTailSafe,
  resolveDefaultHubStateDir,
  validateLoopbackRequestHeaders
};

/**
 * 创建可选 Detached 本地 Hub Daemon 生命周期管理器。
 *
 * 管理 `hub.pid`、`hub.lock`（排他锁与僵死 PID 回收）、`hub.state.json`、`hub.token`（0o600）
 * 与字节上限轮转 `hub.log`，并提供严格绑定 loopback 的轻量 HTTP 控制面探针。
 */
export function createHubDaemonManager(options = {}) {
  const platform = options.platform ?? process.platform;
  const stateDir = path.resolve(
    String(
      options.stateDir !== undefined &&
        options.stateDir !== null &&
        String(options.stateDir).trim() !== ""
        ? options.stateDir
        : resolveDefaultHubStateDir()
    )
  );
  const rawHost =
    options.host === undefined || options.host === null || String(options.host).trim() === ""
      ? DEFAULT_HUB_HOST
      : String(options.host).trim();
  const allowNonLoopback = options.allowNonLoopback === true;
  const containerBridge = options.containerBridge === true;
  const allowedOrigins = options.allowedOrigins;
  const allowDevOrigin = options.allowDevOrigin === true;

  let effectiveHost = rawHost;
  if (containerBridge) {
    if (!detectContainerEnvironment({ platform }) && !allowNonLoopback) {
      throw createHubError(
        "containerBridge is only permitted inside a verified container environment unless allowNonLoopback is true",
        "EFORBIDDENHOST"
      );
    }
    if (rawHost === DEFAULT_HUB_HOST) {
      effectiveHost = "0.0.0.0";
    }
  } else if (!isLoopbackHost(rawHost) && !allowNonLoopback) {
    throw createHubError(
      `Refusing non-loopback hub bind host "${rawHost}" (default is ${DEFAULT_HUB_HOST}; pass allowNonLoopback: true to override)`,
      "EFORBIDDENHOST"
    );
  }

  // 端口优先级：显式 options.port > 合法环境变量 EQUAXIS_HUB_PORT（0..65535）> DEFAULT_HUB_PORT（30143）
  const rawEnvPort = process.env.EQUAXIS_HUB_PORT?.trim() ?? "";
  const envPortCandidate = rawEnvPort !== "" ? Number(rawEnvPort) : Number.NaN;
  const hasValidEnvPort =
    rawEnvPort !== "" &&
    Number.isInteger(envPortCandidate) &&
    envPortCandidate >= 0 &&
    envPortCandidate <= 65535;
  const hasExplicitPortOption = options.port !== undefined;
  const parsedPort = hasExplicitPortOption
    ? Number(options.port)
    : hasValidEnvPort
      ? envPortCandidate
      : DEFAULT_HUB_PORT;
  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
    throw createHubError(`Invalid hub port: ${options.port}`, "EINVALPORT");
  }

  // CLI 默认入口（未传 --port 且未设 EQUAXIS_HUB_PORT）也会将 DEFAULT_HUB_PORT 传入，需保持回退能力
  const resolvedArgv1 = process.argv[1] ? path.resolve(process.argv[1]) : "";
  const isDefaultCliEntry =
    Boolean(resolvedArgv1) &&
    (platform === "win32"
      ? resolvedArgv1.toLowerCase() === DEFAULT_CLI_ENTRY.toLowerCase()
      : resolvedArgv1 === DEFAULT_CLI_ENTRY);
  const cliPassedPort = process.argv
    .slice(2)
    .some((arg) => arg === "--port" || arg.startsWith("--port="));
  const allowPortFallback =
    options.portFallback !== undefined
      ? Boolean(options.portFallback)
      : (!hasExplicitPortOption && !hasValidEnvPort) ||
        (isDefaultCliEntry &&
          !cliPassedPort &&
          !hasValidEnvPort &&
          parsedPort === DEFAULT_HUB_PORT);

  const maxLogBytes =
    Number.isInteger(options.maxLogBytes) && options.maxLogBytes >= 32
      ? options.maxLogBytes
      : DEFAULT_MAX_LOG_BYTES;
  const maxLogFiles =
    Number.isInteger(options.maxLogFiles) && options.maxLogFiles >= 0
      ? options.maxLogFiles
      : DEFAULT_MAX_LOG_FILES;
  const maxEventBufferSize =
    Number.isInteger(options.maxEventBufferSize) && options.maxEventBufferSize >= 1
      ? options.maxEventBufferSize
      : DEFAULT_MAX_EVENT_BUFFER_SIZE;
  const maxSyncBundleBytes =
    Number.isInteger(options.maxSyncBundleBytes) && options.maxSyncBundleBytes > 0
      ? options.maxSyncBundleBytes
      : undefined;
  const version = String(options.version ?? HUB_DAEMON_VERSION);
  const daemonEntry = path.resolve(String(options.daemonEntry ?? DEFAULT_CLI_ENTRY));
  const spawnImpl = options.spawnImpl ?? spawn;
  const sessionBackendFactory =
    typeof options.sessionBackendFactory === "function" ? options.sessionBackendFactory : null;
  const personalHomeDir = options.personalHomeDir;
  const channelAdapterFactories = options.channelAdapterFactories;
  const enablePersonalLoops = options.enablePersonalLoops === true;
  const cliPathOverride = options.cliPath ? path.resolve(String(options.cliPath)) : undefined;
  const isSandboxed = () =>
    options.sandboxed === true || detectContainerEnvironment({ platform });

  const files = Object.freeze({
    stateDir,
    pidFile: path.join(stateDir, "hub.pid"),
    lockFile: path.join(stateDir, "hub.lock"),
    stateFile: path.join(stateDir, "hub.state.json"),
    tokenFile: path.join(stateDir, "hub.token"),
    logFile: path.join(stateDir, "hub.log")
  });

  // 仅当此管理器实例以 in-process / 前台控制面模式托管服务端时非空
  let ownedServer = null;
  const getOwnedServer = () => ownedServer;
  const setOwnedServer = (next) => {
    ownedServer = next;
  };

  const storage = createHubStorage({
    stateDir,
    files,
    platform,
    effectiveHost,
    parsedPort,
    maxLogBytes,
    maxLogFiles
  });

  const startControlPlane = (startOpts = {}) =>
    startHubControlPlane(
      {
        files,
        effectiveHost,
        allowNonLoopback,
        containerBridge,
        allowedOrigins,
        allowDevOrigin,
        parsedPort,
        version,
        maxEventBufferSize,
        maxSyncBundleBytes,
        cliPathOverride,
        platform,
        spawnImpl,
        sessionBackendFactory,
        personalHomeDir,
        channelAdapterFactories,
        enablePersonalLoops,
        isSandboxed,
        storage,
        getOwnedServer,
        setOwnedServer
      },
      startOpts
    );

  const lifecycle = createDaemonLifecycleOps({
    stateDir,
    files,
    platform,
    effectiveHost,
    parsedPort,
    version,
    maxLogBytes,
    maxLogFiles,
    allowNonLoopback,
    containerBridge,
    allowPortFallback,
    daemonEntry,
    spawnImpl,
    storage,
    getOwnedServer,
    startControlPlane
  });

  /**
   * 客户端接入/重连控制面，返回当前活跃客户端及已保留的 detached 后台会话状态。
   */
  async function attach(clientInfo = {}) {
    if (ownedServer) {
      return ownedServer.applyAttach(clientInfo);
    }
    return await lifecycle.requestControl(
      "POST",
      "/attach",
      clientInfo && typeof clientInfo === "object" ? clientInfo : {}
    );
  }

  /**
   * 客户端断开并保留后台会话与待处理状态，实现关窗不中断。
   */
  async function detach(clientId, sessions = []) {
    const cleanClientId = sanitizeIdentifier(clientId);
    if (!cleanClientId) {
      throw createHubError("detach requires a non-empty clientId", "EINVAL");
    }
    if (ownedServer) {
      return ownedServer.applyDetach(cleanClientId, sessions);
    }
    return await lifecycle.requestControl("POST", "/detach", {
      clientId: cleanClientId,
      sessions: Array.isArray(sessions) ? sessions : []
    });
  }

  async function ensureSession(params = {}) {
    if (ownedServer) return await ownedServer.ensureManagedSession(params);
    return await lifecycle.requestControl(
      "POST",
      "/sessions/ensure",
      params,
      resolveEnsureSessionTimeoutMs()
    );
  }

  async function listSessions(filter = {}) {
    if (ownedServer) {
      return {
        ok: true,
        sessions: ownedServer.listManagedSessions(filter),
        latestCursor: ownedServer.getEventsSince({ since: 0, limit: 1 }).latestCursor
      };
    }
    const qs = new URLSearchParams();
    if (filter?.sessionId) qs.set("sessionId", String(filter.sessionId));
    if (filter?.cwd) qs.set("cwd", String(filter.cwd));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return await lifecycle.requestControl("GET", `/sessions${suffix}`);
  }

  async function promptSession(params = {}) {
    if (ownedServer) return await ownedServer.promptManagedSession(params);
    return await lifecycle.requestControl("POST", "/sessions/prompt", params, 30_000);
  }

  async function abortSession(sessionId, opts = {}) {
    const payload = { sessionId, ...(opts?.clientId ? { clientId: opts.clientId } : {}) };
    if (ownedServer) return await ownedServer.abortManagedSession(payload);
    return await lifecycle.requestControl("POST", "/sessions/abort", payload);
  }

  async function setSessionMode(sessionId, mode, opts = {}) {
    const payload = { sessionId, mode, ...(opts?.clientId ? { clientId: opts.clientId } : {}) };
    if (ownedServer) return await ownedServer.setManagedSessionMode(payload);
    return await lifecycle.requestControl("POST", "/sessions/mode", payload);
  }

  async function setSessionModel(sessionId, provider, modelId, opts = {}) {
    const payload = { sessionId, provider, modelId, ...(opts?.clientId ? { clientId: opts.clientId } : {}) };
    if (ownedServer) return await ownedServer.setManagedSessionModel(payload);
    return await lifecycle.requestControl("POST", "/sessions/model", payload);
  }

  async function setSessionThinkingLevel(sessionId, level, opts = {}) {
    const payload = { sessionId, level, ...(opts?.clientId ? { clientId: opts.clientId } : {}) };
    if (ownedServer) return await ownedServer.setManagedSessionThinkingLevel(payload);
    return await lifecycle.requestControl("POST", "/sessions/thinking", payload);
  }

  async function compactSession(sessionId, customInstructions, opts = {}) {
    const payload = {
      sessionId,
      ...(typeof customInstructions === "string" && customInstructions.trim()
        ? { customInstructions: customInstructions.trim() }
        : {}),
      ...(opts?.clientId ? { clientId: opts.clientId } : {})
    };
    if (ownedServer) return await ownedServer.compactManagedSession(payload);
    return await lifecycle.requestControl("POST", "/sessions/compact", payload);
  }

  async function stopSession(sessionId, opts = {}) {
    const payload = { sessionId, ...(opts?.clientId ? { clientId: opts.clientId } : {}) };
    if (ownedServer) return await ownedServer.stopManagedSession(payload);
    return await lifecycle.requestControl("POST", "/sessions/stop", payload);
  }

  async function listSessionSubscribers(sessionId = "") {
    if (ownedServer) return ownedServer.listSessionSubscribers(sessionId);
    const suffix = sessionId ? `?sessionId=${encodeURIComponent(String(sessionId))}` : "";
    return await lifecycle.requestControl("GET", `/sessions/subscribers${suffix}`);
  }

  async function subscribeSession(params = {}) {
    if (ownedServer) return ownedServer.subscribeSession(params);
    return await lifecycle.requestControl("POST", "/sessions/subscribe", params);
  }

  async function unsubscribeSession(params = {}) {
    if (ownedServer) return ownedServer.unsubscribeSession(params);
    return await lifecycle.requestControl("POST", "/sessions/unsubscribe", params);
  }

  async function claimSessionWriteLock(params = {}) {
    if (ownedServer) return ownedServer.claimSessionWriteLock(params);
    return await lifecycle.requestControl("POST", "/sessions/lock/claim", params);
  }

  async function releaseSessionWriteLock(params = {}) {
    if (ownedServer) return ownedServer.releaseSessionWriteLock(params);
    return await lifecycle.requestControl("POST", "/sessions/lock/release", params);
  }

  async function handoverSessionWriteLock(params = {}) {
    if (ownedServer) return ownedServer.handoverSessionWriteLock(params);
    return await lifecycle.requestControl("POST", "/sessions/lock/handover", params);
  }

  async function getSyncBundle() {
    if (ownedServer) return ownedServer.getSyncBundle();
    return await lifecycle.requestControl("GET", "/sync/bundle");
  }

  async function putSyncBundle(bundle) {
    if (ownedServer) return ownedServer.putSyncBundle(bundle);
    return await lifecycle.requestControl("PUT", "/sync/bundle", { bundle });
  }

  async function getEvents({ sessionId = "", since = 0, limit = 200 } = {}) {
    if (ownedServer) return ownedServer.getEventsSince({ sessionId, since, limit });
    const qs = new URLSearchParams();
    if (sessionId) qs.set("sessionId", String(sessionId));
    qs.set("since", String(since));
    if (limit !== undefined) qs.set("limit", String(limit));
    return await lifecycle.requestControl("GET", `/sessions/events?${qs.toString()}`);
  }

  async function listApprovals(filter = {}) {
    if (ownedServer) {
      const approvals = ownedServer.listManagedApprovals(filter);
      return { ok: true, approvals, count: approvals.length };
    }
    const qs = new URLSearchParams();
    if (filter?.sessionId) qs.set("sessionId", String(filter.sessionId));
    if (filter?.cwd) qs.set("cwd", String(filter.cwd));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return await lifecycle.requestControl("GET", `/approvals${suffix}`);
  }

  async function resolveApproval({ approvalId, decision, sessionId, responseValue } = {}) {
    if (ownedServer) {
      return await ownedServer.resolveManagedApproval({
        approvalId,
        decision,
        sessionId,
        ...(responseValue !== undefined ? { responseValue } : {})
      });
    }
    return await lifecycle.requestControl("POST", "/approvals/resolve", {
      approvalId,
      decision,
      ...(sessionId ? { sessionId } : {}),
      ...(responseValue !== undefined ? { responseValue } : {})
    });
  }

  async function listApprovalRules(filter = {}) {
    if (ownedServer) {
      const rules = ownedServer.listManagedApprovalRules(filter);
      return { ok: true, rules, count: rules.length };
    }
    const qs = new URLSearchParams();
    if (filter?.sessionId) qs.set("sessionId", String(filter.sessionId));
    if (filter?.cwd) qs.set("cwd", String(filter.cwd));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return await lifecycle.requestControl("GET", `/approvals/rules${suffix}`);
  }

  async function revokeApprovalRule({ sessionId, cwd, idOrSignature, clientId } = {}) {
    if (ownedServer) {
      return await ownedServer.revokeManagedApprovalRule({
        sessionId,
        cwd,
        idOrSignature,
        clientId
      });
    }
    return await lifecycle.requestControl("POST", "/approvals/rules/revoke", {
      ...(sessionId ? { sessionId } : {}),
      ...(cwd ? { cwd } : {}),
      ...(idOrSignature ? { idOrSignature } : {}),
      ...(clientId ? { clientId } : {})
    });
  }

  async function callSwarmRoute(method, pathname, params = {}, timeoutMs = 20_000) {
    if (ownedServer?.swarm) {
      return await ownedServer.swarm(pathname, params);
    }
    if (method === "GET") {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params ?? {})) {
        if (v === undefined || v === null || v === "") continue;
        qs.set(k, Array.isArray(v) ? v.join(",") : String(v));
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return await lifecycle.requestControl("GET", `${pathname}${suffix}`, undefined, timeoutMs);
    }
    return await lifecycle.requestControl("POST", pathname, params, timeoutMs);
  }

  return {
    stateDir,
    host: effectiveHost,
    port: parsedPort,
    version,
    files,
    startDetached: lifecycle.startDetached,
    startForeground: (opts = {}) =>
      startControlPlane({ ...opts, handleSignals: opts.handleSignals ?? true }),
    status: lifecycle.status,
    attach,
    detach,
    stop: lifecycle.stop,
    ensureSession,
    listSessions,
    promptSession,
    abortSession,
    setSessionMode,
    setSessionModel,
    setSessionThinkingLevel,
    compactSession,
    stopSession,
    listSessionSubscribers,
    subscribeSession,
    unsubscribeSession,
    claimSessionWriteLock,
    releaseSessionWriteLock,
    handoverSessionWriteLock,
    getSyncBundle,
    putSyncBundle,
    getEvents,
    listApprovals,
    resolveApproval,
    listApprovalRules,
    revokeApprovalRule,
    listSwarms: (projectRoot) => callSwarmRoute("GET", "/swarms", { projectRoot }),
    getSwarmOverview: (params) => callSwarmRoute("GET", "/swarms/overview", params),
    swarmModels: (projectRoot) => callSwarmRoute("GET", "/swarms/models", { projectRoot }),
    swarmReadBoard: (params) => callSwarmRoute("GET", "/swarms/board", params),
    swarmWorktreeDiff: (params) => callSwarmRoute("GET", "/swarms/worktree/diff", params),
    swarmAdd: (params) => callSwarmRoute("POST", "/swarms/add", params, 30_000),
    swarmPost: (params) => callSwarmRoute("POST", "/swarms/post", params, 15_000),
    swarmWait: (params) =>
      callSwarmRoute("POST", "/swarms/wait", params, Math.max(15_000, Number(params?.timeoutMs ?? 60_000) + 5000)),
    swarmSwitchModel: (params) => callSwarmRoute("POST", "/swarms/model", params, 20_000),
    swarmKill: (params) => callSwarmRoute("POST", "/swarms/kill", params, 20_000),
    swarmSetTitle: (params) => callSwarmRoute("POST", "/swarms/title", params, 10_000),
    swarmWorktreeMerge: (params) => callSwarmRoute("POST", "/swarms/worktree/merge", params, 20_000),
    rotateLog: storage.rotateLog,
    appendLog: storage.appendLog,
    ensureToken: storage.ensureToken,
    readToken: storage.readTokenSafe
  };
}
