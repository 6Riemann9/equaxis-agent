import { spawn } from "node:child_process";
import net from "node:net";
import { redactSecretText } from "#protocol/secrets";
import {
  STRICT_TUNNEL_LOCAL_HOST,
  buildSshTunnelArgs,
  sanitizeSshRedacted,
  validateSshConfigPath,
  validateTunnelChannel
} from "#protocol/ssh-core";
import { killProcessTree } from "#sandbox/process-tree";

async function checkLocalPortAvailable(localPort, { ignoreEacces = false } = {}) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    server.once("error", (err) => {
      const code = err?.code;
      if (code === "EADDRINUSE") {
        finish({ available: false, reason: `Local port 127.0.0.1:${localPort} is already in use` });
        return;
      }
      if (code === "EACCES" && ignoreEacces) {
        finish({ available: true, reason: null });
        return;
      }
      finish({ available: false, reason: err?.message || String(err) });
    });
    server.listen({ port: localPort, host: STRICT_TUNNEL_LOCAL_HOST, exclusive: true }, () => {
      server.close(() => finish({ available: true, reason: null }));
    });
  });
}

async function probeLoopbackTcpPort(localPort, timeoutMs = 1500) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: STRICT_TUNNEL_LOCAL_HOST, port: localPort });
    let settled = false;
    const finish = (ok, detail) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        ok,
        latencyMs: Date.now() - startedAt,
        detail
      });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true, "tcp_connected"));
    socket.once("timeout", () => finish(false, `tcp_timeout_${timeoutMs}ms`));
    socket.once("error", (err) => finish(false, err?.code || err?.message || "tcp_error"));
  });
}

function isTunnelChildAlive(record) {
  if (!record || record.status !== "active" || record.closing) return false;
  const child = record.child;
  if (!child) return false;
  if (child.exitCode !== null && child.exitCode !== undefined) return false;
  if (child.signalCode !== null && child.signalCode !== undefined) return false;
  if (child.killed) return false;
  return true;
}

function serializeTunnelRecord(record) {
  return sanitizeSshRedacted({
    id: record.id,
    channel: record.channel,
    host: record.host,
    user: record.user ?? null,
    localHost: record.localHost,
    localPort: record.localPort,
    remoteHost: record.remoteHost,
    remotePort: record.remotePort,
    forwardSpec: record.forwardSpec,
    localEndpoint: `${record.localHost}:${record.localPort}`,
    pid: record.pid ?? null,
    status: record.status,
    createdAt: record.createdAt,
    closedAt: record.closedAt ?? null,
    exitCode: record.exitCode ?? null,
    signal: record.signal ?? null,
    args: [...record.args]
  });
}

/**
 * 构造严格绑定 `127.0.0.1` 的 SSH 端口转发隧道管理器。
 * 统一服务于远端 File / Diff / PTY / Preview Bridge 通道，具备端口合法性校验、冲突检测、健康探测与进程清理能力。
 */
export function createSshTunnelManager({
  spawnImpl = spawn,
  probeImpl,
  platform = process.platform,
  sshPath = "ssh",
  sshConfigPath,
  defaultConnectTimeoutSec = 15
} = {}) {
  const defaultSshConfigPath = validateSshConfigPath(sshConfigPath);
  const isMockSpawn = spawnImpl !== spawn;
  const records = new Map();
  const activePorts = new Map();
  const pendingPorts = new Set();
  let seq = 0;

  async function openTunnel(options = {}) {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new Error("Tunnel options must be an object");
    }

    const overrideConfigPath = validateSshConfigPath(options.sshConfigPath);
    const effectiveConfigPath = overrideConfigPath ?? defaultSshConfigPath;
    const spec = buildSshTunnelArgs(
      {
        ...options,
        ...(effectiveConfigPath ? { sshConfigPath: effectiveConfigPath } : {})
      },
      { defaultConnectTimeoutSec }
    );
    const id =
      options.id !== undefined && options.id !== null && String(options.id).trim() !== ""
        ? validateTunnelChannel(String(options.id))
        : `${spec.channel}-${spec.localPort}-${++seq}`;

    const existingId = records.get(id);
    if (existingId && existingId.status === "active") {
      throw new Error(`Tunnel id "${id}" is already active`);
    }

    const existingPortTunnelId = activePorts.get(spec.localPort);
    if (existingPortTunnelId || pendingPorts.has(spec.localPort)) {
      throw new Error(
        `Local port 127.0.0.1:${spec.localPort} conflicts with active tunnel "${existingPortTunnelId ?? "pending"}"`
      );
    }

    pendingPorts.add(spec.localPort);
    try {
      if (options.checkLocalPortConflict !== false) {
        const portStatus = await checkLocalPortAvailable(spec.localPort, {
          ignoreEacces: isMockSpawn
        });
        if (!portStatus.available) {
          throw new Error(portStatus.reason || `Local port 127.0.0.1:${spec.localPort} is unavailable`);
        }
      }

      const child = spawnImpl(sshPath, spec.args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false
      });

      const record = {
        id,
        channel: spec.channel,
        host: spec.validatedAlias,
        user: spec.sshTarget.user ?? null,
        localHost: spec.localHost,
        localPort: spec.localPort,
        remoteHost: spec.remoteHost,
        remotePort: spec.remotePort,
        forwardSpec: spec.forwardSpec,
        args: spec.args,
        child,
        pid: child?.pid ?? null,
        status: "active",
        closing: false,
        createdAt: new Date().toISOString(),
        closedAt: null,
        exitCode: null,
        signal: null,
        stderrTail: "",
        startupError: null
      };

      const markClosed = (nextStatus, code = null, signal = null) => {
        if (record.status === "closed" || record.status === "exited" || record.status === "error") {
          return;
        }
        record.status = nextStatus;
        record.closedAt = new Date().toISOString();
        record.exitCode = code;
        record.signal = signal;
        if (activePorts.get(record.localPort) === record.id) {
          activePorts.delete(record.localPort);
        }
      };

      // 持续排空 stdout，防止长期运行的 ssh -N 隧道输出写满管道后阻塞
      child?.stdout?.resume?.();
      child?.stderr?.on?.("data", (chunk) => {
        record.stderrTail = `${record.stderrTail}${String(chunk ?? "")}`.slice(-1024);
      });
      child?.once?.("error", (err) => {
        record.startupError = err instanceof Error ? err : new Error(String(err));
        markClosed("error", null, null);
      });
      child?.once?.("exit", (code, signal) => {
        const nextStatus = record.closing || code === 0 ? "closed" : "exited";
        markClosed(nextStatus, code ?? null, signal ?? null);
      });

      records.set(record.id, record);
      activePorts.set(record.localPort, record.id);

      await Promise.resolve();

      if (record.startupError || record.status !== "active") {
        records.delete(record.id);
        if (activePorts.get(record.localPort) === record.id) {
          activePorts.delete(record.localPort);
        }
        const detail =
          record.startupError?.message ||
          record.stderrTail.trim() ||
          `exit code ${record.exitCode ?? "unknown"}`;
        throw new Error(`SSH tunnel "${record.id}" failed to start: ${redactSecretText(detail)}`);
      }

      return serializeTunnelRecord(record);
    } finally {
      pendingPorts.delete(spec.localPort);
    }
  }

  function listTunnels({ includeClosed = false } = {}) {
    const out = [];
    for (const record of records.values()) {
      if (!includeClosed && record.status !== "active") continue;
      out.push(serializeTunnelRecord(record));
    }
    return out;
  }

  async function checkSingleTunnelHealth(record) {
    const alive = isTunnelChildAlive(record);
    const snapshot = serializeTunnelRecord(record);

    if (!alive) {
      return sanitizeSshRedacted({
        ok: false,
        ...snapshot,
        alive: false,
        reachable: false,
        latencyMs: null,
        detail: `tunnel status is ${record.status}`
      });
    }

    try {
      let probeRes;
      if (typeof probeImpl === "function") {
        const raw = await probeImpl({
          id: record.id,
          channel: record.channel,
          host: record.host,
          localHost: record.localHost,
          localPort: record.localPort,
          remoteHost: record.remoteHost,
          remotePort: record.remotePort,
          tunnel: snapshot
        });
        if (typeof raw === "boolean") {
          probeRes = { ok: raw, latencyMs: 0, detail: raw ? "probe_ok" : "probe_failed" };
        } else if (raw && typeof raw === "object") {
          const ok = Boolean(raw.ok ?? raw.healthy ?? raw.reachable);
          probeRes = {
            ok,
            latencyMs: typeof raw.latencyMs === "number" ? raw.latencyMs : 0,
            detail: raw.detail ?? (ok ? "probe_ok" : "probe_failed")
          };
        } else {
          probeRes = { ok: Boolean(raw), latencyMs: 0, detail: raw ? "probe_ok" : "probe_failed" };
        }
      } else {
        probeRes = await probeLoopbackTcpPort(record.localPort);
      }

      return sanitizeSshRedacted({
        ok: Boolean(alive && probeRes.ok),
        ...snapshot,
        alive,
        reachable: Boolean(probeRes.ok),
        latencyMs: probeRes.latencyMs ?? null,
        detail: probeRes.detail ?? null
      });
    } catch (err) {
      return sanitizeSshRedacted({
        ok: false,
        ...snapshot,
        alive,
        reachable: false,
        latencyMs: null,
        detail: err instanceof Error ? err.message : String(err)
      });
    }
  }

  async function checkTunnelHealth(idOrOptions) {
    if (typeof idOrOptions === "string") {
      const record = records.get(idOrOptions);
      if (!record) {
        return {
          ok: false,
          id: idOrOptions,
          alive: false,
          reachable: false,
          status: "not_found",
          latencyMs: null,
          detail: `Tunnel "${idOrOptions}" not found`
        };
      }
      return checkSingleTunnelHealth(record);
    }

    if (idOrOptions && typeof idOrOptions === "object" && typeof idOrOptions.id === "string") {
      return checkTunnelHealth(idOrOptions.id);
    }

    const active = [...records.values()].filter((r) => r.status === "active");
    const results = await Promise.all(active.map((r) => checkSingleTunnelHealth(r)));
    const healthy = results.filter((r) => r.ok).length;
    return {
      ok: results.every((r) => r.ok),
      total: results.length,
      healthy,
      unhealthy: results.length - healthy,
      tunnels: results
    };
  }

  async function closeTunnel(id, { graceMs } = {}) {
    const record = records.get(id);
    if (!record || record.status !== "active") {
      return { closed: false, alreadyClosed: true, id: String(id ?? "") };
    }

    record.closing = true;
    const child = record.child;
    const waitMs =
      Number.isFinite(Number(graceMs)) && Number(graceMs) > 0
        ? Number(graceMs)
        : isMockSpawn
          ? 20
          : 1500;

    if (child && child.exitCode === null && child.signalCode === null) {
      const waitExit = new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, waitMs);
        timer.unref?.();
        child.once?.("exit", finish);
        child.once?.("close", finish);
      });

      // Redline #16: 真实子进程必须先 killProcessTree 再清理父句柄，防止 taskkill /T 漏杀孙进程
      if (!isMockSpawn && record.pid) {
        await killProcessTree(record.pid, { platform, timeoutMs: waitMs });
      }

      if (isMockSpawn || (child.exitCode === null && child.signalCode === null)) {
        try {
          child.kill?.("SIGTERM");
        } catch {
          // catch-ok: 已退出子进程 kill 抛错属于竞态常态，继续后续等待与清理
        }
      }

      await waitExit;
    }

    if (record.status === "active") {
      record.status = "closed";
      record.closedAt = new Date().toISOString();
    }
    if (activePorts.get(record.localPort) === record.id) {
      activePorts.delete(record.localPort);
    }

    return {
      closed: true,
      alreadyClosed: false,
      id: record.id,
      channel: record.channel,
      localPort: record.localPort,
      status: record.status
    };
  }

  async function stopAll(options = {}) {
    const activeIds = [...records.values()]
      .filter((record) => record.status === "active")
      .map((record) => record.id);

    if (activeIds.length === 0) {
      return { stopped: 0, results: [] };
    }

    const results = await Promise.all(activeIds.map((id) => closeTunnel(id, options)));
    return {
      stopped: results.filter((r) => r.closed).length,
      results
    };
  }

  return {
    openTunnel,
    listTunnels,
    checkTunnelHealth,
    closeTunnel,
    stopAll
  };
}
