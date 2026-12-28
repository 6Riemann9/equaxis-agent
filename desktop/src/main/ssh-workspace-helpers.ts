import { execFile, spawn } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";
import {
  DEFAULT_REMOTE_TUNNEL_SPECS,
  STRICT_TUNNEL_LOCAL_HOST,
  STRICT_TUNNEL_REMOTE_HOST,
  buildRecommendedTunnelMappings,
  buildSshTunnelArgs,
  sanitizeSshRedacted,
  shellQuotePosix,
  splitSshUserAndHost,
  validateRemoteWorkspacePath,
  validateSshConfigPath,
  validateSshConnectionOptions,
  validateSshHostAlias
} from "#protocol/ssh-core";
import type {
  SshWorkspaceConnectParams,
  SshWorkspaceListFilesParams,
  SshWorkspaceListFilesResult,
  SshWorkspacePtyMeta,
  SshWorkspaceState,
  SshWorkspaceTunnelStatus
} from "../shared/protocol.js";
import { listSshHosts } from "./extras/ssh-config.js";
import { killProcessTreeSafe } from "./paths.js";
import {
  buildRemoteLsScript,
  parseRemoteFileListing
} from "./ssh-workspace-scripts.js";

export {
  buildRemoteLsScript,
  buildWorkspaceBootstrapScript,
  parseRemoteFileListing,
  parseWorkspaceBootstrapOutput
} from "./ssh-workspace-scripts.js";

const execFileAsync = promisify(execFile);

export interface SshTunnelProcessHandle {
  pid?: number;
  exitCode?: number | null;
  signalCode?: string | null;
  killed?: boolean;
  stderr?: { on?: (event: string, cb: (chunk: unknown) => void) => void };
  once?: (event: string, cb: (...args: unknown[]) => void) => void;
  kill?: (signal?: NodeJS.Signals | number) => boolean;
}

export interface SshExecOutput {
  stdout: string;
  stderr: string;
  exitCode?: number;
}

export interface SshWorkspaceTransport {
  execSsh(params: {
    host: string;
    user?: string;
    port?: number;
    connectTimeoutSec?: number;
    remoteCommand: string;
    timeoutMs?: number;
  }): Promise<SshExecOutput>;

  openTunnelProcess(params: {
    channel: string;
    host: string;
    user?: string;
    port?: number;
    localHost: string;
    localPort: number;
    remoteHost: string;
    remotePort: number;
    connectTimeoutSec?: number;
    args: string[];
  }): Promise<SshTunnelProcessHandle>;

  probeLoopbackPort(params: {
    channel: string;
    localHost: string;
    localPort: number;
    timeoutMs?: number;
  }): Promise<{ ok: boolean; latencyMs: number | null; detail?: string }>;

  closeTunnelProcess?(handle: SshTunnelProcessHandle): Promise<void>;
}

/** 探测本地 `127.0.0.1` 回环端口 TCP 连通性。 */
export async function probeLoopbackTcpPort(
  localHost: string,
  localPort: number,
  timeoutMs = 1500
): Promise<{ ok: boolean; latencyMs: number | null; detail?: string }> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: localHost || STRICT_TUNNEL_LOCAL_HOST, port: localPort });
    let settled = false;
    const finish = (ok: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ok, latencyMs: ok ? Math.max(0, Date.now() - startedAt) : null, detail });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true, "tcp_connected"));
    socket.once("timeout", () => finish(false, `tcp_timeout_${timeoutMs}ms`));
    socket.once("error", (err) => finish(false, err?.message || "tcp_error"));
  });
}

/** 创建基于系统 OpenSSH CLI 的默认传输适配器（严格遵循 `spawn-hygiene` 与 `windowsHide: true`）。 */
export function createDefaultSshTransport(options: {
  sshPath?: string;
  sshConfigFile?: string;
  resolveSshConfigFile?: () => string | undefined;
  repoRoot?: string;
} = {}): SshWorkspaceTransport {
  const sshPath = options.sshPath ?? "ssh";
  const staticConfigFile = validateSshConfigPath(options.sshConfigFile);
  const getConfigFile = () =>
    options.resolveSshConfigFile
      ? validateSshConfigPath(options.resolveSshConfigFile())
      : staticConfigFile;
  return {
    async execSsh({ host, user, port, connectTimeoutSec = 15, remoteCommand, timeoutMs = 20_000 }) {
      const { sshTarget } = validateSshConnectionOptions({
        host,
        user,
        port,
        connectTimeoutSec
      });
      const activeConfigFile = getConfigFile();
      const destination = sshTarget.user ? `${sshTarget.user}@${sshTarget.host}` : sshTarget.host;
      const args = [
        "-T",
        "-o", "BatchMode=yes",
        "-o", `ConnectTimeout=${sshTarget.connectTimeoutSec ?? 15}`,
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=3",
        ...(sshTarget.port ? ["-p", String(sshTarget.port)] : []),
        ...(activeConfigFile ? ["-F", activeConfigFile] : []),
        "--",
        destination,
        `sh -lc ${shellQuotePosix(remoteCommand)}`
      ];
      const { stdout = "", stderr = "" } = await execFileAsync(sshPath, args, {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        shell: false
      });
      return { stdout: String(stdout), stderr: String(stderr), exitCode: 0 };
    },

    async openTunnelProcess({ args }) {
      const finalArgs = [...args];
      const activeConfigFile = getConfigFile();
      const sepIdx = finalArgs.indexOf("--");
      const flagSlice = sepIdx === -1 ? finalArgs : finalArgs.slice(0, sepIdx);
      if (activeConfigFile && !flagSlice.includes("-F")) {
        if (sepIdx !== -1) {
          finalArgs.splice(sepIdx, 0, "-F", activeConfigFile);
        } else {
          finalArgs.unshift("-F", activeConfigFile);
        }
      }
      const child = spawn(sshPath, finalArgs, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false
      });
      let spawnErr: Error | null = null;
      child.on("error", (err) => {
        spawnErr = err instanceof Error ? err : new Error(String(err));
      });
      // 持续排空 stdout/stderr，防止长期运行的 ssh -N 隧道写满管道后阻塞或引发未捕获 error 崩溃
      child.stdout?.resume();
      child.stderr?.resume();
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (spawnErr) {
        throw spawnErr;
      }
      return child;
    },

    async probeLoopbackPort({ localHost, localPort, timeoutMs }) {
      return await probeLoopbackTcpPort(localHost, localPort, timeoutMs);
    },

    async closeTunnelProcess(handle) {
      if (!handle) return;
      // Redline #16: 先按 PID 终止整个进程树再回退清理父句柄，防止孤儿孙进程残留
      if (handle.pid) {
        await killProcessTreeSafe(handle.pid, { repoRoot: options.repoRoot, timeoutMs: 1000 });
      }
      if (!handle.pid || isTunnelHandleAlive(handle)) {
        try {
          handle.kill?.("SIGTERM");
        } catch {
          // catch-ok: 已退出子进程 kill 抛错属于竞态常态
        }
      }
    }
  };
}

export interface ActiveTunnelEntry {
  status: SshWorkspaceTunnelStatus;
  handle: SshTunnelProcessHandle;
}

/** 支持 AbortSignal 取消的轻量异步睡眠函数，用于有界退避重连等待。 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 判断 SSH 隧道子进程句柄是否仍处于存活状态。 */
export function isTunnelHandleAlive(handle: SshTunnelProcessHandle | null | undefined): boolean {
  if (!handle) return false;
  if (handle.exitCode !== null && handle.exitCode !== undefined) return false;
  if (handle.signalCode !== null && handle.signalCode !== undefined) return false;
  return !handle.killed;
}

/** 构建默认不可用状态的远端 PTY 同步元信息快照。 */
export function createEmptyPtyMeta(syncedAt: string | null = null): SshWorkspacePtyMeta {
  return {
    available: false,
    transport: "unavailable",
    localEndpoint: null,
    remoteShell: null,
    supportsResize: false,
    sessionCount: 0,
    syncedAt
  };
}

/** 为全部推荐通道建立严格的 loopback SSH 隧道。 */
export async function openWorkspaceTunnels(options: {
  transport: SshWorkspaceTransport;
  host: string;
  user?: string;
  port?: number;
  sshConfigFile?: string;
  connectTimeoutSec: number;
  defaultConnectTimeoutSec: number;
  ports?: SshWorkspaceConnectParams["ports"];
}): Promise<Map<string, ActiveTunnelEntry>> {
  const validatedConfigFile = validateSshConfigPath(options.sshConfigFile);
  const recommended = buildRecommendedTunnelMappings({
    host: options.host,
    user: options.user,
    port: options.port,
    ...(validatedConfigFile ? { sshConfigPath: validatedConfigFile } : {}),
    ports: options.ports
  });
  const activeTunnels = new Map<string, ActiveTunnelEntry>();
  try {
    for (const spec of recommended) {
      const built = buildSshTunnelArgs(
        {
          host: options.host,
          user: options.user,
          port: options.port,
          ...(validatedConfigFile ? { sshConfigPath: validatedConfigFile } : {}),
          channel: spec.channel,
          localHost: STRICT_TUNNEL_LOCAL_HOST,
          localPort: spec.localPort,
          remoteHost: STRICT_TUNNEL_REMOTE_HOST,
          remotePort: spec.remotePort,
          connectTimeoutSec: options.connectTimeoutSec
        },
        { defaultConnectTimeoutSec: options.defaultConnectTimeoutSec }
      );
      const handle = await options.transport.openTunnelProcess({
        channel: spec.channel,
        host: options.host,
        user: options.user,
        port: options.port,
        localHost: built.localHost,
        localPort: built.localPort,
        remoteHost: built.remoteHost,
        remotePort: built.remotePort,
        connectTimeoutSec: options.connectTimeoutSec,
        args: built.args
      });
      const id = `${spec.channel}-${built.localPort}`;
      activeTunnels.set(id, {
        handle,
        status: {
          id,
          channel: spec.channel,
          label: spec.label,
          localHost: built.localHost,
          localPort: built.localPort,
          remoteHost: built.remoteHost,
          remotePort: built.remotePort,
          status: isTunnelHandleAlive(handle) ? "active" : "error",
          healthy: false,
          latencyMs: null
        }
      });
    }
    return activeTunnels;
  } catch (err) {
    try {
      await closeAllTunnelHandles([...activeTunnels.values()], options.transport);
    } catch {
      // catch-ok: 启动期多隧道部分失败回滚清理异常不得掩蔽原始建链错误
    }
    activeTunnels.clear();
    throw err;
  }
}

/** 并发探测所有活跃 loopback 隧道的健康状态与延迟。 */
export async function probeWorkspaceTunnels(options: {
  entries: ActiveTunnelEntry[];
  transport: SshWorkspaceTransport;
  healthTimeoutMs: number;
}): Promise<boolean> {
  if (options.entries.length === 0) return false;
  await Promise.all(
    options.entries.map(async (entry) => {
      if (!isTunnelHandleAlive(entry.handle)) {
        entry.status = {
          ...entry.status,
          status: "closed",
          healthy: false,
          latencyMs: null,
          detail: "tunnel_process_exited"
        };
        return;
      }
      try {
        const probe = await options.transport.probeLoopbackPort({
          channel: entry.status.channel,
          localHost: entry.status.localHost,
          localPort: entry.status.localPort,
          timeoutMs: options.healthTimeoutMs
        });
        entry.status = {
          ...entry.status,
          status: probe.ok ? "active" : "unhealthy",
          healthy: Boolean(probe.ok),
          latencyMs: probe.latencyMs ?? null,
          detail: probe.detail ?? null
        };
      } catch (err) {
        entry.status = {
          ...entry.status,
          status: "error",
          healthy: false,
          latencyMs: null,
          detail: err instanceof Error ? err.message : String(err)
        };
      }
    })
  );
  return options.entries.every((entry) => entry.status.healthy);
}

export const DEFAULT_MAX_RECONNECT_ATTEMPTS = 5;
export const DEFAULT_BASE_RECONNECT_DELAY_MS = 1000;
export const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
export { DEFAULT_REMOTE_TUNNEL_SPECS };

/** 解析并严格校验连接参数与 `~/.ssh/config` 匹配项。 */
export function resolveSshConnectTarget(
  sshConfigFile: string,
  params: SshWorkspaceConnectParams,
  defaultConnectTimeoutSec: number
): {
  host: string;
  user: string | null;
  port: number | null;
  remoteDir: string | null;
  normalizedParams: SshWorkspaceConnectParams;
} {
  const validatedAlias = validateSshHostAlias(params?.host);
  const split = splitSshUserAndHost(validatedAlias);
  const hosts = listSshHosts(sshConfigFile);
  const matched =
    hosts.find((item) => item.alias === validatedAlias) ??
    hosts.find((item) => item.alias === split.host) ??
    null;
  const resolvedUser = params.user ?? split.user ?? matched?.user ?? undefined;
  const resolvedPort = params.port ?? matched?.port ?? undefined;
  const validatedRemoteDir = params.remoteDir
    ? validateRemoteWorkspacePath(params.remoteDir)
    : null;
  const connectTimeoutSec = params.connectTimeoutSec ?? defaultConnectTimeoutSec;

  validateSshConnectionOptions({
    host: validatedAlias,
    user: resolvedUser,
    port: resolvedPort,
    connectTimeoutSec
  });
  buildRecommendedTunnelMappings({
    host: validatedAlias,
    user: resolvedUser,
    port: resolvedPort,
    ports: params.ports
  });

  return {
    host: validatedAlias,
    user: resolvedUser ?? null,
    port: resolvedPort ?? null,
    remoteDir: validatedRemoteDir,
    normalizedParams: {
      ...params,
      host: validatedAlias,
      ...(validatedRemoteDir ? { remoteDir: validatedRemoteDir } : {}),
      ...(resolvedUser ? { user: resolvedUser } : {}),
      ...(resolvedPort ? { port: resolvedPort } : {})
    }
  };
}

/** 批量关闭并清理已打开的隧道子进程。 */
export async function closeAllTunnelHandles(
  entries: ActiveTunnelEntry[],
  transport: SshWorkspaceTransport
): Promise<void> {
  await Promise.allSettled(
    entries.map(async (entry) => {
      if (transport.closeTunnelProcess) {
        await transport.closeTunnelProcess(entry.handle);
      } else {
        entry.handle.kill?.("SIGTERM");
      }
    })
  );
}

/** 根据引导结果与 PTY 隧道健康状态构造同步元信息。 */
export function buildPtySyncMetaFromProbe(options: {
  tunnels: Iterable<ActiveTunnelEntry>;
  nativeOk: boolean;
  remoteShell: string | null;
  syncedAt: string;
}): SshWorkspacePtyMeta {
  let ptyTunnel: ActiveTunnelEntry | null = null;
  for (const item of options.tunnels) {
    if (item.status.channel === "pty") {
      ptyTunnel = item;
      break;
    }
  }
  const localEndpoint = ptyTunnel
    ? `${ptyTunnel.status.localHost}:${ptyTunnel.status.localPort}`
    : null;
  const useTunnel = options.nativeOk && Boolean(ptyTunnel?.status.healthy);
  return {
    available: true,
    transport: useTunnel ? "tunnel" : "ssh-exec",
    localEndpoint,
    remoteShell: options.remoteShell,
    supportsResize: useTunnel,
    sessionCount: 0,
    syncedAt: options.syncedAt
  };
}

/** 执行远端目录文件列表查询（自动判定 `native-tunnel` 或 `ssh-ls` 数据源）。 */
export async function listRemoteWorkspaceFiles(options: {
  params: SshWorkspaceListFilesParams;
  state: SshWorkspaceState;
  currentHost: string | null;
  currentUser: string | null;
  currentPort: number | null;
  currentRemoteDir: string | null;
  nativeOk: boolean;
  tunnels: Iterable<ActiveTunnelEntry>;
  connectTimeoutSec: number;
  execTimeoutMs: number;
  transport: SshWorkspaceTransport;
}): Promise<SshWorkspaceListFilesResult> {
  const targetPath = validateRemoteWorkspacePath(
    options.params.path ?? options.currentRemoteDir ?? "~"
  );
  const targetHost = options.params.host
    ? validateSshHostAlias(options.params.host)
    : options.currentHost;
  if (!targetHost || options.state === "disconnected") {
    return {
      ok: false,
      host: targetHost ?? "",
      path: targetPath,
      entries: [],
      truncated: false,
      source: "unavailable",
      error: "SSH workspace is not connected"
    };
  }

  const limit =
    typeof options.params.limit === "number" && options.params.limit > 0
      ? options.params.limit
      : 200;
  let fileTunnelHealthy = false;
  for (const item of options.tunnels) {
    if (item.status.channel === "file" && item.status.healthy) {
      fileTunnelHealthy = true;
      break;
    }
  }
  const source: SshWorkspaceListFilesResult["source"] =
    options.state === "connected" && options.nativeOk && fileTunnelHealthy
      ? "native-tunnel"
      : "ssh-ls";

  const sameAsCurrentHost = Boolean(options.currentHost && targetHost === options.currentHost);
  try {
    const out = await options.transport.execSsh({
      host: targetHost,
      user: sameAsCurrentHost ? (options.currentUser ?? undefined) : undefined,
      port: sameAsCurrentHost ? (options.currentPort ?? undefined) : undefined,
      connectTimeoutSec: options.connectTimeoutSec,
      remoteCommand: buildRemoteLsScript(targetPath, limit),
      timeoutMs: options.execTimeoutMs
    });
    const parsed = parseRemoteFileListing(out.stdout, targetPath, limit);
    return sanitizeSshRedacted({
      ok: true,
      host: targetHost,
      path: parsed.resolvedPath,
      entries: parsed.entries,
      truncated: parsed.truncated,
      source
    });
  } catch (err) {
    return sanitizeSshRedacted({
      ok: false,
      host: targetHost,
      path: targetPath,
      entries: [],
      truncated: false,
      source: "unavailable",
      error: err instanceof Error ? err.message : String(err)
    });
  }
}
