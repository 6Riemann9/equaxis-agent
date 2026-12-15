import crypto from "node:crypto";
import fs from "node:fs";
import { killProcessTree } from "#sandbox/process-tree";
import { buildHubUrl, requestJson } from "./http-utils.mjs";
import {
  chmodBestEffort,
  closeFdBestEffort,
  createHubError,
  ensurePrivateDir,
  isPidAlive,
  nowIso,
  pauseAsyncMs,
  readJsonSafe,
  readPidFile,
  removeFileBestEffort,
  runWithFsRetry
} from "./security-utils.mjs";

/**
 * 创建 Hub Daemon 客户端与 detached 生命周期操作（launch / status / requestControl / stop）。
 */
export function createDaemonLifecycleOps({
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
}) {
  /**
   * 查询 Hub Daemon 运行态；若持有进程已退出则如实标记 stale 并报告 `running: false`。
   */
  async function status() {
    const ownedServer = getOwnedServer();
    if (ownedServer) {
      return {
        ...ownedServer.buildFullStatus(),
        stateDir,
        logBytes: fs.existsSync(files.logFile) ? fs.statSync(files.logFile).size : 0,
        lock: storage.inspectLock()
      };
    }

    const diskState = storage.readStateSafe();
    const lockInfo = storage.inspectLock();
    const livePid = storage.resolveLivePidFromDisk(diskState, lockInfo);
    const logBytes = fs.existsSync(files.logFile) ? fs.statSync(files.logFile).size : 0;

    if (!livePid) {
      const stale = Boolean(
        readPidFile(files.pidFile) ||
          lockInfo.stale ||
          (diskState?.status === "running" && diskState?.pid)
      );
      return {
        ok: true,
        running: false,
        stale,
        pid: null,
        stalePid: readPidFile(files.pidFile) ?? diskState?.pid ?? null,
        host: diskState?.host ?? effectiveHost,
        port: diskState?.port ?? null,
        url: null,
        startedAt: diskState?.startedAt ?? null,
        updatedAt: diskState?.updatedAt ?? null,
        uptimeMs: 0,
        activeClients: [],
        detachedSessions: Array.isArray(diskState?.detachedSessions)
          ? diskState.detachedSessions
          : [],
        version: diskState?.version ?? version,
        stateDir,
        logBytes,
        lock: lockInfo
      };
    }

    const { host: connHost, port: connPort } = storage.resolveConnectionFromState(diskState);
    const token = storage.readTokenSafe();
    if (connPort > 0 && token) {
      try {
        const res = await requestJson({
          host: connHost,
          port: connPort,
          method: "GET",
          reqPath: "/status",
          token,
          timeoutMs: 2000
        });
        if (res.status === 200 && res.json?.ok) {
          return {
            ...res.json,
            reachable: true,
            stateDir,
            logBytes,
            lock: lockInfo
          };
        }
      } catch (err) {
        storage.appendLog("debug", "status_probe_unreachable", {
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    return {
      ok: true,
      running: true,
      reachable: false,
      pid: livePid,
      host: diskState?.host ?? connHost,
      port: connPort || null,
      url: connPort ? buildHubUrl(connHost, connPort) : null,
      startedAt: diskState?.startedAt ?? null,
      updatedAt: diskState?.updatedAt ?? null,
      uptimeMs: diskState?.startedAt
        ? Math.max(0, Date.now() - Date.parse(diskState.startedAt))
        : 0,
      activeClients: Array.isArray(diskState?.activeClients) ? diskState.activeClients : [],
      detachedSessions: Array.isArray(diskState?.detachedSessions)
        ? diskState.detachedSessions
        : [],
      version: diskState?.version ?? version,
      stateDir,
      logBytes,
      lock: lockInfo
    };
  }

  async function launchAndAwaitDetached(targetPort, timeoutMs) {
    const launchToken = crypto.randomUUID();
    storage.acquireLock({ mode: "starting", lockToken: launchToken, port: targetPort });

    let child = null;
    let childExited = null;
    try {
      storage.ensureToken();
      ensurePrivateDir(stateDir, { platform });

      const args = [
        daemonEntry,
        "__daemon",
        "--state-dir",
        stateDir,
        "--host",
        effectiveHost,
        "--port",
        String(targetPort),
        "--max-log-bytes",
        String(maxLogBytes),
        "--max-log-files",
        String(maxLogFiles)
      ];
      if (allowNonLoopback || containerBridge) {
        args.push("--allow-non-loopback");
      }

      const childEnv = {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        EQUAXIS_HUB_LAUNCH_TOKEN: launchToken
      };

      // 打开 hub.log 追加描述符作为 detached 子进程 stderr，彻底替换 stdio: "ignore" 盲盒启动
      const logFd = fs.openSync(files.logFile, "a", 0o600);
      if (platform !== "win32") {
        chmodBestEffort(files.logFile, 0o600);
      }
      try {
        child = spawnImpl(process.execPath, args, {
          detached: true,
          windowsHide: true,
          stdio: ["ignore", "ignore", logFd],
          env: childEnv
        });
      } finally {
        // spawn 返回后立即释放父进程持有的 logFd，避免文件描述符与 Windows 句柄占用
        closeFdBestEffort(logFd);
      }

      if (!child || !child.pid) {
        const logTail = storage.readSanitizedHubLogTail(20);
        const logSuffix = logTail ? `\n--- hub.log (tail) ---\n${logTail}` : "";
        throw createHubError(
          `Failed to spawn detached Hub daemon process${logSuffix}`,
          "ESPAWNFAILED",
          { logTail }
        );
      }

      child.once("exit", (code, signal) => {
        childExited = { code, signal };
      });
      child.once("error", (err) => {
        childExited = { code: 1, signal: null, error: err };
      });
      if (child.exitCode !== null || child.signalCode !== null) {
        childExited = { code: child.exitCode, signal: child.signalCode ?? null };
      }
      child.unref?.();

      const deadline = Date.now() + timeoutMs;

      while (Date.now() < deadline) {
        if (childExited) {
          const detail =
            childExited.error?.message ?? `code=${childExited.code} signal=${childExited.signal}`;
          const logTail = storage.readSanitizedHubLogTail(20);
          const logSuffix = logTail ? `\n--- hub.log (tail) ---\n${logTail}` : "";
          throw createHubError(
            `Detached Hub daemon exited before becoming ready (${detail})${logSuffix}`,
            "ESTARTFAILED",
            { logTail }
          );
        }

        const diskState = storage.readStateSafe();
        if (
          diskState?.pid === child.pid &&
          diskState?.status === "running" &&
          Number(diskState?.port) > 0
        ) {
          const { host: probeHost, port: probePort } =
            storage.resolveConnectionFromState(diskState);
          try {
            const res = await requestJson({
              host: probeHost,
              port: probePort,
              method: "GET",
              reqPath: "/healthz",
              timeoutMs: 1000
            });
            if (res.status === 200 && res.json?.ok === true && res.json?.pid === child.pid) {
              return await status();
            }
          } catch {
            await pauseAsyncMs(25);
            continue;
          }
        }
        await pauseAsyncMs(25);
      }

      const logTail = storage.readSanitizedHubLogTail(20);
      const logSuffix = logTail ? `\n--- hub.log (tail) ---\n${logTail}` : "";
      throw createHubError(
        `Timed out waiting ${timeoutMs}ms for detached Hub daemon readiness${logSuffix}`,
        "ESTARTTIMEOUT",
        { logTail }
      );
    } catch (error) {
      if (child?.pid && isPidAlive(child.pid) && !childExited) {
        await killProcessTree(child.pid, { platform, signal: "SIGKILL", timeoutMs: 2000 }).catch(() => false);
        const killWaitDeadline = Date.now() + 500;
        while (Date.now() < killWaitDeadline && isPidAlive(child.pid)) {
          await pauseAsyncMs(20);
        }
      }
      storage.releaseLock(launchToken);
      if (child?.pid && !isPidAlive(child.pid)) {
        const leftoverLock = storage.inspectLock();
        if (leftoverLock.holder?.pid === child.pid && leftoverLock.holder?.lockToken) {
          storage.releaseLock(leftoverLock.holder.lockToken);
        }
        const pidOnDisk = readPidFile(files.pidFile);
        if (pidOnDisk === child.pid) {
          removeFileBestEffort(files.pidFile);
        }
        const stateOnDisk = storage.readStateSafe();
        if (stateOnDisk?.pid === child.pid) {
          removeFileBestEffort(files.stateFile);
        }
      }
      throw error;
    }
  }

  /**
   * 启动 Hub Daemon：默认拉起真正的 detached 后台子进程；传入 `{ inProcess: true }` 时启动同进程控制面。
   */
  async function startDetached(startOpts = {}) {
    if (startOpts.inProcess === true) {
      return await startControlPlane({ handleSignals: false });
    }

    if (getOwnedServer()) {
      throw createHubError("Hub daemon is already running in this process", "EALREADYRUNNING", {
        pid: process.pid
      });
    }

    const timeoutMs =
      Number.isFinite(startOpts.startTimeoutMs) && startOpts.startTimeoutMs > 0
        ? Number(startOpts.startTimeoutMs)
        : 10_000;
    const canFallbackToDynamicPort =
      allowPortFallback && parsedPort !== 0 && startOpts.portFallback !== false;

    try {
      return await launchAndAwaitDetached(parsedPort, timeoutMs);
    } catch (error) {
      // 默认端口回退模式：若默认端口绑定冲突（EADDRINUSE），自动以 --port 0 再启动一次并从 hub.state.json 发现动态端口
      if (
        canFallbackToDynamicPort &&
        error?.code === "ESTARTFAILED" &&
        storage.isAddrInUseFailure(error, error?.logTail ?? storage.readSanitizedHubLogTail(20))
      ) {
        storage.appendLog("warn", "default_port_eaddrinuse_fallback", {
          occupiedPort: parsedPort,
          fallbackPort: 0
        });
        return await launchAndAwaitDetached(0, timeoutMs);
      }
      throw error;
    }
  }

  async function requestControl(method, reqPath, body = undefined, timeoutMs = 3000, extraHeaders = undefined) {
    const current = await status();
    if (!current.running || !current.port) {
      throw createHubError("Hub daemon is not running", "ENOTRUNNING");
    }
    const token = storage.readTokenSafe();
    if (!token) {
      throw createHubError("Hub token file is missing", "EMISSINGTOKEN");
    }
    const { host: connHost, port: connPort } = storage.resolveConnectionFromState(current);
    const res = await requestJson({
      host: connHost,
      port: connPort,
      method,
      reqPath,
      token,
      headers: extraHeaders,
      body,
      timeoutMs
    });
    if (res.status < 200 || res.status >= 300 || !res.json?.ok) {
      throw createHubError(
        res.json?.error || `Hub control request failed (${method} ${reqPath}, HTTP ${res.status})`,
        res.json?.code || "ECONTROLFAILED",
        {
          status: res.status,
          statusCode: res.status,
          ...(res.json?.holder !== undefined ? { holder: res.json.holder } : {}),
          ...(res.json?.holderClientId ? { holderClientId: res.json.holderClientId } : {}),
          ...(res.json?.lockEpoch !== undefined ? { lockEpoch: res.json.lockEpoch } : {}),
          ...(res.json?.seq !== undefined ? { seq: res.json.seq } : {})
        }
      );
    }
    return res.json;
  }

  /**
   * 优雅停止运行中的 Hub Daemon，并在退出后彻底清理 `hub.pid` 与 `hub.lock`。
   */
  async function stop(stopOpts = {}) {
    const ownedServer = getOwnedServer();
    if (ownedServer) {
      const pid = process.pid;
      await ownedServer.shutdown({ exitProcess: false });
      return { ok: true, stopped: true, pid, stateDir };
    }

    const diskState = storage.readStateSafe();
    const lockInfo = storage.inspectLock();
    const livePid = storage.resolveLivePidFromDisk(diskState, lockInfo);

    if (!livePid) {
      let cleanedStale = false;
      if (fs.existsSync(files.pidFile)) {
        runWithFsRetry(() => fs.rmSync(files.pidFile, { force: true }));
        cleanedStale = true;
      }
      if (lockInfo.stale && fs.existsSync(files.lockFile)) {
        runWithFsRetry(() => fs.rmSync(files.lockFile, { force: true }));
        cleanedStale = true;
      }
      if (diskState && diskState.status === "running") {
        storage.writeStateFile({
          ...diskState,
          pid: null,
          status: "stopped",
          activeClients: [],
          stoppedAt: nowIso(),
          updatedAt: nowIso()
        });
        cleanedStale = true;
      }
      return { ok: true, stopped: false, alreadyStopped: true, cleanedStale, stateDir };
    }

    const { host: connHost, port: connPort } = storage.resolveConnectionFromState(diskState);
    const token = storage.readTokenSafe();
    const timeoutMs =
      Number.isFinite(stopOpts.timeoutMs) && stopOpts.timeoutMs > 0
        ? Number(stopOpts.timeoutMs)
        : 4000;

    if (connPort > 0 && token) {
      try {
        await requestJson({
          host: connHost,
          port: connPort,
          method: "POST",
          reqPath: "/stop",
          token,
          body: {},
          timeoutMs: Math.min(2000, timeoutMs)
        });
      } catch (err) {
        storage.appendLog("debug", "stop_http_request_closed", {
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    const gracefulDeadline = Date.now() + timeoutMs;
    while (Date.now() < gracefulDeadline && isPidAlive(livePid)) {
      await pauseAsyncMs(25);
    }

    if (isPidAlive(livePid)) {
      await killProcessTree(livePid, { platform, signal: "SIGTERM", timeoutMs: 2500 });
      const termDeadline = Date.now() + 1000;
      while (Date.now() < termDeadline && isPidAlive(livePid)) {
        await pauseAsyncMs(25);
      }
      if (isPidAlive(livePid)) {
        await killProcessTree(livePid, { platform, signal: "SIGKILL", timeoutMs: 2500 });
      }
    }

    // 兜底清理残留锁、PID 与停止状态（仅当 PID 已确认退出且归属一致）
    if (!isPidAlive(livePid)) {
      const pidOnDisk = readPidFile(files.pidFile);
      if (!pidOnDisk || pidOnDisk === livePid) {
        removeFileBestEffort(files.pidFile);
      }
      const lockOnDisk = readJsonSafe(files.lockFile);
      if (lockOnDisk?.pid === livePid || storage.inspectLock().stale) {
        removeFileBestEffort(files.lockFile);
      }
      const latestState = storage.readStateSafe();
      if (
        latestState &&
        latestState.status === "running" &&
        (!latestState.pid || latestState.pid === livePid)
      ) {
        storage.writeStateFile({
          ...latestState,
          pid: null,
          status: "stopped",
          activeClients: [],
          stoppedAt: nowIso(),
          updatedAt: nowIso()
        });
      }
    }

    return { ok: true, stopped: !isPidAlive(livePid), pid: livePid, stateDir };
  }

  return {
    status,
    startDetached,
    requestControl,
    stop
  };
}
